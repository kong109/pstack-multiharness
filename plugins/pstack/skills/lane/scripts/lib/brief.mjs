import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { splitShellWords } from "./agents.mjs";
import { LaneError } from "./errors.mjs";
import { parseYaml } from "./yaml.mjs";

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

  const first = readLine(content, 0);
  if (first.line.trim() !== "---" || !first.hasNewline) {
    return { body: content, frontmatter: null };
  }

  const fmStart = first.next;
  let pos = fmStart;
  while (pos < content.length) {
    const cur = readLine(content, pos);
    const trimmed = cur.line.trim();
    if (trimmed === "---" || trimmed === "...") {
      const yamlText = content.slice(fmStart, pos);
      const body = content.slice(cur.next);
      /** @type {unknown} */
      let parsed;
      try {
        parsed = parseYaml(yamlText);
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

  /** @type {number | null} */
  let expectedLen = null;
  for (const key of keys) {
    const values = foreachMap[key];
    if (!Array.isArray(values)) {
      throw new LaneError("error", `foreach variable '${key}' must be a list of strings`);
    }
    if (values.length === 0) {
      throw new LaneError("error", "foreach variables must have at least one value");
    }
    for (const item of values) {
      if (typeof item !== "string") {
        throw new LaneError("error", `foreach variable '${key}' must contain only strings`);
      }
    }
    if (expectedLen === null) {
      expectedLen = values.length;
    } else if (values.length !== expectedLen) {
      throw new LaneError(
        "error",
        `All foreach variables must have the same number of values (expected ${expectedLen}, but '${key}' has ${values.length})`,
      );
    }
  }

  const count = expectedLen ?? 0;
  /** @type {Array<Record<string, string>>} */
  const rows = [];
  for (let i = 0; i < count; i++) {
    /** @type {Record<string, string>} */
    const row = {};
    for (const key of keys) {
      row[key] = /** @type {string[]} */ (foreachMap[key])[i];
    }
    rows.push(row);
  }
  return rows;
}

/**
 * @param {Record<string, string | undefined> | undefined} env
 * @returns {string}
 */
function resolveEditorCommand(env) {
  const sourceEnv = env !== undefined ? env : process.env;
  for (const key of ["VISUAL", "EDITOR"]) {
    const val = sourceEnv && Object.hasOwn(sourceEnv, key) ? sourceEnv[key] : undefined;
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return process.platform === "win32" ? "notepad" : "vi";
}

/**
 * @param {Record<string, string | undefined> | undefined} env
 * @returns {Promise<string>}
 */
async function readFromEditor(env) {
  const editorCmd = resolveEditorCommand(env);
  /** @type {string[]} */
  let words;
  try {
    words = splitShellWords(editorCmd);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new LaneError("error", `Failed to open editor or read content: ${msg}`);
  }
  if (words.length === 0) {
    throw new LaneError("error", "Failed to open editor or read content: editor command is empty");
  }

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
      return await readFile(tmpPath, "utf8");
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
      content = await readFile(file, "utf8");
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
    if (ch === "-" && source[i + 1] === closeChar && source[i + 2] === "}") {
      return { contentEnd: i, nextIndex: i + 3, trimRight: true };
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
    if (source[i] === "-" && source[i + 1] === "#" && source[i + 2] === "}") {
      return { nextIndex: i + 3, trimRight: true };
    }
    if (source[i] === "#" && source[i + 1] === "}") {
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
  let pos = start;
  const len = source.length;
  while (pos < len) {
    const open = source.indexOf("{%", pos);
    if (open === -1) return null;
    let bodyStart = open + 2;
    let trimLeft = false;
    if (source[bodyStart] === "-") {
      trimLeft = true;
      bodyStart++;
    }
    const close = findTagClose(source, bodyStart, "%");
    if (!close) return null;
    if (source.slice(bodyStart, close.contentEnd).trim() === "endraw") {
      return {
        textEnd: open,
        nextIndex: close.nextIndex,
        trimLeft,
        trimRight: close.trimRight,
      };
    }
    pos = close.nextIndex;
  }
  return null;
}

/**
 * @typedef {{ type: "text", value: string } | { type: "expr", raw: string } | { type: "block", raw: string }} TemplateToken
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
      text = text.replace(/^[ \t\r\n]+/, "");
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
      prev.value = prev.value.replace(/[ \t\r\n]+$/, "");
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
    }

    if (trimLeft) {
      trimPrevTrailing();
    }

    if (kindChar === "#") {
      const close = findCommentClose(source, bodyStart);
      if (!close) renderError("unclosed comment tag");
      trimNextLeading = close.trimRight;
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
        rawText = rawText.replace(/^[ \t\r\n]+/, "");
      }
      if (endraw.trimLeft) {
        rawText = rawText.replace(/[ \t\r\n]+$/, "");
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

const EXPR_KEYWORDS = new Set(["true", "false", "True", "False", "none", "None", "null", "and", "or", "not", "in"]);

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
          if (next === "n") str += "\n";
          else if (next === "r") str += "\r";
          else if (next === "t") str += "\t";
          else str += next;
          i += 2;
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
    if (two === "==" || two === "!=" || two === "<=" || two === ">=") {
      tokens.push({ type: "op", value: two });
      i += 2;
      continue;
    }

    if (ch === "<" || ch === ">" || ch === "-") {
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

const KNOWN_FILTERS = new Set(["slugify", "lower", "upper", "trim", "default"]);

/**
 * @typedef {
 *   | { kind: "literal", value: string | number | boolean | null }
 *   | { kind: "ident", name: string }
 *   | { kind: "member", object: ExprNode, property: string }
 *   | { kind: "index", object: ExprNode, index: ExprNode }
 *   | { kind: "unary", op: "not" | "-", arg: ExprNode }
 *   | { kind: "binary", op: string, left: ExprNode, right: ExprNode }
 *   | { kind: "filter", name: string, target: ExprNode, args: ExprNode[] }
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
    let left = parseUnary();
    while (true) {
      const tok = peek();
      if (tok.type === "op" && (tok.value === "==" || tok.value === "!=" || tok.value === "<" || tok.value === "<=" || tok.value === ">" || tok.value === ">=")) {
        next();
        left = { kind: "binary", op: tok.value, left, right: parseUnary() };
        continue;
      }
      if (tok.type === "ident" && tok.value === "in") {
        next();
        left = { kind: "binary", op: "in", left, right: parseUnary() };
        continue;
      }
      if (tok.type === "ident" && tok.value === "not" && peek(1).type === "ident" && peek(1).value === "in") {
        next();
        next();
        left = { kind: "binary", op: "not in", left, right: parseUnary() };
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
    return parseFilter();
  }

  /** @returns {ExprNode} */
  function parseFilter() {
    let expr = parsePostfix();
    while (match("punct", "|")) {
      const nameTok = next();
      if (nameTok.type !== "ident") {
        renderError(`expected filter name after '|'`);
      }
      if (!KNOWN_FILTERS.has(nameTok.value)) {
        renderError(`unknown filter '${nameTok.value}'`);
      }
      /** @type {ExprNode[]} */
      const args = [];
      if (match("punct", "(")) {
        if (!match("punct", ")")) {
          args.push(parseOr());
          while (match("punct", ",")) {
            args.push(parseOr());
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
        const index = parseOr();
        expect("punct", "]");
        expr = { kind: "index", object: expr, index };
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
      return { kind: "literal", value: Number(tok.value) };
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
      const inner = parseOr();
      expect("punct", ")");
      return inner;
    }
    renderError(`unexpected token '${tok.value || "end of expression"}'`);
  }

  if (peek().type === "eof") {
    renderError("empty expression");
  }
  const ast = parseOr();
  if (peek().type !== "eof") {
    renderError(`unexpected trailing token '${peek().value}'`);
  }
  return ast;
}

/**
 * @typedef {
 *   | { kind: "text", value: string }
 *   | { kind: "output", expr: ExprNode }
 *   | { kind: "if", branches: Array<{ condition: ExprNode, body: TemplateNode[] }>, elseBody: TemplateNode[] | null }
 *   | { kind: "for", varName: string, iterable: ExprNode, body: TemplateNode[], elseBody: TemplateNode[] | null }
 * } TemplateNode
 */

/**
 * @param {string} rest
 * @returns {{ varName: string, iterable: ExprNode }}
 */
function parseForHeader(rest) {
  const m = rest.match(/^([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([\s\S]+)$/);
  if (!m) {
    renderError(`invalid for loop syntax: 'for ${rest}'`);
  }
  const varName = m[1];
  if (EXPR_KEYWORDS.has(varName)) {
    renderError(`invalid loop variable name '${varName}'`);
  }
  return { varName, iterable: parseExpr(m[2]) };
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
        const { varName, iterable } = parseForHeader(rest);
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
        nodes.push({ kind: "for", varName, iterable, body: first.nodes, elseBody });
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
function collectExprVars(expr, bound, out) {
  switch (expr.kind) {
    case "literal":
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
    case "unary":
      collectExprVars(expr.arg, bound, out);
      return;
    case "binary":
      collectExprVars(expr.left, bound, out);
      collectExprVars(expr.right, bound, out);
      return;
    case "filter":
      collectExprVars(expr.target, bound, out);
      for (const arg of expr.args) {
        collectExprVars(arg, bound, out);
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
    if (node.kind === "if") {
      for (const branch of node.branches) {
        collectExprVars(branch.condition, bound, out);
        collectTemplateVars(branch.body, bound, out);
      }
      if (node.elseBody) {
        collectTemplateVars(node.elseBody, bound, out);
      }
      continue;
    }
    if (node.kind === "for") {
      collectExprVars(node.iterable, bound, out);
      const innerBound = new Set(bound);
      innerBound.add(node.varName);
      innerBound.add("loop");
      collectTemplateVars(node.body, innerBound, out);
      if (node.elseBody) {
        collectTemplateVars(node.elseBody, bound, out);
      }
    }
  }
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isTruthy(value) {
  if (value === null || value === undefined || value === false) return false;
  if (typeof value === "number") return value !== 0 && !Number.isNaN(value);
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
  if (a === b) return true;
  if ((a === null || a === undefined) && (b === null || b === undefined)) return true;
  return false;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function toOutputString(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

/**
 * @param {string} name
 * @param {unknown} value
 * @param {unknown[]} args
 * @returns {unknown}
 */
function applyFilter(name, value, args) {
  switch (name) {
    case "slugify": {
      if (args.length !== 0) renderError("filter 'slugify' takes no arguments");
      return toOutputString(value)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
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
      const charSet = new Set(chars);
      let start = 0;
      let end = str.length;
      while (start < end && charSet.has(str[start])) start++;
      while (end > start && charSet.has(str[end - 1])) end--;
      return str.slice(start, end);
    }
    case "default": {
      if (args.length > 2) renderError("filter 'default' takes at most 2 arguments");
      const fallback = args.length >= 1 ? args[0] : "";
      const treatFalsy = args.length >= 2 && isTruthy(args[1]);
      if (treatFalsy) {
        return isTruthy(value) ? value : fallback;
      }
      return value === undefined || value === null ? fallback : value;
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
  if (haystack === null || haystack === undefined) return false;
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
  if (typeof left === "number" && typeof right === "number") {
    return left < right ? -1 : left > right ? 1 : 0;
  }
  if (typeof left === "string" && typeof right === "string") {
    return left < right ? -1 : left > right ? 1 : 0;
  }
  renderError("ordering comparison requires two numbers or two strings");
}

/**
 * @param {ExprNode} expr
 * @param {Record<string, unknown>} scope
 * @returns {unknown}
 */
function evaluateExpr(expr, scope) {
  switch (expr.kind) {
    case "literal":
      return expr.value;
    case "ident":
      return Object.hasOwn(scope, expr.name) ? scope[expr.name] : undefined;
    case "member": {
      const obj = evaluateExpr(expr.object, scope);
      if (obj === null || obj === undefined || typeof obj !== "object") return undefined;
      return Object.hasOwn(obj, expr.property)
        ? /** @type {Record<string, unknown>} */ (obj)[expr.property]
        : undefined;
    }
    case "index": {
      const obj = evaluateExpr(expr.object, scope);
      const key = evaluateExpr(expr.index, scope);
      if (obj === null || obj === undefined) return undefined;
      if (Array.isArray(obj)) {
        if (typeof key !== "number" || !Number.isInteger(key)) return undefined;
        const idx = key < 0 ? obj.length + key : key;
        return idx >= 0 && idx < obj.length ? obj[idx] : undefined;
      }
      if (typeof obj === "string") {
        if (typeof key !== "number" || !Number.isInteger(key)) return undefined;
        const idx = key < 0 ? obj.length + key : key;
        return idx >= 0 && idx < obj.length ? obj[idx] : undefined;
      }
      if (typeof obj === "object") {
        const prop = typeof key === "string" ? key : String(key);
        return Object.hasOwn(obj, prop)
          ? /** @type {Record<string, unknown>} */ (obj)[prop]
          : undefined;
      }
      return undefined;
    }
    case "unary": {
      const val = evaluateExpr(expr.arg, scope);
      if (expr.op === "not") return !isTruthy(val);
      if (typeof val !== "number") renderError("unary '-' requires a numeric operand");
      return -val;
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
        default:
          renderError(`unknown operator '${expr.op}'`);
      }
    }
    case "filter": {
      const target = evaluateExpr(expr.target, scope);
      const args = expr.args.map((arg) => evaluateExpr(arg, scope));
      return applyFilter(expr.name, target, args);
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
      out += toOutputString(evaluateExpr(node.expr, scope));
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
      if (iterable === null || iterable === undefined) {
        items = [];
      } else if (Array.isArray(iterable)) {
        items = iterable;
      } else if (isPlainObject(iterable)) {
        items = Object.keys(iterable).sort(compareAscii);
      } else if (typeof iterable === "string") {
        items = [...iterable];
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
        /** @type {Record<string, unknown>} */
        const childScope = {
          ...scope,
          [node.varName]: items[i],
          loop: {
            index: i + 1,
            index0: i,
            first: i === 0,
            last: i === items.length - 1,
            length: items.length,
          },
        };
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

  return evaluateNodes(ast, vars);
}
