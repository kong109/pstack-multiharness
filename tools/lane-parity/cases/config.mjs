/** @type {import("../../../plugins/pstack/skills/lane/scripts/lib/types.mjs").ParityCase[]} */
export const cases = [
  {
    name: "config-path-exit",
    command: "config",
    setup: [],
    argv: ["config", "path"],
    compare: ["exit"],
  },
  {
    name: "config-path-stdout",
    command: "config",
    setup: [],
    argv: ["config", "path"],
    compare: ["exit", "stdout"],
    expectedDifference: "lane stores user config under lane/config.yaml instead of workrex/config.yaml",
  },
  {
    name: "config-reference-exit",
    command: "config",
    setup: [],
    argv: ["config", "reference"],
    compare: ["exit"],
  },
  {
    name: "config-reference-stdout",
    command: "config",
    setup: [],
    argv: ["config", "reference"],
    compare: ["exit", "stdout"],
    expectedDifference: "lane prints the .lane.yaml reference without dropped Workrex keys",
  },
];
