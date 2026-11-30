// All-time history views (ignore the window selector): BlitzStars-style daily sessions log + Recent Milestones.
// A "day" ends at 05:00 the next morning, so late-night work counts toward the evening it started.
import { cascade, typedTokens, rowSource, mixSource, isHarness, rowGrade, gradeFields, byTime } from './score.mjs';
import { rowCostEst } from './pricing.mjs';

const DAY_END_HOUR = 5;
const msOf = (r) => Number(BigInt(r.time || r.end || 0) / 1000000n) || Date.parse(r.attrs?.['event.timestamp'] || '') || 0;
const dayKey = (ms) => {
  const d = new Date(ms - DAY_END_HOUR * 3600e3);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const blank = () => ({ requests: 0, prompts: 0, typed: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, costEst: 0,
  added: 0, removed: 0, tools: 0, commits: 0, models: {}, sessions: new Set(), src: new Set(), gr: new Set(), first: 0, last: 0 });
const tokens = (t) => t.input + t.output + t.cacheRead + t.cacheWrite;
const score = (t) => (t.input > 0 || t.output > 0 ? cascade(t.input, t.output, t.cacheWrite, t.cacheRead) : null);

const TOTAL_STEPS = [1e6, 1e7, 1e8, 1e9, 5e9, 1e10, 5e10, 1e11];
const MODEL_TOKEN_STEPS = [1e8, 1e9, 1e10];
const COUNT_STEPS = { requests: [1e3, 1e4, 5e4, 1e5], prompts: [100, 1000, 5000], tools: [1e4, 1e5], commits: [10, 100, 1000] };
const STREAKS = [7, 14, 30, 60, 100, 365];
const big = (n) => (n >= 1e9 ? `${+(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${+(n / 1e3).toFixed(1)}K` : `${n}`);

// ---- one row -> one day bucket (shared by history(), the daily ledger and the open-day scan, so every path sums in the same order) ----
export const newDay = () => ({ ...blank(), mm: {} });
// Adds row r (time ms) to day bucket d; returns the event the milestone scan needs (api / prompt / tool / commit) or null.
export function accum(d, ms, r) {
  const a = r.attrs || {};
  d.first ||= ms; d.last = ms; d.src.add(rowSource(r)); d.gr.add(rowGrade(r)); if (a['session.id']) d.sessions.add(a['session.id']);
  if (r.name === 'claude_code.api_request' && !isHarness(a.query_source)) {
    const x = { i: +a.input_tokens || 0, o: +a.output_tokens || 0, cr: +a.cache_read_tokens || 0, cw: +a.cache_creation_tokens || 0 };
    const n = x.i + x.o + x.cr + x.cw; const m = (a.model || 'unknown').replace('claude-', ''), ce = rowCostEst(a), cost = +a.cost_usd || 0;
    d.requests++; d.input += x.i; d.output += x.o; d.cacheRead += x.cr; d.cacheWrite += x.cw; d.cost += cost; d.costEst += ce;
    d.models[m] = (d.models[m] || 0) + n;
    const mm = d.mm[m] ??= { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
    mm.requests++; mm.input += x.i; mm.output += x.o; mm.cacheRead += x.cr; mm.cacheWrite += x.cw; mm.cost += cost;
    return { k: 'api', x, n, m };
  } else if (r.name === 'claude_code.user_prompt') {
    const t = typedTokens(+a.prompt_length || 0); d.prompts++; d.typed += t; return { k: 'prompt' };
  } else if (r.name === 'claude_code.tool_result') {
    d.tools++; return { k: 'tool' };
  } else if (r.name === 'claude_code.lines_of_code.count') {
    d[a.type === 'removed' ? 'removed' : 'added'] += Number(r.value) || 0;
  } else if (r.name === 'claude_code.commit.count') {
    const v = Number(r.value) || 0; d.commits += v; return { k: 'commit', v };
  }
  return null;
}
export { dayKey, DAY_END_HOUR };

let memo = { n: -1, out: null };
// rows with a .ledger (SQLite store): closed days come from the daily ledger and only days where a milestone step is crossed are re-read
// from raw rows; today (and anything later) is read raw. Plain arrays take the all-raw path. Both give identical output.
export function history(rows) {
  if (rows.length === memo.n) return memo.out;
  const days = new Map(); const st = { run: { requests: 0, prompts: 0, tools: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, runModel: {}, commits: 0 };
  const ms_ = [];
  const push = (ms, kind, label, detail = '') => ms_.push({ ms, kind, label, detail });
  const cross = (before, after, steps) => steps.filter((s) => before < s && after >= s);
  const run = st.run;

  const mile = (ms, ev) => {
    if (ev.k === 'api') {
      const { x, n, m } = ev;
      run.requests++; run.input += x.i; run.output += x.o; run.cacheRead += x.cr; run.cacheWrite += x.cw;
      const before = tokens(run) - n;
      for (const s of cross(before, before + n, TOTAL_STEPS)) push(ms, 'tokens', `${big(s)} tokens`, 'all-time Σ');
      for (const s of cross(run.requests - 1, run.requests, COUNT_STEPS.requests)) push(ms, 'count', `${big(s)} requests`);
      const rm = st.runModel[m] ??= { n: 0, req: 0 };
      if (!rm.req) push(ms, 'first', `First ${m}`, 'new model');
      rm.req++; for (const s of cross(rm.n, rm.n + n, MODEL_TOKEN_STEPS)) push(ms, 'tokens', `${big(s)} on ${m}`); rm.n += n;
    } else if (ev.k === 'prompt') {
      run.prompts++;
      for (const s of cross(run.prompts - 1, run.prompts, COUNT_STEPS.prompts)) push(ms, 'count', `${big(s)} prompts`);
    } else if (ev.k === 'tool') {
      run.tools++;
      for (const s of cross(run.tools - 1, run.tools, COUNT_STEPS.tools)) push(ms, 'count', `${big(s)} tool calls`);
    } else {
      for (const s of cross(st.commits, st.commits + ev.v, COUNT_STEPS.commits)) push(ms, 'count', `${big(s)} commits`);
      st.commits += ev.v;
    }
  };
  const feedRaw = (evs) => {
    for (const [ms, r] of evs) {
      const k = dayKey(ms); const d = days.get(k) || days.set(k, newDay()).get(k);
      const ev = accum(d, ms, r); if (ev) mile(ms, ev);
    }
  };
  // A closed day only needs its rows again when one of its totals crosses a milestone step, or it holds the first request of a model.
  const needsScan = (d) => {
    const before = tokens(run);
    if (cross(before, before + d.input + d.output + d.cacheRead + d.cacheWrite, TOTAL_STEPS).length) return true;
    if (cross(run.requests, run.requests + d.requests, COUNT_STEPS.requests).length || cross(run.prompts, run.prompts + d.prompts, COUNT_STEPS.prompts).length ||
      cross(run.tools, run.tools + d.tools, COUNT_STEPS.tools).length || cross(st.commits, st.commits + d.commits, COUNT_STEPS.commits).length) return true;
    for (const m of Object.keys(d.models)) {
      const rm = st.runModel[m];
      if ((!rm || !rm.req) && d.mm[m].requests > 0) return true;
      if (cross(rm ? rm.n : 0, (rm ? rm.n : 0) + d.models[m], MODEL_TOKEN_STEPS).length) return true;
    }
    return false;
  };
  const applyDay = (d) => {
    run.requests += d.requests; run.prompts += d.prompts; run.tools += d.tools; run.input += d.input; run.output += d.output;
    run.cacheRead += d.cacheRead; run.cacheWrite += d.cacheWrite; st.commits += d.commits;
    for (const m of Object.keys(d.models)) { const rm = st.runModel[m] ??= { n: 0, req: 0 }; rm.n += d.models[m]; rm.req += d.mm[m].requests; }
  };

  const L = rows.ledger;
  if (L) {
    L.close();
    for (const { key, d } of L.closedDays()) {
      days.set(key, d);
      if (needsScan(d)) { for (const [ms, r] of L.dayRows(key)) { const ev = accum(newDay(), ms, r); if (ev) mile(ms, ev); } }
      else applyDay(d);
    }
    feedRaw(rows.byTime(L.openStart()));
  } else feedRaw(byTime(rows));

  // Day-level milestones: personal bests, class promotions, streaks.
  const dailies = []; const best = { output: 0, y: 0, requests: 0, lines: 0, tokens: 0 };
  const cum = blank(); let cls = null; let streak = 0; let prevDate = null;
  for (const [k, d] of [...days.entries()].sort()) {
    if (!d.requests && !d.prompts) continue;
    const s = score(d); const lines = d.added + d.removed; const tk = tokens(d);
    const row = { day: k, source: mixSource(d.src), ...gradeFields(d.gr), ms: d.last, requests: d.requests, prompts: d.prompts, typed: d.typed, input: d.input, output: d.output,
      cacheRead: d.cacheRead, cacheWrite: d.cacheWrite, total: tk, cost: d.cost, costEst: d.costEst, added: d.added, removed: d.removed, tools: d.tools,
      commits: d.commits, sessions: d.sessions.size, activeMin: (d.last - d.first) / 60000,
      models: Object.entries(d.models).sort((p, q) => q[1] - p[1]).map(([m, n]) => ({ m, n })),
      yield: s?.yield ?? null, cls: s?.class ?? null, cio: d.input ? `${(d.cacheRead / d.input).toFixed(0)}:1:${(d.output / d.input).toFixed(2)}` : '—' };
    dailies.push(row);
    const seasoned = dailies.length > 3;  // don't celebrate "bests" on day one
    const pb = (key, v, label, fmt) => { if (seasoned && v > best[key] && best[key] > 0) push(d.last, 'best', label, `${fmt(v)} · prev ${fmt(best[key])}`); best[key] = Math.max(best[key], v); };
    pb('tokens', tk, 'Best day · Σ tokens', big); pb('output', d.output, 'Best day · output', big);
    pb('requests', d.requests, 'Best day · requests', big); pb('lines', lines, 'Best day · lines changed', big);
    if (s && d.prompts >= 5) pb('y', s.yield, 'Best day · Υ', (v) => (v >= 1e4 ? `${(v / 1e3).toFixed(1)}K` : v.toFixed(1)));
    // Running class (all-time to date; score() reads logged input, so it must accumulate).
    for (const f of ['typed', 'input', 'output', 'cacheRead', 'cacheWrite']) cum[f] += d[f];
    const c = score(cum)?.class;
    if (c && cls && c !== cls) push(d.last, 'class', `Class → ${c}`, `from ${cls}`);
    if (c) cls = c;
    // Streak of consecutive session-days.
    const date = new Date(`${k}T12:00:00`);
    streak = prevDate && Math.round((date - prevDate) / 864e5) === 1 ? streak + 1 : 1; prevDate = date;
    if (STREAKS.includes(streak)) push(d.last, 'streak', `${streak}-day streak`);
  }

  memo = { n: rows.length, out: { dailies: dailies.reverse().slice(0, 180), milestones: ms_.sort((p, q) => q.ms - p.ms).slice(0, 200), dayEndsHour: DAY_END_HOUR } };
  return memo.out;
}
