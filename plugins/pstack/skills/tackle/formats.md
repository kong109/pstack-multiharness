# Tackle run files

`tackle.mjs status` validates every file below and names the file and field it rejects. Write JSON only, UTF-8, and use full commit SHAs.

## `run.json` (coordinator)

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

The coordinator adds these as the run moves:

- `issues[i].merged`: `{ "pr": 991, "url": "…", "commit": "<sha>" }` after the issue PR merges into the run branch.
- `issues[i].resets`: `[3]`. Resuming an aborted issue appends its last round number. Only later rounds count toward the three strikes.
- `abort`: `{ "issue": 963, "reason": "…" }`.
- `landing`: `{ "pr": 995, "url": "…", "head": "<sha>", "approvedAt": "2026-10-15T01:12:00Z" }` after the reviewer account approves the landing PR. `head` is the run-branch head the coordinator checked. `approvedAt` is the review's `submitted_at` and orders the lander's queue. The coordinator stops here, and `status` prints `await-lander`.
- `landing.blocked`: `{ "reason": "…" }`. The lander writes it when it cannot land the PR. `status` prints `await-human`, and `queue` stops at this run until the human deletes the field.
- `final`: `{ "pr": 995, "url": "…", "commit": "<sha>", "finishedAt": "…" }` after the lander merges the landing PR to main.

## `<issue>/handin-<k>.json` (owner, one per round)

Each hand-in is complete for its round. Round 2 repeats round 1's fields with their current values.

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
  "decisions": "/path/to/.agents/tackle/owner-name/20261014-962-970/962/decisions.tsv",
  "noteworthy": [
    { "kind": "follow-up", "text": "The same race exists in the minimap; filed #971.", "link": "https://github.com/owner/name/issues/971" }
  ]
}
```

`decisions` is optional. It points at the owner's show-me-your-work trail.

An owner that cannot hand in writes only `round` and `blocked`:

```json
{ "round": 2, "blocked": { "reason": "The issue asks for two incompatible behaviors.", "needsHuman": true } }
```

A blocked round counts as a strike. `needsHuman: true` aborts the run at once. Use it only for a call no code can settle, such as a product decision, credentials, or a live account.

## `<issue>/review-<k>.json` (coordinator, one per round)

The record of the verdict that the reviewer account posted on the PR.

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
- A lane that could not run is not a result. Rerun it before you write the file.

## `noteworthy` entries

`{ "kind": "...", "text": "...", "link": "optional URL" }`. `kind` is one of:

- `decision`: a call the human should confirm or reverse.
- `risk`: something that could break later.
- `follow-up`: work left for another PR or issue.
- `flake`: a flaky test that failed in this round. Set `link` to its flake issue, and say in `text` when the record answered `"next":"fix"`.
- `deferred`: a finding left unfixed on purpose. The deck adds every `consider` finding from a passing verdict here on its own.
