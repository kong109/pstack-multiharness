/** @type {import("../../../plugins/pstack/skills/lane/scripts/lib/types.mjs").ParityCase[]} */
export const cases = [
  {
    name: "send-missing-lane",
    command: "send",
    setup: [],
    argv: ["send", "{prefix}-missing", "hello"],
    compare: ["exit"],
  },
  {
    name: "send-headless-no-agent",
    command: "send",
    setup: [["{tool}", "add", "--headless", "{prefix}-hl"]],
    argv: ["send", "{prefix}-hl", "hello"],
    compare: ["exit"],
  },
  {
    name: "send-until-without-wait",
    command: "send",
    setup: [],
    argv: ["send", "--until", "done", "{prefix}-missing", "hello"],
    compare: ["exit"],
  },
  {
    name: "send-timeout-without-wait",
    command: "send",
    setup: [],
    argv: ["send", "--timeout", "5", "{prefix}-missing", "hello"],
    compare: ["exit"],
  },
  {
    name: "send-text-and-file-conflict",
    command: "send",
    setup: [["write", "prompt.txt", "hello from file\n"]],
    argv: ["send", "--file", "prompt.txt", "{prefix}-missing", "hello"],
    compare: ["exit"],
  },
  {
    name: "send-remote-live-agent",
    command: "send",
    setup: [
      ["{tool}", "add", "--remote", "{host}", "--background", "--agent", "stub", "{prefix}-rsend"],
      ["{tool}", "status", "{prefix}-rsend"],
    ],
    argv: ["send", "{prefix}-rsend", "hello"],
    compare: ["exit"],
  },
];
