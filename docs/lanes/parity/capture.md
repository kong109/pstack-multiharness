# Command parity: `capture`

This document records the Workrex `capture` behavior at tag `v0.1.284-rex.2` (`src/command/capture.rs` and `src/cli.rs:641-650,1316`) that `plugins/pstack/skills/lane/scripts/lib/commands/capture.mjs` carries, adapts, or drops.

## Flags

| Long | Short | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| `--lines` | `-n` | `<LINES>` | `200` | Maximum number of lines to print after stripping ANSI codes and trailing blank lines (unsigned 16-bit integer `0..=65535`). | carry |

Positionals: `<NAME>` (required). A lane handle, branch, `project:handle`, or session reference.

## Exit codes

| Code | Condition | Workrex source | `lane` behavior | Verdict |
|---|---|---|---|---|
| 0 | Pane output captured and printed. | `src/command/capture.rs:39` | Returns 0. | carry |
| 1 | Capture failed (driver error or unreachable host). | `src/command/capture.rs:15-16` | Throws `LaneError("error", ...)` (exit 1). | carry |
| 2 | CLI usage error: missing `<NAME>`, unknown flag, or invalid `--lines` value (not an integer in `0..=65535`). | `src/cli.rs:645,649` | `cli.mjs` or the command throws `UsageError` (exit 2). | carry |
| 4 | Target matches more than one lane (`ambiguous_target`). | `src/workflow/agent_resolve.rs` | `findLane` throws `LaneError("ambiguous", ...)` (exit 4). | carry |
| 5 | Target lane does not exist, has `session: null`, or `driver.status` returns `null` (`agent_not_found`). | `src/command/capture.rs:9-17`, `src/workflow/agent_resolve.rs:248-260` | Throws `LaneError("notFound", ...)` (exit 5). | carry |

## Output

- Writes the captured lines to standard output, one per line with `\n`.
- Strips ANSI escape sequences (CSI, C1 CSI `\x9b`, OSC, and intermediate-byte/2-byte ESC codes such as `\x1b(B`, matching `console::strip_ansi_codes` in `src/command/capture.rs:20`).
- Splits on `\r\n` or `\n`, drops all trailing blank lines (lines whose trimmed content is empty), and keeps at most the last `<LINES>` lines (`src/command/capture.rs:24-37`).
- If no non-blank lines remain (or `--lines 0`), writes nothing to standard output and exits 0.
- No `--json` flag.

## Effects

Read-only. Writes nothing to disk and mutates no multiplexer state.

## Inputs

- `context.driverFor` to obtain the lane's `LaneDriver`.
- `findLane` in `lib/lanes.mjs` to resolve `<NAME>`.
- `driver.status(lane.session)` to verify an agent is running, and `driver.capture(lane.session, {})` (when `--lines > 0`) to read full raw pane text before trimming trailing blank lines and slicing.
- Reads no environment variables or config keys directly.

## Behavior no flag shows

- `driver.capture` returns raw multiplexer text (which may contain ANSI codes, trailing blank lines, or more than `<LINES>` lines); the command itself strips ANSI codes, trims trailing blank lines, and slices to the last `<LINES>` lines (`docs/lanes/audit/status.md` A24).
- A lane whose `session` is `null` or whose `driver.status` returns `null` (pane gone or foreground returned to shell) is refused with `LaneError("notFound", ...)` (exit 5, `agent_not_found`), not `gone` (exit 7), per `docs/lanes/audit/status.md` A8.
- A driver failure (such as an unreachable host) throws `LaneError("error", ...)` (exit 1), never `notFound`.

## Shared code

Confirmed against `src/command/capture.rs` and `src/cli.rs:641-650,1316`:

- `src/cli.rs` (dispatch arm): parses required `<NAME>` and `-n, --lines <LINES>` (`u16`, default 200); handled by `cli.mjs` (unit 1) and `UsageError` validation in `commands/capture.mjs`.
- `src/workflow/mod.rs` -> `types.mjs` (unit 1).
- `src/agent_error.rs` (transitive) -> `errors.mjs` (unit 1).
- `src/workflow/agent_resolve.rs` (`AgentTarget`, `resolve_agent_target`), `src/remote/agents.rs` (`capture`), `src/remote/cache.rs`, `src/state/store.rs`, `src/util.rs` (transitive) -> `lanes.mjs` (unit 8).
- `src/git/mod.rs` (transitive) -> `git.mjs` (unit 8).
- `src/multiplexer/mod.rs` (`create_backend`, `detect_backend`) -> drivers through `LaneDriver`.

No shared routine is missing from the plan's "What commands share" table.
