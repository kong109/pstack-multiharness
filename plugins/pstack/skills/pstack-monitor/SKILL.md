---
name: pstack-monitor
description: Opens a read-only replay of a pstack run. Use /pstack-monitor to follow live agents, inspect failures and pull requests, or export an offline Workgraph HTML file.
---

# Pstack monitor

Run [serve.mjs](scripts/serve.mjs) with Node 22.5 or newer with SQLite enabled. Stay in the caller's working directory. The monitor reads the [local ledger](../poteto-mode/references/ledger.md) without contacting a model or GitHub.

1. Run `node <absolute skill path>/scripts/serve.mjs` in the background. Pass the user's flags. Translate a positional run ID to `--run <id>`.
2. Open the URL after `PSTACK_MONITOR_READY` and give the user the full link, including its query string. Keep the server running. It listens on 127.0.0.1 and reuses the project's server. Use `--port 0` for a separate instance.
3. Name the selected run and scope. The monitor starts at the calling agent, including its descendants. Use **Full run** to zoom out. The run selector switches runs.
4. Drag the time slider back or press **Play** on a finished run. Space toggles playback. **LIVE** catches up after a pause. Select an agent, PR, or event to inspect it. **Copy CLI** copies text only.

## Choose a run

- Use `--agent <id>` to override `PSTACK_AGENT_ID` or the nearest `.pstack/run.json` at any depth.
- Use `--run <id>` to override `PSTACK_RUN` or the pointer. Outside a run, the monitor prefers an active run, then the latest matching run.
- Use `--runs-dir <path>` for another ledger store and `--repo <owner/name>` to filter the run list.
- Include plain sessions with `--all`. Use `--since <ISO date or timestamp>` to start replay later. Counts remain cumulative. Hourly usage appears at the bucket's last recorded update.

## Export offline

Warn before sharing. The HTML contains pull request titles, local paths, and scrubbed forensic details.

Select **Export HTML** to download the selected scope. For `/pstack-monitor --export <path>` or when loopback is unavailable, run `node <absolute skill path>/scripts/serve.mjs --export <new-file.html>` with the same selection flags. Give the user the file path. This command exits without starting a server. The file replays offline.
