# SQLite run ledger

[`ledger.mjs`](../scripts/ledger.mjs) records one run across agents and hosts.
It uses `node:sqlite` and has no package dependencies. Use Node 22.5 or newer
with SQLite enabled. If the import fails, the module warns once on stderr,
`sqliteAvailable()` returns false, and tracking skips writes. The CLI exits 0.

## Paths and run selection

The default directory is `$PSTACK_RUNS_DIR` or `~/.agents/pstack/runs`.
Each run has its own directory.

| Path under `<runsDir>/<runId>/` | Contents | Path helper |
| --- | --- | --- |
| `leaves/<agentId>.sqlite` | One agent's own records | `leafDbPath(runId, agentId, { runsDir })` |
| `agents/<agentId>.sqlite` | The parent's records and all merged descendants | `agentDbPath(runId, agentId, { runsDir })` |
| `run.sqlite` | The run across all merged branches and hosts | `runDbPath(runId, { runsDir })` |

`resolveCurrentRun({ runId, cwd, env, runsDir })` takes the first available
ID from `runId`, `env.PSTACK_RUN`, and `.pstack/run.json`. It looks for the
pointer from `cwd` up to the Git root. It returns `null` outside a run.
Only a matching pointer supplies agent metadata. An explicit `runsDir`
overrides the environment and the pointer.

`startRun({ repo, harness, model, effort, host, workflowTag, runId, rootAgentId, runsDir, cwd, writePointer })`
creates the root leaf and `run.sqlite`. Omitted IDs default to UUIDs.
The return value includes the worktree and these pointer fields.
Set `writePointer: false` to skip the pointer.

```json
{
  "v": 1,
  "runId": "demo",
  "agentId": "lead",
  "parentId": null,
  "repo": "demo/atlas",
  "host": "controller",
  "runsDir": "/work/runs"
}
```

Each writer opens its own leaf. If the filesystem denies the write with
`EACCES`, `EPERM`, or `EROFS`, the writer uses
`<worktree>/.pstack/leaves/<agentId>.sqlite`. It copies a readable existing
leaf first so finish records keep their start metadata. Git supplies the
worktree root. Outside Git the writer uses the working directory.
If SQLite cannot create its WAL side files in a read-only directory, the
writer can open a checkpointed leaf with `mode=ro&immutable=1`. It uses
this fallback only when the leaf has no `-wal` file.

After the writers stop, call `drainDropBoxes({ worktree, runId, runsDir })`
before removing the worktree. The function returns the drained agent IDs.
Pass `agentId` to drain one writer while its siblings still run. Omit
`agentId` to drain the whole worktree. The function skips other runs and
reports unreadable files on stderr. It leaves those files in place.
It removes a copy only after its merge and checkpoint succeed. If the copy
changes during the merge, the function leaves it for the next drain.

## Records and keys

`record(kind, payload, ctx)` accepts the context returned by `startRun`.
The typed helpers take `(payload, ctx)`. A child sets `agentId` and
`parentId` on its start record and uses its own `agentId` on later records.
Use camelCase or the SQL column names in the payload. For example,
`toolName` maps to `tool_name`. Arrays and objects such as `files`, `tests`,
`timeline`, and `payload` map to the matching `_json` columns.

[The version 1 schema](../scripts/ledger-schema.mjs) lists every column.
Each table has a primary key, UTC `updated_at`, and integer `seq_ms`.
The latter records epoch milliseconds. `schema_meta` stores the schema
version and run ID. The other tables hold the following records.

| Record type | Helper | Table | Key |
| --- | --- | --- | --- |
| `workflow.tag` | `tagWorkflow` | `runs` | run ID |
| `agent.started`, `agent.finished` | `recordAgentStarted`, `recordAgentFinished` | `agents` | agent ID |
| `usage.bucket` | `recordUsageBucket` | `usage_buckets` | agent ID, model, effort, hour |
| `tool.call` | `recordToolCall` | `tool_calls` | call ID |
| `error` | `recordError` | `errors` | error ID |
| `hook.event` | `recordHookEvent` | `hook_events` | event ID |
| `issue.synopsis` | `recordIssueSynopsis` | `issue_synopses` | run ID, issue number |
| `pr.linked` | `recordPrLink` | `pr_links` | run ID, repo, PR number, round |
| `pr.outcome` | `recordPrOutcome` | `pr_outcomes` | run ID, repo, PR number |
| `decision` | `recordDecision` | `decisions` | decision ID |
| `tackle.run` | `recordTackleRun` | `tackle_runs` | run ID |
| `tackle.round` | `recordTackleRound` | `tackle_rounds` | run ID, issue number, round, kind |
| `lane.status` | `recordLaneStatus` | `lane_status` | event ID |
| `sync.watermark` | `setSyncWatermark` | `sync_watermarks` | run ID, host |
| `ingest.cursor` | `record` | `ingest_cursors` | agent ID, transcript path |

Agent rows keep the requested, sheet, and actual model and effort separate.
Use a stable event ID or transcript reference when recording repeated actions.
Without an ID the ledger derives one from the supplied event fields, including
an explicit `ts`. Identical inputs describe the same event. Write cumulative
usage for each hour. A retry replaces the bucket and never adds it twice.

For `pr.linked`, an explicit `coordinatorAgentId` takes precedence.
Otherwise the ledger walks the writer's parents to the nearest agent with
`coordinates = 1`. If none qualifies, it uses the run's root agent or,
when the root is unknown, the writer.

## Redaction

Keep raw prompts, replies, and file contents in the original transcript.
Use `transcriptPath` and `transcriptRef` to point to the message or line.
The writer and delta importer accept only schema fields.
[`scrubText`](../scripts/ledger-redact.mjs) replaces recognized credentials
with `[REDACTED]` before storage. It covers bearer credentials, Basic,
Token, and Digest authorization headers, passwords in URLs, private key
blocks, and GitHub, OpenAI, Anthropic, Slack, and AWS access key patterns.
It scrubs assignments and JSON fields, including escaped JSON previews.
Examples include `PASSWORD`, `TOKEN`, `SECRET`, `STRIPE_KEY`, and `signingKey`.
The default limit of 4,096 UTF-8 bytes includes the `… [truncated]` marker.
Structured JSON keeps its shape and applies the limit to individual strings.
`scrubRecord(obj, fields)` returns a copy with the selected text fields scrubbed.

## Merge, recovery, and sync

Writable databases use WAL, a 5,000 ms busy timeout, and disabled foreign
keys so a child can arrive before its parent. `checkpointDb(db)` runs
`PRAGMA wal_checkpoint(TRUNCATE)` before a file handoff.

`mergeDb(sourceDbPath, targetDbPath)` attaches the source read-only. One
transaction copies the tables by primary key. The newer `updated_at` wins,
with `seq_ms` as the tie breaker. The source wins an exact tie.

Agents, issue synopses, PR outcomes, and tackle runs can receive partial
updates from several leaves. A missing field keeps its recorded value.
The earliest start time wins. A generic finish keeps the agent's original
kind, parent, role, model, and coordination flag. Empty default lists
preserve recorded PR history, issue lists, and noteworthy events.
The root's GitHub sync writer owns PR outcomes. Gate, review, queue, and
flaky failure flags stay set for the run, even after a PR merges.

`mergeUpward({ runId, agentId, runsDir, worktree })` drains only that
agent's drop-box. It combines the child's leaf and existing subtree with
each parent's leaf, then updates `run.sqlite`. The merge keeps the
finalized leaves intact.

`recoverRunFromLeaves({ runId, runsDir })` rebuilds the parent and root
databases in a staging directory before replacing them. Stop writers first.
Recovery needs all final leaves, including remote copies. It cannot recover
rows held only in the old root, such as local sync watermarks.

`exportDelta({ runId, since, runsDir, agentId, limit })` returns
`{ v: 1, runId, cursor, hasMore, tables }`. The default page has at most
1,000 rows. An ISO timestamp selects rows updated strictly after that time.
Pass the returned cursor unchanged as `since` for each subsequent page.
It includes the timestamp, table, and primary key so a page boundary can
split rows with the same timestamp. Keep the last cursor for the next poll.

When a drop-box drains, new and changed rows advance `updated_at` and
`seq_ms` to at least the drain time and past the host's prior updates.
The event's `ts` stays unchanged. The next poll includes late arrivals
even when the events occurred before the previous poll.

`applyDelta({ runId, delta, runsDir, host })` applies a page to `run.sqlite`
in one transaction. With `host`, it also advances that host's watermark.
A retry cannot move the cursor backward. Record a failed poll with
`setSyncWatermark({ host, status: "unreachable", error }, ctx)` to preserve
the last successful timestamp and cursor.

A lane that runs tackle has its own run ID on its host, so a pull of the
launching run does not include it. `ledger.mjs pull --lanes --run <id>`
finds the tackle run of each lane that run launched, copies the remote ones
under their own IDs, and refreshes PR results for all of them.
It changes nothing on the remote hosts.

At wrap-up, stop the writers and drain all drop-boxes on each host.
Run a final full sync for each host. Omit `since` and `agentId` on the
first `exportDelta` call. Apply each page and pass its cursor as `since`
until `hasMore` is false. Replaying rows already sent by a poll is safe.

## Queries

`readRun({ runId, runsDir, agentId })` returns arrays keyed by SQL table name.
It combines merged rows with live leaves by primary key. An optional
`agentId` selects the agent and its descendants.
`totals({ runId, runsDir, agentId, by })` returns `own` and `subtree` usage,
agent and PR counts, failures, first-pass counts, unlinked PRs,
`missingHosts`, and unreported fields by agent.

`input`, `output`, `cacheRead`, and `cacheWrite` stay separate.
A field with no reports is SQL `NULL`, JSON `null`, and CLI `not reported`.
If only some rows report a field, the total sums those rows,
sets `partialMissing`, and lists the field in `unreportedFields`.

A PR counts once even if several gates fail. Each failure category counts
separately. The first round owns attribution. The first-pass numerator counts
merged PRs without retries or failures. The denominator counts linked PRs
with a merge, closure, or recorded failure. Groups below ten omit the
percentage. These numbers do not rank models.

`exportDecisionsTsv({ runId, runsDir, agentId })` orders decisions by time
and ID. The columns are `ts`, `phase`, `decision`, `why`, `evidence`, and `result`.
Tabs, carriage returns, and newlines become spaces. A leading `=`, `+`,
`-`, `@`, or `"` gets a single quote prefix.

`pruneIdleRuns({ runsDir, maxAgeDays, now })` removes only completed or stale
sessions older than the retention window. The default is seven days.
It keeps tagged runs, child agents, tool calls, PRs, decisions, other
forensic events, and directories with unexpected files.

## CLI

The commands below use the script path relative to the repository root.
Use `--run` to override the active run and `--runs-dir` to select a store.

```sh
ledger=plugins/pstack/skills/poteto-mode/scripts/ledger.mjs
node "$ledger" start --run demo --agent lead --repo demo/atlas --workflow-tag tackle
node "$ledger" record agent.started --agent lane --parent-id lead --kind lane
node "$ledger" record usage.bucket --agent lane --json '{"model":"m","effort":"high","calls":1,"input":25,"cacheWrite":null}'
node "$ledger" status lane START "Issue 42"
node "$ledger" record agent.finished --agent lane --outcome done
node "$ledger" merge-up --agent lane
node "$ledger" totals --by model --agent lead --json
node "$ledger" export --json
node "$ledger" export-decisions --tsv
node "$ledger" export-delta --since 2026-01-01T00:00:00Z --limit 100
node "$ledger" export-delta
node "$ledger" apply-delta --host build-host --file page.json
node "$ledger" recover --run demo
node "$ledger" prune --max-age-days 7
```

Each `status` command records a new transition, even when the lane repeats
the same state and detail. Pass `--ts` for the event time and `--event-id`
for a stable ID when retrying a transition.
`apply-delta` also reads a JSON page from stdin or `--json`.
`totals --by` accepts `coordinator`, `writer`, `role`, or `model`.
Model groups include effort. Omit `--json` for text output.

The sample under `tests/fixtures/ledger/sample/run.sqlite` has six agents.
Rebuild and inspect it with these commands.

```sh
node tests/fixtures/ledger/build.mjs
node plugins/pstack/skills/poteto-mode/scripts/ledger.mjs totals --runs-dir tests/fixtures/ledger --run sample
```
