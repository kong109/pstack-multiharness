# Lane parity runner

`tools/lane-parity.mjs` compares `workrex` and `lane` across declarative parity cases in an isolated temporary repository, temporary config tree, and isolated Rex server.

## Scope boundary

This runner protects against mistakes in parity cases. It prevents a case from starting programs outside the closed allow-lists, reading or writing files outside the run directories, or reaching a Rex server or session the run did not create.

It is not a sandbox for hostile code. Out-of-band state that no case and no runner step can create, such as another process planting a symbolic link inside a run directory between check and use or mutating the host environment during a run, is outside the runner's threat model.

## Construction rules

The runner enforces five rules before starting either tool:

1. **One character rule first.** Every case string uses printable ASCII bytes `0x20` to `0x7E` (`0x0A` is allowed in file content only). Nothing is trimmed or normalized before comparison.
2. **Closed value classes verified against help captures.** Every accepted command, option, and positional has a declared class in `VALUE_CLASSES` and `COMMAND_SCHEMAS`, checked against all 41 help captures in `tests/fixtures/lane-parity/help/`.
3. **The test program keeps the terminal.** Configured agents and project config `exec {stub}` panes `exec` `stub-agent.mjs` in hardened `agent` mode with a trailing `--` end-of-options barrier. In `agent` mode, `stub-agent.mjs` ignores EOF, `SIGINT`, `SIGQUIT`, `SIGTSTP`, `exit`, and `quit`.
4. **Small allowed alphabets.** Every value class whose value reaches arguments, file names, paths, branch names, templates, prompts, or `send` text allows only a small positive alphabet:
   - Names, paths, branches, and templates allow `A-Z`, `a-z`, `0-9`, `.`, `_`, `/`, and `-`, plus closed placeholders (`{prefix}`, `{stub}`, `{host}`, and the Workrex-documented template variables `base_name`, `agent`, `num`, `index`, and `input`).
   - Free text (`--prompt`, `send` text, `send --file` content, prompt body, `commit` messages, `--print`, and `--text`) adds space, comma, and colon (`0x0A` in file content).
   - No value may start with `-` unless it is a flag from the help captures.
   - Project config files stay under Rule 1 and the strict YAML parser.
5. **Relative paths with no symbolic links.** The runner resolves each run directory once with `realpathSync` when created. Case paths must be relative, have no `.`, `..`, or empty components, and follow Rule 4. Before use, the runner inspects every existing component below the run directory with `lstatSync` and refuses any symbolic link, whether it points inside, outside, nowhere, or in a loop.

## Gate 1 trade-off

No value class allows `$`, backtick, `(`, `)`, `;`, `|`, `&`, `<`, `>`, `\`, `"`, `'`, `*`, `?`, `!`, `#`, or `~`. A case that requires any of those characters is not a parity case. How `lane` quotes shell metacharacters or special characters is verified in each command's own unit tests against the test driver, not by handing those payloads to `workrex`.

## Operational behavior and limits

- **Signal cleanup:** On `SIGINT`, `SIGTERM`, and `SIGHUP`, the runner kills any active tool child, stops its own Rex server through its handle, removes the run's socket and temporary directories after verifying ownership, and re-raises the signal. A synchronous `exit` handler sends `SIGKILL` to the recorded server PID if `finally` does not run.
- **Tool timeouts and delayed helpers:** When a tool invocation exceeds `toolTimeoutMs`, the runner kills only the timed-out tool process (`SIGKILL`), records that case as `timeout` (exiting non-zero without aborting the remaining cases), and resets that case's Rex sessions. Any delayed helpers that `workrex` spawned before timing out remain pinned to the run's isolated Rex socket and exit when the run's Rex server stops at the end of the run.
- **First real run order:** The runner does not restrict the first real run of a new case set to `list` in code. Running a read-only check first (for example with `--filter list`) before executing write commands is the operator's order to keep.
- **Opt-in live Rex server test:** `bun test tests/` never starts a real Rex server by default. Set `LANE_PARITY_REAL_REX=1` to enable the live isolated Rex server test in `tests/lane-parity.test.mjs`.
- **Host mode (`--host <name>`):** Runs `{host}` cases against a configured remote host from the operator's user `lane` config (requiring `parity.repo` to be set) and skips local cases. All host commands and uploads run through the chosen driver's `exec` and `put` methods. For Workrex comparisons, the runner copies the operator's pinned host binary into a prefixed node root (`~/.workrex-parity-<prefix>/<slot>`), omits `isolation`, snapshots and restores `~/.local/bin/workrex`, cleans up prefixed host sessions/directories/remote branches in order, and verifies `workrex --version` when a shim existed.
- **Driver mode (`--mux <id>`):** Selects `rex`, `tuios`, `herdr`, or `tmux`. Non-Rex drivers require `--baseline <file>` or `--only lane` (Workrex runs only under Rex), inject `--mux <id>` into `lane` commands that accept it, forward server discovery env vars across redirected XDG dirs without leaking caller pane identity, and report state-dependent cases as `not possible` (exit 0) when `driver.reportsState(kind)` is `false`.
