# Homecoming library parity (`homecoming.mjs`)

This reference documents the Workrex behaviors at tag `v0.1.284-rex.2` that `plugins/pstack/skills/lane/scripts/lib/homecoming.mjs` replaces. See [the lane tool plan](../plan.md), [decision 0002](../../decisions/0002-github-is-the-only-code-path.md), [the config audit](../audit/config.md) (`S7`, `S12`), and [the lifecycle audit](../audit/lifecycle.md) (`S5`, `S6`, `S7`).

## Flags

`homecoming.mjs` is a shared library and defines no CLI flags. Command units (`commands/merge.mjs` and `commands/remote.mjs`) parse flags and call `comeHome` or `hydrateLane`.

| Long | Short | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| None | - | - | - | Library unit only. Callers handle `--no-hooks`, `--no-verify`, `--keep`, `--into`, `--rebase`, `--squash`, and `--ignore-uncommitted`. | carry |

## Exit codes

Library functions refuse by throwing `LaneError` from `errors.mjs`. They do not write to standard output or standard error and do not exit the process. `cli.mjs` maps `LaneError` kinds to exit codes.

| Code | `LaneError` kind | Condition | Workrex source | Verdict |
|---|---|---|---|---|
| 1 | `error` | A local worktree already exists at the target copy path (`<path>/.git` exists). Message: `A local worktree already exists at <path>; move it away to bring '<handle>' home`. | `src/remote/homecoming.rs:584-590` | carry |
| 1 | `error` | `comeHome` with `kind: "merge"` runs on a lane whose `homecoming.stage` is `"pulled"`. Message: `'<handle>' was pulled to <local>; merge that worktree instead`. | `src/remote/homecoming.rs:89-93` | carry |
| 1 | `error` | `comeHome` with `kind: "pull"` runs on a lane whose `homecoming.stage` is `"merged"`. Message: `'<handle>' is already merged; \`lane merge <handle>\` finishes removing its remote workspace`. | `src/remote/homecoming.rs:254-258` | carry |
| 1 | `error` | `comeHome` with `kind: "pull"` runs on a lane whose `homecoming.stage` is `"conflicted"` and the local copy still exists (`<local>/.git` exists). Message: `'<handle>' has a merge in progress in <local>; finish it with \`lane merge <handle>\``. | `src/remote/homecoming.rs:259-264` | carry |
| 1 | `error` | The lane on the other host has modified, staged, or untracked files, an in-progress git operation, a wrong checked-out branch, a diverged local branch, or a branch checked out in a local worktree. Enforced by `bringHome` in `git.mjs`. | `src/remote/homecoming.rs:594-619`, decision 0002 | carry |
| 1 | `error` | Creating the local worktree fails (`Failed to create the local worktree: <detail>`) or provisioning files or `post_create` hooks fails (`Failed to set up hydrated worktree (files and post_create; no pane commands): <detail>`). | `src/remote/homecoming.rs:656, 702` | carry |
| 1 | `error` | The caller's `land` callback throws an error or returns an invalid outcome. | `src/remote/homecoming.rs:163-188` | carry |
| 1 | `error` | Invalid boundary inputs: `lane.host === "local"`, missing lane fields, invalid `kind`, missing `land` function, or unknown `homecoming.stage`. | Boundary validation | carry |

## Output

`homecoming.mjs` writes nothing to standard output or standard error and defines no `--json` output shape.

- Workrex prints status lines and warnings directly inside `src/remote/homecoming.rs` (for example, `"Resuming the merge of '...' in ..."`, `"'...' is already merged; removing its remote workspace"`, `"✓ Brought '...' home from '...'"`, and conflict notices).
- In `lane`, `hydrateLane` returns `{ worktree, created }` and `comeHome` returns `{ worktree, outcome }`. The calling commands (`merge` and `remote pull`) print user-facing status messages. Verdict: `carry` (library silence rule in `plan.md`).

## Effects

### `hydrateLane(context, lane, { hooks })`

Creates the local copy of a lane hosted on another machine, matching `hydrate` and `provision_copy` in `src/remote/homecoming.rs:576-704`.

1. Resolves the main local repository root with `mainWorktreeRoot(context.local, context.cwd)` and reads config with `context.config()`.
2. Computes the local copy path with `worktreePath(mainRoot, lane.handle, { worktreeDir: config.worktree_dir, home: context.home })`.
3. Checks whether `<copyPath>/.git` already exists before pushing or fetching anything. If it exists, throws `LaneError("error", ...)` with Workrex's message and leaves disk and git refs unchanged.
4. Resolves the host `Io` with `context.ioFor(lane.host, lane.mux)` and calls `bringHome(hostIo, context.local, { hostWorktree: lane.worktree, localRepo: mainRoot, branch: lane.branch, mode: "hydrate", handle: lane.handle, host: lane.host })`. `bringHome` verifies that the host worktree is clean, pushes the branch to `origin`, fetches it locally, and creates or fast-forwards the local branch.
5. Creates a headless local worktree at `copyPath` on `lane.branch` with `worktreeAdd(context.local, mainRoot, { path: copyPath, branch: lane.branch, createBranch: false })`.
6. Provisions the local copy without running any pane command.
   - Resolves `from = config.location?.dir ?? mainRoot`.
   - Resolves `workingDir` to `<copyPath>/<config.location.relDir>` when `config.location?.relDir` is non-empty and that directory exists inside `copyPath`, else `copyPath` (`src/remote/homecoming.rs:686-690`).
   - Runs `syncFiles(context.local, { from, to: workingDir, copy: config.files.copy, symlink: config.files.symlink })`.
   - When `hooks` is `true`, runs `runHooks(context.local, { hooks: config.hooks.post_create, vars: { kind: "post_create", handle: lane.handle, worktreePath: copyPath, projectRoot: mainRoot, configDir: workingDir }, cwd: workingDir, shell: config.hooks.shell, remote: false })`.
7. If worktree creation or provisioning fails, discards the partial copy, deletes the local branch only if `bringHome` created it, deletes the branch on `origin` only if `bringHome` created it there, and rethrows `LaneError`.
8. Returns `{ worktree: copyPath, created: createdLocal }`.

### `comeHome(context, lane, { kind, hooks, land })`

Runs the staged, resumable homecoming routine shared by `merge` (`kind: "merge"`) and `remote pull` (`kind: "pull"`), matching `merge` and `pull` in `src/remote/homecoming.rs:61-304` and `Homecoming` in `src/remote/cache.rs:49-75`.

1. Inspects `lane.homecoming` and checks whether the recorded local copy still exists (`<local>/.git` exists) to determine the resume action before contacting the host.

| Recorded `homecoming.stage` | `kind: "merge"` | `kind: "pull"` |
|---|---|---|
| `null` | Start fresh: bring branch home, write `"hydrating"`, create and provision copy, run `land`. | Start fresh: bring branch home, write `"hydrating"`, create and provision copy, run `land`. |
| `"hydrating"` | Discard earlier copy, local branch (if `createdBranch`), and origin branch (if `createdOnOrigin`), clear `homecoming` to `null`, then start fresh. | Discard earlier copy, local branch (if `createdBranch`), and origin branch (if `createdOnOrigin`), clear `homecoming` to `null`, then start fresh. |
| `"conflicted"` with copy present | Resume in `lane.homecoming.local` without re-hydrating or re-running `files` or `post_create`, and call `land(local)`. | Refuse with Workrex's merge-in-progress message. |
| `"conflicted"` with copy absent | Discard stale worktree registration, local branch (if `createdBranch`), and origin branch (if `createdOnOrigin`), clear `homecoming` to `null`, then start fresh. | Discard stale worktree registration, local branch (if `createdBranch`), and origin branch (if `createdOnOrigin`), clear `homecoming` to `null`, then start fresh. |
| `"merged"` | If `createdOnOrigin` is `true`, ensure `dropRemoteBranch` has removed the branch from `origin`. Return `{ worktree: local, outcome: "landed" }` without calling `land`. | Refuse with Workrex's already-merged message. |
| `"pulled"` | Refuse with Workrex's pulled-worktree message. | If `createdOnOrigin` is `true`, ensure `dropRemoteBranch` has removed the branch from `origin`. Return `{ worktree: local, outcome: "landed" }` without calling `land`. |

2. When starting fresh, calls `bringHome` and writes `lane.homecoming` to the host record via `writeLane(hostIo, ...)` with `stage: "hydrating"`, `head`, `local`, `createdBranch`, and `createdOnOrigin` before creating the local worktree.
3. Creates and provisions the local copy using the same routine as `hydrateLane`. If worktree creation or provisioning fails, discards the copy, local branch (if `createdBranch`), and origin branch (if `createdOnOrigin`), clears `lane.homecoming` to `null` on the host, and rethrows.
4. Calls `await land(copyPath)`.
   - When `land` returns `"conflicted"`, writes `stage: "conflicted"` (keeping `head`, `local`, `createdBranch`, and `createdOnOrigin`) to the host record, keeps the local copy on disk so the user can resolve conflicts there, and returns `{ worktree: copyPath, outcome: "conflicted" }`.
   - When `land` returns `"landed"`, writes `stage: "merged"` (for `kind: "merge"`) or `stage: "pulled"` (for `kind: "pull"`) to the host record after `land` returns so any local `Lane` record created by `pull` already exists on disk (`audit/lifecycle.md` S6). Then, if `createdOnOrigin` is `true`, calls `dropRemoteBranch(context.local, mainRoot, lane.branch)` to delete the branch from `origin`. Returns `{ worktree: copyPath, outcome: "landed" }`.
   - When `land` throws an error on a fresh run, discards the copy, local branch (if `createdBranch`), and origin branch (if `createdOnOrigin`), clears `lane.homecoming` to `null` on the host, and rethrows (`src/remote/homecoming.rs:180-182`).
   - When `land` throws an error on a resumed `"conflicted"` run, leaves the local copy and `"conflicted"` stage intact so the user's conflict resolution edits are preserved (`src/remote/homecoming.rs:180`, `else if node.is_some()`), and rethrows.
5. Leaves teardown of the lane on its host to the caller (`teardown.mjs`).

### What each stop state leaves on disk

| Stop point | Local copy worktree | Local branch | Branch on `origin` | Host `lane.json` `homecoming` |
|---|---|---|---|---|
| Refused (copy path taken, wrong stage, dirty host, diverged branch) | Untouched | Untouched | Untouched | Untouched |
| Failed during worktree creation or provisioning | Removed | Deleted only if `createdBranch` | Deleted only if `createdOnOrigin` | `null` |
| Crash mid-hydration (before error cleanup) | Partial or absent | May exist | May exist | `stage: "hydrating"` (cleaned up on next rerun) |
| `land` returns `"conflicted"` | Kept at `local` for user resolution | Kept | Kept until landed or discarded | `stage: "conflicted"` |
| `land` throws on fresh run | Removed | Deleted only if `createdBranch` | Deleted only if `createdOnOrigin` | `null` |
| `land` throws on resumed `"conflicted"` run | Kept at `local` (user edits preserved) | Kept | Kept | `stage: "conflicted"` |
| `land` returns `"landed"` | Left as `land` left it (merged copy or pulled local lane) | Left as `land` left it | Deleted only if `createdOnOrigin` | `stage: "merged"` or `"pulled"` |

## Inputs

`homecoming.mjs` reads no environment variables or files directly from process globals. It reads configuration through `context.config()` and performs all filesystem and git operations through `context.local` and `context.ioFor(lane.host, lane.mux)`.

| Config key | Source | Effect | Verdict |
|---|---|---|---|
| `location` (`dir`, `relDir`) | `src/remote/homecoming.rs:686-691` | Sets `syncFiles` source directory (`location.dir ?? mainRoot`) and effective working directory inside the local copy (`<copy>/<relDir>` when present). | carry |
| `worktree_dir` | `src/remote/homecoming.rs:583`, `src/workflow/context.rs:68-91` | Passed to `worktreePath` to compute the local copy path. | carry |
| `files` (`copy`, `symlink`) | `src/remote/homecoming.rs:693-701` | Passed to `syncFiles` when provisioning the local copy. | carry |
| `hooks.post_create` | `src/remote/homecoming.rs:693-701` | Passed to `runHooks` when `hooks` is `true`, with `LANE_HANDLE`, `LANE_WORKTREE_PATH`, `LANE_PROJECT_ROOT`, and `LANE_CONFIG_DIR` (`audit/config.md` S12). | carry |
| `hooks.shell` (`hook_shell`) | `src/cmd.rs:157-212`, `audit/config.md` S7 | Passed to `runHooks` with `remote: false` because the hydrated copy is local. | carry |

## Behavior no flag shows

- **Expected difference: committed work only through GitHub (decision 0002).** Workrex exports the remote worktree tree, index, and untracked files over SSH (`export` and `apply` in `src/remote/homecoming.rs:553-571, 668-675`), fetches internal snapshot refs (`refs/workrex/remote/<ws-id>/{index,worktree}`), and re-applies the snapshot after `provision_copy` (`src/remote/homecoming.rs:703`). Per [decision 0002](../../decisions/0002-github-is-the-only-code-path.md), `lane` transports code only through GitHub (`origin`) via `bringHome`. Uncommitted or untracked files on the host are refused with a list of dirty paths rather than copied over SSH, and there are no temporary index or worktree snapshot refs to apply or forget.
- **Origin branch cleanup (`createdOnOrigin`).** Because `bringHome` may push a branch that did not exist on `origin` before homecoming, `lane.homecoming` records `createdOnOrigin`. Once `land` returns `"landed"`, or when `discardCopy` rolls back a failed or interrupted run, `homecoming.mjs` deletes that branch from `origin` with `dropRemoteBranch` only when `createdOnOrigin` is `true`. Pre-existing branches on `origin` are left intact.
- **Stage record lives on the host in `lane.json`.** Workrex stores `Homecoming` in the laptop's local cache file (`~/.local/state/workrex/remote/<remote>/workspaces/<ws-id>.json`, `src/remote/cache.rs:1-68`). In `lane`, `lane.json` on the host is the source of truth (`plan.md`), so `comeHome` writes `lane.homecoming` through `writeLane(hostIo, ...)`.
- **Stale worktree pruning before branch deletion on discard.** If a user deletes a conflicted local copy directory by hand without pruning git worktrees, `discardCopy` runs `pruneWorktrees` before checking whether `lane.branch` is still checked out or deleting it, so the subsequent `bringHome` does not falsely fail with a checked-out branch error.
- **No pane commands run during hydration.** Neither `hydrateLane` nor `comeHome` opens a multiplexer session or runs pane commands (`src/remote/homecoming.rs:646, 702`).
- **Pre-existing local branch preserved on rollback.** If `lane.branch` already existed locally before `bringHome` (`createdBranch: false`), discarding a failed or interrupted hydration removes only the temporary worktree and keeps the local branch (`src/remote/homecoming.rs:810-841`).
- **Workrex remote node cleanup helpers left out of `homecoming.mjs`.** Workrex's `remove_remote`, `finish_pending`, `finish_pending_except`, `connect_for_cleanup`, `finish_cleanup`, `pending`, `report_removal`, `report_pull`, `keep_branch_in_sync`, `check_copy`, `open_local`, and `forget_fetched` (`src/remote/homecoming.rs:307-334, 409-551, 709-849`) either manage Workrex's SSH node protocol and local snapshot cache or belong to callers (`commands/merge.mjs`, `commands/remote.mjs`, `teardown.mjs`). Verdict: `drop` for node-protocol and SSH-snapshot mechanics; caller commands and `teardown.mjs` own remote removal, local window opening, and printing.
- **Workrex `rebase` in `src/remote/homecoming.rs:338-407`.** Handled by `commands/rebase.mjs` (unit 20), which rebases onto the base as GitHub has it per decision 0002 rather than pushing a local ref over SSH.

## Workrex code

Every item under `src/remote/homecoming.rs` listed for unit 45 maps as follows.

| Workrex item (`src/remote/homecoming.rs`) | `lane` export (`homecoming.mjs`) | Verdict | Notes |
|---|---|---|---|
| `MergeOptions` (`src/remote/homecoming.rs:31-51`) | Replaced by `comeHome` options `{ kind, hooks, land }` | drop | Merge-specific flags (`into`, `ignore_uncommitted`, `rebase`, `squash`, `keep`, `no_verify`, `no_hooks`, `notification`) belong to `commands/merge.mjs`, which supplies them through its `land` callback. `noninteractive` and `progress` serve Workrex's remote RPC requester protocol. |
| `merge` (`src/remote/homecoming.rs:61-241`) | `comeHome(context, lane, { kind: "merge", hooks, land })` | carry | Shares the staged hydration, conflict resume, and post-land `merged` checkpoint. Committed work travels through GitHub per decision 0002; `commands/merge.mjs` supplies `land`, prints messages, and calls `removeLane`. |
| `pull` (`src/remote/homecoming.rs:246-304`) | `comeHome(context, lane, { kind: "pull", hooks, land })` | carry | Shares the staged hydration, refusal checks, and post-land `pulled` checkpoint (written after `land` writes the local `Lane`). Committed work travels through GitHub per decision 0002; `commands/remote.mjs` supplies `land`, opens the local session, prints messages, and calls `removeLane`. |
| `hydrate` (`src/remote/homecoming.rs:576-664`) and `provision_copy` (`src/remote/homecoming.rs:679-704`) | `hydrateLane(context, lane, { hooks })` | carry | Internal in Workrex, exported in `lane` (`audit/lifecycle.md` S7) so callers and `comeHome` share local copy creation, `syncFiles`, and optional `post_create` hooks. |
| `Homecoming` (`src/remote/cache.rs:49-75`) | `Lane["homecoming"]` (`types.mjs`) | carry | Carries `stage` (`"hydrating" \| "conflicted" \| "merged" \| "pulled"`), `head`, `local`, `createdBranch`, and `createdOnOrigin` in `lane.json` on the host. |
