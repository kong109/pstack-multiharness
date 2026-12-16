---
name: brutal-plan
description: "Turn a reconciled architecture audit or review into three outputs: a live local align-intent browser interview run by a max-judgment agent for Decisions Worth Revisiting, GitHub issues in this project's repo for every confirmed finding, and a conflict-free parallel-wave remediation plan prioritizing Rex remotes with local spillover when remote resources are tight. Supports user overrides for the model and lane locations at invocation. Run ONLY when requested by name (/brutal-plan, brutal-plan) or when explicitly asked to log confirmed audit issues, launch an align-intent decision review, and build a parallel-wave remediation plan. Do not trigger on general planning, issue filing, or architecture discussion."
---

# Brutal Plan

Turn a reconciled architecture audit or review into:

1. A live local `align-intent` browser interview (run by a max-judgment agent) covering every item in **Decisions Worth Revisiting**, left running for asynchronous human review.
2. Deduplicated GitHub issues logged via `gh` to this project's repository for every **confirmed** finding.
3. A conflict-free, parallel-wave remediation plan (`plan.md`) structured for wall-clock expediency across Rex remotes, spilling over locally when remote resources are tight.

This skill prepares decisions, logs issues, and writes the execution plan. It never modifies repository source code or launches implementation waves without the user's explicit go.

## Overrides

When invoking this skill, the user may override defaults inline:

- **Model / harness override:** Any model, harness, or effort the user specifies (such as `gemini-4-neon@xhigh`, `gpt-6.2-astra@xhigh`, `opus@max`, or an explicit CLI command) replaces the default max-judgment agent for Track A.
- **Lane location override:** Any placement preference the user specifies (such as pinning all waves to one Rex remote, running every lane locally, capping concurrent lanes per host, or excluding a host) replaces the default Rex-remotes-first + local spillover policy in Track C.

## Requirements

- A reconciled audit or review report (default: the newest run under `$HOME/.agents/brutal-audit/<repo-slug>/` from the **brutal-audit** skill, or any report path or review summary the user supplies).
- `gh` authenticated on the repository owner account (verify with `gh auth status`; never file issues under a review-only machine account).
- `lane` on `PATH` and the resolved max-judgment harness installed locally (with pstack, including the **align-intent** skill, installed).

## Step 1: Preflight and Parse the Review

1. Locate the run directory and reports:
   ```sh
   REPO_SLUG=$(basename "$(git rev-parse --show-toplevel)")
   BASE_SHA=$(git rev-parse HEAD)
   ```
   If the user passed a report path or run directory, use it; otherwise pick the newest directory under `$HOME/.agents/brutal-audit/$REPO_SLUG/` containing `reconciled.md`. Set `RUN_DIR` to that directory (or create `$HOME/.agents/brutal-audit/$REPO_SLUG/brutal-plan-$(date +%Y%m%d-%H%M%S)` if working from an external review).
2. Read the review in full (`$RUN_DIR/reconciled.md`, plus `$RUN_DIR/auditor-neon.md` and `$RUN_DIR/auditor-opus.md` if present, for full decision context) and extract:
   - **Confirmed findings:** every item under **Confirmed by Both** and **Confirmed, Single Source** (or every confirmed issue in a non-`brutal-audit` review), with priority, source, affected boundary, `path:line` citations, verified evidence, consequence, and minimal remediation.
   - **Decisions Worth Revisiting:** every decision entry with each auditor's and reconciler's reasoning.
   - **Unresolved items:** kept separate (not logged as implementation issues unless the user explicitly asks).
   - **Not supported items:** excluded from issue filing.
3. Resolve the max-judgment agent for Track A (invoking `/brutal-plan` counts as explicit operator authorization for pstack's `strongest judgment` role):
   - If the user passed a model/harness/effort override, use it.
   - Otherwise resolve pstack's `strongest judgment` role from the active override sheet using [resolve-models.mjs](../poteto-mode/scripts/resolve-models.mjs) (passing `--session <this-harness> --active "strongest judgment"` and falling back to the `strongest judgment` line in [poteto-mode](../poteto-mode/SKILL.md#models) when no sheet exists).
   - Upgrade effort to `max` (or the highest effort that model and harness accept in [providers.json](../poteto-mode/scripts/providers.json) and [harnesses.json](../poteto-mode/scripts/harnesses.json), such as `xhigh` on models without `max`) unless the user explicitly overrode the effort.
   - Build the local launch command from the resolved harness entry in [harnesses.json](../poteto-mode/scripts/harnesses.json) (with its non-interactive approval flags and `--add-dir "$RUN_DIR"` where supported).
4. Verify GitHub and lane state upfront:
   ```sh
   gh auth status
   REPO_NAME=$(gh repo view --json nameWithOwner --jq .nameWithOwner)
   lane remote list
   lane status --all
   ```

**Done when:** `RUN_DIR`, `REPO_NAME`, the confirmed-findings list, the decisions-to-revisit list, the resolved Track A agent command, and available lane remotes are captured.

## Step 2: Launch the Max-Judgment `align-intent` Agent (Track A)

If **Decisions Worth Revisiting** is empty, note that and skip straight to Step 3.

Because `align-intent` serves its interactive interview on `127.0.0.1`, this agent MUST run **locally** on this machine and stay **alive** after `brutal-plan` finishes so the user can review it asynchronously.

1. Create a persistent session directory under `$RUN_DIR` (outside `/tmp/` so overnight review is safe):
   ```sh
   ALIGN_DIR="$RUN_DIR/align-intent"
   RUN_ID=$(basename "$RUN_DIR")
   HANDLE_DECISIONS="${RUN_ID}-decisions"
   mkdir -p "$ALIGN_DIR"
   ```
2. Write `$RUN_DIR/prompt-align-intent.md` with the decisions extracted in Step 1, the exact `ALIGN_DIR`, and any existing decision-log path (`docs/decisions/` or equivalent):

   > Follow the **align-intent** skill ([align-intent](../align-intent/SKILL.md)) to prepare and serve an interactive browser interview for the architectural decisions flagged for reconsideration in `<RUN_DIR>/reconciled.md`.
   >
   > **Context:**
   > - Read `<RUN_DIR>/reconciled.md` (specifically **Decisions Worth Revisiting**) and the relevant repository files plus existing decision records (`<DECISIONS_PATH>`) before drafting questions.
   > - Treat these entries as hypotheses and trade-offs to reconsider, not settled mandates.
   > - For each decision, follow `align-intent` in full: plain-English summary (`plain`), expandable technical deep dive with code and ADR references (`details`, `edgeCases`, `codeRefs`), concrete options (including keeping the current decision vs revising it) with `pros` and `cons` on every option, a pre-selected recommendation optimizing for end-user and product quality rather than implementation budget, and option-reactive animated visuals (`visualSvg`, `visualCaption`, `implications`) that visibly change when the user selects each option.
   > - Use `<ALIGN_DIR>` as the `align-intent` session directory (write `state.json` atomically there, start `grill-server.mjs --dir <ALIGN_DIR>` as a background daemon, confirm `<ALIGN_DIR>/port.txt` is written, open or print the `http://127.0.0.1:<port>/` URL, and follow the [align-intent harness loop](../align-intent/references/harness-loop.md)).
   > - Do NOT edit repository files or write ADRs yet. Keep this interview agent active. Process each Submit or Clarify immediately, publish follow-ups, and re-arm from the last processed sequence. On Codex or any runtime without wakeups, renew blocking waits until chat confirmation or cancellation.

3. Launch the local max-judgment agent in its own lane tab/worktree so it runs in parallel while you execute Steps 3 and 4:
   For every new workspace, set `lane_map` to the absolute path of the installed [pstack launcher](../poteto-mode/scripts/lane-map.mjs) and `parent_harness` to the controller’s harness (for example, `codex`). It runs `lane add` with the [parent map](../poteto-mode/references/role-routing.md#new-lane-workspaces). Stop if setup fails.

   ```sh
   node "$lane_map" --session "$parent_harness" add "$HANDLE_DECISIONS" --local --base "$BASE_SHA" --name "$HANDLE_DECISIONS" -b \
     -a "<RESOLVED_AGENT_CMD>" \
     -P "$RUN_DIR/prompt-align-intent.md"
   ```
   Do not block here; proceed immediately to Step 3 while the agent researches and builds the `align-intent` page.

**Done when:** `$HANDLE_DECISIONS` is launched locally (or skipped if no decisions were flagged).

## Step 3: Log Confirmed Issues to GitHub (Track B)

Log one GitHub issue per distinct confirmed finding (**Confirmed by Both** and **Confirmed, Single Source** only) to this project's GitHub repository (`$REPO_NAME`). Never file **Not Supported** findings or opinion-only **Decisions Worth Revisiting**.

1. Inspect existing open issues and available labels first to prevent duplicates and invalid label flags:
   ```sh
   gh issue list --repo "$REPO_NAME" --state open --limit 200 --json number,title,url,labels
   gh label list --repo "$REPO_NAME" --limit 100 --json name --jq '.[].name'
   ```
2. For each confirmed finding:
   - If an open issue already tracks the exact same root cause and boundary, record it as reused (`reused: true`) instead of creating a duplicate.
   - Otherwise create the issue with `gh issue create --repo "$REPO_NAME" --title "<concise title>" --body-file <tmp-body>` (adding only labels confirmed in `gh label list`).
   - Include in every issue body:
     - **Priority and provenance:** priority (`P0`-`P3`), audit status (`Confirmed by both` or `Confirmed, single source`), and pinned commit `<BASE_SHA>`.
     - **Affected boundary and locations:** exact repository-relative `path:line` citations.
     - **Verified evidence and impact:** what the code does today and the concrete consequence at current scale.
     - **Remediation scope:** smallest safe fix boundary (allowing equivalent implementations).
     - **Acceptance criteria:** observable behavior verified through the repository's own discovered lint, type-check, build, and test commands.
3. Save the full manifest of created and reused issues to `$RUN_DIR/issues.json` (each entry carrying `number`, `url`, `title`, `priority`, `source`, `reused`, `affectedPaths`, and `dependsOn`).

**Done when:** Every confirmed finding maps to a concrete `#N` issue in `$RUN_DIR/issues.json` with zero duplicates.

## Step 4: Build the Parallel-Wave Execution Plan (Track C)

Design `$RUN_DIR/plan.md` to resolve every issue in `$RUN_DIR/issues.json` in the shortest wall-clock time without merge conflicts or host overload.

1. **Assess live host capacity:**
   - Read configured remotes from `lane remote list` and active agent counts from `lane status --all`.
   - Check headroom on each configured remote (and locally when needed) with lightweight read-only probes (`nproc`, available memory, free disk space) so lane counts fit real capacity.
   - **Host placement rule:** Apply any user lane-location override first. Otherwise prioritize configured Rex remotes (highest-resource remote first, then secondary remotes) and spill excess lanes in wide waves locally (`--local`) whenever remotes get tight on CPU, RAM, disk, or active-agent slots — or when a lane requires local-only verification.
2. **Analyze dependencies and touch surfaces:**
   - For each issue in `$RUN_DIR/issues.json`, inspect its cited files and module dependencies to determine:
     - Hard prerequisites (shared contracts, core refactors, or broken CI/build gates that downstream issues depend on).
     - File and module edit surfaces (which issues would conflict if edited concurrently).
   - Group issues into sequential **Waves** (`Wave 1`, `Wave 2`, ...):
     - Issues in the **same wave** must have no dependency edge between them and disjoint file/module edit surfaces.
     - Dependent or overlapping issues go in later waves (or merge two tightly coupled fixes on the same file into one lane when a single PR is cleaner).
     - Place critical-path blockers and `P0`/`P1` fixes in Wave 1 so downstream waves unblock as early as possible.
3. **Write `$RUN_DIR/plan.md`** containing:
   - **Summary and issue index:** table mapping every `#N` issue, priority, wave, lane handle, and assigned host (`--remote <name>` or `--local`).
   - **Wave dependency graph:** Mermaid `flowchart LR` (or ASCII DAG) showing waves, lanes, and unlock dependencies.
   - **Host allocation and spillover policy:** remote capacity snapshot, any user placement overrides applied, max concurrent lanes per host, and the explicit rule for running overflow lanes locally when remotes get tight.
   - **Per-wave sections (`Wave 1`, `Wave 2`, ...):**
     - For each lane: issue `#N` link, branch/handle name, assigned host (`--remote <name>` or `--local`), prerequisites, files/modules in scope, concrete verification gate (using the repo's own discovered test/lint/build commands), and merge gate before the next wave branches from updated trunk.
     - Standard lane execution pattern: each lane runs in its own lane worktree following the **poteto-mode** skill (implement, independently verify, open PR, merge cleanly before dependent waves start).
   - **Decisions pending review:** list of decisions handed to the `align-intent` agent, noting which planned waves (if any) they could affect once settled.
   - **Unresolved audit items:** list of any `Unresolved` findings from the review with the exact check that would settle each one.

**Done when:** `$RUN_DIR/plan.md` accounts for 100% of filed/reused issues in `$RUN_DIR/issues.json`, proves file-disjointness within every wave, and assigns concrete Rex remote + local spillover placements (respecting any user overrides).

## Step 5: Verify `align-intent` Is Live and Report

1. If Step 2 launched `$HANDLE_DECISIONS`:
   - Check whether `$ALIGN_DIR/port.txt` exists and the server responds on `http://127.0.0.1:<port>/` (and inspect `lane status "$HANDLE_DECISIONS"` / `lane capture "$HANDLE_DECISIONS" -n 60`).
   - If the agent is still finishing Round 1 question authoring, wait via `lane wait "$HANDLE_DECISIONS" --status done --timeout 600` (or until `$ALIGN_DIR/port.txt` appears and the page is live). Clear any routine trust prompt with `lane send`.
   - **Keep the interview agent and server running until explicit chat confirmation or cancellation.** Verify that the agent is processing each Submit and Clarify and renewing its waiter. A running server alone cannot process decisions. If the agent went idle, resume it from the saved `lastProcessedSeq` using the [harness loop](../align-intent/references/harness-loop.md).
2. Reply concisely with:
   - **`align-intent` review status:** model/harness used (noting any override), live `http://127.0.0.1:<port>/` URL, `$ALIGN_DIR`, number of frontier decisions queued, and the live lane handle (`$HANDLE_DECISIONS`, plus `lane remove --force $HANDLE_DECISIONS` for cleanup after alignment).
   - **GitHub issues logged/reused:** compact table of `#N`, priority, title, and URL.
   - **Parallel-wave plan overview:** wave count, lane count per wave, Rex remote vs local placement summary (noting any overrides), and clickable links to `$RUN_DIR/plan.md` and `$RUN_DIR/issues.json`.
   - **Unresolved items:** brief note of any `Unresolved` audit items left unfiled.
   - Confirm zero repository files were modified and stop before launching remediation waves until the user gives the go (or invokes the **poteto-mode** skill or **brooks-debt** skill on the plan).
