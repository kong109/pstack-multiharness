# 0001. One lane contract, three drivers in v1

Status: accepted, 2026-12-07

## Context

Workrex ran lanes only through Rex. pstack runs under Rex, tuios, herdr, and tmux. tuios and herdr can each start an agent on another machine and report whether it is working, blocked, or done. tmux can do neither.

A Rex-only lane tool would have been the fastest way to retire Workrex. It would also have written Rex into the center of a tool that runs under four multiplexers.

## Decision

The lane tool defines a lane without naming a multiplexer. Each multiplexer gets a driver that implements one contract. Rex, tuios, and herdr drivers all ship before Workrex retires. tmux gets a driver too, for lanes on the local machine only. It refuses a lane on another host with a message.

A lane opens in the multiplexer its coordinator sits in. `--mux` overrides that. If that multiplexer has no server on the target host, the command refuses and lists the ones that do.

## Consequences

- Workrex retires later, after three drivers pass on every host instead of one.
- Every host needs a tuios server and a herdr server as well as a Rex server.
- herdr has no event stream, so its driver polls where the others subscribe.
- The same command can open a lane in a different application, depending on where it was typed.
- `pane-agent.mjs` already has a per-multiplexer table for local panes. It moves onto the drivers, so the repo keeps one multiplexer layer.
