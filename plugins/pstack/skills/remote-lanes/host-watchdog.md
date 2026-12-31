# Start the host watchdog

Use one dedicated directory `~/lanes/<run>` per host and wave, with a new lowercase ID beginning with the controller's handle prefix. Keep the controller's recurring watchdog and poller running. The host watcher observes one Rex block. It never sends terminal input.

Set `WAVE` to the controller's [ledger run ID](SKILL.md#record-milestones). Start the watcher with `PSTACK_RUN` set to that ID and the same `PSTACK_RUNS_DIR` as the host's lanes. The watcher uses the project pointer if no environment ID is set. Outside an active run it starts or reuses a Run DB named for `<run>`.

## Launch with the supervisor

As part of launching the supervisor, record the full session and block IDs from Rex, verify the agent and its process against the launch, and wait for its first heartbeat. Use the reported app name, never a model label. Bind once on that host. Start the watcher in its own tab on the same host before opening more lanes. Use the remote Node and script paths. For a POSIX host, set `watch` to the absolute path of [host-watchdog.mjs](scripts/host-watchdog.mjs) and run these commands from the controller.

```sh
rex -S "$host" run -s "$session" --focus=false --wait -- node "$watch" bind "$run" "$session" "$block" "$agent"
rex -S "$host" run -s "$session" --focus=false --label "$run-watch" --json -- env PSTACK_RUN="$WAVE" sh -c 'if [ "$(uname -s)" = Darwin ]; then exec /usr/bin/caffeinate -i node "$@"; fi; exec node "$@"' sh "$watch" watch "$run"
```

Check that binding succeeded before starting the second command. On Windows run `node "$watch" watch "$run"` directly as the second command's payload. Save the watch block ID, verify startup and check it on controller wakes. If either step fails, alert the controller and retain parent monitoring until a recorded handoff. On a host without Rex status, keep parent monitoring.

## Operation

The supervisor runs `node "$watch" beat "$run" <pending-count>` after each reconciliation. The watcher checks once a minute. A stale heartbeat (15 minutes), outstanding work and exactly one matching root program reporting `done` are necessary for a nudge. A stale working agent, missing report, waiting dialog, changed identity or uncertain delivery needs controller inspection.

The watcher records `<run>-supervisor ALERT <reason>` in its SQLite Leaf DB. Identical consecutive alerts produce one event. Inspect the event in `/pstack-monitor --run <wave-id>` or the controller's poller output. Keep unresolved alerts on the controller's watch list. Use `once` instead of `watch` for a single check with the same delivery rules.

Only the controller sets or clears `PAUSE` and requests `STOP`. The supervisor writes `FINISHED`. These files live in the run directory. A pause suspends checks. Either terminal marker ends the watcher. After an outage or replacement, retire the old watcher, verify the former supervisor has stopped and record the controller handoff. Archive the prior binding, attempt and heartbeat files before binding a replacement. Never redirect a running watcher to a new block.

## Conditional delivery

The default is alert only. Rex program status cannot certify a blank prompt. To enable nudges, append an absolute path to an owner-approved host executable after the run ID on the `watch` command. Keep this choice outside the checkout and run files. The adapter must use a harness's addressed message API with conditional delivery. Never wrap terminal typing, paste, keystrokes or screen matching. If the harness lacks that capability, omit the adapter.

The adapter receives one JSON request on stdin containing `id`, `run`, `dir`, `session`, `block`, `agent`, `pid`, `name`, the Rex report time `updated`, the heartbeat ID `heartbeat` and `message`. At delivery it must atomically verify the same live idle target and run, unchanged pending heartbeat, no stop, pause or finish marker, no draft, pending dialog, approval or queued input. Reject any uncertainty. Deduplicate on `id`. Return JSON `{"id":"<request-id>","delivered":true}` only after successful delivery. Failure, refusal or timeout alerts the controller. An attempt is reserved on disk before delivery and survives watchdog restart. Only observed work with a fresh heartbeat re-arms it.
