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
| 5 | Delivery | One issue per unit, run in parallel wherever the dependency table allows. Each pull request gets an independent review. No merge waits on the owner. The overseer checks the scaffold and both gates on real machines. |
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
- `status.mjs` maps `DriverState` to a lane status in one place: `working` is `working`, `blocked` is `waiting`, and `done` is `done`. `idle` after `working` counts as `done`, because some agents never report `done`. `working` with no change past the stall threshold is `stalled`. A missing or `unknown` state is the unknown-status error (`send` exit 8). `docs/lanes/parity/lib-status.md` settles `error` and `idle` before any work from what Workrex does.

## Layout

```text
plugins/pstack/skills/lane/
  SKILL.md                      how an agent uses the command
  scripts/lane.mjs              entry point
  scripts/lib/cli.mjs           finds commands by scanning commands/; parses flags from each command's own table
  scripts/lib/types.mjs         the shapes above, as JSDoc typedefs
  scripts/lib/config.mjs        user config, project config, hosts table
  scripts/lib/git.mjs           worktree and branch operations through driver.exec
  scripts/lib/lanes.mjs         reads and writes Lane records
  scripts/lib/status.mjs        driver states to lane statuses; wait logic; exit codes
  scripts/lib/trust.mjs         pre-approves a new worktree folder for each agent CLI
  scripts/lib/commands/         one file per command; each exports its name, aliases, flags, and run
  scripts/lib/drivers/          contract.mjs, select.mjs, rex.mjs, tuios.mjs, herdr.mjs, test.mjs
tests/lane-<unit>.test.mjs      one test file per unit
tools/lane-parity.mjs           runs one case through workrex and through lane, and compares
tools/lane-parity/cases/        one case file per command, found by scanning
tools/lane-probe/               one probe per multiplexer
docs/lanes/parity/              one file per command, and lib-<name>.md per library
docs/lanes/results/             one file per multiplexer: what passed on each host
docs/lanes/drivers/             one file per multiplexer: what it can do on each host
```

`drivers/test.mjs` is the driver that tests use. Its `exec` runs for real on the local machine, so git behaves as it will in use. Its sessions are simulated in memory with scripted status. Every command is testable with it and with no multiplexer.

## Built to run in parallel

The work is cut so that any two units that are ready can run at the same time without touching the same file.

- **One owner per file.** The dependency tables name the files each unit owns. A unit edits only its own files. It may add a file beside them, under its own name.
- **The scaffold fixes every signature once.** Unit 1 creates the tree: every library and command file as a stub with its final exports, the command scan, the driver contract, and the test driver. Later units fill in files that already exist.
- **No central list to edit.** Commands, parity cases, and probes are found by scanning a directory. Adding one is adding a file.
- **No registry to edit.** The lane tool is port-only: none of its files exists upstream, so none has an entry in `tools/forks.json`. An entry for a path that is not a fork fails the sync check.
- **No generated file to regenerate.** Measured on this repo: adding or editing a file inside an existing skill changes no generated file. Adding a skill changes two shared files, the slash-command table in `docs/reference.md` and the Muse plugin manifest. Only unit 1 and units 35 to 37 add a skill.
- **A signature changes in one place.** A unit that needs a different signature opens a separate pull request against `types.mjs` or the stub, and that pull request lands before the unit continues.
- **A fix to another unit's file is its own issue.** After a unit merges, a defect in its files gets a small issue and a pull request of its own, so two lanes never edit one file at once.
- **Hosts are shared by naming, not by taking turns.** A unit prefixes everything it creates on a host with its issue number: sessions `probe-<issue>-*`, branches `probe/<issue>/*`, and a temp directory of its own. Several units can use one host at once.
- **A unit starts when the units it needs are on `main`.** There is no wave boundary to wait for.

## How the work runs

- A lane takes an ordered list of issues. It runs them through `tackle` one at a time into its own run branch, and ends with one landing pull request.
- A lane starts when every unit its issues need is on `main` or earlier in its own list.
- A unit that other lanes are waiting for gets a lane to itself, so it lands as soon as it is done. Units that nothing waits for can share a lane.
- Landing pull requests touch disjoint files. One that is approved and green at its own head merges while behind `main`. Nothing on `main` requires a branch to be up to date.
- The coordinator keeps every host full. When a lane ends, the next ready unit starts.

What can start when:

| Stage | Starts when | Units |
|---|---|---|
| A | now | 1, 2, 3, 4, 5, 6, each in its own lane; 35, 36, 37 in one lane |
| B | 1 is on `main` | 7, 8, 9, 10, 11, 15, 27, 34; then 12, 13, 14 as each one's probe lands |
| C | 7 and 8 are on `main` | 17, 19, 20, 21, 25, 29; then 22, 23, 24, 28 when 9 lands; then 16, 18, 26 when 10 and 11 land |
| D | 12, 13, 14 are on `main` | 33; then 30, 31, 32 when 16 to 24 land |
| E | gate 1 passes | the switch units |

The longest chain is 1, then 8, then a command, then 30, then the switch: five units end to end. Everything else runs beside it.

## Parity files

Each unit that builds a library or a command first writes its parity file from the Workrex source, then builds against it. A parity file has these sections, in this order:

1. **Flags**: a table of long name, short name, value, default, effect, and verdict.
2. **Exit codes**: each code and the condition that produces it.
3. **Output**: the text format and the `--json` shape.
4. **Effects**: what changes on disk and in the multiplexer.
5. **Inputs**: each environment variable and config key it reads.
6. **Behavior no flag shows**: anything a caller relies on that the help text does not say.

A verdict is `carry` (`lane` does the same), `rex-only` (it only means something under Rex; say what the other drivers do instead), or `drop` (it serves the sidebar, the dashboard, the sandbox, or a Workrex binary on another machine; give the reason).

## Units

`Needs` lists the units that must be on `main` first. Units with the same needs run at the same time.

### Foundations (6 units, no dependencies)

| # | Unit | Owns | Needs |
|---|---|---|---|
| 1 | Scaffold | the `skills/lane/` tree as stubs, `cli.mjs`, `types.mjs`, `drivers/contract.mjs`, `drivers/test.mjs`, `tests/lane-scaffold.test.mjs`, the skill's row in `docs/reference.md` | none |
| 2 | Help captures and the inventory check | `tools/lane-inventory.mjs`, the committed `--help` captures, `tests/lane-inventory.test.mjs` | none |
| 3 | Parity harness | `tools/lane-parity.mjs`, the case loader, the stub agent, `tests/lane-parity.test.mjs` | none |
| 4 | Rex probe | `tools/lane-probe/rex.mjs`, `docs/lanes/drivers/rex.md` | none |
| 5 | tuios on every host, and its probe | `tools/lane-probe/tuios.mjs`, `docs/lanes/drivers/tuios.md` | none |
| 6 | herdr on every host, and its probe | `tools/lane-probe/herdr.mjs`, `docs/lanes/drivers/herdr.md` | none |

The inventory check reads the committed captures and reports each flag that no parity file covers. A command with no parity file yet reports `missing`. With `--strict`, which gate 1 uses, `missing` fails.

### Libraries and drivers (9 units)

Each library unit also owns `tests/lane-<name>.test.mjs` and `docs/lanes/parity/lib-<name>.md`.

| # | Unit | Owns | Needs |
|---|---|---|---|
| 7 | Config: user config, project config, hosts table | `config.mjs` | 1 |
| 8 | Lane records and git: worktrees, branches, base-branch resolution, the GitHub-only rule | `lanes.mjs`, `git.mjs` | 1 |
| 9 | Status and wait: the state mapping, stall detection, exit codes | `status.mjs` | 1 |
| 10 | Folder trust for each agent CLI | `trust.mjs` | 1 |
| 11 | Driver choice and `--mux` | `drivers/select.mjs` | 1 |
| 12 | Rex driver | `drivers/rex.mjs` | 1, 4 |
| 13 | tuios driver | `drivers/tuios.mjs` | 1, 5 |
| 14 | herdr driver | `drivers/herdr.mjs` | 1, 6 |
| 15 | Launcher | the `lane` launcher for POSIX shells and for Windows, and one installer module that writes it | 1 |

A driver unit passes the conformance suite in `drivers/contract.mjs` against a real server on the controller.

### Commands (14 units)

Each command unit owns `commands/<name>.mjs`, `tests/lane-<name>.test.mjs`, `docs/lanes/parity/<name>.md`, and `tools/lane-parity/cases/<name>.mjs` for each of its commands. It builds the command against the test driver.

| # | Unit | Needs |
|---|---|---|
| 16 | `add` | 7, 8, 9, 10, 11 |
| 17 | `remove`, `close` | 7, 8 |
| 18 | `open`, `resurrect` | 7, 8, 10, 11 |
| 19 | `list`, `path`, `rename` | 7, 8 |
| 20 | `merge`, `rebase` | 7, 8 |
| 21 | `sync-files`, `init` | 7, 8 |
| 22 | `status`, `capture` | 7, 8, 9 |
| 23 | `send`, `run` | 7, 8, 9 |
| 24 | `wait`, `reap-agents` | 7, 8, 9 |
| 25 | `config` | 7 |
| 26 | `remote` | 7, 11 |
| 27 | `completions` | 1 |
| 28 | `worktrees` and the clean-up pass | 7, 8, 9 |
| 29 | `migrate` | 7, 8 |

### Integration (8 units)

| # | Unit | Owns | Needs |
|---|---|---|---|
| 30 | Rex on every host | `docs/lanes/results/rex.md`; fixes in `drivers/rex.mjs` | 12, 16 to 24 |
| 31 | tuios on every host | `docs/lanes/results/tuios.md`; fixes in `drivers/tuios.mjs` | 13, 16 to 24 |
| 32 | herdr on every host | `docs/lanes/results/herdr.md`; fixes in `drivers/herdr.mjs` | 14, 16 to 24 |
| 33 | `pane-agent.mjs` onto the drivers | `pane-agent.mjs` and its test. It keeps the Workrex path until the switch | 12, 13, 14 |
| 34 | The `lane` skill | `skills/lane/SKILL.md` | 1 |
| 35 | The `tackle` skill | `skills/tackle/` | none |
| 36 | The `coordinator` skill | `skills/coordinator/` | none |
| 37 | The `remote-lanes` skill | `skills/remote-lanes/` | none |

Units 30 to 32 each run the conformance suite and the parity cases on the controller, the Linux host, the macOS host, and the Windows host, and record the result for each.

Units 35 to 37 start from copies that exist only on the controller, so their lane runs there. Each adds a skill, so each adds a row to `docs/reference.md` and reruns the generator. They share one lane so those edits never meet. If that lane's landing meets unit 1's on those two files, the later one merges `main` and reruns the generator.

### The switch (filed when gate 1 passes)

One unit per file that names Workrex. A script and its test are one unit. Measured today, the files are:

- `README.md` and `docs/reference.md`
- `skills/poteto-mode/SKILL.md`, its playbooks `autonomous-run.md`, `autopilot-full.md`, and `worktree-cleanup.md`, and its references `agy-tools.md`, `foreign-harness.md`, and `watchdog.md`
- `skills/poteto-mode/scripts/pane-agent.mjs` with `tests/pane-agent.test.mjs`
- `skills/pstack-verify-agents/SKILL.md`, and `scripts/verify-agents.mjs` with `tests/verify-agents.test.mjs`
- `skills/arena/SKILL.md`, `skills/bro-status/SKILL.md`, `skills/brutal-audit/SKILL.md`, `skills/brutal-plan/SKILL.md`
- `tools/harnesses/agy.mjs`
- the pinned phrases in `tests/skill-rules.test.mjs`
- each `why` in `tools/forks.json` that names Workrex

These units are the overnight run. Rerun `git grep -il workrex` when filing them.

## Gates

- **Gate 1, parity.** `tools/lane-parity.mjs` runs every carried-over command through Workrex and through `lane` on each host and compares exit code, output, and disk state. tuios and herdr have no Workrex to compare with, so they are compared with the Rex driver. A difference that is a Workrex bug is listed and not copied. Gate 1 opens when units 1 to 37 are merged.
- **Gate 2, overnight.** The switch units run unattended on other hosts, through the new tool, into one run branch. The gate passes when that run finishes with no manual rescue.

The run branch lands on `main` only after gate 2 passes, so callers switch only after both gates. Then `lane migrate` runs on each host, copies of the lane skills outside the repo are removed, a search of each host for the old name comes back empty, the migrate command is deleted, and the owner gets one message with the evidence from both gates.

## Rules for every unit

- Edit only the files your unit owns. Units 1 to 37 edit no file that upstream owns. A switch unit edits only the lines that name Workrex.
- A pull request that changes skill behavior adds a `changes/<slug>.md` fragment. It leaves `VERSION` and `CHANGES.md` alone.
- Before pushing: `bun install --frozen-lockfile` at the root and in `plugins/`, `bun tools/generate.mjs`, `bun test tests/`, and `bun run typecheck` for script changes.
- This repo is public. Issues, pull requests, commits, docs, tests, and fixtures name no machine, no account, no home directory, and no private project. Write "the Linux host" or "the Windows host". Real names live only in the local hosts table.
- Test behavior a caller can observe: exit code, output, and what is on disk. Use the test driver. Do not fake the command.
- Remove every session, worktree, branch, and file your unit created on a host, and check that they are gone.
- Never stop or restart a multiplexer server that is already running. Sessions people are using live in it.
- Until the switch, no existing caller moves to `lane`. The skills that units 35 to 37 add to this repo call `lane`; the copies outside the repo keep calling Workrex. Workrex stays installed and keeps running the lanes that build this.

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

- **Overseer.** Owns this plan and files the issues. Reviews and merges unit 1's landing, since every other unit builds on it. Runs both gates on real hosts, and answers questions.
- **Coordinator.** Starts a lane for every unit whose needs are on `main`, as many at once as the hosts can carry, and lands each lane's work. Each unit goes through `tackle`: one owner, an independent review of its pull request, and a landing step that does not wait on the repo owner.
- **Owner.** One agent per unit. It builds the unit and drives its pull request to merge-ready.
