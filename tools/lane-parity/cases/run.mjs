export const cases = [
  {
    name: "run-missing-lane",
    command: "run",
    setup: [],
    argv: ["run", "{prefix}-missing", "--", "{stub}", "--mode", "print", "--text", "ok"],
    compare: ["exit"],
  },
  {
    name: "run-headless-no-agent",
    command: "run",
    setup: [["{tool}", "add", "--headless", "{prefix}-hl"]],
    argv: ["run", "{prefix}-hl", "--", "{stub}", "--mode", "print", "--text", "ok"],
    compare: ["exit"],
  },
  {
    name: "run-refuses-remote-lane",
    command: "run",
    setup: [["{tool}", "add", "--remote", "{host}", "--background", "{prefix}-remote"]],
    argv: ["run", "{prefix}-remote", "--", "{stub}", "--mode", "print", "--text", "ok"],
    compare: ["exit"],
  },
];
