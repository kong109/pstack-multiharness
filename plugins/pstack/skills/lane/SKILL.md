---
name: lane
description: Manage coding agents, git worktrees, and multiplexer lanes on local and remote hosts with the lane CLI. Use when starting a lane, checking lane status or output, sending instructions, waiting on lanes, or cleaning up lane worktrees across Rex, tuios, herdr, or tmux.
---

# Lane

`lane` creates a git worktree for a branch, starts an agent in a multiplexer session or window on the local machine or another host, and lets a coordinator watch, message, wait on, merge, or remove it. It replaces `workrex` across four lane drivers: `rex`, `tuios`, `herdr`, and `tmux`.

## Install lane

`lane` requires a separate installation and Node.js 20.3 or later. `open-pstack` installs the [release pinned by this skill](release-tag).

For a manual install, select the pinned tag in the [lane source repository](https://github.com/kong109/lane). On macOS or Linux, download `install.sh` from the root of the tagged source tree and run `sh install.sh --version <tag>`. On Windows, download `install.ps1` from the same location and run `powershell.exe -File install.ps1 -Version <tag>`.

Add `~/.local/bin` to `PATH` and run `lane --version` to verify the install. Install the tool on the controller and on each remote host that runs lanes. See the [command reference](https://github.com/kong109/lane#commands) or run `lane --help` for command options.

## Choose a multiplexer

A new lane opens in the multiplexer the coordinator sits in, detected from the environment. When one multiplexer runs inside another, the inner one wins.

Pass `--mux <driver>` with `rex`, `tuios`, `herdr`, or `tmux` to override the detected multiplexer on commands that create or discover lanes: `add`, `open`, `worktrees`, and `remote`. Once a lane exists, its record in `lane.json` stores the driver, so `status`, `capture`, `send`, `wait`, `close`, `merge`, `remove`, `resurrect`, `rename`, and `rebase` reuse that driver without `--mux`.

If the chosen multiplexer has no server on the target host, `lane` refuses and lists the multiplexers that do.

`tmux` hosts local lanes only and refuses a lane on another host. `tmux` does not report agent status, so `lane status` prints `-`, `tmux` lanes never stall, `lane send --wait` refuses with `agent_status_unknown` at exit 8, and `lane wait` ends only on timeout or agent exit.

## Start a lane

Use a short lowercase handle for each new worktree. Start with the two-character project ID from `~/.agents/pstack/project-ids.json` (lowercase repository key), falling back to the repository’s first two word initials or the first two letters of one word. Append `pr<number>` for a PR, the issue number for issue work, or nothing for unnumbered work. Finish with a hyphen and a unique label. For SampleApp use `sapr7-d`, `sa7-d`, or `sa-d`. Use the first assigned issue for a shared batch. Pass `--name <handle>` when the branch differs. Keep the original handle when reopening.

For a poteto-mode agent, use the [pstack map launcher](../poteto-mode/references/role-routing.md#new-lane-workspaces) for each new workspace. For standalone Lane use, run `lane add` from the target git repository:

```bash
lane add <branch> -b -P <brief-file>
lane add <branch> -b --remote=<host> -P <brief-file>
lane add <branch> -b --mux tuios -P <brief-file>
```

`-b` or `--background` creates the lane without moving focus. Provide the brief with `-P <file>` (`--prompt-file`), `-p <text>` (`--prompt`), or `-e` (`--prompt-editor`). `lane` places the brief under `.lane/` in the lane's working directory, adds `.lane/` to the main repository's `info/exclude`, and passes the agent one sentence that names that file. Pass `--prompt-file-only` to write the brief file without delivering it to an agent. Brief text never travels as a raw command-line argument.

Common `lane add` options:

- `-a, --agent <agent>` selects an agent profile from user config. Repeat `-a` to create one lane per agent when `-n` is unset.
- `--base <ref>` sets the starting ref. Defaults to `base_branch` from config, or the current branch.
- `--name <handle>` sets the worktree directory and handle.
- `--target-name <name>` overrides the multiplexer window or session name.
- `--pr <number-or-url>` checks out a pull request.
- `--mode <window|session>` overrides the layout mode, which defaults to `session`. Use `--parent-session <name>` with `--mode window` to place the window in a named session.
- `-l, --layout <name>` selects a named pane layout from config.
- `-c, --continue` resumes the most recent conversation at the destination path. `--fork[=<session>]` forks a supported agent's conversation into the new lane.
- `-o, --open-if-exists` reopens an existing worktree instead of failing.
- `--headless` creates and provisions the worktree with no multiplexer session. `lane close` refuses a headless lane. `lane open` attaches a session.
- `-H, --no-hooks`, `-F, --no-file-ops`, and `-C, --no-pane-cmds` skip post-create hooks, file sync, or pane commands. Combining a brief with `-C` is an error.
- `-n, --count <N>` and `--foreach <matrix>` create multiple lanes. `--max-concurrent <N>` limits how many run at once.
- `-W, --wait` blocks until the lane's managed window or session closes.
- `--config <file>` replaces the project config file for that invocation.
- `--remote[=<host>]` places the lane on a configured host, defaulting to `placement` or the only configured host. Use `--remote=<host>` when naming a host. `--local` overrides a non-local `placement`.

Run `lane add --help` for the full option list.

### Hosts and code transport

Hosts come from the `hosts` table in user config. Run `lane remote list` to list `local` and every configured host, default first.

Code reaches another host through GitHub only. Push the base ref to `origin` before you start a lane on another host, or `lane add` refuses and names the ref to push. Local lanes need no remote and accept any local ref.

For a lane on another host, `remote_files` in config applies instead of `files`. `lane` copies those non-git files to the host through the lane driver.

## Watch and inspect lanes

```bash
lane list
lane status
lane status <handle-a> <handle-b> --json
lane status --all --git
lane capture <handle> -n 80
lane path <handle>
lane run <handle> -- <command...>
lane shell <handle>
```

Commands that take a lane accept a handle, a branch name where a handle match wins over a branch match, `project:handle` for cross-project targeting, or a session reference.

`lane list` (alias `ls`) lists worktrees for the current project, including any remote lane marked `pulled, cleanup pending`. Pass `--pr` to include pull request state. It prints icons on a terminal and words in a pipe.

`lane status` reports one status per lane:

- `working` when the driver reports `working`.
- `waiting` when the driver reports `blocked`.
- `done` when the driver reports `done` or `error`.
- `stalled` when a prompted lane whose driver reports state has still reported no status 30 seconds after launch.
- `-` when the driver reports `idle`, `unknown`, or no status yet. No status is not an error.

If a host cannot be reached, `lane status` reports that host as unreachable instead of marking its lanes gone.

`lane capture <handle>` strips ANSI sequences and trailing blank lines, then prints the last `-n` lines, 200 by default. It exits 5 (`agent_not_found`) when no live agent runs in the lane.

`lane path` and `lane run` work on local lanes only and refuse lanes on another host. `lane run` opens a split pane, runs the command after `--`, and exits with the command's own exit code, or 1 if unknown. It exits 5 when no live agent runs in the lane, or 124 on `--timeout`. Pass `-b` to run in the background or `--keep` to keep run artifacts.

`lane shell` opens an interactive shell in a lane on another host. It refuses local lanes. Use `lane path` locally.

## Send instructions

```bash
lane send <handle> "Run the unit tests and report any failures"
lane send <handle> -f <brief-file>
lane send --wait <handle> "Fix the failing check"
lane send --wait --until working <handle> "Fix the failing check"
lane send --wait --timeout 300 <handle> "Fix the failing check"
```

Input from `-f <file>`, standard input, or multi-line text is placed under `.lane/`, and `lane` sends one sentence that names that file.

`lane send` refuses an agent in `waiting` with exit 3 so Enter never answers a prompt dialog by mistake. Before typing, `send` writes a turn fence to `sent.json` even without `--wait`. A subsequent `lane wait` ignores prior-turn states for 120 seconds, while `send --wait` never lapses the fence. Sending to a `working` agent admits the `done` of the turn already running.

`lane send --wait` confirms delivery and waits until the agent reaches any status in `--until`. `--until` takes comma-separated values from `working`, `waiting`, and `done`, and defaults to `done,waiting`. If a non-working agent shows no admitted state within 5 seconds of the first observation after send, `send --wait` fails with `send_stalled` at exit 6.

### Agent errors and exit codes

Agent errors print `Error: <name>: <message>` to standard error so scripts and agents can branch on the stable error name or the exit code:

| Error name | Exit | Meaning |
| --- | --- | --- |
| `agent_waiting` | 3 | Agent is waiting on a dialog, and nothing was sent |
| `ambiguous_target` | 4 | Target matches more than one lane |
| `agent_not_found` | 5 | No live agent runs in the target lane |
| `send_stalled` | 6 | `send --wait` saw no admitted state within 5 seconds on a non-working agent |
| `agent_gone` | 7 | `send --wait` saw the agent exit before its turn settled |
| `agent_status_unknown` | 8 | `send --wait` refused an agent with no reported status, and nothing was sent |
| `timeout` | 124 | `--timeout` expired on `send --wait` or `run` |

Other errors print `Error: <message>` and exit 1. Bad CLI flags or arguments exit 2. A command that is not built yet prints `not implemented` and exits 70.

## Wait on lanes

```bash
lane wait <handle-a> <handle-b> --any --timeout 600
lane wait <handle> --status waiting --timeout 120
```

`lane wait` polls every 2 seconds, writes progress lines to standard error, and waits for all named lanes, or the first lane with `--any`, to reach `--status`. Valid statuses are `working`, `waiting`, and `done`, with `done` as the default.

Branch on these exit codes:

| Exit | Meaning |
| --- | --- |
| `0` | Every listed lane, or one lane with `--any`, reached `--status` or had its worktree removed |
| `1` | Timeout expired, unknown or ambiguous lane name, or invalid `--status` |
| `3` | An agent that `wait` observed running exited while its worktree still exists |
| `4` | A lane stalled with no status 30 seconds after a prompted launch. Inspect with `lane capture` and respond with `lane send`. |

No target refusal from `lane wait` exits 2. Every unknown or ambiguous lane name exits 1 so an ambiguous target never collides with exit 4 for a stall. A CLI usage error, such as an unknown flag, still exits 2. Unlike `send`, `wait` does not exit 5 when an agent has not appeared yet. It keeps waiting, exits 3 only if an agent it observed disappears, and treats a removed worktree as reached with exit 0. An interrupted `wait` leaves every lane running.

## Reopen, bring work home, and remove lanes

```bash
lane open <handle>
lane close <handle>
lane resurrect
lane rename <old> <new>
lane rebase <handle>
lane merge <handle>
lane remote pull <handle>
lane remove <handle>
lane worktrees
lane worktrees --prune --lanes
lane remote gc <host> --dry-run
lane reap-agents --hours 24
```

- `lane open` finds or recreates a lane's session. Pass `-b` for background, `-n` or `--new` to add an extra window in window mode, `--mode`, `--mux`, `-c` or `--continue`, `-P` or `-p`, `--run-hooks`, or `--force-files`.
- `lane close` with a handle closes the agent's window only, leaves extra windows created by `lane open --new`, and keeps the worktree and branch. `lane close` with no handle closes the caller's current window. Use `lane remove` to close every window of a lane. `lane close` refuses headless lanes and lanes on another host.
- `lane resurrect` restores only current-project lanes whose sessions died in a multiplexer server restart. It resumes each agent without stealing focus.
- `lane rename` renames a local lane's handle and window, and refuses lanes on another host. Pass `-b` to rename the branch too.
- `lane rebase` rebases a lane onto its base branch, using the base on GitHub for lanes on another host.
- `lane merge` merges the branch with `--into <branch>`, `--rebase`, `--squash`, `-k` or `--keep`, `--cleanup`, `-n` or `--no-verify`, or `--no-hooks`, and removes the lane unless `--keep` is set. For a lane on another host, `lane merge` and `lane remote pull` bring the branch home through GitHub and refuse a worktree with modified or untracked files.
- `lane remove` (alias `rm`) closes every window of the lane, runs `pre_remove` hooks, clears folder trust, removes the worktree and branch, and removes the pointer. Pass `-f` or `--force` to skip confirmation, ignore uncommitted changes, and forget pointers on an unreachable host. Pass `-k` or `--keep-branch` to keep the local branch. For a lane on another host, `-k` brings the branch home through GitHub first and refuses a worktree with modified or untracked files. Pass `--gone` to remove lanes whose upstream branch was deleted, or `--all` to remove every non-main worktree. Always remove lane worktrees with `lane remove` from the controller rather than raw `git worktree remove`.
- `lane worktrees` lists worktrees across hosts without removing anything. End coordinator runs with `lane worktrees --prune --lanes`, which removes merged, clean, idle lane worktrees older than `cleanup.min_age`, one day by default, that are not pinned. Mark a worktree to keep with `lane worktrees --keep <handle-or-path>` and clear the mark with `--no-keep`.
- `lane remote gc <host>` removes orphaned or forgotten lane worktrees on a host. Pass `--dry-run` to preview or `--force` to remove worktrees with unmerged work. Use `lane remote doctor <host>` to check host health and `lane remote logs <host> [request]` to inspect local operation logs.
- `lane reap-agents` exits local lane agents whose last activity is at least `--hours` old, 24 by default, and leaves their sessions open. It is a dry run without `--force`.
- `lane sync-files` reapplies project `files` rules, and `lane completions` prints shell completion scripts.

## Configuration

User settings live in `$XDG_CONFIG_HOME/lane/config.yaml`, or `~/.config/lane/config.yaml` by default. Run `lane config path` for the file path, `lane config edit` to open it, and `lane config reference` for every key.

Project settings live in the nearest `.lane.yaml` or `.lane.yml` from the working directory up to the worktree root, or in the main worktree when a linked worktree has none. Run `lane init` to create `.lane.yaml`. User-only keys (`agents`, `hosts`, `auto_name.command`, `github`, and `parity`) are ignored when placed in a project file.

Hooks receive `LANE_*` environment variables:

- `post_create` receives `LANE_HANDLE`, `LANE_WORKTREE_PATH`, `LANE_PROJECT_ROOT`, and `LANE_CONFIG_DIR`.
- `pre_merge` receives `LANE_HANDLE`, `LANE_BRANCH_NAME`, `LANE_TARGET_BRANCH`, `LANE_WORKTREE_PATH`, and `LANE_PROJECT_ROOT`.
- `pre_remove` receives `LANE_HANDLE`, `LANE_WORKTREE_PATH`, and `LANE_PROJECT_ROOT`.

Example user config for the `hosts` table:

```yaml
placement: local
hosts:
  linux-host:
    os: linux
    projects: /path/to/projects
    rex: linux-host
    tuios: linux-host
    herdr: linux-host
  macos-host:
    os: macos
    projects: /path/to/projects
    rex: macos-host
    tuios: macos-host
    herdr: macos-host
  windows-host:
    os: windows
    projects: C:/projects
    rex: windows-host
    tuios: windows-host
    herdr: windows-host
cleanup:
  min_age: 1d
```

Example project config in `.lane.yaml`:

```yaml
mode: session
merge_strategy: rebase
files:
  copy:
    - .env
  symlink:
    - node_modules
post_create:
  - bun install --frozen-lockfile
```
