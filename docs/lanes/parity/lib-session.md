# Session start and briefs (`lib/session.mjs`, `lib/brief.mjs`)

Parity reference for unit 42, derived from Workrex at tag `v0.1.284-rex.2`: `src/workflow/setup.rs`, `src/workflow/open.rs`, `src/workflow/create.rs`, `src/remote/lifecycle.rs`, `src/prompt.rs`, `src/workflow/prompt_loader.rs`, `src/command/args.rs`, `src/command/add.rs`, `src/command/open.rs`, `src/template.rs`, `src/config.rs`, `src/multiplexer/util.rs`, `src/multiplexer/agent.rs`, `src/multiplexer/mod.rs`, `src/multiplexer/types.rs`, and `src/shell.rs`.

## Flags

`lib/brief.mjs` exports `briefFlags`, the shared flag-table entries for giving a brief in `add` and `open` (from `PromptArgs` in `src/command/args.rs:3-28`). `lib/session.mjs` defines no CLI flags of its own; callers pass resolved flag values as options to `startSession`. `send` defines its own input flags.

| Long name | Short name | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| `--prompt` | `-p` | `<PROMPT>` | unset | Inline brief text. Conflicts with `-P` and `-e`. Frontmatter is never parsed from inline text. | carry |
| `--prompt-file` | `-P` | `<PROMPT_FILE>` | unset | Path to a file containing the brief. Conflicts with `-p` and `-e`. Decoded as strict UTF-8; YAML frontmatter is parsed when present. | carry |
| `--prompt-editor` | `-e` | none | `false` | Probes `$VISUAL`, `$EDITOR`, and platform fallback editors on `PATH` and opens the first available editor on a `.md` temporary file to author the brief. Conflicts with `-p` and `-P`. Decoded as strict UTF-8; YAML frontmatter is parsed when present. Empty trimmed content is an error. | carry |
| `--prompt-file-only` | none | none | `false` | Places the brief file under `.lane/` in the lane's working directory and passes no prompt to any agent pane. No agent pane is required. Combines with `config.layout.promptFileOnly`. | carry |

## Exit codes

Libraries never print, exit, or write an exit code. Every refusal throws `LaneError` from `errors.mjs`. `cli.mjs` prints the message to standard error and maps `kind` to its exit code (`error` -> `1`, `timeout` -> `124`).

| Code | Condition | Verdict |
|---|---|---|
| `LaneError("error", ...)` (maps to 1) | `loadBrief` receives more than one of `text`, `file`, and `editor`. | carry |
| `LaneError("error", ...)` (maps to 1) | `loadBrief` fails to read or UTF-8-decode `file` (`Failed to read prompt file: <path>: ...`), finds no available editor, or fails to launch, wait on, or UTF-8-decode editor output (`Failed to open editor or read content: ...`). | carry |
| `LaneError("error", ...)` (maps to 1) | `loadBrief` receives empty or whitespace-only content from the editor (`Aborting: prompt is empty`, `src/workflow/prompt_loader.rs:27`). | carry |
| `LaneError("error", ...)` (maps to 1) | `loadBrief` or `parseBriefDocument` finds malformed or non-mapping YAML frontmatter (`Failed to parse YAML frontmatter`). | carry |
| `LaneError("error", ...)` (maps to 1) | `foreachFromFrontmatter` receives a non-mapping, an empty `foreach` mapping, a non-list or non-string value, a first variable with zero values, or a variable whose length differs from the first ASCII-sorted variable (`src/prompt.rs:104-132`). | carry |
| `LaneError("error", ...)` (maps to 1) | `renderBrief` encounters invalid template syntax, an unknown tag/filter/test, division or modulo by zero, an undefined top-level variable (`Template uses undefined variables: ...`, `src/template.rs:36-73`), or an undefined property or nested path dereference (`Template uses undefined variable or property` / `cannot access property on undefined or none`). | carry |
| `LaneError("error", ...)` (maps to 1) | `placeBrief` fails to stage its temporary file under `tmpdir()` before calling `io.put` (`Failed to stage temporary file '<path>': ...`). | carry |
| `LaneError("error", ...)` (maps to 1) | `startSession` detects `layout.fromWindowsKey` in window mode (`'windows' configuration requires 'mode: session'. <windowsModeHint>`, default hint `Add 'mode: session' to your config.`, `src/workflow/open.rs:92-95`; `add` passes `Add 'mode: session' to your config or use --session flag.` per `src/workflow/create.rs:161-164`). | carry |
| `LaneError("error", ...)` (maps to 1) | `startSession` finds an invalid `windows` or `panes` layout: empty `windows`, empty pane `name`, `split`/`size`/`percentage` on pane 0, missing `split` on pane `i > 0`, both `size` and `percentage`, `percentage` outside `1..100`, `target >= i`, or more than one `zoom: true` pane (`src/config.rs:2709-2794`). | carry |
| `LaneError("error", ...)` (maps to 1) | `startSession` receives a brief without `promptFileOnly` when `runCommands` is `false` (`Prompt provided (-p/-P/-e) but pane commands are disabled (--no-pane-cmds). The prompt would be ignored.`, `src/workflow/setup.rs:623-628`). | carry |
| `LaneError("error", ...)` (maps to 1) | `startSession` receives a brief without `promptFileOnly` when no pane runs an agent (`Prompt provided but no agent is configured to consume it...` when `launch` is `null`, or `Prompt provided, but no pane is configured to run the agent '<name>'...` when `launch` is set, `src/workflow/setup.rs:645-672`). | carry |
| `LaneError("timeout", ...)` (maps to 124) | `startSession` needs deferred prompt delivery (`launch.prompt === null`), and `driver.status(session)` still returns `null` or resolves at or past the readiness deadline. | carry |

## Output

Both modules are libraries and write nothing to standard output or standard error.

- `briefFlags` (`lib/brief.mjs`): frozen `Command["flags"]` array containing `--prompt` (`-p`), `--prompt-file` (`-P`), `--prompt-editor` (`-e`), and `--prompt-file-only`.
- `loadBrief({ text, file, editor, env?, openEditor? })` (`lib/brief.mjs`): returns `Promise<{ body: string, frontmatter: Record<string, unknown> | null } | null>`. Returns `null` when none of `text`, `file`, or `editor` is provided.
- `parseBriefDocument(content)` (`lib/brief.mjs`): parses optional YAML frontmatter delimited by `---` and closing `---` or `...` (stripping a leading UTF-8 BOM if present, preserving scalars as source text via `parseYaml(yaml, { scalars: "text" })`) and returns `{ body: string, frontmatter: Record<string, unknown> | null }`.
- `foreachFromFrontmatter(foreachMap)` (`lib/brief.mjs`): validates equal-length string arrays and zips them into `Array<Record<string, string>>` with own enumerable properties (safe for keys such as `__proto__`).
- `renderBrief(body, vars)` (`lib/brief.mjs`): renders MiniJinja-compatible template syntax against `vars` and returns the rendered string.
- `placeBrief(io, { workingDir, text, now })` (`lib/session.mjs`): writes the brief file under `<workingDir>/.lane/` through `io.put`, appends `.lane/` to the repository's `info/exclude` once, and returns one fixed sentence naming the relative path: `Read and follow the instructions in .lane/brief-<compactIso>-<seq>-<16hex>.md.`
- `startSession(driver, io, opts)` (`lib/session.mjs`): builds `OpenOpts`, calls `driver.open(host, openOpts)`, sends the brief sentence via `driver.send` when the primary agent pane has `prompt === null`, and returns `Promise<{ session: string, launch: Lane["launch"] }>`.
- `formatAgentLaunchLine(agentLaunch, promptSentence)` (`lib/session.mjs`): pure helper that formats a POSIX shell launch string from an `AgentLaunch` and optional prompt sentence.
- `deliverToAgent(driver, session, text, agentLaunch)` (`lib/session.mjs`): delivers text to a running agent pane according to `agentLaunch.input` and `agentLaunch.bangDelay`.

## Effects

### On disk

- `placeBrief(io, { workingDir, text, now })`:
  - Writes `text` to a uniquely named file `<workingDir>/.lane/brief-<compactIso>-<seq>-<16hex>.md` (compact ISO-8601 UTC timestamp, monotonically incrementing process sequence counter, and 8 random bytes as 16 lowercase hex characters) through `io.put` using a local temporary file under `tmpdir()` that is unlinked in `finally`. Local staging filesystem errors are wrapped in `LaneError("error", ...)`. Later briefs never overwrite earlier files, even with the same `now`.
  - Runs `git rev-parse --git-common-dir` through `io.exec` with `cwd: workingDir` (the only git call in unit 42). Strips only trailing CR/LF characters so trailing spaces in directory names survive, and preserves literal `\` characters on POSIX hosts. When that succeeds, reads `<commonDir>/info/exclude` through `io.read`. If no line equals `.lane/` exactly (after stripping only a trailing `\r`; lines with leading spaces such as `" .lane/"` do not match), appends `# lane brief files\n.lane/\n` through `io.put`.
- `loadBrief({ editor: true })`: creates a temporary `.md` file with mode `0600`, opens the resolved editor on it, reads it back with fatal UTF-8 decoding (`TextDecoder("utf-8", { fatal: true, ignoreBOM: true })`), and removes the temporary file in `finally`.

### In the multiplexer

- `startSession(driver, io, opts)`:
  - Calls `driver.open(host, openOpts)` once with `name`, `cwd`, optional `env`, `windows`, `mode`, optional `after`, optional `group`, and `focus`.
  - When a brief is active (`brief !== null && !layout.promptFileOnly`) and the primary agent pane has `prompt === null`, polls `driver.status(session)` until it returns a non-null `AgentObservation`, checking the deadline immediately after `await driver.status(session)` resolves so a slow status call cannot deliver past `readyTimeoutMs`, then calls `driver.send(session, sentence, { submit, paste })` (splitting a leading `!` with a 50 ms delay when `bangDelay` is true and `input` is `"type"`).
  - Never calls `driver.focus`, `driver.split`, or `driver.close`. Focus is controlled strictly through `OpenOpts.focus`.

## Inputs

### Environment variables

| Variable | Reader | Effect | Verdict |
|---|---|---|---|
| `VISUAL` | `loadBrief({ editor: true })` | First editor candidate (from `opts.env` when passed, else `process.env`), split with POSIX shell word rules. Probed for executable availability before launching; if unavailable or blank, falls through to `EDITOR`. | carry |
| `EDITOR` | `loadBrief({ editor: true })` | Second editor candidate when `VISUAL` is unset, blank, or unavailable on `PATH`/disk. When also unavailable, falls through to platform fallback candidates (`sensible-editor`, `nano`, `pico`, `vim`, `nvim`, `vi`, `emacs`, `code`, `subl`, `gedit`, `gvim`, `kate` on Linux; `nano`, `pico`, `vim`, `nvim`, `vi`, `emacs` on macOS; `code`, `notepad++`, `notepad` on Windows). | carry |
| `PATH` (`Path`, `PATHEXT`) | `loadBrief({ editor: true })` | Used to probe editor binary availability (`edit::get_editor()` behavior in Workrex) when a candidate has no path separator. On POSIX hosts, each empty `PATH` segment maps to `.`, including when the whole value is empty. | carry |
| `SHELL` | Driver (`setup_panes` in Workrex) | Read by drivers when launching interactive shell panes for `Pane.run`, not by `session.mjs`. | carry (in drivers) |

### Config keys

Neither `session.mjs` nor `brief.mjs` reads config files or global state. Callers pass `SessionLayout` and `Config["agents"]` directly as arguments.

| Key (field on `SessionLayout` / `opts`) | Effect in `session.mjs` | Verdict |
|---|---|---|
| `layout.windows` | Normalized window list (`panes` becomes one unnamed window; `windows` becomes one or more named or unnamed windows). | carry |
| `layout.fromWindowsKey` | When `true`, requires resolved `mode === "session"` and validates with `validateWindowsConfig`. | carry |
| `layout.mode` | `"window"` or `"session"`, already resolved by the caller (`--mode` > `Lane.mode` > config default). Forced to `"window"` when `sessionGrouping === "source_tab"`. | carry |
| `layout.windowPlacement` | Maps `"after_current"` to `OpenOpts.after = "current"` and `"rightmost"` to `OpenOpts.after = "last"` in window mode; omitted in session mode. | carry |
| `layout.sessionGrouping` | When `"source_tab"`, forces `mode: "window"` and sets `OpenOpts.group = { project }`. When `opts.project` is omitted, derives `project` from an ancestor `*__worktrees/<handle>` directory before falling back to `basename(worktree)`. Callers clear `sessionGrouping` to `"none"` when remote, `--mode`, `--parent-session`, or `windows` apply (`config.md` L6). | carry |
| `layout.windowPrefix` | Joined directly before `name` with nothing between via `sessionName(layout.windowPrefix, name)` (`config.md` L1, `prefixed` in `src/multiplexer/util.rs:21-23`). | carry |
| `layout.promptFileOnly` | Places the brief file under `.lane/` without validating an agent pane or delivering the prompt to any agent; `Lane.launch.prompted` stays `false` (`config.md` L8). | carry |
| `opts.agents` | Passed to `resolveAgent` from `agents.mjs` for `<agent> <extra>`, `<agent:name>`, and literal agent pane commands. | carry |
| `opts.windowsModeHint` | Optional suffix for the `'windows' configuration requires 'mode: session'.` error. Defaults to `Add 'mode: session' to your config.` (matching `src/workflow/open.rs:92-95`); `add` can pass `Add 'mode: session' to your config or use --session flag.` (matching `src/workflow/create.rs:161-164`). | carry |

## Behavior no flag shows

### Brief loading, frontmatter, and UTF-8 (`src/prompt.rs`, `src/workflow/prompt_loader.rs`)

- **Standard input is never a brief (`config.md` W5).** `loadBrief` has no `stdin` option. `add` reads standard input as `--foreach` rows, and `send` reads its own input.
- **Strict UTF-8 decoding.** Both `--prompt-file` and `--prompt-editor` decode bytes using `TextDecoder("utf-8", { fatal: true, ignoreBOM: true })` so malformed UTF-8 byte sequences fail with `LaneError("error", ...)` instead of silently substituting `U+FFFD`.
- **Frontmatter scope and text scalars (`config.md` S10).** Frontmatter is parsed only for `file` and `editor`, never for inline `text`. A document starts frontmatter only when line 0 (after stripping an optional leading UTF-8 BOM) trimmed equals `---` and a later line trimmed equals `---` or `...`. Without a closing fence, the whole content stays the body and `frontmatter` is `null`. Empty frontmatter returns `frontmatter: null`. YAML frontmatter is parsed with `parseYaml(yaml, { scalars: "text" })`, preserving plain numeric (`18`, `3.10`), boolean (`true`, `false`), and tilde (`~`) scalars as their exact source strings rather than coercing types.
- **Foreach validation order and safe keys (`src/prompt.rs:104-132`).** `foreachFromFrontmatter` sorts variable names in ASCII order, verifies each variable is an array of strings, checks whether the first sorted variable is empty (`foreach variables must have at least one value`), and then checks every variable against that expected length (`All foreach variables must have the same number of values (expected <N>, but '<key>' has <M>)`). An empty later column therefore reports the length-mismatch message rather than the empty-list message. Row properties are attached with `Object.defineProperty` so keys such as `__proto__` stay own enumerable properties without mutating object prototypes.
- **Editor resolution and empty check (`config.md` W6, `edit::get_editor()`).** `loadBrief({ editor: true })` probes `VISUAL`, then `EDITOR`, then platform fallback executables (`sensible-editor`, `nano`, `pico`, `vim`, `nvim`, `vi`, `emacs`, `code`, `subl`, `gedit`, `gvim`, `kate` on Linux; `nano`, `pico`, `vim`, `nvim`, `vi`, `emacs` on macOS; `code`, `notepad++`, `notepad` on Windows), verifying that each candidate's command binary exists and is executable before spawning it. On POSIX hosts, empty `PATH` segments resolve to `.` in position. A stale or nonexistent `VISUAL` falls through to `EDITOR` (and then to the platform list) instead of failing with `ENOENT`. Editor output is trimmed; an empty result throws `LaneError("error", "Aborting: prompt is empty")`. Non-empty trimmed content is parsed for frontmatter. An empty inline `-p ""` string is valid and returns `{ body: "", frontmatter: null }`.

### Template rendering and single-lane verbatim rule (`src/template.rs`, `src/command/add.rs:1146-1160`)

- **Single-lane verbatim rule (`prompt_template_enabled`, `src/command/add.rs:1146-1160`).** Workrex enables template rendering (`prompt_template_enabled = true`) only in multi-lane mode: when `foreach` rows are present (CLI `--foreach` or frontmatter `foreach`), `--count` is specified, or multiple `-a/--agent` values are passed. In single-lane mode, Workrex passes the brief body verbatim without invoking MiniJinja. Unit 16 (`commands/add.mjs`) must therefore call `renderBrief` only when multi-lane mode is active, so single-lane briefs containing literal `{{` expressions (such as GitHub Actions `${{ github.sha }}`) are never broken by template parsing.
- **Supported MiniJinja surface in `renderBrief(body, vars)`.**
  - **Interpolation and values:** `{{ var }}`, `{{ map.key }}`, `{{ map[key] }}`, list literals (`['a', 'b']`), `\uXXXX` and `\xHH` string escapes, and code-point string indexing (`s[0]`, negative indices). `null` renders as `"none"`; maps and arrays render in MiniJinja repr (`{"key": "val"}` with sorted ASCII keys, `["a", "b"]`). Trailing newlines are preserved.
  - **Missing variables and paths:** Undefined top-level variables fail with `Template uses undefined variables: <sorted>\nAvailable variables: <sorted>`. Missing nested property accesses (`{{ row.missing.name }}`) and direct output of missing properties (`{{ row.missing }}`) throw `LaneError`, except inside `default` (including missing nested paths such as `row.missing.name | default(...)` and `missing.name | default(...)`), `is defined` / `is undefined`, boundary `loop.previtem` / `loop.nextitem`, or false else-less inline conditionals (`a if cond`).
  - **Operators and expressions:** Arithmetic (`+`, `-`, `*`, `/`, `//`, `%`, unary `+`/`-`, failing on division/modulo by zero), with Euclidean integer division `//` (`div_euclid`) and Euclidean integer modulo `%` (`rem_euclid`). When either operand is a float, `%` returns the truncated remainder (`-7 % 2.0` renders as `-1.0`). The renderer preserves `.0` for float literals, `/` division, and arithmetic involving floats. Other expressions include `~` string concatenation, comparisons (`==`, `!=`, `<`, `<=`, `>`, `>=`), membership (`in`, `not in`), boolean logic (`and`, `or`, `not`), and inline conditionals (`a if cond else b`, plus else-less `a if cond`, which evaluates to silent undefined when false so it triggers `default` and renders `""` directly).
  - **Tests (`is` / `is not`):** `none`, `defined`, `undefined`, `string`, `number`, `sequence`, `mapping`, `true`, `false`, `boolean`, `odd`, `even`.
  - **Control flow and bindings:** `{% set name = expr %}` (assignments inside `{% if %}` share the enclosing scope, while sibling branches remain isolated during undefined-variable validation), `{% if %}...{% elif %}...{% else %}...{% endif %}`, `{% for item in expr %}...{% else %}...{% endfor %}` (plain object keys iterate in sorted ASCII order to match Rust `BTreeMap`; strings iterate by Unicode code point), and tuple unpacking `{% for k, v in obj | items %}`.
  - **Loop metadata:** `loop.index`, `loop.index0`, `loop.revindex`, `loop.revindex0`, `loop.first`, `loop.last`, `loop.length`, `loop.previtem`, `loop.nextitem` (boundary values render as `""` directly and trigger `default`), and `loop.cycle(...)`.
  - **Filters:** `slugify` (ASCII-only, matching Workrex `src/template.rs:329-342` `slugify_filter`: lowercase, any char outside `[a-z0-9]` becomes `-`, consecutive `-` collapsed, leading/trailing `-` stripped; e.g., `Café résumé` -> `caf-r-sum`), `lower`, `upper`, `trim`, `default` (replaces undefined values — including missing top-level variables, missing nested paths such as `row.missing.name` or `missing.name`, boundary `loop.previtem`/`loop.nextitem`, and false else-less inline conditionals — leaving `null` as `"none"`; with second argument `true`, replaces any falsy value including `null` and `""`), `replace`, `length`, `title`, `join`, `first`, `last`, and `items`.
  - **Comments, raw blocks, and whitespace control:** `{# comments #}`, direct-regex `{% raw %}...{% endraw %}` (so literal `{%` or quotes inside raw text do not break lexing), trim markers (`{{-`, `-}}`, `{%-`, `-%}`, `{#-`, `-#}`), preserve markers (`{{+`, `+}}`, `{%+`, `+%}`, `{#+`, `+#}`), and comment-bounded Unicode whitespace trimming (`\p{White_Space}`): a left-trim marker after a comment does not trim whitespace before `{# ... #}`.
- **Unsupported MiniJinja constructs (`drop` / out of scope).**
  - Macros and imports (`{% macro %}`, `{% import %}`, `{% from %}`): `drop` (out of scope for prompt templates; throws unknown tag `LaneError`).
  - Template inheritance and includes (`{% extends %}`, `{% block %}`, `{% include %}`): `drop` (briefs are standalone strings with no template loader; throws unknown tag `LaneError`).
  - `{% do %}`, `{% with %}`, `{% call %}`, and `{% filter %}` blocks: `drop` (out of scope for prompt templates; throws unknown tag `LaneError`).
  - Filters and tests outside the supported sets above (such as `safe`, `escape`, `tojson`, `map`, `select`, `sort`, `batch`): `drop` (throws unknown filter/test `LaneError`).

### Agent-pane selection and resolution (`config.md` S1, S8, S9, W7)

- **Window-level agent injection (`resolve_pane_configuration`, `src/workflow/setup.rs:477-529`).** When `launch` is non-null, `startSession` inspects each window's `PaneSpec[]`. If any pane already runs an agent (`<agent>`, `<agent> ...`, `<agent:name>`, `<agent:name> ...`, a known agent CLI via `isKnownAgent`, or a command whose executable stem matches `launch`'s executable or `launch.kind` — including compound agent commands such as `claude --continue || claude` and `claude; printf done`), the panes stay as configured so adjacent empty panes do not receive `<agent>` injection. Otherwise `<agent>` is injected into the first focused pane with `pane.command == null` (`command.is_none()`), else the first pane with `pane.command == null`, else a single new focused pane when the pane list is empty. Explicit blank strings such as `" "` are non-null commands and never receive `<agent>` injection; when every pane has a non-null non-agent command, nothing is overwritten.
- **Empty window fallback.** If a window has zero panes after agent injection (for example `launch` is `null` and `panes` is `[]`), `startSession` emits one empty shell pane `{}` so `OpenOpts` always satisfies the driver contract of at least one pane per window.
- **Pane command resolution (`resolve_pane_command_with_config`, `src/multiplexer/util.rs:239-344`).**
  - With `runCommands: false` (`-C`), no pane gets `run`, `argv`, or `agent: true`, and `Lane.launch` is `null`.
  - `classifyPaneCommand` trims `rawCommand` before checking for unquoted shell operators (so YAML block scalars ending in `\n` or `\r\n` remain agent panes) and splits trailing unquoted inline `#` comments so prompt tokens are inserted before `# ...` while `#` inside quotes stays part of the command.
  - `<agent>` uses the lane's pre-resolved `launch` and sets `agent: true`. If `launch` is `null`, the pane opens as a plain shell.
  - `<agent> <extra args>` inserts the extra shell-split arguments before trailing `resume`/`fork` suffixes (or `--`) without duplicating `launchFlags` (such as `--no-daemon`) and without dropping pre-resolved flags or resume/fork suffixes when `opts.agents` omits `launch.agent` or `agentOpts` is empty, and sets `agent: true`. Only Codex treats bare `resume` and `fork` as subcommands. Option values such as Codex’s `--profile resume` and Claude’s `--agent fork` stay with their options. Pane positionals following `--` stay after the resume or fork suffix.
  - `<agent:name>` and `<agent:name> <extra args>` resolve `name` through `resolveAgent(agents, name, agentOpts)` and set `agent: true`. As with the default placeholder, extra options precede the resume or fork suffix and positionals follow a single `--`. Configured positionals precede those from the pane.
  - Compound shell commands containing a top-level unquoted `;`, `|`, `&`, or internal `\n` (for example `claude --version && clear`, `claude | tee out.log`, or `claude; echo done`) are always classified as non-agent shell commands (`kind: "command"`), never as agent panes.
  - A simple literal command whose unquoted or quoted executable token matches `launch`'s executable stem or `launch.kind` resolves with `launch.kind`, inherited `launch.env` (with inline `KEY=VAL` overrides preserved on top), and `agentOpts`, and sets `agent: true`. The literal program inherits configured environment variables even when its spelling differs from the configured executable. Inline assignments win, including quoted arguments to `env`. A literal `env -u KEY` or `env -i` controls which inherited variables reach the executable. Only assignments in that literal command can reintroduce a variable it removed. A configured `env -i` still clears the environment for quoted executables. Configured agent arguments require an exact unquoted program match and a configured environment or clean profile. Both host forms keep Kiro’s explicit `chat` once and omit chat-specific options for other Kiro subcommands. Windows argv retains requested resume and fork suffixes after pane options.
  - For a known agent without a matching active launch, lane looks up the exact executable key in `opts.agents`, then the basename including its extension, then the stem. A literal executable keeps its identity when that entry names a different wrapper. Windows receives the merged environment in `Pane.env`.
  - All other commands are non-agent pane commands.
- **Prompt consumption check (`validate_prompt_consumption`, `src/workflow/setup.rs:617-675`).** Runs across all windows' resolved panes whenever `brief !== null && !layout.promptFileOnly`, before placing any file or opening any session.

### Pane command form by host OS (`config.md` S3, W2)

- **macOS and Linux (`io.os !== "windows"`).**
  - Each placeholder agent pane (`<agent>`, `<agent> <extra>`, `<agent:name>`, `<agent:name> <extra>`) gets `Pane.run` formatted by `formatAgentLaunchLine(agentLaunch, promptSentence)`: `env KEY=VAL ...` (keys sorted, values quoted with `shellQuote`), then `argv` quoted with `shellQuote`, then `prompt` tokens with `{prompt}` replaced via callback (`() => promptSentence`, so `$&` and `$$` are never expanded) and quoted with `shellQuote` (when both `promptSentence` and `agentLaunch.prompt` are non-null). Neither `argv` nor `env` is set on the pane.
  - Literal panes keep shell expansions and apply configured environment variables with pane overrides. A differing or quoted executable keeps its literal arguments. An exact unquoted match can also receive configured arguments as described above. Backslash-newline continuations (LF or CRLF) join the surrounding text before comment and agent argument parsing. Single-quoted continuations remain literal. An active brief goes before a trailing shell comment. A quoted hash or a hash joined to a word by an escaped space inside `$(...)` stays in the command.
  - Each non-agent command pane gets `Pane.run = rawCommand`.
  - Plain shell panes have neither `run` nor `argv`.
- **Windows (`io.os === "windows"`).**
  - No shell text is built (`Pane.run` is never set).
  - Each agent pane gets `Pane.argv = [...agentLaunch.argv, ...expandedPromptArgs]` (replacing `{prompt}` via callback so `$&` and `$$` are never expanded) and, when `agentLaunch.env` is non-empty, `Pane.env = { ...agentLaunch.env }`.
  - Each non-agent command pane gets `Pane.argv = io.shellArgv(rawCommand)`.
  - Plain shell panes have neither `run` nor `argv`.

### Focus, deferred prompt delivery, and launch record (`status.md` A4, A5, A14; `config.md` L7)

- **Focus (`config.md` L7).** `Pane.focus` and `Pane.zoom` (`zoom: true` sets `focus: true`) pass through to `OpenOpts`. The driver focuses the last pane with `focus` or `zoom`, else the first pane. `OpenOpts.focus` is `opts.focus`; when `false` (`-b/--background`), neither window nor session takes focus.
- **Deferred prompt delivery (`status.md` A5, A14).** When `brief !== null && !layout.promptFileOnly` and the first `agent: true` pane has `prompt === null`, `startSession` waits for `driver.status(session)` to stop returning `null` (meaning the agent process is running in the pane), enforcing the `readyTimeoutMs` deadline immediately after `await driver.status(session)` returns so a slow status probe never delivers after timeout, then sends the brief sentence with `driver.send` using `paste: agentLaunch.input === "paste"` and, when `input === "type"` and `bangDelay` is true and the text starts with `!`, sends `!` alone (`submit: false`), waits 50 ms, then sends the rest (`submit: true`).
- **Launch record (`status.md` A4).** `startSession` captures `at = now().toISOString()` on the controller's clock just before `driver.open`. It returns `launch: { at, prompted }` when there is at least one `agent: true` pane and `primaryAgentLaunch.kind !== null && driver.reportsState(primaryAgentLaunch.kind)`, where `prompted` is `brief !== null && !layout.promptFileOnly`. Otherwise it returns `launch: null`.

### Expected differences from Workrex

1. **Brief file placement and delivery (`docs/lanes/plan.md`, "Deliberate differences from Workrex"; `config.md` W11).** Workrex writes `.workrex/PROMPT-<branch>.md` (or a temp file in `open`) and injects shell substitution (`-- "$(cat PROMPT.md)"`) into the command line (`src/multiplexer/agent.rs`, `src/workflow/setup.rs:531-589`). `placeBrief` always writes a uniquely named `.lane/brief-<compactIso>-<seq>-<16hex>.md` inside `workingDir`, excludes `.lane/` via `git rev-parse --git-common-dir` -> `info/exclude`, and returns one fixed sentence naming that file. Brief text never travels as a raw command-line argument so native Windows hosts work identically.
2. **Windows pane form (`docs/lanes/plan.md`, "Deliberate differences from Workrex"; `config.md` W2).** Workrex has no Windows build and always types commands into a POSIX shell. On a Windows host (`io.os === "windows"`), `session.mjs` populates `Pane.argv` (and `Pane.env` for agents, `io.shellArgv` for config panes) instead of `Pane.run`.
3. **Single `startSession` for local and remote lanes.** Workrex splits local (`workflow/setup.rs`, `workflow/open.rs`) and remote (`remote/lifecycle.rs`, `remote/node/`) session startup. `lane` handles both through one `startSession(driver, io, opts)` over `LaneDriver` and `Io`.
4. **Source-tab grouping label resolution (`config.md` L6).** Workrex computes `grouped_session_label` in `add.rs` / `open.rs` by querying the Rex backend directly. In `lane`, `startSession` passes `OpenOpts.group = { project }` (using `opts.project`, else stripping `__worktrees` from an ancestor `*__worktrees/<handle>` segment, else `basename(worktree)`) and lets the driver resolve the tab label and collision suffix.
5. **No leading space or non-POSIX wrapping in `session.mjs`.** Workrex prepends a space before prompt-injected commands and wraps non-POSIX shells with `sh -c '...'` inside `resolve_pane_command_with_config`. In `lane`, drivers own shell readiness and non-POSIX shell wrapping (`docs/lanes/plan.md`, pane rule).
6. **Dropped Workrex features.** Container and Lima sandboxing (`pre_boot_lima_vm`, `sandbox` wrapping, `-S/--sandbox`) and Workrex hook-based status wrappers (`command_with_status_target`, `needs_auto_status`, `status_format`, `WORKREX_STATUS_*`) are not rebuilt (`drop`).

#### Deliberate fixes vs Workrex bugs

1. **UTF-8 BOM and CRLF frontmatter handling.** Workrex advances line offsets by `l.len() + 1`, which mis-slices CRLF frontmatter and fails to recognize `---` when a UTF-8 BOM (`\uFEFF`) precedes the opening fence. `parseBriefDocument` strips an optional leading UTF-8 BOM and tracks exact newline offsets across LF and CRLF.
2. **Dotted-path template validation.** Workrex's MiniJinja (Lenient) renders `{{ row.missing }}` as blank and throws `undefined value` on `{{ row.missing.name }}`. `renderBrief` throws `LaneError` on both (except inside `default` / `is defined` / `is undefined`, or boundary `loop.previtem` / `loop.nextitem` and else-less inline conditionals).
3. **`<agent:name> <extra>` recognition in agent-pane detection.** Workrex's `resolve_pane_configuration` checks `<agent:name>` without trailing arguments, which can inject an unintended duplicate `<agent>` pane when a window already contains `<agent:name> --extra`. `resolvePaneConfiguration` recognizes `<agent:name> <extra>` alongside `<agent:name>` via `parseAgentPlaceholder`.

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
| `workflow/setup.rs::write_prompt_file` | `placeBrief` in `session.mjs` (writes `.lane/brief-<compactIso>-<seq>-<16hex>.md` in `workingDir` and updates `info/exclude`) | carry |
