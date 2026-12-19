# Flaky tests

A flaky test passes on one run and fails on the next with no change to the code. Left alone, it fails one landing after another, and every agent that meets it reruns the check and moves on. pstack records each flaky failure on one issue per test, starts the fix when the test has cost enough, and stops a landing run while a flaky test that needs a fix has no owner.

[flake.mjs](../scripts/flake.mjs) keeps the record in GitHub issues that carry the label `flake`, so every agent on every host reads the same counts. On another forge, keep the same record by hand in that forge's issues and apply the rules below.

## Decide with evidence

- A failed check is flaky when the same job passes on a rerun at the same commit.
- A failed check is a known flake when its failing test already has an open issue in `flake.mjs list`.
- A test is flaky when CI retried it inside the job and the retry passed. Some CI scripts do that and print a warning that names the test. The job passes, and the failure still counts.
- "My diff cannot reach that test" is a reason to spend the one rerun. It is not proof. When the test has no flake issue and the rerun fails the same way, the failure is real, so investigate it.

Each flaky test earns one rerun per head. When the rerun fails on the same test, record that failure too, and the pull request waits for that test's fix.

## Record every flaky failure

```sh
node /path/to/poteto-mode/scripts/flake.mjs record --test '<test id as the runner prints it>' --url <URL of the failed job or run>
```

- Record a known flake before the rerun. Record a new one after its rerun passes.
- Pass the URL of the failed job. The script reads the runner, the duration, the pull request, and whether the run was a merge-queue run from GitHub.
- A job URL keeps its failed result after a rerun. A run URL reads as its newest attempt, so `record` refuses it once a rerun passes. When you have no job URL, pass the failed attempt as `<run URL>/attempts/<n>`.
- When CI retried the test inside the job and the retry passed, pass the URL of that job and add `--kind retried`. The job did not fail, so the record adds no failed-run minutes. [`flake.mjs retried`](#record-the-failures-that-a-ci-retry-hid) does this for every such failure on a pull request.
- When the test belongs to another repository that you maintain, such as a sibling project, pass `--repo` for that repository.
- Record with an account that is an owner, a member, or a collaborator of the repository. The record reads issue text and comments from those accounts only, so an outside account cannot name a test, add a failure, or hold a claim. `record`, `adopt`, and `claim` exit `1` when GitHub does not count what they wrote.
- `record`, `adopt`, and `claim` show each value that they copy on a labeled line of a code block. The values are the test id, the holder, the job name and the runner name of the failed run, and a `--url` that is not a GitHub Actions run. GitHub reads a code block as literal text. It turns nothing there into a mention, a link, or a table, so a workflow from an outside pull request gains nothing through a name that it chose. The record does not read that text either. A `--url` that is not an Actions run shows as text and is not a link. GitHub reads `--note` as Markdown, so write the note in your own words and paste no text from a failed run into it.
- Recording the same failure twice is safe. The second call prints `duplicate`. When `record` exits `1` because GitHub refused a write, run the same command again. The second run finishes what the first left undone.
- One issue holds the record for a test. It is the open issue that names the test, or a closed issue with a failure that was recorded after its close and that still waits for its reopen. `record --issue` and `adopt` refuse an issue when another issue already holds the record, and the message names that issue. When two agents adopt two issues for one test at the same moment, the command that sees the other issue takes its own adoption back and exits `1`. Both commands can take theirs back, and then one agent runs its command again. An issue whose adoption was taken back lists as `untracked`. When `record` reopens a closed issue at the moment that another issue takes the test's name, `record` exits `1`, names both issues, and leaves both open.

The result names what you do next. `"next":"rerun"` means rerun the failed job once and carry on. `"next":"fix"` means the test needs a fix now, so rerun the job once if it failed, and start the fix as the next section says. `"next":"none"` follows a failure that a retry hid and whose fix is not due, so carry on.

## Record the failures that a CI retry hid

Some CI scripts rerun a failed test and pass the job when the rerun passes. The check stays green, so an agent that waits for a failed check never sees the failure. `flake.mjs retried` reads those failures from the checks of a pull request and records them.

```sh
node /path/to/poteto-mode/scripts/flake.mjs retried --record <owner>/<repo>#<number>...
```

- Have the CI script write a warning annotation titled `FLAKY: <test id>` for each failure that a rerun hid. In GitHub Actions, the script prints `::warning title=FLAKY: <test id>::<what failed>`. `retried` keeps the text after `FLAKY:` as the test id and shows the message on the `warning:` line of the comment. A script that titles the warning with a test binary gets one issue for each binary, and its message can name the test functions. When you record a failure of that test by hand, pass the same test id, or the test gets two issues.
- `retried` reads the checks of the head commit. After the merge it also reads the checks of the merge commit, which hold the merge-queue run. It prints one line for each warning, as `<state> <pull request> <issue> <status> <job URL> <test id>`.
  - `recorded` means that the issue on the line has this failure. A status of `fix-due` means that you start the fix as the next section says.
  - `unrecorded` means that no issue has it yet. Run the command with `--record`.
  - `unusable` means that the title holds no test id that the record can keep, such as one longer than 300 characters or one with a control character. Fix the CI script.
  - `failed` means that GitHub refused a read or a write. The command exits `1`. Run it again.
- `--record` records each `unrecorded` failure as `record --kind retried` does, with its job, its runner, and the pull request. A second run adds nothing.
- `--gate` exits `3` while a failure is `unrecorded`. Use it without `--record` in a session that only checks.
- `--json` prints the same entries as a JSON array, with the text of each warning.
- Run `retried --record` when a line from the [lane watcher](../../remote-lanes/SKILL.md#monitor) or from `pr-landing.mjs` shows `retried=<n>`. Without a watcher, run it when the checks of your pull request turn green and again after the merge.
- At the end of a run, run it once more with every pull request of the run. The run on the base branch finishes after the merge, and the watcher reads a merged pull request only once.
- The record goes to the repository of the pull request. Pass `--repo <owner/name>` when the flake issues live in another repository. The comment then names the pull request with its repository.
- A warning is text that the pull request's own CI run printed, so anyone who can change what that run prints can write one. Run `retried --record` for the pull requests of your own run. Do not run it for a pull request from an author who may not record a failure. The command shows the text of a warning only on a labeled line of a code block.
- `retried` reads the first 100 checks of a commit and the first 50 annotations of a check. It reads the current head only, so a warning on a head that a push replaced is gone.

## Start the fix when it is due

A fix is due at the second recorded failure, at the first failure that dropped a pull request from a merge queue, and at any failure after the test's issue was closed. One failure can be a runner fault. Two are a pattern, and a queue drop has already cost a full run.

Who starts the fix depends on whom you report to.

- **You report to a coordinator.** A lane, an owner, a verifier, and a lander all do. Append `FLAKE <issue-url>` to your status file, or name the issue in your report, and carry on. The coordinator starts the fix.
- **You report to the human, and you can start a lane or a subagent.** Claim the test, then start the fix in its own worktree under the Bug fix playbook. Do both before you go back to your own work.

  ```sh
  node /path/to/poteto-mode/scripts/flake.mjs claim --issue <n> --holder <lane handle or session name>
  ```

  `held` means another agent already has the fix, so start nothing. A claim lasts 12 hours from the time that GitHub stamps on its comment, so the clock of the machine that claims does not decide who holds the fix. A machine that reads the record compares that time with its own clock, so a wrong clock there shows the claim ending early or late by the same amount. Claim again to renew it, and pass `--release` when you drop the fix. `--release` ends your claim whatever the clock of your machine says. `claim` exits `1` when GitHub does not count its comment, and then you hold nothing. It also exits `1` when the issue closes while the command runs, because a closed issue has no fix to hold.
- **You report to the human, and you can start neither.** The fix is your next task. Say so in your reply.

## What a fix has to show

1. Reproduce the failure. Run the test in a loop on the kind of runner where it failed, and write down how often it fails.
2. Find the cause. Look for state that tests share, an order the test assumes, a time limit, and a machine that other jobs load.
3. Fix the cause. A retry, a longer sleep, a skip, and a wider time limit hide the failure and are not fixes. Change a time limit only when you measured the operation and the old limit was wrong, and put the measurement in the pull request.
4. Prove the fix with the same loop. Run three passes for each one-in-N of the old failure rate, so a test that failed 1 run in 20 needs 60 passes in a row. A test that still failed at the old rate would fail in a loop that long 19 times out of 20. Run 100 passes when you could not measure the rate. Put both counts in the pull request.
5. Close the flake issue from the pull request with `Closes #<n>`, and land the fix before feature pull requests.

If the test fails again after the fix lands, `record` reopens the issue and a new fix is due at once. A claim from before the close no longer holds, so the new fix needs a new claim. When GitHub does not reopen the issue, `record` exits `1`, and the issue lists as `fix-due` with the note `closed on GitHub` until the same command runs again or you reopen the issue, however long that takes. The issue keeps the record for its test while it waits, so `adopt` refuses another issue for that test. On an issue that a person reopened by hand, a claim that has not lapsed still holds.

Never skip, ignore, retry, or loosen a test on your own to get past a flaky failure. When the cause resists a fix, bring the human the record and the cost from `flake.mjs list`. A project that allows quarantine says how in its house rules. Follow that rule exactly, and keep the flake issue open while the test is out of the gate.

## When the cause is in another repository

A test can fail in one repository because of code that another repository owns, such as a library that the first one keeps a copy of. The fix then takes two pull requests. One fixes the cause. The other brings the fixed copy to the repository where the test runs.

- Keep one record for the test, wherever its issue is. Pass `--repo` when the issue is not in the repository of the failed run.
- One claim covers both pull requests. Claim again to renew it while the second one waits.
- Close the flake issue from the pull request that brings the fixed copy, with `Closes <owner>/<repo>#<n>`. Do not close it from the fix. Until the fixed copy lands, the test still runs the old code, and a failure after a close reopens the issue as a fix that did not hold.
- Prove the fix a second time. Run the loop of step 4 against the fixed copy, in the repository where the test runs.

## Gate each landing run

The session that reports to the human runs the gate. Run it before a run that lands pull requests starts, before each landing that you perform or authorize, and at each watchdog tick of an unattended run. Pass `--repo` once for each repository that holds flake issues for the project.

```sh
node /path/to/poteto-mode/scripts/flake.mjs list --gate --repo <owner/name>
```

Exit code `3` means at least one flaky test needs an action. Act on every line before the next landing. Arm the [watchdog](watchdog.md#arm-it) with `--flake-repo` so that each tick of an unattended run runs the gate.

| status | meaning | you do |
| --- | --- | --- |
| `fix-due` | a fix is due and nobody holds it | Claim it and start the fix now. When the line says `closed on GitHub`, reopen the issue first. |
| `untracked` | an issue has the `flake` label and no test id that counts | Adopt it with `flake.mjs adopt --issue <n> --test <id>`, then record each failed run that the issue cites. When `adopt` says that another issue holds the record for the test, close this issue and record its failed runs on that one. Close it when it names no test. |
| `duplicate` | a second open issue names a test that a lower-numbered open issue holds | Close it, and record on the other issue each failed run that it cites. The commands leave a second issue open only when GitHub refuses a write, when one of them stops part way, or when `record` reopens a closed issue at the moment that another issue takes the test's name. |
| `stale` | no failure for 30 days | Close it. A new failure reopens it. |
| `fixing` | a holder has claimed the fix | At the start of a run, check that the holder is still at work. Release a dead holder's claim and start the fix again. |
| `watch` | one failure in the last 30 days | Nothing. |

A pull request that has not failed does not wait for a fix that is not ready. When both are ready, the fix lands first.

A project that kept flake issues before this record can have several issues for one test. Keep one issue for each test and adopt it. Close the others as duplicates of it, and record on the kept issue each failed run that they cite.

## Report what flaky tests cost

At the end of a run, put the output of this command in the run report.

```sh
node /path/to/poteto-mode/scripts/flake.mjs list --since <time the run started> --repo <owner/name>
```

It lists each flaky test that failed during the run, its failures, the minutes of the runs that failed, and whether its fix landed, is in progress, or is due. The minutes are a lower bound, because reruns, queue re-entry, and waiting are not counted. Say so in the report.

## When the runner is the cause

The record keeps the runner of each failure. When a test fails only on runners that share a machine with agent lanes or with other jobs, write that on the issue and take it to whoever runs the runners. The test still needs a fix that holds on a loaded machine.
