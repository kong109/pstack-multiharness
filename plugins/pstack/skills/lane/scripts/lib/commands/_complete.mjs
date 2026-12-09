import { UsageError } from "../cli.mjs";
import { LaneError } from "../errors.mjs";
import { branchList, probeGitDir } from "../git.mjs";
import { knownHandles } from "../lanes.mjs";

/**
 * @typedef {import("../types.mjs").Command} Command
 * @typedef {import("../types.mjs").Context} Context
 */

/** @type {Readonly<Record<string, (context: Context) => Promise<string[]>>>} */
const COMPLETERS = Object.freeze({
  async handles(context) {
    try {
      return await knownHandles(context);
    } catch (err) {
      if (err instanceof LaneError) return [];
      throw err;
    }
  },
  async branches(context) {
    try {
      const dir = await probeGitDir(context.local, context.cwd);
      if (!dir) return [];
      return await branchList(context.local, context.cwd);
    } catch (err) {
      if (err instanceof LaneError) return [];
      throw err;
    }
  },
});

const SUPPORTED_KINDS = Object.freeze(Object.keys(COMPLETERS));

/** @type {Command} */
export const command = {
  name: "_complete",
  aliases: [],
  summary: "Print dynamic shell completion candidates.",
  hidden: true,
  flags: [],
  positionals: [{ name: "kind", required: true }],
  subcommands: [],
  async run(context, args) {
    const positionals = /** @type {Record<string, unknown> | undefined} */ (args?.positionals);
    const kind = String(positionals?.kind ?? args?.kind ?? "");
    if (!Object.hasOwn(COMPLETERS, kind)) {
      throw new UsageError(
        `unknown completion kind "${kind}" (expected: ${SUPPORTED_KINDS.join(", ")})`,
      );
    }
    const values = await COMPLETERS[kind](context);
    if (values.length > 0) {
      context.stdout.write(`${values.join("\n")}\n`);
    }
    return 0;
  },
};
