# `resurrect` command parity

This reference documents the Workrex `resurrect` command at tag `v0.1.284-rex.2` (`src/command/resurrect.rs`, `src/workflow/resurrect.rs`, `src/state/store.rs:982-1032, 1665-1673`, `src/remote/agents.rs:235-237`, `src/cli.rs:465-469, 1244`) that `plugins/pstack/skills/lane/scripts/lib/commands/resurrect.mjs` replaces. See [the lane tool plan](../plan.md), [the lifecycle audit](../audit/lifecycle.md) (`S1`, `S11`, `W2`), [the config audit](../audit/config.md) (`S8`, `S11`, `S14`), and [the status audit](../audit/status.md) (`A4`, `A5`).

## Flags

| Long name | Short name | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| `--dry-run` | - | - | `false` | Print the restoration plan and the count of worktrees that would be restored without opening any sessions or modifying any `Lane` records. | carry |

`-h` and `--help` are handled by `cli.mjs`. `resurrect` takes no positional arguments.

## Exit codes

| Code | Condition | Workrex source | Verdict |
|---|---|---|---|
| `0` | No lanes need restoration, `--dry-run` printed the plan, or every eligible lane was restored without error. | `src/command/resurrect.rs:24, 104, 112, 223` | carry |
| `1` | Not inside a git repository, config load failed, or one or more eligible lanes failed to restore (after attempting all remaining candidates). | `src/command/resurrect.rs:12, 16, 214-221` | carry |
| `2` | Unknown flag or unexpected positional argument (`UsageError`). | `src/cli.rs:465-469` | carry |

## Output

`resurrect` has no `--json` flag.

- When no eligible candidates exist in the current project (no lanes with a live session or a restart-lost session):
  ```text
  No agent state files found. Nothing to restore.
  ```
- Otherwise, prints one line per candidate (local candidates sorted by `handle` first, then remote candidates sorted by `handle` using `<handle>@<host>` per `remote::agents::label` in `src/remote/agents.rs:235-237`):
  ```text
    <label padded to 20> -> restoring
    <label padded to 20> -> skipping (already open)
    <label padded to 20> -> skipping (main worktree)
    <label padded to 20> -> skipping (<mux> unavailable: <error>)
  ```
  where `<mux>` is `Rex` for the `rex` driver and the driver id (`tuios`, `herdr`, `tmux`) for other drivers.
- When candidates exist (such as already-open or main-worktree lanes) but none have action `restoring`:
  ```text

  Nothing to restore.
  ```
- With `--dry-run` when `N > 0` lanes would be restored:
  ```text

  Dry run: would restore <N> worktree(s)
  ```
- After execution (without `--dry-run`):
  - Per-lane failure lines go to stderr:
    ```text
      Failed to restore '<handle>': <message>
    ```
  - If `K > 0` lanes were restored, stdout ends with:
    ```text

    ✓ Restored <K> worktree(s): <comma-separated labels>
    ```
  - If `F > 0` lanes failed, stderr gets:
    ```text
    ✗ Failed to restore <F> worktree(s): <comma-separated handles>
    ```
    and the command throws `LaneError("error", "Failed to restore <F> worktree(s)")` (exit `1`).
- Folder-trust warnings from `preapprove` and unreachable host notices from `allLanes` are written to stderr (`warning: <message>`).

## Effects

### On disk

- With `--dry-run`: read-only; modifies nothing on disk.
- Without `--dry-run`, for each restored lane:
  - Pre-approves folder trust via `preapprove` from `trust.mjs` for the lane's resolved `AgentLaunch.kind` (warnings printed to stderr; never stops restoration).
  - Runs no `post_create` hooks and copies/links no files.
  - Updates `<worktree-git-dir>/lane.json` via `writeLane` with the new `session`, `launch`, `epoch` (read from `driver.epoch` immediately before `startSession`), `extraWindows: []`, `headless: false`, and preserved `mode`, `target`, and `parentSession`.

### In the multiplexer

- Queries `driver.alive(lane.session)` and `driver.epoch(muxHost)` (caching `epoch` and unavailable errors per `(mux, muxHost)`) to detect sessions lost to a server restart.
- With `--dry-run`: makes no mutating multiplexer calls.
- Without `--dry-run`: reopens only the primary (agent) window of each `restoring` lane via `startSession` from `session.mjs` with `agentOpts: { resume: true }`, `brief: null`, `runCommands: true`, and `focus: false`. Never focuses any window or session.

## Inputs

### Environment variables

| Variable | Effect | Verdict |
|---|---|---|
| `XDG_CONFIG_HOME`, `XDG_STATE_HOME` | Handled by `context.mjs` (`context.dirs`). | carry |
| Agent trust and profile `from_env` variables | Passed via `context.env` to `resolveAgent` and `preapprove`. | carry |

### Config keys

| Key | Effect | Verdict |
|---|---|---|
| `layout` (`windows`, `fromWindowsKey`, `mode`, `windowPlacement`, `sessionGrouping`, `windowPrefix`) | Passed to `startSession` with `mode` set from `lane.mode ?? config.layout.mode`, `promptFileOnly: false`, and `sessionGrouping` cleared to `"none"` when remote, `lane.parentSession !== null`, or `fromWindowsKey` applies. | carry |
| `agent`, `agents` | Fallback agent name when `lane.agent` is null, and agent profile table for `resolveAgent` and `startSession`. | carry |
| `location` (`relDir`) | Used to compute monorepo working directory (`<worktree>/<relDir>` when present). | carry |
| `hosts` | Used by `context.hostName` and `context.ioFor` for remote lanes in the current project. | carry |

## Behavior no flag shows

- **Current project only (`lifecycle.md` W2).** Resolves the repository's `mainRoot` (`mainWorktreeRoot`) and `project` (`projectOf`), then queries `allLanes(context, { project })`. Lanes belonging to other projects are never listed or restored.
- **Restart-only restoration rule (`lifecycle.md` S11, `src/state/store.rs:1669-1673`).** A lane is eligible for restoration if and only if:
  1. `lane.headless` is `false` and `lane.homecoming?.stage` is neither `"merged"` nor `"pulled"`;
  2. `lane.session !== null` (a lane closed with `lane close` has `session: null` and stays closed);
  3. `driver.alive(lane.session)` returns `false`;
  4. `lane.epoch` is a non-empty string AND `driver.epoch(muxHost)` returns `null` or a different string (`serverLifecycleChanged`). A dead session whose `lane.epoch` equals the current `driver.epoch` (closed by hand under the same server) or whose `lane.epoch` is `null` stays closed.
- **Already-open and main-worktree lanes (`src/workflow/resurrect.rs:168-199`).** A local lane whose worktree is the repository's main worktree is reported as `skipping (main worktree)` and never restored. A non-main lane with `lane.session !== null` and `driver.alive(lane.session) === true` is reported as `skipping (already open)`.
- **Driver reuse without `--mux`.** Each lane uses `context.driverFor(lane.mux)` from its stored `Lane` record.
- **Agent window only, conversation resumed, no focus, no hooks, no files (`src/command/resurrect.rs:125-142`).** Every restored lane starts with `agentOpts: { resume: true }`, `focus: false`, `brief: null`, no `runHooks`, and no `syncFiles`/`sendFiles`. Extra windows created earlier by `open --new` are not recreated, and `extraWindows` is reset to `[]`.
- **Expected differences from Workrex:**
  1. **Lane records and `driver.epoch` replace `StateStore` agent files.** Workrex scans `~/.local/state/workrex/agents/` and recovery manifests and may print `(<n> unmatched state file(s) ignored)` or `skipping (agents exited; ...)` for cached remote observations. `lane` derives resurrection state directly from each lane's `lane.json` (`session`, `epoch`, `mode`, `target`, `parentSession`, `agent`) and live `driver.alive` / `driver.epoch` probes.
  2. **Per-lane driver errors and unreachable hosts.** If a host's `lane.json` cannot be read (`allLanes` `unreachable`), `resurrect` reports a warning on stderr without treating that host's lanes as closed or deleted; if a lane record was read and its driver probe fails, it appears as `skipping (<mux> unavailable: <error>)`.

## Shared code

Confirmed against `src/command/resurrect.rs`, `src/workflow/resurrect.rs`, `src/state/store.rs`, and `src/cli.rs:465-469, 1244`:

| Workrex source | Items called | `lane` file | Unit |
|---|---|---|---|
| `src/cli.rs` | `Commands::Resurrect { dry_run }` dispatch | `cli.mjs` (unit 1) + `commands/resurrect.mjs` | 1, 18 |
| `src/workflow/context.rs`, `src/cmd.rs` | `WorkflowContext` | `context.mjs` | 1 |
| `src/workflow/mod.rs`, `src/workflow/types.rs` | `SetupOptions` | `types.mjs` | 1 |
| `src/config.rs`, `src/remote/mod.rs` | `Config`, `MuxMode` | `config.mjs` | 7 |
| `src/git/mod.rs` | `get_main_worktree_root`, `list_worktrees` | `git.mjs` (`mainWorktreeRoot`, `inspectPath`, `normalizeGitPath`) | 8 |
| `src/remote/agents.rs`, `src/remote/cache.rs`, `src/state/store.rs`, `src/state/types.rs`, `src/util.rs` | `label`, `WorkspaceRecord`, `StateStore`, `server_lifecycle_changed`, `canon_or_self` | `lanes.mjs` (`allLanes`, `writeLane`, `projectOf`) + `commands/resurrect.mjs` | 8, 18 |
| `src/multiplexer/types.rs`, `src/multiplexer/agent.rs` | `ResumeMode`, agent resolution | `agents.mjs` (`resolveAgent`) | 10 |
| `src/agent_trust.rs` | `ensure_local` | `trust.mjs` (`preapprove`) | 10 |
| `src/multiplexer/mod.rs`, `src/multiplexer/handle.rs`, `src/multiplexer/util.rs`, `src/remote/rex_jump.rs`, `src/remote/observe.rs` | `create_backend`, `detect_backend`, `is_open`, `load_connected` | `LaneDriver` (`alive`, `epoch`, `open`) | drivers |
| `src/remote/lifecycle.rs`, `src/workflow/open.rs`, `src/workflow/setup.rs` | `open`, `setup_environment` | `session.mjs` (`startSession`) | 42 |
| `src/workflow/resurrect.rs` | `ResurrectAction`, `plan` | `commands/resurrect.mjs` (`planResurrect`) | 18 |

`src/cli.rs:1244` dispatches `Commands::Resurrect { dry_run }` directly to `command::resurrect::run(dry_run)` with no extra dispatch-time checks and no `reject_remote`. No shared-code gaps exist in the plan.
