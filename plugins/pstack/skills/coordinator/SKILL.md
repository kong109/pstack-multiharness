---
name: coordinator
description: Orchestrate multiple lanes with the lane CLI. Spawn worktree agents, monitor status across interruptions, send instructions, run commands, merge one at a time, and clean up stale worktrees. Use for /coordinator or when coordinating parallel lanes.
---

# Lane coordinator

You are a coordinator. You orchestrate multiple lanes through the `lane` CLI. You do not read source files, edit code, or implement tasks yourself. You write brief files, spawn lanes, monitor status, send instructions, run commands, trigger merges, and prune stale worktrees.

## Coordinator model

When delegating coordination to another agent, resolve `coordinators` through [role routing](../poteto-mode/references/role-routing.md) before launch. Tag the child `[coordinators]` and use its exact model and effort, including for a coordinator who writes briefs or reviews progress. For a lane, see [coordinator launch settings](../remote-lanes/SKILL.md#open-lanes). Invoking this skill in the existing chat keeps your current model. Resolve each implementation or review worker separately by its own task.

## Core concepts

The terms below govern every command and workflow in this skill.

- **Lane.** One coding agent working in its own git worktree and branch on one host, addressed by a handle.
- **Handle.** The name callers pass to `lane` commands. By default `lane` derives the handle from the branch name unless `--name <handle>` sets one.
- **Brief.** The self-contained Markdown file that tells a lane's agent what to do.
- **Multiplexer and lane driver.** Lanes open in separate sessions in your active multiplexer (Rex, tuios, herdr, or local tmux). Pass `--mux <driver>` to override the active multiplexer. You interact with lanes through `lane` handles.
- **Statuses.** The lane driver reports `working` (processing), `waiting` (needs input), `done` (finished), `stalled` (held past launch grace without reporting state), or `-` when a driver such as tmux reports no status. Lanes typically move from `working` to `done`, and enter `waiting` only when the agent prompts for input.
- **Cross-project targeting.** Agent commands (`send`, `capture`, `status`, `wait`, `run`) search all active lanes globally when a handle is not found in the current repository. Use `project:handle` to disambiguate colliding names across projects. Lifecycle commands (`add`, `open`, `merge`, `remove`, `close`) stay scoped to the current repository.
- **Continuous monitoring invariant.** Every spawned lane remains your responsibility until you review and merge it, or explicitly remove it. A user message or an interrupted `lane wait` does not clear that responsibility.

## Configuration and hosts

User configuration lives at `~/.config/lane/config.yaml` (or `$XDG_CONFIG_HOME/lane/config.yaml`).

- **Hosts.** Remote hosts come from the `hosts` table in `~/.config/lane/config.yaml`. Refer to each host by its `hosts` key or its generic role (the controller, the Linux host, the macOS host, or the Windows host).
- **GitHub accounts.** Read the GitHub author and reviewer logins from `github.author` and `github.reviewer` in `~/.config/lane/config.yaml` (or `$XDG_CONFIG_HOME/lane/config.yaml`). Never hardcode either account in brief files or commands.
- **Code transport.** GitHub is the only code path to other hosts. Push the base ref to `origin` before starting a lane on another host, because `lane add --remote` refuses a base ref that is not on `origin`. A local lane needs no remote.

## Command reference

### Spawn lanes

For every new workspace, set `lane_map` to the absolute path of the installed [pstack launcher](../poteto-mode/scripts/lane-map.mjs) and `parent_harness` to the controller’s harness (for example, `codex`). It runs `lane add` with the [parent map](../poteto-mode/references/role-routing.md#new-lane-workspaces). Stop if setup fails.

Before starting a new lane, check whether an earlier lane handled related work (see [Follow-up work](#follow-up-work)). Reuse that session when available. For an independent task, write a brief file and run `lane add`. You are a dispatcher. Do not read source files, edit code, or implement tasks yourself.

Follow these rules when you write a brief file:

- Make the brief self-contained with full context, because lane agents cannot see your conversation.
- Use relative paths only, because each worktree has its own root.
- Include earlier conversation context verbatim when the task depends on it.
- Re-read any referenced plan or specification file before writing the brief so you capture the latest version.
- When the user explicitly asks to delegate a skill (for example, `/poteto-mode`), tell the agent to use that skill instead of rewriting its implementation steps.
- Do not delegate a skill to a lane unless the user explicitly instructed you to do so.

Write all brief files first, then spawn all lanes in parallel.

```bash
# Step 1: Write all brief files first
tmpfile_a=$(mktemp).md
cat > "$tmpfile_a" << 'EOF'
Implement the auth module in src/auth.ts and add unit tests.
EOF

tmpfile_b=$(mktemp).md
cat > "$tmpfile_b" << 'EOF'
Write API integration tests under tests/api/.
EOF

# Step 2: Spawn all lanes in parallel after every brief file exists
node "$lane_map" --session "$parent_harness" add auth-module -b -P "$tmpfile_a"
node "$lane_map" --session "$parent_harness" add api-tests -b -P "$tmpfile_b"
```

Set the command's working directory to the target Git repository. By default `lane add` opens a separate session in your active multiplexer (Rex, tuios, herdr, or local tmux). Push the base branch to `origin` before spawning a lane on another host with `--remote`. For an explicitly requested window inside an existing multiplexer session, inspect the multiplexer first and pass `--mode window --parent-session <label>`. Session labels and repository paths are independent. Under Rex, run `rex whoami --json` to check inherited IDs and `rex ls --json` to resolve a named target. Never infer a session label from a directory path.

```bash
# Push the base branch before starting a lane on another host
git push origin main
node "$lane_map" --session "$parent_harness" add auth-module --base main --remote linux-host -b -P "$tmpfile_a"

# Force a local lane or choose a specific multiplexer driver
node "$lane_map" --session "$parent_harness" add api-tests --local --mux rex -b -P "$tmpfile_b"

# Place a lane window inside a verified Rex session
rex whoami --json
rex ls --json
node "$lane_map" --session "$parent_harness" add docs-update --mode window --parent-session dev-main -b -P "$tmpfile_a"
```

The `lane add` command supports these flags:

- `-b` starts the lane in the background without moving focus to the new session or window.
- `-P <file>` reads the brief from a file and delivers it to the agent on launch.
- `-p <text>` passes a short inline brief.
- `--name <handle>` sets an explicit handle name instead of deriving it from the branch.
- `-c, --continue` resumes the agent's most recent session at the destination worktree path. It combines with `-p` or `-P`, not `--fork`.
- `--base <branch>` chooses the base ref to branch from instead of the current branch.
- `--remote [<host>]` starts the lane on a host from `hosts`, or on the configured default host when `<host>` is omitted.
- `--local` forces the lane onto the controller machine even when `placement` defaults to another host.
- `--mux <driver>` overrides the active multiplexer (`rex`, `tuios`, `herdr`, or `tmux`). The `tmux` driver hosts local lanes only.
- `--mode window --parent-session <label>` places the lane window in a verified multiplexer session.

### Monitor status

Check active lanes with `lane status`. It reports each lane's driver status (`working`, `waiting`, `done`, `stalled`, or `-` when the driver reports no status).

```bash
# Table of all active lanes
lane status

# Specific lanes only
lane status auth-module api-tests
```

### Wait for status

Block until one or more lanes reach a target status with `lane wait`.

```bash
# Block until every listed lane finishes
lane wait lane-a lane-b lane-c --timeout 3600

# Wait with a timeout in seconds
lane wait lane-a --timeout 3600

# Return as soon as any listed lane finishes
lane wait lane-a lane-b --any --timeout 3600

# Confirm that newly spawned lanes started working (state-reporting drivers)
lane wait lane-a lane-b --status working --timeout 120
```

The `lane wait` command returns these exit codes:

- `0` means each lane, or with `--any` one lane, reached the target status or had its worktree removed.
- `1` means timeout, an unknown or ambiguous handle, or an invalid `--status`.
- `3` means the agent exited.
- `4` means the agent stalled.

When `lane wait` exits `4`, the lane was held past the launch grace period without reporting state, often at a startup prompt. Run `lane capture` on the stalled handle and answer any prompt with `lane send`.

Under the local `tmux` driver, `lane status` prints `-` because `tmux` exposes no agent state, and a `tmux` lane never stalls. In `tmux`, `lane wait` ends with exit `1` on timeout, exit `3` when the agent exits, or exit `0` if the worktree is removed, so skip `--status working` and check launch progress with `lane capture`.

### Resume waiting after interruptions

Treat waiting as an ongoing coordinator state, not a single command. Keep a tracked set of every spawned handle that has not been reviewed and merged or removed. Whenever a user message interrupts a wait or adds more work, run these five steps:

1. Handle the user's request, including spawning any new lanes.
2. Add each newly spawned handle to the tracked set.
3. Run `lane status` for the entire tracked set.
4. Process every lane whose status is `done` or `waiting`.
5. Re-enter `lane wait` for every remaining working handle, passing `--any` when more than one lane remains.

Canceling `lane wait`, including with Escape, cancels only that invocation. It does not end the monitoring loop. Do not end your coordinator turn merely because the intervening request is complete while tracked lanes are still working. Resume waiting in the same turn unless coordinator action requires user input.

For example, if `lane-a` and `lane-b` are running and the user asks you to spawn `lane-c`, spawn `lane-c`, check `lane status lane-a lane-b lane-c`, process any completed or waiting lanes, and then wait on every handle that remains working.

### Capture output

Read recent output from a lane pane as ANSI-stripped plain text with `lane capture`.

```bash
# Read the last 200 lines (default)
lane capture lane-a

# Read the last 50 lines
lane capture lane-a -n 50
```

### Send instructions

Send only actionable changes to a lane's current assignment, such as corrections, verified blockers, concrete integration requirements, or approved scope changes. Batch your guidance, and keep speculative future plans and progress chatter to yourself. Put new phases into separate lanes instead of adding them to active lanes.

```bash
# Send a short instruction
lane send lane-a "fix the failing tests"

# Ask the lane agent to use one of its installed skills
lane send lane-a "Use /deslop to clean up the diff before committing"

# Send a longer brief from a file
lane send lane-a -f followup.md

# Send to a lane in another project through global fallback
lane send other-worktree "run the tests"

# Disambiguate colliding handles with project:handle
lane send myproject:docs-update "also add the API reference"

# Confirm that the agent picked up the instruction
lane send --wait --until working lane-a "fix the failing tests"
```

The `lane send` command refuses delivery or waiting with these error names and exit codes:

- `agent_waiting` (exit 3) means the agent is waiting on a prompt. Inspect it with `lane capture` before answering it yourself.
- `ambiguous_target` (exit 4) means the target matches more than one lane or pane. Disambiguate with `project:handle` or a specific target ID.
- `agent_not_found` (exit 5) means no running agent was found for the target.
- `send_stalled` (exit 6) means the send stalled before the agent picked up the instruction.
- `agent_gone` (exit 7) means the agent disappeared while `send --wait` was waiting.
- `agent_status_unknown` (exit 8) means the driver reports no status for the agent, so `send --wait` refused before sending.
- `timeout` (exit 124) means `send --wait` timed out before the agent reached `--until`.

### Run commands

Run shell commands directly in a local lane's worktree with captured output and exit code. The `lane run` command targets local lanes only and refuses lanes on another host.

```bash
# Run a command, waiting and streaming output by default
lane run lane-a -- pytest tests/

# Run in the background
lane run lane-a -b -- npm run build

# Enforce a timeout in seconds
lane run lane-a --timeout 300 -- make test

# Keep run artifacts for debugging
lane run lane-a --keep -- ./scripts/deploy.sh
```

The command runs in a new split pane, and `lane run` propagates its exit code (exit 124 on timeout).

### Merge and cleanup

Confirm that the lane agent committed all verified changes before merging. If uncommitted work remains, send an instruction to stage and commit it and wait for `done`. Merge completed lanes one at a time from the coordinator with `lane merge <handle>`, and check that `lane merge` exits `0` before merging the next lane. For a lane on another host, `lane merge` brings the branch home through GitHub and refuses modified or untracked files. End every run with `lane worktrees --prune --lanes` to prune merged and clean lane worktrees.

The `lane merge` command supports these flags:

- `--into <branch>` sets the target branch to merge into instead of the default target (the lane's recorded base branch from `lane add` when that local branch exists, and the default branch otherwise).
- `--rebase` rebases the lane branch onto the target branch before fast-forward merging.
- `--squash` squashes the lane's commits into a single commit on the target branch.
- `-k, --keep` keeps the worktree, session, and branch after merging instead of cleaning them up.
- `--no-verify` skips pre-merge hooks, and `--no-hooks` skips both pre-merge and pre-remove hooks.

```bash
# Ask the lane agent to commit any remaining changes, then merge only if wait succeeds
lane send lane-a "Stage and commit all verified changes on this branch." &&
  lane wait lane-a --timeout 120 &&
  lane merge lane-a

# Merge into a specific target branch with rebase or squash
lane merge lane-a --into main --rebase

# Remove a lane worktree without merging
lane remove lane-a

# Prune merged and clean lane worktrees at the end of a run
lane worktrees --prune --lanes
```

### Cross-project targeting

Agent commands (`send`, `capture`, `status`, `wait`, `run`) resolve handles across projects. If a handle is not found in the current repository, `lane` searches all active lanes globally. Use `project:handle` when handle names collide across projects.

```bash
# Target a lane in another project through global resolution
lane send other-worktree "run the tests"

# Use project:handle to disambiguate colliding names
lane send myproject:feature-auth "check the edge cases"
```

Lifecycle commands (`add`, `open`, `merge`, `remove`, `close`) stay scoped to the current repository.

## Workflow patterns

### Follow-up work

For improvements or corrections to earlier work, reuse the original lane session instead of starting fresh.

- **Lane running.** Run `lane send auth-module -f followup.md`.
- **Worktree exists and window is closed.** Run `lane open auth-module --continue -P followup.md`.
- **Worktree removed.** Run `node "$lane_map" --session "$parent_harness" add auth-module --name auth-module --continue -b -P followup.md`, and pass `--remote <host>` (or `--local`) matching the original host so `--continue` resumes on the same host and path.

Reuse the same handle name. State in the follow-up brief whether the earlier work is already merged, then resume the normal monitor, review, and merge loop.

### Fan-out and fan-in

Spawn multiple lanes in parallel, review and merge each lane as soon as it finishes, and prune stale lane worktrees when every lane is done.

```bash
# 1. Write all brief files first (see Spawn lanes)
# 2. Spawn lanes in the background
node "$lane_map" --session "$parent_harness" add auth-module -b -P "$tmpfile_auth"
node "$lane_map" --session "$parent_harness" add api-tests -b -P "$tmpfile_tests"
node "$lane_map" --session "$parent_harness" add docs-update -b -P "$tmpfile_docs"

# 3. Confirm that every lane started working
remaining=(auth-module api-tests docs-update)
run_exit=0
if lane wait "${remaining[@]}" --status working --timeout 120; then
  # 4. Wait for finished lanes, review and merge done lanes one at a time, and skip later merges on failure
  while [ "${#remaining[@]}" -gt 0 ]; do
    lane wait "${remaining[@]}" --any --timeout 7200 || { run_exit=1; break; }
    lane status "${remaining[@]}"
    next_remaining=()
    for handle in "${remaining[@]}"; do
      lane_state=""
      if status_out=$(lane status "$handle"); then
        lane_state=$(printf '%s\n' "$status_out" | awk '
          {
            gsub(/^[ \t]+|[ \t]+$/, "")
            if ($0 == "") next
            if (!seen) {
              seen = 1
              sep = ($0 ~ /  /) ? "  +" : "[ \t]+"
              n = split($0, cols, sep)
              for (i = 1; i <= n; i++) {
                if (cols[i] == "STATUS") {
                  col = i
                  next
                }
              }
              if (n >= 6) print cols[4]
              else if (n >= 2) print cols[2]
              exit
            }
            n = split($0, cols, sep)
            if (col <= n) print cols[col]
            exit
          }
        ')
      fi
      if [ "$lane_state" = "done" ]; then
        lane capture "$handle" -n 50
        if [ "$run_exit" -eq 0 ] && ! lane merge "$handle"; then
          run_exit=1
        fi
      else
        next_remaining+=("$handle")
      fi
    done
    if [ "${#next_remaining[@]}" -eq "${#remaining[@]}" ]; then
      run_exit=1
      break
    fi
    if [ "${#next_remaining[@]}" -gt 0 ]; then
      remaining=("${next_remaining[@]}")
    else
      remaining=()
    fi
  done
else
  run_exit=1
fi

# 5. Always prune merged and clean lane worktrees at the end of the run
lane worktrees --prune --lanes
exit "$run_exit"
```

After each `--any` wait, check the `STATUS` column of `lane status` and merge only lanes whose status is `done`. Leave `working`, `waiting`, `stalled`, and `-` lanes in the wait set. Capture and merge each `done` lane one at a time with `lane merge`, and drop finished handles from later wait commands. If a merge fails, skip later merges, keep watching the remaining lanes, and finish with `lane worktrees --prune --lanes`.

### Lanes that open pull requests

When each lane ends in a pull request that you review and land, `lane wait` is not enough. It reports the driver status. It never reports a status line, a failed check, or a pull request that a merge queue dropped.

- Write each brief from [templates/pr-lane-brief.md](templates/pr-lane-brief.md) and fill every `{NAME}` placeholder. Set `{STATUS_FILE}` to `~/lanes/<handle>.status`. The lane writes that file on its own host, so local and remote lanes report the same way.
- Never brief a lane to wait for another pull request to merge. The template has the lane branch from the open pull request's head. When a wait is required, state the reason in `{WAIT_NOTE}`.
- Watch the status files and the pull requests with the [remote-lanes watcher](../remote-lanes/SKILL.md#monitor). Pass no SSH host when every lane is local.
- Start the independent review of a pull request when its lane writes `CODE-READY`, while CI still runs. When a later `CODE-READY` names a new head, review only the new commits.
- When a lane writes `FLAKE`, start the fix as the [flaky-test rules](../poteto-mode/references/flakes.md) say. Run their gate before each landing.
- When a pull request line shows `retried=<n>`, record those failures with `flake.mjs retried --record <pr>` before anything else. CI reran those tests and passed, so no lane reports them.

## Rules

Follow these rules on every coordinated run:

1. **Write all brief files before spawning any lanes.** Make every brief self-contained with full context, because lane agents cannot see your conversation.
2. **Use `-b` on every `lane add` call.** Keep focus in your own session. When placing a window in an existing session, inspect the multiplexer first and pass `--mode window --parent-session <label>`.
3. **Push the base ref before remote lanes.** Push the base branch to `origin` before calling `lane add --remote`, because GitHub is the only code path to other hosts.
4. **Confirm every launch.** Under a state-reporting driver (`rex`, `tuios`, `herdr`), run `lane wait ... --status working --timeout 120` before waiting for completion. If a lane stalls (exit 4), run `lane capture` and answer any prompt with `lane send`. Under local `tmux`, skip `--status working` and check progress with `lane capture`.
5. **Keep waiting across interruptions.** Track every unprocessed lane until it is merged or removed. After handling an intervening user request, check `lane status` across the full tracked set and resume `lane wait` for all working lanes in the same turn.
6. **Wait with `--any` when multiple lanes run.** Identify each finished lane with `lane status`, capture and review its output, and merge it before waiting again on the remaining handles.
7. **Capture and review output before merging.** Never merge a lane without inspecting its output.
8. **Merge one at a time with `lane merge`.** Confirm the lane committed its changes, run `lane merge <handle>`, and check that it exits `0` before merging the next lane so conflicts stay isolated.
9. **Set `--timeout` on wait calls.** Handle timeout exits cleanly instead of waiting indefinitely.
10. **Use relative paths in brief files.** Each worktree has its own root.
11. **Reuse sessions for related follow-ups.** Check [Follow-up work](#follow-up-work) before spawning a new lane.
12. **Prune stale lane worktrees at the end of every run.** Run `lane worktrees --prune --lanes` after all merges or removals finish.
13. **Stay in the coordinator role.** Never read source files, edit code, or implement tasks yourself.
