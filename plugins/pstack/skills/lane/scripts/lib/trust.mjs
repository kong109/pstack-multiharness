import { randomBytes } from "node:crypto";
import { chmod, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { KNOWN_AGENT_KINDS } from "./agents.mjs";

/**
 * @typedef {import("./types.mjs").Io} Io
 */

/**
 * @typedef {object} TrustStore
 * @property {string} kind
 * @property {"repo" | "worktree"} key
 * @property {string | null} dirEnv
 * @property {readonly string[]} homeDir
 * @property {readonly string[]} file
 * @property {"claude-json" | "codex-toml" | "grok-toml" | "muse-json" | "agy-json"} format
 */

/** @type {readonly Readonly<TrustStore>[]} */
export const STORES = Object.freeze([
  Object.freeze({
    kind: "claude",
    key: "repo",
    dirEnv: "CLAUDE_CONFIG_DIR",
    homeDir: Object.freeze([]),
    file: Object.freeze([".claude.json"]),
    format: "claude-json",
  }),
  Object.freeze({
    kind: "codex",
    key: "repo",
    dirEnv: "CODEX_HOME",
    homeDir: Object.freeze([".codex"]),
    file: Object.freeze(["config.toml"]),
    format: "codex-toml",
  }),
  Object.freeze({
    kind: "grok",
    key: "repo",
    dirEnv: "GROK_HOME",
    homeDir: Object.freeze([".grok"]),
    file: Object.freeze(["trusted_folders.toml"]),
    format: "grok-toml",
  }),
  Object.freeze({
    kind: "muse",
    key: "worktree",
    dirEnv: "XDG_CONFIG_HOME",
    homeDir: Object.freeze([".config"]),
    file: Object.freeze(["muse", "trust.json"]),
    format: "muse-json",
  }),
  Object.freeze({
    kind: "agy",
    key: "worktree",
    dirEnv: null,
    homeDir: Object.freeze([".gemini", "antigravity-cli"]),
    file: Object.freeze(["settings.json"]),
    format: "agy-json",
  }),
]);

/** @type {Readonly<Record<string, Readonly<TrustStore>>>} */
const STORE_BY_KIND = Object.freeze(
  Object.fromEntries(STORES.map((store) => [store.kind, store])),
);

const KNOWN_KIND_SET = new Set(KNOWN_AGENT_KINDS);

const HOMEDIR_SCRIPT = "process.stdout.write(require('node:os').homedir())";

const CANONICALIZE_SCRIPT =
  'const fs=require("node:fs");process.stdout.write(JSON.stringify(process.argv.slice(1).map((d)=>{try{return fs.realpathSync(d)}catch{return null}})))';

const INSPECT_PATH_SCRIPT = `
const fs = require("node:fs");
const p = process.argv[1];
try {
  const lst = fs.lstatSync(p);
  if (lst.isSymbolicLink()) {
    try {
      const real = fs.realpathSync(p);
      process.stdout.write(JSON.stringify({ status: "symlink", target: real }));
    } catch {
      process.stdout.write(JSON.stringify({ status: "broken_symlink" }));
    }
  } else if (lst.isDirectory()) {
    process.stdout.write(JSON.stringify({ status: "directory" }));
  } else {
    process.stdout.write(JSON.stringify({ status: "file", target: p }));
  }
} catch (e) {
  if (e && e.code === "ENOENT") {
    process.stdout.write(JSON.stringify({ status: "missing", target: p }));
  } else {
    process.stdout.write(JSON.stringify({ status: "error", message: String((e && e.message) || e) }));
  }
}
`;

/**
 * @param {Io} io
 */
function pathLibFor(io) {
  return io?.os === "windows" ? path.win32 : path.posix;
}

/**
 * @param {unknown} val
 * @returns {val is Record<string, unknown>}
 */
function isPlainObject(val) {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

/**
 * @param {Io} io
 * @param {Record<string, string | undefined> | null | undefined} env
 * @returns {Promise<string>}
 */
async function resolveHome(io, env) {
  const e = env ?? {};
  if (io?.os === "windows") {
    const winHome =
      (typeof e.USERPROFILE === "string" && e.USERPROFILE) ||
      (typeof e.HOME === "string" && e.HOME) ||
      (typeof e.HOMEDRIVE === "string" &&
      e.HOMEDRIVE &&
      typeof e.HOMEPATH === "string" &&
      e.HOMEPATH
        ? e.HOMEDRIVE + e.HOMEPATH
        : "");
    if (winHome) return winHome;
  } else {
    if (typeof e.HOME === "string" && e.HOME.length > 0) {
      return e.HOME;
    }
  }

  const res = await io.exec(["node", "-e", HOMEDIR_SCRIPT], {});
  if (res.code === 0) {
    const home = res.stdout.replace(/[\r\n]+$/, "");
    if (home.length > 0) return home;
  }
  throw new Error("cannot determine home directory");
}

/**
 * @param {Readonly<TrustStore>} store
 * @param {{
 *   io: Io,
 *   home: string,
 *   env: Record<string, string | undefined> | null | undefined,
 *   workingDir: string | null | undefined,
 * }} opts
 * @returns {string}
 */
function resolveStorePath(store, { io, home, env, workingDir }) {
  const p = pathLibFor(io);
  const rawOverride =
    store.dirEnv && env && typeof env[store.dirEnv] === "string" ? env[store.dirEnv] : "";

  const trimmed = rawOverride.trim().replace(/^['"]+|['"]+$/g, "").trim();

  if (trimmed.length > 0) {
    if (trimmed.includes("$") || trimmed.includes("`")) {
      throw new Error(
        `cannot expand ${store.dirEnv}="${rawOverride}": contains unexpanded shell syntax`,
      );
    }

    let expanded = trimmed;
    if (expanded === "~") {
      expanded = home;
    } else if (expanded.startsWith("~/") || (io?.os === "windows" && expanded.startsWith("~\\"))) {
      expanded = p.join(home, expanded.slice(2));
    } else if (expanded.startsWith("~")) {
      throw new Error(
        `cannot expand ${store.dirEnv}="${rawOverride}": unsupported tilde prefix`,
      );
    }

    if (!p.isAbsolute(expanded)) {
      if (typeof workingDir === "string" && workingDir.length > 0) {
        expanded = p.resolve(workingDir, expanded);
      } else {
        throw new Error(
          `cannot resolve relative ${store.dirEnv}="${rawOverride}" without workingDir`,
        );
      }
    }

    return p.join(expanded, ...store.file);
  }

  return p.join(home, ...store.homeDir, ...store.file);
}

/**
 * @param {Io} io
 * @param {Array<string | null | undefined>} rawDirs
 * @returns {Promise<string[]>}
 */
async function expandCanonicalDirs(io, rawDirs) {
  /** @type {string[]} */
  const uniqueRaw = [];
  for (const dir of rawDirs) {
    if (typeof dir === "string" && dir.length > 0 && !uniqueRaw.includes(dir)) {
      uniqueRaw.push(dir);
    }
  }
  if (uniqueRaw.length === 0) return [];

  /** @type {Array<string | null>} */
  let resolved = [];
  try {
    const res = await io.exec(["node", "-e", CANONICALIZE_SCRIPT, "--", ...uniqueRaw], {});
    if (res.code === 0 && res.stdout.trim().length > 0) {
      const parsed = JSON.parse(res.stdout);
      if (Array.isArray(parsed) && parsed.length === uniqueRaw.length) {
        resolved = parsed;
      }
    }
  } catch {
  }

  /** @type {string[]} */
  const out = [];
  for (let i = 0; i < uniqueRaw.length; i++) {
    const raw = uniqueRaw[i];
    if (!out.includes(raw)) out.push(raw);
    const canon = resolved[i];
    if (typeof canon === "string" && canon.length > 0 && !out.includes(canon)) {
      out.push(canon);
    }
  }
  return out;
}

/**
 * @param {Io} io
 * @param {string} storePath
 * @returns {Promise<{ targetPath: string, missing: boolean }>}
 */
async function inspectStorePath(io, storePath) {
  let info;
  try {
    const res = await io.exec(["node", "-e", INSPECT_PATH_SCRIPT, "--", storePath], {});
    if (res.code !== 0 || res.stdout.trim().length === 0) {
      return { targetPath: storePath, missing: false };
    }
    info = JSON.parse(res.stdout);
  } catch {
    return { targetPath: storePath, missing: false };
  }
  if (!info || typeof info.status !== "string") {
    return { targetPath: storePath, missing: false };
  }
  if (info.status === "broken_symlink") {
    throw new Error(`refusing to modify broken symlink "${storePath}"`);
  }
  if (info.status === "directory") {
    throw new Error(`trust store path "${storePath}" is a directory`);
  }
  if (info.status === "error") {
    throw new Error(`cannot inspect "${storePath}": ${info.message || "unknown error"}`);
  }
  if (info.status === "symlink" && typeof info.target === "string" && info.target.length > 0) {
    return { targetPath: info.target, missing: false };
  }
  if (info.status === "missing") {
    return { targetPath: storePath, missing: true };
  }
  return { targetPath: storePath, missing: false };
}

/**
 * @param {Io} io
 * @param {string} targetPath
 * @param {string} content
 * @returns {Promise<void>}
 */
async function putContent(io, targetPath, content) {
  const tmpName = `lane-trust-${process.pid}-${randomBytes(6).toString("hex")}.tmp`;
  const localTmp = path.join(tmpdir(), tmpName);
  try {
    await writeFile(localTmp, content, { encoding: "utf8", mode: 0o600 });
    try {
      await chmod(localTmp, 0o600);
    } catch {
      // chmod may not apply on all filesystems
    }
    await io.put(localTmp, targetPath);
  } finally {
    await unlink(localTmp).catch(() => {});
  }
}

/**
 * @param {string} p
 * @param {boolean} isWin
 * @returns {string}
 */
function stripTrailingSeps(p, isWin) {
  if (!p) return p;
  let s = isWin ? p.replaceAll("/", "\\") : p;
  const sep = isWin ? "\\" : "/";
  while (s.length > 1 && s.endsWith(sep)) {
    if (isWin && s.length === 3 && s[1] === ":") break;
    s = s.slice(0, -1);
  }
  return s;
}

/**
 * @param {string} candidate
 * @param {string} target
 * @param {boolean} isWin
 * @returns {boolean}
 */
function isSameOrInside(candidate, target, isWin) {
  let c = stripTrailingSeps(candidate, isWin);
  let t = stripTrailingSeps(target, isWin);
  if (!c || !t) return false;
  if (isWin) {
    c = c.toLowerCase();
    t = t.toLowerCase();
  }
  const sep = isWin ? "\\" : "/";
  if (c === t) return true;
  if (t === sep || (isWin && t.length === 3 && t[1] === ":" && t[2] === "\\")) {
    return c.startsWith(t);
  }
  return c.startsWith(t + sep);
}

/**
 * @param {string} candidate
 * @param {string[]} targets
 * @param {boolean} isWin
 * @returns {boolean}
 */
function matchesAnyTarget(candidate, targets, isWin) {
  return targets.some((t) => isSameOrInside(candidate, t, isWin));
}

/**
 * @param {string} text
 * @param {string[]} targets
 * @returns {boolean}
 */
function textMentionsAnyTarget(text, targets, isWin) {
  const haystack = isWin ? text.toLowerCase() : text;
  for (const target of targets) {
    const needle = isWin ? target.toLowerCase() : target;
    if (haystack.includes(needle)) return true;
    const jsonEscaped = JSON.stringify(needle).slice(1, -1);
    if (jsonEscaped !== needle && haystack.includes(jsonEscaped)) return true;
  }
  return false;
}

/**
 * @param {string | null} existing
 * @param {Record<string, unknown>} seed
 * @param {string} label
 * @returns {Record<string, unknown>}
 */
function parseJsonStoreObject(existing, seed, label) {
  if (existing === null) {
    return structuredClone(seed);
  }
  if (existing.trim().length === 0) {
    throw new Error(`${label}: existing file is empty; refusing to overwrite`);
  }
  let parsed;
  try {
    parsed = JSON.parse(existing);
  } catch (err) {
    throw new Error(
      `${label}: invalid JSON (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`${label}: expected a top-level JSON object`);
  }
  return parsed;
}

/**
 * @param {string | null} existing
 * @param {string[]} dirs
 * @returns {{ changed: boolean, content: string }}
 */
function editClaudeJson(existing, dirs) {
  const root = parseJsonStoreObject(existing, {}, "claude trust store");
  if (root.projects !== undefined && !isPlainObject(root.projects)) {
    throw new Error('claude trust store: expected "projects" to be an object');
  }
  /** @type {Record<string, unknown>} */
  const projects = isPlainObject(root.projects) ? root.projects : {};
  let changed = false;

  for (const dir of dirs) {
    if (Object.hasOwn(projects, dir)) {
      const entry = projects[dir];
      if (!isPlainObject(entry)) {
        throw new Error(`claude trust store: expected projects[${JSON.stringify(dir)}] to be an object`);
      }
      if (entry.hasTrustDialogAccepted !== true) {
        entry.hasTrustDialogAccepted = true;
        changed = true;
      }
    } else {
      projects[dir] = { hasTrustDialogAccepted: true };
      changed = true;
    }
  }

  if (!changed) {
    return { changed: false, content: existing ?? "" };
  }
  root.projects = projects;
  return { changed: true, content: `${JSON.stringify(root, null, 2)}\n` };
}

/**
 * @param {string | null} existing
 * @param {string[]} dirs
 * @returns {{ changed: boolean, content: string }}
 */
function editMuseJson(existing, dirs) {
  const root = parseJsonStoreObject(existing, { schema_version: 1 }, "muse trust store");
  if (root.projects !== undefined && !isPlainObject(root.projects)) {
    throw new Error('muse trust store: expected "projects" to be an object');
  }
  /** @type {Record<string, unknown>} */
  const projects = isPlainObject(root.projects) ? root.projects : {};
  let changed = false;

  for (const dir of dirs) {
    if (Object.hasOwn(projects, dir)) {
      const entry = projects[dir];
      if (!isPlainObject(entry)) {
        throw new Error(`muse trust store: expected projects[${JSON.stringify(dir)}] to be an object`);
      }
      if (entry.decision === undefined) {
        entry.decision = "trusted";
        changed = true;
      }
    } else {
      projects[dir] = { decision: "trusted" };
      changed = true;
    }
  }

  if (!changed) {
    return { changed: false, content: existing ?? "" };
  }
  root.projects = projects;
  return { changed: true, content: `${JSON.stringify(root, null, 2)}\n` };
}

/**
 * @param {string | null} existing
 * @param {string[]} dirs
 * @returns {{ changed: boolean, content: string }}
 */
function editAgyJson(existing, dirs) {
  const root = parseJsonStoreObject(existing, {}, "agy trust store");
  if (root.trustedWorkspaces !== undefined && !Array.isArray(root.trustedWorkspaces)) {
    throw new Error('agy trust store: expected "trustedWorkspaces" to be an array');
  }
  /** @type {unknown[]} */
  const list = Array.isArray(root.trustedWorkspaces) ? [...root.trustedWorkspaces] : [];
  let changed = false;

  for (const dir of dirs) {
    if (!list.includes(dir)) {
      list.push(dir);
      changed = true;
    }
  }

  if (!changed) {
    return { changed: false, content: existing ?? "" };
  }
  root.trustedWorkspaces = list;
  return { changed: true, content: `${JSON.stringify(root, null, 2)}\n` };
}

/**
 * @param {string} existing
 * @param {string[]} targets
 * @param {boolean} isWin
 * @returns {{ changed: boolean, content: string }}
 */
function forgetMuseJson(existing, targets, isWin) {
  if (!textMentionsAnyTarget(existing, targets, isWin)) {
    return { changed: false, content: existing };
  }
  const root = parseJsonStoreObject(existing, { schema_version: 1 }, "muse trust store");
  if (root.projects === undefined) {
    return { changed: false, content: existing };
  }
  if (!isPlainObject(root.projects)) {
    throw new Error('muse trust store: expected "projects" to be an object');
  }

  let changed = false;
  for (const key of Object.keys(root.projects)) {
    if (matchesAnyTarget(key, targets, isWin)) {
      delete root.projects[key];
      changed = true;
    }
  }

  if (!changed) {
    return { changed: false, content: existing };
  }
  return { changed: true, content: `${JSON.stringify(root, null, 2)}\n` };
}

/**
 * @param {string} existing
 * @param {string[]} targets
 * @param {boolean} isWin
 * @returns {{ changed: boolean, content: string }}
 */
function forgetAgyJson(existing, targets, isWin) {
  if (!textMentionsAnyTarget(existing, targets, isWin)) {
    return { changed: false, content: existing };
  }
  const root = parseJsonStoreObject(existing, {}, "agy trust store");
  if (root.trustedWorkspaces === undefined) {
    return { changed: false, content: existing };
  }
  if (!Array.isArray(root.trustedWorkspaces)) {
    throw new Error('agy trust store: expected "trustedWorkspaces" to be an array');
  }

  const next = root.trustedWorkspaces.filter(
    (entry) => !(typeof entry === "string" && matchesAnyTarget(entry, targets, isWin)),
  );
  if (next.length === root.trustedWorkspaces.length) {
    return { changed: false, content: existing };
  }
  root.trustedWorkspaces = next;
  return { changed: true, content: `${JSON.stringify(root, null, 2)}\n` };
}

const BARE_KEY_CHAR_RE = /[A-Za-z0-9_-]/;
const HEX_DIGIT_RE = /^[0-9a-fA-F]+$/;

const TOML_HEX_RE = /^0x[0-9a-fA-F](?:_?[0-9a-fA-F])*$/;
const TOML_OCT_RE = /^0o[0-7](?:_?[0-7])*$/;
const TOML_BIN_RE = /^0b[01](?:_?[01])*$/;
const TOML_INT_RE = /^[+-]?(?:0|[1-9](?:_?[0-9])*)$/;
const TOML_FLOAT_RE =
  /^[+-]?(?:(?:0|[1-9](?:_?[0-9])*)(?:\.[0-9](?:_?[0-9])*(?:[eE][+-]?[0-9](?:_?[0-9])*)?|[eE][+-]?[0-9](?:_?[0-9])*)|inf|nan)$/;
const TOML_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TOML_TIME_RE = /^\d{2}:\d{2}:\d{2}(?:\.\d+)?$/;
const TOML_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?$/;

/**
 * @param {string} str
 * @returns {string}
 */
function formatTomlString(str) {
  let out = '"';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    const code = str.charCodeAt(i);
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\b") out += "\\b";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\f") out += "\\f";
    else if (ch === "\r") out += "\\r";
    else if (code < 0x20 || code === 0x7f) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += ch;
    }
  }
  out += '"';
  return out;
}

/**
 * @param {string} key
 * @returns {string}
 */
function formatTomlKey(key) {
  if (/^[A-Za-z0-9_-]+$/.test(key)) return key;
  return formatTomlString(key);
}

/**
 * @typedef {object} TomlSection
 * @property {string[]} path
 * @property {number} headerStart
 * @property {number} headerEnd
 * @property {number} contentEnd
 * @property {boolean} isArrayTable
 */

/**
 * @typedef {object} TomlInlineNode
 * @property {number} openBrace
 * @property {number} closeBrace
 * @property {number} entryCount
 */

/**
 * @typedef {object} TomlNode
 * @property {"table" | "inline-table" | "array-table" | "scalar" | "array"} kind
 * @property {Map<string, TomlNode>} [children]
 * @property {boolean} [explicitHeader]
 * @property {boolean} [dottedDefined]
 * @property {TomlSection} [section]
 * @property {TomlInlineNode} [inlineNode]
 * @property {{ sectionPath: string[], prefixKeys: string[], insertOffset: number }} [dottedInsert]
 */

/**
 * @param {string} src
 * @returns {{ root: TomlNode }}
 */
function parseTomlDocument(src) {
  let pos = 0;
  const len = src.length;

  /** @param {string} msg */
  function fail(msg) {
    throw new Error(`invalid TOML at offset ${pos}: ${msg}`);
  }

  function skipWs() {
    while (pos < len && (src[pos] === " " || src[pos] === "\t")) pos++;
  }

  function skipCommentToEol() {
    if (pos < len && src[pos] === "#") {
      while (pos < len && src[pos] !== "\n" && src[pos] !== "\r") pos++;
    }
  }

  function skipNewlinesAndComments() {
    while (pos < len) {
      skipWs();
      if (pos < len && src[pos] === "#") {
        skipCommentToEol();
      }
      if (pos < len && src[pos] === "\r") {
        pos++;
        if (pos < len && src[pos] === "\n") pos++;
        continue;
      }
      if (pos < len && src[pos] === "\n") {
        pos++;
        continue;
      }
      break;
    }
  }

  function expectEolOrEof() {
    skipWs();
    skipCommentToEol();
    if (pos >= len) return;
    if (src[pos] === "\r") {
      pos++;
      if (pos < len && src[pos] === "\n") pos++;
      return;
    }
    if (src[pos] === "\n") {
      pos++;
      return;
    }
    fail(`unexpected character "${src[pos]}" at end of line`);
  }

  /**
   * @param {boolean} allowNewlines
   * @returns {string}
   */
  function parseEscapeSequence(allowNewlines) {
    if (pos >= len) fail("unterminated escape sequence");
    const ch = src[pos++];
    if (ch === "b") return "\b";
    if (ch === "t") return "\t";
    if (ch === "n") return "\n";
    if (ch === "f") return "\f";
    if (ch === "r") return "\r";
    if (ch === '"') return '"';
    if (ch === "\\") return "\\";
    if (ch === "u" || ch === "U") {
      const count = ch === "u" ? 4 : 8;
      const hex = src.slice(pos, pos + count);
      if (hex.length !== count || !HEX_DIGIT_RE.test(hex)) {
        fail(`invalid unicode escape \\${ch}${hex}`);
      }
      pos += count;
      const cp = parseInt(hex, 16);
      if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        fail(`invalid unicode scalar value \\${ch}${hex}`);
      }
      return String.fromCodePoint(cp);
    }
    if (allowNewlines && (ch === " " || ch === "\t" || ch === "\r" || ch === "\n")) {
      let sawNewline = ch === "\r" || ch === "\n";
      while (pos < len) {
        const c = src[pos];
        if (c === " " || c === "\t") {
          pos++;
        } else if (c === "\r" || c === "\n") {
          sawNewline = true;
          pos++;
        } else {
          break;
        }
      }
      if (!sawNewline) fail("invalid backslash escape in multiline string");
      return "";
    }
    fail(`invalid escape sequence \\${ch}`);
  }

  /** @returns {string} */
  function parseBasicString() {
    pos++;
    let out = "";
    while (pos < len) {
      const ch = src[pos];
      if (ch === '"') {
        pos++;
        return out;
      }
      if (ch === "\\") {
        pos++;
        out += parseEscapeSequence(false);
        continue;
      }
      const code = src.charCodeAt(pos);
      if (ch === "\n" || ch === "\r" || (code < 0x20 && ch !== "\t") || code === 0x7f) {
        fail("unescaped control character or newline in basic string");
      }
      out += ch;
      pos++;
    }
    fail("unclosed basic string");
  }

  /** @returns {string} */
  function parseMultilineBasicString() {
    pos += 3;
    if (src[pos] === "\r" && src[pos + 1] === "\n") pos += 2;
    else if (src[pos] === "\n") pos++;

    let out = "";
    while (pos < len) {
      if (src[pos] === '"' && src[pos + 1] === '"' && src[pos + 2] === '"') {
        let quotes = 0;
        while (pos < len && src[pos] === '"') {
          quotes++;
          pos++;
        }
        if (quotes > 5) fail("too many quotes ending multiline basic string");
        out += '"'.repeat(quotes - 3);
        return out;
      }
      if (src[pos] === "\\") {
        pos++;
        out += parseEscapeSequence(true);
        continue;
      }
      const ch = src[pos];
      const code = src.charCodeAt(pos);
      if (code < 0x20 && ch !== "\t" && ch !== "\n" && ch !== "\r") {
        fail("unescaped control character in multiline basic string");
      }
      if (code === 0x7f) fail("unescaped DEL character in multiline basic string");
      out += ch;
      pos++;
    }
    fail("unclosed multiline basic string");
  }

  /** @returns {string} */
  function parseLiteralString() {
    pos++;
    let out = "";
    while (pos < len) {
      const ch = src[pos];
      if (ch === "'") {
        pos++;
        return out;
      }
      const code = src.charCodeAt(pos);
      if (ch === "\n" || ch === "\r" || (code < 0x20 && ch !== "\t") || code === 0x7f) {
        fail("unescaped control character or newline in literal string");
      }
      out += ch;
      pos++;
    }
    fail("unclosed literal string");
  }

  /** @returns {string} */
  function parseMultilineLiteralString() {
    pos += 3;
    if (src[pos] === "\r" && src[pos + 1] === "\n") pos += 2;
    else if (src[pos] === "\n") pos++;

    let out = "";
    while (pos < len) {
      if (src[pos] === "'" && src[pos + 1] === "'" && src[pos + 2] === "'") {
        let quotes = 0;
        while (pos < len && src[pos] === "'") {
          quotes++;
          pos++;
        }
        if (quotes > 5) fail("too many quotes ending multiline literal string");
        out += "'".repeat(quotes - 3);
        return out;
      }
      const ch = src[pos];
      const code = src.charCodeAt(pos);
      if (code < 0x20 && ch !== "\t" && ch !== "\n" && ch !== "\r") {
        fail("unescaped control character in multiline literal string");
      }
      if (code === 0x7f) fail("unescaped DEL character in multiline literal string");
      out += ch;
      pos++;
    }
    fail("unclosed multiline literal string");
  }

  /** @returns {string} */
  function parseKeySegment() {
    skipWs();
    if (pos >= len) fail("expected key");
    const ch = src[pos];
    if (ch === '"') return parseBasicString();
    if (ch === "'") return parseLiteralString();
    const start = pos;
    while (pos < len && BARE_KEY_CHAR_RE.test(src[pos])) pos++;
    if (pos === start) fail(`invalid key starting with "${ch}"`);
    return src.slice(start, pos);
  }

  /** @returns {string[]} */
  function parseDottedKey() {
    /** @type {string[]} */
    const keys = [parseKeySegment()];
    while (true) {
      skipWs();
      if (pos < len && src[pos] === ".") {
        pos++;
        keys.push(parseKeySegment());
      } else {
        break;
      }
    }
    return keys;
  }

  /**
   * @param {TomlNode} parent
   * @param {string[]} keys
   * @param {TomlNode} valueNode
   * @param {{ sectionPath: string[], prefixKeys: string[], insertOffset: number } | null} dottedCtx
   */
  function insertIntoNode(parent, keys, valueNode, dottedCtx) {
    let curr = parent;
    for (let i = 0; i < keys.length - 1; i++) {
      const seg = keys[i];
      if (!curr.children) fail("cannot traverse into non-table");
      let next = curr.children.get(seg);
      if (!next) {
        next = {
          kind: "table",
          children: new Map(),
          explicitHeader: false,
          dottedDefined: true,
        };
        if (dottedCtx) {
          next.dottedInsert = {
            sectionPath: dottedCtx.sectionPath,
            prefixKeys: [...dottedCtx.prefixKeys, ...keys.slice(0, i + 1)],
            insertOffset: dottedCtx.insertOffset,
          };
        }
        curr.children.set(seg, next);
      } else {
        if (next.kind !== "table") {
          fail(`cannot define dotted key inside non-table "${seg}"`);
        }
        if (next.explicitHeader) {
          fail(`cannot extend explicitly defined table "${seg}" via dotted key`);
        }
        if (dottedCtx && next.dottedInsert) {
          next.dottedInsert.insertOffset = dottedCtx.insertOffset;
        }
      }
      curr = next;
    }

    const leaf = keys[keys.length - 1];
    if (!curr.children) fail("cannot assign key on non-table");
    if (curr.children.has(leaf)) {
      fail(`duplicate key "${leaf}"`);
    }
    curr.children.set(leaf, valueNode);
  }

  /** @returns {TomlNode} */
  function parseValue() {
    skipWs();
    if (pos >= len) fail("expected value");
    const ch = src[pos];

    if (ch === '"') {
      if (src[pos + 1] === '"' && src[pos + 2] === '"') {
        parseMultilineBasicString();
      } else {
        parseBasicString();
      }
      return { kind: "scalar" };
    }

    if (ch === "'") {
      if (src[pos + 1] === "'" && src[pos + 2] === "'") {
        parseMultilineLiteralString();
      } else {
        parseLiteralString();
      }
      return { kind: "scalar" };
    }

    if (ch === "[") {
      pos++;
      while (true) {
        skipNewlinesAndComments();
        if (pos >= len) fail("unclosed array");
        if (src[pos] === "]") {
          pos++;
          return { kind: "array" };
        }
        parseValue();
        skipNewlinesAndComments();
        if (pos >= len) fail("unclosed array");
        if (src[pos] === ",") {
          pos++;
          continue;
        }
        if (src[pos] === "]") {
          pos++;
          return { kind: "array" };
        }
        fail(`expected "," or "]" in array, got "${src[pos]}"`);
      }
    }

    if (ch === "{") {
      const openBrace = pos;
      pos++;
      /** @type {TomlNode} */
      const node = {
        kind: "inline-table",
        children: new Map(),
        inlineNode: { openBrace, closeBrace: -1, entryCount: 0 },
      };
      skipWs();
      if (pos < len && src[pos] === "}") {
        node.inlineNode.closeBrace = pos;
        pos++;
        return node;
      }
      while (true) {
        skipWs();
        if (pos >= len || src[pos] === "\n" || src[pos] === "\r") {
          fail("unclosed inline table");
        }
        const entryKeys = parseDottedKey();
        skipWs();
        if (pos >= len || src[pos] !== "=") fail('expected "=" in inline table');
        pos++;
        const entryVal = parseValue();
        insertIntoNode(node, entryKeys, entryVal, null);
        node.inlineNode.entryCount++;
        skipWs();
        if (pos < len && src[pos] === ",") {
          pos++;
          continue;
        }
        if (pos < len && src[pos] === "}") {
          node.inlineNode.closeBrace = pos;
          pos++;
          return node;
        }
        fail(`expected "," or "}" in inline table, got "${src[pos] ?? "EOF"}"`);
      }
    }

    const start = pos;
    while (
      pos < len &&
      src[pos] !== " " &&
      src[pos] !== "\t" &&
      src[pos] !== "\r" &&
      src[pos] !== "\n" &&
      src[pos] !== "," &&
      src[pos] !== "]" &&
      src[pos] !== "}" &&
      src[pos] !== "#"
    ) {
      pos++;
    }
    let token = src.slice(start, pos);

    if (TOML_DATE_RE.test(token) && pos < len && src[pos] === " ") {
      const saved = pos;
      pos++;
      const timeStart = pos;
      while (
        pos < len &&
        src[pos] !== " " &&
        src[pos] !== "\t" &&
        src[pos] !== "\r" &&
        src[pos] !== "\n" &&
        src[pos] !== "," &&
        src[pos] !== "]" &&
        src[pos] !== "}" &&
        src[pos] !== "#"
      ) {
        pos++;
      }
      const maybeTime = src.slice(timeStart, pos);
      const combined = `${token} ${maybeTime}`;
      if (TOML_DATETIME_RE.test(combined)) {
        token = combined;
      } else {
        pos = saved;
      }
    }

    if (
      token === "true" ||
      token === "false" ||
      TOML_HEX_RE.test(token) ||
      TOML_OCT_RE.test(token) ||
      TOML_BIN_RE.test(token) ||
      TOML_INT_RE.test(token) ||
      TOML_FLOAT_RE.test(token) ||
      TOML_DATE_RE.test(token) ||
      TOML_TIME_RE.test(token) ||
      TOML_DATETIME_RE.test(token)
    ) {
      return { kind: "scalar" };
    }

    fail(`invalid value "${token}"`);
  }

  /** @type {TomlNode} */
  const root = { kind: "table", children: new Map(), explicitHeader: true };
  /** @type {TomlNode} */
  let currentTable = root;
  /** @type {TomlSection} */
  let currentSection = {
    path: [],
    headerStart: 0,
    headerEnd: 0,
    contentEnd: 0,
    isArrayTable: false,
  };

  /**
   * @param {string[]} headerPath
   * @param {boolean} isArrayTable
   * @param {TomlSection} section
   * @returns {TomlNode}
   */
  function enterSection(headerPath, isArrayTable, section) {
    let curr = root;
    for (let i = 0; i < headerPath.length - 1; i++) {
      const seg = headerPath[i];
      let next = curr.children.get(seg);
      if (!next) {
        next = { kind: "table", children: new Map(), explicitHeader: false };
        curr.children.set(seg, next);
      } else if (next.kind === "array-table") {
        const items = /** @type {TomlNode[]} */ (/** @type {unknown} */ (next).items);
        next = items[items.length - 1];
      } else if (next.kind !== "table") {
        fail(`cannot define table under non-table "${seg}"`);
      }
      curr = next;
    }

    const last = headerPath[headerPath.length - 1];
    const existing = curr.children.get(last);

    if (isArrayTable) {
      if (!existing) {
        /** @type {TomlNode} */
        const elem = { kind: "table", children: new Map(), explicitHeader: true, section };
        const arrNode = /** @type {TomlNode & { items: TomlNode[] }} */ ({
          kind: "array-table",
          items: [elem],
        });
        curr.children.set(last, arrNode);
        return elem;
      }
      if (existing.kind !== "array-table") {
        fail(`cannot redefine "${last}" as array of tables`);
      }
      const elem = { kind: "table", children: new Map(), explicitHeader: true, section };
      /** @type {TomlNode[]} */ (/** @type {unknown} */ (existing).items).push(elem);
      return elem;
    }

    if (!existing) {
      const created = { kind: "table", children: new Map(), explicitHeader: true, section };
      curr.children.set(last, created);
      return created;
    }
    if (existing.kind !== "table") {
      fail(`cannot redefine non-table "${last}" as table`);
    }
    if (existing.explicitHeader || existing.dottedDefined) {
      fail(`duplicate table header "${headerPath.join(".")}"`);
    }
    existing.explicitHeader = true;
    existing.section = section;
    return existing;
  }

  while (pos < len) {
    skipWs();
    if (pos >= len) break;

    if (src[pos] === "#") {
      skipCommentToEol();
      if (src[pos] === "\r") pos++;
      if (src[pos] === "\n") pos++;
      continue;
    }

    if (src[pos] === "\r") {
      pos++;
      if (pos < len && src[pos] === "\n") pos++;
      continue;
    }
    if (src[pos] === "\n") {
      pos++;
      continue;
    }

    if (src[pos] === "[") {
      const headerStart = pos;
      const isArrayTable = src[pos + 1] === "[";
      pos += isArrayTable ? 2 : 1;
      const headerPath = parseDottedKey();
      skipWs();
      if (isArrayTable) {
        if (src[pos] !== "]" || src[pos + 1] !== "]") {
          fail('expected "]]" to close array-of-tables header');
        }
        pos += 2;
      } else {
        if (src[pos] !== "]") fail('expected "]" to close table header');
        pos++;
      }
      const headerEnd = pos;
      skipWs();
      skipCommentToEol();
      const lineContentEnd = pos;
      expectEolOrEof();

      currentSection = {
        path: headerPath,
        headerStart,
        headerEnd,
        contentEnd: lineContentEnd,
        isArrayTable,
      };
      currentTable = enterSection(headerPath, isArrayTable, currentSection);
      continue;
    }

    const keys = parseDottedKey();
    skipWs();
    if (pos >= len || src[pos] !== "=") fail('expected "=" after key');
    pos++;
    const valueNode = parseValue();
    skipWs();
    skipCommentToEol();
    const lineContentEnd = pos;
    expectEolOrEof();

    currentSection.contentEnd = lineContentEnd;
    insertIntoNode(currentTable, keys, valueNode, {
      sectionPath: currentSection.path,
      prefixKeys: [],
      insertOffset: lineContentEnd,
    });
  }

  return { root };
}

/**
 * @param {string | null} existing
 * @param {{
 *   label: string,
 *   tableName: string,
 *   guardKey: string,
 *   fields: Array<{ key: string, value: string }>,
 *   dirs: string[],
 * }} spec
 * @returns {{ changed: boolean, content: string }}
 */
function editTomlTrust(existing, { label, tableName, guardKey, fields, dirs }) {
  if (existing !== null && existing.trim().length === 0) {
    throw new Error(`${label}: existing file is empty; refusing to overwrite`);
  }

  const src = existing ?? "";
  const eol = src.includes("\r\n") ? "\r\n" : "\n";
  const { root } = parseTomlDocument(src);

  const tableNode = root.children?.get(tableName);
  if (tableNode && tableNode.kind !== "table" && tableNode.kind !== "inline-table") {
    throw new Error(`${label}: expected "${tableName}" to be a TOML table`);
  }

  /** @type {Map<number, { type: "inline", empty: boolean, parts: string[] }>} */
  const inlineEdits = new Map();
  /** @type {Map<number, string[]>} */
  const lineInsertEdits = new Map();
  /** @type {string[]} */
  const appendedBlocks = [];

  /**
   * @param {TomlInlineNode} inlineNode
   * @param {string} pairText
   */
  function queueInlineInsert(inlineNode, pairText) {
    let edit = inlineEdits.get(inlineNode.closeBrace);
    if (!edit) {
      edit = {
        type: "inline",
        empty: inlineNode.entryCount === 0,
        parts: [],
      };
      inlineEdits.set(inlineNode.closeBrace, edit);
    }
    edit.parts.push(pairText);
  }

  /**
   * @param {number} offset
   * @param {string} line
   */
  function queueLineInsert(offset, line) {
    let lines = lineInsertEdits.get(offset);
    if (!lines) {
      lines = [];
      lineInsertEdits.set(offset, lines);
    }
    lines.push(line);
  }

  let changed = false;

  for (const dir of dirs) {
    const dirNode = tableNode?.children?.get(dir);
    if (dirNode) {
      if (dirNode.kind !== "table" && dirNode.kind !== "inline-table") {
        throw new Error(
          `${label}: expected ${tableName}[${JSON.stringify(dir)}] to be a TOML table`,
        );
      }
      if (dirNode.children?.has(guardKey)) {
        continue;
      }
      const missingFields = fields.filter((f) => !dirNode.children?.has(f.key));
      if (missingFields.length === 0) continue;

      changed = true;
      if (dirNode.kind === "inline-table" && dirNode.inlineNode) {
        for (const f of missingFields) {
          queueInlineInsert(dirNode.inlineNode, `${f.key} = ${f.value}`);
        }
      } else if (dirNode.section) {
        for (const f of missingFields) {
          queueLineInsert(dirNode.section.contentEnd, `${f.key} = ${f.value}`);
        }
      } else if (dirNode.dottedDefined && dirNode.dottedInsert) {
        const prefix = dirNode.dottedInsert.prefixKeys.map(formatTomlKey).join(".");
        for (const f of missingFields) {
          queueLineInsert(dirNode.dottedInsert.insertOffset, `${prefix}.${f.key} = ${f.value}`);
        }
      } else {
        const header = `[${tableName}.${formatTomlString(dir)}]`;
        const body = missingFields.map((f) => `${f.key} = ${f.value}`).join(eol);
        appendedBlocks.push(`${header}${eol}${body}`);
      }
      continue;
    }

    changed = true;
    if (tableNode && tableNode.kind === "inline-table" && tableNode.inlineNode) {
      const inner = fields.map((f) => `${f.key} = ${f.value}`).join(", ");
      queueInlineInsert(tableNode.inlineNode, `${formatTomlString(dir)} = { ${inner} }`);
    } else {
      const header = `[${tableName}.${formatTomlString(dir)}]`;
      const body = fields.map((f) => `${f.key} = ${f.value}`).join(eol);
      appendedBlocks.push(`${header}${eol}${body}`);
    }
  }

  if (!changed) {
    return { changed: false, content: src };
  }

  /** @type {Array<{ offset: number, text: string }>} */
  const insertions = [];

  for (const [offset, edit] of inlineEdits.entries()) {
    const joined = edit.parts.join(", ");
    if (edit.empty) {
      const prevCh = offset > 0 ? src[offset - 1] : "";
      const lead = prevCh === " " || prevCh === "\t" ? "" : " ";
      insertions.push({ offset, text: `${lead}${joined} ` });
    } else {
      let insertAt = offset;
      while (insertAt > 0 && (src[insertAt - 1] === " " || src[insertAt - 1] === "\t")) {
        insertAt--;
      }
      insertions.push({ offset: insertAt, text: `, ${joined}` });
    }
  }

  for (const [offset, lines] of lineInsertEdits.entries()) {
    insertions.push({ offset, text: `${eol}${lines.join(eol)}` });
  }

  insertions.sort((a, b) => b.offset - a.offset);
  let out = src;
  for (const ins of insertions) {
    out = out.slice(0, ins.offset) + ins.text + out.slice(ins.offset);
  }

  if (appendedBlocks.length > 0) {
    const joinedBlocks = appendedBlocks.join(`${eol}${eol}`);
    if (out.length === 0) {
      out = `${joinedBlocks}${eol}`;
    } else {
      const endsWithNewline = out.endsWith("\n");
      const endsWithBlankLine = out.endsWith("\n\n") || out.endsWith("\r\n\r\n");
      const sep = endsWithBlankLine ? "" : endsWithNewline ? eol : `${eol}${eol}`;
      out = `${out}${sep}${joinedBlocks}${eol}`;
    }
  } else if (out.length > 0 && !out.endsWith("\n")) {
    out += eol;
  }

  parseTomlDocument(out);

  return { changed: true, content: out };
}

/**
 * Preapprove folder trust for an agent CLI and return any non-fatal warnings.
 * Never throws for folder-trust errors.
 *
 * @param {Io} io
 * @param {{
 *   kind: string | null | undefined,
 *   repo: string,
 *   worktree: string,
 *   workingDir: string,
 *   env: Record<string, string | undefined>,
 * }} opts
 * @returns {Promise<string[]>}
 */
export async function preapprove(io, opts) {
  const rawKind = opts?.kind;
  if (typeof rawKind !== "string" || rawKind.trim().length === 0) {
    return ["unknown agent kind; skipping folder trust preapproval"];
  }

  const normalizedKind = rawKind.trim().toLowerCase();
  const store = Object.hasOwn(STORE_BY_KIND, normalizedKind)
    ? STORE_BY_KIND[normalizedKind]
    : null;

  if (!store) {
    if (KNOWN_KIND_SET.has(normalizedKind)) {
      return [];
    }
    return [`agent "${rawKind}" has no known folder-trust store; skipping preapproval`];
  }

  try {
    const home = await resolveHome(io, opts.env);
    const storePath = resolveStorePath(store, {
      io,
      home,
      env: opts.env,
      workingDir: opts.workingDir,
    });

    const rawDirs =
      store.key === "repo" ? [opts.repo] : [opts.worktree, opts.workingDir];
    const dirs = await expandCanonicalDirs(io, rawDirs);
    if (dirs.length === 0) return [];

    const { targetPath } = await inspectStorePath(io, storePath);
    const existing = await io.read(targetPath);

    /** @type {{ changed: boolean, content: string }} */
    let result;
    if (store.format === "claude-json") {
      result = editClaudeJson(existing, dirs);
    } else if (store.format === "muse-json") {
      result = editMuseJson(existing, dirs);
    } else if (store.format === "agy-json") {
      result = editAgyJson(existing, dirs);
    } else if (store.format === "codex-toml") {
      result = editTomlTrust(existing, {
        label: "codex trust store",
        tableName: "projects",
        guardKey: "trust_level",
        fields: [{ key: "trust_level", value: '"trusted"' }],
        dirs,
      });
    } else {
      const nowSec = Math.floor(Date.now() / 1000);
      result = editTomlTrust(existing, {
        label: "grok trust store",
        tableName: "folders",
        guardKey: "trusted",
        fields: [
          { key: "trusted", value: "true" },
          { key: "decided_at", value: String(nowSec) },
        ],
        dirs,
      });
    }

    if (result.changed) {
      await putContent(io, targetPath, result.content);
    }
    return [];
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return [`${store.kind} folder trust warning: ${message}`];
  }
}

/**
 * Remove trust entries keyed by `opts.worktree` across all worktree-keyed agent stores.
 * Leaves repo-keyed stores untouched and continues past per-store errors.
 *
 * @param {Io} io
 * @param {{
 *   worktree: string,
 *   env: Record<string, string | undefined>,
 * }} opts
 * @returns {Promise<void>}
 */
export async function forgetTrust(io, opts) {
  const worktree = opts?.worktree;
  if (typeof worktree !== "string" || worktree.trim().length === 0) {
    return;
  }

  let home;
  try {
    home = await resolveHome(io, opts.env);
  } catch {
    return;
  }

  const targets = await expandCanonicalDirs(io, [worktree]);
  if (targets.length === 0) return;

  const isWin = io?.os === "windows";
  const worktreeStores = STORES.filter((store) => store.key === "worktree");

  for (const store of worktreeStores) {
    try {
      const storePath = resolveStorePath(store, {
        io,
        home,
        env: opts.env,
        workingDir: worktree,
      });
      const { targetPath, missing } = await inspectStorePath(io, storePath);
      if (missing) continue;

      const existing = await io.read(targetPath);
      if (existing === null) continue;

      const result =
        store.format === "muse-json"
          ? forgetMuseJson(existing, targets, isWin)
          : forgetAgyJson(existing, targets, isWin);

      if (result.changed) {
        await putContent(io, targetPath, result.content);
      }
    } catch {
    }
  }
}
