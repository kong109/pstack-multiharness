import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { chmod, lstat, readdir, readFile, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { EXIT, LaneError } from "../errors.mjs";
import {
  defaultBranch,
  gitCommonDir,
  mainWorktreeRoot,
  normalizeGitPath,
  probeGitDir,
  repoRoot,
  worktreeList,
} from "../git.mjs";
import {
  listPointers,
  projectOf,
  readLane,
  sessionName,
  worktreePath,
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
 *   mode: number | null,
 * } | {
 *   kind: "merge",
 *   sourcePath: string,
 *   targetPath: string,
 *   yamlText: string,
 *   addedKeys: string[],
 *   droppedKeys: string[],
 *   replacedKeys: string[],
 *   renamedVars: string[],
 *   mode: number | null,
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
 *   lookup: { windowToken: string, windowPrefix: string },
 * } | {
 *   kind: "pointer-only",
 *   lane: Lane,
 * } | {
 *   kind: "already-migrated",
 *   handle: string,
 *   worktree: string,
 * } | {
 *   kind: "conflict-pointer",
 *   handle: string,
 *   worktree: string,
 *   existingWorktree: string,
 * } | {
 *   kind: "refuse-mid-run",
 *   handle: string,
 *   worktree: string,
 *   status: "working" | "waiting",
 * } | {
 *   kind: "refuse-unavailable",
 *   handle: string,
 *   worktree: string,
 *   reason: string,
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
 *   commonDir: string | null,
 *   walkRoots: string[],
 *   workrexConfigDirs: string[],
 *   laneUserConfigTarget: string,
 *   userConfig: ConfigAction,
 *   unmappedRemotes: string[],
 *   projectConfigs: Array<Extract<ConfigAction, { kind: "create" | "already-exists" }>>,
 *   worktrees: WorktreeAction[],
 *   refused: Array<Extract<WorktreeAction, { kind: "refuse-mid-run" | "refuse-unavailable" }>>,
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

const TOP_LEVEL_STRING_FIELDS = [
  "main_branch",
  "base_branch",
  "worktree_dir",
  "window_prefix",
  "worktree_prefix",
  "agent",
  "default_session",
  "placement",
  "merge_strategy",
  "worktree_naming",
  "mode",
  "window_placement",
  "session_grouping",
];

const TOP_LEVEL_STRING_LIST_FIELDS = [
  "hook_shell",
  "post_create",
  "pre_merge",
  "pre_remove",
];

const FILE_LIST_CONTAINER_KEYS = ["files", "remote_files"];
const FILE_LIST_SUBKEYS = ["copy", "symlink"];
const PANE_STRING_FIELDS = ["name", "command", "split"];
const AUTO_NAME_STRING_FIELDS = ["command", "model", "system_prompt"];
const GITHUB_STRING_FIELDS = ["author", "reviewer"];
const PARITY_STRING_FIELDS = ["repo"];
const HOST_STRING_FIELDS = ["os", "projects", "rex", "tuios", "herdr"];
const AGENT_STRING_FIELDS = ["command", "type"];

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
 * Append serialized new top-level keys to existing YAML text without rewriting
 * untouched lines, comments, or scalar quoting. Falls back to full serialization
 * only when the existing document cannot accept appended block entries (e.g. a
 * root flow mapping).
 *
 * @param {string} existingText
 * @param {Record<string, unknown>} addedObj
 * @param {Record<string, unknown>} mergedObj
 * @returns {string}
 */
function mergeYamlText(existingText, addedObj, mergedObj) {
  const rawAdded = serializeYaml(addedObj);
  if (existingText.length === 0) {
    return rawAdded;
  }

  const eol = existingText.includes("\r\n") ? "\r\n" : "\n";
  const lines = existingText.split(/\r?\n/);

  let rootIndent = "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (
      trimmed.length === 0 ||
      trimmed.startsWith("#") ||
      trimmed.startsWith("%") ||
      trimmed === "---" ||
      trimmed === "..."
    ) {
      continue;
    }
    if (!trimmed.startsWith("{")) {
      const match = /^([ ]*)/.exec(line);
      if (match) rootIndent = match[1];
    }
    break;
  }

  const indentedAdded =
    rootIndent.length === 0
      ? rawAdded
      : rawAdded
          .split("\n")
          .map((line) => (line.length === 0 ? "" : `${rootIndent}${line}`))
          .join("\n");
  const addedBlock = eol === "\n" ? indentedAdded : indentedAdded.replaceAll("\n", eol);

  let docEndIndex = -1;
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\.\.\.(?:[ \t]+(?:#.*)?|[ \t]*)$/.test(line)) {
      docEndIndex = offset;
      break;
    }
    offset += line.length;
    if (existingText.startsWith("\r\n", offset)) {
      offset += 2;
    } else if (existingText.startsWith("\n", offset)) {
      offset += 1;
    }
  }

  let candidate;
  if (docEndIndex !== -1) {
    const before = existingText.slice(0, docEndIndex);
    const after = existingText.slice(docEndIndex);
    const sep = before.length === 0 || before.endsWith("\n") ? "" : eol;
    candidate = `${before}${sep}${addedBlock}${after}`;
  } else {
    const sep = existingText.endsWith("\n") ? "" : eol;
    candidate = `${existingText}${sep}${addedBlock}`;
  }

  try {
    const reparsed = parseYaml(candidate);
    if (
      isPlainObject(reparsed) &&
      Object.keys(mergedObj).every((key) => Object.hasOwn(reparsed, key))
    ) {
      return candidate;
    }
  } catch {}

  return serializeYaml(mergedObj);
}

/**
 * @param {unknown} value
 * @param {unknown} textValue
 * @returns {unknown}
 */
function coerceTextScalar(value, textValue) {
  if (
    (typeof value === "number" || typeof value === "boolean" || value instanceof Date) &&
    typeof textValue === "string"
  ) {
    return textValue;
  }
  return value;
}

/**
 * @param {unknown} value
 * @param {unknown} textValue
 * @returns {unknown}
 */
function coerceStringList(value, textValue) {
  if (!Array.isArray(value) || !Array.isArray(textValue)) return value;
  return value.map((item, idx) => coerceTextScalar(item, textValue[idx]));
}

/**
 * @param {unknown} obj
 * @param {unknown} textObj
 * @param {string[]} fields
 */
function coerceObjectStringFields(obj, textObj, fields) {
  if (!isPlainObject(obj) || !isPlainObject(textObj)) return;
  for (const field of fields) {
    if (Object.hasOwn(obj, field) && Object.hasOwn(textObj, field)) {
      defineOwn(obj, field, coerceTextScalar(obj[field], textObj[field]));
    }
  }
}

/**
 * @param {unknown} panes
 * @param {unknown} textPanes
 */
function coercePaneList(panes, textPanes) {
  if (!Array.isArray(panes) || !Array.isArray(textPanes)) return;
  for (let i = 0; i < panes.length; i++) {
    coerceObjectStringFields(panes[i], textPanes[i], PANE_STRING_FIELDS);
  }
}

/**
 * @param {Record<string, unknown>} obj
 * @param {Record<string, unknown>} textObj
 * @returns {Record<string, unknown>}
 */
function rekeyDynamicMap(obj, textObj) {
  /** @type {Record<string, unknown>} */
  const rekeyed = {};
  /** @type {Set<string>} */
  const usedSourceKeys = new Set();

  for (const textKey of Object.keys(textObj)) {
    /** @type {string | null} */
    let sourceKey = null;
    if (Object.hasOwn(obj, textKey)) {
      sourceKey = textKey;
    } else if (textKey.length > 0) {
      try {
        const coercedKey = String(parseYaml(textKey));
        if (Object.hasOwn(obj, coercedKey)) {
          sourceKey = coercedKey;
        }
      } catch {}
    }
    if (sourceKey !== null) {
      defineOwn(rekeyed, textKey, obj[sourceKey]);
      usedSourceKeys.add(sourceKey);
    }
  }

  for (const [key, value] of Object.entries(obj)) {
    if (!usedSourceKeys.has(key) && !Object.hasOwn(rekeyed, key)) {
      defineOwn(rekeyed, key, value);
    }
  }

  return rekeyed;
}

/**
 * @param {Record<string, unknown>} obj
 * @param {unknown} textObj
 */
function preserveSchemaStringScalars(obj, textObj) {
  if (!isPlainObject(textObj)) return;

  coerceObjectStringFields(obj, textObj, TOP_LEVEL_STRING_FIELDS);

  for (const key of TOP_LEVEL_STRING_LIST_FIELDS) {
    if (Object.hasOwn(obj, key) && Object.hasOwn(textObj, key)) {
      defineOwn(obj, key, coerceStringList(obj[key], textObj[key]));
    }
  }

  for (const containerKey of FILE_LIST_CONTAINER_KEYS) {
    const sub = obj[containerKey];
    const textSub = textObj[containerKey];
    if (!isPlainObject(sub) || !isPlainObject(textSub)) continue;
    for (const subKey of FILE_LIST_SUBKEYS) {
      if (Object.hasOwn(sub, subKey) && Object.hasOwn(textSub, subKey)) {
        defineOwn(sub, subKey, coerceStringList(sub[subKey], textSub[subKey]));
      }
    }
  }

  if (isPlainObject(obj.status_icons) && isPlainObject(textObj.status_icons)) {
    for (const key of Object.keys(obj.status_icons)) {
      if (Object.hasOwn(textObj.status_icons, key)) {
        defineOwn(
          obj.status_icons,
          key,
          coerceTextScalar(obj.status_icons[key], textObj.status_icons[key]),
        );
      }
    }
  }

  coerceObjectStringFields(obj.auto_name, textObj.auto_name, AUTO_NAME_STRING_FIELDS);
  coerceObjectStringFields(obj.github, textObj.github, GITHUB_STRING_FIELDS);
  coerceObjectStringFields(obj.parity, textObj.parity, PARITY_STRING_FIELDS);

  coercePaneList(obj.panes, textObj.panes);

  if (Array.isArray(obj.windows) && Array.isArray(textObj.windows)) {
    for (let i = 0; i < obj.windows.length; i++) {
      coerceObjectStringFields(obj.windows[i], textObj.windows[i], ["name"]);
      if (isPlainObject(obj.windows[i]) && isPlainObject(textObj.windows[i])) {
        coercePaneList(obj.windows[i].panes, textObj.windows[i].panes);
      }
    }
  }

  if (isPlainObject(obj.layouts) && isPlainObject(textObj.layouts)) {
    const layouts = rekeyDynamicMap(obj.layouts, textObj.layouts);
    defineOwn(obj, "layouts", layouts);
    for (const [name, layout] of Object.entries(layouts)) {
      if (!Object.hasOwn(textObj.layouts, name)) continue;
      const textLayout = textObj.layouts[name];
      if (isPlainObject(layout) && isPlainObject(textLayout)) {
        coercePaneList(layout.panes, textLayout.panes);
      }
    }
  }

  if (isPlainObject(obj.agents) && isPlainObject(textObj.agents)) {
    const agents = rekeyDynamicMap(obj.agents, textObj.agents);
    defineOwn(obj, "agents", agents);
    for (const [agentName, entry] of Object.entries(agents)) {
      if (!Object.hasOwn(textObj.agents, agentName)) continue;
      const textEntry = textObj.agents[agentName];
      if (isPlainObject(entry) && isPlainObject(textEntry)) {
        coerceObjectStringFields(entry, textEntry, AGENT_STRING_FIELDS);
        if (Object.hasOwn(entry, "args") && Object.hasOwn(textEntry, "args")) {
          defineOwn(entry, "args", coerceStringList(entry.args, textEntry.args));
        }
        if (isPlainObject(entry.env) && isPlainObject(textEntry.env)) {
          for (const [envKey, envVal] of Object.entries(entry.env)) {
            if (!Object.hasOwn(textEntry.env, envKey)) continue;
            const textEnvVal = textEntry.env[envKey];
            if (isPlainObject(envVal) && isPlainObject(textEnvVal)) {
              coerceObjectStringFields(envVal, textEnvVal, ["from_env"]);
            } else {
              defineOwn(entry.env, envKey, coerceTextScalar(envVal, textEnvVal));
            }
          }
        }
      } else {
        defineOwn(agents, agentName, coerceTextScalar(entry, textEntry));
      }
    }
  }

  if (isPlainObject(obj.hosts) && isPlainObject(textObj.hosts)) {
    const hosts = rekeyDynamicMap(obj.hosts, textObj.hosts);
    defineOwn(obj, "hosts", hosts);
    for (const [hostName, hostVal] of Object.entries(hosts)) {
      if (!Object.hasOwn(textObj.hosts, hostName)) continue;
      coerceObjectStringFields(hostVal, textObj.hosts[hostName], HOST_STRING_FIELDS);
    }
  }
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
  let parsedText = null;
  try {
    parsedText = parseYaml(text, { scalars: "text" });
  } catch {
    parsedText = null;
  }
  preserveSchemaStringScalars(parsed, parsedText);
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
 * @param {string} p
 * @returns {string}
 */
function canonOrSelf(p) {
  try {
    return normalizeGitPath(realpathSync(p));
  } catch {
    const abs = resolve(p);
    let cur = abs;
    /** @type {string[]} */
    const tail = [];
    while (true) {
      const parent = dirname(cur);
      if (parent === cur) {
        return normalizeGitPath(abs);
      }
      tail.push(basename(cur));
      cur = parent;
      try {
        const realParent = realpathSync(cur);
        return normalizeGitPath(join(realParent, ...tail.reverse()));
      } catch {}
    }
  }
}

/**
 * @param {string[]} dirs
 * @returns {string[]}
 */
function dedupePaths(dirs) {
  /** @type {string[]} */
  const out = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const dir of dirs) {
    const key = canonOrSelf(dir);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(dir);
  }
  return out;
}

/**
 * @param {string} laneDir
 * @param {string | undefined} xdgEnv
 * @param {string} fallbackDir
 * @returns {string[]}
 */
function resolveWorkrexDirs(laneDir, xdgEnv, fallbackDir) {
  /** @type {string[]} */
  const candidates = [];
  if (basename(laneDir) === "lane") {
    candidates.push(join(dirname(laneDir), "workrex"));
  }
  if (typeof xdgEnv === "string" && xdgEnv.length > 0 && isAbsolute(xdgEnv)) {
    candidates.push(join(xdgEnv, "workrex"));
  }
  candidates.push(fallbackDir);
  return dedupePaths(candidates);
}

/**
 * @param {Context} context
 * @returns {string[]}
 */
function resolveWorkrexConfigDirs(context) {
  return resolveWorkrexDirs(
    context.dirs.config,
    context.env.XDG_CONFIG_HOME,
    join(context.home, ".config", "workrex"),
  );
}

/**
 * @param {Context} context
 * @returns {string[]}
 */
function resolveWorkrexStateDirs(context) {
  return resolveWorkrexDirs(
    context.dirs.state,
    context.env.XDG_STATE_HOME,
    join(context.home, ".local", "state", "workrex"),
  );
}

/**
 * @param {string[]} stateDirs
 * @returns {Promise<Map<string, { windowId: string, primary: boolean }>>}
 */
async function loadRexWindowsMap(stateDirs) {
  /** @type {Map<string, { windowId: string, primary: boolean }>} */
  const map = new Map();

  for (const stateDir of stateDirs) {
    const rexDir = join(stateDir, "rex-windows");
    let names;
    try {
      names = (await readdir(rexDir)).filter((name) => name.endsWith(".json")).sort();
    } catch {
      continue;
    }

    for (const name of names) {
      let raw;
      try {
        raw = await readFile(join(rexDir, name), "utf8");
      } catch {
        continue;
      }
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!isPlainObject(parsed)) continue;
      const token = typeof parsed.token === "string" ? parsed.token.trim() : "";
      const windowId = typeof parsed.window_id === "string" ? parsed.window_id.trim() : "";
      if (token.length === 0 || windowId.length === 0) continue;

      const primary = parsed.primary !== false;
      const existing = map.get(token);
      if (!existing || (!existing.primary && primary)) {
        map.set(token, { windowId, primary });
      }
    }
  }

  return map;
}

/**
 * @param {string} filePath
 * @returns {Promise<number | null>}
 */
async function readFileMode(filePath) {
  try {
    const info = await stat(filePath);
    return info.mode & 0o777;
  } catch {
    return null;
  }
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
    try {
      const info = await stat(candidate);
      if (!info.isFile()) continue;
    } catch (err) {
      if (err && typeof err === "object" && "code" in err && err.code !== "ENOENT") {
        continue;
      }
    }
    const text = await io.read(candidate);
    if (text !== null) {
      return { path: candidate, text };
    }
  }
  return null;
}

/**
 * @param {string} dirPath
 * @returns {Promise<boolean>}
 */
async function hasDotGit(dirPath) {
  try {
    await lstat(join(dirPath, ".git"));
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string} dir
 * @param {import("node:fs").Dirent} entry
 * @returns {Promise<boolean>}
 */
async function isRegularFileEntry(dir, entry) {
  if (entry.isFile()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    const info = await stat(join(dir, entry.name));
    return info.isFile();
  } catch {
    return false;
  }
}

/**
 * @param {string} rootDir
 * @param {(dir: string, entries: import("node:fs").Dirent[]) => Promise<void>} onDir
 * @param {{ skipStandardDirs?: boolean, skipCanonDirs?: Set<string> }} [opts]
 */
async function walkDirsSorted(rootDir, onDir, opts = {}) {
  const skipStandardDirs = opts.skipStandardDirs ?? true;
  const skipCanonDirs = opts.skipCanonDirs ?? null;
  if (skipCanonDirs && skipCanonDirs.has(canonOrSelf(rootDir))) {
    return;
  }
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
    const childPath = join(rootDir, entry.name);
    if (skipCanonDirs && skipCanonDirs.has(canonOrSelf(childPath))) continue;
    if (skipStandardDirs && (await hasDotGit(childPath))) continue;
    await walkDirsSorted(childPath, onDir, opts);
  }
}

/**
 * @param {string} dir
 * @param {boolean} isBare
 * @returns {string}
 */
function projectDirName(dir, isBare) {
  const norm = normalizeGitPath(dir);
  const slashIdx = norm.lastIndexOf("/");
  const base = slashIdx === -1 ? norm : norm.slice(slashIdx + 1);
  if (isBare) {
    if (base.startsWith(".")) {
      const parentNorm = slashIdx <= 0 ? norm : norm.slice(0, slashIdx);
      const parentSlash = parentNorm.lastIndexOf("/");
      const parentBase = parentSlash === -1 ? parentNorm : parentNorm.slice(parentSlash + 1);
      return parentBase || base;
    }
    if (base.endsWith(".git") && base.length > 4) {
      return base.slice(0, -4);
    }
  }
  return base;
}

/**
 * @param {Record<string, unknown> | null} parsed
 * @param {string[]} out
 */
function collectWorktreeDir(parsed, out) {
  if (parsed === null) return;
  const val = parsed.worktree_dir;
  if (typeof val === "string" && val.trim().length > 0) {
    out.push(val);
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
 * @param {string} canonWtPath
 * @returns {{ same: boolean, conflict: Pointer | null }}
 */
function inspectLivePointers(pointers, project, handle, host, canonWtPath) {
  let same = false;
  /** @type {Pointer | null} */
  let conflict = null;
  for (const p of pointers) {
    if (p.forgotten || p.project !== project || p.handle !== handle || p.host !== host) {
      continue;
    }
    if (canonOrSelf(p.worktree) === canonWtPath) {
      same = true;
    } else if (conflict === null) {
      conflict = p;
    }
  }
  return { same, conflict };
}

/**
 * @param {Io} io
 * @param {string} targetPath
 * @param {string} content
 * @param {number | null} [mode]
 * @returns {Promise<void>}
 */
async function atomicWriteText(io, targetPath, content, mode = null) {
  let writeTarget = targetPath;
  try {
    const info = await lstat(targetPath);
    if (info.isSymbolicLink()) {
      writeTarget = await realpath(targetPath);
    }
  } catch {}

  const tmpPath = join(
    tmpdir(),
    `lane-migrate-${process.pid}-${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    await writeFile(tmpPath, content, "utf8");
    if (typeof mode === "number") {
      try {
        await chmod(tmpPath, mode & 0o777);
      } catch {}
    }
    await io.put(tmpPath, writeTarget);
  } finally {
    await unlink(tmpPath).catch(() => {});
  }
}

/**
 * @param {Context} context
 */
function createRexInspectDeps(context) {
  /** @type {LaneDriver | null} */
  let cachedRexDriver = null;
  /** @type {boolean | null} */
  let cachedRexAvailable = null;
  /** @type {string | null} */
  let cachedRexUnavailableReason = null;
  /** @type {Map<string, { windowId: string, primary: boolean }> | null} */
  let cachedRexWindows = null;

  return {
    async getRexDriver() {
      if (cachedRexAvailable === null) {
        try {
          if (cachedRexDriver === null) {
            cachedRexDriver = await context.driverFor("rex");
          }
          cachedRexAvailable = await cachedRexDriver.available(null);
          if (!cachedRexAvailable) {
            cachedRexUnavailableReason = "Rex driver unavailable";
          }
        } catch (err) {
          cachedRexAvailable = false;
          cachedRexUnavailableReason = err instanceof Error ? err.message : String(err);
        }
      }
      return {
        driver: cachedRexDriver,
        available: cachedRexAvailable,
        reason: cachedRexUnavailableReason ?? "Rex driver unavailable",
      };
    },
    async getRexWindows() {
      if (cachedRexWindows === null) {
        cachedRexWindows = await loadRexWindowsMap(resolveWorkrexStateDirs(context));
      }
      return cachedRexWindows;
    },
  };
}

/**
 * @param {Context} context
 * @param {{
 *   handle: string,
 *   target: string | null,
 *   windowToken: string,
 *   windowPrefix: string,
 *   existingSession?: string | null,
 *   existingEpoch?: string | null,
 * }} input
 * @param {ReturnType<typeof createRexInspectDeps>} deps
 * @returns {Promise<
 *   | { kind: "ok", session: string | null, epoch: string | null }
 *   | { kind: "refuse-mid-run", status: "working" | "waiting" }
 *   | { kind: "refuse-unavailable", reason: string }
 * >}
 */
async function inspectWorktreeSession(context, input, deps) {
  const { driver, available, reason } = await deps.getRexDriver();
  if (!available || driver === null) {
    return { kind: "refuse-unavailable", reason };
  }

  try {
    /** @type {string | null} */
    let ref = input.existingSession ?? null;
    if (ref === null) {
      if (input.windowToken.length > 0) {
        const rexWindows = await deps.getRexWindows();
        const nativeId = rexWindows.get(input.windowToken)?.windowId ?? input.windowToken;
        ref = await driver.adopt(null, nativeId);
      } else {
        /** @type {string[]} */
        const rawCandidates =
          input.target !== null
            ? [
                input.target,
                ...(input.windowPrefix && !input.target.startsWith(input.windowPrefix)
                  ? [sessionName(input.windowPrefix, input.target)]
                  : []),
              ]
            : [sessionName(input.windowPrefix, input.handle), input.handle];
        const candidates = [...new Set(rawCandidates.filter((name) => name.length > 0))];
        for (const name of candidates) {
          const found = await driver.find(null, name);
          if (found !== null) {
            ref = found;
            break;
          }
        }
      }
    }

    if (ref === null) {
      return { kind: "ok", session: null, epoch: null };
    }

    const obs = await driver.status(ref);
    if (obs !== null) {
      const st = laneStatus(obs, null, context.now());
      if (st === "working" || st === "waiting") {
        return { kind: "refuse-mid-run", status: st };
      }
      const epoch =
        input.existingSession && input.existingEpoch !== undefined
          ? input.existingEpoch
          : await driver.epoch(null);
      return { kind: "ok", session: ref, epoch };
    }

    const isAlive = await driver.alive(ref);
    if (isAlive) {
      const epoch =
        input.existingSession && input.existingEpoch !== undefined
          ? input.existingEpoch
          : await driver.epoch(null);
      return { kind: "ok", session: ref, epoch };
    }
    return { kind: "ok", session: null, epoch: null };
  } catch (err) {
    return {
      kind: "refuse-unavailable",
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * @param {Context} context
 * @returns {Promise<MigrationPlan>}
 */
async function buildMigrationPlan(context) {
  const workrexConfigDirs = resolveWorkrexConfigDirs(context);
  const laneUserConfigTarget = join(context.dirs.config, "config.yaml");

  const existingLaneUser = await findFirstReadable(
    context.local,
    context.dirs.config,
    USER_CONFIG_NAMES,
  );

  /** @type {{ path: string, text: string } | null} */
  let workrexUser = null;
  for (const dir of workrexConfigDirs) {
    workrexUser = await findFirstReadable(context.local, dir, USER_CONFIG_NAMES);
    if (workrexUser !== null) break;
  }

  /** @type {ConfigAction} */
  let userConfig = { kind: "none" };
  /** @type {Set<string>} */
  const laneHostNames = new Set();
  /** @type {string[]} */
  let workrexRemoteNames = [];
  /** @type {string[]} */
  const workrexUserDirs = [];
  /** @type {string[]} */
  const laneUserDirs = [];
  /** @type {Record<string, unknown>} */
  let effectiveUserConfig = {};

  if (existingLaneUser !== null) {
    const existingObj = parseYamlMapping(existingLaneUser.text, existingLaneUser.path) ?? {};
    collectWorktreeDir(existingObj, laneUserDirs);
    effectiveUserConfig = existingObj;
    if (isPlainObject(existingObj.hosts)) {
      for (const name of Object.keys(existingObj.hosts)) {
        laneHostNames.add(name);
      }
    }

    if (workrexUser !== null) {
      const converted = convertWorkrexConfig(workrexUser.text, workrexUser.path);
      workrexRemoteNames = converted.remoteNames;
      collectWorktreeDir(converted.converted, workrexUserDirs);

      /** @type {Record<string, unknown>} */
      const merged = {};
      for (const [key, value] of Object.entries(existingObj)) {
        defineOwn(merged, key, value);
      }
      /** @type {Record<string, unknown>} */
      const addedObj = {};
      /** @type {string[]} */
      const addedKeys = [];
      for (const [key, value] of Object.entries(converted.converted)) {
        if (Object.hasOwn(existingObj, key)) continue;
        if (key === "panes" && Object.hasOwn(existingObj, "windows")) continue;
        if (key === "windows" && Object.hasOwn(existingObj, "panes")) continue;
        defineOwn(merged, key, value);
        defineOwn(addedObj, key, value);
        addedKeys.push(key);
      }
      effectiveUserConfig = merged;

      if (isPlainObject(merged.hosts)) {
        for (const name of Object.keys(merged.hosts)) {
          laneHostNames.add(name);
        }
      }

      if (addedKeys.length > 0) {
        const [existingMode, sourceMode] = await Promise.all([
          readFileMode(existingLaneUser.path),
          readFileMode(workrexUser.path),
        ]);
        /** @type {number | null} */
        let mode = null;
        if (existingMode !== null && sourceMode !== null) {
          mode = ((existingMode & 0o700) | 0o600) | (existingMode & sourceMode & 0o077);
        } else if (existingMode !== null || sourceMode !== null) {
          const knownMode = /** @type {number} */ (existingMode ?? sourceMode);
          mode = ((knownMode & 0o700) | 0o600) | (knownMode & 0o077);
        }
        userConfig = {
          kind: "merge",
          sourcePath: workrexUser.path,
          targetPath: existingLaneUser.path,
          yamlText: mergeYamlText(existingLaneUser.text, addedObj, merged),
          addedKeys,
          droppedKeys: converted.droppedKeys,
          replacedKeys: converted.replacedKeys,
          renamedVars: converted.renamedVars,
          mode,
        };
      } else {
        userConfig = {
          kind: "already-exists",
          sourcePath: workrexUser.path,
          existingPath: existingLaneUser.path,
        };
      }
    } else {
      userConfig = {
        kind: "already-exists",
        sourcePath: null,
        existingPath: existingLaneUser.path,
      };
    }
  } else if (workrexUser !== null) {
    const converted = convertWorkrexConfig(workrexUser.text, workrexUser.path);
    workrexRemoteNames = converted.remoteNames;
    collectWorktreeDir(converted.converted, workrexUserDirs);
    effectiveUserConfig = converted.converted;
    if (isPlainObject(converted.converted.hosts)) {
      for (const name of Object.keys(converted.converted.hosts)) {
        laneHostNames.add(name);
      }
    }
    const sourceMode = await readFileMode(workrexUser.path);
    const mode = sourceMode !== null ? (sourceMode & 0o077) | 0o600 : null;
    userConfig = {
      kind: "create",
      sourcePath: workrexUser.path,
      targetPath: laneUserConfigTarget,
      yamlText: converted.yamlText,
      droppedKeys: converted.droppedKeys,
      replacedKeys: converted.replacedKeys,
      renamedVars: converted.renamedVars,
      mode,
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
      commonDir: null,
      walkRoots: [],
      workrexConfigDirs,
      laneUserConfigTarget: existingLaneUser?.path ?? laneUserConfigTarget,
      userConfig,
      unmappedRemotes,
      projectConfigs,
      worktrees,
      refused,
    };
  }

  const mainRoot = await mainWorktreeRoot(context.local, context.cwd);
  const commonDir = await gitCommonDir(context.local, mainRoot);
  const wtEntries = await worktreeList(context.local, mainRoot);
  const mainEntry = wtEntries.find((w) => w.isMain) ?? wtEntries[0];
  const isBare = Boolean(mainEntry?.bare);

  /** @type {string | null} */
  let activeRoot = null;
  try {
    activeRoot = await repoRoot(context.local, context.cwd);
  } catch {
    activeRoot = null;
  }

  /** @type {string[]} */
  const walkRoots = [];
  /** @type {Set<string>} */
  const seenWalkRoots = new Set();
  const addWalkRoot = (/** @type {string | null} */ dir) => {
    if (!dir) return;
    const canon = canonOrSelf(dir);
    if (seenWalkRoots.has(canon)) return;
    seenWalkRoots.add(canon);
    walkRoots.push(dir);
  };
  if (!isBare && canonOrSelf(mainRoot) !== canonOrSelf(commonDir)) {
    addWalkRoot(mainRoot);
  }
  addWalkRoot(activeRoot);

  /** @type {string[]} */
  const workrexProjectDirs = [];
  /** @type {string[]} */
  const laneProjectDirs = [];
  /** @type {Record<string, unknown> | null} */
  let rootProjectConfig = null;
  const skipCommonCanonDirs = new Set([canonOrSelf(commonDir)]);

  for (const walkRoot of walkRoots) {
    await walkDirsSorted(
      walkRoot,
      async (dir, entries) => {
        /** @type {Set<string>} */
        const fileNames = new Set();
        for (const entry of entries) {
          if (await isRegularFileEntry(dir, entry)) {
            fileNames.add(entry.name);
          }
        }
        const sourceName = WORKREX_PROJECT_CONFIG_NAMES.find((name) => fileNames.has(name));
        if (!sourceName) {
          if (dir === walkRoot) {
            const existingOnly = await findFirstReadable(
              context.local,
              dir,
              LANE_PROJECT_CONFIG_NAMES,
            );
            if (existingOnly !== null) {
              try {
                const parsedOnly = parseYamlMapping(existingOnly.text, existingOnly.path);
                collectWorktreeDir(parsedOnly, laneProjectDirs);
                if (rootProjectConfig === null && parsedOnly !== null) {
                  rootProjectConfig = parsedOnly;
                }
              } catch {}
            }
          }
          return;
        }

        const sourcePath = join(dir, sourceName);
        const existingLane = await findFirstReadable(context.local, dir, LANE_PROJECT_CONFIG_NAMES);
        if (existingLane !== null) {
          /** @type {Record<string, unknown> | null} */
          let existingProjObj = null;
          /** @type {Record<string, unknown> | null} */
          let workrexProjObj = null;
          try {
            existingProjObj = parseYamlMapping(existingLane.text, existingLane.path);
            collectWorktreeDir(existingProjObj, laneProjectDirs);
          } catch {}
          try {
            const peekSource = await context.local.read(sourcePath);
            if (peekSource !== null) {
              workrexProjObj = parseYamlMapping(peekSource, sourcePath);
              collectWorktreeDir(workrexProjObj, workrexProjectDirs);
            }
          } catch {}
          if (dir === walkRoot && rootProjectConfig === null) {
            if (existingProjObj !== null || workrexProjObj !== null) {
              rootProjectConfig = { ...(workrexProjObj ?? {}), ...(existingProjObj ?? {}) };
            }
          }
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
        collectWorktreeDir(converted.converted, workrexProjectDirs);
        if (dir === walkRoot && rootProjectConfig === null) {
          rootProjectConfig = converted.converted;
        }
        projectConfigs.push({
          kind: "create",
          sourcePath,
          targetPath: join(dir, targetName),
          yamlText: converted.yamlText,
          droppedKeys: converted.droppedKeys,
          replacedKeys: converted.replacedKeys,
          renamedVars: converted.renamedVars,
          mode: null,
        });
      },
      { skipCanonDirs: skipCommonCanonDirs },
    );
  }

  const { worktrees: workrexMeta, branchBases } = await readWorkrexGitMetadata(
    context.local,
    mainRoot,
  );
  const pointers = await listPointers(context);

  const projectNameForWorktrees = projectDirName(isBare ? commonDir : mainRoot, isBare);
  const normCommonDir = normalizeGitPath(commonDir);
  const commonBase = basename(normCommonDir);
  const rawBareNameIfDotGit =
    isBare && commonBase.endsWith(".git") && commonBase.length > 4 ? commonBase : null;

  /** @type {string[]} */
  const anchors = isBare
    ? dedupePaths([commonBase.startsWith(".") ? dirname(normCommonDir) : commonDir, commonDir])
    : [mainRoot];

  /** @type {string[]} */
  const defaultProjectNames = isBare
    ? [...new Set([rawBareNameIfDotGit, projectNameForWorktrees].filter(/** @type {(v: string | null) => v is string} */ ((v) => Boolean(v))))]
    : [projectNameForWorktrees];

  /** @type {string[]} */
  const templateProjectNames = isBare
    ? [...new Set([projectNameForWorktrees, rawBareNameIfDotGit].filter(/** @type {(v: string | null) => v is string} */ ((v) => Boolean(v))))]
    : [projectNameForWorktrees];

  /** @type {Array<string | null>} */
  const worktreeDirTemplates = [];
  /** @type {Set<string | null>} */
  const seenTemplates = new Set();
  for (const tpl of [
    ...workrexProjectDirs,
    ...workrexUserDirs,
    null,
    ...laneProjectDirs,
    ...laneUserDirs,
  ]) {
    if (!seenTemplates.has(tpl)) {
      seenTemplates.add(tpl);
      worktreeDirTemplates.push(tpl);
    }
  }

  /** @type {Map<string, import("../git.mjs").WorktreeEntry>} */
  const linkedByCanonPath = new Map();
  for (const wt of wtEntries) {
    if (wt.isMain || wt.bare || wt.prunable) continue;
    linkedByCanonPath.set(canonOrSelf(wt.path), wt);
  }

  /** @type {Map<string, { handle: string, meta: Record<string, string> }>} */
  const matchedByCanonPath = new Map();
  /** @type {Set<string>} */
  const claimedHandles = new Set();

  for (const [handle, meta] of workrexMeta.entries()) {
    let matched = false;
    for (const tpl of worktreeDirTemplates) {
      const projNames = tpl === null ? defaultProjectNames : templateProjectNames;
      for (const anchor of anchors) {
        for (const projName of projNames) {
          let expected;
          try {
            expected = worktreePath(anchor, handle, {
              worktreeDir: tpl,
              home: context.home,
              projectName: projName,
            });
          } catch {
            continue;
          }
          const canonExpected = canonOrSelf(expected);
          if (linkedByCanonPath.has(canonExpected) && !matchedByCanonPath.has(canonExpected)) {
            matchedByCanonPath.set(canonExpected, { handle, meta });
            claimedHandles.add(handle);
            matched = true;
            break;
          }
        }
        if (matched) break;
      }
      if (matched) break;
    }
  }

  for (const [handle, meta] of workrexMeta.entries()) {
    if (claimedHandles.has(handle)) continue;
    /** @type {string[]} */
    const candidates = [];
    for (const [canonPath, wt] of linkedByCanonPath.entries()) {
      if (matchedByCanonPath.has(canonPath)) continue;
      if (basename(normalizeGitPath(wt.path)) !== handle) continue;
      if (!wt.branch || !branchBases.has(wt.branch)) continue;
      candidates.push(canonPath);
    }
    if (candidates.length === 1) {
      matchedByCanonPath.set(candidates[0], { handle, meta });
      claimedHandles.add(handle);
    }
  }

  const projectWindowPrefix =
    typeof rootProjectConfig?.window_prefix === "string"
      ? rootProjectConfig.window_prefix
      : undefined;
  const userWindowPrefix =
    typeof effectiveUserConfig.window_prefix === "string"
      ? effectiveUserConfig.window_prefix
      : undefined;
  const projectNerdfont =
    typeof rootProjectConfig?.nerdfont === "boolean" ? rootProjectConfig.nerdfont : undefined;
  const userNerdfont =
    typeof effectiveUserConfig.nerdfont === "boolean" ? effectiveUserConfig.nerdfont : undefined;
  const effectiveNerdfont = projectNerdfont ?? userNerdfont ?? false;
  const rawWindowPrefix =
    projectWindowPrefix ?? userWindowPrefix ?? (effectiveNerdfont ? "\u{f418} " : "wr-");
  const windowPrefix = rawWindowPrefix.replaceAll("{project}", projectNameForWorktrees);

  /** @type {string | null} */
  let cachedProject = null;
  /** @type {string | undefined} */
  let cachedDefaultBranch;
  const rexDeps = createRexInspectDeps(context);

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

  for (const wt of wtEntries) {
    if (wt.isMain || wt.bare || wt.prunable) continue;

    const canonWtPath = canonOrSelf(wt.path);
    const matched = matchedByCanonPath.get(canonWtPath);
    if (!matched) continue;

    const { handle, meta } = matched;
    const normPath = normalizeGitPath(wt.path);

    const existingLane = await readLane(context.local, wt.path);
    if (existingLane !== null) {
      if (existingLane.host !== "local") continue;
      const ptrState = inspectLivePointers(
        pointers,
        existingLane.project,
        existingLane.handle,
        existingLane.host,
        canonWtPath,
      );
      if (ptrState.conflict !== null) {
        worktrees.push({
          kind: "conflict-pointer",
          handle: existingLane.handle,
          worktree: normPath,
          existingWorktree: normalizeGitPath(ptrState.conflict.worktree),
        });
      } else if (ptrState.same) {
        worktrees.push({ kind: "already-migrated", handle, worktree: normPath });
      } else {
        worktrees.push({ kind: "pointer-only", lane: existingLane });
      }
      continue;
    }

    const project = await getProject();
    const ptrState = inspectLivePointers(pointers, project, handle, "local", canonWtPath);
    if (ptrState.conflict !== null) {
      worktrees.push({
        kind: "conflict-pointer",
        handle,
        worktree: normPath,
        existingWorktree: normalizeGitPath(ptrState.conflict.worktree),
      });
      continue;
    }

    const headless = (meta.attachment ?? "").trim().toLowerCase() === "headless";
    /** @type {"window" | "session"} */
    const mode = (meta.mode ?? "").trim().toLowerCase() === "session" ? "session" : "window";
    const target =
      mode === "session"
        ? (meta["target-session"] ?? "").trim() || null
        : (meta["target-window"] ?? "").trim() || null;
    const parentSession = (meta["window-session"] || "").trim() || null;
    const base = (wt.branch && branchBases.get(wt.branch)) || (await getDefaultBranch());
    const agent = (meta.agent || "").trim() || null;
    const windowToken = (meta["window-token"] ?? "").trim();

    /** @type {string | null} */
    let session = null;
    /** @type {string | null} */
    let epoch = null;

    if (!headless) {
      const inspected = await inspectWorktreeSession(
        context,
        {
          handle,
          target,
          windowToken,
          windowPrefix,
        },
        rexDeps,
      );
      if (inspected.kind === "refuse-mid-run") {
        /** @type {Extract<WorktreeAction, { kind: "refuse-mid-run" }>} */
        const refusedEntry = {
          kind: "refuse-mid-run",
          handle,
          worktree: normPath,
          status: inspected.status,
        };
        worktrees.push(refusedEntry);
        refused.push(refusedEntry);
        continue;
      }
      if (inspected.kind === "refuse-unavailable") {
        /** @type {Extract<WorktreeAction, { kind: "refuse-unavailable" }>} */
        const refusedEntry = {
          kind: "refuse-unavailable",
          handle,
          worktree: normPath,
          reason: inspected.reason,
        };
        worktrees.push(refusedEntry);
        refused.push(refusedEntry);
        continue;
      }
      session = inspected.session;
      epoch = inspected.epoch;
    }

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
    worktrees.push({ kind: "adopt", lane, lookup: { windowToken, windowPrefix } });
  }

  return {
    inRepo: true,
    mainRoot,
    commonDir,
    walkRoots,
    workrexConfigDirs,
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
  if (plan.userConfig.kind === "create" || plan.userConfig.kind === "merge") {
    await atomicWriteText(
      context.local,
      plan.userConfig.targetPath,
      plan.userConfig.yamlText,
      plan.userConfig.mode,
    );
  }

  for (const cfg of plan.projectConfigs) {
    if (cfg.kind === "create") {
      await atomicWriteText(context.local, cfg.targetPath, cfg.yamlText, cfg.mode);
    }
  }

  const needsLaneWrite = plan.worktrees.some((wt) => wt.kind === "adopt");
  const localIo = needsLaneWrite ? await context.ioFor("local", "rex") : null;
  const rexDeps = createRexInspectDeps(context);

  for (let i = 0; i < plan.worktrees.length; i++) {
    const wt = plan.worktrees[i];
    if (wt.kind === "adopt") {
      if (!wt.lane.headless) {
        const inspected = await inspectWorktreeSession(
          context,
          {
            handle: wt.lane.handle,
            target: wt.lane.target,
            windowToken: wt.lookup.windowToken,
            windowPrefix: wt.lookup.windowPrefix,
            existingSession: wt.lane.session,
            existingEpoch: wt.lane.epoch,
          },
          rexDeps,
        );
        if (inspected.kind === "refuse-mid-run") {
          /** @type {Extract<WorktreeAction, { kind: "refuse-mid-run" }>} */
          const refusedEntry = {
            kind: "refuse-mid-run",
            handle: wt.lane.handle,
            worktree: wt.lane.worktree,
            status: inspected.status,
          };
          plan.worktrees[i] = refusedEntry;
          plan.refused.push(refusedEntry);
          continue;
        }
        if (inspected.kind === "refuse-unavailable") {
          /** @type {Extract<WorktreeAction, { kind: "refuse-unavailable" }>} */
          const refusedEntry = {
            kind: "refuse-unavailable",
            handle: wt.lane.handle,
            worktree: wt.lane.worktree,
            reason: inspected.reason,
          };
          plan.worktrees[i] = refusedEntry;
          plan.refused.push(refusedEntry);
          continue;
        }
        wt.lane.session = inspected.session;
        wt.lane.epoch = inspected.epoch;
      }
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
 * @param {{ allFilesAsLegacy?: boolean, skipStandardDirs?: boolean, skipCanonFiles?: Set<string>, skipCanonDirs?: Set<string> }} opts
 * @param {(finding: ResidualFinding) => void} record
 */
async function scanTreeForWorkrex(rootDir, opts, record) {
  const allFilesAsLegacy = opts.allFilesAsLegacy ?? false;
  const skipStandardDirs = opts.skipStandardDirs ?? true;
  const skipCanonFiles = opts.skipCanonFiles ?? null;
  const skipCanonDirs = opts.skipCanonDirs ?? null;
  /** @type {Set<string>} */
  const legacyDirPaths = new Set();

  await walkDirsSorted(
    rootDir,
    async (dir, entries) => {
      const parentIsLegacy = legacyDirPaths.has(dir);
      for (const entry of entries) {
        const fullPath = join(dir, entry.name);
        if (!entry.isSymbolicLink() && entry.isDirectory()) {
          if (skipStandardDirs && SKIP_WALK_DIRS.has(entry.name)) continue;
          if (skipCanonDirs && skipCanonDirs.has(canonOrSelf(fullPath))) continue;
          if (parentIsLegacy || WORKREX_TEXT_RE.test(entry.name)) {
            legacyDirPaths.add(fullPath);
          }
          continue;
        }
        if (!(await isRegularFileEntry(dir, entry))) continue;
        if (skipCanonFiles && skipCanonFiles.has(canonOrSelf(fullPath))) continue;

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
    { skipStandardDirs, skipCanonDirs: skipCanonDirs ?? undefined },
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

  const skipCanonFiles =
    dryRun && plan.userConfig.kind === "merge"
      ? new Set([canonOrSelf(plan.userConfig.targetPath)])
      : undefined;

  await scanTreeForWorkrex(
    context.dirs.config,
    { skipStandardDirs: false, skipCanonFiles },
    record,
  );
  if (dryRun && (plan.userConfig.kind === "create" || plan.userConfig.kind === "merge")) {
    scanTextForWorkrex(plan.userConfig.targetPath, plan.userConfig.yamlText, record);
  }

  for (const dir of plan.workrexConfigDirs) {
    await scanTreeForWorkrex(
      dir,
      { allFilesAsLegacy: true, skipStandardDirs: false },
      record,
    );
  }

  if (plan.inRepo) {
    const skipCanonDirs =
      plan.commonDir !== null ? new Set([canonOrSelf(plan.commonDir)]) : undefined;
    for (const walkRoot of plan.walkRoots) {
      await scanTreeForWorkrex(walkRoot, { skipStandardDirs: true, skipCanonDirs }, record);
    }
    if (dryRun) {
      for (const cfg of plan.projectConfigs) {
        if (cfg.kind === "create") {
          scanTextForWorkrex(cfg.targetPath, cfg.yamlText, record);
        }
      }
    }
    if (plan.commonDir !== null) {
      for (const relParts of [["config"], ["info", "exclude"]]) {
        const gitMetaFile = join(plan.commonDir, ...relParts);
        try {
          const text = await context.local.read(gitMetaFile);
          if (text !== null) {
            scanTextForWorkrex(gitMetaFile, text, record);
          }
        } catch {}
      }
    }
  }

  return findings;
}

/**
 * @param {string[]} lines
 * @param {Extract<ConfigAction, { kind: "create" | "merge" }>} cfg
 */
function pushConfigDetails(lines, cfg) {
  if (cfg.kind === "merge" && cfg.addedKeys.length > 0) {
    lines.push(`  Added keys: ${cfg.addedKeys.join(", ")}`);
  }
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
  } else if (plan.userConfig.kind === "merge") {
    const verb = dryRun ? "would merge" : "merged";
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
        } else if (wt.kind === "conflict-pointer") {
          lines.push(
            `Worktree ${wt.handle}: skipped (pointer conflict: handle already points to ${wt.existingWorktree})`,
          );
        } else if (wt.kind === "refuse-mid-run") {
          lines.push(`Worktree ${wt.handle}: refused (${wt.status}; mid-run at ${wt.worktree})`);
        } else {
          lines.push(`Worktree ${wt.handle}: refused (${wt.reason} at ${wt.worktree})`);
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
      const midRun = plan.refused.filter((r) => r.kind === "refuse-mid-run");
      const unavailable = plan.refused.filter((r) => r.kind === "refuse-unavailable");
      if (midRun.length > 0) {
        const list = midRun.map((r) => `${r.handle} (${r.status})`).join(", ");
        context.stderr.write(
          `Refused ${midRun.length} mid-run lane(s): ${list}. Wait for them to finish and run \`lane migrate\` again.\n`,
        );
      }
      if (unavailable.length > 0) {
        const list = unavailable.map((r) => `${r.handle} (${r.reason})`).join(", ");
        context.stderr.write(
          `Refused ${unavailable.length} lane(s) (Rex inspection unavailable): ${list}. Start Rex and run \`lane migrate\` again.\n`,
        );
      }
      return EXIT.error;
    }

    return 0;
  },
};
