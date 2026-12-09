# Parity: `completions` and `_complete`

Source baseline is Workrex at tag `v0.1.284-rex.2` (`src/cli.rs`, `src/scripts/completions/zsh_dynamic.zsh`, `src/scripts/completions/bash_dynamic.bash`, `src/scripts/completions/fish_dynamic.fish`, `src/git/branch.rs`, `src/git/worktree.rs`, and `src/bin_name.rs`).

`lane completions <shell>` generates shell completion scripts from the command tables that `lib/cli.mjs` loads. `lane _complete <kind>` is the single hidden completion helper command that replaces Workrex's four hidden `_complete-*` commands.

## 1. Flags

Workrex defines `completions <SHELL>` in `src/cli.rs:873-878` with no command-specific flags beyond `--help`.

| Long name | Short name | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| `--help` | `-h` | none | `false` | Print command help and exit `0`. | `carry` |

Positional arguments:

- `<shell>` (required): target shell. Accepted values match `clap_complete::Shell`: `bash`, `elvish`, `fish`, `powershell`, and `zsh`.

Hidden helper command `lane _complete <kind>`:

- No command-specific flags beyond `-h`/`--help`.
- `<kind>` (required): completion candidate kind. Accepted values are `handles` and `branches`.

## 2. Exit codes

| Code | Condition | Verdict |
|---|---|---|
| `0` | `lane completions <shell>` succeeds and writes the completion script to stdout. | `carry` |
| `0` | `lane completions -h` or `lane completions --help` prints help to stdout. | `carry` |
| `0` | `lane _complete handles` or `lane _complete branches` succeeds, including when no candidates exist or `cwd` is outside a git repository. | `carry` |
| `2` | Missing `<shell>`, unsupported `<shell>` value, unexpected extra argument, or unknown flag on `completions` (thrown as `UsageError` in `lib/cli.mjs`). | `carry` |
| `2` | Missing `<kind>`, unsupported `<kind>`, unexpected extra argument, or unknown flag on `_complete` (thrown as `UsageError` in `lib/cli.mjs`). | `carry` |

## 3. Output

`lane completions <shell>` writes a complete shell completion script for `lane` to stdout and nothing to stderr. There is no `--json` flag.

- Every visible command returned by `loadCommands` in `lib/cli.mjs` is included with its aliases, summary, flags, and visible subcommands.
- Commands and subcommands with `hidden: true` (including `_complete`, `_exec`, and `_teardown`) are excluded.
- Global options (`-h`, `--help`, `-V`, `--version`) and per-command `-h`/`--help` options are included.
- `bash`: defines `_lane`, registers `complete -F _lane -o bashdefault -o default lane`, completes top-level commands, aliases, subcommands, flags, static positional values (`completions`), and calls `lane _complete handles` and `lane _complete branches` for dynamic arguments.
- `zsh`: starts with `#compdef lane`, supports both `fpath` autoloading and `eval "$(lane completions zsh)"` via `$funcstack[1]` detection, defines `_lane` and per-command `_arguments` completers, and calls `lane _complete handles` and `lane _complete branches` for dynamic arguments.
- `fish`: defines `__lane_handles` and `__lane_branches` helpers plus `complete -c lane` rules for every visible command, alias, subcommand, flag, static positional value, and dynamic argument.
- `powershell`: registers a native argument completer with `Register-ArgumentCompleter -Native -CommandName 'lane'` covering every visible command, alias, subcommand, flag, static positional value, and dynamic `lane _complete` lookup.
- `elvish`: assigns `edit:completion:arg-completer[lane]` with candidate maps for every visible command, alias, subcommand, flag, static positional value, and dynamic `lane _complete` lookup.

`lane _complete <kind>` writes one candidate value per line to stdout (ending with a newline when at least one candidate exists, and empty stdout when none exist) and nothing to stderr.

## 4. Effects

Neither `lane completions` nor `lane _complete` writes to disk, mutates git state, contacts a multiplexer, or contacts another host. Both are strictly read-only on the local machine.

## 5. Inputs

- `lane completions <shell>`: reads the command modules in `plugins/pstack/skills/lane/scripts/lib/commands/` through `loadCommands` in `lib/cli.mjs`. Reads no environment variables and no config files.
- `lane _complete handles`: calls `knownHandles(context)` from `lib/lanes.mjs`, which reads local git worktree lane records under `context.cwd` (when inside a git repository) and non-forgotten local pointers under `context.dirs.state/pointers/`. Never calls `context.ioFor`.
- `lane _complete branches`: checks `probeGitDir(context.local, context.cwd)` and calls `branchList(context.local, context.cwd)` from `lib/git.mjs` to list local git branches under `refs/heads`. Never calls `context.ioFor`.

## 6. Behavior no flag shows

- **Generated from live command tables.** Unlike Workrex, which combines `clap_complete` output with hand-written dynamic shell files (`src/scripts/completions/{zsh,bash,fish}_dynamic.*`), `lane completions` generates both static and dynamic sections directly from the `Command` objects that `lib/cli.mjs` loads. Value-taking flags are derived from each command's `flags` definitions (`flag.value`) rather than maintained in a separate hand-written list.
- **Hidden commands stay out.** Any command or subcommand with `hidden: true` is omitted from all five shells.
- **Single hidden helper replaces four Workrex helpers.** Workrex registers four hidden commands in `src/cli.rs:880-896`: `_complete-branches` (`WorktreeBranchParser`), `_complete-handles` (`WorktreeHandleParser`), `_complete-git-branches` (`GitBranchParser`), and `_complete-agent-targets` (`AgentTargetParser`). `lane` consolidates dynamic completion into one hidden command, `lane _complete <kind>`, with two kinds:
  - `handles` returns sorted unique lane handles from `knownHandles(context)` (local repository lane records plus non-forgotten pointers across projects, never contacting remote hosts). This covers lifecycle commands (`open`, `remove`/`rm`, `rename`, `path`, `merge`, `rebase`, `close`), agent commands (`send`, `capture`, `status`, `wait`, `run`, `shell`), and `remote pull`.
  - `branches` returns local git branches from `branchList(context.local, context.cwd)` for `add`, `add --base`, and `merge --into`.
- **Silent degradation outside git repositories.** Matching `src/cli.rs:174-180`, `lane _complete branches` and `lane _complete handles` exit `0` with empty or pointer-only output when run outside a git repository so shell tab-completion never prints errors into the prompt.
- **Deliberate differences from Workrex:**
  - Completion scripts target the `lane` binary and `lane`'s command set (24 visible commands, including `worktrees` and `migrate`, and excluding Workrex-only commands such as `dashboard`, `sidebar`, `sandbox`, `setup`, `update`, `docs`, `changelog`, and `claude`).
  - Dynamic handle completion uses `knownHandles(context)` instead of contacting a multiplexer or scanning arbitrary worktree directory names, and never queries another host.
  - Dynamic branch completion uses `branchList` (`refs/heads`) rather than `refs/heads` plus `refs/remotes` minus checked-out branches.
  - PowerShell and Elvish scripts also call `lane _complete` for dynamic positional completion, whereas Workrex omits dynamic wrappers for PowerShell and Elvish because `clap_complete` emits anonymous completers (`src/cli.rs:1452-1453`).

## 7. Shared code

Workrex has no `src/command/completions.rs`. Both `completions` and the four `_complete-*` commands live directly in `src/cli.rs` (`873-896`, `1386-1512`) and call the modules below.

| Workrex source | What `completions` / `_complete-*` calls | `lane` file | In plan's "What commands share" |
|---|---|---|---|
| `src/cli.rs` | `Commands::Completions`, `generate_completions`, `prepare_zsh_base`, `Complete*` dispatch arms | `lib/cli.mjs` (`loadCommands`, `UsageError`) and `commands/completions.mjs`, `commands/_complete.mjs` | Yes (unit 1 scaffold + unit 27) |
| `src/git/worktree.rs` | `is_git_repo`, `list_worktrees`, `get_main_worktree_root` | `lib/git.mjs` (`probeGitDir`) and `lib/lanes.mjs` (`knownHandles`) | Yes (`git/`, unit 8) |
| `src/git/branch.rs` | `list_checkout_branches`, `get_default_branch` | `lib/git.mjs` (`branchList`) | Yes (`git/`, unit 8) |
| `src/state/store.rs`, `src/workflow/agent_resolve.rs`, `src/multiplexer/mod.rs` | `StateStore::load_reconciled_agents`, `AgentProject::for_worktree`, `detect_backend` (used by Workrex's `_complete-agent-targets`) | `lib/lanes.mjs` (`knownHandles`) | Yes (`state/store.rs`, `workflow/agent_resolve.rs`, unit 8) |
| `src/bin_name.rs` | `BIN`, `print_completion` | Not carried (`lane` is always `lane`) | Listed under "Shared in Workrex and not carried" |
| `src/scripts/completions/{zsh,bash,fish}_dynamic.*` | Hand-written dynamic wrappers | Generated dynamically in `commands/completions.mjs` | Command-local (unit 27) |

No unmapped shared code was found in the plan.
