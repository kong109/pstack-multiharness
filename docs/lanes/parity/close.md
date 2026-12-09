# `close` command parity

This reference documents the Workrex `close` command at tag `v0.1.284-rex.2` (`src/command/close.rs`, `src/remote/lifecycle.rs:701-709`, and `src/cli.rs:454-459, 1243`) that `plugins/pstack/skills/lane/scripts/lib/commands/close.mjs` replaces. See [the lane tool plan](../plan.md), [the lifecycle audit](../audit/lifecycle.md) (`S1`, `S2`, `S4`, `W4`), and [teardown library parity](lib-teardown.md).

## Flags

`close` declares no command-specific flags in `tests/fixtures/lane-parity/help/close.txt`.

| Long | Short | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| `--help` | `-h` | - | `false` | Print help for `close`. | carry |

Positional: `[NAME]` (optional; defaults to the lane owning `context.cwd` when omitted).

## Exit codes

| Code | Condition | Workrex source | Verdict |
|---|---|---|---|
| `0` | Target window or session closed and `lane.json` updated (or `--help` / `-h` printed). | `src/command/close.rs:219` | carry |
| `1` | Lane not found (including an untracked worktree or the main worktree), ambiguous selector, lane lives on another host, lane is headless (`headless: true`), lane has no active open window/session, or closing the multiplexer target fails. | `src/command/close.rs:36-61, 183-190, 209-215`; `src/remote/lifecycle.rs:702-709` | carry |
| `2` | Unknown flag or unexpected extra positional argument via `cli.mjs` `UsageError`. | `src/cli.rs:455-459` | carry |

Note: `findLane` throws `LaneError("notFound")` (exit 5) or `LaneError("ambiguous")` (exit 4) for agent commands. `close` maps target lookup failures to `LaneError("error")` (exit 1) so exit codes match Workrex (`src/command/close.rs:36-53`).

## Output

`close` has no `--json` flag.

- **Closing from outside the target window/session** (`src/command/close.rs:216`):
  ```text
  ✓ Closed <kind> '<full_target_name>' (worktree kept)
  ```
  where `<kind>` is `session` when `lane.mode === "session"` and `window` otherwise, and `<full_target_name>` is `sessionName(config.layout.windowPrefix, lane.target ?? lane.handle)`.
- **Closing the caller's own window/session** (`src/command/close.rs:195-208`): writes nothing to standard output.
- **Errors**: thrown as `LaneError("error", <message>)` and formatted to standard error by `cli.mjs` as `Error: <message>`:
  - Remote lane: `Remote workspace '<handle>' runs in <mux>; select another <mux> session to leave its agent running, or run \`lane remove <handle>\` to end it` (where `<mux>` is `Rex` for `rex`, otherwise `lane.mux`).
  - Headless lane: `Worktree '<handle>' has no lane-managed multiplexer target`.
  - No active window/session: `No active <kind> found for '<full_target_name>'. The worktree exists but has no open <kind>.`
  - Not found (explicit name): `Worktree '<name>' not found. Use 'lane list' to see available worktrees.`

## Effects

- **Multiplexer**: calls `closeSession(context, lane, { which })` from `teardown.mjs`, where `which` is `"agent"` when `[NAME]` is given and `"current"` when `[NAME]` is omitted (`plan.md`, `lib-teardown.md`).
  - `which: "agent"` closes `lane.session` only and leaves `lane.extraWindows` open.
  - `which: "current"` closes the window of `lane` where `driver.isCurrent(ref)` is true (`lane.session` or one of `lane.extraWindows`), falling back to `lane.session` when the caller is outside the lane's windows.
  - When closing the caller's own session in `session` mode and `config.layout.defaultSession` is set, `closeSession` focuses `driver.find(null, defaultSession)` before closing.
- **Disk**: keeps the worktree directory, files, git branch, and pointer untouched. `closeSession` updates `lane.json` before closing the target:
  - Closing `lane.session` writes `session: null`, `launch: null`, `epoch: null` and keeps `extraWindows`.
  - Closing an entry of `extraWindows` removes only that entry and keeps `session`, `launch`, and `epoch`.

## Inputs

- **Config keys**:
  - `layout.windowPrefix`: used with `sessionName` for output and error messages.
  - `layout.defaultSession`: read by `closeSession` when closing the caller's current session in `session` mode.
- **Environment variables**: none read directly; passed through `context.env` and `context.dirs`.

## Behavior no flag shows

- **Refuses lanes on another host (`audit/lifecycle.md` W4).** Both reachable remote lanes (returned by `findLane`) and unreachable remote pointers (when `findLane` fails to reach the host for a matching non-forgotten remote pointer) are refused with Workrex's remote-close message, without closing anything on the host.
- **Refuses headless lanes (`audit/lifecycle.md` S1).** A lane created with `add --headless` (`lane.headless === true`) is refused with Workrex's message before checking for an open session.
- **Refuses already-closed or dead sessions.** Before calling `closeSession`, `close` checks that the selected target session reference is non-null and `await driver.alive(targetRef)` is `true`, failing with Workrex's `"No active <kind> found..."` message otherwise (so closing an already-closed lane exits `1`, matching `src/command/close.rs:183-190`).
- **Distinguishes `close <name>` from `close` with extra windows (`audit/lifecycle.md` S2).** Passing `<name>` always targets the primary agent window (`which: "agent"`). Omitting `<name>` targets the window the caller sits in (`which: "current"`), which may be an `extraWindows` entry from `open --new`.
- **Lane record update on local close.** Workrex writes no state on local `close`; `lane` writes `session: null` (or trims `extraWindows`) via `closeSession`, consistent with `Lane.epoch` and `resurrect` (`audit/lifecycle.md` Checked and found correct).
- **Dropped Workrex-only behaviors**: sandbox guest RPC (`src/command/close.rs:8-11, 222-260`), container stop (`src/command/close.rs:193`), remote node session refusal (`src/command/close.rs:12-16`), and `StateStore`-based `current_remote_window` lookup (`src/command/close.rs:264-283`; `lane` resolves lanes through `findLane`).

## Shared code

Confirmed against `src/command/close.rs`, `src/remote/lifecycle.rs:701-709`, and `src/cli.rs:454-459, 1243`:

| Workrex source | Items called | `lane` file | Unit |
|---|---|---|---|
| `src/cli.rs:454-459, 1243` | `Commands::Close { name }`; direct dispatch with no `reject_remote` | `cli.mjs`, `commands/close.mjs` | 1, 17 |
| `src/config.rs` | `Config::load`, `MuxMode`, `window_prefix`, `default_session` | `config.mjs` (via `context.config()`), `types.mjs` (`Lane.mode`) | 1, 7 |
| `src/git/mod.rs` (`worktree.rs`) | `find_worktree`, `get_worktree_attachment`, `get_worktree_mode`, `get_worktree_target_session`, `get_worktree_target_window`, `get_worktree_window_session`, `get_worktree_window_token` | Replaced by `Lane` record fields (`headless`, `mode`, `target`, `parentSession`, `session`, `extraWindows`) and `lanes.mjs` (`findLane`) | 1, 8 |
| `src/command/mod.rs`, `src/remote/cache.rs`, `src/state/store.rs`, `src/state/types.rs` | `resolve_name`, `resolve_name_from_path`, `WorkspaceRecord`, `all`, `find_here`, `StateStore`, `PaneKey` | `lanes.mjs` (`findLane`, `listPointers`, `sessionName`, `projectOf`) | 8 |
| `src/multiplexer/handle.rs`, `src/multiplexer/mod.rs` | `MuxHandle`, `mode_label`, `WindowTarget`, `create_backend`, `detect_backend` | `LaneDriver` via `context.driverFor` (`alive`, `isCurrent`, `close`, `find`, `focus`) | 11-14, 38 |
| `src/remote/lifecycle.rs` | `close` | Remote refusal in `commands/close.mjs`, session close in `teardown.mjs` (`closeSession`) | 17, 43 |
| `src/bin_name.rs`, `src/sandbox/*`, `src/remote/node/operation.rs` | Dropped in `lane` (`plan.md`) | - | drop |

Corrections to the issue's starting list: `src/remote/node/operation.rs` (`in_session`) is not carried because `lane` has no remote node daemon; per-worktree git-config accessors (`get_worktree_*`) and `StateStore` (`PaneKey`) are replaced by the `Lane` record in `lanes.mjs` (unit 8) and `types.mjs` (unit 1). No shared-code gaps exist in `docs/lanes/plan.md`.
