# `send` command parity

This reference documents the Workrex `send` command at tag `v0.1.284-rex.2` (`src/command/send.rs`, `src/cli.rs:583-623, 1290-1314`, `src/state/sent.rs`, and `src/remote/node/observe.rs:36, 672-737`) that `plugins/pstack/skills/lane/scripts/lib/commands/send.mjs` replaces. See [the lane tool plan](../plan.md), [the status audit](../audit/status.md) (`A1`, `A2`, `A3`, `A4`, `A5`, `A7`, `A8`, `A11`, `A12`, `A14`, `A18`, `A21`), and [the config audit](../audit/config.md) (`W5`).

## Flags

| Long | Short | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| `--file` | `-f` | `<FILE>` | - | Read the prompt text from a local file path. Conflicts with the positional `[TEXT]` argument. | carry |
| `--wait` | - | - | false | Confirm the agent acted on the prompt, then wait until it reaches one of the `--until` statuses. An agent that was not already `working` must show an admitted status within 5 s (`send_stalled`). | carry |
| `--until` | - | `<UNTIL>` | `done,waiting` | Comma-separated statuses (`working`, `waiting`, `done`) that end `--wait`. Requires `--wait`. May be repeated or comma-separated. | carry |
| `--timeout` | - | `<TIMEOUT>` | - | Give up `--wait` after this many seconds and exit 124 (`timeout`). Requires `--wait`. | carry |

`-h` and `--help` are handled by `cli.mjs`.

## Exit codes

| Code | Error name | Condition | Workrex source | Verdict |
|---|---|---|---|---|
| 0 | - | Prompt sent (and, with `--wait`, an admitted `--until` status was reached). | `src/command/send.rs:51, 56` | carry |
| 1 | - | Plain error: empty input, stdin is a terminal with no text or `--file`, unreadable `--file`, driver failure, or unreachable host. | `src/command/send.rs:275-296` | carry |
| 2 | - | Usage error: missing `<NAME>`, unknown flag, both `[TEXT]` and `--file`, `--until` or `--timeout` without `--wait`, invalid `--until` status, or invalid `--timeout` integer. | `src/cli.rs:591-623, 1298-1312` | carry |
| 3 | `agent_waiting` | Target agent is `waiting` on a dialog (checked before and after reading input); nothing sent. | `src/command/send.rs:164-172` | carry |
| 4 | `ambiguous_target` | Target name matches more than one lane. | `src/cli.rs:588`, `src/workflow/agent_resolve.rs` | carry |
| 5 | `agent_not_found` | Target lane does not exist, has no active session, its pane is gone, or its shell has the foreground (checked before and after reading input); nothing sent. | `src/command/send.rs:154-163, 185-190` | carry |
| 6 | `send_stalled` | With `--wait`, the baseline state was not `working` and no admitted state appeared within 5 s of the first observation after the send. | `src/command/send.rs:254-262` | carry |
| 7 | `agent_gone` | With `--wait`, the agent exited or its pane disappeared before its turn settled. | `src/command/send.rs:238-243` | carry |
| 8 | `agent_status_unknown` | With `--wait`, the agent has not reported a status (checked before and after reading input); nothing sent. | `src/command/send.rs:173-181` | carry |
| 124 | `timeout` | With `--wait` and `--timeout`, the deadline elapsed before an admitted `--until` status was reached. | `src/command/send.rs:263-268` | carry |

## Output

- Without `--wait`: prints nothing to standard output or standard error on success.
- With `--wait`: on reaching an `--until` status, writes one line to standard error:
  ```text
  <name>: <status> (<elapsed>)
  ```
  where `<elapsed>` uses `formatElapsed(ms, "precise")` from `status.mjs` (for example `3s`, `1m 05s`, `2h 04m`), measured from after reading the input (`src/command/send.rs:35, 54-55`).
- Agent errors throw `LaneError(kind, message)` and are printed to standard error by `cli.mjs` as `Error: <NAME[kind]>: <message>`. Plain errors print `Error: <message>`.
- `send` has no `--json` flag.

## Effects

- Sends the prompt text to the lane's agent pane via `deliverToAgent` from `session.mjs` (which calls `driver.send` with `paste` from `resolveAgent(config.agents, ...)` and applies the 50 ms `!` delay when `bangDelay` is true).
- When input comes from `--file`, standard input, or contains more than one line, writes a brief file under `.lane/` inside the lane's worktree via `placeBrief` from `session.mjs` (adding `.lane/` to the repository's `info/exclude` if missing) and sends the returned one-line sentence naming that file.
- Records a `SentTurn` fence (`{ at, state, changedAt }`) in `sent.json` beside `lane.json` via `writeSent` from `lanes.mjs`, even without `--wait`. Never writes `lane.json`.

## Inputs

- Positional `<NAME>`: lane handle (or `project:handle` cross-project reference), resolved via `findLane` from `lanes.mjs`.
- Prompt content: positional `[TEXT]`, else `--file <FILE>` (read from the local filesystem), else standard input (refused when stdin is a TTY). Trailing newlines are stripped; empty content is an error.
- User and project config via `context.config()`: reads `agent` and `agents` (passed to `resolveAgent` from `agents.mjs` to determine `input: "type" | "paste"` and `bangDelay`).
- `lane.json` fields read: `handle`, `host`, `mux`, `worktree`, `agent`, `session`, `launch`.

## Behavior no flag shows

- **Two-phase agent checks in fixed order (`A21`).** `send` checks the agent twice: once before reading input (so a failing target fails before blocking on stdin) and again after reading input (in case the agent exited or opened a dialog while stdin was read). Each check runs in order: (1) missing session or `driver.status` returning `null` (pane gone or shell in foreground) -> `notFound` (5); (2) `waiting` (`blocked`) -> `waiting` (3); (3) with `--wait`, no reported status (`idle` or `unknown`) -> `unknownStatus` (8).
- **Remote start-up wait (`A21`).** For a lane on another host (`lane.host !== "local"`) whose agent has not reported a state yet (`changedAt === null` and no status) and has `lane.launch.at`, `send` waits until 5 s after `lane.launch.at` (on the controller clock) before typing, then re-reads status and re-runs the sendable check. Local lanes have no such wait, matching Workrex (`AGENT_STARTUP` in `src/remote/node/observe.rs:36, 708-719`).
- **Same-second rule (`A2`).** If the observation before sending is `done` or `waiting` with `changedAt` in the same host second as `seen.now` (`sameSecond(seen)` from `status.mjs`), `send` sleeps to the next second (`sleepToNextSecond`) and re-reads status up to 3 times, re-checking sendability after the loop. If `sameSecond(seen)` is still true after 3 retries, the recorded `SentTurn` omits the baseline (`state: null, changedAt: null`) so the new turn's status is not rejected.
- **Fence recorded without `--wait` (`A1`, `A18`).** `send` always writes `sent.json` with the pre-send observation (`state` and `changedAt` on the host clock when a baseline exists — `changedAt` is non-null and not in the same host second — else `null`) and `at` on the controller clock, so a subsequent `lane wait` ignores the previous turn's status. If writing `sent.json` fails after delivery has already succeeded, `send` logs a warning to standard error and continues without failing the command.
- **Wait semantics (`A4`, `A12`).** `send --wait` delegates to `waitFor` from `status.mjs` with `mode: "send"`, the fence just written, `until` (default `["done", "waiting"]`), `launch: lane.launch`, and optional `timeoutMs`. The fence never lapses during `send --wait`. When the baseline was not `working`, no admitted status within 5 s of the first observation after the send throws `stalled` (6). Disappearance at any point throws `gone` (7).
- **Expected difference: file-based delivery for file, stdin, and multiline prompts.** Workrex pastes text directly into the terminal (`send_prompt_to_agent` in `src/multiplexer/mod.rs`), with a 100 ms pause before Enter when it contains a newline. `lane send` delivers single-line inline `[TEXT]` directly via `deliverToAgent`, while input from `--file`, standard input, or multiline text is placed under `.lane/` via `placeBrief` and delivered as a one-line sentence naming that file, because native Windows is a host.

## Shared code

Confirmed against `src/command/send.rs`, `src/cli.rs:583-623, 1290-1314`, and `src/remote/node/observe.rs:672-737`:

| Workrex source | Items called | `lane` file | Unit |
|---|---|---|---|
| `src/agent_error.rs` | `AgentError`, `AgentErrorKind` | `errors.mjs` (`LaneError`, `EXIT`, `NAME`) | 1 |
| `src/workflow/mod.rs` | shared types | `types.mjs` | 1 |
| `src/config.rs` | `Config` | `config.mjs` (via `context.config()`) | 7 |
| `src/workflow/agent_resolve.rs`, `src/state/store.rs`, `src/state/types.rs`, `src/remote/agents.rs`, `src/remote/cache.rs` | `resolve_agent_target`, `StateStore`, `PaneKey`, `SentAgent`, `send`, `sent_agent`, `WorkspaceRecord`, `now` | `lanes.mjs` (`findLane`, `writeSent`) | 8 |
| `src/state/sent.rs`, `src/remote/observe.rs`, `src/remote/node/observe.rs`, `src/util.rs` | `TurnFence`, `same_second`, `sleep_to_next_second`, `spawn`, `AGENT_STARTUP`, `format_elapsed_duration` | `status.mjs` (`laneStatus`, `sameSecond`, `sleepToNextSecond`, `waitFor`, `formatElapsed`) | 9 |
| `src/multiplexer/agent.rs` | agent input/delivery profile | `agents.mjs` (`resolveAgent`) | 10 |
| `src/multiplexer/mod.rs` | `AgentPane`, `AgentStatus`, `Multiplexer`, `send_prompt_to_agent` | `session.mjs` (`deliverToAgent`, `placeBrief`) and drivers (`LaneDriver`) | 12, 13, 14, 38, 42 |
| `src/bin_name.rs` | `BIN` | Not carried | - |

`src/cli.rs:1290-1314` parses `--until` via `command::wait::parse_status` (defaulting to `[Done, Waiting]`) and converts `--timeout` seconds to `Duration` before calling `command::send::run`. `send.mjs` performs the same dispatch-time validation (including conflicts between `[TEXT]` and `--file`, and requiring `--wait` for `--until` and `--timeout`). No shared-code gaps exist in the plan.
