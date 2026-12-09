export const cases = [
  {
    name: "open-missing-name-refused",
    command: "open",
    setup: [],
    argv: ["open"],
    compare: ["exit"],
  },
  {
    name: "open-mode-session-conflict",
    command: "open",
    setup: [],
    argv: ["open", "--mode", "window", "-s", "{prefix}-missing"],
    compare: ["exit"],
  },
  {
    name: "open-not-found-exits-1",
    command: "open",
    setup: [],
    argv: ["open", "{prefix}-missing"],
    compare: ["exit"],
  },
  {
    name: "open-new-session-mode-refused",
    command: "open",
    setup: [],
    argv: ["open", "--new", "--mode", "session", "{prefix}-missing"],
    compare: ["exit"],
  },
  {
    name: "open-headless-worktree",
    command: "open",
    setup: [["{tool}", "add", "--headless", "{prefix}-wt"]],
    argv: ["open", "-b", "{prefix}-wt"],
    compare: ["exit", "stdout", "session"],
  },
  {
    name: "open-remote-new-refused",
    command: "open",
    setup: [["{tool}", "add", "--remote", "{host}", "-b", "{prefix}-rem"]],
    argv: ["open", "--new", "{prefix}-rem"],
    compare: ["exit"],
  },
];
