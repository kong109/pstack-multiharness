# tuios driver capabilities

Reference for the `tuios` `LaneDriver` implementation (unit 13). Every timing and capability below was measured on `tuios` `0.13.3` (control protocol version 1) by running `bun tools/lane-probe/tuios.mjs` against all four machines.

To regenerate the matrix on your machine:

```sh
bun tools/lane-probe/tuios.mjs
```

To run the offline unit self-test:

```sh
bun tools/lane-probe/tuios.mjs --self-test
```

## Releases and host setup

All four machines run `tuios` `0.13.3` (`[pure-Go backend]`, control protocol version 1). No running `tuios` daemon held active sessions before installation or upgrade, so no host was skipped.

| Host | Version before | Version after | Install and daemon notes |
| --- | --- | --- | --- |
| the controller | `0.10.1` | `0.13.3` | Upgraded with `brew upgrade tuios`. Daemon started with `tuios start-server`. |
| the Linux host | absent | `0.13.3` | Installed official `v0.13.3` Linux x86_64 release binary (SHA-256 verified) to `~/.local/bin/tuios`. Registered with `tuios hosts add` and started with `tuios hosts test <host> --start`. |
| the macOS host | absent | `0.13.3` | Installed official `v0.13.3` Darwin arm64 release binary (SHA-256 verified) to `~/.local/bin/tuios`. Registered with `tuios hosts add` and started with `tuios hosts test <host> --start`. |
| the Windows host | `0.13.3` | `0.13.3` | Already installed. Registered with `tuios hosts add <host> <ssh-alias> --command tuios`. Installed the Task Scheduler service with `tuios daemon install-service` so the daemon stays alive across SSH disconnects and keeps Windows Credential Manager access. |

Each remote host is registered in `~/.config/lane/config.yaml` under its `tuios:` key and answers `tuios hosts --json` with `"status": "up"` and `"daemon_version": "0.13.3"`.

## Transport choice (socket protocol vs CLI)

The `tuios` CLI does not route every subcommand across `-s HOST:SESSION`:

- `tuios new --host <host> --cwd <dir>` fails because `--cwd` is refused with `--host`.
- `tuios new-window`, `split-window`, `set-window`, `rename-session`, `focus-window`, `close-window`, and `explain-agent-detect` ignore the `HOST:` prefix in `-s HOST:SESSION` and hit the local daemon.

The `tuios` control socket (`$TUIOS_SOCKET`, or `daemon.socket` from `tuios whoami --json`) speaks newline-delimited JSON (protocol version 1) and supports the `open-host-connection` verb. After sending `{"id":1,"verb":"open-host-connection","params":{"host":"<host>"}}`, every subsequent verb on that socket runs directly on the remote host's daemon with no SSH process opened by `lane`. The matrix below uses protocol v1 verbs directly over the socket (via `open-host-connection` for remote hosts), plus `tuios hosts`, `tuios run --host`, `tuios cp`, `tuios whoami`, and `tuios subscribe --hosts` where the CLI adds host-link or file-transfer behavior.

## Operation matrix

Each cell records the command or socket verb that works and its measured duration from the probe run, or `not possible` and why.

| Operation | the controller | the Linux host | the macOS host | the Windows host |
| --- | --- | --- | --- | --- |
| `available` | `hello` verb (22 ms) | `tuios hosts --json` + `open-host-connection` + `hello` (22 ms) | `tuios hosts --json` + `open-host-connection` + `hello` (48 ms) | `tuios hosts --json` + `open-host-connection` + `hello` (25 ms) |
| `exec` | `exec` verb with POSIX `env K='V' ...` quoting (19 ms) | `exec` verb + `tuios run --host` with POSIX quoting (49 ms) | `exec` verb + `tuios run --host` with POSIX quoting (106 ms) | `exec` verb + `tuios run --host` with `powershell -NoProfile -NonInteractive -EncodedCommand` (757 ms) |
| `put` | `tuios cp --json --conflict replace <src> <dst>` (118 ms) | Partial: direct write to `<projects>` refused (exit 4, `files_roots` defaults to `~/Downloads/tuios`). Copy to `<host>:` succeeds and verifies SHA-256, then move via `exec` (358 ms) | Partial: direct write to `<projects>` refused (exit 4, `files_roots`). Copy to `<host>:` succeeds, then move via `exec` (363 ms) | Partial: direct write to `<projects>` refused (exit 4, `files_roots`). Copy to `<host>:` succeeds, then move via `exec` (660 ms) |
| `open` | `new-session`, `split-window`, `new-window` (1 and 2 panes, session and window mode, `focus: true` and `focus: false`, `command` argv, `env` allowed) (37 ms) | Partial: session, window, 2 panes, focus, background, and `command` argv all work; `env` param refused with `forbidden` (90 ms) | Partial: session, window, 2 panes, focus, background, and `command` argv all work; `env` param refused with `forbidden` (99 ms) | Partial: session, window, 2 panes, focus, background, and `command` argv all work; `env` param refused with `forbidden` (186 ms) |
| `send` | `send-text` with `paste: false`, `paste: true`, and `submit: true` (170 ms) | `send-text` with `paste: false`, `paste: true`, and `submit: true` (207 ms) | `send-text` with `paste: false`, `paste: true`, and `submit: true` (362 ms) | `send-text` with `paste: false`, `paste: true`, and `submit: true` (1042 ms) |
| `keys` | `send-keys` accepts tmux key names `C-c`, `Escape`, `Up`, `Enter` directly (291 ms) | `send-keys` accepts `C-c`, `Escape`, `Up`, `Enter` directly (379 ms) | `send-keys` accepts `C-c`, `Escape`, `Up`, `Enter` directly (448 ms) | `send-keys` accepts `C-c`, `Escape`, `Up`, `Enter` directly (368 ms) |
| `capture` | `capture-pane` (`source: "visible"` and `"recent"`, `lines`, `trim: true`) (1 ms) | `capture-pane` (`visible` and `recent`, `lines`, `trim: true`) (18 ms) | `capture-pane` (`visible` and `recent`, `lines`, `trim: true`) (17 ms) | `capture-pane` (`visible` and `recent`, `lines`, `trim: true`) (12 ms) |
| `status` | Partial: `get-agent-state` + `get-window` (`title`) + `explain-agent-detect` (`app: zsh`); `agent_state_at` advances on repeated same state, not on typing (1396 ms incl. 1.1 s repeat-state check) | Partial: `get-agent-state` + `get-window` (`title`) + `explain-agent-detect` (`app: bash`); `agent_state_at` advances on repeated same state, not on typing (1465 ms) | Partial: `get-agent-state` + `get-window` (`title`) + `explain-agent-detect` (`app: zsh`); `agent_state_at` advances on repeated same state, not on typing (1481 ms) | Partial: `get-agent-state` + `get-window` (`title`); `agent_state_at` advances on repeated same state, not on typing; foreground `app` is `not possible` (ConPTY cannot expose foreground process) (1513 ms) |
| `watch` | `subscribe` (`types: ["agent-state"]`) + `tuios subscribe --hosts` (395 ms) | `subscribe` (`types: ["agent-state"]`) over `open-host-connection` (13 ms) | `subscribe` (`types: ["agent-state"]`) over `open-host-connection` (21 ms) | `subscribe` (`types: ["agent-state"]`) over `open-host-connection` (11 ms) |
| `alive` | `get-window` + `list-windows` before and after `close-window` (56 ms) | `get-window` + `list-windows` before and after `close-window` (33 ms) | `get-window` + `list-windows` before and after `close-window` (64 ms) | `get-window` + `list-windows` before and after `close-window` (58 ms) |
| `rename` | `set-window` (`name`) and `rename-session` (80 ms) | `set-window` (`name`) and `rename-session` (37 ms) | `set-window` (`name`) and `rename-session` (52 ms) | `set-window` (`name`) and `rename-session` (52 ms) |
| `focus` | `focus-window` works detached (44 ms). `switch-session` returns `needs_client` when no TUI client is attached | `focus-window` works detached (42 ms). `switch-session` returns `needs_client` with no attached client | `focus-window` works detached (67 ms). `switch-session` returns `needs_client` with no attached client | `focus-window` works detached (73 ms). `switch-session` returns `needs_client` with no attached client |
| `close` | `close-window` closes one pane while keeping the session; `kill-session` closes the session and all panes (31 ms) | `close-window` and `kill-session` (34 ms) | `close-window` and `kill-session` (58 ms) | `close-window` and `kill-session` (102 ms) |
| `isCurrent` | `TUIOS_ENV=1`, `TUIOS_PANE_ID`, `TUIOS_SESSION` inside panes; `tuios whoami --json` returns `in_pane: false` outside and `in_pane: true` with `window_id` inside (181 ms) | `TUIOS_*` env vars and inside `whoami --json` match `window_id` (36 ms). Note: `whoami` run via `exec` returns `in_pane: true` with `window_id: "unknown"` because the daemon is an ancestor process | `TUIOS_*` env vars and inside `whoami --json` match `window_id` (66 ms). Same `exec` ancestor quirk as the Linux host | `TUIOS_*` env vars and inside `whoami --json` match `window_id`; outside `exec` returns `in_pane: false` (424 ms) |
| `split` | `split-window` (`side: "right"` and `"down"`, `focus: false`) returns distinct `window_id` addressable by `send-text`, `capture-pane`, `close-window` (90 ms) | `split-window` (`right` and `down`) + send/capture/close (141 ms) | `split-window` (`right` and `down`) + send/capture/close (319 ms) | `split-window` (`right` and `down`) + send/capture/close (1050 ms) |
| `adopt` | `list-windows` native `window_id` works with `get-window`, `capture-pane`, `get-agent-state` (6 ms) | `list-windows` native `window_id` works with `get-window`, `capture-pane`, `get-agent-state` (37 ms) | `list-windows` native `window_id` works with `get-window`, `capture-pane`, `get-agent-state` (48 ms) | `list-windows` native `window_id` works with `get-window`, `capture-pane`, `get-agent-state` (61 ms) |
| `find` | `list-sessions` + `list-windows` finds own and external sessions/windows by full name; absent names return null (5 ms) | `list-sessions` + `list-windows` finds own and external names (28 ms) | `list-sessions` + `list-windows` finds own and external names (46 ms) | `list-sessions` + `list-windows` finds own and external names (47 ms) |
| `epoch` | `hello.instance` (UUID) and `subscribe` ack `boot_id` (64-bit hex), both stable across reads (1 ms) | `hello.instance`, `subscribe.boot_id`, and `hosts[].instance` all present and stable (32 ms) | `hello.instance`, `subscribe.boot_id`, and `hosts[].instance` all present and stable (37 ms) | `hello.instance`, `subscribe.boot_id`, and `hosts[].instance` all present and stable (22 ms) |

### Key driver notes from the matrix

- **`put` and `files_roots`.** By default, a remote `tuios` daemon rejects `tuios cp` writes outside `~/Downloads/tuios` with exit code 4 (`forbidden`). The `tuios` driver has two options: stage files into `<host>:` (`~/Downloads/tuios`) and move them atomically via `exec`, or ask the host owner to add `<projects>` to `files_roots` in `[hosts.<controller>]` in the remote `tuios` `config.toml`.
- **Remote `open` and `env`.** Remote daemons refuse the `env` parameter on `new-session`, `new-window`, and `split-window` with `forbidden`. On POSIX remotes, `Pane.run` already passes environment variables in the shell text, or `command` can wrap `["env", "K=V", ...argv]`. On the Windows host (`Pane.argv`), a non-empty `Pane.env` must wrap the launch command (for example via PowerShell `-EncodedCommand` or `cmd /c`).
- **`status` and Audit A3 (`changedAt` vs `activeAt`).** `get-agent-state` returns `agent_state_at` (Unix nanoseconds on the host clock) and `evidence_age_ms` (milliseconds since the last report). Repeating `set-agent-state working` advances `agent_state_at` on all four hosts, while typing into the pane with `send-text` does not move it. Therefore `agent_state_at` behaves as `activeAt`, not `changedAt`. To satisfy Audit A3, the `tuios` driver must preserve `changedAt` across repeated identical states (by tracking the last observed state transition or reading `agent-state` stream events). Host `now` is derivable on the host's own clock as `agent_state_at + evidence_age_ms * 1e6` when `agent_state_at > 0`, or from `exec` when no state has been reported yet.
- **`find` (Audit S9).** `list-sessions` and `list-windows` resolve both sessions and windows by full name, whether opened by `lane` or externally, so `merge` and `remove` can move focus to the target branch's window before closing the lane.
- **`epoch` (Audit S11).** Both `hello.instance` and `subscribe.boot_id` identify the daemon lifecycle without restarting any server. Note that `tuios daemon upgrade` preserves `boot_id` across a live upgrade while a full restart generates a new `boot_id` and `instance`.

## Tools on the `exec` PATH

`lane` relies on `git`, `gh`, and `node` being reachable on the `PATH` that `driver.exec` sees.

| Host | `git` | `gh` | `node` | `gh auth status` | `git ls-remote` (`<parity-repo>`) | What to change |
| --- | --- | --- | --- | --- | --- | --- |
| the controller | ok (10 ms) | ok (9 ms) | ok (9 ms) | ok (575 ms) | ok (628 ms) | Nothing. Daemon inherits interactive `PATH`. |
| the Linux host | ok (8 ms) | ok (7 ms) | missing (exit 127) | ok (859 ms) | ok (1192 ms) | `node` lives in `~/.local/share/mise/shims` (and `~/.nvm`), which is omitted from the non-interactive SSH daemon `PATH`. Add `~/.local/share/mise/shims` to the daemon's `PATH` (for example via a symlink in `/usr/local/bin` or a systemd user environment drop-in) or restart the daemon with that directory on `PATH`. |
| the macOS host | ok (17 ms) | missing (exit 1) | missing (exit 1) | fail (exit 127, `gh` not on `PATH`) | fail (exit 128, `gh` credential helper not on `PATH`) | `gh` and `node` live in `~/.local/bin`, and `claude`/`codex`/`agy` live in `/opt/homebrew/bin`. The non-interactive SSH daemon `PATH` contains only `~/.cargo/bin:/usr/bin:/bin:/usr/sbin:/sbin`. Add `~/.local/bin` and `/opt/homebrew/bin` to the daemon's `PATH` before starting `tuios`. |
| the Windows host | ok (354 ms) | ok (360 ms) | ok (352 ms) | ok (1079 ms) | ok (1614 ms) | Nothing. Daemon runs via the Task Scheduler `InteractiveToken` service and inherits both system and user `PATH`. |

## Answers to required driver questions

### 1. Running a command to completion on another host

Yes. The protocol v1 `exec` verb over `open-host-connection` (and the CLI wrapper `tuios run --host <host> [--cwd <dir>] [--timeout <ms>] -- <line>`) runs a command to completion without opening a pane. It returns the exit code (124 on timeout, 128 plus signal number on signal), `duration_ms`, and base64-encoded `stdout` and `stderr` (up to 1 MiB per stream).

There is one contract gap and workaround:

- The `exec` verb takes a single shell `line` string and no `env` object, whereas `LaneDriver.exec` takes an `argv` array and an `env` map.
- On POSIX hosts, `tuios` runs `sh -c <line>`. Prefixing with `env KEY='VALUE' ...` and single-quoting every argument is cheap (~49 ms on the Linux host, ~106 ms on the macOS host).
- On the Windows host, `tuios` calls Go's `exec.Command("cmd", "/c", line)`, which escapes every `"` into `\"` before `cmd.exe` parses the line. That breaks `set "K=V"` and double-quoted arguments. Wrapping `env` assignments and `& 'cmd' 'arg'...; exit $LASTEXITCODE` into `powershell -NoProfile -NonInteractive -EncodedCommand <utf16le-base64>` avoids all quotes and `cmd.exe` metacharacters, passes arbitrary arguments and environment variables verbatim, preserves separate stdout/stderr streams, and returns the exact exit code. Its cost is PowerShell startup latency: roughly 350 to 760 ms per call (versus ~140 ms for a quote-free `cmd /c` call).

### 2. Event stream vs polling for status

`tuios` provides a live event stream via the `subscribe` verb (and `tuios subscribe --types agent-state [--hosts]`). It does not require polling for state changes.

- Connecting sends an ack with `boot_id` and `seq`.
- State transitions arrive as `agent-state` JSON events in 11 to 21 ms on remote hosts.
- Passing `hosts: true` (`--hosts`) on the local daemon relays `agent-state`, `session-created`, and `session-closed` events from every linked host with `host` populated.
- Reconnecting with `after_seq` and `boot_id` replays retained events and emits an explicit `gap` event if the daemon restarted or events aged out.
- The driver still reads `get-agent-state` once at subscription start (and after a `gap`), and calls `explain-agent-detect` on POSIX hosts to detect when an agent exited back to a shell prompt (`at_shell`).

### 3. Reported status values and supported agent CLIs

`tuios` reports eight raw `state` values:

| tuios `state` | Meaning | `DriverState` mapping |
| --- | --- | --- |
| `working` | Agent is actively running a turn | `working` |
| `needs_input` | Blocked on user (`blocked_by`: `approval`, `question`, or `auth`) | `blocked` |
| `done` | Turn finished | `done` |
| `errored` | Agent reported an error | `error` |
| `idle` | At rest at prompt | `idle` |
| `none` | No state reported | `unknown` (no status) |
| `unknown` | Lost track or silent past `[agents] silent_after` (10 min default, `reason: silent`) | `unknown` |
| `limit_reached` | Stopped on usage or rate limit | `unknown` |

State sources rank from highest to lowest priority: `report` (installed hooks or `set-agent-state`), `program` (OSC 7501 via `tuios status` or herdr protocol), `transcript`, `osc` (OSC 9;4 progress), `screen`, `detect`, `stall`.

`tuios` `0.13.3` ships 25 detection manifests (`aider`, `amp`, `antigravity`, `claude-code`, `cline`, `codex`, `copilot`, `crush`, `cursor-agent`, `devin`, `droid`, `gemini-cli`, `goose`, `grok`, `hermes`, `kilo`, `kimi`, `kiro`, `letta`, `maki`, `omp`, `opencode`, `pi`, `qoder`, `qwen`). Of those, `tuios integration install` wires 19 harnesses:

- **12 harnesses report full pane state via hooks:** `amp`, `claude-code`, `codex`, `copilot`, `cursor-agent`, `gemini-cli`, `kilo`, `kimi`, `omp`, `opencode`, `pi`, `qwen`.
- **7 harnesses report conversation ID only (state comes from screen or program rules):** `antigravity`, `crush`, `devin`, `droid`, `grok`, `hermes`, `qoder`.

Current hook state observed across the four hosts: the controller has older hook versions installed for `claude-code`, `codex`, `gemini-cli`, `opencode`, `antigravity`, `grok`, and `pi` (plus current `hermes`); the Linux, macOS, and Windows hosts have no `tuios` integrations installed yet. On the Windows host, ConPTY cannot report foreground processes (`explain-agent-detect` returns no `process`), so reliable status there depends on installed hooks or OSC 7501 / screen rules.

### 4. Reaching the Windows host from the controller

Yes, the controller reaches the Windows host directly through `tuios` (~4 to 7 ms RTT, protocol v1, all 18 `LaneDriver` operations working), subject to two required Windows setup rules:

1. **Explicit `--command tuios` when adding the host.** Without `--command`, `tuios hosts add` probes the remote machine over SSH with `sh`, which fails on Windows OpenSSH because the default shell is PowerShell where `sh` does not exist. Adding the host with `--command tuios` skips the `sh` probe and connects directly.
2. **Task Scheduler interactive service instead of an SSH-started daemon.** Starting `tuios start-server` over SSH fails two ways on Windows: OpenSSH terminates child processes when the SSH session closes, and an SSH network logon cannot open the Windows Credential Manager keyring (causing `gh` and `git` to fail or hang prompting for credentials). Installing the user service with `tuios daemon install-service` registers a Task Scheduler task (`<LogonType>InteractiveToken</LogonType>` running `conhost.exe --headless tuios.exe daemon --service`). Under that service, the daemon persists across SSH sessions, and both `tuios run --host` and commands typed inside a `tuios` PowerShell pane pass `gh auth status` (exit 0, keyring active) and `GIT_TERMINAL_PROMPT=0 git ls-remote` of the scratch repository (exit 0). Always pass `GIT_TERMINAL_PROMPT=0` on Windows `git` calls so any credential failure exits immediately rather than hanging.

### 5. Agent CLI first-start behavior in a new worktree

Measured on the controller by creating a fresh temporary git repository and linked worktree, starting each installed agent CLI inside a `tuios` pane (`new-window --cwd <worktree> -- <cli>`), waiting 6 s without sending input, and capturing the screen, `get-agent-state`, and `explain-agent-detect`. Every temporary session and worktree was removed afterward.

| Agent CLI | Trust prompt on first start? | Prompt details and default choice | `tuios get-agent-state` | `explain-agent-detect` |
| --- | --- | --- | --- | --- |
| `claude` | Yes | Workspace safety check naming both the worktree and the main repository root. Default cursor sits on `No, exit` (second option is `Yes, I trust this folder and its repository`). | `needs_input` (`source: program`, `blocked_by: approval`, `message: "trust this folder"`) | Matched `claude-code` |
| `codex` | Yes | Folder access dialog noting the worktree is inside a git repo and trusting applies to the repo root. Default cursor sits on `1. Trust and continue`. | `needs_input` (`source: program`, `blocked_by: approval`) | Matched `codex` |
| `agy` | Yes | Workspace trust dialog asking `Do you trust the contents of this project?`. Default cursor sits on `Yes, I trust this folder`. | `needs_input` (`source: program`, `blocked_by: approval`, `message: "Trust this folder?"`) | Matched `antigravity` |
| `gemini` | Yes | Folder trust dialog with `1. Trust folder`, `2. Trust parent folder`, `3. Don't trust`. Default cursor sits on `1. Trust folder`. | `idle` (`source: osc`, `message: "Waits at its prompt."`), misclassified as idle while blocked on trust | Matched `gemini-cli` |
| `opencode` | No | Starts directly at its interactive input prompt (`Ask anything...`). | `idle` (`source: program`) | Matched `opencode` |
| `pi` | No | Starts directly at its interactive input prompt. | `idle` (`source: report`, `harness_id: pi`) | Matched `pi` |
| `omp` | No | Starts directly at its interactive input prompt. | `idle` (`source: program`) | Matched `omp` |
| `grok` | No folder trust prompt | When signed out, blocks on a browser sign-in code prompt (`Approve in your browser to finish signing in.`). | `needs_input` (`source: program`, `blocked_by: auth`, `message: "Sign in to Grok"`) | Matched `grok` |

Implications for `trust.mjs` (unit 10) and `drivers/tuios.mjs` (unit 13): `claude`, `codex`, `agy`, and `gemini` all block on a folder trust dialog on first start in a new worktree unless pre-approved, and `gemini` is not reported as `needs_input` by `tuios` while blocked on that dialog.
