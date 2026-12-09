# Command parity: `reap-agents`

This document records the Workrex behavior at tag `v0.1.284-rex.2` (`src/command/reap_agents.rs` and the `Commands::ReapAgents` arm in `src/cli.rs`) that `plugins/pstack/skills/lane/scripts/lib/commands/reap-agents.mjs` carries, adapts, or drops.

## Flags

| Long | Short | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| `--hours` | none | `<HOURS>` | `24` | Age threshold in hours (integer >= 1). Selects local lanes whose last activity is at least `<HOURS>` hours old. Values `< 1` or non-integers fail with a usage error (exit 2). | carry |
| `--force` | `-f` | none | `false` | Actually exit matching agents with `C-c` then `C-d` instead of printing a dry-run preview. | carry |

Positional arguments: none.

## Exit codes

| Code | Condition | Workrex source | Verdict |
|---|---|---|---|
| `0` | All local lanes were inspected with no discovery errors, and either no agents matched the threshold, dry-run listing completed, or `--force` exited every matching agent. | `src/command/reap_agents.rs:17-23,79-80` | carry |
| `1` | One or more local lanes failed status inspection (in dry-run or `--force`), or with `--force` one or more matching agents failed to exit after `C-c` and `C-d` (or raised a driver error). | `src/command/reap_agents.rs:81-83` | carry |
| `2` | CLI usage error (unknown flag, extra positional argument, missing `--hours` value, or `--hours` < 1 / non-integer). | `src/cli.rs:716-724` | carry |

## Output

All normal output goes to standard output. Errors go to standard error. `reap-agents` has no `--json` flag.

Elapsed ages use `formatElapsed(ms, "coarse")` (`45s`, `5m`, `2h`, `2h 5m`, `24h`), matching `util::format_elapsed_secs` (`src/util.rs:284-298`).

| Case | Stream | Format |
|---|---|---|
| No matching agents | stdout | `No agents older than <threshold>` (e.g. `No agents older than 24h`) |
| Dry run (per matching agent) | stdout | `Would exit <session> in <worktree> (<age>, <status>, <title>)` |
| Dry run footer | stdout | `Run with -f/--force to exit these agents.` |
| Inspection failed (dry run or `--force`) | stdout | `Failed to inspect <session> in <worktree>: <reason>` |
| Force exit succeeded | stdout | `Exited <session> in <worktree> (<age>, <status>, <title>)` |
| Force exit failed | stdout | `Failed to exit <session> in <worktree>: <reason>` |
| Summary error after inspection failure only | stderr | `Error: failed to inspect <N> agent(s)` |
| Summary error after exit failure only | stderr | `Error: failed to exit <M> agent(s)` |
| Summary error after both inspection and exit failures | stderr | `Error: failed to inspect <N> and exit <M> agent(s)` |

Field formatting:
- `<session>`: the lane's `session` reference (analogous to Workrex's `pane_id`).
- `<worktree>`: the basename of `lane.worktree` (falling back to `lane.handle`).
- `<age>`: `formatElapsed(ageSecs * 1000, "coarse")` computed from `seen.now` minus `seen.activeAt ?? seen.changedAt`.
- `<status>`: `"working"`, `"waiting"`, `"done"`, or `"unknown"` when `laneStatus` maps the observation to `null`.
- `<title>`: `seen.title` when non-empty, else `"-"`.

## Effects

- **Without `--force` (dry run):** Writes no lane or session state of its own and mutates no multiplexer state. Shared lane discovery (`allLanes` in `lanes.mjs`) may prune stale pointer entries for removed worktrees.
- **With `--force`:** For each matching local lane, sends `driver.keys(session, ["C-c"])` and polls `driver.status(session)` up to 20 times at 100 ms intervals (up to 2 s) for `status` to become `null`. If the agent is still running, sends `driver.keys(session, ["C-d"])` and polls up to 20 times at 100 ms intervals again. If still running, reports `agent did not exit after C-c and C-d`.
- **Session kept open:** `reap-agents` never closes the lane's window or session and never modifies `lane.json` (`lane.session` stays set).

## Inputs

- CLI arguments: `--hours`, `--force` (`-f`).
- Local lanes from `allLanes(context, {})` (`lanes.mjs`), filtered to `lane.host === "local"` with a non-null `session`.
- Live observations from each lane's `LaneDriver` (`statusMany` when available, else `status`).
- Reads no environment variables or config keys directly.

## Behavior no flag shows

- **Local lanes only.** Covers only `host: "local"` lanes from `allLanes`, matching Workrex's `load_reconciled_agents`, which keeps only local multiplexer agents (`src/state/store.rs:1386-1391`). Remote lanes are never reaped.
- **Age selection regardless of status.** Selects every local lane with a running agent (`status` non-null) whose `activeAt` (falling back to `changedAt`) is at least `--hours` hours old relative to `seen.now` at whole-second resolution, whatever its status (`working`, `waiting`, `done`, or `unknown`).
- **Missing or future timestamps skipped.** Observations with both `activeAt` and `changedAt` null (or invalid) are skipped. Timestamps ahead of `seen.now` saturate to `0s` age and are not selected (since `--hours >= 1`).
- **Continues across per-agent failures.** With `--force`, a failure on one agent is printed and recorded, remaining matching agents are still processed, and the command exits 1 after the loop.
- **Deliberate difference from Workrex: lanes only, not untracked panes.** Workrex reaps any tracked agent pane in the local multiplexer even when it is not in a worktree (`src/command/reap_agents.rs`). `lane` knows only lanes with a `Lane` record and never enumerates unmanaged panes (plan decision 0001).
- **Deliberate difference from Workrex: no separate agent-state deletion.** Workrex deletes its per-pane state file via `store.delete_agent(&key)` after the agent exits (`src/command/reap_agents.rs:45`). `lane` derives agent liveness live from `driver.status(session)` and keeps no separate agent-state file, so there is no state-deletion step or failure mode.

## Shared code

Confirmed against `src/command/reap_agents.rs` and `src/cli.rs` (`Commands::ReapAgents`, lines 715-724 and 1339-1341). Every shared capability is already covered by "What commands share" in `docs/lanes/plan.md`.

| Workrex source | Items | `lane` file | Unit | Notes |
|---|---|---|---|---|
| `src/cli.rs` | `Commands::ReapAgents`, `clap::value_parser!(u64).range(1..)` | `cli.mjs`, `commands/reap-agents.mjs` | 1, 24 | Validates `--hours >= 1`, converts hours to seconds, passes `--force`. |
| `src/state/store.rs`, `src/state/types.rs` | `StateStore`, `PaneKey` | `lanes.mjs` | 8 | `allLanes(context, {})` filtered to `host === "local"`. |
| `src/util.rs` | `format_elapsed_secs` | `status.mjs` | 9 | `formatElapsed(ms, "coarse")`, plus `laneStatus` for status label mapping. Correction to issue list: `format_elapsed_secs` lives in `status.mjs` (unit 9), not `lanes.mjs`. |
| `src/multiplexer/mod.rs` | `AgentPane`, `AgentStatus`, `Multiplexer`, `create_backend`, `detect_backend` | `drivers/` | 12-14, 38 | `context.driverFor(lane.mux)` (`status`, `statusMany`, `keys`). |
