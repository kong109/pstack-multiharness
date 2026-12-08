# Herdr driver probe

This reference records what `herdr` supports on all four lane hosts and how each `LaneDriver` operation maps to `herdr` commands. The `herdr` driver is written from these measurements.

Regenerate the live probe matrix with:

```sh
bun tools/lane-probe/herdr.mjs
```

When a remote host's default session has active user workspaces (as on the Windows host during this probe), pass `--machine-override <role>=<isolated-machine-label>` to target a temporary named session instead.

## Releases before and after

The controller ran `herdr 0.9.5` (stable, protocol 22) at the start of unit 6. Unit 6 installed `herdr 0.9.5` on the Linux host and the macOS host, started their servers, and registered both hosts as saved `herdr` machines.

| Host | OS | Before | After | Protocol | Notes |
| --- | --- | --- | --- | --- | --- |
| the controller | macOS (arm64) | `0.9.5` (stopped) | `0.9.5` (running) | 22 | Local default server started with no prior active sessions. |
| the Linux host | Linux (x86_64) | not installed | `0.9.5` (running) | 22 | Installed via official release manifest and registered with `herdr machine add`. |
| the macOS host | macOS (arm64) | not installed | `0.9.5` (running) | 22 | Installed via official release manifest and registered with `herdr machine add`. |
| the Windows host | Windows (x86_64) | `0.9.4-preview.2026-10-14-fbd2ae23927f` (running) | `0.9.4-preview.2026-10-14-fbd2ae23927f` (running) | 22 | Default server had active sessions, so restart and upgrade were skipped. Probed in an isolated `probe-55-*` named session that was stopped and deleted afterward. Compatible with controller protocol 22. |

The Linux host and the macOS host were added to the local hosts table (`~/.config/lane/config.yaml`) under their `herdr:` keys, joining the Windows host's existing `herdr:` entry.

## LaneDriver operation matrix

Every cell below comes from a live run of `tools/lane-probe/herdr.mjs` across all four hosts. On remote hosts, every `herdr` command runs with the global prefix `herdr --machine <host>`. Timings are wall-clock durations for the full operation probe (which includes setup and verification sub-calls where noted).

| Operation | the controller | the Linux host | the macOS host | the Windows host |
| --- | --- | --- | --- | --- |
| `available` | `herdr api snapshot` and `herdr status --json` (14.8 ms) | `herdr --machine <host> api snapshot` and `herdr machine status <host> --json` (1064.3 ms) | `herdr --machine <host> api snapshot` and `herdr machine status <host> --json` (718.3 ms) | `herdr --machine <host> api snapshot` and `herdr machine status <host> --json` (10021.5 ms) |
| `exec` | `not possible` natively (no exec RPC). Workaround via `pane run` with split start/end sentinels, `pane wait-output`, and `pane read` captured argv, `--env`, stdout, and exit code 42 (1140.6 ms). | `not possible` natively. Same `pane run` sentinel workaround succeeded (2350.6 ms). | `not possible` natively. Same `pane run` sentinel workaround succeeded (1429.4 ms). | `not possible` natively. Same PowerShell `pane run` sentinel workaround succeeded (12142.9 ms). |
| `put` | `not possible` natively (no file-transfer RPC). Workaround via base64 `pane run` wrote, verified, and deleted a temp file (116.4 ms). | `not possible` natively. Same base64 `pane run` workaround succeeded (1261.3 ms). | `not possible` natively. Same base64 `pane run` workaround succeeded (766.9 ms). | `not possible` natively. Same PowerShell `[Convert]::FromBase64String` `pane run` workaround succeeded (6418.4 ms). |
| `open` | Partial. `workspace create` (session), `tab create` (window), `pane split` (two panes), `--focus`, and `--no-focus` all work (661.4 ms). Direct `Pane.argv` launch is `not possible` because create commands always start the host shell. | Partial. Same commands work (4300.4 ms). Direct `Pane.argv` launch is `not possible`. | Partial. Same commands work (3288.1 ms). Direct `Pane.argv` launch is `not possible`. | Partial. Same commands work (26184.0 ms). Direct `Pane.argv` launch is `not possible` because panes open `pwsh.exe` and require `pane run` or `agent start`. |
| `send` | Partial. `herdr pane send-text <pane> <text>` plus `herdr pane send-keys <pane> enter` delivers single-line and raw multiline text (240.5 ms). `pane send-text` has no bracketed-paste flag. `herdr agent prompt` handles bracketed paste for recognized agents. | Partial. Same commands work (2350.5 ms). `pane send-text` has no bracketed-paste flag. | Partial. Same commands work (1316.1 ms). `pane send-text` has no bracketed-paste flag. | Partial. Same commands work (15438.9 ms). `pane send-text` has no bracketed-paste flag. `agent prompt` handles paste framing on Windows. |
| `keys` | `herdr pane send-keys <pane> <keys...>` with tmux translation (`Enter` to `enter`, `Escape` to `esc`, `C-c` to `ctrl+c`, `C-d` to `ctrl+d`, `BSpace` to `backspace`, `Up` to `up`). `ctrl+c` interrupted a 30 s sleep in 370.0 ms (508.8 ms total). | Same command works. `ctrl+c` interrupted a 30 s sleep in 1383.1 ms (3844.3 ms total). | Same command works. `ctrl+c` interrupted a 30 s sleep in 998.8 ms (2177.4 ms total). | Same command works. `ctrl+c` interrupted a 30 s sleep in 6699.0 ms (20942.7 ms total). |
| `capture` | `herdr pane read <pane> --source recent-unwrapped --lines 50` (plain text on stdout) and `--format ansi` (ANSI escapes preserved) both work (122.7 ms). | Same command works (1351.9 ms). | Same command works (810.2 ms). | Same command works (8545.1 ms). |
| `status` | Partial. `pane get`, `agent get`, and `pane process-info --pane <pane>` return `state`, `title`, and foreground `app` (`zsh`), and `agent get` returns `agent_not_found` on a shell pane (17.8 ms). `changedAt`, `activeAt`, `now`, and `error` state are `not possible` from the server. | Partial. Same commands work (`bash` foreground app, 1333.4 ms). Missing `changedAt`, `activeAt`, `now`, and `error` state. | Partial. Same commands work (`zsh` foreground app, 468.0 ms). Missing `changedAt`, `activeAt`, `now`, and `error` state. | Partial. Same commands work (`pwsh.exe` foreground app, 8476.5 ms). Missing `changedAt`, `activeAt`, `now`, and `error` state. |
| `watch` | JSON-RPC `events.subscribe` over the local Unix socket (`herdr.sock`) works and delivers live events (215.3 ms with a live `tab_renamed` event on the follow-up run after adding the `tab.renamed` trigger; 2502.2 ms timeout before that fix). | Partial. Protocol 22 includes `events.subscribe` and `events.wait`, but `herdr --machine <host>` exposes only single-shot `pane wait-output` and `agent wait` (470.6 ms on the four-host run, 549.7 ms on the follow-up run). | Partial. Same single-shot CLI waits over `--machine` (245.8 ms). | Partial. Same single-shot CLI waits over `--machine` (4040.5 ms). |
| `alive` | `herdr pane get <pane>` succeeds while open and returns `pane_not_found` after close (51.4 ms). | Same command works (1370.8 ms). | Same command works (886.1 ms). | Same command works (8360.8 ms). |
| `rename` | `herdr workspace rename`, `herdr tab rename`, and `herdr pane rename` update labels in `get` and `list` (31.5 ms). | Same commands work (2817.3 ms). | Same commands work (839.7 ms). | Same commands work (14992.5 ms). |
| `focus` | Partial. `workspace focus <ws>` and `tab focus <tab>` work (31.8 ms). CLI `pane focus` accepts only `--direction`, not a pane ID. `agent focus <pane>` accepts a pane ID for agent panes, and the socket RPC includes `pane.focus`. | Partial. Same behavior (2115.7 ms). | Partial. Same behavior (711.8 ms). | Partial. Same behavior (13218.9 ms). |
| `close` | `herdr pane close <pane>`, `herdr tab close <tab>`, and `herdr workspace close <ws>` remove targets from `list` (202.5 ms). | Same commands work (2720.7 ms). | Same commands work (1972.3 ms). | Same commands work (18674.9 ms). |
| `isCurrent` | Panes inherit `HERDR_ENV=1`, `HERDR_WORKSPACE_ID`, `HERDR_TAB_ID`, and `HERDR_PANE_ID`, and `herdr pane current --current` resolves the calling pane (116.9 ms). | Same environment variables and `herdr pane current --current` match (796.5 ms). | Same environment variables and `herdr pane current --current` match (812.5 ms). | Same environment variables and `herdr pane current --current` match (6143.8 ms). |
| `split` | `herdr pane split <pane> --direction right --ratio 0.5 --cwd <cwd> --env K=V --no-focus` and `--direction down` return usable pane IDs (526.9 ms). | Same commands work (3473.2 ms). | Same commands work (2058.8 ms). | Same commands work (18216.2 ms). |
| `adopt` | `herdr workspace get <id>` and `herdr pane get <id>` resolve pre-existing native IDs without modifying them (9.7 ms). | Same commands work (688.6 ms). | Same commands work (476.3 ms). | Same commands work (4041.8 ms). |
| `find` | No native find RPC. Scanning `herdr workspace list` and `herdr tab list` by exact label matches both probe-created and pre-existing objects (8.6 ms). | Same list scan works (701.5 ms). | Same list scan works (537.6 ms). | Same list scan works (3773.3 ms). |
| `epoch` | `not possible`. `api snapshot`, `status --json`, and socket `ping` and `pong` expose no server boot ID, start time, or restart counter (111.5 ms). | `not possible`. Protocol 22 schema has no boot ID (353.8 ms). | `not possible`. Protocol 22 schema has no boot ID (116.9 ms). | `not possible`. Protocol 22 schema has no boot ID (1845.6 ms). |

### Contract notes from source audits

- **Status fields (`status.md` A3).** `AgentObservation` requires `changedAt` (when `state` last changed, unchanged by repeated reads or typing) and `activeAt` (last activity of any kind), plus the host clock `now`. Herdr exposes only monotonic counters (`AgentInfo.state_change_seq`, `AgentInfo.completion_seq`, and `PaneInfo.revision`) and zero wall-clock timestamps. The `herdr` driver must synthesize `changedAt` and `activeAt` from counter transitions (recording the controller timestamp only when `state_change_seq` advances for `changedAt`, and when `revision` or `completion_seq` advances for `activeAt`, returning `null` before an agent reports a state) and document that `now` comes from the controller clock rather than the host clock. Note also that `herdr pane read` prints raw text to stdout rather than JSON.
- **Find (`lifecycle.md` S9).** Herdr has no `find` RPC. The driver implements `find(host, name)` by reading `workspace list` and `tab list` and matching exact `label` strings.
- **Epoch (`lifecycle.md` S11).** Herdr exposes no restart-sensitive boot ID anywhere in `api snapshot`, `status --json`, or `ping` and `pong`. `driver.epoch` must return `null` on all four hosts. As a result, `lane resurrect` cannot distinguish a Herdr server restart from a manually closed window.

## Toolchain on `exec` PATH

`lane` relies on `git`, `gh`, and `node` being reachable on the `PATH` that `driver.exec` sees. Because Herdr opens interactive login shells inside panes on all four hosts, all three binaries were found inside Herdr panes on every host.

| Host | `git` in Herdr pane | `gh` in Herdr pane | `node` in Herdr pane | Non-interactive SSH caveat and fix |
| --- | --- | --- | --- | --- |
| the controller | yes (`git version 2.54.0 (Apple Git-157)`) | yes (`gh version 2.103.2 (2026-10-23)`) | yes (`v26.14.0`) | None. All three are on the local PATH. |
| the Linux host | yes (`git version 2.43.0`) | yes (`gh version 2.96.0 (2026-07-02)`) | yes (`v24.20.0`) | Non-interactive SSH sees `git` and `gh`, but misses `node` (managed under `~/.local/share/mise/shims`). If a command bypasses a login shell, prepend `~/.local/share/mise/shims` and `~/.local/bin` to `PATH`. |
| the macOS host | yes (`git version 2.54.0 (Apple Git-157)`) | yes (`gh version 2.103.2 (2026-10-23)`) | yes (`v26.13.1`) | Non-interactive SSH sees only `/usr/bin/git` and misses `gh` and `node` (both under `~/.local/bin`). If a command bypasses a login shell, prepend `~/.local/bin` and `/opt/homebrew/bin` to `PATH`. |
| the Windows host | yes (`git version 2.56.0.windows.2`) | yes (`gh version 2.88.1 (2026-03-12)`) | yes (`v22.22.1`) | All three are on the system and user PATH in both Herdr panes and SSH PowerShell. |

## Windows host GitHub check

`gh auth status` and `git ls-remote` against the scratch repository were tested inside isolated `probe-55-*` named Herdr sessions on the Windows host (leaving the owner's `default` session untouched).

- **SSH-started Herdr server failed.** When the named Herdr server was started over SSH, it ran inside a Windows network logon session that cannot unlock Windows Credential Manager (DPAPI). Inside a pane of that server, `gh auth status` exited 1 (`The token in default is invalid`), and `git ls-remote` failed with `fatal: Unable to persist credentials with the 'wincredman' credential store` and prompted for an HTTPS password.
- **Desktop-logon (Rex-pane-started) Herdr server passed.** When the named Herdr server was started from inside a Rex pane (which runs in the interactive desktop logon), `gh auth status` exited 0 (authenticated via `keyring`) and `GIT_TERMINAL_PROMPT=0 git ls-remote` of the scratch repository exited 0 and returned `HEAD`.

Operational rules for the Windows host:

1. Start the Windows `herdr` server from the interactive desktop logon or from a Rex pane, never over SSH.
2. Set `GIT_TERMINAL_PROMPT=0` on every `git` invocation on the Windows host so a credential failure returns an error instead of hanging on a password prompt.
3. Respect the Windows elevation boundary. An elevated (Administrator) `herdr` server rejects connections from unelevated local clients with `Access is denied (os error 5)` unless restarted with `--allow-unelevated-clients`, while elevated SSH sessions can connect via `herdr --machine`.

## Answers to driver design questions

### Can it run a command to completion on another host and return the exit code and output?

No. Herdr protocol 22 has no non-interactive `exec` or `put` RPC. `herdr pane run <pane> <command>` queues command text and Enter into an interactive shell pane and returns immediately on admission without waiting for execution or returning an exit code.

**Workaround and cost.** Run commands in a dedicated or target shell pane with split start and end sentinels (split across concatenated strings so `pane wait-output` never matches the echoed command line), print the shell exit code (`$?` on POSIX, `$LASTEXITCODE` on PowerShell), wait with `herdr pane wait-output`, and parse stdout from `herdr pane read --source recent-unwrapped`. Measured round-trip cost for a single command with one argument, one environment variable, and exit code capture:

- the controller: 1.14 s
- the Linux host: 2.35 s
- the macOS host: 1.43 s
- the Windows host: 12.14 s

Each remote `herdr --machine` CLI call spawns a fresh SSH `remote-api-bridge` process, which dominates latency on Windows (where each CLI call also starts PowerShell). The workaround also inherits shell-dialect quoting rules and terminal scrollback limits.

### Is there an event stream for status, or must it be polled?

Both exist depending on transport:

- **Local controller.** The server's Unix socket (`herdr.sock`) accepts newline-delimited JSON-RPC `events.subscribe` requests, including `pane.agent_status_changed`, `pane.agent_detected`, `pane.updated`, `pane.exited`, `pane.closed`, and `tab.renamed`. Live delivery was verified in 215.3 ms.
- **Remote hosts over `herdr --machine`.** The CLI exposes no continuous event subscription command. It provides only single-shot blocking commands (`herdr agent wait` and `herdr pane wait-output`). A CLI-based `herdr` driver on remote hosts must either poll `api snapshot` and `agent get` or loop single-shot `agent wait` calls, unless the driver opens its own forwarded JSON-RPC stream to the remote server.

### Which status values does it report, and for which agent CLIs?

Herdr reports five `AgentStatus` values in `PaneInfo.agent_status` and `AgentInfo.agent_status`: `idle`, `working`, `blocked`, `done`, and `unknown`. It has no `error` status. Per `docs/lanes/plan.md`, `working` maps to `working`, `blocked` maps to `waiting`, `done` maps to `done`, and `idle` and `unknown` map to no status (`null`).

`herdr agent start --kind` accepts 24 agent kinds: `pi`, `claude`, `codex`, `gemini`, `cursor`, `devin`, `agy`, `cline`, `omp`, `mastracode`, `opencode`, `copilot`, `kimi`, `kiro`, `droid`, `amp`, `grok`, `hermes`, `kilo`, `qodercli`, `qwen`, `letta`, `maki`, and `muse`.

Status detection comes from two layers:

- **Built-in screen-detection manifests (22 CLIs):** Active out of the box with no hooks installed (`pi`, `claude`, `codex`, `gemini`, `cursor`, `devin`, `agy`, `cline`, `opencode`, `copilot`, `kimi`, `kiro`, `droid`, `amp`, `grok`, `hermes`, `kilo`, `qodercli`, `qwen`, `letta`, `maki`, `muse`).
- **Optional hook and extension integrations (18 CLIs):** Installable via `herdr integration install <agent>` (`pi`, `omp`, `claude`, `codex`, `copilot`, `devin`, `droid`, `kimi`, `opencode`, `kilo`, `hermes`, `qodercli`, `qwen`, `letta`, `cursor`, `mastracode`, `antigravity-cli`, `grok`). Note that as of `herdr 0.9.5`, Codex status uses screen detection rather than hooks.

Caveats observed during probing and documented by `herdr --skill`:

- `agy` and `grok` can report `idle` while background tasks or subagents are still running.
- On first start without hooks, `gemini` reported `idle` while displaying its folder-trust modal, and `grok` reported `idle` while displaying its browser OAuth sign-in screen.

### Does it reach the Windows host from the controller?

Yes. `herdr --machine <label>` reaches the Windows host from the controller over SSH (`remote-api-bridge`, protocol 22). All 18 probed operations executed against an isolated named session on the Windows host (`0.9.4-preview.2026-10-14-fbd2ae23927f`, protocol 22), and read-only `workspace list` reached the running `default` session.

Two constraints apply on the Windows host:

- Latency is high (~3.8 s to 26.2 s per multi-step operation) because every `herdr --machine` invocation starts a new SSH + PowerShell bridge.
- GitHub operations (`gh` and HTTPS `git`) require the Windows `herdr` server to be started from an interactive desktop logon (or a Rex pane), not over SSH.

### What does each agent CLI do on first start in a new worktree?

Nine installed agent CLIs were launched inside a freshly created linked git worktree on the controller under `herdr 0.9.5` (with no `herdr` hooks installed) and inspected after 5 to 6 seconds with `herdr agent get` and `herdr pane read --source visible`.

| Agent CLI | First-start behavior in a new worktree | Default selection | `herdr agent get` status | Driver and `trust.mjs` implication |
| --- | --- | --- | --- | --- |
| `claude` | Shows a workspace and repository trust prompt (`Accessing workspace`, `Yes, I trust this folder and its repository`). | `No, exit` | `blocked` | Must pre-approve folder trust in `trust.mjs`. Blindly pressing Enter exits the agent. |
| `codex` | Shows a folder access trust prompt (`Trust this folder?`, noting trust applies to the repository root). | `1. Trust and continue` | `blocked` | Pre-approve folder trust in `trust.mjs` so startup does not block. |
| `agy` | Shows a workspace trust prompt (`Do you trust the contents of this project?`). | `Yes, I trust this folder` | `blocked` | Pre-approve folder trust or confirm before prompting. |
| `muse` | Shows a workspace trust prompt (`Do you trust this workspace?`). | `1 Trust and continue` | `blocked` | Pre-approve folder trust or confirm before prompting. |
| `gemini` | Shows a folder trust prompt (`Do you trust the files in this folder?`) and skips project agents while untrusted. | Trust folder option | `idle` (false idle) | Herdr reports `idle` because Gemini sets its title to `Ready` while the trust modal is open. Pre-approval is required because `status` will not report `blocked`. |
| `opencode` | No folder trust prompt. Showed a dismissible release-notes modal (`What's new`, `ok enter` or `esc`). | `ok enter` | `idle` | No trust pre-approval needed, but a first-run update dialog may require `esc` or `enter` after upgrades. |
| `pi` | No trust prompt. Opens directly at the interactive input prompt. | none | `idle` | Ready for input immediately after launch. |
| `omp` | No trust prompt. Opens directly at the interactive input prompt. | none | `idle` | Ready for input immediately after launch. |
| `grok` | Stopped at a browser OAuth sign-in screen when unsigned, so post-auth folder trust behavior was not observed. | none | `idle` (false idle) | Requires prior authentication. Herdr reports `idle` on the sign-in screen. |
