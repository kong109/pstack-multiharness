import { randomBytes } from "node:crypto";
import { readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { EXIT, LaneError } from "../errors.mjs";
import {
  defaultBranch,
  mainWorktreeRoot,
  normalizeGitPath,
  probeGitDir,
  worktreeList,
} from "../git.mjs";
import {
  listPointers,
  projectOf,
  readLane,
  writeLane,
  writePointer,
} from "../lanes.mjs";
import { laneStatus } from "../status.mjs";
import { parseYaml } from "../yaml.mjs";

/**
 * @typedef {import("../types.mjs").Command} Command
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").Io} Io
 * @typedef {import("../types.mjs").Lane} Lane
 * @typedef {import("../types.mjs").LaneDriver} LaneDriver
 * @typedef {import("../types.mjs").Pointer} Pointer
 */

/**
 * @typedef {{
 *   kind: "create",
 *   sourcePath: string,
 *   targetPath: string,
 *   yamlText: string,
 *   droppedKeys: string[],
 *   replacedKeys: string[],
 *   renamedVars: string[],
 * } | {
 *   kind: "already-exists",
 *   sourcePath: string | null,
 *   existingPath: string,
 * } | {
 *   kind: "none",
 * }} ConfigAction
 *
 * @typedef {{
 *   kind: "adopt",
 *   lane: Lane,
 * } | {
 *   kind: "pointer-only",
 *   lane: Lane,
 * } | {
 *   kind: "already-migrated",
 *   handle: string,
 *   worktree: string,
 * } | {
 *   kind: "refuse-mid-run",
 *   handle: string,
 *   worktree: string,
 *   status: "working" | "waiting",
 * }} WorktreeAction
 *
 * @typedef {{
 *   kind: "legacy-file",
 *   path: string,
 * } | {
 *   kind: "line",
 *   path: string,
 *   lineNumber: number,
 *   line: string,
 * }} ResidualFinding
 *
 * @typedef {{
 *   inRepo: boolean,
 *   mainRoot: string | null,
 *   workrexConfigDir: string,
 *   laneUserConfigTarget: string,
 *   userConfig: ConfigAction,
 *   unmappedRemotes: string[],
 *   projectConfigs: Array<Extract<ConfigAction, { kind: "create" | "already-exists" }>>,
 *   worktrees: WorktreeAction[],
 *   refused: Array<Extract<WorktreeAction, { kind: "refuse-mid-run" }>>,
 * }} MigrationPlan
 */

const DROPPED_KEYS = new Set([
  "status_format",
  "stale_after",
  "theme",
  "dashboard",
  "sidebar",
  "sandbox",
  "auto_update_check",
]);

const HOOK_LIST_KEYS = new Set(["post_create", "pre_merge", "pre_remove"]);
const SKIP_WALK_DIRS = new Set([".git", "node_modules"]);
const USER_CONFIG_NAMES = ["config.yaml", "config.yml"];
const WORKREX_PROJECT_CONFIG_NAMES = [".workrex.yaml", ".workrex.yml"];
const LANE_PROJECT_CONFIG_NAMES = [".lane.yaml", ".lane.yml"];

const WORKREX_VAR_RE = /(?<![A-Za-z0-9_])WORKREX_([A-Z][A-Z0-9_]*)/g;
const WORKREX_TEXT_RE = /workrex/i;

const CONTROL_OR_LINE_SEP_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const BLOCK_UNSAFE_CTRL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/;
const PLAIN_DISALLOWED_CHAR_RE = /[:#\[\]{},&*!|>'"%@`?\\<>~]/;

const YAML_NULL_RE = /^(?:null|Null|NULL|~)$/;
const YAML_BOOL_RE = /^(?:true|True|TRUE|false|False|FALSE|yes|Yes|YES|no|No|NO|on|On|ON|off|Off|OFF|y|Y|n|N)$/;
const YAML_INT_RE = /^[+-]?[0-9][0-9_]*$/;
const YAML_HEX_RE = /^[+-]?0[xX][0-9a-fA-F_]+$/;
const YAML_OCT_RE = /^[+-]?0[oO]?[0-7_]+$/;
const YAML_BIN_RE = /^[+-]?0[bB][01_]+$/;
const YAML_FLOAT_RE = /^[+-]?(?:[0-9][0-9_]*\.[0-9_]*|\.[0-9][0-9_]*)(?:[eE][+-]?[0-9]+)?$/;
const YAML_EXP_RE = /^[+-]?[0-9][0-9_]*[eE][+-]?[0-9]+$/;
const YAML_SPECIAL_FLOAT_RE = /^[+-]?\.(?:inf|Inf|INF|nan|NaN|NAN)$/;
const YAML_TIMESTAMP_RE = /^\d{4}-\d{1,2}-\d{1,2}(?:[Tt ]|$)/;

const GIT_ENV = Object.freeze({ GIT_TERMINAL_PROMPT: "0" });

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * @param {Record<string, unknown>} target
 * @param {string} key
 * @param {unknown} value
 */
function defineOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/**
 * @param {string} str
 * @returns {string}
 */
function quoteYamlString(str) {
  return JSON.stringify(str)
    .replaceAll("\u0085", "\\u0085")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

/**
 * @param {string} str
 * @returns {boolean}
 */
function isSafePlainScalar(str) {
  if (str.length === 0) return false;
  if (str.trim() !== str) return false;
  if (CONTROL_OR_LINE_SEP_RE.test(str)) return false;
  if (str.startsWith("-") || str === "---" || str === "...") return false;
  if (PLAIN_DISALLOWED_CHAR_RE.test(str)) return false;
  if (
    YAML_NULL_RE.test(str) ||
    YAML_BOOL_RE.test(str) ||
    YAML_INT_RE.test(str) ||
    YAML_HEX_RE.test(str) ||
    YAML_OCT_RE.test(str) ||
    YAML_BIN_RE.test(str) ||
    YAML_FLOAT_RE.test(str) ||
    YAML_EXP_RE.test(str) ||
    YAML_SPECIAL_FLOAT_RE.test(str) ||
    YAML_TIMESTAMP_RE.test(str)
  ) {
    return false;
  }
  return true;
}

/**
 * @param {string} str
 * @returns {boolean}
 */
function isSafeLiteralBlock(str) {
  if (!str.includes("\n")) return false;
  if (str.includes("\r") || BLOCK_UNSAFE_CTRL_RE.test(str)) return false;
  if (str.endsWith("\n\n")) return false;
  if (/\n[ \t]+$/.test(str)) return false;
  const body = str.endsWith("\n") ? str.slice(0, -1) : str;
  const lines = body.split("\n");
  const firstNonEmpty = lines.find((line) => line.length > 0);
  if (firstNonEmpty === undefined) return false;
  if (firstNonEmpty.startsWith(" ") || firstNonEmpty.startsWith("\t")) return false;
  return true;
}

/**
 * @param {string} str
 * @param {number} contentIndentLevel
 * @returns {string}
 */
function formatLiteralBlock(str, contentIndentLevel) {
  const chomp = str.endsWith("\n") ? "|" : "|-";
  const body = str.endsWith("\n") ? str.slice(0, -1) : str;
  const pad = "  ".repeat(contentIndentLevel);
  const lines = body.split("\n").map((line) => (line.length === 0 ? "" : `${pad}${line}`));
  return `${chomp}\n${lines.join("\n")}`;
}

/**
 * @param {string} key
 * @returns {string}
 */
function formatYamlKey(key) {
  if (isSafePlainScalar(key) && !/\s/.test(key)) {
    return key;
  }
  return quoteYamlString(key);
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isInlineValue(value) {
  if (
    value === null ||
    value === undefined ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    value instanceof Date
  ) {
    return true;
  }
  if (typeof value === "string") {
    return !isSafeLiteralBlock(value);
  }
  if (Array.isArray(value)) {
    return value.length === 0;
  }
  if (isPlainObject(value)) {
    return Object.keys(value).length === 0;
  }
  return true;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function formatInlineValue(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (Number.isNaN(value)) return ".nan";
    if (value === Infinity) return ".inf";
    if (value === -Infinity) return "-.inf";
    return Object.is(value, -0) ? "-0" : String(value);
  }
  if (value instanceof Date) {
    return quoteYamlString(value.toISOString());
  }
  if (typeof value === "string") {
    return isSafePlainScalar(value) ? value : quoteYamlString(value);
  }
  if (Array.isArray(value) && value.length === 0) return "[]";
  if (isPlainObject(value) && Object.keys(value).length === 0) return "{}";
  return quoteYamlString(String(value));
}

/**
 * @param {string} key
 * @param {unknown} value
 * @param {number} keyLevel
 * @param {string} firstPrefix
 * @returns {string}
 */
function formatMappingEntry(key, value, keyLevel, firstPrefix) {
  const keyStr = formatYamlKey(key);
  if (typeof value === "string" && isSafeLiteralBlock(value)) {
    return `${firstPrefix}${keyStr}: ${formatLiteralBlock(value, keyLevel + 1)}`;
  }
  if (isInlineValue(value)) {
    return `${firstPrefix}${keyStr}: ${formatInlineValue(value)}`;
  }
  return `${firstPrefix}${keyStr}:\n${serializeBlock(value, keyLevel + 1)}`;
}

/**
 * @param {unknown} value
 * @param {number} level
 * @returns {string}
 */
function serializeBlock(value, level) {
  const pad = "  ".repeat(level);
  if (Array.isArray(value)) {
    if (value.length === 0) return `${pad}[]`;
    /** @type {string[]} */
    const parts = [];
    for (const item of value) {
      if (typeof item === "string" && isSafeLiteralBlock(item)) {
        parts.push(`${pad}- ${formatLiteralBlock(item, level + 1)}`);
      } else if (isInlineValue(item)) {
        parts.push(`${pad}- ${formatInlineValue(item)}`);
      } else if (isPlainObject(item)) {
        const entries = Object.entries(item);
        const keyLevel = level + 1;
        const nextPad = "  ".repeat(keyLevel);
        const [firstKey, firstVal] = entries[0];
        const objLines = [formatMappingEntry(firstKey, firstVal, keyLevel, `${pad}- `)];
        for (let i = 1; i < entries.length; i++) {
          const [k, v] = entries[i];
          objLines.push(formatMappingEntry(k, v, keyLevel, nextPad));
        }
        parts.push(objLines.join("\n"));
      } else {
        parts.push(`${pad}-\n${serializeBlock(item, level + 1)}`);
      }
    }
    return parts.join("\n");
  }

  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) return `${pad}{}`;
    return entries.map(([k, v]) => formatMappingEntry(k, v, level, pad)).join("\n");
  }

  return `${pad}${formatInlineValue(value)}`;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function serializeYaml(value) {
  if (typeof value === "string" && isSafeLiteralBlock(value)) {
    return `${formatLiteralBlock(value, 1)}\n`;
  }
  if (isInlineValue(value)) {
    return `${formatInlineValue(value)}\n`;
  }
  return `${serializeBlock(value, 0)}\n`;
}

/**
 * @param {string} text
 * @param {string} filePath
 * @returns {Record<string, unknown> | null}
 */
function parseYamlMapping(text, filePath) {
  let parsed;
  try {
    parsed = parseYaml(text);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new LaneError("error", `${filePath}: ${msg}`);
  }
  if (parsed === null || parsed === undefined) return null;
  if (!isPlainObject(parsed)) {
    throw new LaneError("error", `${filePath}: config root must be a YAML mapping`);
  }
  return parsed;
}

/**
 * @param {string} text
 * @param {string} sourcePath
 * @returns {{
 *   converted: Record<string, unknown>,
 *   yamlText: string,
 *   droppedKeys: string[],
 *   replacedKeys: string[],
 *   renamedVars: string[],
 *   remoteNames: string[],
 * }}
 */
function convertWorkrexConfig(text, sourcePath) {
  const parsed = parseYamlMapping(text, sourcePath);
  if (parsed === null) {
    return {
      converted: {},
      yamlText: "{}\n",
      droppedKeys: [],
      replacedKeys: [],
      renamedVars: [],
      remoteNames: [],
    };
  }

  /** @type {Record<string, unknown>} */
  const converted = {};
  /** @type {string[]} */
  const droppedKeys = [];
  /** @type {string[]} */
  const replacedKeys = [];
  /** @type {Set<string>} */
  const renamedVars = new Set();
  /** @type {string[]} */
  const remoteNames = [];

  for (const [key, value] of Object.entries(parsed)) {
    if (DROPPED_KEYS.has(key)) {
      droppedKeys.push(key);
      continue;
    }
    if (key === "remotes") {
      replacedKeys.push(key);
      if (isPlainObject(value)) {
        remoteNames.push(...Object.keys(value));
      }
      continue;
    }
    if (HOOK_LIST_KEYS.has(key) && Array.isArray(value)) {
      const updated = value.map((item) => {
        if (typeof item !== "string") return item;
        return item.replace(WORKREX_VAR_RE, (_, suffix) => {
          renamedVars.add(`WORKREX_${suffix}`);
          return `LANE_${suffix}`;
        });
      });
      defineOwn(converted, key, updated);
      continue;
    }
    defineOwn(converted, key, value);
  }

  return {
    converted,
    yamlText: serializeYaml(converted),
    droppedKeys,
    replacedKeys,
    renamedVars: [...renamedVars].sort(),
    remoteNames,
  };
}

/**
 * @param {string} text
 * @param {string} filePath
 * @returns {Set<string>}
 */
function parseExistingLaneHosts(text, filePath) {
  const parsed = parseYamlMapping(text, filePath);
  /** @type {Set<string>} */
  const hosts = new Set();
  if (parsed !== null && isPlainObject(parsed.hosts)) {
    for (const name of Object.keys(parsed.hosts)) {
      hosts.add(name);
    }
  }
  return hosts;
}

/**
 * @param {string} text
 * @param {string} filePath
 * @returns {string[]}
 */
function parseWorkrexRemoteNames(text, filePath) {
  const parsed = parseYamlMapping(text, filePath);
  if (parsed !== null && isPlainObject(parsed.remotes)) {
    return Object.keys(parsed.remotes);
  }
  return [];
}

/**
 * @param {Context} context
 * @returns {string}
 */
function resolveWorkrexConfigDir(context) {
  if (basename(context.dirs.config) === "lane") {
    return join(dirname(context.dirs.config), "workrex");
  }
  const xdg = context.env.XDG_CONFIG_HOME;
  if (typeof xdg === "string" && xdg.length > 0 && isAbsolute(xdg)) {
    return join(xdg, "workrex");
  }
  return join(context.home, ".config", "workrex");
}

/**
 * @param {Io} io
 * @param {string} dir
 * @param {string[]} names
 * @returns {Promise<{ path: string, text: string } | null>}
 */
async function findFirstReadable(io, dir, names) {
  for (const name of names) {
    const candidate = join(dir, name);
    const text = await io.read(candidate);
    if (text !== null) {
      return { path: candidate, text };
    }
  }
  return null;
}

/**
 * @param {string} rootDir
 * @param {(dir: string, entries: import("node:fs").Dirent[]) => Promise<void>} onDir
 * @param {{ skipStandardDirs?: boolean }} [opts]
 */
async function walkDirsSorted(rootDir, onDir, opts = {}) {
  const skipStandardDirs = opts.skipStandardDirs ?? true;
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      return;
    }
    throw new LaneError(
      "error",
      `Failed to read directory '${rootDir}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  await onDir(rootDir, entries);

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (!entry.isDirectory()) continue;
    if (skipStandardDirs && SKIP_WALK_DIRS.has(entry.name)) continue;
    await walkDirsSorted(join(rootDir, entry.name), onDir, opts);
  }
}

/**
 * @param {Io} io
 * @param {string} repo
 * @param {string} pattern
 * @returns {Promise<Array<[string, string]>>}
 */
async function readLocalGitConfigRegexp(io, repo, pattern) {
  const res = await io.exec(
    ["git", "--no-optional-locks", "-C", repo, "config", "--local", "--null", "--get-regexp", pattern],
    { env: GIT_ENV },
  );
  if (res.code === 1) return [];
  if (res.code !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`;
    throw new LaneError("error", `git config --local --get-regexp '${pattern}' in '${repo}': ${detail}`);
  }

  /** @type {Array<[string, string]>} */
  const entries = [];
  for (const record of res.stdout.split("\0")) {
    if (record.length === 0) continue;
    const nl = record.indexOf("\n");
    if (nl === -1) {
      entries.push([record, ""]);
    } else {
      entries.push([record.slice(0, nl), record.slice(nl + 1)]);
    }
  }
  return entries;
}

/**
 * @param {Io} io
 * @param {string} mainRoot
 * @returns {Promise<{
 *   worktrees: Map<string, Record<string, string>>,
 *   branchBases: Map<string, string>,
 * }>}
 */
async function readWorkrexGitMetadata(io, mainRoot) {
  const [wtEntries, baseEntries] = await Promise.all([
    readLocalGitConfigRegexp(io, mainRoot, "^workrex\\.worktree\\."),
    readLocalGitConfigRegexp(io, mainRoot, "^branch\\..*\\.workrex-base$"),
  ]);

  /** @type {Map<string, Record<string, string>>} */
  const worktrees = new Map();
  const wtPrefix = "workrex.worktree.";
  for (const [key, value] of wtEntries) {
    if (!key.startsWith(wtPrefix)) continue;
    const rest = key.slice(wtPrefix.length);
    const lastDot = rest.lastIndexOf(".");
    if (lastDot <= 0) continue;
    const handle = rest.slice(0, lastDot);
    const field = rest.slice(lastDot + 1).toLowerCase();
    let meta = worktrees.get(handle);
    if (!meta) {
      meta = Object.create(null);
      worktrees.set(handle, /** @type {Record<string, string>} */ (meta));
    }
    /** @type {Record<string, string>} */ (meta)[field] = value;
  }

  /** @type {Map<string, string>} */
  const branchBases = new Map();
  const branchPrefix = "branch.";
  const branchSuffix = ".workrex-base";
  for (const [key, value] of baseEntries) {
    if (!key.startsWith(branchPrefix) || !key.endsWith(branchSuffix)) continue;
    const branch = key.slice(branchPrefix.length, -branchSuffix.length);
    const trimmed = value.trim();
    if (branch.length > 0 && trimmed.length > 0) {
      branchBases.set(branch, trimmed);
    }
  }

  return { worktrees, branchBases };
}

/**
 * @param {Pointer[]} pointers
 * @param {string} project
 * @param {string} handle
 * @param {string} host
 * @returns {boolean}
 */
function hasLivePointer(pointers, project, handle, host) {
  return pointers.some(
    (p) => !p.forgotten && p.project === project && p.handle === handle && p.host === host,
  );
}

/**
 * @param {Io} io
 * @param {string} targetPath
 * @param {string} content
 * @returns {Promise<void>}
 */
async function atomicWriteText(io, targetPath, content) {
  const tmpPath = join(
    tmpdir(),
    `lane-migrate-${process.pid}-${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    await writeFile(tmpPath, content, "utf8");
    await io.put(tmpPath, targetPath);
  } finally {
    await unlink(tmpPath).catch(() => {});
  }
}

/**
 * @param {Context} context
 * @returns {Promise<MigrationPlan>}
 */
async function buildMigrationPlan(context) {
  const workrexConfigDir = resolveWorkrexConfigDir(context);
  const laneUserConfigTarget = join(context.dirs.config, "config.yaml");

  const existingLaneUser = await findFirstReadable(
    context.local,
    context.dirs.config,
    USER_CONFIG_NAMES,
  );
  const workrexUser = await findFirstReadable(
    context.local,
    workrexConfigDir,
    USER_CONFIG_NAMES,
  );

  /** @type {ConfigAction} */
  let userConfig = { kind: "none" };
  /** @type {Set<string>} */
  let laneHostNames = new Set();
  /** @type {string[]} */
  let workrexRemoteNames = [];

  if (existingLaneUser !== null) {
    laneHostNames = parseExistingLaneHosts(existingLaneUser.text, existingLaneUser.path);
    if (workrexUser !== null) {
      workrexRemoteNames = parseWorkrexRemoteNames(workrexUser.text, workrexUser.path);
    }
    userConfig = {
      kind: "already-exists",
      sourcePath: workrexUser?.path ?? null,
      existingPath: existingLaneUser.path,
    };
  } else if (workrexUser !== null) {
    const converted = convertWorkrexConfig(workrexUser.text, workrexUser.path);
    workrexRemoteNames = converted.remoteNames;
    if (isPlainObject(converted.converted.hosts)) {
      for (const name of Object.keys(converted.converted.hosts)) {
        laneHostNames.add(name);
      }
    }
    userConfig = {
      kind: "create",
      sourcePath: workrexUser.path,
      targetPath: laneUserConfigTarget,
      yamlText: converted.yamlText,
      droppedKeys: converted.droppedKeys,
      replacedKeys: converted.replacedKeys,
      renamedVars: converted.renamedVars,
    };
  }

  const unmappedRemotes = workrexRemoteNames.filter((name) => !laneHostNames.has(name));

  /** @type {MigrationPlan["projectConfigs"]} */
  const projectConfigs = [];
  /** @type {WorktreeAction[]} */
  const worktrees = [];
  /** @type {MigrationPlan["refused"]} */
  const refused = [];

  const probedGitDir = await probeGitDir(context.local, context.cwd);
  if (probedGitDir === null) {
    return {
      inRepo: false,
      mainRoot: null,
      workrexConfigDir,
      laneUserConfigTarget: existingLaneUser?.path ?? laneUserConfigTarget,
      userConfig,
      unmappedRemotes,
      projectConfigs,
      worktrees,
      refused,
    };
  }

  const mainRoot = await mainWorktreeRoot(context.local, context.cwd);
  const wtEntries = await worktreeList(context.local, mainRoot);
  const mainEntry = wtEntries.find((w) => w.isMain) ?? wtEntries[0];
  const hasWorkingTree = mainEntry ? !mainEntry.bare : true;

  if (hasWorkingTree) {
    await walkDirsSorted(mainRoot, async (dir, entries) => {
      const fileNames = new Set(
        entries
          .filter((entry) => !entry.isSymbolicLink() && entry.isFile())
          .map((entry) => entry.name),
      );
      const sourceName = WORKREX_PROJECT_CONFIG_NAMES.find((name) => fileNames.has(name));
      if (!sourceName) return;

      const sourcePath = join(dir, sourceName);
      const existingLane = await findFirstReadable(context.local, dir, LANE_PROJECT_CONFIG_NAMES);
      if (existingLane !== null) {
        projectConfigs.push({
          kind: "already-exists",
          sourcePath,
          existingPath: existingLane.path,
        });
        return;
      }

      const sourceText = await context.local.read(sourcePath);
      if (sourceText === null) return;
      const targetName = sourceName === ".workrex.yaml" ? ".lane.yaml" : ".lane.yml";
      const converted = convertWorkrexConfig(sourceText, sourcePath);
      projectConfigs.push({
        kind: "create",
        sourcePath,
        targetPath: join(dir, targetName),
        yamlText: converted.yamlText,
        droppedKeys: converted.droppedKeys,
        replacedKeys: converted.replacedKeys,
        renamedVars: converted.renamedVars,
      });
    });
  }

  const { worktrees: workrexMeta, branchBases } = await readWorkrexGitMetadata(
    context.local,
    mainRoot,
  );
  const pointers = await listPointers(context);

  /** @type {string | null} */
  let cachedProject = null;
  /** @type {string | undefined} */
  let cachedDefaultBranch;
  /** @type {LaneDriver | null} */
  let cachedRexDriver = null;
  /** @type {boolean | null} */
  let cachedRexAvailable = null;

  const getProject = async () => {
    if (cachedProject === null) {
      cachedProject = await projectOf(context.local, mainRoot);
    }
    return cachedProject;
  };

  const getDefaultBranch = async () => {
    if (cachedDefaultBranch === undefined) {
      try {
        cachedDefaultBranch = await defaultBranch(context.local, mainRoot);
      } catch {
        cachedDefaultBranch = "main";
      }
    }
    return cachedDefaultBranch;
  };

  const getRexDriver = async () => {
    if (cachedRexDriver === null) {
      cachedRexDriver = await context.driverFor("rex");
    }
    if (cachedRexAvailable === null) {
      cachedRexAvailable = await cachedRexDriver.available(null);
    }
    return { driver: cachedRexDriver, available: cachedRexAvailable };
  };

  for (const wt of wtEntries) {
    if (wt.isMain || wt.bare || wt.prunable) continue;

    const normPath = normalizeGitPath(wt.path);
    const slashIdx = normPath.lastIndexOf("/");
    const handle = slashIdx === -1 ? normPath : normPath.slice(slashIdx + 1);
    const meta = workrexMeta.get(handle);
    if (!meta) continue;

    const existingLane = await readLane(context.local, wt.path);
    if (existingLane !== null) {
      if (existingLane.host !== "local") continue;
      if (hasLivePointer(pointers, existingLane.project, existingLane.handle, existingLane.host)) {
        worktrees.push({ kind: "already-migrated", handle, worktree: normPath });
      } else {
        worktrees.push({ kind: "pointer-only", lane: existingLane });
      }
      continue;
    }

    const headless = (meta.attachment ?? "").trim().toLowerCase() === "headless";
    /** @type {"window" | "session"} */
    const mode = (meta.mode ?? "").trim().toLowerCase() === "session" ? "session" : "window";
    const target =
      mode === "session"
        ? (meta["target-session"] || meta["target-window"] || "").trim() || null
        : (meta["target-window"] || meta["target-session"] || "").trim() || null;
    const parentSession = (meta["window-session"] || "").trim() || null;
    const base = (wt.branch && branchBases.get(wt.branch)) || (await getDefaultBranch());
    const agent = (meta.agent || "").trim() || null;

    const windowToken = (meta["window-token"] ?? "").trim();
    const windowId = windowToken.length > 0 ? windowToken : target;

    /** @type {string | null} */
    let session = null;
    /** @type {string | null} */
    let epoch = null;

    if (!headless && windowId !== null) {
      const { driver, available } = await getRexDriver();
      if (available) {
        const ref = await driver.adopt(null, windowId);
        if (ref !== null) {
          const obs = await driver.status(ref);
          if (obs !== null) {
            const st = laneStatus(obs, null, context.now());
            if (st === "working" || st === "waiting") {
              /** @type {Extract<WorktreeAction, { kind: "refuse-mid-run" }>} */
              const refusedEntry = {
                kind: "refuse-mid-run",
                handle,
                worktree: normPath,
                status: st,
              };
              worktrees.push(refusedEntry);
              refused.push(refusedEntry);
              continue;
            }
          }
          session = ref;
          epoch = await driver.epoch(null);
        }
      }
    }

    const project = await getProject();
    /** @type {Lane} */
    const lane = {
      handle,
      project,
      host: "local",
      mux: "rex",
      worktree: normPath,
      branch: wt.branch ?? "",
      base,
      agent,
      session,
      launch: null,
      epoch,
      extraWindows: [],
      mode,
      target,
      parentSession,
      headless,
      homecoming: null,
      createdAt: context.now().toISOString(),
    };
    worktrees.push({ kind: "adopt", lane });
  }

  return {
    inRepo: true,
    mainRoot,
    workrexConfigDir,
    laneUserConfigTarget: existingLaneUser?.path ?? laneUserConfigTarget,
    userConfig,
    unmappedRemotes,
    projectConfigs,
    worktrees,
    refused,
  };
}

/**
 * @param {Context} context
 * @param {MigrationPlan} plan
 * @returns {Promise<void>}
 */
async function applyMigrationPlan(context, plan) {
  if (plan.userConfig.kind === "create") {
    await atomicWriteText(context.local, plan.userConfig.targetPath, plan.userConfig.yamlText);
  }

  for (const cfg of plan.projectConfigs) {
    if (cfg.kind === "create") {
      await atomicWriteText(context.local, cfg.targetPath, cfg.yamlText);
    }
  }

  const needsLaneWrite = plan.worktrees.some((wt) => wt.kind === "adopt");
  const localIo = needsLaneWrite ? await context.ioFor("local", "rex") : null;

  for (const wt of plan.worktrees) {
    if (wt.kind === "adopt") {
      await writeLane(/** @type {Io} */ (localIo), wt.lane);
      await writePointer(context, wt.lane);
    } else if (wt.kind === "pointer-only") {
      await writePointer(context, wt.lane);
    }
  }
}

/**
 * @param {string} filePath
 * @param {string} text
 * @param {(finding: ResidualFinding) => void} record
 */
function scanTextForWorkrex(filePath, text, record) {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (WORKREX_TEXT_RE.test(lines[i])) {
      record({
        kind: "line",
        path: filePath,
        lineNumber: i + 1,
        line: lines[i].trim(),
      });
    }
  }
}

/**
 * @param {string} rootDir
 * @param {{ allFilesAsLegacy?: boolean, skipStandardDirs?: boolean }} opts
 * @param {(finding: ResidualFinding) => void} record
 */
async function scanTreeForWorkrex(rootDir, opts, record) {
  const allFilesAsLegacy = opts.allFilesAsLegacy ?? false;
  const skipStandardDirs = opts.skipStandardDirs ?? true;
  /** @type {Set<string>} */
  const legacyDirPaths = new Set();

  await walkDirsSorted(
    rootDir,
    async (dir, entries) => {
      const parentIsLegacy = legacyDirPaths.has(dir);
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (skipStandardDirs && SKIP_WALK_DIRS.has(entry.name)) continue;
          if (parentIsLegacy || WORKREX_TEXT_RE.test(entry.name)) {
            legacyDirPaths.add(fullPath);
          }
          continue;
        }
        if (!entry.isFile()) continue;

        if (allFilesAsLegacy || parentIsLegacy || WORKREX_TEXT_RE.test(entry.name)) {
          record({ kind: "legacy-file", path: fullPath });
          continue;
        }

        let buf;
        try {
          buf = await readFile(fullPath);
        } catch {
          continue;
        }
        if (buf.includes(0)) continue;
        scanTextForWorkrex(fullPath, buf.toString("utf8"), record);
      }
    },
    { skipStandardDirs },
  );
}

/**
 * @param {Context} context
 * @param {MigrationPlan} plan
 * @param {boolean} dryRun
 * @returns {Promise<ResidualFinding[]>}
 */
async function findResidualWorkrexReferences(context, plan, dryRun) {
  /** @type {ResidualFinding[]} */
  const findings = [];
  /** @type {Set<string>} */
  const seen = new Set();

  /** @param {ResidualFinding} finding */
  const record = (finding) => {
    const key =
      finding.kind === "legacy-file"
        ? `file\0${finding.path}`
        : `line\0${finding.path}\0${finding.lineNumber}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push(finding);
  };

  await scanTreeForWorkrex(context.dirs.config, { skipStandardDirs: false }, record);
  if (dryRun && plan.userConfig.kind === "create") {
    scanTextForWorkrex(plan.userConfig.targetPath, plan.userConfig.yamlText, record);
  }

  await scanTreeForWorkrex(
    plan.workrexConfigDir,
    { allFilesAsLegacy: true, skipStandardDirs: false },
    record,
  );

  if (plan.inRepo && plan.mainRoot !== null) {
    await scanTreeForWorkrex(plan.mainRoot, { skipStandardDirs: true }, record);
    if (dryRun) {
      for (const cfg of plan.projectConfigs) {
        if (cfg.kind === "create") {
          scanTextForWorkrex(cfg.targetPath, cfg.yamlText, record);
        }
      }
    }
  }

  return findings;
}

/**
 * @param {string[]} lines
 * @param {Extract<ConfigAction, { kind: "create" }>} cfg
 */
function pushConfigDetails(lines, cfg) {
  if (cfg.droppedKeys.length > 0) {
    lines.push(`  Dropped keys: ${cfg.droppedKeys.join(", ")}`);
  }
  if (cfg.replacedKeys.length > 0) {
    lines.push(`  Replaced keys (omitted): ${cfg.replacedKeys.join(", ")}`);
  }
  if (cfg.renamedVars.length > 0) {
    const pairs = cfg.renamedVars.map(
      (name) => `${name} -> LANE_${name.slice("WORKREX_".length)}`,
    );
    lines.push(`  Renamed hook variables: ${pairs.join(", ")}`);
  }
}

/**
 * @param {MigrationPlan} plan
 * @param {ResidualFinding[]} residuals
 * @param {boolean} dryRun
 * @returns {string}
 */
function formatReport(plan, residuals, dryRun) {
  /** @type {string[]} */
  const lines = [];

  if (dryRun) {
    lines.push("Dry run: no files will be written.");
  }

  if (plan.userConfig.kind === "create") {
    const verb = dryRun ? "would convert" : "converted";
    lines.push(`User config: ${verb} ${plan.userConfig.sourcePath} -> ${plan.userConfig.targetPath}`);
    pushConfigDetails(lines, plan.userConfig);
  } else if (plan.userConfig.kind === "already-exists") {
    if (plan.userConfig.sourcePath !== null) {
      lines.push(
        `User config: kept existing ${plan.userConfig.existingPath} (skipped ${plan.userConfig.sourcePath})`,
      );
    } else {
      lines.push(`User config: already present at ${plan.userConfig.existingPath}`);
    }
  } else {
    lines.push("User config: no Workrex config found");
  }

  if (plan.unmappedRemotes.length > 0) {
    lines.push("Unmapped remotes (not written to hosts):");
    for (const remote of plan.unmappedRemotes) {
      lines.push(
        `  - ${remote}: add under hosts.${remote} in ${plan.laneUserConfigTarget} with os (macos, linux, or windows), projects, and multiplexer host names (rex, tuios, herdr)`,
      );
    }
  }

  if (plan.inRepo) {
    if (plan.projectConfigs.length === 0) {
      lines.push("Project configs: none found");
    } else {
      for (const cfg of plan.projectConfigs) {
        if (cfg.kind === "create") {
          const verb = dryRun ? "would convert" : "converted";
          lines.push(`Project config: ${verb} ${cfg.sourcePath} -> ${cfg.targetPath}`);
          pushConfigDetails(lines, cfg);
        } else {
          lines.push(
            `Project config: kept existing ${cfg.existingPath} (skipped ${cfg.sourcePath})`,
          );
        }
      }
    }

    if (plan.worktrees.length === 0) {
      lines.push("Local worktrees: no Workrex worktrees found");
    } else {
      for (const wt of plan.worktrees) {
        if (wt.kind === "adopt") {
          const verb = dryRun ? "would adopt" : "adopted";
          const l = wt.lane;
          const branchLabel = l.branch || "(detached)";
          const sessionLabel = l.headless
            ? "headless"
            : l.session
              ? `session=${l.session}`
              : "session=none";
          lines.push(
            `Worktree ${l.handle}: ${verb} (${l.worktree}, branch=${branchLabel}, base=${l.base}, mode=${l.mode}, ${sessionLabel})`,
          );
        } else if (wt.kind === "pointer-only") {
          const verb = dryRun ? "would write missing pointer" : "wrote missing pointer";
          lines.push(`Worktree ${wt.lane.handle}: ${verb} (${wt.lane.worktree})`);
        } else if (wt.kind === "already-migrated") {
          lines.push(`Worktree ${wt.handle}: already migrated (${wt.worktree})`);
        } else {
          lines.push(`Worktree ${wt.handle}: refused (${wt.status}; mid-run at ${wt.worktree})`);
        }
      }
    }
  }

  if (residuals.length === 0) {
    lines.push('Remaining "workrex" references: none');
  } else {
    lines.push('Remaining "workrex" references:');
    for (const item of residuals) {
      if (item.kind === "legacy-file") {
        lines.push(`  - ${item.path} (legacy file)`);
      } else {
        lines.push(`  - ${item.path}:${item.lineNumber}: ${item.line}`);
      }
    }
  }

  return `${lines.join("\n")}\n`;
}

/** @type {Command} */
export const command = {
  name: "migrate",
  aliases: [],
  summary: "Migrate Workrex configuration and local worktrees to lane.",
  flags: [
    {
      long: "dry-run",
      summary: "Print every planned change without writing files.",
    },
  ],
  positionals: [],
  subcommands: [],
  async run(context, args) {
    const dryRun = Boolean(
      args["dry-run"] ?? /** @type {Record<string, unknown> | undefined} */ (args.flags)?.["dry-run"],
    );

    const plan = await buildMigrationPlan(context);
    if (!dryRun) {
      await applyMigrationPlan(context, plan);
    }

    const residuals = await findResidualWorkrexReferences(context, plan, dryRun);
    context.stdout.write(formatReport(plan, residuals, dryRun));

    if (plan.refused.length > 0) {
      const list = plan.refused.map((r) => `${r.handle} (${r.status})`).join(", ");
      context.stderr.write(
        `Refused ${plan.refused.length} mid-run lane(s): ${list}. Wait for them to finish and run \`lane migrate\` again.\n`,
      );
      return EXIT.error;
    }

    return 0;
  },
};
