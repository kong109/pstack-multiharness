import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

import { splitShellWords } from "./agents.mjs";
import { LaneError } from "./errors.mjs";
import { parseYaml } from "./yaml.mjs";

const SILENT_UNDEFINED = Symbol("silent_undefined");
const FLOAT_TAG = Symbol("float");

/**
 * @typedef {{ [FLOAT_TAG]: number }} FloatBox
 */

/**
 * @param {number} n
 * @returns {FloatBox}
 */
function makeFloat(n) {
  return { [FLOAT_TAG]: n };
}

/**
 * @param {unknown} value
 * @returns {value is FloatBox}
 */
function isFloatBox(value) {
  return typeof value === "object" && value !== null && Object.hasOwn(value, FLOAT_TAG);
}

/**
 * @param {unknown} value
 * @returns {unknown}
 */
function unwrapNumber(value) {
  return isFloatBox(value) ? value[FLOAT_TAG] : value;
}

/**
 * @param {number} n
 * @returns {string}
 */
function formatFloat(n) {
  return Number.isInteger(n) ? `${n}.0` : String(n);
}

/**
 * @typedef {import("./types.mjs").Command} Command
 */

/**
 * @typedef {{ body: string, frontmatter: Record<string, unknown> | null }} BriefDocument
 */

/**
 * @typedef {{
 *   text?: string | null,
 *   file?: string | null,
 *   editor?: boolean,
 *   env?: Record<string, string | undefined>,
 *   openEditor?: () => Promise<string> | string,
 * }} LoadBriefOpts
 */

/**
 * Flag-table entries for providing a brief, shared by `add` and `open`.
 *
 * @type {Readonly<Command["flags"]>}
 */
export const briefFlags = Object.freeze([
  Object.freeze({
    long: "prompt",
    short: "p",
    value: "PROMPT",
    summary: "Inline prompt text to store in the new worktree",
  }),
  Object.freeze({
    long: "prompt-file",
    short: "P",
    value: "PROMPT_FILE",
    summary: "Path to a file whose contents should be used as the prompt",
  }),
  Object.freeze({
    long: "prompt-editor",
    short: "e",
    summary: "Open $EDITOR to write the prompt",
  }),
  Object.freeze({
    long: "prompt-file-only",
    summary: "Write the prompt file without injecting it into agent commands",
  }),
]);

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  if (Object.hasOwn(value, FLOAT_TAG)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * @param {string} text
 * @param {number} start
 * @returns {{ line: string, next: number, hasNewline: boolean }}
 */
function readLine(text, start) {
  const nl = text.indexOf("\n", start);
  if (nl === -1) {
    return { line: text.slice(start), next: text.length, hasNewline: false };
  }
  const lineEnd = nl > start && text[nl - 1] === "\r" ? nl - 1 : nl;
  return { line: text.slice(start, lineEnd), next: nl + 1, hasNewline: true };
}

/**
 * Parse optional YAML frontmatter delimited by `---` and closing `---` or `...`.
 *
 * @param {string} content
 * @returns {BriefDocument}
 */
export function parseBriefDocument(content) {
  if (typeof content !== "string") {
    throw new LaneError("error", "Brief content must be a string");
  }

  const source = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const first = readLine(source, 0);
  if (first.line.trim() !== "---" || !first.hasNewline) {
    return { body: content, frontmatter: null };
  }

  const fmStart = first.next;
  let pos = fmStart;
  while (pos < source.length) {
    const cur = readLine(source, pos);
    const trimmed = cur.line.trim();
    if (trimmed === "---" || trimmed === "...") {
      const yamlText = source.slice(fmStart, pos);
      const body = source.slice(cur.next);
      /** @type {unknown} */
      let parsed;
      try {
        parsed = parseYaml(yamlText, { scalars: "text" });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new LaneError("error", `Failed to parse YAML frontmatter: ${msg}`);
      }
      if (parsed === null || parsed === undefined) {
        return { body, frontmatter: null };
      }
      if (!isPlainObject(parsed)) {
        throw new LaneError("error", "Failed to parse YAML frontmatter: expected a mapping");
      }
      return { body, frontmatter: parsed };
    }
    pos = cur.next;
  }

  return { body: content, frontmatter: null };
}

/**
 * Validate a frontmatter `foreach` mapping and zip equal-length string arrays into rows.
 *
 * @param {unknown} foreachMap
 * @returns {Array<Record<string, string>>}
 */
export function foreachFromFrontmatter(foreachMap) {
  if (!isPlainObject(foreachMap)) {
    throw new LaneError("error", "foreach in frontmatter must be a mapping");
  }

  const keys = Object.keys(foreachMap).sort(compareAscii);
  if (keys.length === 0) {
    throw new LaneError("error", "foreach in frontmatter must include at least one variable");
  }

  for (const key of keys) {
    const values = foreachMap[key];
    if (!Array.isArray(values)) {
      throw new LaneError("error", `foreach variable '${key}' must be a list of strings`);
    }
    for (const item of values) {
      if (typeof item !== "string") {
        throw new LaneError("error", `foreach variable '${key}' must contain only strings`);
      }
    }
  }

  const expectedLen = /** @type {string[]} */ (foreachMap[keys[0]]).length;
  if (expectedLen === 0) {
    throw new LaneError("error", "foreach variables must have at least one value");
  }

  for (const key of keys) {
    const values = /** @type {string[]} */ (foreachMap[key]);
    if (values.length !== expectedLen) {
      throw new LaneError(
        "error",
        `All foreach variables must have the same number of values (expected ${expectedLen}, but '${key}' has ${values.length})`,
      );
    }
  }

  /** @type {Array<Record<string, string>>} */
  const rows = [];
  for (let i = 0; i < expectedLen; i++) {
    /** @type {Record<string, string>} */
    const row = {};
    for (const key of keys) {
      Object.defineProperty(row, key, {
        value: /** @type {string[]} */ (foreachMap[key])[i],
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    rows.push(row);
  }
  return rows;
}

/**
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function decodeUtf8Strict(bytes) {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

/**
 * @param {string} filePath
 * @returns {boolean}
 */
function isExecutableFile(filePath) {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform !== "win32") {
      accessSync(filePath, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {Record<string, string | undefined> | undefined} env
 * @returns {string}
 */
function getLookupPath(env) {
  if (env !== undefined) {
    if (Object.hasOwn(env, "PATH")) return env.PATH ?? "";
    if (Object.hasOwn(env, "Path")) return env.Path ?? "";
  }
  return process.env.PATH ?? process.env.Path ?? "";
}

/**
 * @param {string} bin
 * @param {Record<string, string | undefined> | undefined} envObj
 * @returns {string | null}
 */
function resolveExecutable(bin, envObj) {
  if (bin.length === 0) return null;
  const isWin = process.platform === "win32";
  const winExts = isWin
    ? (envObj?.PATHEXT ?? process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
        .split(";")
        .filter((ext) => ext.length > 0)
    : [];

  /**
   * @param {string} target
   * @returns {string | null}
   */
  function checkTarget(target) {
    if (isExecutableFile(target)) return target;
    if (isWin && !/\.[^\\/]+$/.test(target)) {
      for (const ext of winExts) {
        const withExt = `${target}${ext}`;
        if (isExecutableFile(withExt)) return withExt;
      }
    }
    return null;
  }

  if (bin.includes("/") || (isWin && bin.includes("\\"))) {
    return checkTarget(bin);
  }

  const rawPath = getLookupPath(envObj);
  if (rawPath.length === 0) return null;
  const dirs = isWin
    ? rawPath.split(delimiter).filter((dir) => dir.length > 0)
    : rawPath.split(delimiter).map((dir) => (dir === "" ? "." : dir));
  for (const dir of dirs) {
    const found = checkTarget(resolve(dir, bin));
    if (found !== null) return found;
  }
  return null;
}

/**
 * @returns {string[]}
 */
function fallbackEditorCandidates() {
  if (process.platform === "win32") {
    return ["code", "notepad++", "notepad"];
  }
  if (process.platform === "darwin") {
    return ["nano", "pico", "vim", "nvim", "vi", "emacs"];
  }
  return [
    "sensible-editor",
    "nano",
    "pico",
    "vim",
    "nvim",
    "vi",
    "emacs",
    "code",
    "subl",
    "gedit",
    "kate",
  ];
}

/**
 * @param {Record<string, string | undefined> | undefined} env
 * @returns {string[]}
 */
function resolveEditorCommand(env) {
  const sourceEnv = env !== undefined ? env : process.env;
  for (const key of ["VISUAL", "EDITOR"]) {
    const val = sourceEnv && Object.hasOwn(sourceEnv, key) ? sourceEnv[key] : undefined;
    if (typeof val !== "string" || val.trim().length === 0) continue;
    /** @type {string[]} */
    let words;
    try {
      words = splitShellWords(val.trim());
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new LaneError("error", `Failed to open editor or read content: ${msg}`);
    }
    if (words.length > 0) {
      const resolved = resolveExecutable(words[0], env);
      if (resolved !== null) {
        return [resolved, ...words.slice(1)];
      }
    }
  }

  for (const candidate of fallbackEditorCandidates()) {
    const resolved = resolveExecutable(candidate, env);
    if (resolved !== null) {
      return [resolved];
    }
  }

  throw new LaneError(
    "error",
    "Failed to open editor or read content: could not find any available editor",
  );
}

/**
 * @param {Record<string, string | undefined> | undefined} env
 * @returns {Promise<string>}
 */
async function readFromEditor(env) {
  const words = resolveEditorCommand(env);
  const [bin, ...editorArgs] = words;
  const tmpPath = join(tmpdir(), `lane-brief-${process.pid}-${randomBytes(8).toString("hex")}.md`);

  try {
    await writeFile(tmpPath, "", { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new LaneError("error", `Failed to open editor or read content: ${msg}`);
  }

  const spawnEnv =
    env === undefined
      ? undefined
      : Object.hasOwn(env, "PATH") || Object.hasOwn(env, "Path")
        ? env
        : { ...process.env, ...env };

  try {
    await new Promise((resolve, reject) => {
      const child = spawn(bin, [...editorArgs, tmpPath], {
        stdio: "inherit",
        ...(spawnEnv !== undefined ? { env: spawnEnv } : {}),
      });
      child.once("error", (err) => {
        reject(new LaneError("error", `Failed to open editor or read content: ${err.message}`));
      });
      child.once("close", (code, signal) => {
        if (code !== 0) {
          const reason = signal ? `signal ${signal}` : `status ${code}`;
          reject(new LaneError("error", `Failed to open editor or read content: editor exited with ${reason}`));
          return;
        }
        resolve(undefined);
      });
    });

    try {
      return decodeUtf8Strict(await readFile(tmpPath));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new LaneError("error", `Failed to open editor or read content: ${msg}`);
    }
  } finally {
    await unlink(tmpPath).catch(() => {});
  }
}

/**
 * Load a brief from inline text, a file, or the user's editor; returns `null` when no source is given.
 * Standard input is never read.
 *
 * @param {LoadBriefOpts} [opts]
 * @returns {Promise<BriefDocument | null>}
 */
export async function loadBrief(opts = {}) {
  const { text, file, editor, env, openEditor } = opts ?? {};
  const hasText = text !== undefined && text !== null;
  const hasFile = file !== undefined && file !== null;
  const hasEditor = Boolean(editor);

  const activeCount = Number(hasText) + Number(hasFile) + Number(hasEditor);
  if (activeCount > 1) {
    throw new LaneError(
      "error",
      "Cannot specify more than one of --prompt, --prompt-file, and --prompt-editor",
    );
  }
  if (activeCount === 0) {
    return null;
  }

  if (hasText) {
    if (typeof text !== "string") {
      throw new LaneError("error", "Prompt text must be a string");
    }
    return { body: text, frontmatter: null };
  }

  if (hasFile) {
    if (typeof file !== "string" || file.length === 0) {
      throw new LaneError("error", "Failed to read prompt file: path must be a non-empty string");
    }
    /** @type {string} */
    let content;
    try {
      content = decodeUtf8Strict(await readFile(file));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new LaneError("error", `Failed to read prompt file: ${file}: ${msg}`);
    }
    return parseBriefDocument(content);
  }

  /** @type {string} */
  let raw;
  if (typeof openEditor === "function") {
    try {
      const result = await openEditor();
      if (typeof result !== "string") {
        throw new LaneError("error", "Failed to open editor or read content: editor returned non-string");
      }
      raw = result;
    } catch (err) {
      if (err instanceof LaneError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      throw new LaneError("error", `Failed to open editor or read content: ${msg}`);
    }
  } else {
    raw = await readFromEditor(env);
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new LaneError("error", "Aborting: prompt is empty");
  }
  return parseBriefDocument(trimmed);
}

/**
 * @param {string} message
 * @returns {never}
 */
function renderError(message) {
  throw new LaneError("error", `Failed to render prompt template: ${message}`);
}

/**
 * @param {string} source
 * @param {number} start
 * @param {string} closeChar
 * @returns {{ contentEnd: number, nextIndex: number, trimRight: boolean } | null}
 */
function findTagClose(source, start, closeChar) {
  let i = start;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      while (i < len) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if ((ch === "-" || ch === "+") && source[i + 1] === closeChar && source[i + 2] === "}") {
      return { contentEnd: i, nextIndex: i + 3, trimRight: ch === "-" };
    }
    if (ch === closeChar && source[i + 1] === "}") {
      return { contentEnd: i, nextIndex: i + 2, trimRight: false };
    }
    i++;
  }
  return null;
}

/**
 * @param {string} source
 * @param {number} start
 * @returns {{ nextIndex: number, trimRight: boolean } | null}
 */
function findCommentClose(source, start) {
  let i = start;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    if ((ch === "-" || ch === "+") && source[i + 1] === "#" && source[i + 2] === "}") {
      return { nextIndex: i + 3, trimRight: ch === "-" };
    }
    if (ch === "#" && source[i + 1] === "}") {
      return { nextIndex: i + 2, trimRight: false };
    }
    i++;
  }
  return null;
}

/**
 * @param {string} source
 * @param {number} start
 * @returns {{ textEnd: number, nextIndex: number, trimLeft: boolean, trimRight: boolean } | null}
 */
function findEndraw(source, start) {
  const re = /\{%([-+])?\s*endraw\s*([-+])?%\}/gu;
  re.lastIndex = start;
  const match = re.exec(source);
  if (!match) return null;
  return {
    textEnd: match.index,
    nextIndex: match.index + match[0].length,
    trimLeft: match[1] === "-",
    trimRight: match[2] === "-",
  };
}

/**
 * @typedef {
 *   | { type: "text", value: string }
 *   | { type: "expr", raw: string }
 *   | { type: "block", raw: string }
 *   | { type: "comment" }
 * } TemplateToken
 */

/**
 * @param {string} source
 * @returns {TemplateToken[]}
 */
function tokenizeTemplate(source) {
  /** @type {TemplateToken[]} */
  const tokens = [];
  let pos = 0;
  let trimNextLeading = false;
  const len = source.length;

  /** @param {string} chunk */
  function pushText(chunk) {
    let text = chunk;
    if (trimNextLeading) {
      text = text.replace(/^[\p{White_Space}]+/u, "");
      trimNextLeading = false;
    }
    if (text.length === 0) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.type === "text") {
      prev.value += text;
    } else {
      tokens.push({ type: "text", value: text });
    }
  }

  function trimPrevTrailing() {
    const prev = tokens[tokens.length - 1];
    if (prev && prev.type === "text") {
      prev.value = prev.value.replace(/[\p{White_Space}]+$/u, "");
      if (prev.value.length === 0) {
        tokens.pop();
      }
    }
  }

  while (pos < len) {
    let open = -1;
    for (let i = pos; i < len - 1; i++) {
      if (source[i] === "{") {
        const next = source[i + 1];
        if (next === "{" || next === "%" || next === "#") {
          open = i;
          break;
        }
      }
    }

    if (open === -1) {
      pushText(source.slice(pos));
      break;
    }

    if (open > pos) {
      pushText(source.slice(pos, open));
    }

    const kindChar = source[open + 1];
    let bodyStart = open + 2;
    let trimLeft = false;
    if (source[bodyStart] === "-") {
      trimLeft = true;
      bodyStart++;
    } else if (source[bodyStart] === "+") {
      bodyStart++;
    }

    if (trimLeft) {
      trimPrevTrailing();
    }

    if (kindChar === "#") {
      const close = findCommentClose(source, bodyStart);
      if (!close) renderError("unclosed comment tag");
      trimNextLeading = close.trimRight;
      tokens.push({ type: "comment" });
      pos = close.nextIndex;
      continue;
    }

    const closeChar = kindChar === "{" ? "}" : "%";
    const close = findTagClose(source, bodyStart, closeChar);
    if (!close) {
      renderError(kindChar === "{" ? "unclosed expression tag" : "unclosed block tag");
    }

    const raw = source.slice(bodyStart, close.contentEnd).trim();

    if (kindChar === "%" && raw === "raw") {
      const endraw = findEndraw(source, close.nextIndex);
      if (!endraw) renderError("unclosed raw block");
      let rawText = source.slice(close.nextIndex, endraw.textEnd);
      if (close.trimRight) {
        rawText = rawText.replace(/^[\p{White_Space}]+/u, "");
      }
      if (endraw.trimLeft) {
        rawText = rawText.replace(/[\p{White_Space}]+$/u, "");
      }
      trimNextLeading = false;
      pushText(rawText);
      trimNextLeading = endraw.trimRight;
      pos = endraw.nextIndex;
      continue;
    }

    trimNextLeading = close.trimRight;
    tokens.push({ type: kindChar === "{" ? "expr" : "block", raw });
    pos = close.nextIndex;
  }

  return tokens;
}

const EXPR_KEYWORDS = new Set([
  "true",
  "false",
  "True",
  "False",
  "none",
  "None",
  "null",
  "and",
  "or",
  "not",
  "in",
  "is",
  "if",
  "else",
]);

/**
 * @typedef {{ type: "ident" | "number" | "string" | "op" | "punct" | "eof", value: string }} ExprToken
 */

/**
 * @param {string} input
 * @returns {ExprToken[]}
 */
function tokenizeExpr(input) {
  /** @type {ExprToken[]} */
  const tokens = [];
  let i = 0;
  const len = input.length;

  while (i < len) {
    const ch = input[i];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }

    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      let str = "";
      let closed = false;
      while (i < len) {
        const c = input[i];
        if (c === "\\") {
          if (i + 1 >= len) renderError("unterminated string escape");
          const next = input[i + 1];
          if (next === "n") {
            str += "\n";
            i += 2;
          } else if (next === "r") {
            str += "\r";
            i += 2;
          } else if (next === "t") {
            str += "\t";
            i += 2;
          } else if (next === "\\" || next === "'" || next === '"') {
            str += next;
            i += 2;
          } else if (next === "u") {
            const hex = input.slice(i + 2, i + 6);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
              renderError(`invalid unicode escape '\\u${hex}'`);
            }
            str += String.fromCharCode(Number.parseInt(hex, 16));
            i += 6;
          } else if (next === "x") {
            const hex = input.slice(i + 2, i + 4);
            if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
              renderError(`invalid hex escape '\\x${hex}'`);
            }
            str += String.fromCharCode(Number.parseInt(hex, 16));
            i += 4;
          } else {
            str += next;
            i += 2;
          }
          continue;
        }
        if (c === quote) {
          closed = true;
          i++;
          break;
        }
        str += c;
        i++;
      }
      if (!closed) renderError("unterminated string literal");
      tokens.push({ type: "string", value: str });
      continue;
    }

    if (ch >= "0" && ch <= "9") {
      const start = i;
      while (i < len && input[i] >= "0" && input[i] <= "9") i++;
      if (i < len && input[i] === "." && i + 1 < len && input[i + 1] >= "0" && input[i + 1] <= "9") {
        i++;
        while (i < len && input[i] >= "0" && input[i] <= "9") i++;
      }
      tokens.push({ type: "number", value: input.slice(start, i) });
      continue;
    }

    if ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_") {
      const start = i;
      while (
        i < len &&
        ((input[i] >= "A" && input[i] <= "Z") ||
          (input[i] >= "a" && input[i] <= "z") ||
          (input[i] >= "0" && input[i] <= "9") ||
          input[i] === "_")
      ) {
        i++;
      }
      tokens.push({ type: "ident", value: input.slice(start, i) });
      continue;
    }

    const two = input.slice(i, i + 2);
    if (two === "==" || two === "!=" || two === "<=" || two === ">=" || two === "//") {
      tokens.push({ type: "op", value: two });
      i += 2;
      continue;
    }

    if (
      ch === "<" ||
      ch === ">" ||
      ch === "+" ||
      ch === "-" ||
      ch === "*" ||
      ch === "/" ||
      ch === "%" ||
      ch === "~"
    ) {
      tokens.push({ type: "op", value: ch });
      i++;
      continue;
    }

    if (ch === "." || ch === "," || ch === "(" || ch === ")" || ch === "[" || ch === "]" || ch === "|") {
      tokens.push({ type: "punct", value: ch });
      i++;
      continue;
    }

    renderError(`unexpected character '${ch}' in expression`);
  }

  tokens.push({ type: "eof", value: "" });
  return tokens;
}

const KNOWN_FILTERS = new Set([
  "slugify",
  "lower",
  "upper",
  "trim",
  "default",
  "replace",
  "length",
  "title",
  "join",
  "first",
  "last",
  "items",
]);

const KNOWN_TESTS = new Set([
  "none",
  "defined",
  "undefined",
  "string",
  "number",
  "sequence",
  "mapping",
  "true",
  "false",
  "boolean",
  "odd",
  "even",
]);

/**
 * @typedef {
 *   | { kind: "literal", value: string | number | boolean | null | FloatBox }
 *   | { kind: "list", elements: ExprNode[] }
 *   | { kind: "ident", name: string }
 *   | { kind: "member", object: ExprNode, property: string }
 *   | { kind: "index", object: ExprNode, index: ExprNode }
 *   | { kind: "call", callee: ExprNode, args: ExprNode[] }
 *   | { kind: "unary", op: "not" | "-" | "+", arg: ExprNode }
 *   | { kind: "binary", op: string, left: ExprNode, right: ExprNode }
 *   | { kind: "test", name: string, negated: boolean, target: ExprNode }
 *   | { kind: "filter", name: string, target: ExprNode, args: ExprNode[] }
 *   | { kind: "conditional", condition: ExprNode, trueExpr: ExprNode, falseExpr: ExprNode | null }
 * } ExprNode
 */

/**
 * @param {string} input
 * @returns {ExprNode}
 */
function parseExpr(input) {
  const tokens = tokenizeExpr(input);
  let pos = 0;

  /** @returns {ExprToken} */
  function peek(offset = 0) {
    return tokens[pos + offset] ?? tokens[tokens.length - 1];
  }

  /** @returns {ExprToken} */
  function next() {
    const tok = peek();
    if (pos < tokens.length - 1) pos++;
    return tok;
  }

  /**
   * @param {string} type
   * @param {string} value
   * @returns {boolean}
   */
  function match(type, value) {
    const tok = peek();
    if (tok.type === type && tok.value === value) {
      next();
      return true;
    }
    return false;
  }

  /**
   * @param {string} type
   * @param {string} value
   */
  function expect(type, value) {
    if (!match(type, value)) {
      renderError(`expected '${value}' but found '${peek().value || "end of expression"}'`);
    }
  }

  /** @returns {ExprNode} */
  function parseConditional() {
    const expr = parseOr();
    if (match("ident", "if")) {
      const condition = parseOr();
      /** @type {ExprNode | null} */
      let falseExpr = null;
      if (match("ident", "else")) {
        falseExpr = parseConditional();
      }
      return { kind: "conditional", condition, trueExpr: expr, falseExpr };
    }
    return expr;
  }

  /** @returns {ExprNode} */
  function parseOr() {
    let left = parseAnd();
    while (match("ident", "or")) {
      left = { kind: "binary", op: "or", left, right: parseAnd() };
    }
    return left;
  }

  /** @returns {ExprNode} */
  function parseAnd() {
    let left = parseNot();
    while (match("ident", "and")) {
      left = { kind: "binary", op: "and", left, right: parseNot() };
    }
    return left;
  }

  /** @returns {ExprNode} */
  function parseNot() {
    if (match("ident", "not")) {
      return { kind: "unary", op: "not", arg: parseNot() };
    }
    return parseComparison();
  }

  /** @returns {ExprNode} */
  function parseComparison() {
    let left = parseConcat();
    while (true) {
      const tok = peek();
      if (
        tok.type === "op" &&
        (tok.value === "==" ||
          tok.value === "!=" ||
          tok.value === "<" ||
          tok.value === "<=" ||
          tok.value === ">" ||
          tok.value === ">=")
      ) {
        next();
        left = { kind: "binary", op: tok.value, left, right: parseConcat() };
        continue;
      }
      if (tok.type === "ident" && tok.value === "in") {
        next();
        left = { kind: "binary", op: "in", left, right: parseConcat() };
        continue;
      }
      if (tok.type === "ident" && tok.value === "not" && peek(1).type === "ident" && peek(1).value === "in") {
        next();
        next();
        left = { kind: "binary", op: "not in", left, right: parseConcat() };
        continue;
      }
      if (tok.type === "ident" && tok.value === "is") {
        next();
        const negated = match("ident", "not");
        const nameTok = next();
        if (nameTok.type !== "ident") {
          renderError("expected test name after 'is'");
        }
        if (!KNOWN_TESTS.has(nameTok.value)) {
          renderError(`unknown test '${nameTok.value}'`);
        }
        left = { kind: "test", name: nameTok.value, negated, target: left };
        continue;
      }
      break;
    }
    return left;
  }

  /** @returns {ExprNode} */
  function parseConcat() {
    let left = parseAdditive();
    while (match("op", "~")) {
      left = { kind: "binary", op: "~", left, right: parseAdditive() };
    }
    return left;
  }

  /** @returns {ExprNode} */
  function parseAdditive() {
    let left = parseMultiplicative();
    while (true) {
      const tok = peek();
      if (tok.type === "op" && (tok.value === "+" || tok.value === "-")) {
        next();
        left = { kind: "binary", op: tok.value, left, right: parseMultiplicative() };
        continue;
      }
      break;
    }
    return left;
  }

  /** @returns {ExprNode} */
  function parseMultiplicative() {
    let left = parseUnary();
    while (true) {
      const tok = peek();
      if (
        tok.type === "op" &&
        (tok.value === "*" || tok.value === "/" || tok.value === "//" || tok.value === "%")
      ) {
        next();
        left = { kind: "binary", op: tok.value, left, right: parseUnary() };
        continue;
      }
      break;
    }
    return left;
  }

  /** @returns {ExprNode} */
  function parseUnary() {
    if (match("op", "-")) {
      return { kind: "unary", op: "-", arg: parseUnary() };
    }
    if (match("op", "+")) {
      return { kind: "unary", op: "+", arg: parseUnary() };
    }
    return parseFilter();
  }

  /** @returns {ExprNode} */
  function parseFilter() {
    let expr = parsePostfix();
    while (match("punct", "|")) {
      const nameTok = next();
      if (nameTok.type !== "ident") {
        renderError("expected filter name after '|'");
      }
      if (!KNOWN_FILTERS.has(nameTok.value)) {
        renderError(`unknown filter '${nameTok.value}'`);
      }
      /** @type {ExprNode[]} */
      const args = [];
      if (match("punct", "(")) {
        if (!match("punct", ")")) {
          args.push(parseConditional());
          while (match("punct", ",")) {
            if (peek().type === "punct" && peek().value === ")") break;
            args.push(parseConditional());
          }
          expect("punct", ")");
        }
      }
      expr = { kind: "filter", name: nameTok.value, target: expr, args };
    }
    return expr;
  }

  /** @returns {ExprNode} */
  function parsePostfix() {
    let expr = parsePrimary();
    while (true) {
      if (match("punct", ".")) {
        const prop = next();
        if (prop.type !== "ident") {
          renderError("expected property name after '.'");
        }
        expr = { kind: "member", object: expr, property: prop.value };
        continue;
      }
      if (match("punct", "[")) {
        const index = parseConditional();
        expect("punct", "]");
        expr = { kind: "index", object: expr, index };
        continue;
      }
      if (match("punct", "(")) {
        /** @type {ExprNode[]} */
        const args = [];
        if (!match("punct", ")")) {
          args.push(parseConditional());
          while (match("punct", ",")) {
            if (peek().type === "punct" && peek().value === ")") break;
            args.push(parseConditional());
          }
          expect("punct", ")");
        }
        expr = { kind: "call", callee: expr, args };
        continue;
      }
      break;
    }
    return expr;
  }

  /** @returns {ExprNode} */
  function parsePrimary() {
    const tok = next();
    if (tok.type === "string") {
      return { kind: "literal", value: tok.value };
    }
    if (tok.type === "number") {
      const num = Number(tok.value);
      return { kind: "literal", value: tok.value.includes(".") ? makeFloat(num) : num };
    }
    if (tok.type === "ident") {
      if (tok.value === "true" || tok.value === "True") return { kind: "literal", value: true };
      if (tok.value === "false" || tok.value === "False") return { kind: "literal", value: false };
      if (tok.value === "none" || tok.value === "None" || tok.value === "null") {
        return { kind: "literal", value: null };
      }
      if (EXPR_KEYWORDS.has(tok.value)) {
        renderError(`unexpected keyword '${tok.value}' in expression`);
      }
      return { kind: "ident", name: tok.value };
    }
    if (tok.type === "punct" && tok.value === "(") {
      const inner = parseConditional();
      expect("punct", ")");
      return inner;
    }
    if (tok.type === "punct" && tok.value === "[") {
      /** @type {ExprNode[]} */
      const elements = [];
      if (!match("punct", "]")) {
        elements.push(parseConditional());
        while (match("punct", ",")) {
          if (peek().type === "punct" && peek().value === "]") break;
          elements.push(parseConditional());
        }
        expect("punct", "]");
      }
      return { kind: "list", elements };
    }
    renderError(`unexpected token '${tok.value || "end of expression"}'`);
  }

  if (peek().type === "eof") {
    renderError("empty expression");
  }
  const ast = parseConditional();
  if (peek().type !== "eof") {
    renderError(`unexpected trailing token '${peek().value}'`);
  }
  return ast;
}

/**
 * @typedef {
 *   | { kind: "text", value: string }
 *   | { kind: "output", expr: ExprNode }
 *   | { kind: "set", varName: string, value: ExprNode }
 *   | { kind: "if", branches: Array<{ condition: ExprNode, body: TemplateNode[] }>, elseBody: TemplateNode[] | null }
 *   | { kind: "for", varNames: string[], iterable: ExprNode, body: TemplateNode[], elseBody: TemplateNode[] | null }
 * } TemplateNode
 */

/**
 * @param {string} rest
 * @returns {{ varNames: string[], iterable: ExprNode }}
 */
function parseForHeader(rest) {
  const m = rest.match(/^([A-Za-z_][A-Za-z0-9_]*(?:\s*,\s*[A-Za-z_][A-Za-z0-9_]*)*)\s+in\s+([\s\S]+)$/);
  if (!m) {
    renderError(`invalid for loop syntax: 'for ${rest}'`);
  }
  const varNames = m[1].split(",").map((name) => name.trim());
  for (const varName of varNames) {
    if (EXPR_KEYWORDS.has(varName)) {
      renderError(`invalid loop variable name '${varName}'`);
    }
  }
  return { varNames, iterable: parseExpr(m[2]) };
}

/**
 * @param {string} rest
 * @returns {{ varName: string, value: ExprNode }}
 */
function parseSetHeader(rest) {
  const m = rest.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([\s\S]+)$/);
  if (!m) {
    renderError(`invalid set statement: 'set ${rest}'`);
  }
  const varName = m[1];
  if (EXPR_KEYWORDS.has(varName)) {
    renderError(`invalid variable name '${varName}'`);
  }
  return { varName, value: parseExpr(m[2]) };
}

/**
 * @param {string} raw
 * @returns {{ keyword: string, rest: string }}
 */
function splitBlockTag(raw) {
  const m = raw.match(/^([A-Za-z_][A-Za-z0-9_]*)(?:\s+([\s\S]*))?$/);
  if (!m) renderError(`invalid block tag '${raw}'`);
  return { keyword: m[1], rest: (m[2] ?? "").trim() };
}

/**
 * @param {TemplateToken[]} tokens
 * @returns {TemplateNode[]}
 */
function parseTemplate(tokens) {
  let pos = 0;

  /**
   * @param {Set<string>} stopKeywords
   * @returns {{ nodes: TemplateNode[], stop: { keyword: string, rest: string } | null }}
   */
  function parseBlock(stopKeywords) {
    /** @type {TemplateNode[]} */
    const nodes = [];

    while (pos < tokens.length) {
      const tok = tokens[pos];
      if (tok.type === "comment") {
        pos++;
        continue;
      }
      if (tok.type === "text") {
        nodes.push({ kind: "text", value: tok.value });
        pos++;
        continue;
      }
      if (tok.type === "expr") {
        nodes.push({ kind: "output", expr: parseExpr(tok.raw) });
        pos++;
        continue;
      }

      const { keyword, rest } = splitBlockTag(tok.raw);
      if (stopKeywords.has(keyword)) {
        pos++;
        return { nodes, stop: { keyword, rest } };
      }

      if (keyword === "set") {
        const { varName, value } = parseSetHeader(rest);
        pos++;
        nodes.push({ kind: "set", varName, value });
        continue;
      }

      if (keyword === "if") {
        if (rest.length === 0) renderError("missing condition in 'if' block");
        pos++;
        /** @type {Array<{ condition: ExprNode, body: TemplateNode[] }>} */
        const branches = [];
        /** @type {TemplateNode[] | null} */
        let elseBody = null;
        let condition = parseExpr(rest);
        let inElse = false;

        while (true) {
          const allowedStops = inElse
            ? new Set(["endif"])
            : new Set(["elif", "else", "endif"]);
          const sub = parseBlock(allowedStops);
          if (!sub.stop) {
            renderError("unclosed 'if' block");
          }
          if (inElse) {
            elseBody = sub.nodes;
          } else {
            branches.push({ condition, body: sub.nodes });
          }
          if (sub.stop.keyword === "endif") {
            if (sub.stop.rest.length > 0) {
              renderError(`unexpected tokens after 'endif': ${sub.stop.rest}`);
            }
            break;
          }
          if (sub.stop.keyword === "elif") {
            if (sub.stop.rest.length === 0) renderError("missing condition in 'elif' block");
            condition = parseExpr(sub.stop.rest);
            continue;
          }
          if (sub.stop.keyword === "else") {
            if (sub.stop.rest.length > 0) {
              renderError(`unexpected tokens after 'else': ${sub.stop.rest}`);
            }
            inElse = true;
          }
        }
        nodes.push({ kind: "if", branches, elseBody });
        continue;
      }

      if (keyword === "for") {
        const { varNames, iterable } = parseForHeader(rest);
        pos++;
        const first = parseBlock(new Set(["else", "endfor"]));
        if (!first.stop) {
          renderError("unclosed 'for' block");
        }
        /** @type {TemplateNode[] | null} */
        let elseBody = null;
        if (first.stop.keyword === "else") {
          if (first.stop.rest.length > 0) {
            renderError(`unexpected tokens after 'else': ${first.stop.rest}`);
          }
          const second = parseBlock(new Set(["endfor"]));
          if (!second.stop) {
            renderError("unclosed 'for' block");
          }
          if (second.stop.rest.length > 0) {
            renderError(`unexpected tokens after 'endfor': ${second.stop.rest}`);
          }
          elseBody = second.nodes;
        } else if (first.stop.rest.length > 0) {
          renderError(`unexpected tokens after 'endfor': ${first.stop.rest}`);
        }
        nodes.push({ kind: "for", varNames, iterable, body: first.nodes, elseBody });
        continue;
      }

      if (keyword === "elif" || keyword === "else" || keyword === "endif" || keyword === "endfor" || keyword === "endraw") {
        renderError(`unexpected '${keyword}' tag`);
      }

      renderError(`unknown tag '${keyword}'`);
    }

    return { nodes, stop: null };
  }

  return parseBlock(new Set()).nodes;
}

/**
 * @param {ExprNode} expr
 * @param {Set<string>} bound
 * @param {Set<string>} out
 */
function collectDefaultTargetVars(expr, bound, out) {
  if (expr.kind === "ident") return;
  if (expr.kind === "member") {
    collectDefaultTargetVars(expr.object, bound, out);
    return;
  }
  if (expr.kind === "index") {
    collectDefaultTargetVars(expr.object, bound, out);
    collectExprVars(expr.index, bound, out);
    return;
  }
  collectExprVars(expr, bound, out);
}

/**
 * @param {ExprNode} expr
 * @param {Set<string>} bound
 * @param {Set<string>} out
 */
function collectExprVars(expr, bound, out) {
  switch (expr.kind) {
    case "literal":
      return;
    case "list":
      for (const el of expr.elements) {
        collectExprVars(el, bound, out);
      }
      return;
    case "ident":
      if (!bound.has(expr.name)) out.add(expr.name);
      return;
    case "member":
      collectExprVars(expr.object, bound, out);
      return;
    case "index":
      collectExprVars(expr.object, bound, out);
      collectExprVars(expr.index, bound, out);
      return;
    case "call":
      collectExprVars(expr.callee, bound, out);
      for (const arg of expr.args) {
        collectExprVars(arg, bound, out);
      }
      return;
    case "unary":
      collectExprVars(expr.arg, bound, out);
      return;
    case "binary":
      collectExprVars(expr.left, bound, out);
      collectExprVars(expr.right, bound, out);
      return;
    case "test":
      if (expr.name === "defined" || expr.name === "undefined") {
        return;
      }
      collectExprVars(expr.target, bound, out);
      return;
    case "filter":
      if (expr.name === "default") {
        collectDefaultTargetVars(expr.target, bound, out);
      } else {
        collectExprVars(expr.target, bound, out);
      }
      for (const arg of expr.args) {
        collectExprVars(arg, bound, out);
      }
      return;
    case "conditional":
      collectExprVars(expr.condition, bound, out);
      collectExprVars(expr.trueExpr, bound, out);
      if (expr.falseExpr) {
        collectExprVars(expr.falseExpr, bound, out);
      }
      return;
  }
}

/**
 * @param {TemplateNode[]} nodes
 * @param {Set<string>} bound
 * @param {Set<string>} out
 */
function collectTemplateVars(nodes, bound, out) {
  for (const node of nodes) {
    if (node.kind === "text") continue;
    if (node.kind === "output") {
      collectExprVars(node.expr, bound, out);
      continue;
    }
    if (node.kind === "set") {
      collectExprVars(node.value, bound, out);
      bound.add(node.varName);
      continue;
    }
    if (node.kind === "if") {
      /** @type {Set<string>} */
      const branchAdded = new Set();
      for (const branch of node.branches) {
        collectExprVars(branch.condition, bound, out);
        const branchBound = new Set(bound);
        collectTemplateVars(branch.body, branchBound, out);
        for (const name of branchBound) {
          if (!bound.has(name)) branchAdded.add(name);
        }
      }
      if (node.elseBody) {
        const elseBound = new Set(bound);
        collectTemplateVars(node.elseBody, elseBound, out);
        for (const name of elseBound) {
          if (!bound.has(name)) branchAdded.add(name);
        }
      }
      for (const name of branchAdded) {
        bound.add(name);
      }
      continue;
    }
    if (node.kind === "for") {
      collectExprVars(node.iterable, bound, out);
      const innerBound = new Set(bound);
      for (const varName of node.varNames) {
        innerBound.add(varName);
      }
      innerBound.add("loop");
      collectTemplateVars(node.body, innerBound, out);
      if (node.elseBody) {
        collectTemplateVars(node.elseBody, new Set(bound), out);
      }
    }
  }
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isTruthy(value) {
  if (value === null || value === undefined || value === SILENT_UNDEFINED || value === false) return false;
  const num = unwrapNumber(value);
  if (typeof num === "number") return num !== 0 && !Number.isNaN(num);
  if (typeof value === "string") return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainObject(value)) return Object.keys(value).length > 0;
  return Boolean(value);
}

/**
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
function valuesEqual(a, b) {
  const ua = unwrapNumber(a);
  const ub = unwrapNumber(b);
  if (ua === ub) return true;
  if (
    (ua === undefined || ua === SILENT_UNDEFINED) &&
    (ub === undefined || ub === SILENT_UNDEFINED)
  ) {
    return true;
  }
  if (Array.isArray(ua) && Array.isArray(ub)) {
    return ua.length === ub.length && ua.every((item, idx) => valuesEqual(item, ub[idx]));
  }
  if (isPlainObject(ua) && isPlainObject(ub)) {
    const keysA = Object.keys(ua);
    const keysB = Object.keys(ub);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((k) => Object.hasOwn(ub, k) && valuesEqual(ua[k], ub[k]));
  }
  return false;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function formatRepr(value) {
  if (value === null) return "none";
  if (value === undefined || value === SILENT_UNDEFINED) return "";
  if (isFloatBox(value)) return formatFloat(value[FLOAT_TAG]);
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => formatRepr(item)).join(", ")}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort(compareAscii);
    return `{${keys.map((k) => `${JSON.stringify(k)}: ${formatRepr(value[k])}`).join(", ")}}`;
  }
  return String(value);
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function toOutputString(value) {
  if (value === null) return "none";
  if (value === undefined || value === SILENT_UNDEFINED) return "";
  if (isFloatBox(value)) return formatFloat(value[FLOAT_TAG]);
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value) || isPlainObject(value)) return formatRepr(value);
  return String(value);
}

/**
 * @param {string} input
 * @returns {string}
 */
function slugifyText(input) {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * @param {string} name
 * @param {unknown} value
 * @returns {boolean}
 */
function applyTest(name, value) {
  switch (name) {
    case "none":
      return value === null;
    case "defined":
      return value !== undefined && value !== SILENT_UNDEFINED;
    case "undefined":
      return value === undefined || value === SILENT_UNDEFINED;
    case "string":
      return typeof value === "string";
    case "number": {
      const num = unwrapNumber(value);
      return typeof num === "number" && !Number.isNaN(num);
    }
    case "sequence":
      return Array.isArray(value) || typeof value === "string";
    case "mapping":
      return isPlainObject(value);
    case "true":
      return value === true;
    case "false":
      return value === false;
    case "boolean":
      return typeof value === "boolean";
    case "odd": {
      const num = unwrapNumber(value);
      return typeof num === "number" && Number.isInteger(num) && Math.abs(num % 2) === 1;
    }
    case "even": {
      const num = unwrapNumber(value);
      return typeof num === "number" && Number.isInteger(num) && num % 2 === 0;
    }
    default:
      renderError(`unknown test '${name}'`);
  }
}

/**
 * @param {string} name
 * @param {unknown} value
 * @param {unknown[]} args
 * @returns {unknown}
 */
function applyFilter(name, value, args) {
  if (name !== "default" && value === undefined) {
    renderError("cannot apply filter to undefined value");
  }
  switch (name) {
    case "slugify": {
      if (args.length !== 0) renderError("filter 'slugify' takes no arguments");
      return slugifyText(toOutputString(value));
    }
    case "lower": {
      if (args.length !== 0) renderError("filter 'lower' takes no arguments");
      return toOutputString(value).toLowerCase();
    }
    case "upper": {
      if (args.length !== 0) renderError("filter 'upper' takes no arguments");
      return toOutputString(value).toUpperCase();
    }
    case "trim": {
      if (args.length > 1) renderError("filter 'trim' takes at most 1 argument");
      const str = toOutputString(value);
      if (args.length === 0) return str.trim();
      const chars = toOutputString(args[0]);
      if (chars.length === 0) return str;
      const charSet = new Set(Array.from(chars));
      const strChars = Array.from(str);
      let start = 0;
      let end = strChars.length;
      while (start < end && charSet.has(strChars[start])) start++;
      while (end > start && charSet.has(strChars[end - 1])) end--;
      return strChars.slice(start, end).join("");
    }
    case "default": {
      if (args.length > 2) renderError("filter 'default' takes at most 2 arguments");
      const fallback = args.length >= 1 ? args[0] : "";
      const treatFalsy = args.length >= 2 && isTruthy(args[1]);
      if (treatFalsy) {
        return isTruthy(value) ? value : fallback;
      }
      return value === undefined || value === SILENT_UNDEFINED ? fallback : value;
    }
    case "replace": {
      if (args.length < 2 || args.length > 3) {
        renderError("filter 'replace' takes 2 or 3 arguments");
      }
      const str = toOutputString(value);
      const oldStr = toOutputString(args[0]);
      const newStr = toOutputString(args[1]);
      if (args.length === 2 || args[2] === null || args[2] === undefined || args[2] === SILENT_UNDEFINED) {
        if (oldStr.length === 0) {
          return `${newStr}${Array.from(str).join(newStr)}${str.length > 0 ? newStr : ""}`;
        }
        return str.split(oldStr).join(newStr);
      }
      const rawCount = unwrapNumber(args[2]);
      if (typeof rawCount !== "number" || !Number.isInteger(rawCount)) {
        renderError("filter 'replace' count must be an integer");
      }
      const count = rawCount;
      if (count < 0) {
        if (oldStr.length === 0) {
          return `${newStr}${Array.from(str).join(newStr)}${str.length > 0 ? newStr : ""}`;
        }
        return str.split(oldStr).join(newStr);
      }
      if (count === 0) return str;
      if (oldStr.length === 0) {
        const chars = Array.from(str);
        let out = "";
        let replaced = 0;
        for (let i = 0; i < chars.length; i++) {
          if (replaced < count) {
            out += newStr;
            replaced++;
          }
          out += chars[i];
        }
        if (replaced < count) out += newStr;
        return out;
      }
      let out = "";
      let pos = 0;
      let replaced = 0;
      while (replaced < count) {
        const idx = str.indexOf(oldStr, pos);
        if (idx === -1) break;
        out += str.slice(pos, idx) + newStr;
        pos = idx + oldStr.length;
        replaced++;
      }
      return out + str.slice(pos);
    }
    case "length": {
      if (args.length !== 0) renderError("filter 'length' takes no arguments");
      if (typeof value === "string") return Array.from(value).length;
      if (Array.isArray(value)) return value.length;
      if (isPlainObject(value)) return Object.keys(value).length;
      renderError("filter 'length' requires a string, list, or mapping");
    }
    case "title": {
      if (args.length !== 0) renderError("filter 'title' takes no arguments");
      return toOutputString(value).replace(/\p{L}+/gu, (word) => {
        const chars = Array.from(word);
        return chars[0].toUpperCase() + chars.slice(1).join("").toLowerCase();
      });
    }
    case "join": {
      if (args.length > 1) renderError("filter 'join' takes at most 1 argument");
      const sep = args.length >= 1 ? toOutputString(args[0]) : "";
      if (Array.isArray(value)) return value.map((item) => toOutputString(item)).join(sep);
      if (typeof value === "string") return Array.from(value).join(sep);
      if (isPlainObject(value)) return Object.keys(value).sort(compareAscii).join(sep);
      renderError("filter 'join' requires an iterable value");
    }
    case "first": {
      if (args.length !== 0) renderError("filter 'first' takes no arguments");
      if (Array.isArray(value)) return value.length > 0 ? value[0] : undefined;
      if (typeof value === "string") {
        const chars = Array.from(value);
        return chars.length > 0 ? chars[0] : undefined;
      }
      if (isPlainObject(value)) {
        const keys = Object.keys(value).sort(compareAscii);
        return keys.length > 0 ? keys[0] : undefined;
      }
      renderError("filter 'first' requires a list or string");
    }
    case "last": {
      if (args.length !== 0) renderError("filter 'last' takes no arguments");
      if (Array.isArray(value)) return value.length > 0 ? value[value.length - 1] : undefined;
      if (typeof value === "string") {
        const chars = Array.from(value);
        return chars.length > 0 ? chars[chars.length - 1] : undefined;
      }
      if (isPlainObject(value)) {
        const keys = Object.keys(value).sort(compareAscii);
        return keys.length > 0 ? keys[keys.length - 1] : undefined;
      }
      renderError("filter 'last' requires a list or string");
    }
    case "items": {
      if (args.length !== 0) renderError("filter 'items' takes no arguments");
      if (!isPlainObject(value)) renderError("filter 'items' requires a mapping");
      return Object.keys(value)
        .sort(compareAscii)
        .map((k) => [k, value[k]]);
    }
    default:
      renderError(`unknown filter '${name}'`);
  }
}

/**
 * @param {unknown} needle
 * @param {unknown} haystack
 * @returns {boolean}
 */
function evalContains(needle, haystack) {
  if (haystack === null || haystack === undefined || haystack === SILENT_UNDEFINED) return false;
  if (typeof haystack === "string") return haystack.includes(toOutputString(needle));
  if (Array.isArray(haystack)) return haystack.some((item) => valuesEqual(item, needle));
  if (isPlainObject(haystack)) {
    return typeof needle === "string" && Object.hasOwn(haystack, needle);
  }
  renderError("right-hand side of 'in' must be a string, array, or object");
}

/**
 * @param {unknown} left
 * @param {unknown} right
 * @returns {number}
 */
function compareOrdered(left, right) {
  const l = unwrapNumber(left);
  const r = unwrapNumber(right);
  if (typeof l === "number" && typeof r === "number") {
    return l < r ? -1 : l > r ? 1 : 0;
  }
  if (typeof l === "string" && typeof r === "string") {
    return l < r ? -1 : l > r ? 1 : 0;
  }
  renderError("ordering comparison requires two numbers or two strings");
}

/**
 * @param {ExprNode} expr
 * @param {Record<string, unknown>} scope
 * @param {boolean} [lenient]
 * @returns {unknown}
 */
function evaluateExpr(expr, scope, lenient = false) {
  switch (expr.kind) {
    case "literal":
      return expr.value;
    case "list":
      return expr.elements.map((el) => evaluateExpr(el, scope));
    case "ident":
      return Object.hasOwn(scope, expr.name) ? scope[expr.name] : undefined;
    case "member": {
      const obj = evaluateExpr(expr.object, scope, lenient);
      if (obj === null || obj === undefined || obj === SILENT_UNDEFINED) {
        if (lenient) return undefined;
        renderError("cannot access property on undefined or none");
      }
      if (typeof obj !== "object" || isFloatBox(obj)) return undefined;
      return Object.hasOwn(obj, expr.property)
        ? /** @type {Record<string, unknown>} */ (obj)[expr.property]
        : undefined;
    }
    case "index": {
      const obj = evaluateExpr(expr.object, scope, lenient);
      const key = unwrapNumber(evaluateExpr(expr.index, scope, lenient));
      if (obj === null || obj === undefined || obj === SILENT_UNDEFINED) {
        if (lenient) return undefined;
        renderError("cannot access property on undefined or none");
      }
      if (key === undefined || key === SILENT_UNDEFINED) {
        if (lenient) return undefined;
        renderError("cannot index with undefined key");
      }
      if (Array.isArray(obj)) {
        if (typeof key !== "number" || !Number.isInteger(key)) return undefined;
        const idx = key < 0 ? obj.length + key : key;
        return idx >= 0 && idx < obj.length ? obj[idx] : undefined;
      }
      if (typeof obj === "string") {
        if (typeof key !== "number" || !Number.isInteger(key)) return undefined;
        const chars = Array.from(obj);
        const idx = key < 0 ? chars.length + key : key;
        return idx >= 0 && idx < chars.length ? chars[idx] : undefined;
      }
      if (isPlainObject(obj)) {
        const prop = typeof key === "string" ? key : String(key);
        return Object.hasOwn(obj, prop) ? obj[prop] : undefined;
      }
      return undefined;
    }
    case "call": {
      const fn = evaluateExpr(expr.callee, scope, lenient);
      if (typeof fn !== "function") {
        renderError("attempted to call a non-callable value");
      }
      const args = expr.args.map((arg) => evaluateExpr(arg, scope));
      return fn(...args);
    }
    case "unary": {
      const val = evaluateExpr(expr.arg, scope);
      if (expr.op === "not") return !isTruthy(val);
      const num = unwrapNumber(val);
      if (expr.op === "+") {
        if (typeof num !== "number") renderError("unary '+' requires a numeric operand");
        return isFloatBox(val) ? makeFloat(+num) : +num;
      }
      if (typeof num !== "number") renderError("unary '-' requires a numeric operand");
      return isFloatBox(val) ? makeFloat(-num) : -num;
    }
    case "binary": {
      if (expr.op === "or") {
        const left = evaluateExpr(expr.left, scope);
        return isTruthy(left) ? left : evaluateExpr(expr.right, scope);
      }
      if (expr.op === "and") {
        const left = evaluateExpr(expr.left, scope);
        return !isTruthy(left) ? left : evaluateExpr(expr.right, scope);
      }
      const left = evaluateExpr(expr.left, scope);
      const right = evaluateExpr(expr.right, scope);
      const leftFloat = isFloatBox(left);
      const rightFloat = isFloatBox(right);
      const lNum = unwrapNumber(left);
      const rNum = unwrapNumber(right);
      const eitherFloat =
        leftFloat ||
        rightFloat ||
        (typeof lNum === "number" && !Number.isInteger(lNum)) ||
        (typeof rNum === "number" && !Number.isInteger(rNum));
      switch (expr.op) {
        case "==":
          return valuesEqual(left, right);
        case "!=":
          return !valuesEqual(left, right);
        case "<":
          return compareOrdered(left, right) < 0;
        case "<=":
          return compareOrdered(left, right) <= 0;
        case ">":
          return compareOrdered(left, right) > 0;
        case ">=":
          return compareOrdered(left, right) >= 0;
        case "in":
          return evalContains(left, right);
        case "not in":
          return !evalContains(left, right);
        case "~": {
          if (left === undefined || right === undefined) {
            renderError("cannot concatenate undefined value");
          }
          return toOutputString(left) + toOutputString(right);
        }
        case "+": {
          if (typeof lNum === "number" && typeof rNum === "number") {
            const res = lNum + rNum;
            return eitherFloat || !Number.isInteger(res) ? makeFloat(res) : res;
          }
          if (typeof left === "string" && typeof right === "string") return left + right;
          if (Array.isArray(left) && Array.isArray(right)) return [...left, ...right];
          renderError("operator '+' requires matching number, string, or list operands");
        }
        case "-": {
          if (typeof lNum === "number" && typeof rNum === "number") {
            const res = lNum - rNum;
            return eitherFloat || !Number.isInteger(res) ? makeFloat(res) : res;
          }
          renderError("operator '-' requires numeric operands");
        }
        case "*": {
          if (typeof lNum === "number" && typeof rNum === "number") {
            const res = lNum * rNum;
            return eitherFloat || !Number.isInteger(res) ? makeFloat(res) : res;
          }
          if (typeof left === "string" && typeof rNum === "number" && !rightFloat && Number.isInteger(rNum)) {
            return rNum > 0 ? left.repeat(rNum) : "";
          }
          if (typeof lNum === "number" && !leftFloat && Number.isInteger(lNum) && typeof right === "string") {
            return lNum > 0 ? right.repeat(lNum) : "";
          }
          renderError("operator '*' requires numeric operands or string and integer");
        }
        case "/": {
          if (typeof lNum !== "number" || typeof rNum !== "number") {
            renderError("operator '/' requires numeric operands");
          }
          if (rNum === 0) renderError("division by zero");
          return makeFloat(lNum / rNum);
        }
        case "//": {
          if (typeof lNum !== "number" || typeof rNum !== "number") {
            renderError("operator '//' requires numeric operands");
          }
          if (rNum === 0) renderError("division by zero");
          const r = lNum % rNum;
          const q = Math.trunc(lNum / rNum);
          const res = r < 0 ? (rNum > 0 ? q - 1 : q + 1) : (q === 0 ? 0 : q);
          return eitherFloat ? makeFloat(res) : res;
        }
        case "%": {
          if (typeof lNum !== "number" || typeof rNum !== "number") {
            renderError("operator '%' requires numeric operands");
          }
          if (rNum === 0) renderError("modulo by zero");
          let r = lNum % rNum;
          if (r < 0) r += Math.abs(rNum);
          const res = r === 0 ? 0 : r;
          return eitherFloat ? makeFloat(res) : res;
        }
        default:
          renderError(`unknown operator '${expr.op}'`);
      }
    }
    case "test": {
      const safe = expr.name === "defined" || expr.name === "undefined";
      const target = evaluateExpr(expr.target, scope, safe || lenient);
      const result = applyTest(expr.name, target);
      return expr.negated ? !result : result;
    }
    case "filter": {
      const target = evaluateExpr(expr.target, scope, expr.name === "default" ? true : lenient);
      const args = expr.args.map((arg) => evaluateExpr(arg, scope));
      return applyFilter(expr.name, target, args);
    }
    case "conditional": {
      if (isTruthy(evaluateExpr(expr.condition, scope))) {
        return evaluateExpr(expr.trueExpr, scope, lenient);
      }
      if (expr.falseExpr !== null) {
        return evaluateExpr(expr.falseExpr, scope, lenient);
      }
      return SILENT_UNDEFINED;
    }
  }
}

/**
 * @param {TemplateNode[]} nodes
 * @param {Record<string, unknown>} scope
 * @returns {string}
 */
function evaluateNodes(nodes, scope) {
  let out = "";
  for (const node of nodes) {
    if (node.kind === "text") {
      out += node.value;
      continue;
    }
    if (node.kind === "output") {
      const value = evaluateExpr(node.expr, scope);
      if (value === undefined) {
        throw new LaneError("error", "Template uses undefined variable or property");
      }
      out += toOutputString(value);
      continue;
    }
    if (node.kind === "set") {
      const val = evaluateExpr(node.value, scope);
      Object.defineProperty(scope, node.varName, {
        value: val,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      continue;
    }
    if (node.kind === "if") {
      let matched = false;
      for (const branch of node.branches) {
        if (isTruthy(evaluateExpr(branch.condition, scope))) {
          out += evaluateNodes(branch.body, scope);
          matched = true;
          break;
        }
      }
      if (!matched && node.elseBody) {
        out += evaluateNodes(node.elseBody, scope);
      }
      continue;
    }
    if (node.kind === "for") {
      const iterable = evaluateExpr(node.iterable, scope);
      /** @type {unknown[]} */
      let items;
      if (iterable === null || iterable === undefined || iterable === SILENT_UNDEFINED) {
        items = [];
      } else if (Array.isArray(iterable)) {
        items = iterable;
      } else if (isPlainObject(iterable)) {
        items = Object.keys(iterable).sort(compareAscii);
      } else if (typeof iterable === "string") {
        items = Array.from(iterable);
      } else {
        renderError("cannot iterate over non-iterable value");
      }

      if (items.length === 0) {
        if (node.elseBody) {
          out += evaluateNodes(node.elseBody, scope);
        }
        continue;
      }

      for (let i = 0; i < items.length; i++) {
        const loopObj = {
          index: i + 1,
          index0: i,
          revindex: items.length - i,
          revindex0: items.length - i - 1,
          first: i === 0,
          last: i === items.length - 1,
          length: items.length,
          previtem: i > 0 ? items[i - 1] : SILENT_UNDEFINED,
          nextitem: i < items.length - 1 ? items[i + 1] : SILENT_UNDEFINED,
          /** @param {...unknown} cycleArgs */
          cycle(...cycleArgs) {
            if (cycleArgs.length === 0) {
              renderError("loop.cycle requires at least one argument");
            }
            return cycleArgs[i % cycleArgs.length];
          },
        };
        /** @type {Record<string, unknown>} */
        const childScope = { ...scope, loop: loopObj };
        if (node.varNames.length === 1) {
          Object.defineProperty(childScope, node.varNames[0], {
            value: items[i],
            enumerable: true,
            writable: true,
            configurable: true,
          });
        } else {
          const entry = items[i];
          if (!Array.isArray(entry) || entry.length !== node.varNames.length) {
            renderError(`cannot unpack loop item into ${node.varNames.length} variables`);
          }
          for (let j = 0; j < node.varNames.length; j++) {
            Object.defineProperty(childScope, node.varNames[j], {
              value: entry[j],
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
        }
        out += evaluateNodes(node.body, childScope);
      }
    }
  }
  return out;
}

/**
 * Render a MiniJinja-compatible brief template with its substitution variables.
 *
 * @param {string} body
 * @param {Record<string, unknown>} [vars]
 * @returns {string}
 */
export function renderBrief(body, vars = {}) {
  if (typeof body !== "string") {
    throw new LaneError("error", "Template body must be a string");
  }
  if (!isPlainObject(vars)) {
    throw new LaneError("error", "Template variables must be an object");
  }

  const tokens = tokenizeTemplate(body);
  const ast = parseTemplate(tokens);

  /** @type {Set<string>} */
  const referenced = new Set();
  collectTemplateVars(ast, new Set(), referenced);

  const missing = [...referenced].filter((name) => !Object.hasOwn(vars, name)).sort(compareAscii);
  if (missing.length > 0) {
    const available = Object.keys(vars).sort(compareAscii);
    throw new LaneError(
      "error",
      `Template uses undefined variables: ${missing.join(", ")}\nAvailable variables: ${available.join(", ")}`,
    );
  }

  return evaluateNodes(ast, { ...vars });
}
