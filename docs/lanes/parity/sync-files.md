# `sync-files` command parity

This reference documents the Workrex `sync-files` command at tag `v0.1.284-rex.2` (`src/command/sync_files.rs`, `src/cli.rs:727-732, 1343`) that `plugins/pstack/skills/lane/scripts/lib/commands/sync-files.mjs` replaces. See [the lane tool plan](../plan.md) and [the config audit](../audit/config.md) (`W3`, `L5`).

## Flags

| Long | Short | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| `--all` | - | - | false | Sync all linked worktrees (excluding the main worktree) instead of only the current worktree. | carry |

`-h` and `--help` are handled by `cli.mjs`.

## Exit codes

| Code | Condition | Workrex source | Verdict |
|---|---|---|---|
| 0 | Files and `CLAUDE.local.md` synced to every target worktree. | `src/command/sync_files.rs:89` | carry |
| 1 | Not inside a git repository (cannot find main worktree or current worktree root). | `src/command/sync_files.rs:7-8, 60-61` | carry |
| 1 | Invoked without `--all` from inside the main worktree. | `src/command/sync_files.rs:63-68` | carry |
| 1 | Invoked with `--all` when no linked worktrees exist besides the main worktree. | `src/command/sync_files.rs:53-55` | carry |
| 1 | Config loading fails (invalid YAML or invalid config value) or any file copy, symlink, path-traversal check, or `CLAUDE.local.md` link fails. | `src/command/sync_files.rs:24-25, 78-81` | carry |
| 2 | Unknown flag or unexpected positional argument (`cli.mjs` usage error). | `src/cli.rs:727-732` | carry |

## Output

- For each synced target, writes one line to standard output:
  ```text
  ✓ Synced files to '<name>'
  ```
  where `<name>` is the final path component (`basename`) of the target directory (or the full target path if it has no basename).
- Errors are thrown as `LaneError("error", ...)` and printed to standard error by `cli.mjs` as `Error: <message>`.
- `sync-files` has no `--json` flag.

## Effects

- Modifies disk only; makes no multiplexer calls.
- For each target worktree directory (or its matching monorepo subdirectory when the project config lives in a subdirectory):
  - When `from` is a monorepo subdirectory (`from !== mainRoot`), runs `symlinkClaudeLocalMd` from `mainRoot` to `target` before `syncFiles`, so root `CLAUDE.local.md` always wins when both `<main>/CLAUDE.local.md` and `<main>/<relDir>/CLAUDE.local.md` exist.
  - Runs `syncFiles` from `files.mjs` with `from` set to the main worktree's equivalent config directory and `to` set to the target directory, applying `config.files.copy` and `config.files.symlink`. If no root `CLAUDE.local.md` existed, `syncFiles` still links `<main>/<relDir>/CLAUDE.local.md` when present and git-ignored.
- Stops on the first target that fails and throws `LaneError` naming the failing target path (`Failed to sync files to <target>: ...` or `Failed to sync CLAUDE.local.md to <target>: ...`).

## Inputs

- Working directory (`context.cwd`) to discover the git repository, the current worktree root, and the relative directory (`relDir`) of the nearest project config (`.lane.yaml` or `.lane.yml`).
- User config (`$XDG_CONFIG_HOME/lane/config.yaml`, default `~/.config/lane/config.yaml`) and the main worktree's project config (`.lane.yaml` or `.lane.yml` at the matching `relDir`), read via `loadConfig` from `config.mjs`.
- Config keys read: `files.copy`, `files.symlink` (including `<global>` splicing performed by `config.mjs`).

## Behavior no flag shows

- **Main worktree is always the config and file source.** Even when invoked from a linked worktree whose checked-out branch has an older `.lane.yaml`, `sync-files` discovers only the config nesting (`relDir`) from `context.cwd`, then loads the effective config from the main worktree at `join(mainRoot, relDir)` with no fallback to `mainRoot` (`src/command/sync_files.rs:10-25`, `src/git/repo.rs:99-107`, `src/config.rs:2572-2579`). When `join(mainRoot, relDir)` does not exist in the main worktree, no project config is loaded and only global config rules apply. Source files always come from the main worktree (`src/command/sync_files.rs:27-37`).
- **Monorepo subdirectory targeting.** When the project config lives in a subdirectory `relDir` (such as `backend`), both single-worktree mode and `--all` target `<worktree>/<relDir>` rather than the worktree root (`src/command/sync_files.rs:47-51, 70-74`).
- **Bare worktree entries skipped in `--all`.** `--all` excludes the main worktree (and any bare repository entry) from `worktreeList` (`src/command/sync_files.rs:43-45`).
- **Empty `files` config still succeeds.** When `files.copy` and `files.symlink` are both empty, `sync-files` still checks `CLAUDE.local.md` and prints `✓ Synced files to '<name>'` for each target.
- **Local only.** `sync-files` operates only on local git worktrees and does not call `reject_remote` in `src/cli.rs:1343`.

## Shared code

Confirmed against `src/command/sync_files.rs` and `src/cli.rs:727-732, 1343`:

| Workrex source | Items called | `lane` file | Unit |
|---|---|---|---|
| `src/config.rs` | `find_project_config`, `Config::load_with_location_from` | `config.mjs` (`findProjectConfig`, `loadConfig`) | 7 |
| `src/git/mod.rs` | `get_main_worktree_root`, `get_repo_root`, `list_worktrees` | `git.mjs` (`mainWorktreeRoot`, `repoRoot`, `worktreeList`) | 8 |
| `src/workflow/file_ops.rs` | `handle_file_operations`, `symlink_claude_local_md` | `files.mjs` (`syncFiles`, `symlinkClaudeLocalMd`) | 41 |

`src/cli.rs:1343` dispatches `Commands::SyncFiles { all }` directly to `command::sync_files::run(all)` with no extra dispatch-time checks. No shared-code gaps exist in the plan.
