/** @type {import("../../../plugins/pstack/skills/lane/scripts/lib/types.mjs").ParityCase[]} */
export const cases = [
  {
    name: "status empty repository prints no active agents",
    command: "status",
    setup: [],
    argv: ["status"],
    compare: ["exit", "stdout"],
  },
  {
    name: "status json empty repository",
    command: "status",
    setup: [],
    argv: ["status", "--json"],
    compare: ["exit", "json"],
    expectedDifference: "lane includes unreachable array instead of Workrex hook-file diagnostics",
  },
  {
    name: "status all empty repository",
    command: "status",
    setup: [],
    argv: ["status", "--all"],
    compare: ["exit", "stdout"],
  },
  {
    name: "status git empty repository",
    command: "status",
    setup: [],
    argv: ["status", "--git"],
    compare: ["exit", "stdout"],
  },
  {
    name: "status unknown target exits 1",
    command: "status",
    setup: [],
    argv: ["status", "{prefix}missing"],
    compare: ["exit"],
  },
  {
    name: "status unknown target json exits 1",
    command: "status",
    setup: [],
    argv: ["status", "--json", "{prefix}missing"],
    compare: ["exit", "json"],
    expectedDifference: "lane includes unreachable array instead of Workrex hook-file diagnostics",
  },
  {
    name: "status all with positional target exits 2",
    command: "status",
    setup: [],
    argv: ["status", "--all", "{prefix}a"],
    compare: ["exit"],
  },
  {
    name: "status remote lane on host",
    command: "status",
    setup: [
      ["{tool}", "add", "--background", "--agent", "stub", "--remote", "{host}", "{prefix}-remote"],
    ],
    argv: ["status", "{prefix}-remote"],
    compare: ["exit"],
  },
];
