import { EXIT } from "../errors.mjs";

/** @type {import("../types.mjs").Command} */
export const command = {
  name: "close",
  aliases: [],
  summary: "Close a lane's multiplexer session without removing the worktree.",
  stub: true,
  flags: [],
  positionals: [],
  subcommands: [],
  async run(context, _args) {
    context.stdout.write("not implemented\n");
    return EXIT.notImplemented;
  },
};
