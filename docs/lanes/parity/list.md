# Parity: `list`

Source of truth for `lane list` (alias `ls`) in `plugins/pstack/skills/lane/scripts/lib/commands/list.mjs`. Derived from Workrex tag `v0.1.284-rex.2` (`src/command/list.rs`, `src/workflow/list.rs`, `src/cli.rs`), `docs/lanes/audit/status.md` (A5, A6, A7), and `docs/lanes/audit/lifecycle.md` (S1, S2, S5, L1, L2, L3).

## Flags

| Long name | Short name | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| `--pr` | - | none | `false` | Show PR status column for each local worktree (single `listPrs` call per repository; remote rows show `-`). Ignored when `--json` is set. | carry |
| `--json` | - | none | `false` | Output worktree and remote lane entries as a JSON array. | carry |
| `--all` | - | none | `false` | List worktrees across all local repositories with tracked lanes and all remote lanes, adding the `PROJECT` column. | carry |

Positional arguments:

- `[FILTER]...`: optional variadic filter tokens matching worktree handle or branch name.

## Exit codes

| Code | Condition |
|---|---|
| `0` | Listing succeeded (including when no worktrees match, printing `No worktrees found` or `[]`). |
| `1` | Not in a git repository (when `--all` is not set), or a git/library error (`LaneError`). |
| `2` | Unknown flag or usage error from `cli.mjs`. |

## Output

### Empty result

- Text mode: `No worktrees found\n`
- `--json`: `[]\n`

### Text table

Blank-style aligned table with single-space column padding (`Style::blank()`, `Padding::new(0, 1, 0, 0)`):

- Columns in order: `PROJECT` (only with `--all`), `BRANCH`, `AGE`, `PR` (only with `--pr`), `AGENT`, `MUX`, `UNMERGED`, `PATH`.
- `PROJECT`: the main worktree's directory name (basename of the main worktree root, not `owner/name`).
- `BRANCH`: branch name, or `(detached)` when HEAD is detached.
- `AGE`: `-` for the main worktree or unknown creation time; otherwise compact age (`<1m`, `Nm`, `Nh`, `Nd`, `Nw`, `Nmo`, `Ny`).
- `PR`: `-` when no PR matches or for remote rows; otherwise `#<number> <ansi-color><icon>\x1b[0m` using `config.nerdfont` icons (`○`/`●`/`◆`/`×` fallback, or Nerd Font glyphs when enabled).
- `AGENT`: `-` when no status; on a TTY (`stdout.isTTY`), `config.status_icons.{working,waiting,done}` (and `stalled` as text); when piped, `working`, `waiting`, `done`, or `stalled`.
- `MUX`: `✓` when `session` or any of `extraWindows` is alive, `-` when closed/headless/no record, `?` when a remote host cannot be queried.
- `UNMERGED`: `●` when the branch has commits not merged into the default branch (and is not the main branch or detached); `-` otherwise.
- `PATH`:
  - Local: path relative to `context.cwd`, or `(here)` when equal to `context.cwd`.
  - Remote: `remote:<host>` or `remote:<host> (<place>)` where `<place>` comes from `lane.homecoming.stage`: `merged` -> `merged, cleanup pending`, `pulled` -> `pulled, cleanup pending`, `hydrating`/`conflicted` -> `merge in progress`.

### `--json` shape

JSON array of objects (`JSON.stringify(entries)`), one per local worktree and one per remote lane:

```json
[
  {
    "project": "my-repo",
    "project_path": "/abs/path/to/my-repo",
    "handle": "feat-x",
    "branch": "feat/x",
    "path": "/abs/path/to/my-repo__worktrees/feat-x",
    "is_main": false,
    "mode": "window",
    "has_uncommitted_changes": false,
    "is_open": true,
    "agent_statuses": ["working"],
    "created_at": 1700000000
  }
]
```

Remote entries add `"remote": "<host>"` (omitted on local entries), set `"is_main": false`, `"mode": "session"`, and `"project_path"` to the controller's project root (or empty string when unknown).

## Effects

Mostly read-only: writes nothing to git configuration, worktrees, or multiplexers, except that `list` calls `allLanes`, which prunes stale pointers whose worktree is missing (`docs/lanes/plan.md:381`).

## Inputs

- Config keys via `context.config()`: `nerdfont`, `status_icons` (`working`, `waiting`, `done`), `hosts`.
- Environment / context: `context.cwd`, `context.stdout.isTTY`, `context.now()`, `context.local`, `context.driverFor`, `context.ioFor`.

## Behavior no flag shows

1. **Every worktree is a row (`lifecycle.md` L1).** `list` enumerates all git worktrees via `listLanes`, including the main worktree and worktrees with no `lane.json` record (skipping foreign records). Remote lanes come from `allLanes(context, { project, pulled: true })` so pulled records remain visible until cleanup.
2. **Handle-first filter precedence.** Each `[FILTER]` token matches worktree handles first; only if no handle matches does it match branch names (`src/workflow/list.rs:16-42`).
3. **Single-call batch PR lookup (`lifecycle.md` L2).** `--pr` calls `listPrs` once per repository (never per branch) and skips the call entirely when `--json` is set (`show_pr && !json`). A `LaneError` from `listPrs` (e.g. missing `gh`) is caught and treated as no PR data.
4. **Extra windows count as open (`lifecycle.md` S2).** A lane is open (`MUX` = `✓`, `is_open: true`) while its `session` or any entry in `extraWindows` is alive.
5. **No status is not an error (`status.md` A5, A6, A7).** A `null` observation from `driver.status` or a `null` result from `laneStatus` yields empty `agent_statuses` and `-` in the `AGENT` column.
6. **No interactive prompts or spinners.** Workrex's `cli.rs` dispatch hooks (`should_prompt_nerdfont`, `should_prompt_status_setup`, `should_announce_remotes`) and `spinner::with_spinner` are dropped per `docs/lanes/plan.md`.
7. **Batch status reads.** When a driver implements `statusMany`, `list` batches live session status queries per driver instead of calling `status` in a loop.

## Shared code

Confirmed against `src/command/list.rs`, `src/workflow/list.rs`, and `src/cli.rs`:

| Workrex file | Items used | `lane` home |
|---|---|---|
| `src/workflow/mod.rs`, `src/workflow/types.rs` | `AgentStatusSummary`, `WorktreeInfo` | `types.mjs` (unit 1) |
| `src/config.rs` | `Config`, `MuxMode` | `config.mjs` (unit 7) |
| `src/git/mod.rs` | `get_main_worktree_root`, `get_main_worktree_root_in`, `has_uncommitted_changes`, `is_git_repo`, `list_worktrees_with_main_in`, `get_default_branch_in`, `get_unmerged_branches_in` | `git.mjs` (unit 8) |
| `src/remote/cache.rs`, `src/remote/agents.rs`, `src/state/store.rs`, `src/util.rs` | `Homecoming`, `WorkspaceRecord`, `all`, `for_project`, `listLanes`, `allLanes`, `projectOf` | `lanes.mjs` (unit 8) |
| `src/remote/observe.rs`, `src/multiplexer/types.rs` | `Observation`, `laneStatus` | `status.mjs` (unit 9) |
| `src/multiplexer/mod.rs`, `src/multiplexer/util.rs`, `src/remote/rex_jump.rs` | `alive`, `status`, `statusMany` | drivers via `LaneDriver` |
| `src/github.rs` | `PrSummary`, `list_prs_in` | `github.mjs` (unit 44) |
| `src/workflow/list.rs`, `src/util.rs` (`format_compact_age`), `src/creation_time.rs` | `list_in`, `filter_worktrees`, compact age, directory birth time | `commands/list.mjs` (command-local) |
| `src/nerdfont.rs`, `src/spinner.rs`, `src/cli.rs` (setup prompts/notices) | PR icon selection (inlined from `config.nerdfont`); spinners and setup prompts dropped | not carried |
