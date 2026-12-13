# Sheet discovery and role tags

## Find the sheet before you dispatch

The override sheet is the project sheet at `<project-root>/.pstack/models.md` when one exists. In a linked git worktree with no sheet of its own, it is the main checkout's project sheet. Otherwise it is this runtime's user sheet, such as `~/.claude/pstack-models.md` or `~/.codex/pstack-models.md`. A project sheet replaces the user sheet as a whole. If the runtime has no user sheet, the resolver falls back to `~/.agents/pstack/models.md`. Setting a user default in the live effort map updates this shared file and the configured runtime sheets together.

Run `node /path/to/poteto-mode/scripts/resolve-models.mjs --session <this session's harness> --active` to print the active sheet and every path it checked, and pass a role and its defaults after `--active` to resolve that role from the active sheet. Read the sheet this way in every session that dispatches. Do not wait for a line in `CLAUDE.md` or `AGENTS.md` to point at it, since an install may lack that line.

## Tag each spawn with its role

On Claude Code, start each `Agent` call's `description` with the role in brackets, as in `[strongest judgment] Review the parser`. Name the role as `poteto-mode`'s Models section or the calling skill's Models section writes it. For a role line that lists several names, such as `feature, refactoring`, either name works.

- Tag a delegated lead `[coordinators]` whenever it manages agents, issue order, lane monitoring or integration. Resolve `coordinators` before launch in the originating project, including for remote work. Apply both model and effort through the runtime controls. An existing chat coordinating directly keeps its model. Reserve `judgment and prose` for standalone decisions and writing.
- A helper that fits no role, such as a built-in search agent, stays untagged.
- A `poteto-agent` always has a role, so it is always tagged and takes its model from that role's line, never from a default you remember.
- A thermo-nuclear review subagent that you spawn outside a swarm is a `thermos reviewers` spawn, with the default in the **thermos** skill's Models section.
- A panel role (`arena runners`, `reduce runners`, `arena cross-judge pool`, `interrogate reviewers`) names every seat of a panel that only its skill fills. Never put a panel role's tag on a spawn of your own, and never take one entry from its line for a single reviewer. For one reviewer use `swarm workers` or `thermos reviewers`. For a verdict from several model families, load the panel's skill and let it fill every seat.
- `scripts/role-spend.mjs` reads the tag to report token spend per role, and to list a spawn that ran on a model the sheet does not give its role or that carries a panel role in a session that never loaded the panel's skill.
