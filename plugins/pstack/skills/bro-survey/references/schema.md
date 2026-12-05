# Bro survey JSON schema

`scripts/render.mjs` validates this JSON file and stamps one standalone offline HTML file showing a side-by-side **Today** vs. **With selected option** visual comparison on every question.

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
- `context` (optional string): 1 to 2 plain sentences shown under the title.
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
    "Pick how the app should handle a second tap so nobody gets double-billed."
  ],
  "details": [
    "src/checkout/pay.ts currently creates a new gateway key per POST.",
    "Mobile retries on flaky Wi-Fi look identical to a fast double-click."
  ],
  "todayVisualSvg": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 460 155\" role=\"img\" aria-label=\"Today: two clicks send two charges\">...</svg>",
  "todayCaption": "Today: Click #1 and Click #2 both reach Stripe and create two separate charges.",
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
      "visualSvg": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 460 155\" role=\"img\" aria-label=\"Option A: click 2 reuses receipt 101\">...</svg>",
      "visualCaption": "With Option A: Click #2 hits the key cache and returns Receipt #101 with one charge."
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
      ],
      "visualSvg": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 460 155\" role=\"img\" aria-label=\"Option B: click 2 rejected with 409\">...</svg>",
      "visualCaption": "With Option B: Click #2 gets blocked by the cart lock and shows a red 409 banner."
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
      ],
      "visualSvg": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 460 155\" role=\"img\" aria-label=\"Option C: button greyed out but retries still double charge\">...</svg>",
      "visualCaption": "With Option C: the button grays out on tap #1, but a mobile network retry still sends charge #2."
    }
  ]
}
```

### Field rules (enforced by `scripts/render.mjs`)

- `id` (required unique string): for example `"Q1"`, `"Q2"`.
- `shortTitle` (required string): 2 to 4 words for the compact top navigation pill.
- `title` (required string): plain question headline.
- `bro` (required string or non-empty array of strings): 1 to 3 short ELI12/ELI15 sentences.
- `details` (optional array of strings): technical notes, file paths, or edge cases hidden inside a compact `<details>` toggle.
- **Today visual (required on every question):** provide at least one of `todayVisualSvg` (inline `<svg>`) or `todayVisualImage` (local image path automatically inlined as a `data:` URI by `render.mjs`, `data:` URI, or `https://` URL). `visualSvg` and `visualImage` are accepted as aliases. Optional `todayCaption` and `todayAlt`.
- **Option visuals (required on every option):** provide at least one of `visualSvg` (inline `<svg>`) or `visualImage` (local image path, `data:` URI, or `https://` URL) on every option in `options[]`. Clicking an option updates the right-hand comparison pane live (before clicking, the page previews the recommended option beside **Today**). `afterVisualSvg`, `afterVisualImage`, `afterCaption`, and `afterAlt` are accepted as aliases.
- **Visual design tips:** Keep `viewBox="0 0 460 155"` (compact ~3:1 landscape) so **Today** and **With Option X** sit side-by-side above the option cards with no vertical scrolling. Use CSS custom properties (`var(--ink)`, `var(--accent)`, `var(--ok)`, `var(--warn)`, `var(--bad)`, `var(--surface-2)`, `var(--line)`) so graphics work in both light and dark themes, and animate with `transform`, `opacity`, or `stroke-dashoffset` keyframes.
- `options` (required array, **length >= 3**):
  - `id` (required unique string within the question): for example `"A"`, `"B"`, `"C"`, `"D"`.
  - `label` (required string): short option title.
  - `summary` (required string): 1 short plain sentence describing what this option does.
  - `recommended` (boolean): at least one option per question must set `recommended: true`.
  - `pros` (required non-empty array of 1 to 3 concise strings).
  - `cons` (required non-empty array of 1 to 3 concise strings).

Do not add a "None of the above" entry in `options[]`. The template automatically renders a dedicated **"None of the above"** choice (`id: "NONE"`) on every question, updates the right-hand comparison pane to show the user's custom direction, and focuses the comments box.

## Copied output format

Clicking **Copy all results** on the last question copies plain Markdown ready to paste back into chat:

```markdown
# Bro Survey Answers: Checkout & Sync Decisions

- **Q1 (Double-click pay):** Option A - Reuse the first charge (recommended)
  - Comment: Also expire keys after 12 hours instead of 24.
- **Q2 (Cache limit):** None of the above (see comment)
  - Comment: Make the limit configurable per workspace instead.
```
