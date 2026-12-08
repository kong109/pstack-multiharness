import { EXIT } from "../errors.mjs";

/** @type {import("../types.mjs").Command} */
export const command = {
  name: "status",
  aliases: [],
  summary: "Show live status for agent panes across lanes.",
  flags: [],
  positionals: [],
  subcommands: [],
  async run(context, _args) {
    context.stdout.write("not implemented\n");
    return EXIT.notImplemented;
  },
};
