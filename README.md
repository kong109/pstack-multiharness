# pstack for Claude Code, Codex, and other AI coding agents

**pstack is a set of agent skills for debugging, refactoring, code review, and testing.** Give your coding agent a goal. The `poteto-mode` skill picks a workflow, delegates parts of the task, and asks for evidence that the change works.

This fork adds **multi-agent orchestration across CLIs and machines**. You can start in Codex, run competing fixes in separate Git worktrees, and send the result to Claude Code for review.

[Install](#install) · [Why this fork?](#why-this-fork) · [Try a task](#try-a-task) · [Choose models](docs/model-routing.md) · [Browse 62 public skills](docs/reference.md#slash-commands) · [Check tool support](docs/reference.md#runtime-support)

## Why this fork?

We wanted to switch coding tools without reconfiguring every agent. A big refactor might need a strong model to coordinate the work, a faster one for routine edits, and a different one for review. With a **model map**, you choose the model, CLI, and reasoning effort for each role once. You can reuse that map across projects and pass it to agents working on other machines.

| Choose | When it fits |
| --- | --- |
| [Lauren Tan's original pstack](https://github.com/cursor/plugins/tree/main/pstack) | You work in Cursor or want the original author's workflows and Claude Code adapter. |
| [Michael Denyer's pstack-claude](https://github.com/michael-denyer/pstack-claude) | You want the upstream port for Claude Code, Codex, Pi, and other tools. It already includes parallel agents, per-role model settings, and multi-model review. |
| **[pstack-multiharness](#install) (this fork)** | You want to assign jobs across CLIs, [save model and effort presets](docs/model-routing.md), or have a coordinator manage local and remote worktrees that [inherit the parent's choices](docs/model-routing.md#how-child-workspaces-inherit-a-map). |

You can also use this fork with one CLI. For example, [`reduce`](plugins/pstack/skills/reduce/SKILL.md) compares smaller implementations against the same tests and keeps the original if the alternatives make the code harder to maintain.

The projects release independently. [Compare the workflows and setup requirements](docs/reference.md#how-this-fork-differs-from-upstream) before switching.

## Try a task

After [installing pstack](#install), open a fresh session in a repository you know. Try a read-only walkthrough first.

```text
Use the how skill to trace one test from the command that runs it to the
code it checks. Show me the file paths and how to rerun it. Leave files unchanged.
```

You should get a command you can try and a tour of the relevant code. To select the skill explicitly, use `/pstack:how` in Claude Code, pick `$pstack:how` in Codex, or type `/skill:how` in Pi.

For a change, describe the problem and what success looks like.

```text
Use poteto-mode to fix the search filter resetting when I change pages.
Show me the failing test before the fix and the passing result afterward.
```

For this bug, the [bug-fix workflow](plugins/pstack/skills/poteto-mode/playbooks/bug-fix.md) starts with reproduction, investigates the cause, and checks the fix against the original failure. You can also choose a skill directly.

| What you want to do | Skill to use |
| --- | --- |
| Compare several solutions to the same problem | [`arena`](plugins/pstack/skills/arena/SKILL.md) runs independent attempts and compares the results. |
| Split a large task across parallel agents | [`swarm`](plugins/pstack/skills/swarm/SKILL.md) assigns separate pieces and combines the findings. |
| Reduce code while preserving behavior | [`reduce`](plugins/pstack/skills/reduce/SKILL.md) compares smaller implementations and checks them against the original. |
| Get an independent code review | [`interrogate`](plugins/pstack/skills/interrogate/SKILL.md) asks multiple models to look for failures in a diff. |
| Coordinate changes across branches or machines | [`coordinator`](plugins/pstack/skills/coordinator/SKILL.md) manages agents in local or remote worktrees using Lane. |
| Choose which model handles each job | [`pstack-effort`](docs/model-routing.md) opens a local editor for model routing and presets. |

## Install

For a single tool, jump to [Claude Code](#claude-code), [Codex](#codex), [Pi](#pi), or [another tool](#install-for-one-coding-tool). For several tools, use the installer below.

Choose **one** installation method for each coding tool. In pstack, a *harness* is the app or CLI that runs an agent. You need an installed harness and access to the models you plan to use.

### Install from this repository

For a guided install, use Git and Node.js 20.3 or later so the installer can also set up Lane. The `open-pstack` package on npm belongs to the upstream port. Run this fork's installer from the checkout to get its model editor and cross-CLI workflows.

```shell
git clone https://github.com/kong109/pstack-multiharness
cd pstack-multiharness
node installer/bin/open-pstack.mjs --list
node installer/bin/open-pstack.mjs --only codex --dry-run
```

Replace `codex` with an ID from the list, or use a comma-separated list such as `claude,pi`. The dry run prints the commands and paths without changing your setup. To install, repeat the last command without `--dry-run`. For an interactive picker, run `node installer/bin/open-pstack.mjs` with no options.

**Working across harnesses?** The picker offers to record your permission for agents to share task materials, including private code, with providers in model maps you approve. For unattended installs, add `--authorize-cross-harness` to both the preview and the install command. See [cross-harness authorization](docs/reference.md#cross-harness-authorization) for file locations and how to revoke it.

The installer also checks for the pinned Lane release. Use the `skills` option only for tools that need the shared `~/.agents/skills` directory. Codex and OpenCode can load duplicate skills if you also install their plugins. See [updates and removal](docs/reference.md#install-with-open-pstack).

### Install for one coding tool

Expand your tool for its install commands. Then [check routing](#configure) and [try a task](#try-a-task).

<a id="claude-code"></a>
<details>
<summary><strong>Claude Code</strong></summary>

Run in Claude Code 2.1.292 or later:

```text
/plugin marketplace add kong109/pstack-multiharness
/plugin install pstack@pstack-multiharness
```

Claude Code leaves auto-update off for third-party marketplaces, so pstack stays on the version you installed. To turn it on, run `/plugin`, open the **Marketplaces** tab, select `pstack-multiharness`, and choose **Enable auto-update**. To update once by hand, run `claude plugin update pstack@pstack-multiharness`.

</details>

<a id="codex"></a>
<details>
<summary><strong>Codex</strong></summary>

Run in your terminal:

```shell
codex plugin marketplace add kong109/pstack-multiharness
codex plugin add pstack@pstack-multiharness
```

Invoke a skill by typing `$` and its name, such as `$poteto-mode` or `$babysit`, then choosing its entry, which inserts `$pstack:<name>`. `/skills` lists every skill.

</details>

<a id="pi"></a>
<details>
<summary><strong>Pi</strong></summary>

Run in your terminal, with Pi 1.5.1 or later:

```shell
pi install git:github.com/kong109/pstack-multiharness
```

The package loads the skills and the pstack Pi extension, which adds the subagent, question, and wake-up tools the skills use, plus `/loop` and the routing instruction. Invoke a skill with `/skill:<name>`.

</details>

<details>
<summary><strong>GitHub Copilot</strong></summary>

Run in your terminal:

```shell
copilot plugin marketplace add kong109/pstack-multiharness
copilot plugin install pstack@pstack-multiharness
```

This installs pstack for the Copilot CLI and the GitHub Copilot app, which share `~/.copilot`. Start a new session afterwards. Copilot ships no default pstack models, so the first skill that needs one runs `setup-pstack` to pick from the models your account lists, and later sessions reuse that choice.

The Copilot build is tested on Copilot CLI 1.0.87 through 1.0.92. On those versions the routing hook's context reaches the session alongside other plugins' session-start context. If a later version keeps only one plugin's context, `setup-pstack` offers a [standing instruction](plugins/pstack/skills/setup-pstack/copilot.md#wire-it-in) for `~/.copilot/copilot-instructions.md` instead. On 1.0.92, once the CLI caches its computer-use experiment assignment, `copilot -p` sessions list no plugin skills and a `skill` call returns "Skill not found". Interactive sessions, the hooks, and the agents are unaffected.

</details>

<details>
<summary><strong>Muse</strong></summary>

Run in your terminal:

```shell
git clone https://github.com/kong109/pstack-multiharness
cd pstack-multiharness
muse plugins install ./plugins/pstack
muse plugins approve pstack
```

The install command adds the native Muse plugin bundle. The approval command enables its `SessionStart` hook and agent definitions, which Muse runs only after approval. Start a new session afterwards. Invoke a skill with `/<name>` (for example `/poteto-mode`), which Muse lists for each user-invocable skill.

</details>

<details>
<summary><strong>OMP</strong></summary>

Run in your terminal:

```shell
omp plugin marketplace add kong109/pstack-multiharness
omp plugin install --scope user pstack@pstack-multiharness
```

Restart OMP after installing, disabling, or uninstalling pstack. OMP 18.16.0 shares one plugin cache across scopes, so an upgrade or removal can affect other installations. Inspect their source and scope before changing them. See [OMP issue 16827](https://github.com/can1357/oh-my-pi/issues/16827).

</details>

<details>
<summary><strong>Kimi Code CLI</strong></summary>

For a release containing `kimi.plugin.json`, close other Kimi sessions and install it in a fresh Kimi Code CLI session:

```text
/plugins install https://github.com/kong109/pstack-multiharness
/reload
```

To test an unreleased checkout, use `/plugins install /absolute/path/to/pstack-multiharness` instead, followed by `/reload`. Kimi copies the whole checkout, including Git metadata and local files, so use a clean, reviewed copy. To update, close other Kimi sessions, reinstall from the same source in a fresh session, and run `/reload`. Invoke a skill as `/skill:pstack:poteto-mode`. See the [Kimi mapping](plugins/pstack/skills/poteto-mode/references/kimi-tools.md) for tool guidance.

From the checkout, `node installer/bin/open-pstack.mjs --only kimi` prints these steps. Kimi installs plugins only from inside a session.

</details>

<details>
<summary><strong>Grok Build</strong></summary>

```shell
git clone https://github.com/kong109/pstack-multiharness
cd pstack-multiharness
grok plugin install "$PWD/plugins/pstack" --trust
grok plugin enable pstack
```

Start a new session and use `/poteto-mode` to load the skill explicitly. To update a local install, quit Grok sessions, inspect `grok plugin details pstack` and back up any edits in the installed copy, pull the checkout, run `grok plugin uninstall pstack --keep-data`, and repeat the last two commands. If pstack was disabled, disable it again before restarting. `grok plugin update` does not refresh a local install.

</details>

<details>
<summary><strong>MiniMax Code</strong></summary>

For a first install, check that `${MINIMAX_DATA_DIR:-$HOME/.minimax}/plugins/pstack` does not already exist. Then run in your terminal:

```shell
git clone https://github.com/kong109/pstack-multiharness
cd pstack-multiharness
mkdir -p "${MINIMAX_DATA_DIR:-$HOME/.minimax}/plugins"
cp -R plugins/pstack "${MINIMAX_DATA_DIR:-$HOME/.minimax}/plugins/pstack"
```

MiniMax Code loads each directory under `plugins/` in its data directory as a local plugin, and reads pstack through its Claude Code reader with the skills, agents, and routing hook. `mcode plugin list` shows it as `pstack@local`. To update, record its enabled state, quit every `mcode` process, and move `plugins/pstack` to an unused path outside `plugins/`. Run `git pull` and the `cp` line again. Check `mcode plugin list` and restore the previous enabled state if needed.

</details>

<details>
<summary><strong>OpenCode 2</strong></summary>

Clone the repository, then add the absolute path to `plugins/pstack/opencode` to the existing `plugins` array in `~/.config/opencode/opencode.jsonc`. On Windows, use a path such as `C:/Users/name/pstack-multiharness/plugins/pstack/opencode`. Restart OpenCode after checkout updates.

Alternatively, install, check, or update the native Git package:

```bash
opencode plugin add 'github:kong109/pstack-multiharness#main'
opencode plugin check 'github:kong109/pstack-multiharness#main'
opencode plugin update 'github:kong109/pstack-multiharness#main'
```

A commit-pinned reference does not advance. If a check immediately after installation reports no package plugins, wait for the server to load it and check again.

If you previously installed pstack skills into `~/.agents/skills`, inspect the links and remove only those pointing to your pstack checkout before using the plugin.

The plugin registers `pstack-` skill IDs, registers the bundled agents as subagents under their Claude Code names, such as `pstack:poteto-agent`, and adds routing in root sessions. If routing is missing, run `opencode api get /api/skill` and check that each `pstack-` path belongs to this plugin. Resolve any conflicting skill before manually invoking that ID. Use `session hook: off` in the OpenCode model sheet to disable routing. To remove the plugin, remove its configured path and restart the service, or use `opencode plugin remove` with the exact Git specifier. OpenCode 1 is unsupported. See the [OpenCode mapping](plugins/pstack/skills/poteto-mode/references/opencode-tools.md).

</details>

<details>
<summary><strong>Antigravity (agy)</strong></summary>

Run in your terminal with Node.js 20.3 or later.

```shell
git clone https://github.com/kong109/pstack-multiharness
cd pstack-multiharness
node installer/bin/open-pstack.mjs --only agy
```

This stages a copy of `plugins/pstack` without top-level `agents/` and installs the native Antigravity plugin bundle (`skills` and `SessionStart` routing hook) into `~/.gemini/config/plugins/pstack`. Antigravity bills plugin agents at the custom-agent rate ([antigravity-cli#1890](https://github.com/google-antigravity/antigravity-cli/issues/1890)), and [`agy-tools.md`](plugins/pstack/skills/poteto-mode/references/agy-tools.md) routes subagents through built-in `self` and `research` instead.

</details>

<details>
<summary><strong>Vibe</strong></summary>

Run in your terminal with Node.js 20.3 or later.

```shell
git clone https://github.com/kong109/pstack-multiharness
cd pstack-multiharness
node installer/bin/open-pstack.mjs --only vibe
```

Vibe's native plugin format needs its manifest at the plugin root, so the installer stages the shared tree and overlays `vibe/plugin.json` and `vibe/ai.mistral.vibe/` at the root. The plugin then registers each skill as `pstack:<name>`, adds the poteto-mode mandate at session start, and loads the four bundled agents as subagent configurations. See the [Vibe mapping](plugins/pstack/skills/poteto-mode/references/vibe-tools.md).

Vibe keeps its plugins under `$VIBE_HOME/plugins` when `VIBE_HOME` is set, and under `~/.vibe/plugins` otherwise. Set `VIBE_HOME` to an absolute path or one that starts with `~/`, or with `~\` on Windows. The installer and session-start hook expand a leading `~` and ignore any other relative value, printing a warning when they fall back to `~/.vibe`. To update, run `git pull` and `node installer/bin/open-pstack.mjs --only vibe` in the checkout. Then run `/reload-plugins` in Vibe.

</details>

<a id="freehand"></a>
<details>
<summary><strong>Freehand</strong></summary>

With [Freehand](https://github.com/microsoft/FreeHand#install) on your PATH, run:

```shell
git clone https://github.com/kong109/pstack-multiharness
cd pstack-multiharness
node installer/bin/open-pstack.mjs --only freehand
```

The installer links pstack's skills into `~/.freehand/skills/` or `$FREEHAND_HOME/skills/`. Use an absolute `FREEHAND_HOME` for a custom location that works from every project. Run `freehand skills` to confirm discovery, then enter `/poteto-mode` in a fresh session. The [Freehand mapping](plugins/pstack/skills/poteto-mode/references/freehand-tools.md) covers manual skill invocation and the limits on delegation and routing.

</details>

<a id="deepseek-harness"></a>
<details>
<summary><strong>DeepSeek Harness (skills-only)</strong></summary>

Use the [shared skills installation](#other-harnesses) below to link each pstack skill directory into `~/.agents/skills/`, which DSH discovers by default. Ask for `poteto-mode` by name and use the [DSH mapping](plugins/pstack/skills/poteto-mode/references/dsh-tools.md), regardless of the model provider. This skills-only installation adds no native DSH bundle, Pi extension, routing hook, or role sheet.

</details>

<a id="other-harnesses"></a>
<details>
<summary><strong>Other harnesses</strong></summary>

Gemini CLI, Prime Agent, DeepSeek Harness skills-only installs, and skills-only Codex installs read skills from `~/.agents/skills/`. Run in your terminal:

```shell
git clone https://github.com/kong109/pstack-multiharness
cd pstack-multiharness
mkdir -p ~/.agents/skills
for s in plugins/pstack/skills/*/; do
  target=~/.agents/skills/"$(basename "$s")"
  test -e "$target" || test -L "$target" || ln -s "$(pwd)/$s" "$target"
done
```

To update, run `git pull` in the clone, then run the `for` loop again to link skills added since the last run. These installs have no routing hook, so ask for `poteto-mode` by name or add a standing instruction to the harness's instruction file. See [shared installation](docs/reference.md#shared-skills-installation) for per-harness notes and uninstalling.

</details>

### Configure

pstack provides automatic routing on Claude Code, Codex, Pi, GitHub Copilot, Muse, MiniMax Code, Antigravity, OMP, Kimi Code CLI, OpenCode 2, and Vibe. The runtimes deliver instructions that tell the agent when to use `poteto-mode`. In Codex, review and trust the hook in `/hooks`. In Muse, run `muse plugins approve pstack`. On tools without automatic routing, ask for the skill by name.

Use `setup-pstack` to change [automatic routing](docs/reference.md#automatic-routing) or choose models. Use `pstack-effort` to [set a user default or a project map](docs/model-routing.md). Your current agent stays in place. The map controls the agents it delegates to.

## How parallel coding agents work

Use [Arena](plugins/pstack/skills/arena/SKILL.md) when you want different answers to one question. For example, ask two agents to simplify the same parser and compare their patches against the same tests. Use [Swarm](plugins/pstack/skills/swarm/SKILL.md) when the work divides naturally, such as checking the parser, command line, and documentation separately.

Agents that edit files in separate [Lane worktrees](docs/model-routing.md#how-child-workspaces-inherit-a-map) can work on the same repository without sharing a working directory. Each agent consumes its own model usage. Check [dependencies](docs/reference.md#configuration-and-dependencies) before running work across tools or machines.

![How poteto-mode selects a workflow, delegates work, and verifies the result](assets/pstack-overview.png)

## Data handling

pstack runs locally and has no hosted service or telemetry. Tools such as `pstack-effort` open a local server on `127.0.0.1`. Your agent can send the files and transcripts it reads to your model provider. Pull request tools use your GitHub CLI login. Review permissions and costs before starting unattended work.

[`show-me-your-work`](plugins/pstack/skills/show-me-your-work/SKILL.md) records decisions locally. Longer workflows may invoke it automatically. The log stays uncommitted by default. Review it before sharing it or adding it to a pull request.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| The skill is missing | Start a fresh session. Check `/skills` in Codex, `/plugin` in Claude Code, or the [setup notes for your tool](docs/reference.md#runtime-support). |
| The skill works by name but never runs automatically | Check [hook approval and routing settings](docs/reference.md#automatic-routing). Skills-only installs require an explicit request. |
| A role still uses the previous model | Verify that you applied the preset. [Check the active map](docs/model-routing.md#check-which-map-an-agent-uses) for a project override or an older worktree snapshot. |

## Help and contributions

- Ask [`poteto-help`](plugins/pstack/skills/poteto-help/SKILL.md) which skill fits a task, or browse the [command reference](docs/reference.md#slash-commands).
- [Report a bug](https://github.com/kong109/pstack-multiharness/issues) with your pstack version, coding tool, steps, and result. Remove sensitive information and summarize logs.
- Read [CONTRIBUTING.md](CONTRIBUTING.md) before submitting changes. Read [SECURITY.md](SECURITY.md) before reporting a vulnerability.

## Third-party skills

This fork vendors four read-only, explicitly invoked third-party skills alongside pstack's own skills. None of them modify project files or pstack's automatic routing.

- [`hyhmrright/brooks-lint`](https://github.com/hyhmrright/brooks-lint) by hyhmrright (MIT, [LICENSE-brooks-lint](LICENSE-brooks-lint)): [`brooks-audit`](plugins/pstack/skills/brooks-audit/SKILL.md) (module dependency graph, cycles, layering, testability seams, Conway's Law alignment) and [`brooks-debt`](plugins/pstack/skills/brooks-debt/SKILL.md) (six decay risks, Pain x Spread scoring, debt repayment roadmap), plus the shared framework files they reference.
- [`levnikolaevich/claude-code-skills`](https://github.com/levnikolaevich/claude-code-skills) by Lev Nikolaevich (MIT, [LICENSE-claude-code-skills](LICENSE-claude-code-skills)): [`architecture-auditor`](plugins/pstack/skills/architecture-auditor/SKILL.md) (renamed from `ln-56-architecture-auditor`; audits implemented system boundaries, component ownership, contracts, state lifecycles, and dependency structure) and [`codebase-auditor`](plugins/pstack/skills/codebase-auditor/SKILL.md) (renamed from `ln-54-codebase-auditor`; whole-codebase, code-level audit for anti-patterns, bypassed quality gates, security, dependency health, diagnosability, concurrency, and lifecycle risks).

## License

This port, including its modifications and additions, is also [MIT-licensed](LICENSE), © 2026 Michael Denyer. Original pstack © 2026 Lauren Tan; imported cursor-team-kit and thermos skills © 2026 Cursor; vendored brooks-lint skills © 2025 hyhmrright; vendored architecture-auditor and codebase-auditor skills © 2026 Lev Nikolaevich. See [LICENSE-cursor-team-kit](LICENSE-cursor-team-kit), [LICENSE-thermos](LICENSE-thermos), [LICENSE-brooks-lint](LICENSE-brooks-lint), [LICENSE-claude-code-skills](LICENSE-claude-code-skills), and [NOTICE.md](NOTICE.md).
