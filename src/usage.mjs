// Reproduces Claude Code's /usage panel: per-model In / Out / Cache read / Cache write,
// summed over every assistant line in ~/.claude/projects transcripts, excluding
// workflow-agent transcripts (projects/**/subagents/workflows/), same as the panel.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ROOT = path.join(os.homedir(), '.claude', 'projects');
const SKIP = `${path.sep}subagents${path.sep}workflows${path.sep}`;
const TTL = 60_000;
let memo = null;

function* files(dir) {
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* files(p);
    else if (e.name.endsWith('.jsonl') && !p.includes(SKIP)) yield p;
  }
}

// Transcripts run to hundreds of MB, so they are read in 1 MB chunks (never a whole file as one string) and only a few numbers per
// assistant line are kept, in typed columns. Per file we remember how far we read: a re-scan after the TTL parses only appended bytes.
const CHUNK = 1 << 20;
const modelIds = new Map(), modelNames = [];   // model name -> small int
const modelId = (m) => { let i = modelIds.get(m); if (i === undefined) { i = modelNames.length; modelIds.set(m, i); modelNames.push(m); } return i; };
class Cols {  // t, model, input, output, cacheRead, cacheWrite: growable typed arrays (Float64 keeps token sums exact)
  constructor() { this.n = 0; this.t = new Float64Array(64); this.m = new Uint16Array(64); this.v = new Float64Array(64 * 4); }
  push(t, m, i, o, cr, cw) {
    if (this.n === this.t.length) {
      const c = this.n * 2, t2 = new Float64Array(c), m2 = new Uint16Array(c), v2 = new Float64Array(c * 4);
      t2.set(this.t); m2.set(this.m); v2.set(this.v); this.t = t2; this.m = m2; this.v = v2;
    }
    const n = this.n++; this.t[n] = t; this.m[n] = m; const k = n * 4; this.v[k] = i; this.v[k + 1] = o; this.v[k + 2] = cr; this.v[k + 3] = cw;
  }
}
function parseLine(c, l) {
  if (!l.includes('"usage"')) return;
  let o; try { o = JSON.parse(l); } catch { return; }
  const m = o.message, u = m?.usage;
  if (o.type !== 'assistant' || !u || !m.model || m.model === '<synthetic>') return;
  c.push(Date.parse(o.timestamp) || 0, modelId(m.model), u.input_tokens || 0, u.output_tokens || 0, u.cache_read_input_tokens || 0, u.cache_creation_input_tokens || 0);
}
// Reads complete lines (through the last newline) from byte `from`; returns the offset after the last full line.
function readLines(file, from, onLine) {
  const fd = fs.openSync(file, 'r'), buf = Buffer.allocUnsafe(CHUNK); let carry = [], pos = from, done = from;
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, CHUNK, pos); if (n <= 0) break;
      pos += n; const chunk = buf.subarray(0, n), cut = chunk.lastIndexOf(10);
      if (cut < 0) { carry.push(Buffer.from(chunk)); continue; }
      const head = carry.length ? Buffer.concat([...carry, chunk.subarray(0, cut + 1)]) : chunk.subarray(0, cut + 1);
      done += head.length;
      for (const l of head.toString('utf8').split('\n')) if (l) onLine(l);
      carry = cut + 1 < n ? [Buffer.from(chunk.subarray(cut + 1))] : [];
    }
  } finally { fs.closeSync(fd); }
  return done;
}
const cache = new Map();   // file -> { offset, cols }
function scan() {
  const seen = [];
  for (const f of files(ROOT)) {
    seen.push(f);
    let st; try { st = fs.statSync(f); } catch { continue; }
    let e = cache.get(f);
    if (!e || st.size < e.offset) { e = { offset: 0, cols: new Cols() }; cache.set(f, e); }
    if (st.size > e.offset) { try { e.offset = readLines(f, e.offset, (l) => parseLine(e.cols, l)); } catch {} }
  }
  const keep = new Set(seen); for (const k of [...cache.keys()]) if (!keep.has(k)) cache.delete(k);
  return seen;
}

export function usage(days = 0) {
  if (!memo || Date.now() - memo.at > TTL) memo = { at: Date.now(), order: scan() };
  const since = days ? Date.now() - days * 86_400_000 : 0;
  const by = {};
  for (const f of memo.order) {  // files in walk order, lines in file order: the same order the models first appear in as before
    const c = cache.get(f); if (!c) continue;
    const { t, m, v, n } = c.cols;
    for (let j = 0; j < n; j++) {
      if (t[j] < since) continue;
      const name = modelNames[m[j]], r = (by[name] ||= { model: name, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
      const k = j * 4; r.input += v[k]; r.output += v[k + 1]; r.cacheRead += v[k + 2]; r.cacheWrite += v[k + 3];
    }
  }
  const models = Object.values(by);
  const tot = models.reduce((s, m) => s + m.input + m.output + m.cacheRead + m.cacheWrite, 0) || 1;
  for (const m of models) m.share = (m.input + m.output + m.cacheRead + m.cacheWrite) / tot;
  models.sort((a, b) => b.share - a.share);
  // Token counts come straight from local transcripts (logged); the share column is computed from them.
  return { source: 'claude-transcripts', grade: 'logged', shareGrade: 'computed', pipeline: 'computed · logs', window: days ? `${days}d` : 'all', models };
}
