# Sheet discovery and role tags

## Find the sheet before you dispatch

The override sheet is the project sheet at `<project-root>/.pstack/models.md` when one exists. In a linked git worktree with no sheet of its own, it is the main checkout's project sheet. Otherwise it is this runtime's user sheet, such as `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/pstack-models.md` or `~/.codex/pstack-models.md`. A project sheet replaces the user sheet as a whole. If the runtime has no user sheet, the resolver falls back to `~/.agents/pstack/models.md`. Setting a user default in the live effort map updates this shared file and the configured runtime sheets together.

Run `node /path/to/poteto-mode/scripts/resolve-models.mjs --session <this session's harness> --active` to print the active sheet and every path it checked, and pass a role and its defaults after `--active` to resolve that role from the active sheet. Read the sheet this way in every session that dispatches. Do not wait for a line in `CLAUDE.md` or `AGENTS.md` to point at it, since an install may lack that line.

## New lane workspaces

For each new poteto-mode lane, run `node /path/to/poteto-mode/scripts/lane-map.mjs --session <parent harness> add <lane arguments>` from the launching checkout. Keep the same profile, brief and placement flags. The [launcher](../scripts/lane-map.mjs) supplies a one-time setup hook for local and remote lanes. Keep hooks enabled. If setup fails, stop and report the error. Use ordinary Lane commands to monitor, reopen or remove the workspace.

The child gets a Git-ignored snapshot of the effective parent roles and default effort in `.pstack/models.md` before the agent starts. Nested launches use their immediate parent’s current map. Later parent edits leave running children alone. The launch profile still controls the child itself. A plain `lane add` has no pstack handoff.

During an active [run](ledger.md), the launcher also installs a Git-ignored `.pstack/run.json` that identifies the child and its parent. Set `PSTACK_ROLE=coordinators` on the launch command for a delegated lead. The controller records the lane handle, host, worktree, and model and effort flags from the launch profile. Keep the lane until the controller has drained any sandbox writes in `.pstack/leaves/`.

## Tag each spawn with its role

For [pane and T3 launches](foreign-harness.md), pass the role name with `--role`, without brackets. Add `--issue N` or `--pr N` for numbered work. On a pane launch, pass `--sheet-model` and `--sheet-effort` when you know the sheet values. The ledger keeps those values separate from the requested `--model` and `--effort` and the values the transcript reports.

On Claude Code, start each `Agent` call's `description` with the role in brackets, as in `[strongest judgment] Review the parser`. Name the role as `poteto-mode`'s Models section or the calling skill's Models section writes it. For a role line that lists several names, such as `feature, refactoring`, either name works.

- Tag a delegated lead `[coordinators]` whenever it manages agents, issue order, lane monitoring or integration. Resolve `coordinators` before launch in the originating project, including for remote work. Apply both model and effort through the runtime controls. An existing chat coordinating directly keeps its model. Reserve `judgment and prose` for standalone decisions and writing.
- A helper that fits no role, such as a built-in search agent, stays untagged.
- A `poteto-agent` always has a role, so it is always tagged and takes its model from that role's line, never from a default you remember.
- A thermo-nuclear review subagent that you spawn outside a swarm is a `thermos reviewers` spawn, with the default in the **thermos** skill's Models section.
- For a decision trail, [show-me-your-work](../../show-me-your-work/SKILL.md#cross-model-review-of-the-trail) owns `[trail reviewer pool]`. It runs one reviewer from a different family, in pool order. Older maps inherit the same sheet's Arena cross-judge choices under the trail tag. If no eligible seat works, report `BLOCKED`.
- A panel role (`arena runners`, `reduce runners`, `arena cross-judge pool`, `interrogate reviewers`) names every seat of a panel that only its skill fills. Never put a panel role's tag on a spawn of your own, and never take one entry from its line for a single reviewer. For one reviewer use `swarm workers` or `thermos reviewers`. For a verdict from several model families, load the panel's skill and let it fill every seat.
- For one independent review of a pull request, pick the line of those two whose model family differs from the family of the agent that wrote the change. A reviewer from the writer's family is not a second opinion. When both lines match the writer's family, load the **interrogate** skill, or ask the operator to change a line. Load **interrogate** as well when the change touches an area that the project's house rules name as high-risk.
- `scripts/role-spend.mjs` reads the tag to report token spend per role, and to list a spawn that ran on a model the sheet does not give its role or that carries a panel role in a session that never loaded the panel's skill.
