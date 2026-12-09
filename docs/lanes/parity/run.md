# `run` command parity

This reference documents the Workrex `run` command and hidden `_exec` helper at tag `v0.1.284-rex.2` (`src/command/run.rs`, `src/command/exec.rs`, `src/state/run.rs`, and `src/cli.rs:690-712, 842-848, 1329-1338, 1342`) that `plugins/pstack/skills/lane/scripts/lib/commands/run.mjs` and `plugins/pstack/skills/lane/scripts/lib/commands/_exec.mjs` replace. See [the lane tool plan](../plan.md) and [the status audit](../audit/status.md) (`A8`, `A26`).

## Flags

| Long | Short | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| `--background` | `-b` | - | false | Start the command in the split pane and return immediately without streaming output or cleaning up artifacts. | carry |
| `--keep` | - | - | false | Keep the run artifact directory under `<state>/runs/<run-id>` after completion or timeout instead of deleting it. | carry |
| `--timeout` | - | `<TIMEOUT>` | - | Maximum wait time in seconds in foreground mode; exits 124 on timeout. | carry |

`-h` and `--help` are handled by `cli.mjs`. The hidden `_exec` command accepts `--run-dir <RUN_DIR>` (absolute path to the run directory).

## Exit codes

| Code | Error name | Condition | Workrex source | Verdict |
|---|---|---|---|---|
| 0 | - | Command exited 0 in foreground mode, or started successfully with `--background`. | `src/command/run.rs:83, 148` | carry |
| `<N>` | - | Foreground command exited with non-zero code `<N>` (or 1 when the child terminated by signal and has no exit code). | `src/command/run.rs:144-147` | carry |
| 1 | - | Target lane is on another host (`requireLocal`), run directory or pane split failed, or plain error. | `src/cli.rs:1336`, `src/command/run.rs:35-77` | carry |
| 2 | - | Usage error: missing `<NAME>`, missing `-- <COMMAND>...`, empty command, unknown flag, or invalid `--timeout` integer. | `src/cli.rs:691-712` | carry |
| 4 | `ambiguous_target` | Target name matches more than one lane. | `src/workflow/agent_resolve.rs` | carry |
| 5 | `agent_not_found` | Target lane does not exist, has no active session, or its agent pane is not running (`driver.status` returns `null`). | `src/command/run.rs:42` | carry |
| 124 | - | Foreground wait exceeded `--timeout` seconds. | `src/command/run.rs:104-114` | carry |

## Output

- Foreground mode:
  - Streams the child command's standard output to `context.stdout` and standard error to `context.stderr` as it is produced, with a final flush after `result.json` appears.
  - On `--timeout`, writes `\nTimeout after <N>s\n` to `context.stderr`.
  - With `--keep`, writes `Artifacts kept at: <run_dir>\n` to `context.stderr` on completion or timeout.
- Background mode (`-b` / `--background`):
  - Writes three lines to `context.stderr`:
    ```text
    Started: <command> (run_id: <run_id>)
    Pane: <new_pane_id>
    Artifacts: <run_dir>
    ```
- `run` has no `--json` flag.

## Effects

- Creates a run directory `<context.dirs.state>/runs/<run_id>` containing `spec.json`, empty `stdout`, and empty `stderr`.
- Splits a vertical pane (30% size) beside the lane's agent pane via `driver.split`, running `[...context.self, "_exec", "--run-dir", runDir]` with `cwd: lane.worktree`.
- `_exec` reads `spec.json`, spawns the command in `worktreePath`, tees stdout and stderr to both the pane's terminal streams and the `stdout`/`stderr` files in `runDir`, forwards `SIGINT` to the child process, and atomically writes `result.json` (`{ exit_code, signal }`). If `_exec` fails before the command finishes, it writes a failure `result.json` (`{ exit_code: 1, signal: null }`) so `run` does not hang.
- In foreground mode, removes `<run_dir>` when done unless `--keep` was passed. In background mode, leaves `<run_dir>` in place.

## Inputs

- Positional `<NAME>`: lane handle (or `project:handle`), resolved via `findLane` from `lanes.mjs`.
- Trailing `-- <COMMAND>...`: command and arguments after `--` (required, non-empty).
- `context.dirs.state` for the `runs/` artifact directory; `context.self` for invoking `_exec` inside the split pane.
- `lane.json` fields read: `handle`, `host`, `mux`, `worktree`, `session`.

## Behavior no flag shows

- **Local lanes only.** `run` refuses any lane whose `host !== "local"` by calling `requireLocal(lane, "run")` from `lanes.mjs`, matching `reject_remote("run", [&name])` in `src/cli.rs:1336`.
- **Command requires `--`.** Everything in `<COMMAND>...` must appear after `--`, matching clap's `#[arg(last = true, required = true)]` in `src/cli.rs:698-699`. Passing command tokens without `--` is a usage error (exit 2).
- **Absolute `--run-dir` for `_exec`.** `run` passes the resolved absolute path of the run directory to `_exec --run-dir <path>`, because a split pane inherits its environment from the multiplexer server rather than the caller (`src/command/run.rs:65-69`).
- **Run ID safety.** Generated run IDs use `<hex-timestamp-ms>-<pid>-<random>` (alphanumeric and hyphens only) and `createRun` validates run IDs against path traversal (`src/state/run.rs:33-53`).
- **Cross-platform execution in `_exec`.** On Unix, `_exec` executes the shell-escaped command via `bash -c` (matching Workrex's `bash -c` with `shell_escape`, preserving argument boundaries and Bash builtins). On Windows, `_exec` executes `spec.argv` directly with `shell: false` so native Windows executables work without shell quoting.
- **Expected difference: split pane argv vs shell command string.** Workrex passes a shell-escaped command string (`workrex _exec --run-dir ...`) to `mux.split_pane`. `lane run` passes `argv: [...context.self, "_exec", "--run-dir", runDir]` to `driver.split`, which executes directly across all drivers and closes the split pane when `_exec` exits without relying on a POSIX shell.

## Shared code

Confirmed against `src/command/run.rs`, `src/command/exec.rs`, `src/state/run.rs`, and `src/cli.rs:690-712, 842-848, 1329-1338, 1342`:

| Workrex source | Items called | `lane` file | Unit |
|---|---|---|---|
| `src/agent_error.rs` | `AgentError`, `AgentErrorKind` | `errors.mjs` (`LaneError`, `EXIT`) | 1 |
| `src/workflow/mod.rs` | shared types | `types.mjs` | 1 |
| `src/config.rs` | `SplitDirection` | `types.mjs` (`Pane.split`) / `config.mjs` | 1, 7 |
| `src/workflow/agent_resolve.rs`, `src/command/mod.rs` | `resolve_worktree_agent`, `reject_remote` | `lanes.mjs` (`findLane`, `requireLocal`) | 8 |
| `src/multiplexer/mod.rs` | `create_backend`, `detect_backend`, `split_pane` | drivers (`LaneDriver.split`, `LaneDriver.status`) | 12, 13, 14, 38 |
| `src/command/run.rs` (`shell_escape`) | shell quoting | `session.mjs` (`shellQuote`) | 42 |
| `src/state/run.rs`, `src/command/exec.rs` | `RunSpec`, `RunResult`, `create_run`, `read_spec`, `read_result`, `write_result`, `cleanup_run`, `generate_run_id`, `_exec` | `commands/_exec.mjs` (unit-owned) | 23 |

`src/cli.rs:1329-1338` calls `reject_remote("run", [&name])` before `command::run::run`, and `src/cli.rs:1342` dispatches hidden `_exec --run-dir <path>` to `command::exec::run`. No shared-code gaps exist in the plan.
