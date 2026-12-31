---
name: pstack-effort
description: Open the local pstack effort map to edit role assignments, save user or project presets, delete user presets, and apply a user default or project map directly. Also accepts older /pstack-effort apply messages.
---

# pstack-effort

Run **Show** unless the message starts with `/pstack-effort apply`, which uses the offline **Apply** flow below.

## Show

1. Run `node <absolute skill path>/scripts/serve.mjs --project-root <absolute project root>` as a background process. Use the current repository root or the project the user named. Outside a project, omit `--project-root`. The editor binds only to 127.0.0.1 and prints its URL. Keep it running for the user. Reuse the same running editor for this project during the session.
2. Open that local URL in the user's browser and give them the link. The editor needs the local process for direct writes. Publishing the HTML alone drops that connection.
3. Identify the scope. The project sheet at `<project root>/.pstack/models.md` takes precedence. Without it the editor displays the shared user mapping at `~/.agents/pstack/models.md`, falling back to a configured harness sheet and then the plugin's role defaults. Missing role entries appear with their catalog defaults. The ⓘ button explains each role, its output, and how to choose model strength and effort.
4. Explain **Save & manage** and **Apply map** briefly. All file changes happen through the user's choices in the page. The live workflow needs no message pasted back.

### Presets and scope

- **Save & manage** snapshots the current rows and default effort into `~/.agents/pstack/presets/` or the project's `.pstack/presets/`. Select **Overwrite** beside an existing preset or enter its name in the same scope. Confirm the scoped name to replace that snapshot. The editor refuses a replacement if the file changed since the page loaded. The dialog also lets the user delete a user preset after confirming. Deleting a snapshot leaves applied mappings intact.
- **Apply map** previews the destination, files, and changed rows. **Set user default** writes the shared user map and syncs the configured harness sheets. **Set project map** writes the project's `.pstack/models.md` only. Each saves a full mapping, including both reviewers, so runtimes with different skill defaults receive the same choices. The editor rechecks the preview and saves a `.bak` of each sheet it replaces. Other sheet settings, including session hooks, remain local to each file.
- **Offline fallback.** If loopback is unavailable, render a standalone page with `node <absolute skill path>/scripts/render.mjs --sheet <sheet> --out <scratchpad>/pstack-effort/index.html --scope <scope> --project-root <root>`. Use **Review** and **Copy message** only for this fallback. It targets the one rendered sheet. Preserve the original message for **Apply**.

### Editing the map

- **Coordinators.** Select one model and effort for newly delegated leads. Older maps start with their strongest judgment choice. Saving a full map makes the rows independent.
- **Reduce runners.** Each slot produces one independent candidate for `/reduce`. A single slot runs twice. Sheets and presets without this row start from their own Arena runners. Saving a full map gives Reduce its own row. The Arena cross-judge pool supplies the independent judge.

Each row shows a slot’s provider, model, harness, and effort. On narrow screens, tap a role to expand its slots. A slot is written as `model`, then `->harness` when the slot names one, then `@effort` with no space, as in `gpt-6.1-sol->codex@xhigh`.

- **Presets.** A select at the top lists the presets as `user/NAME` and `project/NAME`. Choosing one fills every role the preset names with its entries and keeps the rest of the sheet's roles as they are. Unrecognized roles absent from the page are skipped. The page lists skipped and retained overrides. A preset entry with no effort takes the preset's `default effort` line, written as an explicit `@level` when it differs from the sheet's. A preset whose default is `session` cannot override a sheet default level, so those entries take the sheet's default. The result is an ordinary edit: change slots after it, undo, or reset.

- **Provider.** Each provider has its own harness. Anthropic runs on Claude Code, OpenAI on Codex, xAI on Grok, Google on Antigravity (`agy`), and Meta on Muse. A model with no `->` runs on its provider's own harness, so `gpt-6.1-sol@xhigh` runs on Codex. A slot on any harness other than the session's own runs through [foreign-harness](../poteto-mode/references/foreign-harness.md), as a T3 Code subagent inside T3 Code and in a herdr tab, tuios window, tmux window, or Rex tab elsewhere.
- **DeepSeek Flash.** Choose DeepSeek (OpenCode) for V4.1 Flash 1214. The sheet writes `deepseek-flash`, which OpenCode runs as `deepseek/deepseek-flash`. This [official alias](https://api-docs.deepseek.com/news/news261214/) follows the latest Flash release. Configure the DeepSeek provider in OpenCode on the execution host. Omit `@effort` because this OpenCode route has no effort flag. For explicit reasoning, select OMP and choose `low`, `high`, or `max`, for example `deepseek-flash->omp@high`.
- **Antigravity's pool.** agy serves the Anthropic models in its `harnesses.json` table from its own pool, apart from a Claude subscription. Pick the model with the `agy` harness, written `opus->agy@high`. It takes agy's levels, `low`, `medium`, and `high`. Apply refuses an Anthropic model the table lacks. agy serves Opus 5.5, so `opus->agy` runs 5.5 although the page labels the family Opus 5.6.
- **Harness.** The select offers the provider's own harness, which writes no arrow, and every harness in `harnesses.json` whose `providers` lists that provider, which writes `->harness`. A slot written with an arrow keeps it, even when the arrow names the provider's own harness.
- **Models.** The Anthropic list holds the family names the `Agent` tool accepts, from `providers.json` plus the plugin's `models.json` `available` list. Its labels name the version Claude Code runs for that family. The sheet keeps the family name. The OpenAI list is what Codex itself reports in `~/.codex/models_cache.json`, and `providers.json` is the fallback when that cache is missing. Each list ends with the provider's harness name, such as `muse`, which stands for the provider's `default` model and is labelled with that model's slug. A slot written that way stays that way until the user picks another model.
- **Efforts.** On the provider's own harness the pills come from the selected model's own levels, so a model that offers `ultra` shows it and a model that does not, hides it. On another harness they come from that harness's `efforts` in `harnesses.json`. A harness whose `effort` is null shows none, and one whose `efforts` is null falls back to the model's levels. Selecting a pill clears the others in that slot, and clicking the selected pill clears it. A selected pill is written right after the model, as in `opus@xhigh`. No selected pill means the slot runs at the sheet's `default effort` line, or at the session's effort when that line is missing or `session`, and the slot's note says which. When the slot's harness does not list the default's level, such as `max` on agy or Grok, the default is left off and the harness runs at its own default. A loaded preset's default effort follows the same rule. Changing the provider or the harness keeps the effort when the new list has it. Antigravity's models offer `low`, `medium`, and `high`, passed to agy as `--effort`, and a model that lists its own levels in `providers.json`, such as `gemini-4-neon` with `xhigh`, offers those instead. An older id that ends in its level, such as `gemini-3.8-flash` with `-high` appended, still runs, but an effort on top of it is refused, because agy rejects that pair.
- **Copy, Paste, and Apply all.** The copy icon saves the slot’s settings and reveals a paste icon on each row. Choose **Apply all** from a slot’s **•••** menu to copy its settings to every slot while keeping panel sizes. **Undo** steps back through up to 50 edits, including preset loads. **Reset** restores the original sheet and clears the undo history.
- **Panels.** Open **•••** to repeat or remove a slot for Arena runners, the Arena cross-judge pool, Interrogate reviewers, or an existing multi-entry row. Both Thermos reviewers share one choice.
- **Aliases.** `inherit-parent` and `auto` hide the provider, harness, and effort controls, since they run on the parent session's model and effort.
- **Unknown entries.** A model outside the catalog appears as a disabled current-entry placeholder, and an effort the model or harness does not list stays with a note. A model no provider claims, such as `ollama:qwen3:8b`, has no harness select and runs on the native harness. Each is written back unchanged. Apply still refuses a sheet with an entry a dispatch would reject, and it names the role.

To add a provider, add an entry to `../poteto-mode/scripts/providers.json`. Then list its id in the `providers` map of each harness in `../poteto-mode/scripts/harnesses.json` that serves it, with the id template that harness gives the provider's models, as in `"openai": "openai-codex/{model}"`. A provider whose own harness is new also needs that harness added.

## Apply

These instructions are for offline messages only. An edited inherited role carries a `# inherited` line in the base block. The script can append that override only if the role is registered and remains absent on disk.

The pasted message carries `sheet:`, `scope:`, a change list, the role lines as the page read them in a fenced `pstack-base` block, and the whole new sheet in a fenced `pstack-sheet` block.

1. Write the pasted message verbatim to `<scratchpad>/pstack-effort/message.txt`.
2. Dry run first and show the user the diff it prints.
   `node <skill>/scripts/apply.mjs --message <message.txt> --dry-run`
   It refuses a sheet whose roles differ from the roles the page rendered, since the page only edits entries. It refuses a role the page changed when the file's line for that role has moved since the page was rendered, and it names the role, so render the page again and redo that edit. It also refuses a sheet with any entry a dispatch would reject: an effort the harness does not accept, a harness that serves no model of that provider, a full `claude-` model ID that the `Agent` tool rejects, the old `harness:model` prefix, or an effort with a space before its `@`. Hand-edit the sheet for structural changes. The diff is complete because apply rewrites only the roles the page changed, in the file on disk. Everything else in the file, including roles and lines edited after the page was rendered, stays as it is.
3. Apply.
   `node <skill>/scripts/apply.mjs --message <message.txt>`
   The script backs up the sheet to `<sheet>.bak`, which the next apply replaces, and writes the changed role lines.
4. Check the result. Run `node <poteto-mode>/scripts/resolve-models.mjs <sheet> "<changed role>"` for each changed role. Each entry returns its model and effort, and an entry that runs on another harness, with or without an arrow, also returns its `harness`.
5. Re-render the offline page at the same path so it shows the applied map.
6. Reply with each changed role (old to new) and the backup path. When the sheet routes any role to another harness and this session is in none of T3 Code, herdr, tuios, tmux, or Rex, say so, because those roles have nowhere to run.

### Offline rules

- Never apply without the dry-run diff first. If the pasted `sheet:` path is not the active sheet, say so and ask before writing.
- The page and the scripts edit only role lines. Prose, headings, the `default effort` and `session hook` lines, and comments in the sheet stay verbatim.
- To save the result as a named preset, use the `pstack:pstack-preset` skill after applying.
