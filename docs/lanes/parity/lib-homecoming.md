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
| 1 | `error` | A local worktree (including a symlink to one) already exists at the target copy path (`<path>/.git` exists). Message: `A local worktree already exists at <path>; move it away to bring '<handle>' home`. | `src/remote/homecoming.rs:584-590` | carry |
| 1 | `error` | `comeHome` with `kind: "merge"` runs on a lane whose `homecoming.stage` is `"pulled"` (or whose local pending-terminal receipt or local `Lane` proves `"pulled"`). Message: `'<handle>' was pulled to <local>; merge that worktree instead`. | `src/remote/homecoming.rs:89-93` | carry |
| 1 | `error` | `comeHome` with `kind: "pull"` runs on a lane whose `homecoming.stage` is `"merged"` (or whose local pending-terminal receipt proves `"merged"`). Message: `'<handle>' is already merged; \`lane merge <handle>\` finishes removing its remote workspace`. | `src/remote/homecoming.rs:254-258` | carry |
| 1 | `error` | `comeHome` with `kind: "pull"` runs on a lane whose `homecoming.stage` is `"conflicted"` and the local copy still exists (`<local>/.git` exists). Message: `'<handle>' has a merge in progress in <local>; finish it with \`lane merge <handle>\``. | `src/remote/homecoming.rs:259-264` | carry |
| 1 | `error` | Refusing a leaf symlink at the target copy path, discarding a stale copy, or resuming a conflicted merge finds a worktree or plain clone whose repository identity does not match `mainRoot`. Message: `Worktree repository identity does not match the expected repository`. | `src/workflow/cleanup.rs`, repository identity guard | carry |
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
3. Checks whether `<copyPath>/.git` already exists (following a symlink at `copyPath`, treating `ENOTDIR` for a regular file and `ELOOP` for a self-referential symlink as absent) and whether `copyPath` itself is a leaf symlink (`lstatKind`) before contacting the host or pushing anything. If `<copyPath>/.git` exists, throws `LaneError("error", ...)` with Workrex's message; if `copyPath` is a dangling, self-referential, or non-worktree leaf symlink, throws `Worktree repository identity does not match the expected repository`. Both leave disk and git refs unchanged.
4. Resolves the host `Io` with `context.ioFor(lane.host, lane.mux)` and calls `bringHome(hostIo, context.local, { hostWorktree: lane.worktree, localRepo: mainRoot, branch: lane.branch, mode: "hydrate", handle: lane.handle, host: lane.host })`. `bringHome` verifies that the host worktree is clean, pushes the branch to `origin`, fetches it locally, and creates or fast-forwards the local branch.
5. Creates a headless local worktree at `copyPath` on `lane.branch` with `worktreeAdd(context.local, mainRoot, { path: copyPath, branch: lane.branch, createBranch: false })`.
6. Provisions the local copy without running any pane command.
   - Resolves `from = config.location?.dir ?? mainRoot`.
   - Resolves `workingDir` to `<copyPath>/<config.location.relDir>` when `config.location?.relDir` is non-empty and that directory exists inside `copyPath`, else `copyPath` (`src/remote/homecoming.rs:686-690`).
   - Runs `syncFiles(context.local, { from, to: workingDir, copy: config.files.copy, symlink: config.files.symlink })`.
   - When `hooks` is `true`, runs `runHooks(context.local, { hooks: config.hooks.post_create, vars: { kind: "post_create", handle: lane.handle, worktreePath: copyPath, projectRoot: mainRoot, configDir: workingDir }, cwd: workingDir, shell: config.hooks.shell, remote: false })`.
7. If worktree creation or provisioning fails, discards the partial copy (after verifying repository identity), deletes the local branch only if `bringHome` created it, deletes the branch on `origin` only if `bringHome` created it and `origin` is still at `head`, and rethrows `LaneError`.
8. Returns `{ worktree: copyPath, created: createdLocal }`.

### `comeHome(context, lane, { kind, hooks, land })`

Runs the staged, resumable homecoming routine shared by `merge` (`kind: "merge"`) and `remote pull` (`kind: "pull"`), matching `merge` and `pull` in `src/remote/homecoming.rs:61-304` and `Homecoming` in `src/remote/cache.rs:49-75`.

1. When `lane.homecoming.stage` is `"hydrating"` or `"conflicted"`, checks for a local pending-terminal receipt under `<git-common-dir>/lane-homecoming/` (and for `"hydrating"`, also checks `readLane(context.local, lane.homecoming.local)` for an already-written local `Lane` matching `handle` and `branch`). If either proves `land` already succeeded before the host record updated:
   - Refuses with Workrex's cross-kind message if `kind` mismatches the landed stage.
   - Otherwise runs lease-guarded origin cleanup when `createdOnOrigin` is `true` and updates the local receipt to `createdOnOrigin: false` on success, writes the terminal stage (`"merged"` or `"pulled"`) with the updated `createdOnOrigin` flag to the host in one write, deletes the local receipt, and returns `{ worktree: local, outcome: "landed" }` (or rethrows if origin cleanup failed after persisting `createdOnOrigin: true` on the host) without discarding the copy or calling `land` again.
2. Otherwise inspects `lane.homecoming` and checks whether the recorded local copy still exists (`<local>/.git` exists) to determine the resume action before contacting the host.

| Recorded `homecoming.stage` | `kind: "merge"` | `kind: "pull"` |
|---|---|---|
| `null` | Start fresh: probe refs, write `"hydrating"`, call `bringHome`, create and provision copy, run `land`. | Start fresh: probe refs, write `"hydrating"`, call `bringHome`, create and provision copy, run `land`. |
| `"hydrating"` (no local receipt or pulled local `Lane`) | Discard earlier copy (after verifying repository identity and unlocking if locked), local branch (if `createdBranch`), and origin branch at `head` (if `createdOnOrigin`), clear `homecoming` to `null`, then start fresh. | Discard earlier copy (after verifying repository identity and unlocking if locked), local branch (if `createdBranch`), and origin branch at `head` (if `createdOnOrigin`), clear `homecoming` to `null`, then start fresh. |
| `"conflicted"` with copy present (no local receipt) | Verify repository identity (`inspectCopyIdentity`) for `lane.homecoming.local`, then resume without re-hydrating or re-running `files` or `post_create`, and call `land(local)`. | Refuse with Workrex's merge-in-progress message. |
| `"conflicted"` with copy absent (no local receipt) | Unlock if locked, prune stale worktree registration, discard local branch (if `createdBranch`) and origin branch at `head` (if `createdOnOrigin`), clear `homecoming` to `null`, then start fresh. | Unlock if locked, prune stale worktree registration, discard local branch (if `createdBranch`) and origin branch at `head` (if `createdOnOrigin`), clear `homecoming` to `null`, then start fresh. |
| `"merged"` | If `createdOnOrigin` is `true`, run lease-guarded origin deletion at `head` (unless a local receipt already records `createdOnOrigin: false`), persist `createdOnOrigin: false` in the local receipt before updating the host, and delete the receipt once the host write succeeds. Return `{ worktree: local, outcome: "landed" }` without calling `land`. | Refuse with Workrex's already-merged message. |
| `"pulled"` | Refuse with Workrex's pulled-worktree message. | If `createdOnOrigin` is `true`, run lease-guarded origin deletion at `head` (unless a local receipt already records `createdOnOrigin: false`), persist `createdOnOrigin: false` in the local receipt before updating the host, and delete the receipt once the host write succeeds. Return `{ worktree: local, outcome: "landed" }` without calling `land`. |

3. When starting fresh, checks `<copyPath>/.git` and leaf-symlink status first, verifies that the remote host worktree is clean (`isClean`), probes host branch `HEAD` (failing fast on probe errors), refuses upfront when `lane.branch` is already checked out in a local worktree, probes local branch existence and `origin` branch existence, and writes `lane.homecoming` (`stage: "hydrating"`, `head`, `local`, `createdBranch`, `createdOnOrigin`) to the host record before `bringHome` mutates refs. If `bringHome` throws a verified pre-push refusal (dirty host, in-progress git op, wrong host branch, or `ls-remote` failure), leaves `origin` untouched and clears `homecoming` back to `null`; otherwise reconciles actual local and `origin` refs (including shallow host divergence and lost push replies) and retains residual flags if cleanup fails. If `bringHome`'s actual `{ head, created, createdLocal }` differs from the probe, updates the `"hydrating"` record before creating the local worktree.
4. Creates and provisions the local copy using the same routine as `hydrateLane`. If worktree creation or provisioning fails, discards the copy, local branch (if `createdBranch`), and origin branch at `head` (if `createdOnOrigin`), updates the host record (`null` when clean, or `"hydrating"` retaining any residual `createdBranch` or `createdOnOrigin` flags if cleanup failed), and rethrows.
5. Calls `await land(copyPath)`.
   - When `land` returns `"conflicted"`, writes `stage: "conflicted"` (keeping `head`, `local`, `createdBranch`, and `createdOnOrigin`) to the host record, keeps the local copy on disk so the user can resolve conflicts there, and returns `{ worktree: copyPath, outcome: "conflicted" }`.
   - When `land` returns `"landed"`, writes a local pending-terminal receipt under `<git-common-dir>/lane-homecoming/`, runs lease-guarded origin deletion at `record.head` when `createdOnOrigin` is `true` and updates the receipt to `createdOnOrigin: false` on success, writes `stage: "merged"` (for `kind: "merge"`) or `stage: "pulled"` (for `kind: "pull"`) with the updated `createdOnOrigin` flag to the host record in one write (after `land` returns so any local `Lane` record created by `pull` already exists on disk, per `audit/lifecycle.md` S6), deletes the local receipt (and its empty directory), and returns `{ worktree: copyPath, outcome: "landed" }` (or rethrows if origin deletion failed after persisting `createdOnOrigin: true` on the host).
   - When `land` throws an error on a fresh run, discards the copy, local branch (if `createdBranch`), and origin branch at `head` (if `createdOnOrigin`), updates host `homecoming` to `null` (or retains `"hydrating"` with residual flags if cleanup failed), and rethrows (`src/remote/homecoming.rs:180-182`).
   - When `land` throws an error on a resumed `"conflicted"` run, leaves the local copy and `"conflicted"` stage intact so the user's conflict resolution edits are preserved (`src/remote/homecoming.rs:180`, `else if node.is_some()`), and rethrows.
6. Leaves teardown of the lane on its host to the caller (`teardown.mjs`).

### What each stop state leaves on disk

| Stop point | Local copy worktree | Local branch | Branch on `origin` | Host `lane.json` `homecoming` |
|---|---|---|---|---|
| Fresh refusal (copy path taken, wrong stage, dirty host, diverged branch) | Untouched | Untouched | Untouched | Untouched (`null` after `bringHome` refusal cleanup) |
| Resumed refusal after discard (`hydrating`, or `conflicted` with absent copy, followed by a `bringHome` refusal such as dirty host) | Prior copy removed | Prior branch deleted only if `createdBranch` | Prior origin branch deleted at `head` only if `createdOnOrigin` | `null` |
| Resumed refusal on foreign repository identity at `homecoming.local` | Foreign worktree or clone untouched | Untouched | Untouched | Untouched |
| Failed during worktree creation or provisioning | Removed | Deleted only if `createdBranch` | Deleted at `head` only if `createdOnOrigin` | `null` (or `stage: "hydrating"` retaining residual flags if a cleanup step failed) |
| Crash during `bringHome` or hydration (before error cleanup) | Partial or absent | May exist | May exist | `stage: "hydrating"` (cleaned up on next rerun) |
| `land` returns `"conflicted"` | Kept at `local` for user resolution | Kept | Kept until landed or discarded | `stage: "conflicted"` |
| `land` throws on fresh run | Removed | Deleted only if `createdBranch` | Deleted at `head` only if `createdOnOrigin` | `null` (or `stage: "hydrating"` retaining residual flags if a cleanup step failed) |
| `land` throws on resumed `"conflicted"` run | Kept at `local` (user edits preserved) | Kept | Kept | `stage: "conflicted"` |
| Host disconnect on terminal `writeLane` after `land` returns `"landed"` | Left as `land` left it (local receipt stored under `<git-common-dir>/lane-homecoming/`) | Left as `land` left it | Already deleted at `head` if `createdOnOrigin` and `origin` was reachable, or left untouched if `origin` moved past `head` (receipt records `createdOnOrigin: false` in both cases); otherwise kept until retry completes | Still `"hydrating"` or `"conflicted"`, or already `"merged"` or `"pulled"` if the reply was lost after the host stored the write (finished on retry without re-running `land`) |
| `land` returns `"landed"` and host write succeeds | Left as `land` left it (merged copy or pulled local lane; local receipt deleted) | Left as `land` left it | Deleted at `head` only if `createdOnOrigin` (kept if `origin` moved past `head`) | `stage: "merged"` or `"pulled"` with `createdOnOrigin: false` once origin cleanup succeeds |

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
- **Lease-guarded origin branch cleanup (`createdOnOrigin`).** Because `bringHome` may push a branch that did not exist on `origin` before homecoming, `lane.homecoming` records `createdOnOrigin`. Once `land` returns `"landed"`, or when `discardCopy` rolls back a failed or interrupted run, `homecoming.mjs` checks `origin` with `git ls-remote` and deletes the branch atomically with `git push origin --force-with-lease=refs/heads/<branch>:<head> :refs/heads/<branch>` only when `createdOnOrigin` is `true` and `origin` still points at `head`. If `origin` moved past `head`, those newer commits are left untouched. Once dropped (or moved), `createdOnOrigin` is cleared to `false` on the host so later retries never delete subsequent pushes. If rollback cannot reach `origin`, `homecoming` retains `stage: "hydrating"` with `createdOnOrigin: true` so a retry drops it once `origin` recovers.
- **Pre-`bringHome` `hydrating` checkpoint.** `comeHome` verifies that the host worktree is clean (`isClean`), probes host `HEAD` (failing fast on transport or ref errors), local branch existence, and `origin` branch existence, and writes `stage: "hydrating"` before `bringHome` mutates refs, so a crash right after `bringHome` still records `createdBranch` and `createdOnOrigin` ownership. Known boundary: if the process crashes after writing `stage: "hydrating"` with `createdOnOrigin: true` and before `bringHome` pushes, and another actor manually pushes the exact same commit SHA to `origin` on that branch before retry, the retry sees `origin` at `head` and treats it as ours; eliminating that sub-window requires ownership inside `git.mjs`'s `bringHome`.
- **Lost-connection terminal recovery.** Workrex stores `Homecoming` in the laptop's local cache file (`~/.local/state/workrex/remote/<remote>/workspaces/<ws-id>.json`, `src/remote/cache.rs:1-68`). In `lane`, `lane.json` on the host is the source of truth (`plan.md`), so `comeHome` writes `lane.homecoming` through `writeLane(hostIo, ...)`. To prevent double landing if the host disconnects right after `land` returns `"landed"`, `comeHome` writes an atomic local pending-terminal receipt under `<git-common-dir>/lane-homecoming/`, updates the receipt to `createdOnOrigin: false` as soon as lease-guarded origin cleanup succeeds, writes the host record once, and deletes the receipt (and its empty directory) once the host write succeeds. On retry, a matching receipt or an already-written local `Lane` at `homecoming.local` (verified for repository identity, non-symlink leaf, and matching `project`) finishes the host checkpoint and any remaining origin cleanup without discarding the copy or invoking `land` twice.
- **Repository identity check, leaf-symlink refusal, tip-guarded branch deletion, and locked worktree cleanup.** Before hydrating onto a leaf symlink, discarding `homecoming.local`, or resuming a `"conflicted"` merge, `homecoming.mjs` verifies copy identity through `inspectCopyIdentity` (resolving relative `gitdir:` targets against `parentCanonCopy` so worktrees created with `worktree.useRelativePaths = true` under a symlinked `worktree_dir` pass): a leaf symlink at `homecoming.local`, a foreign repository's worktree, a plain clone (`.git/` directory), or a `.git` file whose `gitdir:` does not resolve to an admin directory belonging to `mainRoot` and `homecoming.local` is refused with `Worktree repository identity does not match the expected repository` even when a stale `worktreeList` registration exists. During best-effort error rollback, a foreign path is left untouched while local and `origin` branch rollback still finishes without masking the original error. Locked worktrees belonging to `mainRoot` (present or deleted) are unlocked before `worktreeRemove` and `pruneWorktrees`, so stale entries never block restart. Local branch deletion checks that `refs/heads/<branch>` still points at `homecoming.head` before running `branchDelete`, releasing ownership without deleting user commits if the local branch moved and retaining `createdBranch: true` if the local tip probe fails with a non-missing git error; if a later discard step (such as origin deletion) throws after local cleanup succeeded, `discardCopy` persists the updated residual `hydrating` flags (`createdBranch: false, createdOnOrigin: true`) to the host before rethrowing.
- **Symlink-aware copy check.** `copyExists` checks `<path>/.git` directly (treating `ENOTDIR` as absent), matching Workrex's `path.join(".git").exists()`, so a symlink pointing to an existing worktree is refused before contacting the host.
- **Concurrency boundary.** Matching Workrex (`src/remote/homecoming.rs`), `comeHome` does not take a cross-process lock; callers are expected not to run overlapping `merge` or `remote pull` operations on the same remote lane concurrently.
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
