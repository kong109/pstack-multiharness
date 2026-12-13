---
name: reduce
description: "Shrink production code while preserving observable behavior. Use for /reduce, a codebase reduction pass, or competing simplifications of a module. Run independent implementations through Arena, measure them against one baseline, and verify the winning change."
argument-hint: "[path ...] [--target N%] [--audit]"
---

# Reduce

Run [Arena](../arena/SKILL.md) once for each bounded reduction. Keep the existing implementation as a candidate worth keeping. A target is a stretch goal. Stop early when the remaining cuts would cost clarity, reliability, performance or functionality.

## Frame

1. Resolve the requested paths from the repository root. With no paths, survey the repository, rank opportunities by removable complexity and verification cost, and start with the best independently testable slice. Keep a list of remaining slices. With `--audit`, run the same comparison on read-only proposals and return a ranked plan. Make no edits or commits in audit mode and label estimates.
2. Record the base commit, current working changes and relevant project instructions. Use one identical baseline for every candidate. Preserve local edits. If the task depends on uncommitted changes, prepare an isolated copy of that state with the user's changes intact, or report why a faithful baseline is unavailable. Never reset, stash or commit the user's work.
3. Pin the public contract, including errors, edge cases, ordering, side effects and performance budgets. Run the relevant checks on the baseline. Add characterization cases or replay representative inputs outside the competing changes when coverage is weak. Fix the comparison inputs, expected outputs, commands, formatter, path filters and scope before dispatch. If a regression cannot be distinguished from baseline noise, restrict the pass to provable changes.
4. Freeze production source pathspecs, excluding tests, fixtures, snapshots, generated files, vendor code, lockfiles and docs. Measure every candidate and the final result with the same filters. A repository-wide percentage uses the whole production denominator even when changes land one slice at a time.

## Compete

Load Arena and follow its phases with the following contract.

- Resolve **reduce runners** from the active sheet through [role routing](../poteto-mode/references/role-routing.md). Use the same sheet's `arena runners` if absent, then the runtime panel default. Follow [foreign harness dispatch](../poteto-mode/references/foreign-harness.md) for each seat. Use each configured model and effort in order, including repeated seats. Tag candidates `[reduce runners]`. With one configured seat, run it twice independently. If fewer than two independent results are available, report an incomplete comparison and leave the baseline in place.
- Give every runner the same brief in its own worktree from the pinned base, or a separate read-only assignment for an audit. Follow the user's worktree naming convention. Include scope, baseline, contract, forbidden changes, target, checks and output format. No nested arenas, publishing, merging or access to peers' attempts.
- Look first for unreachable paths, redundant representations, duplicated behavior, unnecessary wrappers, derived state stored twice and simpler algorithms. Verify callers, dynamic entry points, published APIs and generated consumers before removing anything. A dependency or API change needs explicit scope.
- Each runner returns a patch or isolated commit, a rationale, before/after measurements, check results and remaining risks. Keep tests and verification inputs fixed. Reject code golf, moving logic outside the measured paths, hiding behavior in dependencies, deleting error handling or weakening tests. Report any test changes separately and give them no credit.

## Judge and verify

Use Arena's **arena cross-judge pool** for the independent read-only comparison. Give the judge the baseline, candidate diffs and evidence. Recheck the claims independently of the runners.

1. Disqualify candidates with behavioral regressions, weaker checks, hidden costs, out-of-scope changes or failed verification. Inspect the entire diff including new files. For an audit, judge feasibility, risks and verification plans only.
2. Prefer fewer concepts, branches, state transitions and dependencies. Among comparably clear and correct solutions, prefer the larger net production reduction. A large cut that makes the next change harder loses. If nothing improves on the baseline, keep it.
3. Apply the winning change to the requested workspace without disturbing unrelated edits. Graft only independent improvements worth their cost. Format, remeasure, replay the frozen checks and compare outputs and performance to the original. If the combined change fails, remove only your failed edits and recheck. Keep only verified reductions. Clean up temporary worktrees per Arena and the host's rules.
4. Continue through the remaining requested scope while safe cuts remain. Stop at the target, at diminishing returns or at the user's budget. Report the base, scope, runner models and efforts, candidate measurements and disqualifications, judge verdict, final net reduction, tests, performance, residual risks and stop reason. Explicitly identify any skipped judge or unverified behavior.

## Measure

Run from the repository root. Replace the two refs and quoted Git pathspecs with the fixed scope. For uncommitted changes run in the isolated candidate checkout with `WORKTREE` as the second argument. This includes new, untracked source files outside Git’s ignore rules. Never commit just to measure.

```sh
node <skill>/scripts/measure.mjs BASE CANDIDATE -- 'src/*.ts' ':(exclude)**/*.test.ts'
```

The helper counts nonblank text lines, including comments. Positive numbers mean fewer lines. Check formatting and comment-only changes manually. Review the complete diff with `git diff --stat BASE CANDIDATE` or `git diff --stat BASE` and `git status --short` for a working tree. For a language-aware count, use the project's existing tool consistently across all candidates.

## Models

Role defaults, stamped from `plugins/pstack/models.json` (edit there, rerun `tools/generate.mjs`). A matching role line in the `pstack-models.md` override sheet overrides each at runtime; `/setup-pstack` writes it and lists its path per runtime.

- reduce runners: `opus`, `fable`, `sonnet`, `haiku`

## Reasoning effort

A role value in the override sheet may name a reasoning effort after its model, as in `opus@xhigh`. Levels on Claude Code: `low`, `medium`, `high`, `xhigh`, `max`. Which ones apply depends on the model. A value without `@` takes the sheet's `default effort` line, a level or `session`, and `session` when the sheet has no such line. On Claude Code, `session` sets no effort. On other runtimes, follow the platform mapping for `session`. Strip the suffix before reading the model: `inherit-parent` or `auto` still omits `model` at every level, and a model name is passed as `model`. Pass the level as the dispatch's effort field and keep the `subagent_type` you would otherwise use. That is `effort` on the Claude Code `Agent` call and `reasoning_effort` on Codex's `spawn_agent`. On Codex, pass `model` and `reasoning_effort` only as the platform mapping's schema check allows. On Muse it is `effort` on a Workflow child; a `subagent_spawn` dispatch keeps the session's effort.
