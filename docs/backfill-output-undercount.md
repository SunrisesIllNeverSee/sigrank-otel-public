# Backfill output undercount (streaming-start usage)

Status: investigated 2026-10-21. A fix is built behind `backfill.fixStreamingUsage`, **default off**. Nothing was re-backfilled and no data file was rewritten.

## Summary

Transcript records of **subagent** messages often carry the usage from the start of the stream, with `stop_reason` null. A 20K-character `Write` shows `output_tokens: 3`. The final usage was never written back. `backfill.mjs` copies that number, so logged (transcript-built) output for those messages is almost zero.

- In the OTel-covered span, every message whose transcript usage was finalized matches reported OTel output **exactly** (3,838 of 3,838 messages, 4,526,052 tokens each way). Every streaming-start message is far below it: 62,584 tokens in transcripts against 5,409,732 reported, **1.2%**.
- Over the whole span the transcript total is **46.2%** of reported output (4,588,636 against 9,935,784). The whole gap is streaming-start messages.
- It only reaches **logged** rows: the pre-telemetry history (2026-05 to 2026-07 and 2026-10-11 to 10-14). Rows from the OTel-covered span are already skipped by request id. Reported numbers, the artifact lane (tier 1, 2, 2b, residual) and class milestone dates are not affected.
- With the estimate on, logged output over those months rises by about **17% (4.17M tokens)**. Class promotion dates and token-total milestone dates do not move. The "Best day · output" personal-best chain changes.

## Evidence

### What the transcripts hold

Scan of `~/.claude/projects` (583 files, 35.4K assistant records with usage, about 17.9K unique non-test messages) and `~/.claude/projects-archive` (1,673 files, 25,618 unique non-test messages). A message is a `message.id`; Claude Code writes one transcript record per content block, so a message has one to six records.

| | current projects | archive (2026-05 to 07) |
|---|---|---|
| unique non-test messages | ~17.9K | 25,618 |
| last record `stop_reason` null | ~10.4K (58%) | 2,434 (9.5%) |
| of those, subagent (`isSidechain`) | all but 1 | 2,426 (8 main-thread) |
| recorded output of those messages | ~111K | 39,079 |
| recorded output of everything | ~8.0M | 21.1M |

- A finished message has `stop_reason` set and the final usage on its **last** record. Earlier records of the same message can still hold the start-of-stream value (1,290 messages in the current folder have differing `output_tokens` across their records), and in many messages every record carries the final value. In no message does the last record hold less than an earlier one (0 of 18,119 messages in the current folder), so "keep the last record" always keeps the largest.
- A streaming-start message keeps the small value from the start of the stream on every record, with `stop_reason` null. Example pattern: record 1 `thinking` (blank), record 2 `tool_use` Write with 20,726 characters of input, both `output_tokens: 3`.
- Content size per recorded output token: about 1.8 characters for finalized messages, about 110 for null-stop ones.
- Only 36 of ~10.4K null-stop messages (current folder) record at least half of what their content implies.
- Main-thread messages are almost never affected (1 of 5,820). Subagent messages are (84% in the current folder).

### Does backfill already dedupe?

Yes, and it keeps the right record. `backfill.mjs` keys on `message.id` within a file and keeps the **last** record (`last.set`), and across files it keeps the first copy (`seenReq`). For finished messages the last record is the final one (see above). Across resumed or forked files, 615 message ids appear in more than one file (both folders together); none differs between finalized and null-stop and one differs in output. `requestId` and `message.id` are one to one except for one request. So the undercount is not a dedupe bug. The kept record is the last one and the last one is still the streaming-start value.

### Cross-check against OTel

Span: 2026-10-14T23:56Z to 2026-10-21T08:37Z (the snapshot). Join on `request_id`: 10,066 transcript messages match an OTel `api_request`.

| group | messages | transcript output | OTel output | ratio |
|---|---|---|---|---|
| finalized (stop_reason set) | 3,838 | 4,526,052 | 4,526,052 | 1.0000 (all 3,838 equal) |
| streaming-start (stop_reason null) | 6,228 | 62,584 | 5,409,732 | 0.0116 (1 of 6,228 equal, by chance) |
| all matched | 10,066 | 4,588,636 | 9,935,784 | **0.462** |

Streaming-start messages are 61.9% of matched messages and 54.4% of reported output. They are the `agent:builtin:workflow-subagent` and `agent:builtin:general-purpose` calls. Outside the join: 11 non-harness OTel requests have no transcript record, and 997 harness requests (155,552 tokens: summaries, titles, suggestions) never appear in transcripts, which the scorer already excludes.

## Detection rule

A message is streaming-start when the **last transcript record of its `message.id` has `stop_reason` null** (`isStreamingStart` in `src/streaming-usage.mjs`). Check against OTel: the rule found 6,228 messages, and 6,227 of them were wrong in the transcript; none of the 3,838 finalized messages were wrong. A message with `stop_reason` null may also be a real interruption (about 9 main-thread cases). The estimate below is still the better number for those, and they are marked estimated like the rest.

## Proposed fix (implemented, off by default)

Replace the recorded value with an estimate from the message's content, and say so. No exact value exists in the transcript (the parent's task-notification carries one total per subagent; what it sums was not verified, so it is not used).

```
output_tokens ≈ 52 + 0.453 × chars + 450 × blankThinkingBlocks
```

`chars` is text characters, thinking characters, and the JSON length of `tool_use` input, summed over all records of the message. A thinking block with no text (these transcripts redact it) is charged a flat 450 tokens, because hidden thinking is most of what a short message costs. The coefficients are a least-squares fit of reported OTel `output_tokens` on that content, over the 6,228 matched streaming-start messages, and live in `FIT` in `src/streaming-usage.mjs`.

How good it is:

- In-sample total: 5,410,049 against 5,409,732 reported (1.000).
- Ten folds split by file (fit on nine, predict the tenth): total 1.000, per day 0.96 to 1.11 of reported, per-message mean absolute error 39% of the sum. Treat any single message as a rough guess and the total as good to a few percent.
- Out of sample (models and months OTel never saw), run on **finalized** subagent messages where the true value is known: 1.06 (2026-10, 1,931 messages), 1.07 (2026-05, 252), 1.08 (2026-06, 5,213), 0.80 (2026-07, 212). So expect about +8% high on the older models in the bulk, and a wider band in July.
- It is not meant for main-thread prose: on finalized main-thread messages it runs 0.89 to 1.21 of the true value.

When the flag is on, a row for a streaming-start message gets `estimated: true` and `output_tokens_logged` (the transcript's own number). `rowGrade()` already maps `estimated: true` to the `estimated` grade, so every view that groups by grade shows it with the dashed estimated tag and the day or session shows `mixed` when it also holds logged rows. The row's input and cache fields are exact; the grade is per row, so they are graded estimated too. Messages the estimate would not raise are left alone.

Config (`~/.config/sigrank-otel/config.json`):

```json
{ "backfill": { "fixStreamingUsage": false, "roots": [] } }
```

- `fixStreamingUsage` defaults to false. Env override: `SIGRANK_OTEL_BACKFILL_FIX_STREAMING_USAGE=1` (or `0`).
- `roots` lists the transcript folders to read. Empty means `~/.claude/projects`, as before. Env: `SIGRANK_OTEL_BACKFILL_ROOTS=a:b`. It exists because of the archive risk below.
- With the flag off, the rows written are byte-identical to the previous `backfill.mjs` (checked with `cmp` on the default root). The run only prints one extra line counting the streaming-start messages it saw, the recorded output and the estimate.

## Measured impact

Computed in a temp dir against the snapshot OTel file (read-only), rows after the snapshot end excluded (the real receiver covers those from OTel). "Logged output" is the backfill's `output_tokens` summed from `api_request` rows.

| month | requests | logged output now | with estimate | added | added % | messages estimated | recorded output of those |
|---|---|---|---|---|---|---|---|
| 2026-05 | 4,066 | 3,240,845 | 3,363,950 | 123,105 | 3.8% | 64 | 609 |
| 2026-06 | 20,412 | 17,198,071 | 18,516,104 | 1,318,033 | 7.7% | 2,304 | 37,525 |
| 2026-07 | 1,140 | 687,303 | 728,118 | 40,815 | 5.9% | 63 | 746 |
| 2026-10 (before OTel, 10-11 to 10-14, plus 2 on 10-15) | 6,359 | 3,077,984 | 5,767,372 | 2,689,388 | 87.4% | 3,015 | 37,249 |
| total | 31,977 | 24,204,203 | 28,375,544 | 4,171,341 | 17.2% | 5,446 | |

Of the estimated rows, 5,437 are subagent calls and 9 main-thread. The 2026-05, 06 and 07 rows come from `~/.claude/projects-archive`, not from `~/.claude/projects`.

The months OTel covers (2026-10-15 onward) are unchanged: a request OTel reported is skipped by the backfill, so the estimate never touches it. 2026-10 above is almost all of 10-11 to 10-14.

### Class milestone dates

Run through `history()` on three row sets: the backfill now served, a fresh backfill with the flag off, a fresh backfill with it on (same OTel rows).

- **Class promotions: no date changes.** All 12 are identical (IGNITER II 2026-05-11 through SEEKER I 2026-06-30, and BASE III 2026-10-17). The all-time class stays BASE III; all-time Υ over the 180-day window moves from 1,305.15 to 1,464.49.
- **Token-total milestones: no date changes.** Σ tokens is dominated by cache, and output is a small part of it. 1M, 10M, 100M tokens (2026-05-10), 1B (2026-06-04), 5B (2026-06-28) and the per-model steps all keep their day.
- **Best-day milestones change.** The feed has 71 milestones against 72. The "Best day · output" chain is the part that moves: 2026-05-30 goes from 665.9K to 785.3K, a new personal best appears on 2026-10-13 (2.4M), and the 2026-06-18 and 2026-06-26 bests are no longer bests. The "Best day · Σ tokens" entries keep their dates and shift by about 0.02%.
- **Daily output and Υ** change on 29 days (May 12 to Jul 2, and Oct 11 to 15 and 20). Output on those days rises by 0.01% to 141%; the largest are 2026-10-12 (992,523 to 2,387,376 output) and 2026-06-22 (1,677,306 to 2,147,569). Daily class labels do not change.
- The dashboard's windows inside the OTel span (1d and 7d) do not change. 30d, 90d and all-time change by the amounts above.

### Related, not caused by this

A fresh backfill with the default root rebuilt only 2026-10: 7,719 requests against 33,338 requests when the archive is added. The existing `backfill.jsonl` has 4,066 + 20,412 + 1,140 requests for 2026-05 to 07 (exactly what `projects-archive` yields), so those months are **not rebuildable from `~/.claude/projects`**.

## Test command: compare before and after in a temp dir

Both runs write to a temp dir. The second argument is required; without it `backfill.mjs` writes to the configured data dir.

```bash
cd <repo>
T=$(mktemp -d); LIVE="$SIGRANK_OTEL_DATA_DIR/otel.jsonl"     # read only; any copy of otel.jsonl works
R="$HOME/.claude/projects-archive:$HOME/.claude/projects"
SIGRANK_OTEL_BACKFILL_ROOTS=$R node src/backfill.mjs "$LIVE" "$T/off.jsonl"
SIGRANK_OTEL_BACKFILL_ROOTS=$R SIGRANK_OTEL_BACKFILL_FIX_STREAMING_USAGE=1 node src/backfill.mjs "$LIVE" "$T/on.jsonl"
node -e '
const fs=require("fs"),sum=(f)=>{const m={};for(const l of fs.readFileSync(f,"utf8").split("\n")){if(!l)continue;const r=JSON.parse(l);if(r.name!=="claude_code.api_request")continue;const k=r.attrs["event.timestamp"].slice(0,7);const o=m[k]||(m[k]={n:0,out:0,est:0});o.n++;o.out+=r.attrs.output_tokens;if(r.attrs.estimated)o.est++}return m};
const a=sum(process.argv[1]),b=sum(process.argv[2]);for(const k of Object.keys(b).sort())console.log(k,"requests",b[k].n,"output",a[k].out,"->",b[k].out,"estimated msgs",b[k].est)' "$T/off.jsonl" "$T/on.jsonl"
node scripts/test-streaming-usage.mjs        # unit checks plus a fixture run, flag off and on
rm -rf "$T"
```

With the flag off, `cmp` between a run of the previous `backfill.mjs` (`git show HEAD~:src/backfill.mjs`, in a scratch copy of `src/`) and this one prints nothing. To compare milestones, load both outputs with the OTel rows through `history()` in separate processes (it memoizes on row count).

## Risks

- **It is an estimate.** Per message about ±39% of the sum, bulk about ±8% on older models; hidden thinking is modeled as a flat charge per block, not measured. It is graded `estimated`, never `logged` or `reported`.
- **The fit is for 2026-10 workflow subagents** on claude-sonnet-5-5 and claude-opus-5-5. 2026-05 to 07 (opus-4-8, sonnet-4-6, haiku-4-5, fable-5) is an extrapolation checked only by the backtest above.
- **A re-backfill with default roots loses history.** 2026-05 to 07 exist only in `~/.claude/projects-archive` (about 25.6K requests). Always set `backfill.roots` to both folders, or the new file drops them.
- **A re-backfill after the month rolls over double counts.** `backfill.mjs` reads only `otel.jsonl` for the live request ids. After the first rotation (`otel-YYYY-MM.jsonl`, first maintain run after 2026-11-01 UTC) October's OTel requests are no longer seen as live, so the backfill would write them again as logged rows. Re-backfill before then, or teach the backfill to read the monthly files first. Not changed here.
- **Running receiver.** The receiver loads `backfill.jsonl` incrementally by byte offset. Replacing it with a larger file under a running receiver mis-reads it. Write to a temp file, keep the old one, swap, restart the receiver.
- **The grade is per row.** A row with an estimated output also has exact input and cache fields, graded estimated with it.
- **Scores move.** Υ, Scale and daily bests that read logged output change for 30d, 90d and all-time windows (not for windows inside the OTel span). A board submit made after the flip would carry the higher output, labeled estimated in the dashboard only; the board does not see the grade.
- **Until it is on, logged output is a floor.** The dashboard says "logged" for those days without marking the undercount. A one-line note was added to the limits in `docs/artifact-measurement.md`.

## Not affected

Reported (OTel) rows, the artifact lane (tier 1, tier 2, tier 2b and the residual all read reported rows and transcript tool inputs), the git-local counts, the SigRank formulas, class thresholds and canon names. The scoring code was not changed.
