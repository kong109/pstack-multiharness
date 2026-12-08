import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

import {
  ALLOWED_STUB_AGENTS,
  PROJECT_CONFIG_NAMES,
  ParityRefusalError,
  validateProjectConfigObject,
} from "./policy.mjs";

function canonicalPath(filePath) {
  const abs = resolve(filePath);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function canonicalPathWithParent(filePath) {
  const abs = resolve(filePath);
  try {
    return realpathSync(abs);
  } catch {
    try {
      return join(realpathSync(dirname(abs)), basename(abs));
    } catch {
      return abs;
    }
  }
}

function isInsideOrEqual(child, parent) {
  return child === parent || child.startsWith(`${parent}${sep}`);
}

export function parseYamlStrict(text, filePath = "<yaml>") {
  const parser = globalThis.Bun?.YAML?.parse;
  if (typeof parser !== "function") {
    throw new ParityRefusalError(
      "yaml-parser-unavailable",
      `cannot validate ${filePath}: Bun.YAML.parse is unavailable`,
    );
  }
  if (typeof text !== "string") {
    throw new ParityRefusalError("invalid-project-config", `${filePath}: YAML content must be a string`);
  }
  if (text.trim().length === 0) return null;
  try {
    return parser(text);
  } catch (err) {
    throw new ParityRefusalError(
      "invalid-project-config",
      `${filePath}: failed to parse YAML: ${err?.message ?? String(err)}`,
    );
  }
}

function canonicalPathNearestAncestor(filePath) {
  let current = resolve(filePath);
  const tail = [];
  while (true) {
    try {
      const real = realpathSync(current);
      return tail.length > 0 ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        return tail.length > 0 ? join(current, ...tail.reverse()) : current;
      }
      tail.push(basename(current));
      current = parent;
    }
  }
}

function resolveRealConfigPath(startPath) {
  let current = resolve(startPath);
  for (let hop = 0; hop < 16; hop += 1) {
    const parentCanon = canonicalPathNearestAncestor(current);
    let st;
    try {
      st = lstatSync(current);
    } catch {
      return parentCanon;
    }
    if (!st.isSymbolicLink()) {
      return canonicalPath(current);
    }
    const realParent = canonicalPath(dirname(current));
    current = resolve(realParent, readlinkSync(current));
  }
  throw new ParityRefusalError("unsafe-project-path", `symlink loop resolving "${startPath}"`);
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
  const text = readFileSync(filePath, "utf8");
  const parsed = parseYamlStrict(text, filePath);
  const res = validateProjectConfigObject(parsed, { ...opts, filePath });
  if (typeof res.worktreeDir === "string" && res.worktreeDir.length > 0) {
    const wtVal = res.worktreeDir;
    const isAbs = isAbsolute(wtVal) || wtVal.startsWith("/") || /^[A-Za-z]:/.test(wtVal);
    const baseDir = isAbs ? opts.worktreeDir : opts.repoDir;
    if (baseDir) {
      const targetPath = isAbs ? resolve(wtVal) : resolve(baseDir, wtVal);
      const realTarget = resolveRealConfigPath(targetPath);
      const baseCanon = canonicalPath(baseDir);
      if (!isInsideOrEqual(realTarget, baseCanon)) {
        throw new ParityRefusalError(
          "unsafe-project-path",
          `${filePath}: worktree_dir "${wtVal}" resolves outside allowed run directory`,
        );
      }
    }
  }
  return res;
}

export function assertProjectConfigsSafe({
  repoDir,
  worktreeDir,
  worktreePaths = [],
  configPaths = [],
  layoutNames = [],
  allowedAgents = ALLOWED_STUB_AGENTS,
  nodePath = null,
  stubPath = null,
} = {}) {
  const repoCanon = repoDir ? canonicalPath(repoDir) : null;
  const visitedDirs = new Set();
  const repoRootLayouts = new Set();
  const explicitConfigLayouts = new Set();

  const validateOpts = {
    allowedAgents,
    nodePath,
    stubPath,
    repoDir,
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
    if (
      typeof cfgPath !== "string" ||
      cfgPath.trim().length === 0 ||
      cfgPath.includes("\0") ||
      cfgPath.startsWith("~")
    ) {
      throw new ParityRefusalError(
        "unsafe-project-config",
        `--config path "${cfgPath ?? ""}" is invalid or escapes the temp repository`,
      );
    }
    if (!repoDir || !repoCanon) {
      throw new ParityRefusalError("unsafe-project-config", "--config requires a run repoDir");
    }

    const resolvedCfg = resolve(repoDir, cfgPath);
    const resolvedRepo = resolve(repoDir);
    if (!isInsideOrEqual(resolvedCfg, resolvedRepo)) {
      throw new ParityRefusalError(
        "unsafe-project-config",
        `--config path "${cfgPath}" escapes the temp repository`,
      );
    }
    const canonCfgParent = canonicalPathWithParent(resolvedCfg);
    if (!isInsideOrEqual(canonCfgParent, repoCanon)) {
      throw new ParityRefusalError(
        "unsafe-project-config",
        `--config path "${cfgPath}" resolves outside the temp repository`,
      );
    }

    let exists = false;
    try {
      lstatSync(resolvedCfg);
      exists = true;
    } catch {
      exists = false;
    }

    if (exists) {
      const { layouts } = inspectConfigFile(resolvedCfg, validateOpts);
      const realCfg = canonicalPath(resolvedCfg);
      if (!isInsideOrEqual(realCfg, repoCanon)) {
        throw new ParityRefusalError(
          "unsafe-project-config",
          `--config path "${cfgPath}" escapes the temp repository via symlink`,
        );
      }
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
