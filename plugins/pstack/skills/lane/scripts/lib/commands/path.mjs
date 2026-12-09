import { LaneError } from "../errors.mjs";
import { findTarget, requireLocal, requireLocalRef } from "../lanes.mjs";

/** @type {import("../types.mjs").Command} */
export const command = {
  name: "path",
  aliases: [],
  summary: "Print the filesystem path of a lane worktree.",
  flags: [],
  positionals: [{ name: "name", required: true }],
  subcommands: [],
  async run(context, args) {
    const name = String(args.name ?? "");

    let target;
    try {
      target = await findTarget(context, name);
    } catch (err) {
      if (err instanceof LaneError) {
        if (err.kind === "notFound") {
          throw new LaneError(
            "error",
            `Worktree '${name}' not found. Use 'lane list' to see available worktrees.`,
          );
        }
        if (err.kind === "ambiguous") {
          throw new LaneError("error", err.message);
        }
      }
      throw err;
    }

    if (target.lane && target.lane.host !== "local") {
      if (
        name === target.lane.session ||
        (Array.isArray(target.lane.extraWindows) && target.lane.extraWindows.includes(name))
      ) {
        requireLocalRef(name, "path");
      }
      requireLocal(target.lane, "path");
    }

    context.stdout.write(`${target.worktree}\n`);
    return 0;
  },
};
