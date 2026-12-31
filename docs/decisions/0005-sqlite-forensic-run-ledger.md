# 0005. Per-agent SQLite Leaf DBs as the canonical local run store

Status: accepted, 2026-12-31

## Context

pstack runs span nested subagents, foreign-harness panes, and remote lanes across macOS, Linux, and Windows hosts. Prior telemetry was scattered across harness transcripts, ephemeral `pane-agent` run folders deleted on close, plain-text `~/lanes/*.status` files, `~/.agents/tackle/*.json` round artifacts, and per-task `decisions.tsv` logs.

An earlier draft proposed per-writer append-only JSONL files limited to high-level agent launches, hourly token totals, and pull request links, excluding shell commands, tool errors, and hook failures. Two problems surfaced during review. First, forensic debugging of failed runs requires tool calls, errors, hook failures, issue synopses, and decisions in one queryable store at every parent level. Second, supporting live monitoring alongside post-run replay with four separate local trail formats creates permanent dual-write drift.

## Decision

Every pstack run writes structured forensic data to per-agent SQLite Leaf DBs and merges them upward recursively into parent and root Run DBs.

1. **Storage and upward merge.** Each agent writes its own immutable Leaf DB at `~/.agents/pstack/runs/<run-id>/leaves/<agent-id>.sqlite` using built-in `node:sqlite` (`DatabaseSync`, Node 22.5 or newer, degrading with one warning on Node 20 without blocking launches). When a child wraps up, its parent merges the child's database upward into `agents/<parent-id>.sqlite` and up to `run.sqlite` via idempotent `ATTACH DATABASE` upserts. Worktrees carry only git-ignored `.pstack/run.json` plus an allowlisted `.pstack/leaves/<agent-id>.sqlite` drop-box for sandboxed runtimes such as Codex `workspace-write`, which the parent drains before worktree removal.
2. **Forensic depth and secret redaction.** Leaf DBs record the agent tree, 4-bucket `model x effort` token spend (keeping `input`, `output`, `cache_read`, and `cache_write` separate and `NULL` when unreported), every tool call, errors, hook executions and failures, issue synopses, pull request links, decisions, tackle rounds, and lane status events. A redaction pass strips secret patterns and caps preview text before insert; full prompts and file reads remain in harness transcripts linked by path and offset.
3. **Hybrid capture and pluggable adapters.** Zero-lag lifecycle hooks (`SessionStart`, `Stop`, hook-failure wrappers, and in-process extension hooks on Pi, OpenCode, and OMP) plus pstack scripts write lifecycle and hook-failure events directly. An incremental byte-offset transcript tailer reads tool calls, errors, and deduplicated tokens across a pluggable `HarnessAdapter` interface covering Claude Code, Codex, Antigravity, Pi, OpenCode, OMP, Muse, and Grok without paying per-tool shell hook latency (critical on Windows where PowerShell hooks cost several seconds per call).
4. **Automatic run scope.** Every pstack `SessionStart` (or first pstack script on hookless harnesses) opens a run or joins an inherited parent run. Workflow tags distinguish pstack skills from plain sessions, and idle empty sessions auto-prune.
5. **Remote sync without changing `kong109/lane`.** ADR 0004 remains in effect. Remote hosts stream compact incremental row deltas (`export-delta --since <cursor>`) for live monitoring and pull finalized leaf snapshots before `lane remove` over `lane` v1's existing `driver.exec`. Unreachable hosts report their last-sync timestamp explicitly.
6. **Single canonical local store.** All per-run local trails consolidate into the Run DB. `/show-me-your-work` writes decisions to SQLite and exports sanitized `decisions.tsv` tables on demand. `/tackle` and `/remote-lanes` migrate their state to SQLite and retire `~/.agents/tackle/*.json` and `~/lanes/*.status`. Cross-run repository state (pull requests, CI gates, reviews, and `flake.mjs` issues) remains canonical on GitHub and is cached read-only in the Run DB.
7. **Unified read-only DVR `/pstack-monitor`.** One strictly read-only loopback skill (`GET`, `SSE`, and HTML export only) launches from any agent nesting level, replays a run from `0:00` up to now before snapping into live SSE updates, offers copyable CLI commands on alerts, and exports a zero-network standalone Workgraph HTML snapshot.

## Consequences

- Hosts running Node 20 receive one warning and skip SQLite telemetry until upgraded to Node 22.5 or newer; CI already runs Node 24.
- `lane-map-status.mjs`, `worktree-audit.mjs`, and `.git/info/exclude` allowlist `.pstack/run.json` and `.pstack/leaves/` so sandbox drop-boxes never block worktree cleanup.
- Existing skills (`show-me-your-work`, `tackle`, and `remote-lanes`) migrate in sequenced units and delete their redundant local file stores instead of maintaining permanent dual writes.
- `/pstack-monitor` replaces a separate `/pstack-workgraph` slash command; static Workgraph HTML ships as its built-in export mode.
- Adding a future harness requires one `HarnessAdapter` module and one trimmed fixture with no core ledger or UI changes.
