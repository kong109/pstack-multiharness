import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

import { joinCheckedCasePath } from "./path-guard.mjs";
import {
  ALLOWED_STUB_AGENTS,
  PROJECT_CONFIG_NAMES,
  ParityRefusalError,
  parseYamlStrict,
  validateProjectConfigObject,
} from "./policy.mjs";

export { parseYamlStrict };

function canonicalPath(filePath) {
  const abs = resolve(filePath);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function inspectConfigFile(filePath, opts) {
  let st;
  try {
    st = lstatSync(filePath);
  } catch (err) {
    throw new ParityRefusalError(
      "unsafe-project-config",
      `unable to stat project config ${filePath}: ${err?.message ?? String(err)}`,
    );
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new ParityRefusalError(
      "unsafe-project-config",
      `project config ${filePath} must be a regular file, never a symlink or directory`,
    );
  }
  const rawBuf = readFileSync(filePath);
  const parsed = parseYamlStrict(rawBuf, filePath);
  const res = validateProjectConfigObject(parsed, { ...opts, filePath });
  if (typeof res.worktreeDir === "string" && res.worktreeDir.length > 0 && opts.repoDirReal) {
    joinCheckedCasePath(opts.repoDirReal, res.worktreeDir, {
      errorCode: "unsafe-project-path",
      allowDotConfig: false,
    });
  }
  return res;
}

export function assertProjectConfigsSafe({
  repoDir,
  repoDirReal = null,
  worktreeDir,
  worktreePaths = [],
  configPaths = [],
  layoutNames = [],
  allowedAgents = ALLOWED_STUB_AGENTS,
  nodePath = null,
  stubPath = null,
} = {}) {
  const repoCanon = repoDirReal ?? (repoDir ? canonicalPath(repoDir) : null);
  const visitedDirs = new Set();
  const repoRootLayouts = new Set();
  const explicitConfigLayouts = new Set();

  const validateOpts = {
    allowedAgents,
    nodePath,
    stubPath,
    repoDir,
    repoDirReal: repoCanon,
    worktreeDir,
  };

  const scanRoot = (rootDir) => {
    if (!rootDir || !existsSync(rootDir)) return;
    const walk = (dir) => {
      const dirCanon = canonicalPath(dir);
      if (visitedDirs.has(dirCanon)) return;
      visitedDirs.add(dirCanon);

      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        );
      } catch {
        return;
      }

      for (const entry of entries) {
        if (entry.name === ".git") continue;
        const fullPath = join(dir, entry.name);

        if (PROJECT_CONFIG_NAMES.has(entry.name)) {
          const { layouts } = inspectConfigFile(fullPath, validateOpts);
          if (repoCanon && dirCanon === repoCanon) {
            for (const name of layouts) repoRootLayouts.add(name);
          }
          continue;
        }

        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          walk(fullPath);
        }
      }
    };
    walk(rootDir);
  };

  scanRoot(repoDir);
  scanRoot(worktreeDir);
  for (const wtPath of worktreePaths) {
    scanRoot(wtPath);
  }

  for (const cfgPath of configPaths) {
    if (!repoDir || !repoCanon) {
      throw new ParityRefusalError("unsafe-project-config", "--config requires a run repoDir");
    }

    const checkedCfg = joinCheckedCasePath(repoCanon, cfgPath, {
      errorCode: "unsafe-project-config",
      allowDotConfig: true,
    });

    let exists = false;
    try {
      lstatSync(checkedCfg);
      exists = true;
    } catch {
      exists = false;
    }

    if (exists) {
      const { layouts } = inspectConfigFile(checkedCfg, validateOpts);
      for (const name of layouts) explicitConfigLayouts.add(name);
    }
  }

  if (layoutNames.length > 0) {
    const activeLayouts = configPaths.length > 0 ? explicitConfigLayouts : repoRootLayouts;
    for (const layoutName of layoutNames) {
      if (!activeLayouts.has(layoutName)) {
        throw new ParityRefusalError(
          "unknown-layout",
          `requested layout "${layoutName}" is not defined in a validated project config`,
        );
      }
    }
  }
}
