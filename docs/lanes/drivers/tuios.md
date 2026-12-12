# tuios driver capabilities

Reference for the `tuios` `LaneDriver` implementation (unit 13). All four machines run `tuios` `0.13.3` (control protocol version 1). The operation matrix (including the staged `put` move via `exec`), tool `PATH` checks, and default-daemon `exec` GitHub checks below were measured by running `bun tools/lane-probe/tuios.mjs` against all four hosts. The SSH-started and Rex-pane-started Windows GitHub checks plus the default-daemon Windows pane check in question 4, and the first-start agent CLI trust checks in question 5, were measured by standalone targeted runs and are labelled as such below.

To regenerate the probe matrix on your machine:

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
| the macOS host | absent | `0.13.3` | Installed official `v0.13.3` Darwin arm64 release binary (SHA-256 verified) to `~/.local/bin/tuios`. Registered with `tuios hosts add`. Must be started from inside the macOS desktop session (for example from a Rex pane or local terminal, not over SSH) so `gh` and HTTPS `git clone` can access the macOS Keychain. |
| the Windows host | `0.13.3` | `0.13.3` | Already installed. Registered with `tuios hosts add <host> <ssh-alias> --command tuios`. Runs under the Task Scheduler interactive user service installed with `tuios daemon install-service` so the daemon persists across SSH disconnects and accesses Windows Credential Manager. |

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
| `available` | `hello` verb (116 ms) | `tuios hosts --json` + `open-host-connection` + `hello` (18 ms) | `tuios hosts --json` + `open-host-connection` + `hello` (19 ms) | `tuios hosts --json` + `open-host-connection` + `hello` (21 ms) |
| `exec` | `exec` verb with POSIX `env K='V' ...` quoting (283 ms) | `exec` verb + `tuios run --host` with POSIX quoting (348 ms) | `exec` verb + `tuios run --host` with POSIX quoting (89 ms) | `exec` verb + `tuios run --host` with `powershell -NoProfile -NonInteractive -EncodedCommand` (967 ms) |
| `put` | `tuios cp --json --conflict replace <src> <dst>` (164 ms) | Partial: direct write to `<projects>` refused (exit 4, `files_roots` defaults to `~/Downloads/tuios`). Copy to `<host>:` + `mv` via `exec` + readback + cleanup succeeds (406 ms) | Partial: direct write to `<projects>` refused (exit 4, `files_roots`). Copy to `<host>:` + `mv` via `exec` + readback + cleanup succeeds (461 ms) | Partial: direct write to `<projects>` refused (exit 4, `files_roots`). Copy to `<host>:` + `Move-Item` via `exec` + readback + cleanup succeeds (2636 ms) |
| `open` | `new-session`, `split-window`, `new-window` (1 and 2 panes, session and window mode, `focus: true` and `focus: false`, `command` argv, `env` allowed) (67 ms) | Partial: session, window, 2 panes, focus, background, and `command` argv all work; `env` param refused with `forbidden` (71 ms) | Partial: session, window, 2 panes, focus, background, and `command` argv all work; `env` param refused with `forbidden` (104 ms) | Partial: session, window, 2 panes, focus, background, and `command` argv all work; `env` param refused with `forbidden` (251 ms) |
| `send` | `send-text` (`paste: false`, `paste: true`, `submit: true`) verified via evaluated `printf` output (933 ms) | `send-text` (`paste: false`, `paste: true`, `submit: true`) verified via evaluated `printf` output (1171 ms) | `send-text` (`paste: false`, `paste: true`, `submit: true`) verified via evaluated `printf` output (585 ms) | `send-text` (`paste: false`, `paste: true`, `submit: true`) verified via evaluated `Write-Output` expression (1370 ms) |
| `keys` | `send-keys` accepts tmux key names `C-c`, `Escape`, `Up`, `Enter` directly (292 ms) | `send-keys` accepts `C-c`, `Escape`, `Up`, `Enter` directly (344 ms) | `send-keys` accepts `C-c`, `Escape`, `Up`, `Enter` directly (404 ms) | `send-keys` accepts `C-c`, `Escape`, `Up`, `Enter` directly (377 ms) |
| `capture` | `capture-pane` (`source: "visible"` and `"recent"`, `lines`, `trim: true`) (1 ms) | `capture-pane` (`visible` and `recent`, `lines`, `trim: true`) (12 ms) | `capture-pane` (`visible` and `recent`, `lines`, `trim: true`) (17 ms) | `capture-pane` (`visible` and `recent`, `lines`, `trim: true`) (10 ms) |
| `status` | Partial: `get-agent-state` + `get-window` (custom title and default `Terminal <id>` title) + `explain-agent-detect` (`app: zsh`); `agent_state_at` advances on repeated same state, not on typing (1645 ms incl. 1.1 s repeat-state check) | Partial: `get-agent-state` + `get-window` (custom title and default `Terminal <id>` title) + `explain-agent-detect` (`app: bash`); `agent_state_at` advances on repeated same state, not on typing (1686 ms) | Partial: `get-agent-state` + `get-window` (custom title and default `Terminal <id>` title) + `explain-agent-detect` (`app: zsh`); `agent_state_at` advances on repeated same state, not on typing (1709 ms) | Partial: `get-agent-state` + `get-window` (custom title and default `powershell.exe` title); `agent_state_at` advances on repeated same state, not on typing; foreground `app` is `not possible` (ConPTY cannot expose foreground process) (1777 ms) |
| `watch` | `subscribe` (`types: ["agent-state"]`) + `tuios subscribe --hosts` (314 ms) | `subscribe` (`types: ["agent-state"]`) over `open-host-connection` (16 ms) | `subscribe` (`types: ["agent-state"]`) over `open-host-connection` (15 ms) | `subscribe` (`types: ["agent-state"]`) over `open-host-connection` (14 ms) |
| `alive` | `get-window` + `list-windows` before and after `close-window` (12 ms) | `get-window` + `list-windows` before and after `close-window` (37 ms) | `get-window` + `list-windows` before and after `close-window` (57 ms) | `get-window` + `list-windows` before and after `close-window` (70 ms) |
| `rename` | `set-window` (`name`) and `rename-session` (9 ms) | `set-window` (`name`) and `rename-session` (47 ms) | `set-window` (`name`) and `rename-session` (53 ms) | `set-window` (`name`) and `rename-session` (344 ms) |
| `focus` | `focus-window` works detached (9 ms). `switch-session` returns `needs_client` when no TUI client is attached | `focus-window` works detached (51 ms). `switch-session` returns `needs_client` with no attached client | `focus-window` works detached (67 ms). `switch-session` returns `needs_client` with no attached client | `focus-window` works detached (89 ms). `switch-session` returns `needs_client` with no attached client |
| `close` | `close-window` closes one pane while keeping the session; `kill-session` closes the session and all panes (14 ms) | `close-window` and `kill-session` (36 ms) | `close-window` and `kill-session` (58 ms) | `close-window` and `kill-session` (119 ms) |
| `isCurrent` | `TUIOS_ENV=1`, `TUIOS_PANE_ID`, `TUIOS_SESSION` inside panes; `tuios whoami --json` returns `in_pane: false` outside and `in_pane: true` with `window_id` inside (168 ms) | `TUIOS_*` env vars and inside `whoami --json` match `window_id` (39 ms). Note: `whoami` run via `exec` returns `in_pane: true` with `window_id: "unknown"` because the daemon is an ancestor process | `TUIOS_*` env vars and inside `whoami --json` match `window_id` (58 ms). Same `exec` ancestor quirk as the Linux host | `TUIOS_*` env vars and inside `whoami --json` match `window_id`; outside `exec` returns `in_pane: false` (559 ms) |
| `split` | `split-window` (`side: "right"` and `"down"`, `focus: false`) returns distinct `window_id` addressable by `send-text`, `capture-pane`, `close-window` (93 ms) | `split-window` (`right` and `down`) + send/capture/close (143 ms) | `split-window` (`right` and `down`) + send/capture/close (190 ms) | `split-window` (`right` and `down`) + send/capture/close (1115 ms) |
| `adopt` | `list-windows` native `window_id` works with `get-window`, `capture-pane`, `get-agent-state` (6 ms) | `list-windows` native `window_id` works with `get-window`, `capture-pane`, `get-agent-state` (46 ms) | `list-windows` native `window_id` works with `get-window`, `capture-pane`, `get-agent-state` (47 ms) | `list-windows` native `window_id` works with `get-window`, `capture-pane`, `get-agent-state` (73 ms) |
| `find` | `list-sessions` + `list-windows` resolves main and separate sessions/windows by full name; absent names return null (6 ms) | `list-sessions` + `list-windows` resolves main and separate names (26 ms) | `list-sessions` + `list-windows` resolves main and separate names (40 ms) | `list-sessions` + `list-windows` resolves main and separate names (58 ms) |
| `epoch` | `hello.instance` (UUID) and `subscribe` ack `boot_id` (64-bit hex), both stable across reads (5 ms) | `hello.instance`, `subscribe.boot_id`, and `hosts[].instance` all present and stable (23 ms) | `hello.instance`, `subscribe.boot_id`, and `hosts[].instance` all present and stable (32 ms) | `hello.instance`, `subscribe.boot_id`, and `hosts[].instance` all present and stable (22 ms) |

### Key driver notes from the matrix

- **`put` and `files_roots`.** By default, a remote `tuios` daemon rejects `tuios cp` writes outside `~/Downloads/tuios` with exit code 4 (`forbidden`). The probe measures the full workaround: copy to `<host>:` (`~/Downloads/tuios`), move to `<projects>` via `exec` (`mv -f` on POSIX, `Move-Item` on Windows), read back to verify bytes, and remove. Alternatively, the host owner can add `<projects>` to `files_roots` in `[hosts.<controller>]` in the remote `tuios` `config.toml`. On macOS, starting the daemon from inside the desktop session (required for Keychain-backed HTTPS clones) can inherit a parent TCC boundary that blocks `~/Downloads/tuios` with `Operation not permitted`; adding `<projects>` to `files_roots` in `[hosts.<controller>]` in `~/Library/Application Support/tuios/config.toml` routes `tuios cp` directly to `<projects>` and avoids `~/Downloads`.
- **macOS desktop session requirement.** On macOS, start the `tuios` daemon from inside the desktop session (for example from a local terminal or a Rex pane running in the GUI session), never over SSH. A daemon started over SSH runs outside the desktop login session and cannot read the macOS Keychain, so `gh auth status` reports an invalid token and HTTPS `git clone` fails for private repositories.
- **Remote `open` and `env`.** Remote daemons refuse the `env` parameter on `new-session`, `new-window`, and `split-window` with `forbidden`. On POSIX remotes, `Pane.run` already passes environment variables in the shell text, or `command` can wrap `["env", "K=V", ...argv]`. On the Windows host (`Pane.argv`), a non-empty `Pane.env` must wrap the launch command (for example via PowerShell `-EncodedCommand`).
- **`status` and `agent_state_at` (`changedAt` vs `activeAt`).** `get-agent-state` returns `agent_state_at` (Unix nanoseconds on the host clock) and `evidence_age_ms` (milliseconds since the last report). Repeating `set-agent-state working` advances `agent_state_at` on all four hosts, while typing into the pane with `send-text` does not move it. Because neither `get-agent-state` nor `list-agents` exposes a separate "state began at" timestamp (verified in the Step 0 measurement below), the stateless driver sets `changedAt = activeAt = agent_state_at` (truncated to whole seconds); `changedAt` moves when `tuios` reports the same state again. Host `now` is derivable on the host's own clock as `agent_state_at + evidence_age_ms * 1e6` when `agent_state_at > 0`, or from `exec` when no state has been reported yet. For pane titles, unnamed windows default to `Terminal <short-id>` on POSIX and `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe` on Windows, while named windows return the custom `name`.
- **`adopt` and `find` (Audit S9).** Because the probe must not touch unrelated user sessions, `adopt` and `find` open a separate `probe-54-<runId>-*` session independent of the main probe session and resolve it by native `window_id` and by full session/window name via `list-sessions` and `list-windows`. The daemon exposes all sessions and windows uniformly through those verbs regardless of which client opened them, so `merge` and `remove` can focus a target branch's window before closing the lane.
- **`epoch` (Audit S11).** Both `hello.instance` and `subscribe.boot_id` identify the daemon lifecycle without restarting any server. Note that `tuios daemon upgrade` preserves `boot_id` across a live upgrade while a full restart generates a new `boot_id` and `instance`.

## Tools on the `exec` PATH

`lane` relies on `git`, `gh`, and `node` being reachable on the `PATH` that `driver.exec` sees. Measured by `bun tools/lane-probe/tuios.mjs` against each host's running default `tuios` daemon:

| Host | `git` | `gh` | `node` | `gh auth status` | `git ls-remote` (`<parity-repo>`) | What to change |
| --- | --- | --- | --- | --- | --- | --- |
| the controller | ok (10 ms) | ok (10 ms) | ok (9 ms) | ok (711 ms) | ok (758 ms) | Nothing. Daemon inherits interactive `PATH`. |
| the Linux host | ok (8 ms) | ok (8 ms) | missing (exit 127) | ok (879 ms) | ok (1202 ms) | `node` lives in `~/.local/share/mise/shims` (and `~/.nvm`), which is omitted from the non-interactive SSH daemon `PATH`. Add `~/.local/share/mise/shims` to the daemon's `PATH` (for example via a symlink in `/usr/local/bin` or a systemd user environment drop-in) or restart the daemon with that directory on `PATH`. |
| the macOS host | ok (16 ms) | missing (exit 1) | missing (exit 1) | fail (exit 127, `gh` not on `PATH`) | fail (exit 128, `gh` credential helper not on `PATH`) | Measured on the earlier SSH-started daemon (`PATH` contained only `~/.cargo/bin:/usr/bin:/bin:/usr/sbin:/sbin`, missing `gh` and `node` in `~/.local/bin` and agent CLIs in `/opt/homebrew/bin`). Start `tuios` from inside the macOS desktop session (not over SSH) with `~/.local/bin` and `/opt/homebrew/bin` on `PATH` so `gh` and HTTPS `git clone` can access the macOS Keychain. |
| the Windows host | ok (379 ms) | ok (458 ms) | ok (446 ms) | ok (1143 ms) | ok (1730 ms) | Nothing when running under the Task Scheduler `InteractiveToken` service (see question 4 for SSH-started vs Rex-pane-started vs service behavior). |

## Answers to required driver questions

### 1. Running a command to completion on another host

Yes. The protocol v1 `exec` verb over `open-host-connection` (and the CLI wrapper `tuios run --host <host> [--cwd <dir>] [--timeout <ms>] -- <line>`) runs a command to completion without opening a pane. It returns the exit code (124 on timeout, 128 plus signal number on signal), `duration_ms`, and base64-encoded `stdout` and `stderr` (up to 1 MiB per stream).

There is one contract gap and workaround:

- The `exec` verb takes a single shell `line` string and no `env` object, whereas `LaneDriver.exec` takes an `argv` array and an `env` map.
- On POSIX hosts, `tuios` runs `sh -c <line>`. Prefixing with `env KEY='VALUE' ...` and single-quoting every argument is cheap (89 to 348 ms in the probe, including multiple check commands).
- On the Windows host, `tuios` calls Go's `exec.Command("cmd", "/c", line)`, which escapes every `"` into `\"` before `cmd.exe` parses the line. That breaks `set "K=V"` and double-quoted arguments. Wrapping `env` assignments and `& 'cmd' 'arg'...; exit $LASTEXITCODE` into `powershell -NoProfile -NonInteractive -EncodedCommand <utf16le-base64>` avoids all quotes and `cmd.exe` metacharacters, passes arbitrary arguments and environment variables verbatim, preserves separate stdout/stderr streams, and returns the exact exit code. Its cost is PowerShell startup latency: roughly 380 to 970 ms per call (versus ~140 ms for a quote-free `cmd /c` call).

### 2. Event stream vs polling for status

`tuios` provides a live event stream via the `subscribe` verb (and `tuios subscribe --types agent-state [--hosts]`). It does not require polling for state changes.

- Connecting sends an ack with `boot_id` and `seq`.
- State transitions arrive as `agent-state` JSON events in 14 to 16 ms on remote hosts.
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

Yes. The controller reaches the Windows host directly through `tuios` (~4 to 7 ms RTT, protocol v1). As shown in the matrix above, **15 of 18 `LaneDriver` operations pass in full and 3 are partial** (`put` requires `<host>:` + `Move-Item` via `exec` unless `files_roots` allows `<projects>`, `open` refuses remote `env` with `forbidden`, and `status` advances `agent_state_at` on repeated identical states and cannot read foreground `app` under ConPTY).

Reaching the Windows host and running GitHub commands there depends on two Windows-specific setup facts:

1. **Explicit `--command tuios` when adding the host.** Without `--command`, `tuios hosts add` probes the remote machine over SSH with `sh`, which fails on Windows OpenSSH because the default shell is PowerShell where `sh` does not exist. Adding the host with `--command tuios` skips the `sh` probe and connects directly.
2. **Windows daemon logon context controls Credential Manager access (`gh` and `git`).** Always pass `GIT_TERMINAL_PROMPT=0` on every `git` call on the Windows host so a credential failure exits immediately rather than hanging. Three daemon launch modes were measured (the first two in standalone targeted runs using isolated named `--server` daemons that were stopped and deleted afterward; on the third, `exec` was measured by `bun tools/lane-probe/tuios.mjs` while the pane check and keyring confirmation came from a standalone targeted run inside a `probe-54-*` pane that was removed afterward):

| How the Windows `tuios` daemon was started | `gh auth status` | `GIT_TERMINAL_PROMPT=0 git ls-remote <parity-repo> HEAD` | Persistence and notes |
| --- | --- | --- | --- |
| Over SSH (network logon, isolated named server; standalone run) | Fail, exit 1 (530 ms via `exec`, same in pane): `The token in default is invalid.` (cannot read Windows Credential Manager keyring) | Fail, exit 128 (764 ms via `exec`, same in pane): `Unable to persist credentials with the 'wincredman' credential store`, `terminal prompts disabled` | Also terminated by Windows OpenSSH when the SSH session closes. |
| Inside a Rex session pane on the Windows host (interactive logon, isolated named server; standalone run, both sessions removed afterward) | Pass, exit 0 (943 ms via `exec`, exit 0 in pane, keyring active) | Pass, exit 0 (1334 ms via `exec`, exit 0 in pane) | Works because the Rex server already runs in an interactive user logon, but requires keeping a Rex session/pane alive to host it. |
| Task Scheduler user service (`tuios daemon install-service`, `<LogonType>InteractiveToken</LogonType>` via `conhost.exe --headless`) | Pass, exit 0 (1143 ms via `exec` in probe; standalone pane run confirmed exit 0 and keyring active) | Pass, exit 0 (1730 ms via `exec` in probe; standalone pane run confirmed exit 0) | Already installed on the Windows host. Needed by anyone running `tuios` as a persistent, standalone daemon on Windows reachable from the controller without relying on Rex. |

### 5. Agent CLI first-start behavior in a new worktree

Measured in a standalone targeted run (not part of `tools/lane-probe/tuios.mjs`) on the controller by creating a fresh temporary git repository and linked worktree, starting each installed agent CLI inside a `tuios` pane (`new-window --cwd <worktree> -- <cli>`), waiting 6 s without sending input, and capturing the screen, `get-agent-state`, and `explain-agent-detect`. Every temporary session and worktree was removed afterward.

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

## Driver implementation notes (unit 13)

`plugins/pstack/skills/lane/scripts/lib/drivers/tuios.mjs` implements all 19 required `LaneDriver` methods over the `tuios` protocol version 1 Unix socket (`$TUIOS_SOCKET`, or `daemon.socket` from `tuios whoami --json`) with `open-host-connection` for remote hosts. The driver invokes the `tuios` binary directly with `shell: false` only for `whoami --json` and `cp --json --conflict replace`.

### `OpenOpts` approximations and platform workarounds

- **`Pane.size`.** `tuios` `split-window` accepts `ratio` as an integer percentage from 1 to 99 and does not accept fixed column or row cell counts. When a pane specifies `percentage`, the driver passes `ratio` clamped to 1 through 99. When a pane specifies only `size`, the driver uses an even split and never fails the lane.
- **Workspace cap of 9 per session and reserved names.** Each `tuios` session holds workspaces 1 through 9. In `session` mode, windows above index 9 share workspace 9, and the encoded reference stores all created `paneIds` so operations follow the lane by pane ID even after a session rename. In `window` mode, the driver picks an empty workspace (honoring `after: "current"` or `"last"`), names that workspace with `set-workspace-name`, and tracks every pane ID in the opaque reference so `close` removes only that lane's panes. When no `TUIOS_SESSION`, `defaultSession`, or `group` is configured, `window` mode uses a dedicated internal host session named `"__lane_window_host__"`. Any name starting with `"__lane_"` is reserved for internal containers: `open` rejects it with `LaneError("error", ...)` and `find` skips it as a session match. In `find`, a pure two-pass lookup (`findInListing`) checks exact window (`custom_name` or `name`, never `display_name` or `title`) and workspace names first, and only then matches non-reserved session names, so a window-mode lane sharing its container's name never resolves to the container session. When all 9 workspaces are occupied, the driver creates the panes on the current workspace and still tracks every created pane ID.
- **`OpenOpts.parentSession`.** In `window` mode, a non-empty `parentSession` string targets that exact session name (`s.name === parentSession`, never matching by session ID alone). The driver reuses the session if it exists, or creates it with `new-session` if it does not. Window-mode precedence is `parentSession`, then `group`, then `TUIOS_SESSION`, then `defaultSession`, then `"__lane_window_host__"`. Omitting `parentSession` or passing `null` or `""` preserves default window-mode selection and never sticks to a previous named `parentSession`. In `session` mode, `open` rejects a non-empty `parentSession` with `LaneError("error", ...)` before any transport call, and accepts `undefined`, `null`, and `""`. `open` also rejects values other than a string or `null`, strings containing NUL bytes, strings with leading or trailing whitespace (including `U+0085` NEXT LINE and whitespace-only strings), and names starting with the reserved `"__lane_"` prefix before any transport call. The driver passes `parentSession` only as a JSON parameter (`name` on `new-session` and `session` on `new-window`), never interpolated into a shell command string. When `focus` is `true` with an explicit `parentSession`, `open` calls `switch-session` and tolerates `needs_client` when headless. The returned `window` reference records `session` as the resolved session name so callers can store where the window landed without cross-call state in the driver.
- **Window-mode race retries and partial `open` rollback.** In `window` mode, target session acquisition, `list-workspaces`, and first-pane creation run in a bounded three-attempt retry loop with no cross-call state. If `new-session` fails with `session_exists`, the driver lists sessions again and reuses the matching session name without marking the session as newly created, or retries if that session already vanished. If `list-workspaces`, `set-workspace-name`, or `new-window` for the first pane fails with `session_not_found`, the driver retries from session resolution. When `open` fails after acquiring a session and is not retrying a first-pane `session_not_found` race, it performs best-effort rollback before rethrowing. In `session` mode it removes the session it created. In `window` mode it closes its panes and clears any now-empty dedicated workspace names it set. Before removing a parent it created, it checks that the parent is empty and detached. Rollback uses the current name of the created session when its ID appears in the listing. If the ID cannot be found and the original name is absent or belongs to another ID, rollback skips removal. If the lookup fails, session-mode rollback removes the session by its original name. Window-mode rollback leaves the parent in place.
- **`OpenOpts.focus: false` with `Pane.focus` or `Pane.zoom`.** `focus-window` switches the session's active workspace, and `zoom-window` focuses the zoomed pane. When `OpenOpts.focus` is `false` on an existing session, the driver skips `focus-window`, `zoom-window`, and `switch-session` so the caller's view does not move. When `open` creates a new session with `OpenOpts.focus: false`, the driver applies an explicit `Pane.focus` or `Pane.zoom` inside the new session without calling `switch-session`.
- **`switch-session` without an attached client.** `switch-session` returns `needs_client` when no TUI client is attached. Both `open` (with `focus: true`) and `focus` tolerate `needs_client` so headless lanes never fail.
- **Remote `open` and `split` environment variables.** Remote `tuios` daemons reject the `env` parameter on `new-window` and `split-window` with `forbidden`, and every daemon rejects `TUIOS_*`, `TMUX`, and `TMUX_PANE`. The driver strips those reserved keys on all hosts. On remote hosts, `Pane.argv` wraps POSIX commands with `["env", "K=V", ...argv]` (adding a `/bin/sh -c` `PATH=/dev/null exec --` probe with `exec -- "$@"` / `exec "$@"` fallback when `argv[0]` contains `=` or starts with `-` so `env` and both `bash` and `dash` `exec` handle the executable safely even if `PATH` is overridden or contains a `--` binary or `./--` exists in CWD) and Windows commands with `powershell -NoProfile -NonInteractive -EncodedCommand`; `Pane.run` and default-shell panes prefix shell environment assignments before running the command.
- **Shell readiness.** For zsh on POSIX hosts with automatic shell integration, the driver waits up to 30 seconds for `get-window.at_prompt`. Tuios omits that field until it sees the shell's first OSC 133 mark. An explicit `at_prompt` value also identifies a shell that reports marks. Bash needs version 4.4 or later for automatic marks, and tuios reports only its name. For bash and other shells without a reported mark, the driver keeps its previous wait of 200 ms after first output or four seconds overall. A failed readiness probe ends that settle wait and the driver submits the command. While waiting for a prompt mark, the driver retries failed probes until it sees the mark or reaches the deadline. The timeout reports whether the last probe failed or the shell reported no prompt mark. A missing window, pane or session fails startup on either path. Each pane receives its start command as soon as its own shell is ready. A zsh profile that suppresses tuios’s automatic shell integration can prevent the first prompt mark and cause a timeout. The driver reports the stalled window and cleans up the failed open or split. A ready sibling may already have run its command.
- **Non-POSIX shells on `Pane.run`.** The driver reads the session's `shell` from `list-windows`, wraps commands for non-POSIX Unix shells (`fish`, `nu`, `csh`, `tcsh`, escaping `!` and embedded newlines for `csh`/`tcsh`) in `sh -c`, and submits them without bracketed paste.
- **`send` and `keys` against `needs_input` panes and non-paste submit.** Both `send` and `keys` pass `allow_blocked: true` so calls from inside a `tuios` pane holding the `respond` grant can answer prompts or send interrupts to a `needs_input` pane. The `tuios` `send-text` verb with `submit: true` always wraps the payload in bracketed paste delimiters even when `paste` is `false`, so for `paste: false`, the driver sends `send-text` with `paste: false, submit: false` and follows with `send-keys` `"Enter"` when `submit` is `true`.
- **`put` missing parents and remote `files_roots`.** `tuios cp --json --conflict replace` writes a part file and renames atomically, but fails with `no_file` when the parent directory does not exist. The driver creates missing parent directories and retries once. When a remote daemon rejects a direct destination with `forbidden` (exit 4), the driver stages the file to `<host>:` (`~/Downloads/tuios/`), copies it to a sibling temporary file beside `hostPath` via `exec`, atomically replaces `hostPath`, and deletes the staged file.
- **`exec` timeouts.** The `tuios` `exec` verb sets `timed_out: true` and returns exit code 124 on timeout. The driver throws `LaneError("error", ...)` on timeout so an `exec` timeout never surfaces as `LaneError("timeout")` or exit code 124.

### `epoch` and `resurrect`

`epoch(host)` calls `hello` and returns `hello.instance` (a daemon UUID), falling back to the `subscribe` ack `boot_id` if `hello.instance` is absent. Both values stay stable while the daemon runs and change after a full daemon restart, while live `tuios daemon upgrade` preserves the daemon lifecycle. `resurrect` therefore reopens a lane only after a full daemon restart.

### Stateless architecture (Rules 1–6)

`drivers/tuios.mjs` follows six stateless rules so any sequence of calls behaves identically whether run on one driver instance or a fresh `createDriver()` per call:

1. **No memory across calls.** `createDriver` retains only `hostOsCache` and `remoteClockOffsetCache`. It keeps no per-window state map, no session-rename alias map, and no session-role sets.
2. **One reply, one observation.** Pure `buildObservation({ stateRes, win, detect, hostNowMs })` turns a single `get-agent-state` / `get-window` / `explain-agent-detect` reply tuple into one `AgentObservation` (or `null` at a shell prompt). `changedAt` and `activeAt` both come from `agent_state_at` truncated to whole seconds (so `changedAt` moves when `tuios` reports the same state again), and `changedAt <= activeAt <= now` holds on every non-null observation.
3. **Events are wake-ups.** `watch` subscribes without a `session` filter so mid-watch renames still wake up on `ev.window === ref.windowId`. It ignores event `state`, `new_state`, `time`, `agent_state_at`, and `session` payloads; every matching wake-up (or global/session event with no window ID, such as `gap` or `session-closed`) triggers a serialized `readStatus` refresh (at most one in flight and one pending) with duplicate observations suppressed and a 2 s safety liveness poll (`watchLivenessPollMs`).
4. **A lane's identity is its pane IDs.** Session-mode `open`, `find`, and `adopt` refs include `paneIds` alongside `windowId`. Window-targeted methods try `ref.session` first and fall back to `findSessionForRef(ref)` (scanning `list-sessions` + `list-windows` for any pane ID in `ref`) on not-found; session-level operations (`close`, `rename`, `focus`, and `alive` on `session` refs, plus `isCurrent`) always resolve via `findSessionForRef(ref)` so a stale `ref.session` hint whose name was reused for a new lane never touches the new lane, and a multi-pane `session` ref stays alive and focusable via its surviving sibling panes if its primary pane closes. `isCurrent` checks strict `ref.paneIds` membership only and never trusts `TUIOS_SESSION` or workspace co-location.
5. **Pure narrowest-match-first `find`.** `find` lists sessions in host-preference order, fetches each session's windows and workspaces, and delegates to pure `findInListing(host, name, listing)`: Pass 1 matches exact window (`custom_name` or `name`, never `display_name` or `title`) or workspace names; Pass 2 matches exact non-reserved session names.
6. **Reserved names.** The `__lane_` prefix (`__lane_window_host__`) is reserved for internal window-host containers: `open` rejects any `opts.name` starting with `__lane_` in both window and session modes, and `findInListing` skips `__lane_*` sessions in Pass 2.

### Step 0 real-tuios state timestamp and repeat-event measurements

Measured directly against real `tuios` `0.13.3` on the controller in a scratch `probe-62-step0` session before finalizing Rule 2:

1. **Synthetic repeated-state probe** (`working`, wait 2 s, `working`, wait 2 s, `done`, wait 2 s, `done`):
   - **Step 1 (`working`):**
     - `get-agent-state`:
       ```json
       {"activity":"working","agent_session_id":"","agent_state_at":1796797786053232000,"blocked_by":"","confidence":"none","draft_held":false,"evidence_age_ms":13,"harness_id":"","identity":"","message":"","meta":{},"needs_you":false,"program_status":[],"queued":0,"quiet":false,"ready":false,"reason":"","settled":false,"source":"report","state":"working","subagent_list":[],"subagents":0,"success":true,"waits_on":"","window_id":"6bbf8697-97ae-4cba-89ea-87a4e722b63d"}
       ```
     - `list-agents` row:
       ```json
       {"agent_session_id":"","agent_state_at":1796797786053232000,"blocked_by":"","completion_seq":0,"confidence":"none","context":null,"cwd":"<worktree>","draft_held":false,"evidence_age_ms":27,"finished_unread":false,"focused":true,"foreground":"","group":"","harness_id":"","identity":"","last_heard_at":1796797786053232000,"last_state":"working","limit_resets":"","message":"","meta":{},"name":"Terminal 6bbf8697","needs_you":false,"program_status":[],"protocol":"","queued":0,"quiet":false,"ready":false,"reason":"","seen":0,"session":"probe-62-step0","settled":false,"source":"report","state":"working","subagent_list":[],"subagents":0,"unread":0,"waits_on":"","window_id":"6bbf8697-97ae-4cba-89ea-87a4e722b63d","workspace":1}
       ```
   - **Step 2 (`working` after 2 s):**
     - `get-agent-state`: `agent_state_at: 1796797788109173000`, `evidence_age_ms: 19`, `state: "working"` (same shape; `agent_state_at` advanced by 2.056 s).
     - `list-agents` row: `agent_state_at: 1796797788109173000`, `last_heard_at: 1796797788109173000`, `evidence_age_ms: 36`, `state: "working"`, `last_state: "working"`.
   - **Step 3 (`done` after 2 s):**
     - `get-agent-state`: `activity: "resting"`, `agent_state_at: 1796797790161329000`, `evidence_age_ms: 13`, `ready: true`, `state: "done"`.
     - `list-agents` row: `agent_state_at: 1796797790161329000`, `last_heard_at: 1796797790161329000`, `completion_seq: 1`, `evidence_age_ms: 27`, `finished_unread: true`, `ready: true`, `state: "done"`, `last_state: "done"`.
   - **Step 4 (`done` after 2 s):**
     - `get-agent-state`: `activity: "resting"`, `agent_state_at: 1796797792204015000`, `evidence_age_ms: 13`, `ready: true`, `state: "done"`.
     - `list-agents` row: `agent_state_at: 1796797792204015000`, `last_heard_at: 1796797792204015000`, `completion_seq: 1`, `evidence_age_ms: 26`, `finished_unread: true`, `ready: true`, `state: "done"`, `last_state: "done"`.
   - **Finding:** Neither `get-agent-state` nor `list-agents` carries a separate "state began at" timestamp; `agent_state_at` (and `last_heard_at` in `list-agents`) advances on every repeat report. Rule 2 therefore stands as `changedAt = activeAt = agent_state_at`, and `changedAt` moves when `tuios` reports the same state again.

2. **Real agent turn (`claude` in `probe-62-step0`) under `subscribe { types: ["agent-state"] }` plus 120 s idle window:**
   - **Startup:** 1 event (`idle`), 0 same-state repeats.
   - **Turn:** 2 events (`working` at `time: 1796797827191479000`, `done` at `time: 1796797831064072000`), 0 same-state repeats. `get-agent-state` immediately after the turn reported `agent_state_at: 1796797831064047000` (25 us earlier than the event `time`).
   - **Two idle minutes (120 s):** 0 events, 0 repeats (0 `done` repeats while idle). `get-agent-state` at the end of the idle window kept `agent_state_at: 1796797831064047000` with `evidence_age_ms: 120159`.

### `status`, `watch`, and time resolution

- **Whole-second timestamps on the host clock (Rule 2).**
  - Every `status` read and `watch` refresh constructs its `AgentObservation` via pure `buildObservation({ stateRes, win, detect, hostNowMs })` from a single RPC reply tuple.
  - `changedAt` and `activeAt` both come from `get-agent-state.agent_state_at` (Unix nanoseconds on the host clock) truncated to whole seconds, or `null` when the pane has reported no state (`state: "none"` or `agent_state_at <= 0`). When `tuios` reports the same state again with a newer `agent_state_at`, `changedAt` moves with `agent_state_at`.
  - `now` is derived on the host clock as `floor(agent_state_at / 1e6) + evidence_age_ms` whenever `agent_state_at > 0` and `evidence_age_ms` is present (also updating `remoteClockOffsetCache`). For non-`unknown` observations without `evidence_age_ms`, `readStatus` uses the local clock (floored by `agent_state_at` in `buildObservation`) without reading `remoteClockOffsetCache`. Only `unknown` observations (`state: "none"` or `agent_state_at <= 0`) on remote hosts read `remoteClockOffsetCache` or perform a one-shot clock probe via `exec`. `buildObservation` floors `now` at `max(derivedNowMs, stateAtMs)` and truncates to whole seconds so `changedAt <= activeAt <= now` always holds.
- **Foreground detection and `null` status.** On POSIX hosts, `explain-agent-detect` reports the foreground process (`process.comm`, `process.argv0`, `process.exe`); when the foreground process is a shell, `status` returns `null`, and otherwise sets `app` from the process name. On Windows (ConPTY), `explain-agent-detect` returns no foreground process, so `app` is omitted and `status` returns `null` when `get-window.at_prompt` is `true` or the detector verdict reports the shell prompt.
- **`statusMany` omitted.** `tuios` exposes `get-agent-state`, `get-window`, and `explain-agent-detect` per window with no multi-session targeted status RPC that avoids listing every session on the daemon. `drivers/tuios.mjs` omits optional `statusMany` so callers call `status` per session.
- **`watch` event stream (Rule 3).** `watch` first verifies the lane is live via `findSessionForRef(ref)`, then subscribes over the protocol v1 socket to `agent-state`, `window-closed`, `window-exit`, `session-closed`, `command-finished`, `prompt`, and `gap` events without a `session` filter. Events act strictly as wake-ups filtered by window ID (`ev.window === ref.windowId`, or events with no window ID); each wake-up schedules a serialized `readStatus` refresh (at most one in flight and one pending) with a bounded 2 s liveness poll (`watchLivenessPollMs`) so non-OSC-133 shells (such as `/bin/sh`) still emit `null` when a child exits. `watch` suppresses duplicate observations, emits `null` once when `readStatus` returns `null`, aborts immediately on `AbortSignal`, and rejects with `LaneError` if the stream drops unexpectedly while the agent is still alive.

### `reportsState(kind)`

`reportsState(kind)` returns `true` for the `AgentLaunch.kind` values whose state `tuios` `0.13.3` reports in the probe:

- **Full hook-backed harnesses (12):** `claude`, `codex`, `copilot`, `gemini`, `omp`, `opencode`, `pi`, `amp`, `cursor-agent`, `kilo`, `kimi`, `qwen`.
- **Program or screen-rule harnesses verified in the probe (2):** `agy`, `grok`.

All other kinds (`vibe`, `muse`, `kiro-cli`, and unknown strings) return `false`.

### Controller conformance result

Verified on the controller against `tuios` `0.13.3` via `bun test tests/lane-driver-tuios.test.mjs`:

- Pure helpers, fake-transport, mock-socket, and Overseer Ruling 2 stateless-rule unit tests (Rules 1–6, asserting `changedAt <= activeAt <= now` on every non-null observation): 42 passed, 0 failed.
- Real-tuios `conformance()` suite inside an isolated `probe-247-*` session (with `readFocus`, `readParentSession`, live `set-agent-state` `triggerState`, `unreachableSession`, `scriptedAdoptId`, and `changedAt <= activeAt <= now` assertions on every `status` and `watch` observation) plus live `watch()` and shell-exit `waitFor()`, live Rules 1 and 4 rename and name-reuse, live pane-membership `isCurrent` and surviving 2-pane session, live Rule 1 stateless `parentSession`, and live concurrent `parentSession` open tests: 6 passed (23 of 23 conformance cases passed, 0 failed, 0 skipped), 0 failed, with 0 leftover `probe-247-*` sessions verified afterward (`tuios ls --json` returns `[]`).
