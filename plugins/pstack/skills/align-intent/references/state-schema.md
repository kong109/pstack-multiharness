# State Schema & Option-Reactive Visuals

`scripts/grill-server.mjs` reads `<session-dir>/state.json` and serves `assets/grill.html` automatically. You do not need to write custom HTML unless a session needs bespoke canvas/JS widgets (if `<session-dir>/grill.html` exists, the server uses it instead of the bundled template).

## Top-level `state.json`

```json
{
  "version": 1,
  "lastProcessedSeq": 0,
  "round": 1,
  "title": "Checkout Retries & Idempotency Alignment",
  "agentName": "Claude",
  "agentStatus": "waiting",
  "agentMessage": "Round 1 has 3 frontier questions. Click options to preview what changes, then Submit or Clarify.",
  "issueBaseUrl": "https://github.com/org/repo/issues/",
  "glossaryFile": "GLOSSARY.md",
  "customCss": "@keyframes pulseFlow { 0%,100% { opacity: 1; } 50% { opacity: 0.45; } }",
  "scopeItems": [
    { "num": 42, "title": "Retry payment webhook", "status": "open", "questions": ["Q1", "Q2"] },
    { "ref": "RFC-7", "url": "https://example.com/rfc-7", "title": "Ledger lock", "status": "clear" }
  ],
  "glossary": [
    {
      "term": "Payment Attempt",
      "definition": "A single call to the payment gateway tied to one idempotency key.",
      "avoid": "Charge, retry",
      "state": "pending"
    }
  ],
  "questions": [ ... ]
}
```

Field notes:
- `version` (number): increment on every write. The browser watches SSE versions and updates changed cards in place. Unsent comments and option choices stay in the current tab.
- `lastSubmittedSeq` tracks the newest browser event. `lastProcessedSeq` tracks the highest contiguous sequence applied by the agent. Resume waiting after `lastProcessedSeq` even when it trails the latest waiter result.
- `agentStatus` is `"processing"` while events are pending, `"waiting"` while more answers are needed, and `"awaiting-confirmation"` when every card is settled. Only explicit chat confirmation finishes the interview.
- `scopeItems` (alias `issuesCovered`): optional array for the collapsible top reference drawer. Hide drawer automatically when both `scopeItems` and `glossary` are empty.
- `glossary[].state`: `"existing"` | `"pending"` | `"resolved"`.
- `customCss`: optional CSS string injected into `<style id="session-custom-css">` for SVG `@keyframes` animations shared across questions.

## Question object (`questions[]`)

```json
{
  "id": "Q1",
  "round": 1,
  "parentQuestionId": null,
  "category": "Behavior",
  "issues": [42],
  "status": "open",
  "title": "What happens if a user double-clicks Pay?",
  "plain": [
    "Right now, clicking Pay twice fast sends two separate charges.",
    "We need to decide whether the server silently reuses the first charge or blocks the second click with an error."
  ],
  "details": [
    "POST /api/pay currently generates a fresh gateway key on every request.",
    "Network retries from mobile clients look identical to a double-click unless the client sends a checkout-scoped key."
  ],
  "edgeCases": [
    "User changes shipping address after a failed first attempt.",
    "First request times out at the load balancer while still finishing at Stripe."
  ],
  "codeRefs": [
    "src/checkout/pay.ts:44",
    "docs/payments.md"
  ],
  "diagramTitle": "Interactive Preview · Double-Click Behavior",
  "recommendation": "Option A — reuse the same checkout key so double-clicks and retries both return the original receipt cleanly.",
  "recommendedOptionId": "A",
  "questionPrompt": "Should duplicate Pay requests reuse the first charge or reject the second one?",
  "revisionNote": null,
  "options": [
    {
      "id": "A",
      "label": "Reuse the first charge (idempotent key)",
      "recommended": true,
      "detail": "Both clicks get the exact same receipt; only one charge hits the card.",
      "pros": [
        "Eliminates duplicate charges on double-clicks and flaky mobile retries",
        "Clean, deterministic contract with a single source of truth per checkout"
      ],
      "cons": [
        "Requires a 24h idempotency-key table and expiry cleanup",
        "Client must mint a new key when cart items change"
      ],
      "visualCaption": "Click #2 hits the idempotency cache and returns Receipt #101 with zero duplicate charge.",
      "implications": [
        "Safe under flaky Wi-Fi retries",
        "Client must mint a new key when cart items change",
        "Requires 24h key table in Postgres"
      ],
      "visualSvg": "<svg viewBox=\"0 0 760 210\" role=\"img\" aria-label=\"Option A idempotent reuse\">...</svg>"
    },
    {
      "id": "B",
      "label": "Reject the second click with 409 Conflict",
      "recommended": false,
      "detail": "Server locks the cart while paying and tells the second request to wait.",
      "pros": [
        "No idempotency-key table needed"
      ],
      "cons": [
        "Timed-out mobile retries surface false errors even when the card was charged",
        "Requires stale-lock recovery if a worker crashes mid-payment"
      ],
      "visualCaption": "Click #2 gets a red 409 banner; a timed-out mobile retry fails even if the card succeeded.",
      "implications": [
        "No key table needed",
        "Flaky mobile retries see false errors",
        "Needs lock expiry handling if worker crashes"
      ],
      "visualSvg": "<svg viewBox=\"0 0 760 210\" role=\"img\" aria-label=\"Option B conflict rejection\">...</svg>"
    }
  ]
}
```

Option field notes:
- `pros` and `cons` (required arrays of 1-3 short strings per option): rendered directly inside every option card and in the **Compare all** grid so trade-offs are visible at a glance.
- `recommended`: pick the option that yields the best long-term outcome for the end user and the product (UX, correctness, performance, maintainability, code quality), never the cheapest shortcut.

### Question lifecycle statuses
- `"open"`: active frontier question awaiting Submit or Clarify.
- `"clarifying"`: set automatically by `POST /api/clarify`; carries `clarificationRequest: { seq, ts, comment, previewedChoiceId }` and preserves `clarificationHistory`. A clarification clears any earlier answer and resolution on that card. The agent supplies a `revision` with `revisionNote`. The server reopens the card and removes `clarificationRequest`.
- `"submitted"`: set automatically by `POST /api/answer`; carries `userAnswer: { seq, ts, choiceId, choiceLabel, acceptedRecommendation, comment }`.
- `"settled"`: set by the server when the agent publishes `agentResolution` for the current answer.

## Authoring option-reactive animated visuals

Selecting any radio option immediately updates the visual stage **without submitting**. Use one of two patterns:

### Pattern 1 (preferred): Per-option `options[].visualSvg`
Give each option its own complete `<svg viewBox="0 0 760 210" role="img" aria-label="...">` illustrating the concrete outcome of choosing that option.
- Unlocks both live switching as the user clicks A / B / C AND the **Compare all** side-by-side grid toggle automatically.
- Show real consequences, not abstract boxes: draw the actual UI layout, state transition, timeline, or failure mode that occurs under that option.
- Keep animations purposeful and calm (2.5s-6s loops via CSS `@keyframes` in `state.customCss` or SMIL `<animate>`/`<animateTransform>`). Both pause automatically when the user clicks **Pause animations** or has `prefers-reduced-motion: reduce`.
- Dark-canvas palette that matches the UI cleanly:
  - Background `#091425`, panel `#0f2038`, border `#233c5e`
  - Text `#e6eef8`, muted `#9eb5cf`
  - Active/accent `#3b9eff`, good/recommended `#22c55e`, caution `#f59e0b`, danger/conflict `#ef4444`

### Pattern 2: Unified interactive `q.diagramSvg`
When options toggle a layer or highlight one branch inside a single shared diagram, set `q.diagramSvg` and tag elements inside the SVG:
- `data-option="A"` (or space-separated `"A C"`): highlighted at full opacity when that option is selected, dimmed to `0.26` otherwise.
- `data-only-option="B"`: visible only while Option B is selected, hidden otherwise.

Always pair either pattern with per-option `visualCaption` and 2-3 short `implications` strings so each radio click updates both the picture and the plain-English consequences.

## HTTP API & `inbox.jsonl` events

- `POST /api/answer` -> `{ questionId, choiceId, comment? }`
  Appends to `inbox.jsonl`:
  ```json
  {"seq":1,"ts":"...","kind":"answer","questionId":"Q1","questionTitle":"...","choiceId":"A","choiceLabel":"...","acceptedRecommendation":true,"comment":""}
  ```
- `POST /api/clarify` -> `{ questionId, comment, previewedChoiceId? }`
  Requires non-empty `comment`. Never sets `userAnswer`. Appends to `inbox.jsonl`:
  ```json
  {"seq":2,"ts":"...","kind":"clarify","questionId":"Q2","questionTitle":"...","comment":"Option B assumes single tenant, but we support multi-org.","previewedChoiceId":"B"}
  ```

## Atomic updates to `state.json`

Write the initial file with a temporary sibling and rename it before starting the server. Once running, the server owns the file. Use [the per-event command](harness-loop.md#apply-one-event) to post an edit to `/api/process` with `X-Align-Intent: agent`. The server accepts the next sequence only. It checks the question ID, reads the current submission, applies the edit and advances the cursor in the same atomic write. A newer submission on that card supersedes the older event. Its acknowledgment advances the cursor without applying the old resolution or follow-ups.
