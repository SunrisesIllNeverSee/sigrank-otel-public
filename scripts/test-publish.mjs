// publish-public.sh: the public tree never contains the script itself, the scan reads the owner patterns from a local file
// (synthetic ones here), a hit fails the run, and publishing modes fail closed without the file. Nothing is pushed or cloned.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
if (!fs.existsSync(path.join(root, '.git')) || !fs.existsSync(path.join(root, 'scripts/publish-public.sh'))) { console.log('publish: skipped (not a git checkout)'); process.exit(0); }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-test-'));
const sh = (args, patterns) => spawnSync('sh', [path.join(root, 'scripts/publish-public.sh'), ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, LEAK_PATTERNS_FILE: patterns } });
const clean = path.join(tmp, 'clean.txt'); fs.writeFileSync(clean, '# synthetic\n' + ['ZZ', 'NO', 'SUCH', 'IDENT'].join('-') + '\n');

// 1. Clean scan; the script is not in the staged tree, nor any file naming the pattern list.
const out = path.join(tmp, 'tree');
let r = sh(['--out', out], clean);
assert.equal(r.status, 0, r.stderr + r.stdout);
assert.match(r.stdout, /leak scan clean/);
assert.ok(!fs.existsSync(path.join(out, 'scripts/publish-public.sh')), 'publish-public.sh must not be published');
assert.ok(fs.existsSync(path.join(out, 'scripts/run-tests.mjs')) && fs.existsSync(path.join(out, 'src/cli.mjs')));
assert.ok(!fs.existsSync(path.join(out, 'docs', 'super' + 'powers')));

// 2. A pattern that matches a file in the staged tree fails the run (the scan reads that exact tree).
const hit = path.join(tmp, 'hit.txt'); fs.writeFileSync(hit, 'token-cascade\n');
r = sh(['--out', path.join(tmp, 'tree2')], hit);
assert.equal(r.status, 1);
assert.match(r.stderr, /Leak scan hit/);

// 3. Publishing modes refuse to run without the pattern file, before any network or git work.
for (const mode of [['--init-new', 'x/y'], ['--sync', 'x/y']]) {
  r = sh(mode, path.join(tmp, 'missing.txt'));
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Missing leak-pattern file/);
}
// 4. --sync into a local bare repo, run from a throwaway clone of this checkout: the old public files get removed in the
//    public repo, and the checkout the script runs from keeps every tracked file (a past bug deleted them).
const lab = path.join(tmp, 'lab'), base = path.join(tmp, 'base'), bare = path.join(base, 'o', 'pub.git'), seed = path.join(tmp, 'seed');
const git = (cwd, ...a) => { const x = spawnSync('git', a, { cwd, encoding: 'utf8' }); assert.equal(x.status, 0, x.stderr); return x.stdout; };
git(tmp, 'clone', '-q', root, lab);
fs.mkdirSync(path.dirname(bare), { recursive: true }); git(tmp, 'init', '-q', '--bare', '-b', 'main', bare);
git(tmp, 'clone', '-q', bare, seed); fs.writeFileSync(path.join(seed, 'stale.md'), 'old public file\n');
const oldDir = path.join(seed, 'docs', 'super' + 'powers', 'specs'); fs.mkdirSync(oldDir, { recursive: true }); fs.writeFileSync(path.join(oldDir, 'old.md'), 'old internal doc\n');
git(seed, 'add', '-A'); git(seed, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'old'); git(seed, 'push', '-q', 'origin', 'HEAD:main');
const before = git(lab, 'ls-files').split('\n').filter(Boolean).length;
r = spawnSync('sh', [path.join(lab, 'scripts/publish-public.sh'), '--sync', 'o/pub'], { cwd: lab, encoding: 'utf8',
  env: { ...process.env, LEAK_PATTERNS_FILE: clean, PUBLIC_GIT_BASE: base, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } });
assert.equal(r.status, 0, r.stderr + r.stdout);
assert.equal(git(lab, 'status', '--porcelain').trim(), '', 'the checkout running --sync must be left untouched');
assert.equal(git(lab, 'ls-files').split('\n').filter(Boolean).length, before);
const pub = git(tmp, '--git-dir', bare, 'ls-tree', '-r', '--name-only', 'main');
assert.ok(!pub.includes('stale.md') && !pub.includes('super' + 'powers'), 'files and folders dropped from the public tree are deleted in the public repo');
assert.ok(pub.includes('src/cli.mjs') && !pub.includes('publish-public.sh'));

fs.rmSync(tmp, { recursive: true, force: true });
console.log('publish ok');
