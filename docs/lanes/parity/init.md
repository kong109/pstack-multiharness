# `init` command parity

This reference documents the Workrex `init` command at tag `v0.1.284-rex.2` (`src/config.rs:3648-3672`, `src/cli.rs:735, 978, 991, 1344`) that `plugins/pstack/skills/lane/scripts/lib/commands/init.mjs` replaces. See [the lane tool plan](../plan.md) and [the config audit](../audit/config.md) (`W3`).

## Flags

`init` defines no command-specific flags. `-h` and `--help` are handled by `cli.mjs`.

| Long | Short | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|

## Exit codes

| Code | Condition | Workrex source | Verdict |
|---|---|---|---|
| 0 | Created `.lane.yaml` with the starter template. | `src/config.rs:3656-3668` | carry |
| 1 | `.lane.yaml` already exists at the target path (never overwritten). | `src/config.rs:3652-3655` | carry |
| 1 | Writing `.lane.yaml` fails (for example, unwritable directory). | `src/config.rs:3656` | carry |
| 2 | Unknown flag or unexpected positional argument (`cli.mjs` usage error). | `src/cli.rs:735` | carry |

## Output

- On success, writes to standard output:
  ```text
  ✓ Created .lane.yaml

  This file provides project-specific overrides.
  For global settings, edit <configDir>/config.yaml
  ```
  where `<configDir>` is `context.dirs.config` (`$XDG_CONFIG_HOME/lane` or `~/.config/lane`).
- On failure when `.lane.yaml` already exists, throws `LaneError("error", ".lane.yaml already exists. Remove it first if you want to regenerate it.")`, which `cli.mjs` prints to standard error as `Error: .lane.yaml already exists. Remove it first if you want to regenerate it.` and exits 1.
- `init` has no `--json` flag.

## Effects

- Writes `EXAMPLE_PROJECT_CONFIG` from `config.mjs` to `<targetDir>/.lane.yaml` using exclusive file creation (`wx`), so an existing file, symlink, or directory at `.lane.yaml` is never overwritten.
- Makes no multiplexer calls and modifies no git state.

## Inputs

- Working directory (`context.cwd`) to resolve the repository root via `repoRoot` from `git.mjs` (falling back to `context.cwd` when outside a git repository).
- `context.dirs.config` (`$XDG_CONFIG_HOME/lane`, default `~/.config/lane`) for the global config path hint printed on stdout.
- Reads no existing config files.

## Behavior no flag shows

- **Writes at repository root (deliberate difference from Workrex).** Workrex `Config::init` (`src/config.rs:3650`) writes `.workrex.yaml` directly in the current working directory and does not call `get_repo_root`. Per `plan.md` and `audit/config.md` (`W3`), when run inside a git repository (including from a subdirectory), `lane init` writes `.lane.yaml` at the repository root returned by `repoRoot(context.local, context.cwd)`. When `repoRoot` fails because `context.cwd` is outside any git repository, it falls back to `context.cwd`; other git errors (such as a corrupt `.git/config`) are rethrown without writing a file.
- **Config filename and template.** Deliberate difference from Workrex: Workrex writes `.workrex.yaml` with Workrex's `EXAMPLE_PROJECT_CONFIG`; `lane init` writes `.lane.yaml` with `EXAMPLE_PROJECT_CONFIG` from `config.mjs` (documenting carried `lane` keys only, without dropped dashboard/sidebar/sandbox keys).
- **No interactive setup wizards.** In `src/cli.rs:978, 991, 1078-1093`, Workrex's `Init` arm can prompt interactively for nerdfont and agent status-tracking setup before dispatch. Verdict: `drop` (covered by pstack setup; `lane` does not install Workrex agent status hooks or run interactive wizards on `init`).

## Shared code

Confirmed against `src/config.rs:3648-3672` and `src/cli.rs:735, 1344`:

| Workrex source | Items called | `lane` file | Unit |
|---|---|---|---|
| `src/config.rs` | `Config::init`, `EXAMPLE_PROJECT_CONFIG`, `global_config_path` | `config.mjs` (`EXAMPLE_PROJECT_CONFIG`), `context.mjs` (`context.dirs.config`) | 7, 1 |

`lane init` also calls `repoRoot` from `git.mjs` (unit 8) to implement the `plan.md` / `W3` rule of writing `.lane.yaml` at the repository root; Workrex `Config::init` does not call `get_repo_root`.

`src/cli.rs:1344` dispatches `Commands::Init` directly to `config::Config::init()` (interactive nerdfont and status-tracking wizards at `src/cli.rs:978, 991` are dropped). No shared-code gaps exist in the plan.
