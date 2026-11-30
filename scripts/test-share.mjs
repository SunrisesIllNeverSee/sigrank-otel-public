// Share visuals: the artifact breakdown card renders from a fixed payload and states every share.
import assert from 'node:assert/strict';
import { artifactCard } from '../src/extras.mjs';

const a = { paired: { reportedOutput: 1_000_000, shares: { artifact: 0.14, operations: { work: 0.28, inspection: 0.05 } }, residual: { share: 0.53 }, operations: { calls: { failed: 12 } } } };
const svg = artifactCard(a, { days: 30 });
assert.match(svg, /^<svg /);
for (const s of ['14%', '28%', '5.0%', '53%', 'last 30 days', '12 failed tool calls', '1M output tokens']) assert.ok(svg.includes(s), `card should contain ${s}`);
assert.match(artifactCard({ status: 'pending' }), /Reading transcripts/);
assert.match(artifactCard(null), /No output measured/);
console.log('ok (share)');
