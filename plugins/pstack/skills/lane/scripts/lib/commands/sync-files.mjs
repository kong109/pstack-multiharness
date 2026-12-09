import { realpath } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { findProjectConfig, loadConfig } from "../config.mjs";
import { LaneError } from "../errors.mjs";
import { syncFiles, symlinkClaudeLocalMd } from "../files.mjs";
import {
  mainWorktreeRoot,
  normalizeGitPath,
  repoRoot,
  worktreeList,
} from "../git.mjs";

/**
 * @typedef {import("../types.mjs").Config} Config
 * @typedef {import("../types.mjs").Context} Context
 */

/**
 * @param {string} targetPath
 * @returns {Promise<string>}
 */
async function canonicalPath(targetPath) {
  try {
    return normalizeGitPath(await realpath(targetPath));
  } catch {
    return normalizeGitPath(resolve(targetPath));
  }
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {Promise<boolean>}
 */
async function samePath(a, b) {
  if (normalizeGitPath(resolve(a)) === normalizeGitPath(resolve(b))) return true;
  return (await canonicalPath(a)) === (await canonicalPath(b));
}

/**
 * Resolve the config source, file-ops source directory, and target worktree directories
 * for `lane sync-files`.
 *
 * @param {Context} context
 * @param {{ all: boolean }} opts
 * @returns {Promise<{ mainRoot: string, fileOpsSource: string, config: Config, targets: string[] }>}
 */
export async function resolveSyncPlan(context, { all }) {
  const mainRoot = await mainWorktreeRoot(context.local, context.cwd);
  const cwdLoc = await findProjectConfig(context.local, context.cwd);
  const cwdRelDir = cwdLoc?.relDir ?? "";

  const mainConfigStart = cwdRelDir ? join(mainRoot, cwdRelDir) : mainRoot;

  const config = await loadConfig(context.local, {
    configDir: context.dirs.config,
    cwd: mainConfigStart,
  });
  const relDir = config.location?.relDir ?? "";
  const fileOpsSource = relDir ? join(mainRoot, relDir) : mainRoot;

  /** @type {string[]} */
  let targets;
  if (all) {
    const worktrees = await worktreeList(context.local, mainRoot);
    targets = [];
    for (const wt of worktrees) {
      if (wt.isMain || wt.bare || (await samePath(wt.path, mainRoot))) continue;
      targets.push(relDir ? join(wt.path, relDir) : wt.path);
    }
    if (targets.length === 0) {
      throw new LaneError("error", "No worktrees found (besides main)");
    }
  } else {
    const worktreeRoot = await repoRoot(context.local, context.cwd);
    if (await samePath(worktreeRoot, mainRoot)) {
      throw new LaneError(
        "error",
        "Current directory is the main worktree. Run this from inside a worktree, or use --all.",
      );
    }
    targets = [relDir ? join(worktreeRoot, relDir) : worktreeRoot];
  }

  return { mainRoot, fileOpsSource, config, targets };
}

/** @type {import("../types.mjs").Command} */
export const command = {
  name: "sync-files",
  aliases: [],
  summary: "Re-apply file operations (copy/symlink) to worktrees",
  flags: [
    {
      long: "all",
      summary: "Sync all worktrees instead of just the current one",
    },
  ],
  positionals: [],
  subcommands: [],
  async run(context, args) {
    const { mainRoot, fileOpsSource, config, targets } = await resolveSyncPlan(context, {
      all: Boolean(args.flags?.all),
    });
    const linkRootClaude = !(await samePath(fileOpsSource, mainRoot));

    for (const target of targets) {
      if (linkRootClaude) {
        try {
          await symlinkClaudeLocalMd(context.local, { from: mainRoot, to: target });
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          throw new LaneError("error", `Failed to sync CLAUDE.local.md to ${target}: ${detail}`);
        }
      }
      try {
        await syncFiles(context.local, {
          from: fileOpsSource,
          to: target,
          copy: config.files.copy,
          symlink: config.files.symlink,
        });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new LaneError("error", `Failed to sync files to ${target}: ${detail}`);
      }
      const name = basename(target) || target;
      context.stdout.write(`✓ Synced files to '${name}'\n`);
    }

    return 0;
  },
};
