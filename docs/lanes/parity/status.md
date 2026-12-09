# Command parity: `status`

This document records the Workrex `status` behavior at tag `v0.1.284-rex.2` (`src/command/status.rs` and `src/cli.rs:653-669,1317-1322`) that `plugins/pstack/skills/lane/scripts/lib/commands/status.mjs` carries, adapts, or drops.

## Flags

| Long | Short | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| `--json` | - | none | false | Emit pretty-printed JSON instead of the text table. | carry |
| `--all` | - | none | false | Report active lanes across all repositories. Conflicts with positional `[WORKTREES]...` (exit 2). | carry |
| `--git` | - | none | false | Include git status (`staged`, `unstaged`, `unmerged`, or `clean`) for each reported lane. | carry |

Positionals: `[WORKTREES]...` (optional, variadic). Each argument is a lane handle, branch, `project:handle`, or session reference.

## Exit codes

| Code | Condition | Workrex source | `lane` behavior | Verdict |
|---|---|---|---|---|
| 0 | Command succeeded and every named target (if any) resolved. Includes the empty case (`No active agents`). | `src/command/status.rs:587` | Returns 0. | carry |
| 1 | One or more named targets failed to resolve (after printing any resolved rows or JSON), or a fatal git or IO error occurred. Named targets resolve via `findLane`, so a bare git worktree with no lane record exits 1 (whereas Workrex prints `No active agents` and exits 0). | `src/command/status.rs:581-585` | Prints per-target errors to stderr (or in JSON `target_errors`), prints any resolved rows, and returns 1. | adapt |
| 2 | CLI usage error: unknown flag, or `--all` passed together with positional `[WORKTREES]...`. | `src/cli.rs:663` | `cli.mjs` or the command throws `UsageError` (exit 2). | carry |

## Output

### Text format

- If any named targets failed to resolve, prints `<target>: <message>` to standard error for each failure before the table.
- If any host could not be reached, reports the unreachable host(s) on standard error (`Unreachable host(s): <hosts>`) and never treats those lanes as gone.
- If no active agents match and there are no target errors, prints `No active agents\n` to standard output.
- Otherwise prints a plain blank-style table with uppercase headers and two spaces between columns where every cell, including the last column, is padded to its column width plus one trailing space of right padding (`Style::blank()`, `Padding::new(0, 1, 0, 0)` in `src/command/status.rs:559-577`):
  - Full column order: `PROJECT`, `SESSION`, `WORKTREE`, `STATUS`, `ELAPSED`, `GIT`, `TITLE`.
  - `PROJECT` and `SESSION` are hidden when scoped to a single repository and all rows belong to the same project.
  - When `PROJECT` is shown and every row's `SESSION` equals its `PROJECT`, `SESSION` is hidden.
  - `GIT` is hidden unless `--git` is passed.
  - `WORKTREE` formats as `<handle>` for local lanes and `<handle>@<host>` for lanes on another host (`remote::agents::label` in `src/remote/agents.rs:235-237`), with a space and `(<branch>)` appended when `branch !== handle`.
  - `STATUS` comes from `laneStatus(seen, lane.launch, now)` in `lib/status.mjs`: `working`, `waiting`, `done`, `stalled`, or `-` when `laneStatus` returns `null`.
  - `ELAPSED` formats elapsed seconds with `formatElapsed(elapsedSecs * 1000, "coarse")` from `lib/status.mjs`, or `-` when unknown.
  - `GIT` joins active flags (`staged`, `unstaged`, `unmerged`) with `,`, or prints `clean` when none are set, or `-` when git info is absent.
  - `TITLE` is the observation's `title`, or `-` when absent or empty.

### `--json` shape

Pretty-printed JSON (`JSON.stringify(output, null, 2)` + trailing newline):

```json
{
  "context": {
    "backend": "rex",
    "instance": ""
  },
  "scope": {
    "repository": "/path/to/main-worktree",
    "all": false,
    "targets": []
  },
  "agents": [
    {
      "worktree": "feat-a",
      "branch": "feat-a",
      "project": "owner/repo",
      "status": "working",
      "elapsed_secs": 42,
      "title": "Agent title",
      "pane_id": "session-ref",
      "workdir": "/path/to/worktree",
      "agent_kind": "claude",
      "host": "local",
      "mux": "rex",
      "session": null,
      "window_name": "feat-a",
      "updated_ts": 1700000000,
      "git": {
        "has_staged": false,
        "has_unstaged": false,
        "has_unmerged_commits": true
      }
    }
  ],
  "target_errors": [
    {
      "target": "missing",
      "code": "target_resolution_failed",
      "message": "Lane 'missing' not found"
    }
  ],
  "unreachable": []
}
```

- `git` is omitted on an entry unless `--git` is passed on a local lane (remote lanes skip branch, cleanliness, and merge inspection and omit `git`, matching `src/command/status.rs:220-252`; if git inspection fails on a local lane, `git` is omitted rather than failing the command).
- `has_unstaged` checks tracked unstaged changes only (`clean.unstaged.length > 0`), matching Workrex `git diff --quiet` (`src/git/status.rs:144-146`); untracked-only worktrees report `clean`.
- `status` is `"working"`, `"waiting"`, `"done"`, `"stalled"`, or `"-"`.
- `elapsed_secs` is whole seconds (`number | null`).
- `updated_ts` is whole Unix seconds from `seen.activeAt` (`number | null`).
- `unreachable` lists host names that could not be reached (expected difference from Workrex's cached `(disconnected)` remote status: `lane` has no remote observation cache, per `docs/lanes/audit/status.md` A23).

## Effects

Read-only. Writes nothing to disk and mutates no multiplexer state.

## Inputs

- `context.cwd`, `context.local`, `context.ioFor`, `context.driverFor`, `context.now`.
- Reads lane records and local pointers through `allLanes` and `findLane` in `lib/lanes.mjs`.
- Reads live observations through `driver.statusMany` (when available, grouped by driver and host) or `driver.status`.
- When `--git` is set, reads git state through `isClean`, `defaultBranch`, and `isMerged` in `lib/git.mjs`.
- Reads no environment variables directly (XDG paths and host resolution come from `context`).

## Behavior no flag shows

- With no `[WORKTREES]...` arguments and without `--all`, inside a git repository `status` narrows `allLanes` to the current project (`allLanes(context, { project })`) and filters local lanes to worktrees belonging to the current clone (`worktreeList`), excluding other local clones with the same origin while keeping remote lanes for that project (`src/command/status.rs:340-424`, `docs/lanes/audit/status.md` A23). Outside a git repository, or with `--all`, it queries `allLanes(context, {})` across all projects.
- Named targets resolve through `findLane` per `docs/lanes/plan.md`, so a bare git worktree with no `lane.json` record exits 1 (`adapt` vs Workrex's exit 0 `No active agents`).
- A lane with `session: null` or whose `driver.status` returns `null` has no running agent and is omitted from the active agents list.
- Elapsed time runs from `seen.changedAt` (compared against `seen.now` on the host's clock), falling back to `lane.launch.at` (compared against `context.now()` on the controller's clock), per `docs/lanes/audit/status.md` A3 and A23.
- A host that fails to respond during `allLanes`, named-target lookup (`findLane`), or `driver.status` / `driver.statusMany` is reported in `unreachable` (never as `target_resolution_failed` or gone).
- A named target that fails to resolve does not abort resolution of remaining targets; all target errors are collected and reported together, and the command exits 1 after printing output (`src/command/status.rs:436-447,581-585`).
- Workrex's `state_files_*` and `reconciled_agent_count` diagnostics belong to Workrex's hook-file store (`src/state/store.rs`), which `lane` does not use.

## Shared code

Confirmed and corrected against `src/command/status.rs` and `src/cli.rs:653-669,1317-1322`:

- `src/cli.rs` (dispatch arm): parses `[WORKTREES]...`, `--json`, `--all` (`conflicts_with = "worktrees"`), `--git`; handled by `cli.mjs` (unit 1) and `UsageError` check in `commands/status.mjs`.
- `src/workflow/mod.rs` -> `types.mjs` (unit 1).
- `src/agent_error.rs` (transitive) -> `errors.mjs` (unit 1).
- `src/config.rs` (`Config`), `src/remote/mod.rs` -> `config.mjs` (unit 7).
- `src/git/mod.rs` (`get_branch_for_worktree`, `get_default_branch`, `get_default_branch_in`, `get_main_worktree_root`, `get_merge_base`, `get_merge_base_in`, `get_repo_root_if_present`, `get_unmerged_branches`, `get_unmerged_branches_in`, `has_staged_changes`, `has_unstaged_changes`, `list_worktrees_with_main_in`, `project_identity`) -> `git.mjs` (unit 8).
- `src/remote/agents.rs` (`find_target`, `hosts`, `label`, `observations`, `rows`), `src/remote/cache.rs` (`WorkspaceRecord`, `all`, `for_project`), `src/state/store.rs` (`ReconciledAgentReport`, `StateStore`), `src/workflow/agent_resolve.rs` (`find_worktree_root`, `match_agents_to_worktree`, `resolve_worktree_agents_from_snapshot`) -> `lanes.mjs` (unit 8).
- `src/util.rs` (`format_elapsed_secs`) -> `status.mjs` (unit 9; corrected from the issue's script list which grouped `util.rs` under `lanes.mjs`, matching the plan's "What commands share" table).
- `src/remote/observe.rs` (`Observation`) -> `status.mjs` (unit 9).
- `src/multiplexer/mod.rs` (`AgentPane`, `EndReason`, `PaneStatus`, `create_backend`, `detect_backend_strict`) -> drivers through `LaneDriver` and `status.mjs` (unit 9).

No shared routine is missing from the plan's "What commands share" table.
