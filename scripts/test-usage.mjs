// usage.mjs reads transcripts in chunks: totals must equal a naive whole-file parse, across chunk boundaries, multibyte text and a multi-MB line.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-test-'));
process.env.HOME = home;
const dir = path.join(home, '.claude/projects/p1'); fs.mkdirSync(dir, { recursive: true });
const ts = (i) => new Date(Date.now() - i * 1000).toISOString();
const line = (i, model, pad = '') => JSON.stringify({ type: 'assistant', timestamp: ts(i), message: { model, content: [{ type: 'text', text: pad }],
  usage: { input_tokens: 1 + i, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 } } });
const lines = [];
for (let i = 0; i < 4000; i++) lines.push(line(i, i % 3 ? 'm-a' : 'm-b', i % 50 === 0 ? 'héllo wörld 日本語 '.repeat(200) : ''));
lines.push(line(9000, 'm-a', 'x'.repeat(3 << 20)));            // one line longer than several chunks
lines.push(line(9001, '<synthetic>'), '{not json "usage"', JSON.stringify({ type: 'user', message: { usage: {} } }));
fs.writeFileSync(path.join(dir, 'a.jsonl'), lines.join('\n') + '\n');
fs.mkdirSync(path.join(dir, 'subagents/workflows'), { recursive: true });
fs.writeFileSync(path.join(dir, 'subagents/workflows/skip.jsonl'), line(1, 'm-skip') + '\n');

const naive = {};
for (const l of lines) { try { const o = JSON.parse(l), m = o.message, u = m?.usage; if (o.type !== 'assistant' || !u || !m.model || m.model === '<synthetic>') continue;
  const r = (naive[m.model] ||= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }); r.input += u.input_tokens; r.output += u.output_tokens; r.cacheRead += u.cache_read_input_tokens; r.cacheWrite += u.cache_creation_input_tokens; } catch {} }
const { usage } = await import('../src/usage.mjs');
const got = Object.fromEntries(usage(0).models.map((m) => [m.model, { input: m.input, output: m.output, cacheRead: m.cacheRead, cacheWrite: m.cacheWrite }]));
assert.deepEqual(got, naive);
assert.equal(usage(0).models.some((m) => m.model === 'm-skip'), false);
assert.ok(usage(1).models.length >= 1 && usage(1).models[0].input < usage(0).models[0].input + 1);
fs.rmSync(home, { recursive: true, force: true });
console.log('ok (usage)');
