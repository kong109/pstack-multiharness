import { spawn } from "node:child_process";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { EXAMPLE_PROJECT_CONFIG } from "../config.mjs";
import { LaneError } from "../errors.mjs";

/**
 * @typedef {import("../types.mjs").Command} Command
 * @typedef {import("../types.mjs").Context} Context
 */

/**
 * Default template written when `lane config edit` creates a new user config file.
 */
export const DEFAULT_GLOBAL_CONFIG = `# lane global configuration
# Project-specific overrides live in .lane.yaml at a repository root.
# Run \`lane config reference\` to view all project configuration options.

# Default agent selector name for \`<agent>\` in pane commands.
# agent: claude

# Custom agent definitions (user config only).
# agents:
#   claude:
#     command: claude
#     args: []

# Default multiplexer mode: session (default) or window.
# mode: session

# Default merge strategy for \`lane merge\`: merge, rebase, or squash.
# merge_strategy: rebase

# Default worktree directory template (supports ~ and {project}).
# worktree_dir: ~/.lane/{project}

# Default execution host: "local" or a host name from \`hosts:\`.
# placement: local

# Named remote hosts (user config only).
# hosts: {}

# Minimum age before \`lane worktrees --prune\` removes idle worktrees.
# cleanup:
#   min_age: 1d

# GitHub identities for automated PR workflows (user config only).
# github:
#   author: null
#   reviewer: null
`;

/**
 * @param {string} targetPath
 * @returns {Promise<boolean>}
 */
async function pathExists(targetPath) {
  try {
    await stat(targetPath);
    return true;
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return false;
    }
    return true;
  }
}

/**
 * @param {Context} context
 * @returns {Promise<string>}
 */
async function resolveUserConfigPath(context) {
  const yamlPath = join(context.dirs.config, "config.yaml");
  if (await pathExists(yamlPath)) {
    return yamlPath;
  }
  const ymlPath = join(context.dirs.config, "config.yml");
  if (await pathExists(ymlPath)) {
    return ymlPath;
  }
  return yamlPath;
}

/**
 * @param {string} cmd
 * @param {string[]} args
 * @param {string} editorLabel
 * @param {Context} context
 * @returns {Promise<number>}
 */
function runInheritedEditor(cmd, args, editorLabel, context) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd: context.cwd,
        env: context.env,
        shell: false,
        stdio: "inherit",
      });
    } catch (err) {
      reject(
        new LaneError(
          "error",
          `Failed to open editor '${editorLabel}': ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
      return;
    }

    let settled = false;
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(new LaneError("error", `Failed to open editor '${editorLabel}': ${err.message}`));
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (code !== 0) {
        reject(new LaneError("error", `Editor '${editorLabel}' exited with non-zero status`));
        return;
      }
      resolve(0);
    });
  });
}

/** @type {Command} */
const editSubcommand = {
  name: "edit",
  aliases: [],
  summary: "Open the global configuration file in your editor ($VISUAL, $EDITOR, or vi)",
  flags: [],
  positionals: [],
  async run(context) {
    const configPath = await resolveUserConfigPath(context);
    const parentDir = dirname(configPath);

    try {
      await mkdir(parentDir, { recursive: true });
    } catch (err) {
      throw new LaneError(
        "error",
        `Failed to create directory '${parentDir}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!(await pathExists(configPath))) {
      try {
        await writeFile(configPath, DEFAULT_GLOBAL_CONFIG, "utf8");
      } catch (err) {
        throw new LaneError(
          "error",
          `Failed to create '${configPath}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      context.stdout.write(`Created ${configPath}\n`);
    }

    const editor = Object.hasOwn(context.env, "VISUAL")
      ? context.env.VISUAL
      : Object.hasOwn(context.env, "EDITOR")
        ? context.env.EDITOR
        : "vi";

    const parts = typeof editor === "string" ? editor.split(/\p{White_Space}+/u).filter(Boolean) : [];
    if (parts.length === 0) {
      throw new LaneError("error", "Editor variable is empty");
    }

    const [cmd, ...editorArgs] = parts;
    const targetArgs = [...editorArgs, configPath];

    const useInheritedStdio =
      context.stdout === process.stdout && context.stderr === process.stderr;

    if (useInheritedStdio) {
      return await runInheritedEditor(cmd, targetArgs, editor, context);
    }

    let res;
    try {
      res = await context.local.exec([cmd, ...targetArgs], {
        cwd: context.cwd,
        env: context.env,
      });
    } catch (err) {
      throw new LaneError(
        "error",
        `Failed to open editor '${editor}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (res.stdout) context.stdout.write(res.stdout);
    if (res.stderr) context.stderr.write(res.stderr);

    if (res.code !== 0) {
      throw new LaneError("error", `Editor '${editor}' exited with non-zero status`);
    }

    return 0;
  },
};

/** @type {Command} */
const pathSubcommand = {
  name: "path",
  aliases: [],
  summary: "Print the path to the global configuration file",
  flags: [],
  positionals: [],
  async run(context) {
    const configPath = await resolveUserConfigPath(context);
    context.stdout.write(`${configPath}\n`);
    return 0;
  },
};

/** @type {Command} */
const referenceSubcommand = {
  name: "reference",
  aliases: [],
  summary: "Print the default configuration reference with all options documented",
  flags: [],
  positionals: [],
  async run(context) {
    context.stdout.write(EXAMPLE_PROJECT_CONFIG);
    return 0;
  },
};

/** @type {Command} */
export const command = {
  name: "config",
  aliases: [],
  summary: "Manage global configuration",
  flags: [],
  positionals: [],
  subcommands: [editSubcommand, pathSubcommand, referenceSubcommand],
};
