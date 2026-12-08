# 0003. The lane tool ships inside the pstack plugin

Status: accepted, 2026-12-07

## Context

Workrex is a separate program with its own version. A change to it needs a release, a tag, and an update on each machine, and the skills that call it can run against a different version from the one they were written for.

People also type the command by hand, outside any agent, so it has to be on `PATH`.

Only two of the builds can install a second plugin from this repo. The others are wired to the one pstack plugin.

## Decision

The lane tool is a walled-off part of the pstack plugin: its own skill folder, its own scripts, its own tests. It edits no upstream-owned file. It is a plain Node program that runs without pstack loaded.

pstack's setup writes a small launcher onto `PATH` once per machine. The launcher runs the copy inside the newest pstack install on that machine. `lane --version` reports which copy ran.

## Consequences

- Updating pstack updates the command. The tool has no release, tag, or update step of its own.
- The command a person types and the skills that call it are always the same version.
- The tool cannot be pinned or rolled back apart from pstack.
- A broken pstack update breaks the hand-typed command too.
- The tool's files exist only in this port, so they have no entry in `tools/forks.json`. The interview that led to this record said they would be declared there. The sync check fails on an entry for a path that is not a fork, so they are not.
- Node ships no YAML parser and the plugin has no install step, so the tool carries one vendored parser.
- Every machine needs Node. A compiled binary would start about 25 ms sooner, which is not worth a build for three operating systems.
