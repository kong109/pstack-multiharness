/** @type {import("../../../plugins/pstack/skills/lane/scripts/lib/types.mjs").ParityCase[]} */
export const cases = [
  {
    name: "path-by-handle",
    command: "path",
    setup: [["{tool}", "add", "--headless", "{prefix}-alpha"]],
    argv: ["path", "{prefix}-alpha"],
    compare: ["exit", "stdout"],
  },
  {
    name: "path-by-branch-when-handle-differs",
    command: "path",
    setup: [
      ["{tool}", "add", "--headless", "--name", "{prefix}-custom", "{prefix}-feat-branch"],
    ],
    argv: ["path", "{prefix}-feat-branch"],
    compare: ["exit", "stdout"],
  },
  {
    name: "path-handle-before-branch",
    command: "path",
    setup: [
      ["{tool}", "add", "--headless", "--name", "{prefix}-h1", "{prefix}-shared"],
      ["{tool}", "add", "--headless", "--name", "{prefix}-shared", "{prefix}-b2"],
    ],
    argv: ["path", "{prefix}-shared"],
    compare: ["exit", "stdout"],
  },
  {
    name: "path-main-worktree",
    command: "path",
    setup: [],
    argv: ["path", "main"],
    compare: ["exit", "stdout"],
  },
  {
    name: "path-missing-worktree",
    command: "path",
    setup: [],
    argv: ["path", "{prefix}-nonexistent"],
    compare: ["exit"],
  },
  {
    name: "path-missing-arg",
    command: "path",
    setup: [],
    argv: ["path"],
    compare: ["exit"],
  },
  {
    name: "path-remote-refusal",
    command: "path",
    setup: [["{tool}", "add", "--remote", "{host}", "--background", "{prefix}-rem-path"]],
    argv: ["path", "{prefix}-rem-path"],
    compare: ["exit"],
  },
];
