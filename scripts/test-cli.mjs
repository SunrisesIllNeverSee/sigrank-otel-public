// CLI argument checks in a throwaway HOME. `--port` must be followed by a number; a missing value or another flag is an error
// and exits before anything is read or written.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/cli.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-test-'));
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { env: { ...process.env, HOME: tmp, SIGRANK_OTEL_PORT: '' }, encoding: 'utf8' });

for (const bad of [['doctor', '--port'], ['doctor', '--port', '--dry-run'], ['doctor', '--port', 'abc'], ['doctor', '--port', '70000']]) {
  const r = run(...bad);
  assert.equal(r.status, 2, `${bad.join(' ')} should exit 2`);
  assert.match(r.stderr, /--port needs a number/);
}
assert.deepEqual(fs.readdirSync(tmp), [], 'bad --port must not write anything');
fs.rmSync(tmp, { recursive: true, force: true });
console.log('cli ok');
