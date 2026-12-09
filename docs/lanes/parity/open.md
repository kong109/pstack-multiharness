# `open` command parity

This reference documents the Workrex `open` command at tag `v0.1.284-rex.2` (`src/command/open.rs`, `src/workflow/open.rs`, `src/remote/lifecycle.rs:621-699`, `src/cli.rs:404-452, 1061, 1206-1236`, `src/command/args.rs:3-34`) that `plugins/pstack/skills/lane/scripts/lib/commands/open.mjs` replaces. See [the lane tool plan](../plan.md), [the config audit](../audit/config.md) (`S8`, `S10`, `S11`, `S12`, `S14`, `W5`, `L8`), [the lifecycle audit](../audit/lifecycle.md) (`S1`, `S2`, `S3`, `S4`, `L7`), and [the status audit](../audit/status.md) (`A4`, `A5`).

## Flags

| Long name | Short name | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| `--background` | `-b` | - | `false` | Open or keep the window or session without switching focus to it (`OpenOpts.focus = false`, skips `driver.focus`). | carry |
| `--run-hooks` | - | - | `false` | Re-run `post_create` lifecycle hooks via `runHooks` before opening the session. Refused on remote lanes. | carry |
| `--force-files` | - | - | `false` | Re-apply local `files.copy`, `files.symlink`, and `CLAUDE.local.md` auto-linking via `syncFiles` before opening the session. Refused on remote lanes. | carry |
| `--new` | `-n` | - | `false` | Open an additional window named `<target>-N` (starting at `-2`) instead of focusing an existing window, and append its reference to `Lane.extraWindows`. Allows omitting `[NAMES]...` to infer the current worktree. Refused in session mode and on remote lanes. | carry |
| `--mode` | - | `<MODE>` | stored `Lane.mode`, else `config.layout.mode` | Override multiplexer mode (`window` or `session`) for this open. Conflicts with `-s/--session`. Closes existing windows or session on mode change. | carry |
| `--session` | `-s` | - | `false` | Shorthand for `--mode session`. Conflicts with `--mode`. | carry |
| `--target-name` | - | `<TARGET_NAME>` | stored `Lane.target`, else handle | Explicit slugified name for the managed window or session, persisted in `Lane.target`. Refused with multiple worktrees or on remote lanes. | carry |
| `--parent-session` | - | `<PARENT_SESSION>` | stored `Lane.parentSession`, else `null` | Parent session label or id for window mode, validated without slugifying and persisted in `Lane.parentSession`. Refused in session mode, with multiple worktrees, or on remote lanes. | carry |
| `--continue` | `-c` | - | `false` | Pass `agentOpts: { resume: true }` to `resolveAgent` and `startSession` so the agent resumes its latest conversation. Refused on remote lanes. | carry |
| `--prompt` | `-p` | `<PROMPT>` | unset | Inline brief text passed verbatim to `loadBrief` and `startSession`. Conflicts with `-P` and `-e`. Refused with multiple worktrees or on remote lanes. | carry |
| `--prompt-file` | `-P` | `<PROMPT_FILE>` | unset | Read brief body from a UTF-8 file via `loadBrief`. Conflicts with `-p` and `-e`. Refused with multiple worktrees or on remote lanes. | carry |
| `--prompt-editor` | `-e` | - | `false` | Open `$VISUAL` / `$EDITOR` (or fallback editor) via `loadBrief` to write the brief. Conflicts with `-p` and `-P`. Refused with multiple worktrees or on remote lanes. | carry |
| `--prompt-file-only` | - | - | `false` | Combine with `config.layout.promptFileOnly`: place the brief file under `.lane/` without injecting it into agent commands or requiring an agent pane. | carry |
| `--config` | - | `<CONFIG>` | auto-discovered `.lane.yaml` / `.lane.yml` | Alternate project config file passed to `context.config({ projectFile })`, still merged with the user config. | carry |

`-h` and `--help` are handled by `cli.mjs`. `lane open` also accepts the `lane`-only `--mux <MUX>` option (not present in Workrex) to override driver selection through `selectDriver` (`drivers/select.mjs`); see [Behavior no flag shows](#behavior-no-flag-shows).

## Exit codes

| Code | Condition | Workrex source | Verdict |
|---|---|---|---|
| `0` | Every named worktree (or the inferred current worktree with `--new`) was opened or focused. | `src/command/open.rs:235-236` | carry |
| `1` | Worktree not found, ambiguous target, invalid `--target-name` or `--parent-session`, `--parent-session` in session mode, `--new` in session mode, explicit `--target-name` collision, multiple worktrees with prompt / `--target-name` / `--parent-session`, unsupported option on a remote lane, invalid layout (`fromWindowsKey` in window mode or invalid `panes`/`windows`), prompt with no consuming agent pane, hook/file/config failure, or any worktree failing in a multi-worktree batch. | `src/command/open.rs:49-125, 228-248`, `src/workflow/open.rs:38-126, 352-356` | carry |
| `2` | Unknown flag, missing flag value, invalid `--mode` value (not `window` or `session`), conflicting `--mode` and `-s/--session`, conflicting `-p`/`-P`/`-e`, or missing `[NAMES]...` without `--new` (`UsageError`). | `src/cli.rs:411, 427-432`, `src/command/args.rs:7-20` | carry |
| `124` | Deferred brief delivery timed out waiting for the agent to start (`startSession` `LaneError("timeout", ...)`). | `lib/session.mjs` | carry |

## Output

`open` has no `--json` flag.

- Hook announcement when `--new` and `--run-hooks` are set and `config.hooks.post_create` is non-empty (`src/command/open.rs:171-177`, `src/command/mod.rs:54-64`):
  ```text
  Running setup commands...
  ```
- When `post_create` hooks ran (`hooksRun > 0`, `src/command/open.rs:216-218`):
  ```text
  ✓ Setup complete
  ```
- When opening a new local window or session (`src/command/open.rs:220-225`):
  ```text
  ✓ Opened <mux> <window|session> for '<name>'
    Worktree: <worktree>
  ```
  where `<mux>` is `Rex` for the `rex` driver and the driver id (`tuios`, `herdr`, `tmux`) for other drivers.
- When focusing or keeping an already-open local window or session (`src/command/open.rs:202-214`):
  ```text
  ✓ Switched to existing <mux> <window|session> for '<name>'
    Worktree: <worktree>
  ```
  or with `-b/--background`:
  ```text
  ✓ Kept existing <mux> <window|session> for '<name>'
    Worktree: <worktree>
  ```
- When opening or focusing a remote lane (`src/remote/lifecycle.rs:679-698`):
  - Existing alive session with focus: `✓ Switched to remote workspace '<handle>' on <mux>`
  - Existing alive session with `-b`: `✓ Kept existing remote workspace '<handle>' on <mux>`
  - Reopened dead session: `✓ Started remote workspace '<handle>' on '<host>'`
- Folder-trust warnings from `preapprove` are written to stderr (`warning: <message>`).
- Per-target errors are written to stderr as `✗ <message>`. For a single target, `open` returns exit code `1` directly without printing a second `Error:` line; for multiple targets, `open` throws `LaneError("error", "Failed to open all <N> worktrees")` or `LaneError("error", "Failed to open <M> of <N> worktrees")` (`src/command/open.rs:228-248`).

## Effects

### On disk

- With `--force-files`: runs `syncFiles` from `files.mjs` (`from` is `mainRoot`, or `<mainRoot>/<relDir>` when `config.location.relDir` is non-empty, `to` is the effective working directory inside the worktree; also calls `symlinkClaudeLocalMd` from `mainRoot` first when `from !== mainRoot`).
- With `--run-hooks`: runs `config.hooks.post_create` via `runHooks` from `hooks.mjs` with `HookVars` (`kind: "post_create"`, `handle`, `worktreePath`, `projectRoot`, `configDir`).
- Pre-approves folder trust via `preapprove` from `trust.mjs` for the resolved `AgentLaunch.kind` (never stops the open on failure).
- With a brief (`-p`, `-P`, `-e`): `startSession` places `.lane/brief-<compactIso>-<seq>-<16hex>.md` in the effective working directory and ensures `.lane/` is listed in the repository's `info/exclude`.
- Writes or updates `<worktree-git-dir>/lane.json` via `writeLane` (and `<state>/pointers/*.json` via `writePointer`):
  - Persists `session`, `launch`, `epoch` (read from `driver.epoch` immediately before `startSession`), `mode`, `target`, `parentSession`, `mux`, and `headless: false`.
  - For a worktree with no prior `Lane` record, creates a full `Lane` record and pointer.
  - For `--new` when the lane already has a live primary session, keeps `session`, `launch`, and `epoch` unchanged and appends the new window's reference to `extraWindows`.
  - When mode changes from the lane's prior mode, clears `extraWindows` after closing prior targets.

### In the multiplexer

- Checks explicit `--target-name` collision via `driver.find(host, sessionName(prefix, targetName))`.
- On mode change or `--mux` driver switch for a managed lane (`!headless` and `priorMode !== mode` or `priorMux !== driver.id`), validates layout and prompt consumption first, then closes the lane's alive `session` and every alive entry in `extraWindows` via the prior driver's `close` before opening in the new mode or driver and resetting `extraWindows` to `[]`.
- When the target session is already alive and `--new` is not set, calls `driver.focus(session)` unless `--background` is set, and does not open a new session.
- When opening a new session or `--new` window, reads `driver.epoch(host)` and calls `startSession` from `session.mjs`, which invokes `driver.open` (and `driver.send` if deferred prompt delivery is needed).
- With `--new` on a lane whose target window already exists, probes `<target>-2`, `<target>-3`, ... via `driver.find` for the first unused full window name.

## Inputs

### Environment variables

| Variable | Effect | Verdict |
|---|---|---|
| `VISUAL`, `EDITOR`, `PATH` | Read by `loadBrief({ editor: true })` from `brief.mjs` when `-e/--prompt-editor` is passed. | carry |
| `REX_BLOCK`, `TUIOS_ENV`, `HERDR_ENV`, `HERDR_PANE_ID`, `TMUX`, `TMUX_PANE` | Read by `selectDriver` (`drivers/select.mjs`) when choosing a driver for a worktree with no `Lane` record or when `--mux` is omitted. | carry |
| `XDG_CONFIG_HOME`, `XDG_STATE_HOME` | Handled by `context.mjs` (`context.dirs`). | carry |
| Agent trust and profile `from_env` variables | Passed via `context.env` to `resolveAgent` and `preapprove`. | carry |

### Config keys

| Key | Effect | Verdict |
|---|---|---|
| `layout.mode` | Fallback mode when neither `--mode`/`-s` nor `Lane.mode` is set. | carry |
| `layout.windows`, `layout.fromWindowsKey`, `layout.windowPlacement`, `layout.sessionGrouping`, `layout.windowPrefix`, `layout.promptFileOnly` | Passed to `startSession`; `layout.mode` is set to the resolved mode, `layout.promptFileOnly` combines CLI `--prompt-file-only` and config, and `layout.sessionGrouping` is cleared to `"none"` when remote, `--mode`/`-s`, `--parent-session`, or `fromWindowsKey` applies. | carry |
| `agent`, `agents` | Default agent when `Lane.agent` is unset, and agent profiles for `resolveAgent` and `startSession`. | carry |
| `hooks.post_create`, `hooks.shell` | Executed when `--run-hooks` is passed. | carry |
| `files.copy`, `files.symlink` | Applied when `--force-files` is passed. | carry |
| `main_branch` | Used as `Lane.base` fallback when creating a new `Lane` record for an untracked worktree. | carry |
| `location` (`relDir`) | Determines monorepo effective working directory (`<worktree>/<relDir>` when present) and main-worktree file-ops source directory (`<mainRoot>/<relDir>`). | carry |
| `hosts` | Used by `context.hostName` and `context.ioFor` for remote lanes. | carry |

## Behavior no flag shows

- **Worktree resolution via `findTarget` (`lifecycle.md` S3, S4).** Accepts a handle, branch name, `project:handle`, or session reference. Matches any git worktree of the current project even with no `lane.json`, and writes a `Lane` record and pointer when opening it. With `--new` and no positional names, infers the target from `context.cwd` via `findTarget(context, null)`.
- **Headless promotion (`lifecycle.md` S1).** A lane created with `add --headless` (`headless: true`, `session: null`) receives a live session, `launch`, `epoch`, and `headless: false`.
- **Mode precedence and conversion (`config.md` S14, `src/workflow/open.rs:68-205`).** Resolved mode is `--mode`/`-s` > `Lane.mode` > `config.layout.mode`. Changing a managed lane's mode or multiplexer driver closes its previous session and `extraWindows` (skipping prior-driver lookup when the lane has no managed refs, and warning non-fatally if a previous driver is unavailable during a `--mux` switch) right before opening in the new mode or driver. Layout, agent resolution, pane command classification, prompt-consumption validation, file sync, hooks, and trust preapproval run before closing previous targets so an invalid or failing invocation never destroys a live session.
- **No standard-input brief (`config.md` W5).** Standard input is never read as a brief. Brief text is passed verbatim without MiniJinja rendering (`open` is single-lane).
- **Multi-worktree batch semantics (`src/command/open.rs:48-54, 126-248`).** Multiple names can be opened in one invocation (without prompt flags, `--target-name`, or `--parent-session`). Remote-unsupported flags are checked across all resolved targets before opening any; per-target errors are printed to stderr and do not stop remaining targets.
- **`--mux` override (`docs/lanes/plan.md`, decision 7).** `lane open` accepts `--mux <rex|tuios|herdr|tmux>`. When omitted on an existing lane, `open` reuses `context.driverFor(lane.mux)`; when omitted on an untracked worktree or when `--mux` is passed, `open` uses `selectDriver(context, { mux, host })`.
- **Expected differences from Workrex:**
  1. **Brief file path and delivery (`docs/lanes/plan.md`).** Briefs are placed in `<workingDir>/.lane/brief-<...>.md` by `startSession`/`placeBrief` rather than `.workrex/PROMPT-<branch>.md` or a temp file with shell `$(cat ...)`.
  2. **Sandbox guest checks dropped.** `src/command/open.rs:24-32` (`sandbox::guest::is_sandbox_guest`) is not carried because the container sandbox is not rebuilt.
  3. **Parent session placement.** `--parent-session` is validated, enforced to require window mode and single local target, clears `sessionGrouping`, and is persisted in `Lane.parentSession`, while `OpenOpts` in the shared driver contract lets each driver place the window in the active/default session.
  4. **Duplicate `-N` numbering via `driver.find`.** Because `LaneDriver` exposes `find(host, name)` rather than listing all server window names, `--new` probes `<target>-2`, `<target>-3`, ... for the first unused window name.

## Shared code

Confirmed against `src/command/open.rs`, `src/workflow/open.rs`, `src/remote/lifecycle.rs:621-699`, and `src/cli.rs:404-452, 1061, 1206-1236`:

| Workrex source | Items called | `lane` file | Unit |
|---|---|---|---|
| `src/cli.rs` | `Commands::Open` parsing, `conflicts_with`, `required_unless_present`, `mode_override` | `cli.mjs` (unit 1) + `commands/open.mjs` | 1, 18 |
| `src/workflow/context.rs`, `src/cmd.rs` | `WorkflowContext` | `context.mjs` | 1 |
| `src/workflow/mod.rs`, `src/workflow/types.rs` | `SetupOptions`, `CreateResult` | `types.mjs` | 1 |
| `src/config.rs` | `Config`, `MuxMode`, `SessionGrouping`, `load_with_location`, `validate_panes_config`, `validate_windows_config` | `config.mjs` (unit 7) + `session.mjs` (unit 42) | 7, 42 |
| `src/git/mod.rs`, `src/git/worktree.rs` | `find_worktree_in`, `get_main_worktree_root`, worktree metadata | `git.mjs` + `lanes.mjs` | 8 |
| `src/command/mod.rs`, `src/naming.rs`, `src/remote/cache.rs`, `src/util.rs` | `HookPhase`, `announce_hooks`, `resolve_name`, `derive_target_name`, `validate_parent_session`, `WorkspaceRecord`, `find_here` | `lanes.mjs` (`findTarget`, `writeLane`, `writePointer`, `deriveHandle`, `validateParentSession`, `sessionName`, `projectOf`) | 8 |
| `src/multiplexer/types.rs`, `src/multiplexer/agent.rs` | `ResumeMode`, agent resolution | `agents.mjs` (`resolveAgent`) | 10 |
| `src/agent_trust.rs` | `ensure_local` | `trust.mjs` (`preapprove`) | 10 |
| `src/multiplexer/mod.rs`, `src/multiplexer/handle.rs`, `src/multiplexer/util.rs` | `create_backend`, `detect_backend`, `MuxHandle`, `prefixed` | `drivers/select.mjs` (unit 11) + `LaneDriver` + `lanes.mjs` (`sessionName`) | 11, drivers |
| `src/workflow/file_ops.rs` | `handle_file_operations`, `symlink_claude_local_md` | `files.mjs` (`syncFiles`, `symlinkClaudeLocalMd`) | 41 |
| `src/command/mod.rs` (hook execution) | `post_create` hook runner | `hooks.mjs` (`runHooks`) | 41 |
| `src/command/args.rs`, `src/workflow/prompt_loader.rs`, `src/prompt.rs` | `PromptArgs`, `PromptLoadArgs`, `load_prompt` | `brief.mjs` (`briefFlags`, `loadBrief`) | 42 |
| `src/remote/lifecycle.rs`, `src/workflow/open.rs`, `src/workflow/setup.rs` | `open`, `setup_environment`, `write_prompt_file` | `session.mjs` (`startSession`, `validatePanesConfig`, `validateWindowsConfig`) + `commands/open.mjs` | 42, 18 |
| `src/remote/observe.rs` | `current` | Not needed (`findTarget` reads pointers directly via `context.ioFor`) | - |
| `src/sandbox/guest.rs` | `is_sandbox_guest` | Not carried (container sandbox dropped) | - |

`src/cli.rs:1206-1236` dispatches `Commands::Open` without `reject_remote`, resolving `mode_override` from `--mode` or `-s/--session` (`conflicts_with = "mode"`). No shared-code gaps exist in the plan.
