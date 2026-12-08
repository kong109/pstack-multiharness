# Session start and briefs (`lib/session.mjs`, `lib/brief.mjs`)

Parity reference for unit 42, derived from Workrex at tag `v0.1.284-rex.2`: `src/workflow/setup.rs`, `src/workflow/open.rs`, `src/remote/lifecycle.rs`, `src/prompt.rs`, `src/workflow/prompt_loader.rs`, `src/command/args.rs`, `src/command/add.rs`, `src/command/open.rs`, `src/template.rs`, `src/config.rs`, `src/multiplexer/util.rs`, `src/multiplexer/agent.rs`, `src/multiplexer/mod.rs`, `src/multiplexer/types.rs`, and `src/shell.rs`.

## Flags

`lib/brief.mjs` exports `briefFlags`, the shared flag-table entries for giving a brief in `add` and `open` (from `PromptArgs` in `src/command/args.rs:3-28`). `lib/session.mjs` defines no CLI flags of its own; callers pass resolved flag values as options to `startSession`. `send` defines its own input flags.

| Long name | Short name | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| `--prompt` | `-p` | `<PROMPT>` | unset | Inline brief text. Conflicts with `-P` and `-e`. Frontmatter is never parsed from inline text. | carry |
| `--prompt-file` | `-P` | `<PROMPT_FILE>` | unset | Path to a file containing the brief. Conflicts with `-p` and `-e`. YAML frontmatter is parsed when present. | carry |
| `--prompt-editor` | `-e` | none | `false` | Opens `$VISUAL` or `$EDITOR` (fallback `vi`, or `notepad` on Windows) on a `.md` temporary file to author the brief. Conflicts with `-p` and `-P`. YAML frontmatter is parsed when present. Empty trimmed content is an error. | carry |
| `--prompt-file-only` | none | none | `false` | Places the brief file under `.lane/` in the lane's working directory and passes no prompt to any agent pane. No agent pane is required. Combines with `config.layout.promptFileOnly`. | carry |

## Exit codes

Libraries never print, exit, or write an exit code. Every refusal throws `LaneError` from `errors.mjs`. `cli.mjs` prints the message to standard error and maps `kind` to its exit code (`error` -> `1`, `timeout` -> `124`).

| Code | Condition | Verdict |
|---|---|---|
| `LaneError("error", ...)` (maps to 1) | `loadBrief` receives more than one of `text`, `file`, and `editor`. | carry |
| `LaneError("error", ...)` (maps to 1) | `loadBrief` fails to read `file` (`Failed to read prompt file: <path>`) or fails to launch or read the editor (`Failed to open editor or read content`). | carry |
| `LaneError("error", ...)` (maps to 1) | `loadBrief` receives empty or whitespace-only content from the editor (`Aborting: prompt is empty`, `src/workflow/prompt_loader.rs:27`). | carry |
| `LaneError("error", ...)` (maps to 1) | `loadBrief` or `parseBriefDocument` finds malformed or non-mapping YAML frontmatter (`Failed to parse YAML frontmatter`). | carry |
| `LaneError("error", ...)` (maps to 1) | `foreachFromFrontmatter` receives an empty `foreach` mapping, a variable with zero values, or variables with mismatched lengths (`src/prompt.rs:104-132`). | carry |
| `LaneError("error", ...)` (maps to 1) | `renderBrief` encounters invalid template syntax, an unknown filter, or an undefined variable (`Template uses undefined variables: ...`, `src/template.rs:36-73`). | carry |
| `LaneError("error", ...)` (maps to 1) | `startSession` detects `layout.fromWindowsKey` in window mode (`'windows' configuration requires 'mode: session'. Add 'mode: session' to your config.`, `src/workflow/open.rs:92-95`). | carry |
| `LaneError("error", ...)` (maps to 1) | `startSession` finds an invalid `windows` or `panes` layout: empty `windows`, empty pane `name`, `split`/`size`/`percentage` on pane 0, missing `split` on pane `i > 0`, both `size` and `percentage`, `percentage` outside `1..100`, `target >= i`, or more than one `zoom: true` pane (`src/config.rs:2709-2794`). | carry |
| `LaneError("error", ...)` (maps to 1) | `startSession` receives a brief without `promptFileOnly` when `runCommands` is `false` (`Prompt provided (-p/-P/-e) but pane commands are disabled (--no-pane-cmds). The prompt would be ignored.`, `src/workflow/setup.rs:623-628`). | carry |
| `LaneError("error", ...)` (maps to 1) | `startSession` receives a brief without `promptFileOnly` when no pane runs an agent (`Prompt provided but no agent is configured to consume it...` when `launch` is `null`, or `Prompt provided, but no pane is configured to run the agent '<name>'...` when `launch` is set, `src/workflow/setup.rs:645-672`). | carry |
| `LaneError("timeout", ...)` (maps to 124) | `startSession` needs deferred prompt delivery (`launch.prompt === null`), and `driver.status(session)` still returns `null` past the readiness deadline. | carry |

## Output

Both modules are libraries and write nothing to standard output or standard error.

- `briefFlags` (`lib/brief.mjs`): frozen `Command["flags"]` array containing `--prompt` (`-p`), `--prompt-file` (`-P`), `--prompt-editor` (`-e`), and `--prompt-file-only`.
- `loadBrief({ text, file, editor, env?, openEditor? })` (`lib/brief.mjs`): returns `Promise<{ body: string, frontmatter: Record<string, unknown> | null } | null>`. Returns `null` when none of `text`, `file`, or `editor` is provided.
- `parseBriefDocument(content)` (`lib/brief.mjs`): parses optional YAML frontmatter delimited by `---` and closing `---` or `...` and returns `{ body: string, frontmatter: Record<string, unknown> | null }`.
- `foreachFromFrontmatter(foreachMap)` (`lib/brief.mjs`): validates equal-length string arrays and zips them into `Array<Record<string, string>>`.
- `renderBrief(body, vars)` (`lib/brief.mjs`): renders MiniJinja-compatible template syntax against `vars` and returns the rendered string.
- `placeBrief(io, { workingDir, text, now })` (`lib/session.mjs`): writes the brief file under `<workingDir>/.lane/` through `io.put`, appends `.lane/` to the repository's `info/exclude` once, and returns one fixed sentence naming the relative path: `Read and follow the instructions in .lane/brief-<timestamp>-<rand>.md.`
- `startSession(driver, io, opts)` (`lib/session.mjs`): builds `OpenOpts`, calls `driver.open(host, openOpts)`, sends the brief sentence via `driver.send` when the primary agent pane has `prompt === null`, and returns `Promise<{ session: string, launch: Lane["launch"] }>`.
- `formatAgentLaunchLine(agentLaunch, promptSentence)` (`lib/session.mjs`): pure helper that formats a POSIX shell launch string from an `AgentLaunch` and optional prompt sentence.
- `deliverToAgent(driver, session, text, agentLaunch)` (`lib/session.mjs`): delivers text to a running agent pane according to `agentLaunch.input` and `agentLaunch.bangDelay`.

## Effects

### On disk

- `placeBrief(io, { workingDir, text, now })`:
  - Writes `text` to a uniquely named file `<workingDir>/.lane/brief-<timestamp>-<rand>.md` through `io.put` using a local temporary file that is unlinked in `finally`. Later briefs never overwrite earlier files.
  - Runs `git rev-parse --git-common-dir` through `io.exec` with `cwd: workingDir` (the only git call in unit 42). When that succeeds, reads `<commonDir>/info/exclude` through `io.read`. If no trimmed line equals `.lane/`, appends `# lane brief files\n.lane/\n` through `io.put`.
- `loadBrief({ editor: true })`: creates a temporary `.md` file, opens the editor on it, reads it back, and removes the temporary file in `finally`.

### In the multiplexer

- `startSession(driver, io, opts)`:
  - Calls `driver.open(host, openOpts)` once with `name`, `cwd`, optional `env`, `windows`, `mode`, optional `after`, optional `group`, and `focus`.
  - When a brief is active (`brief !== null && !layout.promptFileOnly`) and the primary agent pane has `prompt === null`, polls `driver.status(session)` until it returns a non-null `AgentObservation`, then calls `driver.send(session, sentence, { submit, paste })` (splitting a leading `!` with a 50 ms delay when `bangDelay` is true and `input` is `"type"`).
  - Never calls `driver.focus`, `driver.split`, or `driver.close`. Focus is controlled strictly through `OpenOpts.focus`.

## Inputs

### Environment variables

| Variable | Reader | Effect | Verdict |
|---|---|---|---|
| `VISUAL` | `loadBrief({ editor: true })` | Preferred editor command line (from `opts.env` when passed, else `process.env`), split with POSIX shell word rules. | carry |
| `EDITOR` | `loadBrief({ editor: true })` | Fallback editor command line when `VISUAL` is unset or blank. Falls back to `vi` on POSIX or `notepad` on Windows. | carry |
| `SHELL` | Driver (`setup_panes` in Workrex) | Read by drivers when launching interactive shell panes for `Pane.run`, not by `session.mjs`. | carry (in drivers) |

### Config keys

Neither `session.mjs` nor `brief.mjs` reads config files or global state. Callers pass `SessionLayout` and `Config["agents"]` directly as arguments.

| Key (field on `SessionLayout` / `opts`) | Effect in `session.mjs` | Verdict |
|---|---|---|
| `layout.windows` | Normalized window list (`panes` becomes one unnamed window; `windows` becomes one or more named or unnamed windows). | carry |
| `layout.fromWindowsKey` | When `true`, requires resolved `mode === "session"` and validates with `validateWindowsConfig`. | carry |
| `layout.mode` | `"window"` or `"session"`, already resolved by the caller (`--mode` > `Lane.mode` > config default). Forced to `"window"` when `sessionGrouping === "source_tab"`. | carry |
| `layout.windowPlacement` | Maps `"after_current"` to `OpenOpts.after = "current"` and `"rightmost"` to `OpenOpts.after = "last"` in window mode; omitted in session mode. | carry |
| `layout.sessionGrouping` | When `"source_tab"`, forces `mode: "window"` and sets `OpenOpts.group = { project }`. Callers clear `sessionGrouping` to `"none"` when remote, `--mode`, `--parent-session`, or `windows` apply (`config.md` L6). | carry |
| `layout.windowPrefix` | Joined directly before `name` with nothing between via `sessionName(layout.windowPrefix, name)` (`config.md` L1, `prefixed` in `src/multiplexer/util.rs:21-23`). | carry |
| `layout.promptFileOnly` | Places the brief file under `.lane/` without validating an agent pane or delivering the prompt to any agent; `Lane.launch.prompted` stays `false` (`config.md` L8). | carry |
| `opts.agents` | Passed to `resolveAgent` from `agents.mjs` for `<agent:name>` placeholders and literal agent pane commands. | carry |

## Behavior no flag shows

### Brief loading and frontmatter (`src/prompt.rs`, `src/workflow/prompt_loader.rs`)

- **Standard input is never a brief (`config.md` W5).** `loadBrief` has no `stdin` option. `add` reads standard input as `--foreach` rows, and `send` reads its own input.
- **Frontmatter scope (`config.md` S10).** Frontmatter is parsed only for `file` and `editor`, never for inline `text`. A document starts frontmatter only when line 0 trimmed equals `---` and a later line trimmed equals `---` or `...`. Without a closing fence, the whole content stays the body and `frontmatter` is `null`. Empty frontmatter returns `frontmatter: null`.
- **Editor empty check (`config.md` W6).** Editor content is trimmed; an empty result throws `LaneError("error", "Aborting: prompt is empty")`. Non-empty trimmed content is parsed for frontmatter. An empty inline `-p ""` string is valid and returns `{ body: "", frontmatter: null }`.
- **Template rendering (`src/template.rs`, `src/command/add.rs:1146-1160`).** `renderBrief(body, vars)` supports MiniJinja variable interpolation (`{{ var }}`, `{{ map.key }}`, `{{ map[key] }}`), filters (`slugify`, `lower`, `upper`, `trim`, `default`), `{% if %}...{% elif %}...{% else %}...{% endif %}`, `{% for key in expr %}...{% endfor %}` (iterating plain object keys in sorted ASCII order to match Rust `BTreeMap`), `{# comments #}`, `{% raw %}...{% endraw %}`, and whitespace trim markers (`{{-`, `-}}`, `{%-`, `-%}`). Trailing newlines are preserved. Undefined variable references fail with `Template uses undefined variables: ...`.

### Agent-pane selection and resolution (`config.md` S1, S8, S9, W7)

- **Window-level agent injection (`resolve_pane_configuration`, `src/workflow/setup.rs:477-529`).** When `launch` is non-null, `startSession` inspects each window's `PaneSpec[]`. If any pane already runs an agent (`<agent>`, `<agent> ...`, `<agent:name>`, `<agent:name> ...`, a known agent CLI via `isKnownAgent`, or a command whose executable stem matches `launch`'s executable or `launch.kind`), the panes stay as configured. Otherwise `<agent>` is injected into the first focused pane with no command, else the first pane with no command, else a single new focused pane when the pane list is empty. When every pane has an explicit non-agent command, nothing is overwritten.
- **Empty window fallback.** If a window has zero panes after agent injection (for example `launch` is `null` and `panes` is `[]`), `startSession` emits one empty shell pane `{}` so `OpenOpts` always satisfies the driver contract of at least one pane per window.
- **Pane command resolution (`resolve_pane_command_with_config`, `src/multiplexer/util.rs:239-344`).**
  - With `runCommands: false` (`-C`), no pane gets `run`, `argv`, or `agent: true`, and `Lane.launch` is `null`.
  - `<agent>` uses the lane's pre-resolved `launch` and sets `agent: true`. If `launch` is `null`, the pane opens as a plain shell.
  - `<agent> <extra args>` appends the extra shell-split arguments to `launch` and sets `agent: true`.
  - `<agent:name>` and `<agent:name> <extra args>` resolve `name` through `resolveAgent(agents, name, agentOpts)` (merging extra args before resume/fork flags when present) and set `agent: true`.
  - A command matching `launch`'s executable stem or `launch.kind` resolves with `launch.kind` and `launch.env` plus `agentOpts`, keeps the pane's own arguments, and sets `agent: true`.
  - Any other command whose executable matches `isKnownAgent` resolves through `resolveAgent(agents, rawCommand, agentOpts)` and sets `agent: true`.
  - All other commands are non-agent pane commands.
- **Prompt consumption check (`validate_prompt_consumption`, `src/workflow/setup.rs:617-675`).** Runs across all windows' resolved panes whenever `brief !== null && !layout.promptFileOnly`, before placing any file or opening any session.

### Pane command form by host OS (`config.md` S3, W2)

- **macOS and Linux (`io.os !== "windows"`).**
  - Each agent pane gets `Pane.run` formatted by `formatAgentLaunchLine(agentLaunch, promptSentence)`: `env KEY=VAL ...` (keys sorted, values quoted with `shellQuote`), then `argv` quoted with `shellQuote`, then `prompt` tokens with `{prompt}` replaced by `promptSentence` and quoted with `shellQuote` (when both `promptSentence` and `agentLaunch.prompt` are non-null). Neither `argv` nor `env` is set on the pane.
  - Each non-agent command pane gets `Pane.run = rawCommand`.
  - Plain shell panes have neither `run` nor `argv`.
- **Windows (`io.os === "windows"`).**
  - No shell text is built (`Pane.run` is never set).
  - Each agent pane gets `Pane.argv = [...agentLaunch.argv, ...expandedPromptArgs]` and, when `agentLaunch.env` is non-empty, `Pane.env = { ...agentLaunch.env }`.
  - Each non-agent command pane gets `Pane.argv = io.shellArgv(rawCommand)`.
  - Plain shell panes have neither `run` nor `argv`.

### Focus, deferred prompt delivery, and launch record (`status.md` A4, A5, A14; `config.md` L7)

- **Focus (`config.md` L7).** `Pane.focus` and `Pane.zoom` (`zoom: true` sets `focus: true`) pass through to `OpenOpts`. The driver focuses the last pane with `focus` or `zoom`, else the first pane. `OpenOpts.focus` is `opts.focus`; when `false` (`-b/--background`), neither window nor session takes focus.
- **Deferred prompt delivery (`status.md` A5, A14).** When `brief !== null && !layout.promptFileOnly` and the first `agent: true` pane has `prompt === null`, `startSession` waits for `driver.status(session)` to stop returning `null` (meaning the agent process is running in the pane), then sends the brief sentence with `driver.send` using `paste: agentLaunch.input === "paste"` and, when `input === "type"` and `bangDelay` is true and the text starts with `!`, sends `!` alone (`submit: false`), waits 50 ms, then sends the rest (`submit: true`).
- **Launch record (`status.md` A4).** `startSession` captures `at = now().toISOString()` on the controller's clock just before `driver.open`. It returns `launch: { at, prompted }` when there is at least one `agent: true` pane and `primaryAgentLaunch.kind !== null && driver.reportsState(primaryAgentLaunch.kind)`, where `prompted` is `brief !== null && !layout.promptFileOnly`. Otherwise it returns `launch: null`.

### Expected differences from Workrex

1. **Brief file placement and delivery (`docs/lanes/plan.md`, "Deliberate differences from Workrex"; `config.md` W11).** Workrex writes `.workrex/PROMPT-<branch>.md` (or a temp file in `open`) and injects shell substitution (`-- "$(cat PROMPT.md)"`) into the command line (`src/multiplexer/agent.rs`, `src/workflow/setup.rs:531-589`). `placeBrief` always writes a uniquely named `.lane/brief-<timestamp>-<rand>.md` inside `workingDir`, excludes `.lane/` via `git rev-parse --git-common-dir` -> `info/exclude`, and returns one fixed sentence naming that file. Brief text never travels as a raw command-line argument so native Windows hosts work identically.
2. **Windows pane form (`docs/lanes/plan.md`, "Deliberate differences from Workrex"; `config.md` W2).** Workrex has no Windows build and always types commands into a POSIX shell. On a Windows host (`io.os === "windows"`), `session.mjs` populates `Pane.argv` (and `Pane.env` for agents, `io.shellArgv` for config panes) instead of `Pane.run`.
3. **Single `startSession` for local and remote lanes.** Workrex splits local (`workflow/setup.rs`, `workflow/open.rs`) and remote (`remote/lifecycle.rs`, `remote/node/`) session startup. `lane` handles both through one `startSession(driver, io, opts)` over `LaneDriver` and `Io`.
4. **Source-tab grouping label resolution (`config.md` L6).** Workrex computes `grouped_session_label` in `add.rs` / `open.rs` by querying the Rex backend directly. In `lane`, `startSession` passes `OpenOpts.group = { project }` (using `opts.project`, falling back to the basename of `worktree`) and lets the driver resolve the tab label and collision suffix.
5. **No leading space or non-POSIX wrapping in `session.mjs`.** Workrex prepends a space before prompt-injected commands and wraps non-POSIX shells with `sh -c '...'` inside `resolve_pane_command_with_config`. In `lane`, drivers own shell readiness and non-POSIX shell wrapping (`docs/lanes/plan.md`, pane rule).
6. **Dropped Workrex features.** Container and Lima sandboxing (`pre_boot_lima_vm`, `sandbox` wrapping, `-S/--sandbox`) and Workrex hook-based status wrappers (`command_with_status_target`, `needs_auto_status`, `status_format`, `WORKREX_STATUS_*`) are not rebuilt (`drop`).

### Workrex code mapping

Every item listed under "Workrex code" in issue #67:

| Workrex item (`src/`) | `lane` home or equivalent | Verdict |
|---|---|---|
| `command/args.rs::PromptArgs` | `briefFlags` in `brief.mjs` | carry |
| `command/args.rs::MultiArgs` | Owned by `commands/add.mjs` (unit 16); not shared with `open` | carry (unit 16) |
| `command/args.rs::PlacementArgs` | Owned by `commands/add.mjs` (unit 16) and `resolvePlacement` in `config.mjs` (unit 7) | carry (units 7, 16) |
| `command/args.rs::RescueArgs` | Owned by `commands/add.mjs` (unit 16) | carry (unit 16) |
| `command/args.rs::SetupFlags` | Owned by `commands/add.mjs` (unit 16); `-C` maps to `runCommands` and `-b` to `focus` in `startSession`; `-S/--sandbox` is dropped (sandbox not rebuilt) | carry (except `-S`: drop) |
| `prompt.rs::Prompt` | `{ text, file, editor }` input to `loadBrief` in `brief.mjs` | carry |
| `prompt.rs::PromptDocument` | `{ body, frontmatter }` return value of `loadBrief` and `parseBriefDocument` in `brief.mjs` | carry |
| `prompt.rs::PromptMetadata` | `frontmatter` object returned by `loadBrief` and `parseBriefDocument` in `brief.mjs` | carry |
| `prompt.rs::foreach_from_frontmatter` | `foreachFromFrontmatter` in `brief.mjs` | carry |
| `prompt.rs::parse_prompt_document` | `parseBriefDocument` in `brief.mjs` | carry |
| `remote/lifecycle.rs::CreateRequest` | `opts` object of `startSession` in `session.mjs` (combined with `git.mjs`, `files.mjs`, `hooks.mjs`) | carry |
| `remote/lifecycle.rs::create` | `startSession` in `session.mjs` (session startup); worktree and file provisioning live in `git.mjs`, `files.mjs`, `hooks.mjs`, and `commands/add.mjs` | carry |
| `remote/lifecycle.rs::open` | `startSession` in `session.mjs` (reopen); lookup and focus live in `commands/open.mjs` (unit 18) | carry |
| `workflow/open.rs::open` | Layout validation, `promptFileOnly`, and session opening in `startSession` (`session.mjs`); worktree lookup, `--new`, and `Lane` updates live in `commands/open.mjs` (unit 18) | carry |
| `workflow/prompt_loader.rs::PromptLoadArgs` | `{ text, file, editor }` options of `loadBrief` in `brief.mjs` | carry |
| `workflow/prompt_loader.rs::load_prompt` | `loadBrief` in `brief.mjs` | carry |
| `workflow/prompt_loader.rs::parse_prompt_with_frontmatter` | Built into `loadBrief` and exported via `parseBriefDocument` in `brief.mjs` | carry |
| `workflow/setup.rs::apply_file_operations` | `syncFiles` in `files.mjs` (unit 41) | carry (unit 41) |
| `workflow/setup.rs::provision_environment` | `syncFiles` (`files.mjs`) and `runHooks` (`hooks.mjs`) (unit 41) | carry (unit 41) |
| `workflow/setup.rs::resolve_window_placement_target` | `layout.windowPlacement` mapped to `OpenOpts.after` (`"current"` / `"last"`) in `startSession`; drivers resolve the target window | carry |
| `workflow/setup.rs::setup_environment` | `startSession` in `session.mjs` (Lima and container sandbox pre-boot dropped) | carry |
| `workflow/setup.rs::write_prompt_file` | `placeBrief` in `session.mjs` (writes `.lane/brief-<timestamp>-<rand>.md` in `workingDir` and updates `info/exclude`) | carry |
