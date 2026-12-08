# tmux driver

The tmux driver at `plugins/pstack/skills/lane/scripts/lib/drivers/tmux.mjs` lets a coordinator that sits in tmux open lanes on the local machine. It implements the 19-method `LaneDriver` contract from `plugins/pstack/skills/lane/scripts/lib/types.mjs`.

## Local-only scope

tmux has no remote transport. Under [decision 0001](../../decisions/0001-one-lane-contract-three-drivers.md), the tmux driver hosts local lanes only.

- `available(host)` returns `false` without spawning a subprocess whenever `host` is not `null`. For `host === null`, it runs `tmux -V` and returns `true` when exit status is `0`.
- `exec`, `put`, `open`, `find`, `epoch`, and `adopt` refuse any non-null `host` with `LaneError("error", ...)` stating that tmux hosts local lanes only and instructing the caller to pass `--mux` to choose a remote-capable multiplexer.
- `exec` runs `argv` directly with `spawn(argv[0], argv.slice(1), { shell: false })`. On `timeoutMs`, it terminates the child and throws `LaneError("timeout", ...)`.
- `put` writes a temporary file in the destination directory, copies the file mode, and renames it into place atomically.

## Agent state reporting

tmux does not implement a program status protocol such as OSC 7501. Under [decision 0001](../../decisions/0001-one-lane-contract-three-drivers.md), the driver reports no agent state and never invokes `screen-classifier.mjs`.

- `reportsState(kind)` always returns `false`.
- `status(session)` returns `null` when the reference is invalid, the pane is dead (`#{pane_dead} === "1"`), the pane is missing, or the pane's interactive shell holds the foreground.
- For any other running foreground process, `status(session)` returns `{ state: "unknown", changedAt: null, activeAt, now, title?, app? }`.
- Because tmux 3.4 leaves `#{pane_activity}` empty, `activeAt` comes from `#{window_activity}` (Unix seconds converted to ISO 8601). Activity granularity is per window rather than per pane.
- Because `reportsState` is `false` and `changedAt` is `null`, a tmux lane never triggers stall detection, and `lane wait` ends only at timeout or when the foreground process exits.
- `watch(session, onChange, signal)` polls `status(session)` on `pollIntervalMs` (default 250 ms), emits on any change in `state`, `changedAt`, `activeAt`, `title`, or `app`, emits `null` and returns once the pane exits or closes, and stops immediately when `signal` aborts.

## Session reference format

Every reference persisted in `lane.json` is stateless and follows one syntax:

```text
tmux:<scope>:<targetId>:<paneId>
```

| Field | Allowed values | Meaning |
| --- | --- | --- |
| `<scope>` | `session`, `window`, `pane` | Ownership unit targeted by `close`, `rename`, `focus`, and `isCurrent`. |
| `<targetId>` | `$N` for `session`, `@N` for `window`, `%N` for `pane` | Immutable tmux server ID for the owned scope. |
| `<paneId>` | `%N` | Immutable tmux pane ID targeted by `send`, `keys`, `capture`, `status`, `alive`, and `split`. |

`parseRef` requires the prefix of `<targetId>` to match `<scope>`. Invalid references make `alive`, `isCurrent`, and `status` return `false` or `null`, make `close` return without error, and make mutating or capture methods throw `LaneError("notFound", ...)`.

## Open options and nearest-thing fallbacks

`open(host, opts)` translates `OpenOpts` into tmux session, window, and pane commands.

- **Window mode inside tmux.** When `env.TMUX` is set and the caller pane resolves, `mode: "window"` runs `tmux new-window -d`. Setting `after: "current"` passes `-a -t <callerWindowId>`. Setting `after: "last"` or omitting `after` passes `-t <callerSessionId>:`. The returned scope is `window`.
- **Window mode outside tmux.** When `env.TMUX` is unset or does not resolve to a live pane, `mode: "window"` falls back to a detached session via `tmux new-session -d -s <name>`. The returned scope is `session`.
- **Session mode.** `mode: "session"` creates a detached session with `tmux new-session -d -s <name>` (passing `-n <win0.name>` when set) and appends additional windows with `tmux new-window -d -t <sessionId>:`. The returned scope is `session`.
- **Session grouping.** When `opts.group` is set, the driver chooses the group session name from the caller's window name when the caller sits in tmux with `#{automatic-rename} === "0"` and a non-empty window name. Otherwise it uses `opts.group.project`. When that label equals the caller's session name, the driver appends `(worktrees)` after a space so worktree windows stay out of the coordinator's session. It checks `tmux has-session -t =<groupSession>` and adds a window to an existing group session or creates a new one. The returned scope is `window`, so closing one lane removes only its window.
- **Session name sanitization.** tmux converts `.` and `:` in session names to `_`. The driver replaces `.` and `:` with `_` before passing session names to `new-session`, `has-session`, `new-window -t =<session>:`, and `rename-session`. When `find` sees no exact session or window name match, it checks the sanitized session name. Window names keep `.` and `:` verbatim.
- **Pane commands.** A pane cannot specify both `run` and `argv`. Panes with `argv` pass `-- ...pane.argv` directly to tmux with no shell wrapper and close when the command exits. Panes with `run` or neither field start `$SHELL`, defaulting to `/bin/bash`. For `run` panes, the driver polls `capture-pane -p` and `#{pane_current_command}` in parallel until each shell prints a prompt and holds the foreground, up to `shellReadyTimeoutMs` (default 3000 ms). It then types the command with `send-keys -l --` and `Enter`. For non-POSIX shells (`fish`, `csh`, `tcsh`, `nu`, `nushell`, `elvish`, `xonsh`, or `pwsh`), the driver wraps `run` as `sh -c '<single-quoted>'`.
- **Splits, titles, focus, and zoom.** Subsequent panes without `split` are skipped silently, matching [audit config S1](../audit/config.md). Splits pass `-h` for `horizontal` and `-v` for `vertical`, `-l <percentage>%` or `-l <size>`, and `-t <targetPaneId>` using `pane.target` or the most recently created pane. Each pane with `name` receives `select-pane -T <name>`. Within each window, the last pane with `focus` or `zoom` receives `select-pane`, and `zoom` applies `resize-pane -Z`. When `opts.focus` is `true` and the caller sits in tmux, the driver runs `select-window`, `select-pane`, and `switch-client` when the target sits in another session. On a detached server with no attached client, `switch-client` ignores `no current client`. Outside tmux, `opts.focus` and `focus(session)` make no client focus change.
- **Returned pane.** `open` returns the reference for the first pane across all windows with `agent: true`, or `windows[0].panes[0]` when none is marked.

## Operations matrix

Every tmux invocation passes explicit argument arrays with `shell: false`. No command uses a shell string.

| Method | Scope or target | tmux commands |
| --- | --- | --- |
| `available` | local only | `tmux -V` (returns `false` for non-null `host`) |
| `exec` | local only | Direct `spawn(argv[0], argv.slice(1), { shell: false })` |
| `put` | local only | Atomic local temp write, `chmod`, and `rename` |
| `epoch` | local server | `tmux display-message -p "#{pid}\t#{start_time}"` |
| `find` | exact session or window name | `tmux list-panes -a -F "#{session_id}\t#{session_name}\t#{window_id}\t#{window_name}\t#{pane_id}\t#{window_active}\t#{pane_active}"` |
| `adopt` | `%N`, `@N`, or `$N` | `tmux list-panes -a -F "#{session_id}\t#{window_id}\t#{pane_id}\t#{window_active}\t#{pane_active}"` |
| `open` | session or window | `display-message`, `has-session`, `new-session`, `new-window`, `split-window`, `select-pane`, `resize-pane -Z`, `capture-pane`, `send-keys`, `select-window`, `switch-client` |
| `send` | pane | Typed: `tmux send-keys -t %P -l -- <text>`. Pasted: `tmux set-buffer -b <buf> -- <text>` and `tmux paste-buffer -p -d -b <buf> -t %P`. Submit appends `tmux send-keys -t %P Enter`. |
| `keys` | pane | `tmux send-keys -t %P <key...>` |
| `capture` | pane | Full: `tmux capture-pane -p -J -t %P -S -` (raw output). Bounded: `tmux capture-pane -p -J -t %P -S -<lines>` (trims trailing blank padding, keeps ANSI codes). |
| `status` | pane | `tmux display-message -p -t %P "#{pane_id}\t#{pane_dead}\t#{pane_current_command}\t#{pane_start_command}\t#{window_activity}\t#{pane_title}"` |
| `watch` | pane | Polls `status` every `pollIntervalMs`, interruptible by `AbortSignal` |
| `alive` | pane | `tmux display-message -p -t %P "#{pane_id}\t#{pane_dead}"` |
| `reportsState` | none | Constant `false` |
| `rename` | session or window | `tmux rename-session -t $S -- <name>` or `tmux rename-window -t @W -- <name>` |
| `focus` | window or session | `tmux display-message` lookup, then inside tmux: `select-window`, `select-pane`, and `switch-client` across sessions |
| `close` | session, window, or pane | `tmux kill-session -t $S`, `tmux kill-window -t @W`, or `tmux kill-pane -t %P` (idempotent on missing targets) |
| `isCurrent` | caller `$TMUX_PANE` | `tmux display-message -p -t $TMUX_PANE "#{session_id}\t#{window_id}\t#{pane_id}"` |
| `split` | pane | `tmux split-window -d -h` (or `-v`) `[-l <size>]` `[-t %P]` `-c <cwd>` `[-e K=V]` `-P -F "#{pane_id}" -- <argv or shell>` |

## Verification

Run the unit suite and the isolated real-tmux conformance suite from the repository root:

```sh
bun test tests/lane-driver-tmux.test.mjs
```

The real-tmux tests spawn private servers with `tmux -L probe-64-*` sockets, tear down each server in a `finally` block, and verify that no probe server remains.
