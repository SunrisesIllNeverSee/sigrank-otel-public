import fs from 'node:fs';
import path from 'node:path';

// Every package this one needs at run time: its dependencies, their dependencies, and so on. Each is found the way Node would
// find it (its own node_modules, then each parent node_modules folder), so a global or flat install does not drag in unrelated packages.
export function depClosure(rootDir) {
  const found = new Map();
  const locate = (name, from) => {
    for (let dir = from; ; dir = path.dirname(dir)) {
      const cand = path.join(dir, 'node_modules', name);
      if (fs.existsSync(path.join(cand, 'package.json'))) return cand;
      if (path.dirname(dir) === dir) return null;
    }
  };
  const walk = (dir) => {
    let pkg = {}; try { pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch {}
    for (const name of Object.keys({ ...pkg.optionalDependencies, ...pkg.dependencies })) {
      if (found.has(name)) continue;
      const at = locate(name, fs.realpathSync(dir));
      if (!at) continue;
      found.set(name, fs.realpathSync(at));
      walk(fs.realpathSync(at));
    }
  };
  walk(rootDir);
  return found;
}
