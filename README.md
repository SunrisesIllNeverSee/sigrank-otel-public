# sigrank-otel

**See where your Claude Code output tokens actually went.**

`/cost` and usage tools tell you how much you used. This tells you what it became: file text written (code, docs, config), commands that did work (build and test, file operations, git, subagents), read-only looking around, failed tool calls, and a residual it does not guess at. Every number is tagged reported, derived or estimated. Nothing leaves your machine.

The dashboard opens on the Artifact tab: a bar of where your output tokens went (files written, commands that did work, read-only looking around, unattributed), with a screenshot to come.
<!-- TODO(owner): capture the dashboard on the Artifact tab, 30d window, save as docs/img/artifact-lane.png, then replace the line above with ![Artifact lane: where output tokens went](docs/img/artifact-lane.png) -->

## Install

Needs Node 22.13 or newer.

```
npx github:SunrisesIllNeverSee/sigrank-otel-public setup --dry-run   # shows every change first, writes nothing
npx github:SunrisesIllNeverSee/sigrank-otel-public setup
```

Restart Claude Code once, send a prompt, and open http://127.0.0.1:4318/. The dashboard opens on the Artifact tab. If something looks off, run `doctor` the same way (`... doctor`); it checks that the receiver on the port is this install, that autostart points at a stable folder, and that Claude Code is sending data.

The breakdown fills from telemetry collected after setup, so the first hours or day will look sparse; importing older history (backfill) is switched off until a known issue is fixed (see `docs/KNOWN_ISSUES.md` in the public repo).

**What it reads.** It reads `~/.claude/projects` transcripts locally; keeps only counts (class, day, characters, lines). The receiver drops user and account identity fields (`user.*`, `organization.id`) and prompt, response and system-prompt text fields before anything is written. Details and the two optional outbound calls are under [What it stores and sends](#what-it-stores-and-sends).

Status: working prototype (v0.1.0). MIT licensed.

## How it works

A local OpenTelemetry receiver for Claude Code listens on `127.0.0.1:4318` and writes to a file on your machine. The artifact lane joins each edit and command in your transcripts to Claude Code's own accept/reject/fail decision, fits a tokens-per-character rate on your own requests, and splits reported output tokens accordingly. The dashboard also scores usage the SigRank way (C:I:O pillars, Υ, class) under the other tabs.

## Commands

From a clone, `npm install` and then `node src/cli.mjs <command>` works the same way. If the package is installed, the command is `sigrank-otel-cc`. `setup` backs up `~/.claude/settings.json` once, adds the telemetry keys to its `env` block (other settings untouched), copies the app to `~/.local/share/sigrank-otel/app`, and starts it at every login from there (a macOS LaunchAgent or a Linux `systemd --user` service).

| Command | What it does |
|---|---|
| `setup [--dry-run] [--port N]` | Settings + autostart + prints the dashboard link |
| `doctor [--port N]` | Is the receiver on the port this install, is autostart pointing at the stable copy, are the settings in place, how old is the last event, is token-cascade found |
| `start` | Run the receiver in this terminal (no autostart) |
| `uninstall [--env]` | Remove autostart. `--env` also removes the telemetry settings (and restores any values the backup had) |

## What it stores and sends

**Stored locally.** Everything goes to `~/.local/share/sigrank-otel/otel.jsonl`. Before a record is written, the receiver drops identity and content fields: `user.*` (email, account id), `organization.id`, prompt text, response text, and system prompt previews (`src/receiver.mjs`, the `DROP` pattern). Session ids, token counts, costs, tool names and timings are kept.

**Sent off the machine.** Only two outbound calls exist, and neither happens unless you ask:

| Call | When | What goes out |
|---|---|---|
| `POST https://signalaf.com/api/plugins/sigrank/mcp` | Only while the dashboard's opt-in Board tab is open (cached 5 min) | A read-only leaderboard query. None of your telemetry is sent. |
| `POST https://signalaf.com/api/v1/snapshots` | Only when you press Submit, **and** `allowSubmit` is on in config, **and** you have a sigrank-mcp identity | A signed snapshot of your window totals. Without `allowSubmit` this is a preview that sends nothing. |

Nothing else leaves the machine. The receiver listens on loopback only.

**Read-only guard.** If you expose the dashboard through a tunnel or proxy, any request that isn't from loopback (non-loopback `Host`, or a `CF-Connecting-IP` / `X-Forwarded-For` header) can only `GET` the dashboard and `/api/*`. It cannot submit, write, or read `/api/config` (`src/receiver.mjs`, `isLocal`).

## Settings (all optional)

Settings live in `~/.config/sigrank-otel/config.json`. An environment variable overrides the file.

| Setting | Environment variable | Default |
|---|---|---|
| `port` | `SIGRANK_OTEL_PORT` | 4318 |
| `dataDir` | `SIGRANK_OTEL_DATA_DIR` | `~/.local/share/sigrank-otel` |
| `codename` | `SIGRANK_OTEL_CODENAME` | none (your row on the public board is not highlighted) |
| `cascadePath` | `SIGRANK_OTEL_CASCADE_PATH` | automatic |
| `retentionDays` | `SIGRANK_OTEL_RETENTION_DAYS` | keep everything |
| `allowSubmit` | `SIGRANK_OTEL_ALLOW_SUBMIT=1` | off |
| `mcpPath` | `SIGRANK_OTEL_MCP_PATH` | none. Optional: a local sigrank-mcp checkout, which adds the 7d+ SigRank row and Submit. Without it, scores are computed from the live OTel counts |

`node src/receiver.mjs <port> <file>` overrides the port and output file.

token-cascade (the scoring library) comes from this package's own dependency. If it's missing, the receiver tries `cascadePath` and then the optional sigrank-mcp checkout.

## Layout

| File | Role |
|---|---|
| `src/receiver.mjs` | OTLP/HTTP receiver (JSON and protobuf), scrubs records, serves the dashboard and `/api/*` |
| `src/score.mjs` | Pillars, cascade, board rows |
| `src/sessions.mjs` | Per-session list and popup (rank, percentiles, median comparison) |
| `src/history.mjs` | Daily log (a day ends at 05:00) and milestones |
| `src/usage.mjs` | Per-model usage windows |
| `src/extras.mjs` | Υ calculator, model detail, deltas, SVG card, board submit |
| `src/export.mjs` | Builds a static HTML snapshot of the dashboard with personal fields removed (`--demo`: aggregates only, for hosting) |
| `src/cli.mjs` | `setup` / `doctor` / `start` / `uninstall` |
| `src/artifact.mjs` | The artifact lane: reads local transcripts, keeps only class, day, character and line counts |
| `src/dashboard.html` | The dashboard (Artifact · Sessions · Daily · Milestones · Usage views, plus an opt-in Board) |

## Docs

- [`docs/KNOWN_ISSUES.md`](docs/KNOWN_ISSUES.md): independent audit of labels, numbers and pipeline (the public repo carries a short `KNOWN_ISSUES.md` instead).
- [`docs/dashboard-map.md`](docs/dashboard-map.md): what each dashboard surface reads.

## Not in this repo

This is a public snapshot of a private working repo. Internal planning notes, multi-agent coordination files and private research stay in the private repo.
