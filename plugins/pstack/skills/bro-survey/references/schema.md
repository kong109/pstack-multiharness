# Bro survey JSON schema

`scripts/render.mjs` reads this JSON file and produces one standalone offline HTML file.

## Top-level object

```json
{
  "title": "Checkout & Sync Decisions",
  "context": "Wave 2 is paused on 3 owner calls before we wire the final API and UI.",
  "customCss": "@keyframes flowPulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }",
  "questions": [ ... ]
}
```

- `title` (required string): short title shown in the compact top bar.
- `context` (optional string): 1 to 2 plain sentences shown as a subtle subtitle or expandable note.
- `customCss` (optional string): shared CSS rules or `@keyframes` for animated SVGs across questions.
- `questions` (required non-empty array): one object per blocking question.

## Question object

```json
{
  "id": "Q1",
  "shortTitle": "Double-click pay",
  "title": "What happens if someone clicks Pay twice fast?",
  "bro": [
    "Right now, tapping Pay twice quickly can charge the card twice.",
    "We need to decide whether to reuse the first charge silently, block the second click, or disable the button only in the browser."
  ],
  "details": [
    "src/checkout/pay.ts currently creates a new gateway key per POST.",
    "Mobile retries on flaky Wi-Fi look identical to a fast double-click."
  ],
  "visualSvg": "<svg viewBox=\"0 0 560 190\" role=\"img\" aria-label=\"Double click flow\">...</svg>",
  "visualCaption": "Comparing how two rapid clicks hit the checkout server.",
  "options": [
    {
      "id": "A",
      "label": "Reuse the first charge",
      "recommended": true,
      "summary": "Tag each checkout with one key so repeat clicks return the same receipt.",
      "pros": [
        "Stops double charges on clicks and flaky mobile retries",
        "Zero error popups for impatient taps"
      ],
      "cons": [
        "Needs a 24h key table with cleanup",
        "Must refresh key if cart changes"
      ],
      "visualSvg": "<svg viewBox=\"0 0 560 190\" role=\"img\" aria-label=\"Option A idempotent key\">...</svg>",
      "visualCaption": "Click #2 hits the cache and returns Receipt #101 with one charge."
    },
    {
      "id": "B",
      "label": "Reject second click (409)",
      "recommended": false,
      "summary": "Lock the cart while paying and return a busy error to the second tap.",
      "pros": [
        "Simple lock with no key table"
      ],
      "cons": [
        "Flaky retries show a false error even when paid",
        "Stale locks need timeout recovery"
      ]
    },
    {
      "id": "C",
      "label": "Disable button in UI only",
      "recommended": false,
      "summary": "Grey out the Pay button after tap one and keep the backend unchanged.",
      "pros": [
        "Fastest change, frontend only"
      ],
      "cons": [
        "Does not stop network retries or multi-tab clicks",
        "Still risks double charges in production"
      ]
    }
  ]
}
```

### Field rules (enforced by `scripts/render.mjs`)

- `id` (required unique string): e.g. `"Q1"`, `"Q2"`.
- `shortTitle` (required string): 2 to 4 words for the compact top navigation pill.
- `title` (required string): plain question headline.
- `bro` (required string or non-empty array of strings): 1 to 3 short ELI12/ELI15 sentences.
- `details` (optional array of strings): technical notes, file paths, or edge cases hidden inside a compact `<details>` toggle.
- `visualSvg` (optional string): inline `<svg>` markup. Keep `viewBox="0 0 560 190"` (or similar ~3:1 compact landscape ratio) so it fits cleanly beside the explanation without pushing options off screen. Use `currentColor` or CSS custom properties (`var(--ink)`, `var(--accent)`, `var(--ok)`, `var(--warn)`, `var(--bad)`, `var(--surface-2)`, `var(--line)`) so the graphic looks crisp in both light and dark themes. Animate with CSS `transform` / `opacity` / `stroke-dashoffset` keyframes.
- `visualImage` (optional string): local file path (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.svg`, automatically inlined as a `data:` URI by `render.mjs`), `data:` URI, or `https://` URL.
- `visualAlt` (optional string): alt text for `visualImage`.
- `visualCaption` (optional string): concise 1-line caption under the visual.
- `options` (required array, **length >= 3**):
  - `id` (required unique string within the question): e.g. `"A"`, `"B"`, `"C"`, `"D"`.
  - `label` (required string): short option title.
  - `summary` (required string): 1 short plain sentence describing what this option does.
  - `recommended` (boolean): at least one option per question must set `recommended: true`.
  - `pros` (required non-empty array of 1 to 3 concise strings).
  - `cons` (required non-empty array of 1 to 3 concise strings).
  - `visualSvg`, `visualImage`, `visualAlt`, `visualCaption` (optional): option-specific visual that replaces the question's visual when that option is selected (and previews the recommended option before the user clicks).

Do not add a "None of the above" entry in `options[]`. The template automatically renders a dedicated **"None of the above"** choice (`id: "NONE"`) on every question and links it directly to that question's comments box.

## Copied output format

Clicking **Copy all results** on the last question copies plain Markdown ready to paste back into chat:

```markdown
# Bro Survey Answers: Checkout & Sync Decisions

- **Q1 (Double-click pay):** Option A - Reuse the first charge (recommended)
  - Comment: Also expire keys after 12 hours instead of 24.
- **Q2 (Cache limit):** None of the above (see comment)
  - Comment: Make the limit configurable per workspace instead.
```
