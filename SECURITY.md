# Security

Keep vulnerability details out of public issues. For a problem specific to this fork, ask [the fork maintainer](https://github.com/kong109) for a private reporting channel before sharing details. GitHub private vulnerability reporting is currently disabled for this repository.

For a problem in the upstream Claude Code port, use [the upstream maintainer's private reporting form](https://github.com/michael-denyer/pstack-claude/security/advisories/new).

The skill tree, the hooks, the vendored bun scripts under `plugins/pstack/skills/poteto-mode/scripts`, and the CI workflows are all in scope. Anything that makes an agent run a command the user did not intend, exfiltrate a secret, or reach outside the repository it was pointed at counts, as does a supply-chain weakness in how this repository pins and installs its own dependencies. Findings in Claude Code itself belong to Anthropic, and findings in the upstream project this repository syncs from belong upstream.

Only the latest release on `main` receives fixes. Plugin auto-update installs by version number, so a fix ships as a new release rather than as a patch to an older one, and there are no maintained release branches to back-port to.
