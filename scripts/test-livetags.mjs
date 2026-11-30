// Live-call tags: they survive a restart, fall back to the tool name where the rules allow, and never carry command text: node scripts/test-livetags.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore } from '../src/db.mjs';
import { slim } from '../src/score.mjs';
import { artifactView, setTagStore, toolTag, __test } from '../src/artifact.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'livetags-'));
const NOW = Date.now(), H = 36e5, SID = '11111111-2222-3333-4444-555555555555';
const SECRET = 'curl https://example.invalid/SECRET_TOKEN_abc && rm -rf /Users/someone/private-folder';
const result = (id, tool, ms, ok = true) => ({ kind: 'logs', name: 'claude_code.tool_result', time: String(BigInt(ms) * 1000000n),
  attrs: { 'session.id': SID, 'event.timestamp': new Date(ms).toISOString(), tool_name: tool, tool_use_id: id, success: String(ok), duration_ms: '5', tool_input_size_bytes: '90' } });

// 1. slim keeps the id on every tool_result row, however old, and still drops it elsewhere
const old = result('toolu_old', 'Bash', NOW - 48 * H);
assert.equal(slim(old).attrs.tool_use_id, 'toolu_old');
assert.equal(slim({ kind: 'logs', name: 'claude_code.api_request', attrs: { tool_use_id: 'x', input_tokens: 1 } }).attrs.tool_use_id, undefined);

// 2. a transcript on disk (real parse path): a shell command, an MCP call, a failed call and an edit
const root = path.join(tmp, 'projects'), proj = path.join(root, '-Users-x-proj'); fs.mkdirSync(proj, { recursive: true });
const line = (ms, id, name, input) => JSON.stringify({ type: 'assistant', sessionId: SID, uuid: 'u' + id, timestamp: new Date(ms).toISOString(), requestId: 'r' + id, message: { content: [{ type: 'tool_use', id, name, input }] } });
const transcript = path.join(proj, SID + '.jsonl');
const T = NOW - 20 * 60e3;
fs.writeFileSync(transcript, [
  line(T, 'toolu_git', 'Bash', { command: SECRET + ' && git push origin main' }),
  line(T + 1000, 'toolu_mcp', 'mcp__plugin_vercel_vercel__list_deployments', { projectId: 'p' }),
  line(T + 2000, 'toolu_vercel', 'mcp__plugin_vercel_vercel__create_deployment', { name: 'p' }),
  line(T + 3000, 'toolu_edit', 'Write', { file_path: '/Users/someone/private-folder/a.js', content: 'x'.repeat(300) }),
].join('\n') + '\n');
const rows = [
  result('toolu_git', 'Bash', T + 500), result('toolu_mcp', 'mcp_tool', T + 1500), result('toolu_vercel', 'mcp_tool', T + 2500), result('toolu_edit', 'Write', T + 3500),
  result('toolu_read', 'Read', T + 4000), result('toolu_grep', 'Grep', T + 4100), result('toolu_agent', 'Agent', T + 4200), result('toolu_skill', 'Skill', T + 4300),
  result('toolu_fail', 'Bash', T + 4400, false), result('toolu_new', 'Bash', NOW - 5000), result('toolu_newmcp', 'mcp_tool', NOW - 4000),
];
const win = { since: NOW - 864e5, paired: NOW - 864e5 };

// 3. fallback tagging: before the transcript is read, only what the rules allow is decided from the tool name
__test.root(root); __test.restart();
assert.deepEqual(toolTag('Write', true), { tag: 'writes', src: 'tool' });
assert.deepEqual(toolTag('Bash', false), { tag: 'failed', src: 'event' });
let v = artifactView(rows, win);
const lc = v.liveCalls;
assert.deepEqual(lc.toolu_read, { tag: 'inspection', src: 'tool' }); assert.deepEqual(lc.toolu_grep, { tag: 'inspection', src: 'tool' });
assert.deepEqual(lc.toolu_edit, { tag: 'writes', src: 'tool' }); assert.deepEqual(lc.toolu_agent, { tag: 'orchestration', src: 'tool' });
assert.deepEqual(lc.toolu_fail, { tag: 'failed', src: 'event' }); assert.deepEqual(lc.toolu_skill, { tag: 'other', src: 'unsorted' });
assert.deepEqual(lc.toolu_git, { tag: 'command', src: 'pending' }); assert.deepEqual(lc.toolu_mcp, { tag: 'mcp', src: 'pending' });

// 4. the transcript read matches by id and sorts by the operations rules; only a store-backed tag table keeps it
const store = openStore({ dbPath: path.join(tmp, 'otel.sqlite'), history: path.join(tmp, 'h.jsonl'), out: path.join(tmp, 'otel.jsonl') });
setTagStore(store.tags);
await __test.scan();
v = artifactView(rows, win);
assert.deepEqual(v.liveCalls.toolu_git, { tag: 'vcs', src: 'transcript' });
assert.deepEqual(v.liveCalls.toolu_mcp, { tag: 'inspection', src: 'transcript' });
assert.deepEqual(v.liveCalls.toolu_vercel, { tag: 'deploy-hosting', src: 'transcript' });
assert.deepEqual(v.liveCalls.toolu_edit, { tag: 'writes', src: 'transcript' });
assert.equal(store.tags.recent(NOW - 3 * H).get('toolu_git'), 'vcs');

// 5. no command text, path, or id outside the feed leaves in any API output
const out = JSON.stringify(v);
for (const bad of ['SECRET_TOKEN', 'example.invalid', 'private-folder', 'someone', 'rm -rf', 'git push', 'a.js']) assert.ok(!out.includes(bad), bad);
for (const c of Object.values(v.liveCalls)) assert.deepEqual(Object.keys(c).sort(), ['src', 'tag']);

// 6. a simulated restart: memory empty, row index and tag table reopened from disk. Older calls keep their id and their category
const sample = path.join(tmp, 'otel.jsonl'); fs.writeFileSync(sample, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
store.close();
__test.restart(); fs.rmSync(path.join(proj, SID + '.jsonl'));  // and the transcript cache has nothing yet (and the transcript is not even there)
const again = openStore({ dbPath: path.join(tmp, 'otel.sqlite'), history: path.join(tmp, 'h.jsonl'), out: sample });
setTagStore(again.tags); again.refresh(true);
const ids = [...again.rows].filter((r) => r.name === 'claude_code.tool_result').map((r) => r.attrs.tool_use_id);
assert.equal(ids.length, rows.length); assert.ok(ids.every(Boolean), 'every tool_result row keeps its id after a restart');
v = artifactView(again.rows, win);
assert.deepEqual(v.liveCalls.toolu_git, { tag: 'vcs', src: 'saved' }, 'category kept across the restart');
assert.deepEqual(v.liveCalls.toolu_vercel, { tag: 'deploy-hosting', src: 'saved' });
assert.deepEqual(v.liveCalls.toolu_read, { tag: 'inspection', src: 'tool' });
assert.deepEqual(v.liveCalls.toolu_new, { tag: 'command', src: 'pending' });
const real = Object.values(v.liveCalls).filter((c) => c.src !== 'pending').length;
assert.ok(real / Object.keys(v.liveCalls).length >= 0.8, 'most live rows have a real category after a restart');

// 7. the quick targeted read: a call that arrives after the last full read is sorted without waiting for the next scan
await new Promise((r) => setTimeout(r, 300));  // let the background reads of the steps above settle
__test.restart(); await __test.scan();  // no files: the cache is ready but empty
fs.writeFileSync(transcript, line(NOW - 3000, 'toolu_new', 'Bash', { command: 'git status # SECRET_TOKEN_abc /Users/someone/private-folder' }) + '\n');
assert.equal(artifactView(again.rows, win).liveCalls.toolu_new.src, 'pending');  // this view also starts the targeted read of that session in the background
let quick; for (let i = 0; i < 40; i++) { await new Promise((r) => setTimeout(r, 50)); quick = artifactView(again.rows, win); if (quick.liveCalls.toolu_new.src !== 'pending') break; }
assert.deepEqual(quick.liveCalls.toolu_new, { tag: 'inspection', src: 'transcript' }, 'sorted within a moment, without the minute tick');
assert.ok(!JSON.stringify(quick).includes('SECRET_TOKEN'));
// a second read with nothing new reports no change and leaves the tags alone
assert.equal(await __test.refresh(new Set([SID])), false);
// the old sessions or ids that look like paths are never opened
assert.equal(await __test.refresh(new Set(['../../etc/passwd'])), false);

again.close(); fs.rmSync(tmp, { recursive: true, force: true });
console.log('ok (live tags)');
