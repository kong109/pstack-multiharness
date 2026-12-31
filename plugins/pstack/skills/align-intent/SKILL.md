---
name: align-intent
description: Align intent with the user through an interactive browser interview with option-reactive animated visuals, plain-language /bro summaries with expandable details, live Submit and Clarify updates, and live glossary and decision docs. Use for /align-intent, visual grill-with-docs sessions, or resolving ambiguous specs, plans, and issues before writing code.
---

# Align Intent

Interview the user through a live local web page until every branch of the design tree is settled and shared understanding is confirmed. Combines relentless design-tree grilling, active domain modeling (glossary and sparse ADRs), plain-English `/bro` framing, and option-reactive animated visuals.

Bundled runtime assets live beside this file in this skill's directory (`<skill>/`):
- `scripts/grill-server.mjs`: local HTTP + SSE server (`GET /`, `GET /api/state`, `GET /api/events`, `POST /api/answer`, `POST /api/clarify`, agent-only `POST /api/process`).
- `scripts/wait-answer.mjs`: one-shot waiter that exits with new `inbox.jsonl` events (`answer` or `clarify`).
- `assets/grill.html`: interactive UI served automatically by `grill-server.mjs`.

Run the scripts with `node` and the absolute path to this skill directory (`<skill>/scripts/...`).

## Step 1: Research facts before asking anything

Finding facts is your job, never the user's. Before drafting questions:
1. Read the relevant codebase files, open issues, specs, and existing docs (use a read-only subagent for broad codebase lookups so your main context stays clean).
2. Read the repo's glossary if present (`CONTEXT.md`, `GLOSSARY.md`, or `GLOSSARY-MAP.md`) and any decision records (`docs/decisions/` or `docs/adr/`).
3. Note concrete contradictions between what the user said, what the glossary defines, and what the code currently does. Bring those contradictions forward as specific scenarios.

## Step 2: Map the design tree and draft the first available questions

Model the design as a **decision tree** where each choice unblocks the decisions beneath it:
- Include only **frontier** questions whose prerequisites are already settled. Add downstream questions as soon as their own prerequisites settle.
- Word each question so accepting your recommendation takes one click, and pre-select the recommended option (`recommended: true`).
- **Recommend for the best product and end-user outcome, never budget savings:** We are not constrained by implementation budget or shortcut convenience. Always choose `recommended: true` based on what yields the best outcome for the end user and the product across user experience, correctness, performance, maintainability, and code quality—even when it requires more engineering effort.
- Actively challenge domain language: flag fuzzy, overloaded, or conflicting terms against the glossary and add pending terms to `state.glossary` so the user sees terminology crystallizing in the top drawer.

Write every question card with four required layers:
1. **Plain `/bro` summary (`plain`)**: 2-4 short everyday-English sentences explaining what is happening and what the user will see or feel. Cut jargon, type names, and internal architecture from the default view.
2. **Concrete pros and cons on every option (`options[].pros`, `options[].cons`)**: Give every choice 1-3 honest pros and 1-3 honest cons covering end-user impact, performance, maintainability, and code quality so trade-offs are immediately visible on every option card.
3. **Expandable technical details (`details`, `edgeCases`, `codeRefs`)**: Put deeper rationale, code locations, constraints, and corner cases here. The page collapses this inside a native `<details>` drawer so the user expands it only when they want depth.
4. **Option-reactive animated visuals (`options[].visualSvg` or unified `diagramSvg`)**: Every graphic must demonstrate both the question and the **concrete effect of each choice**. Selecting Option A, B, or C in the browser must visibly change the displayed graphic, animation, caption (`visualCaption`), and `implications` chips so the user can inspect what each option actually produces before committing.

Read [references/state-schema.md](references/state-schema.md) before writing `state.json` for the exact JSON shape, option-reactive SVG authoring rules, and custom CSS `@keyframes` field.

## Step 3: Start the server and choose the wait mode

1. Read [the harness loop](references/harness-loop.md) **before opening the page**. Create a new session directory outside Git. Write the initial `state.json` atomically with `lastProcessedSeq: 0`. When resuming, keep the existing state and inbox.
2. Run `scripts/grill-server.mjs --dir <session-dir>` as a persistent background server. Wait for `GRILL_SERVER_READY http://127.0.0.1:<port>/`, open the URL and share it in a progress update. Tell the user they can keep answering while you process each card. **You own this server.** Record its task handle or process ID, and take it offline yourself as soon as intent is aligned (Step 5).
3. Start one `scripts/wait-answer.mjs --dir <session-dir> --after <lastProcessedSeq>` immediately. The **server** always runs in the background. The **waiter** depends on the harness.

**Codex and any runtime without proven automatic wakeups must keep the current turn active.** Block on the waiter with a finite timeout. If the tool yields a session ID, resume that command until it exits. On timeout, renew the wait immediately at the same cursor. A background process can receive an answer without ever waking the agent. Only yield the turn when this harness actually resumes the agent on task completion and the waiter is armed.

## Step 4: Process each Submit or Clarify as it arrives

A round groups related questions for display. **Never wait for the rest of a round, a page refresh, or a “done” ping.** The user can answer other cards while you work.

1. For every waiter result, handle `received` in increasing `seq` order. Re-read the latest state before each event. If the same card already has a newer submission, acknowledge the obsolete sequence without applying its effects. Use the [per-event update command](references/harness-loop.md#apply-one-event) for each event.
2. **Submit** (`answer`) records the choice and comment. Send a concise `agentResolution` explaining what changes. The server preserves `userAnswer` and settles the card.
3. **Clarify** (`clarify`) commits no choice. Investigate the comment. Treat `previewedChoiceId` as context only. Send a `revision` with updated wording, options, pros and cons, recommendation, details, visuals and a short `revisionNote` explaining the change. The server reopens the card, clears the pending request and preserves clarification history.
4. After **each** event, reconsider dependencies and mark settled glossary terms `state: "resolved"`. Include newly unlocked cards in that same update as `followUps`, with stable unique IDs and the full Step 2 content. Never gate independent branches on unanswered cards. Preserve other submissions, comments, revisions and in-progress drafts. Ask a targeted follow-up when a new choice conflicts with an earlier decision.
5. Publish immediately through the server. It merges into fresh state, advances `lastProcessedSeq` with the edit and pushes the update to the page. Never replace live `state.json` from a snapshot. Recover failed writes before advancing. The waiter's `lastSeq` is the highest **received**, which can exceed the highest **processed**.
6. Drain every remaining event and immediately re-arm one waiter after the highest contiguous processed sequence. Submissions during processing are already in the inbox. Keep listening during final review too. Use brief progress updates for meaningful changes without interrupting the user for acknowledgments.

## Step 5: Confirm alignment, take the server offline, and write docs

When every branch is settled, no card is `open`, `submitted` or `clarifying`, and the inbox is fully processed, summarize the decisions and request **explicit confirmation in chat**. Use a nonterminal chat prompt on blocking runtimes. The page shows `awaiting-confirmation`. A final Submit, an empty queue and a timeout each leave the interview active.

Keep accepting revisions until the user confirms or cancels. A revision reopens the interview and requires fresh confirmation. Before accepting sign-off, check the latest state and inbox for new events and verify that the user confirmed the current decisions. A chat instruction to go ahead and build from the settled decisions counts as confirmation. On explicit cancellation, take the server offline as below and skip the documentation step. Preserve the session files.

Once confirmed:
1. **Take the server offline before anything else**, including docs, issues and implementation. Stop any running `wait-answer.mjs` task and the `grill-server.mjs` you started, then check that the URL no longer responds, using the [shutdown commands](references/harness-loop.md#take-the-server-offline). Never leave the page up for reference or for the user to close. Stop only this session's processes, because other interviews may be running. Tell the user the page is offline and where the session files are.
2. Apply the agreed documentation updates:
   - **Glossary** (`CONTEXT.md` or `GLOSSARY.md`; create `GLOSSARY.md` lazily only if the repo has none and terms were resolved): tight 1-2 sentence definitions plus `_Avoid_` synonyms, completely free of implementation details.
   - **Decisions / ADRs** (`docs/decisions/` or `docs/adr/`, matching the repo's existing convention): record an ADR only when all three hold: **hard to reverse**, **surprising without context**, and **the result of a real trade-off**.
   - **Issues / specs**: update or file the agreed issues and spec notes with the settled decisions.
