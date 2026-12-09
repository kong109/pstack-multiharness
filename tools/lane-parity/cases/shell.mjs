/** @type {import("../../../plugins/pstack/skills/lane/scripts/lib/types.mjs").ParityCase[]} */
export const cases = [
  {
    name: "shell-missing-name",
    command: "shell",
    setup: [],
    argv: ["shell"],
    compare: ["exit"],
  },
  {
    name: "shell-unknown-name",
    command: "shell",
    setup: [],
    argv: ["shell", "{prefix}-missing"],
    compare: ["exit"],
  },
  {
    name: "shell-host-flag-unknown-name",
    command: "shell",
    setup: [],
    argv: ["shell", "--host", "{prefix}-missing"],
    compare: ["exit"],
  },
  {
    name: "shell-refuses-local-lane",
    command: "shell",
    setup: [["{tool}", "add", "--background", "--agent", "stub", "{prefix}-local"]],
    argv: ["shell", "{prefix}-local"],
    compare: ["exit"],
  },
  {
    name: "shell-remote-lane",
    command: "shell",
    setup: [
      ["{tool}", "add", "--background", "--agent", "stub", "--remote", "{host}", "{prefix}-remote"],
    ],
    argv: ["shell", "{prefix}-remote"],
    compare: ["exit"],
    expectedDifference:
      "workrex checks stdin is a tty before opening a remote shell; lane opens the remote shell session directly through the multiplexer driver",
  },
  {
    name: "shell-remote-lane-host-flag",
    command: "shell",
    setup: [
      [
        "{tool}",
        "add",
        "--background",
        "--agent",
        "stub",
        "--remote",
        "{host}",
        "{prefix}-remote-host",
      ],
    ],
    argv: ["shell", "--host", "{prefix}-remote-host"],
    compare: ["exit"],
    expectedDifference:
      "workrex checks stdin is a tty before opening a remote shell; lane accepts --host as a no-op and opens the remote shell session directly through the multiplexer driver",
  },
];
