---
name: remote-lanes
description: Run GitHub issues in parallel as unattended coordinator lanes on remote hosts with lane and tackle, then monitor, recover, and land them. Use when asked to open lanes, deploy remote agents, work a wave plan overnight, or resume and monitor running lanes.
---

# Remote lanes

One lane is one coordinator agent on a remote host, started by `lane add --remote`, that runs tackle over an ordered list of issues and edits no code itself. You are the parent coordinator. You write briefs, open lanes, answer prompts, keep hosts healthy, and run the landers.

Read host definitions and GitHub accounts from `${XDG_CONFIG_HOME:-~/.config}/lane/config.yaml`. Run `lane config path` to print the active config file path on the controller. The `hosts` table names each remote host, and `github.author` and `github.reviewer` hold the authoring and reviewing accounts.

## Before the first lane

Check each host in the `hosts` table once before opening lanes, because a lane cannot repair host setup itself.

- Confirm `gh auth status` shows both the `github.author` and `github.reviewer` logins from `${XDG_CONFIG_HOME:-~/.config}/lane/config.yaml`. On a macOS host, `gh` reads the macOS keychain, so run the check inside a multiplexer session (for example `rex -S <host> run ...`) instead of plain SSH.
- Confirm the `tackle` skill is installed on each host.
- Confirm the owner's pstack model sheet is present in the user config on each host. The launcher installs the controller’s role map in the remote checkout before the child starts. Independently opened workspaces use their own defaults.
- Check that Node 22.13 or newer can load `node:sqlite` on the controller and every host. Set `ledger` to the installed [ledger.mjs](../poteto-mode/scripts/ledger.mjs) and `T` to [tackle.mjs](../tackle/scripts/tackle.mjs) on each machine.
- Verify `${XDG_CONFIG_HOME:-~/.config}/lane/config.yaml` defines the `hosts` table, `github.author`, `github.reviewer`, and the intended agent profiles. For unattended Claude profiles check `--permission-mode auto` in `args`. Check your own session model as well, because it is separate from the lane profile.
- Run the [flake gate](../poteto-mode/references/flakes.md#gate-each-landing-run) for each repository that the wave lands in. Act on every line that it prints before you open a lane, so that no lane starts behind a flaky test that nobody is fixing.

## Record milestones

Use the controller's active [Run DB](../poteto-mode/references/ledger.md) for the wave. Save its ID as `WAVE`, or choose a unique ID for a new run. Give every host that same ID. Use the host's own `PSTACK_RUNS_DIR` or the default `~/.agents/pstack/runs`. If you override the directory, make it available to the lane driver's Node processes too.

Set `host` to `local` on the controller and to the configured host key on each remote host. Where the wave has no Run DB yet, run `node "$ledger" start --run "$WAVE" --workflow-tag remote-lanes --host "$host" --no-pointer` once before opening lanes.

Give each writer a unique handle that starts with the watched prefix. Record each transition with `node "$ledger" status "$handle" <kind> [detail] --run "$WAVE" --agent "$handle" --host "$host"`. Quote the detail as one argument. Each writer records its own SQLite Leaf DB. Keep the explicit wave ID when tackle changes `PSTACK_RUN`. Use a separate tackle run ID for each independent issue list.

## Optional host supervision

Default to parent monitoring and an on-demand lander. For an unattended wave with several lanes on a host, the controller can instead assign one combined supervisor and lander per host. Choose before writing the briefs. Keep the `coordinators` role, parent map and exact effort. No extra lander runs alongside it.

1. Give each host a fresh ID `<run>` that starts with the watched prefix. Set up `~/lanes/<run>` outside the worktrees for the watchdog binding, heartbeat, and control markers. Give the [supervisor](templates/host-supervisor.md) the [lander brief](templates/lander-brief.md), handles, lane blocks, issues, ownership table, and host's absolute runs directory. Use that directory for every tackle writer, reader, and claim on the host. Record supervisor and lander events as `<run>-supervisor` in `$WAVE`. Select the [repository landing policy](templates/landing-policy.md) only when authorized.
2. With the first lane, start the supervisor as a separate session in a read-only anchor. Resolve its profile as described under [Open lanes](#open-lanes). Record the launch identity and [bind and start its watchdog](host-watchdog.md) in the same launch step. Verify both and record delegation before handing off local decisions. Update the roster as each remaining lane opens.
3. The supervisor owns local recovery, in-scope prompt handling and uncontested [file rulings](templates/lane-brief.md#file-ownership-in-supervised-runs). The controller observes, handles cross-host decisions, owner questions and escalations, and retains the controller watchdog and final cleanup. After escalation only the controller rules. The supervisor relays that ruling verbatim and checks the ACK. Never have both layers answer the same request.
4. For takeover, request pause, verify acknowledgment or confirmed exit, and reconcile open grants, questions, GitHub, and the landing claim. Record the new decision owner and time in the Run DB before intervening. If ownership is uncertain, hold affected work. A stale heartbeat alone cannot transfer authority.

## Write the brief

Start from [templates/lane-brief.md](templates/lane-brief.md). Include these items in every brief.

- The exact command to run (`/tackle --worktrees <root> <issues in merge order>`), and the rule that the lane delegates fixes through `poteto-mode` and edits no code itself.
- A reminder to verify that `origin` is configured in the anchor checkout, and to add `origin` if missing.
- The repository house rules for unattended work, including CI as the merge gate, no `git stash`, and worktrees only.
- The memory cap and build concurrency limits for the target host OS (see [Outages](#outages)).
- When blocked, comment on the issue as `github.author`, record `STOPPED`, run `lane worktrees --prune --lanes`, and continue with independent issues.
- Any owner rulings for the lane's issues, quoted with links to where they are posted.
- The rule never to run `rm -rf "$VAR/..."`, which triggers an unanswered permission prompt. Use a literal path or `"${VAR:?}"`.
- The rule to rerun a timing test alone when it fails on a busy host before trusting the failure.
- The [milestone command](#record-milestones), wave ID, host key, handle, and tackle run ID. Include the full GitHub pull request URL in `PR`, `LANDING`, and `DONE` details.
- The [flaky-test rules](../poteto-mode/references/flakes.md). The lane records each flaky failure and reports `FLAKE <issue-url>` when a fix is due. You start the fix.
- No wait for a merge. A lane that needs work from an open pull request in another lane writes `QUESTION`, and you decide the order. For a lane that opens its own pull request without tackle, start from the [pull request lane brief](../coordinator/templates/pr-lane-brief.md) instead. That brief stacks dependent work on the open pull request and reports `CODE-READY` before CI finishes.

## Open lanes

Use a short lowercase handle for each new worktree. Start with the two-character project ID from `~/.agents/pstack/project-ids.json` (lowercase repository key), falling back to the repository’s first two word initials or the first two letters of one word. Append `pr<number>` for a PR, the issue number for issue work, or nothing for unnumbered work. Finish with a hyphen and a unique label. For SampleApp use `sapr7-d`, `sa7-d`, or `sa-d`. Use the first assigned issue for a shared batch. Pass `--name <handle>` when the branch differs. Keep the original handle when reopening.

Resolve `coordinators` through [role routing](../poteto-mode/references/role-routing.md) in the originating project before launching each delegated lead. Use the resolved harness, model and exact effort for `profile`. Check the profile’s actual launch arguments. If no profile matches, use the [coordinator command helper](../coordinator/scripts/lane-agent.mjs) from the originating checkout, e.g. `profile=$(node /path/to/coordinator/scripts/lane-agent.mjs --session codex)` for a Codex parent. Use its output as a single quoted `--agent` value and preserve required host-specific launch options. Stop on resolution failure. Never substitute a prose role or a generic profile.

For every new workspace, set `lane_map` to the absolute path of the installed [pstack launcher](../poteto-mode/scripts/lane-map.mjs) and `parent_harness` to the controller’s harness (for example, `codex`). It runs `lane add` with the [parent map](../poteto-mode/references/role-routing.md#new-lane-workspaces). Stop if setup fails.

Set `handle`, `host`, `profile`, and `brief` for each lane, then run the launcher from the originating checkout.

```sh
node "$lane_map" --session "$parent_harness" add "$handle" --remote "$host" -a "$profile" --base origin/main -b -P "$brief"
```

- Run one `lane add` per shell command. Pass a host key from the `hosts` table to `--remote`.
- On `lane open`, do not pass `--target-name`, `-c`, or `-P` for a remote lane.
- Open one lane per host first and inspect its screen with `lane capture <handle> -n 40` until it passes its initial prompts, then open the remaining lanes.
- Split a wave across hosts by component or module boundary. Lanes that modify the same module conflict with each other, so run those sequentially in one lane.
- Size concurrency to each host's memory, CPU, and CI load. A 16-core, 32 GB Linux host that also runs CI holds about four lanes under the memory and build limits below. A smaller macOS host holds at least two lanes. Plan for 60 to 90 minutes per issue.
- Before you place each lane, read the project's house rules for a placement rule, such as a core budget for each host or a step that scales the CI runners down first. Follow that rule when it exists. Without one, count the lanes on each host with `lane status --all`. List the busy self-hosted runners with `gh api orgs/<org>/actions/runners --jq '.runners[] | select(.busy) | .name'`. When the runners belong to the repository, query `repos/<owner>/<repo>/actions/runners` instead. Place the lane on the host with the fewest lanes and busy runners. State each host's lane cap and its basis in the run plan. Place at most one lane that loops timing tests, such as a flaky-test fix, on a host. A timing test can fail on a runner whose machine also runs lanes, so record such a failure under [When the runner is the cause](../poteto-mode/references/flakes.md#when-the-runner-is-the-cause).

## Monitor

Keep the [controller watchdog](../poteto-mode/references/watchdog.md) active. In supervised mode the controller still monitors the run, including the supervisor status and watch block. The supervisor performs the local interventions below. Act on `ALERT` and `ESCALATE` promptly. Track `HELD` through the exact ACK and release, and reconcile any missing ACK with its decision owner. Use the controller for Lane operations unavailable on the host.

Run [scripts/poll.sh](scripts/poll.sh) in the background with `scripts/poll.sh --run "$WAVE" <state-dir> <project-dir> <handle-prefix> 90 300 [host...]`. Add `--runs-dir <dir>` to select a different controller store. Without `--run`, the watcher uses `PSTACK_RUN` or the project pointer. Give it the lane host keys. Omit them for local work.

Each cycle runs `ledger.mjs pull --live` through the lane driver for the named hosts. The watcher reads matching `lane_status` events across the Run DB and live leaves. It prints `<host>:<handle> <kind> <detail>` and queries GitHub for each pull request URL. `UNREACHABLE <host> <last_sync_at>` marks stale host data. The timestamp is `never` until the first successful pull. Open `/pstack-monitor --run <wave-id>` and select **Full run** to replay all events. The watcher exits on a change and prints its restart command.

- Start the watcher again before you act on a wake. Nothing watches while it is stopped. A second copy on the same state directory prints `ALREADY WATCHING pid <n>` and exits. A watcher that another one replaced prints the same line when it leaves, because the other one still watches. A watcher that was replaced after it had found a change prints that change as usual, so one change can wake you twice. A watcher that a signal stops prints `NOT WATCHING NOW` and the same command before it exits.
- Run `scripts/poll.sh --check <state-dir>` at the start of every turn. `STALE` means that no watcher is running, or that the watcher has been inside one cycle for at least three intervals and at least three minutes. Pull live events, audit every lane in `/pstack-monitor`, check every open pull request, then start the watcher again. Arm the watchdog with `--watcher <state-dir>` so that each tick runs the same check when no turn does.
- Read each pull request line as `pr <owner>/<repo>#<n> state=<state> head=<sha> ci=<result> review=<decision> queue=<queue>`. The watcher wakes you when `state` or `queue` changes and when CI turns green on a head. A review, a new head, a pending check, or a failed check alone does not wake it, because lanes repair their own red CI and review rounds.
- A line carries `retried=<n> retried-ids=<ids>` when the checks of that head carry `<n>` warnings of a test that failed and then passed a rerun. Each id stands for one test in one job. The watcher wakes you when a pull request shows an id that it did not show before, so a rerun of a job wakes you and a shorter list does not. The line of a merged pull request also counts the checks of the merge commit, as they stood when the watcher first saw the merge. Record those failures at once with `flake.mjs retried --record <pr>`, as [Record the failures that a CI retry hid](../poteto-mode/references/flakes.md#record-the-failures-that-a-ci-retry-hid) says, because the next push replaces the head and its warnings.
- A `PRS UNREADABLE` line means that the watcher could not read the state of the pull requests, and the line gives the cause. Until the line clears, read each pull request yourself with [pr-landing.mjs](../poteto-mode/scripts/pr-landing.mjs), as `pr-landing.mjs status <pr-url>...`.
- Act on `queue=dropped` at once. The line gives the reason, the time, and the failed merge-queue run. Classify that run under the [flaky-test rules](../poteto-mode/references/flakes.md) before anyone requests the merge again.
- Ignore progress-only wakes (`PR <n>`, `MERGED <n>`, and a green check on a pull request that its lane still drives). Act on `DONE`, `LANDING`, `BLOCKED`, `QUESTION`, `FLAKE`, `IDLE`, `UNREACHABLE`, a dropped pull request, a `retried=<n>` count, a waiting prompt, or a dialog. On a progress-only wake, restart the poller without taking action.
- Start the fix for a `FLAKE` line as the flaky-test rules say. Answer a `QUESTION` in the lane's pane with `lane send`.
- Keep the state directory, briefs, and helper scripts outside the session scratchpad. A session restart clears a scratchpad and breaks the poller with exit code `127`.
- Wait on a single CI run in the background with `gh run watch <id> --interval 60 --exit-status`.
- Read `lane status` accurately. Valid status values are `working`, `waiting`, `done`, `stalled`, and `-`. A `-` means the lane has no reported status, which is neither an error nor finished. Treat a lane as finished only when its status column is `done`, and keep in mind that `done` on a coordinator lane means only that the coordinator is idle while a background owner may still be working.
- Answer prompts and dialogs through the right channel. `lane send` refuses an agent whose status is `waiting` and exits with code `3` (`agent_waiting`). Permission prompts show `waiting` in `lane status` and must be answered through the host's multiplexer, for example `scripts/remote-rex.sh <ssh-host> send <handle> "<option number>"` on a Rex host. Tip dialogs do not show `waiting` in `lane status`. The poller detects them from `lane capture <handle> -n 25`, and you answer them with `lane send <handle> "<option number>"`.
- Expect common startup prompts such as directory read approval (allow all) and auto-mode environment prompts (dismiss). Autocompact suggestions need no reply. Full-screen views such as a usage screen need `Escape` sent via the multiplexer (on Rex, inspect with `rex -S <host> session inspect <session>` and send `escape` with `rex -S <host> send-key -s <session> -b <block> escape`).
- Capture the screen with `lane capture <handle> -n 40` before every send. A session may have exited to its shell, and a resumed session can hold multiple panes (agent, editor, shell). Text sent to the wrong pane types into a shell or editor buffer. The agent pane shows `auto mode on` or `esc to interrupt`, and [scripts/remote-rex.sh](scripts/remote-rex.sh) selects it on a Rex host. Restart an exited agent in its worktree with the profile's continue command.
- Keep a separate watcher state directory for each run and handle prefix.
- Never brief a "wait while load exceeds N" rule on a Linux or WSL host. Background polling holds WSL load averages high even when the CPU is mostly idle, stalling lanes indefinitely. Cap concurrency with build flags (`-j`), build slots, and memory limits instead.
- Handle pane-agent questions directly. A pane agent writes `[pane-agent NAME] question ID: .../question.md` to the lead's prompt instead of waking a background subagent. Brief the lead to answer with `pane-agent.mjs send --name NAME --text ... --answer ID`. When a lane goes quiet, check `/tmp/pstack-panes/*/` for any `question.md` that has no newer `result.md`.
- Wait for a GitHub Actions run to finish before reading failure logs. GitHub serves no job log while a run is in progress and cancels superseded runs.

## Land

On each host, use [tackle's SQLite queue](../tackle/SKILL.md#landing) in the assigned runs directory. Check `node "$T" queue "$REPO"` and `node "$T" status "$RUN"` for the tackle run at its head.

- Run the [flake gate](../poteto-mode/references/flakes.md#gate-each-landing-run) before each landing turn that you start or authorize. Start the fix for every `fix-due` test first.
- In supervised mode, the existing supervisor runs `/tackle land` only on an approved `LANDING`. Release on idle or blockage and resume monitoring. Keep one claim per queue and never skip a blocked head.
- Otherwise run one lander lane per host from [templates/lander-brief.md](templates/lander-brief.md), which runs `/tackle land`.
- In parent-monitored mode, start the lander when a lane writes `LANDING`. When it writes `IDLE`, it has released its claim. Send `/tackle land` again when the next landing PR is ready.
- Land one PR at a time across all hosts when lanes edit shared files such as a ledger or changelog, because each merge to `main` puts other open landing PRs behind and triggers another CI run. The controller gives the first ready host queue head an exclusive turn through its verified merge or confirmed withdrawal. Never skip an earlier approval within a host queue.
- To land in parallel instead, brief lanes not to edit shared prose or ledger files, and update those shared files once at the end in a separate PR. An approved, green landing PR without merge conflicts can then merge while behind `main`.
- When a macOS CI job fails on timing tests, inspect the job's `runner_name` before spending a review round or failure strike. Running `gh run rerun --failed` reuses the original runner selection. Cancel a stuck attempt and run `gh run rerun <id>` to request a fresh runner assignment. Use [scripts/wait-lateness.py](scripts/wait-lateness.py) to measure timer overshoot on a suspect macOS host, because a utility QoS clamp delays timed waits and trips timing tests.
- If a lander merges `main` into a landing branch and re-approves, its safety check refuses to merge as self-approval. Brief the lander to record `BLOCKED <pr-url> merge-ready at <full sha>`, run `lane worktrees --prune --lanes`, and stop. From the parent coordinator, verify that `github.reviewer` approved that head SHA, every CI check is green, and `gh api repos/<owner>/<repo>/compare/main...<sha>` shows `behind_by` 0. Then merge as `github.author` with `gh pr merge <n> -R <owner>/<repo> --squash --match-head-commit <sha> --delete-branch`. After verifying the merge, have the lander run `node "$T" update --run "$RUN" --unblock-landing` and repeat `/tackle land` to record the landing.

## Outages

A runaway test or probe can exhaust memory on a Linux or WSL host, causing the OOM killer to terminate the multiplexer service and end every lane on that host.

- Cap tests, probes, and fuzz binaries in every brief. On Linux or WSL, run them under `systemd-run --user --scope -q -p MemoryMax=6G -p MemorySwapMax=0 <cmd>` (or `ulimit -v 6291456` when `systemd-run` is unavailable). On macOS, enforce an explicit size ceiling inside tests that exercise unbounded allocations. Cap build parallelism (for example `cargo -j 4`) and run one build at a time per lane.
- Diagnose a Windows host over SSH with `ssh <host> 'powershell -NoProfile -Command -' < scripts/winhealth.ps1` using [scripts/winhealth.ps1](scripts/winhealth.ps1). Once WSL answers, run `dmesg | grep -i oom` to find the killed process.
- Wait before running `wsl --shutdown`, because it terminates every session in WSL across all projects.
- Recover after a multiplexer restart with `lane resurrect`, or reopen lanes one per command with `lane open <handle>` (with no flags). Then send [templates/resume-after-outage.md](templates/resume-after-outage.md) via `lane send <handle> -f <skill>/templates/resume-after-outage.md`. Each coordinator reconciles tackle status, the Run Monitor, its worktrees, and GitHub.
- After a Windows reboot, a WSL distro stops if no holder process is running. Run `ssh <host> 'powershell -NoProfile -Command -' < scripts/wslhold.ps1` using [scripts/wslhold.ps1](scripts/wslhold.ps1) before reopening lanes, and leave the holder running after the run ends.

## Finish

- In supervised mode, reconcile the evidence behind `FINISHED` or `STOP`, verify the watcher exited and the claim was released, and preserve unresolved work. The controller owns final cleanup.
- After writers stop, drain their [worktree drop-boxes](../poteto-mode/references/ledger.md#paths-and-run-selection). Before removing a host's lanes, run `node "$ledger" pull --final --run "$WAVE" --host "$host"` on the controller. Verify the host reports `ok`. Preserve its leaves and retry if the host is unreachable.
- Remove each finished lane workspace with `lane remove <handle> -f` after its landing PR merges and its checkout is clean and not ahead of `origin/main`. Remove lander lanes last.
- Run repository post-merge chores once at the end.
- End every run path with `lane worktrees --prune --lanes`, including after a failure, outage, or early stop.
- Report per lane which issues landed, which issues stopped and why, and what remains running. Add the output of `flake.mjs list --since <run start> --repo <owner/name>`, as [Report what flaky tests cost](../poteto-mode/references/flakes.md#report-what-flaky-tests-cost) says.
