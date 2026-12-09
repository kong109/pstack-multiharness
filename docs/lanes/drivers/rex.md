# Rex driver probe

This document records what Rex can do on each host role, measured with `bun tools/lane-probe/rex.mjs`. Unit 12 builds `drivers/rex.mjs` from these findings.

Regenerate the raw JSON and Markdown matrices from a machine with `~/.config/lane/config.yaml` configured:

```sh
bun tools/lane-probe/rex.mjs --format both
```

## Probed hosts

| Host role | OS | Reachable | Rex version | API revision | Transport | Cleanup verified |
| --- | --- | --- | --- | --- | --- | --- |
| the controller | macOS | yes | 0.1.0-preview.25 | 24 | local Unix socket | yes |
| the Linux host | Linux | yes | 1.0.0-preview.2 | 31 | Tailscale | yes |
| the macOS host | macOS | yes | 1.0.0-preview.2 | 31 | Tailscale HTTPS | yes |
| the Windows host | Windows | yes | 1.0.1 | 31 | `ssh://` | yes |

Every probe run prefixes its sessions, windows, and temporary files with `probe-53-<runId>-`, removes tracked remote temporary files before tearing down sessions (confirming removal on the host), sweeps and kills every session with that run prefix in a `finally` block (including on `SIGTERM`/`SIGINT`), and verifies via `rex ls --json` that zero sessions from the run remain.

## LaneDriver operations matrix

Each cell lists the working command line and the measured elapsed time for that operation's probe checks. Remote hosts use `-S <host>` with the Rex host label from `~/.config/lane/config.yaml`.

| Operation | the controller | the Linux host | the macOS host | the Windows host |
| --- | --- | --- | --- | --- |
| `available` | `rex whoami --json` (20 ms) | `rex -S <host> whoami --json` (103 ms) | `rex -S <host> whoami --json` (124 ms) | `rex -S <host> whoami --json` (1085 ms) |
| `exec` | `rex api call -s <session> session.new_block <json>` + `wait` + `capture` + `block close` (439 ms) | `rex -S <host> api call -s <session> session.new_block <json>` + `wait` + `capture` + `block close` (1856 ms) | `rex -S <host> api call -s <session> session.new_block <json>` + `wait` + `capture` + `block close` (4334 ms) | `rex -S <host> api call -s <session> session.new_block <json>` + `wait` + `capture` + `block close` (17821 ms) |
| `put` | `rex cp -s <session> <local> :<remote>` (1210 ms) | `rex -S <host> cp -s <session> <local> :<remote>` (859 ms) | `rex -S <host> cp -s <session> <local> :<remote>` (2430 ms) | `rex -S <host> cp -s <session> <local> :<remote>` (9854 ms) |
| `open` | `rex window new` / `rex new` / `session.new_window` / `session.create` (654 ms) | `rex -S <host> window new` / `new` / `session.new_window` / `session.create` (1933 ms) | `rex -S <host> window new` / `new` / `session.new_window` / `session.create` (6733 ms) | `rex -S <host> window new` / `new` / `session.new_window` / `session.create` (19367 ms) |
| `send` | `rex send -s <session> -b <block> -- <text>` and `block.event` paste (349 ms) | `rex -S <host> send -s <session> -b <block> -- <text>` and `block.event` paste (948 ms) | `rex -S <host> send -s <session> -b <block> -- <text>` and `block.event` paste (2172 ms) | `rex -S <host> send -s <session> -b <block> -- <text>` and `block.event` paste (9280 ms) |
| `keys` | `rex send-key -s <session> -b <block> <key...>` (291 ms) | `rex -S <host> send-key -s <session> -b <block> <key...>` (580 ms) | `rex -S <host> send-key -s <session> -b <block> <key...>` (1769 ms) | `rex -S <host> send-key -s <session> -b <block> <key...>` (7402 ms) |
| `capture` | `rex capture -s <session> -b <block> --trim --unwrap` (105 ms) | `rex -S <host> capture -s <session> -b <block> --trim --unwrap` (370 ms) | `rex -S <host> capture -s <session> -b <block> --trim --unwrap` (667 ms) | `rex -S <host> capture -s <session> -b <block> --trim --unwrap` (4289 ms) |
| `status` | `rex block call -s <session> -b <block> com.superlogical.terminal.program_status` + `process` + `title` (3499 ms) | `rex -S <host> block call -s <session> -b <block> com.superlogical.terminal.program_status` + `process` + `title` (6025 ms) | `rex -S <host> block call -s <session> -b <block> com.superlogical.terminal.program_status` + `process` + `title` (10185 ms) | `rex -S <host> block call -s <session> -b <block> com.superlogical.terminal.program_status` + `process` + `title` (33242 ms) |
| `watch` | `rex events -s <session> --json` (244 ms total, 65 ms event latency) | `rex -S <host> events -s <session> --json` (357 ms total, 98 ms event latency) | `rex -S <host> events -s <session> --json` (506 ms total, 234 ms event latency) | `rex -S <host> events -s <session> --json` (2346 ms total, 1168 ms event latency) |
| `alive` | `rex block inspect -s <session> <block> --json` (829 ms) | `rex -S <host> block inspect -s <session> <block> --json` (346 ms) | `rex -S <host> block inspect -s <session> <block> --json` (931 ms) | `rex -S <host> block inspect -s <session> <block> --json` (3889 ms) |
| `rename` | `rex window rename` and `rex session rename` (197 ms) | `rex -S <host> window rename` and `session rename` (517 ms) | `rex -S <host> window rename` and `session rename` (742 ms) | `rex -S <host> window rename` and `session rename` (6236 ms) |
| `focus` | `rex focus -s <session> <window>` (110 ms) | `rex -S <host> focus -s <session> <window>` (327 ms) | `rex -S <host> focus -s <session> <window>` (442 ms) | `rex -S <host> focus -s <session> <window>` (4380 ms) |
| `close` | `rex block close` / `window close` / `kill` (2554 ms) | `rex -S <host> block close` / `window close` / `kill` (1249 ms) | `rex -S <host> block close` / `window close` / `kill` (1695 ms) | `rex -S <host> block close` / `window close` / `kill` (10310 ms) |
| `isCurrent` | `rex whoami --json` + `block inspect` against `REX_BLOCK` (61 ms) | `rex -S <host> whoami --json` (0 ms, always false from controller) | `rex -S <host> whoami --json` (0 ms, always false from controller) | `rex -S <host> whoami --json` (0 ms, always false from controller) |
| `split` | `rex split -s <session> -b <block> --split=right --ratio 40 --focus=false --json` (166 ms) | `rex -S <host> split -s <session> -b <block> --split=right --ratio 40 --focus=false --json` (501 ms) | `rex -S <host> split -s <session> -b <block> --split=right --ratio 40 --focus=false --json` (583 ms) | `rex -S <host> split -s <session> -b <block> --split=right --ratio 40 --focus=false --json` (6297 ms) |
| `adopt` | `rex api call target.resolve <json>` (38 ms) | `rex -S <host> api call target.resolve <json>` (155 ms) | `rex -S <host> api call target.resolve <json>` (179 ms) | `rex -S <host> api call target.resolve <json>` (1926 ms) |
| `find` | `rex api call target.resolve <json>` (130 ms) | `rex -S <host> api call target.resolve <json>` (697 ms) | `rex -S <host> api call target.resolve <json>` (525 ms) | `rex -S <host> api call target.resolve <json>` (6181 ms) |
| `epoch` | `rex whoami --json` `instance_id` (20 ms) | `rex -S <host> whoami --json` `instance_id` (82 ms) | `rex -S <host> whoami --json` `instance_id` (603 ms) | `rex -S <host> whoami --json` `instance_id` (1047 ms) |

Timings in `exec`, `open`, `status`, `close`, and `find` cover multi-step probe bundles (four `exec` calls in `exec`, six variants in `open`, five state transitions plus polling in `status`, pane plus window plus session teardown in `close`, and four lookups including a pre-existing session and window in `find`). Single-call round trips match `available` and `epoch`: about 20 ms on the controller, 80 to 130 ms typical on the Linux and macOS hosts over Tailscale (with occasional Tailscale spikes), and about 1.0 to 1.1 s on the Windows host over `ssh://`.

`tools/lane-probe/rex.mjs` emits no host-produced text in its JSON or Markdown reports (using closed-list status and detail codes instead) and writes withheld raw host output to an owner-only raw log under the user's state directory (`$XDG_STATE_HOME/lane-probe/` or `~/.local/state/lane-probe/`).

### What `open` measures

- **Window variants (`windowOnePaneFocus`, `windowOnePaneBg`, `windowTwoPanesFocus`, `windowTwoPanesBg`)**: Each variant verifies the created pane count (1 block for one-pane windows and 2 blocks for two-pane windows). Focused variants verify from a post-create `session inspect` that `active_window_id` equals the new window ID. Background variants compare the post-create `session inspect` `active_window_id` against the successful pre-creation baseline read, require `active_window_id` to remain on that baseline window, and fail when the baseline inspect fails.
- **Session variants (`sessionOnePaneCreated`, `sessionTwoPanesCreated`)**: Each variant verifies session creation via `rex new` or `session.create`, confirms the created pane count (1 or 2 blocks), and checks afterward that the caller's `whoami` location and the probe session's `active_window_id` did not change from a fresh, successful baseline. When any caller location is present, session variants require all three caller IDs (`session_id`, `window_id`, and `block_id`), and `callerLocationChecked` is `false` whenever `whoami` returns no caller location or any pre- or post-create read fails or is incomplete.
- **What `open` does not measure**: The caller-location half of the session check is empty on remote hosts and outside Rex locally because `whoami` returns no caller location (`callerLocationChecked: false`), and creating a separate session does not change another session's `active_window_id`. Neither `rex new` nor `session.create` accepts a `focus` parameter, and Rex exposes no server RPC that reports which session a connected GUI client has selected. Bringing a session to front uses a connected client's `session.select` action, and GUI client session focus is not measured by the probe.

## Tooling on the `exec` PATH

`lane` relies on `git`, `gh`, and `node` being runnable through `exec`. The probe tests both default login-shell execution (`shell` omitted in `com.superlogical.terminal.shell`) and direct execution (`shell: "none", login: false`).

| Host role | Shell mode | `git` | `gh` | `node` |
| --- | --- | --- | --- | --- |
| the controller | login shell | `git version 2.54.0 (Apple Git-157)` | `gh version 2.103.2 (2026-10-23)` | broken (exit -1, missing `libllhttp.9.4.dylib` in Homebrew `node`) |
| the controller | `--shell=none` | `git version 2.54.0 (Apple Git-157)` | `gh version 2.103.2 (2026-10-23)` | broken (exit -1, missing `libllhttp.9.4.dylib` in Homebrew `node`) |
| the Linux host | login shell | `git version 2.43.0` | `gh version 2.96.0 (2026-07-02)` | `v24.20.0` |
| the Linux host | `--shell=none` | `git version 2.43.0` | `gh version 2.96.0 (2026-07-02)` | missing (installed via user-level version manager outside base service PATH) |
| the macOS host | login shell | `git version 2.54.0 (Apple Git-157)` | `gh version 2.103.2 (2026-10-23)` | `v26.13.1` |
| the macOS host | `--shell=none` | `git version 2.54.0 (Apple Git-157)` | missing (launchd server PATH has only `/usr/bin:/bin:/usr/sbin:/sbin` plus Rex) | missing (same launchd server PATH) |
| the Windows host | login shell | `git version 2.56.0.windows.2` | `gh version 2.88.1 (2026-03-12)` | `v26.14.0` |
| the Windows host | `--shell=none` | `git version 2.56.0.windows.2` | `gh version 2.88.1 (2026-03-12)` | `v26.14.0` |

Required fixes where a tool is missing or broken:

- **the controller**: Homebrew `node` at `/opt/homebrew/bin/node` aborts on startup because `llhttp` upgraded past `libllhttp.9.4.dylib`, while interactive zsh prepends a separate working `node` ahead of `/opt/homebrew/bin`. Run `brew reinstall node` (or `brew upgrade node`), or move the working `node` bin directory ahead of `/opt/homebrew/bin` in the login shell profile (`~/.zprofile`).
- **the Linux host**: All three tools work in login-shell mode. For `--shell=none` to find `node`, either keep `exec` on login-shell mode or add the `mise` Node bin directory to the Rex server service `PATH` (or `options.path_prepend`).
- **the macOS host**: All three tools work in login-shell mode. For `--shell=none` to find `gh` and `node`, either keep `exec` on login-shell mode or configure the launchd Rex server environment (or `options.path_prepend`) with `/opt/homebrew/bin` and the Node bin directory.
- **the Windows host**: All three tools work in both login-shell mode and `--shell=none`. No PATH change is required.

## Windows host GitHub check

Running through a Rex session on the Windows host reaches the Windows credential store:

- `gh auth status`: pass (exit 0, authenticated via Windows keyring, HTTPS protocol).
- `git ls-remote` against the configured scratch repository: pass (exit 0, `HEAD` resolved).

## Key questions

### Can Rex run a command to completion on another host and return the exit code and output?

Rex has no direct non-PTY RPC exec method in API revisions 24 or 31. Running a command to completion uses a detached terminal block (`session.new_block` with flavor `com.superlogical.terminal.shell` and `exit: { on_completion: false }`), followed by `rex wait -s <session> <block> --json` for the exit code, `rex capture -s <session> -b <block> --trim --unwrap` for output, and `rex block close -s <session> <block>` for cleanup.

Workaround costs and caveats:

- **Merged output streams**: Because the command runs in a pseudo-terminal, standard output and standard error merge into one stream, and lines wrap unless `--unwrap` is passed. If a caller requires separated `stdout` and `stderr`, redirect inside a wrapper or write to temporary files.
- **Four CLI calls per `exec`**: Each `exec` issues `session.new_block`, `wait`, `capture`, and `block close`. On Tailscale hosts (Linux and macOS) one `exec` takes roughly 300 to 1000 ms. On the Windows host over `ssh://`, each CLI call opens a fresh SSH channel (about 1.0 to 1.1 s each), so one `exec` takes roughly 4.0 to 4.5 s. A persistent API connection or batching inside `drivers/rex.mjs` would avoid paying the SSH handshake four times.
- **Session requirement**: `session.new_block` requires an existing `session_id` on the host. Because the block is detached, it never opens or flashes a visible tab.
- **macOS `shell: "none"` quirk**: Passing `shell: "none"` without `login: false` on macOS still spawns `/usr/bin/login`, which prints `Last login: ...` into captured output and masks non-zero child exit codes as `0`. Always pass `login: false` alongside `shell: "none"`.
- **Environment variables across API revisions**: API revision 31 (Linux, macOS, and Windows hosts) accepts `options.env` directly on `com.superlogical.terminal.shell`. API revision 24 (the controller) does not accept `options.env` and needs `["env", "KEY=VAL", ...argv]` on POSIX hosts (or local `child_process` since the controller uses `context.local`).
- **Windows `Ctrl-C` exit code**: Sending `ctrl+c` via `rex send-key` terminates a Windows console child with exit code `3221225786` (`0xC000013A`, `STATUS_CONTROL_C_EXIT`) rather than `0` or `-1`.

### Is there an event stream for status, or must it be polled?

Rex provides a real-time newline-delimited JSON event stream: `rex events -s <session> --json`. Polling is not required for `watch`.

Each terminal status report arrives wrapped in a session and block envelope:

```json
{
	"type": "session_event",
	"payload": {
		"session_id": "session:...",
		"event": {
			"type": "block_event",
			"payload": {
				"block_id": "block:...",
				"creator_name": "com.superlogical.terminal",
				"name": "program_status_changed",
				"payload": {
					"id": "",
					"record": {
						"state": "working",
						"app": "probe53",
						"updated_at": "2026-12-08T04:01:54.383601-08:00",
						"owner": { "pid": 21503, "name": "node" }
					},
					"reason": "report"
				}
			}
		}
	}
}
```

The same stream also delivers `program_status_removed` (with `reason`: `clear`, `child_exited`, `reset`, `prompt`, `foreground`, or `evicted`), `process_changed`, `child_exited`, and `title_changed`. Measured latency from OSC 7501 emission to event arrival was 65 ms on the controller, 98 ms on the Linux host, 234 ms on the macOS host, and 1168 ms on the Windows host.

### Which status values does Rex report, and for which agent CLIs?

Rex implements the Program Status Protocol (OSC 7501) and stores records per block with five `state` values: `idle`, `working`, `blocked` (with optional `kind`: `permission`, `question`, or `auth`), `done`, and `error`.

How `drivers/rex.mjs` maps Rex records to `AgentObservation` (matching `docs/lanes/audit/status.md` A3, A6, and A19):

- The root harness and its subagents can report different states under the same foreground process. See [status selection](#status-watch-and-time-resolution) for the selection order.
- **Lane status mapping**: `working` maps to `working`; `blocked` maps to `waiting`; `done` and `error` map to `done`; `idle` and absent records map to no status (`null`).
- **`changedAt` vs `activeAt` (measured on all four hosts)**: Repeating an identical OSC 7501 state advances `record.updated_at` on every host (`repeatMovesUpdatedAt = true`), while typing into the pane does not move `record.updated_at` (`typingMovesUpdatedAt = false`). Because Rex does not return a separate transition timestamp and `lane` runs most driver calls in short-lived processes, `drivers/rex.mjs` holds no per-block state across calls and sets both `changedAt` and `activeAt` from the single read reply's `record.updated_at`. On Rex, `changedAt` stays stable across repeat reads and typed input, and moves whenever Rex receives a new OSC 7501 report (including a repeat report of the same state).
- **Host clock (`now`)**: Neither `program_status` nor `server.status` includes a `now` field (`serverNow = absent` on all four hosts). `record.updated_at` and event `connected_at` timestamps use the Rex server's clock. When `status` needs `now` on the server's clock, read it from a lightweight timestamped server event or `exec`.
- **Pane title and foreground app**: `com.superlogical.terminal.title` returns `{ title, owner }` and `com.superlogical.terminal.process` returns `{ foreground, child, ancestors, last_exit }`. After the agent exits back to the shell (or exits in a direct-argv pane), `last_exit` is populated or `foreground` returns to the shell, which lets `status` return `null`.

Agent CLI status reporting observed on these machines:

| Agent CLI | Emits OSC 7501 in Rex | Observed `app` / states | Notes |
| --- | --- | --- | --- |
| Claude Code (`claude`) | yes (observed live) | `claude-code`: `working`, `blocked` (`question`), `done` | Emits multiple child records when subagents run; foreground `name` on macOS is `claude.exe`. |
| Antigravity (`agy`) | yes (observed live) | `antigravity`: `working`, `blocked` (`permission`), `done`, `idle` | Native OSC 7501 support. |
| Codex (`codex`) | yes (observed live) | `codex`: `idle`, `working`, `blocked`, `done` | Native OSC 7501 support. |
| Pi (`pi`) | yes (confirmed in `plugins/pstack/pi/rex-child.ts`) | native OSC 7501 | Reports `blocked` on dialogs and turn transitions to Rex. |
| Other CLIs (`gemini`, `grok`, `muse`, `opencode`, `copilot`, `omp`) | not natively verified | none without hooks or wrapper | `driver.reportsState(kind)` should return `false` unless OSC 7501 emission is confirmed for that CLI, so `Lane.launch` stays `null` and lanes do not falsely stall after 30 s. |

### Does Rex reach the Windows host from the controller?

Yes. The controller reaches the Windows host (`rex 1.0.1`, API revision 31) via `rex -S <host>` over `ssh://`. All 18 `LaneDriver` operations pass, `rex cp` transfers files cleanly, `rex events` streams OSC 7501 events, and `gh auth status` plus `git ls-remote` succeed inside Rex sessions using the Windows credential store.

Latency is higher than on Tailscale hosts because every `rex -S <host>` subprocess opens a new SSH connection (about 1.0 to 1.1 s base overhead per CLI call). Switching the Windows host to Rex's built-in Tailscale listener (if enabled later) or reusing a single Rex control connection inside `drivers/rex.mjs` would reduce latency to match the Linux and macOS hosts.

### What does each agent CLI do on first start in a new worktree, in particular a trust prompt?

A new git worktree has a path the agent CLI has not opened before. Depending on how each CLI keys its trust store (recorded from Workrex `src/agent_trust.rs` in `docs/lanes/audit/config.md` S11 and live harness runs in `plugins/pstack/skills/poteto-mode/references/foreign-harness.md`), the first start either inherits trust from the main repository or blocks on an interactive folder-trust dialog:

| Agent CLI (`kind`) | Trust store file | Trust key scope | First start in a new worktree without `preapprove` | Behavior with `lane` `preapprove` or launch flags |
| --- | --- | --- | --- | --- |
| `claude` | `$CLAUDE_CONFIG_DIR/.claude.json` or `~/.claude.json` (`projects[dir].hasTrustDialogAccepted = true`) | main repository (also checked per directory path) | Shows folder trust dialog ("Yes, proceed" / "No, exit") and waits; reports `blocked` via OSC 7501. | `preapprove` marks the directory trusted before launch; trust failure is a warning, never fatal. |
| `codex` | `$CODEX_HOME/config.toml` or `~/.codex/config.toml` (`projects` table, `trust_level = "trusted"`) | main repository | Prompts to trust the directory if the repository root is not already trusted; `-a never` suppresses command approvals once trusted. | `preapprove` writes the `trusted` entry for the repository root. |
| `grok` | `$GROK_HOME/trusted_folders.toml` or `~/.grok/` | main repository | Prompts to trust the folder on first run (`y` accepts); subsequent worktrees of the same repo inherit trust once the main checkout is trusted. | `preapprove` marks the main repository trusted; `--always-approve` clears command approvals. |
| `muse` | `$XDG_CONFIG_HOME/muse/trust.json` or `~/.config/muse/trust.json` (`projects[dir].decision = "trusted"`) | worktree and working directory | Shows a workspace trust prompt on every new worktree path. | `preapprove` marks the worktree and working directory trusted (and `forgetTrust` clears it on removal); `--trust-workspace` or `--yolo` also bypasses the prompt. |
| `agy` | `~/.gemini/antigravity-cli/settings.json` (`trustedWorkspaces` list) | worktree and working directory | Shows a folder trust dialog once per new worktree path (`Enter` accepts); reports `blocked` via OSC 7501. | `preapprove` adds the worktree and working directory (and `forgetTrust` removes them on teardown). |
| `pi` | project trust via `--approve` / `--no-approve` | per-project / invocation flag | Prompts on untrusted project extensions unless `--approve` or `--no-approve` is passed; reports `blocked` via OSC 7501 when a dialog opens. | Pass `--approve` or `--no-approve` matching parent project trust. |
| `gemini`, `copilot`, `opencode`, `omp` | no Workrex `agent_trust.rs` store | varies by CLI | May prompt on first start if the CLI adds workspace trust; because they do not emit OSC 7501 natively, a stuck prompt is visible only via `capture`. | Start with the CLI's non-interactive approval flags where supported and inspect `capture` if idle. |

## Implementation notes for unit 12 (`drivers/rex.mjs`)

- **Layout schema for multi-pane `open`**: `session.new_window` expects `window_label` (not `label`), and `session.create` expects `initial_windows: [{ window_label, layout }]`. Split nodes use `{ split: { direction: "horizontal" | "vertical", ratio, before: { block: { flavor, options?, label? } }, after: { block: ... } } }`.
- **`rex split --json` output**: Returns `{ anchor_id, block_ids: [...], split_ids: [...], revision }`. Read the new block ID from `block_ids[0]`.
- **`rex session inspect --json` block listing**: Blocks live under `windows[i].layers[j].blocks[k].block_id` (not `windows[i].block_ids`).
- **`target.resolve` for `find` and `adopt`**: Call `rex api call target.resolve <json>` (works with or without `-s <session>` across API revisions 24 and 31; omit `-s` when resolving across sessions). Pass `{ kinds: ["session"], queries: [label] }` for sessions, and `{ kinds: ["window" | "block"], queries: [idOrLabel], scope: { session: sessionId } }` for windows and blocks. Results live in `results[0]` with `status: "resolved"` and `target`.
- **`epoch` for `resurrect` (Audit S11)**: Read `instance_id` from `rex whoami --json` (or `rex api call server.status '{}'`). Present and stable on both API revision 24 and API revision 31; never restart a Rex server.
- **Bracketed paste (`send` with `paste: true`)**: Use `rex api call -s <session> block.event '{"block_id":"...","event":{"type":"paste","payload":{"text":"..."}}}'`, followed by `rex send-key -s <session> -b <block> enter` when `submit: true`.
- **Key translation (`keys`)**: Translate tmux key names to Rex `send-key` syntax (`Enter` to `enter`, `Escape` to `escape`, `BSpace` to `backspace`, `C-c` to `ctrl+c`, `C-d` to `ctrl+d`, `S-Tab`/`BTab` to `shift+tab`, `M-x` to `alt+x`).

## Rex driver implementation (`drivers/rex.mjs`)

Unit 12 implements all 19 methods of `LaneDriver` in `plugins/pstack/skills/lane/scripts/lib/drivers/rex.mjs`. Every call passes an argument list to `rex` with `--autostart=false` and `shell: false`. No method constructs a shell string.

### Session references

Each session reference is an opaque, self-contained `rex:1:<base64url>` string that encodes `{ v: 1, kind, host, sessionId, windowId, blockId }`. `kind` is `"session"` for session-mode `open`, `"window"` for window-mode `open`, and `"pane"` for `split` or adopted block IDs. `close`, `rename`, `focus`, and `isCurrent` branch on `kind` so closing a split closes only that block, closing a window-mode lane closes only that window, and closing a session-mode lane kills the whole session.

For a window reference, `isCurrent` first matches the caller's session and window. Window-mode `open` records the selected window's initial blocks in the optional v1 field `blockIds`. Window references from `find` and `adopt` record the blocks visible at lookup. With the same block list and the same primary block, all three methods return the same reference string. A change in layout or focused block can produce a different reference on a later lookup. Older v1 references without `blockIds` still decode, but their strings differ from newer references that include the list. Any member of that list counts as current, so a command in a sibling pane can defer closing its own window. When the list is absent or empty, the driver matches `blockId`. If the reference also lacks a block ID (`blockId: null`), the session and window match is sufficient. Session references still match any block in the session.

A split created after `open` has its own pane reference. The reference returned by `open` excludes later splits, including manual splits and those created by `lane run`. A command in one of these panes can therefore close its containing window without deferring teardown. A window reference with no block information matches every split in that window.

### `exec` and `put`

- **`exec`**: Rex detached terminal blocks merge `stdout` and `stderr` in a PTY and can prepend login banners or wrap long lines. `drivers/rex.mjs` runs a detached `com.superlogical.terminal.shell` block executing `[jsBin, "-e", helper, "--", payloadJson]`. The helper spawns `argv` with `shell: false`, separates `stdout` and `stderr`, enforces `timeoutMs`, and writes a base64-framed JSON envelope between `__LANE_EXEC_START__` and `__LANE_EXEC_END__`. This preserves exact streams, exit codes, and `env` across API revisions 24, 31, and 37 on macOS, Linux, and Windows. Timeouts return `{ code: 1, ... }` (never exit `124`), and spawn errors throw `LaneError("error", ...)`. The detached block always closes in `finally`, and any temporary session created on an empty host is killed in `finally`.
- **`put`**: Validates local file existence first, then calls `rex cp -- <local> <remote>` (with Windows drive paths normalized to `:/C:/...`), which replaces existing files atomically. When `rex cp` fails because the target parent directory does not exist, `put` creates the parent directory via `exec` and retries `rex cp`.

### `OpenOpts` approximations

Rex does not expose every `OpenOpts` field directly. `drivers/rex.mjs` applies the nearest behavior and never fails a lane for these differences:

- **`Pane.size`**: Rex layout splits accept a fractional `ratio` between `0.05` and `0.95`, not fixed row or column counts. When `Pane.percentage` is set (`1` to `100`), the driver converts it to `ratio = clamp(1 - percentage / 100, 0.05, 0.95)`. When only `Pane.size` is set, the driver uses the default `0.5` split ratio.
- **`OpenOpts.focus` across sessions**: `session.create` leaves connected GUI clients on their current session. Whenever `focus` is `true` in `open()`, or when `focus()` targets any session, window, or pane, the driver focuses the block or window and calls `rex do session.select` on a best-effort basis. Headless servers without a GUI client ignore client focus failures.
- **`OpenOpts.focus: false` with `Pane.focus`**: In existing sessions, `rex block focus` activates the block's window as a side effect, so the driver skips `block focus` and `window focus` when `OpenOpts.focus` is `false`. When `open()` creates a brand-new session with `OpenOpts.focus: false`, the driver still applies an explicit `Pane.focus` or `Pane.zoom` inside that new session without calling `session.select`, leaving the caller's view unchanged.
- **`OpenOpts.after: "current"`**: In window mode, when the caller's window is in the target session, the driver runs `rex window move --after <callerWindowId>` on a best-effort basis. Older servers without `window move` or callers outside that session keep the window at the end.
- **API revision 24 default-shell `env`**: API revision 24 lacks `options.env` on `com.superlogical.terminal.shell`. `argv` panes wrap with `env K=V ...` and `run` panes prefix POSIX `export` statements before typing the command. Plain default-shell panes (neither `run` nor `argv`) require API revision 31 or newer to carry `OpenOpts.env` or `Pane.env`.

### `OpenOpts.parentSession`

In `mode: "window"`, a non-empty `OpenOpts.parentSession` string (after trimming leading and trailing Unicode `White_Space` to match Rex's Rust `str::trim()`, which strips `U+0085` and preserves `U+FEFF`) overrides `OpenOpts.group`, any configured `defaultSession`, and the caller's session:

- **Reuse or create**: The driver trims leading and trailing Unicode `White_Space` from `parentSession` (matching Rex's Rust `str::trim()`, stripping `U+0085` and preserving `U+FEFF`), lists sessions on the target host, and matches `(session.label ?? session.name) === trimmedParent`. If a matching session exists, it adds the new window(s) there with `session.new_window`. Otherwise it creates a new session with `label: trimmedParent` and `initial_windows[0].window_label: opts.name`, passing the label literally inside the JSON payload argument (never shell-interpolated). The returned `kind: "window"` reference encodes the target `sessionId` so closing the window leaves sibling windows in that parent session alive.
- **Omitted, `null`, `""`, or Unicode `White_Space`-only**: Preserves the default window-mode resolution order (`opts.group`, then `defaultSession`, then caller session, then first existing session or a new unlabeled session).
- **Validation**: Non-string, non-nullish values and any non-empty (after Unicode `White_Space` trimming) `parentSession` with `mode: "session"` reject immediately with `LaneError("error", ...)` before making any Rex transport call. `mode: "session"` with `parentSession: null`, omitted, `""`, or Unicode `White_Space`-only succeeds normally.

### `epoch` and `resurrect`

`epoch(host)` reads `boot_id` or `instance_id` from `rex --autostart=false whoami --json`, falling back to `rex api call server.status '{}'`. Rex keeps this value stable while the server runs and generates a new one on restart, so `resurrect` reopens a lane only after a server restart.

### `status`, `watch`, and time resolution

- **Block method names across API revisions**: Rex API revision 37 exposes short block method names (`program_status`, `process`, `title`) on `rex block call` instead of `com.superlogical.terminal.<method>`. The driver tries the qualified name first, falls back to the short name on `has no method`, and caches short-name mode per host.
- After filtering by foreground ownership, `selectProgramStatus` prefers root records, whose `id` is absent, null, or an empty string. A root reporting `idle` or `done` still supplies the lane state when a named child reports `blocked`. If only named records remain, it ranks those. Within either group, it selects `blocked > working > error > done > idle` and breaks ties by the latest `updated_at`.
- **Whole-second time resolution and stateless reads**:
	- `activeAt`: Taken directly from Rex's OSC 7501 `record.updated_at` on the Rex server's clock and truncated to whole seconds.
	- `changedAt`: Equal to `activeAt` from the same `program_status` read reply (`changedAt <= activeAt <= now`). `drivers/rex.mjs` holds no per-block status map across calls, so overlapping reads cannot overwrite a newer turn's `changedAt` with a stale read's timestamp, and every CLI process observes the same values as a long-running watcher. On Rex, `changedAt` stays stable across repeat reads and typed input, and moves when Rex receives another OSC 7501 report (even with the same state).
	- `now`: For the local host (`host === null`), the driver reads the local clock directly at whole-second resolution. For remote hosts, Rex `program_status` omits `now` on tested revisions (24, 31, and 37), so the driver measures and caches the remote host's clock offset once per host from a lightweight `rex events` `connected_at` timestamp (falling back to `exec` `Date.now()`, without caching failed probes), computes `now` on the remote host's clock, and floors it at `activeAt` so asymmetric RTT near a second boundary never puts `now` earlier than `activeAt`.
- **`statusMany` omitted**: Rex exposes `program_status`, `process`, and `title` only as per-block methods via `block.method` (`rex block call -s <session> -b <block> <method>`) with no multi-block or multi-session batch RPC across API revisions 24, 31, and 37. `drivers/rex.mjs` omits optional `statusMany` so callers fall back to per-session `status()` calls directly.
- **`watch`**: Subscribes to `rex events -s <session> --json` and treats status events strictly as wake-ups (ignoring event-embedded states and timestamps, keeping at most one status read in flight and one pending, and emitting only what `readStatus` returns). It runs a deduplicated attach sync on `client_connected` (even if a bounded fallback timer fired earlier on a slow connection) while reusing the stream's own `connected_at` for remote clock offset, refreshes on `program_status_changed`, `program_status_removed`, `child_exited`, and `process_changed`, emits `null` once when the block, window, or session closes or returns to shell, rejects with `LaneError` if the stream drops unexpectedly while the agent is still alive, and aborts the event stream, clock probe, and any in-flight status child processes immediately on `AbortSignal`.

### `reportsState(kind)`

`reportsState(kind)` returns `true` for the four agent CLIs confirmed to emit native OSC 7501 reports to Rex:

- `claude`
- `agy`
- `codex`
- `pi`

All other agent kinds (`gemini`, `grok`, `muse`, `opencode`, `copilot`, `omp`, and unknown strings) return `false`.

### Controller conformance result

Verified via `bun test tests/lane-driver-rex.test.mjs`:

- Pure-helper and fake-transport unit tests: 53 passed, 0 failed.
- Real-Rex `conformance()` suite (with `readFocus`, `readParentSession`, real OSC 7501 `triggerState`, `unreachableSession`, and `scriptedAdoptId` inside an isolated `probe-279-*` session): 23 passed, 0 failed, 0 skipped, with 0 leftover `probe-279-*` sessions verified afterward.
