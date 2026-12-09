# `add` command parity

This reference documents the Workrex `add` command at tag `v0.1.284-rex.2` (`src/command/add.rs`, `src/workflow/create.rs`, `src/llm.rs`, `src/template.rs`, `src/command/args.rs`, `src/cli.rs:313-402, 1059-1063, 1177-1180`) that `plugins/pstack/skills/lane/scripts/lib/commands/add.mjs` replaces. See [the lane tool plan](../plan.md) and the audit entries listed in issue #71 (`status.md` A4; `config.md` S4, S8, S10-S14, W5, W12, L6; `lifecycle.md` S1, S8, S11, W6, L7).

## Flags

| Long | Short | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| `--pr` | - | `<NUMBER\|URL>` | none | Check out a GitHub pull request by number or URL; positional `[BRANCH_NAME]` becomes the custom local branch name. Conflicts with `--base`, `--auto-name`, `--with-changes`, and remote placement. | carry |
| `--forge` | - | `<FORGE>` | auto | Select `github` or `gitlab` for numeric `--pr` references. GitLab (`src/gitlab.rs`) is not carried (decision 0002: GitHub only). | drop |
| `--auto-name` | `-A` | - | false | Generate the branch name from the brief via LLM (`src/llm.rs` logic in `add.mjs`, using `auto_name` config and `AgentLaunch.nameCommand`). Conflicts with `--pr` and `--headless`. | carry |
| `--base` | - | `<BASE>` | `base_branch` config or current branch | Base branch, commit, or tag to branch from. Conflicts with `--pr` and `--with-changes`. | carry |
| `--name` | - | `<NAME>` | derived handle | Explicit handle for worktree directory and multiplexer target (overrides `worktree_naming` and `worktree_prefix`). Refused in multi-worktree mode. | carry |
| `--target-name` | - | `<TARGET_NAME>` | handle | Explicit name for the multiplexer target (window or session). Refused in multi-worktree mode, `--headless`, and remote placement. | carry |
| `--parent-session` | - | `<PARENT_SESSION>` | current session | Parent multiplexer session for window-mode targets. Refused in multi-worktree mode, `--headless`, and session mode. | carry |
| `--prompt` | `-p` | `<PROMPT>` | none | Inline brief text (not parsed for YAML frontmatter). Conflicts with `-P` and `-e`. | carry |
| `--prompt-file` | `-P` | `<PROMPT_FILE>` | none | Read brief from a file (parsed for YAML frontmatter). Conflicts with `-p` and `-e`. | carry |
| `--prompt-editor` | `-e` | - | false | Open `$EDITOR` to write the brief (parsed for YAML frontmatter; empty aborts). Conflicts with `-p`, `-P`, and piped stdin. | carry |
| `--prompt-file-only` | - | - | `prompt_file_only` config (false) | Write the brief file without injecting it into agent commands; no agent pane is required. | carry |
| `--no-hooks` | `-H` | - | false | Skip running `post_create` hooks. | carry |
| `--no-file-ops` | `-F` | - | false | Skip file copy/symlink operations (`files` locally, `remote_files` on another host). | carry |
| `--no-pane-cmds` | `-C` | - | false | Skip executing pane commands (`runCommands: false`, plain shells). Refused with a brief unless `--prompt-file-only`. | carry |
| `--background` | `-b` | - | false | Create the target without focusing it (`focus: false`). | carry |
| `--open-if-exists` | `-o` | - | false | If the worktree or target already exists, open/reuse it instead of failing (with hooks and file ops skipped). Conflicts with `--with-changes`, `--headless`, and remote placement. | carry |
| `--sandbox` | `-S` | - | false | Enable container sandbox mode (`src/sandbox/`). The container sandbox is not carried (`plan.md` decision 10). | drop |
| `--with-changes` | `-w` | - | false | Move uncommitted changes from the current worktree to the new worktree via `git stash`. Single local lane only. | carry |
| `--patch` | - | - | false | Interactively select hunks to move (`git stash push --patch`). Requires `--with-changes`, conflicts with `-u`, and refuses when staged changes exist. | carry |
| `--include-untracked` | `-u` | - | false | Also move untracked files with `--with-changes`. Requires `--with-changes`, conflicts with `--patch`. | carry |
| `--agent` | `-a` | `<AGENT>` | config `agent` (`claude`) | Repeatable. Agent profile or command line. More than one creates one lane per agent. Conflicts with `--foreach`, `--layout`, and frontmatter `foreach`. | carry |
| `--count` | `-n` | `<COUNT>` | none | Positive integer (>= 1). Create N numbered lanes (zero or one `-a` allowed). Conflicts with `--foreach` and `--with-changes`. | carry |
| `--foreach` | - | `<FOREACH>` | none | Variable matrix `"k1:v1,v2;k2:x1,x2"` with equal-length lists; zips rows by position to create one lane per row. Conflicts with `-a`, `-n`, `--with-changes`, and piped stdin. | carry |
| `--branch-template` | - | `<BRANCH_TEMPLATE>` | `{{ base_name }}{% if agent %}-{{ agent \| slugify }}{% endif %}{% for key in foreach_vars %}-{{ foreach_vars[key] \| slugify }}{% endfor %}{% if num %}-{{ num }}{% endif %}` | Branch name template used in multi-worktree modes (`base_name`, `agent`, `num`, `index`, `foreach_vars`, and each foreach key). | carry |
| `--max-concurrent` | - | `<MAX_CONCURRENT>` | none | Positive integer (>= 1). Poll until fewer than N created lanes are alive before starting the next lane. Refused with `--headless`. | carry |
| `--remote` | - | `[<REMOTE>]` | none | Target a configured host (`--remote`, `--remote <host>`, `--remote=<host>`, or `--remote local` to force local). Bare `--remote` resolves via `placement` or the sole configured host. Conflicts with `--local`. | carry |
| `--local` | - | - | false | Create the lane on the local host, overriding a remote `placement`. Conflicts with `--remote`. | carry |
| `--layout` | `-l` | `<LAYOUT>` | none | Named pane layout from `config.layouts` (replaces `panes`, clears `windows`). Conflicts with `-a` and `--headless`. | carry |
| `--continue` | `-c` | - | false | Resume the agent's most recent conversation at the destination worktree. Conflicts with `--fork` and remote placement. | carry |
| `--fork` | - | `[=<FORK>]` | none | Fork the latest (`--fork`) or specific (`--fork=<id>`) conversation from the current worktree into the new worktree via `prepareFork`. Conflicts with `-c`, `--headless`, and remote placement. | carry |
| `--wait` | `-W` | - | false | Block until all created lane sessions close. Refused with `--headless`. | carry |
| `--mode` | - | `<MODE>` | config `layout.mode` | Override multiplexer mode (`window` or `session`) for this invocation. Conflicts with `-s` and `--headless`. | carry |
| `--session` | `-s` | - | false | Shorthand for `--mode session`. Conflicts with `--mode` and `--headless`. | carry |
| `--dry-run` | - | - | false | Print planned worktree, branch, base, target, file ops, and hooks without mutating disk or multiplexer. Refused with `--headless` and remote placement. | carry |
| `--headless` | - | - | false | Create and provision a worktree with `headless: true` and `session: null`, opening no multiplexer target. | carry |
| `--json` | - | - | false | Emit a single-line JSON `HeadlessReceipt` on stdout and redirect hook output to stderr. Requires `--headless`. | carry |
| `--config` | - | `<CONFIG>` | auto-discovered | Alternate project config file (still merges with user config). | carry |

Positional argument: optional `[BRANCH_NAME]` (required unless `--pr` or `-A/--auto-name` is given).

`-h` and `--help` are handled by `cli.mjs`.

`lane`-only extension (not in Workrex `add --help`):
- `--mux <MUX>`: select multiplexer driver (`rex`, `tuios`, `herdr`, `tmux`), overriding coordinator environment detection (`plan.md` decision 7).

## Exit codes

| Code | Condition | Workrex source | Verdict |
|---|---|---|---|
| 0 | Lane(s) created (or dry-run / headless receipt printed, or `--open-if-exists` opened existing lane, and `--wait` finished if requested). | `src/command/add.rs:368, 1416` | carry |
| 1 | Validation or runtime failure: unknown/ambiguous placement, incompatible flag combination checked at runtime (`--headless` with disallowed options, remote with unsupported options, `--with-changes` with `--base`/`--pr`/stdin/>1 `-a`/detached HEAD/clean tree/existing branch, `--parent-session` in session mode, `--name`/`--target-name`/`--parent-session` in multi mode, frontmatter `foreach` conflicts, stdin + `--foreach`), not in a git repo, multiplexer unavailable, missing branch name, invalid branch/handle, unknown layout, missing agent executable, fork source missing or unsupported, `--auto-name` missing prompt or LLM failure, `assertFree` collision, pre-existing worktree or target collision (including remote leftover tree naming `lane remote gc`), unpushed remote base, git/file/hook/session failure. | `src/command/add.rs`, `src/workflow/create.rs`, `src/llm.rs`, `src/template.rs` | carry |
| 2 | CLI parse error: unknown flag, missing required flag value, invalid enum or integer value (`--mode`, `--count`, `--max-concurrent`), mutually exclusive CLI flags (`--pr` with `--base`/`--auto-name`, `--mode` with `-s`, `--remote` with `--local`, `--continue` with `--fork`, `--json` without `--headless`, `--patch`/`-u` without `--with-changes`, `--count`/`--agent` with `--foreach`, `--agent` with `--layout`), unexpected extra positional argument (`cli.mjs` `UsageError`). | `src/cli.rs:313-402` | carry |

## Output

- **Auto-name (`-A`):** writes `Branch: <generated>` indented by two spaces to stdout. (`lane` prints no progress spinner per `plan.md`.)
- **Multi-lane header** (only when creating more than one lane):
  - Normal: `Preparing to create <N> worktrees...\n`
  - Dry-run: `Dry run for <N> worktrees:\n`
- **Per-lane divider** (only when creating more than one lane):
  - Normal: `\n--- [<i>/<N>] Creating worktree: <branch> ---\n`
  - Dry-run: `\n--- [<i>/<N>] Worktree: <branch> ---\n`
- **Local lane success:**
  - If `post_create` hooks ran: `✓ Setup complete\n`
  - `✓ Successfully created worktree and <mux> <window|session> for '<branch>'\n`
  - Indented detail lines (two leading spaces): `Base: <base>` (when resolved), `Worktree: <worktree>`, and `Handle: <handle>`.
  - If `--with-changes`:
    - stderr (before setup): `Transfer backup kept in git stash: <sha>\n`
    - stdout: `✓ Moved uncommitted changes from <source>` followed by an indented line (`Changes that were not moved remain in the original worktree` or `Original worktree is now clean`).
- **Remote lane success:**
  - `✓ Successfully created remote workspace and <mux> <window|session> for '<branch>' on '<host>'\n`
  - Indented detail lines (two leading spaces): `Base: <base>` (when resolved) and `Worktree: <host>:<worktree>`.
- **`--headless` without `--json`:**
  ```text
  ✓ Successfully provisioned headless worktree for '<branch>'
    Worktree: <worktree_path>
    Working directory: <working_directory>
  ```
- **`--headless --json`:** single-line JSON on stdout (hook output redirected to stderr):
  ```json
  {"schema_version":1,"handle":"...","branch":"...","worktree_path":"...","working_directory":"...","base_branch":"...|null","post_create_hooks_run":0}
  ```
- **`--dry-run`:**
  ```text
  Worktree: <worktree_path>
  Branch:   <branch_name>
  [Base:     <base_display>]
  Target:   <full_target_name> (<window|session>)
  [Handle:   <handle>]
  [Changes:  move <description> from <source>]

  Files to copy or symlink:
    (disabled) | (none) | <src> -> <dst> (copy|symlink)

  Post-create hooks:
    (disabled) | (none) | <hook>
  ```
- **Warnings on stderr:**
  - Cross-repo target collision suffix: `lane: <window|session> '<taken>' exists in another repository, using '<suffixed>'\n`
  - Folder trust warnings returned by `preapprove`: one line per warning on stderr.
  - Stdin / `--foreach` overriding frontmatter `foreach`: `Warning: stdin input overrides prompt frontmatter 'foreach'\n` or `Warning: --foreach overrides prompt frontmatter\n`.
  - PR base refresh failure fallback: `warning: could not refresh base branch '<branch>' from '<remote>'; using the existing local ref\n`.
- **Errors:** thrown as `LaneError` (or `UsageError`), formatted by `cli.mjs` as `Error: <message>` on stderr.

## Effects

- **Local `add`:**
  1. Resolves host (`local`), driver (`selectDriver`), config per lane (`context.config({ projectFile, agent, layout })`), base (`resolveBase`), handle (`deriveHandle`), and checks `assertFree`.
  2. Checks `driver.find(null, sessionName(prefix, targetName))`; if taken by another repository (no local worktree for this branch and no explicit `--name`/`--target-name`), suffixes handle with `-<project-slug>` and warns on stderr.
  3. Creates git worktree (`worktreeAdd`), optionally transfers stashed changes (`--with-changes`), syncs `files` (`syncFiles`, plus root `symlinkClaudeLocalMd` in monorepo subdirectories), runs `post_create` hooks (`runHooks` with `remote: false`), grants folder trust (`preapprove`), prepares `--fork` if requested (`prepareFork`), reads `driver.epoch(null)`, opens session via `startSession` (which places the brief under `.lane/` and updates `.git/info/exclude`), writes `lane.json` (`writeLane`) and local pointer (`writePointer`).
  4. On failure after creating resources, undoes only what this `add` created via `removeLane(..., { hooks: false, keepBranch: !createdBranch, checked: true })` (or preserves the worktree if `--with-changes` already moved changes into it and only session setup failed).
- **Remote `add`:**
  1. Verifies base is pushed to GitHub (`ensurePushed`), ensures clone exists on host at `clonePath(host, project)` (`cloneIfMissing`), checks `assertFree` and refuses (naming `lane remote gc`) if the worktree path already holds a tree on the host.
  2. Creates worktree on host (`worktreeAdd`), sends `remote_files` (`sendFiles`), runs `post_create` hooks (`runHooks` with `remote: true`), grants folder trust (`preapprove`), reads `driver.epoch(hostName)`, opens session via `startSession`, writes `lane.json` on host (`writeLane`) and pointer on controller (`writePointer`).
  3. On failure after creating resources, undoes only what this `add` created via `removeLane` with `checked: true`, never removing a pre-existing tree.
- **`--headless`:** performs worktree creation, file sync, and `post_create` hooks, writes `lane.json` with `headless: true`, `session: null`, `launch: null`, `epoch: null`, and writes the pointer. Opens no multiplexer target.
- **`--dry-run`:** makes no disk or multiplexer mutations.

## Inputs

- **Environment variables:** `$EDITOR` / `$VISUAL` (for `-e` and `-A` without `-p`/`-P`, via `brief.mjs`), `PATH` (agent executable check and `--auto-name` command), `XDG_CONFIG_HOME` / `XDG_STATE_HOME` (via `context.dirs`), multiplexer detection variables (via `drivers/select.mjs`), and `from_env` agent env vars (via `agents.mjs`).
- **Standard input:** piped stdin is read as newline-delimited `--foreach` rows bound to `input` (JSON object lines expand their keys into row variables). Standard input is never read as a brief (`config.md` W5).
- **Config keys read:** `main_branch`, `base_branch`, `worktree_dir`, `worktree_naming`, `worktree_prefix`, `layout` (`panes`, `layouts`, `windows`, `mode`, `window_placement`, `session_grouping`, `window_prefix`, `default_session`, `prompt_file_only`), `agent`, `agents`, `hooks` (`shell`, `post_create`), `files` (`copy`, `symlink`), `remote_files` (`copy`, `symlink`), `auto_name` (`command`, `model`, `system_prompt`, `background`), `nerdfont`, `placement`, `hosts`.

## Behavior no flag shows

- **Per-lane config reload:** `add` reloads config once per lane with that lane's `agent` (plus `--config` and `--layout`), matching Workrex's per-spec reload (`src/command/add.rs:1141-1149`).
- **Base resolution rule:** `Lane.base` is `--base`, else `config.base_branch` (resolving `"auto"` to the default branch), else the current branch; for `--pr`, `Lane.base` is the pull request's target branch (`pr.base`), not the PR head ref (`lifecycle.md` W6).
- **Cross-repository target collision suffix:** before settling the handle (when neither `--name` nor `--target-name` is explicit), `add` calls `driver.find`. If a window or session of that name exists while no worktree exists for the branch in this repository, `add` suffixes the handle with `-<project-slug>` (or `-repo-<slug>` when the slug is all digits, `-repo-unnamed` when empty) and warns on stderr (`src/workflow/create.rs:68-107`, `lifecycle.md` L7).
- **`session_grouping: source_tab` scope:** applies only to a local lane with no `--mode`/`-s`, no `--parent-session`, and not `layout.fromWindowsKey` (`src/command/add.rs:584-604`, `config.md` L6). Otherwise `layout.sessionGrouping` is cleared to `"none"` before `startSession`.
- **Pre-existing worktree directory:** a directory already registered with git or containing `.git` is refused without deleting anything; on a remote host where a tree remains (e.g., after `remove --force`), the refusal names `lane remote gc` and removes nothing. An unregistered directory with no `.git` on a local host is treated as an orphan build-artifact directory and removed before `worktreeAdd` (`src/workflow/create.rs:453-486`).
- **Auto-name (`--auto-name`):** resolves command from `config.auto_name.command`, else `AgentLaunch.nameCommand`, else `["llm", ...]` (passing `-m <model>` only to `llm`). Strips ANSI escapes and backticks, validates that the candidate is already a valid git branch name (<= 80 chars, <= 8 words), retries once with corrective instructions, and fails after 2 invalid attempts (`src/llm.rs`). When `config.auto_name.background` is true, forces `focus: false`. In multi-lane mode or frontmatter `foreach`, auto-name is deferred per lane so each lane gets a name generated from its rendered brief.
- **Multi-lane naming:** single-lane mode uses the branch name verbatim (ignoring `--branch-template`). Multi-lane mode (`--foreach`, piped stdin, `-n`, or >1 `-a`) renders `--branch-template` with `base_name`, `agent` (executable stem), `num`, `index`, `foreach_vars` (sorted keys, excluding `agent` when extracted from a foreach row), and each foreach variable at top level.
- **Brief delivery (deliberate difference from Workrex):** `lane` places the rendered brief under `.lane/` via `startSession`/`placeBrief` and passes a fixed one-sentence pointer rather than shell-substituting `.workrex/PROMPT-<branch>.md` (`plan.md`).
- **Convergence:** creating a lane checks existing state cleanly so rerunning after a failed attempt finishes without duplicating records or pointers; `--open-if-exists` reuses an existing worktree/session.
- **Remote code transport (deliberate difference from Workrex):** remote lanes verify the base is pushed to GitHub (`ensurePushed`) and clone at `clonePath(host, project)` (`cloneIfMissing`) rather than syncing via a Workrex node binary (decision 0002).
- **Remote session label (deliberate difference from Workrex):** `lane` runs no node program on the host, so it names the session `wr-<name>` as it does for a local lane (plan, `sessionName`), where Workrex uses its node's execution label and puts the name on the window.

## Shared code

Confirmed and corrected against `src/command/add.rs`, `src/workflow/create.rs`, `src/llm.rs`, `src/template.rs`, `src/command/args.rs`, and `src/cli.rs:313-402, 1059-1063, 1177-1180`:

| Workrex source | Items called | `lane` file | Unit |
|---|---|---|---|
| `src/cli.rs` | Dispatch arm (`--config`, `check_placement`, `--mode`/`-s` merge) | `cli.mjs`, `commands/add.mjs` | 1, 16 |
| `src/workflow/context.rs` | `WorkflowContext`, `resolve_configured_base_branch` | `context.mjs`, `git.mjs` | 1, 8 |
| `src/workflow/mod.rs`, `src/workflow/types.rs` | `ChangeTransfer`, `CreateArgs`, `ForkSource`, `SetupOptions`, `SourceTabGroup` | `types.mjs` | 1 |
| `src/config.rs`, `src/remote/mod.rs` | `Config`, `MuxMode`, `SessionGrouping`, `resolve_executable_path`, `validate_panes_config`, `validate_windows_config`, `Placement`, `RemoteSpec`, `resolve_placement` | `config.mjs`, `session.mjs` | 7, 42 |
| `src/git/mod.rs` | `branch_exists_in`, `get_current_branch_in`, `get_main_worktree_root`, `get_repo_root`, `has_staged_changes`, `has_tracked_changes`, `has_untracked_files`, `is_git_repo`, `is_valid_branch_name`, `remote_exists_in`, `untracked_paths`, `stash_push`, `stash_apply` | `git.mjs` | 8 |
| `src/naming.rs`, `src/remote/cache.rs`, `src/remote/agents.rs` | `derive_handle`, `derive_target_name`, `validate_parent_session`, `claimed`, `label` | `lanes.mjs` | 8 |
| `src/command/mod.rs` | `HookPhase`, `announce_hooks` (note: issue #71 listed this under `lanes.mjs`; `plan.md` maps hook execution/announcement to `hooks.mjs`) | `hooks.mjs` | 41 |
| `src/multiplexer/agent.rs`, `conversation.rs`, `types.rs` | `resolve_profile_with_type`, `resolve_forker`, `ResumeMode` | `agents.mjs` | 10 |
| `src/agent_trust.rs` | `preapprove` | `trust.mjs` | 10 |
| `src/multiplexer/mod.rs`, `handle.rs`, `remote/rex_jump.rs` | `detect_backend`, `create_backend`, `MuxHandle`, `retain_open`, `wait_until_closed` | `drivers/select.mjs` and drivers (`LaneDriver`) | 11, 12-14, 38 |
| `src/workflow/file_ops.rs` | `FileOperationKind`, `resolve_file_operations`, `handle_file_operations`, `symlink_claude_local_md` | `files.mjs` | 41 |
| `src/command/args.rs` | `PromptArgs` (shared with `open`); `MultiArgs`, `PlacementArgs`, `RescueArgs`, `SetupFlags` are `add`-only | `brief.mjs` (`PromptArgs`), `commands/add.mjs` (others) | 42, 16 |
| `src/prompt.rs`, `src/workflow/prompt_loader.rs` | `Prompt`, `PromptDocument`, `foreach_from_frontmatter`, `load_prompt`, `parse_prompt_with_frontmatter` | `brief.mjs` | 42 |
| `src/template.rs` | `render_prompt_body` (moved to `brief.mjs` as `renderBrief`); `parse_foreach_matrix`, `generate_worktree_specs`, `TemplateEnv`, `WorktreeSpec`, `validate_template_variables` (`add`-only) | `brief.mjs`, `commands/add.mjs` | 42, 16 |
| `src/workflow/setup.rs`, `src/workflow/open.rs`, `src/remote/lifecycle.rs` | `setup_environment`, `open`, `CreateRequest`, `create` | `session.mjs` | 42 |
| `src/workflow/cleanup.rs` (and siblings) | Undo on failed `add` (`removeLane` with `checked: true`) | `teardown.mjs` | 43 |
| `src/github.rs`, `src/workflow/pr.rs` | `prByNumber`, `parsePrRef`, `detect_remote_branch` | `github.mjs`, `git.mjs` | 44, 8 |
| `src/llm.rs`, `src/workflow/create.rs` | `generate_branch_name`, `create`, `create_headless`, `suffix_taken_handle` (`add`-only) | `commands/add.mjs` | 16 |

Not carried: `bin_name.rs`, `gitlab.rs`, `remote/node/mod.rs`, `remote/node/spawn.rs`, `sandbox/*`, `spinner.rs`.

No shared-code gaps exist in `plan.md`'s "What commands share" table.
