# Lane tool plan

The lane tool replaces Workrex. It is a command, `lane`, that creates a git worktree for a branch, starts an agent in it on this machine or another one, and lets a coordinator send to it, wait on it, read it, and remove it. It ships inside the pstack plugin and works through Rex, tuios, or herdr.

This document is the plan of record. A unit that needs to change it does so in its own pull request and says why.

Terms in bold below are defined in [CONTEXT.md](../../CONTEXT.md): **Lane**, **Host**, **Lane driver**, **Coordinator**, **Brief**.

## Why

Workrex is a separate Rust binary with its own releases. Every change needs a release, a tag, and an update on each machine. About 38% of its code is a sidebar, a dashboard, and a container sandbox that go unused. It works only on Rex, and it has no Windows build. A prototype showed that the lane lifecycle needs only the multiplexer's own command line and git.

## Decisions

| # | Topic | Decision |
|---|---|---|
| 1 | Multiplexers | One driver contract. Rex, tuios, and herdr drivers all ship in v1. A tmux driver hosts lanes on the local machine only and refuses a lane on another host. See [decision 0001](../decisions/0001-one-lane-contract-three-drivers.md). |
| 2 | Packaging | A walled-off component inside the pstack plugin. It edits no upstream-owned file. See [decision 0003](../decisions/0003-lane-ships-inside-the-plugin.md). |
| 3 | Command | A new command, `lane`, with Workrex's commands, flags, and exit codes. People type it by hand and agents call it. No `workrex` shim. |
| 4 | Code transport | Code reaches another host through GitHub only. For a lane on another host, a base that is not on the remote is refused. A lane on the local machine needs no remote. See [decision 0002](../decisions/0002-github-is-the-only-code-path.md). |
| 5 | Delivery | One issue per unit, run in parallel wherever the dependency table allows. Each pull request gets an independent review. No merge waits on the owner. The overseer checks the scaffold and both gates on real machines. |
| 6 | Servers | tuios and herdr servers are installed on every **Host**, at one release each. |
| 7 | Driver choice | A lane opens in the multiplexer the **Coordinator** sits in. `--mux` overrides. If that multiplexer has no server on the target host, the command refuses and lists the ones that do. |
| 8 | Windows | Native Windows is a v1 host, tested through all three drivers. A driver that cannot work there is reported with the reason, never skipped quietly. |
| 9 | Lane skills | The `tackle`, `coordinator`, and `remote-lanes` skills move into this repo. They name no machine and no account. The `lane` skill replaces the `workrex` skill. Copies of these skills outside the repo are removed at the switch. |
| 10 | Scope | 22 commands carry over. pstack's own setup and update cover 5. The sidebar, dashboard, and sandbox are not rebuilt. |
| 11 | Install | A launcher on `PATH` runs the copy inside the newest pstack install on the machine. The tool has no release of its own. |
| 12 | Old config | `lane migrate` runs once per machine. It converts the user config and each project's `.workrex.yaml`, renames the `WORKREX_*` variables that hooks use, and adopts the local worktrees that Workrex made. It refuses a lane that is mid-run and lists it instead. |
| 13 | Bar for the switch | A parity run against Workrex on every host, then one real overnight run through the new tool. The owner gets one message with the evidence. |
| 14 | Stale worktrees | `lane worktrees` lists them across hosts and removes nothing. `lane worktrees --prune` removes merged-and-clean ones without confirmation. Adding `--lanes` limits that to worktrees with a Lane record. |
| 15 | Clean-up trigger | The lane skills end every run with `lane worktrees --prune --lanes`. No background job is installed. |

## Commands

Carried over, with the same flags and exit codes:

- Worktrees: `add`, `remove` (`rm`), `rename`, `merge`, `rebase`, `open`, `close`, `resurrect`, `list` (`ls`), `path`, `sync-files`
- Agents: `status`, `send`, `capture`, `wait`, `run`, `reap-agents`, `shell`
- Setup: `init`, `config`, `remote`, `completions`

New: `worktrees` and `migrate`. `lane worktrees` is the cross-host report. `--prune` runs the clean-up pass, `--lanes` limits it to worktrees with a Lane record, `--keep <handle or path>` marks a worktree that the pass must leave, and `--no-keep` removes the mark.

Not carried over: `dashboard`, `sidebar`, `sandbox`. Covered by pstack: `setup`, `update`, `docs`, `changelog`, `claude`.

Workrex's top-level help does not list `shell`, but it is a command people run, so it carries over. Every other command Workrex accepts is hidden and internal.

`docs/lanes/parity/` is the source of truth for each flag, each exit code, each output format, and each behavior that no flag shows. It holds one file per command and one per library, each written from the Workrex source by the unit that builds that code. Where this plan and those files disagree, the files win.

Exit codes that callers depend on today:

| Command | Code | Meaning |
|---|---|---|
| `wait` | 0 | each lane, or with `--any` one lane, reached the target status or had its worktree removed |
| `wait` | 1 | timeout, an unknown or ambiguous name, or an invalid `--status` |
| `wait` | 3 | the agent exited |
| `wait` | 4 | the agent stalled |
| `send` | 3 | the agent is waiting on a prompt |
| `send` | 4 | the target is ambiguous |
| `send` | 5 | no agent found |
| `send` | 6 | the send stalled |
| `send` | 7 | the agent is gone |
| `send` | 8 | the agent's status is unknown |
| `send` | 124 | timeout |

A lane's status is one of `working`, `waiting`, `done`, or `stalled`, or it has no status. No status is not an error: `status` prints `-` for it.

## Deliberate differences from Workrex

- `send` delivers input from a file, from standard input, or with more than one line as a file under `.lane/`, and types one sentence that names it. Workrex pastes the text, with a pause before Enter when it has a newline (`send_prompt_to_agent` in `src/multiplexer/mod.rs`). A brief travels as a file, because native Windows is a host.
- An agent's first prompt is one sentence that names the brief file, placed under `.lane/` with a name of its own. Workrex passes the file's text on the command line through the shell (`-- "$(cat P)"` for claude, in `src/multiplexer/agent.rs`), from `.workrex/PROMPT-<branch>.md`. A brief travels as a file, because native Windows is a host.
- On a Windows host, `lane` builds no shell text. The agent starts from `AgentLaunch.argv` with its `env`, a pane command from the config runs through `io.shellArgv`, and each such pane closes when its program exits. A hook with no `hook_shell` runs through `io.shellArgv`, not `bash -c`. Workrex types each pane's command into a shell that stays (`setup_panes` in `src/multiplexer/mod.rs`) and has no Windows build. Native Windows is a host.
- On a Windows host, `lane rename` refuses with exit code `1` before changing anything when the lane's session or any of its extra windows is alive. It tells the caller to run `lane close <name>` (preserving a `project:` qualifier when given) for the primary session, and to close each open extra window by running `lane close` inside it, then rename again. Windows locks a directory that is a live process's working directory, so `git worktree move` cannot move it while a pane stays open. With no live session or extra windows, rename on Windows works as on macOS and Linux. Workrex has no Windows build.
- Work on another host comes home through GitHub. `merge`, `remote pull`, and `remove -k` of a lane on another host push its branch from the host and fetch it here, so they refuse a worktree with modified or untracked files, and `rebase` of such a lane rebases onto the base as GitHub has it. Workrex copies the tree, the index, and uncommitted files over ssh (`export` and `hydrate` in `src/remote/homecoming.rs`, `keep_branch_locally` in `src/remote/lifecycle.rs`), and pushes the controller's base to the host for `rebase`. Code reaches another host only through GitHub (decision 0002).
- `reap-agents` exits only an agent that runs in a lane on this machine. Workrex exits an agent in any pane of the local multiplexer, whether or not the pane sits in a worktree (`src/command/reap_agents.rs`). A driver addresses the sessions `lane` opened and lists no others, because one contract serves every multiplexer (decision 0001).
- On another host, `lane` runs no node program on the host, so it names the session `wr-<name>` as it does for a local lane (plan, `sessionName`), where Workrex uses its node's execution label and puts the name on the window.

## Data shapes

Units implement against these shapes. They are written as TypeScript for precision; the code is JavaScript with JSDoc types, like the rest of `skills/*/scripts`.

```ts
/** One lane. Stored as lane.json in the worktree's own git directory, so it is never tracked and is deleted with the worktree. */
type Lane = {
  handle: string;          // the name callers pass; unique per project across every host
  project: string;         // "owner/name" from the origin URL; the repository directory's name when there is no origin
  host: string;            // a key of the hosts table, or "local"
  mux: "rex" | "tuios" | "herdr" | "tmux";
  worktree: string;        // absolute path on the host, forward slashes on every OS
  branch: string;
  base: string;            // the ref `add` started from: `--base`, else the current branch; a pull request's target for `--pr`. See the base rule below
  agent: string | null;    // agent profile name
  session: string | null;  // the driver's opaque reference to the agent's pane; null when closed or headless
  launch: { at: string; prompted: boolean } | null;   // the agent's start, on the controller's clock; written with `session`. See the launch rule below
  epoch: string | null;    // `driver.epoch` of the lane's host when `session` was written; written with `session`
  extraWindows: string[];  // session references of the windows `open --new` added beside the agent's; `session` stays the agent's pane
  mode: "window" | "session";     // how the lane was opened; `open` and `resurrect` reuse it unless `--mode` overrides
  target: string | null;          // the window or session name given with `--target-name`; null means the handle
  parentSession: string | null;   // in window mode, the session the window was opened in (`--parent-session`, or where it landed)
  headless: boolean;       // made with `add --headless`: no managed session. `close` refuses it; `open` gives it a session and sets this false
  homecoming: { stage: "hydrating" | "conflicted" | "merged" | "pulled"; head: string; local: string; createdBranch: boolean; createdOnOrigin: boolean } | null;
                           // on a lane on another host while `merge` or `remote pull` brings it home: the stage reached, the commit brought, the local copy's path, whether the local branch and the branch on GitHub were new. See the homecoming rule below
  createdAt: string;       // ISO 8601
};

/** A worktree a command acts on, with or without a Lane record. `findTarget` returns it. */
type Target = { lane: Lane | null; worktree: string; branch: string | null; host: string };   // `lane` is null for a worktree with no record, which is always on this machine

/** How `removeLane` takes a lane or a worktree down. Every caller but the clean-up pass runs its own checks first and passes `checked: true`. */
type RemoveOpts = {
  hooks: boolean;                  // run `pre_remove` hooks
  keepBranch: boolean;             // leave the branch. For a lane on another host, bring it home first; see the teardown rule
  checked: boolean;                // true: remove the tree as Workrex does and the branch with `git branch -D`. false, for the clean-up pass: `git worktree remove` without `--force`, and `git branch -d`
  squashMerged?: boolean;          // with `checked` false: the pull request is confirmed merged at the branch's head, so the branch goes with `-D`
  forget?: boolean;                // `remove --force`: a lane whose host cannot be reached loses its pointer, and its tree stays on the host
};

/** What `merge` or `remote pull` does with the local copy `comeHome` made: merge it, or make it the lane's new home. */
type Landing = (worktree: string) => Promise<"landed" | "conflicted">;

/** One entry of the hosts table in the user's config. Local only, never committed. */
type Host = {
  os: "macos" | "linux" | "windows";
  projects: string;        // directory that holds project clones on that host
  rex?: string;            // what Rex calls this host
  tuios?: string;          // what tuios calls it
  herdr?: string;          // what herdr calls it
};

/** The user config and the project config, merged and normalized by `loadConfig`: defaults applied, `<global>` spliced, enum spellings fixed, strings turned into objects. No consumer parses an alternative. Each key keeps its name in `src/config.rs`. */
type Config = {
  location: { file: string; dir: string; relDir: string } | null;   // the project file found, its directory, and that directory relative to the worktree root; null when there is none
  main_branch: string | null;
  base_branch: string | null;      // "auto" allowed
  worktree_dir: string | null;     // `~` and `{project}` expanded
  worktree_naming: "full" | "basename";
  worktree_prefix: string | null;
  layout: SessionLayout;           // `panes`, `layouts`, `windows`, `mode`, `window_placement`, `session_grouping`, `window_prefix`, `default_session`, `prompt_file_only`
  agent: string;                   // the selected agent: `-a`, else the project's, else the user's, else "claude"
  agents: Record<string, AgentEntry>;   // user config only
  hooks: Hooks;
  files: FileLists;
  remote_files: FileLists;
  merge_strategy: "merge" | "rebase" | "squash" | null;
  merge_keep: boolean;
  confirm_unmerged_removal: boolean;
  auto_name: { command: string | null; model: string | null; system_prompt: string | null; background: boolean } | null;   // `command` from the user config only
  nerdfont: boolean;
  status_icons: { working: string; waiting: string; done: string };
  placement: string | null;        // the default host for `add`: a key of `hosts`, or "local"
  hosts: Record<string, Host>;     // user config only
  cleanup: { min_age_secs: number };                          // `cleanup.min_age`; one day by default
  github: { author: string | null; reviewer: string | null };   // user config only
  parity: { repo: string | null };                            // user config only
};

/** One pane of the config's layout, as `config.mjs` normalizes it (`PaneConfig` in `src/config.rs`). */
type PaneSpec = {
  name: string | null;
  command: string | null;          // shell text, placeholders kept as written: "<agent>", "<agent:fast> --x"
  focus: boolean;                  // true when `zoom` is true
  zoom: boolean;                   // at most one pane
  split: "horizontal" | "vertical" | null;
  size: number | null;
  percentage: number | null;       // 1 to 100
  target: number | null;           // index of an earlier pane; null splits the pane made last
};

/** The session part of the config. `layouts` is already applied when `-l` was given, and the default panes when no pane is set. */
type SessionLayout = {
  windows: Array<{ name: string | null; panes: PaneSpec[] }>;   // `panes` is one window named null; `windows` is one entry each
  fromWindowsKey: boolean;         // the list came from `windows`, which needs mode "session"
  mode: "window" | "session";      // default "session"
  windowPlacement: "after_current" | "rightmost";
  sessionGrouping: "none" | "source_tab";
  windowPrefix: string;            // `{project}` expanded; its default depends on `nerdfont`
  defaultSession: string | null;   // where the client goes when the session it shows is closed
  promptFileOnly: boolean;
};

/** One entry of `agents` (`AgentEntry` in `src/config.rs`). */
type AgentEntry = {
  command: string;                 // `command`, else `type`, else the entry's key
  type: string | null;
  args: string[];
  env: Record<string, string | { from_env: string }>;
};

type Hooks = {
  shell: string[] | null;          // `hook_shell`; null runs a hook with ["bash", "-c"], see the hook rule below
  post_create: string[];
  pre_merge: string[];
  pre_remove: string[];            // defaults to a node_modules clean-up script when a lockfile is present
};

type FileLists = { copy: string[]; symlink: string[] };   // an absent list is []

/** The values a hook receives. `hooks.mjs` maps each field to `LANE_<NAME>`: `worktreePath` becomes `LANE_WORKTREE_PATH`. Paths are canonical. */
type HookVars =
  | { kind: "post_create"; handle: string; worktreePath: string; projectRoot: string; configDir: string }   // `configDir` is the working directory, not the config file's
  | { kind: "pre_merge"; handle: string; branchName: string; targetBranch: string; worktreePath: string; projectRoot: string }
  | { kind: "pre_remove"; handle: string; worktreePath: string; projectRoot: string };

type DriverState = "idle" | "working" | "blocked" | "done" | "error" | "unknown";

/** What a driver sees in one pane, at one read. Every time in it is ISO 8601, on the clock of the machine the multiplexer runs on, and compared at whole seconds. */
type AgentObservation = {
  state: DriverState;              // the rules below map it to a lane status
  changedAt: string | null;        // when `state` last changed; reading the same state again or typing into the pane does not move it. null when the agent in this pane has reported no state since the pane started
  activeAt: string | null;         // the agent's last sign of activity of any kind, such as a report or output; null when the driver cannot tell
  now: string;                     // that machine's clock at this read
  title?: string;                  // the pane title, when the multiplexer has one
  app?: string;                    // the pane's foreground program, when the multiplexer has it
};

/** The fence `send` leaves, in `sent.json` beside `lane.json`. Only `send` writes it. */
type SentTurn = {
  at: string;                      // ISO 8601 on the controller's clock: when the text was sent. The fence lapses for `wait` 120 s later
  state: DriverState | null;       // the state just before the send; null when there is no baseline
  changedAt: string | null;        // that state's `changedAt`, on the host's clock; null when there is no baseline
};

/** One pane, as a driver receives it. It has `run` or `argv`, never both, and neither for the host's default shell. `session.mjs` alone decides which; a driver implements both. The fields after `env` are the `PaneSpec` fields. */
type Pane = {
  run?: string;                    // shell text the driver types into the pane's interactive shell once it is ready; the shell stays when the program exits
  argv?: string[];                 // a program the pane runs directly; the pane closes when it exits
  env?: Record<string, string>;    // more environment for this pane's program; on a Windows host, the agent's `AgentLaunch.env`
  agent?: boolean;                 // true for a pane that runs an agent
  name?: string;
  focus?: boolean;                 // the last pane with `focus` or `zoom` gets the focus; with none, the first pane
  zoom?: boolean;                  // implies `focus`, applied after it
  split?: "horizontal" | "vertical";   // every pane but a window's first has one
  size?: number;
  percentage?: number;
  target?: number;                 // index of an earlier pane in the window; with none, the pane made last is split
};

/** One window of a session. */
type Window = { name?: string; panes: Pane[] };   // at least one pane

/** What `open` receives. A driver that cannot do a part of it does the nearest thing, and its file under docs/lanes/drivers/ says what. */
type OpenOpts = {
  name: string;                    // the window or session name: `layout.windowPrefix` and the target name or handle
  cwd: string;
  env?: Record<string, string>;
  windows: Window[];               // one entry in window mode; one or more in session mode
  mode: "window" | "session";      // a window in the caller's session, or a session of its own
  after?: "current" | "last";      // where a new window goes: `window_placement` after_current or rightmost
  group?: { project: string };     // `session_grouping: source_tab`: lanes started from one tab share a session, which the driver names from that tab's label, or `project` when the tab has the multiplexer's default label
  parentSession?: string | null;   // applies only with `mode: "window"`. A non-empty string names a session by its name. The driver opens the window in that session and creates the session first when none has that name. Absent or `null` keeps the configured default session, else the caller's session. A per-open value wins over the configured default. With `mode: "session"` and a non-empty `parentSession`, `open` rejects. Drivers pass it as one argument like `name`, never interpolated into a shell command string. The ref `open` returns lets the caller record the session the window landed in (`Lane.parentSession`).
  focus: boolean;                  // false leaves the caller's view where it is
};

/** How one agent CLI starts. `resolveAgent` returns it. `startSession` turns it into the agent's pane, and `send` reads how text reaches it. */
type AgentLaunch = {
  agent: string;                   // the selector name, as the Lane records it: a key of `agents`, or the command line `-a` gave
  kind: string | null;             // the agent CLI: "claude", "codex", and so on; the entry's `type`, else its command's executable name; null for a CLI Workrex does not know
  argv: string[];                  // the command line with no prompt
  env: Record<string, string>;     // the entry's `env`, with each `from_env` already read from the caller's environment
  prompt: string[] | null;         // arguments that carry a first prompt, with "{prompt}" where the text goes, inside one token where the CLI needs it ("--interactive={prompt}"); null when the CLI takes none at start
  input: "type" | "paste";         // how text reaches this CLI once it runs: typed, or as one bracketed paste
  bangDelay: boolean;              // the CLI needs a pause after a leading "!"
  nameCommand: string[] | null;    // the argument list that names a branch from a prompt on standard input, for `add --auto-name` when `auto_name.command` is unset; null when the CLI has none
};

/** What each multiplexer has to provide. `host` is the multiplexer's own name for the host, or null for this machine. */
interface LaneDriver {
  id: "rex" | "tuios" | "herdr" | "tmux";
  available(host: string | null): Promise<boolean>;
  /** Run to completion. Takes an argument list, never a shell string. */
  exec(host: string | null, argv: string[], opts: { cwd?: string; env?: Record<string, string>; timeoutMs?: number }): Promise<{ code: number; stdout: string; stderr: string }>;
  put(host: string | null, localPath: string, hostPath: string): Promise<void>;
  /** The session reference for a window or session the multiplexer has under this full name; null when it has none. */
  find(host: string | null, name: string): Promise<string | null>;
  /** An id that changes when the multiplexer's server on that host restarts (`server_boot_id` in `src/multiplexer/mod.rs`); null when the driver cannot tell. */
  epoch(host: string | null): Promise<string | null>;
  /** Opens the windows and their panes. Returns the reference of the first pane with `agent: true`, else of the first window's first pane. */
  open(host: string | null, opts: OpenOpts): Promise<string>;
  /** With `paste`, sends `text` as one bracketed paste; otherwise types it. `submit` presses Enter after it. */
  send(session: string, text: string, opts: { submit: boolean; paste: boolean }): Promise<void>;
  /** Key names are tmux's: "Enter", "Escape", "C-c", "C-d", "BSpace", "Up", and so on. Each driver translates them. */
  keys(session: string, keys: string[]): Promise<void>;
  /** The pane's text as the multiplexer gives it. The caller strips escape codes and trailing blank lines. */
  capture(session: string, opts: { lines?: number }): Promise<string>;
  /** null when no agent runs in the pane: the pane is gone, or its program exited and the pane's shell has the foreground. Throws when the host cannot be reached, never null. The driver's doc says how closely it knows each time. */
  status(session: string): Promise<AgentObservation | null>;
  /** Optional. A driver without `statusMany` is complete. Callers use `statusMany` when present and otherwise call `status` once for each session. The result is a `Map`, not a record. Its keys are the given sessions, each once, in any order. An empty list returns an empty `Map` and makes no request. Each value has the same meaning as `status(session)` for that session, `null` included. `statusMany` queries only the given sessions and must not list or walk every session on the server. If the one request fails, `statusMany` rejects as `status` would. It does not fall back to single calls, because the caller decides. */
  statusMany?(sessions: string[]): Promise<Map<string, AgentObservation | null>>;
  /** Calls onChange with each new observation, and with null once the agent is gone. A driver with an event stream subscribes; one without polls. */
  watch(session: string, onChange: (seen: AgentObservation | null) => void, signal: AbortSignal): Promise<void>;
  /** Whether the session exists. It says nothing about the agent in it, or about why it is gone: `epoch` tells a restart. */
  alive(session: string): Promise<boolean>;
  /** Whether this multiplexer reports state for that agent CLI, an `AgentLaunch.kind`. A caller treats a null kind as false. The driver's doc lists the CLIs. */
  reportsState(kind: string): boolean;
  rename(session: string, name: string): Promise<void>;
  focus(session: string): Promise<void>;                        // brings the session to the front
  /** Closes what `open` made, with every pane in it. Given a reference from `split`, closes that one pane. */
  close(session: string): Promise<void>;
  /** True when the caller runs inside that session, in any of its panes. */
  isCurrent(session: string): Promise<boolean>;
  /** Opens one more pane beside the pane that `session` names and returns the new pane's reference. Every method that takes a session takes it too. */
  split(session: string, pane: Pane & { cwd: string }): Promise<string>;
  /** The session reference for a window or pane the multiplexer already has, from the multiplexer's own id for it; null when there is none. */
  adopt(host: string | null, nativeId: string): Promise<string | null>;
}

/** Where a lane is. One small file per lane, on the machine that created it, under `pointers/` in the state directory. */
type Pointer = { handle: string; project: string; host: string; mux: Lane["mux"]; worktree: string; forgotten?: true };   // `forgotten`: `remove --force` gave up on a host it could not reach; see the teardown rule

/** One machine, already bound: the only way a library runs a command or touches a file. Library functions take this first. */
type Io = {
  os: "macos" | "linux" | "windows";
  exec(argv: string[], opts?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number }): Promise<{ code: number; stdout: string; stderr: string }>;
  put(localPath: string, hostPath: string): Promise<void>;      // replaces the file in one step
  read(hostPath: string): Promise<string | null>;               // null when there is no such file
  shellArgv(text: string): string[];                            // the argument list that runs user-written shell text in this machine's shell
};

/** What a command receives. It takes nothing from globals, so a test passes its own. */
type Context = {
  cwd: string; env: Record<string, string>; home: string;
  dirs: { config: string; state: string };                      // the lane config and state directories
  stdout: { write(text: string): void }; stderr: { write(text: string): void };
  now(): Date;
  config(opts?: { projectFile?: string; agent?: string; layout?: string }): Promise<Config>;   // `loadConfig` with `dirs.config` and `cwd`, and these options
  driverFor(mux: Lane["mux"]): Promise<LaneDriver>;
  local: Io;                                                    // this machine, with no multiplexer
  ioFor(host: string, mux: Lane["mux"]): Promise<Io>;           // `local` for "local"; else the driver's exec and put, bound to the host
  hostName(host: string, mux: Lane["mux"]): Promise<string | null>;   // what that multiplexer calls the host; null for this machine
  self: string[];                                               // the argument list that runs this same `lane`, for a pane or a detached child
};

/** How a library or a command refuses. `kind` says why. */
type ErrorKind = "error" | "waiting" | "ambiguous" | "notFound" | "stalled" | "gone" | "unknownStatus" | "timeout";
class LaneError extends Error { kind: ErrorKind; constructor(kind: ErrorKind, message: string) }

/** The exit code for each kind, from Workrex (`src/agent_error.rs`), and 70 for a command that is not built yet. */
const EXIT = { error: 1, waiting: 3, ambiguous: 4, notFound: 5, stalled: 6, gone: 7, unknownStatus: 8, notImplemented: 70, timeout: 124 };

/** The stable name printed for each agent kind, from Workrex (`name` in `src/agent_error.rs`). Scripts match on it. */
const NAME = { waiting: "agent_waiting", ambiguous: "ambiguous_target", notFound: "agent_not_found", stalled: "send_stalled", gone: "agent_gone", unknownStatus: "agent_status_unknown", timeout: "timeout" };

/** One file under commands/ exports one of these as `command`. */
type Command = {
  name: string; aliases: string[]; summary: string;
  hidden?: boolean;                // dispatched, but left out of help, completions, the inventory, and the command count
  flags: Array<{ long: string; short?: string; value?: string; repeat?: boolean; summary: string }>;
  positionals: Array<{ name: string; required?: boolean; variadic?: boolean }>;
  subcommands?: Command[];         // `config` and `remote` have them; cli.mjs dispatches on the first positional
  run(context: Context, args: Record<string, unknown>): Promise<number>;   // the exit code
};

/** One file under tools/lane-parity/cases/ exports an array of these as `cases`. */
type ParityCase = {
  name: string;
  command: string;                 // the carried-over command this case covers
  setup: string[][];               // steps the harness performs first, in a fresh temp repository, never a program or a git argument list:
                                   // ["{tool}", ...a carried command], ["write", relative path, content], ["commit", message], ["branch", name], ["checkout", name]
  argv: string[];                  // arguments after the tool name; "{host}" becomes the host under test
                                   // in both, "{prefix}" becomes the run's prefix; every handle and branch a case creates starts with it
                                   // in both, "{stub}" becomes the harness's test program, the only program a case can name
  compare: Array<"exit" | "stdout" | "json" | "worktrees" | "branches" | "files" | "session">;
  expectedDifference?: string;     // the reason, for a Workrex bug that lane does not copy
};
```

Rules that follow from the shapes:

- git on another host runs through `driver.exec`. The tool opens no ssh connection of its own.
- A library refuses by throwing a `LaneError`. It never prints and never exits. `cli.mjs` catches the error, prints `Error: <NAME[kind]>: <message>` to standard error for a kind in `NAME`, and `Error: <message>` for any other, and returns `EXIT[kind]`, as Workrex does (`src/main.rs`). A command whose codes differ, as `wait`'s do in the table above, catches the error and returns its own: `wait` returns 1 for every `LaneError` that `findLane` throws, so `ambiguous` never reads as 4, its code for a stall (`resolve_worktree_path` in `src/command/wait.rs`). Anything else thrown is a bug: `cli.mjs` prints `Error: <message>` and returns 1. `LaneError`, `EXIT`, and `NAME` live in `errors.mjs`, which unit 1 writes whole. A library never writes an exit code.
- A host has `git`, `gh`, and `node` on the path that `exec` sees. Each probe checks that on every host and records what it finds.
- A driver method that takes a host takes the multiplexer's own name for it. `context.hostName(lane.host, lane.mux)` is the one place that looks it up.
- A library runs a command, reads a file, and writes a file through an `Io`, on this machine and on any other. `context.mjs` implements `Io` once. A command gets one from the context: `context.local` for this machine, and `context.ioFor(lane.host, lane.mux)` for a lane.
- No command builds a shell string. Windows paths and PowerShell make that unsafe. There are two exceptions. Text the user wrote as shell, a hook or a pane's command in the config, runs whole, and values reach it as environment variables. On macOS and Linux, the agent's launch line is shell text that one function in `session.mjs` builds from an `AgentLaunch`, as `AgentCommand::shell_string` in `src/multiplexer/agent.rs` does.
- `session.mjs` alone decides the form each `Pane` takes, and a driver implements both forms. On macOS and Linux, a pane command from the config and the agent's launch line go in `Pane.run`, as Workrex's `setup_panes` in `src/multiplexer/mod.rs` does. The driver opens the pane on the host user's `$SHELL`, else `/bin/bash`, waits until that shell is ready, and types the text in, so the shell stays when the program exits. Where that shell is not POSIX, the driver types the text wrapped in `sh -c '...'` (`wrap_for_non_posix_shell` in `src/multiplexer/util.rs`). On a Windows host, `lane` builds no shell text: the agent's pane gets `argv` from its `AgentLaunch`, with `env` in `Pane.env`, and a pane command from the config gets `argv: io.shellArgv(text)`. Such a pane closes when its program exits.
- With `runCommands` false (`-C`), no pane runs a command, the agent included.
- `config.mjs` applies the defaults, the default panes among them. `session.mjs` alone decides which pane runs the lane's agent, by Workrex's rule (`resolve_pane_configuration` in `src/workflow/setup.rs`), gives `<agent>` the lane's `AgentLaunch`, resolves each `<agent:name>` placeholder and each command that names an agent CLI with `resolveAgent`, and marks each agent pane `agent: true`. Unit 42's parity file records the rule.
- `loadConfig` checks each key's shape. `session.mjs` checks the layout against the resolved mode, because whether `panes` and `windows` may be used depends on it, with Workrex's messages (`validate_panes_config` and `validate_windows_config` in `src/config.rs`).
- A lane's mode is `--mode`, else `Lane.mode` for a lane that exists, else `layout.mode`, as in `src/workflow/open.rs`. The caller sets `layout.mode` to it before it calls `startSession`. `add`, `open`, `resurrect`, and `remote pull` write `mode`, `target`, and `parentSession` into the Lane record, and `open` and `resurrect` read them to reopen the lane the way it was opened. Unit 18's parity file records what `open` does when the mode changes. These four commands also write `epoch`, read with `driver.epoch` just before `startSession`, beside the `session` it returns.
- `add --headless` writes a Lane with `headless: true` and `session: null`, and opens nothing (`attachment=headless` in `src/workflow/create.rs`). `close` refuses a headless lane with Workrex's message (`src/command/close.rs`). `open` gives it a session and writes `headless: false`, as `src/workflow/open.rs` sets `attachment=multiplexer`.
- `open --new` adds a window named after the lane with a `-N` suffix (`src/workflow/open.rs`). `open` appends its reference to `Lane.extraWindows`; `session` stays the agent's pane, and `launch` stays that pane's. A teardown closes every window in `extraWindows` too, as `find_matching_window_targets` in `src/workflow/cleanup.rs` finds them. `close <name>` closes the agent's window only, and `close` with no name closes the window the caller sits in, which can be one of `extraWindows` (`src/command/close.rs`); `rename` renames each; `list` counts the lane open while any of them is; `resurrect` reopens the agent's window only. Session mode refuses `--new`, as Workrex does.
- A brief reaches a host as a file. `placeBrief` in `session.mjs` is the one way: it puts the text in a file under `.lane/` in the lane's working directory through `io.put`, adds `.lane/` to the main repository's `info/exclude`, and returns one fixed sentence that names the file. The working directory is the directory of the project config inside the worktree, else the worktree root (`write_prompt_file` in `src/workflow/setup.rs`). A brief's text is never a command-line argument. `startSession` puts the sentence where `AgentLaunch.prompt` says, or, when `prompt` is null, sends it once `driver.status` stops returning null. `send` uses `placeBrief` for input from a file, from standard input, or with more than one line.
- `loadBrief` reads a brief from `-p`, `-P`, or the editor. Standard input is never a brief: `add` reads it as `--foreach` rows, and `send` reads its own input. `add` renders the brief once for each lane with `renderBrief` and that lane's values, as `render_prompt_body` in `src/command/add.rs` does, and passes the result to `startSession`.
- A folder-trust failure never stops a lane. `preapprove` returns it as a warning, and the command prints it to standard error. `forgetTrust` clears the worktree from every store keyed by worktree, whatever agent the lane ran (`forget_local` in `src/agent_trust.rs`).
- Lane state lives with the lane: the Lane record is the truth. The machine that creates a lane also keeps a Pointer to it, under the state directory, `context.dirs.state`. A pointer is an index. Nothing locks it, and it is dropped when its worktree is gone. A pointer names a lane when its project, handle, and host are the lane's. A forgotten pointer and a live one of the same project and handle on another host can exist side by side, and `writePointer`, `removePointer`, and `forgetPointer` act only on the pointer that names the lane they are given. Under the state directory, `pointers/` belongs to `lanes.mjs`, and `runs/` belongs to the `run` command, which keeps one directory per run there. Nothing else is kept there.
- `findLane(context, name)` in `lanes.mjs` is the one way a command turns a name into a Lane. A name is a handle, a branch, `project:handle`, or a session reference. A handle match wins over a branch match (`find_worktree_in` in `src/git/worktree.rs`, `find_here` in `src/remote/cache.rs`). In `project:handle`, the project is `owner/name` or the repository directory's name (`src/workflow/agent_resolve.rs`). No name means the lane whose worktree holds `context.cwd`. It looks at the current project's lanes on this machine, then at the current project's pointers, then at other projects' pointers. It reads a record through `context.ioFor(pointer.host, pointer.mux)`. No match is a `LaneError` of kind `notFound`, and more than one is `ambiguous`.
- `findTarget(context, name)` in `lanes.mjs` resolves a name the same way, and also matches a worktree of the current project on this machine that has no Lane record, as Workrex finds any git worktree (`find_worktree_in`, and `resolve_name` in `src/command/mod.rs` for no name). `remove`, `path`, `open`, `merge`, `rebase`, and `rename` take a `Target`, so they accept a worktree with no record, as Workrex does. `open` and `rename` write a record for it. Every other command takes a Lane through `findLane`.
- `allLanes(context, { project })` in `lanes.mjs` is the one way a command lists lanes on every host: the lanes on this machine and every pointer, each read through its own `Io`. It reports a host it cannot reach and never treats that host's lanes as gone. `list`, `status`, `wait`, `reap-agents`, and `resurrect` use it.
- `findLane`, `findTarget`, and `assertFree` skip a record whose `homecoming.stage` is `pulled`: its handle and branch belong to the local lane `remote pull` made (`find_here` in `src/remote/cache.rs`). `allLanes` skips it too unless the caller passes `pulled: true`. Only `list` does, to show the record as "pulled, cleanup pending" (`src/command/list.rs`).
- A lane is managed from the machine that created it. A record is this machine's own when it is on this machine's disk with `host: "local"`, or on another host's disk with that host's name. Any other record is foreign: another machine wrote it, and its session reference means nothing here. `listLanes` marks it. `findLane` and `allLanes` leave a foreign lane out. `lane worktrees` lists it as managed elsewhere, writes no pointer for it, and its clean-up pass leaves it to the machine that manages it.
- `closeSession(context, lane, { which })` in `teardown.mjs` is the one way a window of a lane closes. `which` is `agent` for `close <name>`, `current` for `close` with no name, and `all` for a teardown. Closing the agent's window writes `session: null`, `launch: null`, and `epoch: null` into the Lane record and leaves `extraWindows`. Closing one of `extraWindows` removes that entry only. `all` clears all four. `close` refuses a lane on another host with Workrex's message (`close` in `src/remote/lifecycle.rs`); a teardown of one still closes its session.
- `resurrect` restores only what a server restart lost, in the current project only, as Workrex does (`src/workflow/resurrect.rs`, and `server_lifecycle_changed` in `src/state/store.rs`). It takes the current project's lanes from `allLanes` with `{ project }`, and reopens a lane only when its record still names a session, `driver.alive` reports that session dead, and `lane.epoch` is set and `driver.epoch` now returns null or another id. A session that ended under the same server was closed by hand and stays closed. It skips the main worktree, reopens each lane with `agentOpts: { resume: true }`, so the agent continues its conversation, runs no hooks and copies no files, and never takes the focus (`src/command/resurrect.rs`).
- `startSession` returns `{ session, launch }`, and `add`, `open`, `resurrect`, and `remote pull` write both into the Lane record. `launch.at` is the controller's time just before the agent's command starts, and `prompted` is true when the agent starts with a brief. `launch` is null for a lane with no agent, and for an agent whose state the driver does not report (`driver.reportsState` of its `kind`). Workrex records a launch only for an agent whose status hooks are installed, so that it never reads as stalled forever (`src/multiplexer/mod.rs`).
- `reap-agents` covers this machine's lanes only, as Workrex reaps only the local multiplexer's agents. It picks them by the age of their last activity, whatever their status, and exits each agent with `driver.keys`, leaving its session, so the record keeps it (`src/command/reap_agents.rs`). Unit 24's parity file records the details.
- `add` writes the pointer. Taking a lane down removes it, through `context.local`, whatever host the lane is on. `lane worktrees` writes one for each lane it finds that has none.
- A lane records one agent: its session reference points at the first pane with `agent: true`, and `Lane.agent` and `Lane.launch` are that pane's. A layout can run more agents in other panes; they run, but `send`, `wait`, and `status` address only the recorded one. `add` with several agents, a count, or `--foreach` makes one lane for each.
- `send` reads `driver.status` just before it sends and records a `SentTurn`: the controller's time, and the state and `changedAt` it read. It does so even without `--wait`. It writes the fence with `writeSent` to `sent.json` beside `lane.json`, never into the Lane record, so a `close`, `rename`, or `resurrect` that runs at the same time is never undone. Only `send` writes it, and `wait` reads it with `readSent`. `waitFor` admits an observation in three cases. The baseline's `changedAt` is null and the state maps to a status. The baseline state is `working` and `changedAt` is at or after the baseline's. Or `changedAt` is after the baseline's. It compares `changedAt` only with the baseline's `changedAt`, which comes from the same driver and so from the same clock. The fence lapses for `wait` 120 s after `at`, by the controller's clock. `send --wait` never lapses it. This is `TurnFence::admits` and `lapsed` in `src/state/sent.rs`. So a `wait` right after a `send` does not return the last turn's `done`, though a send to a working agent admits the `done` of the turn already running, as in Workrex.
- Times in an `AgentObservation` are on the clock of the machine the multiplexer runs on. `send` compares `changedAt` with that observation's `now`, never with the controller's clock, and keeps Workrex's same-second rule (`same_second` in `src/state/sent.rs`, and its caller in `src/command/send.rs`). The controller's clock is used only for `SentTurn.at`, `Lane.launch.at`, and the deadlines `lane` sets itself.
- `driver.status` returns null when no agent runs in the pane, because the pane is gone, or because its program exited and the pane's shell has the foreground. It throws when the host cannot be reached. A caller never reads a throw as gone: `wait` keeps waiting, and `status` reports the host as unreachable. `alive` is about the session only, for `resurrect`.
- A lane with no running agent (`session` null, or `driver.status` null) is `notFound` (exit 5) for `send`, `capture`, and `run` (`only_agent` in `src/workflow/agent_resolve.rs`). `gone` (exit 7) is only for `send --wait`, when the agent disappears after the send. `wait` never refuses such a lane: it waits for an agent to appear, exits 3 only for an agent it saw during this wait, and counts a lane whose worktree is gone as reached (`src/command/wait.rs`).
- `send` and `startSession` deliver text the way the agent's CLI needs (`send_prompt_to_agent` in `src/multiplexer/mod.rs`). `send` gets the lane's `AgentLaunch` from `resolveAgent`, and `startSession` is given it. Both pass `paste` to `driver.send` when its `input` is `paste`. When `bangDelay` is true and the text starts with `!`, they send `!` alone, wait 50 ms, then send the rest. A driver adds no delivery rule of its own.
- A handle and a branch are unique per project across hosts. `add` and `rename` call `assertFree` from `lanes.mjs` before they create anything. `rename` passes `branch` only with `-b`, because only then does the branch change (`src/workflow/rename.rs`).
- `Lane.base` is the ref `add` started from: `--base`, else the current branch, and a pull request's target for `--pr` (`comparison_base` in `src/workflow/create.rs`). Workrex keeps it on the branch, in `branch.<branch>.workrex-base`, so it survives a rename. `remove`, `merge`, and `rebase` measure unmerged work against it when it names a local branch that exists, and against the default branch otherwise (`src/command/remove.rs`, `src/command/rebase.rs`, `src/workflow/merge.rs`).
- On another host, a project's clone is at `clonePath(host, project)`: `<Host.projects>/<name>` for the project `owner/name`. `cloneIfMissing` refuses a directory there that holds another repository. `add` and `lane worktrees` both call `clonePath`; neither builds the path.
- `rename`, `path`, and `run` refuse a lane on another host, as Workrex does (`reject_remote` in `src/cli.rs`). Each calls `requireLocal` from `lanes.mjs`, so Workrex's two messages for it are written once.
- Work on another host comes home through GitHub. `bringHome` in `git.mjs` pushes the lane's branch from its host and fetches it here. It refuses a worktree with modified or untracked files and lists them. It then points the local branch at the commit it brought: it creates the branch, or fast-forwards it, and refuses a local branch that has diverged or that a worktree has checked out (`hydrate` in `src/remote/homecoming.rs`, `keep_branch_locally` in `src/remote/lifecycle.rs`). `comeHome` and `removeLane` call it. `rebase` of such a lane rebases onto the base as GitHub has it.
- `comeHome` in `homecoming.mjs` is the one way `merge` of a lane on another host and `remote pull` bring it home, as `merge` and `pull` in `src/remote/homecoming.rs` do. It writes `homecoming` into the lane's record on its host before each step and resumes from it, so a run that stops on a conflict or a lost connection finishes on the next run and never lands twice. `hydrating`: `hydrateLane` makes a local copy at the handle's usual path, with `bringHome`, `files`, and `post_create`. `conflicted`: the caller's `Landing` stopped on a conflict, and the copy stays for the user to resolve; the next `merge` resumes in it. `merged` or `pulled`: the work is home, and only the lane on its host is left to remove. Once landed, it deletes from GitHub a branch that `bringHome` created there, with `dropRemoteBranch`. The caller then removes the lane on its host with `removeLane`. `remove` refuses while the stage is `hydrating` or `conflicted` unless `--force`, `rebase` refuses while any stage is set, `merge` refuses a `pulled` lane, and `remote pull` refuses a `merged` lane and a `conflicted` one whose copy still exists, which `merge` finishes, each with Workrex's message (`pull` in `src/remote/homecoming.rs`).
- `remote pull` writes the local Lane before it marks the record on the host `pulled`.
- One routine takes a lane down: `removeLane(context, target, opts)` in `teardown.mjs`. Every command that removes a lane or a worktree calls it. It works in Workrex's order (`cleanup_impl` and `perform_destructive_cleanup` in `src/workflow/cleanup.rs`): the session and each of `extraWindows`, then `pre_remove` hooks, so a hook's child cannot keep a window alive, then the folder-trust mark, the tree, the branch, and the pointer. The brief files under `.lane/` go with the tree, so there is no step for them, where Workrex deletes its prompt files after the hooks. With `checked: true` it removes the tree the way Workrex does: it deletes the worktree's `locked` file, renames the tree aside, runs `git worktree prune`, and deletes the renamed tree, so a tree that a shell or a hook's child still holds, or that holds ignored build output, still goes. It never calls `git worktree remove` then. With `checked: false` it does what the clean-up pass needs.
- When `driver.isCurrent` is true for `lane.session` or for one of `extraWindows`, the caller sits in a window it is about to close. `removeLane` then closes the lane's other windows, runs the hooks, hands the rest to `_teardown`, a detached child, and closes the caller's own window last, as Workrex hands it to its deferred worker. That also covers Windows, which does not remove a directory a shell still sits in.
- For a lane on another host, `keepBranch` first brings the branch home with `bringHome`, which refuses a local branch that has diverged, and then deletes from GitHub a branch that `bringHome` created there. The host's clone is going away (`keep_branch_locally` in `src/remote/lifecycle.rs`). A lane on another host that cannot be reached is refused with Workrex's message, and nothing is removed. With `forget`, `removeLane` touches nothing on the host, marks the pointer `forgotten` with `forgetPointer`, and warns that the tree may remain on the host, where `lane remote gc` removes it (`RemovalBatch::remove` in `src/remote/lifecycle.rs`, which writes a tombstone for the same purpose). `findLane`, `findTarget`, `allLanes`, and `assertFree` skip a forgotten pointer, so the handle is free again, and a new lane of that handle on another host gets a pointer of its own. On the same host, `add` refuses while the old tree is still there, with a message that names `lane remote gc`, and removes nothing. `listPointers` returns every pointer, forgotten ones included, and only `lane remote gc` and `lane worktrees` call it. `lane worktrees` lists a forgotten pointer's lane as forgotten and writes no new pointer for it.
- `remote gc <host>` carries, with `--dry-run` and `--force`. It lists, with `listLanes`, the lanes in the clones under that host's projects directory that no pointer from `listPointers` names, or that a forgotten pointer names. It touches only a worktree that carries a Lane record of this machine's own. It leaves a worktree with no record, which someone made by hand, and a record that `listLanes` marks foreign, as Workrex's gc touches only its own workspaces. It deletes a forgotten pointer with `removePointer` once its tree is gone. It removes the rest through `removeLane` with `checked: false`, so git refuses a tree that holds work. `--force` passes `checked: true`, as Workrex's `--force` also removes a workspace whose work exists only on the host (`src/remote/node/gc.rs`). Workrex's other findings there are its own binaries and records on the host, which `lane` does not have.
- `merge` moves the view before it removes the lane: it brings `driver.find(null, sessionName(prefix, name))` to the front when that exists, as `navigate_to_target_and_close` in `src/workflow/cleanup.rs` does. `prefix` is the config's `layout.windowPrefix`. `name` is the main branch's name when the branch it merged into is checked out in the main worktree or nowhere, and otherwise the directory name of the worktree that has it checked out (`src/workflow/merge.rs`). `remove` moves the view to the main branch's window the same way (`src/workflow/remove.rs`). With none, the client goes where closing the session sends it.
- Three commands are hidden. `_exec` (unit 23) runs in the pane that `run` opens with `driver.split`: it runs the command and records its output and exit code under `runs/`. `_complete` (unit 27) is what the completion scripts call for handles and branches. `_teardown` (unit 43) is the detached child above. Each is a file under `commands/` whose `Command` has `hidden: true`, and each is started with `context.self`. `cli.mjs` dispatches a hidden command and leaves it out of help, completions, the inventory, and the command count. A unit adds no other hidden command without an issue.
- `add` and `open` bring the new window to the front unless the caller asks for the background. `resurrect` never does. `OpenOpts.focus` and `driver.focus` are the only ways the view moves.
- `lane` prints no progress spinner. Where Workrex's output differs between a terminal and a pipe, `lane`'s does too: `list` shows `status_icons` on a terminal and words in a pipe (`format_status_label` in `src/command/list.rs`).
- A session reference is opaque to callers and carries its host. That is why the methods after `open` take no host.
- A command that acts on an existing lane takes its driver from `context.driverFor(lane.mux)`. `add`, `open`, `worktrees`, and `remote` have no lane to read it from, so they choose a multiplexer through `drivers/select.mjs`. `drivers/index.mjs` maps an id to its driver file. A test passes a context whose `driverFor` returns the test driver.
- The tmux driver's `available(host)` is false for every host but the local machine. tmux reports no agent state (decision 0001), so its `status` gives `unknown` with a null `changedAt`, and its `reportsState` is false for every agent. A tmux lane never stalls, and `wait` on one ends at its timeout or when the agent exits.
- The GitHub-only rule is about other hosts. A lane on the local machine is a worktree of the repository it was started in: it needs no `origin`, and its base can be any local ref. `ensurePushed` and `cloneIfMissing` run only for a lane on another host.
- A parity case with `{host}` in it runs only against another host. There, the temp repository is a fresh clone of the scratch repository that the `parity.repo` config key names, so the host can fetch the base from GitHub. The harness never pushes to it, and never runs a case in a project's real clone. A command under test can push a branch there when it brings a lane home; the harness deletes every branch that carries the run's prefix at the end. It runs `scripts/lane.mjs` from its own checkout, not the launcher.
- A parity run shares nothing with another run or with the machine's real lanes, and it inherits nothing from the process that starts it. The lanes that build this tool run on Workrex, and a run can start from inside one, so whatever the harness inherited would point Workrex at real lanes. The harness builds the whole environment of every tool call itself, from a list it names. The list holds what the tools need to start and to sign in: the operator's home directory, a `PATH` with no directory under a Workrex node root, the multiplexer's server address, and what `ssh` and `gh` read to sign in. `gh` gets its config directory by name, because it follows `XDG_CONFIG_HOME` too, and so does a multiplexer that would otherwise look for its server under an XDG directory. Git reads a global config file from the XDG config directory and from the home directory. The list names a global git config file of the run's own in their place, and turns the system file off. That file holds the run's own git identity and the helper that signs git in, and nothing else. The list also holds `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, and `XDG_CACHE_HOME`, set to directories the run made, which Workrex honors (`src/xdg.rs`), and the caller identity that a later rule gives. It holds no `WORKREX_*` variable. It writes each tool's config into the run's config directory, starts each tool by an absolute path with the temp repository as the working directory and no terminal on standard input, so neither tool stops to ask, and replaces `{prefix}` in every case with the run's prefix. That prefix ends in a random part, so two runs of one unit never share a name. No case can change any of this. It refuses a Workrex path that is a wrapper script and not the binary. It refuses to start a tool when a directory it would pass is not one the run made, when the run's config file for that tool is missing, or when the working directory is not the temp repository.
- What that keeps out, each read from the Workrex source. Workrex's `reap-agents` takes every agent its state directory tracks, whatever its name (`src/command/reap_agents.rs`), and every agent in a pane that sits in a worktree of the repository it runs in (`adopt` in `src/state/reported.rs`). With no config file in its config directory, Workrex reads the operator's (`global_config_path` in `src/config.rs`). A pane of a lane on another host carries `WORKREX_NODE_ROOT`, `WORKREX_NODE_WORKSPACE`, and `WORKREX_FROZEN_CONFIG`, and the `workrex` first on its `PATH` is a script that sets the state directory back to the real one (`session_env` in `src/remote/node/host.rs`, `write_status_wrapper` in `src/remote/node/execution.rs`); there, `add` starts a real workspace beside the lane.
- A parity run has a multiplexer server of its own, and a session on it. A pane takes its environment from the multiplexer's server and from what the tool hands it, not from the process that asked for the pane; Workrex passes a pane its variables in a file for that reason (`SOURCE_ENV` in `src/multiplexer/rex/hosting.rs`). In a pane of the operator's server, a command reads the operator's real Workrex state, whatever environment the harness built for the tool that started it. So the harness starts a server for the run, the way Workrex's own tests do (`tests/rex_env.py`): `rex server run` with a listen address and a state directory that the run made, no saved sessions, and an empty config file. The address sits in a short directory, because macOS limits a socket path to 104 bytes. The server's environment is not the list the tools get. It holds a home directory the run made, the run's XDG directories, the server's own address, and a `PATH` of system directories. It holds nothing to sign in with. Workrex starts every pane but the one `run` makes as a login shell (`block_layout` in `src/multiplexer/rex.rs`). A login shell reads the profile in its home directory, and with the operator's home directory that profile puts the installed `workrex` back on `PATH`. With a home directory of the run's own, a pane finds no real state, and no `workrex` or `lane` that is installed under the operator's home directory. A copy in a system directory would still be found. So at the start of a run the harness checks, in a pane, that a login shell finds neither tool, and it refuses the run when it finds one. The tools themselves keep the operator's home directory, because on macOS `gh` does not find its sign-in with another one. Every `rex` call the harness makes names the run's server and turns autostart off. A pane the harness makes itself has no login program, as Workrex's panes have none (`shell_block` in `src/multiplexer/rex.rs`), because that program sets the home directory back. The harness refuses to start a tool when the server address is not the run's own or the server is not running. It ends the server by its process id and never runs `rex server stop`, which can stop the operator's server. Both tools act on the caller's window and session: a lane in window mode opens beside the caller, and `close` with no name closes the caller's window (`Caller::from_env` in `src/multiplexer/rex.rs`, `src/command/close.rs`). With the identity of the agent that started the run, a case would open windows in that agent's session and could close its window. So the harness makes a session on the run's server, named with the prefix, and gives each tool call a pane of it as the caller, a new pane for each case. Ending the server ends the session. A command that runs in a pane still gets each path it needs as an absolute path. The harness never gives a tool the identity of the pane the harness itself runs in. A run against another host has no server of its own there, because one would not change a pane's environment. Workrex builds the environment of a pane on a host from its node process, which runs in the host user's own `ssh` environment, and swaps the server's environment out for it (`block_env` in `src/remote/node/host.rs`). Host cases run under the closed lists of the next rule, inside the node root the run made.
- The harness decides what Workrex is started with, not the case. It starts Workrex only with a command from the carried list under "Commands", so never with `setup`, `update`, `uninstall`, `sandbox`, or a hidden command. A case names no program either, but the harness's own test program. Workrex runs the command of `run` in a pane (`src/command/run.rs`, `src/command/exec.rs`), takes an agent name it does not know as a command (`src/multiplexer/agent.rs`), lets a project config file set the agent, the pane commands, the hooks, the program that runs the hooks, and the sandbox (`src/config.rs`), and runs a content filter that the repository's git config names when it adds a worktree (`src/git/security.rs`). So every place where case data becomes a program, or text that a shell reads, is a closed list that the harness checks before the tool starts. The command after `--` in `run` is the harness's own test program, which a case names with the placeholder `{stub}`; the stub agent is one mode of it. An agent is a name from the run's config. A case gives a tool only options from a list the harness holds for each carried command. An option that makes the tool start another program is on that list only when the run's config or environment points it at the test program, as it can for the option that asks a model for a branch name and for the editor. The sandbox option is never on the list: Workrex finds the container runtime by name on `PATH` (`SandboxRuntime` in `src/config.rs`). An option value that is a path lies inside the run's directories, because `send --file` and the prompt-file options read whatever path they are given (`src/command/send.rs`, `src/workflow/prompt_loader.rs`). A setup step is one of a short list of steps that the harness performs itself: `{tool}` with a carried command, write a file, commit, make a branch, check one out. The case gives names and file content, never a git argument list, and no step changes git config. A name starts with a letter or a digit, in a setup step, an option, or a config value. A written path is relative to the temp repository, stays inside it, and has no part that starts with a dot, except a project config file. Before each tool start, the harness reads every project config file the tool would read, and the file that `--config` names. A project config file may hold only keys on a list the harness names. The harness refuses every other key, and a path value that leaves the run's directories, one with a leading `~` included. No key on the list names a program or a shell, so `hook_shell` and the sandbox keys are refused: Workrex runs every hook through the program that `hook_shell` names, from the tool's process and with its environment (`src/cmd.rs`). The harness also refuses an agent that the run's config does not name, a pane command that is neither the test program nor the `<agent>` placeholder, and a hook that is not the test program. Inside the carried list, two forms never run through Workrex: `reap-agents` with `--force`, and `remote gc` without `--dry-run`. Neither names what it acts on: `reap-agents` takes every agent it tracks, and `remote gc` removes every workspace under the node root that its records do not list (`src/remote/node/gc.rs`). One mistake in the rules above would end real lanes. Whatever a case says, the harness runs such a call through `lane` alone and reports the case as `lane only`, which is not a failure. The forms that only list are compared through both tools, and the unit's own tests cover what the applied form does.
- A parity run writes nothing to a user's own files, on this machine or on a host. Two carried subcommands do that by design, through either tool. `remote login` puts sign-in files into the agent's own directory of the host's user, where every real lane on that host reads its login (`put` and `agent_dir` in `src/remote/node/credentials.rs`); without `--import` it runs the agent's own login there, which writes the same directory. `remote setup` installs onto the host. No parity case runs either one, in any form, through either tool, and the harness refuses a case that does. Nobody runs them by hand against a host for a test. The unit that builds them covers them with the test driver. A case that needs an agent CLI's own config, as a trust case does, points that agent's config directory at a directory of the run, through the variable the agent reads (`Store::path` in `src/agent_trust.rs`).
- A run against another host also gets a hosts table whose `projects` directory is the run's own, and a copy of the operator's Workrex `remotes` entry for that host whose `path` is a node root the run made there. With the operator's node root, Workrex would adopt the real lanes there into the run's records (`src/remote/siblings.rs`). So two runs never share a clone, a pointer, a handle, a session name, or a node root, and a run compares only the worktrees and branches that carry its prefix.
- A host run leaves the host's own `workrex` command as it found it. Workrex installs itself into a node root it finds empty, and that install points `~/.local/bin/workrex` of the user it connects as at the new root (`Node::connect` in `src/remote/client.rs`, `ensure` in `src/remote/node/path_shim.rs`). So before its first Workrex call against a host, the harness reads that file and its mode through the driver's `exec`, or notes that there is none. It refuses the host run only when the read itself fails. At the end it works in this order: it puts back what was there, with its mode, or removes a file that was not there before; it ends any background process its Workrex calls left, such as `_remote-observer` (`ensure_background` in `src/remote/observe.rs`); it removes the node root and the run's directories; and, when the file was there before, it checks that `workrex --version` runs on the host. Before that first call it copies the `bin` directory of the operator's node root into the run's root, so that Workrex finds its binary there and neither installs itself nor sets up hooks on the host; `Node::connect` does both only for a root it finds missing or broken (`node_status` in `src/remote/install.rs`). When the operator's root does not hold that binary, the harness refuses the host run. The steps at the end stay, in case Workrex installs anyway.
- The stub agent reports a state the way an agent does: through the multiplexer's own program-status channel, which under Rex is the Rex Program Status Protocol (`src/multiplexer/rex/status.rs`). Both tools read it there, so both see the same state. Under a driver whose `reportsState` is false for the stub, a case that needs an agent's state is reported `not possible` for that driver, with the reason, which is not a failure.
- A command that is not built yet prints `not implemented` and returns 70. The parity harness and the inventory check report that as `missing`.
- `status.mjs` maps `DriverState` to a lane status in one place, as Workrex does (`shown_status` in `src/multiplexer/rex/status.rs`): `working` is `working`; `blocked` is `waiting`; `done` and `error` are `done`; `idle` and `unknown` are no status. `laneStatus` returns null for no status. No status is a status of its own: `status` prints `-`, and `wait` keeps waiting. Only `send --wait` refuses it, with `unknownStatus` (exit 8), before it sends anything.
- A lane is `stalled` when its observation maps to no status and has a null `changedAt`, `lane.launch` is set with `prompted` true, and 30 s have passed on the controller's clock since `lane.launch.at` (`FIRST_HOOK_GRACE_SECS` and `Launch::stalled` in `src/multiplexer/types.rs`). An agent that has reported any state never stalls this way. `send --wait` has its own stall: when the baseline state was not `working`, and no admitted state is seen within 5 s of the first observation after the send, it exits 6 (`src/command/send.rs`).

### Names and config

- The config directory is `$XDG_CONFIG_HOME/lane`, `~/.config/lane/` by default. The state directory is `$XDG_STATE_HOME/lane`, `~/.local/state/lane/` by default. Workrex finds its own the same way, and like Workrex, `lane` ignores a value that is not an absolute path. `context.mjs` works both out once, as `context.dirs`.
- The user config is `config.yaml` in the config directory. The project config is the nearest `.lane.yaml` or `.lane.yml` from the working directory up to the worktree root; in a linked worktree that has none, the main worktree's (`find_project_config` in `src/config.rs`). `Config.location` records where it was found. `--config <file>` on `add` and `open` replaces the project file. `init` writes `.lane.yaml` at the repo root.
- `agents`, `hosts`, `auto_name.command`, `github`, and `parity` are read from the user config only. A project file's value for one of them is ignored, not an error, as Workrex ignores `agents`, `remotes`, and `auto_name.command` there (`merge` in `src/config.rs`). They run commands or name machines and accounts, so a cloned repository must not set them.
- Every key Workrex reads keeps its name and its meaning, unless the table below marks it `drop`. `docs/lanes/parity/lib-config.md` gives each key's default and merge rule.
- Every variable a hook receives keeps its name with a new prefix: `WORKREX_<NAME>` becomes `LANE_<NAME>`, with the same value. `WORKREX_CONFIG_DIR` is one of them, so it becomes `LANE_CONFIG_DIR`. `hooks.mjs` is the one place that builds them, from `HookVars`.
- A hook runs as `[...hooks.shell, text]`, with `["bash", "-c"]` when `hook_shell` is unset, as `shell_command_with_env_mode` in `src/cmd.rs` does. On a Windows host with no `hook_shell`, it runs as `io.shellArgv(text)`. For a lane on another host, a `hook_shell` whose program is an absolute path is not used there (`portable_config_with_env` in `src/remote/portable.rs`). `runHooks` applies all three.
- For a lane on another host, `files` does not apply and `remote_files` does, as in `src/remote/portable.rs`. `sendFiles` in `files.mjs` copies those files from this machine to the host through the driver's `put`. They are not in git, so decision 0002, which is about code, does not cover them.
- The `Config` type and the shapes it holds are under "Data shapes", and unit 1 writes them into `types.mjs`. Unit 7 owns `config.mjs`: `loadConfig` produces a `Config` and does not define it. A command reads its config with `context.config()`, so a command unit needs unit 7. A library takes the values it needs as arguments, or reads `context.config()` when its signature takes a `Context`. Its tests give that context a `Config` of their own, so a library needs unit 1's type and not unit 7.
- The tool runs under Node with no install step, like the other shipped scripts. Node ships no YAML parser, so unit 1 vendors one under `scripts/vendor/`. Everything else imports `parseYaml` from `scripts/lib/yaml.mjs`.

Workrex keys that are dropped or replaced. Every other key carries. A key is dropped only when its one reader is a Workrex feature that `lane` leaves out. These carry although no sidebar, dashboard, or sandbox needs them: `auto_name` (`add --auto-name`), `nerdfont` (the default `window_prefix`, and `list`'s pull request icons), `status_icons` (`list` on a terminal), `default_session` (where `close`, `remove`, and `merge` send the client), and `placement` (the default host for `add`).

| Key | Verdict | Its reader |
|---|---|---|
| `status_format` | drop | the window status Workrex sets at launch and from its agent hooks (`set-window-status`); `lane` takes status from the driver |
| `stale_after` | drop | the sidebar and the dashboard (`src/agent_staleness.rs`) |
| `theme` | drop | the sidebar and the dashboard |
| `dashboard`, `sidebar` | drop | the dashboard and the sidebar |
| `sandbox` | drop | the container sandbox |
| `auto_update_check` | drop | Workrex's `update`, which pstack's own update covers |
| `remotes` | replaced | by `hosts`. `lane migrate` writes no `hosts` entry, because a Workrex remote records none of a `Host`'s fields; it lists each remote that has no `hosts` entry of the same name |

Keys that Workrex does not have:

```yaml
hosts:                 # the hosts table: one Host per name
  <name>: { os: linux, projects: <dir>, rex: <name>, tuios: <name>, herdr: <name> }
cleanup:
  min_age: 1d          # the clean-up pass never removes a worktree whose last commit is younger
github:
  author: <login>      # the account that authors, pushes, and merges
  reviewer: <login>    # the account that posts review verdicts
parity:
  repo: <owner>/<name> # a scratch GitHub repository that every host can clone, for parity cases on other hosts
```

## Layout

```text
plugins/pstack/skills/lane/
  SKILL.md                      how an agent uses the command
  bin/                          the launcher, for POSIX shells and for Windows
  scripts/lane.mjs              entry point
  scripts/vendor/               the one vendored YAML parser, with its license
  scripts/lib/cli.mjs           finds commands by scanning commands/; parses flags from each command's own table
  scripts/lib/types.mjs         the shapes above, as JSDoc typedefs
  scripts/lib/errors.mjs        LaneError, EXIT, and NAME
  scripts/lib/context.mjs       the default Context: Io for this machine and for a host; the config and state directories
  scripts/lib/yaml.mjs          parseYaml, the only importer of the vendored parser
  scripts/lib/config.mjs        loadConfig: finds and merges the user config, the project config, and the hosts table into a Config
  scripts/lib/git.mjs           worktree and branch operations; bringing a branch home from another host
  scripts/lib/lanes.mjs         Lane records, the fence `send` leaves, pointers, finding one lane, listing all lanes, and the naming rules
  scripts/lib/github.mjs        pull request lookups
  scripts/lib/status.mjs        driver states to lane statuses; wait logic; elapsed-time text
  scripts/lib/agents.mjs        turns an agent profile into an AgentLaunch, with resume and fork
  scripts/lib/trust.mjs         grants and forgets folder trust for each agent CLI
  scripts/lib/hooks.mjs         runs post_create, pre_remove, and pre_merge hooks with the LANE_ variables
  scripts/lib/files.mjs         copies and links the files a project lists, on this machine and to another host
  scripts/lib/homecoming.mjs    brings a lane on another host home for `merge` and `remote pull`: the local copy, and the stages a stopped run resumes from
  scripts/lib/teardown.mjs      takes a lane down: session, hooks, trust, worktree, branch, pointer
  scripts/lib/session.mjs       starts a lane's session: resolves the layout into OpenOpts, picks the agent's pane, builds its launch line, places the brief
  scripts/lib/brief.mjs         loads a brief from text, a file, or the editor, and renders it for each lane; the flags that give one
  scripts/lib/commands/         one file per command; each exports `command`. `_exec`, `_complete`, and `_teardown` are hidden
  scripts/lib/drivers/          contract.mjs, index.mjs, select.mjs, rex.mjs, tuios.mjs, herdr.mjs, tmux.mjs, test.mjs
tests/lane-<name>.test.mjs      one per command; lane-lib-<name> per library; lane-driver-<name> per driver
tools/lane-parity.mjs           runs one case through workrex and through lane, and compares
tools/lane-parity/cases/        one case file per command, found by scanning
tools/lane-probe/               one probe per multiplexer
docs/lanes/parity/              one file per command, and lib-<name>.md per library
docs/lanes/results/             one file per multiplexer: what passed on each host
docs/lanes/drivers/             one file per multiplexer: what it can do on each host
```

`drivers/test.mjs` is the driver that tests use. Its `exec` runs for real on the local machine, so git behaves as it will in use. Its sessions are simulated in memory with scripted status, and it records each `OpenOpts`, each `split`, and each `focus` call. A test scripts what `isCurrent` and `adopt` return. Every command is testable with it and with no multiplexer.

### What commands share

Everything that more than one command needs has one file and one unit. A command calls these and writes none of them itself.

The list is derived, not recalled. A script reads the Workrex source at the tag, follows each carried-over command through the code it calls, by path and by method name, and lists every source file that two or more commands reach. There are 74. Each is in the table below or in the list under it. Paths are under `src/`. The same script gives each unit's issue its own list. For a command, that is each item its Workrex file names and the `lane` file that does that work. For a library, it is the Workrex items that commands reach in the files it replaces. A check then confirms that every item a command names has its home in a unit the command's unit needs. One Workrex file can feed two `lane` files, as `remote/lifecycle.rs` does; the row's wording says which part goes where.

| Shared work | Workrex source | `lane` file | Unit |
|---|---|---|---|
| User config, project config, the hosts table, which host a lane goes to | `config.rs`, `remote/mod.rs` | `config.mjs` | 7 |
| The config and state directories; running a command, reading a file, and writing a file on any machine; user-written shell text | `xdg.rs`, `cmd.rs`, `remote/transport.rs`, `remote/transfer.rs`, `remote/operation.rs`, `remote/node/operation.rs`, `workflow/context.rs` | `context.mjs` | 1 |
| The shapes that commands and libraries pass | `workflow/mod.rs`, `workflow/types.rs` | `types.mjs` | 1 |
| How a library refuses, and the exit code for each kind of refusal | `agent_error.rs` | `errors.mjs` | 1 |
| Worktrees, branches, base resolution, the GitHub-only checks; bringing a branch home from another host | `git/` | `git.mjs` | 8 |
| Bringing a lane on another host home, for `merge` and `remote pull`: the local copy, and the stages a stopped run resumes from. Remote `rebase` is `rebase`'s own | `remote/homecoming.rs` | `homecoming.mjs` | 45 |
| Lane records and pointers; finding one lane by name; listing every lane; telling a foreign record; the handle, branch, path, session-name, and clone-path rules; refusing a lane on another host | `remote/cache.rs`, `remote/agents.rs`, `state/store.rs`, `state/types.rs`, `command/mod.rs`, `workflow/agent_resolve.rs`, `naming.rs`, `util.rs` | `lanes.mjs` | 8 |
| Pull request lookups, for `add --pr`, `list`, and the clean-up pass | `github.rs`, `workflow/pr.rs` | `github.mjs` | 44 |
| Lane status, stall detection, waiting, and elapsed-time text (`format_elapsed_*` in `util.rs`) | `state/sent.rs`, `remote/observe.rs`, `remote/node/observe.rs`, `multiplexer/types.rs` | `status.mjs` | 9 |
| An agent's launch line, with resume and fork | `multiplexer/agent.rs`, `multiplexer/conversation.rs` | `agents.mjs` | 10 |
| Folder trust: grant and forget | `agent_trust.rs`, `remote/node/trust.rs` | `trust.mjs` | 10 |
| Choosing a multiplexer | `multiplexer/mod.rs` | `drivers/select.mjs` | 11 |
| Windows, panes, and sessions: open, split, focus, close, rename, send, capture, and whether the caller is inside one | `multiplexer/`, `remote/rex_jump.rs` | the drivers, through `LaneDriver` | 12, 13, 14, 38 |
| Running `post_create`, `pre_remove`, and `pre_merge` hooks | `command/mod.rs` | `hooks.mjs` | 41 |
| Copying and linking files | `workflow/file_ops.rs` | `files.mjs` | 41 |
| Taking a lane down, for `remove`, `close`, `merge`, `remote pull`, the clean-up pass, and a failed `add`; also from inside the lane's own session; the guards on removing a lane on another host | `workflow/cleanup.rs` and the files beside it, `logger.rs`, `remote/lifecycle.rs` (close and remove) | `teardown.mjs` | 43 |
| Starting a session for a new or an existing worktree, for `add`, `open`, `resurrect`, and `remote pull` | `workflow/setup.rs`, `workflow/open.rs`, and create and open in `remote/lifecycle.rs` | `session.mjs` | 42 |
| Loading a brief or a prompt, and the flags that give one, for `add` and `open` | `prompt.rs`, `workflow/prompt_loader.rs`, `command/args.rs` | `brief.mjs` | 42 |

Shared in Workrex and not carried, so they get no file: `sandbox/`, `command/sidebar/`, `command/dashboard/`, `spinner.rs`, `nerdfont.rs`, `gitlab.rs`, `markdown.rs`, `bin_name.rs`, `main.rs`, and `remote/siblings.rs`. `remote/node/` is the program Workrex runs on a host; `lane` runs none there, so apart from the three files in the table it is not carried. `state/reported.rs` holds the status that agent hooks report; `lane` takes status from the driver. `workflow/rename.rs` serves `rename` alone. `llm.rs` serves `add --auto-name` alone: unit 16 builds it in `commands/add.mjs`, from the `auto_name` key and the agent's `AgentLaunch.nameCommand`, and its parity file records how.

The script follows calls from each command's own file. It does not read `src/cli.rs`, where dispatch-time checks live, so each command's parity file covers its arm there.

### Exports

Unit 1 writes each file below as a stub that exports these names. The unit beside a file fills it in. Every caller of a library starts after the library lands, so the library's unit settles the parts of a signature that are not typed here, and its callers read the real code. A unit may add an export to its own file. It does not rename or remove a name listed here, and it does not change what is typed here: units that run side by side depend on it.

```ts
// config.mjs, unit 7. It produces the `Config` type that Data shapes gives.
loadConfig(local: Io, opts: { configDir: string; cwd: string; projectFile?: string; agent?: string; layout?: string }): Promise<Config>
                                                                      // finds the worktree root and the main worktree with git through `local`; `projectFile` is `--config`, `agent` is `-a`, `layout` is `-l`
hostFor(config: Config, name: string): Host | null                    // null for "local"

// git.mjs, unit 8. The Io is bound to the machine the repository is on.
repoRoot, defaultBranch, resolveBase, worktreeList, worktreeAdd, branchList
worktreeRemove(io: Io, repo: string, opts: { path: string; force: boolean }): Promise<void>     // `git worktree remove`, no --force unless `force`; only the clean-up pass uses it
branchDelete(io: Io, repo: string, opts: { branch: string; force: boolean }): Promise<void>     // -d, or -D when `force`
isMerged(io: Io, repo: string, opts: { branch: string; into: string }): Promise<boolean>
isClean(io: Io, worktree: string): Promise<{ staged: string[]; unstaged: string[]; untracked: string[] }>
ensurePushed(io: Io, repo: string, ref: string): Promise<void>        // throws a LaneError that names the ref to push
cloneIfMissing(io: Io, opts: { path: string; project: string }): Promise<void>
bringHome(hostIo: Io, local: Io, opts: { hostWorktree: string; localRepo: string; branch: string }): Promise<{ created: boolean; head: string; createdLocal: boolean }>
                                                                      // `created`: the branch was new to GitHub; `createdLocal`: the local branch was new
dropRemoteBranch(io: Io, repo: string, branch: string): Promise<void>

// lanes.mjs, unit 8
readLane(io: Io, worktree: string): Promise<Lane | null>
writeLane(io: Io, lane: Lane): Promise<void>
readSent(io: Io, worktree: string): Promise<SentTurn | null>
writeSent(io: Io, worktree: string, sent: SentTurn): Promise<void>     // sent.json beside lane.json, replaced in one step
listLanes(io: Io, repo: string, opts: { host: string }): Promise<Array<{ worktree: string; branch: string | null; lane: Lane | null; foreign: boolean }>>
                                                                      // `host` is "local" or the hosts-table key the Io is bound to; `lane` is null for a worktree with no record
findLane(context: Context, name: string | null): Promise<Lane>         // throws `notFound` or `ambiguous`
findTarget(context: Context, name: string | null): Promise<Target>     // as `findLane`, and also a worktree with no record
allLanes(context: Context, opts: { project?: string; pulled?: boolean }): Promise<{ lanes: Lane[]; unreachable: string[] }>
knownHandles(context: Context): Promise<string[]>                     // from this machine's files only; never reaches a host
assertFree(context: Context, opts: { project: string; handle: string; branch?: string }): Promise<void>
requireLocal(lane: Lane, command: string): void                       // throws the refusal for a lane on another host
writePointer(context: Context, lane: Lane): Promise<void>
removePointer(context: Context, lane: Pick<Lane, "project" | "handle" | "host">): Promise<void>     // only the pointer that names this lane
forgetPointer(context: Context, lane: Pick<Lane, "project" | "handle" | "host">): Promise<void>     // marks that pointer `forgotten` and keeps it; see the teardown rule
listPointers(context: Context): Promise<Pointer[]>                    // every pointer on this machine, forgotten ones included; never reaches a host
projectOf(io: Io, repo: string): Promise<string>
clonePath(host: Host, project: string): string
deriveHandle, branchName, worktreePath                                // pure naming rules
sessionName(prefix: string, name: string): string                     // `prefix`, which is `layout.windowPrefix`, then `name`, with nothing between (`prefixed` in `src/multiplexer/util.rs`)

// github.mjs, unit 44
prForBranch(io: Io, opts: { cwd: string; branch: string }): Promise<Pr | null>
prByNumber(io: Io, opts: { cwd: string; number: number }): Promise<Pr | null>
listPrs(io: Io, opts: { cwd: string }): Promise<Pr[]>                 // one `gh pr list` for the repository, as `list_prs_in` in `src/github.rs`; for `list` and the clean-up pass
// Pr = { number: number; state: "open" | "merged" | "closed"; branch: string; head: string; mergeCommit: string | null; fork: boolean; base: string; draft: boolean; headOwner: string | null; title: string; author: string | null }

// status.mjs, unit 9
laneStatus(seen: AgentObservation, launch: Lane["launch"], now: Date): "working" | "waiting" | "done" | "stalled" | null   // null: no status. `now` is the controller's clock
waitFor(driver: LaneDriver, session: string, opts: { until: Array<"working" | "waiting" | "done">; fence: SentTurn | null; mode: "send" | "wait"; launch: Lane["launch"]; timeoutMs?: number; signal?: AbortSignal }): Promise<{ outcome: "reached"; status: "working" | "waiting" | "done" } | { outcome: "timeout" | "gone" | "stalled" }>
                                                                      // for one session. `mode` "send": the 5 s activity stall, no lapse, gone at once. "wait": the launch-grace stall, the 120 s lapse, gone only after the agent was seen
formatElapsed(ms: number, style: "coarse" | "precise"): string       // `status` and `reap-agents` use coarse (`format_elapsed_secs`), `wait` and `send` precise (`format_elapsed_duration`), both in `src/util.rs`

// agents.mjs and trust.mjs, unit 10
resolveAgent(agents: Config["agents"], name: string, opts: { resume?: boolean; fork?: { session: string } }): AgentLaunch
                                                                      // a name not in `agents` is a command line; its first word gives the kind
prepareFork(io: Io, opts: { kind: string; sourceRepo: string; worktree: string; session: string | null }): Promise<{ session: string }>
                                                                      // for `add --fork`: a null `session` is the latest conversation; refuses a kind with no forker
preapprove(io: Io, opts: { kind: string; repo: string; worktree: string; workingDir: string; env: Record<string, string> }): Promise<string[]>
                                                                      // the warnings, for the caller to print; it never throws for a trust failure
forgetTrust(io: Io, opts: { worktree: string; env: Record<string, string> }): Promise<void>     // every store keyed by worktree, whatever the agent

// drivers/select.mjs, unit 11
selectDriver(context: Context, opts: { mux?: string; host: string }): Promise<LaneDriver>

// hooks.mjs and files.mjs, unit 41
runHooks(io: Io, opts: { hooks: string[]; vars: HookVars; cwd: string; shell: string[] | null; remote: boolean }): Promise<void>
                                                                      // `shell` is `Config.hooks.shell`; `remote` is true for a lane on another host
syncFiles(io: Io, opts: { from: string; to: string; copy: string[]; symlink: string[] }): Promise<void>     // on one machine; `from` is the config directory
sendFiles(local: Io, hostIo: Io, opts: { from: string; to: string; seedDir: string; copy: string[]; symlink: string[] }): Promise<void>
                                                                      // `remote_files`, from this machine to a host: copies go into `to`, symlink sources are seeded once into `seedDir` and linked

// session.mjs and brief.mjs, unit 42
startSession(driver: LaneDriver, io: Io, opts: { host: string | null; name: string; cwd: string; worktree: string; launch: AgentLaunch | null; agents: Config["agents"]; agentOpts: { resume?: boolean; fork?: { session: string } }; brief: string | null; layout: SessionLayout; runCommands: boolean; env?: Record<string, string>; focus: boolean }): Promise<{ session: string; launch: Lane["launch"] }>
                                                                      // `cwd` is the lane's working directory and `worktree` its root. `launch` is the lane's agent, resolved with `agentOpts`; other agent panes are resolved from `agents` with the same options. `brief` is the text rendered for this lane
placeBrief(io: Io, opts: { workingDir: string; text: string; now: Date }): Promise<string>     // the sentence that names the placed file
loadBrief(opts: { text?: string; file?: string; editor?: boolean }): Promise<{ body: string; frontmatter: Record<string, unknown> | null } | null>
                                                                      // null when no brief flag is given; an empty brief from the editor is a LaneError
renderBrief(body: string, vars: Record<string, string>): string      // once for each lane, with that lane's agent, handle, and `--foreach` row
briefFlags                                                            // the flag-table entries for giving a brief, for `add` and `open`

// teardown.mjs, unit 43
removeLane(context: Context, target: Target, opts: RemoveOpts): Promise<void>
closeSession(context: Context, lane: Lane, opts: { which: "agent" | "current" | "all" }): Promise<void>     // `current`: the window of the lane that `driver.isCurrent` names, else the agent's

// homecoming.mjs, unit 45. Brings a lane on another host home.
hydrateLane(context: Context, lane: Lane, opts: { hooks: boolean }): Promise<{ worktree: string; created: boolean }>
                                                                      // the local copy at the handle's usual path, with `files` and, with `hooks`, `post_create`; `created`: the local branch was new
comeHome(context: Context, lane: Lane, opts: { kind: "merge" | "pull"; hooks: boolean; land: Landing }): Promise<{ worktree: string; outcome: "landed" | "conflicted" }>
                                                                      // writes `lane.homecoming` before each step and resumes from it; the caller then removes the lane on its host

// drivers/rex.mjs, tuios.mjs, herdr.mjs, tmux.mjs: units 12, 13, 14, 38
createDriver(): LaneDriver


// Written in full by unit 1: cli.mjs, context.mjs, errors.mjs, yaml.mjs, drivers/contract.mjs, drivers/index.mjs, drivers/test.mjs
main, loadCommands, parseArgs, defaultContext, LaneError, EXIT, NAME, parseYaml, DRIVER_METHODS, assertDriver, conformance, loadDriver, createTestDriver
```

## Built to run in parallel

The work is cut so that any two units that are ready can run at the same time without touching the same file.

- **One owner per file.** The dependency tables name the files each unit owns. A unit edits only its own files. It may add a file beside them, under its own name.
- **The scaffold fixes every name once.** Unit 1 creates the tree: every library and command file as a stub that exports the names under "Exports", the command scan, the driver contract, and the test driver. Later units fill in files that already exist. What units that run side by side must agree on is typed, under "Data shapes" and "Exports".
- **No central list to edit.** Commands, parity cases, and probes are found by scanning a directory. Adding one is adding a file.
- **No registry to edit.** The lane tool is port-only: none of its files exists upstream, so none has an entry in `tools/forks.json`. An entry for a path that is not a fork fails the sync check.
- **No generated file to regenerate.** Measured on this repo: adding or editing a file inside an existing skill changes no generated file. Adding a skill changes three shared things: the slash-command table in `docs/reference.md`, the skill counts on line 7 of that file, which a test checks, and the Muse plugin manifest. Only unit 1 and units 35 to 37 add a skill.
- **A signature changes in one place.** A unit that needs a different signature opens a separate pull request against `types.mjs` or the stub, and that pull request lands before the unit continues. After it lands, every open pull request merges `main` before it lands.
- **The Workrex source settles what this plan gets wrong.** `lane` does what Workrex does at the tag, except for the lines under "Deliberate differences from Workrex". Where this plan says what Workrex does and the source shows otherwise, the source is right. The unit follows the source, records the case in its parity file, and names it in its pull request. When following the source needs a different type under "Data shapes" or a different signature under "Exports", the rule above applies: the unit does not work around the shape. It opens the separate pull request and tells the coordinator, who asks the overseer to approve the change and tells every unit that uses the shape. A unit may add an optional field or a new function to a file it owns without asking, and lists it in its pull request.
- **The audits are detail, not rules.** `docs/lanes/audit/` holds three passes over the Workrex source that corrected this plan: `status.md`, `config.md`, and `lifecycle.md`. Each issue lists the entries that touch its unit, and the unit reads them before it writes its parity file. An entry is cited by file and id, as in "`config.md` W2", because two files use the same ids. Where an audit entry and this plan differ, the plan is current. Where the plan and the source differ, the rule above applies.
- **A fix to another unit's file is its own issue.** After a unit merges, a defect in its files gets a small issue and a pull request of its own. Search the open issues for that file first: one open issue per file, so two lanes never edit one file at once.
- **Shared code with no file yet gets a file and an issue first.** If a unit needs a helper that another command also needs, and no library file holds it, the unit does not write it inside its own command. It searches the open issues and pull requests for one, files a small issue for a new `lib/<name>.mjs` if there is none, and builds on that file when it lands. A command unit finds such a gap before it writes code: its issue lists the Workrex source files its command calls and where each one's work lives, and its parity file confirms or corrects that list.
- **Hosts are shared by naming, not by taking turns.** A unit prefixes everything it creates on a host with its issue number: sessions `probe-<issue>-*`, branches `probe/<issue>/*`, and a temp directory of its own. Several units can use one host at once.
- **A unit starts when the units it needs are on `main`.** There is no wave boundary to wait for.

## How the work runs

- A lane takes an ordered list of issues. It runs them through `tackle` one at a time into its own run branch, and ends with one landing pull request.
- A lane starts when every unit its issues need is on `main` or earlier in its own list.
- A unit that other lanes are waiting for gets a lane to itself, so it lands as soon as it is done. Units that nothing waits for can share a lane.
- Landing pull requests touch disjoint files. One that is approved and green at its own head merges while behind `main`. Nothing on `main` requires a branch to be up to date.
- The coordinator keeps every host full. When a lane ends, the next ready unit starts.

What can start when. The Needs columns under "Units" are exact; this table is the summary.

| Stage | Starts when | Units |
|---|---|---|
| A | now | 1, 2, 3, 4, 5, 6, each in its own lane; 35, 36, 37 in one lane |
| B | 1 is on `main` | 7, 8, 9, 10, 11, 15, 34, 38, 41, 44; 12 when 4 lands; 13 when 5 lands; 14 when 6 lands; 27 when 3 and 8 land; 39 when 3, 7, and 12 land; 42 when 10 lands; 43 when 8, 10, and 41 land; 45 when 8 and 41 land |
| C | 7 is on `main` | 16 when 3, 8 to 11, and 41 to 44 land; 17 when 3, 8, and 43 land; 18 when 3, 8, 10, 11, 41, and 42 land; 19 when 3, 8, 9, and 44 land; 20 when 3, 8, 41, 43, and 45 land; 21 when 3, 8, and 41 land; 22, 24 when 3, 8, and 9 land; 23 when 3, 8 to 10, and 42 land; 25 when 3 lands; 26 when 3, 8, 10, 11, 41 to 43, and 45 land; 28 when 8, 9, 11, 43, and 44 land; 29 when 8 and 9 land |
| D | each unit's own needs land | 30 when 12, 16 to 29, and 39 land; 31 when 13, 16 to 29, and 39 land; 32 when 14, 16 to 29, and 39 land; 33 when 11 to 14 and 38 land; 40 when 16 to 29, 38, and 39 land |
| E | gate 1 passes | the switch units |

Rows B to D are generated from the Needs columns, so they cannot drift from them.

The longest chain is 1, then 8, then 43, then a command, then 30, then the switch: six units end to end. Everything else runs beside it.

## Parity files

Each unit that builds a library or a command first writes its parity file from the Workrex source, then builds against it. A parity file has these sections, in this order:

1. **Flags**: a table of long name, short name, value, default, effect, and verdict.
2. **Exit codes**: each code and the condition that produces it.
3. **Output**: the text format and the `--json` shape.
4. **Effects**: what changes on disk and in the multiplexer.
5. **Inputs**: each environment variable and config key it reads.
6. **Behavior no flag shows**: anything a caller relies on that the help text does not say.
7. **Shared code**, in a command's file: the Workrex source files the command calls outside its own, and the `lane` file that does each one's work. The unit's issue gives a starting list. The parity file confirms or corrects it, and also covers the command's arm in `src/cli.rs`. A file that another command calls too, and that "What commands share" lacks, is a gap in this plan. The unit files the issue for it before it writes code.

A verdict is `carry` (`lane` does the same), `rex-only` (it only means something under Rex; say what the other drivers do instead), or `drop` (it serves the sidebar, the dashboard, the sandbox, or a Workrex binary on another machine, or it is a config key whose one reader is a Workrex feature `lane` leaves out; give the reason, and for a config key name that feature).

## Units

`Needs` lists the units that must be on `main` first. Units with the same needs run at the same time.

### Foundations (6 units, no dependencies)

| # | Unit | Owns | Needs |
|---|---|---|---|
| 1 | Scaffold | the `skills/lane/` tree as stubs, with `cli.mjs`, `types.mjs`, `context.mjs`, `yaml.mjs` and the vendored parser, `drivers/contract.mjs`, `drivers/index.mjs`, `drivers/test.mjs`; `tests/lane-scaffold.test.mjs`; the skill's row and the counts in `docs/reference.md`; the Muse manifest; the parser's `NOTICE.md` entry | none |
| 2 | Help captures and the inventory check | `tools/lane-inventory.mjs`, the committed `--help` captures, `tests/lane-inventory.test.mjs`, `docs/lanes/parity/not-carried.md` | none |
| 3 | Parity harness | `tools/lane-parity.mjs`, the case loader, the test program with its stub agent, `tests/lane-parity.test.mjs` | none |
| 4 | Rex probe | `tools/lane-probe/rex.mjs`, `docs/lanes/drivers/rex.md` | none |
| 5 | tuios on every host, and its probe | `tools/lane-probe/tuios.mjs`, `docs/lanes/drivers/tuios.md` | none |
| 6 | herdr on every host, and its probe | `tools/lane-probe/herdr.mjs`, `docs/lanes/drivers/herdr.md` | none |

The inventory check reads the committed captures and reports each flag that no parity file covers. `config` and `remote` have one capture per subcommand and one parity file each: the check compares that file's Flags table with the union of the command's captures, and a row for a subcommand's flag starts its long name with the subcommand, as in `pull --no-hooks`. A command with no parity file yet reports `missing`. With `--strict`, which gate 1 uses, `missing` fails.

Units 5 and 6 put every machine on one release of their multiplexer. They may restart a tuios or herdr server to change its release only when it has no sessions. Otherwise they report that host to the overseer and go on with the others.

### Libraries and drivers (15 units)

Each library unit also owns one test file, `tests/lane-lib-<name>.test.mjs`, and one parity file, `docs/lanes/parity/lib-<name>.md`, with the name its issue gives. Each driver unit also owns `tests/lane-driver-<name>.test.mjs`.

| # | Unit | Owns | Needs |
|---|---|---|---|
| 7 | Config: user config, project config, hosts table | `config.mjs` | 1 |
| 8 | Lane records and git: records, pointers, finding and listing lanes, naming, worktrees, branches, base-branch resolution, the GitHub-only rule, bringing a branch home | `lanes.mjs`, `git.mjs` | 1 |
| 9 | Status and wait: the state mapping, stall detection, waiting past the last `send`, elapsed-time text | `status.mjs` | 1 |
| 10 | Agent CLIs: launch lines and folder trust | `agents.mjs`, `trust.mjs` | 1 |
| 41 | Hooks and file sync | `hooks.mjs`, `files.mjs` | 1 |
| 42 | Session start and briefs | `session.mjs`, `brief.mjs` | 1, 10 |
| 43 | Teardown | `teardown.mjs`, `commands/_teardown.mjs` | 1, 8, 10, 41 |
| 44 | Pull request lookups | `github.mjs` | 1 |
| 45 | Bringing a lane home: the local copy of a lane on another host, and the stages that let `merge` and `remote pull` resume | `homecoming.mjs` | 1, 8, 41 |
| 11 | Driver choice and `--mux` | `drivers/select.mjs`, `tests/lane-select.test.mjs` | 1 |
| 12 | Rex driver | `drivers/rex.mjs`; adds to `docs/lanes/drivers/rex.md` | 1, 4 |
| 13 | tuios driver | `drivers/tuios.mjs`; adds to `docs/lanes/drivers/tuios.md` | 1, 5 |
| 14 | herdr driver | `drivers/herdr.mjs`; adds to `docs/lanes/drivers/herdr.md` | 1, 6 |
| 38 | tmux driver, local lanes only | `drivers/tmux.mjs`, `docs/lanes/drivers/tmux.md` | 1 |
| 15 | Launcher | `bin/lane` and `bin/lane.cmd`, one new module under `installer/lib/` with its call in `installer/lib/steps.mjs`, `tests/lane-launcher.test.mjs` | 1 |

A driver unit passes the conformance suite in `drivers/contract.mjs` against a real server on the controller. The tmux driver is ported from the tmux code in `pane-agent.mjs`.

The launcher is installed by the installer, not by the `setup-pstack` skill, which upstream owns. Unit 15 adds one call to `installer/lib/steps.mjs`. That file is not synced from upstream, but the repository this one was forked from changes it too, so the edit stays one added call.

### Commands (14 units)

Each command unit owns `commands/<name>.mjs` and `tests/lane-<name>.test.mjs` for each of its commands. Units 16 to 27 also own `docs/lanes/parity/<name>.md` and `tools/lane-parity/cases/<name>.mjs`. Units 28 and 29 build new commands, so they have neither. Every command is built against the test driver.

| # | Unit | Needs |
|---|---|---|
| 16 | `add` | 3, 7, 8, 9, 10, 11, 41, 42, 43, 44 |
| 17 | `remove`, `close` | 3, 7, 8, 43 |
| 18 | `open`, `resurrect` | 3, 7, 8, 10, 11, 41, 42 |
| 19 | `list`, `path`, `rename` | 3, 7, 8, 9, 44 |
| 20 | `merge`, `rebase` | 3, 7, 8, 41, 43, 45 |
| 21 | `sync-files`, `init` | 3, 7, 8, 41 |
| 22 | `status`, `capture`, `shell` | 3, 7, 8, 9 |
| 23 | `send`, `run`, and the hidden `_exec` | 3, 7, 8, 9, 10, 42 |
| 24 | `wait`, `reap-agents` | 3, 7, 8, 9 |
| 25 | `config` | 3, 7 |
| 26 | `remote` | 3, 7, 8, 10, 11, 41, 42, 43, 45 |
| 27 | `completions`, and the hidden `_complete` | 1, 3, 8 |
| 28 | `worktrees` and the clean-up pass | 7, 8, 9, 11, 43, 44 |
| 29 | `migrate` | 7, 8, 9 |

The table under "What commands share" names the file for each routine that more than one command uses. A command calls it and does not write its own. `config` and `remote` model their subcommands with the `subcommands` field. `remote pull` brings a lane home from another host, so unit 26 needs the libraries that `add` and `remove` use, and `homecoming.mjs`.

### Integration (10 units)

| # | Unit | Owns | Needs |
|---|---|---|---|
| 39 | Parity runs on other hosts and through a chosen driver | `tools/lane-parity.mjs`, `tools/lane-parity/` except `cases/`, and `tests/lane-parity.test.mjs`, all after unit 3; `tests/lane-parity-hosts.test.mjs` | 3, 7, 12 |
| 30 | Rex on every host | `docs/lanes/results/rex.md`; fixes in `drivers/rex.mjs` | 12, 39, 16 to 29 |
| 31 | tuios on every host | `docs/lanes/results/tuios.md`; fixes in `drivers/tuios.mjs` | 13, 39, 16 to 29 |
| 32 | herdr on every host | `docs/lanes/results/herdr.md`; fixes in `drivers/herdr.mjs` | 14, 39, 16 to 29 |
| 40 | tmux on the controller | `docs/lanes/results/tmux.md`; fixes in `drivers/tmux.mjs` | 38, 39, 16 to 29 |
| 33 | `pane-agent.mjs` onto the drivers | `pane-agent.mjs` and its test. It keeps the Workrex path until the switch | 11, 12, 13, 14, 38 |
| 34 | The `lane` skill | `skills/lane/SKILL.md` | 1 |
| 35 | The `tackle` skill | `skills/tackle/` | none |
| 36 | The `coordinator` skill | `skills/coordinator/` | none |
| 37 | The `remote-lanes` skill | `skills/remote-lanes/` | none |

Unit 3's harness already gives each run a prefix and its own config and state directories. Unit 39 adds three things that units 30 to 32 and 40 all use: `--host <name>` runs the `{host}` cases against a host from the hosts table, in a `projects` directory of the run's own; `--mux <id>` runs `lane` through one driver; and a baseline can be written from `lane` as well as from Workrex. It reads facts on another host through a driver's `exec`.

Units 30 to 32 each run the conformance suite and every parity case on the controller, the Linux host, the macOS host, and the Windows host, and record the result for each. Unit 40 does the same for tmux, on the controller only. Units 31, 32, and 40 each write their own Rex baseline with `--only lane --mux rex --write-baseline`, so none waits for unit 30. Workrex runs against another host only in units 39 and 30, which run one after the other. They also run `config`, `remote`, `completions`, `worktrees`, and `migrate --dry-run` there. They run `worktrees --prune` only in a test repository that the unit created.

Workrex has no Windows build. On the Windows host, a case is compared with Workrex's result for the same case on the Linux host, after the harness normalizes paths.

Units 35 to 37 start from copies that exist only on the controller, so their lane runs there. They share one lane, so their edits to the shared skill files never meet. Unit 1 edits the same three shared things. Whichever of the two landings is second merges `main`, corrects the counts, and reruns the generator and the tests.

For units 35 to 37:

- A skill's tests go under `tests/`, where CI runs them. Its shell scripts pass the shellcheck job.
- The author and reviewer accounts come from the `github.author` and `github.reviewer` config keys. The text names neither.
- `tackle` keeps managing its own worktrees with git and removes them itself. They are not lanes.

### The switch (filed when gate 1 passes)

A file, and every file that pins, stamps, or links into the lines it changes, are one unit. Measured today, the units are:

- **The poteto-mode group.** `skills/poteto-mode/SKILL.md`; its playbooks `autonomous-run.md`, `autopilot-full.md`, and `worktree-cleanup.md`; its references `watchdog.md`, `agy-tools.md`, and `foreign-harness.md`; `tools/harnesses/agy.mjs`, which stamps `agy-tools.md`; the phrases pinned in `tests/skill-rules.test.mjs`; and each `why` in `tools/forks.json` that names Workrex. The test pins phrases in four of these files, and five of them link to headings in `watchdog.md`.
- `skills/poteto-mode/scripts/pane-agent.mjs` with `tests/pane-agent.test.mjs`
- `skills/pstack-verify-agents/SKILL.md`, and `scripts/verify-agents.mjs` with `tests/verify-agents.test.mjs`
- `skills/arena/SKILL.md`, `skills/bro-status/SKILL.md`, `skills/brutal-audit/SKILL.md`, and `skills/brutal-plan/SKILL.md`, one unit each
- `README.md` with `docs/reference.md`

Rerun `git grep -il workrex` when filing them, and check each file for a test that pins it, a tool that stamps it, and a link that points into it.

## Gates

- **Gate 1, parity.** `tools/lane-parity.mjs` runs every carried-over command through Workrex and through `lane` on each host and compares exit code, output, and disk state. tuios, herdr, and tmux have no Workrex to compare with, so they are compared with the Rex driver. tmux runs on the controller only. The Windows host is compared with Workrex's result on the Linux host. A difference that is a Workrex bug is listed and not copied. Gate 1 opens when units 1 to 45 are on `main`.
- **Gate 2, overnight.** The switch units run unattended on other hosts, through the new tool. Their landings wait. The gate passes when every one is approved with no manual rescue.

The switch lands on `main` only after gate 2 passes, so callers switch only after both gates. Then `lane migrate` runs on each host, copies of the lane skills outside the repo are removed, a search of each host for the old name comes back empty, the migrate command is deleted, and the owner gets one message with the evidence from both gates.

The one-time `lane migrate` command was deleted after the migration ran on every host.

## Rules for every unit

- Edit only the files your unit owns. Units 1 to 45 edit no file that upstream owns. Upstream is the repository `tools/upstream.json` names, whose files `tools/sync.mjs` rewrites. A switch unit edits only the lines that name Workrex.
- A pull request that changes skill behavior adds a `changes/<slug>.md` fragment. It leaves `VERSION` and `CHANGES.md` alone.
- Before pushing: `bun install --frozen-lockfile` at the root and in `plugins/`, `bun tools/generate.mjs --check`, and `bun test tests/`. A unit that adds a skill (unit 1 and units 35 to 37) first runs `bun tools/generate.mjs` with no flag, which rewrites the generated files, and commits what it wrote. The lane tree has no typecheck step. Its tests are its check.
- This repo is public. Issues, pull requests, commits, docs, tests, and fixtures name no machine, no account, no home directory, and no private project. Write "the Linux host" or "the Windows host". Real names live only in the local hosts table.
- Test behavior a caller can observe: exit code, output, and what is on disk. Use the test driver. Do not fake the command.
- Remove every session, worktree, branch, and file your unit created on a host, and check that they are gone.
- Never stop or restart a Rex server that the unit did not start. Sessions people are using live in the operator's server. The parity harness starts a server for each run and ends that one by its process id. Only units 5 and 6 may restart a tuios or herdr server, under the condition given with them.
- Until the switch, no existing caller moves to `lane`. The skills that units 35 to 37 add to this repo call `lane`; the copies outside the repo keep calling Workrex. Workrex stays installed and keeps running the lanes that build this.
- No pstack release is cut from `main` from the first lane unit's landing until gate 1 passes. A release would ship a `lane` that does not work yet, or skills that call it. The first release that contains it is cut after gate 1 passes.

## Clean-up pass

`lane worktrees --prune` runs the pass on demand over every worktree of the current project on each host it can reach. `lane worktrees --prune --lanes` is narrower: it covers every worktree of the project that has a Lane record, from any run, and leaves worktrees that something else created alone. The lane skills end each run with the narrower form.

Either way, the pass removes a worktree only when all of these hold:

- its branch is merged into the default branch, or its pull request is merged at that same commit;
- it has no modified and no untracked files;
- no agent is running in it;
- its last commit is at least as old as `cleanup.min_age`, one day by default;
- it is not marked to keep. `lane worktrees --keep <handle or path>` writes that mark into the worktree's own git directory, and `--no-keep` removes it.

It takes a worktree down with `removeLane`, the routine `lane remove` uses, so `pre_remove` hooks run, and it passes a `Target` with a null `lane` for a worktree with no record. It passes `checked: false`. So, unlike `lane remove`, which removes the tree the way Workrex does, it uses `git worktree remove` without `--force`, and git refuses a tree the checks missed. It deletes the branch with `git branch -d`. A squash merge leaves the branch outside the default branch's history, so `-d` refuses it; in that case alone, after confirming the pull request is merged at the branch's head commit, it passes `squashMerged`, and the branch goes with `git branch -D`. It logs each removal with the branch and commit. It takes no lock: two passes can run at once, and a removal that fails because another pass got there first counts as done. A `pre_remove` hook can then run twice on one worktree, as it does when a failed `remove` is rerun. It skips a host it cannot reach, and never treats an unreachable host's worktrees as gone.

## Roles

- **Overseer.** Owns this plan and files the issues. Creates the scratch repository for parity runs and sets `parity.repo` before unit 39 starts. Reviews and merges unit 1's landing, since every other unit builds on it. Runs both gates on real hosts, and answers questions.
- **Coordinator.** Starts a lane for every unit whose needs are on `main`, as many at once as the hosts can carry, and lands each lane's work. Each unit goes through `tackle`: one owner, an independent review of its pull request, and a landing step that does not wait on the repo owner.
- **Owner.** One agent per unit. It builds the unit and drives its pull request to merge-ready.
