# Teardown library parity (`teardown.mjs`, `commands/_teardown.mjs`)

This reference documents the Workrex behaviors at tag `v0.1.284-rex.2` that `plugins/pstack/skills/lane/scripts/lib/teardown.mjs` and `plugins/pstack/skills/lane/scripts/lib/commands/_teardown.mjs` replace. See [the lane tool plan](../plan.md), [the lifecycle audit](../audit/lifecycle.md) (`S1`, `S2`, `S3`, `S8`, `S10`, `W3`, `W4`, `W5`, `L6`), [the config audit](../audit/config.md) (`S12`, `W10`), and [the status audit](../audit/status.md) (`A4`).

## Flags

`teardown.mjs` is a shared library and defines no user-facing CLI flags. `commands/_teardown.mjs` is a hidden internal command (`hidden: true`) started by `removeLane` with `context.self` when the caller sits inside one of the lane's own windows. It replaces Workrex's hidden `_deferred-cleanup` command (`src/cli.rs:271-303`).

| Long | Short | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| `--worktree` | - | `<path>` | required | Worktree directory path to remove. Replaces `_deferred-cleanup --worktree-path`. | carry |
| `--repo` | - | `<path>` | derived | Main repository root on the target host. | carry |
| `--handle` | - | `<name>` | basename of `--worktree` | Lane handle for pointer cleanup and error messages. Replaces `_deferred-cleanup --handle`. | carry |
| `--project` | - | `<name>` | none | Project identifier from `Lane.project` for `removePointer`. | carry |
| `--host` | - | `<name>` | `local` | Host key from `Config.hosts`, or `local`. | carry |
| `--mux` | - | `<mux>` | none | Multiplexer driver id (`rex`, `tuios`, `herdr`, `tmux`) for closing the deferred session and reaching a host. | carry |
| `--mode` | - | `<mode>` | `window` | Lane mode (`window` or `session`). Replaces `_deferred-cleanup --source-mode`. | carry |
| `--session` | - | `<ref>` | none | Opaque driver session reference for the caller's window to close and wait on. Replaces `--source-name`, `--parent-session`, and `--source-id`. | carry |
| `--default-session` | - | `<name>` | none | Unprefixed `layout.defaultSession` to focus before closing a current session in session mode. | carry |
| `--branch` | - | `<name>` | none | Branch name to delete unless `--keep-branch` is set. Replaces `_deferred-cleanup --branch-name`. | carry |
| `--keep-branch` | - | - | `false` | Keep the git branch after removing the worktree. Replaces `_deferred-cleanup --keep-branch`. | carry |
| `--checked` | - | - | `false` | Remove the tree by unlock, rename aside, prune, and recursive delete, and delete the branch with `-D`. Without it, use `worktreeRemove` without `--force` and `branchDelete` with `-d` (or `-D` with `--squash-merged`). Replaces `_deferred-cleanup --force`. | carry |
| `--squash-merged` | - | - | `false` | With unchecked removal, delete the branch with `-D` because its pull request was confirmed squash-merged. | carry |
| `--agent-env` | - | `<json>` | `{}` | JSON map of trust-store directory variables (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GROK_HOME`, `XDG_CONFIG_HOME`, and home variables) filtered from `AgentLaunch.env` for `forgetTrust`. Non-trust variables such as API keys are omitted so secrets never appear on process argv. | carry |
| `--device` | - | `<number>` | none | Expected POSIX device number captured before spawning `_teardown`. Replaces `_deferred-cleanup --device`. | carry |
| `--inode` | - | `<number>` | none | Expected POSIX inode number captured before spawning `_teardown`. Replaces `_deferred-cleanup --inode`. | carry |
| `--admin-dir` | - | `<path>` | none | Expected linked-worktree git admin directory for removing `locked` and verifying identity. Replaces `_deferred-cleanup --admin-dir`. | carry |
| `--common-dir` | - | `<path>` | none | Expected git common directory verified before quarantine. Replaces `_deferred-cleanup --common-dir`. | carry |
| `--delay-ms` | - | `<ms>` | `0` | Delay before closing `--session` so the parent process can flush and exit. `removeLane` passes `150`. | carry |
| `--close-timeout-ms` | - | `<ms>` | `5000` | Maximum wait for `driver.alive(--session)` to become `false`. Matches Workrex's `DEFERRED_TARGET_CLOSE_TIMEOUT` (5 s). | carry |
| `_deferred-cleanup --expected-worktree` | - | `<path>` | - | Redundant with `--worktree` once canonicalized. | drop |
| `_deferred-cleanup --dot-git` | - | `<path>` | - | Covered by `--worktree` and `--admin-dir` verification. | drop |
| `_session-close` | - | - | - | Rex-specific registry-locked deferred session close (`src/cli.rs:305-310`). `lane` uses the uniform `LaneDriver.close` contract inside `_teardown`. | drop |

## Exit codes

Library functions in `teardown.mjs` never exit the process or print error prefixes. Refusals throw `LaneError` from `errors.mjs`, which `cli.mjs` formats to standard error and maps to exit codes. `commands/_teardown.mjs` returns `0` on success, `2` on invalid CLI flags via `parseArgs`, and throws `LaneError("error", ...)` (exit `1`) on runtime failure.

| Code | `LaneError` kind | Condition | Workrex source | Verdict |
|---|---|---|---|---|
| 1 | `error` | Target path is the main worktree (`Refusing to clean up the main worktree at '<path>'`). | `src/workflow/cleanup.rs:477-482` | carry |
| 1 | `error` | Target path is a symlink, a regular file, or a directory that is not a linked worktree of the expected repository. | `src/workflow/cleanup.rs:239-256` | carry |
| 1 | `error` | Worktree directory or repository identity changed before quarantine rename or before quarantined tree deletion. | `src/workflow/cleanup.rs:351-367`, `src/workflow/cleanup_tree.rs:43-47` | carry |
| 1 | `error` | A `pre_remove` hook exits non-zero or fails to start. Teardown stops before trust, worktree, branch, or pointer removal. | `src/workflow/cleanup.rs:58-65, 103-111` | carry |
| 1 | `error` | Remote host is not configured in `Config.hosts` and `forget` is false (`Cannot remove '<handle>'; pass --force to forget it locally`). | `src/remote/lifecycle.rs:771-780` | carry |
| 1 | `error` | Remote host cannot be reached and `forget` is false (`Cannot reach '<host>' to remove '<handle>'; nothing was removed (pass --force to forget it locally)`). Nothing is removed. | `src/remote/lifecycle.rs:784-794` | carry |
| 1 | `error` | Remote `keepBranch` fails inside `bringHome` because the remote worktree is dirty, has an in-progress git operation, is on the wrong branch, or the local branch has diverged or is checked out behind. Nothing is removed. | `src/remote/lifecycle.rs:885-905, 1003-1031` | carry |
| 1 | `error` | Unchecked removal (`checked: false`) fails in `worktreeRemove` (modified files, untracked files, or locked worktree) or `branchDelete` (`-d` on an unmerged branch without `squashMerged`). | New rule for the clean-up pass (`plan.md`, `audit/lifecycle.md` W3) | carry |
| 1 | `error` | Deferred `_teardown` times out waiting for the source session to close (`Timed out waiting for source target '<session>' to close; close it and retry removal`). | `src/workflow/cleanup.rs:954-959` | carry |
| 1 | `error` | Quarantined tree deletion fails with a permanent error or exhausts the 5 s retry budget on `ENOTEMPTY`/`EBUSY`. Error includes the bounded `remaining_entries` snapshot. | `src/workflow/cleanup_retry.rs:83-97`, `src/workflow/cleanup_diagnostics.rs:14-92` | carry |
| 1 | `error` | `closeSession` receives an invalid `which` value (must be `agent`, `current`, or `all`). | `teardown.mjs` boundary check | carry |
| 1 | `error` | `commands/close.mjs` (unit 17) refuses a remote lane (`Remote workspace '<handle>' runs in Rex; ...`) or a headless lane (`Worktree '<handle>' has no workrex-managed multiplexer target`) before calling `closeSession`. | `src/remote/lifecycle.rs:702-709`, `src/command/close.rs:56-61` | carry |

## Output

- `removeLane(context, target, opts)` returns `Promise<void>` and writes nothing to `context.stdout`.
- Exception for unreachable remote `forget`: when `opts.forget` is true and a remote lane's host is unconfigured or unreachable, `removeLane` writes one warning line to `context.stderr` matching `RemovalBatch::remove` (`src/remote/lifecycle.rs:763-767`):
  `lane: forgot remote workspace '<handle>' without contacting '<host>' (<reason>); its worktree and agent may remain there (\`lane remote gc <host>\` removes them)`
- `closeSession(context, lane, { which })` returns `Promise<void>` and writes nothing to `context.stdout` or `context.stderr`.
- `commands/_teardown.mjs` writes nothing on success and exits `0`. Errors propagate to `cli.mjs`, which prints `Error: <message>` to `context.stderr` and exits `1`.
- Neither module defines a `--json` output shape.

## Effects

### Teardown order across callers

Workrex runs `cleanup::cleanup` (for `remove` and `merge`) and `cleanup::cleanup_headless` (for failed `add` rollback in `src/workflow/create.rs:572, 772, 860`) in a single order (`src/workflow/cleanup.rs:380-437, 462-816`). `removeLane(context, target, opts)` implements that same order for `remove`, `merge`, `remote pull`, `worktrees --prune`, `remote gc`, and failed `add`:

1. **Remote reachability and `keepBranch` guard (remote lanes only, before any mutation).**
   - Resolve `context.hostName(host, mux)` and check `driver.available(muxHost)`.
   - If unconfigured or unreachable: when `opts.forget` is true, touch nothing on the host, mark the pointer `forgotten: true` with `forgetPointer(context, lane)`, write the `lane remote gc <host>` warning to `context.stderr`, and return. When `opts.forget` is false, throw `LaneError` with Workrex's message and remove nothing.
   - If `opts.keepBranch` is true, the worktree exists on the host, and `lane.homecoming?.stage` is neither `merged` nor `pulled`: call `bringHome(hostIo, context.local, { hostWorktree, localRepo, branch, mode: "keepBranch", handle, host })`. If `bringHome` created the branch on `origin`, delete it from `origin` with `dropRemoteBranch(context.local, localRepo, branch)`. A refusal here stops teardown before closing sessions or running hooks.
2. **Caller-inside-target check.**
   - Inspect `driver.isCurrent(ref)` across `lane.session` and `lane.extraWindows`.
   - If the caller sits in one of those windows (`currentRef`), follow the deferred path below.
3. **Close sessions (outside-target path).**
   - If `lane` is present, not headless, and has `session` or `extraWindows`, call `closeSession(context, lane, { which: "all" })`.
   - Sessions close before `pre_remove` hooks so a hook subprocess cannot keep a window alive (`src/workflow/cleanup.rs:803`, `audit/lifecycle.md` W5).
4. **Run `pre_remove` hooks.**
   - Run through `runHooks` only when `opts.hooks` is true, the worktree directory still exists on disk, and `config.hooks.pre_remove` is non-empty (`src/workflow/cleanup.rs:103-111`).
   - Working directory is the worktree root. `HookVars` has `kind: "pre_remove"`, `handle`, `worktreePath`, and `projectRoot` (`audit/config.md` S12). `shell` is `config.hooks.shell`. `remote` is `true` for a lane on another host and `false` for `local`.
   - Note on prompt files: Workrex deletes legacy temp-dir `workrex-prompt-<branch>*.md` files right after hooks (`src/workflow/cleanup.rs:74-92, 112`). In `lane`, briefs live under `.lane/` inside the worktree and are deleted with the tree (`plan.md`). Verdict: `drop` (temp-dir prompt cleanup is obsolete).
5. **Validate worktree and identity, then forget folder trust.**
   - Before touching trust stores, verify the target is a valid linked worktree (not the main worktree, a symlink, a file, or an unrelated directory) and matches any captured `expectedIdentity` (`device`, `inode`, `adminDir`, `commonDir`) for both `checked: true` and `checked: false`. Refusals leave trust stores untouched.
   - Call `forgetTrust(io, { worktree, env })`, where `env` carries the trust-store directory variables filtered from `AgentLaunch.env` (merged over local `context.env` for local lanes, or alone for remote lanes so `trust.mjs` resolves the host's own home directory). Clears every worktree-keyed store regardless of agent (`audit/config.md` W10).
6. **Quarantine or remove the worktree.**
   - Before mutating a local worktree, bind local `io` execution to a safe working directory outside the worktree (the repository root or the worktree's parent, matching `chdir_to_main_worktree` in `src/workflow/cleanup.rs:570`), so running from inside the worktree never fails with `ENOENT`.
   - With `checked: true` (`remove`, `merge`, `remote pull`, failed `add`, `remote gc --force`): never call `git worktree remove`. Remove `<admin_dir>/locked` if present, verify linked-worktree and POSIX directory identity (`dev`, `ino`), rename the worktree aside in its parent directory to `.lane_trash_<basename>_<pid>_<nonce>`, and run `pruneWorktrees(io, repo)`. Recursive deletion of the renamed trash directory runs after branch deletion and pointer removal, matching `src/workflow/cleanup.rs:380-437` and `audit/lifecycle.md` `S8` and `W3`.
   - With `checked: false` (`worktrees --prune`, `remote gc` without `--force`): call `worktreeRemove(io, repo, { path: worktree, force: false })` so git refuses modified files, untracked files, or locked trees that the clean-up pass missed. If the tree is already absent on disk, run `pruneWorktrees(io, repo)` to converge.
7. **Delete the branch.**
   - Local lanes: skip when `opts.keepBranch` is true, when `branch` is null, or when `localBranchExists(io, repo, branch)` is false. Otherwise call `branchDelete(io, repo, { branch, force: opts.checked || opts.squashMerged === true })`.
   - Remote lanes: delete the branch on the host clone with `branchDelete(hostIo, repo, { branch, force: opts.checked || opts.squashMerged === true })` when `localBranchExists(hostIo, repo, branch)` is true, including after `keepBranch` succeeded in bringing the branch home (matching `keep_on_node = false` in `src/remote/lifecycle.rs:820-822`) and for `homecoming.stage` `merged` or `pulled`. When `keepBranch` is true and the host worktree was already gone before `bringHome` could run, leave the host branch alone so nothing unbrought is lost.
8. **Remove the pointer.**
   - If `target.lane` is present, call `removePointer(context, lane)` on the controller.
9. **Delete the quarantined trash directory (`checked: true` only).**
   - Recursively delete `.lane_trash_*` without following symlinks, retrying `ENOTEMPTY`/`EBUSY` up to 5 s (`src/workflow/cleanup.rs:433-435`). Because branch deletion and pointer removal already completed in steps 7 and 8, a failure here leaves only the quarantined trash directory behind. If `pruneWorktrees`, `branchDelete`, or `removePointer` throws before step 9, a `finally` cleanup deletes `.lane_trash_*` without masking the primary error so trash is never permanently orphaned.

### Deferred path when running inside the lane's own window

When `driver.isCurrent(ref)` is true for `lane.session` or one of `lane.extraWindows` (`src/workflow/cleanup.rs:658-745, 818-971`):

1. Close every other window of the lane (`ref !== currentRef`) and update `lane.json` so only `currentRef` remains recorded.
2. Run `pre_remove` hooks while the worktree still exists (if `opts.hooks` is true). If a hook fails, stop and do not spawn `_teardown` or close `currentRef`.
3. Capture POSIX directory identity (`dev`, `ino`), `adminDir`, and `commonDir` before spawning.
4. Spawn a detached child running `[...context.self, "_teardown", ...flags]` with `cwd` outside the worktree, `stdio: "ignore"`, and `detached: true`. Wait for the `"spawn"` event, call `child.unref()`, and return.
5. `_teardown` waits `--delay-ms`, focuses `layout.defaultSession` via `driver.find` and `driver.focus` when in `session` mode, calls `driver.close(session)`, polls `driver.alive(session)` every 50 ms until `false` (or throws after `--close-timeout-ms`), and then runs steps 5 through 9 above (`forgetTrust`, worktree removal with identity verification, branch deletion, `removePointer`, and quarantined trash deletion). `--worktree` carries the resolved absolute logical path (not canonical `realpath`) so `forgetTrust` clears both logical symlink-parent and canonical trust entries.

### Session close (`closeSession(context, lane, { which })`)

`closeSession` closes lane windows and keeps the worktree:

| `which` | Windows closed | `lane.json` fields updated | Verdict |
|---|---|---|---|
| `"agent"` | `lane.session` only (matches `close <name>`). | `session: null`, `launch: null`, `epoch: null`; `extraWindows` kept. | carry |
| `"current"` | The window of `lane` where `driver.isCurrent` is true (`lane.session` or one of `lane.extraWindows`), else `lane.session` (matches `close` with no name in `src/command/close.rs:79-170`). | If an entry of `extraWindows` closed: remove only that entry, keeping `session`, `launch`, and `epoch`. Otherwise: `session: null`, `launch: null`, `epoch: null`, keeping `extraWindows`. | carry |
| `"all"` | `lane.session` and every entry of `lane.extraWindows` (for `removeLane`). | `session: null`, `launch: null`, `epoch: null`, `extraWindows: []`. | carry |

Rules enforced by `closeSession`:

- Close all non-current windows first.
- Write the updated `lane.json` before closing the caller's own session so killing the caller's window cannot lose the state update.
- When closing a session where `driver.isCurrent` is true and `lane.mode === "session"` and `config.layout.defaultSession` is set, resolve `driver.find(muxHost, defaultSession)` and call `driver.focus(dest)` before `driver.close(currentRef)`, matching `kill_session_to` (`src/command/close.rs:213`, `src/config.rs:1029-1033`). `defaultSession` is never prefixed with `windowPrefix`.
- Close the caller's own session last.
- `closeSession` operates on any host because `removeLane` uses it for remote lanes. `commands/close.mjs` enforces the remote and headless refusals (`audit/lifecycle.md` W4, `S1`) before calling `closeSession`.

## Inputs

### Config keys

| Key | Source | Effect | Verdict |
|---|---|---|---|
| `hooks.pre_remove` | `src/config.rs:947` | Commands run in the worktree root after closing sessions and before trust and tree removal. | carry |
| `hooks.shell` (`hook_shell`) | `src/config.rs:935` | Shell argv passed to `runHooks`. Absolute paths are dropped on remote hosts by `runHooks`. | carry |
| `layout.defaultSession` (`default_session`) | `src/config.rs:1033, 3630-3635` | Unprefixed session name focused before closing a current session in session mode. | carry |
| `agents` | `src/config.rs:1051` | Passed to `resolveAgent` to compute `AgentLaunch.env` for `forgetTrust`. | carry |
| `hosts` | `plan.md` | Looked up via `context.hostName` and `clonePath` for remote lane reachability and host clone path. | carry |

### Environment variables

- `teardown.mjs` reads no process globals directly. It receives `context.env` and `context.home` from `Context`, resolves agent launch environment variables through `resolveAgent(config.agents, lane.agent, { env: context.env })`, and passes `LANE_HANDLE`, `LANE_WORKTREE_PATH`, and `LANE_PROJECT_ROOT` to `pre_remove` hooks through `runHooks`.

## Behavior no flag shows

- **Convergence on partial or already-completed teardown.** If the session is already dead or closed, the worktree directory is already deleted, the git admin registration is already pruned, the branch is already deleted, or the pointer is already absent, `removeLane` finishes the remaining steps and succeeds.
- **Locked linked worktrees.** With `checked: true`, `removeLane` removes `<admin_dir>/locked` before renaming the tree aside and running `git worktree prune`, matching `src/workflow/cleanup.rs:394-410`. If the tree is already absent on disk but a locked admin entry remains under `<common_dir>/worktrees/`, `removeLane` unlocks that entry before pruning. With `checked: false`, `worktreeRemove` leaves `locked` intact so git refuses locked worktrees.
- **Ignored build artifacts and held directories.** With `checked: true`, renaming the worktree to `.lane_trash_*` before pruning removes trees that hold ignored build output (such as `target/` or `node_modules/`), modified files, or subprocess handles that would make `git worktree remove` fail (`audit/lifecycle.md` W3).
- **Quarantine deletion retry and diagnostics.** Deleting the renamed `.lane_trash_*` directory traverses without following symlinks (unlinking symlinks without descending), enforces a depth cap of 64, continues past individual entry failures so one busy subtree does not block sibling cleanup, ignores `ENOENT`, and retries when all remaining failures are transient (`ENOTEMPTY` or `EBUSY`) with exponential backoff starting at 50 ms, doubling up to 500 ms, until the 5 s timeout (`src/workflow/cleanup_retry.rs:10-127`, `src/workflow/cleanup_tree.rs:17-170`). On permanent failure or retry exhaustion, it appends a bounded metadata-only snapshot (`MAX_ENTRIES = 128`, `MAX_DEPTH = 6`, `MAX_BYTES = 24 KiB`, no file contents, no symlink traversal) matching `src/workflow/cleanup_diagnostics.rs:8-92`.
- **What Workrex retries later.** Workrex has two retry mechanisms:
  1. `cleanup_retry.rs` retries transient `ENOTEMPTY` errors in-process for 5 s and persists a `pending-cleanup/<trash>.json` file in `state_dir()` so orphaned trash identities are not lost. `lane` carries the 5 s in-process retry loop and `remaining_entries` diagnostics, and drops the `state_dir()/pending-cleanup/` file because `plan.md` restricts `context.dirs.state` to `pointers/` and `runs/` only.
  2. `remote/homecoming.rs` (`finish_pending` and `finish_cleanup`) retries removing a remote workspace whose `homecoming.stage` is `merged` or `pulled` on the next remote command. In `lane`, `removeLane` recognizes `homecoming.stage` of `merged` or `pulled` and removes only the remote session, worktree, host branch, and pointer without running `bringHome`.
- **Remote `check_removable` local-ignore filtering.** In Workrex (`src/remote/lifecycle.rs:866-987`), `check_removable` checks remote untracked paths against the controller's own git ignore rules (`git check-ignore --no-index -z --stdin`, including global excludes) so files ignored locally on the controller do not block remote removal. In `lane`, `remove.mjs` (unit 17) owns the pre-removal dirty check before calling `removeLane`, and `bringHome` (unit 8) checks `isClean` on the host before pushing through GitHub (per deliberate difference in `plan.md`: code comes home through GitHub, so uncommitted or untracked work on the host refuses `bringHome`).
- **Failed `add` rollback.** Workrex calls `cleanup::cleanup_headless` with `force: true`, `no_hooks: true`, and `keep_branch: !create_new` when metadata setup, provisioning, or change transfer fails (`src/workflow/create.rs:572, 772, 860`). In `lane`, `add` calls `removeLane(context, target, { hooks: false, keepBranch: !createdBranch, checked: true })`, which runs the same headless path without hooks.
- **Worktree with no `Lane` record.** `target.lane` may be `null` for a local worktree created outside `lane` (`audit/lifecycle.md` S3). `removeLane` skips session close and pointer removal, derives `handle` from the worktree basename, and still runs `pre_remove` hooks (when `opts.hooks` is true), `forgetTrust`, worktree removal, and branch deletion.
- **Broken git admin state on a local worktree.** When a linked worktree directory still exists with a `.git` file pointing under `<common_dir>/worktrees/` whose admin directory was already removed (`src/workflow/cleanup.rs:483-499`), `checked: true` still quarantines and deletes the directory, runs `pruneWorktrees`, deletes the branch if `!keepBranch` and present, and removes the pointer. Non-worktree directories (no `.git` file, or `.git` is a directory) are refused.
- **Missing local worktree repository inference and refusal.** When a local worktree is already absent on disk, `removeLane` and `_teardown` identify its owning repository strictly without guessing an unrelated repo or sibling clone: (1) `context.cwd`'s repository if it lists `worktree` in `worktreeList`; (2) `<sibling>` beside `<sibling>__worktrees/<handle>` only if it lists `worktree` in `worktreeList`; (3) `context.cwd`'s repository when `lane.project` matches `projectOf(cwdRepo)` and `worktree` is not under a different `<otherRepo>__worktrees/` directory (allowing retries under custom `worktree_dir` from inside the owning repo). If no owning repository can be determined while an active local pointer still exists and `!keepBranch && branch`, teardown throws a `LaneError` and keeps the pointer intact so no branch is deleted from the wrong clone and no silent half-cleanup occurs. Passing `keepBranch: true` acts as the escape hatch to drop the dead pointer (noting that if the unlocated repo still exists elsewhere, a prunable git worktree registration may remain there).
- **Navigation on `merge` and `remove`.** Workrex's `navigate_to_target_and_close` switches the view to the target branch window (for `merge`) or main branch window (for `remove`) and falls back to `default_session` in session mode (`src/workflow/cleanup.rs:979-1116`). In `lane`, `merge` and `remove` focus the destination branch window via `driver.find` and `driver.focus` before calling `removeLane` (`plan.md`, `audit/lifecycle.md` S9), while `closeSession` and `_teardown` focus `layout.defaultSession` before closing a current session in session mode.
- **Container sandbox stop.** Workrex stops containers via `sandbox::stop_containers_for_handle` in `workflow/remove.rs:142` and `command/close.rs:193`. Verdict: `drop` (container sandbox is not carried by `lane`).
- **Deferred cleanup log file.** Workrex's `logger::record_deferred_cleanup_failure` appends a single formatted line to `<state_dir>/workrex.log` (`src/logger.rs:70-107`). Verdict: `drop` (`plan.md` restricts `context.dirs.state` to `pointers/` and `runs/` only; `lane` has no background log file).

## Workrex code

Every Workrex item listed for unit 43 maps to an export in `teardown.mjs` or `commands/_teardown.mjs`, or carries an explicit verdict below.

| Workrex source | Item | `lane` home | Verdict | Notes |
|---|---|---|---|---|
| `src/logger.rs` | `record_deferred_cleanup_failure` | - | drop | Writes to `<state_dir>/workrex.log`. `plan.md` restricts `context.dirs.state` to `pointers/` and `runs/` (dropping `workrex.log`). Direct `lane _teardown` invocations emit `LaneError` to `context.stderr` (exit 1); detached children spawned by `removeLane` run with `stdio: "ignore"`. |
| `src/remote/lifecycle.rs` | `RemovalBatch` | `removeLane` (`teardown.mjs`) | carry | `lane` has no persistent SSH batch object; `removeLane` handles per-target remote reachability, unreachable refusal, `forget` tombstones (`forgetPointer`), and `homecoming.stage` (`merged`, `pulled`) cleanup through `context.ioFor` and `context.driverFor`. |
| `src/remote/lifecycle.rs` | `RemoveOptions` | `RemoveOpts` (`types.mjs`, `teardown.mjs`) | carry | Mapped to `{ hooks, keepBranch, checked, squashMerged?, forget? }`; interactive unmerged/dirty prompts belong to `commands/remove.mjs`. |
| `src/remote/lifecycle.rs` | `close` | `closeSession` (`teardown.mjs`), `commands/close.mjs` | carry | `commands/close.mjs` enforces the remote-lane refusal before calling `closeSession`; `removeLane` closes remote sessions through `closeSession`. |
| `src/remote/lifecycle.rs` | `forget_agent_state` | `removePointer` / `forgetPointer` (`lanes.mjs`, called by `removeLane`) | drop | Workrex clears remote rows from its separate `StateStore` so restarts do not resurrect them. `lane` stores session state in `lane.json` (removed with the tree) and local discovery in pointers, so no separate remote agent store exists. |
| `src/workflow/cleanup.rs` | `CleanupOptions` | `RemoveOpts` (`types.mjs`, `teardown.mjs`) | carry | Replaced by `RemoveOpts` (`audit/lifecycle.md` S8). |
| `src/workflow/cleanup.rs` | `DirectoryIdentity` | `captureWorktreeIdentity` / `removeTreeQuarantined` (`teardown.mjs`) | carry | Captures POSIX `{ device, inode }` before quarantine and passes `--device`/`--inode` to `_teardown`. |
| `src/workflow/cleanup.rs` | `cleanup` | `removeLane` (`teardown.mjs`) | carry | Single teardown routine for `remove`, `merge`, `remote pull`, `worktrees --prune`, `remote gc`, and failed `add`. |
| `src/workflow/cleanup.rs` | `cleanup_headless` | `removeLane` (`teardown.mjs`) | carry | Handled directly by `removeLane` when `target.lane` is null, `lane.headless` is true, or no sessions are open. |
| `src/workflow/cleanup.rs` | `get_worktree_mode` | `Lane.mode` (`types.mjs`) | drop | Workrex re-exports git-config mode lookup from `cleanup.rs`; `lane` stores `mode` directly on the `Lane` record (`audit/lifecycle.md` S1). |
| `src/workflow/cleanup.rs` | `metadata_matches` | `metadataMatches` (`teardown.mjs`) | carry | Compares `{ device, inode }` before quarantine rename and before quarantined tree deletion on POSIX. |
| `src/workflow/cleanup.rs` | `navigate_to_target_and_close` | `closeSession`, `removeLane`, `_teardown` (`teardown.mjs`, `commands/_teardown.mjs`) | carry | Adapted to `LaneDriver`: `merge` and `remove` focus the target branch window via `driver.find` + `driver.focus`; `closeSession` and `_teardown` focus `layout.defaultSession` before closing a current session in session mode and defer destructive cleanup to `_teardown` when `isCurrent` is true. |
| `src/workflow/cleanup_diagnostics.rs` | `remaining_entries` | `remainingEntries` (`teardown.mjs`) | carry | Bounded metadata-only post-failure snapshot (`MAX_ENTRIES = 128`, `MAX_DEPTH = 6`, `MAX_BYTES = 24 KiB`), never reading file contents or following symlinks. |
| `src/workflow/cleanup_retry.rs` | `PendingCleanup` | `removeTreeQuarantined` (`teardown.mjs`) | carry | Carries the 5 s exponential-backoff retry loop (50 ms to 500 ms) on `ENOTEMPTY`/`EBUSY` and attaches `remainingEntries` on failure. Drops the `<state_dir>/pending-cleanup/` JSON file per `plan.md` state-directory rules. |
| `src/workflow/cleanup_tree.rs` | `remove` | `removeTreeQuarantined` (`teardown.mjs`) | carry | Non-symlink-following bottom-up recursive tree deletion with root identity verification, depth limit 64, and sibling continuation past individual failures. |
