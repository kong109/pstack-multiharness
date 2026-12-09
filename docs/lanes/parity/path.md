# Parity: `path`

Source of truth for `lane path` in `plugins/pstack/skills/lane/scripts/lib/commands/path.mjs`. Derived from Workrex tag `v0.1.284-rex.2` (`src/command/path.rs`, `src/cli.rs`) and `docs/lanes/audit/lifecycle.md` (S3, S4, L4).

## Flags

`path` accepts no command-specific flags beyond `-h` / `--help` handled by `cli.mjs`.

| Long name | Short name | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|

Positional arguments:

- `<NAME>` (required): worktree handle, branch name, `project:handle`, or session reference.

## Exit codes

| Code | Condition |
|---|---|
| `0` | Worktree resolved on the local machine and its absolute path was printed. |
| `1` | Worktree not found, ambiguous target, target is a remote lane or remote pane (`requireLocal` / `requireLocalRef`), or not in a git repository. |
| `2` | Missing `<NAME>`, extra positional argument, or unknown flag (`UsageError` from `cli.mjs`). |

## Output

- Stdout: `<worktree-path>\n` (absolute path of the resolved worktree).
- Stderr on not found: `Error: Worktree '<NAME>' not found. Use 'lane list' to see available worktrees.\n` (exit 1, never agent exit 5).
- Stderr on remote workspace: `Error: '<handle>' is a remote workspace on '<host>'; \`lane path\` does not support remote workspaces yet\n` (exit 1).
- Stderr on remote pane reference: `Error: '<NAME>' is the pane of a remote agent; \`lane path\` takes a local worktree or session reference\n` (exit 1).

## Effects

Read-only. Writes nothing to disk or multiplexers.

## Inputs

- Context: `context.cwd`, `context.dirs.state`, `context.local`, `context.ioFor` (via `findTarget`).

## Behavior no flag shows

1. **Works on any worktree (`lifecycle.md` S3).** Uses `findTarget(context, name)`, so the main worktree and worktrees with no `lane.json` record resolve just like tracked lanes.
2. **Handle-first resolution (`lifecycle.md` S4).** `findTarget` matches handle before branch name, and accepts `project:handle` or a session reference.
3. **Refuses remote targets (`lifecycle.md` L4).** Matches `reject_remote("path", [&name])` in `src/cli.rs:1286-1289` by calling `requireLocalRef` when the argument matched a remote lane's session reference and `requireLocal` for any other remote lane (including offline remote pointers whose host cannot be reached).
4. **Empty name rejected.** Passing `""` fails with `Worktree '' not found. Use 'lane list' to see available worktrees.` rather than falling back to `context.cwd`.
5. **Plain error exit code.** Catches `LaneError` of kind `notFound` or `ambiguous` from `findTarget` and rethrows `LaneError("error", ...)` so `path` exits `1` rather than agent exit codes `4` or `5`.

## Shared code

Confirmed against `src/command/path.rs` and `src/cli.rs`:

| Workrex file | Items used | `lane` home |
|---|---|---|
| `src/git/mod.rs`, `src/git/worktree.rs` | `find_worktree` | `findTarget` in `lanes.mjs` (unit 8) |
| `src/cli.rs`, `src/remote/cache.rs`, `src/remote/agents.rs` | `reject_remote`, `reject_remote_handle`, `is_remote_pane` | `requireLocal`, `requireLocalRef` in `lanes.mjs` (unit 8) |
| `src/bin_name.rs` | `BIN` | not carried |
