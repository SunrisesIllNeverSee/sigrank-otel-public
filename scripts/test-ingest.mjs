// End-to-end ingest: start a receiver on a spare port with a temp data dir, POST OTLP JSON + protobuf, read /api/summary,
// restart (index must persist, nothing double counted), POST again. Never touches the live receiver or data dir.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ingest-test-')), port = 4500 + Math.floor(Math.random() * 400);
const env = { ...process.env, HOME: tmp, SIGRANK_OTEL_DATA_DIR: path.join(tmp, 'data'), SIGRANK_OTEL_PORT: String(port), SIGRANK_OTEL_MCP_PATH: path.join(tmp, 'none'), SIGRANK_OTEL_CODENAME: 'test' };
const base = `http://127.0.0.1:${port}`, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const start = async () => {
  const p = spawn(process.execPath, [path.join(here, '../src/receiver.mjs'), String(port)], { env, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) { try { await fetch(base + '/api/config'); return p; } catch { await sleep(100); } }
  throw new Error('receiver did not start');
};
const stop = (p) => new Promise((r) => { p.on('exit', r); p.kill('SIGTERM'); });
const attr = (k, v) => ({ key: k, value: typeof v === 'number' ? { intValue: String(v) } : { stringValue: v } });
const nowNs = () => String(BigInt(Date.now()) * 1000000n);
const logBody = (i) => ({ resourceLogs: [{ resource: { attributes: [attr('service.name', 'claude-code')] }, scopeLogs: [{ logRecords: [{ timeUnixNano: nowNs(), body: { stringValue: 'claude_code.api_request' },
  attributes: [attr('session.id', 'ing-1'), attr('model', 'claude-test-1'), attr('input_tokens', 100 + i), attr('output_tokens', 10), attr('cache_read_tokens', 1000), attr('cache_creation_tokens', 5), attr('query_source', 'main'), attr('user.email', 'x@example.com')] }] }] }] });
const post = (p, b) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
const total = async () => (await (await fetch(base + '/api/summary?days=1')).json()).total;

let p = await start();
try {
  assert.equal((await total()).requests, 0);
  for (let i = 0; i < 3; i++) assert.equal((await post('/v1/logs', logBody(i))).status, 200);
  let t = await total(); assert.equal(t.requests, 3); assert.equal(t.input, 100 + 101 + 102); assert.equal(t.cacheRead, 3000);
  // protobuf form (the helpers in test-protobuf.mjs hand-encode one): one log record, hand-encoded here
  const vi = (n) => { n = BigInt(n); const b = []; do { let x = Number(n & 127n); n >>= 7n; if (n) x |= 128; b.push(x); } while (n); return Buffer.from(b); };
  const len = (no, buf) => Buffer.concat([vi(no << 3 | 2), vi(buf.length), buf]), s = (no, x) => len(no, Buffer.from(x)), v = (no, n) => Buffer.concat([vi(no << 3), vi(n)]);
  const f64 = (no, n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return Buffer.concat([vi(no << 3 | 1), b]); };
  const kvf = (no, k, m) => len(no, Buffer.concat([s(1, k), len(2, m)]));
  const pb = len(1, Buffer.concat([len(1, kvf(1, 'service.name', s(1, 'claude-code'))), len(2, len(2, Buffer.concat([f64(1, nowNs()), len(5, s(1, 'claude_code.api_request')),
    kvf(6, 'model', s(1, 'claude-test-1')), kvf(6, 'input_tokens', v(3, 1000)), kvf(6, 'session.id', s(1, 'ing-2'))])))]));
  const r = await fetch(base + '/v1/logs', { method: 'POST', headers: { 'content-type': 'application/x-protobuf' }, body: pb }); assert.equal(r.status, 200);
  t = await total(); assert.equal(t.requests, 4); assert.equal(t.input, 1303);
  // ledger endpoint: local only, existing field names
  const led = await (await fetch(base + '/api/ledger?unit=day')).json();
  assert.equal(led.rows.length, 1); assert.equal(led.rows[0].open, true); assert.equal(led.rows[0].requests, 4); assert.equal(led.rows[0].input, 1303);
  assert.equal((await fetch(base + '/api/ledger?unit=week')).status, 200); assert.equal((await fetch(base + '/api/ledger?unit=month')).status, 200);
  assert.equal((await fetch(base + '/api/ledger?unit=year')).status, 400);
  assert.equal((await fetch(base + '/api/ledger?unit=day', { headers: { 'x-forwarded-for': '1.2.3.4' } })).status, 403, 'not served through a tunnel');
  const dbFile = path.join(tmp, 'data/otel.sqlite'); assert.ok(fs.existsSync(dbFile));
  await stop(p); p = await start();
  t = await total(); assert.equal(t.requests, 4, 'restart does not re-import or double count');
  await post('/v1/logs', logBody(3)); t = await total(); assert.equal(t.requests, 5);
  // the DB is only an index: delete it, restart, same answer (rebuilt from the JSONL)
  await stop(p); for (const x of ['', '-wal', '-shm']) fs.rmSync(path.join(tmp, 'data/otel.sqlite' + x), { force: true });
  p = await start(); t = await total(); assert.equal(t.requests, 5, 'rebuilt from JSONL'); assert.equal(t.input, 1303 + 103);
  console.log('ok (ingest)');
} finally { try { await stop(p); } catch {} fs.rmSync(tmp, { recursive: true, force: true }); }
