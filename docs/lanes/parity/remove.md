# `remove` command parity

This reference documents the Workrex `remove` (`rm`) command at tag `v0.1.284-rex.2` (`src/command/remove.rs`, `src/workflow/remove.rs`, `src/remote/lifecycle.rs:711-1050`, and `src/cli.rs:532-555, 1269-1275`) that `plugins/pstack/skills/lane/scripts/lib/commands/remove.mjs` replaces. See [the lane tool plan](../plan.md), [the lifecycle audit](../audit/lifecycle.md) (`S1`, `S2`, `S3`, `S4`, `S5`, `S8`, `S10`, `W3`, `W6`, `L5`, `L6`), and [teardown library parity](lib-teardown.md).

## Flags

| Long | Short | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| `--gone` | - | - | `false` | Fetch with prune and remove local linked worktrees whose upstream remote branch is gone (`[gone]`). Conflicts with `--all` and `[NAMES]...`. | carry |
| `--all` | - | - | `false` | Remove all local linked worktrees except the main worktree and detached-HEAD worktrees. Conflicts with `--gone` and `[NAMES]...`. | carry |
| `--force` | `-f` | - | `false` | Skip confirmation prompts and uncommitted-changes checks; on a remote lane whose host is unconfigured or unreachable, forget it locally with Workrex's warning; allow removing a remote lane whose homecoming stage is `hydrating` or `conflicted`. | carry |
| `--keep-branch` | `-k` | - | `false` | Keep the local branch after removing the worktree and session. For a lane on another host, `removeLane` brings the branch home first via `bringHome` and refuses if the local branch has diverged. Required to remove a local worktree with broken Git metadata. | carry |

`-h` and `--help` are handled by `cli.mjs`. Alias: `rm` (`src/cli.rs:533`). Positional: `[NAMES]...` (optional, variadic; defaults to the current worktree when omitted and neither `--all` nor `--gone` is set).

## Exit codes

| Code | Condition | Workrex source | Verdict |
|---|---|---|---|
| `0` | All requested worktrees removed, scheduled via `_teardown`, or forgotten with `--force`; or user declined confirmation prompt (`Aborted.`); or `--all` / `--gone` found no removable worktrees. | `src/command/remove.rs:206, 273, 288, 580, 587, 598, 603` | carry |
| `1` | Target worktree or lane not found (and not a broken-metadata fallback or vanished pointer), ambiguous selector, target is the main worktree, target checks out the main branch, local worktree has broken Git metadata without `--keep-branch`, local or remote worktree has uncommitted changes without `--force`, remote lane has `homecoming.stage` of `hydrating` or `conflicted` without `--force`, remote host is unconfigured or unreachable without `--force`, remote `--keep-branch` fails in `bringHome`, a `pre_remove` hook fails, or one or more specified targets fail to remove. | `src/command/remove.rs:133-135, 165-170, 203, 224-230, 251-254`; `src/workflow/remove.rs:90-133`; `src/remote/lifecycle.rs:744-794, 885-896, 1003-1031` | carry |
| `2` | Unknown flag, unexpected argument, or conflicting arguments (`--gone` with `--all`, `[NAMES]...` with `--gone`, or `[NAMES]...` with `--all`) via `UsageError`. | `src/cli.rs:536-545` | carry |

Note: `findTarget` throws `LaneError("notFound")` (exit 5) or `LaneError("ambiguous")` (exit 4) for agent commands. `remove` maps target lookup failures to `LaneError("error")` (exit 1) so exit codes match Workrex (`src/command/remove.rs:165-169`).

## Output

`remove` has no `--json` flag.

- **Pre-remove hook announcement** (local worktrees when `config.hooks.pre_remove` is non-empty, `src/command/remove.rs:634`, `src/command/mod.rs:73-80`):
  ```text
  Running pre-remove commands...
  ```
- **Local synchronous removal** (`src/command/remove.rs:639-650`):
  - With branch deleted: `✓ Removed worktree '<handle>' and branch '<branch>'`
  - With `--keep-branch` and branch present: `✓ Removed worktree '<handle>' (branch '<branch>' kept)`
  - Detached HEAD or broken metadata (no branch): `✓ Removed worktree '<handle>'`
- **Local deferred removal** (caller inside one of the lane's own windows, `src/workflow/remove.rs:170-186`):
  - With branch to be deleted: `✓ Scheduled removal of worktree '<handle>' and branch '<branch>'`
  - With `--keep-branch` and branch present: `✓ Scheduled removal of worktree '<handle>' (branch '<branch>' will be kept)`
  - Detached HEAD or broken metadata (no branch): `✓ Scheduled removal of worktree '<handle>'`
- **Remote removal** (`src/remote/lifecycle.rs:763-767, 844-857, 1032`):
  - With `--keep-branch` (when branch was brought home): `✓ Kept branch '<branch>' locally`
  - If local homecoming copy still exists with `.git`: ``The local copy at <path> stays a local worktree (`lane remove <handle>` removes it)``
  - Normal completion: `✓ Removed remote workspace '<handle>' from '<host>'`
  - Unreachable/unconfigured with `--force` (stderr warning from `removeLane`, no stdout line):
    ``lane: forgot remote workspace '<handle>' without contacting '<host>' (<reason>); its worktree and agent may remain there (`lane remote gc <host>` removes them)``
  - Remote failure in multi-target batch (stderr): `✗ <error>` followed at end by `Error: <N> remote workspace(s) could not be removed`.
- **Uncommitted changes refusal** (specified local targets, `src/command/remove.rs:246-254`):
  - Stderr lists `The following worktrees have uncommitted changes:` and indented `- <handle>` lines per target, then `Error: Cannot remove worktrees with uncommitted changes. Use --force to override.`
  - Remote target: `Error: Remote workspace '<handle>' on '<host>' has uncommitted changes:\n  - <path>\nCannot remove it; use --force to override.`
- **Unmerged commits prompt** (`src/command/remove.rs:257-274`, `src/remote/lifecycle.rs:912-921`):
  - Local stdout:
    ```text
    The following branches have commits not merged into their base:
      - <branch> (base: <base>)

    This will delete the worktree, window, and local branch.
    Are you sure you want to continue? [y/N] 
    ```
  - Remote stdout:
    ```text
    The following branches have commits not merged into their base:
      - <branch> (base: <base>)

    This will delete the remote worktree on '<host>', its agent and branch.
    Are you sure you want to continue? [y/N] 
    ```
  - Declined or EOF stdin prints `Aborted.` and exits `0`.
- **Bulk removal (`--all` / `--gone`)** (`src/command/remove.rs:320-399, 434-472, 578-603`):
  - Empty scan: `No worktrees to remove.` (`--all`) or `No worktrees with gone upstreams found.` (`--gone`).
  - Only skipped worktrees: `No removable worktrees found.` (`--all`) or `No worktrees to remove.` (`--gone`), skipped sections (`Skipped <N> worktree(s) with uncommitted changes:` / `with unmerged commits:`), and `\nUse --force to remove these anyway.`.
  - Confirmation listing: `The following worktrees will be removed:` (`--all`) or `The following worktrees have gone upstreams and will be removed:` (`--gone`), indented `- <branch>` lines, any `Skipping <N> worktree(s) ...` sections, and when `!force`: `\nAre you sure you want to remove [ALL ]<N> worktree(s)? [y/N]` followed by a trailing space.
  - Result summary: `\n✓ Successfully removed <N> worktree(s)`, `\n✓ Scheduled removal of <N> worktree(s)`, and on stderr `\nFailed to remove <N> worktree(s):` with indented `- <branch>: <error>` lines.

## Effects

- **Disk and git**: delegates all destructive teardown to `removeLane(context, target, { hooks: true, keepBranch, checked: true, forget: force })` in `teardown.mjs`, which runs `pre_remove` hooks, forgets folder trust, unlocks and quarantines the linked worktree directory, runs `git worktree prune`, deletes the branch with `-D` unless `keepBranch`, removes or forgets the pointer, and deletes the quarantined trash directory.
- **Multiplexer**: `removeLane` closes `lane.session` and every entry in `lane.extraWindows` (or spawns hidden `_teardown` when the caller sits in one of them). After `removeLane` succeeds for a managed local lane (`lane && !lane.headless`), `remove` resolves `driver.find(null, sessionName(config.layout.windowPrefix, mainBranch))` and calls `driver.focus(mainWin)` when found, matching `navigate_to_target_and_close` toward `main_branch` in `src/workflow/remove.rs:158-168`.
- **Network**: `--gone` fetches with `--prune` when the repository has a remote configured. Remote targets contact their host through `context.ioFor` and `driver.available` unless unreachable with `--force`. With `--keep-branch` on a remote lane, `removeLane` calls `bringHome` (which pushes to and fetches from `origin`, then cleans up any newly created remote branch).

## Inputs

- **Config keys**:
  - `confirm_unmerged_removal` (default `true`): whether to prompt for (specified mode) or skip (`--all` mode) unmerged branches when deleting the branch without `--force`.
  - `main_branch` (default detected by `defaultBranch`, fallback `"main"`): fallback comparison base, main-branch deletion guard, and main-window focus target.
  - `worktree_dir`: used by `fallbackWorktreePath` via `worktreePath` to locate a local worktree whose Git admin directory is missing.
  - `layout.windowPrefix`: prefix for `sessionName(prefix, mainBranch)` when focusing the main branch window.
  - `hooks.pre_remove`, `hooks.shell`, `agents`, `hosts`: read by `remove` (for hook announcement and host clone path lookup) and by `removeLane`.
- **Environment variables**: none read directly; passed through `context.env` and `context.dirs`.
- **Standard input**: one line read for interactive `[y/N]` confirmation prompts. Only `"y"` (case-insensitive after trimming) proceeds; any other input or EOF aborts with exit `0`.

## Behavior no flag shows

- **Accepts worktrees without a `Lane` record.** Specified targets resolve through `findTarget` (`audit/lifecycle.md` S3), and `--all`/`--gone` scan `listLanes` (all local non-bare worktrees except foreign records), so hand-made git worktrees are removed with `pre_remove` hooks just like managed lanes.
- **Base-aware unmerged check (`audit/lifecycle.md` W6).** Unmerged work is measured with `isMerged` against `lane.base` when it names an existing local branch (`localBranchExists`), and against `main_branch` / `defaultBranch` otherwise.
- **`--gone` does not skip unmerged commits.** Matching `BulkRemovalMode::Gone::allow_unmerged_skip() == false` (`src/command/remove.rs:465-467`), `--gone` checks uncommitted changes (unless `--force`) but treats squash-merged gone-upstream branches as removable without skipping them as unmerged. It runs `git fetch --prune` in the current working directory (so git resolves the branch's tracked remote or exits `0` with no remotes) and always scans `goneBranches`, including local `[gone]` tracking refs when no remotes exist.
- **Detached HEAD vs broken Git metadata.** A linked worktree on a detached HEAD (`branch === null`, valid admin dir) is removed without needing `--keep-branch` (no branch is deleted). A worktree whose `.git` file points under `<common_dir>/worktrees/` to a missing admin directory (`brokenAdmin === true`) is located via `fallbackWorktreePath` (`src/workflow/remove.rs:14-21`) and refused without `--keep-branch`, even when `--force` is passed (`src/workflow/remove.rs:100-106`).
- **Already-gone lane convergence.** Removing a local worktree whose directory was already deleted on disk (prunable git entry), or a lane whose pointer still existed when its worktree was already absent on disk or on its host, converges through `removeLane` and succeeds with exit `0`. A name that matches no worktree, no fallback broken directory, and no pointer fails with exit `1` and Workrex's not-found message.
- **Unreachable remote pointers.** When `findTarget` cannot reach a remote host for a non-forgotten pointer, `remove` resolves the pointer through `listPointers` and hands it to `removeLane` with `forget: force`, yielding Workrex's exact unreachable refusal without `--force` and local forget + `lane remote gc` warning with `--force`.
- **Homecoming stage guards (`audit/lifecycle.md` S5).** A remote lane with `homecoming.stage` of `hydrating` or `conflicted` is refused unless `--force`. A remote lane with `homecoming.stage` of `merged` or `pulled` skips dirty/unmerged/`keepBranch` checks and finishes remote cleanup.
- **Local-ignore filtering on remote dirty checks (`src/remote/lifecycle.rs:941-962`).** Before refusing a remote lane for untracked files, `remove` filters untracked paths against the local repository's git ignore rules via `isPathIgnored` when invoked inside a local repo.
- **Deliberate difference on `--keep-branch` for remote lanes.** Per `plan.md`, `lane` brings remote branches home through GitHub (`bringHome`), never SSH transfer, so `bringHome` refuses a remote worktree with modified or untracked files.
- **Dropped Workrex-only behaviors**: sandbox guest RPC (`src/command/remove.rs:16-24, 50-70`), container stop (`src/workflow/remove.rs:142`), remote node session RPC submission (`src/command/remove.rs:25-35`), sidebar refresh (`src/command/remove.rs:652`), and terminal spinner (`src/command/remove.rs:614`).

## Shared code

Confirmed against `src/command/remove.rs`, `src/workflow/remove.rs`, `src/remote/lifecycle.rs:711-1050`, and `src/cli.rs:532-555, 1269-1275`:

| Workrex source | Items called | `lane` file | Unit |
|---|---|---|---|
| `src/cli.rs:532-555, 1269-1275` | `Commands::Remove` (`rm`), conflict checks (`names` vs `gone`/`all`, `gone` vs `all`); direct dispatch with no `reject_remote` | `cli.mjs` (`UsageError`), `commands/remove.mjs` | 1, 17 |
| `src/config.rs` | `Config::load`, `confirm_unmerged_removal`, `main_branch`, `worktree_dir`, `window_prefix`, `pre_remove` | `config.mjs` (via `context.config()`) | 7 |
| `src/workflow/context.rs`, `src/workflow/types.rs` | `WorkflowContext`, `RemoveResult` | `context.mjs`, `types.mjs` | 1 |
| `src/git/mod.rs` (`branch.rs`, `remote.rs`, `worktree.rs`) | `fetch_prune`, `get_gone_branches`, `get_default_branch`, `get_main_worktree_root`, `get_merge_base`, `get_unmerged_branches`, `has_uncommitted_changes`, `list_worktrees`, `worktree_branch_in`, `locally_ignored` | `git.mjs` (`goneBranches`, `defaultBranch`, `mainWorktreeRoot`, `isMerged`, `localBranchExists`, `isClean`, `worktreeList`, `currentBranch`, `isPathIgnored`) + `context.local.exec(["git", "fetch", "--prune"])` | 8 |
| `src/command/mod.rs`, `src/remote/cache.rs`, `src/git/worktree.rs` | `resolve_name`, `find_worktree`, `find_here`, `get_branch_base`, `worktree_base_dir` | `lanes.mjs` (`findTarget`, `listLanes`, `listPointers`, `worktreePath`, `sessionName`, `clonePath`, `projectOf`, `Lane.base`) | 8 |
| `src/multiplexer/mod.rs`, `src/multiplexer/util.rs` | `create_backend`, `detect_backend`, `prefixed` | `LaneDriver` via `context.driverFor` (`find`, `focus`, `isCurrent`), `lanes.mjs` (`sessionName`) | 11-14, 38 |
| `src/remote/lifecycle.rs`, `src/workflow/cleanup.rs` | `RemovalBatch`, `RemoveOptions`, `cleanup`, `navigate_to_target_and_close`, `has_missing_admin_dir` | `teardown.mjs` (`removeLane`, `captureWorktreeIdentity`) | 43 |
| `src/workflow/remove.rs` | `fallback_worktree_path`, `remove` | `commands/remove.mjs` (command-local) | 17 |
| `src/command/mod.rs` | `HookPhase::PreRemove`, `announce_hooks` | `commands/remove.mjs` (one-line announcement before `removeLane`) | 17 |
| `src/bin_name.rs`, `src/command/sidebar/mod.rs`, `src/sandbox/*`, `src/spinner.rs`, `src/remote/node/operation.rs`, `src/remote/lifecycle.rs` (`forget_agent_state`) | Dropped or obsolete in `lane` (`plan.md`, `lib-teardown.md`) | - | drop |

Corrections to the issue's starting list: `src/remote/node/operation.rs` (`Operation`, `in_session`, `submit`) is not carried in `lane` because `lane` has no remote node daemon or session RPC; `src/remote/lifecycle.rs` (`forget_agent_state`) is dropped per `lib-teardown.md` because `lane` stores session state in `lane.json` rather than a separate remote state store; `src/git/worktree.rs` (`has_missing_admin_dir`) is provided by `captureWorktreeIdentity` in `teardown.mjs` (unit 43). No shared-code gaps exist in `docs/lanes/plan.md`.
