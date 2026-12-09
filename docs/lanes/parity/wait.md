# Command parity: `wait`

This document records the Workrex behavior at tag `v0.1.284-rex.2` (`src/command/wait.rs` and the `Commands::Wait` arm in `src/cli.rs`) that `plugins/pstack/skills/lane/scripts/lib/commands/wait.mjs` carries, adapts, or drops.

## Flags

| Long | Short | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| `--status` | none | `<STATUS>` | `done` | Target status to wait for (`working`, `waiting`, or `done`). Any other value prints an error to stderr and exits 1. | carry |
| `--timeout` | none | `<TIMEOUT>` | none | Maximum wait time in seconds (non-negative integer). When exceeded, prints `Timeout waiting for: <names>` to stderr and exits 1. | carry |
| `--any` | none | none | `false` | Return 0 as soon as any named lane reaches the target status (or has its worktree removed), instead of waiting for all named lanes. | carry |

Positional arguments: `<WORKTREES>...` (required, variadic). One or more lane names (handle, branch, `project:handle`, or session reference).

## Exit codes

`wait` owns its exit codes and catches every `LaneError` from `findLane` so no refusal reaches `cli.mjs`, where `ambiguous` would map to exit 4 (`wait`'s code for a stalled agent) and `notFound` would map to exit 5.

| Code | Condition | Workrex source | Verdict |
|---|---|---|---|
| `0` | Every named lane (or one lane with `--any`) reached `--status` or had its worktree removed. | `src/command/wait.rs:160-176,184-186,233-257,270-272` | carry |
| `1` | Timeout elapsed, target name could not be resolved (unknown, ambiguous, or unreachable at lookup), or invalid `--status` value. | `src/command/wait.rs:19-43,65-75,126-142` | carry |
| `2` | CLI usage error (missing `<WORKTREES>`, unknown flag, missing flag value, or non-integer `--timeout`). | `src/cli.rs:672-688` | carry |
| `3` | An agent that `wait` observed running during this wait exited while its worktree still exists. | `src/command/wait.rs:177-180,258-262` | carry |
| `4` | A prompted agent fired no status within 30 s of launch (`FIRST_HOOK_GRACE_SECS`). | `src/command/wait.rs:188-190,241-246,273-275,283-291` | carry |

## Output

All progress and error messages go to standard error. Standard output is empty. `wait` has no `--json` flag.

Elapsed durations use `formatElapsed(ms, "precise")` (`45s`, `5m 03s`, `2h 05m`), matching `util::format_elapsed_duration` (`src/util.rs:300-315`).

| Event | Stream | Format |
|---|---|---|
| Lane reached target status | stderr | `<name>: <status> (<elapsed>)` |
| Local lane worktree removed | stderr | `<name>: merged (<elapsed>)` |
| Remote lane worktree removed | stderr | `<name>: removed (<elapsed>)` |
| Agent exited while worktree exists | stderr | `<name>: agent exited unexpectedly` |
| Agent stalled past 30 s launch grace | stderr | `<name>: stalled: no status hook 30s after launch. Run \`lane capture <name>\` to see its screen, and answer any prompt with \`lane send <name>\`.` |
| Timeout elapsed | stderr | `Timeout waiting for: <name1>, <name2>` (remaining unreached names in CLI order) |
| Resolution error or invalid `--status` | stderr | `Error: <message>` |

## Effects

`wait` writes no lane or session state of its own and mutates no multiplexer state. Shared lookup (`findLane` in `lanes.mjs`) may prune stale pointer entries for removed worktrees while resolving targets. It reads each lane's turn fence via `readSent` (`lanes.mjs`), checks worktree existence via `inspectPath` (`git.mjs`) when an agent disappears or has not yet reported, and observes only the named lanes using `status.mjs` rules (`laneStatus`, `fenceAdmits`, `fenceLapsed`, `POLL_INTERVAL_MS`).

## Inputs

- CLI arguments: `<WORKTREES>...`, `--status`, `--timeout`, `--any`.
- Lane records and pointers via `findLane` (`lanes.mjs`).
- Turn fences (`sent.json`) via `readSent` (`lanes.mjs`).
- Live observations via each lane's `LaneDriver` (`statusMany` when available, else `status`).
- Reads no environment variables or config keys directly.

## Behavior no flag shows

- **Never refuses a lane with no running agent.** If a lane has `session: null` or `driver.status` returns `null` before any observation is seen, `wait` keeps waiting for an agent to appear. Exit 3 fires only for an agent seen during this wait.
- **Worktree removal counts as reached.** When a seen agent disappears (or an unattached lane's worktree disappears) and `inspectPath` reports the worktree is gone, `wait` prints `<name>: merged (<elapsed>)` (local) or `<name>: removed (<elapsed>)` (remote) and counts that lane as reached (exit 0 when complete or with `--any`).
- **Unreachable host is not gone.** When `driver.status`, `driver.statusMany`, `readLane`, or `inspectPath` throws because a host cannot be reached, `wait` treats the lane as unobserved and keeps waiting until the host recovers or `--timeout` elapses.
- **Turn fence.** Each lane's `SentTurn` from `readSent` is checked with `fenceAdmits` and `fenceLapsed` (`status.mjs`). The fence lapses 120 s after `fence.at` on the controller clock. If `readSent` throws a transport error, the lane stays unobserved and retries on later rounds rather than dropping its fence.
- **Exit precedence.** After each full read pass, one pure function, `decide(carried, pass, now, opts)`, processes all lanes and chooses every exit in fixed order: reached (exit `0`), agent exited (exit `3`, first lane in CLI order with `no_agent` and `seenAgent === true`), and stalled (exit `4`, first non-`tmux` lane in CLI order with `laneStatus(...) === "stalled"`). With `--any`, a lane that reaches the target in the pass always beats a stalled or exited lane in the same pass, and only the first winner in CLI order is emitted. When the deadline passes at the start of a round (`elapsed > timeout`, or immediately for `--timeout 0`), `runLoop` prints `Timeout waiting for: <remaining>` and exits `1`.
- **Poll-only loop.** `wait.mjs` runs one sequential poll loop (`runLoop`) with no `driver.watch` subscription, no event queue, and no overlapping reads. The monotonic wait clock starts before target resolution (`findLane`). Each round checks the deadline (`timeout === 0 || elapsed > timeout`), runs one sequential `readPass` (`statusMany` batched by `(driver, host)` or sequential `status`, then `readLane` on every `seen === null` with `statusMany` batching for newly attached or replaced sessions, then `inspectPath` for lanes still without an agent, then `readSent` on every pass for live observations without caching, retrying on later passes if it throws), feeds the pass into `decide(carried, pass, now, opts)` over `status.mjs` helpers (`laneStatus`, `fenceAdmits`, `fenceLapsed`, `POLL_INTERVAL_MS`, `formatElapsed`) using monotonic `elapsedMs` for printed `(Xs)` and wall clock `now` for ISO timestamps, writes output or exits (under `--any`, emitting only the first winner in CLI order), and sleeps a full `POLL_INTERVAL_MS.wait` (2 s) tick without clamping.
- **Driver batching limit.** When a driver exposes `statusMany`, a slow `driver.statusMany` batch read holds that round until the batch call finishes. If `driver.statusMany` throws, every lane in that batch is marked unreachable for that pass (keeping carried state untouched, without falling back to `driver.status`).
- **Deliberate difference from Workrex: scoped, paced, batched polling.** Workrex's `wait` reconciles every agent on the multiplexer server (`StateStore::load_reconciled_agents` in `src/command/wait.rs:201`), which caused about 500 requests/s across all sessions when waiting on 15 lanes and destabilized the Rex server. `lane wait` intentionally differs in four ways:
  1. It queries only the lanes named on the command line and never walks unrelated sessions or blocks on the server.
  2. It waits at least 2 seconds between polling rounds (`POLL_INTERVAL_MS.wait = 2000`) and stops querying lanes that have already reached their target.
  3. It batches all pending lanes on the same `(driver, host)` pair into one `driver.statusMany(sessions)` call per round when the driver offers it, marking the batch unreachable if `statusMany` throws, falling back to sequential `driver.status` only for session keys omitted from a valid batch result, and falling back to sequential `driver.status` when `statusMany` is absent.
  4. `tests/lane-wait.test.mjs` verifies with a counting driver that waiting over 15 lanes for 10 seconds makes at most 6 rounds (at most 90 `status` calls without `statusMany`, or at most 6 `statusMany` calls with it) and zero calls for bystander sessions.
- **Deliberate difference from Workrex: lane records only.** Workrex's `resolve_worktree_path` accepts any local git worktree even without a lane record (`src/command/wait.rs:31-37`). `lane wait` resolves targets through `findLane` (`lanes.mjs`), which operates on lanes with a `Lane` record.
- **Deliberate difference from Workrex: stall message.** Workrex's stall message ends with `run workrex setup` (`src/command/wait.rs:288`). `lane` has no `setup` subcommand (pstack setup covers hooks), so the stall message names `lane capture <name>` and `lane send <name>` without a `setup` hint.
- **Deliberate difference from Workrex: full-pass evaluation under `--any` and unseen local worktree removal.** Two edge-case behaviors intentionally differ from Workrex's per-lane early-return loop:
  1. Under `--any`, `lane wait` reads all pending lanes in the pass and evaluates them together in `decide`, so a lane reaching the target in the same pass always wins (exit `0`, printing only the first winner in CLI order) over an earlier lane that exited or stalled, whereas Workrex checks lanes one by one and can exit `3` before seeing a later winner (Workrex already defers exit `4` stalls until after the pass).
  2. When a local lane's worktree is missing (`inspectPath` returns `"missing"`), `lane wait` reports `<name>: merged (<elapsed>)` and counts it as reached even if no agent was observed before removal (`seenAgent === false`), whereas Workrex only reports `merged` for local lanes after observing an agent.

## Shared code

Confirmed against `src/command/wait.rs` and `src/cli.rs` (`Commands::Wait`, lines 671-688 and 1323-1328). Every shared capability is already covered by "What commands share" in `docs/lanes/plan.md`.

| Workrex source | Items | `lane` file | Unit | Notes |
|---|---|---|---|---|
| `src/cli.rs` | `Commands::Wait`, `AgentTargetParser` | `cli.mjs`, `commands/wait.mjs` | 1, 24 | Dispatch passes variadic `<WORKTREES>`, `--status`, `--timeout`, `--any`; no `reject_remote` (supports remote lanes). |
| `src/workflow/mod.rs` | `workflow` types | `types.mjs` | 1 | `Lane`, `SentTurn`, `AgentObservation`, `LaneDriver`. |
| `src/agent_error.rs` | `AgentErrorKind` | `errors.mjs` | 1 | `LaneError` caught inside `wait.mjs` so all lookup refusals return 1. |
| `src/config.rs`, `src/remote/mod.rs` | `Config` | `config.mjs` | 7 | Accessed indirectly via `context` for host/driver resolution. |
| `src/git/mod.rs` | `WorktreeNotFound`, `find_worktree`, `get_repo_root_if_present_in`, `is_git_repo`, `list_worktrees_with_main_in` | `git.mjs` | 8 | `inspectPath` checks whether a lane's worktree still exists after exit. |
| `src/remote/agents.rs`, `src/remote/cache.rs`, `src/state/store.rs`, `src/state/types.rs`, `src/workflow/agent_resolve.rs`, `src/util.rs` (`canon_or_self`) | `find_target`, `WorkspaceRecord`, `all`, `now`, `sent_turn`, `StateStore`, `PaneKey`, `match_agents_to_worktree`, `resolve_worktree_agents_from_snapshot`, `canon_or_self` | `lanes.mjs` | 8 | `findLane`, `readLane`, `readSent`. |
| `src/util.rs` (`format_elapsed_duration`), `src/remote/node/observe.rs`, `src/multiplexer/types.rs` | `format_elapsed_duration`, `ObservedAgent`, `FIRST_HOOK_GRACE_SECS`, `Launch`, `PaneStatus` | `status.mjs` | 9 | `laneStatus`, `fenceAdmits`, `fenceLapsed`, `POLL_INTERVAL_MS`, `FIRST_HOOK_GRACE_MS`, `formatElapsed(..., "precise")`. Correction to issue list: `format_elapsed_duration` lives in `status.mjs` (unit 9), not `lanes.mjs`. |
| `src/multiplexer/mod.rs`, `src/remote/observe.rs` | `AgentPane`, `AgentStatus`, `create_backend`, `detect_backend`, `load_connected`, `spawn` | `drivers/` | 12-14, 38 | `context.driverFor(lane.mux)` (`status`, `statusMany`). |
| `src/bin_name.rs` | `BIN` | Not carried | — | Command name is always `lane`. |
