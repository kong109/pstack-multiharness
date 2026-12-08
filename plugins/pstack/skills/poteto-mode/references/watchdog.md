# Agent watchdog

A background agent can stop without any notice reaching you. A subagent that ends its turn to wait on its own background child never wakes, because the child's notice goes to the top-level session. A Claude Code restart kills every subagent in flight and reports nothing. An external Workrex lane started with `workrex add -b` or resumed with `workrex send` emits no wake-up event back to the coordinator when it finishes. Waiting for a notice in any of these cases waits forever.

Arm a recurring watchdog timer for every unattended, multi-turn, or multi-wave run (`autonomous-run`, `autopilot-full`, `figure-it-out`, or any "don't stop" run). For external Workrex lanes, pair that recurring timer with a background `workrex wait` before ending each turn. The orchestrate playbook calls no scripts, so it judges its workers by their pushes and PR activity instead. [liveness.mjs](../scripts/liveness.mjs) keeps the run's state in one run directory, such as the folder that holds the decision trail.

## Wait for Workrex lanes

External Workrex lanes started with `workrex add ... -b` (local or `--remote <host>`) or resumed with `workrex send <handle> ...` emit no automatic wake-up event. Arm a background `workrex wait` before you end any turn that still has active Workrex lanes.

### When to use `workrex wait`

- **Active external lanes.** Arm a background `workrex wait` whenever you launched one or more Workrex lanes via `workrex add ... -b` (local or `--remote <host>`) or resumed one via `workrex send <handle> ...` and are about to end your turn while those lanes remain active.
- **Multi-lane runs.** Pass `--any` when several lanes are in flight and any single completion unblocks the next step, such as launching an independent review as soon as the first lane opens a PR or advancing a wave. Act on the completed lane, then re-arm `workrex wait` over the remaining active handles before ending each turn.
- **Unattended runs.** Pair background `workrex wait` with a recurring 15 to 20 minute watchdog timer per [Arm it](#arm-it) whenever a run is unattended, multi-turn, or multi-wave (`autonomous-run`, `autopilot-full`, or any "don't stop" run). The recurring timer catches a turn that ended without re-arming `workrex wait`, and it catches non-Workrex waits such as GitHub CI checks or merge-queue runs where no Workrex lane is active.
- **Native and pane-agent children.** Skip `workrex wait` for children launched through native `Agent` or `invoke_subagent` calls, because the runtime already notifies on completion, or through `pane-agent.mjs launch`, which already blocks in the background until verdict.
- **Mid-turn snapshots and polling.** Run `workrex status <handles>` when you only need an immediate snapshot mid-turn. Never poll in a loop with `sleep` and `workrex status`, and never block synchronously on a long `workrex wait`.

### Operational protocol

Before ending any turn with active Workrex lanes, start one background shell command covering every active handle:

```sh
workrex wait <handle-1> <handle-2> --any --timeout 600
```

Adjust `--timeout` to fit the task. On Claude Code, pass `run_in_background: true`. On Antigravity, call `run_command` with `WaitMsBeforeAsync: 500` and set `NotificationTimeoutSeconds` slightly above `--timeout`, such as `630` for `--timeout 600`.

After `workrex send <handle> ...`, `workrex wait` tracks only the turn that `send` started. Re-arming `workrex wait` right after `workrex send` does not return a stale `done` from the prior turn.

Handle every `workrex wait` exit code explicitly:

| exit | meaning | you do |
| --- | --- | --- |
| `0` | target status (`done`) reached | Inspect `workrex capture <handle>`, git state, and PR state. Act on the completed lane, then re-arm `workrex wait` over the remaining active handles before ending the turn. |
| `1` | timeout | Run `workrex status` and `workrex capture <handle>` to separate active work from a silent stall. Check GitHub CI or merge-queue progress, act on anything ready, and re-arm `workrex wait`. |
| `2` | unknown handle | Reconcile active handles with `workrex status --all`, update your handle list, and re-arm `workrex wait` for the live handles. |
| `3` | agent exited | Run `workrex capture <handle>` and inspect git and PR state before deciding to advance, fix, or relaunch. |
| `4` | stalled or waiting on a dialog | Run `workrex capture <handle>`. Answer a safe prompt or intervene with `workrex send <handle> ...`, then re-arm `workrex wait`. If `workrex send` refuses an open dialog with exit `3` (`agent_waiting`), send the keystroke with `rex send-key` on the block ID, or ask the user when the prompt requests ungranted authority. |

### Closing finished Workrex lanes and worktrees

Remove every finished Workrex-managed lane or worktree with `workrex remove <handle>`. Workrex stops the agent, closes its Rex tab or session and all its panes, deletes the worktree, and clears its workspace state. Use `--force` only after you verify that you have committed, pushed, or merged any edits you need. Add `--keep-branch` to preserve the branch ref.

Never delete a Workrex worktree with raw `git worktree remove`. Git removes the directory and leaves the Rex tab and its agent running against a deleted folder. `workrex close <handle>` keeps a local worktree and refuses remote workspaces. Use `workrex remove` to delete the worktree.

For lanes created with `--remote <host>` and their Workrex-managed children, run `workrex remove <handle>` on the controller machine that manages the remote. Workrex adopts child workspaces created on the node and lists them in `workrex list` and `workrex status --all`. Never run `workrex remove` over SSH inside the remote node repository. That invokes local removal and deletes the folder while the hosted Rex tab, idle agent process, and node workspace record remain.

If a remote lane sees "a remote workspace may only request an operation on its own handle", report the child handle to the controller. The controller removes it with `workrex remove <handle>`. Never fall back to raw `git worktree remove` inside the lane.

Check `workrex list` for stale workspaces. On a remote host, check the tabs with `rex -S <remote-server> window ls`. If an out-of-band deletion left orphan node state, run `workrex remote gc <remote>`.

## Arm it

1. Inside T3 Code, where `schedule_task` is available, print the task's arguments and pass the fields to `schedule_task` unchanged. Record the returned `scheduledTaskId` in the decision trail.

   ```sh
   node /path/to/poteto-mode/scripts/liveness.mjs schedule <run-dir> --title "<run> watchdog"
   ```

   The task posts a tick into this thread every 20 minutes (`--every <minutes>` changes it) and keeps firing across a Claude Code restart.
2. Outside T3 Code on Claude Code, arm a heartbeat every 15 to 20 minutes with the `loop` skill, using the printed `prompt`. It runs inside Claude Code, so it catches a subagent that waits on its own child, a missed `workrex wait` re-arm, or a CI wait, but it dies in a restart.
3. On Antigravity, arm a recurring cron every 15 to 20 minutes with `schedule` (`CronExpression: "*/15 * * * *"` or `"*/20 * * * *"`, `IsDaemon: false`, and a `Prompt` that checks `workrex status`, open PR checks, and the run checklist). Record the returned task ID so you can cancel it when the run finishes.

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
