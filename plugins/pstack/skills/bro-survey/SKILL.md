---
name: bro-survey
description: Build a compact, single-question-at-a-time interactive HTML decision survey with plain-English ELI12/ELI15 explanations, side-by-side Before ("Today") vs After ("With selected option") animated visuals or images that update when clicking options, at least three options with a marked recommendation and concise pros and cons, a "None of the above" choice linked to comments, compact top question-header navigation, left and right Prev/Next controls, and a copy-all-results button on the last question. Use for /bro-survey, /survey, or when the user wants a rapid visual web survey to answer blocking questions.
---

# Bro survey

Turn the agent's blocking owner questions into a compact, pleasing, offline HTML web page the user can click through rapidly, one question at a time, then copy all answers back in one click.

Bundled files live beside this file (`<skill>/`):

- `scripts/render.mjs` validates the survey JSON, inlines any local image paths, and stamps a self-contained HTML file.
- `assets/template.html` provides the compact single-question stepper UI with top pill navigation, left and right Prev/Next controls, directional slide transitions, animated SVG and image stage, light and dark themes, keyboard shortcuts, and the final Copy Results button.
- `references/schema.md` defines the exact JSON shape, animated SVG and image conventions, and copied answer format.

Run the script with `node` and the absolute path to this skill directory.

## 1. Gather only real blocking questions

Inspect the current work, active lanes, PRs, and files before writing questions. Only include questions that genuinely block progress and need an owner decision (product trade-offs, irreversible choices, ambiguous requirements, or preference calls). Never invent filler questions and never ask the user for facts you can read from the repo.

## 2. Draft the survey JSON

Read [references/schema.md](references/schema.md) for the exact JSON structure, then write `<scratch>/bro-survey-<slug>.json` (keep scratch files outside the git working tree, such as your session scratch directory or `$TMPDIR/bro-survey-<slug>/survey.json`).

Follow these authoring rules for every question:

- **Bro-digestible framing (`bro`).** Explain the situation at an ELI12/ELI15 level in 2 to 3 short everyday sentences. Cut jargon, internal class names, and implementation trivia from the main text. Put deeper technical context, code references, or edge cases in the optional collapsed `details` list.
- **Compact header label (`shortTitle`).** Write a 2 to 4 word label (for example `"Retry clicks"` or `"Cache limit"`) so every question fits cleanly in the top navigation header bar.
- **Side-by-side "Today" vs. "With this option" visuals (required).** Every question must show both (1) **how things work today** (`todayVisualSvg` or `todayVisualImage` plus `todayCaption`) and (2) **how things would work if each option were implemented** (`options[].visualSvg` or `options[].visualImage` plus `options[].visualCaption`). The renderer enforces both on every question and option. Use compact landscape animated SVGs (`viewBox="0 0 460 155"`, animated via CSS `@keyframes` in `customCss`) or images (screenshots, diagrams, or generated images; local file paths are inlined automatically by `render.mjs`). Keep the **Today** graphic and each option's **After** graphic visually parallel (same layout, clearly showing what changes when the user clicks each option).
- **At least three real options (`options`).** Provide at least three distinct options (more when genuinely useful). The renderer rejects any question with fewer than three options. Never pad with strawmen.
- **Clear recommendation (`recommended: true`).** Mark your recommended option on every question (the renderer enforces at least one) and state briefly why in its summary or pros. Recommend the strongest long-term outcome for the product and user, not the lazy shortcut.
- **Concise pros and cons (`pros`, `cons`).** Give every option 1 to 3 short, punchy pros and 1 to 3 short, punchy cons (one quick phrase each, not paragraphs) so all cards fit on one screen without scrolling.
- **Automatic "None of the above" and comments.** Do not add a manual "None of the above" option to `options[]`. The template automatically renders a compact **"None of the above"** choice pointing to the comments box on every question.

## 3. Render and open the page

Run the bundled renderer:

```sh
node <skill>/scripts/render.mjs --data <scratch>/survey.json --out <scratch>/bro-survey.html
```

Open `<scratch>/bro-survey.html` in the user's browser (`open <path>` on macOS, `xdg-open <path>` on Linux, or `wslview` / `cmd.exe /c start` on Windows/WSL when available). Always include the clickable file path in your reply.

## 4. Hand off concisely

Tell the user in 2 to 3 plain sentences:

- How many blocking questions are on the page and the file path link.
- How to navigate (top question pills or left/right Prev and Next buttons, or arrow keys) and that the last question has a **Copy all results** button to paste back here.

Wait for the user's pasted answers. When they paste the `# Bro Survey Answers:` block back, honor every selected option and every comment (including any `None of the above` responses), briefly confirm what was decided, and resume work.
