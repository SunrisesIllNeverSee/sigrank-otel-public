// Synthetic checks for the row store: slim rows keep what consumers read, chunk/tail handling, incremental reader, rotation.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { load, slim, forget } from '../src/score.mjs';
import { reader, rotate } from '../src/store.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-test-'));
const out = path.join(dir, 'otel.jsonl'), hist = path.join(dir, 'backfill.jsonl');
const row = (i, extra = {}) => ({ kind: 'logs', name: 'claude_code.api_request', time: String(1_790_000_000_000_000_000n + BigInt(i) * 1_000_000_000n),
  attrs: { 'session.id': `s${i % 3}`, model: 'm', input_tokens: i, output_tokens: 2, query_source: 'main', junk: 'x'.repeat(50), request_id: `r${i}`, tool_use_id: 'drop-me', ...extra },
  res: { a: 1 }, trace: 'abc', events: [1], start: '1' });
const write = (f, rows, flag = 'a') => fs.writeFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', { flag });

// slim: keeps read fields, drops the rest, tool_use_id only on tool_decision, request_id only on api_request
const s = slim(row(1));
assert.deepEqual(Object.keys(s).sort(), ['attrs', 'kind', 'name', 'time']);
assert.equal(s.attrs.junk, undefined); assert.equal(s.attrs.tool_use_id, undefined); assert.equal(s.attrs.request_id, 'r1'); assert.equal(s.attrs.input_tokens, 1);
assert.equal(slim({ kind: 'logs', name: 'claude_code.tool_decision', attrs: { tool_use_id: 'u', decision: 'accept' } }).attrs.tool_use_id, 'u');
assert.equal(slim(null), null); assert.deepEqual(slim({ kind: 'metrics', name: 'n', value: 3 }), { kind: 'metrics', name: 'n', value: 3 });

// incremental load across a split line, multi-byte text, and an unterminated tail
write(hist, [row(0)]);
fs.writeFileSync(out, JSON.stringify(row(1, { note: 'é' })) + '\n' + JSON.stringify(row(2)).slice(0, 30));
assert.equal(load(out).length, 1);
fs.appendFileSync(out, JSON.stringify(row(2)).slice(30) + '\n');
assert.equal(load(out).length, 2);

// reader: same array extended in place while only the live file grows; matches a fresh full read
const all = reader(hist, out);
const a1 = all(); assert.equal(a1.length, 3);
write(out, [row(3), row(4)]);
const a2 = all(); assert.equal(a2.length, 5); assert.equal(a2, a1, 'extended in place');
forget(out); forget(hist);
const fresh = reader(hist, out)();
assert.deepEqual(a2, fresh);

// rotation: rows from earlier months leave otel.jsonl; reader rebuilds, order = history, month files, live
write(out, [{ ...row(5), time: String(1_700_000_000_000_000_000n) }]);
all(); rotate(out, 1_790_000_000_000 + 86400e3);
const a3 = all();
assert.equal(a3.length, 6);
assert.equal(a3.filter((r) => r.time === '1700000000000000000').length, 1);
fs.rmSync(dir, { recursive: true, force: true });
console.log('ok (store)');
