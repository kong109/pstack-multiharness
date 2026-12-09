const FILE_OPS_CONFIG = [
  "files:",
  "  copy:",
  "    - sample.env",
  "  symlink:",
  "    - shared.txt",
  "",
].join("\n");

export const cases = [
  {
    name: "sync-files-main-worktree-refused",
    command: "sync-files",
    setup: [],
    argv: ["sync-files"],
    compare: ["exit"],
  },
  {
    name: "sync-files-all-no-worktrees",
    command: "sync-files",
    setup: [],
    argv: ["sync-files", "--all"],
    compare: ["exit"],
  },
  {
    name: "sync-files-all-headless-worktree",
    command: "sync-files",
    setup: [
      ["write", ".lane.yaml", FILE_OPS_CONFIG],
      ["write", ".workrex.yaml", FILE_OPS_CONFIG],
      ["commit", "add file sync config"],
      ["{tool}", "add", "--headless", "{prefix}-wt"],
      ["write", "sample.env", "MODE=parity\n"],
      ["write", "shared.txt", "shared-value\n"],
    ],
    argv: ["sync-files", "--all"],
    compare: ["exit", "stdout", "files"],
  },
];
