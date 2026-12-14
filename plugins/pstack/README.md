# pstack agent skills

Use pstack in Claude Code, Codex, Pi, OpenCode, and [other coding tools](https://github.com/kong109/pstack-multiharness/blob/main/docs/reference.md#runtime-support) to investigate bugs, compare fixes, and review code. This plugin is part of [pstack-multiharness](https://github.com/kong109/pstack-multiharness#install), a fork of [Michael Denyer's port](https://github.com/michael-denyer/pstack-claude) of [Lauren Tan's pstack](https://github.com/cursor/plugins/tree/main/pstack).

## Why this fork?

Use this fork when you want the same model choices for delegated work across coding tools. For example, you can ask Claude Code to review changes whether you start in Pi or Codex. Save that choice as a preset and apply it to one project or to your configured tools. When pstack opens a new Lane worktree, it passes those choices to the child workspace.

[Compare the original, the upstream port, and this fork](https://github.com/kong109/pstack-multiharness#why-this-fork).

## Try a skill

Open a new session in a project. Ask for a walkthrough before you make changes.

```text
Use the how skill to trace one test to the code it checks.
Show the file paths and the command to rerun it. Leave files unchanged.
```

Select `/pstack:how` in Claude Code, `$pstack:how` in Codex, or `/skill:how` in Pi. For a larger task, ask `poteto-mode` to choose a workflow.

- Use `arena` to compare independent solutions or `swarm` to split work across agents.
- Use `reduce` to simplify code and verify that behavior stays the same.
- Use `interrogate` to review a diff with multiple models.
- Use `pstack-effort` to [choose a model and reasoning effort for each role](https://github.com/kong109/pstack-multiharness/blob/main/docs/model-routing.md).

## Data handling

pstack runs locally and has no telemetry. The model editor starts a local server on `127.0.0.1`. Your coding tool may send files and transcripts to your model provider. Pull request workflows use your GitHub CLI login.

## Links

- [Skills, slash commands, runtime setup, and model configuration](https://github.com/kong109/pstack-multiharness/blob/main/docs/reference.md)
- [Issues and support](https://github.com/kong109/pstack-multiharness/issues)
- [Security policy](https://github.com/kong109/pstack-multiharness/blob/main/SECURITY.md)

## License

MIT for this port and its additions, © 2026 Michael Denyer. Original pstack © 2026 Lauren Tan; imported cursor-team-kit skills © 2026 Cursor. See [NOTICE.md](https://github.com/kong109/pstack-multiharness/blob/main/NOTICE.md).
