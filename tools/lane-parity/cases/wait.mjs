/** @type {import("../../../plugins/pstack/skills/lane/scripts/lib/types.mjs").ParityCase[]} */
export const cases = [
  {
    name: "wait-unknown-target",
    command: "wait",
    setup: [],
    argv: ["wait", "{prefix}-missing"],
    compare: ["exit", "stdout"],
  },
  {
    name: "wait-timeout-local",
    command: "wait",
    setup: [["{tool}", "add", "-b", "--agent", "stub", "{prefix}-wt1"]],
    argv: ["wait", "--timeout", "1", "{prefix}-wt1"],
    compare: ["exit", "stdout"],
  },
  {
    name: "wait-any-timeout-local",
    command: "wait",
    setup: [
      ["{tool}", "add", "-b", "--agent", "stub", "{prefix}-wt1"],
      ["{tool}", "add", "-b", "--agent", "stub", "{prefix}-wt2"],
    ],
    argv: ["wait", "--any", "--timeout", "1", "{prefix}-wt1", "{prefix}-wt2"],
    compare: ["exit", "stdout"],
  },
  {
    name: "wait-status-working-timeout-local",
    command: "wait",
    setup: [["{tool}", "add", "-b", "--agent", "stub", "{prefix}-wt1"]],
    argv: ["wait", "--status", "working", "--timeout", "1", "{prefix}-wt1"],
    compare: ["exit", "stdout"],
  },
  {
    name: "wait-remote-timeout",
    command: "wait",
    setup: [["{tool}", "add", "-b", "--remote", "{host}", "--agent", "stub", "{prefix}-rwt1"]],
    argv: ["wait", "--timeout", "1", "{prefix}-rwt1"],
    compare: ["exit", "stdout"],
  },
];
