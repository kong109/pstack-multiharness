/** @type {import("../../../plugins/pstack/skills/lane/scripts/lib/types.mjs").ParityCase[]} */
export const cases = [
  {
    name: "resurrect-empty-repo",
    command: "resurrect",
    setup: [],
    argv: ["resurrect"],
    compare: ["exit", "stdout"],
  },
  {
    name: "resurrect-dry-run-empty-repo",
    command: "resurrect",
    setup: [],
    argv: ["resurrect", "--dry-run"],
    compare: ["exit", "stdout"],
  },
  {
    name: "resurrect-dry-run-with-headless-worktree",
    command: "resurrect",
    setup: [["{tool}", "add", "--headless", "{prefix}-wt"]],
    argv: ["resurrect", "--dry-run"],
    compare: ["exit", "stdout"],
  },
  {
    name: "resurrect-with-headless-worktree",
    command: "resurrect",
    setup: [["{tool}", "add", "--headless", "{prefix}-wt"]],
    argv: ["resurrect"],
    compare: ["exit", "stdout"],
  },
];
