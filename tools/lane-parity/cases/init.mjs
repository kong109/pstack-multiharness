export const cases = [
  {
    name: "init-creates-starter-config",
    command: "init",
    setup: [],
    argv: ["init"],
    compare: ["exit"],
  },
  {
    name: "init-refuses-existing-config",
    command: "init",
    setup: [["{tool}", "init"]],
    argv: ["init"],
    compare: ["exit"],
  },
];
