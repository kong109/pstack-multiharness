# Parity: `rename`

Source of truth for `lane rename` in `plugins/pstack/skills/lane/scripts/lib/commands/rename.mjs`. Derived from Workrex tag `v0.1.284-rex.2` (`src/command/rename.rs`, `src/workflow/rename.rs`, `src/cli.rs`) and `docs/lanes/audit/lifecycle.md` (S1, S2, S3, S4, W1, L4).

## Flags

| Long name | Short name | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| `--branch` | `-b` | none | `false` | Also rename the underlying git branch to match the new handle. | carry |

Positional arguments:

- `<NAMES>...` (required, 1 or 2 arguments): `[OLD_NAME] NEW_NAME`. With 1 argument, renames the current worktree (`context.cwd`).

## Exit codes

| Code | Condition |
|---|---|
| `0` | Worktree (and optionally branch and multiplexer targets) renamed and lane record/pointer updated. |
| `1` | Worktree not found, main worktree refused, new handle equals current handle without `-b`, `-b` on detached HEAD, target path/handle/branch/session collision, remote target or remote new name refused, or git failure. |
| `2` | Zero positional arguments, more than 2 positional arguments, or unknown flag (`UsageError`). |

## Output

Stdout (each line printed only when that part changed):

- `✓ Renamed worktree '<old_handle>' -> '<new_handle>'\n`
- `✓ Renamed branch '<old_branch>' -> '<new_branch>'\n`
- `✓ Renamed <N> <mux> target\n` (or `targets` when `N !== 1`; `<mux>` is `Rex`, `tmux`, `tuios`, or `herdr`)

Stderr (when `context.cwd` was inside the moved worktree):

- `\nNote: your shell's working directory is stale. Run 'cd <new_path>' (or 'cd .') to refresh.\n`

## Effects

- Moves the worktree directory in place (same parent directory, new basename `<new_handle>`) via `worktreeMove` (`git worktree move`).
- With `-b`, renames the git branch to `<new_handle>` via `branchRename` (`git branch -m`). Without `-b`, the branch keeps its name (`lifecycle.md` W1).
- Renames the live primary session to `sessionName(config.layout.windowPrefix, new_handle)` and each live window in `extraWindows` to `<prefixed>-2`, `<prefixed>-3`, ... via `driver.rename`.
- Rewrites `lane.json` inside the moved worktree and replaces the pointer in `context.dirs.state/pointers/` (removing the old pointer when the handle changes). For a worktree that had no `lane.json`, writes a new `Lane` record and pointer.

## Inputs

- Config keys via `context.config({ cwd: mainRoot })`: `layout.windowPrefix`, `layout.mode`, `main_branch`.
- Context: `context.cwd`, `context.dirs.state`, `context.now()`, `context.local`, `context.driverFor`.

## Behavior no flag shows

1. **In-place directory rename (`lifecycle.md` W1).** The new path is `<parent(old_path)>/<new_handle>`, not recomputed from `worktreePath`.
2. **Handle derivation bypasses prefix.** `new_handle` is `deriveHandle(oldBranch, { name: newName })`, which slugifies and validates `newName` while bypassing `worktree_prefix` and `worktree_naming`, matching `add --name`.
3. **Refusals before mutation.** All checks run before any git or driver write:
   - Empty source name (`""` in 2-arg form): `Worktree '' not found. Use 'lane list' to see available worktrees.`
   - Main worktree: `Cannot rename the main worktree`.
   - Same handle without `-b` (or with `-b` when the live checked-out branch already matches): `Nothing to rename: new name '<new_handle>' matches current handle`.
   - Detached HEAD with `-b`: `Cannot rename the branch of a detached HEAD worktree. Omit --branch to rename only the worktree and session.`
   - Remote source target or remote `<NEW_NAME>` (`lifecycle.md` L4): `requireLocal` / `requireLocalRef` (including offline remote pointers).
   - Handle or branch already claimed across local or remote hosts: `assertFree` (passing `branch` only when `-b` changes the branch).
   - Existing filesystem path at `new_path`, existing untracked worktree with handle or branch `new_handle`, invalid branch ref format / existing or D/F-conflicting local git branch / existing tag `new_handle` (with `-b`), or existing multiplexer target for primary or numbered extra windows (`<newFull>`, `<newFull>-2`, ...). If `branchRename` still fails after `worktreeMove`, the worktree move is rolled back best-effort.
4. **Works on untracked worktrees (`lifecycle.md` S3).** Uses `findTarget`, so a worktree with no `lane.json` can be renamed and receives a `Lane` record and pointer afterward.
5. **Plain error exit code.** Catches `LaneError` of kind `notFound` or `ambiguous` from `findTarget` and rethrows `LaneError("error", ...)` so `rename` exits `1`.
6. **Agent state migration.** Workrex migrates separate agent state files and container markers (`StateStore::migrate_worktree_paths`, `migrate_container_handle`). In `lane`, `lane.json` lives inside the worktree's gitdir and moves with `git worktree move`, so updating `lane.json` and its pointer covers state persistence; container markers are dropped with the sandbox.

## Shared code

Confirmed against `src/command/rename.rs`, `src/workflow/rename.rs`, and `src/cli.rs`:

| Workrex file | Items used | `lane` home |
|---|---|---|
| `src/workflow/context.rs` | `WorkflowContext` | `context.mjs` (unit 1) |
| `src/workflow/mod.rs`, `src/workflow/types.rs` | `RenameResult` | `types.mjs` (unit 1) |
| `src/config.rs` | `Config` | `config.mjs` (unit 7) |
| `src/git/mod.rs` | `find_worktree`, `move_worktree`, `rename_branch`, `branch_exists` | `git.mjs` (unit 8) |
| `src/command/mod.rs`, `src/naming.rs`, `src/state/store.rs`, `src/util.rs`, `src/cli.rs` (`reject_remote`) | `resolve_name`, `derive_handle`, `findTarget`, `assertFree`, `requireLocal`, `requireLocalRef`, `writeLane`, `writePointer`, `removePointer`, `sessionName` | `lanes.mjs` (unit 8) |
| `src/multiplexer/mod.rs`, `src/multiplexer/util.rs` | `rename`, `alive`, `find`, `available` | drivers via `LaneDriver` |
| `src/workflow/rename.rs` | `rename` workflow | `commands/rename.mjs` (command-local) |
