# Library parity: `status.mjs`

This document records the Workrex behavior at tag `v0.1.284-rex.2` that `plugins/pstack/skills/lane/scripts/lib/status.mjs` carries, adapts, or drops. It covers state mapping, launch-grace and send-activity stalls, the turn fence, the `wait` and `send --wait` loops, exit-code ownership, and elapsed-time formatting.

## Flags

`status.mjs` is a library module and parses no command-line flags. Calling commands (`status`, `wait`, `send`, `reap-agents`) parse their own flags and pass normalized arguments to `status.mjs`.

| Long | Short | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| none | none | none | none | Library module with no CLI flags. | carry |

## Exit codes

`status.mjs` never exits the process and never returns or embeds exit codes. It returns outcome words from `waitFor` and throws `LaneError` from `errors.mjs` on invalid arguments. Calling commands map those outcomes and errors to Workrex exit codes as listed below.

| Command | Code | Condition | Workrex source | `status.mjs` behavior | Verdict |
|---|---|---|---|---|---|
| `wait` | 0 | Every lane (or one lane with `--any`) reached `--status` or had its worktree removed. | `src/command/wait.rs:160-186,233-258` | `waitFor` returns `{ outcome: "reached", status }`. Worktree removal is checked by `wait` when `waitFor` returns `{ outcome: "gone" }`. | carry |
| `wait` | 1 | Timeout, unknown or ambiguous target, or invalid `--status`. | `src/command/wait.rs:19-43,65-75,126-142` | `waitFor` returns `{ outcome: "timeout" }`. Target and flag refusals belong to `wait`. | carry |
| `wait` | 3 | An agent that `wait` saw during this wait exited while its worktree still exists. | `src/command/wait.rs:177-180,258-262` | `waitFor` in `mode: "wait"` returns `{ outcome: "gone" }` only after observing a non-null `AgentObservation` during this wait. | carry |
| `wait` | 4 | A prompted agent reported no status within 30 s of launch (`FIRST_HOOK_GRACE_SECS`). | `src/command/wait.rs:241-246,283-291,339-351` | `laneStatus` returns `"stalled"` and `waitFor` in `mode: "wait"` returns `{ outcome: "stalled" }`. | carry |
| `send` | 3 | Target agent status is `waiting` (`agent_waiting`). | `src/command/send.rs:164-172`, `src/agent_error.rs:39` | `laneStatus` maps driver state `blocked` to `"waiting"`; `send` refuses with `LaneError("waiting", ...)`. | carry |
| `send` | 4 | Target matches more than one lane (`ambiguous_target`). | `src/workflow/agent_resolve.rs:255-272`, `src/agent_error.rs:40` | Resolved by `findLane` in `lanes.mjs`. | carry |
| `send` | 5 | No running agent in the target lane (`agent_not_found`), including `session` null or `driver.status` null. | `src/workflow/agent_resolve.rs:248-254`, `src/command/send.rs:119,154-163,185-190`, `src/agent_error.rs:41` | `send`, `capture`, and `run` refuse with `LaneError("notFound", ...)`. `waitFor` does not handle pre-send absence. | carry |
| `send` | 6 | With `--wait`, a non-working agent showed no admitted status within 5 s of the first observation after the send (`send_stalled`). | `src/command/send.rs:18,233-262`, `src/agent_error.rs:42` | `waitFor` in `mode: "send"` returns `{ outcome: "stalled" }`; `send` maps it to `LaneError("stalled", ...)`. | carry |
| `send` | 7 | With `--wait`, the agent disappeared after the send (`agent_gone`). | `src/command/send.rs:134-144,238-243`, `src/agent_error.rs:43` | `waitFor` in `mode: "send"` returns `{ outcome: "gone" }` on any `null` observation; `send` maps it to `LaneError("gone", ...)`. | carry |
| `send` | 8 | With `--wait`, the agent had no status before the send (`agent_status_unknown`). | `src/command/send.rs:173-181`, `src/agent_error.rs:44` | `laneStatus` returns `null` for `idle` and `unknown`; `send --wait` refuses with `LaneError("unknownStatus", ...)`. | carry |
| `send` | 124 | With `--wait`, the caller timeout elapsed (`timeout`). | `src/command/send.rs:263-268`, `src/agent_error.rs:45` | `waitFor` returns `{ outcome: "timeout" }`; `send` maps it to `LaneError("timeout", ...)`. | carry |

## Output

`status.mjs` writes nothing to standard output or standard error. It formats elapsed durations and returns pure status and wait values.

### Status words

`laneStatus(seen, launch, now)` returns one of `"working"`, `"waiting"`, `"done"`, `"stalled"`, or `null` (no status). Callers format `null` as `"-"` in `status` text and JSON (`src/command/status.rs:202-205`).

### Wait outcomes

`waitFor(driver, session, opts)` resolves to one of four tagged objects:

- `{ outcome: "reached", status }` where `status` is `"working"`, `"waiting"`, or `"done"`
- `{ outcome: "timeout" }`
- `{ outcome: "gone" }`
- `{ outcome: "stalled" }`

### Elapsed-time text

`formatElapsed(ms, style)` truncates milliseconds to whole seconds (`Math.floor(Math.max(0, ms) / 1000)`) and formats two styles matching `src/util.rs:284-315`.

| Style | Range | Format | Examples | Callers | Verdict |
|---|---|---|---|---|---|
| `"coarse"` (`format_elapsed_secs`) | `0 <= s < 60` | `<s>s` | `0s`, `30s`, `59s` | `status`, `reap-agents` | carry |
| `"coarse"` (`format_elapsed_secs`) | `60 <= s < 3600` | `<m>m` | `1m`, `2m`, `59m` | `status`, `reap-agents` | carry |
| `"coarse"` (`format_elapsed_secs`) | `s >= 3600`, `m == 0` | `<h>h` | `1h`, `2h`, `24h` | `status`, `reap-agents` | carry |
| `"coarse"` (`format_elapsed_secs`) | `s >= 3600`, `m > 0` | `<h>h <m>m` | `1h 1m`, `1h 30m` | `status`, `reap-agents` | carry |
| `"precise"` (`format_elapsed_duration`) | `0 <= s < 60` | `<s>s` | `0s`, `45s`, `59s` | `wait`, `send` | carry |
| `"precise"` (`format_elapsed_duration`) | `60 <= s < 3600` | `<m>m <ss>s` | `1m 05s`, `59m 59s` | `wait`, `send` | carry |
| `"precise"` (`format_elapsed_duration`) | `s >= 3600` | `<h>h <mm>m` | `1h 00m`, `1h 01m`, `2h 01m` | `wait`, `send` | carry |

## Effects

`status.mjs` reads and writes no files on disk and mutates no multiplexer state.

- The turn fence lives in `sent.json` beside `lane.json`, read and written by `readSent` and `writeSent` in `lanes.mjs` (`docs/lanes/audit/status.md` A18). `status.mjs` accepts `fence` as an in-memory `SentTurn | null` value.
- `waitFor` calls `driver.watch` at most once per call and aborts its internal `AbortController` as soon as `waitFor` settles or `watch` reports `null`. It never calls `driver.watch` a second time after `watch` reports `null`.
- `waitFor` calls `driver.status` for the initial read and on each poll interval, or when a driver cannot watch or its watch stream ends.
- `waitForMany` queries only the named sessions passed in `targets`, sleeps at least `pollIntervalMs` (2 s by default in `wait` mode) between rounds, prefers one `driver.statusMany(sessions)` batch call per driver per round when the driver offers it, and falls back to one `driver.status(session)` call per pending lane per round otherwise.

## Inputs

`status.mjs` reads no environment variables and no config files. Every input arrives through function arguments:

- `AgentObservation` (`{ state, changedAt, activeAt, now, title?, app? }`) from a `LaneDriver`
- `Lane["launch"]` (`{ at, prompted } | null`) on the controller clock
- `SentTurn` (`{ at, state, changedAt } | null`) where `at` is on the controller clock and `changedAt` is on the driver host clock
- `Date` (`now`) on the controller clock
- `LaneDriver` (`watch` and `status`), `session`, `until`, `mode`, `timeoutMs`, and `signal`

## Behavior no flag shows

### Where status comes from

Workrex reconciles hook files (`src/state/reported.rs`) with Rex Program Status Protocol reports (`src/multiplexer/rex/status.rs`) and a remote observer cache (`src/remote/observe.rs`). In `lane`, every multiplexer driver implements `driver.status` and `driver.watch` returning an `AgentObservation | null`.

| Driver state | `laneStatus` result | Workrex source (`shown_status`, `src/multiplexer/rex/status.rs:18-27`) | Verdict |
|---|---|---|---|
| `"working"` | `"working"` | `Some(AgentStatus::Working)` | carry |
| `"blocked"` | `"waiting"` | `Some(AgentStatus::Waiting)` | carry |
| `"done"` | `"done"` | `Some(AgentStatus::Done)` | carry |
| `"error"` | `"done"` | `Some(AgentStatus::Done)` (no failed status; error shows as done) | carry |
| `"idle"` | `null` | `None` (`ReportedStatus::Idle`, not `done`) | carry |
| `"unknown"` | `null` | `None` | carry |

No status (`null`) is not an error. `status` prints `"-"`, `wait` keeps waiting (or reports `stalled` under the launch-grace rule), `send` without `--wait` sends anyway, and only `send --wait` refuses with `unknownStatus` (exit 8) before sending.

### Two clocks and whole-second comparison

- Every timestamp inside `AgentObservation` (`changedAt`, `activeAt`, `now`) is ISO 8601 on the clock of the machine running the multiplexer (`docs/lanes/audit/status.md` A2, A3).
- `changedAt` moves only when `state` changes. Repeat reads of the same state and typing into the pane leave `changedAt` unchanged.
- `fenceAdmits` compares `seen.changedAt` only with `fence.changedAt`, both truncated to whole Unix seconds (`Math.floor(Date.parse(ts) / 1000)`), matching `unix_seconds` in `src/multiplexer/rex/status.rs:97-134` and `u64` timestamps in `src/state/sent.rs:17-25`.
- `sameSecond` compares `seen.changedAt` only with `seen.now` from the same `AgentObservation` at whole Unix seconds (`src/state/sent.rs:32-35`, `src/remote/node/observe.rs:658`).
- `launch.at`, `fence.at`, `waitFor` deadlines, and the `send` 5 s activity timer use only the controller clock. Neither clock is ever compared against the other.

### Two stall rules

1. **Launch-grace stall (`laneStatus` and `waitFor` in `mode: "wait"`).** From `FIRST_HOOK_GRACE_SECS = 30`, `Launch::stalled`, and `AgentPane::pane_status` (`src/multiplexer/types.rs:137-159,335-341`). A lane is `"stalled"` when all four hold:
   - `seen.state` maps to `null` (`"idle"` or `"unknown"`),
   - `seen.changedAt` is `null` (the agent has reported no state since the pane started),
   - `launch` is non-null with `launch.prompted === true`, and
   - `now.getTime() - Date.parse(launch.at) >= 30_000` on the controller clock.
   Once an agent reports any state (`changedAt !== null` or a mapped status), it never stalls under this rule. A driver that does not report state for an agent records `launch: null` at session start, so such a lane never stalls. Verdict: `carry`.

2. **Send-activity stall (`waitFor` in `mode: "send"`).** From `ACTIVITY_WINDOW = 5s` and `await_turn` (`src/command/send.rs:18,227-262`).
   - `active` starts `true` if `fence?.state === "working"`, and `false` otherwise.
   - `seenSince` starts `null` and is set to the controller time on the first non-null `AgentObservation` (never on unobserved throws).
   - Any observation with an admitted mapped status sets `active = true`.
   - When `!active` and `seenSince !== null` and `now - seenSince >= 5_000`, `waitFor` returns `{ outcome: "stalled" }`.
   - `send` does not apply the 30 s launch-grace stall. Verdict: `carry`.

### Turn fence and same-second guard (`src/state/sent.rs`)

- **`fenceAdmits(fence, seen)` (`TurnFence::admits`, `src/state/sent.rs:17-25`).** Maps `seen.state` to a status (`"working"`, `"waiting"`, `"done"`, or `null`). If the mapped status is `null`, returns `false`. Otherwise:
  - If `fence === null` or `fence.changedAt === null` (no baseline), returns `true`.
  - If `seen.changedAt === null`, returns `false` (an observation with no timestamp never clears a baseline).
  - If `fence.state === "working"`, returns `wholeSecs(seen.changedAt) >= wholeSecs(fence.changedAt)` (a send to a working agent admits the `done` of the turn already running).
  - For any other baseline state (`"done"`, `"blocked"`, `"error"`, `"idle"`, `"unknown"`, `null`), returns `wholeSecs(seen.changedAt) > wholeSecs(fence.changedAt)`.
  Verdict: `carry`.
- **`fenceLapsed(fence, now)` (`TurnFence::lapsed`, `src/state/sent.rs:15,27-29`).** Returns `true` when `now.getTime() - Date.parse(fence.at) >= 120_000` on the controller clock (`TurnFence::LAPSE = 120s`). Applies only in `mode: "wait"`; `mode: "send"` never lapses the fence. Verdict: `carry`.
- **`sameSecond(seen)` (`same_second`, `src/state/sent.rs:32-35`).** Returns `true` when `seen` is non-null, `seen.state` maps to `"done"` or `"waiting"` (`"done"`, `"error"`, or `"blocked"`), `seen.changedAt` is non-null, and `wholeSecs(seen.changedAt) >= wholeSecs(seen.now)`. Used by `send` (up to 3 retries with `sleepToNextSecond`) so a new turn finishing in the same second is not rejected by `>`. Verdict: `carry`.
- **`sleepToNextSecond(opts?)` (`sleep_to_next_second`, `src/state/sent.rs:37-43`).** Sleeps `1000 - (nowMs % 1000)` milliseconds until the next whole second boundary, returning early if an optional `AbortSignal` aborts. Verdict: `carry`.

### `wait` and `send --wait` loops (`waitFor`)

| Behavior | `mode: "send"` (`src/command/send.rs`) | `mode: "wait"` (`src/command/wait.rs`) | Verdict |
|---|---|---|---|
| Poll interval | `250 ms` (`POLL_INTERVAL`) | `2000 ms` (`Duration::from_secs(2)`) | carry |
| Stall rule | 5 s activity stall from first observation when baseline is not `working` | 30 s launch-grace stall via `laneStatus` | carry |
| Fence lapse | Never lapses | Lapses at 120 s on controller clock | carry |
| `null` observation | Immediately `{ outcome: "gone" }` | `{ outcome: "gone" }` only if a non-null observation was seen during this wait; otherwise keeps waiting | carry |
| Driver throws (`status` or `watch`) | Treated as unobserved (`Seen::Unobserved`); keeps waiting, never `gone`, does not start 5 s `seenSince` | Treated as unobserved (`RemoteProgress::Unknown`); keeps waiting, never `gone`, does not set `seenAgent` or stall from stale data | carry |
| `watch` reports `null` | Aborts internal `AbortSignal` synchronously, never calls `watch` again, returns `{ outcome: "gone" }` | Aborts internal `AbortSignal` synchronously, never calls `watch` again; returns `{ outcome: "gone" }` if agent was seen, else continues polling `driver.status` | carry |
| `timeoutMs` reached | Returns `{ outcome: "timeout" }` (checked after `stalled`) | Returns `{ outcome: "timeout" }` (checked after `reached` and `stalled`) | carry |
| External `signal` aborted | Aborts internal watch signal, clears timers, returns `{ outcome: "timeout" }` | Aborts internal watch signal, clears timers, returns `{ outcome: "timeout" }` | carry |

Both wait functions measure timeout and poll intervals on a monotonic clock. A positive interval or timeout below 1 ms raises `LaneError`. A zero timeout allows one read pass of at most 1 s. A read that finishes after that deadline cannot contribute an outcome.

If a watch event arrives during a read of the same session, the read takes precedence only when its host `now` timestamp is strictly later than the watch observation's. A null observation has no timestamp.

When a poll reports `gone` or `stalled`, `waitForMany` gives the other reads in the round time to finish. With `any: true`, a sibling that reaches its target wins. With `any: false`, the wait records siblings that reach their targets before returning the failure. A watch failure follows the same rule during an `any: true` round with multiple lanes. A watch failure settles the wait immediately between rounds, when the wait has only one target, or when `any: false`.

The round ends when the reads finish, the caller's deadline expires, or 1 s has passed since the first pending failure. If all pending failures clear, the next failure starts a fresh 1 s window. If `onTargetOutcome` throws, `waitForMany` rejects with that error after cancelling its timers, removing the external abort listener and aborting the remaining watches.

### Absent agent rules across callers

From `src/workflow/agent_resolve.rs:248-260`, `src/command/send.rs:154-190,238-243`, and `src/command/wait.rs:212-266` (`docs/lanes/audit/status.md` A8):

- A lane with no running agent (`session` null or `driver.status` null) is `notFound` (exit 5) for `send`, `capture`, and `run`.
- `gone` (exit 7) applies only during `send --wait`, when the agent disappears after the send.
- `wait` never refuses a lane with no running agent. It waits for an agent to appear, exits 3 only for an agent it saw during this wait whose worktree still exists, and counts a lane whose worktree is gone as reached (exit 0).

### Deliberate differences from Workrex

- **Scoped, rate-limited, batch-preferring multi-lane `wait` (`waitForMany`).** In Workrex, `workrex wait --status waiting --any` over 15 lanes reconciled all agents on the multiplexer server (`StateStore::load_reconciled_agents` in `src/command/wait.rs:201`), issuing about 500 requests per second across every session and block on the server and crashing the Rex server under sustained polling. `lane` intentionally diverges in four ways:
  1. `waitFor` and `waitForMany` query only the named target sessions and never walk or enumerate other sessions or blocks on the server.
  2. Multi-lane `wait` pauses at least 2 seconds between rounds (`POLL_INTERVAL_MS.wait = 2000`), measured from the end of one round to the start of the next, and stops querying lanes that already reached their target.
  3. Where a driver offers a batch status method (`driver.statusMany(sessions)`), `waitForMany` issues one batch request per driver per round instead of one `driver.status(session)` request per lane.
  4. A counting-driver test verifies that waiting over 15 lanes for 10 seconds makes at most 6 rounds (at most 90 `status` calls without batching, or at most 6 `statusMany` calls with batching) and zero calls for unrelated sessions.

## Workrex source items

Every Workrex item listed for this unit under `src/` has an export in `status.mjs` or a verdict below.

| Workrex path | Item | Verdict | `lane` equivalent |
|---|---|---|---|
| `src/state/sent.rs` | `TurnFence` | carry | `SentTurn` in `types.mjs`; `fenceAdmits`, `fenceLapsed`, `FENCE_LAPSE_MS` in `status.mjs` |
| `src/state/sent.rs` | `same_second` | carry | `sameSecond` in `status.mjs` |
| `src/state/sent.rs` | `sleep_to_next_second` | carry | `sleepToNextSecond` in `status.mjs` |
| `src/multiplexer/rex/status.rs` | `shown_status` | carry | `laneStatus` in `status.mjs` |
| `src/multiplexer/types.rs` | `FIRST_HOOK_GRACE_SECS`, `Launch::stalled`, `AgentPane::pane_status` | carry | `FIRST_HOOK_GRACE_MS`, `laneStatus` in `status.mjs` |
| `src/util.rs` | `format_elapsed_secs`, `format_elapsed_duration` | carry | `formatElapsed(ms, "coarse" \| "precise")` in `status.mjs` |
| `src/command/send.rs` | `await_turn`, `ACTIVITY_WINDOW`, `POLL_INTERVAL` | carry | `waitFor(..., { mode: "send" })`, `SEND_STALL_MS`, `POLL_INTERVAL_MS.send` in `status.mjs` |
| `src/command/wait.rs` | wait loop, fence lapse, launch stall, seen-agent gone rule | carry | `waitFor(..., { mode: "wait" })`, `POLL_INTERVAL_MS.wait` in `status.mjs` |
| `src/remote/node/observe.rs` | `ObservedAgent` | drop | Replaced by `AgentObservation` in `types.mjs` and `LaneDriver.status` / `watch`; `lane` runs no remote node binary. |
| `src/remote/observe.rs` | `Observation` | drop | Replaced by live `LaneDriver.status` / `watch` and host-clock-only comparison; `lane` keeps no background remote observer cache (`observed.v<N>.json`) or clock-skew table. |
