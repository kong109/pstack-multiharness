---
name: brutal-audit
description: "Orchestrate a dual-model blind architecture audit using two remote lane worktrees (Antigravity Gemini 4 Neon XHigh and Claude Opus Max) running architecture-auditor with decision records treated as testable hypotheses, reconcile every finding against the code in a third local worktree (Claude Fable High), and render a comprehensive standalone HTML presentation of the final report. Run ONLY when requested by name (/brutal-audit, brutal-audit) or when explicitly asked for a dual-auditor reconciled architecture audit with an HTML presentation. Use architecture-auditor or brooks-audit for a single-pass audit. Do not trigger on general architecture, review, or refactoring discussion."
---

# Brutal Audit

Run two blind, independent architecture audits at one pinned commit on a remote lane host, reconcile every finding against the real code in a third local worktree, and deliver a comprehensive standalone HTML presentation of the reconciled report.

Every audit worktree is strictly read-only on the repository. Never edit repository files, write ADRs, or leave temporary worktrees behind.

## Requirements

- `lane` on `PATH` and a Git repository at the current working directory.
- Configured remote host (checked via `lane remote list`, preferring the highest-resource remote). If the user names a host, use it; if no remote is configured or reachable, confirm before falling back to `--local`.
- Both `agy` (with Gemini 4 Neon XHigh) and `claude` (with Opus at max effort) installed and authenticated on the remote host, plus `claude` (with Fable at high effort) locally.
- The **architecture-auditor** skill installed on the target hosts.

## Step 1: Preflight and Run Setup

Establish one shared baseline before launching any agent.

1. Pin the commit and inspect tree state:
   ```sh
   BASE_SHA=$(git rev-parse HEAD)
   SHORT_SHA=$(git rev-parse --short HEAD)
   REPO_SLUG=$(basename "$(git rev-parse --show-toplevel)")
   git status --short
   ```
   Worktrees branch from committed `BASE_SHA`. If the working tree has uncommitted changes, tell the user that the audit covers committed `SHORT_SHA` only.
2. Select the remote target:
   Run `lane remote list` to read configured host names and targets (or `lane remote` to check live multiplexer availability). Resolve any informal host name the user passed against that list. Record `REMOTE` (the host name from `lane remote list`) and `REMOTE_HOST` (the SSH host for `REMOTE`; because `lane remote list` prints the multiplexer target in `HOST`, verify it with `ssh -o BatchMode=yes "$REMOTE_HOST" true` or ask the user for the SSH alias).
3. Locate the project's decision log:
   Check whether `docs/decisions/` exists. Use `docs/decisions/` when present; if decisions live elsewhere (such as `docs/adr/`), use that path. If the repository has no decision log directory, tell both auditors to treat major architectural choices recorded in repository docs and history as hypotheses to test.
4. Create run directories outside the repository:
   ```sh
   RUN_ID="brutal-audit-$(date +%Y%m%d-%H%M%S)"
   RUN_DIR="$HOME/.agents/brutal-audit/$REPO_SLUG/$RUN_ID"
   mkdir -p "$RUN_DIR"
   ```
   When running remotely, create the remote staging directory too:
   ```sh
   ssh "$REMOTE_HOST" "mkdir -p /tmp/$RUN_ID"
   ```
   Set `REPORT_DIR="/tmp/$RUN_ID"` for remote auditors (or `"$RUN_DIR"` if running locally).

**Done when:** `BASE_SHA`, `REMOTE`, `REMOTE_HOST`, `RUN_ID`, `RUN_DIR`, `REPORT_DIR`, and the decisions path are recorded and both directories exist.

## Step 2: Run Two Independent Remote Audits

Each auditor runs in its own isolated lane worktree at `BASE_SHA` (which must be pushed to `origin` before starting remote lanes). Keep them blind to each other: neither prompt mentions the other auditor, model, worktree, or report path.

Write two prompt files in `$RUN_DIR` (`prompt-neon.md` and `prompt-opus.md`), identical except for the output path (`$REPORT_DIR/auditor-neon.md` vs `$REPORT_DIR/auditor-opus.md`):

> Run the **architecture-auditor** skill on this codebase at commit `<BASE_SHA>`, with one change to its defaults: treat the accepted decisions in `<DECISIONS_PATH>` as hypotheses to test, not as binding constraints. For each decision that shapes a major boundary, say whether you would make it again today and why, in a separate `## Decisions worth revisiting` section, kept apart from the evidenced findings and not counted toward the verdict.
>
> Stay strictly read-only on the repository: do not edit, create, or delete any files inside the checkout. Write your complete report verbatim to `<REPORT_PATH>`, then end your turn with your verdict line and confirm the path written.

Launch both remote worktrees in the background:

For every new workspace, set `lane_map` to the absolute path of the installed [pstack launcher](../poteto-mode/scripts/lane-map.mjs) and `parent_harness` to the controller’s harness (for example, `codex`). It runs `lane add` with the [parent map](../poteto-mode/references/role-routing.md#new-lane-workspaces). Stop if setup fails.

```sh
HANDLE_NEON="${RUN_ID}-neon"
HANDLE_OPUS="${RUN_ID}-opus"

node "$lane_map" --session "$parent_harness" add "$HANDLE_NEON" --remote "$REMOTE" --base "$BASE_SHA" --name "$HANDLE_NEON" -b \
  -a "agy --model gemini-4-neon --effort xhigh --dangerously-skip-permissions --add-dir $REPORT_DIR" \
  -P "$RUN_DIR/prompt-neon.md" </dev/null

node "$lane_map" --session "$parent_harness" add "$HANDLE_OPUS" --remote "$REMOTE" --base "$BASE_SHA" --name "$HANDLE_OPUS" -b \
  -a "claude --model opus --effort max --permission-mode auto --add-dir $REPORT_DIR" \
  -P "$RUN_DIR/prompt-opus.md" </dev/null
```

Wait for both auditors to finish using one background wait (avoid polling loops):

```sh
lane wait "$HANDLE_NEON" "$HANDLE_OPUS" --status done --timeout 3600
```

- Handle non-zero `lane wait` exits. For `1` (timeout, unknown or ambiguous lane, unreachable host at lookup, or invalid `--status`), check `lane list`, `lane status`, and `lane capture`, answer any waiting dialog directly in the multiplexer (`lane send` exits `3` `agent_waiting` on dialogs), then extend `lane wait`, report, or relaunch. For `2` (CLI usage error), fix the command arguments. For `3` (exited), check whether the report was written, inspect `lane list` and `lane status`, and relaunch if incomplete (do not call `lane capture` or `lane send`, which exit `5` `agent_not_found`). For `4` (stalled), inspect with `lane status "$HANDLE_NEON" "$HANDLE_OPUS"` and `lane capture <handle> -n 120`, answer a waiting dialog directly in the multiplexer or nudge an unreported agent with `lane send`, then resume `lane wait`.
- Once both reach `done`, collect both reports locally:
  ```sh
  scp "$REMOTE_HOST:$REPORT_DIR/auditor-neon.md" "$RUN_DIR/auditor-neon.md"
  scp "$REMOTE_HOST:$REPORT_DIR/auditor-opus.md" "$RUN_DIR/auditor-opus.md"
  ```
- Verify both local files exist and are non-empty. If an auditor printed its report in the pane instead of writing the file, send one `lane send --wait <handle>` telling it to write the full report verbatim to `<REPORT_PATH>`, then `scp` again.
- Confirm neither auditor left repo edits by removing each remote worktree separately without `--force` first (`lane remove` exits `1` before prompting if modified or untracked files exist; `printf 'y\n'` answers any unmerged-branch confirmation when `BASE_SHA` is not on `main`). If a handle refuses because of uncommitted changes, report the listed paths and clean up only that handle with `lane remove --force <handle>`. If removal fails because the host is unreachable or a connection error occurred, do not pass `--force`; keep the handle and report the outstanding cleanup. Then delete the remote staging directory:
  ```sh
  printf 'y\n' | lane remove "$HANDLE_NEON"
  printf 'y\n' | lane remove "$HANDLE_OPUS"
  ssh "$REMOTE_HOST" "rm -rf /tmp/$RUN_ID"
  ```

**Done when:** `$RUN_DIR/auditor-neon.md` and `$RUN_DIR/auditor-opus.md` are verified non-empty on local disk and both remote worktrees are removed.

## Step 3: Reconcile in a Third Local Worktree

Create a third worktree on this machine at the exact same `BASE_SHA` so the reconciler checks every cited file against the identical source snapshot.

Write `$RUN_DIR/prompt-reconcile.md` with the real values substituted for `<BASE_SHA>`, `<PATH_A>` (`$RUN_DIR/auditor-neon.md`), `<PATH_B>` (`$RUN_DIR/auditor-opus.md`), and `<RECONCILED_PATH>` (`$RUN_DIR/reconciled.md`):

> You are reconciling two independent architecture audits of this repository, both run at commit `<BASE_SHA>` with the same instructions. You have read access to the repository and to the run directory containing both reports; do not modify any repository files.
>
> **How to reach the two auditor reports:**
> - **Auditor A (Antigravity / Gemini 4 Neon XHigh):** read `<PATH_A>` directly from disk.
> - **Auditor B (Claude Opus Max):** read `<PATH_B>` directly from disk.
>
> The two auditors could not see each other's work, so treat agreement as a lead worth confirming and disagreement as a question to settle from the code. Your job is to establish which findings are true.
>
> For every finding in either report, open the cited files in this checkout and check the evidence yourself, then sort it into one of four groups:
>
> - **Confirmed by both:** both raised it and the code supports it.
> - **Confirmed, single source:** one raised it and the code supports it. Name which auditor found it (`Auditor A` or `Auditor B`).
> - **Not supported:** you checked and the evidence does not hold. State what you found in the code instead.
> - **Unresolved:** you could not verify it either way. State what would settle it.
>
> Where the two reports contradict each other on the same component, include a dedicated **Contradictions** section stating the contradiction, what the code shows, and which reading is correct.
>
> Keep **Decisions worth revisiting** separate from the evidenced findings, as the audits did. For each decision raised, report Auditor A's reasoning and Auditor B's reasoning side by side and add your own view, clearly marking this section as **opinion**: two models agreeing on a design preference is weak evidence.
>
> Give one final verdict using `architecture-auditor`'s own scale (`PASS`, `CONCERNS`, `FAIL`, or `BLOCKED`), justified by the confirmed findings only.
>
> Structure your report in this order:
> 1. **Final Verdict and Top Three Consequential Confirmed Findings**
> 2. **Confirmed by Both**
> 3. **Confirmed, Single Source**
> 4. **Not Supported**
> 5. **Unresolved**
> 6. **Contradictions**
> 7. **Decisions Worth Revisiting (Opinion Only)**
> 8. **About the Audits** (blind spots neither auditor examined, coverage asymmetries, or methodological gaps the reader should know)
>
> Write your complete reconciled report verbatim to `<RECONCILED_PATH>`, then end your turn with the final verdict line and confirm the path written.

Launch the local reconciler and wait for it to finish:

```sh
HANDLE_REC="${RUN_ID}-reconcile"

node "$lane_map" --session "$parent_harness" add "$HANDLE_REC" --local --base "$BASE_SHA" --name "$HANDLE_REC" -b \
  -a "claude --model fable --effort high --permission-mode auto --add-dir $RUN_DIR" \
  -P "$RUN_DIR/prompt-reconcile.md" </dev/null

lane wait "$HANDLE_REC" --status done --timeout 3600
```

- Handle stalled, dialog, or exited states as in Step 2.
- Verify `$RUN_DIR/reconciled.md` exists, is non-empty, and contains all eight sections above.
- Confirm the reconciler left the checkout clean by removing the temporary local worktree without `--force` first (`lane remove` exits `1` before prompting if modified or untracked files exist; `printf 'y\n'` answers any unmerged-branch confirmation when `BASE_SHA` is not on `main`). If it refuses because of uncommitted changes, inspect `git -C "$(lane path "$HANDLE_REC")" status --short` to report the changed paths, then remove with `lane remove --force "$HANDLE_REC"`:
  ```sh
  printf 'y\n' | lane remove "$HANDLE_REC"
  ```

**Done when:** `$RUN_DIR/reconciled.md` is complete and verified on disk and `$HANDLE_REC` is removed.

## Step 4: Build the HTML Presentation

Read [presentation-guide.md](presentation-guide.md) now, then build a comprehensive, standalone single-file HTML presentation at `$RUN_DIR/presentation.html` from `$RUN_DIR/reconciled.md` (referencing the raw reports in `$RUN_DIR/auditor-neon.md` and `$RUN_DIR/auditor-opus.md` for full traceability).

Every finding, contradiction, decision comparison, and audit meta-observation in `$RUN_DIR/reconciled.md` must appear in the presentation without dropping or collapsing details.

**Done when:** `$RUN_DIR/presentation.html` exists, renders cleanly offline with zero external dependencies, passes basic HTML sanity checks (balanced tags, escaped code snippets, zero unfilled placeholders), and covers 100% of `$RUN_DIR/reconciled.md`.

## Step 5: Report and Hand-Off

1. Confirm `lane list` and `git worktree list` show zero leftover `brutal-audit` worktrees.
2. Reply with:
   - The pinned commit (`SHORT_SHA`) and target remote used.
   - The reconciler's final verdict and the top three consequential confirmed findings.
   - Counts across all four finding groups, contradictions, and decisions worth revisiting.
   - Clickable file links to `$RUN_DIR/presentation.html`, `$RUN_DIR/reconciled.md`, `$RUN_DIR/auditor-neon.md`, and `$RUN_DIR/auditor-opus.md` (and publish the HTML via the Artifact tool if the runtime supports it).
3. **Read-only hand-off:** Do not apply fixes or write decision records from this skill. Run the **brutal-plan** skill next to review revisited decisions in `align-intent`, file GitHub issues for confirmed findings, and build a parallel-wave remediation plan; or route prioritized debt ranking to the **brooks-debt** skill, route approved code changes through the **poteto-mode** skill, and record any revisited decisions using the repository's existing decision-log convention.
