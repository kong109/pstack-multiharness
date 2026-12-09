# `config` command parity (`lib/commands/config.mjs`)

This reference documents the `lane config` command (`edit`, `path`, `reference`) against Workrex at tag `v0.1.284-rex.2` (`src/command/config.rs`, `src/cli.rs` lines 805, 1060-1082, and 1363, `src/config.rs:2812-2842` `global_config_path`, and `src/config.rs` `EXAMPLE_PROJECT_CONFIG`).

## 1. Flags

`config` and its subcommands declare no command-specific flags in `tests/fixtures/lane-parity/help/config*.txt`. Only standard help flags are accepted.

| Long name | Short name | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| `--help` | `-h` | none | `false` | Print help for `config` and its subcommands. | `carry` |
| `edit --help` | `-h` | none | `false` | Print help for `config edit`. | `carry` |
| `path --help` | `-h` | none | `false` | Print help for `config path`. | `carry` |
| `reference --help` | `-h` | none | `false` | Print help for `config reference`. | `carry` |

## 2. Exit codes

| Code | Condition |
|---|---|
| `0` | Subcommand succeeded, or `--help` / `-h` was requested. |
| `1` (`LaneError("error")`) | `config edit` found an empty or whitespace-only editor variable, failed to create the config directory or default config file, failed to spawn the editor, or the editor exited with a non-zero status. |
| `2` (`UsageError`) | Bare `lane config` without a subcommand, unknown subcommand, unknown flag, or unexpected positional argument. |

## 3. Output

`config` has no `--json` flag.

- `lane config path`: prints `<config_path>\n` to stdout.
- `lane config reference`: prints `EXAMPLE_PROJECT_CONFIG` (already newline-terminated) to stdout.
- `lane config edit`: prints `Created <config_path>\n` to stdout only when creating a missing config file; prints nothing to stdout when the file already exists.
- Usage errors and bare `lane config` write help or error text to stderr.

## 4. Effects

- `config path` and `config reference` are read-only and perform no disk writes.
- `config edit` creates the parent config directory if missing, writes `DEFAULT_GLOBAL_CONFIG` to `<config_path>` if the file does not exist, and spawns the resolved editor with `<config_path>` as its final argument.
- None of the `config` subcommands call any multiplexer driver.

## 5. Inputs

### Environment variables

| Variable | Effect | Verdict |
|---|---|---|
| `XDG_CONFIG_HOME` | Handled once in `context.mjs` (`resolveDirs`) and passed via `context.dirs.config`; non-absolute values are ignored and fall back to `~/.config/lane`. | `carry` |
| `VISUAL` | First choice for `config edit` editor command. Checked by presence (`Object.hasOwn`); an empty or whitespace-only `VISUAL=""` fails rather than falling back to `EDITOR`, matching Rust `std::env::var`. | `carry` |
| `EDITOR` | Fallback editor command for `config edit` when `VISUAL` is unset. Checked by presence; if neither `VISUAL` nor `EDITOR` is set, defaults to `vi`. | `carry` |

### Config files

| File | Location | Verdict |
|---|---|---|
| User config | `<context.dirs.config>/config.yaml` or `<context.dirs.config>/config.yml`. | `carry` |
| Legacy `~/.config/workrex/` fallback | Handled by `lane migrate`, not `lane config` (per `docs/lanes/parity/lib-config.md`). | `drop` |

## 6. Behavior no flag shows

- **`config.yaml` vs `config.yml` resolution**: `config path` and `config edit` check existence via `stat` (without reading file contents, matching Rust `Path::exists()`) on `<configDir>/config.yaml` first, then `<configDir>/config.yml` if `config.yaml` does not exist, and default to `<configDir>/config.yaml` when neither exists. This matches `global_config_path` in Workrex `src/config.rs:2812-2842` and user config discovery in `lib/config.mjs`.
- **Editor command splitting**: `config edit` splits the editor string on Unicode whitespace (`\p{White_Space}+`, matching Rust `str::split_whitespace()`) without stripping non-whitespace characters (for example `"code --wait"` becomes `["code", "--wait", "<config_path>"]`) and spawns with `shell: false`. No shell interpolation is performed.
- **Inherited stdio vs custom stream execution**: when `context.stdout === process.stdout && context.stderr === process.stderr`, `config edit` spawns the editor directly with `stdio: "inherit"` and `shell: false` regardless of TTY state (matching Workrex `Command::status()`, so piped stdin reaches the editor and editor stdout/stderr propagate directly). When custom streams are supplied (such as in tests), it invokes `context.local.exec([cmd, ...editorArgs, configPath], { cwd: context.cwd, env: context.env })` and forwards non-empty `stdout` and `stderr` to `context.stdout` and `context.stderr` before checking the exit code.
- **Default global config template**: `DEFAULT_GLOBAL_CONFIG` is valid YAML (commented template for `lane` referencing `.lane.yaml`) and omits dropped Workrex keys such as `sandbox`.
- **Direct dispatch without config loading**: `src/cli.rs` dispatches `Commands::Config` directly without `reject_remote` and without pre-loading the config file, so `lane config edit`, `lane config path`, and `lane config reference` still work when the existing config file contains invalid YAML or outside a git repository.

## 7. Shared code

| Workrex source | Workrex item / call | `lane` owner | Notes |
|---|---|---|---|
| `src/cli.rs` (lines 805, 1060-1082, 1363) | `Commands::Config` / `ConfigCommands` dispatch | `lib/cli.mjs` + `lib/commands/config.mjs` | Dispatches directly; no `reject_remote` and no pre-load of config. |
| `src/config.rs:2812-2842` | `global_config_path` | `lib/context.mjs` (`dirs.config`, unit 1) + `lib/config.mjs` (unit 7) + `resolveUserConfigPath` in `lib/commands/config.mjs` | Reuses `context.dirs.config` for XDG resolution; picks `config.yaml` over `config.yml`. |
| `src/config.rs` | `EXAMPLE_PROJECT_CONFIG` | `lib/config.mjs` (`EXAMPLE_PROJECT_CONFIG`, unit 7) | Imported directly by `lib/commands/config.mjs` for `config reference`. |

No additional shared helpers are called by `src/command/config.rs`, and there is no gap in "What commands share" in `docs/lanes/plan.md`.
