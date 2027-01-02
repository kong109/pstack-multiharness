---
name: tackle
description: Resolve one or more GitHub issues in the order given, through pstack. The coordinator runs poteto-mode's Autopilot-full playbook over the issues. One owner per issue fixes it with poteto-mode on the author account and drives its PR to merge-ready. Each head gets a pstack verdict that the reviewer account posts as a review, and Shipping merges it into a run branch. Three failing verdicts in a row on one issue stop the run and hand it to the human. At the end the coordinator opens a landing PR from the run branch to main, approves it, and stops. A separate lander, /tackle land, merges approved landing PRs to main one at a time, then the human gets a notification and an HTML deck of every solution. Use for /tackle, /tackle land, "tackle issues 12 14 15", "land the approved tackle runs", or "resolve these gh issues in order".
argument-hint: "[--worktrees <dir>] <issue> [<issue> ...]  (numbers, #numbers or issue URLs, in the order to resolve them) | land"
---

# Tackle

Tackle runs GitHub issues through pstack one at a time, in the order given, then hands them to the lander as one approved landing PR. pstack owns the method. poteto-mode fixes each issue, Babysit drives each PR to merge-ready, the swarm and interrogate skills verify it, and Shipping merges it. Tackle adds only what this job needs on top: the issue order, the run branch, the two gh accounts, the three-strike stop, the landing queue, the run records, and the deck. Where this file and a pstack playbook overlap, the playbook wins.

The user's CLAUDE.md and AGENTS.md come before both, as pstack provides. Two of their rules shape this run. CLAUDE.md grants landing authority, so the merge that Autopilot-full leaves to the operator goes through Shipping instead. AGENTS.md's gate-once and review-light rules size each gate and decide what a verdict fails on.

## Roles

Read the two GitHub account logins from the lane user config at `$XDG_CONFIG_HOME/lane/config.yaml` (default `~/.config/lane/config.yaml`), or via `lane config`: `github.author` into `AUTHOR` and `github.reviewer` into `REVIEWER`.

- **Coordinator (you).** A parent launching this run in a child session must first resolve `coordinators` from its active sheet and dispatch with that model and effort. A direct invocation retains the current session. Invoke poteto-mode (`pstack:poteto-mode` on Claude Code) and run its Autopilot-full playbook over the issues, with its todolist, standing objective, audit ticks, and reply. `/tackle` with issue numbers is the operator's go. You own the verdicts, the merges into the run branch, the landing approval, the run records, and the report on an abort. You never write code, and you never merge to main.
- **Owner.** One subagent per issue, kept across that issue's rounds, working as `$AUTHOR` in that issue's worktree. It runs the poteto-mode playbook the issue matches and Autopilot-full step 2. Resolve its model through poteto-mode's routing for your runtime. The role is `bug-fix` for a defect and `feature, refactoring` otherwise. On Claude Code, a role with no routed agent runs as `pstack:poteto-agent`.
- **Lander.** A separate session started with `/tackle land`, one per repo at a time. It merges approved landing PRs to main in approval order, per [Landing](#landing).
- **Reviewer account (`$REVIEWER`).** The `github.reviewer` account that posts each verdict as a PR review. It never authors, pushes, or merges.

The swarm and interrogate skills pick the models for their own lanes and reviewers.

## Run state

Set `T="<skill>/scripts/tackle.mjs"` and `REPO="<owner>/<repo>"`. Use Node 22.13 or newer with `node:sqlite` enabled. Use the active ledger run ID for `RUN` when joining a run. For a new run choose a unique ID such as `<owner>-<repo>-<yyyymmdd>-<first issue>-<last issue>`. The run branch is `tackle/<run id>/base`.

Export `PSTACK_RUN="$RUN"` to the owners and verification lanes. The [ledger](../poteto-mode/references/ledger.md) merges their Leaf DBs into `<runs-dir>/<run id>/run.sqlite`. The default root is `$PSTACK_RUNS_DIR` or `~/.agents/pstack/runs`. For a [supervised remote wave](../remote-lanes/SKILL.md#optional-host-supervision), export the controller's absolute root as `PSTACK_RUNS_DIR`. Every command also accepts `--runs-dir <dir>`. Use the same root for all writers, queue operations, recovery, and reports.

- Supply the [JSON inputs](formats.md) to `init`, `handin`, and `review` via stdin, `--json`, or `--file`. The coordinator records run changes with `update`. Each successful write prints the next action.
- Run `node "$T" status "$RUN"` to resume or verify a transition. It checks the issue order, the three-strike stop, and each verdict. Have the author correct any rejected input and resubmit it.
- Use the [ledger queries](formats.md#read-the-run) for the issue list, merge commits, hand-ins, and verdicts. `node "$T" render "$RUN"` prints the path of the HTML deck. Use `/pstack-monitor --export` for the full forensic Workgraph.
- Run `node "$T" queue "$REPO"` for the oldest approved landing without a final merge. The lander uses `claim` and `release` to hold one SQLite claim per repository. Never change roots to bypass a claim or blocked landing.

## Worktrees

All work happens in worktrees under one root, so the human decides which disk pays for the run. Tackle manages its own worktrees with `git` and removes them itself; they are not lanes.

- The root is `--worktrees <dir>` when the human passes it. Otherwise it is `$TACKLE_WORKTREES`, and failing that `<parent of the main checkout>/tackle-worktrees`. On Windows, a short worktree root keeps deep build paths under the path-length limit.
- The run's directory is `W="<root>/<owner>-<repo>/<run id>"`, an absolute path recorded as `worktreeDir` by `init`. On a resume, `worktreeDir` wins over any root the human passes, because moving a worktree mid-run breaks it. Tell the human when the two differ.
- Use the paths from `status` and `queue`. For SampleApp issue #115 the owner gets `sa115-owner`. Reuse `sa115-gates`, `sa115-live` and `sa115-regression` across the run, keeping the first issue number so their build caches stay warm. A landing PR gets `<id>pr<number>-land`. Keep any existing paths on resume.
- Build output stays inside its worktree. If the repo's tooling writes it elsewhere, point it under the worktree, as `CARGO_TARGET_DIR` does for Cargo.
- Any other worktree an owner or its subagents need, such as arena runners, goes at `$W/<project-id><issue>-<name>` and is removed when its work is done.
- The main checkout is only a git anchor. The coordinator runs `git fetch`, `git worktree`, and `gh` there. No agent edits, builds, checks out, or pulls in it.
- To remove a worktree, run `git worktree remove <path>`. If the directory survives on ignored build output, delete it by that exact path, never by wildcard.

## Steps

1. **Preflight.** If any check fails, stop and report it.
   - Read `github.author` (`AUTHOR`) and `github.reviewer` (`REVIEWER`) from `$XDG_CONFIG_HOME/lane/config.yaml` (default `~/.config/lane/config.yaml`) or `lane config`. Stop if either key is missing or empty.
   - `gh auth status` shows `$AUTHOR` active. If not, run `gh auth switch --user "$AUTHOR"`. `gh auth token --user "$REVIEWER"` prints a token.
   - Every issue belongs to this repo and is open. Read each one with `gh issue view <n> --comments`.
   - Resolve the worktree root and report its free space, with `df -h <root>` in Bash or `Get-PSDrive` in PowerShell.
   - When you report to the human, run the [flake gate](../poteto-mode/references/flakes.md#gate-each-landing-run) and act on every line that it prints. A coordinator that a parent launched leaves the gate to that parent.
   - Run `node "$T" status "$RUN"`. The message `no tackle record in the Run DB` means this is a new tackle run. Continue to step 2 in that case. Resume an existing run at step 3. If it is aborted and the human says to continue, run `node "$T" update --run "$RUN" --reset-issue <n> --round <k>`. Use that issue's last round number. The owner gets three fresh rounds.
2. **Set up.** If the Run DB has no tackle record, pipe the [run spec](formats.md#init) to `node "$T" init --run "$RUN"`. If it prints `lead session unknown`, rerun it with `--harness` and `--session`. Run `git fetch origin`, then create the run branch without a checkout using `git push origin origin/<default branch>:refs/heads/<run branch>`.
3. **Loop on `status`.** Briefs are in [briefs.md](briefs.md). Autopilot-full step 3 runs sequenced work merge-then-branch, so one issue is in flight at a time.
   - `fix`: create the owner's worktree at the path `status` printed with `git worktree add <worktree> -b tackle/<run id>/<n> origin/<run branch>`. On a resume where that branch already exists on origin, check it out there instead. Then spawn the owner with the owner brief.
   - `verify`: run Autopilot-full step 4 at the handed-in head.
     - For each missing checkout in `status.lanes`, run `git worktree add --detach "<lane path>" origin/<run branch>`. Keep the three paths for cleanup.
     - Fan out the gates, live, and regression lanes per the swarm skill, each with the lane brief.
     - Run the interrogate skill over `git diff <base sha>..<head>`, with the issue as the intent. From round 2, give it only `git diff <previous head>..<head>`, since AGENTS.md re-checks only the delta.
     - Rerun a BLOCKED lane. A blocked lane is not a result.
     - Aggregate to one Shipping step 2 verdict. It is FAIL when interrogate has an act-on finding or a lane's evidence shows the PR does not work. Under AGENTS.md's review-light rule, a nit or a missing test is never act-on, so it makes PASS+NOTES. Clean lanes and no findings make PASS.
     - Post the verdict as `$REVIEWER`, with the verdict word first in the body. Use `--approve` for PASS or PASS+NOTES and `--request-changes` for FAIL. Pass the token on that one command and never run `gh auth switch` to `$REVIEWER`.
       `GH_TOKEN=$(gh auth token --user "$REVIEWER") gh pr review <pr> --approve --body-file <file>`. In PowerShell, `$env:GH_TOKEN = gh auth token --user $REVIEWER; gh pr review <pr> --approve --body-file <file>; Remove-Item Env:GH_TOKEN`.
     - Pipe the [verdict](formats.md#review) to `node "$T" review --run "$RUN" --issue <n>`. Get the review URL from `gh api repos/<owner>/<repo>/pulls/<pr>/reviews --jq '.[-1].html_url'`.
     - When the hand-in has a `flake` entry whose fix is due, follow [Start the fix when it is due](../poteto-mode/references/flakes.md#start-the-fix-when-it-is-due). A coordinator with a parent appends `FLAKE <issue-url>` to its status file. The issue in flight carries on.
   - `rework`: send the same owner the fix-forward brief. If that owner is gone, as after a resume, spawn a new one with the owner brief followed by the fix-forward brief.
   - `merge`: land the PR into the run branch through the Shipping playbook, as a chain of one.
     - Save its landing record with `ship-pr inspect`, from the installed plugin's `skills/poteto-mode/scripts/watch-pr/`.
     - Remove the owner worktree printed by `status`, so gh can delete the branch.
     - Run `gh pr merge <pr> --repo <owner/repo> --squash --match-head-commit <verified head> --delete-branch`.
     - Confirm the landing per Shipping step 10, then run `node "$T" update --run "$RUN" --merge-issue <n> --pr <pr> --url <url> --commit <sha>`. The next issue branches from the new run-branch tip.
   - `abort`: go to step 5.
   - `land`: go to step 4.
   - `await-lander` or `await-human`: the landing PR is approved. Do nothing more. The lander owns the run from here.
4. **Approve the landing.** You open the landing PR and verify it. The lander merges it.
   - Open a PR from the run branch to the default branch per Opening a PR, as `$AUTHOR`. Add one `Closes #<n>` line per issue and list the issue PRs under Scope.
   - Never merge main into the run branch. The issue verdicts carry over, and the lander merges main if the PR conflicts.
   - Verify it with one check. `git log --first-parent --format=%H origin/<default branch>..origin/<run branch>` must list exactly the `merged.commit` of every issue in the Run DB. If it lists anything else, stop and notify the human.
   - Post PASS as `$REVIEWER` with `--approve`, as in step 3, and name the checked head in the body.
   - Record the PR, head, and approval time with `node "$T" update --run "$RUN" --landing-json '<landing>'`. Take `approvedAt` from the review's `submitted_at`, with `gh api repos/<owner>/<repo>/pulls/<pr>/reviews --jq '.[-1].submitted_at'`. The lander's queue runs in that order.
   - Remove the three verification worktrees by their recorded paths, then run `lane worktrees --prune --lanes`. Run `status`, which now prints `await-lander`.
   - Notify the human, such as `tackle: #962 #963 approved to land as #995, queued for the lander`. Reply per poteto-mode's Autopilot-full reply with the landing PR link, then stop. Never run `gh pr merge` on the landing PR.
5. **Report.** The coordinator runs this step after an abort. The lander runs it after a landing.
   - On abort, run `node "$T" update --run "$RUN" --abort-issue <n> --reason "<reason>"`. Start no later issue. Leave the failing PR open with its verdicts, the run branch unmerged, and the owner worktree in place for the human. Remove the lane worktrees, then run `lane worktrees --prune --lanes`. Starting a fresh tackle run for independent issues requires a new `--run` ID.
   - Run `node "$T" render "$RUN"` and publish the printed file as an artifact. Reuse the same URL on resume. Where the runtime cannot publish one, run `node "$T" render "$RUN" --standalone` and give the file path.
   - Notify the human. Lead with what they act on, such as `tackle: #962 #963 merged to main, deck ready` or `tackle stopped at #963 after 3 FAIL verdicts, needs you`.
   - Reply per poteto-mode's Autopilot-full reply. Add the main merge commit or the abort point, the deck link, the noteworthy items, and any worktree left behind with the reason. When a flaky test failed during the run, add the output of `flake.mjs list --since <run start>`, as [Report what flaky tests cost](../poteto-mode/references/flakes.md#report-what-flaky-tests-cost) says.

## Landing

A remote host supervisor can serve as the separate lander session. Follow the same preflight and queue, release the claim on every exit from landing, then return to supervision. Only when explicitly enabled for this repo, follow the [merge queue policy](../remote-lanes/templates/landing-policy.md) instead of the direct merge command in step 3. All other gates and the blocked-head stop still apply.

`/tackle land` starts the lander for the repo of the current checkout. It merges approved landing PRs to main strictly one at a time, in approval order. It runs poteto-mode's Shipping playbook on each one as a chain of one, as `$AUTHOR`, and posts its verdicts as `$REVIEWER`. The main checkout is only a git anchor here too.

1. **Preflight.** Run the `github.author`, `github.reviewer`, and gh account checks from step 1 of Steps. Set `LANDER` to a unique ID for this session. Claim the repo with `node "$T" claim "$REPO" "$LANDER"`. If another lander holds it, report the holder and stop.
2. **Loop on `queue`.** Run `node "$T" queue "$REPO"` and do what `next` says.
   - `land`: land the head of the queue per step 3, then run `queue` again.
   - `idle`: nothing approved is waiting. Go to step 4.
   - `stopped`: the head's `landing.blocked` names why. Notify the human and go to step 4. Never land a later run past it.
   - `fix-invalid`: the queue cannot verify the order of pending landings. Report each one with its error and go to step 4.
3. **Land the head.** Set `RUN` and `PSTACK_RUN` to the queue entry's `runId`. Use its landing PR as `<pr>` and its run's `worktreeDir` as `$W`.
   - Read the PR with `gh pr view <pr> --json state,headRefOid,mergeable,mergeStateStatus`. If it already merged, as after a crash, record `final` and go on to that run's tail. Its head must be `landing.head` or a merge of main this lander pushed on it. For any other head, run `node "$T" update --run "$RUN" --block-landing "<reason>"` and return to the queue.
   - Merge main into the run branch only when the PR conflicts or a branch rule requires it, and only once. Create the worktree from `queue.worktree` with `git worktree add "<worktree>" <run branch>` and give it to a subagent with the lander brief in [briefs.md](briefs.md). Never merge main into a run branch that is not at the head of the queue.
   - Review the pushed merge with the interrogate skill over `git show --remerge-diff <sha>`. Per Shipping step 6, an issue's verdict carries over unless the merge touched its files, and the live lane re-proves any issue whose files it touched, in a fresh `$W/<project-id>pr<pr>-live`. Send an act-on finding back to the same subagent to fix forward.
   - Wait for CI on that exact head. Merge only when every check is green, never on red or pending. Send red CI back to the subagent.
   - When the head changed, post PASS as `$REVIEWER` with `--approve` on the new head.
   - Three FAIL verdicts or red CI runs in a row on one landing stop it. Run `node "$T" update --run "$RUN" --block-landing "<reason>"` and run `queue` again. It prints `stopped`. Once the human resolves the block, use `node "$T" update --run "$RUN" --unblock-landing`.
   - A red run on a test that the landing's diff cannot reach still counts toward those three. Record it under the [flaky-test rules](../poteto-mode/references/flakes.md) before the one rerun that those rules allow.
   - Remove the landing worktree from `queue.worktree`, so gh can delete the run branch. Merge per Shipping step 7 with `gh pr merge <pr> --repo <owner/repo> --squash --match-head-commit <head> --delete-branch`. Confirm per step 10 and run `node "$T" update --run "$RUN" --final-json '<final>'`. Use the same command to record a merge after a crash.
   - Clean up the run. Confirm every issue closed, and close any that stayed open with a comment that links the PR. Remove every worktree under `$W`, then delete `$W` by its exact path and run `git worktree prune`, `git fetch origin`, and `lane worktrees --prune --lanes`.
   - Run step 5 for that run.
4. **Stop.** Release the claim on every exit with `node "$T" release "$REPO" "$LANDER"`. Only the holder can release it. After a crash, confirm the old session stopped before releasing its ID. Reply with each run you landed, its main commit and deck link, and why the queue stopped.

## Noteworthy

The deck's "Up the chain" slide collects three sources. These are the run entries from `node "$T" update --run "$RUN" --noteworthy-json '<entry>'` (record any lander notes before `--final-json`, since final runs reject further updates), the entries in each owner's latest hand-in, and the consider findings from each passing verdict. Add your own entry for anything a manager or the next engineer should hear. Examples include a reversible default you chose, a countersign, a flaky test you recorded with its flake issue, a follow-up issue you filed, or a conflict with main.

## Runtimes

This skill ships inside the pstack plugin. Resolve sibling files such as `<skill>/scripts/tackle.mjs`, [briefs.md](briefs.md), and [formats.md](formats.md) relative to the directory that holds this `SKILL.md`.

- **Claude Code.** Spawn with the Agent tool and continue the owner with SendMessage. Publish the deck with the Artifact tool and notify with PushNotification.
- **Other runtimes.** Follow poteto-mode's Platform Adaptation for your runtime's tool mapping. If the runtime cannot keep an owner alive between rounds, spawn a new one with the owner brief plus the fix-forward brief. If it cannot spawn subagents at all, run each owner and each lane as its own headless session of the same CLI, so no verdict comes from the code's author. Without a notification tool, the final message is the notification.
