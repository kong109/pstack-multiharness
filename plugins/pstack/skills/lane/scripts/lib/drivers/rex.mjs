import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { LaneError } from "../errors.mjs";

/**
 * @typedef {import("../types.mjs").AgentObservation} AgentObservation
 * @typedef {import("../types.mjs").DriverState} DriverState
 * @typedef {import("../types.mjs").LaneDriver} LaneDriver
 * @typedef {import("../types.mjs").OpenOpts} OpenOpts
 * @typedef {import("../types.mjs").Pane} Pane
 */

/**
 * @typedef {{
 *   v: 1,
 *   kind: "session" | "window" | "pane",
 *   host: string | null,
 *   sessionId: string,
 *   windowId: string | null,
 *   blockId: string | null,
 *   blockIds?: string[],
 * }} RexRef
 */

/**
 * @typedef {{
 *   code: number,
 *   stdout: string,
 *   stderr: string,
 *   timedOut?: boolean,
 *   spawnError?: string,
 * }} TransportResult
 */

/**
 * @typedef {{
 *   onLine: (fn: (line: string) => void) => void,
 *   onClose: (fn: (code: number, stderr: string) => void) => void,
 *   kill: () => void,
 * }} TransportStream
 */

/**
 * @typedef {{
 *   run: (args: string[], opts?: { timeoutMs?: number, signal?: AbortSignal }) => Promise<TransportResult>,
 *   spawnStream: (args: string[], opts?: { signal?: AbortSignal }) => TransportStream,
 * }} RexTransport
 */

const REF_PREFIX = "rex:1:";
const TERMINAL_FLAVOR = "com.superlogical.terminal.shell";
const SHELL_NONE = "none";
const EXEC_START = "__LANE_EXEC_START__";
const EXEC_END = "__LANE_EXEC_END__";

/**
 * Agent CLI kinds known to emit native OSC 7501 status reports to Rex.
 */
export const REPORTED_AGENT_KINDS = Object.freeze(new Set(["claude", "agy", "codex", "pi"]));

const VALID_REF_KINDS = new Set(["session", "window", "pane"]);
const VALID_DRIVER_STATES = new Set(["idle", "working", "blocked", "done", "error", "unknown"]);

const STATUS_URGENCY = Object.freeze({
  blocked: 4,
  working: 3,
  error: 2,
  done: 1,
});

const NAMED_KEYS = Object.freeze({
  Enter: "enter",
  Escape: "escape",
  Tab: "tab",
  BTab: "shift+tab",
  "S-Tab": "shift+tab",
  Space: "space",
  BSpace: "backspace",
  DC: "delete",
  IC: "insert",
  Up: "up",
  Down: "down",
  Left: "left",
  Right: "right",
  Home: "home",
  End: "end",
  PPage: "pageup",
  NPage: "pagedown",
  PageUp: "pageup",
  PageDown: "pagedown",
  PgUp: "pageup",
  PgDn: "pagedown",
  F1: "f1",
  F2: "f2",
  F3: "f3",
  F4: "f4",
  F5: "f5",
  F6: "f6",
  F7: "f7",
  F8: "f8",
  F9: "f9",
  F10: "f10",
  F11: "f11",
  F12: "f12",
});

const MODIFIER_PREFIXES = Object.freeze([
  ["C-", "ctrl"],
  ["M-", "alt"],
  ["S-", "shift"],
]);

const POSIX_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "ash", "pdksh"]);
const WINDOWS_SHELLS = new Set(["pwsh", "powershell", "cmd"]);
const LOGIN_WRAPPERS = new Set(["login"]);
const SHELL_NAMES = new Set([
  ...POSIX_SHELLS,
  ...WINDOWS_SHELLS,
  "fish",
  "nu",
  "nushell",
  "csh",
  "tcsh",
  "elvish",
  "ion",
  "xonsh",
]);

const DEFAULT_TIMINGS = Object.freeze({
  commandTimeoutMs: 30_000,
  execWaitSec: 120,
  readyTimeoutMs: 4_000,
  readyPollMs: 60,
  watchAttachSyncMs: 250,
  clockProbeTimeoutMs: 2_000,
});

const EXEC_HELPER_SCRIPT = [
  'const { spawnSync } = require("node:child_process");',
  "const p = JSON.parse(process.argv[1]);",
  "const env = p.env ? Object.assign({}, process.env, p.env) : process.env;",
  "const opts = { cwd: p.cwd, env, shell: false, maxBuffer: 64 * 1024 * 1024 };",
  'if (typeof p.timeoutMs === "number" && p.timeoutMs > 0) opts.timeout = p.timeoutMs;',
  "const r = spawnSync(p.argv[0], p.argv.slice(1), opts);",
  'const timedOut = Boolean(r.error && r.error.code === "ETIMEDOUT");',
  'const spawnError = r.error && !timedOut ? (r.error.message || String(r.error)) : null;',
  "const out = {",
  '  code: typeof r.status === "number" ? r.status : null,',
  "  signal: r.signal || null,",
  '  stdout: r.stdout ? Buffer.from(r.stdout).toString("base64") : "",',
  '  stderr: r.stderr ? Buffer.from(r.stderr).toString("base64") : "",',
  "  timedOut,",
  "  spawnError,",
  "};",
  `process.stdout.write(${JSON.stringify(EXEC_START)} + Buffer.from(JSON.stringify(out)).toString("base64") + ${JSON.stringify(EXEC_END)} + "\\n");`,
].join("\n");

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {value is string[]}
 */
function validBlockIds(value) {
  return Array.isArray(value) && value.every((id) => typeof id === "string" && id.length > 0);
}

/**
 * @param {string} text
 * @returns {any}
 */
function tryParseJson(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/**
 * Build CLI arguments for a `rex` invocation without any shell string.
 *
 * @param {string | null} host
 * @param {string[]} args
 * @returns {string[]}
 */
export function rexArgs(host, args = []) {
  return host ? ["--autostart=false", "-S", host, ...args] : ["--autostart=false", ...args];
}

/**
 * Encode an opaque self-contained Rex session reference.
 *
 * @param {RexRef} ref
 * @returns {string}
 */
export function encodeRef(ref) {
  if (!isPlainObject(ref) || !VALID_REF_KINDS.has(ref.kind)) {
    throw new LaneError("error", "invalid Rex reference kind");
  }
  if (ref.host !== null && (typeof ref.host !== "string" || ref.host.length === 0)) {
    throw new LaneError("error", "invalid Rex reference host");
  }
  if (typeof ref.sessionId !== "string" || ref.sessionId.length === 0) {
    throw new LaneError("error", "invalid Rex reference sessionId");
  }
  if (ref.windowId !== null && (typeof ref.windowId !== "string" || ref.windowId.length === 0)) {
    throw new LaneError("error", "invalid Rex reference windowId");
  }
  if (ref.blockId !== null && (typeof ref.blockId !== "string" || ref.blockId.length === 0)) {
    throw new LaneError("error", "invalid Rex reference blockId");
  }
  if (ref.blockIds !== undefined && !validBlockIds(ref.blockIds)) {
    throw new LaneError("error", "invalid Rex reference blockIds");
  }
  const payload = {
    v: 1,
    kind: ref.kind,
    host: ref.host,
    sessionId: ref.sessionId,
    windowId: ref.windowId,
    blockId: ref.blockId,
    blockIds: ref.blockIds,
  };
  return `${REF_PREFIX}${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}`;
}

/**
 * Decode and validate an opaque Rex session reference.
 *
 * @param {unknown} raw
 * @returns {RexRef}
 */
export function decodeRef(raw) {
  if (typeof raw !== "string" || !raw.startsWith(REF_PREFIX) || raw.length <= REF_PREFIX.length) {
    throw new LaneError("error", `malformed Rex session reference: ${String(raw)}`);
  }
  const encoded = raw.slice(REF_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) {
    throw new LaneError("error", `malformed Rex session reference: ${raw}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw new LaneError("error", `malformed Rex session reference: ${raw}`);
  }
  if (
    !isPlainObject(parsed) ||
    parsed.v !== 1 ||
    typeof parsed.kind !== "string" ||
    !VALID_REF_KINDS.has(parsed.kind) ||
    (parsed.host !== null && (typeof parsed.host !== "string" || parsed.host.length === 0)) ||
    typeof parsed.sessionId !== "string" ||
    parsed.sessionId.length === 0 ||
    (parsed.windowId !== null && (typeof parsed.windowId !== "string" || parsed.windowId.length === 0)) ||
    (parsed.blockId !== null && (typeof parsed.blockId !== "string" || parsed.blockId.length === 0)) ||
    (parsed.blockIds !== undefined && !validBlockIds(parsed.blockIds))
  ) {
    throw new LaneError("error", `malformed Rex session reference: ${raw}`);
  }
  return {
    v: 1,
    kind: /** @type {RexRef["kind"]} */ (parsed.kind),
    host: /** @type {string | null} */ (parsed.host),
    sessionId: /** @type {string} */ (parsed.sessionId),
    windowId: /** @type {string | null} */ (parsed.windowId),
    blockId: /** @type {string | null} */ (parsed.blockId),
    ...(parsed.blockIds !== undefined ? { blockIds: parsed.blockIds } : {}),
  };
}

/**
 * Translate a tmux key name to Rex `send-key` syntax.
 *
 * @param {string} tmuxKey
 * @returns {string}
 */
export function translateKey(tmuxKey) {
  if (typeof tmuxKey !== "string" || tmuxKey.length === 0) {
    throw new LaneError("error", "key name must be a non-empty string");
  }
  if (Object.hasOwn(NAMED_KEYS, tmuxKey)) {
    return NAMED_KEYS[/** @type {keyof typeof NAMED_KEYS} */ (tmuxKey)];
  }

  /** @type {string[]} */
  const modifiers = [];
  let rest = tmuxKey;
  let matched = true;
  while (matched) {
    matched = false;
    if (Object.hasOwn(NAMED_KEYS, rest)) {
      const mapped = NAMED_KEYS[/** @type {keyof typeof NAMED_KEYS} */ (rest)];
      return modifiers.length > 0 ? `${modifiers.join("+")}+${mapped}` : mapped;
    }
    for (const [prefix, rexMod] of MODIFIER_PREFIXES) {
      if (rest.startsWith(prefix) && rest.length > prefix.length) {
        modifiers.push(rexMod);
        rest = rest.slice(prefix.length);
        matched = true;
        break;
      }
    }
  }

  const base = Object.hasOwn(NAMED_KEYS, rest)
    ? NAMED_KEYS[/** @type {keyof typeof NAMED_KEYS} */ (rest)]
    : modifiers.length > 0 && /^[A-Za-z]$/.test(rest)
      ? rest.toLowerCase()
      : rest;

  return modifiers.length > 0 ? `${modifiers.join("+")}+${base}` : base;
}

/**
 * Compute the session label for `session_grouping: source_tab` (Workrex `types.rs` rule).
 *
 * @param {{
 *   callerTabLabel?: string | null,
 *   callerSessionLabel?: string | null,
 *   project: string,
 *   isLocal: boolean,
 * }} opts
 * @returns {string}
 */
export function groupedSessionLabel({ callerTabLabel = null, callerSessionLabel = null, project, isLocal }) {
  const trimmedTab = typeof callerTabLabel === "string" ? callerTabLabel.trim() : "";
  const isAutoWindowLabel = /^Window [0-9a-f]+$/i.test(trimmedTab);
  const base = trimmedTab.length > 0 && !isAutoWindowLabel ? trimmedTab : project || "worktrees";
  if (isLocal && typeof callerSessionLabel === "string" && callerSessionLabel.length > 0 && base === callerSessionLabel) {
    return `${base} (worktrees)`;
  }
  return base;
}

/**
 * @param {string} value
 * @returns {string}
 */
function exeBasename(value) {
  return basename(value.replace(/\\/g, "/"));
}

/**
 * @param {string | null | undefined} raw
 * @returns {string}
 */
function normalizeExeName(raw) {
  if (typeof raw !== "string" || raw.trim().length === 0) return "";
  const base = exeBasename(raw.trim());
  return base.replace(/^-+/, "").replace(/\.exe$/i, "").toLowerCase();
}

/**
 * Wrap a POSIX shell command for non-POSIX Unix shells (fish, nu, csh, tcsh, etc.).
 * Leaves POSIX shells, Windows shells, and login wrappers untouched.
 *
 * @param {string} command
 * @param {string | null | undefined} shellName
 * @returns {string}
 */
export function wrapForNonPosixShell(command, shellName) {
  const normalized = normalizeExeName(shellName);
  if (
    !normalized ||
    POSIX_SHELLS.has(normalized) ||
    WINDOWS_SHELLS.has(normalized) ||
    LOGIN_WRAPPERS.has(normalized)
  ) {
    return command;
  }
  if (normalized === "nu" || normalized === "nushell") {
    const escaped = command.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `sh -c "${escaped}"`;
  }
  if (normalized === "fish") {
    const escaped = command.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    return `sh -c '${escaped}'`;
  }
  const escaped = command.replace(/'/g, "'\\''");
  return `sh -c '${escaped}'`;
}

const POSIX_CMD_PREFIX_KEYWORDS = new Set(["if", "then", "elif", "else", "do", "while", "until", "time", "!", "{"]);
const POSIX_REDIR_RE = /^(?:[0-9]+)?(?:<<<|<<-|<<|>>|>&|<&|<>|>\||&>>|&>|>|<)/;
const POSIX_OP_RE = /^(?:&&|\|\||;;|;&|;\||\|&|[|;&()])/;

/**
 * Scan a single-line POSIX command into tokens (`ws`, `op`, `redir`, `word`, `comment`),
 * keeping quoted strings, backslash escapes, `$(...)`, `` `...` ``, and `${...}` atomic.
 *
 * @param {string} command
 * @returns {Array<{ kind: "ws" | "op" | "redir" | "word" | "comment", start: number, end: number, text: string }>}
 */
function tokenizePosixLine(command) {
  /** @type {Array<{ kind: "ws" | "op" | "redir" | "word" | "comment", start: number, end: number, text: string }>} */
  const tokens = [];
  let i = 0;

  /**
   * Advance `pos` past a balanced `$(...)` or `${...}` group starting at the opening delimiter.
   *
   * @param {number} pos
   * @param {string} openCh
   * @param {string} closeCh
   * @returns {number}
   */
  const scanBalanced = (pos, openCh, closeCh) => {
    let depth = 1;
    let p = pos + 1;
    while (p < command.length && depth > 0) {
      const c = command[p];
      if (c === "\\") {
        p += 2;
      } else if (c === "'") {
        p += 1;
        while (p < command.length && command[p] !== "'") p += 1;
        if (p < command.length) p += 1;
      } else if (c === '"') {
        p += 1;
        while (p < command.length && command[p] !== '"') {
          if (command[p] === "\\") p += 2;
          else if (command[p] === "$" && command[p + 1] === "(") p = scanBalanced(p + 1, "(", ")");
          else if (command[p] === "`") {
            p += 1;
            while (p < command.length && command[p] !== "`") {
              p += command[p] === "\\" ? 2 : 1;
            }
            if (p < command.length) p += 1;
          } else p += 1;
        }
        if (p < command.length) p += 1;
      } else if (c === openCh) {
        depth += 1;
        p += 1;
      } else if (c === closeCh) {
        depth -= 1;
        p += 1;
      } else {
        p += 1;
      }
    }
    return p;
  };

  while (i < command.length) {
    const rest = command.slice(i);
    if (command[i] === " " || command[i] === "\t") {
      const start = i;
      while (i < command.length && (command[i] === " " || command[i] === "\t")) i += 1;
      tokens.push({ kind: "ws", start, end: i, text: command.slice(start, i) });
      continue;
    }
    if (command[i] === "#") {
      tokens.push({ kind: "comment", start: i, end: command.length, text: rest });
      break;
    }
    const redirMatch = POSIX_REDIR_RE.exec(rest);
    if (redirMatch) {
      const start = i;
      i += redirMatch[0].length;
      tokens.push({ kind: "redir", start, end: i, text: redirMatch[0] });
      continue;
    }
    const opMatch = POSIX_OP_RE.exec(rest);
    if (opMatch) {
      const start = i;
      i += opMatch[0].length;
      tokens.push({ kind: "op", start, end: i, text: opMatch[0] });
      continue;
    }

    const start = i;
    while (i < command.length) {
      const ch = command[i];
      if (ch === " " || ch === "\t" || ch === ";" || ch === "&" || ch === "|" || ch === "(" || ch === ")" || ch === "<" || ch === ">") {
        break;
      }
      if (ch === "\\") {
        i += 2;
      } else if (ch === "'") {
        i += 1;
        while (i < command.length && command[i] !== "'") i += 1;
        if (i < command.length) i += 1;
      } else if (ch === '"') {
        i += 1;
        while (i < command.length && command[i] !== '"') {
          if (command[i] === "\\") i += 2;
          else if (command[i] === "$" && command[i + 1] === "(") i = scanBalanced(i + 1, "(", ")");
          else if (command[i] === "`") {
            i += 1;
            while (i < command.length && command[i] !== "`") {
              i += command[i] === "\\" ? 2 : 1;
            }
            if (i < command.length) i += 1;
          } else i += 1;
        }
        if (i < command.length) i += 1;
      } else if (ch === "$" && command[i + 1] === "(") {
        i = scanBalanced(i + 1, "(", ")");
      } else if (ch === "$" && command[i + 1] === "{") {
        i = scanBalanced(i + 1, "{", "}");
      } else if (ch === "`") {
        i += 1;
        while (i < command.length && command[i] !== "`") {
          i += command[i] === "\\" ? 2 : 1;
        }
        if (i < command.length) i += 1;
      } else {
        i += 1;
      }
    }
    tokens.push({ kind: "word", start, end: i, text: command.slice(start, i) });
  }

  return tokens;
}

/**
 * Determine whether a simple-command token slice executes an external command via `exec`
 * (as opposed to redirection-only `exec >/tmp/log` or a non-`exec` command).
 *
 * @param {Array<{ kind: "ws" | "op" | "redir" | "word" | "comment", start: number, end: number, text: string }>} seg
 * @returns {boolean}
 */
function isExecSimpleCommand(seg) {
  let idx = 0;
  while (idx < seg.length) {
    const tok = seg[idx];
    if (tok.kind === "ws") {
      idx += 1;
      continue;
    }
    if (tok.kind === "redir") {
      idx += 1;
      while (idx < seg.length && seg[idx].kind === "ws") idx += 1;
      if (idx < seg.length && seg[idx].kind === "word") idx += 1;
      continue;
    }
    if (tok.kind === "word" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok.text)) {
      idx += 1;
      continue;
    }
    if (tok.kind === "word" && tok.text === "exec") {
      idx += 1;
      let optionsEnded = false;
      while (idx < seg.length) {
        const cur = seg[idx];
        if (cur.kind === "ws") {
          idx += 1;
          continue;
        }
        if (cur.kind === "redir") {
          idx += 1;
          while (idx < seg.length && seg[idx].kind === "ws") idx += 1;
          if (idx < seg.length && seg[idx].kind === "word") idx += 1;
          continue;
        }
        if (cur.kind === "word") {
          if (!optionsEnded && cur.text === "--") {
            optionsEnded = true;
            idx += 1;
            continue;
          }
          if (!optionsEnded && (cur.text === "-c" || cur.text === "-l")) {
            idx += 1;
            continue;
          }
          if (!optionsEnded && cur.text === "-a") {
            idx += 1;
            while (idx < seg.length && seg[idx].kind === "ws") idx += 1;
            if (idx < seg.length && seg[idx].kind === "word") idx += 1;
            continue;
          }
          return true;
        }
        idx += 1;
      }
      return false;
    }
    return false;
  }
  return false;
}

/**
 * Isolate each top-level `exec <cmd>` simple command in a subshell when running
 * inside a POSIX login shell spawned by a login wrapper (such as macOS `/usr/bin/login`).
 * Without this, `zsh` restores the PTY foreground process group to `login`
 * before `execve`, causing Rex `terminal.process` to report `login` as the
 * foreground process instead of the exec'd agent.
 *
 * Rewriting only each top-level (paren depth 0, non-pipeline, non-background)
 * `exec` simple command in-place as `{ ( <cmd> ); exit $?; }` preserves:
 * - existing subshells `(true; exec ...)` (no `((...))` collision),
 * - failed conditional guards (`test -d /dev/null && exec ...` leaves the shell alive),
 * - pipelines (`exec printf ... | cat` leaves the shell alive),
 * - control keywords (`if true; then exec ...; fi`), leading redirections (`exec </dev/null ...`),
 *   and trailing `# comments`.
 *
 * @param {string} command
 * @param {string | null | undefined} shellName
 * @param {string | null | undefined} childName
 * @returns {string}
 */
export function wrapPosixLoginExec(command, shellName, childName) {
  if (typeof command !== "string" || command.length === 0 || command.includes("\n") || command.includes("\r")) {
    return command;
  }
  if (!LOGIN_WRAPPERS.has(normalizeExeName(childName))) return command;
  if (!POSIX_SHELLS.has(normalizeExeName(shellName))) return command;

  const tokens = tokenizePosixLine(command);
  /** @type {Array<{ start: number, end: number }>} */
  const spans = [];

  let parenDepth = 0;
  /** @type {string | null} */
  let prevOp = null;
  let i = 0;

  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok.kind === "ws" || tok.kind === "comment") {
      i += 1;
      continue;
    }
    if (tok.kind === "op") {
      if (tok.text === "(") parenDepth += 1;
      else if (tok.text === ")") parenDepth = Math.max(0, parenDepth - 1);
      prevOp = tok.text;
      i += 1;
      continue;
    }
    if (parenDepth > 0) {
      i += 1;
      continue;
    }
    if (tok.kind === "word" && POSIX_CMD_PREFIX_KEYWORDS.has(tok.text)) {
      prevOp = null;
      i += 1;
      continue;
    }

    const segStartIdx = i;
    while (i < tokens.length && tokens[i].kind !== "op" && tokens[i].kind !== "comment") {
      i += 1;
    }
    const nextTok = i < tokens.length ? tokens[i] : null;
    const nextOp = nextTok && nextTok.kind === "op" ? nextTok.text : null;

    const seg = tokens.slice(segStartIdx, i);
    let lastNonWs = seg.length - 1;
    while (lastNonWs >= 0 && seg[lastNonWs].kind === "ws") lastNonWs -= 1;

    const inPipeline = prevOp === "|" || prevOp === "|&" || nextOp === "|" || nextOp === "|&";
    const isBackground = nextOp === "&";

    if (lastNonWs >= 0 && !inPipeline && !isBackground && isExecSimpleCommand(seg.slice(0, lastNonWs + 1))) {
      spans.push({ start: seg[0].start, end: seg[lastNonWs].end });
    }
    prevOp = null;
  }

  if (spans.length === 0) return command;

  let out = "";
  let cursor = 0;
  for (const span of spans) {
    out += command.slice(cursor, span.start);
    out += `{ ( ${command.slice(span.start, span.end)} ); exit $?; }`;
    cursor = span.end;
  }
  out += command.slice(cursor);
  return out;
}

/**
 * @param {string} ownerName
 * @param {Record<string, any>} foreground
 * @returns {boolean}
 */
function matchesForegroundName(ownerName, foreground) {
  if (typeof ownerName !== "string" || ownerName.length === 0) return false;
  const candidates = new Set();
  for (const field of [foreground.name, foreground.argv0, foreground.command]) {
    if (typeof field === "string" && field.length > 0) {
      candidates.add(field);
      candidates.add(exeBasename(field));
    }
  }
  if (Array.isArray(foreground.argv) && typeof foreground.argv[0] === "string" && foreground.argv[0].length > 0) {
    candidates.add(foreground.argv[0]);
    candidates.add(exeBasename(foreground.argv[0]));
  }
  return candidates.has(ownerName);
}

/**
 * @param {unknown} ts
 * @returns {number}
 */
function parseTimestampMs(ts) {
  if (typeof ts !== "string" || ts.length === 0) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(ts);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}

/**
 * Select the foreground program's root status, falling back to its named records.
 *
 * @param {unknown} records
 * @param {Record<string, any> | null} [foreground]
 * @returns {{ state: string, updatedAt: string | null, record: Record<string, any> } | null}
 */
export function selectProgramStatus(records, foreground = null) {
  if (!Array.isArray(records) || records.length === 0) return null;

  const eligible = records.filter((record) => {
    if (!isPlainObject(record)) return false;
    if (!record.owner || !foreground) return true;
    const owner = /** @type {Record<string, any>} */ (record.owner);
    if (owner.pid != null && foreground.pid != null && owner.pid !== foreground.pid) {
      return false;
    }
    if (owner.name != null && owner.name !== "" && !matchesForegroundName(owner.name, foreground)) {
      return false;
    }
    return true;
  });

  if (eligible.length === 0) return null;

  const roots = eligible.filter((record) => record.id == null || record.id === "");
  const candidates = roots.length ? roots : eligible;
  let best = /** @type {Record<string, any>} */ (candidates[0]);
  let bestUrgency = STATUS_URGENCY[/** @type {keyof typeof STATUS_URGENCY} */ (best.state)] ?? 0;
  let bestTime = parseTimestampMs(best.updated_at);

  for (let i = 1; i < candidates.length; i += 1) {
    const candidate = /** @type {Record<string, any>} */ (candidates[i]);
    const urgency = STATUS_URGENCY[/** @type {keyof typeof STATUS_URGENCY} */ (candidate.state)] ?? 0;
    const time = parseTimestampMs(candidate.updated_at);
    if (urgency > bestUrgency || (urgency === bestUrgency && time > bestTime)) {
      best = candidate;
      bestUrgency = urgency;
      bestTime = time;
    }
  }

  return {
    state: typeof best.state === "string" ? best.state : "unknown",
    updatedAt: typeof best.updated_at === "string" ? best.updated_at : null,
    record: best,
  };
}

/**
 * Derive a single `AgentObservation` (or `null` when no agent runs in the foreground)
 * from one set of `program_status`, `process`, and `title` replies plus the host clock.
 *
 * @param {{
 *   programStatus: any,
 *   process: any,
 *   title?: string | undefined,
 *   hostNowMs: number,
 * }} input
 * @returns {AgentObservation | null}
 */
export function buildStatusObservation({ programStatus, process: proc, title, hostNowMs }) {
  const fg = isPlainObject(proc?.foreground) ? proc.foreground : null;
  const hasLastExit = proc?.last_exit !== null && proc?.last_exit !== undefined;

  if (!fg || hasLastExit || isShellForeground(proc)) {
    return null;
  }

  const records = Array.isArray(programStatus)
    ? programStatus
    : Array.isArray(programStatus?.records)
      ? programStatus.records
      : Array.isArray(programStatus?.statuses)
        ? programStatus.statuses
        : [];

  const selected = selectProgramStatus(records, fg);

  const rawApp =
    (typeof fg.name === "string" && fg.name) ||
    (typeof fg.argv0 === "string" && exeBasename(fg.argv0)) ||
    (typeof fg.command === "string" && exeBasename(fg.command)) ||
    (Array.isArray(fg.argv) && typeof fg.argv[0] === "string" && exeBasename(fg.argv[0])) ||
    undefined;
  const app = typeof rawApp === "string" && rawApp.length > 0 ? rawApp : undefined;

  if (selected !== null) {
    /** @type {DriverState} */
    const state = VALID_DRIVER_STATES.has(selected.state)
      ? /** @type {DriverState} */ (selected.state)
      : "unknown";
    const activeAt = truncateToWholeSecond(selected.updatedAt);
    const changedAt = activeAt;

    const activeMs = activeAt ? Date.parse(activeAt) : 0;
    const flooredNowMs = Math.max(hostNowMs, activeMs);
    const nowIso = truncateToWholeSecond(flooredNowMs) ?? new Date(flooredNowMs).toISOString();

    /** @type {AgentObservation} */
    const obs = { state, changedAt, activeAt, now: nowIso };
    if (title !== undefined) obs.title = title;
    if (app !== undefined) obs.app = app;
    return obs;
  }

  const nowIso = truncateToWholeSecond(hostNowMs) ?? new Date(hostNowMs).toISOString();
  /** @type {AgentObservation} */
  const obs = {
    state: "unknown",
    changedAt: null,
    activeAt: null,
    now: nowIso,
  };
  if (title !== undefined) obs.title = title;
  if (app !== undefined) obs.app = app;
  return obs;
}

/**
 * @param {string} p
 * @returns {boolean}
 */
function isAbsolutePath(p) {
  return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p);
}

/**
 * @param {string} p
 * @returns {boolean}
 */
function isWindowsPath(p) {
  return /^[A-Za-z]:[\\/]/.test(p);
}

/**
 * Convert a host file path into a Rex `cp` remote target string.
 *
 * @param {string} hostPath
 * @returns {string}
 */
export function formatRexRemotePath(hostPath) {
  if (typeof hostPath !== "string" || hostPath.length === 0) {
    throw new LaneError("error", "put requires a non-empty hostPath");
  }
  if (/^[A-Za-z]:[\\/]/.test(hostPath)) {
    return `:/${hostPath.replace(/\\/g, "/")}`;
  }
  return `:${hostPath}`;
}

/**
 * @param {Record<string, string> | undefined} baseEnv
 * @param {Record<string, string> | undefined} paneEnv
 * @returns {Record<string, string>}
 */
function mergeEnv(baseEnv, paneEnv) {
  /** @type {Record<string, string>} */
  const merged = {};
  if (isPlainObject(baseEnv)) {
    for (const [k, v] of Object.entries(baseEnv)) {
      if (typeof v === "string") merged[k] = v;
    }
  }
  if (isPlainObject(paneEnv)) {
    for (const [k, v] of Object.entries(paneEnv)) {
      if (typeof v === "string") merged[k] = v;
    }
  }
  return merged;
}

/**
 * @param {number | undefined} percentage
 * @returns {number}
 */
function ratioFromPercentage(percentage) {
  if (typeof percentage === "number" && Number.isFinite(percentage) && percentage >= 1 && percentage <= 100) {
    return Math.min(0.95, Math.max(0.05, Number((1 - percentage / 100).toFixed(4))));
  }
  return 0.5;
}

/**
 * @param {Pane} pane
 * @param {{ cwd?: string, env?: Record<string, string>, apiRevision?: number | null }} opts
 * @returns {Record<string, unknown>}
 */
function buildPaneBlock(pane, { cwd, env, apiRevision = null }) {
  const mergedEnv = mergeEnv(env, pane.env);
  const envEntries = Object.entries(mergedEnv);
  const hasEnv = envEntries.length > 0;
  const supportsNativeEnv = apiRevision === null || apiRevision >= 31;
  const winPath = Boolean((typeof cwd === "string" && isWindowsPath(cwd)) || (pane.argv?.[0] && isWindowsPath(pane.argv[0])));

  /** @type {Record<string, unknown>} */
  const options = {};
  if (typeof cwd === "string" && cwd.length > 0) {
    options.cwd = cwd;
  }

  if (Array.isArray(pane.argv) && pane.argv.length > 0) {
    if (isAbsolutePath(pane.argv[0])) {
      options.shell = SHELL_NONE;
      options.login = false;
    }
    if (hasEnv && !supportsNativeEnv && !winPath) {
      options.command = ["env", ...envEntries.map(([k, v]) => `${k}=${v}`), ...pane.argv];
    } else {
      options.command = [...pane.argv];
      if (hasEnv && (supportsNativeEnv || winPath)) {
        options.env = mergedEnv;
      }
    }
    options.exit = { on_completion: true };
  } else {
    options.exit = { on_completion: false };
    if (hasEnv && supportsNativeEnv) {
      options.env = mergedEnv;
    }
  }

  /** @type {Record<string, unknown>} */
  const block = { flavor: TERMINAL_FLAVOR, options };
  if (typeof pane.name === "string" && pane.name.length > 0) {
    block.label = pane.name;
  }
  return block;
}

/**
 * Build a Rex recursive window layout tree and its in-order pane index mapping.
 *
 * @param {Pane[]} panes
 * @param {{ cwd?: string, env?: Record<string, string>, apiRevision?: number | null }} [opts]
 * @returns {{ layout: Record<string, unknown>, layoutOrder: number[] }}
 */
export function buildWindowLayout(panes, opts = {}) {
  if (!Array.isArray(panes) || panes.length === 0) {
    throw new LaneError("error", "window requires at least one pane");
  }

  /**
   * @typedef {{ kind: "leaf", paneIndex: number, block: Record<string, unknown> }
   *   | { kind: "split", direction: "horizontal" | "vertical", ratio: number, before: LayoutNode, after: LayoutNode }} LayoutNode
   */

  /** @type {LayoutNode} */
  let root = {
    kind: "leaf",
    paneIndex: 0,
    block: buildPaneBlock(panes[0], opts),
  };

  /** @type {Map<number, { parent: Extract<LayoutNode, { kind: "split" }> | null, side: "before" | "after" | null, node: Extract<LayoutNode, { kind: "leaf" }> }>} */
  const leafSlots = new Map();
  leafSlots.set(0, { parent: null, side: null, node: root });
  let lastAddedIndex = 0;

  for (let i = 1; i < panes.length; i += 1) {
    const pane = panes[i];
    if (pane.split !== "horizontal" && pane.split !== "vertical") {
      continue;
    }
    const targetIdx =
      typeof pane.target === "number" && Number.isInteger(pane.target) && leafSlots.has(pane.target)
        ? pane.target
        : lastAddedIndex;
    const targetSlot = leafSlots.get(targetIdx);
    if (!targetSlot) continue;

    /** @type {Extract<LayoutNode, { kind: "leaf" }>} */
    const newLeaf = {
      kind: "leaf",
      paneIndex: i,
      block: buildPaneBlock(pane, opts),
    };
    /** @type {Extract<LayoutNode, { kind: "split" }>} */
    const splitNode = {
      kind: "split",
      direction: pane.split,
      ratio: ratioFromPercentage(pane.percentage),
      before: targetSlot.node,
      after: newLeaf,
    };

    if (targetSlot.parent === null) {
      root = splitNode;
    } else if (targetSlot.side === "before") {
      targetSlot.parent.before = splitNode;
    } else {
      targetSlot.parent.after = splitNode;
    }

    leafSlots.set(targetIdx, { parent: splitNode, side: "before", node: targetSlot.node });
    leafSlots.set(i, { parent: splitNode, side: "after", node: newLeaf });
    lastAddedIndex = i;
  }

  /** @type {number[]} */
  const layoutOrder = [];

  /**
   * @param {LayoutNode} node
   * @returns {Record<string, unknown>}
   */
  function serialize(node) {
    if (node.kind === "leaf") {
      layoutOrder.push(node.paneIndex);
      return { block: node.block };
    }
    return {
      split: {
        direction: node.direction,
        ratio: node.ratio,
        before: serialize(node.before),
        after: serialize(node.after),
      },
    };
  }

  return { layout: serialize(root), layoutOrder };
}

/**
 * @param {string | Date | number | null | undefined} input
 * @returns {string | null}
 */
function truncateToWholeSecond(input) {
  let ms;
  if (input instanceof Date) {
    ms = input.getTime();
  } else if (typeof input === "number") {
    ms = input;
  } else if (typeof input === "string" && input.length > 0) {
    ms = Date.parse(input);
  } else {
    return null;
  }
  if (!Number.isFinite(ms)) return null;
  return new Date(Math.floor(ms / 1000) * 1000).toISOString();
}

/**
 * @param {Record<string, any> | null} proc
 * @returns {boolean}
 */
function isShellForeground(proc) {
  if (!proc || !isPlainObject(proc.foreground)) return false;
  const fg = proc.foreground;
  const fgName = normalizeExeName(
    (typeof fg.name === "string" && fg.name) ||
      (typeof fg.argv0 === "string" && fg.argv0) ||
      (typeof fg.command === "string" && fg.command) ||
      (Array.isArray(fg.argv) && typeof fg.argv[0] === "string" && fg.argv[0]) ||
      "",
  );
  if (!fgName) return false;
  return SHELL_NAMES.has(fgName) || LOGIN_WRAPPERS.has(fgName);
}

/**
 * @param {TransportResult} res
 * @returns {boolean}
 */
function isConnectionError(res) {
  if (res.spawnError) return true;
  if (res.timedOut) return true;
  if (res.code === 4) return true;
  if (res.code === 3) return false;
  const msg = `${res.stderr ?? ""}\n${res.stdout ?? ""}`;
  return /connecting to rex server|no such host|connection refused|unreachable|dial (?:tcp|unix)|operation timed out|i\/o timeout|context deadline exceeded|server is not running|autostart|failed to connect|handshake|ssh:/i.test(
    msg,
  );
}

/**
 * @param {TransportResult} res
 * @returns {boolean}
 */
function isNotFoundError(res) {
  if (isConnectionError(res)) return false;
  if (res.code === 3) return true;
  const msg = `${res.stderr ?? ""}\n${res.stdout ?? ""}`;
  return /not[ _-]?found|session_not_found|window_not_found|block_not_found|no such (?:session|window|block)|unknown (?:session|window|block)|does not exist/i.test(
    msg,
  );
}

/**
 * @param {TransportResult} res
 * @returns {boolean}
 */
function isMissingParentDirError(res) {
  if (isConnectionError(res)) return false;
  const msg = `${res.stderr ?? ""}\n${res.stdout ?? ""}`;
  return /no such file or directory|cannot find the path|not found|does not exist|enoent/i.test(msg);
}

/**
 * @param {TransportResult} res
 * @returns {boolean}
 */
function isNoSessionError(res) {
  if (isConnectionError(res)) return false;
  const msg = `${res.stderr ?? ""}\n${res.stdout ?? ""}`;
  return /has no session|no session to hold/i.test(msg);
}

/**
 * @param {any} data
 */
function extractWhoamiFields(data) {
  const server = isPlainObject(data?.server) ? data.server : data ?? {};
  const location = isPlainObject(data?.location) ? data.location : data ?? {};
  return {
    apiRevision:
      typeof server.api_revision === "number"
        ? server.api_revision
        : typeof data?.api_revision === "number"
          ? data.api_revision
          : null,
    bootOrInstanceId:
      server.boot_id ??
      data?.boot_id ??
      server.instance_id ??
      data?.instance_id ??
      null,
    sessionId: typeof location.session_id === "string" && location.session_id ? location.session_id : null,
    windowId: typeof location.window_id === "string" && location.window_id ? location.window_id : null,
    blockId: typeof location.block_id === "string" && location.block_id ? location.block_id : null,
  };
}

/**
 * @param {any} parsed
 * @returns {Array<Record<string, any>> | null}
 */
function extractSessionsList(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (isPlainObject(parsed) && Array.isArray(parsed.sessions)) return parsed.sessions;
  return null;
}

/**
 * @param {any} sessionJson
 * @returns {Array<Record<string, any>>}
 */
function extractWindowsList(sessionJson) {
  if (!isPlainObject(sessionJson)) return [];
  if (Array.isArray(sessionJson.windows)) return sessionJson.windows;
  if (Array.isArray(sessionJson.initial_windows)) return sessionJson.initial_windows;
  return [];
}

/**
 * @param {any} win
 * @returns {string[]}
 */
function extractBlockIdsFromWindow(win) {
  if (!isPlainObject(win)) return [];
  if (Array.isArray(win.block_ids) && win.block_ids.length > 0) {
    return win.block_ids.filter((id) => typeof id === "string" && id.length > 0);
  }
  if (Array.isArray(win.blocks) && win.blocks.length > 0) {
    return win.blocks
      .map((b) => (typeof b === "string" ? b : b?.block_id ?? b?.id))
      .filter((id) => typeof id === "string" && id.length > 0);
  }
  if (Array.isArray(win.layers)) {
    /** @type {string[]} */
    const ids = [];
    for (const layer of win.layers) {
      if (!Array.isArray(layer?.blocks)) continue;
      for (const b of layer.blocks) {
        const id = typeof b === "string" ? b : b?.block_id ?? b?.id;
        if (typeof id === "string" && id.length > 0) ids.push(id);
      }
    }
    if (ids.length > 0) return ids;
  }
  if (typeof win.focused_block_id === "string" && win.focused_block_id.length > 0) {
    return [win.focused_block_id];
  }
  return [];
}

/**
 * @param {string | null} host
 * @param {string} sessionId
 * @param {string} windowId
 * @param {Record<string, any>} win
 * @param {string} [resolvedFocus]
 */
function encodeInspectedWindowRef(host, sessionId, windowId, win, resolvedFocus) {
  const blockIds = extractBlockIdsFromWindow(win);
  const focus = [win.focused_block_id, resolvedFocus].find((id) => blockIds.includes(id));
  return encodeRef({
    v: 1,
    kind: "window",
    host,
    sessionId,
    windowId,
    blockId: focus ?? blockIds[0] ?? null,
    ...(blockIds.length > 0 ? { blockIds } : {}),
  });
}

/**
 * @param {any} parsed
 * @returns {Record<string, any> | null}
 */
function extractTargetResolveHit(parsed) {
  if (!isPlainObject(parsed)) return null;
  if (Array.isArray(parsed.results) && parsed.results.length > 0) {
    const first = parsed.results[0];
    if (first?.status === "resolved" && isPlainObject(first.target)) {
      return first.target;
    }
    return null;
  }
  if (parsed.session_id || parsed.window_id || parsed.block_id || parsed.id) {
    return parsed;
  }
  return null;
}

/**
 * @param {string} value
 * @returns {string}
 */
function posixSingleQuote(value) {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * @param {Record<string, string>} envMap
 * @param {string} command
 * @returns {string}
 */
function prefixPosixEnvExports(envMap, command) {
  const entries = Object.entries(envMap);
  if (entries.length === 0) return command;
  const assigns = entries
    .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
    .map(([k, v]) => `${k}=${posixSingleQuote(v)}`);
  if (assigns.length === 0) return command;
  return `export ${assigns.join(" ")}; ${command}`;
}

/**
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
function defaultSleep(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * @param {{ rexBin: string, env: Record<string, string | undefined>, commandTimeoutMs: number }} opts
 * @returns {RexTransport}
 */
function createDefaultTransport({ rexBin, env, commandTimeoutMs }) {
  /**
   * @param {string[]} args
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [runOpts]
   * @returns {Promise<TransportResult>}
   */
  function run(args, runOpts = {}) {
    const timeoutMs = runOpts.timeoutMs ?? commandTimeoutMs;
    const signal = runOpts.signal;
    return new Promise((resolveRun) => {
      if (signal?.aborted) {
        resolveRun({ code: 143, stdout: "", stderr: "aborted", timedOut: false });
        return;
      }
      let child;
      try {
        child = spawn(rexBin, args, {
          env,
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        resolveRun({ code: 127, stdout: "", stderr: message, timedOut: false, spawnError: message });
        return;
      }

      /** @type {Buffer[]} */
      const outChunks = [];
      /** @type {Buffer[]} */
      const errChunks = [];
      let settled = false;
      let timedOut = false;

      const killChild = () => {
        try {
          child.kill("SIGTERM");
        } catch {}
        const hard = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {}
        }, 400);
        hard.unref?.();
      };

      const onAbort = () => killChild();
      signal?.addEventListener("abort", onAbort, { once: true });

      /** @type {ReturnType<typeof setTimeout> | null} */
      let timer = null;
      if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          killChild();
        }, timeoutMs);
        timer.unref?.();
      }

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        signal?.removeEventListener("abort", onAbort);
      };

      child.stdout?.on("data", (chunk) => outChunks.push(chunk));
      child.stderr?.on("data", (chunk) => errChunks.push(chunk));

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        const stderr = Buffer.concat(errChunks).toString("utf8");
        resolveRun({
          code: 127,
          stdout: Buffer.concat(outChunks).toString("utf8"),
          stderr: stderr ? `${stderr}\n${err.message}` : err.message,
          timedOut,
          spawnError: err.message,
        });
      });

      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveRun({
          code: code ?? (timedOut ? 124 : 1),
          stdout: Buffer.concat(outChunks).toString("utf8"),
          stderr: Buffer.concat(errChunks).toString("utf8"),
          timedOut,
        });
      });
    });
  }

  /**
   * @param {string[]} args
   * @param {{ signal?: AbortSignal }} [streamOpts]
   * @returns {TransportStream}
   */
  function spawnStream(args, streamOpts = {}) {
    /** @type {Array<(line: string) => void>} */
    const lineListeners = [];
    /** @type {Array<(code: number, stderr: string) => void>} */
    const closeListeners = [];
    let closed = false;
    let buffer = "";
    let stderr = "";

    const notifyClose = (code, errText) => {
      if (closed) return;
      closed = true;
      if (buffer.trim()) {
        const tail = buffer.trim();
        buffer = "";
        for (const fn of lineListeners) fn(tail);
      }
      for (const fn of closeListeners) fn(code, errText);
    };

    let child = null;
    try {
      child = spawn(rexBin, args, {
        env,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      queueMicrotask(() => notifyClose(127, msg));
    }

    const kill = () => {
      if (!child) return;
      try {
        child.kill("SIGTERM");
      } catch {}
      const hard = setTimeout(() => {
        try {
          child?.kill("SIGKILL");
        } catch {}
      }, 300);
      hard.unref?.();
    };

    const signal = streamOpts.signal;
    if (signal) {
      if (signal.aborted) {
        kill();
      } else {
        signal.addEventListener("abort", kill, { once: true });
      }
    }

    if (child) {
      child.stdout?.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        let nl = buffer.indexOf("\n");
        while (nl !== -1) {
          const line = buffer.slice(0, nl).replace(/\r$/, "");
          buffer = buffer.slice(nl + 1);
          for (const fn of lineListeners) fn(line);
          nl = buffer.indexOf("\n");
        }
      });

      child.stderr?.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });

      child.on("error", (err) => {
        signal?.removeEventListener("abort", kill);
        notifyClose(127, stderr ? `${stderr}\n${err.message}` : err.message);
      });

      child.on("close", (code) => {
        signal?.removeEventListener("abort", kill);
        notifyClose(code ?? 0, stderr);
      });
    }

    return {
      onLine(fn) {
        lineListeners.push(fn);
      },
      onClose(fn) {
        closeListeners.push(fn);
      },
      kill,
    };
  }

  return { run, spawnStream };
}

/**
 * Create the Rex multiplexer driver.
 *
 * @param {{
 *   transport?: RexTransport,
 *   env?: Record<string, string | undefined>,
 *   now?: () => Date,
 *   sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
 *   existsLocal?: (path: string) => boolean,
 *   defaultSession?: string | null,
 *   execNodeBin?: string,
 *   timings?: Partial<typeof DEFAULT_TIMINGS>,
 * }} [deps]
 * @returns {LaneDriver}
 */
export function createDriver(deps = {}) {
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? defaultSleep;
  const existsLocal = deps.existsLocal ?? existsSync;
  const defaultSession = typeof deps.defaultSession === "string" && deps.defaultSession.length > 0
    ? deps.defaultSession
    : null;
  const timings = { ...DEFAULT_TIMINGS, ...(deps.timings ?? {}) };
  const rexBin = typeof env.REX_BIN_DIR === "string" && env.REX_BIN_DIR.trim().length > 0
    ? join(env.REX_BIN_DIR.trim(), "rex")
    : "rex";
  const transport = deps.transport ?? createDefaultTransport({
    rexBin,
    env,
    commandTimeoutMs: timings.commandTimeoutMs,
  });

  /** @type {Map<string, number>} */
  const apiRevisionCache = new Map();
  /** @type {Set<string>} */
  const shortBlockMethodHosts = new Set();
  /** @type {Map<string, number>} */
  const remoteClockOffsetCache = new Map();
  /** @type {Map<string, string>} */
  const workingSessionCache = new Map();
  /** @type {Map<string, Set<string>>} */
  const temporarySessionsByHost = new Map();
  const TEMP_SESSION_PREFIX = "lane-tmp-";
  const TEMP_SESSION_RE = /^lane-tmp-[0-9a-f]{8}$/;

  /**
   * @param {string | null} host
   * @param {string} sessionId
   */
  function trackTemporarySession(host, sessionId) {
    const key = hostKey(host);
    let set = temporarySessionsByHost.get(key);
    if (!set) {
      set = new Set();
      temporarySessionsByHost.set(key, set);
    }
    set.add(sessionId);
  }

  /**
   * @param {string | null} host
   * @param {string} sessionId
   */
  function untrackTemporarySession(host, sessionId) {
    const key = hostKey(host);
    const set = temporarySessionsByHost.get(key);
    if (!set) return;
    set.delete(sessionId);
    if (set.size === 0) {
      temporarySessionsByHost.delete(key);
    }
  }

  /**
   * @param {string | null} host
   * @param {Record<string, any>} session
   * @returns {boolean}
   */
  function isTemporarySession(host, session) {
    const id = session?.session_id ?? session?.id;
    const label = session?.label ?? session?.name ?? "";
    if (typeof label === "string" && TEMP_SESSION_RE.test(label)) {
      return true;
    }
    const set = temporarySessionsByHost.get(hostKey(host));
    return typeof id === "string" && Boolean(set?.has(id));
  }

  /**
   * @param {string | null} host
   * @param {{ sessionId: string, temporary: boolean } | null | undefined} working
   * @returns {Promise<void>}
   */
  async function releaseTemporarySession(host, working) {
    if (!working?.temporary) return;
    const key = hostKey(host);
    if (workingSessionCache.get(key) === working.sessionId) {
      workingSessionCache.delete(key);
    }
    try {
      const res = await runRex(host, ["kill", working.sessionId]);
      if (res.code !== 0 && !isNotFoundError(res)) {
        await runRex(host, ["kill", working.sessionId]);
      }
    } catch {}
    untrackTemporarySession(host, working.sessionId);
  }

  /**
   * @param {string | null} host
   * @returns {string}
   */
  function hostKey(host) {
    return host ?? "";
  }

  /**
   * @param {string | null} host
   * @returns {string}
   */
  function jsBinFor(host) {
    if (typeof deps.execNodeBin === "string" && deps.execNodeBin.length > 0) {
      return deps.execNodeBin;
    }
    return host === null ? process.execPath : "node";
  }

  /**
   * @param {string | null} host
   * @param {string[]} args
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [opts]
   * @returns {Promise<TransportResult>}
   */
  function runRex(host, args, opts = {}) {
    return transport.run(rexArgs(host, args), opts);
  }

  /**
   * @param {string | null} host
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<ReturnType<typeof extractWhoamiFields> | null>}
   */
  async function readWhoami(host, opts = {}) {
    const res = await runRex(host, ["whoami", "--json"], opts);
    if (res.code !== 0) return null;
    const parsed = tryParseJson(res.stdout);
    if (!parsed) return null;
    const fields = extractWhoamiFields(parsed);
    if (fields.apiRevision !== null) {
      apiRevisionCache.set(hostKey(host), fields.apiRevision);
    }
    return fields;
  }

  /**
   * @param {string | null} host
   * @returns {Promise<number | null>}
   */
  async function resolveApiRevision(host) {
    const key = hostKey(host);
    if (apiRevisionCache.has(key)) {
      return apiRevisionCache.get(key) ?? null;
    }
    const info = await readWhoami(host);
    return info?.apiRevision ?? null;
  }

  /**
   * @param {string | null} host
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<Array<Record<string, any>>>}
   */
  async function listSessions(host, opts = {}) {
    const res = await runRex(host, ["ls", "--json"], opts);
    if (res.code !== 0) {
      throw new LaneError("error", `rex ls failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
    }
    const list = extractSessionsList(tryParseJson(res.stdout));
    if (!list) {
      throw new LaneError("error", "rex ls returned invalid JSON");
    }
    const key = hostKey(host);
    const hasLocalBlock =
      host === null && typeof env.REX_BLOCK === "string" && env.REX_BLOCK.trim().length > 0;
    if (defaultSession === null && !hasLocalBlock) {
      const first = list.find(
        (s) =>
          !isTemporarySession(host, s) &&
          typeof (s?.session_id ?? s?.id) === "string" &&
          (s?.session_id ?? s?.id).length > 0,
      );
      const firstId = first ? (first.session_id ?? first.id) : null;
      if (firstId) {
        workingSessionCache.set(key, firstId);
      } else {
        workingSessionCache.delete(key);
      }
    }
    return list;
  }

  /**
   * @param {string | null} host
   * @param {string} sessionId
   * @returns {Promise<Record<string, any> | null>}
   */
  async function inspectSession(host, sessionId) {
    const res = await runRex(host, ["session", "inspect", sessionId, "--json"]);
    if (res.code !== 0) {
      if (isNotFoundError(res)) return null;
      throw new LaneError(
        "error",
        `rex session inspect failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`,
      );
    }
    return tryParseJson(res.stdout);
  }

  /**
   * @param {string | null} host
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<string | null>}
   */
  async function resolveDefaultSessionId(host, opts = {}) {
    if (!defaultSession) return null;
    if (defaultSession.startsWith("session:")) return defaultSession;
    const sessions = await listSessions(host, opts);
    const match = sessions.find(
      (s) => (s?.session_id ?? s?.id) === defaultSession || (s?.label ?? s?.name) === defaultSession,
    );
    return match ? (match.session_id ?? match.id ?? defaultSession) : defaultSession;
  }

  /**
   * @param {string | null} host
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<{ sessionId: string, temporary: boolean }>}
   */
  async function ensureWorkingSession(host, opts = {}) {
    if (opts.signal?.aborted) {
      throw new LaneError("error", "exec aborted");
    }
    const key = hostKey(host);
    const isLabelDefaultSession = defaultSession !== null && !defaultSession.startsWith("session:");
    if (!isLabelDefaultSession && !opts.bypassCache) {
      const cached = workingSessionCache.get(key);
      if (cached) {
        return { sessionId: cached, temporary: false, fromCache: true };
      }
    }
    const resolvedDefault = await resolveDefaultSessionId(host, opts);
    if (resolvedDefault) {
      if (!isLabelDefaultSession) {
        workingSessionCache.set(key, resolvedDefault);
      }
      return { sessionId: resolvedDefault, temporary: false, fromCache: false };
    }
    if (host === null && typeof env.REX_BLOCK === "string" && env.REX_BLOCK.trim().length > 0) {
      const who = await readWhoami(null, opts);
      if (who?.sessionId) {
        workingSessionCache.set(key, who.sessionId);
        return { sessionId: who.sessionId, temporary: false, fromCache: false };
      }
    }
    const sessions = await listSessions(host, opts);
    if (opts.signal?.aborted) {
      throw new LaneError("error", "exec aborted");
    }
    for (const s of sessions) {
      if (isTemporarySession(host, s)) continue;
      const id = s?.session_id ?? s?.id;
      if (typeof id === "string" && id.length > 0) {
        workingSessionCache.set(key, id);
        return { sessionId: id, temporary: false, fromCache: false };
      }
    }
    const tempLabel = `${TEMP_SESSION_PREFIX}${randomBytes(4).toString("hex")}`;
    const created = await runRex(
      host,
      ["api", "call", "session.create", JSON.stringify({ label: tempLabel })],
      opts,
    );
    const createdJson = tryParseJson(created.stdout);
    const createdId = createdJson?.session_id ?? createdJson?.id ?? null;
    if (created.code !== 0 || typeof createdId !== "string" || createdId.length === 0) {
      throw new LaneError(
        "error",
        `failed to create temporary Rex session (${created.code}): ${created.stderr.trim() || created.stdout.trim()}`,
      );
    }
    trackTemporarySession(host, createdId);
    return { sessionId: createdId, temporary: true, fromCache: false };
  }

  /**
   * Call a terminal block method, falling back from qualified (`com.superlogical.terminal.<name>`)
   * to short method names (`<name>`) on Rex servers that expose short block method names (e.g. API rev 37+).
   *
   * @param {string | null} host
   * @param {string} sessionId
   * @param {string} blockId
   * @param {string} method
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<TransportResult & { parsed: any }>}
   */
  async function callBlockMethod(host, sessionId, blockId, method, opts = {}) {
    const key = hostKey(host);
    const shortName = method.includes(".") ? method.slice(method.lastIndexOf(".") + 1) : method;
    const primary = shortBlockMethodHosts.has(key) ? shortName : method;
    let res = await runRex(host, ["block", "call", "-s", sessionId, "-b", blockId, primary], opts);
    if (
      res.code !== 0 &&
      !opts.signal?.aborted &&
      primary !== shortName &&
      /has no method|unknown method/i.test(`${res.stderr}\n${res.stdout}`)
    ) {
      const retry = await runRex(host, ["block", "call", "-s", sessionId, "-b", blockId, shortName], opts);
      if (retry.code === 0 || !/has no method|unknown method/i.test(`${retry.stderr}\n${retry.stdout}`)) {
        shortBlockMethodHosts.add(key);
        res = retry;
      }
    }
    return { ...res, parsed: tryParseJson(res.stdout) };
  }

  /**
   * @param {string | null} host
   * @param {string} sessionId
   * @param {string} blockId
   * @param {string} runText
   * @param {Record<string, string>} mergedEnv
   * @param {number | null} apiRevision
   */
  async function typePaneRun(host, sessionId, blockId, runText, mergedEnv, apiRevision) {
    const deadline = Date.now() + timings.readyTimeoutMs;
    /** @type {string | null} */
    let shellName = null;
    /** @type {string | null} */
    let childNameSeen = null;

    while (true) {
      const procRes = await callBlockMethod(host, sessionId, blockId, "com.superlogical.terminal.process");
      if (procRes.code === 0 && isPlainObject(procRes.parsed)) {
        const fg = procRes.parsed.foreground;
        const child = procRes.parsed.child;
        const fgName = isPlainObject(fg)
          ? (typeof fg.name === "string" && fg.name) ||
            (typeof fg.argv0 === "string" && fg.argv0) ||
            null
          : null;
        const childName = isPlainObject(child)
          ? (typeof child.name === "string" && child.name) ||
            (typeof child.argv0 === "string" && child.argv0) ||
            null
          : null;
        if (childName) {
          childNameSeen = childName;
        }
        const fgNorm = normalizeExeName(fgName);
        const childNorm = normalizeExeName(childName);

        if (fgNorm && SHELL_NAMES.has(fgNorm)) {
          shellName = fgName;
          break;
        }
        if (childNorm && SHELL_NAMES.has(childNorm)) {
          shellName = childName;
          if (!fgNorm) {
            break;
          }
        } else if (fgNorm && !LOGIN_WRAPPERS.has(fgNorm)) {
          shellName = fgName;
          break;
        } else if (childNorm && !LOGIN_WRAPPERS.has(childNorm)) {
          shellName = childName;
          break;
        }
      }
      if (Date.now() >= deadline) break;
      await sleep(timings.readyPollMs);
    }

    let commandText = runText;
    if (apiRevision !== null && apiRevision < 31 && Object.keys(mergedEnv).length > 0) {
      commandText = prefixPosixEnvExports(mergedEnv, commandText);
    }
    const wrappedForLoginExec = wrapPosixLoginExec(commandText, shellName, childNameSeen);
    const finalText = wrapForNonPosixShell(wrappedForLoginExec, shellName);

    const sendRes = await runRex(host, ["send", "-s", sessionId, "-b", blockId, "--", finalText]);
    if (sendRes.code !== 0) {
      throw new LaneError(
        "error",
        `failed to send run command (${sendRes.code}): ${sendRes.stderr.trim() || sendRes.stdout.trim()}`,
      );
    }
    const keyRes = await runRex(host, ["send-key", "-s", sessionId, "-b", blockId, "--", "enter"]);
    if (keyRes.code !== 0) {
      throw new LaneError(
        "error",
        `failed to submit run command (${keyRes.code}): ${keyRes.stderr.trim() || keyRes.stdout.trim()}`,
      );
    }
  }

  /**
   * @param {string | null} host
   * @param {Array<Record<string, any>>} sessions
   * @returns {Promise<string[]>}
   */
  async function orderSessionIds(host, sessions) {
    /** @type {string[]} */
    const ordered = [];
    /** @type {Set<string>} */
    const seen = new Set();
    const pushId = (id) => {
      if (typeof id === "string" && id.length > 0 && !seen.has(id)) {
        seen.add(id);
        ordered.push(id);
      }
    };

    const resolvedDefault = await resolveDefaultSessionId(host);
    if (resolvedDefault) pushId(resolvedDefault);
    if (host === null && typeof env.REX_BLOCK === "string" && env.REX_BLOCK.trim().length > 0) {
      const who = await readWhoami(null);
      if (who?.sessionId) pushId(who.sessionId);
    }
    for (const s of sessions) {
      pushId(s?.session_id ?? s?.id);
    }
    return ordered;
  }

  /**
   * Best-effort client focus for a session; headless servers without a GUI client ignore failures.
   *
   * @param {string | null} host
   * @param {string} sessionId
   */
  async function selectSessionOnClient(host, sessionId) {
    try {
      await runRex(host, ["do", "session.select", "--args", JSON.stringify({ session_id: sessionId })]);
    } catch {}
  }

  /**
   * @param {string | null} host
   * @param {unknown} serverTimestamp
   * @param {number} [localRefMs]
   */
  function recordRemoteClockSample(host, serverTimestamp, localRefMs = now().getTime()) {
    if (host === null || typeof serverTimestamp !== "string" || serverTimestamp.length === 0) return;
    const parsed = Date.parse(serverTimestamp);
    if (!Number.isFinite(parsed)) return;
    remoteClockOffsetCache.set(hostKey(host), parsed - localRefMs);
  }

  /**
   * @param {string} host
   * @param {string} sessionId
   * @param {AbortSignal} [signal]
   * @returns {Promise<number>}
   */
  async function measureRemoteClockOffset(host, sessionId, signal) {
    const key = hostKey(host);
    if (remoteClockOffsetCache.has(key)) {
      return remoteClockOffsetCache.get(key) ?? 0;
    }

    const t0 = now().getTime();
    const probeAc = new AbortController();
    let cancelProbe = () => {};
    const onParentAbort = () => {
      probeAc.abort();
      cancelProbe();
    };
    signal?.addEventListener("abort", onParentAbort, { once: true });

    let measuredOffset = null;
    try {
      measuredOffset = await new Promise((resolveProbe) => {
        let settled = false;
        let stream = null;
        const done = (val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try {
            stream?.kill();
          } catch {}
          resolveProbe(val);
        };
        cancelProbe = () => done(null);

        const timer = setTimeout(() => done(null), timings.clockProbeTimeoutMs);
        timer.unref?.();

        if (signal?.aborted) {
          done(null);
          return;
        }

        stream = transport.spawnStream(rexArgs(host, ["events", "-s", sessionId, "--json"]), {
          signal: probeAc.signal,
        });
        stream.onLine((line) => {
          const evt = tryParseJson(line);
          if (!isPlainObject(evt)) return;
          const inner =
            evt.type === "session_event" && isPlainObject(evt.payload?.event)
              ? /** @type {Record<string, any>} */ (evt.payload.event)
              : evt;
          const ts =
            inner?.payload?.connected_at ??
            evt?.payload?.connected_at ??
            evt?.connected_at ??
            inner?.payload?.timestamp ??
            evt?.timestamp ??
            null;
          if (typeof ts === "string") {
            const parsed = Date.parse(ts);
            if (Number.isFinite(parsed)) {
              const t1 = now().getTime();
              done(parsed - Math.round((t0 + t1) / 2));
            }
          }
        });
        stream.onClose(() => done(null));
      });
    } finally {
      probeAc.abort();
      signal?.removeEventListener("abort", onParentAbort);
    }

    if (measuredOffset === null && !signal?.aborted && !remoteClockOffsetCache.has(key)) {
      try {
        const execStart = now().getTime();
        const res = await execInternal(
          host,
          [jsBinFor(host), "-e", "process.stdout.write(String(Date.now()))"],
          { timeoutMs: timings.clockProbeTimeoutMs },
          signal,
        );
        const execEnd = now().getTime();
        const remoteMs = Number(res.stdout.trim());
        if (res.code === 0 && Number.isFinite(remoteMs) && remoteMs > 0) {
          measuredOffset = remoteMs - Math.round((execStart + execEnd) / 2);
        }
      } catch {}
    }

    if (measuredOffset !== null) {
      remoteClockOffsetCache.set(key, measuredOffset);
      return measuredOffset;
    }
    return remoteClockOffsetCache.get(key) ?? 0;
  }

  /**
   * @param {string | null} host
   * @param {string} sessionId
   * @param {unknown} serverNowRaw
   * @param {AbortSignal} [signal]
   * @returns {Promise<number>}
   */
  async function resolveHostNowMs(host, sessionId, serverNowRaw, signal) {
    if (typeof serverNowRaw === "string") {
      const serverMs = Date.parse(serverNowRaw);
      if (Number.isFinite(serverMs)) {
        recordRemoteClockSample(host, serverNowRaw);
        return serverMs;
      }
    }
    if (host === null) {
      return now().getTime();
    }
    const offset = await measureRemoteClockOffset(host, sessionId, signal);
    return now().getTime() + offset;
  }

  /**
   * @param {RexRef} ref
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<AgentObservation | null>}
   */
  async function readStatus(ref, opts = {}) {
    if (!ref.blockId) {
      return null;
    }

    const [psRes, procRes, titleRes] = await Promise.all([
      callBlockMethod(ref.host, ref.sessionId, ref.blockId, "com.superlogical.terminal.program_status", opts),
      callBlockMethod(ref.host, ref.sessionId, ref.blockId, "com.superlogical.terminal.process", opts),
      callBlockMethod(ref.host, ref.sessionId, ref.blockId, "com.superlogical.terminal.title", opts),
    ]);

    for (const r of [psRes, procRes, titleRes]) {
      if (r.code !== 0 && isConnectionError(r)) {
        throw new LaneError("error", `rex status failed (${r.code}): ${r.stderr.trim() || r.stdout.trim()}`);
      }
    }

    if (
      (psRes.code !== 0 && isNotFoundError(psRes)) ||
      (procRes.code !== 0 && isNotFoundError(procRes)) ||
      (titleRes.code !== 0 && isNotFoundError(titleRes))
    ) {
      return null;
    }

    if (procRes.code !== 0) {
      throw new LaneError(
        "error",
        `rex terminal.process failed (${procRes.code}): ${procRes.stderr.trim() || procRes.stdout.trim()}`,
      );
    }
    if (psRes.code !== 0) {
      throw new LaneError(
        "error",
        `rex terminal.program_status failed (${psRes.code}): ${psRes.stderr.trim() || psRes.stdout.trim()}`,
      );
    }

    if (!isPlainObject(procRes.parsed)) {
      throw new LaneError("error", "rex terminal.process returned invalid JSON");
    }
    if (psRes.parsed === null) {
      throw new LaneError("error", "rex terminal.program_status returned invalid JSON");
    }

    const proc = procRes.parsed;
    const fg = isPlainObject(proc.foreground) ? proc.foreground : null;
    const hasLastExit = proc.last_exit !== null && proc.last_exit !== undefined;

    if (!fg || hasLastExit || isShellForeground(proc)) {
      return null;
    }

    const serverNowRaw = psRes.parsed?.now ?? psRes.parsed?.server_time ?? null;
    const hostNowMs = await resolveHostNowMs(ref.host, ref.sessionId, serverNowRaw, opts.signal);

    return buildStatusObservation({
      programStatus: psRes.parsed,
      process: proc,
      title: extractTitle(titleRes),
      hostNowMs,
    });
  }

  /**
   * @param {string | null} host
   * @param {string[]} argv
   * @param {ExecOpts} [opts]
   * @param {AbortSignal} [signal]
   * @returns {Promise<ExecResult>}
   */
  async function execInternal(host, argv, opts = {}, signal = undefined) {
    if (!Array.isArray(argv) || argv.length === 0 || typeof argv[0] !== "string" || argv[0].length === 0) {
      throw new LaneError("error", "exec requires a non-empty argv array");
    }
    for (const arg of argv) {
      if (typeof arg !== "string" || arg.includes("\0")) {
        throw new LaneError("error", "exec argv elements must be strings without NUL bytes");
      }
    }
    if (signal?.aborted) {
      throw new LaneError("error", "exec aborted");
    }

    let working =
      typeof opts?.sessionId === "string" && opts.sessionId.length > 0
        ? { sessionId: opts.sessionId, temporary: false, fromCache: false }
        : await ensureWorkingSession(host, { signal });
    if (signal?.aborted) {
      await releaseTemporarySession(host, working);
      throw new LaneError("error", "exec aborted");
    }

    const jsBin = jsBinFor(host);
    const payloadArg = JSON.stringify({
      argv,
      cwd: opts?.cwd,
      env: opts?.env,
      timeoutMs: opts?.timeoutMs,
    });

    /** @type {Record<string, unknown>} */
    const termOptions = {
      command: [jsBin, "-e", EXEC_HELPER_SCRIPT, "--", payloadArg],
      exit: { on_completion: false },
    };
    if (isAbsolutePath(jsBin)) {
      termOptions.shell = SHELL_NONE;
      termOptions.login = false;
    }

    const createPayload = {
      flavor: TERMINAL_FLAVOR,
      options: termOptions,
    };

    let blockId = null;
    try {
      let created = await runRex(
        host,
        [
          "api",
          "call",
          "-s",
          working.sessionId,
          "session.new_block",
          JSON.stringify(createPayload),
        ],
        { signal },
      );
      let createdJson = tryParseJson(created.stdout);
      blockId = createdJson?.block_id ?? createdJson?.block?.block_id ?? createdJson?.id ?? null;
      if (created.code !== 0 && blockId === null && working.fromCache && isNotFoundError(created)) {
        workingSessionCache.delete(hostKey(host));
        working = await ensureWorkingSession(host, { signal, bypassCache: true });
        if (signal?.aborted) {
          throw new LaneError("error", "exec aborted");
        }
        created = await runRex(
          host,
          [
            "api",
            "call",
            "-s",
            working.sessionId,
            "session.new_block",
            JSON.stringify(createPayload),
          ],
          { signal },
        );
        createdJson = tryParseJson(created.stdout);
        blockId = createdJson?.block_id ?? createdJson?.block?.block_id ?? createdJson?.id ?? null;
      }
      if (signal?.aborted) {
        throw new LaneError("error", "exec aborted");
      }
      if (created.code !== 0 || typeof blockId !== "string" || blockId.length === 0) {
        throw new LaneError(
          "error",
          `rex exec failed to create block (${created.code}): ${created.stderr.trim() || created.stdout.trim()}`,
        );
      }

      const hasTimeout =
        typeof opts?.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0;
      const waitSec = hasTimeout
        ? Math.max(5, Math.ceil(opts.timeoutMs / 1000) + 5)
        : timings.execWaitSec;
      const waitTimeoutMs = Math.max(timings.commandTimeoutMs, (waitSec + 5) * 1000);

      const waitRes = await runRex(
        host,
        ["wait", "-s", working.sessionId, blockId, "--for", `${waitSec}s`, "--json"],
        { timeoutMs: waitTimeoutMs, signal },
      );
      if (signal?.aborted) {
        throw new LaneError("error", "exec aborted");
      }

      if (!waitRes.timedOut && isConnectionError(waitRes)) {
        throw new LaneError(
          "error",
          `rex wait failed (${waitRes.code}): ${waitRes.stderr.trim() || waitRes.stdout.trim()}`,
        );
      }
      if (waitRes.timedOut || (waitRes.code !== 0 && /timed out/i.test(waitRes.stderr))) {
        return { code: 1, stdout: "", stderr: `command timed out: ${argv[0]}` };
      }

      const capRes = await runRex(
        host,
        [
          "capture",
          "-s",
          working.sessionId,
          "-b",
          blockId,
          "--trim",
          "--unwrap",
        ],
        { signal },
      );
      if (signal?.aborted) {
        throw new LaneError("error", "exec aborted");
      }
      if (capRes.code !== 0) {
        if (isNotFoundError(capRes) && workingSessionCache.get(hostKey(host)) === working.sessionId) {
          workingSessionCache.delete(hostKey(host));
        }
        throw new LaneError(
          "error",
          `rex capture failed (${capRes.code}): ${capRes.stderr.trim() || capRes.stdout.trim()}`,
        );
      }

      const clean = stripVTControlCharacters(capRes.stdout);
      const startIdx = clean.indexOf(EXEC_START);
      const endIdx = startIdx >= 0 ? clean.indexOf(EXEC_END, startIdx + EXEC_START.length) : -1;
      if (startIdx < 0 || endIdx < 0) {
        throw new LaneError(
          "error",
          `rex exec helper produced no framed result: ${clean.trim().slice(0, 300)}`,
        );
      }

      const b64 = clean.slice(startIdx + EXEC_START.length, endIdx).replace(/\s+/g, "");
      let envelope;
      try {
        envelope = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
      } catch (err) {
        throw new LaneError(
          "error",
          `rex exec failed to decode result envelope: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      if (typeof envelope.spawnError === "string" && envelope.spawnError.length > 0) {
        throw new LaneError("error", `failed to run "${argv[0]}": ${envelope.spawnError}`);
      }

      const stdout = typeof envelope.stdout === "string"
        ? Buffer.from(envelope.stdout, "base64").toString("utf8")
        : "";
      const stderr = typeof envelope.stderr === "string"
        ? Buffer.from(envelope.stderr, "base64").toString("utf8")
        : "";

      if (envelope.timedOut) {
        const diagnostic = `command timed out after ${opts.timeoutMs}ms: ${argv[0]}`;
        return {
          code: 1,
          stdout,
          stderr: stderr ? `${stderr}\n${diagnostic}` : diagnostic,
        };
      }

      return {
        code: typeof envelope.code === "number" ? envelope.code : 1,
        stdout,
        stderr,
      };
    } finally {
      if (blockId) {
        try {
          await runRex(host, ["block", "close", "-s", working.sessionId, blockId]);
        } catch {}
      }
      await releaseTemporarySession(host, working);
    }
  }

  /**
   * @param {TransportResult} res
   * @param {string} op
   * @returns {never}
   */
  function failRex(res, op) {
    const detail = res.stderr.trim() || res.stdout.trim();
    if (isNotFoundError(res)) {
      throw new LaneError("notFound", `${op} target not found: ${detail}`);
    }
    throw new LaneError("error", `${op} failed (${res.code}): ${detail}`);
  }

  /**
   * @param {TransportResult & { parsed: any }} titleRes
   * @returns {string | undefined}
   */
  function extractTitle(titleRes) {
    if (titleRes.code !== 0) return undefined;
    const raw =
      typeof titleRes.parsed === "string"
        ? titleRes.parsed
        : titleRes.parsed?.title ?? titleRes.parsed?.effective;
    return typeof raw === "string" && raw.length > 0 ? raw : undefined;
  }

  /**
   * @param {Record<string, any> | null} sessionJson
   * @returns {{ windowId: string | null, blockId: string | null }}
   */
  function primaryIdsFromSession(sessionJson) {
    const windows = extractWindowsList(sessionJson);
    if (windows.length === 0) return { windowId: null, blockId: null };
    const activeId = typeof sessionJson?.active_window_id === "string" ? sessionJson.active_window_id : null;
    const win = (activeId && windows.find((w) => (w?.window_id ?? w?.id) === activeId)) || windows[0];
    const windowId = typeof (win?.window_id ?? win?.id) === "string" ? (win.window_id ?? win.id) : null;
    const blockId =
      (typeof win?.focused_block_id === "string" && win.focused_block_id) ||
      extractBlockIdsFromWindow(win)[0] ||
      null;
    return { windowId, blockId };
  }

  /** @type {LaneDriver} */
  const driver = {
    id: "rex",

    async available(host) {
      try {
        const who = await readWhoami(host);
        return who !== null;
      } catch {
        return false;
      }
    },

    async epoch(host) {
      const whoRes = await runRex(host, ["whoami", "--json"]);
      if (whoRes.code !== 0) {
        throw new LaneError("error", `rex whoami failed (${whoRes.code}): ${whoRes.stderr.trim() || whoRes.stdout.trim()}`);
      }
      const whoJson = tryParseJson(whoRes.stdout);
      if (!whoJson) {
        throw new LaneError("error", "rex whoami returned invalid JSON");
      }
      const fields = extractWhoamiFields(whoJson);
      if (fields.apiRevision !== null) {
        apiRevisionCache.set(hostKey(host), fields.apiRevision);
      }
      if (typeof fields.bootOrInstanceId === "string" && fields.bootOrInstanceId.length > 0) {
        return fields.bootOrInstanceId;
      }

      const srvRes = await runRex(host, ["api", "call", "server.status", "{}"]);
      if (srvRes.code !== 0) {
        if (isConnectionError(srvRes)) {
          throw new LaneError(
            "error",
            `rex server.status failed (${srvRes.code}): ${srvRes.stderr.trim() || srvRes.stdout.trim()}`,
          );
        }
        return null;
      }
      const srvJson = tryParseJson(srvRes.stdout);
      const id = srvJson?.boot_id ?? srvJson?.instance_id ?? srvJson?.server?.boot_id ?? srvJson?.server?.instance_id ?? null;
      return typeof id === "string" && id.length > 0 ? id : null;
    },

    async exec(host, argv, opts = {}) {
      return execInternal(host, argv, opts);
    },

    async put(host, localPath, hostPath) {
      if (typeof localPath !== "string" || localPath.length === 0) {
        throw new LaneError("error", "put requires a non-empty localPath");
      }
      if (!existsLocal(localPath)) {
        throw new LaneError("error", `local file not found: ${localPath}`);
      }
      const remoteTarget = formatRexRemotePath(hostPath);
      const cpArgsFor = (sessionId) =>
        sessionId
          ? ["cp", "-s", sessionId, "--", localPath, remoteTarget]
          : ["cp", "--", localPath, remoteTarget];

      let working = null;
      try {
        let sessionId = defaultSession;
        if (!sessionId) {
          working = await ensureWorkingSession(host);
          sessionId = working.sessionId;
        }
        let cpArgs = cpArgsFor(sessionId);
        let res = await runRex(host, cpArgs);
        if (res.code === 0) return;

        if (!defaultSession && working && !working.temporary && (isNoSessionError(res) || isNotFoundError(res))) {
          workingSessionCache.delete(hostKey(host));
          working = await ensureWorkingSession(host, { bypassCache: true });
          sessionId = working.sessionId;
          cpArgs = cpArgsFor(sessionId);
          res = await runRex(host, cpArgs);
          if (res.code === 0) return;
        }

        if (isMissingParentDirError(res)) {
          const jsBin = jsBinFor(host);
          const mkRes = await execInternal(
            host,
            [
              jsBin,
              "-e",
              'require("node:fs").mkdirSync(require("node:path").dirname(process.argv[1]),{recursive:true})',
              "--",
              hostPath,
            ],
            sessionId ? { sessionId } : {},
          );
          if (mkRes.code !== 0) {
            throw new LaneError(
              "error",
              `failed to create parent directory for "${hostPath}": ${mkRes.stderr.trim() || mkRes.stdout.trim()}`,
            );
          }
          res = await runRex(host, cpArgs);
          if (res.code === 0) return;
        }

        throw new LaneError(
          "error",
          `rex cp failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`,
        );
      } finally {
        await releaseTemporarySession(host, working);
      }
    },

    async open(host, opts) {
      if (!isPlainObject(opts) || !Array.isArray(opts.windows) || opts.windows.length === 0) {
        throw new LaneError("error", "open requires at least one window");
      }
      for (const win of opts.windows) {
        if (!isPlainObject(win) || !Array.isArray(win.panes) || win.panes.length === 0) {
          throw new LaneError("error", "each window requires at least one pane");
        }
      }
      if (opts.parentSession !== undefined && opts.parentSession !== null && typeof opts.parentSession !== "string") {
        throw new LaneError("error", "open parentSession must be a string or null");
      }
      const trimmedParent =
        typeof opts.parentSession === "string"
          ? opts.parentSession.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "")
          : "";
      const requestedParent = trimmedParent.length > 0 ? trimmedParent : null;
      if (opts.mode === "session" && requestedParent !== null) {
        throw new LaneError("error", "open cannot set parentSession in session mode");
      }

      const apiRevision = await resolveApiRevision(host);
      const builtWindows = opts.windows.map((win, idx) => {
        const { layout, layoutOrder } = buildWindowLayout(win.panes, {
          cwd: opts.cwd,
          env: opts.env,
          apiRevision,
        });
        const label =
          typeof win.name === "string" && win.name.length > 0
            ? win.name
            : idx === 0
              ? opts.name
              : undefined;
        return { win, layout, layoutOrder, label };
      });

      /** @type {string} */
      let sessionId;
      /** @type {Array<{ windowId: string | null, paneToBlock: Map<number, string>, win: import("../types.mjs").Window }>} */
      const createdWindows = [];

      /**
       * @param {string[]} blockIds
       * @param {number[]} layoutOrder
       * @returns {Map<number, string>}
       */
      function mapBlocks(blockIds, layoutOrder) {
        /** @type {Map<number, string>} */
        const map = new Map();
        for (let k = 0; k < layoutOrder.length && k < blockIds.length; k += 1) {
          if (typeof blockIds[k] === "string" && blockIds[k].length > 0) {
            map.set(layoutOrder[k], blockIds[k]);
          }
        }
        return map;
      }

      /**
       * @param {string | null} sessionLabel
       * @param {boolean} useOptsNameForFirstWindow
       * @returns {Promise<string>}
       */
      async function createSessionWithWindows(sessionLabel, useOptsNameForFirstWindow) {
        /** @type {Record<string, unknown>} */
        const createPayload = {
          initial_windows: builtWindows.map((bw, idx) => {
            const winLabel = useOptsNameForFirstWindow && idx === 0 ? opts.name : bw.label;
            return {
              ...(winLabel ? { window_label: winLabel } : {}),
              layout: bw.layout,
            };
          }),
        };
        if (typeof sessionLabel === "string" && sessionLabel.length > 0) {
          createPayload.label = sessionLabel;
        }
        const res = await runRex(host, ["api", "call", "session.create", JSON.stringify(createPayload)]);
        const json = tryParseJson(res.stdout);
        const createdSessionId = json?.session_id ?? json?.id ?? null;
        if (res.code !== 0 || typeof createdSessionId !== "string" || createdSessionId.length === 0) {
          throw new LaneError(
            "error",
            `rex session.create failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`,
          );
        }

        let initialWindows = extractWindowsList(json);
        const needsInspect =
          initialWindows.length < builtWindows.length ||
          builtWindows.some(
            (bw, idx) => extractBlockIdsFromWindow(initialWindows[idx]).length < bw.layoutOrder.length,
          );
        if (needsInspect) {
          initialWindows = extractWindowsList(await inspectSession(host, createdSessionId));
        }

        for (let wIdx = 0; wIdx < builtWindows.length; wIdx += 1) {
          const bw = builtWindows[wIdx];
          const rawWin = initialWindows[wIdx];
          const windowId = typeof (rawWin?.window_id ?? rawWin?.id) === "string"
            ? (rawWin.window_id ?? rawWin.id)
            : null;
          createdWindows.push({
            windowId,
            paneToBlock: mapBlocks(extractBlockIdsFromWindow(rawWin), bw.layoutOrder),
            win: bw.win,
          });
        }
        createdNewSession = true;
        return createdSessionId;
      }

      /**
       * @param {string} label
       * @returns {Promise<{ kind: "existing", sessionId: string } | { kind: "create", label: string }>}
       */
      async function resolveNamedSessionTarget(label) {
        const sessions = await listSessions(host);
        const match = sessions.find((s) => (s?.label ?? s?.name) === label);
        const matchId = match?.session_id ?? match?.id ?? null;
        if (typeof matchId === "string" && matchId.length > 0) {
          return { kind: "existing", sessionId: matchId };
        }
        return { kind: "create", label };
      }

      let createdNewSession = false;
      /** @type {ReturnType<typeof extractWhoamiFields> | null} */
      let callerInfo = null;

      if (opts.mode === "session") {
        sessionId = await createSessionWithWindows(opts.name, false);
      } else {
        const needCaller =
          opts.after === "current" ||
          (!requestedParent &&
            (Boolean(opts.group) ||
              (!defaultSession && host === null && typeof env.REX_BLOCK === "string" && env.REX_BLOCK.trim().length > 0)));
        if (needCaller && host === null) {
          callerInfo = await readWhoami(null);
        }

        /** @type {{ kind: "existing", sessionId: string, fromCache?: boolean } | { kind: "create", label: string | null }} */
        let target;

        if (requestedParent !== null) {
          target = await resolveNamedSessionTarget(requestedParent);
        } else if (opts.group) {
          let callerTabLabel = null;
          let callerSessionLabel = null;
          if (callerInfo?.sessionId) {
            const callerSess = await inspectSession(null, callerInfo.sessionId);
            if (callerSess) {
              callerSessionLabel = typeof callerSess.label === "string" ? callerSess.label : null;
              if (callerInfo.windowId) {
                const callerWin = extractWindowsList(callerSess).find(
                  (w) => (w?.window_id ?? w?.id) === callerInfo.windowId,
                );
                callerTabLabel = typeof callerWin?.label === "string" ? callerWin.label : null;
              }
            }
          }
          const targetLabel = groupedSessionLabel({
            callerTabLabel,
            callerSessionLabel,
            project: opts.group.project,
            isLocal: host === null,
          });
          target = await resolveNamedSessionTarget(targetLabel);
        } else if (defaultSession) {
          const resolvedDefault = await resolveDefaultSessionId(host);
          target = resolvedDefault
            ? { kind: "existing", sessionId: resolvedDefault }
            : { kind: "create", label: null };
        } else if (callerInfo?.sessionId) {
          target = { kind: "existing", sessionId: callerInfo.sessionId };
        } else {
          const cached = workingSessionCache.get(hostKey(host));
          if (cached) {
            target = { kind: "existing", sessionId: cached, fromCache: true };
          } else {
            const sessions = await listSessions(host);
            const first = sessions.find(
              (s) => !isTemporarySession(host, s) && typeof (s?.session_id ?? s?.id) === "string",
            );
            const firstId = first ? (first.session_id ?? first.id) : null;
            target = firstId ? { kind: "existing", sessionId: firstId } : { kind: "create", label: null };
          }
        }

        if (target.kind === "create") {
          sessionId = await createSessionWithWindows(target.label, true);
        } else {
          sessionId = target.sessionId;
          for (let wIdx = 0; wIdx < builtWindows.length; wIdx += 1) {
            const bw = builtWindows[wIdx];
            const newWinPayload = {
              window_label: wIdx === 0 ? opts.name : bw.label,
              focus: wIdx === 0 ? Boolean(opts.focus) : false,
              layout: bw.layout,
            };
            let res = await runRex(host, [
              "api",
              "call",
              "-s",
              sessionId,
              "session.new_window",
              JSON.stringify(newWinPayload),
            ]);
            let json = tryParseJson(res.stdout);
            let windowId = json?.window_id ?? json?.window?.window_id ?? json?.id ?? null;
            if (
              wIdx === 0 &&
              target.fromCache &&
              res.code !== 0 &&
              windowId === null &&
              isNotFoundError(res)
            ) {
              workingSessionCache.delete(hostKey(host));
              const sessions = await listSessions(host);
              const first = sessions.find(
                (s) => !isTemporarySession(host, s) && typeof (s?.session_id ?? s?.id) === "string",
              );
              const firstId = first ? (first.session_id ?? first.id) : null;
              if (!firstId) {
                sessionId = await createSessionWithWindows(null, true);
                break;
              }
              sessionId = firstId;
              workingSessionCache.set(hostKey(host), firstId);
              res = await runRex(host, [
                "api",
                "call",
                "-s",
                sessionId,
                "session.new_window",
                JSON.stringify(newWinPayload),
              ]);
              json = tryParseJson(res.stdout);
              windowId = json?.window_id ?? json?.window?.window_id ?? json?.id ?? null;
            }
            if (res.code !== 0 || typeof windowId !== "string" || windowId.length === 0) {
              throw new LaneError(
                "error",
                `rex session.new_window failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`,
              );
            }
            let blockIds = extractBlockIdsFromWindow(json?.window ?? json);
            if (blockIds.length < bw.layoutOrder.length) {
              const insp = await inspectSession(host, sessionId);
              const foundWin = extractWindowsList(insp).find((w) => (w?.window_id ?? w?.id) === windowId);
              blockIds = extractBlockIdsFromWindow(foundWin);
            }
            createdWindows.push({
              windowId,
              paneToBlock: mapBlocks(blockIds, bw.layoutOrder),
              win: bw.win,
            });
          }

          if (
            opts.after === "current" &&
            callerInfo?.sessionId === sessionId &&
            callerInfo?.windowId &&
            createdWindows[0]?.windowId
          ) {
            try {
              await runRex(host, [
                "window",
                "move",
                "-s",
                sessionId,
                createdWindows[0].windowId,
                "--after",
                callerInfo.windowId,
              ]);
            } catch {}
          }
        }
      }

      for (const cw of createdWindows) {
        for (let pIdx = 0; pIdx < cw.win.panes.length; pIdx += 1) {
          const pane = cw.win.panes[pIdx];
          if (typeof pane.run !== "string" || pane.run.length === 0) continue;
          const blockId = cw.paneToBlock.get(pIdx);
          if (!blockId) continue;
          const mergedEnv = mergeEnv(opts.env, pane.env);
          await typePaneRun(host, sessionId, blockId, pane.run, mergedEnv, apiRevision);
        }
      }

      /** @type {string | null} */
      let focusBlockId = createdWindows[0]?.paneToBlock.get(0) ?? null;
      /** @type {string | null} */
      let focusWindowId = createdWindows[0]?.windowId ?? null;
      let hasExplicitFocus = false;
      /** @type {string[]} */
      const zoomedBlocks = [];

      for (const cw of createdWindows) {
        for (let pIdx = 0; pIdx < cw.win.panes.length; pIdx += 1) {
          const pane = cw.win.panes[pIdx];
          const blockId = cw.paneToBlock.get(pIdx);
          if (!blockId) continue;
          if (pane.focus || pane.zoom) {
            focusBlockId = blockId;
            focusWindowId = cw.windowId;
            hasExplicitFocus = true;
          }
          if (pane.zoom) {
            zoomedBlocks.push(blockId);
          }
        }
      }

      if (opts.focus) {
        if (focusBlockId) {
          await runRex(host, ["block", "focus", "-s", sessionId, focusBlockId]);
        } else if (focusWindowId) {
          await runRex(host, ["window", "focus", "-s", sessionId, focusWindowId]);
        }
        await selectSessionOnClient(host, sessionId);
      } else if (createdNewSession && hasExplicitFocus && focusBlockId) {
        await runRex(host, ["block", "focus", "-s", sessionId, focusBlockId]);
      }

      for (const zBlockId of zoomedBlocks) {
        try {
          await runRex(host, ["block", "zoom", "-s", sessionId, "-b", zBlockId, "--on"]);
        } catch {}
      }

      let chosenWindow = createdWindows[0];
      /** @type {string | null} */
      let chosenBlock = null;
      for (const cw of createdWindows) {
        for (let pIdx = 0; pIdx < cw.win.panes.length; pIdx += 1) {
          if (cw.win.panes[pIdx].agent === true) {
            const bid = cw.paneToBlock.get(pIdx) ?? null;
            if (bid) {
              chosenWindow = cw;
              chosenBlock = bid;
              break;
            }
          }
        }
        if (chosenBlock) break;
      }

      chosenBlock ??= chosenWindow.paneToBlock.get(0) ?? chosenWindow.paneToBlock.values().next().value ?? null;

      return encodeRef({
        v: 1,
        kind: opts.mode === "session" ? "session" : "window",
        host,
        sessionId,
        windowId: chosenWindow.windowId,
        blockId: chosenBlock,
        ...(opts.mode === "window" && chosenWindow.paneToBlock.size > 0
          ? { blockIds: [...chosenWindow.paneToBlock.values()] }
          : {}),
      });
    },

    async split(session, pane) {
      const ref = decodeRef(session);
      if (!ref.blockId) {
        throw new LaneError("notFound", "cannot split a reference without a block ID");
      }
      const apiRevision = await resolveApiRevision(ref.host);
      const block = buildPaneBlock(pane, {
        cwd: pane.cwd,
        env: pane.env,
        apiRevision,
      });
      const payload = {
        anchor_id: ref.blockId,
        direction: pane.split === "vertical" ? "vertical" : "horizontal",
        side: "after",
        ratio: ratioFromPercentage(pane.percentage),
        focus: Boolean(pane.focus || pane.zoom),
        layout: { block },
      };

      const res = await runRex(ref.host, [
        "api",
        "call",
        "-s",
        ref.sessionId,
        "session.new_split",
        JSON.stringify(payload),
      ]);
      if (res.code !== 0) failRex(res, "rex session.new_split");

      const json = tryParseJson(res.stdout);
      const newBlockId = json?.block_ids?.[0] ?? json?.block_id ?? null;
      if (typeof newBlockId !== "string" || newBlockId.length === 0) {
        throw new LaneError("error", "rex session.new_split returned no block ID");
      }

      if (typeof pane.run === "string" && pane.run.length > 0) {
        await typePaneRun(ref.host, ref.sessionId, newBlockId, pane.run, mergeEnv(undefined, pane.env), apiRevision);
      }

      if (pane.zoom) {
        try {
          await runRex(ref.host, ["block", "zoom", "-s", ref.sessionId, "-b", newBlockId, "--on"]);
        } catch {}
      }

      return encodeRef({
        v: 1,
        kind: "pane",
        host: ref.host,
        sessionId: ref.sessionId,
        windowId: ref.windowId,
        blockId: newBlockId,
      });
    },

    async send(session, text, opts) {
      const ref = decodeRef(session);
      if (!ref.blockId) {
        throw new LaneError("notFound", "cannot send to a reference without a block ID");
      }
      const paste = Boolean(opts?.paste);
      const submit = Boolean(opts?.submit);

      if (paste) {
        const eventPayload = {
          block_id: ref.blockId,
          event: { type: "paste", payload: { text } },
        };
        const res = await runRex(ref.host, [
          "api",
          "call",
          "-s",
          ref.sessionId,
          "block.event",
          JSON.stringify(eventPayload),
        ]);
        if (res.code !== 0) failRex(res, "rex paste");
      } else if (text.length > 0) {
        const res = await runRex(ref.host, ["send", "-s", ref.sessionId, "-b", ref.blockId, "--", text]);
        if (res.code !== 0) failRex(res, "rex send");
      }

      if (submit) {
        const keyRes = await runRex(ref.host, ["send-key", "-s", ref.sessionId, "-b", ref.blockId, "--", "enter"]);
        if (keyRes.code !== 0) failRex(keyRes, "rex send-key enter");
      }
    },

    async keys(session, keyList) {
      const ref = decodeRef(session);
      if (!Array.isArray(keyList) || keyList.length === 0) return;
      if (!ref.blockId) {
        throw new LaneError("notFound", "cannot send keys to a reference without a block ID");
      }
      const translated = keyList.map((k) => translateKey(k));
      const res = await runRex(ref.host, ["send-key", "-s", ref.sessionId, "-b", ref.blockId, "--", ...translated]);
      if (res.code !== 0) failRex(res, "rex send-key");
    },

    async capture(session, opts = {}) {
      const ref = decodeRef(session);
      if (!ref.blockId) {
        throw new LaneError("notFound", "cannot capture a reference without a block ID");
      }
      const res = await runRex(ref.host, [
        "capture",
        "-s",
        ref.sessionId,
        "-b",
        ref.blockId,
        "--trim",
        "--unwrap",
      ]);
      if (res.code !== 0) failRex(res, "rex capture");
      const raw = res.stdout;
      if (typeof opts?.lines === "number" && opts.lines >= 0) {
        if (opts.lines === 0) return "";
        const lines = raw.split("\n");
        if (lines.length > 0 && lines[lines.length - 1] === "") {
          lines.pop();
        }
        return lines.slice(-opts.lines).join("\n");
      }
      return raw;
    },

    async status(session) {
      return readStatus(decodeRef(session));
    },

    async watch(session, onChange, signal) {
      if (signal?.aborted) return;
      const ref = decodeRef(session);
      if (!ref.blockId) {
        onChange(null);
        return;
      }

      const watchAc = new AbortController();
      const stream = transport.spawnStream(
        rexArgs(ref.host, ["events", "-s", ref.sessionId, "--json"]),
        { signal: watchAc.signal },
      );

      await new Promise((resolve, reject) => {
        let finished = false;
        let attachEventSynced = false;
        /** @type {string | null} */
        let lastEmittedKey = null;
        /** @type {Promise<void> | null} */
        let inFlight = null;
        let pendingRefresh = false;
        let pendingEmitUnknown = false;

        /**
         * @param {AgentObservation} obs
         * @returns {string}
         */
        const observationKey = (obs) =>
          JSON.stringify([obs.state, obs.changedAt, obs.activeAt, obs.title ?? "", obs.app ?? ""]);

        /** @type {ReturnType<typeof setTimeout> | null} */
        let attachSyncTimer = null;
        const clearAttachSyncTimer = () => {
          if (attachSyncTimer !== null) {
            clearTimeout(attachSyncTimer);
            attachSyncTimer = null;
          }
        };

        const finish = (emitNull, err = null) => {
          if (finished) return;
          finished = true;
          pendingRefresh = false;
          clearAttachSyncTimer();
          signal?.removeEventListener("abort", onAbort);
          watchAc.abort();
          try {
            stream.kill();
          } catch {}
          if (err) {
            reject(err);
            return;
          }
          if (emitNull && !signal?.aborted) {
            onChange(null);
          }
          resolve(undefined);
        };

        const onAbort = () => finish(false);
        signal?.addEventListener("abort", onAbort, { once: true });

        const runRefreshLoop = async (initialEmitUnknown) => {
          let emitUnknown = initialEmitUnknown;
          while (!finished && !watchAc.signal.aborted) {
            let obs;
            try {
              obs = await readStatus(ref, { signal: watchAc.signal });
            } catch (err) {
              if (!finished && !watchAc.signal.aborted) {
                finish(false, err);
              }
              return;
            }
            if (finished || watchAc.signal.aborted) return;
            if (obs === null) {
              finish(true);
              return;
            }
            if (obs.state !== "unknown" || emitUnknown) {
              const key = observationKey(obs);
              if (key !== lastEmittedKey) {
                lastEmittedKey = key;
                onChange(obs);
              }
            }
            if (!pendingRefresh) return;
            emitUnknown = pendingEmitUnknown;
            pendingRefresh = false;
            pendingEmitUnknown = false;
          }
        };

        const enqueueRefresh = (emitUnknown = false) => {
          if (finished || watchAc.signal.aborted) return;
          if (inFlight !== null) {
            pendingRefresh = true;
            pendingEmitUnknown = pendingEmitUnknown || emitUnknown;
            return;
          }
          inFlight = runRefreshLoop(emitUnknown).finally(() => {
            inFlight = null;
            if (pendingRefresh && !finished && !watchAc.signal.aborted) {
              const nextEmitUnknown = pendingEmitUnknown;
              pendingRefresh = false;
              pendingEmitUnknown = false;
              enqueueRefresh(nextEmitUnknown);
            }
          });
        };

        const triggerAttachSync = () => {
          if (attachEventSynced || finished || watchAc.signal.aborted) return;
          attachEventSynced = true;
          clearAttachSyncTimer();
          enqueueRefresh(false);
        };

        if (timings.watchAttachSyncMs > 0) {
          attachSyncTimer = setTimeout(() => {
            attachSyncTimer = null;
            if (!attachEventSynced && !finished && !watchAc.signal.aborted) {
              enqueueRefresh(false);
            }
          }, timings.watchAttachSyncMs);
          attachSyncTimer.unref?.();
        }

        stream.onLine((line) => {
          if (finished || watchAc.signal.aborted) return;
          const evt = tryParseJson(line);
          if (!isPlainObject(evt)) return;

          if (
            (evt.type === "session_destroyed" || evt.type === "session_closed" || evt.type === "session_removed") &&
            (!evt.payload?.session_id || evt.payload.session_id === ref.sessionId)
          ) {
            finish(true);
            return;
          }

          if (evt.type === "connected" || evt.type === "session_attached" || evt.type === "attached") {
            recordRemoteClockSample(ref.host, evt.payload?.connected_at ?? evt.connected_at);
            triggerAttachSync();
            return;
          }

          const inner =
            evt.type === "session_event" && isPlainObject(evt.payload?.event)
              ? /** @type {Record<string, any>} */ (evt.payload.event)
              : evt;

          if (inner.type === "client_connected") {
            recordRemoteClockSample(ref.host, inner.payload?.connected_at);
            triggerAttachSync();
            return;
          }

          if (
            (inner.type === "session_destroyed" || inner.type === "session_closed" || inner.type === "session_removed") &&
            (!inner.payload?.session_id || inner.payload.session_id === ref.sessionId)
          ) {
            finish(true);
            return;
          }

          if (
            (inner.type === "window_closed" || inner.type === "window_removed") &&
            ref.windowId &&
            inner.payload?.window_id === ref.windowId
          ) {
            finish(true);
            return;
          }

          if (
            (inner.type === "block_closed" || inner.type === "block_removed") &&
            (!inner.payload?.block_id || inner.payload.block_id === ref.blockId)
          ) {
            finish(true);
            return;
          }

          if (inner.type === "block_event" && isPlainObject(inner.payload)) {
            if (inner.payload.block_id && inner.payload.block_id !== ref.blockId) {
              return;
            }
            const name = inner.payload.name ?? "";
            if (
              name === "program_status_changed" ||
              name === "program_status_removed" ||
              name === "child_exited" ||
              name === "process_changed"
            ) {
              clearAttachSyncTimer();
              enqueueRefresh(true);
            }
          }
        });

        stream.onClose((code, stderrText) => {
          if (finished || watchAc.signal.aborted) return;
          pendingRefresh = false;
          const wait = inFlight ?? Promise.resolve();
          wait.then(async () => {
            if (finished || watchAc.signal.aborted) return;
            try {
              const obs = await readStatus(ref, { signal: watchAc.signal });
              if (finished || watchAc.signal.aborted) return;
              if (obs === null) {
                finish(true);
              } else {
                finish(
                  false,
                  new LaneError(
                    "error",
                    `rex events stream disconnected (${code}): ${stderrText.trim() || "unexpected close"}`,
                  ),
                );
              }
            } catch (err) {
              if (!finished && !watchAc.signal.aborted) {
                const failure = err instanceof LaneError
                  ? err
                  : new LaneError("error", `rex events closed (${code}): ${stderrText.trim()}`);
                finish(false, failure);
              }
            }
          });
        });

        const waitForRemoteAttachClock =
          ref.host !== null &&
          !remoteClockOffsetCache.has(hostKey(ref.host)) &&
          timings.watchAttachSyncMs > 0;
        if (!waitForRemoteAttachClock) {
          enqueueRefresh(false);
        }
      });
    },

    async alive(session) {
      const ref = decodeRef(session);
      const args = ref.blockId
        ? ["block", "inspect", "-s", ref.sessionId, ref.blockId, "--json"]
        : ref.kind === "window" && ref.windowId
          ? ["window", "inspect", "-s", ref.sessionId, ref.windowId, "--json"]
          : ["session", "inspect", ref.sessionId, "--json"];

      const res = await runRex(ref.host, args);
      if (res.code === 0) return true;
      if (isNotFoundError(res)) return false;
      throw new LaneError("error", `rex inspect failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
    },

    reportsState(kind) {
      return typeof kind === "string" && REPORTED_AGENT_KINDS.has(kind);
    },

    async rename(session, name) {
      const ref = decodeRef(session);
      if (typeof name !== "string" || name.length === 0) {
        throw new LaneError("error", "rename requires a non-empty name");
      }
      const args =
        ref.kind === "session"
          ? ["session", "rename", "--", ref.sessionId, name]
          : ref.kind === "window" && ref.windowId
            ? ["window", "rename", "-s", ref.sessionId, "--", ref.windowId, name]
            : ref.blockId
              ? ["block", "rename", "-s", ref.sessionId, "--", ref.blockId, name]
              : ["session", "rename", "--", ref.sessionId, name];

      const res = await runRex(ref.host, args);
      if (res.code !== 0) failRex(res, "rex rename");
    },

    async focus(session) {
      const ref = decodeRef(session);
      if (ref.kind === "session") {
        if (ref.blockId) {
          const res = await runRex(ref.host, ["block", "focus", "-s", ref.sessionId, ref.blockId]);
          if (res.code !== 0) failRex(res, "rex block focus");
        } else if (ref.windowId) {
          const res = await runRex(ref.host, ["window", "focus", "-s", ref.sessionId, ref.windowId]);
          if (res.code !== 0) failRex(res, "rex window focus");
        } else {
          const insp = await inspectSession(ref.host, ref.sessionId);
          if (!insp) {
            throw new LaneError("notFound", `session "${ref.sessionId}" not found`);
          }
        }
        await selectSessionOnClient(ref.host, ref.sessionId);
        return;
      }

      const args = ref.blockId
        ? ["block", "focus", "-s", ref.sessionId, ref.blockId]
        : ref.windowId
          ? ["window", "focus", "-s", ref.sessionId, ref.windowId]
          : null;

      if (!args) {
        throw new LaneError("notFound", "cannot focus a reference without a window or block ID");
      }

      const res = await runRex(ref.host, args);
      if (res.code !== 0) failRex(res, "rex focus");
      await selectSessionOnClient(ref.host, ref.sessionId);
    },

    async close(session) {
      const ref = decodeRef(session);

      const args =
        ref.kind === "session"
          ? ["kill", ref.sessionId]
          : ref.kind === "window" && ref.windowId
            ? ["window", "close", "-s", ref.sessionId, ref.windowId]
            : ref.blockId
              ? ["block", "close", "-s", ref.sessionId, ref.blockId]
              : ["kill", ref.sessionId];

      const res = await runRex(ref.host, args);
      if (ref.kind === "session" && workingSessionCache.get(hostKey(ref.host)) === ref.sessionId) {
        workingSessionCache.delete(hostKey(ref.host));
      }
      if (res.code === 0 || isNotFoundError(res)) return;
      throw new LaneError("error", `rex close failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
    },

    async isCurrent(session) {
      const ref = decodeRef(session);
      if (ref.host !== null) return false;
      const envBlock = typeof env.REX_BLOCK === "string" ? env.REX_BLOCK.trim() : "";
      if (envBlock.length === 0) return false;

      const who = await readWhoami(null);
      if (!who || !who.sessionId || !who.blockId) return false;
      if (who.blockId !== envBlock) return false;

      if (ref.kind === "session") {
        return who.sessionId === ref.sessionId;
      }
      if (ref.kind === "window") {
        if (who.sessionId !== ref.sessionId || ref.windowId === null || who.windowId !== ref.windowId) return false;
        if (ref.blockIds?.length) return ref.blockIds.includes(who.blockId);
        return ref.blockId === null || who.blockId === ref.blockId;
      }
      return who.sessionId === ref.sessionId && ref.blockId !== null && who.blockId === ref.blockId;
    },

    async find(host, name) {
      if (typeof name !== "string" || name.length === 0) return null;
      const sessions = await listSessions(host);

      for (const s of sessions) {
        const sid = s?.session_id ?? s?.id;
        const label = s?.label ?? s?.name;
        if (typeof sid === "string" && label === name) {
          const insp = await inspectSession(host, sid);
          const { windowId, blockId } = primaryIdsFromSession(insp);
          return encodeRef({
            v: 1,
            kind: "session",
            host,
            sessionId: sid,
            windowId,
            blockId,
          });
        }
      }

      const orderedSessionIds = await orderSessionIds(host, sessions);
      const inspected = await Promise.allSettled(orderedSessionIds.map((sid) => inspectSession(host, sid)));

      for (let idx = 0; idx < orderedSessionIds.length; idx += 1) {
        const sid = orderedSessionIds[idx];
        const outcome = inspected[idx];
        if (outcome.status === "rejected") {
          throw outcome.reason;
        }
        const insp = outcome.value;
        if (!insp) continue;
        for (const win of extractWindowsList(insp)) {
          const wLabel = win?.label ?? win?.name;
          const wid = win?.window_id ?? win?.id;
          if (wLabel === name && typeof wid === "string" && wid.length > 0) {
            return encodeInspectedWindowRef(host, sid, wid, win);
          }
        }
      }

      return null;
    },

    async adopt(host, nativeId) {
      if (typeof nativeId !== "string" || nativeId.length === 0) return null;
      const sessions = await listSessions(host);

      for (const s of sessions) {
        const sid = s?.session_id ?? s?.id;
        if (sid === nativeId) {
          const insp = await inspectSession(host, sid);
          const { windowId, blockId } = primaryIdsFromSession(insp);
          return encodeRef({
            v: 1,
            kind: "session",
            host,
            sessionId: sid,
            windowId,
            blockId,
          });
        }
      }

      const orderedSessionIds = await orderSessionIds(host, sessions);

      for (const sid of orderedSessionIds) {
        const resolvePayload = {
          kinds: ["block", "window"],
          queries: [nativeId],
          scope: { session: sid },
        };
        const res = await runRex(host, ["api", "call", "target.resolve", JSON.stringify(resolvePayload)]);
        if (res.code !== 0) {
          if (isConnectionError(res)) {
            throw new LaneError(
              "error",
              `rex target.resolve failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`,
            );
          }
          continue;
        }
        const hit = extractTargetResolveHit(tryParseJson(res.stdout));
        if (!hit) continue;

        const hitBlockId = typeof hit.block_id === "string" ? hit.block_id : null;
        const hitWindowId = typeof hit.window_id === "string" ? hit.window_id : null;

        if (hitBlockId === nativeId || (hit.kind === "block" && hit.id === nativeId)) {
          let windowId = hitWindowId;
          if (!windowId) {
            const insp = await inspectSession(host, sid);
            for (const win of extractWindowsList(insp)) {
              if (extractBlockIdsFromWindow(win).includes(nativeId)) {
                windowId = win?.window_id ?? win?.id ?? null;
                break;
              }
            }
          }
          return encodeRef({
            v: 1,
            kind: "pane",
            host,
            sessionId: sid,
            windowId,
            blockId: nativeId,
          });
        }

        if (hitWindowId === nativeId || (hit.kind === "window" && hit.id === nativeId)) {
          const insp = await inspectSession(host, sid);
          const win = extractWindowsList(insp).find((w) => (w?.window_id ?? w?.id) === nativeId);
          return encodeInspectedWindowRef(host, sid, nativeId, win ?? hit, hit.focused_block_id);
        }
      }

      return null;
    },
  };

  return driver;
}
