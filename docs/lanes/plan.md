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
| `wait` | 0 | every lane reached the target status |
| `wait` | 1 | timeout |
| `wait` | 2 | unknown worktree |
| `wait` | 3 | the agent exited |
| `wait` | 4 | the agent stalled |
| `send` | 3 | the agent is waiting on a prompt |
| `send` | 4 | the target is ambiguous |
| `send` | 5 | no agent found |
| `send` | 6 | the send stalled |
| `send` | 7 | the agent is gone |
| `send` | 8 | the agent's status is unknown |
| `send` | 124 | timeout |

A lane's status is one of `working`, `waiting`, `done`, or `stalled`.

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
  base: string;            // the ref the branch was cut from, such as origin/main
  agent: string | null;    // agent profile name
  session: string | null;  // the driver's opaque reference to the lane's session; null when closed
  sentAt: string | null;   // ISO 8601; when `send` last submitted a turn. `wait` skips a state that is not newer
  createdAt: string;       // ISO 8601
};

/** One entry of the hosts table in the user's config. Local only, never committed. */
type Host = {
  os: "macos" | "linux" | "windows";
  projects: string;        // directory that holds project clones on that host
  rex?: string;            // what Rex calls this host
  tuios?: string;          // what tuios calls it
  herdr?: string;          // what herdr calls it
};

type DriverState = "idle" | "working" | "blocked" | "done" | "error" | "unknown";

/** One pane. An empty `argv` is the host's default shell. The fields after `argv` are the `panes` config keys. */
type Pane = { argv: string[]; name?: string; focus?: boolean; split?: "horizontal" | "vertical"; size?: number; percentage?: number; target?: number };

/** What `open` receives. A driver that cannot do a part of it does the nearest thing, and its file under docs/lanes/drivers/ says what. */
type OpenOpts = {
  name: string;                    // the window or session name
  cwd: string;
  env?: Record<string, string>;
  panes: Pane[];                   // at least one; the first is the lane's agent, or a shell when the lane has none
  mode: "window" | "session";      // a window in the caller's session, or a session of its own
  after?: "current" | "last";      // where a new window goes
  group?: "source-tab";            // lanes started from one tab share a session
  focus: boolean;                  // false leaves the caller's view where it is
};

/** How one agent CLI starts. `resolveAgent` returns it, and `startSession` turns it into the first pane. */
type AgentLaunch = {
  agent: string;                   // the profile's name, such as "claude"
  argv: string[];                  // the command line with no prompt
  prompt: string[] | null;         // arguments that carry a first prompt, with "{prompt}" where the text goes; null when the CLI takes none at start
};

/** What each multiplexer has to provide. `host` is the multiplexer's own name for the host, or null for this machine. */
interface LaneDriver {
  id: "rex" | "tuios" | "herdr" | "tmux";
  available(host: string | null): Promise<boolean>;
  /** Run to completion. Takes an argument list, never a shell string. */
  exec(host: string | null, argv: string[], opts: { cwd?: string; env?: Record<string, string>; timeoutMs?: number }): Promise<{ code: number; stdout: string; stderr: string }>;
  put(host: string | null, localPath: string, hostPath: string): Promise<void>;
  /** Opens the panes and returns the session reference of the first one. */
  open(host: string | null, opts: OpenOpts): Promise<string>;
  send(session: string, text: string, opts: { submit: boolean }): Promise<void>;
  keys(session: string, keys: string[]): Promise<void>;
  capture(session: string, opts: { lines?: number }): Promise<string>;
  /** `updatedAt` is ISO 8601: when the state last changed, as closely as the multiplexer can tell. The driver's doc says how closely. */
  status(session: string): Promise<{ state: DriverState; updatedAt: string; app?: string } | null>;
  /** Calls onChange on every status change. A driver with an event stream subscribes; one without polls. */
  watch(session: string, onChange: (state: DriverState) => void, signal: AbortSignal): Promise<void>;
  alive(session: string): Promise<boolean>;
  rename(session: string, name: string): Promise<void>;
  focus(session: string): Promise<void>;                        // brings the session to the front
  /** Closes what `open` made, with every pane in it. Given a reference from `split`, closes that one pane. */
  close(session: string): Promise<void>;
  /** True when the caller runs inside that session, in any of its panes. */
  isCurrent(session: string): Promise<boolean>;
  /** Opens one more pane beside the session's first pane and returns the new pane's reference. Every method that takes a session takes it too. */
  split(session: string, pane: Pane & { cwd: string; env?: Record<string, string> }): Promise<string>;
  /** The session reference for a window or pane the multiplexer already has, from the multiplexer's own id for it; null when there is none. */
  adopt(host: string | null, nativeId: string): Promise<string | null>;
}

/** Where a lane is. One small file per lane, on the machine that created it, under `pointers/` in the state directory. */
type Pointer = { handle: string; project: string; host: string; mux: Lane["mux"]; worktree: string };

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
  config(): Promise<Config>;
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
  setup: string[][];               // argument lists run first, in a fresh temp repository; a leading "{tool}" runs the tool under test
  argv: string[];                  // arguments after the tool name; "{host}" becomes the host under test
                                   // in both, "{prefix}" becomes the run's prefix; every handle and branch a case creates starts with it
  compare: Array<"exit" | "stdout" | "json" | "worktrees" | "branches" | "files" | "session">;
  expectedDifference?: string;     // the reason, for a Workrex bug that lane does not copy
};
```

Rules that follow from the shapes:

- git on another host runs through `driver.exec`. The tool opens no ssh connection of its own.
- A library refuses by throwing a `LaneError`. It never prints and never exits. `cli.mjs` catches the error, prints its message to standard error, and returns `EXIT[kind]`. A command whose codes differ, as `wait`'s do in the table above, catches the error and returns its own. Anything else thrown is a bug: `cli.mjs` prints it and returns 1. Both names live in `errors.mjs`, which unit 1 writes whole. A library never writes an exit code.
- A host has `git`, `gh`, and `node` on the path that `exec` sees. Each probe checks that on every host and records what it finds.
- A driver method that takes a host takes the multiplexer's own name for it. `context.hostName(lane.host, lane.mux)` is the one place that looks it up.
- A library runs a command, reads a file, and writes a file through an `Io`, on this machine and on any other. `context.mjs` implements `Io` once. A command gets one from the context: `context.local` for this machine, and `context.ioFor(lane.host, lane.mux)` for a lane.
- No command builds a shell string. Windows paths and PowerShell make that unsafe. The one exception is text the user wrote as shell: a hook, or a pane's command in the config. It runs whole, through `io.shellArgv(text)`, and values reach it as environment variables.
- A brief reaches a host as a file. `placeBrief` in `session.mjs` is the one way: it puts the file under `.lane/` in the worktree through `io.put`, adds `.lane/` to the repository's `info/exclude`, and returns one fixed sentence that names the file. A brief's text is never a command-line argument. `startSession` puts the sentence where `AgentLaunch.prompt` says, or sends it once the agent is up when `prompt` is null. `send` uses `placeBrief` for input from a file, from standard input, or with more than one line.
- Lane state lives with the lane: the Lane record is the truth. The machine that creates a lane also keeps a Pointer to it, under the state directory, `context.dirs.state`. A pointer is an index. Nothing locks it, and it is dropped when its worktree is gone. Under the state directory, `pointers/` belongs to `lanes.mjs`, and `runs/` belongs to the `run` command, which keeps one directory per run there. Nothing else is kept there.
- `findLane(context, name)` in `lanes.mjs` is the one way a command turns a name into a Lane. A name is a handle, `project:handle`, or a session reference. No name means the lane whose worktree holds `context.cwd`. It looks at the current project's lanes on this machine, then at the current project's pointers, then at other projects' pointers. It reads a record through `context.ioFor(pointer.host, pointer.mux)`. No match is a `LaneError` of kind `notFound`, and more than one is `ambiguous`.
- `allLanes(context, { project })` in `lanes.mjs` is the one way a command lists lanes on every host: the lanes on this machine and every pointer, each read through its own `Io`. It reports a host it cannot reach and never treats that host's lanes as gone. `list`, `status`, `wait`, `reap-agents`, and `resurrect` use it.
- A lane is managed from the machine that created it. A record is this machine's own when it is on this machine's disk with `host: "local"`, or on another host's disk with that host's name. Any other record is foreign: another machine wrote it, and its session reference means nothing here. `listLanes` marks it. `findLane` and `allLanes` leave a foreign lane out. `lane worktrees` lists it as managed elsewhere, writes no pointer for it, and its clean-up pass leaves it to the machine that manages it.
- `close` and a teardown write `session: null` into the Lane record. `resurrect` reopens only a lane whose record still names a session that `driver.alive` reports dead: one that ended without `lane` closing it, as after a server restart. `reap-agents` exits an idle agent with keys and leaves its session, so the record keeps it.
- `add` writes the pointer. Taking a lane down removes it, through `context.local`, whatever host the lane is on. `lane worktrees` writes one for each lane it finds that has none.
- A lane has one agent, and its session reference points at that agent's pane. `add` with several agents, a count, or `--foreach` makes one lane for each.
- `send` writes the time into the Lane record as `sentAt`, with `writeLane`. `wait` passes it to `waitFor` as `since`, and `waitFor` skips a state whose `updatedAt` is not after it. So a `wait` right after a `send` does not return the last turn's `done`. The mark lapses when Workrex's does (`src/state/sent.rs`). Only the Lane record holds it, so a rename cannot orphan it.
- A handle and a branch are unique per project across hosts. `add` and `rename` call `assertFree` from `lanes.mjs` before they create anything.
- On another host, a project's clone is at `clonePath(host, project)`: `<Host.projects>/<name>` for the project `owner/name`. `cloneIfMissing` refuses a directory there that holds another repository. `add` and `lane worktrees` both call `clonePath`; neither builds the path.
- `rename`, `path`, and `run` refuse a lane on another host, as Workrex does (`reject_remote` in `src/cli.rs`). Each calls `requireLocal` from `lanes.mjs`, so the refusal is one message.
- Work on another host comes home through GitHub. `bringHome` in `git.mjs` pushes the lane's branch from its host and fetches it here. It refuses a worktree with modified or untracked files and lists them. `merge` of a lane on another host and `remote pull` both use it. After a merge, `merge` deletes from GitHub a branch that `bringHome` created there. `rebase` of such a lane rebases onto the base as GitHub has it.
- One routine takes a lane down: `removeLane` in `teardown.mjs`. When `driver.isCurrent(lane.session)` is true, the caller sits in the session it is about to close. `removeLane` then hands the rest to `_teardown`, a detached child, as Workrex hands it to its deferred worker. That also covers Windows, which does not remove a directory a shell still sits in.
- Three commands are hidden. `_exec` (unit 23) runs in the pane that `run` opens with `driver.split`: it runs the command and records its output and exit code under `runs/`. `_complete` (unit 27) is what the completion scripts call for handles and branches. `_teardown` (unit 43) is the detached child above. Each is a file under `commands/` whose `Command` has `hidden: true`, and each is started with `context.self`. `cli.mjs` dispatches a hidden command and leaves it out of help, completions, the inventory, and the command count. A unit adds no other hidden command without an issue.
- `add`, `open`, and `resurrect` bring the new window to the front unless the caller asks for the background. `OpenOpts.focus` and `driver.focus` are the only ways the view moves.
- `lane` prints no progress spinner. Its output is the same on a terminal and in a pipe.
- A session reference is opaque to callers and carries its host. That is why the methods after `open` take no host.
- A command that acts on an existing lane takes its driver from `context.driverFor(lane.mux)`. `add`, `open`, `worktrees`, and `remote` have no lane to read it from, so they choose a multiplexer through `drivers/select.mjs`. `drivers/index.mjs` maps an id to its driver file. A test passes a context whose `driverFor` returns the test driver.
- The tmux driver's `available(host)` is false for every host but the local machine.
- The GitHub-only rule is about other hosts. A lane on the local machine is a worktree of the repository it was started in: it needs no `origin`, and its base can be any local ref. `ensurePushed` and `cloneIfMissing` run only for a lane on another host.
- A parity case with `{host}` in it runs only against another host. There, the temp repository is a fresh clone of the scratch repository that the `parity.repo` config key names, so the host can fetch the base from GitHub. The harness never pushes to it, and never runs a case in a project's real clone. A command under test can push a branch there when it brings a lane home; the harness deletes every branch that carries the run's prefix at the end. It runs `scripts/lane.mjs` from its own checkout, not the launcher.
- Parity runs share nothing. Each run gives `lane` config and state directories of its own, through `XDG_CONFIG_HOME` and `XDG_STATE_HOME`, and replaces `{prefix}` in every case with the run's prefix. A run against another host also gets a hosts table whose `projects` directory is the run's own. So two runs never share a clone, a pointer, a handle, or a session name, and a run compares only the worktrees and branches that carry its prefix.
- A command that is not built yet prints `not implemented` and returns 70. The parity harness and the inventory check report that as `missing`.
- `status.mjs` maps `DriverState` to a lane status in one place: `working` is `working`, `blocked` is `waiting`, and `done` is `done`. `idle` after `working` counts as `done`, because some agents never report `done`. `working` with no change past the stall threshold is `stalled`. A missing or `unknown` state is a `LaneError` of kind `unknownStatus` (`send` exit 8). `docs/lanes/parity/lib-status.md` settles `error` and `idle` before any work from what Workrex does.

### Names and config

- The config directory is `$XDG_CONFIG_HOME/lane`, `~/.config/lane/` by default. The state directory is `$XDG_STATE_HOME/lane`, `~/.local/state/lane/` by default. Workrex finds its own the same way, and like Workrex, `lane` ignores a value that is not an absolute path. `context.mjs` works both out once, as `context.dirs`.
- The user config is `config.yaml` in the config directory. The project config is `.lane.yaml` at the repo root.
- Every key Workrex reads keeps its name and its meaning, unless `docs/lanes/parity/lib-config.md` marks it `drop`.
- Every variable a hook receives keeps its name with a new prefix: `WORKREX_<NAME>` becomes `LANE_<NAME>`, with the same value. `WORKREX_CONFIG_DIR` is one of them, so it becomes `LANE_CONFIG_DIR`. `hooks.mjs` is the one place that builds them.
- The `Config` type lives in `config.mjs`, and unit 7 owns it. A unit that reads a config key needs unit 7. Functions outside commands take the values they need as arguments.
- The tool runs under Node with no install step, like the other shipped scripts. Node ships no YAML parser, so unit 1 vendors one under `scripts/vendor/`. Everything else imports `parseYaml` from `scripts/lib/yaml.mjs`.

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
  scripts/lib/errors.mjs        LaneError and EXIT
  scripts/lib/context.mjs       the default Context: Io for this machine and for a host; the config and state directories
  scripts/lib/yaml.mjs          parseYaml, the only importer of the vendored parser
  scripts/lib/config.mjs        user config, project config, hosts table; the Config type
  scripts/lib/git.mjs           worktree and branch operations; bringing a branch home from another host
  scripts/lib/lanes.mjs         Lane records, pointers, finding one lane, listing all lanes, and the naming rules
  scripts/lib/github.mjs        pull request lookups
  scripts/lib/status.mjs        driver states to lane statuses; wait logic; elapsed-time text
  scripts/lib/agents.mjs        turns an agent profile into an AgentLaunch, with resume and fork
  scripts/lib/trust.mjs         grants and forgets folder trust for each agent CLI
  scripts/lib/hooks.mjs         runs post_create, pre_remove, and pre_merge hooks with the LANE_ variables
  scripts/lib/files.mjs         copies and links the files a project lists
  scripts/lib/teardown.mjs      takes a lane down: hook, session, trust, worktree, branch, pointer
  scripts/lib/session.mjs       starts a lane's session: builds OpenOpts, places the brief
  scripts/lib/brief.mjs         loads a brief or a prompt from text, a file, or standard input; the flags that give one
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
| Worktrees, branches, base resolution, the GitHub-only checks; bringing a branch home from another host | `git/`, `remote/homecoming.rs` | `git.mjs` | 8 |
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
| Loading a brief or a prompt, and the flags that give one, for `add`, `open`, and `send` | `prompt.rs`, `workflow/prompt_loader.rs`, `command/args.rs` | `brief.mjs` | 42 |

Shared in Workrex and not carried, so they get no file: `sandbox/`, `command/sidebar/`, `command/dashboard/`, `spinner.rs`, `nerdfont.rs`, `gitlab.rs`, `markdown.rs`, `bin_name.rs`, `main.rs`, and `remote/siblings.rs`. `remote/node/` is the program Workrex runs on a host; `lane` runs none there, so apart from the three files in the table it is not carried. `state/reported.rs` holds the status that agent hooks report; `lane` takes status from the driver. `workflow/rename.rs` serves `rename` alone.

The script follows calls from each command's own file. It does not read `src/cli.rs`, where dispatch-time checks live, so each command's parity file covers its arm there.

### Exports

Unit 1 writes each file below as a stub that exports these names. The unit beside a file fills it in. Every caller of a library starts after the library lands, so the library's unit settles the parts of a signature that are not typed here, and its callers read the real code. A unit may add an export to its own file. It does not rename or remove a name listed here, and it does not change what is typed here: units that run side by side depend on it.

```ts
// config.mjs, unit 7. `Config` is unit 7's type.
loadConfig(local: Io, opts: { configDir: string; repoRoot: string | null }): Promise<Config>
hostFor(config: Config, name: string): Host | null                    // null for "local"

// git.mjs, unit 8. The Io is bound to the machine the repository is on.
repoRoot, defaultBranch, resolveBase, worktreeList, worktreeAdd, branchList
worktreeRemove(io: Io, repo: string, opts: { path: string; force: boolean }): Promise<void>     // no --force unless `force`
branchDelete(io: Io, repo: string, opts: { branch: string; force: boolean }): Promise<void>     // -d, or -D when `force`
isMerged(io: Io, repo: string, opts: { branch: string; into: string }): Promise<boolean>
isClean(io: Io, worktree: string): Promise<{ staged: string[]; unstaged: string[]; untracked: string[] }>
ensurePushed(io: Io, repo: string, ref: string): Promise<void>        // throws a LaneError that names the ref to push
cloneIfMissing(io: Io, opts: { path: string; project: string }): Promise<void>
bringHome(hostIo: Io, local: Io, opts: { hostWorktree: string; localRepo: string; branch: string }): Promise<{ created: boolean }>
dropRemoteBranch(io: Io, repo: string, branch: string): Promise<void>

// lanes.mjs, unit 8
readLane(io: Io, worktree: string): Promise<Lane | null>
writeLane(io: Io, lane: Lane): Promise<void>
listLanes(io: Io, repo: string, opts: { host: string }): Promise<Array<{ worktree: string; branch: string | null; lane: Lane | null; foreign: boolean }>>
                                                                      // `host` is "local" or the hosts-table key the Io is bound to; `lane` is null for a worktree with no record
findLane(context: Context, name: string | null): Promise<Lane>         // throws `notFound` or `ambiguous`
allLanes(context: Context, opts: { project?: string }): Promise<{ lanes: Lane[]; unreachable: string[] }>
knownHandles(context: Context): Promise<string[]>                     // from this machine's files only; never reaches a host
assertFree(context: Context, opts: { project: string; handle: string; branch: string }): Promise<void>
requireLocal(lane: Lane, command: string): void                       // throws the refusal for a lane on another host
writePointer(context: Context, lane: Lane): Promise<void>
removePointer(context: Context, lane: Pick<Lane, "project" | "handle">): Promise<void>
projectOf(io: Io, repo: string): Promise<string>
clonePath(host: Host, project: string): string
deriveHandle, branchName, worktreePath, sessionName                   // pure naming rules

// github.mjs, unit 44
prForBranch(io: Io, opts: { cwd: string; branch: string }): Promise<Pr | null>
prByNumber(io: Io, opts: { cwd: string; number: number }): Promise<Pr | null>
// Pr = { number: number; state: "open" | "merged" | "closed"; branch: string; head: string; mergeCommit: string | null; fork: boolean }

// status.mjs, unit 9
laneStatus(observation, thresholds, now): "working" | "waiting" | "done" | "stalled"
waitFor(driver: LaneDriver, session: string, opts: { status: string; timeoutMs?: number; since: string | null; signal?: AbortSignal }): Promise<"reached" | "timeout" | "gone" | "stalled">   // for one session
formatElapsed(ms: number): string

// agents.mjs and trust.mjs, unit 10
resolveAgent(profiles, name: string, opts: { resume?: boolean; fork?: boolean }): AgentLaunch
preapprove(io: Io, opts: { agent: string; worktree: string }): Promise<void>
forgetTrust(io: Io, opts: { agent: string; worktree: string }): Promise<void>

// drivers/select.mjs, unit 11
selectDriver(context: Context, opts: { mux?: string; host: string }): Promise<LaneDriver>

// hooks.mjs and files.mjs, unit 41
runHooks(io: Io, opts: { kind: "post_create" | "pre_remove" | "pre_merge"; hooks: string[]; vars: Record<string, string>; cwd: string }): Promise<void>
syncFiles(io: Io, opts: { from: string; to: string; copy: string[]; symlink: string[] }): Promise<void>

// session.mjs and brief.mjs, unit 42
startSession(driver: LaneDriver, io: Io, opts: { host: string | null; name: string; cwd: string; launch: AgentLaunch | null; brief: string | null; layout; env?: Record<string, string>; focus: boolean }): Promise<string>
placeBrief(io: Io, opts: { worktree: string; file: string; now: Date }): Promise<string>     // the sentence that names the placed file
loadBrief(opts: { text?: string; file?: string; stdin?: boolean; editor?: boolean }): Promise<string | null>   // a local file path
briefFlags                                                            // the flag-table entries for giving a brief

// teardown.mjs, unit 43
removeLane(context: Context, lane: Lane, opts: { hooks: boolean; force: boolean; keepBranch: boolean; forceBranch: boolean }): Promise<void>
closeSession(context: Context, lane: Lane): Promise<void>

// drivers/rex.mjs, tuios.mjs, herdr.mjs, tmux.mjs: units 12, 13, 14, 38
createDriver(): LaneDriver

// `layout` and `profiles` above are parts of `Config`, under the key names Workrex's own config has, so units 7, 10, and 42 agree without waiting on each other.

// Written in full by unit 1: cli.mjs, context.mjs, errors.mjs, yaml.mjs, drivers/contract.mjs, drivers/index.mjs, drivers/test.mjs
main, loadCommands, parseArgs, defaultContext, LaneError, EXIT, parseYaml, DRIVER_METHODS, assertDriver, conformance, loadDriver, createTestDriver
```

## Built to run in parallel

The work is cut so that any two units that are ready can run at the same time without touching the same file.

- **One owner per file.** The dependency tables name the files each unit owns. A unit edits only its own files. It may add a file beside them, under its own name.
- **The scaffold fixes every name once.** Unit 1 creates the tree: every library and command file as a stub that exports the names under "Exports", the command scan, the driver contract, and the test driver. Later units fill in files that already exist. What units that run side by side must agree on is typed, under "Data shapes" and "Exports".
- **No central list to edit.** Commands, parity cases, and probes are found by scanning a directory. Adding one is adding a file.
- **No registry to edit.** The lane tool is port-only: none of its files exists upstream, so none has an entry in `tools/forks.json`. An entry for a path that is not a fork fails the sync check.
- **No generated file to regenerate.** Measured on this repo: adding or editing a file inside an existing skill changes no generated file. Adding a skill changes three shared things: the slash-command table in `docs/reference.md`, the skill counts on line 7 of that file, which a test checks, and the Muse plugin manifest. Only unit 1 and units 35 to 37 add a skill.
- **A signature changes in one place.** A unit that needs a different signature opens a separate pull request against `types.mjs` or the stub, and that pull request lands before the unit continues. After it lands, every open pull request merges `main` before it lands.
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
| B | 1 is on `main` | 7, 8, 9, 10, 11, 15, 34, 38, 41, 42, 44; 12 when 4 lands; 13 when 5 lands; 14 when 6 lands; 27 when 3 and 8 land; 39 when 3, 7, and 12 land; 43 when 8, 10, and 41 land |
| C | 7 is on `main` | 16 when 3, 8 to 11, and 41 to 44 land; 17 when 3, 8, and 43 land; 18 when 3, 8, 10, 11, 41, and 42 land; 19 when 3, 8, 9, and 44 land; 20 when 3, 8, 41, and 43 land; 21 when 3, 8, and 41 land; 22, 24 when 3, 8, and 9 land; 23 when 3, 8, 9, and 42 land; 25 when 3 lands; 26 when 3, 8, 10, 11, and 41 to 43 land; 28 when 8, 9, 11, 43, and 44 land; 29 when 8 and 9 land |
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

A verdict is `carry` (`lane` does the same), `rex-only` (it only means something under Rex; say what the other drivers do instead), or `drop` (it serves the sidebar, the dashboard, the sandbox, or a Workrex binary on another machine; give the reason).

## Units

`Needs` lists the units that must be on `main` first. Units with the same needs run at the same time.

### Foundations (6 units, no dependencies)

| # | Unit | Owns | Needs |
|---|---|---|---|
| 1 | Scaffold | the `skills/lane/` tree as stubs, with `cli.mjs`, `types.mjs`, `context.mjs`, `yaml.mjs` and the vendored parser, `drivers/contract.mjs`, `drivers/index.mjs`, `drivers/test.mjs`; `tests/lane-scaffold.test.mjs`; the skill's row and the counts in `docs/reference.md`; the Muse manifest; the parser's `NOTICE.md` entry | none |
| 2 | Help captures and the inventory check | `tools/lane-inventory.mjs`, the committed `--help` captures, `tests/lane-inventory.test.mjs`, `docs/lanes/parity/not-carried.md` | none |
| 3 | Parity harness | `tools/lane-parity.mjs`, the case loader, the stub agent, `tests/lane-parity.test.mjs` | none |
| 4 | Rex probe | `tools/lane-probe/rex.mjs`, `docs/lanes/drivers/rex.md` | none |
| 5 | tuios on every host, and its probe | `tools/lane-probe/tuios.mjs`, `docs/lanes/drivers/tuios.md` | none |
| 6 | herdr on every host, and its probe | `tools/lane-probe/herdr.mjs`, `docs/lanes/drivers/herdr.md` | none |

The inventory check reads the committed captures and reports each flag that no parity file covers. A command with no parity file yet reports `missing`. With `--strict`, which gate 1 uses, `missing` fails.

Units 5 and 6 put every machine on one release of their multiplexer. They may restart a tuios or herdr server to change its release only when it has no sessions. Otherwise they report that host to the overseer and go on with the others.

### Libraries and drivers (14 units)

Each library unit also owns one test file, `tests/lane-lib-<name>.test.mjs`, and one parity file, `docs/lanes/parity/lib-<name>.md`, with the name its issue gives. Each driver unit also owns `tests/lane-driver-<name>.test.mjs`.

| # | Unit | Owns | Needs |
|---|---|---|---|
| 7 | Config: user config, project config, hosts table | `config.mjs` | 1 |
| 8 | Lane records and git: records, pointers, finding and listing lanes, naming, worktrees, branches, base-branch resolution, the GitHub-only rule, bringing a branch home | `lanes.mjs`, `git.mjs` | 1 |
| 9 | Status and wait: the state mapping, stall detection, waiting past the last `send`, elapsed-time text | `status.mjs` | 1 |
| 10 | Agent CLIs: launch lines and folder trust | `agents.mjs`, `trust.mjs` | 1 |
| 41 | Hooks and file sync | `hooks.mjs`, `files.mjs` | 1 |
| 42 | Session start and briefs | `session.mjs`, `brief.mjs` | 1 |
| 43 | Teardown | `teardown.mjs`, `commands/_teardown.mjs` | 1, 8, 10, 41 |
| 44 | Pull request lookups | `github.mjs` | 1 |
| 11 | Driver choice and `--mux` | `drivers/select.mjs`, `tests/lane-select.test.mjs` | 1 |
| 12 | Rex driver | `drivers/rex.mjs`; adds to `docs/lanes/drivers/rex.md` | 1, 4 |
| 13 | tuios driver | `drivers/tuios.mjs`; adds to `docs/lanes/drivers/tuios.md` | 1, 5 |
| 14 | herdr driver | `drivers/herdr.mjs`; adds to `docs/lanes/drivers/herdr.md` | 1, 6 |
| 38 | tmux driver, local lanes only | `drivers/tmux.mjs` | 1 |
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
| 20 | `merge`, `rebase` | 3, 7, 8, 41, 43 |
| 21 | `sync-files`, `init` | 3, 7, 8, 41 |
| 22 | `status`, `capture`, `shell` | 3, 7, 8, 9 |
| 23 | `send`, `run`, and the hidden `_exec` | 3, 7, 8, 9, 42 |
| 24 | `wait`, `reap-agents` | 3, 7, 8, 9 |
| 25 | `config` | 3, 7 |
| 26 | `remote` | 3, 7, 8, 10, 11, 41, 42, 43 |
| 27 | `completions`, and the hidden `_complete` | 1, 3, 8 |
| 28 | `worktrees` and the clean-up pass | 7, 8, 9, 11, 43, 44 |
| 29 | `migrate` | 7, 8, 9 |

The table under "What commands share" names the file for each routine that more than one command uses. A command calls it and does not write its own. `config` and `remote` model their subcommands with the `subcommands` field. `remote pull` brings a lane home from another host, so unit 26 needs the libraries that `add` and `remove` use.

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

- **Gate 1, parity.** `tools/lane-parity.mjs` runs every carried-over command through Workrex and through `lane` on each host and compares exit code, output, and disk state. tuios, herdr, and tmux have no Workrex to compare with, so they are compared with the Rex driver. tmux runs on the controller only. The Windows host is compared with Workrex's result on the Linux host. A difference that is a Workrex bug is listed and not copied. Gate 1 opens when units 1 to 44 are on `main`.
- **Gate 2, overnight.** The switch units run unattended on other hosts, through the new tool. Their landings wait. The gate passes when every one is approved with no manual rescue.

The switch lands on `main` only after gate 2 passes, so callers switch only after both gates. Then `lane migrate` runs on each host, copies of the lane skills outside the repo are removed, a search of each host for the old name comes back empty, the migrate command is deleted, and the owner gets one message with the evidence from both gates.

## Rules for every unit

- Edit only the files your unit owns. Units 1 to 44 edit no file that upstream owns. Upstream is the repository `tools/upstream.json` names, whose files `tools/sync.mjs` rewrites. A switch unit edits only the lines that name Workrex.
- A pull request that changes skill behavior adds a `changes/<slug>.md` fragment. It leaves `VERSION` and `CHANGES.md` alone.
- Before pushing: `bun install --frozen-lockfile` at the root and in `plugins/`, `bun tools/generate.mjs`, and `bun test tests/`. The lane tree has no typecheck step. Its tests are its check.
- This repo is public. Issues, pull requests, commits, docs, tests, and fixtures name no machine, no account, no home directory, and no private project. Write "the Linux host" or "the Windows host". Real names live only in the local hosts table.
- Test behavior a caller can observe: exit code, output, and what is on disk. Use the test driver. Do not fake the command.
- Remove every session, worktree, branch, and file your unit created on a host, and check that they are gone.
- Never stop or restart a Rex server. Sessions people are using live in it. Only units 5 and 6 may restart a tuios or herdr server, under the condition given with them.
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

It takes a worktree down with the routine `lane remove` uses, so `pre_remove` hooks run. It uses `git worktree remove` without `--force`, so git refuses a tree the checks missed. It deletes the branch with `git branch -d`. A squash merge leaves the branch outside the default branch's history, so `-d` refuses it; in that case alone, after confirming the pull request is merged at the branch's head commit, it uses `git branch -D`. It logs each removal with the branch and commit. It takes a lock per host, skips a host it cannot reach, and never treats an unreachable host's worktrees as gone.

## Roles

- **Overseer.** Owns this plan and files the issues. Creates the scratch repository for parity runs and sets `parity.repo` before unit 39 starts. Reviews and merges unit 1's landing, since every other unit builds on it. Runs both gates on real hosts, and answers questions.
- **Coordinator.** Starts a lane for every unit whose needs are on `main`, as many at once as the hosts can carry, and lands each lane's work. Each unit goes through `tackle`: one owner, an independent review of its pull request, and a landing step that does not wait on the repo owner.
- **Owner.** One agent per unit. It builds the unit and drives its pull request to merge-ready.
