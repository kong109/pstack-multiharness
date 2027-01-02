---
name: pstack-monitor
description: Opens a read-only replay of a pstack run. Use /pstack-monitor to follow live agents, inspect failures and pull requests, or export an offline Workgraph HTML file.
---

# Pstack monitor

Run [serve.mjs](scripts/serve.mjs) with Node 22.5 or newer with SQLite enabled. Stay in the caller's working directory. The monitor reads the [local ledger](../poteto-mode/references/ledger.md) without contacting a model.

1. Run `node <absolute skill path>/scripts/serve.mjs` in the background. Pass the user's flags. Translate a positional run ID to `--run <id>`.
2. Open the URL after `PSTACK_MONITOR_READY` and give the user the full link, including its query string. Keep the server running. It listens on 127.0.0.1 and reuses the project's server while that runs the same version. After an upgrade it opens a second port, so always give the printed link. Use `--port 0` for a separate instance.
3. Name the selected run and scope. The monitor starts at the calling agent, including its descendants. Use **Full run** to zoom out. The run selector switches runs.
4. Read the lanes at the top first. Each has one row with its step, its age and its last activity, and those that need the user come first. Select a row to open that lane on the map, with its question and its current change. **Alerts** lists everything that waits for the user. A note under the time slider names a lane or host that did not answer.
5. Drag the time slider back or press **Play**. Space toggles playback, and `[` and `]` jump between milestones such as an opened PR, a failed gate or a landing. **Skip quiet times** shortens a long run. **LIVE** catches up after a pause. Times are in the browser's time zone.
6. Click a dot on the map, or focus the map and use the arrow keys, to keep its lane, issue, PR, state and writer open. Select an agent or event to inspect it. **Tool calls** adds the calls that succeeded, which the page leaves out at first. **Copy CLI** copies text only.

## Choose a run

- Use `--agent <id>` to override `PSTACK_AGENT_ID` or the nearest `.pstack/run.json` at any depth.
- Use `--run <id>` to override `PSTACK_RUN` or the pointer. Outside a run, the monitor prefers an active run, then the latest matching run.
- Use `--runs-dir <path>` for another ledger store and `--repo <owner/name>` to filter the run list.
- Open the run that launched your lanes to see them together. It includes the latest tackle run of each lane, so issues in different lanes show in work at the same time. While a page shows an active run, the monitor copies the tackle runs of remote lanes into the local ledger and refreshes PR results from GitHub every two minutes. It changes nothing on the remote hosts. A tackle run ends when its landing PR merges, whoever merges it. Use `--no-refresh` to stay offline.
- Include plain sessions with `--all`. Use `--since <ISO date or timestamp>` to start replay later. Counts remain cumulative. Hourly usage appears at the end of its hour.

## Export offline

Warn before sharing. The HTML contains pull request titles, local paths, and scrubbed forensic details.

Select **Export HTML** to download the selected scope. For `/pstack-monitor --export <path>` or when loopback is unavailable, run `node <absolute skill path>/scripts/serve.mjs --export <new-file.html>` with the same selection flags. Give the user the file path. This command exits without starting a server. The file replays offline.
