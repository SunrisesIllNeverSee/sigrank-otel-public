#!/usr/bin/env node
// Golden-snapshot check for the receiver's GET API, plus RSS measurement. Contains no telemetry.
//
//   node scripts/golden-check.mjs record  --checkout <dir> --frozen <dir> --golden <dir> [--port 4418]
//   --rows-only: empty fake HOME (no transcripts) and only telemetry-backed endpoints: isolates the row-store memory from the transcript scanners.
//   node scripts/golden-check.mjs compare --checkout <dir> --frozen <dir> --golden <dir> [--port 4418]
//
// <frozen>  holds: data/ (a read-only copy of a data dir), home/ (a fake HOME; home/.claude/projects = sample transcripts
//           so usage/git/artifact read frozen input, not the live machine), now.txt (epoch ms the clock is frozen at).
// <golden>  where the baseline responses are written (record) or read (compare). Keep it OUTSIDE the repo: it is telemetry.
// Each run copies <frozen>/data to a fresh temp dir, so rotate/prune at startup never touches the frozen copy and old/new
// code start from identical bytes. The clock is frozen (scripts/golden-clock.mjs) and TZ=UTC.
// Safety: binds only --port (default 4418) on 127.0.0.1; never calls /api/board or /api/submit; the live config file is not
// read (HOME is the fake one) and no data dir other than the temp copy is written.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [mode, ...rest] = process.argv.slice(2);
const opt = (k, d) => { const i = rest.indexOf(`--${k}`); return i >= 0 ? rest[i + 1] : d; };
const checkout = path.resolve(opt('checkout', '.')), frozen = path.resolve(opt('frozen', '')), golden = path.resolve(opt('golden', ''));
const port = Number(opt('port', 4418)), rowsOnly = rest.includes('--rows-only');
if (!['record', 'compare'].includes(mode) || !opt('frozen') || !opt('golden')) { console.error('usage: golden-check.mjs record|compare --checkout DIR --frozen DIR --golden DIR [--port N]'); process.exit(2); }
if (port >= 4318 && port <= 4320) { console.error('refusing live ports 4318-4320'); process.exit(2); }
const here = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rssMB = (pid) => { try { return Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)]).toString().trim()) / 1024; } catch { return 0; } };
const childOf = (pid) => { try { return Number(execFileSync('pgrep', ['-P', String(pid)]).toString().split('\n')[0]) || pid; } catch { return pid; } };

// Normalisation: only wall-clock/async bookkeeping that cannot be pinned by the frozen clock. Documented in the PR notes.
//  - /api/git, /api/artifact: keys computedAt, refreshing, ageMs, tookMs, ms (timing of the background scan) are dropped.
//  - every response: the per-run temp dir path (golden-run-XXXX) becomes <tmp>.
//  - public (masked) responses: 'project xxxx' aliases are renumbered by first appearance (alias key is random per process).
const VOLATILE = new Set(['computedAt', 'refreshing', 'ageMs', 'tookMs', 'elapsedMs', 'scannedAt']);
const strip = (v) => Array.isArray(v) ? v.map(strip) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => !VOLATILE.has(k)).map(([k, x]) => [k, strip(x)])) : v;
const renumber = (text) => { const m = new Map(); return text.replace(/project [0-9a-f]{4}/g, (a) => (m.has(a) ? m.get(a) : (m.set(a, `project #${m.size}`), m.get(a)))); };
const norm = (name, text) => {
  let t = text.replace(/[^"\\\s]*golden-run-[A-Za-z0-9]+/g, '<tmp>');  // the per-run temp dir shows in /api/config and error strings
  t = t.replace(/imported from [^"\s]*\/src\//g, 'imported from <checkout>/src/');  // error strings name the checkout's own path; old and new code live in different dirs
  if (name.startsWith('public_')) t = renumber(t);
  if (/^(git|artifact)_/.test(name)) { try { t = JSON.stringify(strip(JSON.parse(t))); } catch {} }
  return t;
};

async function run() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'golden-run-'));
  const data = path.join(tmp, 'data'); fs.cpSync(path.join(frozen, 'data'), data, { recursive: true });
  const now = fs.readFileSync(path.join(frozen, 'now.txt'), 'utf8').trim();
  const home = rowsOnly ? fs.mkdirSync(path.join(tmp, 'home'), { recursive: true }) && path.join(tmp, 'home') : path.join(frozen, 'home');
  const env = { ...process.env, HOME: home, TZ: 'UTC', GOLDEN_NOW: now, SIGRANK_OTEL_DATA_DIR: data, SIGRANK_OTEL_PORT: String(port),
    SIGRANK_OTEL_CODENAME: 'golden', SIGRANK_OTEL_MCP_PATH: path.join(tmp, 'no-mcp') };
  delete env.SIGRANK_OTEL_ALLOW_SUBMIT;
  const errFile = path.join(tmp, 'time.err'), log = fs.openSync(path.join(tmp, 'receiver.out'), 'w');
  const p = spawn('/usr/bin/time', ['-l', process.execPath, '--import', path.join(here, 'golden-clock.mjs'), path.join(checkout, 'src/receiver.mjs'), String(port)],
    { env, stdio: ['ignore', log, fs.openSync(errFile, 'w')], cwd: checkout });
  const base = `http://127.0.0.1:${port}`;
  const get = async (u, headers) => { const r = await fetch(base + u, { headers }); return { status: r.status, text: await r.text() }; };
  for (let i = 0; i < 100; i++) { try { await get('/api/config'); break; } catch { await sleep(200); } if (i === 99) throw new Error('receiver did not start'); }
  const node = childOf(p.pid); let peakPoll = 0;
  const poll = setInterval(() => { peakPoll = Math.max(peakPoll, rssMB(node)); }, 150);
  const rss = {}; await sleep(3000); rss.afterStart = rssMB(node);

  const out = {}; const rec = async (name, u, headers) => { out[name] = await get(u, headers); return out[name]; };
  const settle = async (name, u) => { // background-computed endpoints: poll until the body stops changing
    let prev = null, same = 0;
    for (let i = 0; i < 120 && same < 2; i++) { const r = await get(u); const t = norm(name, r.text); same = t === prev && !/"status":"pending"/.test(t) ? same + 1 : 0; /* a still-pending scan is not settled */; prev = t; out[name] = r; await sleep(1000); }
  };
  const first = await rec('summary_d0', '/api/summary?days=0'); rss.afterFirstSummary = rssMB(node);
  const models = Object.keys(JSON.parse(first.text).models || {});
  const DAYS = [0, 1, 7, 30, 90];
  for (const d of DAYS) {
    if (d) await rec(`summary_d${d}`, `/api/summary?days=${d}`);
    await rec(`sessions_d${d}`, `/api/sessions?days=${d}`);
    await rec(`pillars_d${d}`, `/api/pillars?window=${{ 0: 'all', 1: '7d', 7: '7d', 30: '30d', 90: '90d' }[d]}`);
    await rec(`calc_d${d}`, `/api/calc?days=${d}&target=2`);
    if (!rowsOnly) await rec(`usage_d${d}`, `/api/usage?days=${d}`);
    await rec(`sigrank_d${d}`, `/api/sigrank?days=${d}`);
    await rec(`card_d${d}`, `/card.svg?days=${d}`);
    await rec(`cardlight_d${d}`, `/card.svg?days=${d}&theme=light`);
    for (const m of models.slice(0, 3)) await rec(`model_${m}_d${d}`, `/api/model?name=${encodeURIComponent(m)}&days=${d}`);
    await rec(`model_missing_d${d}`, `/api/model?name=nope&days=${d}`);
  }
  await rec('deltas', '/api/deltas'); await rec('config', '/api/config');
  const sl = JSON.parse(out.sessions_d0.text), list = Array.isArray(sl) ? sl : sl.sessions || sl.all || [];
  const ids = list.map((s) => s.id || s.sid).filter(Boolean).slice(0, 3);
  for (const id of ids) { await rec(`session_${id}`, `/api/session?id=${encodeURIComponent(id)}`); await rec(`public_session_${id}`, `/api/session?id=${encodeURIComponent(id)}`, { 'x-forwarded-for': '1.2.3.4' }); }
  await rec('public_sessions_d7', '/api/sessions?days=7', { 'x-forwarded-for': '1.2.3.4' });
  await rec('public_summary_d7', '/api/summary?days=7', { 'x-forwarded-for': '1.2.3.4' });
  if (!rowsOnly) for (const d of DAYS) { await settle(`git_d${d}`, `/api/git?days=${d}`); await settle(`artifact_d${d}`, `/api/artifact?days=${d}`); }
  // second full pass over the cached paths, as a dashboard refresh would do
  for (const d of DAYS) { await get(`/api/summary?days=${d}`); await get(`/api/sessions?days=${d}`); }
  await sleep(2000); rss.afterAllEndpoints = rssMB(node); await sleep(10000); rss.idle10s = rssMB(node);
  clearInterval(poll); peakPoll = Math.max(peakPoll, rssMB(node));
  process.kill(node, 'SIGTERM'); await new Promise((r) => p.on('exit', r));  // signal the node child, so /usr/bin/time can report its peak RSS
  const m = /(\d+)\s+maximum resident set size/.exec(fs.readFileSync(errFile, 'utf8'));
  rss.peakMB = m ? Number(m[1]) / 1048576 : null; rss.peakPolledMB = peakPoll;
  fs.rmSync(tmp, { recursive: true, force: true });
  return { out, rss };
}

const { out, rss } = await run();
const fmt = Object.fromEntries(Object.entries(rss).map(([k, v]) => [k, v == null ? null : Math.round(v)]));
console.log('RSS MB', JSON.stringify(fmt));
if (mode === 'record') {
  fs.mkdirSync(golden, { recursive: true });
  for (const [k, v] of Object.entries(out)) fs.writeFileSync(path.join(golden, `${k}.${v.status}.out`), v.text);
  console.log(`recorded ${Object.keys(out).length} responses -> ${golden}`);
} else {
  const files = fs.readdirSync(golden).filter((f) => f.endsWith('.out')), seen = new Set(); let fail = 0;
  for (const f of files) {
    const m = /^(.*)\.(\d+)\.out$/.exec(f), name = m[1]; seen.add(name);
    const want = norm(name, fs.readFileSync(path.join(golden, f), 'utf8')), got = out[name];
    if (!got) { if (!rowsOnly) { fail++; console.log(`FAIL ${name}: not fetched`); } continue; }
    const ok = got.status === Number(m[2]) && norm(name, got.text) === want;
    if (!ok) { fail++; let i = 0; const g = norm(name, got.text); while (i < g.length && g[i] === want[i]) i++; console.log(`FAIL ${name}: status ${got.status}/${m[2]}, first diff at byte ${i} (len ${g.length} vs ${want.length})`); } else console.log(`PASS ${name}`);
  }
  for (const k of Object.keys(out)) if (!seen.has(k)) console.log(`NOTE ${k}: no golden`);
  console.log(`${files.length - fail}/${files.length} passed`); process.exit(fail ? 1 : 0);
}
