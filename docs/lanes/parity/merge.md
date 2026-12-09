# `merge` command parity

This reference documents the Workrex `merge` command at tag `v0.1.284-rex.2` (`src/command/merge.rs`, `src/workflow/merge.rs`, `src/remote/homecoming.rs:61-241`, `src/cli.rs:471-512, 1245-1267`) that `plugins/pstack/skills/lane/scripts/lib/commands/merge.mjs` replaces. See [the lane tool plan](../plan.md), [decision 0002](../../decisions/0002-github-is-the-only-code-path.md), [the config audit](../audit/config.md) (`S12`), and [the lifecycle audit](../audit/lifecycle.md) (`S3`, `S4`, `S5`, `S7`, `S8`, `S9`, `W6`).

## Flags

| Long | Short | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| `--into` | - | `<INTO>` | auto (`Lane.base` if local branch exists, else `main_branch` or default branch) | Target branch to merge into. | carry |
| `--ignore-uncommitted` | - | - | false | Skip unstaged, untracked, and staged change checks in the source worktree. | carry |
| `--rebase` | - | - | false | Rebase the lane branch onto the target branch inside its worktree, then fast-forward merge into the target. Conflicts with `--squash`. | carry |
| `--squash` | - | - | false | Squash all commits from the lane branch into a single staged change on the target branch and commit with the editor. Conflicts with `--rebase`. | carry |
| `--keep` | `-k` | - | false (or `merge_keep` from config) | Keep the worktree, session, and branch after merging (skip cleanup). Conflicts with `--cleanup`. | carry |
| `--cleanup` | - | - | false | Force cleanup after merging, overriding `merge_keep: true` in config. Conflicts with `--keep`. | carry |
| `--no-verify` | `-n` | - | false | Skip `pre_merge` hooks (still runs `pre_remove` hooks during cleanup). | carry |
| `--no-hooks` | - | - | false | Skip all lifecycle hooks (`pre_merge`, `post_create` during remote hydration, and `pre_remove`). | carry |
| `--notification` | - | - | false | Send a best-effort system notification on successful merge; failures are ignored. | carry |

`-h` and `--help` are handled by `cli.mjs`. Optional positional `[NAME]` accepts a lane handle, branch name, `project:handle`, or session reference, and defaults to the current working directory.

## Exit codes

| Code | Condition | Workrex source | Verdict |
|---|---|---|---|
| 0 | Branch merged into target and cleanup completed (or skipped with `--keep`). | `src/command/merge.rs:165` | carry |
| 1 | Target worktree or lane not found. | `src/workflow/merge.rs:55-60` | carry |
| 1 | Source worktree is the main worktree, is in detached HEAD state, or source branch equals target branch. | `src/workflow/merge.rs:62-70, 198-203` | carry |
| 1 | Source worktree has unstaged or untracked changes when `!keep && !ignore_uncommitted`. | `src/workflow/merge.rs:173-189` | carry |
| 1 | Target worktree has uncommitted tracked changes. | `src/workflow/merge.rs:212-217` | carry |
| 1 | `git commit` (staged changes or squash commit), `git switch`, `pre_merge` hook, or merge/rebase fails (including conflicts). | `src/workflow/merge.rs:195, 222, 253-260, 293-328` | carry |
| 1 | Merge succeeded, but post-merge cleanup (`removeLane`) failed. | `src/command/merge.rs:145-149` | carry |
| 1 | Remote homecoming refusal (dirty host worktree, diverged branch, pulled stage, local copy collision, or conflict). | `src/remote/homecoming.rs:89-93, 163-188` | carry |
| 2 | Unknown flag, unexpected positional argument, `--keep` with `--cleanup`, or `--rebase` with `--squash` (`cli.mjs` / `UsageError`). | `src/cli.rs:485-500` | carry |
| 4 | Ambiguous lane or worktree match from `findTarget`. | `lanes.mjs` (`findTarget`) | carry |

## Output

- Before running hooks (when not skipped and not a remote cleanup-only retry):
  - If `config.hooks.pre_merge` is non-empty and `!noVerify && !noHooks`: `Running pre-merge commands...\n`
  - If `config.hooks.pre_remove` is non-empty and `!effectiveKeep && !noHooks`: `Running pre-remove commands...\n`
- When `--rebase` (or `merge_strategy: rebase`) runs:
  - `Rebasing '<branch>' onto '<target>'...\n`
- When `--squash` (or `merge_strategy: squash`) stages changes:
  - `Staged squashed changes. Please provide a commit message in your editor.\n`
- After a successful merge:
  - If staged changes were committed in the source worktree: `✓ Committed staged changes\n`
  - `Merging '<branch>' into '<target>'...\n`
  - `✓ Merged '<branch>'\n`
  - If `effectiveKeep` (local): `Worktree, window, and branch kept\n`
  - If `effectiveKeep` (remote): `Remote workspace, agent and branch kept\n`
  - Otherwise: `✓ Successfully merged and cleaned up '<branch>'\n`
- On a remote conflict:
  - Standard error receives `lane: '<handle>' on '<host>' is untouched; after resolving the conflict in <local>, run \`lane merge <handle>\` again\n` followed by `Error: <conflict details>\n`.
- `merge` has no `--json` flag.

## Effects

- **Local merge**:
  1. Resolves `[NAME]` (or `context.cwd`) via `findTarget`. Refuses the main worktree and detached HEAD worktrees.
  2. Resolves target branch: `--into`, else `lane.base` when it names an existing local branch, else `config.main_branch ?? defaultBranch`.
  3. Resolves target worktree and `targetWindowName`: if `targetBranch` is checked out in a linked worktree, uses that worktree and its directory basename as `targetWindowName`; if checked out in the main worktree or nowhere, uses `mainRoot` and `mainBranch`.
  4. Checks source worktree cleanliness (`isClean`): if `!effectiveKeep && !ignoreUncommitted` and there are unstaged or untracked files, refuses. If staged changes exist and `!ignoreUncommitted`, runs `git commit` in the source worktree.
  5. Verifies `sourceBranch !== targetBranch` and that the target worktree has no tracked changes (`staged.length === 0 && unstaged.length === 0`). Switches the target worktree to `targetBranch` (`switchBranch`).
  6. Runs `config.hooks.pre_merge` via `runHooks` with `HookVars` of kind `"pre_merge"` (`LANE_HANDLE`, `LANE_BRANCH_NAME`, `LANE_TARGET_BRANCH`, `LANE_WORKTREE_PATH`, `LANE_PROJECT_ROOT`) and `config.hooks.shell` unless `--no-verify` or `--no-hooks`.
  7. Executes the selected strategy (`merge`, `rebase`, or `squash`). On standard merge conflict, aborts merge in target worktree (`abortMerge`) leaving target clean. On squash conflict, resets target worktree hard to `HEAD` (`resetHard`) leaving target clean. On rebase conflict, leaves the rebase in progress in the source worktree for manual resolution.
  8. If `--notification`, sends a best-effort desktop notification.
  9. If `!effectiveKeep`: focuses `driver.find(null, sessionName(config.layout.windowPrefix, targetWindowName))` when that session exists, then removes the lane via `removeLane(context, target, { hooks: !noHooks, keepBranch: false, checked: true })`.
- **Remote merge**:
  1. Calls `comeHome(context, lane, { kind: "merge", hooks: !noHooks, land })` from `homecoming.mjs`.
  2. `land(copyWorktree)` runs the same local merge pipeline against the hydrated local copy (with cleanup deferred to the caller) and returns `"conflicted"` on merge/rebase conflicts or `"landed"` on success.
  3. On `"conflicted"`, prints the conflict notice and exits 1; a subsequent `lane merge <handle>` resumes in the local copy.
  4. On `"landed"`, removes the local copy via `removeLane` with `{ lane: null, worktree: copyWorktree, branch: lane.branch, host: "local" }` and `checked: true`, and unless `effectiveKeep`, removes the remote lane on its host via `removeLane(context, target, { hooks: !noHooks, keepBranch: false, checked: true })`.

## Inputs

- Working directory (`context.cwd`) and optional `[NAME]` positional argument.
- Config keys read via `context.config()`:
  - `main_branch` (fallback when no `--into` and no existing local `lane.base`)
  - `merge_strategy` (`"merge" | "rebase" | "squash" | null`, applied when neither `--rebase` nor `--squash` is passed)
  - `merge_keep` (`boolean`, overridden by `--cleanup`)
  - `hooks.pre_merge`, `hooks.pre_remove`, `hooks.shell`
  - `layout.windowPrefix` (for `sessionName` lookup before teardown)
- Environment variables: none read directly by `commands/merge.mjs` (editor resolution is handled by `git commit`).

## Behavior no flag shows

- **Expected difference: remote transport via GitHub (decision 0002).** Workrex exports remote worktree snapshots (including uncommitted changes) over SSH (`src/remote/homecoming.rs`). Per [decision 0002](../../decisions/0002-github-is-the-only-code-path.md), `lane` moves code through GitHub (`origin`) via `homecoming.mjs` and `bringHome`; uncommitted or untracked changes on the remote host are refused rather than transferred over SSH.
- **Record-less worktrees accepted.** Because `merge` resolves targets via `findTarget`, any git worktree without a `lane.json` record can be merged, matching Workrex (`audit/lifecycle.md` S3).
- **Base branch rule.** When `--into` is omitted, `Lane.base` is used only if it names an existing local branch; otherwise `config.main_branch` or `defaultBranch` is used (`audit/lifecycle.md` W6).
- **Untracked files in target worktree are allowed.** Target cleanliness checks only staged and unstaged tracked changes; untracked files in the target worktree do not block the merge unless git itself detects a collision (`src/workflow/merge.rs:210-217`).
- **`--keep` skips source unstaged/untracked refusal.** Because the source worktree is preserved with `--keep` (or `merge_keep: true`), unstaged and untracked files in the source worktree do not block the merge (`src/workflow/merge.rs:171-175`).
- **Sandbox guest and remote-node operation RPC dropped.** `src/command/merge.rs:20-53` dispatches over sandbox RPC or remote-node operation submission; neither subsystem is carried in `lane` (`plan.md`).

## Shared code

Confirmed against `src/command/merge.rs`, `src/workflow/merge.rs`, and `src/cli.rs:471-512, 1245-1267`:

| Workrex source | Items called | `lane` file | Unit |
|---|---|---|---|
| `src/config.rs` | `Config`, `MergeStrategy` | `config.mjs` (`context.config()`) | 7 |
| `src/git/mod.rs` | `find_worktree`, `get_branch_base`, `local_branch_exists`, `get_worktree_path`, `has_unstaged_changes`, `has_untracked_files`, `has_staged_changes`, `has_tracked_changes`, `switch_branch_in_worktree`, `rebase_branch_onto_base`, `merge_in_worktree`, `merge_squash_in_worktree`, `abort_merge_in_worktree`, `reset_hard` | `git.mjs` | 8 |
| `src/command/mod.rs`, `src/remote/cache.rs` | `resolve_name`, `find_here`, `announce_hooks` | `lanes.mjs` (`findTarget`, `sessionName`) | 8 |
| `src/cmd.rs` | `shell_command_with_env` (`pre_merge` hooks) | `hooks.mjs` (`runHooks`) | 41 |
| `src/workflow/cleanup.rs` | `cleanup`, `navigate_to_target_and_close` | `teardown.mjs` (`removeLane`), driver (`find`, `focus`) | 43 |
| `src/remote/homecoming.rs` | `merge`, `MergeOptions` | `homecoming.mjs` (`comeHome`) | 45 |
| `src/workflow/merge.rs` | `merge`, `MergeConflict`, `show_notification` | `commands/merge.mjs` (command-local) | 20 |
| `src/sandbox/guest.rs`, `src/sandbox/rpc.rs`, `src/remote/node/operation.rs` | sandbox RPC, remote-node operation submit | Not carried (sandbox and remote node dropped) | - |

`src/cli.rs:471-512, 1245-1267` enforces mutually exclusive flags (`--rebase` vs `--squash`, `--keep` vs `--cleanup`) at dispatch time and calls `command::merge::run`. No shared-code gaps exist in the plan.
