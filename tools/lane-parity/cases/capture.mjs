/** @type {import("../../../plugins/pstack/skills/lane/scripts/lib/types.mjs").ParityCase[]} */
export const cases = [
  {
    name: "capture-unknown-target",
    command: "capture",
    setup: [],
    argv: ["capture", "{prefix}-missing"],
    compare: ["exit"],
  },
  {
    name: "capture-lines-short-unknown-target",
    command: "capture",
    setup: [],
    argv: ["capture", "-n", "5", "{prefix}-missing"],
    compare: ["exit"],
  },
  {
    name: "capture-lines-long-unknown-target",
    command: "capture",
    setup: [],
    argv: ["capture", "--lines", "10", "{prefix}-missing"],
    compare: ["exit"],
  },
  {
    name: "capture-missing-name",
    command: "capture",
    setup: [],
    argv: ["capture"],
    compare: ["exit"],
  },
];
