/** @type {import("../../../plugins/pstack/skills/lane/scripts/lib/types.mjs").ParityCase[]} */
export const cases = [
  {
    name: "rename-worktree-keeps-branch",
    command: "rename",
    setup: [["{tool}", "add", "--headless", "{prefix}-old"]],
    argv: ["rename", "{prefix}-old", "{prefix}-new"],
    compare: ["exit", "stdout", "worktrees", "branches"],
  },
  {
    name: "rename-with-branch-flag",
    command: "rename",
    setup: [["{tool}", "add", "--headless", "{prefix}-oldb"]],
    argv: ["rename", "--branch", "{prefix}-oldb", "{prefix}-newb"],
    compare: ["exit", "stdout", "worktrees", "branches"],
  },
  {
    name: "rename-with-short-b-flag",
    command: "rename",
    setup: [["{tool}", "add", "--headless", "{prefix}-olds"]],
    argv: ["rename", "-b", "{prefix}-olds", "{prefix}-news"],
    compare: ["exit", "stdout", "worktrees", "branches"],
  },
  {
    name: "rename-same-handle-with-branch-flag",
    command: "rename",
    setup: [
      ["{tool}", "add", "--headless", "--name", "{prefix}-same", "{prefix}-orig-branch"],
    ],
    argv: ["rename", "-b", "{prefix}-same", "{prefix}-same"],
    compare: ["exit", "stdout", "worktrees", "branches"],
  },
  {
    name: "rename-with-live-session",
    command: "rename",
    setup: [["{tool}", "add", "--background", "{prefix}-live"]],
    argv: ["rename", "{prefix}-live", "{prefix}-live-renamed"],
    compare: ["exit", "stdout", "worktrees", "branches", "session"],
    expectedDifference: {
      os: "win32",
      reason:
        "On a Windows host, `lane rename` refuses with exit code 1 before changing anything when the lane's session or any of its extra windows is alive",
    },
  },
  {
    name: "rename-refuses-same-handle-without-branch",
    command: "rename",
    setup: [["{tool}", "add", "--headless", "{prefix}-noop"]],
    argv: ["rename", "{prefix}-noop", "{prefix}-noop"],
    compare: ["exit", "worktrees", "branches"],
  },
  {
    name: "rename-refuses-main-worktree",
    command: "rename",
    setup: [],
    argv: ["rename", "main", "{prefix}-not-main"],
    compare: ["exit", "worktrees", "branches"],
  },
  {
    name: "rename-refuses-not-found",
    command: "rename",
    setup: [],
    argv: ["rename", "{prefix}-missing", "{prefix}-dest"],
    compare: ["exit"],
  },
  {
    name: "rename-refuses-handle-collision",
    command: "rename",
    setup: [
      ["{tool}", "add", "--headless", "{prefix}-one"],
      ["{tool}", "add", "--headless", "{prefix}-two"],
    ],
    argv: ["rename", "{prefix}-one", "{prefix}-two"],
    compare: ["exit", "worktrees", "branches"],
  },
  {
    name: "rename-refuses-branch-collision",
    command: "rename",
    setup: [
      ["branch", "{prefix}-taken"],
      ["{tool}", "add", "--headless", "{prefix}-src"],
    ],
    argv: ["rename", "-b", "{prefix}-src", "{prefix}-taken"],
    compare: ["exit", "worktrees", "branches"],
  },
  {
    name: "rename-refuses-missing-args",
    command: "rename",
    setup: [],
    argv: ["rename"],
    compare: ["exit"],
  },
  {
    name: "rename-remote-refusal",
    command: "rename",
    setup: [["{tool}", "add", "--remote", "{host}", "--background", "{prefix}-rem-ren"]],
    argv: ["rename", "{prefix}-rem-ren", "{prefix}-rem-new"],
    compare: ["exit"],
  },
];
