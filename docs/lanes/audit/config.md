# Audit B: config and session start

This audit compared the plan at commit `4cc5365` with Workrex at `v0.1.284-rex.2`. Its line numbers are that commit's. The plan has since taken each fix. Where an entry and the plan differ, the plan is current. Entries marked `unit-local` are for the unit that builds the code: its parity file settles them.

Audit of `docs/lanes/plan.md` (branch `docs/lane-plan`, commit 4cc5365) and the issues for units 7, 10, 11, 41 and 42, the drivers (12, 13, 14, 38), and 21, 25 and 1. Checked against Workrex at tag `v0.1.284-rex.2` (`git diff v0.1.284-rex.2 HEAD -- src` is empty). Plan lines are `plan:N`. Issue lines are `UNN:N`. Workrex paths are `src/...`.

Review 7 finding 3 is confirmed in full (S1, S2, S3). Its `hook_shell` note is also confirmed (S7). The rest of Part 1 goes past both.

Counts: 14 `shared shape`, 12 `wrong rule`, 9 `unit-local`.

---

## Part 1: gaps

### Shared shape

**S1. `OpenOpts` and `Pane` cannot express Workrex's pane config. (R7 finding 3, confirmed and extended.)**
- Plan: `plan:100` (`Pane`), `plan:107` ("the first is the lane's agent"), `plan:220` ("A lane has one agent"); `U42:27`; `U12/U13/U14:24` ("returns the session reference of the first pane").
- Source:
  - Any pane can run the agent. The test is `is_agent_command` (`src/config.rs` 4068-4095) or a placeholder (`src/multiplexer/util.rs` 239-328: `<agent>`, `<agent> extra args`, `<agent:name>`, `<agent:name> extra`). Several panes can each run an agent, each with its own named profile (`<agent:codex>` next to `<agent>`). `is_agent_pane` is set per pane in `src/multiplexer/mod.rs` 805-818. Each agent pane gets its own `WORKREX_STATUS_*` statements and `record_launch`.
  - `windows:` (`src/config.rs` 886-895, 930) opens several named windows in one session, session mode only. `src/workflow/setup.rs` 289-320 calls `create_session` with the first window's name, then `create_window_in_session` for each later window. Focus goes to the last window that has a pane with `focus` or `zoom`.
  - `PaneConfig.zoom` (`src/config.rs` 1241) implies focus, allows at most one zoom (`validate_panes_config` 2729-2794), and is applied after focus (`src/workflow/setup.rs` 380).
  - `target` indexes earlier panes; with no `target` the split is of the most recently created pane (`src/multiplexer/mod.rs` 775-1068). A later pane without `split` is skipped silently.
- Smallest change (TypeScript, in unit 1's contract):
  ```ts
  type Pane = { argv: string[]; name?: string; focus?: boolean; zoom?: boolean;
                split?: "horizontal" | "vertical"; size?: number; percentage?: number; target?: number;
                agent?: boolean };                 // true for a pane that runs an agent; its reference is the one recorded
  type Window = { name?: string; panes: Pane[] };   // panes[0] has no split
  type OpenOpts = { name; cwd; env?; windows: Window[];   // one entry in window mode; one or more in session mode
                    mode; after?; group?; focus };
  // open() returns the reference of the pane with agent: true (first such pane), else of windows[0].panes[0].
  ```
  And a plan sentence: "A lane records one agent pane: the first pane with `agent: true`. Further agent panes run, but `send`, `wait` and `status` address only the recorded one." That keeps `plan:220` true while carrying the key.

**S2. `layout` and `profiles` name no Workrex key, and no unit owns their normalization. (R7 finding 3, confirmed.)**
- Plan: `plan:401`; `plan:377`, `plan:389`; `U42:25` ("`layout` is ... `mode`, window placement, grouping, and the `panes` list").
- Source: the keys are `panes` (922), `layouts` (926, picked with `-l/--layout`, which conflicts with `--agent`; `src/command/add.rs` 194-217 sets `panes` and clears `windows`), `windows` (930), `mode` (1023), `window_placement` (1037), `session_grouping` (1027), `window_prefix` (918), `agent` (951) and `agents` (1051), all in `src/config.rs`.
- Smallest change: replace the line 401 note with "`layout` is `SessionLayout` and `profiles` is `Config.agents`, both from Part 2 of this audit. `config.mjs` normalizes them; `agents.mjs` and `session.mjs` parse no alternatives." Then type the two parameters.

**S3. `AgentLaunch` loses the agent entry's environment, its kind, and launch-only flags. (R7 finding 3, extended.)**
- Plan: `plan:115-119`; `U10:23`.
- Source:
  - `AgentEntry` (`src/config.rs` 1106-1194) is a string or a map `{command?, type?, args, env}`. `env` values are a literal or `{from_env: NAME}` (`AgentEnvValue`, 1077-1086). `AgentCommand::shell_string` emits an `env K=V` prefix for them.
  - The profile kind comes from `type` or the command's executable stem (`resolve_profile_with_type`; `resolve_selected_agent`, `src/multiplexer/agent.rs` 668-680). It is not the selector name: `agents.fast: {command: claude, args: [--model, haiku]}` is kind `claude` under name `fast`. Trust (`src/agent_trust.rs` 238-262), prompt arguments and resume flags all key on the kind.
  - `add_launch_flags` adds codex `--no-daemon` at launch.
- Smallest change:
  ```ts
  type AgentLaunch = {
    agent: string;                       // the selector name, as the Lane records it
    kind: string | null;                 // the profile: "claude", "codex", ...; null for a command Workrex does not know
    argv: string[];
    env: Record<string, string>;         // the entry's env with from_env already read from the caller's environment
    prompt: string[] | null;
  };
  ```

**S4. `resolveAgent`'s `fork: boolean` cannot carry a conversation, and forking needs I/O.**
- Plan: `plan:377`; `U10:23`.
- Source: `--fork[=id]` (`src/command/add.rs` 538-575) finds the latest conversation, or the one matching `id`, in the source repository. `resolve_forker` (`src/multiplexer/conversation.rs`) exists only for claude, codex and pi.
  - Claude: `prepare_fork` copies the transcript `.jsonl` and its session directory into the target worktree's project directory under `$CLAUDE_CONFIG_DIR` (default `~/.claude`). Then `resume_args` is `--resume <id>`.
  - Codex: `fork -C <worktree> <id>`, a subcommand.
  - Pi: forks natively from a transcript path.
  - `-c/--continue` conflicts with `--fork`.
- Smallest change:
  ```ts
  resolveAgent(profiles, name, opts: { resume?: boolean; fork?: { session: string } }): AgentLaunch
  // agents.mjs also exports, for unit 16:
  prepareFork(io: Io, opts: { kind: string; sourceRepo: string; worktree: string; session: string | null }): Promise<{ session: string }>
  // refuses with a LaneError for a kind with no forker
  ```

**S5. `loadConfig({ repoRoot })` cannot find the config Workrex finds, and loses where it was found.**
- Plan: `plan:242`, `plan:336`; `U07:22`.
- Source:
  - `find_project_config` (`src/config.rs` 2611-2680) accepts `.workrex.yaml` or `.workrex.yml`. It walks up from the cwd to the worktree root, so a monorepo subdirectory can have its own. `ConfigLocation.rel_dir` records where it was found. In a linked worktree with none, it falls back to the main worktree's file.
  - `rel_dir` drives three things: the panes' and agent's working directory (`src/workflow/open.rs`, config dir inside the worktree when it exists), the copy/symlink source (`src/workflow/setup.rs` 31-45, `config_root`), and `WORKREX_CONFIG_DIR` (S12).
  - `--config <file>` (add and open only; `src/cli.rs` 401, 451, 1059-1063) replaces the project file, still merges with the user file, and gives an empty `rel_dir`.
  - The CLI agent changes the loaded config. `-a` beats project beats user (3045-3048); the agent is resolved through `agents` at load (3053-3061). Default panes depend on it (S9). `add` reloads config once per spec with that spec's agent (`src/command/add.rs` 1132).
- Smallest change:
  ```ts
  loadConfig(local: Io, opts: { configDir: string; cwd: string; worktreeRoot: string | null;
                                mainWorktree: string | null; projectFile?: string; agent?: string }): Promise<Config>
  // Config.location: { file: string; dir: string; relDir: string } | null
  ```

**S6. The rule for user-only keys is unstated, so a committed project file could set `hosts` or `agents`.**
- Plan: `plan:88` ("Local only, never committed"), `plan:243`; `U07:22-23`.
- Source: the merge (`src/config.rs` 3142-3569) takes `agents` (3547-3555), `remotes` and `auto_name.command` from the user file only, plus several `sandbox` fields. A project file's value is ignored. These keys run commands or name machines, so a cloned repository must not set them.
- Smallest change, a plan sentence under "Names and config": "`hosts`, `agents`, `github`, `parity` and `auto_name.command` are read from the user config only; a project file that sets one is an error that names the key."

**S7. `runHooks` cannot honor `hook_shell`. (R7 note, confirmed.)**
- Plan: `plan:159`, `plan:212`, `plan:385`; `U41:24`.
- Source: `hook_shell: Option<Vec<String>>` (`src/config.rs` 935), validated by `validate_hook_shell` (2697). `shell_command_with_env_mode` (`src/cmd.rs` 157-212) runs `hook_shell[0]` with `hook_shell[1..]`, then the hook text as one last argument. Every hook kind uses it (`src/workflow/setup.rs` 93, `src/workflow/merge.rs` 254, `src/workflow/cleanup.rs` 59, `src/remote/node/mod.rs` 490). On another host an absolute `hook_shell` path is dropped and `bash -c` is used (`src/remote/portable.rs` 100-105).
- Smallest change: `runHooks(io, { kind, hooks, vars, cwd, shell?: string[] })`. With `shell`, the argv is `[...shell, text]`; without it, `io.shellArgv(text)`. `config.mjs` drops an absolute `hook_shell` for a lane on another host, as Workrex does.

**S8. `startSession` has no way to skip pane commands, no working directory apart from the worktree, and no resume mode.**
- Plan: `plan:389`; `U42:25`.
- Source:
  - `-C/--no-pane-cmds` (`SetupFlags`, `src/command/add.rs`) sets `run_commands: false`. No pane command runs, not even the agent (`PaneSetupOptions.run_commands`, `src/multiplexer/types.rs` 394; `src/multiplexer/util.rs` 239-328). A prompt together with `-C` is an error (`validate_prompt_consumption`, `src/workflow/setup.rs` 617).
  - `PaneSetupOptions` keeps `worktree_root` apart from the panes' `working_dir` (types.rs 398-399). The panes start in the config directory inside the worktree (S5).
  - Resume is per pane: Continue appends the kind's continue flag and ForkSession appends the forker's args, on agent panes only (`src/multiplexer/mod.rs` 775-1068).
- Smallest change: `startSession(driver, io, { host, name, cwd, worktree, launch, brief, layout, env, focus, runCommands })`, where `cwd` is the working directory and `worktree` is the root. Resume stays inside `launch` (S4).

**S9. The agent-pane rule and the defaults decide what `startSession` builds, and no unit owns them.**
- Plan: `plan:107`; `U42:27`; `U07:21` ("every key ... its default").
- Source:
  - Default panes (`src/config.rs` 3063-3093, 3572-3595). With neither `panes` nor `windows` set, the agent layout is used when `CLAUDE.md` exists at the defaults root or an agent was named explicitly (CLI, project or user): `[{command: "<agent>", focus: true}, {command: "clear", split: horizontal}]`. Otherwise `default_panes`, the same layout with no agent command.
  - `resolve_pane_configuration` (`src/workflow/setup.rs` 477-531). If no pane runs the agent, `<agent>` goes into the focused pane that has no command, else the first such pane, else into one new pane. If every pane has a command and none runs the agent, nothing is injected, and a prompt then fails `validate_prompt_consumption` (617).
  - `pre_remove` defaults to a node_modules cleanup script when a lockfile sits in the root or one level below (`src/config.rs` 120-141). `<cleanup-node-modules>` expands to the same script (3087-3093).
- Smallest change: a plan sentence: "`config.mjs` applies the defaults. `session.mjs` alone decides which pane holds the agent, by Workrex's rule, and marks it `agent: true`." Plus the Part 2 types.

**S10. `loadBrief` returns one file, but `add` renders a brief once per lane.**
- Plan: `plan:391`; `U42:23`.
- Source: the prompt body is rendered per spec with minijinja (`render_prompt_body`, `src/command/add.rs` 1146-1160), using that spec's agent, handle and foreach row. Frontmatter (`foreach`, and the agent list) is parsed from file and editor prompts; inline `-p` is not parsed for frontmatter.
- Smallest change:
  ```ts
  loadBrief(opts: { text?: string; file?: string; editor?: boolean }):
    Promise<{ body: string; frontmatter: Record<string, unknown> | null } | null>
  renderBrief(brief, vars: Record<string, string>): string   // unit 16 writes each result to a file, then calls placeBrief
  ```

**S11. `preapprove({ agent, worktree })` lacks the repository, the working directory, and the agent's environment.**
- Plan: `plan:378-379`; `U10:26-28`.
- Source (`src/agent_trust.rs`):
  - The stores (47-84) are keyed two ways:

    | kind | file | key | folders marked |
    |---|---|---|---|
    | claude | `$CLAUDE_CONFIG_DIR/.claude.json`, else `~/.claude.json` | `projects[dir].hasTrustDialogAccepted = true` | main repository |
    | codex | `$CODEX_HOME/config.toml`, else `~/.codex/config.toml` | a projects table entry with trust level `trusted` | main repository |
    | grok | `$GROK_HOME/trusted_folders.toml`, else `~/.grok/` | trusted folder entry | main repository |
    | muse | `$XDG_CONFIG_HOME/muse/trust.json`, else `~/.config/muse/` | `projects[dir].decision = "trusted"` | worktree and working dir |
    | agy | `~/.gemini/antigravity-cli/settings.json` | `trustedWorkspaces` list | worktree and working dir |

    Each folder is marked as given and also canonicalized (`with_canonical`, 283-293).
  - The store's directory variable is read first from the agent entry's `env` (with `from_env`), then from inline `VAR=x` assignments, then from the process (`agent_env`, 208-234). A value that needs more than `~` expansion is an error, and the file is left alone.
  - An explicit "not trusted" is kept. An empty or non-object file is left alone. Writes are atomic renames under a lock (517-620).
  - Failures print and go on (238-262); they never stop the launch.
- Smallest change:
  ```ts
  preapprove(io: Io, opts: { kind: string; repo: string; worktree: string; workingDir: string; env: Record<string, string> }): Promise<void>
  ```
  Plus a plan sentence: "A trust failure is reported as a warning and never stops a lane."

**S12. Which variables each hook kind gets is unstated, while callers in other units must pass them.**
- Plan: `plan:244` ("`WORKREX_CONFIG_DIR` is one of them"); `plan:385` (`vars: Record<string, string>`); `U41:23`.
- Source:
  - `post_create` (`src/workflow/setup.rs` 79-90): `WORKREX_HANDLE`, `WORKREX_WORKTREE_PATH`, `WORKREX_PROJECT_ROOT`, `WORKREX_CONFIG_DIR`. Its cwd is the effective working directory. `WORKREX_CONFIG_DIR` is that same directory, canonicalized, not the directory that holds the config file.
  - `pre_merge` (`src/workflow/merge.rs` 243-250): `WORKREX_HANDLE`, `WORKREX_BRANCH_NAME`, `WORKREX_TARGET_BRANCH`, `WORKREX_WORKTREE_PATH`, `WORKREX_PROJECT_ROOT`. The cwd is the worktree. It is skipped by `--no-verify` or `--no-hooks`.
  - `pre_remove` (`src/workflow/cleanup.rs` 49-54): `WORKREX_HANDLE`, `WORKREX_WORKTREE_PATH`, `WORKREX_PROJECT_ROOT`. The cwd is the worktree root, and it runs only when the worktree still exists (104).
  - On another host (`src/remote/node/mod.rs` 456-480) the hooks run in the login environment (`$SHELL -l -c 'env -0'`), plus the same variables. `WORKREX_CONFIG_DIR` is set only for hooks that run in the config directory.
  - Paths are canonicalized on every path.
- Smallest change:
  ```ts
  type HookVars =
    | { kind: "post_create"; handle: string; worktreePath: string; projectRoot: string; configDir: string }
    | { kind: "pre_merge"; handle: string; branchName: string; targetBranch: string; worktreePath: string; projectRoot: string }
    | { kind: "pre_remove"; handle: string; worktreePath: string; projectRoot: string };
  runHooks(io, { hooks, vars: HookVars, cwd, shell? })   // hooks.mjs maps each field to LANE_<NAME>
  ```

**S13. `syncFiles` takes one `Io`, but a lane on another host gets its files from this machine, by `remote_files`.**
- Plan: `plan:386`; `U41:25`; `U21:28`.
- Source:
  - `files` applies only on the machine that holds the repository. For a remote workspace, `files` is reported as "local only; configure remote_files" (`src/remote/portable.rs` 75-83).
  - `remote_files.copy` is resolved on the laptop and sent, at most `TRANSFER_LIMIT` per workspace; anything over is skipped with a message (`src/remote/lifecycle.rs` 194-200, 478-530).
  - `remote_files.symlink` sources are seeded once into the node's project directory (cached), then linked into the worktree (`src/remote/node/provision.rs` 437-452).
- Smallest change:
  ```ts
  syncFiles(io: Io, opts: { from: string; to: string; copy: string[]; symlink: string[] })    // same machine
  sendFiles(local: Io, hostIo: Io, opts: { from: string; to: string; seedDir: string; copy: string[]; symlink: string[] }): Promise<void>
  ```
  Plus the key `remote_files` in `Config`.

**S14. The Lane record lacks what `open` reads to reopen a lane the way it was opened.**
- Plan: `plan:74-86`.
- Source: `src/workflow/open.rs` resolves the mode as CLI, then the mode stored in the worktree's git metadata, then config. It also stores and reads `target-window`, `target-session` and `window-session` per worktree. `--target-name` and `--parent-session` set those at `add`. When the mode changes, `open` kills the old target. With `-n/--new` in window mode, the new window gets a `-2`, `-3` suffix.
- Smallest change, in `Lane`: `mode: "window" | "session"; target: string | null; parentSession: string | null;`

### Wrong rule

**W1. Hooks run with `bash -c` by default, not the host's `sh -c` or PowerShell.**
- Plan: `plan:159`, `plan:212`; `U41:24`.
- Source: `src/cmd.rs` 164: `let default_shell = ["bash".to_string(), "-c".to_string()];`. The hook text is appended as the last argument (174). Hooks that use bash syntax (`[[`, arrays, `source`) break under `sh`.
- Smallest change, a plan sentence: "A hook runs as `[...(config.hook_shell ?? ["bash", "-c"]), text]`. On Windows with no `hook_shell`, `io.shellArgv(text)`."

**W2. A pane's command is typed into an interactive shell that stays open. It is not an argv.**
- Plan: `plan:100` ("An empty `argv` is the host's default shell"), `plan:212`; `U42:28`.
- Source: `setup_panes` (`src/multiplexer/mod.rs` 775-1068) opens each pane on the user's interactive `$SHELL` (else `/bin/bash`). After a handshake it types the command in with `run_in_shell`. Aliases and shell functions apply. When the command exits, the pane stays as a shell. Non-POSIX shells get the text wrapped in `sh -c '...'` (`src/multiplexer/util.rs` 239-328). Under the plan's rule the default `clear` pane (S9) would exit at once and close.
- Smallest change, a plan sentence plus a `Pane` field: "`Pane.run` is shell text the driver types into the pane's interactive shell, which stays open. `argv` is for commands `lane` builds. A pane has one or the other."

**W3. `.lane.yaml` is not read only at the repo root.**
- Plan: `plan:242`; `U07:22`; `U21:31` (`init` writes it).
- Source: `src/config.rs` 2611-2680 (S5): the walk up from the cwd, `.yml`, and the fallback to the main worktree. `init` writes only at the repo root and refuses an existing file (`src/config.rs` 3648-3660), which matches `U21`.
- Smallest change: "The project config is the nearest `.lane.yaml` or `.lane.yml` from the cwd up to the worktree root; in a linked worktree with none, the main worktree's. `init` writes `.lane.yaml` at the repo root."

**W4. An unknown agent name is a raw command, not an error.**
- Plan: `U10:24` ("An unknown profile is an error that lists the known ones").
- Source: `resolve_selected_agent` (`src/multiplexer/agent.rs` 668-680). A name in `agents` uses its entry. Any other name is parsed as a command with `AgentCommand::from_raw`, and its kind comes from the executable stem. So `-a "claude --model opus"` and `-a /opt/bin/mycli` both work. An unknown kind gets the default positional prompt and no trust store.
- Smallest change: "A name that is not in `agents` is a command line: its first word gives the kind, and an unknown kind takes the prompt as a trailing positional argument."

**W5. Standard input is not a brief for `add` or `open`.**
- Plan: `plan:391` (`stdin?: boolean`); `U42:22-23`.
- Source: `PromptArgs` (`src/command/args.rs`) has `-p/--prompt`, `-P/--prompt-file`, `-e/--prompt-editor` and `--prompt-file-only`, and no stdin flag. For `add`, piped stdin lines are foreach rows bound to the variable `input` (`src/command/add.rs` 30-33, 637-659, 985-996). Only `send` reads its text from stdin (`src/command/send.rs` 273-288: positional, then `--file`, then stdin; a terminal on stdin is an error).
- Smallest change: drop `stdin` from `loadBrief`, and give `send` its own stdin read. Unit 16 owns stdin as foreach input.

**W6. An empty brief from the editor is an error, not `null`.**
- Plan: `U42:23` ("An empty brief is `null`").
- Source: `src/workflow/prompt_loader.rs`: an empty editor result fails with "Aborting: prompt is empty".
- Smallest change: "An empty brief from `--prompt-editor` is a `LaneError` with Workrex's message. No brief flag given is `null`."

**W7. The first pane is not the agent.**
- Plan: `plan:107`, `plan:114`; `U42:27`.
- Source: S9 (`src/workflow/setup.rs` 477-531). The agent goes into the pane whose command is `<agent>` or an agent command. Failing that, the focused shell pane, then the first shell pane, then a new one.
- Smallest change: covered by S1's `agent` field and S9's sentence. Strike "the first is the lane's agent" from `plan:107`.

**W8. Validation cannot all happen at load, because part of it depends on the mode.**
- Plan: `U07:24` ("Validate at this boundary ... The rest of the tool trusts the value").
- Source: `validate_panes_config` (`src/config.rs` 2729-2794) and `validate_windows_config` (2709) run at use time (`src/workflow/create.rs` 155-169; `src/workflow/open.rs` 37-42, 89-97). "Cannot specify both 'panes' and 'windows'" and "'windows' configuration requires 'mode: session'" depend on `--mode` and on the mode stored for the worktree. A user file with `windows` and a project file with `mode: window` is valid until something opens. When both `panes` and `windows` are set across the two files, the project file's choice wins (3254-3262).
- Smallest change: "`loadConfig` checks each key's shape. `session.mjs` checks the layout against the resolved mode, with Workrex's messages."

**W9. A failing hook exits 1. It does not pass on the hook's exit code.**
- Plan: `U41:23` ("A failing hook stops where Workrex stops, with the same exit code").
- Source: `src/cmd.rs` 202-209 returns an error, "Lifecycle hook command failed with exit code N using 'exe': cmd". Each caller wraps it ("Failed to run post-create command", "Pre-merge hook failed", "Failed to run pre-remove command"). It reaches `main` as a plain error, so the exit is 1. A failing `post_create` aborts before the window opens (`src/workflow/setup.rs` 92-102). A failing `pre_merge` aborts the merge. A failing `pre_remove` aborts the removal before prompt files are cleaned (`src/workflow/cleanup.rs` 96-111).
- Smallest change: "A failing hook is a `LaneError` of kind `error` (exit 1) whose message gives the hook's code and text, and the command stops there."

**W10. `forgetTrust` is not per agent.**
- Plan: `plan:379`; `U10:26`.
- Source: `forget_local` (`src/agent_trust.rs` 265-281) drops the worktree's entries from every store keyed by worktree (muse, agy), whatever agent the lane ran. It does not lock or parse a file that never names the worktree. Stores keyed by the repository are never touched. On another host, `forget_for_removal` uses the workspace's agent and skips container isolation (`src/remote/node/trust.rs` 58-72).
- Smallest change: `forgetTrust(io, { worktree, env })`, with a plan sentence: "It clears every worktree-keyed store, so a lane whose agent changed leaves nothing behind."

**W11. The `.workrex/` prompt file is written in the working directory and excluded through the common git directory.**
- Plan: `plan:213` ("puts the file under `.lane/` in the worktree").
- Source: `write_prompt_file` (`src/workflow/setup.rs` 539-590) writes `<working_dir>/.workrex/PROMPT-<branch>.md` (branch `/`, `\` and `:` become `-`, 533-535). `working_dir` is the config directory inside the worktree when there is one. It adds `.workrex/` to the main repository's `info/exclude`, resolved for linked worktrees at 594-607. The prompt argument uses the path relative to the pane's working directory. Old copies in the temp directory are removed at cleanup (`src/workflow/cleanup.rs` 71-91).
- Smallest change: "`placeBrief` writes under `.lane/` in the lane's working directory (S8), not always the worktree root." The unique name stays as the plan's chosen difference.

**W12. `plan:243` carries every key, but `plan:456` allows only four reasons to drop one, and several keys fit none of them.**
- Plan: `plan:243`, `plan:456`.
- Source: these keys serve none of the sidebar, the dashboard, the sandbox, or a Workrex binary elsewhere:
  - `auto_name` (`src/config.rs` 993), which calls an LLM to name a lane;
  - `status_format` and `status_icons` (985, 989), Rex tab status;
  - `theme` (1018), `nerdfont` (1005) and `auto_update_check` (1041);
  - `default_session` (1033);
  - `placement` (1074), the default remote.

  Under the plan's rule each must be carried, or the parity file breaks the rule.
- Smallest change: add "`drop` also covers a key whose only reader is a Workrex feature `lane` leaves out; the parity file names that feature" to `plan:456`, and list the keys above in Part 2 with their verdicts.

### Unit-local

**L1.** `window_prefix` defaults to `wr-`, or to the nerdfont icon followed by a space when `nerdfont` is on (`src/config.rs` 3604-3612). `{project}` is expanded at load (3020-3025). Window and session names are `prefixed(window_prefix, --target-name or handle)`. Unit 7 / unit 42.

**L2.** Profile flag table (`src/multiplexer/agent.rs`), for unit 10:

| kind | first prompt | continue |
|---|---|---|
| claude | `-- "$(cat P)"` | `--continue` |
| gemini | `-i` | `--resume` |
| copilot | `--interactive="$(cat P)"` (one token) | `--continue` |
| agy | `-i` | `--continue` |
| opencode | `--prompt` | `--continue` |
| codex | `--` | `resume --last`, a subcommand |
| kiro-cli | positional, after the default subcommand `chat` | `--resume` |
| vibe, grok, pi, omp | positional | `--continue` |
| muse | positional | none |

The plan's `{prompt}` model needs copilot's prompt as one `--interactive={prompt}` token, codex's continue as argv words before the options, and kiro's `chat` inserted after the program.

**L3.** `stale_after` accepts seconds or `90m`, `5h`, `2d`, and defaults to 3600 (`src/config.rs` 1014). `base_branch` accepts `auto`. `worktree_dir` expands `~` and `{project}`. `worktree_naming` is `full` or `basename`, and the project wins only when it is not the default (1584). Unit 7.

**L4.** `<global>` in `post_create`, `pre_merge`, `pre_remove`, `files.copy`, `files.symlink` and `remote_files` splices in the user list at that point (`src/config.rs` 3145-3169, 3295-3311). `layouts` merge by key. Simple options: the project wins. `mode`, `session_grouping`, `default_session` and `window_placement` are `project ?? user`. Unit 7.

**L5.** `syncFiles` details (`src/workflow/file_ops.rs`):
- Patterns are globs relative to the config directory (`src/workflow/setup.rs` 41), not the repo root.
- A match outside it, or one with `..`, is an error.
- Copy overwrites files and merges directories.
- Symlink replaces whatever is at the destination with a relative link.
- `CLAUDE.local.md` is always linked when it exists and is git-ignored, unless a file is already there.
- `sync-files --all` targets every worktree but the main one, at the same relative directory (`src/command/sync_files.rs`).

Units 41 and 21.

**L6.** `session_grouping: source_tab` applies only with no remote, no `--mode`, no `--parent-session`, and no `windows` (`src/command/add.rs` 580-601). It forces window mode. The session label is the tab's label; for an auto-generated `Window <hex>` label or an empty one, the project name instead, with "(worktrees)", after a space, appended locally on a collision (`src/multiplexer/types.rs` 69-90). Units 42 and 12.

**L7.** Focus: the last pane with `focus` or `zoom` wins, else the first pane (`src/multiplexer/mod.rs`). Window mode focuses with `select_pane` plus `select_window`; session mode with `focus_new_session` (`src/workflow/setup.rs` 360-380). `-b/--background` skips both. Drivers.

**L8.** `open` flags (unit 18): `--run-hooks` and `--force-files` (off by default), `-n/--new` (window mode only), `--config`, and `prompt_file_only`, which writes the prompt file and launches nothing with it.

**L9.** `config` (unit 25) has only `edit`, which creates the user file from `DEFAULT_GLOBAL_CONFIG` if missing and opens `$VISUAL`, `$EDITOR` or `vi`, split on whitespace; `path`; and `reference`. Nothing writes keys, so `U25`'s "Writes keep the file's comments and order where Workrex does" has no Workrex behavior to match.

---

## Part 2: handover shapes

Each field cites its `src/config.rs` line. All types are after `loadConfig` normalizes: defaults applied, `<global>` spliced, enum spellings fixed, strings turned into objects. No consumer parses an alternative.

### Unit 7 produces

```ts
type FileLists = { copy: string[]; symlink: string[] };     // FileConfig 145-153; absent list -> []

type PaneSpec = {                     // PaneConfig 1198-1242
  name: string | null;                // 1203; validated non-empty when set (2729-2794)
  command: string | null;             // 1209; shell text, placeholders kept verbatim ("<agent>", "<agent:fast> --x")
  focus: boolean;                     // 1213; default false; true when zoom is true
  zoom: boolean;                      // 1241; default false
  split: "horizontal" | "vertical" | null;   // 1220, SplitDirection 1253 (lowercase)
  size: number | null;                // 1225, u16
  percentage: number | null;          // 1230, 1..100
  target: number | null;              // 1236, index of an earlier pane
};

type SessionLayout = {
  windows: Array<{ name: string | null; panes: PaneSpec[] }>;
                                      // panes 922 -> one window with name null; windows 887-895, 930;
                                      // layouts 926 already applied when -l was given (add.rs 194-217);
                                      // defaults 3063-3093 / 3572-3595 applied
  fromWindowsKey: boolean;            // true when the list came from `windows` (needs mode "session", W8)
  mode: "window" | "session";         // 1023, MuxMode 1561 (default session)
  windowPlacement: "after_current" | "rightmost";   // 1037, 1506 (snake_case, default after_current)
  sessionGrouping: "none" | "source_tab";           // 1027, 1572 (snake_case, default none)
  windowPrefix: string;               // 918; default by nerdfont 3604-3612; {project} expanded 3020-3025
  defaultSession: string | null;      // 1033; blank -> null (3630)
  promptFileOnly: boolean;            // 1046; default false
};

type AgentEntry = {                   // AgentEntry 1106-1194, user file only (3547-3555)
  command: string;                    // 1115; command ?? type ?? the map key (command_or_default 1129-1134)
  type: string | null;                // 1119 (YAML key "type")
  args: string[];                     // 1122; default []
  env: Record<string, string | { from_env: string }>;   // 1125, AgentEnvValue 1077-1086; names validated
};

type Hooks = {
  shell: string[] | null;             // hook_shell 935; null -> runner default ["bash","-c"] (cmd.rs 164)
  post_create: string[];              // 939
  pre_merge: string[];                // 943
  pre_remove: string[];               // 947; default node_modules cleanup when a lockfile exists (120-141)
};

type Config = {
  location: { file: string; dir: string; relDir: string } | null;   // ConfigLocation, find_project_config 2611-2680
  main_branch: string | null;         // 902
  base_branch: string | null;         // 908; "auto" allowed
  worktree_dir: string | null;        // 913; ~ and {project} expanded
  worktree_naming: "full" | "basename";   // 968
  worktree_prefix: string | null;     // 972
  layout: SessionLayout;              // see above
  agent: string;                      // 951; CLI > project > user (3045-3048); default "claude" (3049)
  agents: Record<string, AgentEntry>; // 1051
  hooks: Hooks;
  files: FileLists;                   // 976
  remote_files: FileLists;            // 980
  merge_strategy: "merge" | "rebase" | "squash" | null;   // 955 (variants per MergeStrategy)
  merge_keep: boolean;                // 959
  confirm_unmerged_removal: boolean;  // 964
  stale_after_secs: number;           // 1014; default 3600
  hosts: Record<string, Host>;        // new key, user file only (S6)
  // drop candidates, verdicts in lib-config.md (W12): auto_name 993, status_format 985, status_icons 989,
  // dashboard 997, sidebar 1001, nerdfont 1005, theme 1018, auto_update_check 1041, sandbox 1065,
  // remotes 1070 (replaced by hosts), placement 1074, agent_type 1056 and selected_agent 1061 (derived, below)
};
```

### Unit 10 receives

```ts
resolveAgent(
  agents: Config["agents"],           // 1051
  name: string,                       // Config.agent 951, or one -a value
  opts: { resume?: boolean; fork?: { session: string } },
): AgentLaunch                        // S3 shape; kind = entry.type 1119 ?? profile of the command's stem

preapprove(io, { kind, repo, worktree, workingDir: Config.location-relative dir, env: AgentLaunch.env })
forgetTrust(io, { worktree, env })
```

### Unit 41 receives

```ts
runHooks(io, {
  hooks: Config["hooks"]["post_create" | "pre_merge" | "pre_remove"],   // 939 / 943 / 947
  shell: Config["hooks"]["shell"],                                      // 935
  vars: HookVars,                                                       // S12
  cwd: string,                                                          // post_create: working dir; others: worktree
})
syncFiles(io, { from: Config.location?.dir ?? repoRoot, to: workingDir, ...Config.files })   // 976
sendFiles(local, hostIo, { from, to, seedDir, ...Config.remote_files })                     // 980
```

### Unit 42 receives

```ts
startSession(driver, io, {
  host, name: layout.windowPrefix + (targetName ?? handle),   // 918
  cwd: workingDir, worktree,
  launch: AgentLaunch | null,         // from unit 10
  brief: string | null,               // a placed file
  layout: SessionLayout,              // 922, 926, 930, 1023, 1027, 1037, 918, 1046
  runCommands: boolean,               // -C
  env, focus,
})
```
`session.mjs` resolves each `PaneSpec.command` (`<agent>`, `<agent:name>`, an agent command, other shell text) into a driver `Pane` with `run` or `argv` and `agent` (S1, W2), and applies S9's injection rule.

### Units 11, 12, 13, 14 and 38 receive

They receive no config directly. Drivers get only `OpenOpts` (S1 shape):

```ts
type OpenOpts = {
  name: string;                                 // windowPrefix 918 + name
  cwd: string;
  env?: Record<string, string>;
  windows: Array<{ name?: string;               // WindowConfig.name 889
                   panes: Pane[] }>;            // one window unless mode "session" with `windows` 930
  mode: "window" | "session";                   // 1023
  after?: "current" | "last";                   // window_placement 1037: after_current -> "current", rightmost -> "last"
  group?: { label: string };                    // session_grouping 1027 = source_tab; label per L6
  focus: boolean;
};
type Pane = { run?: string; argv?: string[]; agent?: boolean; name?: string; focus?: boolean; zoom?: boolean;
              split?: "horizontal" | "vertical"; size?: number; percentage?: number; target?: number };   // 1198-1242
```
Unit 11 (`selectDriver`) reads no config key. The `--mux` value and the hosts table (`Config.hosts`, new) are its only config inputs; Workrex's `placement` (1074) picks a default remote, not a multiplexer.
