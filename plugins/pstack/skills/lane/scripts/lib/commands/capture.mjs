import { EXIT } from "../errors.mjs";

/** @type {import("../types.mjs").Command} */
export const command = {
  name: "capture",
  aliases: [],
  summary: "Capture recent terminal output from a lane's agent pane.",
  stub: true,
  flags: [],
  positionals: [],
  subcommands: [],
  async run(context, _args) {
    context.stdout.write("not implemented\n");
    return EXIT.notImplemented;
  },
};
