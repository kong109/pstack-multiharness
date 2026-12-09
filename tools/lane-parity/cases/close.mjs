/** @type {import("../../../plugins/pstack/skills/lane/scripts/lib/types.mjs").ParityCase[]} */
export const cases = [
  {
    name: "close-nonexistent-exit",
    command: "close",
    setup: [],
    argv: ["close", "{prefix}-missing"],
    compare: ["exit"],
  },
  {
    name: "close-main-worktree-refused",
    command: "close",
    setup: [],
    argv: ["close"],
    compare: ["exit"],
  },
  {
    name: "close-headless-refused",
    command: "close",
    setup: [["{tool}", "add", "--headless", "{prefix}-headless"]],
    argv: ["close", "{prefix}-headless"],
    compare: ["exit"],
  },
  {
    name: "close-open-window",
    command: "close",
    setup: [["{tool}", "add", "--background", "{prefix}-open"]],
    argv: ["close", "{prefix}-open"],
    compare: ["exit", "worktrees", "branches", "session"],
  },
  {
    name: "close-already-closed-refused",
    command: "close",
    setup: [
      ["{tool}", "add", "--background", "{prefix}-closed"],
      ["{tool}", "close", "{prefix}-closed"],
    ],
    argv: ["close", "{prefix}-closed"],
    compare: ["exit"],
  },
  {
    name: "close-remote-refused",
    command: "close",
    setup: [["{tool}", "add", "--remote", "{host}", "--background", "{prefix}-remote"]],
    argv: ["close", "{prefix}-remote"],
    compare: ["exit"],
  },
];
