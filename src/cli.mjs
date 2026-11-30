#!/usr/bin/env node
// setup | doctor | start | uninstall
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig, configPath } from './config.mjs';
import { depClosure } from './deps.mjs';

const NAME = 'sigrank-otel-cc';  // command and service name; the one place the product name is spelled out
const NPX_SPEC = 'github:SunrisesIllNeverSee/sigrank-otel-public';
const here = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.dirname(here);
const [cmd, ...flags] = process.argv.slice(2);
const has = (f) => flags.includes(f);
const flagVal = (f) => { const i = flags.indexOf(f); return i >= 0 ? (flags[i + 1] ?? '') : undefined; };
const portFlag = flagVal('--port');
if (portFlag !== undefined) {
  if (portFlag.startsWith('--') || !/^\d+$/.test(portFlag) || Number(portFlag) < 1 || Number(portFlag) > 65535) { console.error(`--port needs a number from 1 to 65535 (got "${portFlag}")`); process.exit(2); }
  process.env.SIGRANK_OTEL_PORT = portFlag;
}
const cfg = loadConfig();
const home = os.homedir();
// The autostart service runs from a stable copy of the app, never from an npx cache folder that npm may prune.
const appDir = path.join(home, '.local/share/sigrank-otel/app');
const receiver = path.join(appDir, 'src/receiver.mjs');
const inNpxCache = /[\\/]_npx[\\/]/.test(pkgRoot);
// The command to type to run this CLI again: the npx spec when launched through npx, a node path from a clone, the bin name when installed.
const selfCmd = () => inNpxCache ? `npx ${NPX_SPEC}` : fs.existsSync(path.join(pkgRoot, '.git')) ? `node ${path.join(here, 'cli.mjs')}` : NAME;
const portArg = () => (portFlag !== undefined ? ` --port ${cfg.port}` : '');
const ownVersion = () => { try { return JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8')).version; } catch { return null; } };
const settingsFile = path.join(home, '.claude/settings.json');
const backupFile = settingsFile + '.sigrank-otel-backup';
const LABEL = 'com.sigrank.otel-cc';
const plist = path.join(home, 'Library/LaunchAgents', `${LABEL}.plist`);
const unit = path.join(home, `.config/systemd/user/${NAME}.service`);
const url = `http://127.0.0.1:${cfg.port}`;
// Only talk to launchctl/systemctl when HOME is the real home (keeps dry runs in a temp HOME harmless).
const realHome = (() => { try { return os.userInfo().homedir === home; } catch { return false; } })();

const envBlock = () => ({
  CLAUDE_CODE_ENABLE_TELEMETRY: '1', CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: '1',
  OTEL_METRICS_EXPORTER: 'otlp', OTEL_LOGS_EXPORTER: 'otlp', OTEL_TRACES_EXPORTER: 'otlp',
  OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json', OTEL_EXPORTER_OTLP_ENDPOINT: url,
  OTEL_METRIC_EXPORT_INTERVAL: '10000', OTEL_LOGS_EXPORT_INTERVAL: '5000',
});
const readSettings = () => { try { return JSON.parse(fs.readFileSync(settingsFile, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw new Error(`Cannot read ${settingsFile}: ${e.message}`); } };
const run = (bin, args) => { try { execFileSync(bin, args, { stdio: 'pipe' }); return true; } catch { return false; } };
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

// Copies what the receiver needs to run (src, the few docs it serves, package.json, and its dependency closure) into appDir.
function copyApp() {
  if (fs.existsSync(appDir) && fs.realpathSync(appDir) === fs.realpathSync(pkgRoot)) return;
  fs.rmSync(path.join(appDir, 'src'), { recursive: true, force: true });
  fs.mkdirSync(path.join(appDir, 'docs'), { recursive: true });
  fs.cpSync(path.join(pkgRoot, 'src'), path.join(appDir, 'src'), { recursive: true });
  for (const f of fs.readdirSync(path.join(pkgRoot, 'docs')).filter((x) => x.endsWith('.md'))) fs.copyFileSync(path.join(pkgRoot, 'docs', f), path.join(appDir, 'docs', f));
  fs.copyFileSync(path.join(pkgRoot, 'package.json'), path.join(appDir, 'package.json'));
  fs.rmSync(path.join(appDir, 'node_modules'), { recursive: true, force: true });
  for (const [name, dir] of depClosure(pkgRoot)) fs.cpSync(dir, path.join(appDir, 'node_modules', name), { recursive: true, dereference: true });
}

function plistText() {
  const log = path.join(cfg.dataDir, 'receiver.log');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${LABEL}</string>
<key>ProgramArguments</key><array><string>${process.execPath}</string><string>${receiver}</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>StandardOutPath</key><string>${log}</string><key>StandardErrorPath</key><string>${log}</string>
</dict></plist>
`;
}
const unitText = () => `[Unit]
Description=Claude Code OTel receiver

[Service]
ExecStart=${process.execPath} ${receiver}
Restart=always

[Install]
WantedBy=default.target
`;

function setup() {
  const dry = has('--dry-run');
  const say = (m) => console.log(dry ? `[dry run] ${m}` : m);
  const cur = readSettings() || {};
  const block = envBlock();
  const changes = Object.entries(block).filter(([k, v]) => cur.env?.[k] !== v);
  say(`${settingsFile}: ${changes.length ? `set ${changes.map(([k]) => k).join(', ')}` : 'telemetry settings already in place'} (other keys untouched)`);
  if (!dry && changes.length) {
    if (fs.existsSync(settingsFile) && !fs.existsSync(backupFile)) { fs.copyFileSync(settingsFile, backupFile); console.log(`Backup saved: ${backupFile}`); }
    write(settingsFile, JSON.stringify({ ...cur, env: { ...cur.env, ...block } }, null, 2) + '\n');
  }
  if (dry) say(`data folder: ${cfg.dataDir}`); else fs.mkdirSync(cfg.dataDir, { recursive: true });
  if (portFlag !== undefined) {
    say(`${configPath()}: set port ${cfg.port} (so the autostarted receiver listens there too)`);
    if (!dry) { let u = {}; try { u = JSON.parse(fs.readFileSync(configPath(), 'utf8')); } catch {} write(configPath(), JSON.stringify({ ...u, port: cfg.port }, null, 2) + '\n'); }
  }
  if (process.platform === 'darwin') {
    say(`autostart: copy the app to ${appDir}, then write ${plist} pointing at ${receiver}`);
    if (!dry) {
      copyApp();
      write(plist, plistText());
      if (realHome) { run('launchctl', ['unload', plist]); say(run('launchctl', ['load', plist]) ? 'receiver started (runs at every login)' : `could not start it; run: launchctl load ${plist}`); }
      else console.log('HOME is not your real home, so launchctl was skipped.');
    }
  } else if (process.platform === 'linux') {
    say(`autostart: copy the app to ${appDir}, then write ${unit} pointing at ${receiver}`);
    if (!dry) {
      copyApp();
      write(unit, unitText());
      if (realHome) say(run('systemctl', ['--user', 'daemon-reload']) && run('systemctl', ['--user', 'enable', '--now', `${NAME}.service`]) ? 'receiver started (runs at every login)' : `could not start it; run: systemctl --user enable --now ${NAME}.service`);
      else console.log('HOME is not your real home, so systemctl was skipped.');
    }
  } else console.log(`No autostart for ${process.platform}. Start it yourself with: ${selfCmd()} start`);
  console.log(dry ? '\n[dry run] Nothing was changed.' : `\nDone. Restart Claude Code once so it starts sending data.\nDashboard: ${url}/`);
}

function lastEventAge() {
  if (!fs.existsSync(cfg.out)) return null;
  const size = fs.statSync(cfg.out).size, n = Math.min(size, 65536), buf = Buffer.alloc(n), fd = fs.openSync(cfg.out, 'r');
  fs.readSync(fd, buf, 0, n, size - n); fs.closeSync(fd);
  const lines = buf.toString('utf8').split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try { const r = JSON.parse(lines[i]); const t = Number(r.time || r.end || r.start); if (t) return Date.now() - t / 1e6; } catch {}
  }
  return null;
}
const ago = (ms) => ms < 6e4 ? `${Math.round(ms / 1e3)}s ago` : ms < 36e5 ? `${Math.round(ms / 6e4)} min ago` : ms < 864e5 ? `${(ms / 36e5).toFixed(1)} h ago` : `${Math.round(ms / 864e5)} days ago`;

async function doctor() {
  let bad = 0;
  const line = (ok, label, hint) => { if (!ok) bad++; console.log(`${ok ? 'OK  ' : 'FAIL'} ${label}${!ok && hint ? `\n       fix: ${hint}` : ''}`); };
  const fixSetup = `${selfCmd()} setup${portArg()}`;
  const [maj, min] = process.versions.node.split('.').map(Number);
  line(maj > 22 || (maj === 22 && min >= 13), `Node ${process.versions.node} (needs 22.13 or newer, for node:sqlite)`, 'install a current Node (https://nodejs.org) and run doctor again');
  // Is the thing answering on the port THIS install? Compare the receiver's own /api/config with ours.
  let live = null;
  try { const r = await fetch(`${url}/api/config`, { signal: AbortSignal.timeout(3000) }); live = r.ok ? await r.json() : { notOurs: r.status }; }
  catch { /* nothing listening */ }
  if (!live) line(false, `Receiver answering at ${url}`, `${selfCmd()} start${portArg()}   (or: ${fixSetup} to start it at every login)`);
  else if (live.dataDir === undefined) line(false, `Receiver at ${url} is not this install (it answered, but not as this tool)`, `another program uses port ${cfg.port}. Pick a free port: ${fixSetup.replace(/ --port \d+/, '')} --port 4328, then restart Claude Code`);
  else if (path.resolve(live.dataDir) !== path.resolve(cfg.dataDir)) line(false, `Receiver at ${url} writes to ${live.dataDir}, not this install's ${cfg.dataDir}`, `stop the other receiver, or use a free port: ${fixSetup.replace(/ --port \d+/, '')} --port 4328`);
  else { const v = ownVersion(); line(true, `Receiver at ${url} is this install (v${live.version || '?'}, data in ${live.dataDir})`); if (v && live.version && v !== live.version) console.log(`     note: running receiver is v${live.version}, this CLI is v${v}. Run ${fixSetup} to update the autostart copy, then restart it.`); }
  // Autostart: must point at the stable copy, not at an npx cache.
  const svc = process.platform === 'darwin' ? plist : process.platform === 'linux' ? unit : null;
  if (svc) {
    let text = ''; try { text = fs.readFileSync(svc, 'utf8'); } catch {}
    const ptr = text.match(/[^<>\s]*receiver\.mjs/)?.[0];
    if (!text) line(false, `Autostart installed (${svc})`, fixSetup);
    else if (/[\\/]_npx[\\/]/.test(ptr || '')) line(false, `Autostart points into an npx cache (${ptr}); npm can delete that and the receiver would stop at next login`, fixSetup);
    else if (!ptr || !fs.existsSync(ptr)) line(false, `Autostart target missing (${ptr || 'no receiver path found'})`, fixSetup);
    else line(true, `Autostart points at ${ptr}`);
  }
  let s = null; try { s = readSettings(); } catch (e) { console.log(e.message); }
  const want = envBlock(), env = s?.env || {};
  const missing = Object.keys(want).filter((k) => env[k] !== want[k]);
  line(!missing.length, `Claude Code telemetry settings in ${settingsFile}`, missing.length ? `${fixSetup}   (differs: ${missing.join(', ')})` : '');
  const age = lastEventAge();
  line(age != null, age != null ? `Last event ${ago(age)} (${cfg.out})` : `Last event: none yet (${cfg.out})`, 'restart Claude Code after setup and send a prompt');
  try { const { resolveCascade } = await import('./cascade.mjs'); const c = await resolveCascade(); line(true, `token-cascade found (${c.from})`); }
  catch (e) { line(false, 'token-cascade found', e.message); }
  console.log(`\nData folder: ${cfg.dataDir}   Port: ${cfg.port}${portFlag === undefined && cfg.port === 4318 ? ' (port busy? re-run with --port <free port>)' : ''}   Codename: ${cfg.codename || '(not set, board "you" row off)'}`);
  process.exit(bad ? 1 : 0);
}

function uninstall() {
  if (process.platform === 'darwin') {
    if (realHome) run('launchctl', ['unload', plist]);
    if (fs.existsSync(plist)) { fs.unlinkSync(plist); console.log(`Removed ${plist}`); } else console.log('No autostart to remove.');
  } else if (process.platform === 'linux') {
    if (realHome) run('systemctl', ['--user', 'disable', '--now', `${NAME}.service`]);
    if (fs.existsSync(unit)) { fs.unlinkSync(unit); console.log(`Removed ${unit}`); } else console.log('No autostart to remove.');
  }
  if (has('--env')) {
    // Put back only the telemetry keys, so any other settings you changed since setup stay.
    const cur = readSettings(); if (!cur) return console.log('No settings file; nothing to restore.');
    let old = {}; try { old = JSON.parse(fs.readFileSync(backupFile, 'utf8')).env || {}; } catch {}
    const env = { ...cur.env };
    for (const k of Object.keys(envBlock())) { if (k in old) env[k] = old[k]; else delete env[k]; }
    const next = { ...cur, env }; if (!Object.keys(env).length) delete next.env;
    write(settingsFile, JSON.stringify(next, null, 2) + '\n');
    console.log(`Telemetry settings removed from ${settingsFile}. Restart Claude Code to stop sending data.`);
  } else console.log('Telemetry settings left in place. Add --env to remove them too.');
  console.log(`Your data stays in ${cfg.dataDir}.`);
}

if (cmd === 'setup') setup();
else if (cmd === 'doctor') await doctor();
else if (cmd === 'uninstall') uninstall();
else if (cmd === 'start') { process.argv.splice(2, 1); await import('./receiver.mjs'); }
else console.log(`${NAME} <command>
  setup [--dry-run] [--port N]  point Claude Code at the receiver and start it at login
  doctor [--port N]   check the receiver is this install, autostart, settings, recent data
  start               run the receiver in this terminal
  uninstall [--env]   remove autostart (--env also removes the telemetry settings)`);
