// Daily ledger checks: 05:00 boundary, ISO week, DST days, close-once, late rows, week/month == sum of days, rebuild == incremental,
// ledger-backed history() == all-raw history(). Runs in America/New_York so the DST days are real.
process.env.TZ = 'America/New_York';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { openStore } from '../src/db.mjs';
import { dayKey } from '../src/history.mjs';
import { dayStartMs, nextDayKey, weekKey, monthKey, MEAS } from '../src/ledger.mjs';
const histA = (await import('../src/history.mjs?ledger')).history, histB = (await import('../src/history.mjs?raw')).history;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-test-'));
const out = path.join(dir, 'otel.jsonl'), hist = path.join(dir, 'backfill.jsonl'), dbPath = path.join(dir, 'otel.sqlite');
const L = (y, m, d, h = 12, mi = 0, s = 0, ms = 0) => new Date(y, m - 1, d, h, mi, s, ms).getTime();   // local wall clock -> ms
let clock = L(2026, 10, 1);
const open = () => openStore({ dbPath, history: hist, out, now: () => clock });
let n = 0;
const api = (ms, o = {}) => ({ kind: 'logs', name: 'claude_code.api_request', time: String(BigInt(ms) * 1_000_000n),
  attrs: { 'session.id': o.sid || 's1', model: o.model || 'claude-opus-x', input_tokens: o.i ?? 10, output_tokens: o.o ?? 5, cache_read_tokens: o.cr ?? 100, cache_creation_tokens: 1, cost_usd: o.cost ?? 0.1 + (n++ % 7) / 10, query_source: 'main' } });
const prompt = (ms, sid = 's1') => ({ kind: 'logs', name: 'claude_code.user_prompt', time: String(BigInt(ms) * 1_000_000n), attrs: { 'session.id': sid, prompt_length: 300 } });
const lines = (rs) => rs.map((r) => JSON.stringify(r) + '\n').join('');
const dayOf = (s, k) => s.ledger.dump().day.find((r) => r.day === k);

// ---- 05:00 boundary, ISO week, DST arithmetic ----
assert.equal(dayKey(L(2026, 10, 14, 4, 59, 59, 999)), '2026-10-13'); assert.equal(dayKey(L(2026, 10, 14, 5)), '2026-10-14');
assert.equal(weekKey('2026-11-01'), '2026-10-26', 'Sunday belongs to the week of the previous Monday'); assert.equal(weekKey('2026-11-02'), '2026-11-02');
assert.equal(weekKey('2026-12-31'), '2026-12-28'); assert.equal(monthKey('2026-10-31'), '2026-10'); assert.equal(nextDayKey('2026-12-31'), '2027-01-01');
for (const [k, hours] of [['2026-11-01', 25], ['2026-03-08', 23], ['2026-10-13', 24]]) {
  const lo = dayStartMs(k), hi = dayStartMs(nextDayKey(k));
  assert.equal((hi - lo) / 36e5, hours, `${k} is ${hours}h long`);
  assert.equal(dayKey(lo), k); assert.equal(dayKey(lo - 1), dayKey(lo - 1) === k ? 'x' : dayKey(lo - 1)); assert.notEqual(dayKey(lo - 1), k);
  for (let t = lo; t < hi; t += 36e5 / 2) assert.equal(dayKey(t), k); assert.notEqual(dayKey(hi), k); assert.equal(dayKey(hi - 1), k);
}

// ---- data: Oct/Nov 2026 (a week boundary at Mon 10-26, DST end 11-01) ----
const msOfRow = (r) => Number(BigInt(r.time) / 1000000n);
const expect = (rows) => { const by = new Map(); for (const r of rows) { if (r.name !== 'claude_code.api_request') continue; const k = dayKey(msOfRow(r)); by.set(k, (by.get(k) || 0) + 1); } return by; };
const T = [
  api(L(2026, 10, 25, 4, 59, 59, 999), { sid: 'a' }), api(L(2026, 10, 25, 5), { sid: 'a' }),
  api(L(2026, 10, 26, 3), { sid: 'b' }), api(L(2026, 10, 26, 10), { sid: 'b', model: 'claude-sonnet-x' }), prompt(L(2026, 10, 26, 11), 'b'),
  api(L(2026, 10, 31, 23), { sid: 'c' }), api(L(2026, 11, 1, 1, 30), { sid: 'c' }), api(L(2026, 11, 1, 4, 30), { sid: 'c' }),
  api(L(2026, 11, 1, 6), { sid: 'd', i: 700000 }), api(L(2026, 11, 2, 6), { sid: 'd', i: 700000, model: 'claude-haiku-x' }),   // crosses 1M tokens: exercised by the history check
  api(L(2026, 11, 3, 6), { sid: 'e' }),
];
fs.writeFileSync(hist, ''); fs.writeFileSync(out, lines(T));
clock = L(2026, 11, 3, 7);                       // 11-03 is "today": live, not in the ledger
let s = open(); s.syncAll(); s.ledger.close();
const D = () => s.ledger.dump(), keys = (t) => D()[t].map((r) => r.day || r.week || r.month);
const want = expect(T); want.delete(dayKey(clock));
assert.deepEqual(keys('day'), [...want.keys()].sort(), 'every closed day with rows, none for today');
for (const [k, c] of want) assert.equal(D().day.find((r) => r.day === k).requests, c, `${k} request count (05:00 boundary, DST day)`);
assert.ok(!D().day.some((r) => r.day === dayKey(clock)));
assert.deepEqual(keys('week'), ['2026-10-19', '2026-10-26'].filter((w) => w < '2026-11-03'), 'a week is stored once it has closed (Monday 05:00 after its Sunday)');
assert.deepEqual(keys('month'), ['2026-10'], 'October closed after 11-01 05:00; November is still open');

// ---- week / month == sum of their days (same order, exact) ----
const sumOf = (rows) => { const t = Object.fromEntries(MEAS.map((m) => [m, 0])); for (const r of rows) for (const m of MEAS) t[m] += r[m]; return t; };
const check = () => {
  const d = D();
  for (const w of d.week) { const ds = d.day.filter((r) => weekKey(r.day) === w.week), sm = sumOf(ds); for (const m of MEAS) assert.equal(w[m], sm[m], `week ${w.week} ${m}`);
    assert.equal(w.sessions, new Set(d.day_session.filter((x) => weekKey(x.day) === w.week).map((x) => x.sid)).size); assert.equal(w.ndays, ds.length); }
  for (const o of d.month) { const ds = d.day.filter((r) => monthKey(r.day) === o.month), sm = sumOf(ds); for (const m of MEAS) assert.equal(o[m], sm[m], `month ${o.month} ${m}`);
    assert.equal(o.sessions, new Set(d.day_session.filter((x) => monthKey(x.day) === o.month).map((x) => x.sid)).size); }
};
check();
// the endpoint view: closed periods stored, the current one = closed days + live today
const pw = s.ledger.periods('week'), po = s.ledger.periods('month'), pd = s.ledger.periods('day');
assert.equal(pd.at(-1).day, '2026-11-03'); assert.equal(pd.at(-1).open, true); assert.equal(pd.at(-1).requests, 1);
assert.equal(pw.at(-1).week, '2026-11-02'); assert.equal(pw.at(-1).open, true);
assert.equal(pw.at(-1).requests, pd.filter((x) => x.day >= '2026-11-02').reduce((a, x) => a + x.requests, 0));
assert.equal(po.at(-1).month, '2026-11'); assert.equal(po.at(-1).requests, pd.filter((x) => x.day >= '2026-11-01').reduce((a, x) => a + x.requests, 0));
assert.equal(po.find((x) => x.month === '2026-10').open, false);
assert.deepEqual(s.ledger.periods('day', '2026-11-01', '2026-11-02').map((x) => x.day), ['2026-11-01', '2026-11-02']);

// ---- a day closes exactly once ----
const before = JSON.stringify(D());
s.ledger.db; s.db.exec(`UPDATE day SET requests = 999 WHERE day = '2026-10-26'`);
s.ledger.close(); s.ledger.close();
assert.equal(D().day.find((r) => r.day === '2026-10-26').requests, 999, 'a closed day is not recomputed');
s.db.exec(`UPDATE day SET requests = ${want.get('2026-10-26')} WHERE day = '2026-10-26'`); assert.equal(JSON.stringify(D()), before);
// restart: nothing re-materialized
s.close(); s = open(); s.syncAll(); s.db.exec(`UPDATE day SET requests = 998 WHERE day = '2026-10-26'`); s.ledger.close();
assert.equal(D().day.find((r) => r.day === '2026-10-26').requests, 998, 'still not recomputed after a restart');
s.db.exec(`UPDATE day SET requests = ${want.get('2026-10-26')} WHERE day = '2026-10-26'`);

// ---- ledger-backed history() == all-raw history() ----
const same = () => assert.equal(JSON.stringify(histA(s.rows)), JSON.stringify(histB([...s.rows])), 'ledger history equals raw history');
same(); assert.ok(histA(s.rows).milestones.some((m) => /1M tokens/.test(m.label)));

// ---- late rows: marks the closed day dirty, recomputed once; week/month re-summed ----
fs.appendFileSync(out, lines([api(L(2026, 10, 27, 12), { sid: 'late' })]));
s.syncFile(out); assert.equal(s.db.prepare(`SELECT count(*) AS n FROM ledger_dirty`).get().n, 1);
s.ledger.close();
assert.equal(s.db.prepare(`SELECT count(*) AS n FROM ledger_dirty`).get().n, 0);
assert.equal(D().day.find((r) => r.day === '2026-10-27').requests, 1); check();
assert.equal(D().week.find((r) => r.week === '2026-10-26').requests, sumOf(D().day.filter((r) => weekKey(r.day) === '2026-10-26')).requests);
same();
// a late row for a day that had no rows at all (empty past day) is picked up too
fs.appendFileSync(out, lines([api(L(2026, 10, 29, 12), { sid: 'late2' })])); s.syncFile(out); s.ledger.close();
assert.equal(D().day.find((r) => r.day === '2026-10-29').requests, 1); check(); same();
// a late row for today stays live, no dirtiness
fs.appendFileSync(out, lines([api(L(2026, 11, 3, 6, 30))])); s.syncFile(out); assert.equal(s.db.prepare(`SELECT count(*) AS n FROM ledger_dirty`).get().n, 0);

// ---- clock moves on: today closes once, the November month stays open until Dec 1 05:00, weeks close on Monday 05:00 ----
clock = L(2026, 11, 4, 6); s.ledger.close();
assert.ok(D().day.some((r) => r.day === '2026-11-03')); assert.deepEqual(keys('week'), ['2026-10-19', '2026-10-26', '2026-11-02'].filter((w) => w <= '2026-10-26'));
clock = L(2026, 11, 9, 4, 59); s.ledger.close(); assert.ok(!keys('week').includes('2026-11-02'), 'week of 11-02 closes at Monday 11-09 05:00, not before');
clock = L(2026, 11, 9, 5, 0); s.ledger.close(); assert.ok(keys('week').includes('2026-11-02')); check();
clock = L(2026, 12, 1, 5); s.ledger.close(); assert.ok(keys('month').includes('2026-11')); check();

// ---- rebuild from scratch == incremental ----
const incr = JSON.stringify(D()); s.ledger.wipe(); assert.equal(D().day.length, 0); s.ledger.close(); assert.equal(JSON.stringify(D()), incr, 'wipe + close reproduces the ledger');
s.close(); for (const x of ['', '-wal', '-shm']) fs.rmSync(dbPath + x, { force: true });
s = open(); s.syncAll(); s.ledger.close(); assert.equal(JSON.stringify(D()), incr, 'DB rebuilt from JSONL gives the same ledger');
same();
// a rewritten data file wipes the ledger; it is rebuilt on the next close
const kept = fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).slice(0, 5); fs.writeFileSync(out, kept.map((l) => l + '\n').join(''));
s.syncAll(); assert.equal(D().day.length, 0); s.ledger.close();
assert.equal(D().day.reduce((a, r) => a + r.requests, 0), kept.filter((l) => JSON.parse(l).name === 'claude_code.api_request').length); check();
s.close(); fs.rmSync(dir, { recursive: true, force: true });
console.log('ok (ledger)');
