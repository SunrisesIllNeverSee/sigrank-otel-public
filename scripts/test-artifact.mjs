// Artifact numbers on a synthetic transcript read: node scripts/test-artifact.mjs
import assert from 'node:assert/strict';
import { artifactView, __test, SLICES } from '../src/artifact.mjs';

const NOW = Date.now(), H = 36e5;
const api = (ms, out, sid = 's1', model = 'claude-opus-5-5') => ({ name: 'claude_code.api_request', time: String(BigInt(ms) * 1000000n), attrs: { 'session.id': sid, output_tokens: out, input_tokens: 10, request_id: 'r' + ms, model, query_source: 'main' } });
const rows = [api(NOW - 3 * H, 4000), api(NOW - 2 * H, 6000), api(NOW - 1 * H, 2000)];  // 12,000 reported output tokens
const edit = (ms, cls, chars, lines, err = false) => ({ sid: 's1', ms, cls, chars, lines, err });
__test.load({
  edits: new Map([['e1', edit(NOW - 3 * H, 'code', 4000, 100)], ['e2', edit(NOW - 2 * H, 'docs', 1000, 20)]]),
  ops: new Map([['o1', { sid: 's1', ms: NOW - 3 * H, cat: 'vcs', via: 'shell', chars: 1000, fp: null, err: false }],
    ['o2', { sid: 's1', ms: NOW - 2 * H, cat: 'inspection', via: 'shell', chars: 500, fp: null, err: false }],
    ['o3', { sid: 's1', ms: NOW - 2 * H, cat: 'build-test-run', via: 'shell', chars: 800, fp: null, err: true }]]),
  texts: new Map([['t1', { sid: 's1', ms: NOW - 3 * H, talk: 2000, think: 0, tb: 2, opaque: 2 }], ['t2', { sid: 's1', ms: NOW - 1 * H, talk: 1000, think: 500, tb: 1, opaque: 0 }]]),
});
const win = { since: NOW - 7 * 864e5, paired: NOW - 7 * 864e5 };
const v = artifactView(rows, win), P = v.paired;
assert.equal(P.reportedOutput, 12000);
const tpc = v.ratio.operations.tokensPerChar;  // no usable fit on this data: the constant
assert.equal(v.ratio.operations.source, 'constant');
assert.equal(P.text.talkChars, 3000); assert.equal(P.text.thinkChars, 500); assert.equal(P.text.reasoningBlocks, 3); assert.equal(P.text.reasoningOpaque, 2);
assert.equal(P.text.talkTokens, Math.round(3000 * tpc));
// slices sum to reported output, none negative
const sum = SLICES.reduce((n, k) => n + P.slices[k].tokens, 0);
assert.ok(!P.residual.overrun); assert.equal(sum, P.reportedOutput);
for (const k of SLICES) assert.ok(P.slices[k].tokens >= 0 && P.slices[k].share >= 0, k);
assert.equal(P.slices.reasoning.tokens, Math.round(500 * tpc));
assert.equal(P.residual.tokens, P.slices.resid.tokens + P.slices.failed.tokens);
assert.ok(P.residual.beforeText.tokens > P.residual.tokens, 'counting talk and reasoning shrinks the residual');
assert.equal(P.residual.beforeText.tokens - P.residual.tokens, P.text.talkTokens + P.text.thinkTokens);
assert.equal(P.residual.reasoning.opaque, 2);
// dollars: output tokens only, at the model's output rate (opus 5.5: $20 per million)
assert.equal(P.price.perMTok, 20);
for (const k of SLICES) assert.ok(Math.abs(P.slices[k].usd - P.slices[k].tokens * 20 / 1e6) < 1e-12, k);
assert.ok(Math.abs(SLICES.reduce((n, k) => n + P.slices[k].usd, 0) - 12000 * 20 / 1e6) < 1e-9, 'slice dollars sum to the output cost');
__test.load({});  // drops the row index memo (it is keyed by row count)
const mixed = artifactView([api(NOW - 3 * H, 1000, 's1', 'claude-opus-5-5'), api(NOW - 2 * H, 1000, 's1', 'claude-sonnet-5-5'), api(NOW - H, 500, 's1', 'claude-mystery-9')], win).paired.price;
assert.ok(Math.abs(mixed.perMTok - 15) < 1e-9); assert.equal(mixed.unpricedTokens, 500);  // blended over priced tokens only
// overrun: attributed text bigger than reported output floors the residual at 0 and flags it
__test.load({ texts: new Map([['big', { sid: 's1', ms: NOW - 2 * H, talk: 1e6, think: 0, tb: 0, opaque: 0 }]]) });
const o = artifactView(rows, win).paired;
assert.ok(o.residual.overrun); assert.equal(o.residual.tokens, 0); assert.equal(o.slices.resid.tokens, 0);
console.log('ok (artifact)');

// previous equal window: 7d against the 7 days before it
const D = 864e5, prow = [api(NOW - 13 * D, 5000, 'p1'), api(NOW - 10 * D, 5000, 'p1'), api(NOW - 3 * H, 4000), api(NOW - 2 * H, 6000), api(NOW - 1 * H, 2000)];
__test.load({
  edits: new Map([['pe', { sid: 'p1', ms: NOW - 13 * D, cls: 'code', chars: 5000, lines: 50, err: false }], ['ce', edit(NOW - 2 * H, 'code', 1000, 10)]]),
  first: NOW - 20 * D,
});
const pv = artifactView(prow, { since: NOW - 7 * D, paired: NOW - 7 * D, days: 7, now: NOW });
assert.ok(pv.previous.available); assert.equal(pv.previous.reportedOutput, 10000); assert.ok(Math.abs(pv.previous.coverage - 6 / 7) < 0.01);
const ptpc = pv.ratio.tokensPerChar.code;
assert.equal(pv.previous.slices.files.tokens, Math.round(5000 * ptpc));
assert.ok(Math.abs(pv.previous.slices.files.share - Math.round(5000 * ptpc) / 10000) < 1e-12);
assert.ok(Math.abs(pv.previous.delta.files - (pv.paired.slices.files.share - pv.previous.slices.files.share) * 100) < 1e-9);
assert.equal(artifactView(prow, { since: NOW - D, paired: NOW - D, days: 1, now: NOW }).previous, null);  // 24h: no previous window
assert.equal(artifactView(prow, { since: 0, paired: 0, days: 0, now: NOW }).previous, null);              // All: none either
// not enough earlier telemetry or transcripts: hidden, not guessed
__test.load({ first: NOW - 20 * D });
assert.equal(artifactView([api(NOW - 3 * D, 5000)], { since: NOW - 7 * D, paired: NOW - 7 * D, days: 7, now: NOW }).previous.available, false);
console.log('ok (previous window)');

// by project: top 10 + others, shares of reported output, aliases off this machine
import { makeMasker } from '../src/mask.mjs';
const sidProj = { s1: 'alpha', s2: 'beta' };
for (let i = 0; i < 12; i++) sidProj['x' + i] = 'tiny' + i;
__test.projectOf((sid) => sidProj[sid]);
const prj = [api(NOW - 3 * H, 6000), api(NOW - 2 * H, 6000, 's2'), ...Array.from({ length: 12 }, (_, i) => api(NOW - H - i * 1000, 100, 'x' + i))];
const ed = new Map([['a', edit(NOW - 3 * H, 'code', 2000, 10)], ['b', { sid: 's2', ms: NOW - 2 * H, cls: 'code', chars: 1000, lines: 5, err: false }]]);
const od = new Map([['c', { sid: 's2', ms: NOW - 2 * H, cat: 'vcs', via: 'shell', chars: 500, fp: null, err: false }], ['d', { sid: 's1', ms: NOW - 2 * H, cat: 'inspection', via: 'shell', chars: 500, fp: null, err: false }]]);
for (let i = 0; i < 12; i++) ed.set('t' + i, { sid: 'x' + i, ms: NOW - H - i * 1000, cls: 'code', chars: 10 + i, lines: 1, err: false });
__test.load({ edits: ed, ops: od });
const pv2 = artifactView(prj, win), PJ = pv2.paired.projects;
assert.equal(PJ.list.length, 10); assert.equal(PJ.count, 14); assert.equal(PJ.others.count, 4);
assert.equal(PJ.list[0].project, 'alpha'); assert.ok(PJ.list[0].files > 0 && PJ.list[0].commands === 0, 'inspection is not commands');
assert.equal(PJ.list[1].project, 'beta'); assert.ok(PJ.list[1].commands > 0);
assert.ok(Math.abs(PJ.list[0].share - PJ.list[0].tokens / pv2.paired.reportedOutput) < 1e-12);
assert.equal(pv2.window.projects, undefined);
const tot = PJ.list.reduce((n, x) => n + x.tokens, 0) + PJ.others.tokens;
assert.equal(tot, pv2.paired.projects.list.reduce((n, x) => n + x.tokens, 0) + PJ.others.tokens);
assert.ok(Math.abs(tot - (pv2.paired.classes.total.tokens + pv2.paired.operations.work.tokens)) <= 14, 'projects add up to files + commands (rounding only)');
const { mask, alias } = makeMasker(Buffer.from('k'));
const masked = mask(JSON.stringify(pv2.paired.projects));
assert.ok(!/alpha|beta|tiny/.test(masked), 'no folder name survives masking');
assert.equal(JSON.parse(masked).list[0].project, alias('alpha')); assert.match(alias('alpha'), /^project [0-9a-f]{4}$/);
assert.equal(alias('unknown'), 'unknown'); assert.equal(alias('alpha'), alias('alpha'));
console.log('ok (projects)');

// live-call tags: the same categories as the tables, by tool_use_id, nothing else
__test.load({ edits: new Map([['te', edit(NOW - H, 'code', 10, 1)], ['tf', edit(NOW - H, 'code', 10, 1, true)]]),
  ops: new Map([['to', { sid: 's1', ms: NOW - H, cat: 'vcs', via: 'shell', chars: 5, fp: null, err: false }], ['old', { sid: 's1', ms: NOW - 9 * H, cat: 'data', via: 'shell', chars: 5, fp: null, err: false }]]) });
const tags = artifactView(rows, win).callTags;
assert.deepEqual(tags, { te: 'writes', tf: 'failed', to: 'vcs' });
console.log('ok (call tags)');
