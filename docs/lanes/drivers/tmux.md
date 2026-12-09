# tmux driver

The tmux driver at `plugins/pstack/skills/lane/scripts/lib/drivers/tmux.mjs` lets a coordinator that sits in tmux open lanes on the local machine. It implements the 19-method `LaneDriver` contract from `plugins/pstack/skills/lane/scripts/lib/types.mjs`.

## Local-only scope

tmux has no remote transport. Under [decision 0001](../../decisions/0001-one-lane-contract-three-drivers.md), the tmux driver hosts local lanes only.

- `available(host)` returns `false` without spawning a subprocess whenever `host` is not `null`. For `host === null`, it runs `tmux -V` and returns `true` when exit status is `0`.
- `exec`, `put`, `open`, `find`, `epoch`, and `adopt` refuse any non-null `host` with `LaneError("error", ...)` stating that tmux hosts local lanes only and instructing the caller to pass `--mux` to choose a remote-capable multiplexer.
- `exec` runs `argv` directly with `spawn(argv[0], argv.slice(1), { shell: false })`. On `timeoutMs`, it terminates the child and returns exit code `1` with a timeout diagnostic in `stderr` (never surfacing as exit `124`).
- `put` writes a temporary file in the destination directory, copies the file mode, and renames it into place atomically.

## Agent state reporting

tmux does not implement a program status protocol such as OSC 7501. Under [decision 0001](../../decisions/0001-one-lane-contract-three-drivers.md), the driver reports no agent state and never invokes `screen-classifier.mjs`.

- `reportsState(kind)` always returns `false`.
- `status(session)` returns `null` when the reference is invalid or from an earlier tmux server epoch, the pane is dead (`#{pane_dead} === "1"`), the pane is missing, or the pane's interactive shell holds the foreground with no foreground child process group (`pgid === tpgid`).
- For any other running foreground process, including a foreground child shell (`pgid !== tpgid`), `status(session)` returns `{ state: "unknown", changedAt: null, activeAt, now, title?, app? }`.
- Because tmux 3.4 leaves `#{pane_activity}` empty, `activeAt` comes from `#{window_activity}` (Unix seconds converted to ISO 8601). Activity granularity is per window rather than per pane.
- Because `reportsState` is `false` and `changedAt` is `null`, a tmux lane never triggers stall detection, and `lane wait` ends only at timeout or when the foreground process exits.
- `watch(session, onChange, signal)` reads status immediately, then waits at least two seconds between reads. Set `pollIntervalMs` to request a longer interval. Its timer keeps Node callers alive while watching. The watcher emits changes to `state`, `changedAt`, `activeAt`, `title`, or `app`. When the pane exits or closes, it emits `null` and returns. Aborting cancels a pending delay and suppresses further observations.

## Session reference format

Every reference persisted in `lane.json` is stateless and bound to the tmux server epoch that created it:

```text
tmux:<scope>:<targetId>:<paneId>:<pid>-<start_time>
```

| Field | Allowed values | Meaning |
| --- | --- | --- |
| `<scope>` | `session`, `window`, `pane` | Ownership unit targeted by `alive`, `close`, `rename`, `focus`, and `isCurrent`. |
| `<targetId>` | `$N` for `session`, `@N` for `window`, `%N` for `pane` | tmux server ID for the owned scope. |
| `<paneId>` | `%N` | tmux pane ID targeted by `send`, `keys`, `capture`, `status`, and `split`. |
| `<pid>-<start_time>` | positive integers | Server boot identity (`#{pid}-#{start_time}`). After a tmux server restart, old references no longer match reused IDs: `alive` and `isCurrent` return `false`, `status` returns `null`, `close` returns without killing any target, and mutating methods throw `LaneError("notFound", ...)`. |

`parseRef` requires the prefix of `<targetId>` to match `<scope>` and requires a valid `<pid>-<start_time>` suffix. Invalid references make `alive`, `isCurrent`, and `status` return `false` or `null`, make `close` return without error, and make mutating or capture methods throw `LaneError("notFound", ...)`.

## Open options and nearest-thing fallbacks

`open(host, opts)` translates `OpenOpts` into tmux session, window, and pane commands.

- **Argument escaping and per-pane environment isolation.** Every argument passed to tmux escapes a trailing `;` as `\;` so tmux never splits a single CLI call into multiple commands. Panes with environment variables (`OpenOpts.env` or `Pane.env`) or a single-element `argv` run through `env -- [K=V ...] <argv...>` rather than `new-session -e` or a one-argument shell command string, preventing both session-wide environment leakage across panes or grouped lanes and shell word-splitting of paths containing spaces. When `argv[0]` contains `=`, the driver inserts `/bin/sh -c 'exec "$@"' _` before `argv` (after `env -- [K=V ...]` when env vars are set) so `env(1)` never parses the program path as an assignment and the target runs with its exact argument list. Because `OpenOpts.env` is applied per pane rather than stored in the tmux session environment, later `split(session, pane)` calls apply only `pane.env` and do not inherit `OpenOpts.env`.
- **Server-exit retry on `new-session`.** When a preceding `close` empties a tmux server, the next `open` can connect while the server is exiting and fail with `server exited unexpectedly`. The driver retries `new-session` with short backoff while the old server finishes shutting down.
- **Window mode inside tmux.** When `env.TMUX` is set and the caller pane resolves, `mode: "window"` runs `tmux new-window -d`. Setting `after: "current"` passes `-a -t <callerWindowId>`. Setting `after: "last"` queries `list-windows` for the highest window index in the caller's session and passes `-a -t <callerSessionId>:<maxIndex>` so the new window lands rightmost. For multi-window opens with `after: "last"` or `after: "current"`, each later window chains `-a -t <prevWindowId>` so all created windows stay contiguous at that position. Omitting `after` passes `-t <callerSessionId>:`. The returned scope is `window`.
- **Window mode outside tmux.** When `env.TMUX` is unset or does not resolve to a live pane, `mode: "window"` falls back to a detached session via `tmux new-session -d -s <name>`. The returned scope is `session`.
- **Session mode.** `mode: "session"` creates a detached session with `tmux new-session -d -s <name>` (passing `-n <win0.name>` when set) and appends additional windows with `tmux new-window -d -t <sessionId>:`. The returned scope is `session`.
- **Parent session placement (`OpenOpts.parentSession`).** When `mode: "window"` sets a non-empty `parentSession`, the driver checks `tmux has-session -t =<parentSession>` and either creates that session (`new-session -d -s <parentSession> -n <name>`) or adds a window to it (`new-window -d -t =<parentSession>: -n <name>`, or rightmost via `list-windows` when `after: "last"`). Session names matching tmux `$N` ID syntax are resolved via `list-sessions` exact name matching so they do not misroute to session ID `$N`. Concurrent `open()` races (`duplicate session` on `new-session` or a missing session on `new-window`) are retried automatically. The returned scope is `window`, so closing one lane removes only its window and leaves sibling windows alive; closing the last window lets tmux destroy the empty session. A per-open `parentSession` overrides `opts.group` and the caller's session, and works even when `env.TMUX` is unset. Absent, `null`, or `""` `parentSession` keeps the default behavior. Passing a non-empty `parentSession` with `mode: "session"`, or a non-string non-null value, fails with `LaneError("error", ...)` before running tmux. `parentSession` is passed as a single argv element with no shell interpolation, with `.` and `:` sanitized to `_`, `#` doubled to `##` on `new-session -s` so tmux never runs format expansion or `#(...)` shell commands, and any trailing `;` escaped as `\;`.
- **Session grouping.** When `opts.group` is set, the driver chooses the group session name from the caller's window name when the caller sits in tmux with `#{automatic-rename} === "0"` and a non-empty window name. Otherwise it uses `opts.group.project`. When that label equals the caller's session name, the driver appends `(worktrees)` after a space so worktree windows stay out of the coordinator's session. It checks `tmux has-session -t =<groupSession>` and adds a window to an existing group session or creates a new one. The returned scope is `window`, so closing one lane removes only its window.
- **Session name sanitization.** tmux converts `.` and `:` in session names to `_`. The driver replaces `.` and `:` with `_` before passing session names to `new-session`, `has-session`, `new-window -t =<session>:`, and `rename-session`. When `find` sees no exact session or window name match, it checks the sanitized session name. Window names keep `.` and `:` verbatim.
- **Pane commands.** A pane cannot specify both `run` and `argv`. Panes with `argv` pass their argument list directly with no shell wrapper and close when the command exits. In a multi-pane window, if pane 0 runs an `argv` command that exits before subsequent `split-window` calls execute, tmux destroys pane 0 and `open` fails because the driver does not mutate global `remain-on-exit`. Panes with `run` or neither field start `$SHELL`, defaulting to `/bin/bash`. For `run` panes, the driver polls `capture-pane -p` and `#{pane_pid}\t#{pane_current_command}` in parallel until each shell prints a prompt and holds the foreground with no foreground child process group, up to `shellReadyTimeoutMs` (default 5000 ms). It then types the command with `send-keys -l --` and `Enter`. For non-POSIX shells (`fish`, `csh`, `tcsh`, `nu`, `nushell`, `elvish`, `xonsh`, or `pwsh`), the driver wraps `run` as `sh -c '<single-quoted>'`.
- **Splits, titles, focus, and zoom.** Subsequent panes without `split` are skipped silently, matching [audit config S1](../audit/config.md). Splits pass `-h` for `horizontal` and `-v` for `vertical`, `-l <percentage>%` or `-l <size>`, and `-t <targetPaneId>` using `pane.target` or the most recently created pane. Each pane with `name` receives `select-pane -T <name>`. Within each window, the last pane with `focus` or `zoom` receives `select-pane`. Because tmux can zoom only the active pane, `resize-pane -Z` runs only when the zoomed pane is also the window's final focused pane. When `opts.focus` is `true` and the caller sits in tmux, the driver runs `select-window`, `select-pane`, and `switch-client` when the target sits in another session. On a detached server with no attached client, `switch-client` ignores `no current client`. Outside tmux, `opts.focus` and `focus(session)` make no client focus change.
- **Session liveness and focus fallback.** `alive(session)` checks the owned scope (`list-panes -s -t $S` for `session`, `list-panes -t @W` for `window`, `display-message -t %P` for `pane`) rather than only the agent pane, so a surviving session or window remains alive after its agent pane exits. `focus(session)` targets the agent pane when live (`#{pane_dead} !== "1"`), falls back to a live sibling pane in the owned session or window when the agent pane has exited or stays dead under `remain-on-exit on`, and throws `LaneError("notFound", ...)` when no live pane remains.
- **Returned pane.** `open` returns the reference for the first pane across all windows with `agent: true`, or `windows[0].panes[0]` when none is marked.

## Operations matrix

Every tmux invocation passes explicit argument arrays with `shell: false` and escapes any argument ending in `;` as `\;`. No command uses a shell string.

| Method | Scope or target | tmux commands |
| --- | --- | --- |
| `available` | local only | `tmux -V` (returns `false` for non-null `host`) |
| `exec` | local only | Direct `spawn(argv[0], argv.slice(1), { shell: false })` |
| `put` | local only | Atomic local temp write, `chmod`, and `rename` |
| `epoch` | local server | `tmux display-message -p "#{pid}\t#{start_time}"` |
| `find` | exact session or window name | `tmux list-panes -a -F "#{pid}-#{start_time}\t#{session_id}\t#{session_name}\t#{window_id}\t#{window_name}\t#{pane_id}\t#{window_active}\t#{pane_active}"` |
| `adopt` | `%N` (`pane`), `@N` (`window`), or `$N` (`session`) | `tmux list-panes -a -F "#{pid}-#{start_time}\t#{session_id}\t#{window_id}\t#{pane_id}\t#{window_active}\t#{pane_active}"` |
| `open` | session or window | `display-message`, `list-windows`, `has-session`, `new-session`, `new-window`, `split-window`, `select-pane`, `resize-pane -Z`, `capture-pane`, `send-keys`, `select-window`, `switch-client` |
| `send` | pane | Epoch check, then typed `tmux send-keys -t %P -l -- <text>` or pasted `tmux set-buffer -b <buf> -- <text>` and `tmux paste-buffer -p -d -b <buf> -t %P`. Submit appends `tmux send-keys -t %P Enter`. |
| `keys` | pane | Epoch check, then `tmux send-keys -t %P <key...>` |
| `capture` | pane | Epoch check, then full `tmux capture-pane -p -J -t %P -S -` (raw output) or bounded `tmux capture-pane -p -J -t %P -S -<lines>` (trims trailing blank padding, keeps ANSI codes). |
| `status` | pane | `tmux display-message -p -t %P "#{pid}-#{start_time}\t#{pane_id}\t#{pane_dead}\t#{pane_pid}\t#{pane_current_command}\t#{pane_start_command}\t#{window_activity}\t#{pane_title}"` |
| `watch` | pane | Polls `status` every `pollIntervalMs`, interruptible by `AbortSignal` |
| `alive` | session, window, or pane | `tmux list-panes -s -t $S`, `tmux list-panes -t @W`, or `tmux display-message -p -t %P`, verifying server epoch and a live pane |
| `reportsState` | none | Constant `false` |
| `rename` | session or window | Epoch check, then `tmux rename-session -t $S -- <name>` or `tmux rename-window -t @W -- <name>` |
| `focus` | window or session | Epoch-verified `display-message` lookup with `list-panes` fallback on surviving scope, then inside tmux `select-window`, `select-pane`, and `switch-client` across sessions |
| `close` | session, window, or pane | Epoch check, then `tmux kill-session -t $S`, `tmux kill-window -t @W`, or `tmux kill-pane -t %P` (no-op on server mismatch or missing target) |
| `isCurrent` | caller `$TMUX_PANE` | `tmux display-message -p -t $TMUX_PANE "#{pid}-#{start_time}\t#{session_id}\t#{window_id}\t#{pane_id}"` |
| `split` | pane | Epoch check, then `tmux split-window -d -h` (or `-v`) `[-l <size>]` `-t %P` `-c <cwd>` `-P -F "#{pid}-#{start_time}\t#{pane_id}" -- [env -- K=V ...] <argv or shell>` (applies `pane.env` only, not `OpenOpts.env`) |

## Verification

Run the unit suite and the isolated real-tmux conformance suite from the repository root:

```sh
bun test tests/lane-driver-tmux.test.mjs
```

The real-tmux tests spawn private servers with `tmux -L probe-64-*` sockets, tear down each server in a `finally` block, and verify that no probe server remains.
