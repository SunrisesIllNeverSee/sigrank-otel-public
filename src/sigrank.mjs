// The owner's SigRank numbers, computed by sigrank itself (tokenpull + token-cascade), not re-derived here.
// Refreshed in the background every 5 min; the dashboard shows these as the primary row.
// tokenpull() re-reads every local transcript (~1.2 GB peak, ~7 s CPU), so it runs in a
// short-lived child process: its memory goes back to the OS when the child exits instead of
// staying in the receiver's heap.
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.mjs';
import { cascade } from './score.mjs';

const WIN = { 1: '7d', 7: '7d', 30: '30d', 90: '90d', 0: 'all' };
let state = { at: 0, windows: null, error: null }; let running = false;

async function refresh() {
  if (running || !loadConfig().mcpPath) return; running = true;
  try {
    const r = await runChild(`${loadConfig().mcpPath}/tokenpull.mjs`);
    state = { at: Date.now(), error: null, windows: Object.fromEntries(r.windows.map((w) => [w.window, w])) };
  } catch (e) { state = { ...state, error: e.message }; console.error(`[sigrank] ${e.message}`); }
  finally { running = false; }
}
function runChild(modPath) {
  const code = `const { tokenpull } = await import(${JSON.stringify(pathToFileURL(modPath).href)});
const r = await tokenpull(); process.stdout.write(JSON.stringify({ windows: r.windows }));`;
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ['--input-type=module', '-e', code], { maxBuffer: 64 << 20, timeout: 180e3 }, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr || err.message).trim().split('\n').pop()));
      try { resolve(JSON.parse(stdout)); } catch (e) { reject(e); }
    });
  });
}
refresh(); setInterval(refresh, 300e3).unref();

// Same row shape as score.mjs boardRow so the dashboard renders it unchanged.
export function sigrankRow(days) {
  const win = WIN[days] ?? '7d', w = state.windows?.[win];
  if (!w) return { window: win, row: null, error: state.error, at: state.at };
  const p = w.pillars, c = cascade(p.input, p.output, p.cacheCreate, p.cacheRead), total = c.pillars.total;
  const wd = { '7d': 7, '30d': 30, '90d': 90 }[win];
  // grade: sigrank computes the row; inputs: where its pillars come from (tokenpull reads local logs).
  return { window: win, at: state.at, error: state.error, messages: w.messages, grade: 'computed', inputs: 'logged', pipeline: 'computed · logs',
    t: { output: p.output, cacheRead: p.cacheRead, cacheWrite: p.cacheCreate, requests: w.messages, cost: 0 },
    row: { ...c, input: p.input, total, perDay: wd ? total / wd : null, scaleV: total > 0 ? Math.log10(total) : 0,
      construction: p.cacheRead > 0 ? p.cacheCreate / p.cacheRead : 0, costPer1M: 0,
      hitRate: (p.cacheRead + p.cacheCreate + p.input) > 0 ? p.cacheRead / (p.cacheRead + p.cacheCreate + p.input) : 0,
      cio: `${(p.cacheRead / Math.max(p.input, 1)).toFixed(1)}:1:${(p.output / Math.max(p.input, 1)).toFixed(2)}` } };
}
