import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { EXAMPLE_PROJECT_CONFIG } from "../config.mjs";
import { LaneError } from "../errors.mjs";
import { repoRoot } from "../git.mjs";

/**
 * @param {import("../types.mjs").Context} context
 * @returns {Promise<string>}
 */
async function resolveInitDir(context) {
  try {
    return await repoRoot(context.local, context.cwd);
  } catch (err) {
    if (err instanceof LaneError && /not a git repository/i.test(err.message)) {
      return context.cwd;
    }
    throw err;
  }
}

/** @type {import("../types.mjs").Command} */
export const command = {
  name: "init",
  aliases: [],
  summary: "Generate example .lane.yaml configuration file",
  flags: [],
  positionals: [],
  subcommands: [],
  async run(context, _args) {
    const targetDir = await resolveInitDir(context);
    const configPath = join(targetDir, ".lane.yaml");

    try {
      await writeFile(configPath, EXAMPLE_PROJECT_CONFIG, { flag: "wx", encoding: "utf8" });
    } catch (err) {
      if (err && typeof err === "object" && "code" in err && err.code === "EEXIST") {
        throw new LaneError(
          "error",
          ".lane.yaml already exists. Remove it first if you want to regenerate it.",
        );
      }
      throw new LaneError(
        "error",
        `Failed to write .lane.yaml: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const globalConfigPath = join(context.dirs.config, "config.yaml");
    context.stdout.write(
      `✓ Created .lane.yaml\n\nThis file provides project-specific overrides.\nFor global settings, edit ${globalConfigPath}\n`,
    );
    return 0;
  },
};
