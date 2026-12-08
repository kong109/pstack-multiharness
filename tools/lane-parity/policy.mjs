import { isAbsolute, posix, resolve, sep } from "node:path";

export const CARRIED_COMMANDS = new Set([
  "add",
  "remove",
  "rm",
  "rename",
  "merge",
  "rebase",
  "open",
  "close",
  "resurrect",
  "list",
  "ls",
  "path",
  "sync-files",
  "status",
  "send",
  "capture",
  "wait",
  "run",
  "reap-agents",
  "shell",
  "init",
  "config",
  "remote",
  "completions",
]);

export const PROJECT_CONFIG_NAMES = new Set([
  ".workrex.yaml",
  ".workrex.yml",
  ".lane.yaml",
  ".lane.yml",
]);

export const AGENT_DIR_ENV = Object.freeze({
  claude: "CLAUDE_CONFIG_DIR",
  codex: "CODEX_HOME",
  grok: "GROK_HOME",
  muse: "XDG_CONFIG_HOME",
});

export const ALLOWED_STUB_AGENTS = Object.freeze(["claude", "codex", "grok", "muse", "stub"]);

export const COMPARE_FIELDS = Object.freeze([
  "exit",
  "stdout",
  "json",
  "worktrees",
  "branches",
  "files",
  "session",
]);

export const PROJECT_CONFIG_ALLOWED_KEYS = new Set([
  "main_branch",
  "base_branch",
  "worktree_dir",
  "window_prefix",
  "worktree_naming",
  "worktree_prefix",
  "merge_strategy",
  "merge_keep",
  "confirm_unmerged_removal",
  "files",
  "remote_files",
  "status_format",
  "status_icons",
  "nerdfont",
  "stale_after",
  "stale_after_secs",
  "mode",
  "session_grouping",
  "default_session",
  "window_placement",
  "prompt_file_only",
  "placement",
  "auto_update_check",
  "agent",
  "panes",
  "windows",
  "layouts",
  "post_create",
  "pre_merge",
  "pre_remove",
]);

const COMPARE_FIELD_SET = new Set(COMPARE_FIELDS);
const COMPLETION_SHELLS = new Set(["bash", "zsh", "fish", "powershell", "elvish"]);
const STUB_MODES = new Set(["agent", "print", "exit", "marker", "auto-name", "editor"]);
const SHELL_METACHAR_RE = /[;&|`$()<>\[\]{}\n\r"'\\*?~#!\0]/;
const SAFE_NAME_RE = /^(?:\{prefix\}|[A-Za-z0-9])(?:[A-Za-z0-9._/-]|\{prefix\})*$/;
const SAFE_AGENT_TOKEN_RE = /^[A-Za-z0-9._-]+$/;

const PANE_ALLOWED_KEYS = new Set([
  "name",
  "command",
  "focus",
  "split",
  "size",
  "percentage",
  "target",
  "zoom",
]);
const WINDOW_ALLOWED_KEYS = new Set(["name", "panes"]);
const LAYOUT_ALLOWED_KEYS = new Set(["panes"]);
const FILES_ALLOWED_KEYS = new Set(["copy", "symlink"]);
const STATUS_ICONS_ALLOWED_KEYS = new Set(["working", "waiting", "done"]);

export const COMMAND_OPTION_SPECS = Object.freeze({
  add: {
    boolLong: new Set([
      "--prompt-file-only",
      "--no-hooks",
      "--no-file-ops",
      "--background",
      "--open-if-exists",
      "--with-changes",
      "--include-untracked",
      "--local",
      "--continue",
      "--wait",
      "--session",
      "--dry-run",
      "--headless",
      "--json",
    ]),
    valueLong: new Set([
      "--pr",
      "--forge",
      "--base",
      "--name",
      "--target-name",
      "--parent-session",
      "--prompt",
      "--prompt-file",
      "--agent",
      "--count",
      "--foreach",
      "--branch-template",
      "--max-concurrent",
      "--layout",
      "--mode",
      "--config",
    ]),
    optValueLong: new Set(["--fork", "--remote"]),
    boolShort: new Set(["H", "F", "b", "o", "w", "u", "c", "W", "s"]),
    valueShort: new Set(["p", "P", "a", "n", "l"]),
  },
  open: {
    boolLong: new Set([
      "--background",
      "--run-hooks",
      "--force-files",
      "--new",
      "--session",
      "--continue",
      "--prompt-file-only",
    ]),
    valueLong: new Set([
      "--mode",
      "--target-name",
      "--parent-session",
      "--prompt",
      "--prompt-file",
      "--config",
      "--agent",
      "--layout",
    ]),
    optValueLong: new Set(),
    boolShort: new Set(["b", "n", "s", "c"]),
    valueShort: new Set(["p", "P", "a", "l"]),
  },
  close: {
    boolLong: new Set(),
    valueLong: new Set(),
    optValueLong: new Set(),
    boolShort: new Set(),
    valueShort: new Set(),
  },
  resurrect: {
    boolLong: new Set(["--dry-run"]),
    valueLong: new Set(),
    optValueLong: new Set(),
    boolShort: new Set(),
    valueShort: new Set(),
  },
  merge: {
    boolLong: new Set([
      "--ignore-uncommitted",
      "--rebase",
      "--squash",
      "--keep",
      "--cleanup",
      "--no-verify",
      "--no-hooks",
    ]),
    valueLong: new Set(["--into"]),
    optValueLong: new Set(),
    boolShort: new Set(["k", "n"]),
    valueShort: new Set(),
  },
  rebase: {
    boolLong: new Set(),
    valueLong: new Set(),
    optValueLong: new Set(),
    boolShort: new Set(),
    valueShort: new Set(),
  },
  rename: {
    boolLong: new Set(["--branch"]),
    valueLong: new Set(),
    optValueLong: new Set(),
    boolShort: new Set(["b"]),
    valueShort: new Set(),
  },
  remove: {
    boolLong: new Set(["--gone", "--all", "--force", "--keep-branch"]),
    valueLong: new Set(),
    optValueLong: new Set(),
    boolShort: new Set(["f", "k"]),
    valueShort: new Set(),
  },
  rm: {
    boolLong: new Set(["--gone", "--all", "--force", "--keep-branch"]),
    valueLong: new Set(),
    optValueLong: new Set(),
    boolShort: new Set(["f", "k"]),
    valueShort: new Set(),
  },
  list: {
    boolLong: new Set(["--pr", "--json", "--all"]),
    valueLong: new Set(),
    optValueLong: new Set(),
    boolShort: new Set(),
    valueShort: new Set(),
  },
  ls: {
    boolLong: new Set(["--pr", "--json", "--all"]),
    valueLong: new Set(),
    optValueLong: new Set(),
    boolShort: new Set(),
    valueShort: new Set(),
  },
  path: {
    boolLong: new Set(),
    valueLong: new Set(),
    optValueLong: new Set(),
    boolShort: new Set(),
    valueShort: new Set(),
  },
  "sync-files": {
    boolLong: new Set(["--all"]),
    valueLong: new Set(),
    optValueLong: new Set(),
    boolShort: new Set(),
    valueShort: new Set(),
  },
  status: {
    boolLong: new Set(["--json", "--all", "--git"]),
    valueLong: new Set(),
    optValueLong: new Set(),
    boolShort: new Set(),
    valueShort: new Set(),
  },
  send: {
    boolLong: new Set(["--wait"]),
    valueLong: new Set(["--file", "--until", "--timeout"]),
    optValueLong: new Set(),
    boolShort: new Set(),
    valueShort: new Set(["f"]),
  },
  capture: {
    boolLong: new Set(),
    valueLong: new Set(["--lines"]),
    optValueLong: new Set(),
    boolShort: new Set(),
    valueShort: new Set(["n"]),
  },
  wait: {
    boolLong: new Set(["--any"]),
    valueLong: new Set(["--status", "--timeout"]),
    optValueLong: new Set(),
    boolShort: new Set(),
    valueShort: new Set(),
  },
  run: {
    boolLong: new Set(["--background", "--keep"]),
    valueLong: new Set(["--timeout"]),
    optValueLong: new Set(),
    boolShort: new Set(["b"]),
    valueShort: new Set(),
  },
  "reap-agents": {
    boolLong: new Set(["--force"]),
    valueLong: new Set(["--hours"]),
    optValueLong: new Set(),
    boolShort: new Set(["f"]),
    valueShort: new Set(),
  },
  shell: {
    boolLong: new Set(["--host"]),
    valueLong: new Set(),
    optValueLong: new Set(),
    boolShort: new Set(),
    valueShort: new Set(),
  },
  init: {
    boolLong: new Set(),
    valueLong: new Set(),
    optValueLong: new Set(),
    boolShort: new Set(),
    valueShort: new Set(),
  },
  completions: {
    boolLong: new Set(),
    valueLong: new Set(),
    optValueLong: new Set(),
    boolShort: new Set(),
    valueShort: new Set(),
  },
});

const REMOTE_SUBCOMMAND_SPECS = Object.freeze({
  list: {
    boolLong: new Set(["--json"]),
    valueLong: new Set(),
    optValueLong: new Set(),
    boolShort: new Set(),
    valueShort: new Set(),
  },
  logs: {
    boolLong: new Set(),
    valueLong: new Set(),
    optValueLong: new Set(),
    boolShort: new Set(),
    valueShort: new Set(),
  },
  doctor: {
    boolLong: new Set(),
    valueLong: new Set(),
    optValueLong: new Set(),
    boolShort: new Set(),
    valueShort: new Set(),
  },
  pull: {
    boolLong: new Set(["--no-hooks"]),
    valueLong: new Set(),
    optValueLong: new Set(),
    boolShort: new Set(),
    valueShort: new Set(),
  },
  gc: {
    boolLong: new Set(["--dry-run", "--force"]),
    valueLong: new Set(),
    optValueLong: new Set(),
    boolShort: new Set(),
    valueShort: new Set(),
  },
});

const EMPTY_SPEC = Object.freeze({
  boolLong: new Set(),
  valueLong: new Set(),
  optValueLong: new Set(),
  boolShort: new Set(),
  valueShort: new Set(),
});

export class ParityRefusalError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ParityRefusalError";
    this.code = code;
  }
}

const FRONTMATTER_MAX_DEPTH = 8;

const FRONTMATTER_RESERVED_KEYWORDS = new Set([
  "true",
  "false",
  "null",
  "yes",
  "no",
  "on",
  "off",
  "y",
  "n",
  "~",
  ".inf",
  "-.inf",
  "+.inf",
  ".nan",
]);

const FRONTMATTER_DOUBLE_QUOTED_INNER_RE = /^[\x20-\x21\x23-\x5B\x5D-\x7E]*$/;
const FRONTMATTER_SINGLE_QUOTED_INNER_RE = /^[\x20-\x26\x28-\x7E]*$/;
const FRONTMATTER_PLAIN_KEY_RE = /^[A-Za-z_][A-Za-z0-9._-]*$/;
const FRONTMATTER_INT_RE = /^(?:0|-?[1-9][0-9]*)$/;
const FRONTMATTER_PLAIN_STRING_RE = /^(?:[A-Za-z0-9_]|-[A-Za-z_])[A-Za-z0-9._/ -]*$/;
const FRONTMATTER_AMBIGUOUS_NUM_RE =
  /^(?:-?0[0-9xXoObB]|-?[0-9][0-9_]*\.[0-9_]*$|-?[0-9]+_[0-9_]+$|-?[0-9][0-9_]*(?:\.[0-9_]*)?[eE][+-]?[0-9_]+$)/;

function trimAsciiWhitespace(line) {
  return line.replace(/^[ \t\v\f\r]+|[ \t\v\f\r]+$/g, "");
}

function assertSafeYamlControlChars(text, filePath, errorCode) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x0d) {
      if (text.charCodeAt(i + 1) !== 0x0a) {
        throw new ParityRefusalError(
          errorCode,
          `${filePath}: YAML contains lone carriage return (U+000D)`,
        );
      }
      continue;
    }
    if (code === 0x09 || code === 0x0a) continue;
    if (
      code < 0x20 ||
      code === 0x7f ||
      (code >= 0x80 && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029 ||
      code === 0xfeff
    ) {
      throw new ParityRefusalError(
        errorCode,
        `${filePath}: YAML contains disallowed character U+${code.toString(16).toUpperCase().padStart(4, "0")}`,
      );
    }
  }
}

export function assertSafePromptText(content, filePath = "<prompt-file>") {
  if (typeof content !== "string") {
    throw new ParityRefusalError(
      "invalid-prompt-frontmatter",
      `${filePath}: prompt content must be a string`,
    );
  }
  for (let i = 0; i < content.length; i += 1) {
    const code = content.charCodeAt(i);
    if (code === 0x0d) {
      if (content.charCodeAt(i + 1) !== 0x0a) {
        throw new ParityRefusalError(
          "unsafe-prompt-content",
          `${filePath}: prompt contains lone carriage return (U+000D)`,
        );
      }
      continue;
    }
    if (code !== 0x09 && code !== 0x0a && (code < 0x20 || code > 0x7e)) {
      throw new ParityRefusalError(
        "unsafe-prompt-content",
        `${filePath}: prompt contains disallowed character U+${code.toString(16).toUpperCase().padStart(4, "0")} (only printable ASCII, tab, CRLF, and LF are allowed)`,
      );
    }
  }
}

export function parseYamlStrict(text, filePath = "<yaml>", errorCode = "invalid-project-config") {
  const parser = globalThis.Bun?.YAML?.parse;
  if (typeof parser !== "function") {
    throw new ParityRefusalError(
      "yaml-parser-unavailable",
      `cannot validate ${filePath}: Bun.YAML.parse is unavailable`,
    );
  }
  if (typeof text !== "string") {
    throw new ParityRefusalError(errorCode, `${filePath}: YAML content must be a string`);
  }
  assertSafeYamlControlChars(text, filePath, errorCode);
  if (text.trim().length === 0) return null;
  try {
    return parser(text);
  } catch (err) {
    throw new ParityRefusalError(
      errorCode,
      `${filePath}: failed to parse YAML: ${err?.message ?? String(err)}`,
    );
  }
}

export function splitPromptFrontmatter(content) {
  if (typeof content !== "string") return null;
  const rawLines = content.split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  const lines = rawLines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  if (lines.length === 0 || trimAsciiWhitespace(lines[0]) !== "---") {
    return null;
  }
  for (let i = 1; i < lines.length; i += 1) {
    const trimmed = trimAsciiWhitespace(lines[i]);
    if (trimmed === "---" || trimmed === "...") {
      return lines.slice(1, i).join("\n");
    }
  }
  return null;
}

function stripFrontmatterLineComment(line, filePath) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === '"') {
      if (ch === "\\") {
        throw new ParityRefusalError(
          "invalid-prompt-frontmatter",
          `${filePath}: double-quoted escape sequences are not allowed in prompt frontmatter`,
        );
      }
      if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || line[i - 1] === " ")) {
      return line.slice(0, i);
    }
  }
  if (quote !== null) {
    throw new ParityRefusalError(
      "invalid-prompt-frontmatter",
      `${filePath}: unclosed or multiline quoted string in prompt frontmatter`,
    );
  }
  return line;
}

function defineOwnField(obj, key, value) {
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function skipFrontmatterSpaces(str, pos) {
  let i = pos;
  while (i < str.length && str[i] === " ") i += 1;
  return i;
}

function parseFrontmatterDoubleQuoted(str, pos, filePath) {
  let i = pos + 1;
  while (i < str.length && str[i] !== '"') {
    if (str[i] === "\\") {
      throw new ParityRefusalError(
        "invalid-prompt-frontmatter",
        `${filePath}: double-quoted escape sequences are not allowed in prompt frontmatter`,
      );
    }
    i += 1;
  }
  if (i >= str.length) {
    throw new ParityRefusalError(
      "invalid-prompt-frontmatter",
      `${filePath}: unclosed double-quoted string in prompt frontmatter`,
    );
  }
  const inner = str.slice(pos + 1, i);
  if (!FRONTMATTER_DOUBLE_QUOTED_INNER_RE.test(inner)) {
    throw new ParityRefusalError(
      "invalid-prompt-frontmatter",
      `${filePath}: disallowed character in double-quoted string in prompt frontmatter`,
    );
  }
  return { value: inner, pos: i + 1 };
}

function parseFrontmatterSingleQuoted(str, pos, filePath) {
  const i = str.indexOf("'", pos + 1);
  if (i === -1) {
    throw new ParityRefusalError(
      "invalid-prompt-frontmatter",
      `${filePath}: unclosed single-quoted string in prompt frontmatter`,
    );
  }
  const inner = str.slice(pos + 1, i);
  if (!FRONTMATTER_SINGLE_QUOTED_INNER_RE.test(inner)) {
    throw new ParityRefusalError(
      "invalid-prompt-frontmatter",
      `${filePath}: disallowed character in single-quoted string in prompt frontmatter`,
    );
  }
  return { value: inner, pos: i + 1 };
}

function validateFrontmatterPlainKey(rawKey, filePath) {
  if (
    !FRONTMATTER_PLAIN_KEY_RE.test(rawKey) ||
    FRONTMATTER_RESERVED_KEYWORDS.has(rawKey.toLowerCase())
  ) {
    throw new ParityRefusalError(
      "invalid-prompt-frontmatter",
      `${filePath}: disallowed frontmatter key "${rawKey}"`,
    );
  }
  return rawKey;
}

function parseFrontmatterPlainScalar(raw, filePath) {
  if (raw.length === 0) {
    throw new ParityRefusalError(
      "invalid-prompt-frontmatter",
      `${filePath}: empty scalar in prompt frontmatter`,
    );
  }
  if (FRONTMATTER_INT_RE.test(raw)) {
    const num = Number(raw);
    if (!Number.isSafeInteger(num)) {
      throw new ParityRefusalError(
        "invalid-prompt-frontmatter",
        `${filePath}: integer "${raw}" out of safe range in prompt frontmatter`,
      );
    }
    return num;
  }
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw === "null") return null;
  if (
    !FRONTMATTER_PLAIN_STRING_RE.test(raw) ||
    FRONTMATTER_RESERVED_KEYWORDS.has(raw.toLowerCase()) ||
    FRONTMATTER_AMBIGUOUS_NUM_RE.test(raw)
  ) {
    throw new ParityRefusalError(
      "invalid-prompt-frontmatter",
      `${filePath}: disallowed plain scalar "${raw}" in prompt frontmatter`,
    );
  }
  return raw;
}

function parseFrontmatterFlowValue(str, startPos, depth, filePath) {
  if (depth > FRONTMATTER_MAX_DEPTH) {
    throw new ParityRefusalError(
      "invalid-prompt-frontmatter",
      `${filePath}: prompt frontmatter exceeds max nesting depth (${FRONTMATTER_MAX_DEPTH})`,
    );
  }
  const pos = skipFrontmatterSpaces(str, startPos);
  if (pos >= str.length) {
    throw new ParityRefusalError(
      "invalid-prompt-frontmatter",
      `${filePath}: unexpected end of value in prompt frontmatter`,
    );
  }
  const ch = str[pos];
  if (ch === "{") return parseFrontmatterFlowMapping(str, pos, depth, filePath);
  if (ch === "[") return parseFrontmatterFlowSequence(str, pos, depth, filePath);
  if (ch === '"') return parseFrontmatterDoubleQuoted(str, pos, filePath);
  if (ch === "'") return parseFrontmatterSingleQuoted(str, pos, filePath);

  let end = pos;
  while (end < str.length && str[end] !== "," && str[end] !== "]" && str[end] !== "}") {
    end += 1;
  }
  const raw = str.slice(pos, end).replace(/ +$/g, "");
  return { value: parseFrontmatterPlainScalar(raw, filePath), pos: end };
}

function parseFrontmatterFlowSequence(str, startPos, depth, filePath) {
  if (depth + 1 > FRONTMATTER_MAX_DEPTH) {
    throw new ParityRefusalError(
      "invalid-prompt-frontmatter",
      `${filePath}: prompt frontmatter exceeds max nesting depth (${FRONTMATTER_MAX_DEPTH})`,
    );
  }
  let pos = skipFrontmatterSpaces(str, startPos + 1);
  const result = [];
  if (pos < str.length && str[pos] === "]") {
    return { value: result, pos: pos + 1 };
  }
  while (pos < str.length) {
    const item = parseFrontmatterFlowValue(str, pos, depth + 1, filePath);
    result.push(item.value);
    pos = skipFrontmatterSpaces(str, item.pos);
    if (pos >= str.length) {
      throw new ParityRefusalError(
        "invalid-prompt-frontmatter",
        `${filePath}: unclosed flow sequence in prompt frontmatter`,
      );
    }
    if (str[pos] === "]") {
      return { value: result, pos: pos + 1 };
    }
    if (str[pos] === ",") {
      pos = skipFrontmatterSpaces(str, pos + 1);
      if (pos >= str.length || str[pos] === "]" || str[pos] === ",") {
        throw new ParityRefusalError(
          "invalid-prompt-frontmatter",
          `${filePath}: trailing comma or empty element in prompt frontmatter flow sequence`,
        );
      }
      continue;
    }
    throw new ParityRefusalError(
      "invalid-prompt-frontmatter",
      `${filePath}: unexpected token "${str[pos]}" in prompt frontmatter flow sequence`,
    );
  }
  throw new ParityRefusalError(
    "invalid-prompt-frontmatter",
    `${filePath}: unclosed flow sequence in prompt frontmatter`,
  );
}

function parseFrontmatterFlowMapping(str, startPos, depth, filePath) {
  if (depth + 1 > FRONTMATTER_MAX_DEPTH) {
    throw new ParityRefusalError(
      "invalid-prompt-frontmatter",
      `${filePath}: prompt frontmatter exceeds max nesting depth (${FRONTMATTER_MAX_DEPTH})`,
    );
  }
  let pos = skipFrontmatterSpaces(str, startPos + 1);
  const obj = {};
  const seenKeys = new Set();
  if (pos < str.length && str[pos] === "}") {
    return { value: obj, pos: pos + 1 };
  }
  while (pos < str.length) {
    let key;
    let quoted = false;
    if (str[pos] === '"') {
      const q = parseFrontmatterDoubleQuoted(str, pos, filePath);
      key = q.value;
      pos = q.pos;
      quoted = true;
    } else if (str[pos] === "'") {
      const q = parseFrontmatterSingleQuoted(str, pos, filePath);
      key = q.value;
      pos = q.pos;
      quoted = true;
    } else {
      let end = pos;
      while (
        end < str.length &&
        str[end] !== ":" &&
        str[end] !== " " &&
        str[end] !== "," &&
        str[end] !== "}"
      ) {
        end += 1;
      }
      key = validateFrontmatterPlainKey(str.slice(pos, end), filePath);
      pos = end;
    }
    pos = skipFrontmatterSpaces(str, pos);
    if (pos >= str.length || str[pos] !== ":") {
      throw new ParityRefusalError(
        "invalid-prompt-frontmatter",
        `${filePath}: expected ":" after key "${key}" in prompt frontmatter flow mapping`,
      );
    }
    pos += 1;
    if (!quoted) {
      if (pos >= str.length || str[pos] !== " ") {
        throw new ParityRefusalError(
          "invalid-prompt-frontmatter",
          `${filePath}: unquoted key "${key}" requires space after ":" in prompt frontmatter flow mapping`,
        );
      }
    }
    if (seenKeys.has(key)) {
      throw new ParityRefusalError(
        "invalid-prompt-frontmatter",
        `${filePath}: duplicate key "${key}" in prompt frontmatter`,
      );
    }
    seenKeys.add(key);

    const val = parseFrontmatterFlowValue(str, pos, depth + 1, filePath);
    defineOwnField(obj, key, val.value);
    pos = skipFrontmatterSpaces(str, val.pos);
    if (pos >= str.length) {
      throw new ParityRefusalError(
        "invalid-prompt-frontmatter",
        `${filePath}: unclosed flow mapping in prompt frontmatter`,
      );
    }
    if (str[pos] === "}") {
      return { value: obj, pos: pos + 1 };
    }
    if (str[pos] === ",") {
      pos = skipFrontmatterSpaces(str, pos + 1);
      if (pos >= str.length || str[pos] === "}" || str[pos] === ",") {
        throw new ParityRefusalError(
          "invalid-prompt-frontmatter",
          `${filePath}: trailing comma or empty entry in prompt frontmatter flow mapping`,
        );
      }
      continue;
    }
    throw new ParityRefusalError(
      "invalid-prompt-frontmatter",
      `${filePath}: unexpected token "${str[pos]}" in prompt frontmatter flow mapping`,
    );
  }
  throw new ParityRefusalError(
    "invalid-prompt-frontmatter",
    `${filePath}: unclosed flow mapping in prompt frontmatter`,
  );
}

function parseFrontmatterBlockKeyLine(text, filePath) {
  let key;
  let colonIdx;
  if (text[0] === '"') {
    const q = parseFrontmatterDoubleQuoted(text, 0, filePath);
    key = q.value;
    colonIdx = q.pos;
  } else if (text[0] === "'") {
    const q = parseFrontmatterSingleQuoted(text, 0, filePath);
    key = q.value;
    colonIdx = q.pos;
  } else {
    colonIdx = text.indexOf(":");
    if (colonIdx <= 0) {
      throw new ParityRefusalError(
        "invalid-prompt-frontmatter",
        `${filePath}: expected mapping key in prompt frontmatter`,
      );
    }
    key = validateFrontmatterPlainKey(text.slice(0, colonIdx), filePath);
  }

  if (colonIdx >= text.length || text[colonIdx] !== ":") {
    throw new ParityRefusalError(
      "invalid-prompt-frontmatter",
      `${filePath}: expected ":" immediately after key "${key}" in prompt frontmatter`,
    );
  }
  const afterColon = colonIdx + 1;
  if (afterColon === text.length) {
    return { key, rest: "" };
  }
  if (text[afterColon] !== " ") {
    throw new ParityRefusalError(
      "invalid-prompt-frontmatter",
      `${filePath}: key "${key}" requires space or newline after ":" in prompt frontmatter`,
    );
  }
  return { key, rest: text.slice(afterColon + 1).trimStart() };
}

function parseFrontmatterBlockSequence(lines, startIdx, seqIndent, depth, filePath) {
  if (depth > FRONTMATTER_MAX_DEPTH) {
    throw new ParityRefusalError(
      "invalid-prompt-frontmatter",
      `${filePath}: prompt frontmatter exceeds max nesting depth (${FRONTMATTER_MAX_DEPTH})`,
    );
  }
  const arr = [];
  let idx = startIdx;
  while (idx < lines.length) {
    const line = lines[idx];
    if (line.indent < seqIndent) break;
    if (line.indent > seqIndent) {
      throw new ParityRefusalError(
        "invalid-prompt-frontmatter",
        `${filePath}: unexpected indentation in prompt frontmatter sequence`,
      );
    }
    if (line.text !== "-" && !line.text.startsWith("- ")) {
      break;
    }
    const itemRest = line.text === "-" ? "" : line.text.slice(2).trimStart();
    idx += 1;
    if (itemRest.length > 0) {
      const parsedVal = parseFrontmatterFlowValue(itemRest, 0, depth + 1, filePath);
      if (skipFrontmatterSpaces(itemRest, parsedVal.pos) !== itemRest.length) {
        throw new ParityRefusalError(
          "invalid-prompt-frontmatter",
          `${filePath}: unexpected trailing tokens in prompt frontmatter sequence item`,
        );
      }
      if (idx < lines.length && lines[idx].indent > seqIndent) {
        throw new ParityRefusalError(
          "invalid-prompt-frontmatter",
          `${filePath}: multiline sequence item is not allowed in prompt frontmatter`,
        );
      }
      arr.push(parsedVal.value);
    } else if (idx < lines.length && lines[idx].indent > seqIndent) {
      const childIndent = lines[idx].indent;
      const nested =
        lines[idx].text === "-" || lines[idx].text.startsWith("- ")
          ? parseFrontmatterBlockSequence(lines, idx, childIndent, depth + 1, filePath)
          : parseFrontmatterBlockMapping(lines, idx, childIndent, depth + 1, filePath);
      arr.push(nested.value);
      idx = nested.nextIdx;
    } else {
      arr.push(null);
    }
  }
  if (arr.length === 0) {
    throw new ParityRefusalError(
      "invalid-prompt-frontmatter",
      `${filePath}: empty block sequence in prompt frontmatter`,
    );
  }
  return { value: arr, nextIdx: idx };
}

function parseFrontmatterBlockMapping(lines, startIdx, baseIndent, depth, filePath) {
  if (depth > FRONTMATTER_MAX_DEPTH) {
    throw new ParityRefusalError(
      "invalid-prompt-frontmatter",
      `${filePath}: prompt frontmatter exceeds max nesting depth (${FRONTMATTER_MAX_DEPTH})`,
    );
  }
  const obj = {};
  const seenKeys = new Set();
  let idx = startIdx;
  while (idx < lines.length) {
    const line = lines[idx];
    if (line.indent < baseIndent) break;
    if (line.indent > baseIndent) {
      throw new ParityRefusalError(
        "invalid-prompt-frontmatter",
        `${filePath}: unexpected indentation in prompt frontmatter`,
      );
    }
    const { key, rest } = parseFrontmatterBlockKeyLine(line.text, filePath);
    if (seenKeys.has(key)) {
      throw new ParityRefusalError(
        "invalid-prompt-frontmatter",
        `${filePath}: duplicate key "${key}" in prompt frontmatter`,
      );
    }
    seenKeys.add(key);
    idx += 1;

    if (rest.length > 0) {
      const parsedVal = parseFrontmatterFlowValue(rest, 0, depth + 1, filePath);
      if (skipFrontmatterSpaces(rest, parsedVal.pos) !== rest.length) {
        throw new ParityRefusalError(
          "invalid-prompt-frontmatter",
          `${filePath}: unexpected trailing tokens in prompt frontmatter value`,
        );
      }
      if (idx < lines.length && lines[idx].indent > baseIndent) {
        throw new ParityRefusalError(
          "invalid-prompt-frontmatter",
          `${filePath}: multiline plain scalar is not allowed in prompt frontmatter`,
        );
      }
      defineOwnField(obj, key, parsedVal.value);
    } else if (idx < lines.length && lines[idx].indent > baseIndent) {
      const childIndent = lines[idx].indent;
      const nested =
        lines[idx].text === "-" || lines[idx].text.startsWith("- ")
          ? parseFrontmatterBlockSequence(lines, idx, childIndent, depth + 1, filePath)
          : parseFrontmatterBlockMapping(lines, idx, childIndent, depth + 1, filePath);
      defineOwnField(obj, key, nested.value);
      idx = nested.nextIdx;
    } else if (
      idx < lines.length &&
      lines[idx].indent === baseIndent &&
      (lines[idx].text === "-" || lines[idx].text.startsWith("- "))
    ) {
      const nested = parseFrontmatterBlockSequence(lines, idx, baseIndent, depth + 1, filePath);
      defineOwnField(obj, key, nested.value);
      idx = nested.nextIdx;
    } else {
      defineOwnField(obj, key, null);
    }
  }
  if (seenKeys.size === 0) {
    throw new ParityRefusalError(
      "invalid-prompt-frontmatter",
      `${filePath}: expected block mapping in prompt frontmatter`,
    );
  }
  return { value: obj, nextIdx: idx };
}

export function parsePromptFrontmatterStrict(yamlText, filePath = "<prompt-file>") {
  if (typeof yamlText !== "string") {
    throw new ParityRefusalError(
      "invalid-prompt-frontmatter",
      `${filePath}: prompt frontmatter must be a string`,
    );
  }
  for (let i = 0; i < yamlText.length; i += 1) {
    const code = yamlText.charCodeAt(i);
    if (code === 0x09) {
      throw new ParityRefusalError(
        "invalid-prompt-frontmatter",
        `${filePath}: tab characters are not allowed in prompt frontmatter`,
      );
    }
    if (code !== 0x0a && (code < 0x20 || code > 0x7e)) {
      throw new ParityRefusalError(
        "invalid-prompt-frontmatter",
        `${filePath}: frontmatter contains disallowed character U+${code.toString(16).toUpperCase().padStart(4, "0")}`,
      );
    }
  }

  const lines = [];
  for (const rawLine of yamlText.split("\n")) {
    const stripped = stripFrontmatterLineComment(rawLine, filePath);
    const trimmedRight = stripped.replace(/ +$/g, "");
    if (trimmedRight.length === 0) continue;
    let indent = 0;
    while (indent < trimmedRight.length && trimmedRight[indent] === " ") {
      indent += 1;
    }
    const text = trimmedRight.slice(indent);
    if (
      text.startsWith("%") ||
      text === "---" ||
      text.startsWith("--- ") ||
      text === "..." ||
      text.startsWith("... ")
    ) {
      throw new ParityRefusalError(
        "invalid-prompt-frontmatter",
        `${filePath}: YAML directives and embedded document markers are not allowed in prompt frontmatter`,
      );
    }
    lines.push({ indent, text });
  }

  if (lines.length === 0) return {};
  if (lines[0].indent !== 0) {
    throw new ParityRefusalError(
      "invalid-prompt-frontmatter",
      `${filePath}: top-level prompt frontmatter must start at column 0`,
    );
  }
  if (lines[0].text.startsWith("{")) {
    const joined = lines.map((l) => l.text).join(" ");
    const parsed = parseFrontmatterFlowMapping(joined, 0, 0, filePath);
    if (skipFrontmatterSpaces(joined, parsed.pos) !== joined.length) {
      throw new ParityRefusalError(
        "invalid-prompt-frontmatter",
        `${filePath}: unexpected trailing tokens after prompt frontmatter flow mapping`,
      );
    }
    return parsed.value;
  }

  const parsed = parseFrontmatterBlockMapping(lines, 0, 0, 0, filePath);
  if (parsed.nextIdx !== lines.length) {
    throw new ParityRefusalError(
      "invalid-prompt-frontmatter",
      `${filePath}: unexpected trailing content in prompt frontmatter`,
    );
  }
  return parsed.value;
}

function deepEqualYaml(a, b) {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualYaml(a[i], b[i])) return false;
    }
    return true;
  }
  const protoA = Object.getPrototypeOf(a);
  const protoB = Object.getPrototypeOf(b);
  if (
    (protoA !== Object.prototype && protoA !== null) ||
    (protoB !== Object.prototype && protoB !== null)
  ) {
    return false;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!Object.hasOwn(b, k)) return false;
    if (!deepEqualYaml(a[k], b[k])) return false;
  }
  return true;
}

export function validatePromptFrontmatter(
  content,
  { allowedAgents = ALLOWED_STUB_AGENTS, filePath = "<prompt-file>" } = {},
) {
  assertSafePromptText(content, filePath);
  const yamlText = splitPromptFrontmatter(content);
  if (yamlText === null) return { foreachAgents: [] };

  const strictParsed = parsePromptFrontmatterStrict(yamlText, filePath);
  const rawBunParsed = parseYamlStrict(yamlText, filePath, "invalid-prompt-frontmatter");
  const bunParsed = rawBunParsed === null || rawBunParsed === undefined ? {} : rawBunParsed;
  if (!deepEqualYaml(strictParsed, bunParsed)) {
    throw new ParityRefusalError(
      "invalid-prompt-frontmatter",
      `${filePath}: frontmatter failed parser agreement check`,
    );
  }
  const parsed = strictParsed;
  if (!isPlainObject(parsed)) {
    throw new ParityRefusalError(
      "invalid-prompt-frontmatter",
      `${filePath}: prompt frontmatter must be a YAML mapping`,
    );
  }
  for (const k of Object.keys(parsed)) {
    if (k !== "foreach" && k.trim() === "foreach") {
      throw new ParityRefusalError(
        "invalid-prompt-frontmatter",
        `${filePath}: padded frontmatter key "${k}" is not allowed`,
      );
    }
  }

  const foreachAgents = [];
  if (parsed.foreach !== undefined && parsed.foreach !== null) {
    if (!isPlainObject(parsed.foreach) || Object.keys(parsed.foreach).length === 0) {
      throw new ParityRefusalError(
        "invalid-prompt-frontmatter",
        `${filePath}: prompt frontmatter foreach must be a non-empty mapping`,
      );
    }
    const allowedSet = new Set(allowedAgents);
    for (const [rawKey, rawValues] of Object.entries(parsed.foreach)) {
      const key = rawKey.trim();
      if (!Array.isArray(rawValues) || rawValues.length === 0) {
        throw new ParityRefusalError(
          "invalid-prompt-frontmatter",
          `${filePath}: prompt frontmatter foreach.${rawKey} must be a non-empty list`,
        );
      }
      for (const rawVal of rawValues) {
        if (typeof rawVal !== "string" || rawVal.length === 0) {
          throw new ParityRefusalError(
            key === "agent" ? "disallowed-agent" : "invalid-prompt-frontmatter",
            `${filePath}: prompt frontmatter foreach.${rawKey} values must be non-empty strings`,
          );
        }
        if (key === "agent") {
          if (!allowedSet.has(rawVal)) {
            throw new ParityRefusalError(
              "disallowed-agent",
              `${filePath}: prompt frontmatter foreach.agent "${rawVal}" is not in allowed stub agents`,
            );
          }
          foreachAgents.push(rawVal);
        }
        if (!isSafeName(rawKey) || !isSafeName(rawVal)) {
          throw new ParityRefusalError(
            "invalid-name",
            `${filePath}: prompt frontmatter foreach "${rawKey}": "${rawVal}" must start with a letter or digit`,
          );
        }
      }
    }
  }

  return { foreachAgents };
}

export function isSafeName(value) {
  if (typeof value !== "string" || value.length === 0) return false;
  if (!SAFE_NAME_RE.test(value)) return false;
  if (value.includes("..") || value.includes("@{") || value.includes("//")) return false;
  if (value.endsWith(".") || value.endsWith("/") || value.endsWith(".lock")) return false;
  return true;
}

export function validateSafeName(value, label = "name") {
  if (!isSafeName(value)) {
    throw new ParityRefusalError(
      "invalid-name",
      `${label} "${value ?? ""}" must start with a letter or digit and contain only safe name characters`,
    );
  }
}

export function validateWrittenRelPath(relPath) {
  if (typeof relPath !== "string" || relPath.length === 0) {
    throw new ParityRefusalError("disallowed-write-path", "write path must be a non-empty string");
  }
  if (relPath.includes("\0") || relPath.includes("\\")) {
    throw new ParityRefusalError(
      "disallowed-write-path",
      `write path "${relPath}" contains forbidden characters`,
    );
  }
  if (
    isAbsolute(relPath) ||
    relPath.startsWith("/") ||
    relPath.startsWith("~") ||
    /^[A-Za-z]:/.test(relPath)
  ) {
    throw new ParityRefusalError(
      "disallowed-write-path",
      `write path "${relPath}" must be relative to the temp repository`,
    );
  }

  const segments = relPath.split("/");
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (!seg || seg === "." || seg === "..") {
      throw new ParityRefusalError(
        "disallowed-write-path",
        `write path "${relPath}" contains disallowed segment "${seg}"`,
      );
    }
    if (seg.startsWith(".")) {
      const isFinalProjectConfig = i === segments.length - 1 && PROJECT_CONFIG_NAMES.has(seg);
      if (!isFinalProjectConfig) {
        throw new ParityRefusalError(
          "disallowed-write-path",
          `write path "${relPath}" may not contain dot-prefixed segment "${seg}"`,
        );
      }
    }
  }
}

function validateMarkerRelPath(relPath) {
  if (typeof relPath !== "string" || relPath.length === 0) {
    return "marker path must be a non-empty relative path";
  }
  if (
    relPath.includes("\0") ||
    relPath.includes("\\") ||
    isAbsolute(relPath) ||
    relPath.startsWith("/") ||
    relPath.startsWith("~") ||
    /^[A-Za-z]:/.test(relPath)
  ) {
    return `unsafe marker path "${relPath}"`;
  }
  for (const seg of relPath.split("/")) {
    if (!seg || seg === "." || seg === ".." || seg.startsWith(".")) {
      return `unsafe marker path segment "${seg}" in "${relPath}"`;
    }
  }
  return null;
}

export function validateTestProgramArgs(args, { forShellString = false } = {}) {
  if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) {
    return { ok: false, reason: "test program arguments must be strings" };
  }

  const checkShellSafe = (tok) => {
    if (forShellString && (SHELL_METACHAR_RE.test(tok) || /\s/.test(tok))) {
      return `shell metacharacter or whitespace in test program argument "${tok}"`;
    }
    return null;
  };

  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    const shellErr = checkShellSafe(tok);
    if (shellErr) return { ok: false, reason: shellErr };

    let flag = tok;
    let val;
    const eqIdx = tok.indexOf("=");
    if (eqIdx !== -1 && tok.startsWith("--")) {
      flag = tok.slice(0, eqIdx);
      val = tok.slice(eqIdx + 1);
    } else if (tok.startsWith("--")) {
      val = args[i + 1];
      if (val === undefined) {
        return { ok: false, reason: `test program flag "${flag}" requires a value` };
      }
      i += 1;
    } else {
      return { ok: false, reason: `unexpected test program argument "${tok}"` };
    }

    const valShellErr = checkShellSafe(val);
    if (valShellErr) return { ok: false, reason: valShellErr };

    switch (flag) {
      case "--mode":
        if (!STUB_MODES.has(val)) {
          return { ok: false, reason: `unsupported test program mode "${val}"` };
        }
        break;
      case "--agent":
        if (!SAFE_AGENT_TOKEN_RE.test(val)) {
          return { ok: false, reason: `invalid test program --agent "${val}"` };
        }
        break;
      case "--print":
      case "--text":
        break;
      case "--exit":
        if (!/^-?\d+$/.test(val)) {
          return { ok: false, reason: `invalid integer for --exit: "${val}"` };
        }
        break;
      case "--marker": {
        const markerErr = validateMarkerRelPath(val);
        if (markerErr) return { ok: false, reason: markerErr };
        break;
      }
      case "--name":
        if (!isSafeName(val)) {
          return { ok: false, reason: `invalid --name "${val}"` };
        }
        break;
      default:
        return { ok: false, reason: `disallowed test program flag "${flag}"` };
    }
  }

  return { ok: true };
}

const NAME_VALUE_LONG_OPTIONS = Object.freeze({
  add: new Set(["--base", "--name", "--target-name", "--parent-session", "--layout"]),
  open: new Set(["--target-name", "--parent-session", "--layout"]),
  merge: new Set(["--into"]),
});

const HANDLE_POSITIONAL_COMMANDS = new Set([
  "add",
  "remove",
  "rm",
  "rename",
  "merge",
  "rebase",
  "open",
  "close",
  "resurrect",
  "list",
  "ls",
  "path",
  "sync-files",
  "status",
  "capture",
  "wait",
  "run",
  "reap-agents",
  "shell",
  "init",
]);

function parseCommandOptions(cmd, rest, spec, { allowedSet, programHooks = {} }) {
  const positionals = [];
  const configPaths = [];
  const pathOptions = [];
  const promptFiles = [];
  const layoutNames = [];
  const seenLong = new Set();
  const seenShort = new Set();
  let sepIdx = -1;
  const nameLongSet = NAME_VALUE_LONG_OPTIONS[cmd] ?? null;

  for (let i = 0; i < rest.length; i += 1) {
    const tok = rest[i];
    if (tok === "--") {
      sepIdx = i;
      break;
    }

    if (tok.startsWith("--")) {
      const eqIdx = tok.indexOf("=");
      const flag = eqIdx === -1 ? tok : tok.slice(0, eqIdx);
      const inlineVal = eqIdx === -1 ? null : tok.slice(eqIdx + 1);

      if ((cmd === "add" || cmd === "open") && flag === "--sandbox") {
        return {
          kind: "refuse",
          code: "sandbox-refused",
          reason: `${cmd} --sandbox is unconditionally refused in parity runs`,
        };
      }
      if (cmd === "add" && flag === "--auto-name") {
        if (programHooks.autoName !== true) {
          return {
            kind: "refuse",
            code: "program-option-refused",
            reason: "add --auto-name is refused unless auto_name points at the test program",
          };
        }
        if (inlineVal !== null) {
          return { kind: "refuse", code: "disallowed-option", reason: `flag "${flag}" takes no value` };
        }
        seenLong.add(flag);
        continue;
      }
      if ((cmd === "add" || cmd === "open") && flag === "--prompt-editor") {
        if (programHooks.promptEditor !== true) {
          return {
            kind: "refuse",
            code: "program-option-refused",
            reason: `${cmd} --prompt-editor is refused unless the editor points at the test program`,
          };
        }
        if (inlineVal !== null) {
          return { kind: "refuse", code: "disallowed-option", reason: `flag "${flag}" takes no value` };
        }
        seenLong.add(flag);
        continue;
      }
      if ((cmd === "add" || cmd === "open") && flag === "--no-pane-cmds") {
        return {
          kind: "refuse",
          code: "disallowed-option",
          reason: `${cmd} --no-pane-cmds is refused because it leaves a bare shell in panes`,
        };
      }
      if (cmd === "add" && flag === "--patch") {
        return {
          kind: "refuse",
          code: "disallowed-option",
          reason: "add --patch is refused because it opens an interactive git editor",
        };
      }

      if (spec.boolLong.has(flag)) {
        if (inlineVal !== null) {
          return {
            kind: "refuse",
            code: "disallowed-option",
            reason: `boolean option "${flag}" does not accept a value`,
          };
        }
        seenLong.add(flag);
        continue;
      }

      if (spec.optValueLong.has(flag)) {
        if (inlineVal !== null && inlineVal.length === 0) {
          return {
            kind: "refuse",
            code: "missing-option-value",
            reason: `option "${flag}=" requires a non-empty value`,
          };
        }
        if (inlineVal !== null && flag === "--remote" && inlineVal !== "{host}" && !isSafeName(inlineVal)) {
          return {
            kind: "refuse",
            code: "invalid-name",
            reason: `option "${flag}" value "${inlineVal}" must start with a letter or digit`,
          };
        }
        if (inlineVal !== null && flag === "--fork" && !isSafeName(inlineVal)) {
          return {
            kind: "refuse",
            code: "invalid-name",
            reason: `option "${flag}" value "${inlineVal}" must start with a letter or digit`,
          };
        }
        seenLong.add(flag);
        continue;
      }

      if (spec.valueLong.has(flag)) {
        let val = inlineVal;
        if (val === null) {
          val = rest[i + 1];
          if (val === undefined || val === "--") {
            return {
              kind: "refuse",
              code: "missing-option-value",
              reason: `option "${flag}" requires a value`,
            };
          }
          i += 1;
        }
        if (val.length === 0) {
          return {
            kind: "refuse",
            code: "missing-option-value",
            reason: `option "${flag}" requires a non-empty value`,
          };
        }
        if (flag === "--agent" && !allowedSet.has(val)) {
          return {
            kind: "refuse",
            code: "disallowed-agent",
            reason: `agent "${val}" is not in allowed stub agents`,
          };
        }
        if (cmd === "add" && flag === "--forge" && val !== "github") {
          return {
            kind: "refuse",
            code: "disallowed-program-option",
            reason: `add --forge "${val}" is refused (only "github" is allowed; other forges start external CLIs)`,
          };
        }
        if (cmd === "add" && flag === "--pr") {
          const isNumericPr = /^\d+$/.test(val);
          const isGitHubPrUrl =
            /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pull\/\d+\/?$/.test(val);
          if (!isNumericPr && !isGitHubPrUrl) {
            return {
              kind: "refuse",
              code: "disallowed-program-option",
              reason: `add --pr "${val}" is refused (only numeric PR numbers or github.com PR URLs are allowed)`,
            };
          }
        }
        if (cmd === "add" && flag === "--foreach") {
          const pairs = val
            .split(";")
            .map((segment) => segment.trim())
            .filter(Boolean);
          if (pairs.length === 0) {
            return {
              kind: "refuse",
              code: "invalid-name",
              reason: `option "${flag}" requires at least one key:val1,val2 entry`,
            };
          }
          for (const pair of pairs) {
            const colonIdx = pair.indexOf(":");
            if (colonIdx <= 0) {
              return {
                kind: "refuse",
                code: "invalid-name",
                reason: `option "${flag}" entry "${pair}" must have the form key:val1,val2`,
              };
            }
            const k = pair.slice(0, colonIdx).trim();
            const items = pair
              .slice(colonIdx + 1)
              .split(",")
              .map((item) => item.trim());
            if (k === "agent") {
              for (const item of items) {
                if (item.length > 0 && !allowedSet.has(item)) {
                  return {
                    kind: "refuse",
                    code: "disallowed-agent",
                    reason: `foreach agent "${item}" is not in allowed stub agents`,
                  };
                }
              }
            }
            if (items.length === 0 || items.some((item) => item.length === 0)) {
              return {
                kind: "refuse",
                code: "invalid-name",
                reason: `option "${flag}" entry "${pair}" must not contain empty values`,
              };
            }
            if (!isSafeName(k) || !items.every((item) => isSafeName(item))) {
              return {
                kind: "refuse",
                code: "invalid-name",
                reason: `option "${flag}" names and values in "${pair}" must start with a letter or digit`,
              };
            }
          }
        }
        if (cmd === "add" && flag === "--branch-template") {
          if (!/^(?:\{prefix\}|\{\{|[A-Za-z0-9])/.test(val)) {
            return {
              kind: "refuse",
              code: "invalid-name",
              reason: `option "${flag}" value "${val}" must start with a letter, digit, or template placeholder`,
            };
          }
        }
        if (nameLongSet && nameLongSet.has(flag) && !isSafeName(val)) {
          return {
            kind: "refuse",
            code: "invalid-name",
            reason: `option "${flag}" value "${val}" must start with a letter or digit`,
          };
        }
        if (flag === "--config") {
          if (val.startsWith("~") || val.includes("\0")) {
            return {
              kind: "refuse",
              code: "unsafe-option-path",
              reason: `option "${flag}" path "${val}" leaves the run's directories`,
            };
          }
          configPaths.push(val);
          pathOptions.push({ flag, value: val, scope: "repo" });
        }
        if ((cmd === "add" || cmd === "open") && flag === "--prompt") {
          try {
            validatePromptFrontmatter(val, { allowedAgents: allowedSet, filePath: "--prompt" });
          } catch (err) {
            if (err instanceof ParityRefusalError) {
              return { kind: "refuse", code: err.code, reason: err.message };
            }
            throw err;
          }
        }
        if ((cmd === "add" || cmd === "open") && flag === "--prompt-file") {
          if (val.startsWith("~") || val.includes("\0")) {
            return {
              kind: "refuse",
              code: "unsafe-option-path",
              reason: `option "${flag}" path "${val}" leaves the run's directories`,
            };
          }
          promptFiles.push(val);
          pathOptions.push({ flag, value: val, scope: "run", kind: "prompt-file" });
        }
        if (cmd === "send" && flag === "--file") {
          if (val.startsWith("~") || val.includes("\0")) {
            return {
              kind: "refuse",
              code: "unsafe-option-path",
              reason: `option "${flag}" path "${val}" leaves the run's directories`,
            };
          }
          pathOptions.push({ flag, value: val, scope: "run" });
        }
        if (flag === "--layout") layoutNames.push(val);
        seenLong.add(flag);
        continue;
      }

      return {
        kind: "refuse",
        code: "disallowed-option",
        reason: `option "${flag}" is not on the allow-list for "${cmd}"`,
      };
    }

    if (tok.startsWith("-") && tok.length >= 2) {
      for (let j = 1; j < tok.length; j += 1) {
        const ch = tok[j];

        if ((cmd === "add" || cmd === "open") && ch === "S") {
          return {
            kind: "refuse",
            code: "sandbox-refused",
            reason: `${cmd} -S is unconditionally refused in parity runs`,
          };
        }
        if (cmd === "add" && ch === "A") {
          if (programHooks.autoName !== true) {
            return {
              kind: "refuse",
              code: "program-option-refused",
              reason: "add -A is refused unless auto_name points at the test program",
            };
          }
          seenShort.add(ch);
          continue;
        }
        if ((cmd === "add" || cmd === "open") && ch === "e") {
          if (programHooks.promptEditor !== true) {
            return {
              kind: "refuse",
              code: "program-option-refused",
              reason: `${cmd} -e is refused unless the editor points at the test program`,
            };
          }
          seenShort.add(ch);
          continue;
        }
        if ((cmd === "add" || cmd === "open") && ch === "C") {
          return {
            kind: "refuse",
            code: "disallowed-option",
            reason: `${cmd} -C is refused because it leaves a bare shell in panes`,
          };
        }

        if (spec.boolShort.has(ch)) {
          seenShort.add(ch);
          continue;
        }

        if (spec.valueShort.has(ch)) {
          let val;
          if (j + 1 < tok.length) {
            const raw = tok.slice(j + 1);
            val = raw.startsWith("=") ? raw.slice(1) : raw;
          } else {
            val = rest[i + 1];
            if (val === undefined || val === "--") {
              return {
                kind: "refuse",
                code: "missing-option-value",
                reason: `option "-${ch}" requires a value`,
              };
            }
            i += 1;
          }
          if (!val) {
            return {
              kind: "refuse",
              code: "missing-option-value",
              reason: `option "-${ch}" requires a non-empty value`,
            };
          }
          if ((cmd === "add" || cmd === "open") && ch === "a" && !allowedSet.has(val)) {
            return {
              kind: "refuse",
              code: "disallowed-agent",
              reason: `agent "${val}" is not in allowed stub agents`,
            };
          }
          if ((cmd === "add" || cmd === "open") && ch === "l") {
            if (!isSafeName(val)) {
              return {
                kind: "refuse",
                code: "invalid-name",
                reason: `option "-l" value "${val}" must start with a letter or digit`,
              };
            }
            layoutNames.push(val);
          }
          if ((cmd === "add" || cmd === "open") && ch === "p") {
            try {
              validatePromptFrontmatter(val, { allowedAgents: allowedSet, filePath: "-p" });
            } catch (err) {
              if (err instanceof ParityRefusalError) {
                return { kind: "refuse", code: err.code, reason: err.message };
              }
              throw err;
            }
          }
          if ((cmd === "add" || cmd === "open") && ch === "P") {
            if (val.startsWith("~") || val.includes("\0")) {
              return {
                kind: "refuse",
                code: "unsafe-option-path",
                reason: `option "-P" path "${val}" leaves the run's directories`,
              };
            }
            promptFiles.push(val);
            pathOptions.push({ flag: "-P", value: val, scope: "run", kind: "prompt-file" });
          }
          if (cmd === "send" && ch === "f") {
            if (val.startsWith("~") || val.includes("\0")) {
              return {
                kind: "refuse",
                code: "unsafe-option-path",
                reason: `option "-f" path "${val}" leaves the run's directories`,
              };
            }
            pathOptions.push({ flag: "-f", value: val, scope: "run" });
          }
          seenShort.add(ch);
          break;
        }

        return {
          kind: "refuse",
          code: "disallowed-option",
          reason: `option "-${ch}" is not on the allow-list for "${cmd}"`,
        };
      }
      continue;
    }

    positionals.push(tok);
  }

  return {
    kind: "ok",
    positionals,
    configPaths,
    pathOptions,
    promptFiles,
    layoutNames,
    seenLong,
    seenShort,
    sepIdx,
    afterSep: sepIdx === -1 ? [] : rest.slice(sepIdx + 1),
  };
}

function validateRunCommandAfterSep(afterSep, { nodePath, stubPath } = {}) {
  if (!Array.isArray(afterSep) || afterSep.length === 0) {
    return {
      kind: "refuse",
      code: "disallowed-run-command",
      reason: "run requires -- followed by the parity test program ({stub})",
    };
  }

  let stubArgs = null;
  if (nodePath && stubPath) {
    if (afterSep[0] === nodePath && afterSep[1] === stubPath) {
      stubArgs = afterSep.slice(2);
    } else if (afterSep[0] === stubPath) {
      stubArgs = afterSep.slice(1);
    }
  } else if (afterSep[0] === "{stub}") {
    stubArgs = afterSep.slice(1);
  } else if (stubPath && afterSep[0] === stubPath) {
    stubArgs = afterSep.slice(1);
  }
  if (stubArgs === null) {
    return {
      kind: "refuse",
      code: "disallowed-run-command",
      reason: `run command after -- must invoke only the parity test program ({stub}), got "${afterSep[0]}"`,
    };
  }

  const argCheck = validateTestProgramArgs(stubArgs, { forShellString: false });
  if (!argCheck.ok) {
    return {
      kind: "refuse",
      code: "disallowed-run-command",
      reason: `run test program args refused: ${argCheck.reason}`,
    };
  }
  return null;
}

export function classifyInvocation(argv, opts = {}) {
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((a) => typeof a === "string")) {
    return { kind: "refuse", code: "invalid-argv", reason: "argv must be a non-empty string array" };
  }

  const cmd = argv[0];
  if (!cmd || cmd.startsWith("-")) {
    return { kind: "refuse", code: "missing-command", reason: `expected a command, got "${cmd}"` };
  }
  if (cmd.startsWith("_")) {
    return { kind: "refuse", code: "hidden-command", reason: `hidden command "${cmd}" is refused` };
  }
  if (!CARRIED_COMMANDS.has(cmd)) {
    return { kind: "refuse", code: "non-carried-command", reason: `command "${cmd}" is not carried` };
  }

  const rest = argv.slice(1);
  const allowedSet = new Set(opts.allowedAgents ?? ALLOWED_STUB_AGENTS);
  const programHooks = opts.programHooks ?? {};

  if (cmd === "config") {
    const sub = rest[0];
    if (!sub || sub.startsWith("-")) {
      return {
        kind: "refuse",
        code: "disallowed-subcommand",
        reason: `config requires an allow-listed subcommand (path, reference), got "${sub ?? ""}"`,
      };
    }
    if (sub === "edit") {
      if (programHooks.configEdit !== true) {
        return {
          kind: "refuse",
          code: "program-option-refused",
          reason: "config edit is refused unless EDITOR points at the test program",
        };
      }
    } else if (sub !== "path" && sub !== "reference") {
      return {
        kind: "refuse",
        code: "disallowed-subcommand",
        reason: `config subcommand "${sub}" is not on the allow-list`,
      };
    }
    const parsed = parseCommandOptions(`config ${sub}`, rest.slice(1), EMPTY_SPEC, {
      allowedSet,
      programHooks,
    });
    if (parsed.kind === "refuse") return parsed;
    if (parsed.positionals.length > 0 || parsed.afterSep.length > 0) {
      return {
        kind: "refuse",
        code: "disallowed-option",
        reason: `config ${sub} does not accept extra arguments`,
      };
    }
    return { kind: "both", configPaths: [], pathOptions: [], layoutNames: [] };
  }

  if (cmd === "remote") {
    if (rest.length === 0) {
      return { kind: "both", configPaths: [], pathOptions: [], layoutNames: [] };
    }
    const sub = rest[0];
    if (!Object.hasOwn(REMOTE_SUBCOMMAND_SPECS, sub)) {
      return {
        kind: "refuse",
        code: "disallowed-remote-subcommand",
        reason: `remote subcommand "remote ${sub}" is not on the allow-list`,
      };
    }
    const parsed = parseCommandOptions(`remote ${sub}`, rest.slice(1), REMOTE_SUBCOMMAND_SPECS[sub], {
      allowedSet,
      programHooks,
    });
    if (parsed.kind === "refuse") return parsed;

    for (const pos of [...parsed.positionals, ...parsed.afterSep]) {
      if (pos !== "{host}" && !isSafeName(pos)) {
        return {
          kind: "refuse",
          code: "invalid-name",
          reason: `remote ${sub} argument "${pos}" must start with a letter or digit`,
        };
      }
    }

    if (sub === "gc" && (parsed.seenLong.has("--force") || !parsed.seenLong.has("--dry-run"))) {
      return {
        kind: "lane-only",
        reason: "remote gc without --dry-run must never run through workrex",
        configPaths: [],
        pathOptions: [],
        layoutNames: [],
      };
    }
    return { kind: "both", configPaths: [], pathOptions: [], layoutNames: [] };
  }

  const spec = COMMAND_OPTION_SPECS[cmd] ?? EMPTY_SPEC;
  const parsed = parseCommandOptions(cmd, rest, spec, { allowedSet, programHooks });
  if (parsed.kind === "refuse") return parsed;

  if (cmd === "add" && (parsed.seenLong.has("--auto-name") || parsed.seenShort.has("A"))) {
    const hasPromptInput =
      parsed.seenLong.has("--prompt") ||
      parsed.seenShort.has("p") ||
      parsed.seenLong.has("--prompt-file") ||
      parsed.seenShort.has("P");
    if (!hasPromptInput && programHooks.promptEditor !== true) {
      return {
        kind: "refuse",
        code: "program-option-refused",
        reason:
          "add --auto-name without --prompt or --prompt-file opens the prompt editor and requires promptEditor to point at the test program",
      };
    }
  }

  if (cmd === "completions") {
    const allPos = [...parsed.positionals, ...parsed.afterSep];
    if (allPos.length !== 1 || !COMPLETION_SHELLS.has(allPos[0])) {
      return {
        kind: "refuse",
        code: "disallowed-completions-shell",
        reason: `completions requires a shell from ${[...COMPLETION_SHELLS].join(", ")}`,
      };
    }
  }

  if (cmd === "send") {
    const target = parsed.positionals[0] ?? parsed.afterSep[0];
    if (typeof target === "string") {
      if (target.startsWith("block:")) {
        return {
          kind: "refuse",
          code: "disallowed-block-target",
          reason: `send refuses raw block target "${target}"`,
        };
      }
      if (!isSafeName(target)) {
        return {
          kind: "refuse",
          code: "invalid-name",
          reason: `send target "${target}" must start with a letter or digit`,
        };
      }
    }
  }

  if (cmd === "capture") {
    for (const pos of [...parsed.positionals, ...parsed.afterSep]) {
      if (pos.startsWith("block:")) {
        return {
          kind: "refuse",
          code: "disallowed-block-target",
          reason: `capture refuses raw block target "${pos}"`,
        };
      }
    }
  }

  if (cmd === "run") {
    for (const pos of parsed.positionals) {
      if (pos.startsWith("block:")) {
        return {
          kind: "refuse",
          code: "disallowed-block-target",
          reason: `run refuses raw block target "${pos}"`,
        };
      }
    }
    if (parsed.sepIdx === -1) {
      return {
        kind: "refuse",
        code: "disallowed-run-command",
        reason: "run requires -- followed by the parity test program ({stub})",
      };
    }
    const runRefusal = validateRunCommandAfterSep(parsed.afterSep, opts);
    if (runRefusal) return runRefusal;
  }

  if (HANDLE_POSITIONAL_COMMANDS.has(cmd)) {
    const targetPositionals =
      cmd === "run" ? parsed.positionals : [...parsed.positionals, ...parsed.afterSep];
    for (const pos of targetPositionals) {
      if (pos !== "{host}" && !isSafeName(pos)) {
        return {
          kind: "refuse",
          code: "invalid-name",
          reason: `${cmd} argument "${pos}" must start with a letter or digit`,
        };
      }
    }
  }

  if (cmd === "reap-agents") {
    if (parsed.seenLong.has("--force") || parsed.seenShort.has("f")) {
      return {
        kind: "lane-only",
        reason: "reap-agents --force must never run through workrex",
        configPaths: [],
        pathOptions: [],
        layoutNames: [],
      };
    }
  }

  return {
    kind: "both",
    configPaths: parsed.configPaths,
    pathOptions: parsed.pathOptions,
    promptFiles: parsed.promptFiles,
    layoutNames: parsed.layoutNames,
  };
}

export function validateSetupStep(step, opts = {}) {
  if (!Array.isArray(step) || step.length === 0 || !step.every((s) => typeof s === "string")) {
    throw new ParityRefusalError(
      "invalid-setup-step",
      "each setup step must be a non-empty array of strings",
    );
  }

  const kind = step[0];

  if (kind === "{tool}") {
    const classification = classifyInvocation(step.slice(1), opts);
    if (classification.kind === "refuse") {
      throw new ParityRefusalError(
        classification.code,
        `refused setup tool invocation: ${classification.reason}`,
      );
    }
    return classification;
  }

  if (kind === "write") {
    if (step.length !== 3) {
      throw new ParityRefusalError(
        "invalid-setup-step",
        `write setup step must be ["write", relPath, content], got ${step.length} items`,
      );
    }
    validateWrittenRelPath(step[1]);
    return { kind: "write" };
  }

  if (kind === "commit") {
    if (step.length !== 2 || step[1].trim().length === 0) {
      throw new ParityRefusalError(
        "invalid-setup-step",
        'commit setup step must be ["commit", nonEmptyMessage]',
      );
    }
    return { kind: "commit" };
  }

  if (kind === "branch") {
    if (step.length !== 2 && step.length !== 3) {
      throw new ParityRefusalError(
        "invalid-setup-step",
        'branch setup step must be ["branch", name] or ["branch", name, startPoint]',
      );
    }
    validateSafeName(step[1], "branch name");
    if (step.length === 3) {
      validateSafeName(step[2], "branch startPoint");
    }
    return { kind: "branch" };
  }

  if (kind === "checkout") {
    if (step.length !== 2) {
      throw new ParityRefusalError(
        "invalid-setup-step",
        'checkout setup step must be ["checkout", name]',
      );
    }
    validateSafeName(step[1], "checkout target");
    return { kind: "checkout" };
  }

  throw new ParityRefusalError(
    "disallowed-setup-step",
    `setup step "${kind}" is not on the closed allow-list ({tool}, write, commit, branch, checkout)`,
  );
}

export function validateCase(parityCase, opts = {}) {
  if (!parityCase || typeof parityCase !== "object" || Array.isArray(parityCase)) {
    throw new ParityRefusalError("invalid-case", "parity case must be an object");
  }
  if (typeof parityCase.name !== "string" || parityCase.name.trim().length === 0) {
    throw new ParityRefusalError("invalid-case", "parity case must have a non-empty name");
  }
  if (typeof parityCase.command !== "string" || !CARRIED_COMMANDS.has(parityCase.command)) {
    throw new ParityRefusalError(
      "non-carried-command",
      `case "${parityCase.name}" has unsupported command "${parityCase.command}"`,
    );
  }
  if (!Array.isArray(parityCase.setup)) {
    throw new ParityRefusalError(
      "invalid-case",
      `case "${parityCase.name}" setup must be an array of string arrays`,
    );
  }
  if (!Array.isArray(parityCase.argv) || parityCase.argv.length === 0) {
    throw new ParityRefusalError(
      "invalid-case",
      `case "${parityCase.name}" argv must be a non-empty string array`,
    );
  }
  if (
    !Array.isArray(parityCase.compare) ||
    parityCase.compare.length === 0 ||
    !parityCase.compare.every((f) => typeof f === "string" && COMPARE_FIELD_SET.has(f))
  ) {
    throw new ParityRefusalError(
      "invalid-compare",
      `case "${parityCase.name}" compare must be a non-empty subset of ${COMPARE_FIELDS.join(", ")}`,
    );
  }
  if (
    parityCase.expectedDifference !== undefined &&
    (typeof parityCase.expectedDifference !== "string" || parityCase.expectedDifference.trim().length === 0)
  ) {
    throw new ParityRefusalError(
      "invalid-case",
      `case "${parityCase.name}" expectedDifference must be a non-empty string when set`,
    );
  }

  let mode = "both";
  let laneOnlyReason = null;
  const writtenFiles = new Map();
  const allowedAgents = opts.allowedAgents ?? ALLOWED_STUB_AGENTS;

  const checkWrittenPromptFiles = (promptFiles) => {
    for (const pf of promptFiles ?? []) {
      if (typeof pf !== "string" || pf.length === 0) continue;
      const normPf = posix.normalize(pf.replace(/\\/g, "/"));
      if (writtenFiles.has(normPf)) {
        const rawContent = writtenFiles.get(normPf);
        const expandedContent =
          typeof rawContent === "string"
            ? rawContent.replaceAll("{prefix}", "lp-00000000")
            : rawContent;
        validatePromptFrontmatter(expandedContent, {
          allowedAgents,
          filePath: pf,
        });
      }
    }
  };

  for (const step of parityCase.setup) {
    const stepClass = validateSetupStep(step, opts);
    if (stepClass.kind === "write") {
      writtenFiles.set(posix.normalize(step[1].replace(/\\/g, "/")), step[2]);
    } else if (step[0] === "{tool}") {
      checkWrittenPromptFiles(stepClass.promptFiles);
    }
    if (stepClass.kind === "lane-only") {
      mode = "lane-only";
      laneOnlyReason = laneOnlyReason ?? stepClass.reason;
    }
  }

  const argvClass = classifyInvocation(parityCase.argv, opts);
  if (argvClass.kind === "refuse") {
    throw new ParityRefusalError(
      argvClass.code,
      `case "${parityCase.name}" refused: ${argvClass.reason}`,
    );
  }
  checkWrittenPromptFiles(argvClass.promptFiles);
  if (argvClass.kind === "lane-only") {
    mode = "lane-only";
    laneOnlyReason = laneOnlyReason ?? argvClass.reason;
  }

  const allTokens = [...parityCase.argv, ...parityCase.setup.flat()];
  const hasHost = allTokens.some((tok) => tok.includes("{host}"));

  return { mode, hasHost, reason: laneOnlyReason };
}

function isRelativeSafePath(value) {
  if (typeof value !== "string" || value.trim().length === 0) return false;
  if (value.includes("\0")) return false;
  if (isAbsolute(value)) return false;
  if (value.startsWith("/") || value.startsWith("\\") || value.startsWith("~")) return false;
  if (/^[A-Za-z]:/.test(value)) return false;
  const segments = value.split(/[\\/]/);
  return !segments.some((seg) => seg === "..");
}

function isPlainObject(val) {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

function shellQuoteIfNeeded(value) {
  if (typeof value !== "string") return "";
  if (value.length === 0) return "''";
  if (/[\s"'\\$`!&|;()<>?*~#]/.test(value)) {
    return `'${value.replace(/'/g, "'\\''")}'`;
  }
  return value;
}

function validateStubCommandString(rawCmd, { nodePath, stubPath, filePath, label }) {
  if (typeof rawCmd !== "string" || rawCmd.trim().length === 0) {
    throw new ParityRefusalError(
      "disallowed-project-command",
      `${filePath}: ${label} must be a non-empty command invoking the parity test program`,
    );
  }
  if (/[\x00-\x08\x0a-\x1f\x7f]/.test(rawCmd)) {
    throw new ParityRefusalError(
      "disallowed-project-command",
      `${filePath}: ${label} command must be a single line with no control characters`,
    );
  }
  const trimmed = rawCmd.trim();
  const prefixes = [];
  if (nodePath && stubPath) {
    prefixes.push(`${nodePath} ${stubPath}`);
    prefixes.push(`${shellQuoteIfNeeded(nodePath)} ${shellQuoteIfNeeded(stubPath)}`);
    prefixes.push(stubPath);
    prefixes.push(shellQuoteIfNeeded(stubPath));
  } else {
    prefixes.push("{stub}");
    if (stubPath) {
      prefixes.push(stubPath);
      prefixes.push(shellQuoteIfNeeded(stubPath));
    }
  }
  prefixes.sort((a, b) => b.length - a.length);

  let matchedRest = null;
  for (const pref of prefixes) {
    if (trimmed === pref) {
      matchedRest = "";
      break;
    }
    if (trimmed.startsWith(pref) && (trimmed[pref.length] === " " || trimmed[pref.length] === "\t")) {
      matchedRest = trimmed.slice(pref.length).trim();
      break;
    }
  }

  if (matchedRest === null) {
    throw new ParityRefusalError(
      "disallowed-project-command",
      `${filePath}: ${label} command "${rawCmd}" must invoke only the parity test program`,
    );
  }

  if (matchedRest.length === 0) return;

  if (SHELL_METACHAR_RE.test(matchedRest)) {
    throw new ParityRefusalError(
      "disallowed-project-command",
      `${filePath}: ${label} command contains shell metacharacters`,
    );
  }

  const args = matchedRest.split(/\s+/).filter(Boolean);
  const check = validateTestProgramArgs(args, { forShellString: true });
  if (!check.ok) {
    throw new ParityRefusalError(
      "disallowed-project-command",
      `${filePath}: ${label} command refused: ${check.reason}`,
    );
  }
}

function validatePaneObject(pane, { allowedSet, nodePath, stubPath, filePath, label }) {
  if (!isPlainObject(pane)) {
    throw new ParityRefusalError(
      "invalid-project-config",
      `${filePath}: ${label} must be an object`,
    );
  }
  for (const key of Object.keys(pane)) {
    if (!PANE_ALLOWED_KEYS.has(key)) {
      throw new ParityRefusalError(
        "disallowed-project-config-key",
        `${filePath}: ${label} contains disallowed key "${key}"`,
      );
    }
  }
  if (pane.name !== undefined && pane.name !== null) {
    if (typeof pane.name !== "string" || !isSafeName(pane.name)) {
      throw new ParityRefusalError(
        "invalid-name",
        `${filePath}: ${label}.name "${pane.name ?? ""}" must start with a letter or digit`,
      );
    }
  }
  if (typeof pane.command !== "string" || pane.command.trim().length === 0) {
    throw new ParityRefusalError(
      "disallowed-project-command",
      `${filePath}: ${label} must specify a non-empty command (bare shell panes are refused)`,
    );
  }

  const trimmed = pane.command.trim();
  if (trimmed === "<agent>") return;

  const agentMatch = trimmed.match(/^<agent:([A-Za-z0-9._-]+)>$/);
  if (agentMatch) {
    if (!allowedSet.has(agentMatch[1])) {
      throw new ParityRefusalError(
        "disallowed-agent",
        `${filePath}: ${label} references disallowed agent "${agentMatch[1]}"`,
      );
    }
    return;
  }

  validateStubCommandString(trimmed, { nodePath, stubPath, filePath, label });
}

function validatePanesArray(panes, ctx) {
  if (!Array.isArray(panes) || panes.length === 0) {
    throw new ParityRefusalError(
      "invalid-project-config",
      `${ctx.filePath}: ${ctx.label} must be a non-empty array of pane objects`,
    );
  }
  for (let i = 0; i < panes.length; i += 1) {
    validatePaneObject(panes[i], { ...ctx, label: `${ctx.label}[${i}]` });
  }
}

function validateFileListObject(val, filePath, keyName) {
  if (val === null || val === undefined) return;
  if (!isPlainObject(val)) {
    throw new ParityRefusalError(
      "invalid-project-config",
      `${filePath}: "${keyName}" must be an object`,
    );
  }
  for (const [subKey, list] of Object.entries(val)) {
    if (!FILES_ALLOWED_KEYS.has(subKey)) {
      throw new ParityRefusalError(
        "disallowed-project-config-key",
        `${filePath}: "${keyName}.${subKey}" is not allowed`,
      );
    }
    if (list === null || list === undefined) continue;
    if (!Array.isArray(list) || !list.every((item) => typeof item === "string")) {
      throw new ParityRefusalError(
        "invalid-project-config",
        `${filePath}: "${keyName}.${subKey}" must be an array of relative paths`,
      );
    }
    for (const item of list) {
      if (!isRelativeSafePath(item)) {
        throw new ParityRefusalError(
          "unsafe-project-path",
          `${filePath}: "${keyName}.${subKey}" contains path leaving the run directory: "${item}"`,
        );
      }
    }
  }
}

function validateHookList(val, { nodePath, stubPath, filePath, keyName }) {
  if (val === null || val === undefined) return;
  if (!Array.isArray(val)) {
    throw new ParityRefusalError(
      "invalid-project-config",
      `${filePath}: "${keyName}" must be an array of commands`,
    );
  }
  for (let i = 0; i < val.length; i += 1) {
    if (typeof val[i] !== "string") {
      throw new ParityRefusalError(
        "invalid-project-config",
        `${filePath}: "${keyName}[${i}]" must be a string`,
      );
    }
    if (val[i].trim() === "<global>") continue;
    validateStubCommandString(val[i], {
      nodePath,
      stubPath,
      filePath,
      label: `${keyName}[${i}]`,
    });
  }
}

function isInsideOrEqualPosix(child, parent) {
  const normChild = posix.normalize(child.replace(/\\/g, "/")).replace(/\/+$/, "");
  const normParent = posix.normalize(parent.replace(/\\/g, "/")).replace(/\/+$/, "");
  return normChild === normParent || normChild.startsWith(`${normParent}/`);
}

export function validateProjectConfigObject(
  parsed,
  {
    allowedAgents = ALLOWED_STUB_AGENTS,
    nodePath = null,
    stubPath = null,
    worktreeDir = null,
    filePath = "<project-config>",
  } = {},
) {
  const layouts = new Set();
  if (parsed === null || parsed === undefined) {
    return { layouts, worktreeDir: null };
  }
  if (!isPlainObject(parsed)) {
    throw new ParityRefusalError(
      "invalid-project-config",
      `${filePath}: project config must be a YAML mapping`,
    );
  }

  const allowedSet = new Set(allowedAgents);

  for (const key of Object.keys(parsed)) {
    if (!PROJECT_CONFIG_ALLOWED_KEYS.has(key)) {
      throw new ParityRefusalError(
        "disallowed-project-config-key",
        `${filePath}: key "${key}" is not on the project config allow-list`,
      );
    }
  }

  for (const nameKey of [
    "main_branch",
    "base_branch",
    "worktree_prefix",
    "window_prefix",
    "default_session",
  ]) {
    if (parsed[nameKey] !== undefined && parsed[nameKey] !== null) {
      if (typeof parsed[nameKey] !== "string" || !isSafeName(parsed[nameKey])) {
        throw new ParityRefusalError(
          "invalid-name",
          `${filePath}: ${nameKey} "${parsed[nameKey] ?? ""}" must start with a letter or digit`,
        );
      }
    }
  }

  if (parsed.worktree_dir !== undefined && parsed.worktree_dir !== null) {
    if (typeof parsed.worktree_dir !== "string" || parsed.worktree_dir.trim().length === 0) {
      throw new ParityRefusalError(
        "unsafe-project-path",
        `${filePath}: worktree_dir must be a non-empty string`,
      );
    }
    const wtVal = parsed.worktree_dir;
    if (wtVal.includes("\0") || wtVal.startsWith("~")) {
      throw new ParityRefusalError(
        "unsafe-project-path",
        `${filePath}: worktree_dir "${wtVal}" leaves the run's directories`,
      );
    }
    if (isAbsolute(wtVal) || wtVal.startsWith("/") || /^[A-Za-z]:/.test(wtVal)) {
      if (!worktreeDir) {
        throw new ParityRefusalError(
          "unsafe-project-path",
          `${filePath}: absolute worktree_dir "${wtVal}" is refused without a run worktreeDir`,
        );
      }
      const resolvedWt = resolve(wtVal);
      const resolvedBase = resolve(worktreeDir);
      if (
        !(resolvedWt === resolvedBase || resolvedWt.startsWith(`${resolvedBase}${sep}`)) &&
        !isInsideOrEqualPosix(resolvedWt, resolvedBase)
      ) {
        throw new ParityRefusalError(
          "unsafe-project-path",
          `${filePath}: worktree_dir "${wtVal}" escapes the run's worktree directory`,
        );
      }
    } else if (!isRelativeSafePath(wtVal)) {
      throw new ParityRefusalError(
        "unsafe-project-path",
        `${filePath}: worktree_dir "${wtVal}" leaves the run's directories`,
      );
    }
  }

  if (parsed.worktree_naming !== undefined && parsed.worktree_naming !== null) {
    if (parsed.worktree_naming !== "full" && parsed.worktree_naming !== "basename") {
      throw new ParityRefusalError(
        "invalid-project-config",
        `${filePath}: worktree_naming must be "full" or "basename"`,
      );
    }
  }

  if (parsed.merge_strategy !== undefined && parsed.merge_strategy !== null) {
    if (!["merge", "rebase", "squash"].includes(parsed.merge_strategy)) {
      throw new ParityRefusalError(
        "invalid-project-config",
        `${filePath}: invalid merge_strategy "${parsed.merge_strategy}"`,
      );
    }
  }

  if (parsed.mode !== undefined && parsed.mode !== null) {
    if (parsed.mode !== "window" && parsed.mode !== "session") {
      throw new ParityRefusalError(
        "invalid-project-config",
        `${filePath}: mode must be "window" or "session"`,
      );
    }
  }

  if (parsed.session_grouping !== undefined && parsed.session_grouping !== null) {
    if (parsed.session_grouping !== "none" && parsed.session_grouping !== "source_tab") {
      throw new ParityRefusalError(
        "invalid-project-config",
        `${filePath}: session_grouping must be "none" or "source_tab"`,
      );
    }
  }

  if (parsed.window_placement !== undefined && parsed.window_placement !== null) {
    if (parsed.window_placement !== "after_current" && parsed.window_placement !== "rightmost") {
      throw new ParityRefusalError(
        "invalid-project-config",
        `${filePath}: window_placement must be "after_current" or "rightmost"`,
      );
    }
  }

  if (parsed.placement !== undefined && parsed.placement !== null) {
    if (parsed.placement !== "local") {
      throw new ParityRefusalError(
        "disallowed-project-config-value",
        `${filePath}: placement "${parsed.placement}" is refused; only "local" is allowed`,
      );
    }
  }

  if (parsed.auto_update_check !== undefined && parsed.auto_update_check !== null) {
    if (parsed.auto_update_check !== false) {
      throw new ParityRefusalError(
        "disallowed-project-config-value",
        `${filePath}: auto_update_check must be false`,
      );
    }
  }

  for (const boolKey of [
    "merge_keep",
    "confirm_unmerged_removal",
    "status_format",
    "nerdfont",
    "prompt_file_only",
  ]) {
    if (parsed[boolKey] !== undefined && parsed[boolKey] !== null && typeof parsed[boolKey] !== "boolean") {
      throw new ParityRefusalError(
        "invalid-project-config",
        `${filePath}: "${boolKey}" must be a boolean`,
      );
    }
  }

  if (parsed.status_icons !== undefined && parsed.status_icons !== null) {
    if (!isPlainObject(parsed.status_icons)) {
      throw new ParityRefusalError("invalid-project-config", `${filePath}: status_icons must be an object`);
    }
    for (const [k, v] of Object.entries(parsed.status_icons)) {
      if (!STATUS_ICONS_ALLOWED_KEYS.has(k)) {
        throw new ParityRefusalError(
          "disallowed-project-config-key",
          `${filePath}: status_icons.${k} is not allowed`,
        );
      }
      if (v !== undefined && v !== null && typeof v !== "string") {
        throw new ParityRefusalError(
          "invalid-project-config",
          `${filePath}: status_icons.${k} must be a string`,
        );
      }
    }
  }

  for (const staleKey of ["stale_after", "stale_after_secs"]) {
    const val = parsed[staleKey];
    if (val !== undefined && val !== null) {
      const validNumber = typeof val === "number" && Number.isFinite(val) && val >= 0;
      const validDuration = typeof val === "string" && /^\d+[smhd]?$/.test(val.trim());
      if (!validNumber && !validDuration) {
        throw new ParityRefusalError(
          "invalid-project-config",
          `${filePath}: ${staleKey} must be a non-negative number or duration`,
        );
      }
    }
  }

  validateFileListObject(parsed.files, filePath, "files");
  validateFileListObject(parsed.remote_files, filePath, "remote_files");

  if (parsed.agent !== undefined && parsed.agent !== null) {
    if (typeof parsed.agent !== "string" || !allowedSet.has(parsed.agent)) {
      throw new ParityRefusalError(
        "disallowed-agent",
        `${filePath}: agent "${parsed.agent}" is not in allowed stub agents`,
      );
    }
  }

  if (parsed.panes !== undefined && parsed.panes !== null) {
    validatePanesArray(parsed.panes, {
      allowedSet,
      nodePath,
      stubPath,
      filePath,
      label: "panes",
    });
  }

  if (parsed.windows !== undefined && parsed.windows !== null) {
    if (!Array.isArray(parsed.windows) || parsed.windows.length === 0) {
      throw new ParityRefusalError(
        "invalid-project-config",
        `${filePath}: windows must be a non-empty array`,
      );
    }
    for (let i = 0; i < parsed.windows.length; i += 1) {
      const win = parsed.windows[i];
      if (!isPlainObject(win)) {
        throw new ParityRefusalError(
          "invalid-project-config",
          `${filePath}: windows[${i}] must be an object`,
        );
      }
      for (const k of Object.keys(win)) {
        if (!WINDOW_ALLOWED_KEYS.has(k)) {
          throw new ParityRefusalError(
            "disallowed-project-config-key",
            `${filePath}: windows[${i}].${k} is not allowed`,
          );
        }
      }
      if (win.name !== undefined && win.name !== null) {
        if (typeof win.name !== "string" || !isSafeName(win.name)) {
          throw new ParityRefusalError(
            "invalid-name",
            `${filePath}: windows[${i}].name "${win.name ?? ""}" must start with a letter or digit`,
          );
        }
      }
      validatePanesArray(win.panes, {
        allowedSet,
        nodePath,
        stubPath,
        filePath,
        label: `windows[${i}].panes`,
      });
    }
  }

  if (parsed.layouts !== undefined && parsed.layouts !== null) {
    if (!isPlainObject(parsed.layouts)) {
      throw new ParityRefusalError("invalid-project-config", `${filePath}: layouts must be an object`);
    }
    for (const [layoutName, layoutVal] of Object.entries(parsed.layouts)) {
      if (!isSafeName(layoutName)) {
        throw new ParityRefusalError(
          "invalid-name",
          `${filePath}: layouts key "${layoutName}" must start with a letter or digit`,
        );
      }
      if (!isPlainObject(layoutVal)) {
        throw new ParityRefusalError(
          "invalid-project-config",
          `${filePath}: layouts.${layoutName} must be an object`,
        );
      }
      for (const k of Object.keys(layoutVal)) {
        if (!LAYOUT_ALLOWED_KEYS.has(k)) {
          throw new ParityRefusalError(
            "disallowed-project-config-key",
            `${filePath}: layouts.${layoutName}.${k} is not allowed`,
          );
        }
      }
      validatePanesArray(layoutVal.panes, {
        allowedSet,
        nodePath,
        stubPath,
        filePath,
        label: `layouts.${layoutName}.panes`,
      });
      layouts.add(layoutName);
    }
  }

  validateHookList(parsed.post_create, { nodePath, stubPath, filePath, keyName: "post_create" });
  validateHookList(parsed.pre_merge, { nodePath, stubPath, filePath, keyName: "pre_merge" });
  validateHookList(parsed.pre_remove, { nodePath, stubPath, filePath, keyName: "pre_remove" });

  return { layouts, worktreeDir: parsed.worktree_dir ?? null };
}

export function validateAgentConfigs(agents, { stubPath, nodePath }) {
  if (!agents || typeof agents !== "object" || Array.isArray(agents) || Object.keys(agents).length === 0) {
    throw new ParityRefusalError("invalid-agent-configs", "agents config must be a non-empty object");
  }
  if (typeof stubPath !== "string" || !isAbsolute(stubPath)) {
    throw new ParityRefusalError("invalid-stub-path", "stubPath must be an absolute path");
  }
  if (typeof nodePath !== "string" || !isAbsolute(nodePath)) {
    throw new ParityRefusalError("invalid-node-path", "nodePath must be an absolute path");
  }

  for (const [name, entry] of Object.entries(agents)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new ParityRefusalError("invalid-agent-configs", `agent "${name}" entry must be an object`);
    }
    if (typeof entry.type !== "string" || !Object.hasOwn(AGENT_DIR_ENV, entry.type)) {
      throw new ParityRefusalError(
        "unsupported-agent-kind",
        `agent "${name}" has unsupported or unisolatable type "${entry.type ?? ""}"`,
      );
    }
    if (entry.command !== nodePath || !Array.isArray(entry.args) || entry.args[0] !== stubPath) {
      throw new ParityRefusalError(
        "non-stub-agent",
        `agent "${name}" must invoke only the parity stub via ${nodePath} ${stubPath}`,
      );
    }
    const dirEnvKey = AGENT_DIR_ENV[entry.type];
    const dirVal = entry.env?.[dirEnvKey];
    if (!isRelativeSafePath(dirVal)) {
      throw new ParityRefusalError(
        "unsafe-agent-dir",
        `agent "${name}" must set ${dirEnvKey} to a relative path inside the worktree`,
      );
    }
  }
}
