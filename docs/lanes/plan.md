# Lane tool plan

The lane tool replaces Workrex. It is a command, `lane`, that creates a git worktree for a branch, starts an agent in it on this machine or another one, and lets a coordinator send to it, wait on it, read it, and remove it. It ships inside the pstack plugin and works through Rex, tuios, or herdr.

This document is the plan of record. A unit that needs to change it does so in its own pull request and says why.

Terms in bold below are defined in [CONTEXT.md](../../CONTEXT.md): **Lane**, **Host**, **Lane driver**, **Coordinator**, **Brief**.

## Why

Workrex is a separate Rust binary with its own releases. Every change needs a release, a tag, and an update on each machine. About 38% of its code is a sidebar, a dashboard, and a container sandbox that go unused. It works only on Rex, and it has no Windows build. A prototype showed that the lane lifecycle needs only the multiplexer's own command line and git.

## Decisions

| # | Topic | Decision |
|---|---|---|
| 1 | Multiplexers | One driver contract. Rex, tuios, and herdr drivers all ship in v1. tmux stays local-only and refuses a remote lane. See [decision 0001](../decisions/0001-one-lane-contract-three-drivers.md). |
| 2 | Packaging | A walled-off component inside the pstack plugin. It edits no upstream-owned file. See [decision 0003](../decisions/0003-lane-ships-inside-the-plugin.md). |
| 3 | Command | A new command, `lane`, with Workrex's commands, flags, and exit codes. People type it by hand and agents call it. No `workrex` shim. |
| 4 | Code transport | GitHub only. A base that is not on the remote is refused. See [decision 0002](../decisions/0002-github-is-the-only-code-path.md). |
| 5 | Delivery | Issues in waves. Each pull request gets an independent review. No merge waits on the owner. The overseer checks each wave on real machines before the next wave starts. |
| 6 | Servers | tuios and herdr servers are installed on every **Host**, at one release each. |
| 7 | Driver choice | A lane opens in the multiplexer the **Coordinator** sits in. `--mux` overrides. If that multiplexer has no server on the target host, the command refuses and lists the ones that do. |
| 8 | Windows | Native Windows is a v1 host, tested through all three drivers. A driver that cannot work there is reported with the reason, never skipped quietly. |
| 9 | Lane skills | The `tackle`, `coordinator`, and `remote-lanes` skills move into this repo. They name no machine and no account. The `lane` skill replaces the `workrex` skill. Copies of these skills outside the repo are removed at the switch. |
| 10 | Scope | 21 commands carry over. pstack's own setup and update cover 5. The sidebar, dashboard, and sandbox are not rebuilt. |
| 11 | Install | A launcher on `PATH` runs the copy inside the newest pstack install on the machine. The tool has no release of its own. |
| 12 | Old config | `lane migrate` runs once per machine. It converts the user config and each project's `.workrex.yaml`, renames the `WORKREX_*` variables that hooks use, and adopts local worktrees. It refuses a lane that is mid-run and lists it instead. |
| 13 | Bar for the switch | A parity run against Workrex on every host, then one real overnight run through the new tool. The owner gets one message with the evidence. |
| 14 | Stale worktrees | `lane worktrees` lists them across hosts and removes nothing. `lane worktrees --prune` and the end-of-run pass remove merged-and-clean ones without confirmation. |
| 15 | Clean-up trigger | The lane skills end every run with a clean-up pass. No background job is installed. |

## Commands

Carried over, with the same flags and exit codes:

- Worktrees: `add`, `remove` (`rm`), `rename`, `merge`, `rebase`, `open`, `close`, `resurrect`, `list` (`ls`), `path`, `sync-files`
- Agents: `status`, `send`, `capture`, `wait`, `run`, `reap-agents`
- Setup: `init`, `config`, `remote`, `completions`

New: `worktrees` (the cross-host report; `--prune` runs the clean-up pass) and `migrate`.

Not carried over: `dashboard`, `sidebar`, `sandbox`. Covered by pstack: `setup`, `update`, `docs`, `changelog`, `claude`.

`docs/lanes/parity.md` is the source of truth for each flag, each exit code, each output format, and each behavior that no flag shows. Wave 1 writes it from the Workrex source. Where this plan and that table disagree, the table wins.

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
  handle: string;          // the name callers pass; unique per project on a host
  project: string;         // "owner/name", read from the origin URL
  host: string;            // a key of the hosts table, or "local"
  mux: "rex" | "tuios" | "herdr" | "tmux";
  worktree: string;        // absolute path on the host, forward slashes on every OS
  branch: string;
  base: string;            // the ref the branch was cut from, such as origin/main
  agent: string | null;    // agent profile name
  session: string | null;  // the driver's opaque reference to the lane's session; null when closed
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

/** What each multiplexer has to provide. `host` is the multiplexer's own name for the host, or null for this machine. */
interface LaneDriver {
  id: "rex" | "tuios" | "herdr";
  available(host: string | null): Promise<boolean>;
  /** Run to completion. Takes an argument list, never a shell string. */
  exec(host: string | null, argv: string[], opts: { cwd?: string; timeoutMs?: number }): Promise<{ code: number; stdout: string; stderr: string }>;
  put(host: string | null, localPath: string, hostPath: string): Promise<void>;
  open(host: string | null, opts: { name: string; cwd: string; argv: string[]; layout?: unknown }): Promise<string>;
  send(session: string, text: string, opts: { submit: boolean }): Promise<void>;
  keys(session: string, keys: string[]): Promise<void>;
  capture(session: string, opts: { lines?: number }): Promise<string>;
  status(session: string): Promise<{ state: DriverState; app?: string; updatedAt?: string } | null>;
  /** Calls onChange on every status change. A driver with an event stream subscribes; one without polls. */
  watch(session: string, onChange: (state: DriverState) => void, signal: AbortSignal): Promise<void>;
  alive(session: string): Promise<boolean>;
  rename(session: string, name: string): Promise<void>;
  close(session: string): Promise<void>;
}
```

Rules that follow from the shapes:

- git on another host runs through `driver.exec`. The tool opens no ssh connection of its own.
- A brief reaches a host through `driver.put`, as a file. It is never a command-line argument.
- No command builds a shell string. Windows paths and PowerShell make that unsafe.
- Lane state lives with the lane. There is no global registry to lock or to drift.
- A session reference is opaque to callers and carries its host. That is why the methods after `open` take no host.
- `status.mjs` maps `DriverState` to a lane status in one place: `working` is `working`, `blocked` is `waiting`, and `done` is `done`. `idle` after `working` counts as `done`, because some agents never report `done`. `working` with no change past the stall threshold is `stalled`. A missing or `unknown` state is the unknown-status error (`send` exit 8). `docs/lanes/parity.md` settles `error` and `idle` before any work from what Workrex does.

## Layout

```text
plugins/pstack/skills/lane/
  SKILL.md                      how an agent uses the command
  scripts/lane.mjs              entry point
  scripts/lib/cli.mjs           command table: name, flags, handler
  scripts/lib/config.mjs        user config, project config, hosts table
  scripts/lib/git.mjs           worktree operations through driver.exec
  scripts/lib/lanes.mjs         reads and writes Lane records
  scripts/lib/status.mjs        driver states to lane statuses; wait logic; exit codes
  scripts/lib/trust.mjs         pre-approves a new worktree folder for each agent CLI
  scripts/lib/commands/         one file per command
  scripts/lib/drivers/          contract.mjs, rex.mjs, tuios.mjs, herdr.mjs
tests/lane-*.test.mjs
tools/lane-parity.mjs           runs one case through workrex and through lane, and compares
docs/lanes/                     this plan, parity.md, drivers.md
```

`pane-agent.mjs` keeps its own multiplexer table until wave 4. That wave moves its backends onto the drivers, so the repo has one multiplexer layer. Units that touch `pane-agent.mjs` run one at a time.

## Rules for every unit

- Add files; do not edit upstream-owned files. Declare each new file under `plugins/pstack/` in `tools/forks.json`.
- A pull request that changes skill behavior adds a `changes/<slug>.md` fragment. It leaves `VERSION` and `CHANGES.md` alone.
- Before pushing: `bun install --frozen-lockfile` at the root and in `plugins/`, `bun tools/generate.mjs`, `bun test tests/`, and `bun run typecheck` for script changes.
- This repo is public. Issues, pull requests, commits, docs, tests, and fixtures name no machine, no account, no home directory, and no private project. Write "the Linux host" or "the Windows host". Real names live only in the local hosts table.
- Test behavior a caller can observe: exit code, output, and what is on disk. Fake the driver, not the command.
- A unit that needs a real host uses one host at a time and removes every session, worktree, and branch it created there.
- Until the switch in wave 7, no existing caller moves to `lane`. The skills that wave 5 adds to this repo call `lane`; the copies outside the repo keep calling Workrex. Workrex stays installed and keeps running the lanes that build this.

## Waves

Each wave ends in a check that the overseer runs on real hosts. The next wave's issues are filed after that check passes.

1. **Ground truth.** Write `docs/lanes/parity.md` from the Workrex source. Build `tools/lane-parity.mjs`. Install tuios and herdr on every host at one release, probe what each multiplexer can do on each host, and write `docs/lanes/drivers.md`.
2. **Core on Rex, local.** Command table, config, hosts table, and launcher. The driver contract, a conformance suite, and the Rex driver. Lane records. Then the worktree commands and the agent commands.
3. **Other hosts on Rex.** Lanes on another host with GitHub as the only code path. Native Windows. `remote`, `config`, and `completions`.
4. **tuios and herdr.** Both drivers pass the conformance suite on every host. Driver choice and `--mux`. `pane-agent.mjs` moves onto the drivers. **Gate 1** closes this wave: the parity run passes on every host.
5. **Lane skills and the worktree report.** `lane worktrees` and its `--prune` pass. `tackle`, `coordinator`, and `remote-lanes` arrive in this repo, call `lane`, read hosts from config, and end each run with the clean-up pass.
6. **Overnight run.** **Gate 2.** A real unattended run on other hosts, through the new tool, builds `lane migrate` and fixes the differences that gate 1 listed.
7. **Switch.** Every caller in this repo and every pinned test moves from `workrex` to `lane`. `lane migrate` runs on each host. Copies of the lane skills outside the repo are removed. A search of each host for the old name comes back empty. The migrate command is then deleted, and the owner gets one message with the evidence from both gates.

## Gates

- **Gate 1, parity.** `tools/lane-parity.mjs` runs every carried-over command through Workrex and through `lane` on each host and compares exit code, output, and disk state. tuios and herdr have no Workrex to compare with, so they are compared with the Rex driver. A difference that is a Workrex bug is listed and not copied.
- **Gate 2, overnight.** One unattended run on other hosts finishes with no manual rescue.

Callers switch only after both gates pass.

## Clean-up pass

`lane worktrees --prune` runs the pass on demand over every worktree of each project on each host it can reach. The pass that the lane skills run at the end of a run is narrower: it covers every worktree that has a Lane record, from any run, and leaves worktrees that something else created to the on-demand command.

Either way, the pass removes a worktree only when all of these hold:

- its branch is merged into the default branch, or its pull request is merged at that same commit;
- it has no modified and no untracked files;
- no agent is running in it;
- its last commit is at least one day old (a config value);
- it is not marked to keep.

It uses `git worktree remove` without `--force`, so git refuses a tree the checks missed. It deletes the branch with `git branch -d`. A squash merge leaves the branch outside the default branch's history, so `-d` refuses it; in that case alone, after confirming the pull request is merged at the branch's head commit, it uses `git branch -D`. It logs each removal with the branch and commit. It takes a lock per host, skips a host it cannot reach, and never treats an unreachable host's worktrees as gone.

## Roles

- **Overseer.** Owns this plan, files each wave's issues, checks each wave on real hosts, and answers questions.
- **Coordinator.** Runs each wave's issues through `tackle`: one owner per issue, an independent review per pull request, and a landing step that does not wait on the owner.
- **Owner.** One agent per issue. It builds the unit and drives its pull request to merge-ready.
