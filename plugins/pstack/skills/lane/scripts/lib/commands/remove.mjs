import { EXIT } from "../errors.mjs";

/** @type {import("../types.mjs").Command} */
export const command = {
  name: "remove",
  aliases: ["rm"],
  summary: "Remove a lane worktree and clean up its session.",
  flags: [],
  positionals: [],
  subcommands: [],
  async run(context, _args) {
    context.stdout.write("not implemented\n");
    return EXIT.notImplemented;
  },
};
