// depClosure copies only this package's dependency closure, in nested and flat (global-style) layouts.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { depClosure } from '../src/deps.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deps-'));
const pkg = (dir, name, deps = {}) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, dependencies: deps })); };
// Flat layout: <tmp>/node_modules/{me,a,b,unrelated}; me needs a, a needs b.
const nm = path.join(tmp, 'node_modules');
pkg(path.join(nm, 'me'), 'me', { a: '1' }); pkg(path.join(nm, 'a'), 'a', { b: '1' }); pkg(path.join(nm, 'b'), 'b'); pkg(path.join(nm, 'unrelated'), 'unrelated'); pkg(path.join(nm, '@s/scoped'), '@s/scoped');
assert.deepEqual([...depClosure(path.join(nm, 'me')).keys()].sort(), ['a', 'b']);
// Clone layout: dependencies in the package's own node_modules.
const clone = path.join(tmp, 'clone'); pkg(clone, 'clone', { '@s/scoped': '1' }); pkg(path.join(clone, 'node_modules/@s/scoped'), '@s/scoped');
assert.deepEqual([...depClosure(clone).keys()], ['@s/scoped']);
fs.rmSync(tmp, { recursive: true, force: true });
console.log('deps closure ok');
