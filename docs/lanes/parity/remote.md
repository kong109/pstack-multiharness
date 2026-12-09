# `remote` command parity (`lib/commands/remote.mjs`)

This reference documents the `lane remote` command against Workrex at tag `v0.1.284-rex.2` (`src/command/remote.rs`, `src/cli.rs` lines 217, 816-817, 973-1011, 1055-1084, 1368, and `src/remote/{attach,client,credentials,doctor,gc,homecoming,hooks,install,operation}.rs` plus `src/remote/node/{credentials,gc}.rs`). See [the lane tool plan](../plan.md), [decision 0002](../../decisions/0002-github-is-the-only-code-path.md), [the status audit](../audit/status.md) (`A4`), [the config audit](../audit/config.md) (`S8`, `S11`, `S12`, `S14`), and [the lifecycle audit](../audit/lifecycle.md) (`S1`, `S5`, `S6`, `S7`, `S8`, `S11`, `W3`, `L6`).

## Subcommand verdicts

| Subcommand | Workrex purpose | Verdict | Replacement / notes |
|---|---|---|---|
| *(bare)* `remote` | List configured remotes with live reachability status. | `carry` | Lists configured entries under `hosts:` in user config with per-multiplexer driver availability (`driver.available`), marking default placement. |
| `list` | List `local` and configured remotes, default first (no SSH). | `carry` | Lists `local` and configured `hosts:` entries, default placement first, with no network or multiplexer calls. Supports `--json`. |
| `logs` | List or print laptop operation logs for a remote (no SSH). | `carry` | Lists or prints existing local operation logs under `<dirs.state>/remotes/<host>/operation-logs` without loading config or contacting the host. |
| `setup` | Install Workrex's remote node binary, PATH shim, and agent status hooks over SSH. | `drop` | `lane` has no remote node binary and reads agent state from the multiplexer driver (`rex`, `tuios`, `herdr`) instead of status hooks. Replaced by installing the multiplexer on the host and adding the host to `hosts:` in user config. |
| `doctor` | Check that a remote can run agents. | `carry` | Reports, for a named host (or every configured host when omitted) and each remote multiplexer (`rex`, `tuios`, `herdr`), whether a lane can open there and why not (checking `git`, `projects`, and default agent through each reachable multiplexer). |
| `login` | Log an agent in on a remote or import local credential files. | `carry` | Copies local agent credential files to the host through `io.put` (`--import`), or executes the agent's login / `claude setup-token` command non-interactively through `io.exec` (no PTY and no Workrex node secret store). Never run in parity cases. |
| `pull` | Bring a remote workspace home, open a local window, and remove the remote workspace. | `carry` | Scoped to the current repository; uses shared `comeHome` (`kind: "pull"`) over GitHub (Decision 0002), writes the local `Lane` record and pointer before marking the remote record `pulled`, warns without failing if local driver selection or `startSession` fails, and removes the remote lane via `removeLane` unless it diverged. |
| `gc` | List and remove unused items on a remote. | `carry` | Lists and removes orphaned or `forgotten` lane worktrees in git clone directories under `host.projects` using `listLanes`, `listPointers`, `removeLane`, and `removePointer`. Requires TTY confirmation or `--force`, keeps dirty/unmerged worktrees intact without `--force`, touches only worktrees with a non-foreign `Lane` record, and deletes forgotten pointers only once their tree is gone. Workrex-only node findings are `drop`. |
| `attach` *(hidden)* | Jump Rex.app to a recorded remote Workrex execution pane. | `drop` | `lane` has no Workrex remote execution IDs; `lane open <handle>` focuses a lane through `driver.focus`. |
| `git-ssh` *(hidden)* | `GIT_SSH_COMMAND` wrapper pushing/fetching a remote node repo over SSH. | `drop` | Per Decision 0002, code travels between hosts through GitHub only; `lane` opens no SSH connection of its own. |

## 1. Flags

Every flag captured in `tests/fixtures/lane-parity/help/remote*.txt` is listed below. Subcommand flags prefix their long name with the subcommand.

| Long name | Short name | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| `--help` | `-h` | none | `false` | Print help for `remote` and its subcommands. | `carry` |
| `list --json` | none | none | `false` | Print a JSON array of placement targets (`local` and each configured host). | `carry` |
| `login --import` | none | none | `false` | Copy local credential files for the agent onto the host instead of running the agent's login command on the host via `io.exec`. Conflicts with `--setup-token` and extra `-- <args>...`. | `carry` |
| `login --setup-token` | none | none | `false` | Claude only: run `claude setup-token` on the host through `io.exec` (non-interactive; does not persist a Workrex node secret). | `carry` |
| `pull --no-hooks` | none | none | `false` | Skip `post_create` hooks when creating the local worktree copy. | `carry` |
| `gc --dry-run` | none | none | `false` | List unused lane worktrees and forgotten pointers without removing anything. Conflicts with `--force`. | `carry` |
| `gc --force` | none | none | `false` | Remove without confirmation, passing `checked: true` to `removeLane` so worktrees with unmerged or uncommitted work are also removed. Conflicts with `--dry-run`. | `carry` |

## 2. Exit codes

| Code | Condition |
|---|---|
| `0` | Subcommand succeeded, `--help` / `-h` was requested, `gc --dry-run` listed findings, or `remote` / `remote logs` reported an empty list. |
| `1` (`LaneError("error")`) | Unknown host name, `local` passed where a remote host is required, unconfigured or unreachable multiplexer, `doctor` found one or more failing (`✗`) checks, `login` received an unknown agent, `--setup-token` for a non-`claude` agent, missing local credentials for `--import`, `omp --import`, `pull` refused a `merged` or active `conflicted` lane or a local lane, `gc` failed to remove one or more items, or `logs` failed to open a requested log file. |
| `2` (`UsageError`) | Unknown subcommand (including dropped `setup`, `attach`, `git-ssh`), unknown flag, missing required positional argument, unexpected extra positional argument, or mutually exclusive flags (`gc --dry-run --force`, `login --import --setup-token`, `login --import -- <args>`). |
| `5` (`LaneError("notFound")`) | `remote pull <handle>` found no remote lane (and no pending `pulled` remote lane) matching `<handle>`. |
| child exit code | `remote login <host> <agent>` (non-import) propagates a non-zero exit code returned by the agent's login command on the host. |

## 3. Output

- `lane remote` (bare):
  - When `config.hosts` is empty: `No hosts configured. Add one under \`hosts:\` in your global config (<config_path>).\n`.
  - Otherwise: aligned table with header `NAME  HOST  STATUS`, one row per configured host, appending `(default)` after the default placement host's name. `HOST` shows the host's primary multiplexer target (or the host key). `STATUS` summarizes configured multiplexers and availability (`ready (...)` or `unreachable (...)`).
- `lane remote list`:
  - Text: aligned table with header `NAME  HOST`, default target first (with `(default)` suffix), `local` showing `-` in `HOST`, followed by remaining targets sorted by name.
  - `--json`: pretty-printed JSON array of `{ "name": string, "host": string | null, "is_local": boolean, "is_default": boolean }`.
- `lane remote logs <host> [request]`:
  - Without `request`: `No remote operation logs for '<host>'\n` when no logs exist, otherwise one sorted absolute `.log` path per line.
  - With `request`: writes raw log file contents to stdout.
- `lane remote doctor [host]`:
  - For each checked host, prints `Remote <name> (<os>, projects: <projects>)\n`, followed by two-space-indented status rows (`✓ <label>  <detail>`, `✗ <label>  <detail>`, `! <label>  <detail>`, `- <label>  <detail>`). On failure, throws `LaneError("error", "remote '<name>' is not ready: fix the ✗ rows above, then run \`lane remote doctor <name>\` again")`.
- `lane remote login <host> <agent>`:
  - `--import`: prints `✓ Wrote <host_path> on '<host>'\n` for each copied credential file. For `gemini` with `oauth_creds.json`, ensures host `settings.json` sets `security.auth.selectedType = "oauth-personal"` when unset and warns to stderr without overwriting if a different value or non-JSON file exists.
  - Non-import / `--setup-token`: runs via `io.exec` with `NO_BROWSER=true`, forwarding stdout and stderr and returning the child exit code (no interactive PTY and no Workrex node-side token store).
- `lane remote pull <handle>`:
  - Prints `✓ Brought '<handle>' home from '<host>'\n  Worktree: <local_worktree>\n` after landing, and `✓ Removed the remote lane from '<host>'\n` after remote teardown (or warns to stderr and keeps the remote lane if it diverged after export).
  - If local driver selection, `epoch`, or `startSession` fails during landing, writes `lane: could not open a window for '<handle>': <reason>\n` to stderr and continues.
- `lane remote gc <host>`:
  - When nothing is unused: `Nothing to clean up on '<host>'.\n`.
  - Otherwise: `Unused on '<host>':\n` followed by two-space-indented `<detail>\n` per finding (appending `(kept without --force: <reasons>)` for dirty, unmerged, or otherwise unsafe worktrees when `--force` is not set).
  - Without `--dry-run` or `--force`: refuses on non-TTY stdin with `Nothing removed: pass --force to remove without asking, or --dry-run to list`; prompts `Remove these? [y/N]` on TTY stdin (default No).
  - After apply: `✓ Removed <N> item(s) from '<host>'\n` to stdout, `✗ <error>\n` to stderr for each item that failed removal.

## 4. Effects

- `remote`, `remote list`, `remote logs`, `remote doctor`, and `remote gc --dry-run` perform no destructive writes to disk or multiplexers.
- `remote login --import` creates the agent's config directory on the host if missing and writes the agent's credential files via `io.put`. Non-import `remote login` runs the agent's login command non-interactively on the host via `io.exec`.
- `remote pull` fetches the lane's branch from GitHub (`comeHome`), creates the local worktree, syncs `files`, runs `post_create` hooks unless `--no-hooks`, preapproves agent trust (`preapprove`), opens a local multiplexer session (`startSession`), writes the local `Lane` record (`writeLane`) and pointer (`writePointer`), marks the remote `Lane` record `pulled`, and tears down the remote lane via `removeLane` (closing remote sessions, running `pre_remove`, removing worktree and branch, and clearing the remote pointer).
- `remote gc <host>` (without `--dry-run`) removes orphaned and `forgotten` non-foreign lane worktrees on `<host>` through `removeLane` (`checked: false` by default, `checked: true` with `--force`) and deletes `forgotten` pointers through `removePointer` once their trees are gone.

## 5. Inputs

### Environment variables

| Variable | Effect | Verdict |
|---|---|---|
| `XDG_CONFIG_HOME` / `XDG_STATE_HOME` | Resolved by `context.mjs` into `context.dirs.config` and `context.dirs.state`. | `carry` |
| `REX_BLOCK`, `TUIOS_ENV`, `HERDR_ENV`, `HERDR_PANE_ID`, `TMUX`, `TMUX_PANE` | Read by `selectDriver` to choose the active multiplexer driver when contacting a host or opening a pulled local lane. | `carry` |
| `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GEMINI_CLI_HOME`, `XDG_DATA_HOME` | Read by `remote login --import` to locate local agent credential directories before falling back to `~/.claude`, `~/.codex`, `~/.gemini`, `~/.local/share/opencode`, `~/.pi/agent`. | `carry` |

### Config keys

| Key | Effect | Verdict |
|---|---|---|
| `hosts` | User-config map of named remote hosts (`os`, `projects`, optional `rex`, `tuios`, `herdr`). Replaces Workrex's `remotes:`. | `carry` |
| `placement` | Default execution target (`local` or a host name from `hosts:`); controls default marker and sort order in `remote` and `remote list`. | `carry` |
| `agent`, `agents` | Resolved by `remote pull` (`resolveAgent`) and checked by `remote doctor`. | `carry` |
| `layout`, `worktree_dir`, `files`, `hooks` | Used by `remote pull` via `comeHome` and `startSession`. | `carry` |
| `remotes.<name>.binary`, `remotes.<name>.isolation`, `remotes.<name>.terminal`, `remotes.<name>.rex_client`, `sandbox` | Workrex SSH node binary and container sandbox keys. | `drop` |

## 6. Behavior no flag shows

- **`src/cli.rs` dispatch**: `remote logs` runs before loading user/project config, so it still works when `config.yaml` is invalid or missing. All other subcommands load config via `context.config()`. Unlike `rename`, `path`, and `run`, `remote` does not run `reject_remote`.
- **Expected difference in `remote pull` (Decision 0002)**: Workrex exports a git index and working-tree snapshot over SSH (`src/remote/homecoming.rs`). `lane remote pull` brings commits home through GitHub via `comeHome` (`lib/homecoming.mjs`) and refuses dirty or untracked worktrees on the host.
- **Convergent `remote pull` resume and repo scoping**: `remote pull` scopes lookups to the current repository (`projectOf`). It writes the local `Lane` record (with `host: "local"`, `session`, `launch`, `epoch` read from `driver.epoch` before `startSession`, `mode`, `target`, and `parentSession`) and pointer before `comeHome` marks the remote record `pulled`. If local driver selection, `epoch`, or `startSession` fails inside landing, `remote pull` warns to stderr and writes `session: null, launch: null` so the work still lands locally. If `writeLane` or `writePointer` fails after opening a session, the opened local session is closed before rethrowing. If a crash left a local copy alongside a remote `hydrating` or `pulled` record, re-running `lane remote pull <handle>` (or `<project>:<handle>`) recovers through `comeHome` and finishes remote teardown without duplicating the local copy.
- **`remote gc` safety boundaries**: `remote gc` scans git clone directories (`.git` directory only, skipping linked worktrees directly under `host.projects`) with `listLanes`, deduplicates worktrees by normalized path, and compares against `listPointers`. It touches only worktrees where `entry.lane !== null && !entry.foreign`, leaving hand-created worktrees (`lane: null`) and foreign host records (`foreign: true`) untouched. Without `--force`, `evaluateOrphanSafety` checks working-tree status (including untracked files regardless of `status.showUntrackedFiles`), worktree and clone HEAD ancestry, and both checked-out and recorded branches (including upstream mergeability and other worktrees), keeping any unsafe orphan intact with explicit reasons so a later `gc --force` still finds it. Unmatched forgotten pointers are removed with `removePointer` only after verifying on the host that their worktree path is gone, and removing an orphan preserves any unrelated forgotten pointer for a reused handle at a different existing worktree path. Workrex's node-only GC findings (node binaries/pins, Docker containers, Linux sandbox supervisors, `refs/workrex/**`, node workspace/secret files, and orphan Rex sessions) are `drop`.
- **Host driver selection outside a remote-capable multiplexer**: `remote login` and `remote gc` first try `selectDriver` and fall back to the first reachable configured multiplexer (`rex`, `tuios`, `herdr`) on `<host>`, so they work from a plain shell or inside local-only `tmux`.
- **Non-interactive `remote login` difference**: Because `Io.exec` has no interactive PTY and `lane` has no remote Workrex node binary, `remote login` without `--import` executes the login or `claude setup-token` command non-interactively with `NO_BROWSER=true` and does not persist a Workrex node secret on the host.
- **Parity safety**: `remote login` and `remote setup` never run in parity cases (`tools/lane-parity/policy.mjs` refuses them). `remote gc` without `--dry-run` (or with `--force`) runs `lane` only in the parity harness; `remote gc --dry-run` compares both tools.

## 7. Shared code

| Workrex source | Workrex item / call | `lane` owner | Notes |
|---|---|---|---|
| `src/cli.rs` (lines 217, 816-817, 1368) | `Commands::Remote` dispatch | `lib/cli.mjs` + `lib/commands/remote.mjs` | Dispatches `remote` and its subcommands; `logs` skips config load. |
| `src/remote/operation.rs`, `src/remote/transport.rs`, `src/workflow/context.rs` | `logs`, `Transport`, `WorkflowContext` | `lib/context.mjs` (unit 1) + `lib/commands/remote.mjs` | `context.dirs.state`, `context.ioFor`, `context.driverFor`, `context.local`. |
| `src/config.rs`, `src/remote/mod.rs` | `Config`, `Placement`, `RemoteSpec`, `resolve_placement` | `lib/config.mjs` (unit 7) | `loadConfig`, `hostFor`, `resolvePlacement`. |
| `src/git/mod.rs` | `get_main_worktree_root` | `lib/git.mjs` (unit 8) | `mainWorktreeRoot`. |
| `src/remote/cache.rs`, `src/util.rs` | `Homecoming`, `find_here`, `for_project` | `lib/lanes.mjs` (unit 8) | `findLane`, `allLanes`, `listLanes`, `listPointers`, `readLane`, `writeLane`, `writePointer`, `removePointer`, `projectOf`. |
| `src/multiplexer/mod.rs` | `create_backend`, `detect_backend` | `lib/drivers/select.mjs` (unit 11) | `selectDriver` selects the multiplexer driver for local and remote hosts. |
| `src/multiplexer/agent.rs` | `resolve_profile_with_type`, `resolve_selected_agent` | `lib/agents.mjs` (unit 10) | `resolveAgent`. |
| `src/agent_trust.rs`, `src/remote/node/trust.rs` | trust preapproval | `lib/trust.mjs` (unit 10) | `preapprove`. |
| `src/workflow/setup.rs`, `src/workflow/open.rs`, `src/remote/lifecycle.rs` | `open`, session creation | `lib/session.mjs` (unit 42) | `startSession`. |
| `src/workflow/cleanup.rs`, `src/remote/lifecycle.rs` | remote workspace removal | `lib/teardown.mjs` (unit 43) | `removeLane`. |
| `src/remote/homecoming.rs` | `pull` | `lib/homecoming.mjs` (unit 45) | `comeHome` (`kind: "pull"`). |
| `src/remote/doctor.rs`, `src/remote/gc.rs`, `src/remote/credentials.rs` | `doctor::run`, `gc::run`, `credentials::{login, import}` | `lib/commands/remote.mjs` (unit 26) | Named by `remote` alone; implemented in `remote.mjs`. |
| `src/remote/install.rs`, `src/remote/hooks.rs`, `src/remote/attach.rs`, `src/remote/client.rs` (`git_ssh`), `src/remote/observe.rs`, `src/bin_name.rs` | `setup`, `node_status`, `Pin`, `attach`, `git_ssh`, `observe::current`, `BIN` | Not carried (`drop`) | Workrex SSH node binary, status hooks, Rex.app jump, and SSH git transport are not carried. |

Confirmed against the "Workrex code" list in issue #81 and the "What commands share" table in `docs/lanes/plan.md`: every shared helper called by `remote` is already in the plan's shared table, with no gaps.
