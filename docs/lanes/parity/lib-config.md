# Config library parity (`lib/config.mjs`)

This reference documents the `lane` configuration library against Workrex at tag `v0.1.284-rex.2` (`src/config.rs`, `src/remote/mod.rs`, `src/util.rs`, `src/git/worktree.rs`, `src/nerdfont.rs`, and `src/command/add.rs`).

## 1. Flags

`lib/config.mjs` is a library and parses no command-line arguments. Commands pass flag values into `loadConfig` and `resolvePlacement` as options.

| Long name | Short name | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| `--config` | none | `<file>` | unset | Passed as `opts.projectFile` to `loadConfig`. Replaces project config discovery, merges with the user config, and sets `location.relDir` to `""`. | `carry` |
| `--agent` | `-a` | `<name>` | unset | Passed as `opts.agent` to `loadConfig`. Overrides project and user `agent` and counts as an explicit agent for default panes. | `carry` |
| `--layout` | `-l` | `<name>` | unset | Passed as `opts.layout` to `loadConfig`. Replaces active panes with `layouts.<name>.panes` and clears `windows` (`fromWindowsKey: false`). | `carry` |
| `--remote` | none | `[name]` | unset | Passed as `opts.remote` to `resolvePlacement`. Selects a named host, or the default or sole configured host when bare. | `carry` |
| `--local` | none | none | `false` | Passed as `opts.local` to `resolvePlacement`. Forces `"local"` placement regardless of `config.placement`. | `carry` |

## 2. Exit codes

`lib/config.mjs` never prints, writes an exit code, or exits the process. Every refusal throws `LaneError` from `errors.mjs` with `kind: "error"` (CLI exit code `1`).

| Code | Condition |
|---|---|
| `1` (`LaneError("error")`) | Malformed YAML, multi-document YAML, or non-mapping YAML root in user or project config. |
| `1` (`LaneError("error")`) | Invalid value type, enum spelling, integer bound, duration syntax, env var name, or placeholder in any carried or `lane`-only key. Error names the file and the key. |
| `1` (`LaneError("error")`) | `--config` path does not exist, is a directory, or cannot be read. |
| `1` (`LaneError("error")`) | Merged `hook_shell` is empty or has a blank executable. |
| `1` (`LaneError("error")`) | `opts.layout` requests a layout when none are defined, or names an unknown layout. |
| `1` (`LaneError("error")`) | `hosts.<name>` uses an invalid name, uses reserved name `"local"`, lacks `os` or `projects`, uses an invalid `os`, or includes an unknown field. |
| `1` (`LaneError("error")`) | `hostFor(config, name)` receives a host name other than `"local"` that is not in `config.hosts`. |
| `1` (`LaneError("error")`) | `resolvePlacement` receives an unknown host, a bare `--remote` with zero or multiple hosts (and no matching `placement`), or an invalid `config.placement` while hosts are configured. |

## 3. Output

`lib/config.mjs` writes nothing to stdout or stderr. It returns normalized, deeply frozen values matching `types.mjs`:

- `loadConfig(local, { configDir, cwd, projectFile, agent, layout })` returns `Promise<Config>` (deeply frozen).
- `hostFor(config, name)` returns `Host` for a configured host or `null` for `"local"`.
- `resolvePlacement(config, { remote, local })` returns `"local"` or a configured host name from `config.hosts`.
- `findProjectConfig(local, cwd)` returns `Promise<{ file: string, dir: string, relDir: string } | null>`.
- `EXAMPLE_PROJECT_CONFIG` is the documented `.lane.yaml` template string for `init` and `config reference`.

## 4. Effects

`lib/config.mjs` performs no writes on disk and makes no multiplexer calls. It reads config files via `local.read`, runs read-only `git` queries (`rev-parse`, `worktree list --porcelain`) via `local.exec`, and checks for `CLAUDE.md` and Node lockfiles under the defaults root.

## 5. Inputs

### Environment variables

`loadConfig` receives `configDir` from the caller (`context.dirs.config` from `context.mjs`) and does not read `XDG_CONFIG_HOME` itself.

| Variable | Effect | Verdict |
|---|---|---|
| `XDG_CONFIG_HOME` | Handled once in `context.mjs` (`resolveDirs`); passed to `loadConfig` as `configDir`. | `carry` |
| `HOME` / `USERPROFILE` | Read indirectly via `os.homedir()` to expand leading `~` in `worktree_dir`. | `carry` |
| `WORKREX_FROZEN_CONFIG` | Used only by Workrex remote nodes and sandbox guests, neither of which `lane` runs. | `drop` |

### Config files read

| File | Location | Verdict |
|---|---|---|
| User config | `<configDir>/config.yaml`, falling back to `<configDir>/config.yml` when `config.yaml` is absent. | `carry` |
| Project config | Nearest `.lane.yaml` or `.lane.yml` walking from `cwd` to worktree root, then main worktree root for a linked worktree with none (Workrex uses `.workrex.yaml` and `.workrex.yml`). | `carry` |
| Legacy `~/.config/workrex/` fallback | Handled by `lane migrate` (unit 29), not `loadConfig`. | `drop` |

### Workrex config keys

Every field of `Config` in Workrex `src/config.rs` (lines 899 to 1075), its default, where Workrex reads it, its merge rule, and its verdict in `lane`:

| Key | Default | Workrex reader | Merge rule | Verdict |
|---|---|---|---|---|
| `main_branch` | `null` | `src/git/branch.rs`, `src/workflow/merge.rs` | `project ?? user` | `carry` |
| `base_branch` | `null` (`"auto"` allowed) | `src/workflow/create.rs`, `src/command/add.rs` | `project ?? user` | `carry` |
| `worktree_dir` | `null` | `src/workflow/context.rs` (`expand_worktree_dir`) | `project ?? user`; expands `~`, `{project}`, and relative paths against main root | `carry` |
| `window_prefix` | `"\u{f418} "` if `nerdfont`, else `"wr-"` | `src/config.rs:3604`, `src/workflow/setup.rs` | `project ?? user`; `{project}` expanded at load | `carry` |
| `panes` | Agent or shell 2-pane default | `src/workflow/setup.rs`, `src/workflow/open.rs` | Project choice (`panes` or `windows`) replaces user choice | `carry` |
| `layouts` | `{}` | `src/command/add.rs:194` (`-l/--layout`) | Merged by key; project overrides colliding layout names | `carry` |
| `windows` | none | `src/workflow/setup.rs`, `src/workflow/create.rs` | Project choice (`windows` or `panes`) replaces user choice; sets `fromWindowsKey: true` | `carry` |
| `hook_shell` | `null` (runner uses `["bash", "-c"]` on POSIX or `io.shellArgv` on Windows) | `src/cmd.rs:157`, `src/workflow/setup.rs`, `src/workflow/merge.rs`, `src/workflow/cleanup.rs` | `project ?? user`; merged value validated non-empty with non-blank executable | `carry` |
| `post_create` | `[]` | `src/workflow/setup.rs:79` | Project overrides; `<global>` splices user list | `carry` |
| `pre_merge` | `[]` | `src/workflow/merge.rs:243` | Project overrides; `<global>` splices user list | `carry` |
| `pre_remove` | `[cleanup_node_modules.sh]` if lockfile at depth 0 or 1, else `[]` | `src/workflow/cleanup.rs:49` | Project overrides; `<global>` splices user list; `<cleanup-node-modules>` expands to built-in script | `carry` |
| `agent` | `"claude"` | `src/config.rs:3045`, `src/multiplexer/agent.rs` | `opts.agent ?? project ?? user ?? "claude"` (selector name kept for `agents.mjs`) | `carry` |
| `merge_strategy` | `null` (`"merge" \| "rebase" \| "squash"`) | `src/workflow/merge.rs` | `project ?? user` | `carry` |
| `merge_keep` | `false` | `src/command/merge.rs` | `project ?? user` | `carry` |
| `confirm_unmerged_removal` | `true` | `src/command/remove.rs` | `project ?? user` | `carry` |
| `worktree_naming` | `"full"` (`"full" \| "basename"`) | `src/naming.rs` | Project wins only when not the default (`"basename"`); otherwise user wins | `carry` |
| `worktree_prefix` | `null` | `src/naming.rs` | `project ?? user` | `carry` |
| `files` (`copy`, `symlink`) | `{ copy: [], symlink: [] }` | `src/workflow/file_ops.rs` | Per-list project override; `<global>` splices user list | `carry` |
| `remote_files` (`copy`, `symlink`) | `{ copy: [], symlink: [] }` | `src/remote/lifecycle.rs`, `src/remote/node/provision.rs` | Per-list project override; `<global>` splices user list | `carry` |
| `status_format` | `true` | `src/multiplexer/rex/status.rs` (`set-window-status`) | n/a | `drop` (Workrex window-bar status hooks; `lane` reads status from drivers) |
| `status_icons` (`working`, `waiting`, `done`) | `{ working: "🤖", waiting: "💬", done: "✅" }` | `src/command/list.rs`, `src/config.rs:166` | Per-field `project ?? user ?? default` | `carry` |
| `auto_name` (`command`, `model`, `system_prompt`, `background`) | `null` (when set: `background: false`, others `null`) | `src/llm.rs`, `src/command/add.rs` | Deep merge; `command` is user config only (ignored in project file) | `carry` |
| `dashboard` | n/a | `src/command/dashboard/` | n/a | `drop` (dashboard TUI is not rebuilt) |
| `sidebar` | n/a | `src/command/sidebar/` | n/a | `drop` (sidebar TUI is not rebuilt) |
| `nerdfont` | `true` if configured strings contain PUA code points, else `false` | `src/nerdfont.rs`, `src/config.rs:3607`, `src/command/list.rs` | `project ?? user ?? puaDetect` | `carry` |
| `stale_after` | `3600` | `src/agent_staleness.rs` (sidebar and dashboard only) | n/a | `drop` (sidebar and dashboard are not rebuilt) |
| `theme` | n/a | `src/command/dashboard/`, `src/command/sidebar/` | n/a | `drop` (sidebar and dashboard are not rebuilt) |
| `mode` | `"session"` (`"window" \| "session"`) | `src/workflow/create.rs`, `src/workflow/open.rs` | `project ?? user ?? "session"` | `carry` |
| `session_grouping` | `"none"` (`"none" \| "source_tab"`) | `src/command/add.rs`, `src/multiplexer/types.rs` | `project ?? user ?? "none"` | `carry` |
| `default_session` | `null` (blank trimmed to `null`) | `src/workflow/cleanup.rs`, `src/workflow/merge.rs` | `project ?? user`, trimmed | `carry` |
| `window_placement` | `"after_current"` (`"after_current" \| "rightmost"`) | `src/workflow/setup.rs` | `project ?? user ?? "after_current"` | `carry` |
| `auto_update_check` | `true` | `src/command/update.rs` | n/a | `drop` (pstack handles plugin updates) |
| `prompt_file_only` | `false` | `src/command/add.rs`, `src/workflow/open.rs` | `project ?? user ?? false` | `carry` |
| `agents` | `{}` | `src/config.rs:3056`, `src/multiplexer/agent.rs` | User config only (ignored in project file); string shorthand normalized to `{ command, type: null, args: [], env: {} }` | `carry` |
| `sandbox` | n/a | `src/sandbox/` | n/a | `drop` (container and Lima sandbox are not rebuilt) |
| `remotes` | `{}` | `src/remote/mod.rs` | n/a | `drop` (replaced by `hosts` in `lane`; `lane migrate` reports unmapped remotes) |
| `placement` | `null` | `src/remote/mod.rs:226` | `project ?? user`, trimmed (`""` becomes `null`) | `carry` |

### Lane-only config keys

Keys added by `docs/lanes/plan.md` that do not exist in Workrex:

| Key | Default | Scope | Shape and merge rule |
|---|---|---|---|
| `hosts` | `{}` | User config only (ignored in project file) | Map of valid host name (not `"local"`) to `{ os: "macos" \| "linux" \| "windows", projects: string, rex?: string, tuios?: string, herdr?: string }`. Rejects unknown fields on a host entry. |
| `cleanup.min_age` | `86400` (`1d`) | User and project (`project ?? user`) | Integer seconds or duration string (`s`, `m`, `h`, `d`). Stored as `config.cleanup.min_age_secs`. |
| `github` (`author`, `reviewer`) | `{ author: null, reviewer: null }` | User config only (ignored in project file) | Optional non-empty strings. |
| `parity` (`repo`) | `{ repo: null }` | User config only (ignored in project file) | Optional non-empty string. |

## 6. Behavior no flag shows

### Project config discovery and `location`

1. Without `projectFile`, `loadConfig` runs `git rev-parse --show-toplevel` in `cwd` through `local.exec`. Outside a git repository, `location` is `null` and only the user config applies.
2. Inside a worktree, `loadConfig` canonicalizes both `cwd` and the worktree root, checks containment by path component (so directories whose names start with `..` such as `..tools` stay inside the worktree), and walks from `cwd` up to the worktree root checking `.lane.yaml` before `.lane.yml` at each directory. The first match sets `location = { file, dir, relDir }`, with `relDir` relative to the worktree root (`""` at root, forward slashes on every OS).
3. If no file is found in the worktree, `loadConfig` checks `git rev-parse --git-dir --git-common-dir`. When they differ (a linked worktree), it resolves the main worktree root via `git worktree list --porcelain` and checks `.lane.yaml` then `.lane.yml` there. A match sets `location = { file, dir: mainRoot, relDir: "" }`.
4. With `projectFile` (`--config`), discovery is skipped. A relative path appends onto `cwd` without collapsing `..` before filesystem resolution so symlinks followed by `..` resolve through the OS. When the resolved target does not exist, `loadConfig` throws `Config file not found: <path as given>` and never falls back to lexical path normalization. The file must exist and be a regular file, it still merges with the user config, and `location = { file: absPath, dir: dirname(absPath), relDir: "" }`.

### Defaults root and automatic defaults

- `defaultsRoot` is `location.dir` when `location.dir` sits inside the current worktree root (by path component); otherwise the worktree root; otherwise `cwd`.
- Default panes apply only when neither `panes`, `windows`, nor `opts.layout` is active. When `defaultsRoot/CLAUDE.md` exists (by filesystem existence, falling back to `local.read` for virtual `Io`) or an agent was named explicitly (`opts.agent`, project `agent`, or user `agent`), default panes are `[{ command: "<agent>", focus: true }, { command: "clear", split: "horizontal" }]`. Otherwise pane 0 has `command: null`.
- Default `pre_remove` applies only when neither user nor project specified `pre_remove` (an explicit `pre_remove: []` suppresses it). When `pnpm-lock.yaml`, `package-lock.json`, or `yarn.lock` exists as a regular file in `defaultsRoot` or any depth-1 non-hidden, non-`node_modules` subdirectory (falling back to `local.read` for virtual `Io`), `pre_remove` defaults to the built-in background `node_modules` cleanup script.
- In any configured `pre_remove` list (after `<global>` splicing), an item whose trimmed text is `"<cleanup-node-modules>"` expands to that same script.

### Merge order and `<global>` splicing

- Simple keys: `project ?? user ?? default`.
- `mode`, `session_grouping`, `default_session`, `window_placement`: `project ?? user ?? default`.
- `worktree_naming`: `"basename"` in project overrides user; `"full"` (the default) in project yields to user.
- `layouts`: merged by key (`{ ...user.layouts, ...project.layouts }`).
- `panes` and `windows`: merged with `project.panes ?? user.panes` and `project.windows ?? user.windows`. When both are present after merging (whether across files or within one file), `project.windows` clears `panes`, otherwise `windows` is cleared and `panes` stays (matching `src/config.rs:3253-3262`). Passing `opts.layout` (`-l`) replaces both with that layout's panes and sets `fromWindowsKey: false`.
- `hook_shell`: validated after merging so a project override supersedes an empty user `hook_shell`.
- `post_create`, `pre_merge`, `pre_remove`, `files.copy`, `files.symlink`, `remote_files.copy`, `remote_files.symlink`: if the project defines the list, it replaces the user list, except each literal `"<global>"` element splices the user list at that position. If the project omits the list, the user list is inherited.
- User-only keys (`agents`, `hosts`, `auto_name.command`, `github`, `parity`) are read only from the user config. Any value in a project file is ignored without error.

### Normalization at the boundary

- Unquoted numeric and boolean YAML scalars in string keys, string lists, and `agents` entries (known difference from Workrex, tracked in [issue #142](https://github.com/kong109/pstack-multiharness/issues/142)): Workrex (`serde_yaml`) reads plain unquoted numeric scalars in string keys and lists as their raw YAML source text, while rejecting them in `agents`. Because `parseYaml` in `yaml.mjs` returns already-typed JavaScript values rather than scalar source text, coercing numbers with `String()` would silently rewrite values such as `1.10` or `007`. Until `yaml.mjs` exposes scalar text, `lane` refuses numbers and booleans in string keys, string lists, and `agents` entries with a `LaneError` naming the file and the key.
- `PaneSpec`: `zoom: true` forces `focus: true`. Missing optional fields normalize to `null` or `false`.
- `WindowConfig`: missing `panes` normalizes to `[]`.
- `AgentEntry`: string shorthand `"cmd --flag"` becomes `{ command: "cmd --flag", type: null, args: [], env: {} }`. Map shorthand fills `command` from `command ?? type ?? key`. Env keys and `from_env` targets must match `/^[A-Za-z_][A-Za-z0-9_]*$/`.
- `window_prefix`: when unset, defaults to `"\u{f418} "` if `nerdfont` is true, else `"wr-"`. Inside a git repository, `{project}` expands literally (without `$` replacement-pattern interpretation) to the project name derived from the main worktree (or bare repo common dir per `src/git/worktree.rs:655-694`). Outside a repository, `{project}` stays unexpanded.
- `worktree_dir`: rejects unterminated `{` or any `{...}` placeholder other than `{project}`, expands leading `~` or `~/...` against the user home directory without lexically collapsing `..`, replaces `{project}` literally when in a git repository, and resolves relative paths against the main worktree root when inside a git repository.
- Mode-dependent layout checks (such as `windows` requiring `mode: "session"`, empty `windows`, pane split/target/zoom/size-vs-percentage rules) run in `session.mjs` at session start rather than in `loadConfig`.
- Dropped Workrex keys (`status_format`, `stale_after`, `theme`, `dashboard`, `sidebar`, `sandbox`, `auto_update_check`, `remotes`) are ignored when present so migrated or shared configs load cleanly.

### Workrex code item mapping

Every item listed for unit 7 from `src/config.rs` and `src/remote/mod.rs`:

| Workrex source | Item | Status in `lane` | Verdict |
|---|---|---|---|
| `src/config.rs` | `Config` | Normalized frozen value returned by `loadConfig` (`types.mjs`) | `carry` |
| `src/config.rs` | `ConfigLocation` | `Config.location` (`{ file, dir, relDir } \| null`) | `carry` |
| `src/config.rs` | `EXAMPLE_PROJECT_CONFIG` | Exported as `EXAMPLE_PROJECT_CONFIG` in `config.mjs` | `carry` |
| `src/config.rs` | `FileConfig` | `FileLists` (`{ copy, symlink }`) in `types.mjs` | `carry` |
| `src/config.rs` | `MergeStrategy` | `"merge" \| "rebase" \| "squash"` in `types.mjs` | `carry` |
| `src/config.rs` | `MuxMode` | `"window" \| "session"` in `types.mjs` | `carry` |
| `src/config.rs` | `PaneConfig` | `PaneSpec` in `types.mjs` | `carry` |
| `src/config.rs` | `SandboxBackend` | Container/Lima sandbox is not rebuilt | `drop` |
| `src/config.rs` | `SandboxTarget` | Container/Lima sandbox is not rebuilt | `drop` |
| `src/config.rs` | `SessionGrouping` | `"none" \| "source_tab"` in `types.mjs` | `carry` |
| `src/config.rs` | `SplitDirection` | `"horizontal" \| "vertical"` in `types.mjs` | `carry` |
| `src/config.rs` | `WindowConfig` | `SessionLayout.windows[i]` (`{ name, panes }`) in `types.mjs` | `carry` |
| `src/config.rs` | `find_project_config` | Exported as `findProjectConfig` and called by `loadConfig` | `carry` |
| `src/config.rs` | `global_config_path` | Owned by `context.mjs` (`dirs.config`); `loadConfig` takes `configDir` | `carry` |
| `src/config.rs` | `is_agent_command` | Owned by `session.mjs` (unit 42) and `agents.mjs` (unit 10) per audit S9 | `carry` |
| `src/config.rs` | `resolve_executable_path` | Owned by `agents.mjs` (unit 10) for command stem resolution | `carry` |
| `src/config.rs` | `validate_panes_config` | Key shapes checked in `loadConfig`; mode and cross-pane checks owned by `session.mjs` (unit 42) per audit W8 | `carry` |
| `src/config.rs` | `validate_windows_config` | Key shapes checked in `loadConfig`; mode and window checks owned by `session.mjs` (unit 42) per audit W8 | `carry` |
| `src/remote/mod.rs` | `Placement` | Returned by `resolvePlacement` as `"local"` or host name string | `carry` |
| `src/remote/mod.rs` | `RemoteSpec` | Replaced by `Host` (`types.mjs`) and `hostFor(config, name)` | `drop` (replaced by `Host` and `hostFor`) |
| `src/remote/mod.rs` | `resolve_placement` | Exported as `resolvePlacement(config, opts)` in `config.mjs` | `carry` |
