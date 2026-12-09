/** @type {import("../../../plugins/pstack/skills/lane/scripts/lib/types.mjs").ParityCase[]} */
export const cases = [
  {
    name: "remote-bare-exit",
    command: "remote",
    setup: [],
    argv: ["remote"],
    compare: ["exit"],
  },
  {
    name: "remote-list-exit",
    command: "remote",
    setup: [],
    argv: ["remote", "list"],
    compare: ["exit"],
  },
  {
    name: "remote-list-json",
    command: "remote",
    setup: [],
    argv: ["remote", "list", "--json"],
    compare: ["exit", "json"],
  },
  {
    name: "remote-logs-empty",
    command: "remote",
    setup: [],
    argv: ["remote", "logs", "{prefix}box"],
    compare: ["exit", "stdout"],
  },
  {
    name: "remote-doctor-host",
    command: "remote",
    setup: [],
    argv: ["remote", "doctor", "{host}"],
    compare: ["exit"],
  },
  {
    name: "remote-gc-dry-run-host",
    command: "remote",
    setup: [],
    argv: ["remote", "gc", "--dry-run", "{host}"],
    compare: ["exit"],
  },
  {
    name: "remote-gc-applied-host",
    command: "remote",
    setup: [],
    argv: ["remote", "gc", "{host}"],
    compare: ["exit"],
  },
];
