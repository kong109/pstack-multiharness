# 0004. Depend on a tagged lane release

Status: accepted, 2026-12-11. Supersedes [0003](0003-lane-ships-inside-the-plugin.md).

## Context

The [lane tool](https://github.com/kong109/lane) now has its own releases, installers, and CI. The pstack copy tied tool updates to plugin releases and required pstack to carry the tool's implementation and tests.

## Decision

Store the supported release tag in [the lane skill](../../plugins/pstack/skills/lane/release-tag). Use the stand-alone installers to install that release. Keep an existing pinned install and leave user-managed launchers alone.

The pane and verification scripts discover the installed API through `lane --api-path`. They accept the pinned release and later releases that expose API version 1.

## Consequences

The plugin ships the skills and release integration. Each host installs the tool independently. Raising the pin is a pstack change. Tool implementation, installation, and release verification belong in the lane repository.
