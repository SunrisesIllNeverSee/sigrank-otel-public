#!/usr/bin/env node
// Export a shareable, self-contained snapshot of the dashboard.
// Pulls every API response the page can ask for, scrubs it, and bakes it into
// one HTML file whose fetch() answers from the embedded data. No receiver needed.
//
//   node src/export.mjs [outDir] [--base http://127.0.0.1:4318] [--demo]
//   --demo: public launch demo. Aggregates only (no per-session or per-model pages, no public board), share cards baked in,
//           Sessions and Board tabs hidden, and the output is leak-scanned (emails, paths, uuids, user name) before it is written.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { artifactCard } from './extras.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const base = (args.includes('--base') ? args[args.indexOf('--base') + 1] : null) || 'http://127.0.0.1:4318';
const demo = args.includes('--demo');
const outDir = args.find((a) => !a.startsWith('--') && a !== base) || path.join(here, '..', 'export', demo ? 'demo' : '');
const WINDOWS = [1, 7, 30, 90, 0];

const get = async (p) => {
  const r = await fetch(base + p);
  if (!r.ok) return null;
  return r.json();
};

// Drop anything that identifies the machine, the person or the wallet; keep tokens and scores.
import os from 'node:os';
import { createHash, createHmac, randomBytes } from 'node:crypto';
const USER = os.userInfo().username;
const PROJECT_KEY = randomBytes(16);  // per export: project aliases are stable inside one snapshot, unlinkable across snapshots
const projectAlias = (p) => 'project ' + createHmac('sha256', PROJECT_KEY).update(String(p)).digest('hex').slice(0, 4);
const hashId = (id) => 's-' + createHash('sha256').update(String(id)).digest('hex').slice(0, 12);
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const scrub = (v, key = '') => {
  if (Array.isArray(v)) return v.map((x) => scrub(x, key));
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) {
      if (/cost/i.test(k)) { o[k] = null; continue; }
      if (['cwd', 'path', 'root', 'dataDir', 'cascadePath', 'out', 'codename', 'display_name', 'displayName', 'handle', 'bio'].includes(k)) continue;
      o[k] = scrub(x, k);
    }
    return o;
  }
  if (typeof v === 'string') {
    let t = v.replace(/\/(Users|home)\/[^/\s"']+/g, '~');
    if (key === 'project') t = t === USER || t === 'unknown' ? 'home' : projectAlias(t);
    if (key === 'id' || key === 'session' || key === 'sessionId') t = t.replace(UUID, (m) => hashId(m));
    else t = t.replace(UUID, (m) => hashId(m));
    if (/^mcp__/.test(t)) t = 'mcp · ' + t.split('__')[1];
    if (key === 'name' || key === 'tool' || key === 'who') t = t.replace(/^mcp__([^_]+)__.*/, 'mcp · $1');
    return t;
  }
  return v;
};

// git-local counts: aggregates only. Per-repo rows are localhost-only and never go in a snapshot. Waits (up to 90s) for the background count.
async function gitCounts(d) {
  for (let i = 0; i < 45; i++) {
    const g = await get(`/api/git?days=${d}`);
    if (!g) return null;
    if (![g.window, g.paired].some((x) => x?.status === 'pending')) { delete g.window?.repos; delete g.paired?.repos; return g; }
    await new Promise((r) => setTimeout(r, 2000));
  }
  return null;
}

// Derived artifact aggregates (class x day counts): no content, paths or file names exist in the payload. Waits for the background transcript read.
async function artifactCounts(d) {
  for (let i = 0; i < 45; i++) {
    const a = await get(`/api/artifact?days=${d}`);
    if (!a) return null;
    if (a.status !== 'pending') return a;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return null;
}

const snap = {}, cards = {};
const put = (url, data) => { if (data != null) snap[url.replace(UUID, (m) => hashId(m))] = scrub(data); };

console.error(`exporting from ${base}`);
put('/api/deltas', await get('/api/deltas'));
if (demo) put('/api/ledger', await get('/api/ledger'));
for (const d of WINDOWS) {
  const summary = await get(`/api/summary?days=${d}`);
  put(`/api/summary?days=${d}`, demo && summary ? { ...summary, feed: [], sessions: [] } : summary);  // demo: no per-event feed, no per-session list
  put(`/api/git?days=${d}`, await gitCounts(d));
  put(`/api/artifact?days=${d}`, await artifactCounts(d));
  put(`/api/sigrank?days=${d}`, await get(`/api/sigrank?days=${d}`));
  put(`/api/usage?days=${d}`, await get(`/api/usage?days=${d}`));
  if (demo) { const a = snap[`/api/artifact?days=${d}`]; if (a) cards[d] = artifactCard(a, { days: d }); console.error(`  window ${d || 'all'}: aggregates only`); continue; }
  put(`/api/board?days=${d}`, await get(`/api/board?days=${d}`));
  const list = await get(`/api/sessions?days=${d}`);
  put(`/api/sessions?days=${d}`, list);
  for (const s of list?.sessions || []) put(`/api/session?days=${d}&id=${encodeURIComponent(s.id)}`, await get(`/api/session?days=${d}&id=${encodeURIComponent(s.id)}`));
  for (const name of Object.keys(summary?.models || {})) put(`/api/model?days=${d}&name=${encodeURIComponent(name)}`, await get(`/api/model?days=${d}&name=${encodeURIComponent(name)}`));
  console.error(`  window ${d || 'all'}: ${(list?.sessions || []).length} sessions, ${Object.keys(summary?.models || {}).length} models`);
}

const exportedAt = new Date().toISOString();
const shim = `<script>
window.__SNAPSHOT = ${JSON.stringify({ exportedAt, demo, data: snap })};\nif (${demo}) document.write('<style>#view button[data-v=sessions],#view button[data-v=board],[data-act=submit]{display:none}</style>');
(() => {
  const S = window.__SNAPSHOT.data, real = window.fetch.bind(window);
  const reply = (body, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
  window.fetch = (u, o) => {
    const k = String(u).replace(/^.*?(?=\\/api\\/|\\/(?:artifact-)?card\\.svg)/, '');
    if (k in S) return reply(S[k]);
    if (k.startsWith('/api/calc')) return reply({ snapshot: true, note: 'The Υ calculator needs the live receiver.' });
    if (k.startsWith('/api/submit')) return reply({ error: 'Submitting is disabled in a shared snapshot.' }, 403);
    if (k.startsWith('/api/')) return reply({}, 404);
    return real(u, o);
  };
  document.addEventListener('DOMContentLoaded', () => {
    const b = document.createElement('div');
    b.textContent = '${demo ? 'Demo snapshot of one real operator' : 'Snapshot'} · exported ' + new Date(window.__SNAPSHOT.exportedAt).toLocaleString() + ' · live dashboard runs on the operator\\'s machine';
    b.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:9999;padding:4px 10px;font:11px ui-monospace,monospace;background:#111;color:#9aa;border-top:1px solid #333;text-align:center';
    document.body.appendChild(b);
  });
})();
</script>`;

let html = fs.readFileSync(path.join(here, 'dashboard.html'), 'utf8');
html = html.replace(/<title>[^<]*<\/title>/, '<title>SigRank OTel Snapshot</title>');
html = html.replace('<head>', `<head>\n${shim}`);
// Kill the live pollers and the card/submit buttons' live links; the shim already answers the fetches.
html = html.replace(/setInterval\([^;]*;/g, '');

if (demo) {
  // Leak scan over everything that will be written. Aggregates carry none of these; a hit aborts the export.
  const blob = JSON.stringify(snap) + Object.values(cards).join('');
  const bad = [[/[\w.+-]+@[\w-]+\.[\w.]+/, 'email'], [/\/(Users|home)\//, 'home path'], [new RegExp(USER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), 'user name'],
    [/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, 'uuid'], [/"(prompt|prompt_text|session\.id|sessionId|sid|cwd|path)":/, 'prompt/session/path key']]
    .map(([re, n]) => [n, blob.match(re)?.[0]]).filter(([, m]) => m);
  if (bad.length) { console.error('Demo leak scan failed, nothing written:', bad.map(([n, m]) => `${n}: ${m}`).join('; ')); process.exit(1); }
}
fs.mkdirSync(outDir, { recursive: true });
for (const [d, svg] of Object.entries(cards)) fs.writeFileSync(path.join(outDir, `artifact-card-${d}.svg`), svg);
fs.writeFileSync(path.join(outDir, 'index.html'), html);
if (!demo) {
// Artifact variant: no document wrapper (the host supplies it), title first so it is found, data last.
const src = fs.readFileSync(path.join(here, 'dashboard.html'), 'utf8');
const head = src.slice(src.indexOf('<head>') + 6, src.indexOf('</head>')).replace(/<meta[^>]*>\s*/g, '').replace(/<title>[^<]*<\/title>\s*/, '');
const body = src.slice(src.indexOf('<body>') + 6, src.indexOf('</body>')).replace(/setInterval\([^;]*;/g, '');
fs.writeFileSync(path.join(outDir, 'artifact.html'), `<title>SigRank OTel Snapshot</title>\n<style>:root{color-scheme:dark}</style>\n${head}\n${shim}\n${body}`);
}
fs.writeFileSync(path.join(outDir, 'data.json'), JSON.stringify({ exportedAt, data: snap }));
const kb = (f) => Math.round(fs.statSync(path.join(outDir, f)).size / 1024);
console.error(`wrote ${outDir}/index.html (${kb('index.html')} KB), data.json (${kb('data.json')} KB), ${Object.keys(snap).length} responses`);
