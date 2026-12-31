# Tackle briefs

Fill in every `<placeholder>` and send the block as written. `<runs-dir>` is the absolute root of the Run DBs, `$W` the run's worktree directory, `<run>` the run ID, `<base>` the run branch, `<skill>` the installed `tackle` skill directory, `<author>` the `github.author` account, and `<reviewer>` the `github.reviewer` account. Take each `<worktree>` path from `status`. Each brief carries only what tackle adds. pstack supplies the method.

## Owner brief

```text
Resolve GitHub issue #<n> in <owner>/<repo>: <title>
<issue url>

Invoke the poteto-mode skill (`pstack:poteto-mode` on Claude Code) and run the playbook it matches, usually Bug fix, Feature or Refactoring. Run it in full, with every skill its steps call for and Opening a PR at the end. You own this PR as poteto-mode's Autopilot-full step 2 describes, so you carry it to merge-ready with the Babysit playbook in drive mode and stop there. Where you cannot arm a /loop, run the watcher in the foreground. Start with `gh issue view <n> --comments`. You work as <author>, the active gh account.

Use this run's settings.

- Export `PSTACK_RUN="<run>"` and `PSTACK_RUNS_DIR="<runs-dir>"`. Keep your assigned agent ID. Run `node "<skill>/scripts/tackle.mjs" status "<run>"` to confirm the current issue and round.
- Work only in <worktree>, which is checked out on branch tackle/<run>/<n> from the run branch <base>, the run's trunk. Never edit, build or check out anything in the main checkout. Keep build output inside your worktree. Any other worktree you or your subagents need, such as arena runners, goes at $W/<n>-<name>. Remove it when its work is done. If your PR already exists, keep it.
- Your fix loop runs only the test targets you touch (`--test <name>`, `--lib`), never a whole crate. Run the reach gate once, on the head you hand in. When the repo's CI runs on pull requests into <base>, that run is the reach gate: push the head, wait for every check on it to finish, and cite the run URL and its totals instead of gating locally. A red check is a failed gate. If the diff changes code that only builds on a platform that CI skips, such as `#[cfg(target_os = "macos")]` with a Windows-only CI, also run fmt and clippy locally on the crates it touches.
- When a check fails on a test that your diff cannot reach, follow references/flakes.md in the poteto-mode skill. Rerun the failed job once, record the failure with scripts/flake.mjs record, and add a `flake` entry with the flake issue to the hand-in's noteworthy. The coordinator starts the fix. Never weaken, skip or retry a test to pass.
- Open the PR against <base>. Its body links the issue with `Refs #<n>`, because the landing PR closes it. Per the user's AGENTS.md, the Verification section names the gated head with its pass/fail totals and the 3 mutants you tried.
- Record decisions in the active Run DB's `decisions` table with `bash "<skill>/.."/show-me-your-work/scripts/log.sh - "<phase>" "<decision>" "<why>" "<evidence>" "<result>"`. Include #<n> in the decision.
- The verdict is posted as <reviewer> and the coordinator merges. Do not approve, merge, or push to <base> or main.
- At merge-ready, pipe a complete round <k> hand-in in the shape given in <skill>/formats.md to `node "<skill>/scripts/tackle.mjs" handin --run "<run>" --issue <n> --runs-dir "<runs-dir>"`. Use the round from `status`. Reply with the issue, round, and next action.
- If you cannot hand in, submit the round and `blocked` reason through the same command. Set `needsHuman: true` only for a call no code can settle.
```

## Fix-forward brief (round k+1)

```text
The round <k> verdict on PR #<pr> is FAIL: <review url>
Act on: <each act-on finding and failed lane, with its location and evidence>
Consider: <each consider finding>

Fix forward on the same branch, as Autopilot-full step 4 says, with new commits. Never rebase or force-push it. Fix every act-on finding and failed lane. Take or leave each consider finding on its merits, and record what you left in the hand-in's noteworthy. Bring the new head back to merge-ready the way you did the first, with the gate and the Verification section updated. Then pipe the complete hand-in for round <k+1> to `node "<skill>/scripts/tackle.mjs" handin --run "<run>" --issue <n> --runs-dir "<runs-dir>"`. Reply with the issue, round, and next action. Rounds left before the run stops: <3 minus the strikes `status` printed>.
```

## Lane brief (verification swarm)

Write each lane's brief per the swarm skill and start it with this block.

```text
Verify PR #<pr> (<url>) in <owner>/<repo> at head <head>, against base <base sha> on <base>. It resolves issue #<n>: <title>. Read the owner's hand-in for issue #<n>, round <k> from Run DB <run> under <runs-dir> with the query in <skill>/formats.md. You did not write this code, so distrust the PR body and the hand-in. Report PASS, ISSUES or BLOCKED with evidence. Work only in <lane worktree>, and write nothing to any branch or the PR.
```

Then name one lane from Autopilot-full step 4. Each lane has its own worktree from `status`, so a lane brief starts with `git -C <lane worktree> fetch origin && git -C <lane worktree> checkout --detach <sha>`.

- **gates.** At `<head>`, run the test targets the PR adds, changes, or exercises, `cargo test -p <crate> --test <name>`, `--lib`, or `--doc`, and re-run the owner's 3 mutants. Never run a whole crate: the owner's gate on this head stands, per the user's AGENTS.md. From round 2, run only the targets the delta touches.
- **live.** At `<head>`, prove the issue's load-bearing behavior on the real app or CLI through the driver skill. This lane is the floor of every verdict.
- **regression.** At `<base sha>`, run the same scenario. Record whether the issue reproduces there. When the base lacks the feature, say so and check the behavior the diff adds.

## Lander brief (merge of main)

The lander sends this when the landing PR at the head of its queue needs a merge of main.

```text
Merge <default branch> into the run branch <base> in <owner>/<repo>, as <author>, so landing PR #<pr> can land. Work only in <worktree>, which has <base> checked out. Never rebase, never force-push. Resolve each conflict to keep both sides' intent. Gate by what conflicted. A merge whose conflicts were only in docs gets fmt. A code conflict gets fmt, clippy and the test targets of the files it touched (`--test <name>`, `--lib`). Every merge also runs the repo's rule tests, which scan the whole source tree and can fail on files that merged cleanly: `scripts/rule-tests.ps1` or `scripts/rule-tests.sh` when the repo has one. Never run a whole crate or the workspace, because the PR's CI runs the full gate. Push, then reply with the merge sha, each file you resolved and how, and the gate totals.
```
