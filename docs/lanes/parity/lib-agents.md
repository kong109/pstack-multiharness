# Agent CLIs: launch lines and folder trust (`lib/agents.mjs`, `lib/trust.mjs`)

Parity reference for unit 10, derived from Workrex at tag `v0.1.284-rex.2`: `src/multiplexer/agent.rs`, `src/multiplexer/conversation.rs`, `src/multiplexer/mod.rs`, `src/multiplexer/types.rs`, `src/multiplexer/util.rs`, `src/agent_trust.rs`, `src/remote/node/trust.rs`, and `src/llm.rs`.

## Flags

`lib/agents.mjs` and `lib/trust.mjs` are libraries and define no CLI flags of their own. Commands pass the options below into `resolveAgent`, `prepareFork`, `preapprove`, and `forgetTrust`.

| Long name | Short name | Value | Default | Effect | Verdict |
|---|---|---|---|---|---|
| `-` | `-` | `-` | `-` | Library module; no CLI flags. Command flags (`-a`, `-c`, `--fork`, `--auto-name`) map into `resolveAgent` and `prepareFork` options. | carry |

## Exit codes

Libraries never print, exit, or return exit codes. A refusal throws a `LaneError` from `errors.mjs` with `kind: "error"`, which `cli.mjs` prints to standard error and maps to exit code `1`.

| Code | Condition | Verdict |
|---|---|---|
| `LaneError("error", ...)` (maps to 1) | `resolveAgent` receives an empty or unparseable command string (for example, unclosed quotes), both `resume` and `fork`, a `fork` option with an empty `session`, or a `codex` fork with neither `cwd` nor `worktree` for `-C`. | carry |
| `LaneError("error", ...)` (maps to 1) | `prepareFork` receives an agent `kind` with no forker (`Agent '<kind>' does not support conversation forking`), finds no conversation in `sourceRepo`, finds no conversation matching `session`, finds an ambiguous `session` prefix for `codex` or `pi`, or cannot read/copy the transcript. | carry |
| None (returns `string[]` warnings) | `preapprove` encounters a folder-trust error (empty file, broken symlink, invalid JSON or TOML, unexpected schema shape, unexpandable config-dir environment variable, or `Io` write failure). Trust failures never stop a lane; callers print the returned warnings to standard error. | carry |
| None (returns `void`) | `forgetTrust` encounters a trust-store error on one worktree store. It leaves the file untouched and continues to the remaining worktree-keyed stores. | carry |

## Output

Library exports return structured values rather than printing text or JSON.

- `resolveAgent(agents, name, opts?)` returns an `AgentLaunch` object:
  - `agent`: the selector string passed as `name`.
  - `kind`: canonical profile name (`"claude"`, `"gemini"`, `"copilot"`, `"agy"`, `"opencode"`, `"codex"`, `"kiro-cli"`, `"vibe"`, `"grok"`, `"muse"`, `"pi"`, `"omp"`), or `null` for an unknown CLI.
  - `argv`: command argument list with no prompt, including any default subcommand, resume or fork arguments, and launch flags.
  - `env`: plain `Record<string, string>` combining inline `VAR=value` assignments from the command and `entry.env` with each `{ from_env }` read from the caller environment.
  - `prompt`: token list carrying `{prompt}` where the prompt sentence goes, or `null` when a CLI takes none at start.
  - `input`: `"paste"` for `codex`, `"type"` for all other profiles.
  - `bangDelay`: `true` for `claude`, `false` for all other profiles.
  - `nameCommand`: argument list for branch auto-naming from standard input, or `null`.
- `prepareFork(io, { kind, sourceRepo, worktree, session, workingDir? })` returns `{ session }` (and `worktree`, plus `cwd` when `workingDir` is provided, for `codex`). `resolveAgent` passes `fork.cwd ?? fork.worktree` to `codex fork -C <dir> <session>` and refuses a `codex` fork that omits both.
- `preapprove(io, { kind, repo, worktree, workingDir, env })` returns `Promise<string[]>` of non-fatal warning or note strings.
- `forgetTrust(io, { worktree, env })` returns `Promise<void>`.
- Helper exports for sibling libraries (`session.mjs`): `isKnownAgent(command)` returns `boolean`, and `resolveProfileKind(command, typeOverride)` returns `string | null`.

## Effects

### Conversation forking (`prepareFork`)

| Kind | Disk effect on `io` | Verdict |
|---|---|---|
| `claude` | Creates `<CLAUDE_CONFIG_DIR or ~/.claude>/projects/<encoded-worktree>/`, copies `<session>.jsonl` into it, and recursively copies `<session>/` when that directory exists. | carry |
| `codex` | Reads rollout metadata under `<CODEX_HOME or ~/.codex>/sessions/` and verifies the chosen rollout file exists. Writes nothing; `codex fork` writes its own rollout on launch. | carry |
| `pi` | Reads session headers under `$PI_CODING_AGENT_SESSION_DIR` or `<PI_CODING_AGENT_DIR or ~/.pi/agent>/sessions/*` and resolves the canonical transcript path. Writes nothing; `pi --fork` forks natively. | carry |

### Folder trust (`preapprove` and `forgetTrust`)

Trust store reads use `io.read`. When an edit changes the contents, lane uploads the proposed replacement and asks the store host to publish it. Local and disjoint remote stores use the same protocol. A no-op leaves the store alone.

| Kind | Scope (`key`) | Store path | Format | `preapprove` mutation | `forgetTrust` mutation | Verdict |
|---|---|---|---|---|---|---|
| `claude` | `repo` | `$CLAUDE_CONFIG_DIR/.claude.json`, else `~/.claude.json` | JSON (seed `{}`) | Sets `projects[dir].hasTrustDialogAccepted = true` for `repo` (as given and canonical). Keeps all other keys. | Untouched (repo-keyed). | carry |
| `codex` | `repo` | `$CODEX_HOME/config.toml`, else `~/.codex/config.toml` | TOML (seed empty) | Adds `[projects."<dir>"]` with `trust_level = "trusted"` for `repo` (as given and canonical) unless `trust_level` is already set. Keeps comments, formatting, and explicit decisions such as `"untrusted"`. | Untouched (repo-keyed). | carry |
| `grok` | `repo` | `$GROK_HOME/trusted_folders.toml`, else `~/.grok/trusted_folders.toml` | TOML (seed empty) | Adds `[folders."<dir>"]` with `trusted = true` and `decided_at = <unix-secs>` for `repo` (as given and canonical) unless `trusted` is already set. Keeps comments, formatting, and explicit decisions. | Untouched (repo-keyed). | carry |
| `muse` | `worktree` | `$XDG_CONFIG_HOME/muse/trust.json`, else `~/.config/muse/trust.json` | JSON (seed `{"schema_version":1}`) | Sets `projects[dir].decision = "trusted"` for `worktree` and `workingDir` (each as given and canonical) unless `decision` is already set. | Removes every key in `projects` equal to or inside `worktree` (as given or canonical). | carry |
| `agy` | `worktree` | `~/.gemini/antigravity-cli/settings.json` (no env override) | JSON (seed `{}`) | Appends each of `worktree` and `workingDir` (as given and canonical) to `trustedWorkspaces` if missing. | Removes every string in `trustedWorkspaces` equal to or inside `worktree` (as given or canonical). | carry |
| Container trust (`RemoteIsolation::Container`, `ensure_trusted_in_place`) | - | - | - | Container sandbox is not carried by `lane`. | Container sandbox is not carried by `lane`. | drop |
| Node `<root>/projects` extra Claude entry (`remote/node/trust.rs`) | - | - | - | Workrex node root does not exist in `lane`; `preapprove` marks `repo` directly. | - | drop |

## Inputs

### Config keys

`resolveAgent` takes `Config["agents"]` (`Record<string, AgentEntry>`) as an argument and reads no config files. Each `AgentEntry` provides `command`, `type`, `args`, and `env` (literal string or `{ from_env: string }`).

### Environment variables

| Variable | Reader | Effect | Verdict |
|---|---|---|---|
| Any `<NAME>` in `entry.env[k] = { from_env: NAME }` | `resolveAgent` | Read from caller environment (`opts.env ?? process.env`). When unset, the key is omitted and overrides any earlier inline assignment of the same key. | carry |
| `CLAUDE_CONFIG_DIR` | `prepareFork` (`claude`), `preapprove` (`claude`) | Overrides `~/.claude` for Claude projects and `~/.claude.json` directory for trust. | carry |
| `CODEX_HOME` | `prepareFork` (`codex`), `preapprove` (`codex`) | Overrides `~/.codex` for rollouts and `config.toml`. | carry |
| `CODEX_THREAD_ID` | `prepareFork` (`codex`) | When `session` is `null`, prefers the rollout matching this session ID over mtime order (`src/multiplexer/conversation.rs:406-410`). | carry |
| `GROK_HOME` | `preapprove` (`grok`) | Overrides `~/.grok` for `trusted_folders.toml`. | carry |
| `XDG_CONFIG_HOME` | `preapprove` (`muse`), `forgetTrust` (`muse`) | Overrides `~/.config` for `<dir>/muse/trust.json`. | carry |
| `PI_CODING_AGENT_DIR` | `prepareFork` (`pi`) | Overrides `~/.pi/agent` for Pi session discovery (tilde-expanded). | carry |
| `PI_CODING_AGENT_SESSION_DIR` | `prepareFork` (`pi`) | Overrides `<agentDir>/sessions/*` with one flat directory for Pi session discovery (tilde-expanded). | carry |
| `HOME` / `USERPROFILE` / `HOMEDRIVE`+`HOMEPATH` | `prepareFork`, `preapprove`, `forgetTrust` | Resolves the host user home directory (falling back to `os.homedir()` on the host via `io.exec`). | carry |

## Behavior no flag shows

### Agent profile table (`src/multiplexer/agent.rs`)

| Kind | `prompt` | `continueArgs` (`resume: true`) | `defaultSubcommand` | `launchFlags` | `input` | `bangDelay` | `nameCommand` | Fork args | Verdict |
|---|---|---|---|---|---|---|---|---|---|
| `claude` | `["--", "{prompt}"]` | `["--continue"]` | `null` | `[]` | `"type"` | `true` | `["claude", "--model", "haiku", "--no-session-persistence", "-p"]` | `["--resume", session]` | carry |
| `gemini` | `["-i", "{prompt}"]` | `["--resume"]` | `null` | `[]` | `"type"` | `false` | `["gemini", "-m", "gemini-2.5-flash-lite", "-p"]` | none | carry |
| `copilot` | `["--interactive={prompt}"]` | `["--continue"]` | `null` | `[]` | `"type"` | `false` | `null` | none | carry |
| `agy` | `["-i", "{prompt}"]` | `["--continue"]` | `null` | `[]` | `"type"` | `false` | `["sh", "-c", "agy -p \"$(cat)\""]` | none | carry |
| `opencode` | `["--prompt", "{prompt}"]` | `["--continue"]` | `null` | `[]` | `"type"` | `false` | `["opencode", "run"]` | none | carry |
| `codex` | `["--", "{prompt}"]` | `["resume", "--last"]` | `null` | `["--no-daemon"]` | `"paste"` | `false` | `["codex", "exec", "--ephemeral", "--config", "model_reasoning_effort=low", "-m", "gpt-6-luna"]` | `["fork", "-C", dir, session]` (`cwd ?? worktree`; refuses if absent) | carry |
| `kiro-cli` | `["{prompt}"]` | `["--resume"]` | `"chat"` | `[]` | `"type"` | `false` | `["kiro-cli", "chat", "--no-interactive"]` | none | carry |
| `vibe` | `["{prompt}"]` | `["--continue"]` | `null` | `[]` | `"type"` | `false` | `null` | none | carry |
| `grok` | `["{prompt}"]` | `["--continue"]` | `null` | `[]` | `"type"` | `false` | `null` | none | carry |
| `muse` | `["{prompt}"]` | `null` | `null` | `[]` | `"type"` | `false` | `null` | none | carry |
| `pi` | `["{prompt}"]` | `["--continue"]` | `null` | `[]` | `"type"` | `false` | `["pi", "--no-session", "-p"]` | `["--fork", session]` | carry |
| `omp` | `["{prompt}"]` | `["--continue"]` | `null` | `[]` | `"type"` | `false` | `["omp", "--no-session", "-p"]` | none | carry |
| Unknown (`kind: null`) | `["--", "{prompt}"]` | `null` | `null` | `[]` | `"type"` | `false` | `null` | none | carry |

### Profile resolution and command assembly rules

- **Unknown agent name is a command line.** When `name` is not an own key of `agents`, `resolveAgent` parses `name` with POSIX shell word splitting (`AgentCommand::parse`, `src/multiplexer/agent.rs:511-568`). It skips leading `VAR=value` assignments and `env [flags] [VAR=value]` wrappers to find the real program token.
- **Executable stem wins over `entry.type` when the stem matches a known profile.** In Workrex `resolve_profile_with_type` (`src/multiplexer/agent.rs:485-499`, tested at line 1254), stem matching runs first; `entry.type` applies only when the executable stem resolves to `DefaultProfile` (such as an opaque wrapper script). Both executable stem and `entry.type` match exact case (`src/multiplexer/agent.rs:451-499`), while `prepareFork` normalizes `kind` case-insensitively (`src/multiplexer/conversation.rs:517`). Note: `docs/lanes/plan.md` line 253 summarizes precedence as "the entry's `type`, else its command's executable name"; per `docs/lanes/plan.md` ("The Workrex source settles what this plan gets wrong"), `agents.mjs` follows the Workrex source.
- **Inline `env` precedence and `env` wrappers.** Leading `VAR=value` assignments and post-flag `env` assignments populate `AgentLaunch.env` (so `preapprove` sees config-directory overrides even behind `env -u ...` or `env -i`); `entry.env` overrides inline assignments, and an unset `{ from_env }` clears an earlier inline assignment for the same variable (`src/remote/node/trust.rs:221-228`). `env --` (before any `VAR=value` assignment) terminates `env` options while continuing to parse `VAR=value` assignments. When `env` wrapper flags such as `-u FOO` are present, `argv` keeps `["env", ...envFlags]` before the program, appending `KEY=VAL` after `envFlags` only when `-i`/`-`/`--ignore-environment` (including GNU `--ignore-e...` abbreviations) is active (so `entry.env` is not wiped) or when `KEY` was unset by `-u`/`--unset` in the same wrapper.
- **Default subcommand insertion.** `kiro-cli` inserts `"chat"` at index 0 of `args` when `args` is empty or `args[0]` starts with `"-"` (`insert_default_subcommand`, `src/multiplexer/agent.rs:630-640`).
- **Argument ordering for `codex` resume/fork and `launch_flags`.** In Workrex `src/multiplexer/mod.rs:845-878`, `continue_flag` (`resume --last`) and `forker.resume_args` (`fork -C <worktree> <session>`) are appended after user arguments, and `add_launch_flags` (`--no-daemon`) is prepended before user arguments (ignoring tokens after `--`, and skipping flags already present or matched by an alias). Note: `docs/lanes/audit/config.md` L2 and issue #59 describe `resume --last` as placed before options; `agents.mjs` follows the Workrex source (`codex --no-daemon [user-options] resume --last`), which also matches `codex --help` (`codex [OPTIONS] <COMMAND> [ARGS]`).
- **Unsupported `resume` or `fork` in `resolveAgent`.** Matching `src/multiplexer/mod.rs:847-871`, `resolveAgent` ignores `resume: true` for profiles with no `continueArgs` (such as `muse` or unknown) and ignores `fork` for profiles with no forker, so multi-agent layouts do not fail when sibling panes run other CLIs. `prepareFork` refuses any kind with no forker by throwing `LaneError`.
- **Sandbox flags and auto-status dropped.** `skip_permissions_flag`, `sandbox_flags`, and `needs_auto_status` exist only for Workrex's container sandbox and hook-based window status; both are dropped (`drop`).

### Conversation forking details

- **Claude path encoding.** Every character outside Unicode letters, numbers, and `-` becomes `-` (`ClaudeForker::encode_path`, `src/multiplexer/conversation.rs:63-74`).
- **Codex interactive filter.** Only rollouts whose first line has `type === "session_meta"` and `payload.source` absent (`undefined`), `"cli"`, or `"vscode"` qualify as fork candidates (`src/multiplexer/conversation.rs:286, 357-362`). Non-interactive sources (`null`, `"exec"`, `"mcp"`, object subagent sources) are skipped.
- **Ambiguous prefixes.** For `codex` and `pi`, an exact session ID match wins over longer prefixes; multiple non-exact prefix matches throw a `LaneError` asking for a longer prefix.
- **Symlink path matching.** `codex` and `pi` match `cwd` against `sourceRepo` both directly and after `realpath` canonicalization (`paths_match`, `src/multiplexer/conversation.rs:498-506`).

### Folder trust details

- **Config-directory override expansion.** Leading/trailing `'` and `"` are stripped. `~` and `~/` expand to `home`. Values containing `$`, `` ` ``, or `~user` are rejected as errors and leave the store untouched (`Store::path`, `src/agent_trust.rs:96-124`). Relative overrides resolve against `workingDir`.
- **Empty, malformed, and TOML 1.1 files.** An existing file whose trimmed text is empty, invalid JSON/TOML (including out-of-range calendar dates or times), wrong root or table type, or a broken symlink is left untouched and produces a warning (`preapprove`) or silent skip (`forgetTrust`). If a decoded snapshot contains a replacement character, `INSPECT_PATH_SCRIPT` checks the original bytes for valid UTF-8 before lane stages the edit. Invalid UTF-8 leaves the file untouched. TOML parsing accepts UTF-8 BOMs, TOML 1.1 multi-line and trailing-comma inline tables, `\e`/`\xHH` escapes, `HH:MM` times without seconds, and dotted keys inside inline tables.
- **Explicit decisions and file modes preserved.** For `codex` (`trust_level`), `grok` (`trusted`), and `muse` (`decision`), an existing value such as `"untrusted"` or `false` is kept and triggers no write. Rewriting an existing store preserves its permission mode; newly created stores use mode `0o600`.
- **Fast substring skip and path-boundary check in `forgetTrust`.** A worktree store file that contains neither the normalized `worktree` (trailing separators stripped, plus mixed forward/backslash and case-folded normalization on Windows) nor its canonical path as a substring is never locked, parsed, or written (`src/agent_trust.rs:173`). Entries are removed only for exact matches or children at a path separator boundary, so `/repos/app/worktrees/feature-2` is never removed when forgetting `/repos/app/worktrees/feature`.
- **Unknown vs known no-store agents in `preapprove`.** Known built-in agents without a trust store (`gemini`, `copilot`, `opencode`, `kiro-cli`, `vibe`, `pi`, `omp`) are silent no-ops returning `[]`. An unknown agent kind returns a note in the returned `string[]` warnings and touches no file.

### Expected differences from Workrex

1. **Prompt text delivery.** Workrex embeds shell substitution (`-- "$(cat PROMPT.md)"`) in the command line (`src/multiplexer/agent.rs:67-69`). `lane` never passes shell substitution or prompt file contents through the shell; `AgentLaunch.prompt` uses a `{prompt}` token slot filled with one fixed sentence naming the brief file (`docs/lanes/plan.md`, "Deliberate differences from Workrex").
2. **Trust store transport and locking.** Workrex locks the directory with `flock` (`src/agent_trust.rs:601-618`). Lane reads a snapshot and uploads the proposed edit, encrypted with a fresh AES-GCM key, to the store host's temporary directory. The publisher checks the target path and the snapshot's SHA-256 digest under an exclusive lock. It installs the complete replacement with an atomic rename. If another writer changed the file, lane reads it again and reapplies the edit.
   - On Linux and macOS the publisher uses Perl and its core modules to lock the target directory with `flock`. On Windows it uses PowerShell and an exclusive, delete-on-close file handle in that directory. The store host owns both the lock and the rename. Process exit releases the lock, including after SIGKILL. The caller installs no SIGINT or SIGTERM listeners. A caller that survives a signal, including PID 1, still has to pass the snapshot check.
   - A waiter can wait up to 10 s for the host lock. A live lock has no age limit. PID reuse and PID namespaces do not affect ownership. The old 30 s age limit and 10 s `EVICT_STALE_MS` no longer apply. Old `.lane-trust.lock`, `.lane-trust.evict`, and `.lane-trust.sqlite` files do not participate. Finish edits by older binaries before upgrading.
   - Waiting creates no upload or SQLite journal in the store directory. The POSIX publisher ignores HUP, INT, QUIT, and TERM while creating and renaming its replacement under the lock. A later publication under the same lock clears a replacement file left by a hard kill. An abandoned transfer in the host's temporary directory contains ciphertext.
   - Node 20 and later and Bun can run the helper. Lane reuses the working runtime for each `Io`, so a timeout or signal during publication ends that attempt. When all command probes on a new `Io` fail, lane uses `read` and `put` with a process-local queue per store path. This supports in-memory stores. Once a command has succeeded, a later inspection failure stops the edit before upload.
3. **Executable path resolution in `resolveAgent`.** Workrex's `resolve_profile` calls `resolve_executable_path` (`which` / `rex show-environment`) to follow symlinks on PATH (`src/multiplexer/agent.rs:720-727`). `resolveAgent` is pure and synchronous (`docs/lanes/plan.md:593`), so it extracts the executable stem directly from the command string (matching `resolve_profile_for_display`) and uses `entry.type` when a wrapper or symlink stem does not match a known profile.
4. **Unset `from_env` values.** Workrex renders `KEY="$VAR"` in shell text (`src/config.rs:1092`), which expands to `""` when `VAR` is unset, while `agent_trust::agent_env` ignores empty values. `resolveAgent` omits unset `{ from_env }` entries from `AgentLaunch.env` (and clears any earlier inline assignment of the same key), avoiding empty-string tokens while matching Workrex trust resolution.
5. **JSON number representation.** `trust.mjs` round-trips JSON stores (`claude`, `muse`, `agy`) through standard JavaScript `JSON.parse` and `JSON.stringify`, so integers outside IEEE-754 safe integer range (`> 2^53 - 1`) in unrelated keys lose low digits, and object key insertion order is preserved rather than alphabetically sorted like Rust `BTreeMap`.
6. **Options after an `env` assignment.** In `env FOO=1 -- codex`, GNU `env` treats `--` as the program. Lane follows GNU `env`. Workrex resolves `codex`.

### Workrex code mapping

Every item listed under "Workrex code" in issue #59:

| Workrex item (`src/`) | `lane` equivalent | Verdict |
|---|---|---|
| `agent_trust.rs::ensure_local` | `preapprove` in `trust.mjs` (generalized over `Io`) | carry |
| `agent_trust.rs::forget_local` | `forgetTrust` in `trust.mjs` (generalized over `Io`) | carry |
| `multiplexer/agent.rs::is_known_agent` | `isKnownAgent` in `agents.mjs` | carry |
| `multiplexer/agent.rs::resolve_profile_with_type` | `resolveProfileKind` and `resolveAgent` in `agents.mjs` | carry |
| `multiplexer/conversation.rs::resolve_forker` | `prepareFork` and `resolveAgent` (`fork` option) in `agents.mjs` | carry |
| `multiplexer/types.rs::ResumeMode` | `opts.resume` / `opts.fork` on `resolveAgent` in `agents.mjs` | carry |
