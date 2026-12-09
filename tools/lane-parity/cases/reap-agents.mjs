/** @type {import("../../../plugins/pstack/skills/lane/scripts/lib/types.mjs").ParityCase[]} */
export const cases = [
  {
    name: "reap-agents-empty-default",
    command: "reap-agents",
    setup: [],
    argv: ["reap-agents"],
    compare: ["exit", "stdout"],
  },
  {
    name: "reap-agents-empty-hours",
    command: "reap-agents",
    setup: [],
    argv: ["reap-agents", "--hours", "1"],
    compare: ["exit", "stdout"],
  },
  {
    name: "reap-agents-force-lane-only",
    command: "reap-agents",
    setup: [],
    argv: ["reap-agents", "--force", "--hours", "1"],
    compare: ["exit", "stdout"],
  },
];
