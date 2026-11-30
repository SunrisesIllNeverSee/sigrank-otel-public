// Daily ledger: per-day totals (05:00 local boundary, history.mjs dayKey) kept in the same SQLite file as the row index.
// Derived data, rebuildable from the JSONL files: wipe + close() recomputes an identical ledger.
//  - A day is written once, when it closes (the clock has passed its 05:00 end), from that day's rows in (time, file) order with the
//    same accumulator history() uses. Only today (and anything dated later) stays live, read from raw rows.
//  - Week (ISO, Monday 05:00) and month rows are sums of their day rows (day order), written when the period closes.
//  - A late row for an already-closed day (backfill, clock skew) marks that day dirty; the next close() recomputes that day once and
//    drops the week/month rows containing it so they are re-summed when due. A file that is rewritten or deleted wipes the ledger.
import { dayKey, newDay, accum, DAY_END_HOUR } from './history.mjs';
import { mixSource, gradeFields } from './score.mjs';

const LEDGER_V = 1;
export const MEAS = ['requests', 'prompts', 'typed', 'input', 'output', 'cacheRead', 'cacheWrite', 'cost', 'costEst', 'added', 'removed', 'tools', 'commits'];
const pad = (n) => String(n).padStart(2, '0');
const keyOf = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const parts = (k) => k.slice(0, 10).split('-').map(Number);
const utcKey = (ms) => { const d = new Date(ms); return keyOf(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()); };
export const nextDayKey = (k) => { const [y, m, d] = parts(k); return utcKey(Date.UTC(y, m - 1, d + 1)); };
export const weekKey = (k) => { const [y, m, d] = parts(k); const u = Date.UTC(y, m - 1, d); return utcKey(u - ((new Date(u).getUTCDay() + 6) % 7) * 864e5); };  // Monday of the ISO week
export const nextWeekKey = (w) => { const [y, m, d] = parts(w); return utcKey(Date.UTC(y, m - 1, d + 7)); };
export const monthKey = (k) => k.slice(0, 7);
export const nextMonthKey = (mo) => { const [y, m] = mo.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${pad(m + 1)}`; };
// First ms of a ledger day: local midnight of its date plus the 05:00 offset (DST-safe: a day may be 23 or 25 hours long).
export const dayStartMs = (k) => { const [y, m, d] = parts(k); return new Date(y, m - 1, d).getTime() + DAY_END_HOUR * 3600e3; };

const cols = `requests INTEGER, prompts INTEGER, typed REAL, input INTEGER, output INTEGER, cacheRead INTEGER, cacheWrite INTEGER, cost REAL, costEst REAL,
  added INTEGER, removed INTEGER, tools INTEGER, commits INTEGER, first INTEGER, last INTEGER, sessions INTEGER, src TEXT, gr TEXT`;
const DDL = `
  CREATE TABLE IF NOT EXISTS day(day TEXT PRIMARY KEY, ${cols});
  CREATE TABLE IF NOT EXISTS day_model(day TEXT NOT NULL, seq INTEGER NOT NULL, model TEXT NOT NULL, n INTEGER, requests INTEGER, input INTEGER, output INTEGER, cacheRead INTEGER, cacheWrite INTEGER, cost REAL, PRIMARY KEY(day, model));
  CREATE TABLE IF NOT EXISTS day_session(day TEXT NOT NULL, sid TEXT NOT NULL, PRIMARY KEY(day, sid)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS week(week TEXT PRIMARY KEY, ndays INTEGER, ${cols}, models TEXT);
  CREATE TABLE IF NOT EXISTS month(month TEXT PRIMARY KEY, ndays INTEGER, ${cols}, models TEXT);
  CREATE TABLE IF NOT EXISTS ledger_dirty(day TEXT PRIMARY KEY);`;

export function createLedger(db, now = () => Date.now()) {
  db.exec(DDL);
  const getMeta = (k) => db.prepare(`SELECT v FROM meta WHERE k=?`).get(k)?.v;
  const setMeta = (k, v) => db.prepare(`INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)`).run(k, String(v));
  let through = '';       // every day <= through is closed and materialized (empty days have no row)
  let throughEnd = -Infinity, dirty = new Set();
  const setThrough = (k) => { through = k; throughEnd = k ? dayStartMs(nextDayKey(k)) : -Infinity; setMeta('ledger_through', k); };
  const wipe = () => {
    db.exec(`BEGIN; DELETE FROM day; DELETE FROM day_model; DELETE FROM day_session; DELETE FROM week; DELETE FROM month; DELETE FROM ledger_dirty; COMMIT;`);
    dirty = new Set(); setThrough('');
  };
  if (getMeta('ledger_v') !== String(LEDGER_V)) { wipe(); setMeta('ledger_v', LEDGER_V); }
  else { through = getMeta('ledger_through') || ''; throughEnd = through ? dayStartMs(nextDayKey(through)) : -Infinity; }

  const todayStart = () => dayStartMs(dayKey(now()));
  const OPEN = db.prepare(`SELECT ms, j FROM rows INDEXED BY rows_ms WHERE ms >= ? AND ms < ? AND ms != 0 ORDER BY ms, ord`);
  function* dayRows(k) { for (const r of db.prepare(`SELECT ms, j FROM rows INDEXED BY rows_ms WHERE ms >= ? AND ms < ? AND ms != 0 ORDER BY ms, ord`).iterate(dayStartMs(k), dayStartMs(nextDayKey(k)))) yield [r.ms, JSON.parse(r.j)]; }

  const invalidate = (k) => { db.prepare(`DELETE FROM week WHERE week=?`).run(weekKey(k)); db.prepare(`DELETE FROM month WHERE month=?`).run(monthKey(k)); };
  function materialize(k) {
    const d = newDay(); let any = false;
    for (const [ms, r] of dayRows(k)) { any = true; accum(d, ms, r); }
    db.exec('BEGIN');
    try {
      db.prepare(`DELETE FROM day WHERE day=?`).run(k); db.prepare(`DELETE FROM day_model WHERE day=?`).run(k); db.prepare(`DELETE FROM day_session WHERE day=?`).run(k);
      invalidate(k);
      if (any) {
        db.prepare(`INSERT INTO day(day, ${MEAS.join(',')}, first, last, sessions, src, gr) VALUES(?${',?'.repeat(MEAS.length + 5)})`)
          .run(k, ...MEAS.map((m) => d[m]), d.first, d.last, d.sessions.size, JSON.stringify([...d.src].sort()), JSON.stringify([...d.gr].sort()));
        const im = db.prepare(`INSERT INTO day_model(day, seq, model, n, requests, input, output, cacheRead, cacheWrite, cost) VALUES(?,?,?,?,?,?,?,?,?,?)`);
        let seq = 0; for (const m of Object.keys(d.models)) { const x = d.mm[m]; im.run(k, seq++, m, d.models[m], x.requests, x.input, x.output, x.cacheRead, x.cacheWrite, x.cost); }
        const is = db.prepare(`INSERT INTO day_session(day, sid) VALUES(?,?)`); for (const sid of d.sessions) is.run(k, String(sid));
      }
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
  }

  // Write every day that has closed since the last call (once each), recompute dirty days, then close due weeks and months.
  function close() {
    const today = dayKey(now()), tStart = todayStart();
    let changed = false;
    if (dirty.size === 0) for (const r of db.prepare(`SELECT day FROM ledger_dirty`).all()) dirty.add(r.day);
    for (const k of [...dirty].sort()) { if (k < today) { materialize(k); changed = true; } db.prepare(`DELETE FROM ledger_dirty WHERE day=?`).run(k); dirty.delete(k); }
    const yesterday = dayKey(tStart - 1);
    if (through < yesterday) {
      let pos = through ? dayStartMs(nextDayKey(through)) : -9e15;
      for (;;) {
        const next = db.prepare(`SELECT min(ms) AS m FROM rows WHERE ms >= ? AND ms < ? AND ms != 0`).get(pos, tStart).m;
        if (next == null) break;
        const k = dayKey(next); materialize(k); changed = true; pos = dayStartMs(nextDayKey(k));
      }
      setThrough(yesterday);
    }
    if (changed || today !== periodsFor) { closePeriods(today); periodsFor = today; }
  }

  const sumDays = (ds, sessions) => {
    const t = { ndays: ds.length, first: 0, last: 0, src: new Set(), gr: new Set(), models: new Map(), sessions };
    for (const m of MEAS) t[m] = 0;
    for (const d of ds) {
      for (const m of MEAS) t[m] += d[m];
      t.first = t.first ? Math.min(t.first, d.first) : d.first; t.last = Math.max(t.last, d.last);
      for (const x of d.src) t.src.add(x); for (const x of d.gr) t.gr.add(x);
      for (const [m, n] of Object.entries(d.models)) t.models.set(m, (t.models.get(m) || 0) + n);
    }
    return t;
  };
  const bucketOf = (row, models) => {
    const d = newDay(); for (const m of MEAS) d[m] = row[m];
    d.first = row.first; d.last = row.last; d.sessions = { size: row.sessions }; d.src = new Set(JSON.parse(row.src)); d.gr = new Set(JSON.parse(row.gr));
    for (const x of models) { d.models[x.model] = x.n; d.mm[x.model] = { requests: x.requests, input: x.input, output: x.output, cacheRead: x.cacheRead, cacheWrite: x.cacheWrite, cost: x.cost }; }
    return d;
  };
  const allClosed = () => {
    const mrows = db.prepare(`SELECT * FROM day_model ORDER BY day, seq`).all(), by = new Map();
    for (const x of mrows) (by.get(x.day) || by.set(x.day, []).get(x.day)).push(x);
    return db.prepare(`SELECT * FROM day ORDER BY day`).all().map((r) => ({ key: r.day, d: bucketOf(r, by.get(r.day) || []) }));
  };
  const distinct = (lo, hi) => db.prepare(`SELECT DISTINCT sid FROM day_session WHERE day >= ? AND day < ?`).all(lo, hi).map((r) => r.sid);
  const store = (table, key, t) => db.prepare(`INSERT OR REPLACE INTO ${table}(${table}, ndays, ${MEAS.join(',')}, first, last, sessions, src, gr, models) VALUES(?,?${',?'.repeat(MEAS.length + 6)})`)
    .run(key, t.ndays, ...MEAS.map((m) => t[m]), t.first, t.last, t.sessions, JSON.stringify([...t.src].sort()), JSON.stringify([...t.gr].sort()), JSON.stringify([...t.models]));
  let periodsFor = '';
  function closePeriods(today) {
    const days = allClosed();
    const wk = new Map(), mo = new Map();
    for (const x of days) { const w = weekKey(x.key), m = monthKey(x.key); (wk.get(w) || wk.set(w, []).get(w)).push(x); (mo.get(m) || mo.set(m, []).get(m)).push(x); }
    const haveW = new Set(db.prepare(`SELECT week FROM week`).all().map((r) => r.week)), haveM = new Set(db.prepare(`SELECT month FROM month`).all().map((r) => r.month));
    db.exec('BEGIN');
    try {
    for (const [w, xs] of wk) if (!haveW.has(w) && nextWeekKey(w) <= today) store('week', w, sumDays(xs.map((x) => x.d), distinct(xs[0].key, nextDayKey(xs[xs.length - 1].key)).length));
    for (const [m, xs] of mo) if (!haveM.has(m) && `${nextMonthKey(m)}-01` <= today) store('month', m, sumDays(xs.map((x) => x.d), distinct(xs[0].key, nextDayKey(xs[xs.length - 1].key)).length));
    db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
  }

  // Hooks for the row importer: a row landing in an already-closed day marks it dirty.
  const noteRow = (ms) => { if (ms !== 0 && ms < throughEnd) dirty.add(dayKey(ms)); };
  const flushDirty = () => { if (!dirty.size) return; const s = db.prepare(`INSERT OR IGNORE INTO ledger_dirty(day) VALUES(?)`); for (const k of dirty) s.run(k); };

  // Today's (and later) days from raw rows, live.
  const openDays = () => {
    const days = new Map();
    for (const r of db.prepare(`SELECT ms, j FROM rows INDEXED BY rows_ms WHERE ms >= ? AND ms != 0 ORDER BY ms, ord`).iterate(todayStart())) {
      const k = dayKey(r.ms); const d = days.get(k) || days.set(k, newDay()).get(k); accum(d, r.ms, JSON.parse(r.j));
    }
    return days;
  };

  const rowOut = (unit, key, t, open) => {
    const models = [...t.models].sort((p, q) => q[1] - p[1]).map(([m, n]) => ({ m, n }));
    return { [unit]: key, source: mixSource(t.src), ...gradeFields(t.gr), first: t.first, last: t.last, requests: t.requests, prompts: t.prompts, typed: t.typed,
      input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite, total: t.input + t.output + t.cacheRead + t.cacheWrite,
      cost: t.cost, costEst: t.costEst, added: t.added, removed: t.removed, tools: t.tools, commits: t.commits, sessions: t.sessions, models, open };
  };
  // Stored totals for unit = day | week | month (closed periods from the tables, the current period = closed days + live days).
  function periods(unit, from = '', to = '￿') {
    close();
    const out = [];
    const fromRow = (r, models) => ({ ndays: r.ndays ?? 1, ...Object.fromEntries(MEAS.map((m) => [m, r[m]])), first: r.first, last: r.last, sessions: r.sessions,
      src: new Set(JSON.parse(r.src)), gr: new Set(JSON.parse(r.gr)), models });
    if (unit === 'day') {
      const by = new Map(); for (const x of db.prepare(`SELECT * FROM day_model ORDER BY day, seq`).all()) (by.get(x.day) || by.set(x.day, []).get(x.day)).push([x.model, x.n]);
      for (const r of db.prepare(`SELECT * FROM day ORDER BY day`).all()) out.push(rowOut('day', r.day, fromRow(r, new Map(by.get(r.day) || [])), false));
      for (const [k, d] of openDays()) out.push(rowOut('day', k, { ...d, sessions: d.sessions.size, models: new Map(Object.entries(d.models)) }, true));
    } else {
      const tbl = unit === 'week' ? 'week' : 'month', keyFn = unit === 'week' ? weekKey : monthKey;
      for (const r of db.prepare(`SELECT * FROM ${tbl} ORDER BY ${tbl}`).all()) out.push(rowOut(unit, r[tbl], fromRow(r, new Map(JSON.parse(r.models))), false));
      // periods not yet closed: their closed days + the live days
      const done = new Set(out.map((x) => x[unit])), groups = new Map();
      for (const x of allClosed()) { const k = keyFn(x.key); if (!done.has(k)) (groups.get(k) || groups.set(k, { ds: [], sid: new Set(), lo: x.key, hi: x.key }).get(k)).ds.push(x.d), groups.get(k).hi = x.key; }
      const od = openDays();
      for (const [k, d] of od) { const g = keyFn(k); if (!done.has(g)) (groups.get(g) || groups.set(g, { ds: [], sid: new Set() }).get(g)).ds.push(d); }
      for (const [g, v] of groups) {
        const sid = new Set(v.lo ? distinct(v.lo, nextDayKey(v.hi)) : []);
        for (const [k, d] of od) if (keyFn(k) === g) for (const s of d.sessions) sid.add(String(s));
        out.push(rowOut(unit, g, sumDays(v.ds, sid.size), true));
      }
      out.sort((a, b) => (a[unit] < b[unit] ? -1 : 1));
    }
    return out.filter((x) => x[unit] >= from && x[unit] <= to);
  }

  return { close, wipe, noteRow, flushDirty, dayRows, closedDays: allClosed, openStart: todayStart, periods,
    get through() { return through; },
    dump: () => Object.fromEntries(['day', 'day_model', 'day_session', 'week', 'month'].map((t) => [t, db.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).all()])) };
}
