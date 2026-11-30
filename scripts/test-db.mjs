// SQLite index checks: incremental import (append, partial line, restart, rotate, rewrite), rebuild == incremental, order == old reader.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { openStore } from '../src/db.mjs';
import { reader, rotate } from '../src/store.mjs';
import { forget } from '../src/score.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-test-'));
const out = path.join(dir, 'otel.jsonl'), hist = path.join(dir, 'backfill.jsonl'), dbPath = path.join(dir, 'otel.sqlite');
const T0 = 1_790_000_000_000;  // ms, 2026-09-21
const row = (i, ms = T0 + i * 1000, extra = {}) => ({ kind: 'logs', name: 'claude_code.api_request', time: String(BigInt(ms) * 1_000_000n),
  attrs: { 'session.id': `s${i % 3}`, model: 'm', input_tokens: i, output_tokens: 2, query_source: 'main', junk: 'x', request_id: `r${i}`, ...extra }, res: { a: 1 } });
const line = (r) => JSON.stringify(r) + '\n';
const open = () => openStore({ dbPath, history: hist, out });
const snap = (s) => JSON.stringify(s.dump().map(({ ord, ms, sid, name, model, bf, j }) => [ord, ms, sid, name, model, bf, j]));
const oldRows = () => { forget(hist); forget(out); for (const f of fs.readdirSync(dir)) forget(path.join(dir, f)); return reader(hist, out)(); };
const same = (s) => assert.deepEqual([...s.rows], oldRows(), 'row order/content equals the old in-memory reader');

// initial import: history + a month file + live file
fs.writeFileSync(hist, [row(0, T0 - 5e6), row(1, T0 - 4e6, { backfill: true })].map(line).join(''));
fs.writeFileSync(path.join(dir, 'otel-2026-08.jsonl'), [row(2, T0 - 3e6)].map(line).join(''));
fs.writeFileSync(out, [row(3), row(4)].map(line).join(''));
let s = open();
assert.equal(s.syncAll(), 5); assert.equal(s.count, 5); assert.equal(s.rows.length, 5); same(s);
assert.deepEqual(s.rows.span(), { any: T0 - 5e6, otel: T0 - 5e6 });

// append + partial line: nothing counted until the newline arrives
fs.appendFileSync(out, line(row(5)) + JSON.stringify(row(6)).slice(0, 40));
assert.equal(s.syncFile(out), 1); assert.equal(s.count, 6);
fs.appendFileSync(out, JSON.stringify(row(6)).slice(40) + '\n');
assert.equal(s.syncFile(out), 1); assert.equal(s.count, 7); same(s);
assert.equal(s.syncFile(out), 0);

// restart idempotency: reopening and syncing again adds nothing and changes nothing
const before = snap(s); s.close();
s = open(); assert.equal(s.rebuilt, false); assert.equal(s.syncAll(), 0); assert.equal(s.count, 7); assert.equal(snap(s), before);

// duplicate lines are kept as the JSONL has them (backfill dedupes when it writes; the reader never did)
fs.appendFileSync(out, line(row(5))); s.syncFile(out); assert.equal(s.count, 8); same(s);

// windowed + time-ordered views match a plain filter/sort of the old rows
const all = oldRows(), cut = T0 + 4000;
const msOf = (r) => Number(BigInt(r.time) / 1000000n);
assert.deepEqual([...s.rows.since(cut)], all.filter((r) => msOf(r) >= cut));
assert.deepEqual([...s.rows.byTime()].map(([, r]) => r), all.map((r) => [msOf(r), r]).sort((a, b) => a[0] - b[0]).map(([, r]) => r));
assert.deepEqual([...s.rows.bySession('s1')], all.filter((r) => r.attrs['session.id'] === 's1'));
assert.deepEqual([...s.rows.named(['claude_code.api_request'])], all);
assert.deepEqual([...s.rows.models(0)], ['m']);

// rotate: rows from before the current month move to a month file; the index must not double count
fs.appendFileSync(out, line(row(7, T0 - 40 * 864e5)) + line(row(8, T0 - 41 * 864e5)));
s.syncFile(out); assert.equal(s.count, 10);
const moved = rotate(out, T0 + 864e5); assert.equal(moved, 2);
s.syncAll(); assert.equal(s.count, 10, 'no double count after rotate'); same(s);
assert.equal(s.stats.reimported >= 1, true);
// a second rotate with nothing to move changes nothing
assert.equal(rotate(out, T0 + 864e5), 0); assert.equal(s.syncAll(), 0);

// rewrite in place with different content (prune/backfill style): that file is re-imported, others untouched
fs.writeFileSync(hist, [row(0, T0 - 5e6), row(9, T0 - 4.5e6)].map(line).join(''));
s.syncAll(); assert.equal(s.count, 10); same(s);
// a deleted month file drops its rows
const mf = fs.readdirSync(dir).filter((f) => /^otel-\d{4}-\d{2}\.jsonl$/.test(f))[0];
fs.rmSync(path.join(dir, mf)); s.syncAll(); same(s);

// rebuild from scratch == incremental result; corrupt / foreign DB is rebuilt too
const incr = snap(s); s.close();
for (const x of ['', '-wal', '-shm']) fs.rmSync(dbPath + x, { force: true });
s = open(); s.syncAll(); assert.equal(snap(s), incr, 'fresh rebuild equals incremental');
s.close(); fs.writeFileSync(dbPath, Buffer.alloc(8192, 7)); fs.rmSync(dbPath + '-wal', { force: true });
s = open(); assert.equal(s.rebuilt, true); s.syncAll(); assert.equal(snap(s), incr, 'rebuild after corruption equals incremental');
s.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log('ok (db)');
