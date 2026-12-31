# Agent watchdog

A background agent can stop without any notice reaching you. A subagent that ends its turn to wait on its own background child never wakes, because the child's notice goes to the top-level session. A Claude Code restart kills every subagent in flight and reports nothing. An external lane started with `lane add -b` or resumed with `lane send` emits no wake-up event back to the coordinator when it finishes. Waiting for a notice in any of these cases waits forever.

Arm a recurring watchdog timer for every unattended, multi-turn, or multi-wave run (`autonomous-run`, `autopilot-full`, `figure-it-out`, or any "don't stop" run). For external lanes, pair that recurring timer with a background `lane wait` before ending each turn. The orchestrate playbook calls no scripts, so it judges its workers by their pushes and PR activity instead. [liveness.mjs](../scripts/liveness.mjs) keeps the run's state in one run directory, such as the folder that holds the decision trail.

## Wait for lanes

External lanes started with `lane add ... -b` (local or `--remote=<host>`) or resumed with `lane send <handle> ...` emit no automatic wake-up event. Arm a background `lane wait` before you end any turn that still has active lanes.

### When to use `lane wait`

- **Active external lanes.** Arm a background `lane wait` whenever you launched one or more lanes via `lane add ... -b` (local or `--remote=<host>`) or resumed one via `lane send <handle> ...` and are about to end your turn while those lanes remain active.
- **Multi-lane runs.** Pass `--any` when several lanes are in flight and any single completion unblocks the next step, such as launching an independent review as soon as the first lane opens a PR or advancing a wave. Act on the completed lane, then re-arm `lane wait` over the remaining active handles before ending each turn.
- **Unattended runs.** Pair background `lane wait` with a recurring 15 to 20 minute watchdog timer per [Arm it](#arm-it) whenever a run is unattended, multi-turn, or multi-wave (`autonomous-run`, `autopilot-full`, or any "don't stop" run). The recurring timer catches a turn that ended without re-arming `lane wait`, and it catches non-lane waits such as GitHub CI checks or merge-queue runs where no lane is active.
- **Native and pane-agent children.** Skip `lane wait` for children launched through native `Agent` or `invoke_subagent` calls, because the runtime already notifies on completion, or through `pane-agent.mjs launch`, which already blocks in the background until verdict.
- **Mid-turn snapshots and polling.** Run `lane status <handles>` when you only need an immediate snapshot mid-turn. Never poll in a loop with `sleep` and `lane status`, and never block synchronously on a long `lane wait`.

### Operational protocol

Before ending any turn with active lanes, start one background shell command covering every active handle:

```sh
lane wait <handle-1> <handle-2> --any --timeout 600
```

Adjust `--timeout` to fit the task. On Claude Code, pass `run_in_background: true`. On Antigravity, call `run_command` with `WaitMsBeforeAsync: 500` and set `NotificationTimeoutSeconds` slightly above `--timeout`, such as `630` for `--timeout 600`.

After `lane send <handle> ...`, `lane wait` reads the `sent.json` turn fence that `send` wrote, so re-arming `lane wait` right after `lane send` does not return a stale `done` from the prior turn when `send` recorded a non-null baseline. That fence lapses 120 seconds after the send (shorter than `--timeout 600`), and sending to an agent already in `working` admits the in-flight turn's `done`.

Handle every `lane wait` exit code explicitly:

| exit | meaning | you do |
| --- | --- | --- |
| `0` | target status (`done`) reached or worktree removed | When the lane reached the target status, inspect `lane capture <handle>`, git state, and PR state. When the worktree was merged or removed (`lane capture` exits `5`), inspect branch and PR state only. Act on the completed lane, then re-arm `lane wait` over the remaining active handles before ending the turn. |
| `1` | timeout, unknown or ambiguous handle, or invalid `--status` | Run `lane status --all` and `lane capture <handle>` to reconcile active handles and separate active work from a silent stall or an open dialog. If `lane send` refuses an open dialog with exit `3` (`agent_waiting`), on Rex send the keystroke with `rex send-key` on the block ID, or ask the user when the prompt requests ungranted authority. Check GitHub CI or merge-queue progress, act on anything ready, and re-arm `lane wait` for the live handles. |
| `2` | CLI usage error | Fix the flags or missing `<worktrees...>` argument, then re-arm `lane wait`. |
| `3` | agent exited | `lane capture` exits `5` when no live agent runs, so inspect git, PR, and multiplexer pane state before deciding to advance, fix, or relaunch. To relaunch a closed session, run `lane open <handle> --continue` on a local lane or plain `lane open <handle>` on a remote lane (`--continue` and other local-only flags are refused on remote lanes, and a live session is only focused). |
| `4` | stalled (no status 30 s after a prompted launch) | Run `lane capture <handle>` first to inspect the screen, then answer a safe prompt or intervene with `lane send <handle> ...` and re-arm `lane wait`. |

### Sync the run ledger on remote hosts

On each monitoring tick, run `node <poteto-mode-dir>/scripts/ledger.mjs pull --live` on the controller. It collects remote usage and pulls new rows since each host's last successful sync. Use `--run <id>` outside the active run.

Before `lane remove <handle>`, stop the writers on that host and [drain their drop-boxes](ledger.md#paths-and-run-selection). Run `node <poteto-mode-dir>/scripts/ledger.mjs pull --final --host <host>` on the controller to archive the Leaf DBs. Check the host's JSON result for `status: "ok"`. If it says `unreachable`, keep the lane and retry. `ledger.mjs totals` shows the last successful sync.

### Closing finished lanes and worktrees

Remove every finished lane or lane worktree with `lane remove <handle>`. `lane` stops the agent, closes its tab or session and all its panes, deletes the worktree, and clears its lane state and pointer. Use `--force` only after you verify that you have committed, pushed, or merged any edits you need. Add `--keep-branch` to preserve the branch ref (for a lane on another host, `--keep-branch` brings the branch home through GitHub first and refuses modified or untracked files unless the lane is already pulled or merged; if the host is unreachable, `--force --keep-branch` marks the controller pointer forgotten without pushing and leaves the remote tree in place).

Never delete a lane worktree with raw `git worktree remove`. Git removes the directory and leaves the tab or session and its agent running against a deleted folder. `lane close <handle>` keeps a local worktree and refuses lanes on another host. Use `lane remove` to delete the worktree.

For lanes the controller created with `--remote=<host>`, run `lane remove <handle>` on the controller machine that manages the host. Never run `lane remove` over SSH inside the host's repository. For an intact remote lane record (`host` is not `"local"`), the host treats the record as foreign, so `lane remove` over SSH reports not found and removes nothing.

A lane is managed from the machine that created it; another host treats its record as foreign. Whichever host or lane created a child lane removes it with `lane remove <child>` before finishing, because a child created locally on another host has `host: "local"` there and no pointer on the controller. Never fall back to raw `git worktree remove` inside a lane.

Check `lane list` and `lane worktrees` for stale worktrees, and end a run with `lane worktrees --prune --lanes` to prune finished lane worktrees that pass every safety check. Because `lane worktrees --prune --lanes` spans every configured host and does not check ignored files, `hidden` edits, `autostash`, `reflog` commits, or pinned chats, mark every held, pinned, or in-use lane worktree with `lane worktrees --keep <handle or path>` (per [worktree-cleanup.md](../playbooks/worktree-cleanup.md)) before pruning, and skip the prune if any lane worktree in its scope was not audited. On Rex, check remote host tabs with `rex -S <remote-server> window ls --all`. If an out-of-band deletion or unreachable `--force` left orphan lane worktrees or forgotten pointers on a host, run `lane remote gc <host> --dry-run` to list candidates (plain `lane remote gc <host>` needs an interactive terminal to confirm).

## Watch status files and pull requests

`lane wait` reports only the status that the lane driver shows. It never reports a line that a lane wrote to its status file, a failed check, or a pull request that a merge queue dropped. When lanes report through status files or open pull requests, also run the [lane watcher](../../remote-lanes/scripts/poll.sh) in the background. [Monitor](../../remote-lanes/SKILL.md#monitor) gives its arguments and its output.

The watcher is a background process, and a background process can stop without waking you. Never read a quiet hour as an hour in which nothing happened.

- At the start of every turn and every tick, run `poll.sh --check <state-dir>`.
- `LIVE` means that a running watcher started a cycle within the last three intervals, or within the last three minutes when that is longer.
- `STALE` means that no watcher is running, or that the watcher has been stuck inside one cycle for that long. The line names the time of the last cycle and says how the watcher ended, such as `CHANGED`, `NO-CHANGE`, or `SIGTERM`. Read every lane's status file and the state of every open pull request now, and act on what you find. Then start the watcher again in the background with the command that the output prints. A watcher that was stuck leaves when it sees the new one.

## Arm it

1. Inside T3 Code, where `schedule_task` is available, print the task's arguments and pass the fields to `schedule_task` unchanged. Record the returned `scheduledTaskId` in the decision trail.

   ```sh
   node /path/to/poteto-mode/scripts/liveness.mjs schedule <run-dir> --title "<run> watchdog"
   ```

   The task posts a tick into this thread every 20 minutes (`--every <minutes>` changes it) and keeps firing across a Claude Code restart.

   Add `--watcher <state-dir>` when the run uses the lane watcher. Add `--flake-repo <owner/name>` once for each repository when the run lands pull requests. The tick then checks the watcher and runs the [flake gate](flakes.md#gate-each-landing-run), so both happen in a session that would otherwise take no turn.
2. Outside T3 Code on Claude Code, arm a heartbeat every 15 to 20 minutes with the `loop` skill, using the printed `prompt`. It runs inside Claude Code, so it catches a subagent that waits on its own child, a missed `lane wait` re-arm, or a CI wait, but it dies in a restart.
3. On Antigravity, arm a recurring cron every 15 to 20 minutes with `schedule` (`CronExpression: "*/15 * * * *"` or `"*/20 * * * *"`, `IsDaemon: false`, and a `Prompt` that checks `lane status`, open PR checks, the run checklist, `poll.sh --check <state-dir>`, and the flake gate). Record the returned task ID so you can cancel it when the run finishes.

## Keep the registry

- When you launch a background agent, run `liveness.mjs start <run-dir> <agent id> <label> <worktree>` with the `agentId` the `Agent` tool returned. Pass `-` as the worktree for an agent that writes nowhere.
- After you audit an agent's result, run `liveness.mjs done <run-dir> <agent id>`.
- T3 Code subagents stay out of the registry. T3 Code wakes the thread when each one finishes, and `task_status` reports on one mid-run.

## Read a tick

The tick runs `liveness.mjs check <run-dir>` and acts on each line.

| line | meaning | you do |
| --- | --- | --- |
| `OK` | a process other than a shell runs in the agent's worktree, or the transcript changed in the last 15 minutes | Nothing. |
| `ENDED` | the agent's last message is final text with no tool call, unchanged for 3 minutes, and nothing runs in its worktree. It finished, or it waits on something that will not wake it | Read the final message. Unless it waits on work still running elsewhere, audit the work or take over the steps it left. Run `done`. |
| `STALLED` | no transcript write for 15 minutes and nothing running in the worktree | Read the end of the transcript, then resume the agent with `SendMessage`. Say what stopped it and what is on disk, and paste the run's standing orders if it has them. |
| `PENDING` | a queued `delegate_task` call | Launch it as [Launch T3 Code tasks from a tick](#launch-t3-code-tasks-from-a-tick) says. |

A tick armed with `--watcher` also prints the result of `poll.sh --check`, and a tick armed with `--flake-repo` runs the flake gate. Act on `STALE` as [Watch status files and pull requests](#watch-status-files-and-pull-requests) says, and on a gate exit code of `3` as the [flaky-test rules](flakes.md#gate-each-landing-run) say.

A verdict is a reason to look, not proof. A process the agent left behind, such as a dev server, keeps it `OK`. A tool that works outside the worktree, or any tool where `lsof` is missing, as on Windows, reads `STALLED` after 15 minutes. Read the transcript before you resume anything.

## After a restart

A notice that a background task "didn't finish before the previous session ended" means Claude Code restarted. Every agent in the registry stopped with it, whatever `check` reports for the next 15 minutes. Read the end of each transcript now, then audit or resume each agent.

## Launch T3 Code tasks from a tick

`delegate_task` refuses with `parent_not_active` in a turn that a Claude Code background-task notice woke. A user turn, a T3 Code child's completion and a scheduled task's run can all launch. When a launch is refused, queue it:

1. Write the [t3-task.mjs](../scripts/t3-task.mjs) output to `<run-dir>/wake/<name>.json`.
2. Call `run_scheduled_task_now` with the watchdog's `scheduledTaskId`.

The tick lists each file as `PENDING`, launches it, and deletes the file once T3 Code accepts the task. The file's `clientRequestId` makes a repeated launch the same request.

## Disarm it

When the run finishes, disarm the recurring watchdog so it stops waking the thread:

- Inside T3 Code, delete the task with `delete_scheduled_task` and confirm with `list_scheduled_tasks` that it is gone.
- On Claude Code outside T3 Code, stop the `/loop` schedule.
- On Antigravity, cancel the recurring `schedule` task with `manage_task` (`Action: "kill"` on its task ID from `Action: "list"`).
