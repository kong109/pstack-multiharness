# Command parity: `shell`

This document records the Workrex `shell` behavior at tag `v0.1.284-rex.2` (`src/command/shell.rs`, `src/remote/shell.rs`, and `src/cli.rs:630-638,1315`) that `plugins/pstack/skills/lane/scripts/lib/commands/shell.mjs` carries, adapts, or drops.

## Flags

| Long | Short | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| `--host` | - | none | false | Workrex's `--host` reaches past the sandbox container to the server itself. `lane` has no sandbox, so every `lane shell` already runs on the host. Accepted as a no-op for CLI compatibility. | drop |

Positionals: `<NAME>` (required). Remote lane handle, branch, `project:handle`, or session reference.

## Exit codes

| Code | Condition | Workrex source | `lane` behavior | Verdict |
|---|---|---|---|---|
| 0 | Shell session opened in the remote lane's worktree and brought to the front. | `src/remote/shell.rs:82` | Returns 0. | carry |
| 1 | Caller is already inside the lane's session on that host; `<NAME>` resolves to a local lane or local worktree; `<NAME>` does not match any remote lane; or the remote host/multiplexer cannot open the session. | `src/command/shell.rs:8-26`, `src/remote/shell.rs:23-83` | Throws `LaneError("error", ...)` (exit 1). | carry |
| 2 | CLI usage error: missing `<NAME>` or unknown flag. | `src/cli.rs:630-638` | `cli.mjs` throws `UsageError` (exit 2). | carry |
| 4 | Target matches more than one lane (`ambiguous_target`). Workrex `shell` does not call `src/workflow/agent_resolve.rs` and exits 1 with "no remote workspace named". | `src/command/shell.rs:16-27` | `findTarget` throws `LaneError("ambiguous", ...)` (exit 4). | adapt |

## Output

- On success, prints nothing to standard output (opens and focuses the multiplexer session on the remote host).
- On refusal for a local worktree, prints `Error: '<name>' is a local worktree; \`lane shell\` opens shells on remote servers. Use \`cd "$(lane path <name>)"\`` to standard error (via `cli.mjs`).
- On refusal when already inside the lane's session, prints `Error: this pane is already on the server, in the workspace's worktree` to standard error.
- On refusal for an unknown name, prints `Error: no remote workspace named '<name>'; \`lane list\` shows this repository's workspaces` to standard error.
- No `--json` flag.

## Effects

- Disk: none. Does not modify `lane.json` or pointers.
- Multiplexer: calls `driver.open(hostName, { name, cwd: lane.worktree, windows: [{ panes: [{}] }], mode: "session", focus: true })` where `hostName` comes from `context.hostName(lane.host, lane.mux)` and the single pane has neither `run` nor `argv` (the host's default shell).

## Inputs

- `context.config()` for `layout.windowPrefix` (used with `sessionName` to name the shell session).
- `context.driverFor(lane.mux)` and `context.hostName(lane.host, lane.mux)`.
- `findTarget` in `lib/lanes.mjs` to distinguish remote lanes, local worktrees, and unknown names.
- `driver.isCurrent(ref)` on `lane.session`, `lane.extraWindows`, and sibling lanes in the target repository on `(lane.host, lane.mux)` read via `listLanes` on `context.ioFor(lane.host, lane.mux)` (never contacting other hosts or touching pointers).

## Behavior no flag shows

- Workrex's top-level `--help` omits `shell`, but it is a carried command that people invoke directly (`docs/lanes/plan.md`).
- `shell` refuses local worktrees (both lanes with a `Lane` record on `host: "local"` and untracked local git worktrees) with a message pointing to `lane path <name>` (`src/command/shell.rs:20-24`, `docs/lanes/audit/status.md` A22).
- `shell` refuses a caller already running inside the lane's session (`in_session` in `src/remote/node/operation.rs:70-77`, mapped to `driver.isCurrent` on `lane.session` and `lane.extraWindows`).
- `--host` is accepted with no effect so existing invocations do not fail with an unknown-flag error.
- Workrex checks `IsTerminal::is_terminal(&stdin)` (`src/remote/shell.rs:23`) before connecting to its remote node; `lane` has no `stdin` on `Context` and opens the session directly through `LaneDriver.open` (expected difference when invoked non-interactively).

## Shared code

Confirmed against `src/command/shell.rs`, `src/remote/shell.rs`, and `src/cli.rs:630-638,1315`:

- `src/cli.rs` (dispatch arm): parses required `<NAME>` and `--host`; handled by `cli.mjs` (unit 1).
- `src/remote/node/operation.rs` (`in_session`) -> `context.mjs` (unit 1) and `LaneDriver.isCurrent`.
- `src/git/mod.rs` (`find_worktree`) -> `git.mjs` / `findTarget` in `lanes.mjs` (unit 8).
- `src/remote/agents.rs` (`find_target`), `src/remote/cache.rs` (`WorkspaceRecord`) -> `lanes.mjs` (unit 8).
- `src/remote/shell.rs` (`run`) -> owned by `commands/shell.mjs` (unit 22), implemented via `LaneDriver.open` and `context.hostName`.
- `src/bin_name.rs` -> not carried (`lane` is fixed).

No shared routine is missing from the plan's "What commands share" table.
