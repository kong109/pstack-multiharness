# Herdr driver probe

This reference records what `herdr` supports on all four lane hosts and how each `LaneDriver` operation maps to `herdr` commands. The `herdr` driver is written from these measurements.

## Regenerating the probe matrix

Do not run the bare probe command against the Windows host while its `default` session holds the machine owner's work. By default, `tools/lane-probe/herdr.mjs` checks `api snapshot` on the Windows host and skips all mutating operations unless `--machine-override` is passed.

Run the probe on the controller, the Linux host, and the macOS host directly:

```sh
bun tools/lane-probe/herdr.mjs --host controller
bun tools/lane-probe/herdr.mjs --host linux
bun tools/lane-probe/herdr.mjs --host macos
```

### Rerunning the probe on the Windows host

`herdr machine add <target> --remote-session <name>` fails against the Windows host. To probe the Windows host without touching its `default` session, run an isolated `probe-55-*` named server in interactive desktop logon (through a temporary `probe-55-*` Rex session) and point a temporary profile entry in `~/.local/state/herdr/client/endpoints.json` at that named session:

1. Start a temporary named `herdr` server inside a new Rex session on the Windows host (desktop logon is required for Windows Credential Manager access and `ctrl+c` interrupt delivery):

	```sh
	rex -S <windows-rex-host> new probe-55-rex -- herdr --session probe-55-iso server --allow-unelevated-clients
	```

	Wait until `ssh <windows-ssh-target> "herdr --session probe-55-iso status --json"` reports `"running":true`.

2. Add a temporary entry to the `ssh` array in `~/.local/state/herdr/client/endpoints.json` on the controller. The `id` field must be 32 lowercase hexadecimal characters:

	```json
	{
		"id": "<32-lowercase-hex-chars>",
		"label": "probe-55-win-iso",
		"target": "<windows-ssh-target>",
		"session": "probe-55-iso",
		"enabled": true
	}
	```

3. Optional, to exercise the foreign-window branch of `adopt` and `find` (an empty isolated session reports `partial` for both): create one pre-existing workspace before running the probe:

	```sh
	herdr --machine probe-55-win-iso workspace create --label probe-55-pre --focus
	```

4. Run the probe targeting only the Windows host through the temporary profile:

	```sh
	bun tools/lane-probe/herdr.mjs --host windows --machine-override windows=probe-55-win-iso
	```

5. Clean up every temporary artifact and verify none remain. Using the temporary profile causes `herdr` to write `~/.local/state/herdr/client/ssh-metadata/<32-lowercase-hex-chars>.json` on the controller, so remove that file after closing the pre-existing workspace and removing the `endpoints.json` entry:

	```sh
	herdr --machine probe-55-win-iso workspace close <pre-workspace-id>
	# Remove the probe-55-win-iso entry from ~/.local/state/herdr/client/endpoints.json
	rm -f ~/.local/state/herdr/client/ssh-metadata/<32-lowercase-hex-chars>.json
	test ! -e ~/.local/state/herdr/client/ssh-metadata/<32-lowercase-hex-chars>.json
	! grep -El '"session"[[:space:]]*:[[:space:]]*"probe-55-' ~/.local/state/herdr/client/ssh-metadata/*.json 2>/dev/null
	ssh <windows-ssh-target> "herdr --session probe-55-iso server stop"
	rex -S <windows-rex-host> kill probe-55-rex
	ssh <windows-ssh-target> '$d = Join-Path $env:APPDATA "herdr\sessions\probe-55-iso"; if (Test-Path $d) { Remove-Item -Recurse -Force $d }'
	```

## Releases before and after

The controller ran `herdr 0.9.5` (stable, protocol 22) at the start of unit 6. Unit 6 installed `herdr 0.9.5` on the Linux host and the macOS host, started their servers, and registered both hosts as saved `herdr` machines.

| Host | OS | Before | After | Protocol | Notes |
| --- | --- | --- | --- | --- | --- |
| the controller | macOS (arm64) | `0.9.5` (stopped) | `0.9.5` (running) | 22 | Local default server started with no prior active sessions. |
| the Linux host | Linux (x86_64) | not installed | `0.9.5` (running) | 22 | Installed via official release manifest and registered with `herdr machine add`. |
| the macOS host | macOS (arm64) | not installed | `0.9.5` (running) | 22 | Installed via official release manifest and registered with `herdr machine add`. Must be started from inside the macOS desktop session (for example from a Rex pane or local terminal, not over SSH) so `gh` and HTTPS `git clone` can access the macOS Keychain. |
| the Windows host | Windows (x86_64) | `0.9.4-preview.2026-10-14-fbd2ae23927f` (running) | `0.9.4-preview.2026-10-14-fbd2ae23927f` (running) | 22 | Default server had active sessions, so restart and upgrade were skipped. Probed in an isolated `probe-55-*` named session started inside a temporary `probe-55-*` Rex session, then stopped and removed. Compatible with controller protocol 22. |

The Linux host and the macOS host were added to the local hosts table (`~/.config/lane/config.yaml`) under their `herdr:` keys, joining the Windows host's existing `herdr:` entry.

## LaneDriver operation matrix

Every cell below comes from a live run of `tools/lane-probe/herdr.mjs` across all four hosts. On remote hosts, every `herdr` command runs with the global prefix `herdr --machine <host>`. Timings are wall-clock durations for the full operation probe (including setup and verification sub-calls where noted).

| Operation | the controller | the Linux host | the macOS host | the Windows host |
| --- | --- | --- | --- | --- |
| `available` | `herdr api snapshot` and `herdr status --json` (`running`, 20.7 ms) | `herdr --machine <host> api snapshot` and `herdr machine status <host> --json` (`reachable`, 679.3 ms) | `herdr --machine <host> api snapshot` and `herdr machine status <host> --json` (`reachable`, 952.0 ms) | `herdr --machine <isolated-label> api snapshot` worked (10601.1 ms), while `herdr machine status <isolated-label> --json` returned `status: "error"` on the temporary isolated profile. Against the saved `default` profile, both `api snapshot` and `herdr machine status <host> --json` (`reachable`) worked (9613.8 ms read-only check). |
| `exec` | `not possible` natively (no exec RPC). Workaround via `pane run` invoking `sh -c` with a real argument containing a space and single quotes (`hello 'arg' 55`), `--env`, split start and end sentinels, `pane wait-output`, and `pane read` captured stdout and exit code 42 (1401.0 ms). | `not possible` natively. Same `sh -c` `pane run` sentinel workaround captured real argv, `--env`, stdout, and exit code 42 (1586.6 ms). | `not possible` natively. Same `sh -c` `pane run` sentinel workaround succeeded (1099.5 ms). | `not possible` natively. PowerShell `pane run` workaround invoking `node -e` with real argv (`hello 'arg' 55`), `--env`, split sentinels, and `$LASTEXITCODE` captured stdout and exit code 42 (12353.7 ms). |
| `put` | `not possible` natively (no file-transfer RPC). Workaround via base64 `pane run` wrote, verified, and deleted a temp file (121.5 ms). | `not possible` natively. Same base64 `pane run` workaround succeeded (908.0 ms). | `not possible` natively. Same base64 `pane run` workaround succeeded (876.3 ms). | `not possible` natively. Same PowerShell `[Convert]::FromBase64String` `pane run` workaround succeeded (5987.9 ms). |
| `open` | Error on background workspace focus (748.0 ms). `workspace create` (session, `--focus`), `tab create` (window, `--focus` and `--no-focus`), and `pane split` (two panes) worked, but `workspace create --no-focus` did not preserve prior focus after the settle read (`noFocusPreservedPrior=false`, `backgroundFocusedFlag=true`). Manual observation outside the probe showed the controller's active Sidebar plugin attaching a `Sidebar` pane and taking focus after creation. Direct `Pane.argv` launch is `not possible`. | Partial (5674.2 ms). `workspace create` (`--focus` and `--no-focus`), `tab create` (`--focus` and `--no-focus`), and `pane split` (two panes) all worked with prior focus preserved on `--no-focus`. Direct `Pane.argv` launch is `not possible`. | Partial (5775.5 ms). Same commands worked with prior focus preserved on `--no-focus`. Direct `Pane.argv` launch is `not possible`. | Partial (38101.9 ms). Same commands worked with prior focus preserved on `--no-focus`. Direct `Pane.argv` launch is `not possible` because panes open `pwsh.exe` and require `pane run` or `agent start`. |
| `send` | Partial (254.2 ms). `herdr pane send-text <pane> <text>` plus `herdr pane send-keys <pane> enter` delivered single-line and raw multiline text. `pane.send_text` has no bracketed-paste parameter in the protocol 22 schema. `herdr agent prompt <pane> <text>` accepted a pane ID target and returned `agent_not_found` on a shell pane (bracketed paste on a live agent was not exercised by this probe). | Partial (2529.3 ms). Same commands worked, and `agent prompt <pane> <text>` returned `agent_not_found` on a shell pane. | Partial (1254.5 ms). Same commands worked, and `agent prompt <pane> <text>` returned `agent_not_found` on a shell pane. | Partial (16239.9 ms). Same commands worked, and `agent prompt <pane> <text>` returned `agent_not_found` on a shell pane. |
| `keys` | `herdr pane send-keys <pane> <keys...>` with tmux translation (`Enter` to `enter`, `Escape` to `esc`, `C-c` to `ctrl+c`, `C-d` to `ctrl+d` in a disposable split pane, `BSpace` to `backspace`, `Up` to `up`). `ctrl+c` interrupted a 30 s sleep in 706.1 ms (1521.5 ms from sleep send, 1641.4 ms total). | Same six translated keys accepted. `ctrl+c` interrupted a 30 s sleep in 1569.8 ms (4982.2 ms total). | Same six translated keys accepted. `ctrl+c` interrupted a 30 s sleep in 955.3 ms (3531.8 ms total). | Same six translated keys accepted in the desktop-logon isolated session. `ctrl+c` interrupted a 30 s sleep in 6243.8 ms (10211.0 ms from sleep send, 26000.9 ms total). In an SSH-started headless Windows server, `ctrl+c` exited 0 without interrupting `Start-Sleep`. |
| `capture` | `herdr pane read <pane> --source recent-unwrapped --lines 50` (plain text on stdout) and `--format ansi` (ANSI escape sequences verified present) both worked (123.3 ms). | Same commands worked with ANSI escapes verified (1305.2 ms). | Same commands worked with ANSI escapes verified (1166.8 ms). | Same commands worked with ANSI escapes verified (7599.9 ms). |
| `status` | Partial (136.3 ms). `pane get`, `agent get` (`agent_not_found` on a shell pane), and `pane process-info --pane <pane>` returned `state` (`unknown`) and foreground `app` (`zsh`). `pane get` returned `null` for the pane title on a plain shell pane and recovered the title after the pane emitted an OSC 0 title sequence. `changedAt`, `activeAt`, `now` (host clock), and `error` state are `not possible` natively. | Partial (2615.3 ms). Same commands worked (`bash` foreground app; pane title was `null` initially and recovered after OSC 0). Missing `changedAt`, `activeAt`, `now`, and `error` state. | Partial (1161.5 ms). Same commands worked (`zsh` foreground app; pane title was `null` initially and recovered after OSC 0). Missing `changedAt`, `activeAt`, `now`, and `error` state. | Partial (13585.1 ms). Same commands worked (`pwsh.exe` foreground app; Windows ConPTY set an initial pane title to the `pwsh.exe` path and OSC 0 updated it). Missing `changedAt`, `activeAt`, `now`, and `error` state. |
| `watch` | JSON-RPC `events.subscribe` over the local Unix socket (`herdr.sock`) subscribed and delivered a live `tab_renamed` event (`liveEventType: "tab_renamed"`, 219.4 ms). | Partial (968.9 ms). Protocol 22 includes `events.subscribe` and `events.wait`, but `herdr --machine <host>` exposes only single-shot `pane wait-output` and `agent wait`. | Partial (239.8 ms). Same single-shot CLI waits over `--machine`. | Partial (3850.7 ms). Same single-shot CLI waits over `--machine`. |
| `alive` | `herdr pane get <pane>` succeeded while open and returned `pane_not_found` after close (49.3 ms). | Same command worked (1158.1 ms). | Same command worked (877.1 ms). | Same command worked (7834.2 ms). |
| `rename` | `herdr workspace rename <id> <label>`, `herdr tab rename <id> <label>`, and `herdr pane rename <id> <label>` updated labels in `get` and `list` (29.2 ms). | Same commands worked (2115.0 ms). | Same commands worked (952.2 ms). | Same commands worked (13801.3 ms). |
| `focus` | Partial (38.9 ms). `herdr workspace focus <ws>` and `herdr tab focus <tab>` worked and restored prior focus. CLI `herdr pane focus <pane>` failed because it requires `--direction`. `herdr agent focus <pane>` accepted a pane ID target and returned `agent_not_found` on a shell pane (focusing an active agent pane was not exercised by this shell probe). `pane.focus` exists in the protocol 22 schema. | Partial (2245.1 ms). Same behavior observed. | Partial (962.9 ms). Same behavior observed. | Partial (13106.1 ms). Same behavior observed. |
| `close` | `herdr pane close <pane>`, `herdr tab close <tab>`, and `herdr workspace close <ws>` removed targets from `list` (243.1 ms). | Same commands worked (2446.9 ms). | Same commands worked (1870.4 ms). | Same commands worked (17681.4 ms). |
| `isCurrent` | Panes inherited `HERDR_ENV=1`, `HERDR_WORKSPACE_ID`, `HERDR_TAB_ID`, and `HERDR_PANE_ID`, and `herdr pane current --current` matched the calling pane (504.5 ms). | Same environment variables and `herdr pane current --current` matched (1206.6 ms). | Same environment variables and `herdr pane current --current` matched (687.0 ms). | Same environment variables and `herdr pane current --current` matched (5864.1 ms). |
| `split` | `herdr pane split <pane> --direction right --ratio 0.5 --cwd <cwd> --env K=V --no-focus` and `--direction down` returned usable pane IDs with `--cwd` accepted and env verified (732.9 ms). | Same commands worked with `--cwd` accepted (3146.8 ms). | Same commands worked with `--cwd` accepted (2171.3 ms). | Same commands worked with `--cwd` accepted (17195.1 ms). |
| `adopt` | `herdr workspace get <id>` and `herdr pane get <id>` resolved pre-existing native IDs without modifying them (8.6 ms). | Same commands worked on pre-existing objects (616.7 ms). | Same commands worked on pre-existing objects (527.6 ms). | Same commands resolved the pre-created `probe-55-pre` workspace and pane in the isolated session (3826.7 ms). Without a pre-existing workspace, an empty isolated session yields `partial`. |
| `find` | No native find RPC. Scanning `herdr workspace list` and `herdr tab list` by exact label matched both probe-created and pre-existing objects (7.7 ms). | Same list scan matched both probe-created and pre-existing objects (570.5 ms). | Same list scan matched both probe-created and pre-existing objects (355.4 ms). | Same list scan matched both probe-created objects and the pre-created `probe-55-pre` workspace and tab in the isolated session (3827.8 ms). Without a pre-existing workspace, an empty isolated session yields `partial`. |
| `epoch` | `not possible` (105.3 ms). `api snapshot`, `status --json`, and socket `ping` and `pong` expose no server boot ID, start time, or restart counter. | `not possible` (303.6 ms). Protocol 22 schema has no boot ID. | `not possible` (119.0 ms). Protocol 22 schema has no boot ID. | `not possible` (1959.2 ms). Protocol 22 schema has no boot ID. |

### Contract notes from source audits

- **Status fields (`status.md` A3).** `AgentObservation` requires `changedAt` (when `state` last changed, unchanged by repeated reads or typing), `activeAt` (last activity of any kind), and `now` on the observed host's clock. Herdr exposes only monotonic counters (`AgentInfo.state_change_seq`, `AgentInfo.completion_seq`, and `PaneInfo.revision`) and no wall-clock timestamps or host clock. The host-clock requirement for `now` is unmet natively by Herdr. Reading the observed host's clock requires either a separate `exec` workaround (at full remote-exec latency cost) or an explicit design decision in Unit 14. Note also that `herdr pane read` prints raw text to stdout rather than JSON.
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

## macOS host daemon requirement

On macOS, start the `herdr` server from inside the desktop session (for example from a local terminal or a Rex pane running in the GUI session), never over SSH. A `herdr` server started over SSH runs outside the desktop login session and cannot read the macOS Keychain, so `gh auth status` reports an invalid token and HTTPS `git clone` fails for private repositories.

## Windows host GitHub check

`gh auth status` and `git ls-remote` against the scratch repository were tested inside isolated `probe-55-*` named Herdr sessions on the Windows host (leaving the owner's `default` session untouched).

- **SSH-started Herdr server failed.** When the named Herdr server was started over SSH, it ran inside a Windows network logon session that cannot unlock Windows Credential Manager (DPAPI). Inside a pane of that server, `gh auth status` exited 1 (`The token in default is invalid`), and `git ls-remote` failed with `fatal: Unable to persist credentials with the 'wincredman' credential store` and prompted for an HTTPS password. In addition, `herdr pane send-keys <pane> ctrl+c` exited 0 without interrupting `Start-Sleep -Seconds 30` in that headless SSH session.
- **Desktop-logon (Rex-pane-started) Herdr server passed.** When the named Herdr server was started from inside a Rex pane (interactive desktop logon), `gh auth status` exited 0 (authenticated via `keyring`), `GIT_TERMINAL_PROMPT=0 git ls-remote` of the scratch repository exited 0 and returned `HEAD`, and `herdr pane send-keys <pane> ctrl+c` interrupted a 30 s sleep in 6.24 s.

Operational rules for the Windows host:

1. Start the Windows `herdr` server from the interactive desktop logon or from a Rex pane, never over SSH.
2. Set `GIT_TERMINAL_PROMPT=0` on every `git` invocation on the Windows host so a credential failure returns an error instead of hanging on a password prompt.
3. Respect the Windows elevation boundary. An elevated (Administrator) `herdr` server rejects connections from unelevated local clients with `Access is denied (os error 5)` unless started with `--allow-unelevated-clients`, while elevated SSH sessions can connect via `herdr --machine`.

## Answers to driver design questions

### Can it run a command to completion on another host and return the exit code and output?

No. Herdr protocol 22 has no non-interactive `exec` or `put` RPC. `herdr pane run <pane> <command>` queues command text and Enter into an interactive shell pane and returns immediately on admission without waiting for execution or returning an exit code.

**Workaround and cost.** Run commands in a dedicated or target shell pane with split start and end sentinels (split across concatenated strings so `pane wait-output` never matches the echoed command line), print the shell exit code (`$?` on POSIX, `$LASTEXITCODE` on PowerShell), wait with `herdr pane wait-output`, and parse stdout from `herdr pane read --source recent-unwrapped`. Measured round-trip cost for a single command passing a real argument with a space and quotes (`hello 'arg' 55`), one environment variable, and exit code capture:

- the controller: 1.40 s
- the Linux host: 1.59 s
- the macOS host: 1.10 s
- the Windows host: 12.35 s

Each remote `herdr --machine` CLI call spawns a fresh SSH `remote-api-bridge` process, which dominates latency on Windows (where each CLI call also starts PowerShell). The workaround also inherits shell-dialect quoting rules and terminal scrollback limits.

### Is there an event stream for status, or must it be polled?

Both exist depending on transport:

- **Local controller.** The server's Unix socket (`herdr.sock`) accepts newline-delimited JSON-RPC `events.subscribe` requests, including `pane.agent_status_changed`, `pane.agent_detected`, `pane.updated`, `pane.exited`, `pane.closed`, and `tab.renamed`. Live `tab_renamed` delivery was verified in 219.4 ms.
- **Remote hosts over `herdr --machine`.** The CLI exposes no continuous event subscription command. It provides only single-shot blocking commands (`herdr agent wait` and `herdr pane wait-output`). A CLI-based `herdr` driver on remote hosts must either poll `api snapshot` and `agent get` or loop single-shot `agent wait` calls, unless the driver opens its own forwarded JSON-RPC stream to the remote server.

### Which status values does it report, and for which agent CLIs?

Herdr reports five `AgentStatus` values in `PaneInfo.agent_status` and `AgentInfo.agent_status`: `idle`, `working`, `blocked`, `done`, and `unknown`. It has no `error` status. Per `docs/lanes/plan.md`, `working` maps to `working`, `blocked` maps to `waiting`, `done` maps to `done`, and `idle` and `unknown` map to no status (`null`).

`herdr agent start --kind` accepts 24 agent kinds: `pi`, `claude`, `codex`, `gemini`, `cursor`, `devin`, `agy`, `cline`, `omp`, `mastracode`, `opencode`, `copilot`, `kimi`, `kiro`, `droid`, `amp`, `grok`, `hermes`, `kilo`, `qodercli`, `qwen`, `letta`, `maki`, and `muse`.

Status detection comes from two layers:

- **Built-in screen-detection manifests (22 CLIs):** Active out of the box with no hooks installed (`pi`, `claude`, `codex`, `gemini`, `cursor`, `devin`, `agy`, `cline`, `opencode`, `copilot`, `kimi`, `kiro`, `droid`, `amp`, `grok`, `hermes`, `kilo`, `qodercli`, `qwen`, `letta`, `maki`, `muse`).
- **Optional hook and extension integrations (18 CLIs):** Installable via `herdr integration install <agent>` (`pi`, `omp`, `claude`, `codex`, `copilot`, `devin`, `droid`, `kimi`, `opencode`, `kilo`, `hermes`, `qodercli`, `qwen`, `letta`, `cursor`, `mastracode`, `antigravity-cli`, `grok`). As of `herdr 0.9.5`, Codex status uses screen detection rather than hooks.

Caveats observed during probing and documented by `herdr --skill`:

- `agy` and `grok` can report `idle` while background tasks or subagents are still running.
- On first start without hooks, `gemini` reported `idle` while displaying its folder-trust modal, and `grok` reported `idle` while displaying its browser OAuth sign-in screen.

### Does it reach the Windows host from the controller?

Yes. `herdr --machine <label>` reaches the Windows host from the controller over SSH (`remote-api-bridge`, protocol 22). All 18 probed operations executed against an isolated named session on the Windows host (`0.9.4-preview.2026-10-14-fbd2ae23927f`, protocol 22), and read-only `api snapshot` and `machine status` reached the running `default` session.

Two constraints apply on the Windows host:

- Latency is high (about 2.0 s to 38.1 s per multi-step operation) because every `herdr --machine` invocation starts a new SSH and PowerShell bridge.
- GitHub operations (`gh` and HTTPS `git`) and `ctrl+c` sleep interruption require the Windows `herdr` server to start from an interactive desktop logon (or a Rex pane), not over SSH.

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

## Driver implementation

`plugins/pstack/skills/lane/scripts/lib/drivers/herdr.mjs` implements the 19 required `LaneDriver` methods using explicit CLI argument lists (`shell: false`) with `--machine <host>` for remote hosts and optional `--session <name>` for isolated local sessions. Every session reference is an opaque `herdr:1:<base64url>` string carrying `kind` (`session`, `window`, or `pane`), `host`, `workspaceId`, `tabId`, and `paneId`.

### `OpenOpts` approximations and platform workarounds

- **`Pane.argv` launch**: Herdr protocol 22 has no native argv launch option on `workspace create`, `tab create`, or `pane split`. The driver passes the base64-encoded JSON argument array and a tiny runner script in `--env` (`LANE_HERDR_ARGV`, `LANE_HERDR_ARGV_S`, `LANE_HERDR_E`) and runs a constant shell-agnostic `node -e` bootstrap via `pane run` once `pane process-info` reports a single foreground interactive shell matching `shell_pid` (excluding startup children and subshells) and the local pane has rendered its prompt. On POSIX shells the command prefixes `exec` so the pane closes when the program exits. On Windows PowerShell it appends `; exit $LASTEXITCODE`, and on `cmd` it appends `& exit`. No user argument enters a shell string on any host.
- **`Pane.size`**: Herdr `pane split` accepts only fractional `--ratio`, not fixed cell counts. The driver converts `Pane.percentage` to `1 - percentage / 100` clamped to `[0.05, 0.95]`, and omits `--ratio` (using Herdr's 0.5 default) when only `size` is set.
- **`OpenOpts.after`**: Herdr CLI has no relative tab placement flag (`tab create` appends to the target workspace). The driver ignores `after` and creates the tab at the workspace end.
- **`OpenOpts.parentSession`**: In `mode: "window"`, a non-empty `parentSession` string takes precedence over `OpenOpts.group`, `defaultWorkspace`, and the caller's or focused workspace. The driver scans `api snapshot` for a workspace with an exact `label === parentSession` match and opens the new tab there via `tab create --workspace <id> --label <opts.name>`; when no workspace matches, it runs `workspace create --label <parentSession>` (passing `parentSession` as a single argv element with `shell: false`, never interpolated into a shell command string) and renames the initial tab to `opts.name`. Omitting `parentSession` or passing `null` or `""` preserves default workspace selection. In `mode: "session"`, passing a non-empty `parentSession` is rejected with `LaneError` before any transport call (as are non-string/non-null values or strings containing NUL bytes). The returned `window` reference records the target workspace's `workspaceId`.
- **Window-mode workspace selection**: When `OpenOpts.parentSession` is omitted, `null`, or `""` and `OpenOpts.group` is set, the driver computes the grouped workspace label from the caller's tab and workspace labels (`HERDR_TAB_ID`, `HERDR_WORKSPACE_ID`), falling back to `group.project` for empty or `Window <hex>` labels and appending `(worktrees)` after a space locally on collision. Without `parentSession` or `group`, window mode creates a tab in the caller's or focused workspace. On an empty server with no workspaces, window mode creates a bootstrap workspace labeled `lane` (or `lane-workspace` if `opts.name` is `lane`) and renames its initial tab to `opts.name` so `find` resolves the tab. `find` matches exact tab labels before workspace labels so grouped tabs sharing their project's workspace label resolve to `kind: "window"` without closing sibling tabs; as a result, if a `mode: "session"` workspace explicitly names its first window the same as the session, `find` returns that `window` reference because Herdr protocol 22 exposes no workspace-mode metadata.
- **Focus, zoom, and `focus: false`**: On local hosts, `focus` and `open` with `focus: true` call JSON-RPC `pane.focus` over the local Unix socket to focus workspace, tab, and pane in one request. On remote hosts (or if the local socket is unavailable, or when the recorded pane in a live multi-pane window or session has exited), the driver verifies `pane get` (for `kind: "pane"`) or `tab get` (for `kind: "window"`) before calling `workspace focus` so closed targets throw `LaneError("notFound")` without stealing focus, then runs `workspace focus`, `tab focus`, and best-effort `agent focus` (ignoring `agent_not_found` for non-agent panes because CLI `pane focus` requires `--direction`). With `focus: false`, the driver passes `--no-focus` and skips both `focusTarget` and `pane zoom --on` because Herdr's `pane zoom --on` moves focus to the zoomed pane. When `focus: true`, `pane zoom --on` runs only if the zoomed pane is the chosen focus target (last pane with `focus` or `zoom`). If a user enables a Herdr Sidebar plugin, that plugin may still move focus asynchronously after tab or workspace creation.
- **Bracketed paste and leading-dash text (`send`)**: Protocol 22 `pane.send_text` accepts raw terminal sequences. With `paste: true`, `send` wraps the text in `\x1b[200~...\x1b[201~` and pauses 100 ms before sending `enter` when `submit: true`. Multiline unpasted sends with `submit: true` also pause 100 ms before `enter`. `herdr pane send-text` does not treat `--` as an end-of-options separator (it joins trailing arguments with spaces, so passing `--` prefixes the delivered text with `"-- "`). Non-paste `send` omits `--`, sends ordinary leading-dash text (`-n`, `--help`, `--`) in one call, and splits tokens intercepted by Herdr's global CLI parser (`--session`, `--remote`, `--remote-keybindings`, and their `=` forms) into `"-"` followed by `text.slice(1)` so the pane receives the exact literal bytes on both local and remote hosts.
- **Key translation (`keys`)**: `translateKey` maps tmux key names (`Enter`, `Escape`, `Tab`, `BTab`, `S-Tab`, `Space`, `BSpace`, `Up`, `Down`, `Left`, `Right`, `F1` to `F12`, and `C-`, `M-`, `S-` modifiers) to Herdr canonical names (`enter`, `esc`, `shift+tab`, `backspace`, `ctrl+c`, and so on). Herdr `0.9.5` rejects `delete`, `insert`, `home`, `end`, `pageup`, and `pagedown` with `invalid_key`, which the driver surfaces as a `LaneError`.

### `exec` and `put`

- **Local host (`host === null`)**: `exec` spawns `argv[0]` directly with `shell: false`, returns exit code `1` (never `124`) on `timeoutMs`, and throws `LaneError` on spawn errors. `put` writes a unique temporary file in the destination's parent directory, copies the file mode, and replaces the target atomically with `rename`.
- **Remote hosts (`host !== null`)** use one helper per host within a driver instance. The driver opens a background tab, or a workspace on an empty server, waits for the shell, and launches a Node worker. A separate process tracks the create response until the first worker reply so it can close the returned tab or workspace if the owner dies during startup. The driver closes the helper on exit. If the owner is killed, its worker expires 60 seconds after its last input, kills its active command, removes its spill files, and exits the pane. A live owner renews the lease during long commands and idle gaps. Concurrent calls share a per-host queue.
- **Remote `exec`** sends a request to the worker and reads the framed result from `pane wait-output`. If the returned text is incomplete or corrupt, the driver calls `pane read`. Base64 results larger than 32,768 characters spill to a temporary file with mode `0600`. The driver retrieves them in chunks and requests deletion of the spill file.
- **Remote `put`** sends base64 file data to the same worker. The driver bounds the initial payload for the startup shell and later chunks for the controller's command-line limit. The worker writes a temporary file alongside the destination and renames it after the final chunk.

### `epoch` and `resurrect`

`epoch(host)` returns `null` on every host because Herdr protocol 22 exposes no server boot ID, start time, or restart counter. Because `lane resurrect` reopens a lane only when `epoch` changes across a server restart, `resurrect` cannot distinguish a Herdr server restart from a manually closed window.

### `status`, `watch`, and time resolution

- **Liveness vs foreground shell**: `status` reads `pane get`, `pane process-info --pane`, and `agent get` in parallel. Connection failures throw `LaneError`. Missing panes or panes where all `foreground_processes` are known shells return `null`. Non-shell panes with no `agent get` record return `state: "unknown"` with `changedAt: null` and `activeAt: null`.
- **Whole-second time resolution and single-writer record**: Herdr protocol 22 exposes only monotonic counters (`AgentInfo.state_change_seq` and `PaneInfo.revision`) and no wall-clock timestamps or host clock. All `status` and `watch` updates flow through one pure reducer (`advanceStatusRecord`) that retains versioned `gone` and `unreported` tombstones instead of deleting keys, and every observation is built from one consistent record (`observationFromRecord`), guaranteeing `changedAt <= activeAt <= now` and rejecting stale out-of-order reads with lower `state_change_seq`, `revision`, or `startedAtVersion`:
	- `changedAt`: Synthesized at whole-second resolution when a reported agent state is first observed or when either `state` or `AgentInfo.state_change_seq` changes (catching same-state round-trips such as `blocked -> working -> blocked` between reads), and held constant across repeated reads of the same `(state, state_change_seq)` and across typed `send` calls. A round-trip that neither `events.subscribe` nor any read observes and that does not advance `state_change_seq` cannot be recovered.
	- `activeAt`: Updated at whole-second resolution when `state`, `state_change_seq`, or `revision` changes, and held constant otherwise.
	- `now`: Local host clock truncated to whole seconds when `host === null`. On remote hosts, the driver measures and caches the host clock offset once per host via `exec` (`Date.now()`), never caching failed probes, and floors `now` at `max(activeAt, changedAt)`.
- **`statusMany` omitted**: Herdr has no scoped multi-session batch `process-info` RPC, and `api snapshot` walks every session on the server without foreground process lists. `drivers/herdr.mjs` omits optional `statusMany` so callers invoke `status` per session.
- **`watch`**: On local hosts, `watch` subscribes to `events.subscribe` over the local Unix socket (`pane.agent_status_changed`, `pane.updated`, `pane.exited`, `pane.closed`, `tab.closed`, `workspace.closed`) paired with a 500 ms bounded safety poll to catch foreground shell exits, falling back cleanly to bounded polling if the socket is unavailable. On remote hosts, `watch` polls `status` every 1,000 ms. In both modes, `watch` deduplicates observations, emits `null` once when the agent exits or the target closes, and stops immediately on `AbortSignal`.

### `reportsState(kind)`

`reportsState(kind)` returns `true` for the 22 CLIs with built-in Herdr screen-detection manifests (plus the `kiro-cli` alias that `agents.mjs` uses as `AgentLaunch.kind`):

`pi`, `claude`, `codex`, `gemini`, `cursor`, `devin`, `agy`, `cline`, `opencode`, `copilot`, `kimi`, `kiro`, `kiro-cli`, `droid`, `amp`, `grok`, `hermes`, `kilo`, `qodercli`, `qwen`, `letta`, `maki`, `muse`.

Hook-only kinds (`omp`, `mastracode`) and unknown strings return `false` so lanes without installed hooks do not read as stalled.

### Controller conformance result

Verified on the controller against `herdr 0.9.5` (protocol 22) via `bun test tests/lane-driver-herdr.test.mjs`:

- Unit and fake-transport tests: 42 passed, 0 failed.
- Real-Herdr `conformance()` and live regression suite (inside an isolated `probe-63-*` named session with isolated `HOME` and empty `HERDR_CONFIG_PATH`, `readFocus`, `readParentSession`, `pane report-agent` `triggerState`, `unreachableSession`, and `scriptedAdoptId`): 23 passed, 0 failed, 0 skipped, plus live same-state round-trip, grouped-tab `find`/`close`, background `zoom`, multi-pane `argv` exit, `focus(closedWindowRef)` non-stealing, and 160 KB chunked remote `exec` loopback checks, with 0 leftover `probe-63-*` sessions, workspaces, or temporary files verified afterward.
