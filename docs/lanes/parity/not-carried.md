# Commands not carried from Workrex

This reference lists every command from `workrex --help` in `v0.1.284-rex.2` that `lane` does not carry. See [the lane tool plan](../plan.md#commands) for the full command list and the carried commands.

`tools/lane-inventory.mjs` checks this table against `tests/fixtures/lane-parity/help/workrex.txt`. Every top-level command in `workrex.txt` other than `help` appears either here or as a carried command with its own file under `docs/lanes/parity/`. The built-in `help` subcommand from clap has no capture at the top level, under `config`, or under `remote`. The built-in `-h` and `--help` flags are optional in `## Flags` tables.

| Command | Reason | Notes |
|---|---|---|
| `dashboard` | not rebuilt | The TUI agent dashboard is unused and omitted from `lane`. |
| `sidebar` | not rebuilt | The Rex status sidebar is unused and omitted from `lane`. |
| `sandbox` | not rebuilt | Container and Lima sandbox management is unused and omitted from `lane`. |
| `setup` | covered by pstack | The pstack installer installs skills and the `lane` launcher. `lane` reads agent state from the multiplexer driver instead of status hooks. |
| `update` | covered by pstack | `lane` ships inside the pstack plugin and updates with pstack. |
| `docs` | covered by pstack | Documentation lives in the pstack repository and the `lane` skill. |
| `changelog` | covered by pstack | Release notes live in `CHANGES.md`. |
| `claude` | covered by pstack | pstack owns Claude Code integration, and `lane` cleans up trust entries during worktree removal. |
