import { EXIT } from "../errors.mjs";

/** @type {import("../types.mjs").Command} */
export const command = {
  name: "add",
  aliases: [],
  summary: "Create a lane worktree and start its session.",
  stub: true,
  flags: [],
  positionals: [],
  subcommands: [],
  async run(context, _args) {
    context.stdout.write("not implemented\n");
    return EXIT.notImplemented;
  },
};
