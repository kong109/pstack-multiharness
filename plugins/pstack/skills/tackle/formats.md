# Tackle Run DB inputs

Use `T="<skill>/scripts/tackle.mjs"`. Every command accepts `--runs-dir <dir>` to override `$PSTACK_RUNS_DIR` or `~/.agents/pstack/runs`. Keep the same root across the run. Submit one UTF-8 JSON object via stdin, `--json '<object>'`, or `--file <path>` to `init`, `handin`, and `review`. Use full commit SHAs. Each write validates the input, merges the Leaf DB into `<runs-dir>/<run id>/run.sqlite`, and prints the next action.

## Init

The coordinator pipes this run spec to `node "$T" init --run "$RUN"`. If the spec includes `runId`, it must match `--run`. Start with open issues. Use `update` for resets, merges, aborts, and landings. The command starts or joins the ledger run and adds the `tackle` workflow tag.

`init` also records the lead's harness and session, so the ledger can collect the usage of the lead and its subagents. It reads `CLAUDE_CODE_SESSION_ID` or `CODEX_THREAD_ID`. On any other harness, always pass the flags, because it can inherit one of these variables from the program that launched it. Pass them too when both are set: `--harness <id> --session <id>`. Work the session did before the run started is not counted. If `init` prints `lead session unknown`, rerun it with the same spec and both flags.

```json
{
  "repo": "owner/name",
  "runId": "20261014-962-970",
  "base": "main",
  "branch": "tackle/20261014-962-970/base",
  "worktreeDir": "/path/to/worktrees/owner-name/20261014-962-970",
  "startedAt": "2026-10-14T15:02:00Z",
  "issues": [
    { "number": 962, "title": "Chart freezes on resize", "url": "https://github.com/owner/name/issues/962" }
  ],
  "noteworthy": []
}
```

Set `projectId` to the established two-character lowercase project ID when it differs from the repository initials. Keep it unchanged on resume.

`worktreeDir` is the run's worktree directory `$W`, an absolute path. Every checkout the run makes lives under it, and `status` prints the path for the next step.

## Update

The coordinator or lander runs `node "$T" update --run "$RUN"` with one operation.

Each `review` and `update` then collects the lead's new usage and syncs the linked PRs from GitHub. A failure there prints a `pstack ledger:` warning, leaves the recorded transition in place, and is retried by the next command. `--final-json` also closes a run that `init` created. So does a GitHub sync that finds the landing PR merged, whoever merged it. An aborted run stays active, because `--reset-issue` can resume it.

| Operation | Effect |
| --- | --- |
| `--merge-issue <n> --pr <pr> --url <url> --commit <sha>` | Records the verified issue PR and its commit on the run branch. |
| `--abort-issue <n> --reason "<reason>"` | Records why the run stopped at this issue. |
| `--reset-issue <n> --round <k>` | Resumes a stopped issue after its last round. Only later rounds count toward the three strikes. |
| `--landing-json '<landing>'` | Queues the landing PR after every issue has merged. |
| `--block-landing "<reason>"` | Sets `landing.blocked`. The lander stops at this run and `status` prints `await-human`. |
| `--unblock-landing` | Removes the block after the human resolves it. |
| `--final-json '<final>'` | Records the landing PR's merge to the default branch. |
| `--noteworthy-json '<entry>'` | Adds one entry or an array of entries to the deck. |
| `--json '<patch>'` | Sets one or more of `abort`, `landing`, `final`, and `noteworthy` under the same transition rules. Supply the full value of each field. |

The coordinator uses the review's `submitted_at` for `approvedAt`. That time orders the queue. Set `head` to the run-branch head the coordinator verified.

```sh
node "$T" update --run "$RUN" --landing-json '{"pr":995,"url":"https://github.com/owner/name/pull/995","head":"<sha>","approvedAt":"2026-10-15T01:12:00Z"}'
```

After the landing PR merges, the lander records the merge commit.

```sh
node "$T" update --run "$RUN" --final-json '{"pr":995,"url":"https://github.com/owner/name/pull/995","commit":"<sha>","finishedAt":"2026-10-15T02:15:00Z"}'
```

## Hand-in

The owner pipes one complete hand-in per round to `node "$T" handin --run "$RUN" --issue 962`. Start at round 1. Round 2 repeats the fields with their current values. The Run DB keeps the round, the latest issue synopsis, and each PR link.

```json
{
  "round": 1,
  "pr": 991,
  "url": "https://github.com/owner/name/pull/991",
  "branch": "tackle/20261014-962-970/962",
  "head": "<full sha of the merge-ready head the gate ran on>",
  "problem": "What the user saw, in their terms.",
  "rootCause": "Why it happened.",
  "solution": "What changed and why that fixes the root cause.",
  "files": ["src/chart/resize.rs"],
  "tests": ["resize_during_draw_keeps_frame: red before the fix, green after"],
  "gate": "cargo test --workspace: 1840 passed, 0 failed",
  "mutants": ["drop the debounce guard: killed by resize_during_draw_keeps_frame"],
  "noteworthy": [
    { "kind": "follow-up", "text": "The same race exists in the minimap; filed #971.", "link": "https://github.com/owner/name/issues/971" }
  ]
}
```

Record decisions in the active Run DB with `show-me-your-work/scripts/log.sh - <phase> <decision> <why> <evidence> <result>`.

When blocked, submit only `round` and `blocked`.

```json
{ "round": 2, "blocked": { "reason": "The issue asks for two incompatible behaviors.", "needsHuman": true } }
```

A blocked round counts as a strike. It has no PR link, so the first hand-in with a PR starts that PR's link history at round 1. Set `needsHuman: true` to stop the run immediately for a decision that requires a human.

## Review

The coordinator pipes the posted verdict to `node "$T" review --run "$RUN" --issue 962`. Use the same round and head as the hand-in.

```json
{
  "round": 1,
  "head": "<the hand-in's head>",
  "baseSha": "<run-branch sha the PR was verified against>",
  "patchId": "<stable git patch-id of the base-to-head diff>",
  "verdict": "FAIL",
  "reviewUrl": "https://github.com/owner/name/pull/991#pullrequestreview-123",
  "summary": "One paragraph on what the PR does and whether it resolves the issue.",
  "lanes": [
    { "name": "gates", "result": "pass", "note": "touched suites and the 3 mutants" },
    { "name": "live", "result": "fail", "note": "resize during the first frame still drops the draw" },
    { "name": "regression", "result": "pass" },
    { "name": "interrogate", "result": "pass" }
  ],
  "findings": [
    { "category": "act-on", "summary": "Resize during the first frame still drops the draw.", "where": "src/chart/resize.rs:88" },
    { "category": "consider", "summary": "No test covers a resize before the first frame.", "where": "tests/resize.rs" }
  ]
}
```

- `verdict` is Shipping's `PASS`, `PASS+NOTES`, or `FAIL`.
- `category` is interrogate's bucket: `act-on`, `consider`, or `noted`. Leave dismissed findings out.
- `FAIL` needs an `act-on` finding or a lane whose `result` is `fail`. `PASS+NOTES` has findings and none of them `act-on`. `PASS` has no findings.
- `head` must match the hand-in's `head`. Get the patch-id with `git diff <baseSha> <head> | git patch-id --stable`.
- A lane that could not run is not a result. Rerun it before you submit the review.

## Read the run

`node "$T" status "$RUN"` prints the next action. Both `status` and `render` accept the Run DB directory in place of the run ID. Use `node "$T" render "$RUN" --standalone --out <file>` for a complete HTML deck. Omit `--standalone` for a fragment. The output defaults to `presentation.html` beside `run.sqlite`. Use `/pstack-monitor --export` for the full forensic Workgraph.

The [ledger CLI](../poteto-mode/references/ledger.md#cli) reads the merged run and live leaves. Set `N` and `K` to the issue number and round for the second query. Set `PSTACK_RUNS_DIR` to the same root used for tackle.

```sh
LEDGER="<skill>/../poteto-mode/scripts/ledger.mjs"
node "$LEDGER" export --run "$RUN" | jq '.tackle_runs[0] | {worktree_dir, issues: (.issues_json | fromjson)}'
node "$LEDGER" export --run "$RUN" | jq --argjson n "$N" --argjson k "$K" \
  '.tackle_rounds[] | select(.issue_num == $n and .round == $k) | {kind, payload: (.payload_json | fromjson)}'
```

## `noteworthy` entries

`{ "kind": "...", "text": "...", "link": "optional URL" }`. `kind` is one of:

- `decision`: a call the human should confirm or reverse.
- `risk`: something that could break later.
- `follow-up`: work left for another PR or issue.
- `flake`: a flaky test that failed in this round. Set `link` to its flake issue, and say in `text` when the record answered `"next":"fix"`.
- `deferred`: a finding left unfixed on purpose. The deck adds every `consider` finding from a passing verdict here on its own.
