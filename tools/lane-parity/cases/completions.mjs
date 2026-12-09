/** @type {import("../../../plugins/pstack/skills/lane/scripts/lib/types.mjs").ParityCase[]} */
export const cases = [
  {
    name: "completions-bash",
    command: "completions",
    setup: [],
    argv: ["completions", "bash"],
    compare: ["exit", "worktrees", "branches"],
  },
  {
    name: "completions-zsh",
    command: "completions",
    setup: [],
    argv: ["completions", "zsh"],
    compare: ["exit", "worktrees", "branches"],
  },
  {
    name: "completions-fish",
    command: "completions",
    setup: [],
    argv: ["completions", "fish"],
    compare: ["exit", "worktrees", "branches"],
  },
  {
    name: "completions-powershell",
    command: "completions",
    setup: [],
    argv: ["completions", "powershell"],
    compare: ["exit", "worktrees", "branches"],
  },
  {
    name: "completions-elvish",
    command: "completions",
    setup: [],
    argv: ["completions", "elvish"],
    compare: ["exit", "worktrees", "branches"],
  },
];
