# `rebase` command parity

This reference documents the Workrex `rebase` command at tag `v0.1.284-rex.2` (`src/command/rebase.rs`, `src/remote/homecoming.rs:336-396`, `src/cli.rs:514-518, 1268`) that `plugins/pstack/skills/lane/scripts/lib/commands/rebase.mjs` replaces. See [the lane tool plan](../plan.md), [decision 0002](../../decisions/0002-github-is-the-only-code-path.md), and [the lifecycle audit](../audit/lifecycle.md) (`S3`, `S4`, `S5`, `W6`).

## Flags

`rebase` defines no command-specific flags. `-h` and `--help` are handled by `cli.mjs`. Optional positional `[NAME]` accepts a lane handle, branch name, `project:handle`, or session reference, and defaults to the current working directory.

| Long | Short | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|

## Exit codes

| Code | Condition | Workrex source | Verdict |
|---|---|---|---|
| 0 | Branch rebased onto its base branch cleanly. | `src/command/rebase.rs:56`, `src/remote/homecoming.rs:395` | carry |
| 1 | Target worktree or lane not found. | `src/command/rebase.rs:13-18` | carry |
| 1 | Target worktree is in detached HEAD state. | `src/command/rebase.rs:13-18` | carry |
| 1 | Source branch equals its resolved base branch, or the resolved base branch does not exist locally. | `src/command/rebase.rs:34-43`, `src/remote/homecoming.rs:355-366` | carry |
| 1 | `git rebase` fails (for example, due to merge conflicts), leaving the rebase in progress for manual resolution. | `src/command/rebase.rs:46-53`, `src/remote/homecoming.rs:380-390` | carry |
| 1 | Remote lane has `lane.homecoming` set (`merged`, `hydrating`, `conflicted`, or `pulled`). | `src/remote/homecoming.rs:339-352` | carry |
| 1 | Remote lane's base branch is not pushed to `origin` (`ensurePushed` refusal) or host fetch fails. | Decision 0002 (`ensurePushed`) | carry |
| 2 | Unknown flag or unexpected positional argument (`cli.mjs` usage error). | `src/cli.rs:514-518` | carry |
| 4 | Ambiguous lane or worktree match from `findTarget`. | `lanes.mjs` (`findTarget`) | carry |

## Output

- Local rebase:
  ```text
  Rebasing '<branch>' onto '<base>'...
  ✓ Rebased '<branch>' onto '<base>'
  ```
- Remote rebase:
  ```text
  Rebasing '<branch>' onto '<base>' on '<host>'...
  ✓ Rebased '<branch>' onto '<base>'
  ```
- Rebase conflict error (thrown as `LaneError("error", ...)`):
  ```text
  Rebase failed, likely due to conflicts.

  Please resolve them manually inside the worktree at '<worktree>'.
  Then, run 'git rebase --continue' to proceed or 'git rebase --abort' to cancel.
  ```
- Remote homecoming refusals (thrown as `LaneError("error", ...)`):
  - `stage === "merged"`: `'<handle>' is already merged; \`lane merge <handle>\` finishes removing its remote workspace`
  - any other non-null stage: `'<handle>' is being merged or pulled; \`lane merge <handle>\` or \`lane remote pull <handle>\` finishes that first`
- `rebase` has no `--json` flag.

## Effects

- **Local rebase**:
  1. Resolves `[NAME]` (or `context.cwd`) via `findTarget`. Refuses detached HEAD worktrees.
  2. Resolves `mainBranch` as `config.main_branch ?? await defaultBranch(context.local, mainRoot)`.
  3. Resolves `baseBranch` as `lane.base` when `lane?.base` names an existing local branch (`localBranchExists`), else `mainBranch`.
  4. Refuses self-rebase (`branch === baseBranch`) and missing base branch (`!localBranchExists`).
  5. Runs `rebaseOnto(context.local, target.worktree, baseBranch)`. On conflict, leaves git's rebase state intact in `target.worktree` so the user can resolve and run `git rebase --continue` or `git rebase --abort`.
- **Remote rebase**:
  1. Refuses if `lane.homecoming` is non-null, with Workrex's exact messages.
  2. Resolves `baseBranch` using the same base rule against the local repository (`mainRoot`), refusing self-rebase or a missing local base branch.
  3. Calls `ensurePushed(context.local, mainRoot, baseBranch)` so the base branch on `origin` matches local commits.
  4. Obtains `hostIo = await context.ioFor(lane.host, lane.mux)`, fetches `baseBranch` from `origin` into `refs/remotes/origin/<baseBranch>`, and runs `rebaseOnto(hostIo, lane.worktree, "origin/<baseBranch>")`.
- Makes no multiplexer calls and modifies no lane records or hooks.

## Inputs

- Working directory (`context.cwd`) and optional `[NAME]` positional argument.
- Config keys read via `context.config()`:
  - `main_branch` (fallback default branch when `Lane.base` is absent or does not exist locally)
- Environment variables: none read directly.

## Behavior no flag shows

- **Expected difference: remote rebase uses GitHub instead of SSH push (decision 0002).** Workrex pushes the local base commit directly to the remote host over SSH (`node.push_ref` in `src/remote/homecoming.rs:379`) and runs a node `REBASE` RPC (`src/remote/homecoming.rs:380-390`). Per [decision 0002](../../decisions/0002-github-is-the-only-code-path.md), `lane` verifies that the base branch is pushed to `origin` with `ensurePushed`, fetches `origin/<base>` on the remote host, and rebases onto `origin/<base>` directly via `hostIo`.
- **Record-less worktrees accepted.** Because `rebase` resolves targets via `findTarget`, any git worktree without a `lane.json` record can be rebased, matching Workrex (`audit/lifecycle.md` S3).
- **Base branch rule.** `Lane.base` is used only when it names an existing local branch; otherwise `config.main_branch` or `defaultBranch` is used (`audit/lifecycle.md` W6).
- **Conflict leaves rebase state in progress.** Neither local nor remote rebase aborts on conflict; the worktree stays mid-rebase so the user can run `git rebase --continue` or `git rebase --abort`.

## Shared code

Confirmed against `src/command/rebase.rs`, `src/remote/homecoming.rs:336-396`, and `src/cli.rs:514-518, 1268`:

| Workrex source | Items called | `lane` file | Unit |
|---|---|---|---|
| `src/config.rs` | `Config` (`main_branch`) | `config.mjs` (`context.config()`) | 7 |
| `src/git/mod.rs` | `find_worktree`, `get_branch_base_in`, `get_default_branch_in`, `get_main_worktree_root_in`, `local_branch_exists_in`, `rebase_branch_onto_base` | `git.mjs` (`mainWorktreeRoot`, `defaultBranch`, `localBranchExists`, `ensurePushed`, `fetchRemote`, `rebaseOnto`) | 8 |
| `src/command/mod.rs`, `src/remote/cache.rs` | `resolve_name`, `find_here` | `lanes.mjs` (`findTarget`) | 8 |
| `src/remote/homecoming.rs` | `rebase` | `commands/rebase.mjs` (command-local) | 20 |
| `src/bin_name.rs` | `BIN` | Not carried (`lane` command name) | - |

`src/cli.rs:1268` dispatches `Commands::Rebase { name }` directly to `command::rebase::run(name.as_deref())` with no extra dispatch-time checks. No shared-code gaps exist in the plan.
