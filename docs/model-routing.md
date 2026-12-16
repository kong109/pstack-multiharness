# Choose models and reasoning effort for pstack agents

A **model map** tells pstack which model to use when it delegates a job. Each job has a role, such as coordinator or reviewer. You can start a session in Codex, have a coordinator plan the work, and ask Claude Code to review the result. Changing the map leaves your current session's model alone.

[Install pstack](../README.md#install) in your coding tool first. To delegate across tools, install and sign in to each CLI you want to use. Check the [requirements for running another CLI](../plugins/pstack/skills/poteto-mode/references/foreign-harness.md) before assigning it a role.

## Set your first map

1. Open a session in the project you want to configure. Ask the agent to open `pstack-effort`. In Claude Code, enter `/pstack:pstack-effort`. In Codex, pick `$pstack:pstack-effort` from the skill picker.
2. Open the local link the agent gives you. Keep the editor process running while you work. The page uses Node.js on `127.0.0.1` to read and write your settings.
3. Pick a role and click **ⓘ** to see when pstack uses it, what the agent should return, and how much reasoning the job needs. Choose a provider, model, harness (the CLI that runs it), and effort level.
4. Select **Apply map**. Review the changed roles and file paths, then choose **Set user default** for this machine or **Set project map** for this repository. The editor backs up each replaced file with a `.bak` suffix.

For example, give **Coordinators** a strong reasoning model at high effort if they need to divide work across branches and reconcile conflicting results. Keep routine edits on a faster model. If you only want to try a different review model, change **Thermos reviewers**. That one choice applies to both parallel reviews.

## Choose an independent trail reviewer

**Trail reviewer pool** controls who checks the decision log against the run transcript in `show-me-your-work`. Put your preferred reviewer first and include at least two model families. Only one reviewer runs. A different version, effort setting or harness for the worker's family cannot provide an independent review.

Older maps use their **Arena cross-judge pool** until you save a separate trail pool. An explicit trail pool replaces that fallback. If the worker's family is unknown, neither pool exists, or no eligible reviewer can run with the required permissions, the agent records `BLOCKED` and explains why under **Attention**. It cannot substitute an example model or describe the trail as reviewed.

## Save a preset or change a default

A **preset** is a named copy of your settings. Saving or overwriting one leaves the active map unchanged. To use a saved preset, select it at the top of the editor, check the rows, and choose **Apply map**.

| Goal | Action | Where it takes effect |
| --- | --- | --- |
| Reuse a configuration across repositories | **Save & manage** → name a user preset | `~/.agents/pstack/presets/` |
| Keep a preset with one project | **Save & manage** → name a project preset | `.pstack/presets/` in the open project |
| Replace a preset | **Overwrite** → confirm its name and scope | The selected preset only |
| Remove a user preset | Delete it in **Save & manage** and confirm | The saved copy only |
| Use the same roles across configured tools | **Apply map** → **Set user default** | The shared map and configured harness files on this machine |
| Override the default for one repository | **Apply map** → **Set project map** | `.pstack/models.md` in the open project |

A project map replaces the **whole** user map. Projects without an override pick up changes to the user default. If you use multiple machines, apply the default on each machine. Creating a new Lane workspace has [separate inheritance rules](#how-child-workspaces-inherit-a-map).

## Check which map an agent uses

When pstack delegates work, its [resolver](../plugins/pstack/skills/poteto-mode/scripts/resolve-models.mjs) takes the first file it finds in this order.

1. `.pstack/models.md` in the current worktree.
2. `.pstack/models.md` in the main Git checkout, if different.
3. The launching tool's [user file](../plugins/pstack/skills/setup-pstack/references/runtimes.md), such as `~/.codex/pstack-models.md` or `~/.claude/pstack-models.md`.
4. The shared user file at `~/.agents/pstack/models.md`.

With no file, pstack uses the role defaults for the tool. Some tools, including GitHub Copilot, need you to choose models with `setup-pstack` first.

To diagnose an unexpected choice, run these commands from a clone of this repository. Replace the example path with your target checkout and `codex` with the CLI that delegates the work.

```shell
project=/path/to/your/project
resolver=plugins/pstack/skills/poteto-mode/scripts/resolve-models.mjs
node "$resolver" --session codex --active --cwd "$project"
node "$resolver" --session codex --active --cwd "$project" coordinators
```

The first command prints the selected path, scope, and paths checked. The second shows the model and effort for a configured role. If the role has no entry, the standalone command needs a fallback model. See the [role routing reference](../plugins/pstack/skills/poteto-mode/references/role-routing.md) for the defaults a workflow supplies.

## Read a role entry

The editor writes entries as `model[->harness][@effort]`. For example, these two rows assign different jobs to the same model through two tools.

```text
coordinators: opus@high
thermos reviewers: opus->agy@medium
```

The first row uses Claude Code. The second uses Antigravity's model pool. Use only combinations your account can access. The [harness catalog](../plugins/pstack/skills/poteto-mode/scripts/harnesses.json) lists supported providers and effort controls. If you omit the effort, pstack uses the map's default when the tool supports it. See [editor options](../plugins/pstack/skills/pstack-effort/SKILL.md#editing-the-map) for panel sizes, aliases, and older maps.

## How child workspaces inherit a map

A Git worktree gives an agent its own working directory and branch. When pstack creates a fresh local or remote worktree through its [Lane launcher](../plugins/pstack/skills/poteto-mode/references/role-routing.md#new-lane-workspaces), it takes a snapshot of the parent's roles and default effort before the child starts.

- The child uses that snapshot for its own delegated work. The Lane agent profile controls which agent starts the session.
- pstack writes the snapshot to `.pstack/models.md` and checks that Git ignores it. An existing or tracked map blocks installation to protect that file.
- A nested workspace inherits its immediate parent's map. Existing workspaces keep their snapshots when you change the parent.
- A standalone `lane add` skips pstack's snapshot step. A linked worktree can still read the main checkout's map through the normal lookup order.

For setup and cleanup, see the [Lane guide](../plugins/pstack/skills/lane/SKILL.md). For the broader workflow, see [how parallel coding agents work](../README.md#how-parallel-coding-agents-work).
