# Hooks and file sync library parity (`hooks.mjs`, `files.mjs`)

This reference documents the Workrex behaviors at tag `v0.1.284-rex.2` that `plugins/pstack/skills/lane/scripts/lib/hooks.mjs` and `plugins/pstack/skills/lane/scripts/lib/files.mjs` replace. See [the lane tool plan](../plan.md) and [the config audit](../audit/config.md) (`S7`, `S12`, `S13`, `W1`, `W9`, `L5`).

## Flags

These modules are shared libraries and define no CLI flags of their own. Command units parse flags and pass normalized values to `runHooks`, `syncFiles`, `sendFiles`, `resolveFileOperations`, and `symlinkClaudeLocalMd`.

| Long | Short | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| None | - | - | - | Library unit only. Callers handle `--no-hooks`, `--no-file-ops`, `--run-hooks`, `--force-files`, `--no-verify`, and `sync-files --all`. | carry |

## Exit codes

Library functions refuse by throwing `LaneError` from `errors.mjs`. They do not print to standard output or standard error and do not exit the process. `cli.mjs` maps `LaneError` kinds to exit codes.

| Code | `LaneError` kind | Condition | Workrex source | Verdict |
|---|---|---|---|---|
| 1 | `error` | A lifecycle hook exits with any non-zero status. `lane` does not pass through the hook's own exit code. The error message names the exit code, the shell executable, and the hook text. | `src/cmd.rs:202-209`, `src/workflow/setup.rs:101`, `src/workflow/merge.rs:259`, `src/workflow/cleanup.rs:65` | carry |
| 1 | `error` | The configured `hook_shell` is empty, has a blank executable, or fails to spawn. | `src/cmd.rs:166-171, 195-200`, `src/config.rs:2697-2706` | carry |
| 1 | `error` | A file pattern is invalid, contains `..`, or lexically resolves outside `from`. (Deliberate difference: `lane` also rejects absolute patterns pointing inside `from`, whereas Workrex `Path::join` accepts them.) | `src/workflow/file_ops.rs:223-249` | carry |
| 1 | `error` | A remote write or seed lookup traverses an intermediate symlink that escapes `to` or `seedDir`. (Deliberate difference: `syncFiles` also applies this destination ancestor check locally, whereas Workrex checks ancestors only in remote provisioning.) | `src/remote/node/provision.rs:501-520, 568-581, 614-627` | carry |
| 1 | `error` | A top-level file copy targets an existing directory (`Is a directory`, leaves directory intact), a top-level directory copy targets an existing file (`File exists`, leaves file intact), a re-copy targets a read-only (`0444`) file (`EACCES`), or another copy, symlink, seed, or `hostIo.put` operation fails. | `src/workflow/file_ops.rs:85-178, 255`, `src/remote/node/provision.rs:526-612` | carry |

## Output

Neither `hooks.mjs` nor `files.mjs` writes to standard output or standard error.

- Workrex's `shell_command_with_env_mode` supports `Inherit`, `Silent`, and `RedirectToStderr` (`src/cmd.rs:124-189`), and `collect_files` prints a skip notice to standard error when a `remote_files` entry exceeds the transfer cap (`src/remote/lifecycle.rs:521-530`).
- In `lane`, `runHooks` runs hooks through `io.exec`, which captures `{ code, stdout, stderr }`, and throws `LaneError("error", ...)` on failure including both trimmed `stderr` and trimmed `stdout` when non-empty. Verdict: `carry` (error behavior; output capture follows the `Io` contract in `plan.md`).
- In `lane`, `sendFiles` skips entries that exceed the remaining transfer budget without printing directly and invokes an optional `onSkip` callback if the caller wants to report skipped entries. Verdict: `carry`.
- Neither module defines a `--json` output shape.

## Effects

### `runHooks(io, { hooks, vars, cwd, shell, remote })`

- Runs each hook string in `hooks` sequentially, in array order, with `cwd` as the working directory and the hook environment variables merged into `env`. Verdict: `carry`.
- Stops on the first failing hook and does not execute later hooks in the list. Verdict: `carry`.
- Does nothing and makes no `io.exec` calls when `hooks` is empty. Verdict: `carry`.
- Never splices any variable value into the hook command string. All values reach the hook through `env`. Verdict: `carry`.

### `syncFiles(io, { from, to, copy, symlink })`

- Operates on one machine through `io`. Patterns in `copy` and `symlink` are globs resolved relative to `from` (the config directory). Verdict: `carry` (`src/workflow/file_ops.rs:57-189`, `src/workflow/setup.rs:41`).
- Runs `copy` patterns first, then `symlink` patterns, then auto-links `CLAUDE.local.md`. Verdict: `carry` (`src/workflow/setup.rs:43-46`).
- For each matched `copy` entry:
  - A regular file (or top-level symlink pointing to a regular file) creates parent directories at `to`, overwrites an existing writable file, copies bytes, and preserves file permissions. If the destination is an existing directory, `syncFiles` throws `LaneError("error", ...)` and leaves the directory untouched. Overwriting a read-only (`0444`) destination file fails with `EACCES`, matching Workrex. Verdict: `carry` (`src/workflow/file_ops.rs:93-103`). Deliberate difference: if the destination is an existing symlink, `lane` unlinks the symlink before copying instead of writing through it, so switching from `files.symlink` to `files.copy` never overwrites the source in `from`.
  - A directory (or top-level symlink pointing to a directory) copies recursively into `to`, merging into an existing destination directory while keeping unrelated files that already exist there. If the top-level destination is an existing non-directory file, `syncFiles` throws `LaneError("error", ...)` (`File exists`) and leaves the file intact. Inside a merged directory, conflicting child types are replaced. Verdict: `carry` (`src/workflow/file_ops.rs:85-92, 254-283`). Deliberate difference: if the top-level destination is an existing symlink, `lane` unlinks the symlink before copying the directory instead of following it, so every copy write stays inside `to` and switching a directory from `files.symlink` to `files.copy` produces an independent copy.
  - Inside a copied directory, symlinks are preserved as symlinks rather than followed, preventing symlink loops. Special files such as sockets and FIFOs are skipped. Verdict: `carry` (`src/workflow/file_ops.rs:273-280`).
- For each matched `symlink` entry:
  - Creates parent directories at `to`.
  - Replaces any existing file, symlink (including broken symlinks, inspected via `lstat`), or directory at the destination with a relative symlink pointing from `dirname(dest)` to the matched source path under `from`. Verdict: `carry` (`src/workflow/file_ops.rs:110-178`).
- Auto-links `CLAUDE.local.md`:
  - Checks whether `CLAUDE.local.md` exists in `from` and is ignored by git (`git check-ignore -q CLAUDE.local.md` in `from`).
  - If both hold and no entry exists at `to/CLAUDE.local.md` (checked via `lstat`), creates a relative symlink from `to` to `from/CLAUDE.local.md`. If any file, symlink, or directory already exists at `to/CLAUDE.local.md`, leaves it untouched. Verdict: `carry` (`src/workflow/file_ops.rs:192-221`).
- Converges on rerun. Running `syncFiles` a second time with unchanged inputs produces the same files and links and leaves existing matching symlinks intact. Verdict: `carry`.

### `sendFiles(local, hostIo, { from, to, seedDir, copy, symlink })`

- Applies `remote_files` from this machine (`local`) to another host (`hostIo`). Project `files` does not apply to lanes on another host. Verdict: `carry` (`src/remote/portable.rs:75-83`, `src/remote/lifecycle.rs:194-200`).
- Resolves `copy` and `symlink` globs relative to `from` on `local` with the same path-traversal checks as `syncFiles`. Verdict: `carry` (`src/remote/lifecycle.rs:480-489`).
- Queries `seedDir` on `hostIo` to find which matched `symlink` relative paths already exist there (inspected via `lstat`, without following leaf symlinks, and refusing intermediate symlinks that escape `seedDir`). Existing seeds are kept along with everything beneath them (first-copy-wins) and consume zero bytes of the transfer budget. Verdict: `carry` (`src/remote/node/provision.rs:499-566`, `src/remote/lifecycle.rs:509-515`).
- Enforces Workrex's combined transfer cap of 64 MiB (`TRANSFER_LIMIT = 64 * 1024 * 1024`, `src/remote/transfer.rs:16`) across all `copy` entries and all missing `symlink` seeds for one lane. When an entry's uncompressed tree size exceeds the remaining budget, `sendFiles` skips that entry and continues checking later entries against the remaining budget. Verdict: `carry` (`src/remote/lifecycle.rs:504-538`).
- Transfers every copied regular file into `to` on `hostIo` through `hostIo.put(localPath, hostPath)`. Creates directories and internal symlinks on `hostIo` through `hostIo.exec`, refusing destination ancestors that escape `to`. Verdict: `carry` (`src/remote/node/provision.rs:568-612`).
- Stages missing symlink seeds inside a temporary staging directory under `seedDir`, transfers each regular file through `hostIo.put`, renames each top-level seed entry atomically into `seedDir` if still absent, and removes the staging directory. Verdict: `carry` (`src/remote/node/provision.rs:526-566`).
- Links each selected symlink entry (cached or newly seeded) from `seedDir` into `to` as a relative symlink, replacing any existing entry at the destination. Verdict: `carry` (`src/remote/node/provision.rs:444-453`).
- Appends transferred paths that are git-ignored in `from` to the target worktree's `info/exclude` on `hostIo` when `from` and `to` are git repositories and the paths are not already ignored there, without adding duplicate lines on rerun. Verdict: `carry` (`src/remote/lifecycle.rs:539-543`, `src/remote/node/provision.rs:455-497`).
- Does not auto-link `CLAUDE.local.md`, matching Workrex's remote provisioning. Verdict: `carry` (`src/remote/node/provision.rs:439-453`).
- Converges on rerun. Existing seeds are reused without re-transferring, copies overwrite idempotently, symlinks match, and `info/exclude` does not duplicate entries. Verdict: `carry`.

## Inputs

Neither module reads config files or process globals directly. Callers pass an `Io` and normalized arguments.

### Hook kinds, trigger points, working directories, and environment variables

Every `WORKREX_<NAME>` hook variable from Workrex is renamed to `LANE_<NAME>` with the same value. `runHooks` maps `HookVars` fields to `LANE_*` in one place.

| Hook kind | When Workrex runs it | `cwd` | Workrex variables | `lane` variables (`HookVars` field) | Verdict |
|---|---|---|---|---|---|
| `post_create` | After file sync, before opening the session (`src/workflow/setup.rs:68-104`, `src/remote/node/provision.rs:252-254`) | Effective working directory (config dir inside worktree, else worktree root) | `WORKREX_HANDLE`, `WORKREX_WORKTREE_PATH`, `WORKREX_PROJECT_ROOT`, `WORKREX_CONFIG_DIR` | `LANE_HANDLE` (`handle`), `LANE_WORKTREE_PATH` (`worktreePath`), `LANE_PROJECT_ROOT` (`projectRoot`), `LANE_CONFIG_DIR` (`configDir`) | carry |
| `pre_merge` | After target worktree checks and target branch switch, before merge/rebase/squash (`src/workflow/merge.rs:226-261`) | Worktree root | `WORKREX_HANDLE`, `WORKREX_BRANCH_NAME`, `WORKREX_TARGET_BRANCH`, `WORKREX_WORKTREE_PATH`, `WORKREX_PROJECT_ROOT` | `LANE_HANDLE` (`handle`), `LANE_BRANCH_NAME` (`branchName`), `LANE_TARGET_BRANCH` (`targetBranch`), `LANE_WORKTREE_PATH` (`worktreePath`), `LANE_PROJECT_ROOT` (`projectRoot`) | carry |
| `pre_remove` | During cleanup when the worktree exists, after closing sessions and before deleting the worktree (`src/workflow/cleanup.rs:27-69, 103-111`, `src/remote/node/remove.rs:48-58`) | Worktree root | `WORKREX_HANDLE`, `WORKREX_WORKTREE_PATH`, `WORKREX_PROJECT_ROOT` | `LANE_HANDLE` (`handle`), `LANE_WORKTREE_PATH` (`worktreePath`), `LANE_PROJECT_ROOT` (`projectRoot`) | carry |

Notes on hook variables:

- `LANE_CONFIG_DIR` is the canonicalized effective working directory inside the worktree, not the source directory that holds the project config file (`src/workflow/setup.rs:79-81`, `audit/config.md` S12).
- Workrex pushed `WORKREX_HANDLE` twice in its env arrays (`setup.rs:86-87`, `merge.rs:244,249`, `cleanup.rs:50-51`, `remote/node/mod.rs:461-462`). `lane` sets `LANE_HANDLE` once.
- Workrex canonicalizes `worktreePath`, `projectRoot`, and `configDir`, falling back to the uncanonicalized path if canonicalization fails. For local hooks (`remote: false`), `runHooks` canonicalizes existing paths with `realpath` fallback. For remote hooks (`remote: true`), callers pass canonical host paths.

### Config keys consumed through arguments

| Key | Source | Passed to | Verdict |
|---|---|---|---|
| `hook_shell` (`Hooks.shell`) | `src/config.rs:935, 2697-2706, 3095-3099` | `runHooks(..., { shell })` | carry |
| `post_create` (`Hooks.post_create`) | `src/config.rs:939` | `runHooks(..., { hooks, vars: { kind: "post_create", ... } })` | carry |
| `pre_merge` (`Hooks.pre_merge`) | `src/config.rs:943` | `runHooks(..., { hooks, vars: { kind: "pre_merge", ... } })` | carry |
| `pre_remove` (`Hooks.pre_remove`) | `src/config.rs:947` | `runHooks(..., { hooks, vars: { kind: "pre_remove", ... } })` | carry |
| `files.copy`, `files.symlink` | `src/config.rs:145-153, 976` | `syncFiles(..., { copy, symlink })` | carry |
| `remote_files.copy`, `remote_files.symlink` | `src/config.rs:145-153, 980` | `sendFiles(..., { copy, symlink })` | carry |

## Behavior no flag shows

- **Default hook shell is `["bash", "-c"]` on POSIX.** When `shell` is `null` and `io.os !== "windows"`, `runHooks` invokes `["bash", "-c", text]`, matching `src/cmd.rs:164` (`audit/config.md` W1). Hooks that use bash syntax such as `[[` or arrays work under the default shell.
- **Windows default hook shell.** Deliberate difference from Workrex (`plan.md`, `audit/config.md` W1): Workrex has no Windows build. When `io.os === "windows"` and no effective `shell` is set, `runHooks` invokes `io.shellArgv(text)` instead of `["bash", "-c", text]`. When a non-dropped `shell` is configured on Windows, `runHooks` invokes `[...shell, text]`.
- **Custom `hook_shell` argv layout.** When `shell` is set (and not dropped by `remote`), `runHooks` invokes `[...shell, text]`. Every configured shell argument precedes the hook command text, which is passed as a single final argument (`src/cmd.rs:173-174`).
- **Absolute `hook_shell` dropped on another host.** When `remote` is `true` and `shell[0]` is an absolute path (POSIX `/...` or Windows drive or UNC path), `runHooks` ignores `shell` and falls back to the host default (`io.shellArgv(text)` on Windows, `["bash", "-c", text]` on macOS and Linux). A relative program name such as `["zsh", "-c"]` is kept on remote hosts (`src/remote/portable.rs:100-105`, `audit/config.md` S7).
- **Remote login environment.** Workrex's remote node binary runs `$SHELL -l -c 'env -0'` to synthesize a login environment for remote hooks (`src/remote/node/mod.rs:458-524`). Verdict: `drop` (serves Workrex's remote node binary; `lane` runs no binary on the host and relies on `driver.exec` for the host's execution environment).
- **Remote file recipe and gzip framing.** Workrex packs `remote_files` into a gzipped stream (`src/remote/transfer.rs`) with an 8 MiB metadata cap and persists a `FileRecipe` on the node for spawned child workspaces (`src/remote/node/provision.rs:259-300`). Verdict: `drop` (serves Workrex's remote node binary and custom SSH wire protocol; `lane` transfers files through `hostIo.put` while keeping the 64 MiB `TRANSFER_LIMIT`).
- **Remote symlink refusal on agent-spawned worktrees.** Workrex's `refuse_symlinks` (`src/remote/node/provision.rs:306-346`) guards spawned remote workspaces against symlinks committed by an agent. `lane` enforces ancestor containment on every copy, seed, and symlink write inside `to` and `seedDir`. Verdict: `carry` (confinement rule kept without Workrex's node-spawn concept).
- **Glob matching semantics.** Patterns match relative to `from` using `*`, `?`, `[...]` / `[!...]` (negation uses `!` only, treating `^` as a literal character), `**` (matches subdirectories strictly under the preceding path, never the preceding directory itself: `sub/**` matches directories under `sub`, `sub/**/*` matches files and directories under `sub`, and bare `**` matches all subdirectories under `from`), and trailing `/` to require a directory, matching Rust `glob` 0.3. Leading dots match wildcards, filenames and directory patterns containing colons (including one-letter colon directories such as `a:/notes.txt`) are accepted on POSIX hosts while Windows drive-letter paths stay rejected on Windows and backslash drive paths stay rejected everywhere, the walk follows symlinked directories with cycle detection without rejecting out-of-tree links, non-matching patterns produce zero operations rather than errors, and matches are processed in deterministic sorted order. Verdict: `carry` (`src/workflow/file_ops.rs:21-54, 223-249`).
- **Top-level vs nested symlink handling on copy.** Matching Workrex (`src/workflow/file_ops.rs:85, 260, 273`, `src/remote/lifecycle.rs:567-579`), a top-level matched symlink is followed to decide whether to copy a file or a directory tree, while symlinks inside a copied directory are preserved as symlinks. Verdict: `carry`.
- **Large remote trees.** `sendFiles` has no entry-count cap. Worker payloads above 4 KiB transfer through a temporary file via `io.put` and are cleaned up on both success and failure, so trees with thousands of small files within the 64 MiB byte cap do not hit OS command-line limits or leak temp files. Verdict: `carry`.
- **Self-sync guard.** Deliberate difference: if a matched entry's source and destination resolve to the same canonical directory entry on the same machine (including through a symlink, case-variant path, or firmlink alias), both `syncFiles` and `sendFiles` skip the entry without copying, seeding, or symlinking over it, keeping both regular files and source symlinks intact. Verdict: `carry` (deliberate safety guard shared by `syncFiles` and `sendFiles`).

## Workrex code

Every Workrex item under `src/workflow/file_ops.rs` called by carried-over commands maps to an export in `files.mjs`.

| Workrex item (`src/workflow/file_ops.rs`) | `lane` export (`files.mjs`) | Verdict | Notes |
|---|---|---|---|
| `FileOperationKind` | `FILE_OPERATION_KIND` (`"copy" \| "symlink"`) | carry | Frozen map `{ Copy: "copy", Symlink: "symlink" }` matching the string union used in `resolveFileOperations`. |
| `handle_file_operations` | `syncFiles` | carry | Copies and symlinks configured `files.copy` and `files.symlink` patterns on one machine, and also invokes `CLAUDE.local.md` auto-linking. |
| `resolve_file_operations` | `resolveFileOperations` | carry | Resolves validated `{ source, destination, kind }` entries without mutating disk, for dry-run previews (`add --dry-run`) and `sendFiles`. |
| `symlink_claude_local_md` | `symlinkClaudeLocalMd` | carry | Auto-links git-ignored `CLAUDE.local.md` when absent at destination. Called inside `syncFiles` and exported for callers (such as `sync-files`) that link from the repository root. |
