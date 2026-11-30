// Off this machine, project names (cwd folder = repo name) become stable per-process aliases: same project, same alias, no name.
import crypto from 'node:crypto';

export function makeMasker(key = crypto.randomBytes(16)) {
  const alias = (p) => (p === 'unknown' ? p : 'project ' + crypto.createHmac('sha256', key).update(String(p)).digest('hex').slice(0, 4));
  const mask = (body) => JSON.stringify(JSON.parse(body), (k, v) => (k === 'project' && typeof v === 'string' ? alias(v) : v));
  return { alias, mask };
}
