import { fork, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { basename, dirname, join } from "node:path";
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
 *   workspaceId: string,
 *   tabId: string | null,
 *   paneId: string | null,
 * }} HerdrRef
 */

/**
 * @typedef {{
 *   code: number,
 *   stdout: string,
 *   stderr: string,
 *   timedOut?: boolean,
 *   spawnError?: string,
 *   createGuard?: { release: () => void, abandon: () => void },
 * }} TransportResult
 */

/**
 * @typedef {{
 *   onMessage?: (msg: any, rawLine: string) => void,
 *   onError?: (err: Error) => void,
 *   onClose?: () => void,
 *   signal?: AbortSignal,
 * }} SocketHandlers
 */

/**
 * @typedef {{
 *   close: () => void,
 * }} SocketHandle
 */

/**
 * @typedef {{
 *   run: (args: string[], opts?: { timeoutMs?: number, signal?: AbortSignal, background?: boolean }) => Promise<TransportResult>,
 *   connectSocket: (socketPath: string, requestObj: Record<string, unknown>, handlers?: SocketHandlers) => SocketHandle,
 * }} HerdrTransport
 */

const REF_PREFIX = "herdr:1:";
const VALID_REF_KINDS = new Set(["session", "window", "pane"]);
const VALID_DRIVER_STATES = new Set(["idle", "working", "blocked", "done", "error", "unknown"]);
const HERDR_CLI_GLOBAL_FLAG_RE = /^--(?:session|remote(?:-keybindings)?)(?:=|$)/;

/**
 * Agent CLI kinds supported by Herdr's 22 built-in screen-detection manifests
 * (plus the `"kiro-cli"` alias used as `AgentLaunch.kind` in `agents.mjs`).
 */
export const REPORTED_AGENT_KINDS = Object.freeze(
  new Set([
    "pi",
    "claude",
    "codex",
    "gemini",
    "cursor",
    "devin",
    "agy",
    "cline",
    "opencode",
    "copilot",
    "kimi",
    "kiro",
    "kiro-cli",
    "droid",
    "amp",
    "grok",
    "hermes",
    "kilo",
    "qodercli",
    "qwen",
    "letta",
    "maki",
    "muse",
  ]),
);

const NAMED_KEYS = Object.freeze({
  Enter: "enter",
  Escape: "esc",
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
  execWaitMs: 120_000,
  execWaitGraceMs: 15_000,
  helperLeaseMs: 60_000,
  readyTimeoutMs: 4_000,
  readyPollMs: 50,
  pasteSettleMs: 100,
  pollIntervalMs: 500,
  remotePollIntervalMs: 1_000,
  socketRpcTimeoutMs: 3_000,
  clockProbeTimeoutMs: 10_000,
});

// Pane input goes directly to the raw-mode worker. Leave room for metadata
// below the controller's CreateProcess limit (32K) or Linux argv limit (128 KiB).
const REMOTE_PUT_CHUNK_B64_LEN = process.platform === "win32" ? 24_576 : 98_304;
// cmd.exe drops inherited environment variables over 8191 characters.
const INITIAL_REQUEST_LIMIT = 8_000;
const PANE_INPUT_LIMIT = process.platform === "win32" ? 28_672 : 122_880;
const REMOTE_EXEC_CHUNK_B64_LEN = 32_768;
const EXEC_REQ_PREFIX = "__LHREQ__";

// Constant shell-agnostic expressions that work identically in node -e, bun -e,
// POSIX sh/bash/zsh, fish, nu, csh/tcsh, PowerShell, and cmd.exe.
// String.fromCharCode(114,101,113,117,105,114,101) === "require" avoids inner quotes.
const EXEC_BOOTSTRAP_EXPR =
  "Function(String.fromCharCode(114,101,113,117,105,114,101),Buffer.from(process.env.LANE_HERDR_S,process.env.LANE_HERDR_E).toString())(require)";
const ARGV_BOOTSTRAP_EXPR =
  "Function(String.fromCharCode(114,101,113,117,105,114,101),Buffer.from(process.env.LANE_HERDR_ARGV_S,process.env.LANE_HERDR_E).toString())(require)";

const REMOTE_EXEC_SCRIPT = [
  'const { execFile } = require("node:child_process");',
  'const fs = require("node:fs");',
  'const os = require("node:os");',
  'const path = require("node:path");',
  "const tempFiles = new Set();",
  "let child;",
  "function expire() {",
  '  if (child) child.kill("SIGKILL");',
  "  process.exit(0);",
  "}",
  "const lease = setTimeout(expire, Number(process.env.LANE_HERDR_LEASE));",
  'process.on("SIGHUP", expire);',
  'process.on("SIGTERM", expire);',
  "function removeTemp(file) {",
  '  try { fs.unlinkSync(file); } catch (e) { if (e.code !== "ENOENT") return; }',
  "  tempFiles.delete(file);",
  "}",
  'process.on("exit", () => { for (const file of tempFiles) removeTemp(file); });',
  "const cleanBaseEnv = Object.assign({}, process.env);",
  "delete cleanBaseEnv.LANE_HERDR_LEASE;",
  "delete cleanBaseEnv.LANE_HERDR_S; delete cleanBaseEnv.LANE_HERDR_R; delete cleanBaseEnv.LANE_HERDR_P; delete cleanBaseEnv.LANE_HERDR_D; delete cleanBaseEnv.LANE_HERDR_E;",
  "function writeFramed(start, end, obj, token, maxInline) {",
  '  const b64 = Buffer.from(JSON.stringify(obj), "utf8").toString("base64");',
  '  const limit = typeof maxInline === "number" && maxInline > 0 ? maxInline : 32768;',
  "  if (!token || b64.length <= limit) {",
  '    process.stdout.write(start + b64 + end + "\\n");',
  "  } else {",
  '    const file = path.join(os.tmpdir(), "lane-herdr-exec-" + token + ".b64");',
  "    tempFiles.add(file);",
  "    try {",
  '      fs.writeFileSync(file, b64, { encoding: "utf8", mode: 0o600 });',
  "    } catch (err) {",
  "      writeFramed(start, end, { workerError: String(err) });",
  "      return;",
  "    }",
  '    const ptr = Buffer.from(JSON.stringify({ __laneHerdrFile: file, len: b64.length }), "utf8").toString("base64");',
  '    process.stdout.write(start + ptr + end + "\\n");',
  "  }",
  "}",
  "function handleExec(p) {",
  "  const env = p.env ? Object.assign({}, cleanBaseEnv, p.env) : cleanBaseEnv;",
  '  const opts = { cwd: p.cwd, env, shell: false, encoding: "buffer", maxBuffer: 64 * 1024 * 1024 };',
  "  let timedOut = false;",
  "  let deadline;",
  "  child = execFile(p.argv[0], p.argv.slice(1), opts, (err, stdout, stderr) => {",
  "    clearTimeout(deadline);",
  "    child = null;",
  "    writeFramed(p.startSentinel, p.endSentinel, {",
  '      code: err ? (typeof err.code === "number" ? err.code : null) : 0,',
  "      signal: err?.signal || null,",
  '      stdout: stdout.toString("utf8"), stderr: stderr.toString("utf8"), timedOut,',
  '      spawnError: typeof err?.code === "string" && !timedOut ? err.message : null,',
  "    }, p.token, p.maxInlineB64);",
  "  });",
  "  child.stdin?.end();",
  "  if (p.timeoutMs > 0) {",
  '    deadline = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, p.timeoutMs);',
  "  }",
  "}",
  "function handleReadChunk(req) {",
  '  const fd = fs.openSync(req.file, "r");',
  "  const buf = Buffer.alloc(req.len);",
  "  let n = 0;",
  "  try { n = fs.readSync(fd, buf, 0, req.len, req.offset); } finally { fs.closeSync(fd); }",
  "  if (req.unlink) removeTemp(req.file);",
  '  process.stdout.write(req.start + buf.subarray(0, n).toString("utf8") + req.end + "\\n");',
  "}",
  "function handlePut(meta, dataB64) {",
  "  const tmp = path.join(path.dirname(meta.dst), meta.tmp);",
  "  try {",
  '    if (dataB64.length !== meta.length) throw new Error("incomplete put chunk");',
  '    const buf = Buffer.from(dataB64, "base64");',
  "    if (meta.isFirst) {",
  "      fs.mkdirSync(path.dirname(meta.dst), { recursive: true });",
  "      tempFiles.add(tmp);",
  "      fs.writeFileSync(tmp, buf);",
  "    } else {",
  '      if (!tempFiles.has(tmp)) throw new Error("put worker lost before transfer completed");',
  "      fs.appendFileSync(tmp, buf);",
  "    }",
  "    if (meta.isLast) {",
  '      if (typeof meta.mode === "number" && process.platform !== "win32") { try { fs.chmodSync(tmp, meta.mode); } catch {} }',
  "      fs.renameSync(tmp, meta.dst);",
  "      tempFiles.delete(tmp);",
  "    }",
  '    writeFramed(meta.startSentinel, meta.endSentinel, { code: 0, stdout: "", stderr: "" });',
  "  } catch (e) {",
  '    if (tempFiles.has(tmp)) removeTemp(tmp);',
  '    writeFramed(meta.startSentinel, meta.endSentinel, { code: 1, stdout: "", stderr: (e && e.message) ? e.message : String(e) });',
  "  }",
  "}",
  "function handleUnlink(meta) {",
  "  removeTemp(meta.file ?? path.join(path.dirname(meta.dst), meta.tmp));",
  '  writeFramed(meta.startSentinel, meta.endSentinel, { code: 0, stdout: "", stderr: "" });',
  "}",
  "function dispatch(kind, metaB64, dataB64) {",
  '  const meta = JSON.parse(Buffer.from(metaB64, "base64url").toString("utf8"));',
  '  if (kind === "E") handleExec(meta);',
  '  else if (kind === "R") handleReadChunk(meta);',
  '  else if (kind === "P") handlePut(meta, dataB64 || "");',
  '  else if (kind === "U") handleUnlink(meta);',
  '  else if (kind === "H") writeFramed(meta.startSentinel, meta.endSentinel, {});',
  "}",
  "if (process.env.LANE_HERDR_P) {",
  "  const initRaw = process.env.LANE_HERDR_P;",
  '  const initData = process.env.LANE_HERDR_D || "";',
  "  try {",
  "    if (process.stdin.isTTY) process.stdin.setRawMode(true);",
  "    dispatch(initRaw[0], initRaw.slice(2), initData);",
  "  } catch (err) {",
  '    const meta = JSON.parse(Buffer.from(initRaw.slice(2), "base64").toString());',
  "    writeFramed(meta.startSentinel, meta.endSentinel, { workerError: String(err) });",
  "    return;",
  "  }",
  "}",
  'let buf = "";',
  "process.stdin.resume();",
  'process.stdin.setEncoding("utf8");',
  'process.stdin.on("data", (chunk) => {',
  "  lease.refresh();",
  // A heartbeat can arrive between fragments; neither base64 alphabet contains a period.
  '  buf += chunk.replaceAll(".", "");',
  "  const parts = buf.split(/[\\r\\n]+/);",
  '  buf = parts.pop() || "";',
  "  for (const line of parts) {",
  `    const idx = line.indexOf("${EXEC_REQ_PREFIX}");`,
  "    if (idx < 0) continue;",
  `    const body = line.slice(idx + ${EXEC_REQ_PREFIX.length});`,
  '    if (body.length < 3 || body[1] !== ":") continue;',
  "    const kind = body[0];",
  "    const rest = body.slice(2);",
  '    const sep = rest.indexOf(":");',
  "    try {",
  '      if (sep >= 0) dispatch(kind, rest.slice(0, sep), rest.slice(sep + 1));',
  '      else dispatch(kind, rest, "");',
  '    } catch (err) { process.stderr.write(String(err)); process.exit(1); }',
  "  }",
  "});",
  'process.stdin.on("end", expire);',
].join("\n");

const ARGV_LAUNCHER_SCRIPT = [
  'const { spawnSync } = require("node:child_process");',
  'const argv = JSON.parse(Buffer.from(process.env.LANE_HERDR_ARGV, "base64").toString("utf8"));',
  "const env = Object.assign({}, process.env);",
  "delete env.LANE_HERDR_ARGV; delete env.LANE_HERDR_ARGV_S; delete env.LANE_HERDR_E;",
  'const r = spawnSync(argv[0], argv.slice(1), { stdio: "inherit", env, shell: false });',
  'if (r.error) { process.stderr.write((r.error.message || String(r.error)) + "\\n"); process.exit(127); }',
  'process.exit(typeof r.status === "number" ? r.status : 1);',
].join("\n");

const REMOTE_EXEC_SCRIPT_B64 = Buffer.from(REMOTE_EXEC_SCRIPT, "utf8").toString("base64");
const ARGV_LAUNCHER_SCRIPT_B64 = Buffer.from(ARGV_LAUNCHER_SCRIPT, "utf8").toString("base64");

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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
 * Build CLI arguments for a `herdr` invocation without any shell string.
 *
 * @param {string | null} host
 * @param {string[]} [args]
 * @param {string | null} [session]
 * @returns {string[]}
 */
export function herdrArgs(host, args = [], session = null) {
  if (host !== null) {
    return ["--machine", host, ...args];
  }
  if (typeof session === "string" && session.length > 0) {
    return ["--session", session, ...args];
  }
  return [...args];
}

/**
 * Encode an opaque self-contained Herdr session reference.
 *
 * @param {HerdrRef} ref
 * @returns {string}
 */
export function encodeRef(ref) {
  if (!isPlainObject(ref) || !VALID_REF_KINDS.has(ref.kind)) {
    throw new LaneError("error", "invalid Herdr reference kind");
  }
  if (ref.host !== null && (typeof ref.host !== "string" || ref.host.length === 0)) {
    throw new LaneError("error", "invalid Herdr reference host");
  }
  if (typeof ref.workspaceId !== "string" || ref.workspaceId.length === 0) {
    throw new LaneError("error", "invalid Herdr reference workspaceId");
  }
  if (ref.tabId !== null && (typeof ref.tabId !== "string" || ref.tabId.length === 0)) {
    throw new LaneError("error", "invalid Herdr reference tabId");
  }
  if (ref.paneId !== null && (typeof ref.paneId !== "string" || ref.paneId.length === 0)) {
    throw new LaneError("error", "invalid Herdr reference paneId");
  }
  const payload = {
    v: 1,
    kind: ref.kind,
    host: ref.host,
    workspaceId: ref.workspaceId,
    tabId: ref.tabId,
    paneId: ref.paneId,
  };
  return `${REF_PREFIX}${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}`;
}

/**
 * Decode and validate an opaque Herdr session reference.
 *
 * @param {unknown} raw
 * @returns {HerdrRef}
 */
export function decodeRef(raw) {
  if (typeof raw !== "string" || !raw.startsWith(REF_PREFIX) || raw.length <= REF_PREFIX.length) {
    throw new LaneError("error", `malformed Herdr session reference: ${String(raw)}`);
  }
  const encoded = raw.slice(REF_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) {
    throw new LaneError("error", `malformed Herdr session reference: ${raw}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw new LaneError("error", `malformed Herdr session reference: ${raw}`);
  }
  if (
    !isPlainObject(parsed) ||
    parsed.v !== 1 ||
    typeof parsed.kind !== "string" ||
    !VALID_REF_KINDS.has(parsed.kind) ||
    (parsed.host !== null && (typeof parsed.host !== "string" || parsed.host.length === 0)) ||
    typeof parsed.workspaceId !== "string" ||
    parsed.workspaceId.length === 0 ||
    (parsed.tabId !== null && (typeof parsed.tabId !== "string" || parsed.tabId.length === 0)) ||
    (parsed.paneId !== null && (typeof parsed.paneId !== "string" || parsed.paneId.length === 0))
  ) {
    throw new LaneError("error", `malformed Herdr session reference: ${raw}`);
  }
  return {
    v: 1,
    kind: /** @type {HerdrRef["kind"]} */ (parsed.kind),
    host: /** @type {string | null} */ (parsed.host),
    workspaceId: /** @type {string} */ (parsed.workspaceId),
    tabId: /** @type {string | null} */ (parsed.tabId),
    paneId: /** @type {string | null} */ (parsed.paneId),
  };
}

/**
 * Translate a tmux key name to Herdr canonical key syntax.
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
    for (const [prefix, herdrMod] of MODIFIER_PREFIXES) {
      if (rest.startsWith(prefix) && rest.length > prefix.length) {
        modifiers.push(herdrMod);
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
 * Compute the workspace label for `session_grouping: source_tab` (Workrex `types.rs` rule).
 *
 * @param {{
 *   callerTabLabel?: string | null,
 *   callerWorkspaceLabel?: string | null,
 *   project: string,
 *   isLocal: boolean,
 * }} opts
 * @returns {string}
 */
export function groupedSessionLabel({ callerTabLabel = null, callerWorkspaceLabel = null, project, isLocal }) {
  const trimmedTab = typeof callerTabLabel === "string" ? callerTabLabel.trim() : "";
  const isAutoWindowLabel = /^Window [0-9a-f]+$/i.test(trimmedTab);
  const base = trimmedTab.length > 0 && !isAutoWindowLabel ? trimmedTab : project || "worktrees";
  if (
    isLocal &&
    typeof callerWorkspaceLabel === "string" &&
    callerWorkspaceLabel.length > 0 &&
    base === callerWorkspaceLabel
  ) {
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
  if (normalized === "csh" || normalized === "tcsh") {
    const escaped = command.replace(/'/g, "'\\''").replace(/!/g, "\\!").replace(/\r?\n/g, "\\\n");
    return `sh -c '${escaped}'`;
  }
  const escaped = command.replace(/'/g, "'\\''");
  return `sh -c '${escaped}'`;
}

/**
 * @typedef {
 *   | {
 *       readonly kind: "reported",
 *       readonly state: DriverState,
 *       readonly stateChangeSeq: number,
 *       readonly revision: number,
 *       readonly changedAtMs: number,
 *       readonly changedAt: string,
 *       readonly activeAtMs: number,
 *       readonly activeAt: string,
 *       readonly version: number,
 *       readonly title?: string,
 *       readonly app?: string,
 *     }
 *   | {
 *       readonly kind: "gone" | "unreported",
 *       readonly version: number,
 *     }
 * } StatusRecord
 */

/**
 * @typedef {
 *   | { kind: "gone", startedAtVersion?: number }
 *   | { kind: "unreported", startedAtVersion?: number }
 *   | {
 *       kind: "reported",
 *       state: DriverState,
 *       stateChangeSeq: number,
 *       revision: number,
 *       atMs: number,
 *       startedAtVersion?: number,
 *       title?: string,
 *       app?: string,
 *     }
 * } StatusSample
 */

/**
 * Pure single-writer reducer for a pane's `changedAt` and `activeAt` status record.
 * Stores versioned tombstones on `gone`/`unreported`, rejects stale or out-of-order samples,
 * and guarantees `changedAtMs <= activeAtMs`.
 *
 * @param {StatusRecord | null} prev
 * @param {StatusSample} sample
 * @returns {StatusRecord}
 */
export function advanceStatusRecord(prev, sample) {
  if (sample.kind === "gone" || sample.kind === "unreported") {
    if (
      prev !== null &&
      typeof sample.startedAtVersion === "number" &&
      sample.startedAtVersion < prev.version
    ) {
      return prev;
    }
    if (
      prev !== null &&
      prev.kind === sample.kind &&
      typeof sample.startedAtVersion === "number"
    ) {
      return prev;
    }
    return Object.freeze({
      kind: sample.kind,
      version: (prev?.version ?? 0) + 1,
    });
  }

  if (prev !== null && prev.kind !== "reported") {
    if (typeof sample.startedAtVersion === "number" && sample.startedAtVersion < prev.version) {
      return prev;
    }
  }

  const prevReported = prev !== null && prev.kind === "reported" ? prev : null;
  const atMs = Math.floor(sample.atMs / 1000) * 1000;
  if (prevReported !== null) {
    if (sample.stateChangeSeq < prevReported.stateChangeSeq) {
      return prevReported;
    }
    if (sample.stateChangeSeq === prevReported.stateChangeSeq && sample.revision < prevReported.revision) {
      return prevReported;
    }
    if (
      sample.stateChangeSeq === prevReported.stateChangeSeq &&
      sample.revision === prevReported.revision &&
      typeof sample.startedAtVersion === "number" &&
      sample.startedAtVersion < prevReported.version
    ) {
      return prevReported;
    }
    if (
      sample.stateChangeSeq === prevReported.stateChangeSeq &&
      sample.revision === prevReported.revision &&
      atMs < prevReported.activeAtMs
    ) {
      return prevReported;
    }
  }

  const stateChanged =
    prevReported === null ||
    prevReported.state !== sample.state ||
    prevReported.stateChangeSeq !== sample.stateChangeSeq;
  const changedAtMs = stateChanged ? Math.max(atMs, prevReported?.changedAtMs ?? 0) : prevReported.changedAtMs;
  const activityChanged = stateChanged || sample.revision !== prevReported.revision;
  const activeAtMs = activityChanged
    ? Math.max(atMs, prevReported?.activeAtMs ?? 0, changedAtMs)
    : Math.max(prevReported.activeAtMs, changedAtMs);
  const title = typeof sample.title === "string" && sample.title.length > 0 ? sample.title : undefined;
  const app = typeof sample.app === "string" && sample.app.length > 0 ? sample.app : undefined;

  if (
    prevReported !== null &&
    !stateChanged &&
    !activityChanged &&
    prevReported.title === title &&
    prevReported.app === app
  ) {
    return prevReported;
  }

  /** @type {StatusRecord} */
  const next = {
    kind: "reported",
    state: sample.state,
    stateChangeSeq: sample.stateChangeSeq,
    revision: sample.revision,
    changedAtMs,
    changedAt: new Date(changedAtMs).toISOString(),
    activeAtMs,
    activeAt: new Date(activeAtMs).toISOString(),
    version: (prev?.version ?? 0) + 1,
    ...(title !== undefined ? { title } : {}),
    ...(app !== undefined ? { app } : {}),
  };
  return Object.freeze(next);
}

/**
 * Build a complete `AgentObservation` from a single `StatusRecord` and host clock reading.
 *
 * @param {StatusRecord | null} record
 * @param {number} hostNowMs
 * @returns {AgentObservation | null}
 */
export function observationFromRecord(record, hostNowMs) {
  if (record === null || record.kind !== "reported") return null;
  const flooredNowMs = Math.floor(hostNowMs / 1000) * 1000;
  const nowMs = Math.max(flooredNowMs, record.activeAtMs, record.changedAtMs);
  /** @type {AgentObservation} */
  const obs = {
    state: record.state,
    changedAt: record.changedAt,
    activeAt: record.activeAt,
    now: new Date(nowMs).toISOString(),
  };
  if (record.title !== undefined) obs.title = record.title;
  if (record.app !== undefined) obs.app = record.app;
  return obs;
}

/**
 * Convert a new-pane percentage (1..100) to Herdr's split ratio (fraction kept by target pane).
 *
 * @param {number | undefined} percentage
 * @returns {number}
 */
export function ratioFromPercentage(percentage) {
  if (typeof percentage === "number" && Number.isFinite(percentage) && percentage >= 1 && percentage <= 100) {
    return Math.min(0.95, Math.max(0.05, Number((1 - percentage / 100).toFixed(4))));
  }
  return 0.5;
}

/**
 * @param {unknown} argv
 * @param {string} label
 */
function assertValidArgv(argv, label) {
  if (!Array.isArray(argv) || argv.length === 0 || typeof argv[0] !== "string" || argv[0].length === 0) {
    throw new LaneError("error", `${label} requires a non-empty argv array`);
  }
  for (const arg of argv) {
    if (typeof arg !== "string" || arg.includes("\0")) {
      throw new LaneError("error", `${label} argv elements must be strings without NUL bytes`);
    }
  }
}

/**
 * @param {Pane} pane
 */
function validatePane(pane) {
  if (!isPlainObject(pane)) {
    throw new LaneError("error", "pane specification must be an object");
  }
  if (pane.run !== undefined && pane.argv !== undefined) {
    throw new LaneError("error", "pane cannot specify both run and argv");
  }
  if (pane.argv !== undefined) {
    assertValidArgv(pane.argv, "pane.argv");
  }
  if (pane.run !== undefined && typeof pane.run !== "string") {
    throw new LaneError("error", "pane.run must be a string");
  }
}

/**
 * @param {OpenOpts} opts
 */
function validateOpenOpts(opts) {
  if (!isPlainObject(opts)) {
    throw new LaneError("error", "open requires an options object");
  }
  if (typeof opts.name !== "string" || opts.name.length === 0) {
    throw new LaneError("error", "open requires a non-empty name");
  }
  if (typeof opts.cwd !== "string" || opts.cwd.length === 0) {
    throw new LaneError("error", "open requires a non-empty cwd");
  }
  if (
    opts.parentSession !== undefined &&
    opts.parentSession !== null &&
    typeof opts.parentSession !== "string"
  ) {
    throw new LaneError("error", "open parentSession must be a string or null");
  }
  if (typeof opts.parentSession === "string" && opts.parentSession.includes("\0")) {
    throw new LaneError("error", "open parentSession must not contain NUL bytes");
  }
  if (opts.mode === "session" && typeof opts.parentSession === "string" && opts.parentSession.length > 0) {
    throw new LaneError("error", "open cannot set parentSession in session mode");
  }
  if (!Array.isArray(opts.windows) || opts.windows.length === 0) {
    throw new LaneError("error", "open requires a non-empty windows array");
  }
  for (const win of opts.windows) {
    if (!isPlainObject(win) || !Array.isArray(win.panes) || win.panes.length === 0) {
      throw new LaneError("error", "each window in open must have a non-empty panes array");
    }
    for (const pane of win.panes) {
      validatePane(pane);
    }
  }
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
 * @param {string[]} args
 * @param {Record<string, string>} envMap
 */
function appendEnvArgs(args, envMap) {
  for (const [k, v] of Object.entries(envMap)) {
    if (typeof v === "string") {
      args.push("--env", `${k}=${v}`);
    }
  }
}

/**
 * @param {string} bin
 * @returns {string}
 */
function quotePosixBin(bin) {
  if (/^[A-Za-z0-9_./:-]+$/.test(bin)) return bin;
  return `'${bin.replace(/'/g, "'\\''")}'`;
}

/**
 * @param {string} bin
 * @returns {string}
 */
function quotePwshBin(bin) {
  if (/^[A-Za-z0-9_./:\\-]+$/.test(bin)) return bin;
  return `'${bin.replace(/'/g, "''")}'`;
}

/**
 * @param {string} bin
 * @returns {string}
 */
function quoteCmdBin(bin) {
  if (/^[A-Za-z0-9_./:\\-]+$/.test(bin)) return bin;
  return `"${bin.replace(/"/g, '""')}"`;
}

/**
 * @param {string} nodeBin
 * @param {string | null} shellName
 * @param {string} bootstrap
 * @returns {string}
 */
function formatNodeLaunchCommand(nodeBin, shellName, bootstrap) {
  const normalized = normalizeExeName(shellName);
  if (normalized === "pwsh" || normalized === "powershell") {
    return `& ${quotePwshBin(nodeBin)} -e "${bootstrap}"; exit $LASTEXITCODE`;
  }
  if (normalized === "cmd") {
    return `${quoteCmdBin(nodeBin)} -e "${bootstrap}" & exit`;
  }
  const command = `${quotePosixBin(nodeBin)} -e "${bootstrap}"`;
  if (bootstrap === EXEC_BOOTSTRAP_EXPR) {
    if (POSIX_SHELLS.has(normalized)) return `${command}; exit`;
    // cmd.exe treats single quotes as ordinary characters and runs the enclosed exit.
    // Other shells pass the quoted argument to Node, then execute the trailing exit.
    if (!shellName) return `${command} '& exit &' ; exit`;
  }
  return `exec ${command}`;
}

/**
 * @param {TransportResult} res
 * @returns {{ code: string | null, message: string }}
 */
function parseHerdrError(res) {
  const errJson = tryParseJson(res.stderr) ?? tryParseJson(res.stdout);
  const code =
    typeof errJson?.error?.code === "string"
      ? errJson.error.code
      : typeof errJson?.code === "string"
        ? errJson.code
        : null;
  const message =
    typeof errJson?.error?.message === "string"
      ? errJson.error.message
      : typeof errJson?.message === "string"
        ? errJson.message
        : (res.stderr ?? "").trim() || (res.stdout ?? "").trim() || `exit ${res.code}`;
  return { code, message };
}

/**
 * @param {TransportResult} res
 * @returns {boolean}
 */
function isConnectionError(res) {
  if (res.spawnError) return true;
  if (res.timedOut) return true;
  const parsed = parseHerdrError(res);
  const code = (parsed.code ?? "").toLowerCase();
  if (
    code === "pane_not_found" ||
    code === "tab_not_found" ||
    code === "workspace_not_found" ||
    code === "agent_not_found"
  ) {
    return false;
  }
  if (
    code === "server_not_running" ||
    code === "connection_refused" ||
    code === "connection_failed" ||
    code === "machine_not_found" ||
    code === "unknown_machine" ||
    code === "ssh_error" ||
    code === "timeout" ||
    code === "io_error"
  ) {
    return true;
  }
  const msg = `${parsed.message}\n${res.stderr ?? ""}\n${res.stdout ?? ""}`;
  return /server_not_running|no herdr server is running|unknown machine|connection refused|unreachable|no such host|operation timed out|timed out|failed to connect|broken pipe|ssh:|remote-api-bridge|handshake|econnrefused|enoent.*herdr\.sock/i.test(
    msg,
  );
}

/**
 * @param {TransportResult} res
 * @returns {boolean}
 */
function isAgentNotFoundError(res) {
  if (isConnectionError(res)) return false;
  const parsed = parseHerdrError(res);
  const code = (parsed.code ?? "").toLowerCase();
  if (code === "agent_not_found") return true;
  return /agent_not_found|no agent/i.test(parsed.message);
}

/**
 * @param {TransportResult} res
 * @returns {boolean}
 */
function isObjectNotFoundError(res) {
  if (isConnectionError(res) || isAgentNotFoundError(res)) return false;
  const parsed = parseHerdrError(res);
  const code = (parsed.code ?? "").toLowerCase();
  if (
    code === "pane_not_found" ||
    code === "tab_not_found" ||
    code === "workspace_not_found" ||
    code === "not_found"
  ) {
    return true;
  }
  return /pane_not_found|tab_not_found|workspace_not_found|(?:pane|tab|workspace) not found|no such (?:pane|tab|workspace)|unknown (?:pane|tab|workspace)/i.test(
    parsed.message,
  );
}

/**
 * @param {Record<string, any>} proc
 * @returns {string}
 */
function extractProcessName(proc) {
  if (!isPlainObject(proc)) return "";
  if (typeof proc.name === "string" && proc.name.trim().length > 0) return proc.name.trim();
  if (typeof proc.argv0 === "string" && proc.argv0.trim().length > 0) return proc.argv0.trim();
  if (Array.isArray(proc.argv) && typeof proc.argv[0] === "string" && proc.argv[0].trim().length > 0) {
    return proc.argv[0].trim();
  }
  if (typeof proc.cmdline === "string" && proc.cmdline.trim().length > 0) {
    return proc.cmdline.trim().split(/\s+/)[0] ?? "";
  }
  return "";
}

/**
 * @param {Record<string, any>} proc
 * @returns {boolean}
 */
function isShellProcess(proc) {
  const normalized = normalizeExeName(extractProcessName(proc));
  if (!normalized) return false;
  return SHELL_NAMES.has(normalized) || LOGIN_WRAPPERS.has(normalized);
}

/**
 * @param {Record<string, any>} proc
 * @returns {boolean}
 */
function isInteractiveShellProcess(proc) {
  const normalized = normalizeExeName(extractProcessName(proc));
  if (!normalized || LOGIN_WRAPPERS.has(normalized)) return false;
  return SHELL_NAMES.has(normalized);
}

/**
 * @param {AgentObservation | null} obs
 * @returns {string | null}
 */
function observationKey(obs) {
  if (obs === null) return null;
  return JSON.stringify([obs.state, obs.changedAt, obs.activeAt, obs.title ?? null, obs.app ?? null]);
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
 * @param {string[]} argv
 * @param {{ cwd?: string, env?: Record<string, string>, timeoutMs?: number }} opts
 * @param {Record<string, string | undefined>} baseEnv
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
function spawnLocal(argv, opts, baseEnv) {
  const childEnv = opts?.env ? Object.assign({}, baseEnv, opts.env) : Object.assign({}, baseEnv);
  const timeoutMs = opts?.timeoutMs;

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd: opts?.cwd,
        env: childEnv,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      reject(
        new LaneError(
          "error",
          `failed to run "${argv[0]}": ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
      return;
    }

    /** @type {Buffer[]} */
    const stdoutChunks = [];
    /** @type {Buffer[]} */
    const stderrChunks = [];
    let settled = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let hardKill = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (hardKill !== null) {
        clearTimeout(hardKill);
        hardKill = null;
      }
    };

    if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill("SIGTERM");
        } catch {}
        hardKill = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {}
        }, 250);
        hardKill.unref?.();
        const stderr = Buffer.concat(stderrChunks).toString("utf8");
        const diagnostic = `command timed out after ${timeoutMs}ms: ${argv[0]}`;
        resolve({
          code: 1,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: stderr ? `${stderr}\n${diagnostic}` : diagnostic,
        });
      }, timeoutMs);
      timer.unref?.();
    }

    child.stdout?.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk) => stderrChunks.push(chunk));

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new LaneError("error", `failed to run "${argv[0]}": ${err.message}`));
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

/**
 * @param {string} localPath
 * @param {string} hostPath
 * @returns {Promise<void>}
 */
async function putLocalAtomic(localPath, hostPath) {
  const parent = dirname(hostPath);
  const tmpPath = join(parent, `.lane-put-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  let wroteTmp = false;

  try {
    const [bytes, info] = await Promise.all([readFile(localPath), stat(localPath)]);
    await mkdir(parent, { recursive: true });
    await writeFile(tmpPath, bytes);
    wroteTmp = true;
    try {
      await chmod(tmpPath, info.mode & 0o777);
    } catch {}
    await rename(tmpPath, hostPath);
    wroteTmp = false;
  } catch (err) {
    if (wroteTmp) {
      try {
        await unlink(tmpPath);
      } catch {}
    }
    throw new LaneError(
      "error",
      `failed to put "${localPath}" to "${hostPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Look up an environment variable value case-insensitively.
 *
 * @param {Record<string, string | undefined>} env
 * @param {string} targetLower
 * @returns {string | null}
 */
function getEnvCaseInsensitive(env, targetLower) {
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === targetLower && typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return null;
}

/**
 * Resolve the environment for spawning `herdr`.
 * `herdr --machine <host>` loads saved SSH machines from `$XDG_STATE_HOME/herdr/client/endpoints.json`
 * (falling back to `%LOCALAPPDATA%\herdr\client\endpoints.json`,
 * `%USERPROFILE%\AppData\Local\herdr\client\endpoints.json`, or
 * `$HOME/.local/state/herdr/client/endpoints.json` when `XDG_STATE_HOME` is unset).
 * When a caller sets `XDG_STATE_HOME` (including empty `""`) without provisioning Herdr's machine
 * registry there and a default registry exists, omit all case variants of `XDG_STATE_HOME` for
 * `--machine` calls so Herdr can resolve its saved machines.
 *
 * @param {string[]} args
 * @param {Record<string, string | undefined>} env
 * @param {(path: string) => boolean} [pathExists]
 * @returns {Record<string, string | undefined>}
 */
export function resolveHerdrSpawnEnv(args, env, pathExists = existsSync) {
  if (!Array.isArray(args) || args[0] !== "--machine") return env;
  if (!isPlainObject(env)) return env;

  /** @type {string[]} */
  const xdgKeys = [];
  for (const [key, value] of Object.entries(env)) {
    if (/^xdg_state_home$/i.test(key) && typeof value === "string") {
      xdgKeys.push(key);
    }
  }
  if (xdgKeys.length === 0) return env;

  for (const key of xdgKeys) {
    const val = /** @type {string} */ (env[key]);
    if (pathExists(join(val, "herdr", "client", "endpoints.json"))) {
      return env;
    }
  }

  /** @type {string[]} */
  const defaultCandidates = [];
  const localAppData = getEnvCaseInsensitive(env, "localappdata");
  if (localAppData) {
    defaultCandidates.push(join(localAppData, "herdr", "client", "endpoints.json"));
  }
  const userProfile = getEnvCaseInsensitive(env, "userprofile");
  if (userProfile) {
    defaultCandidates.push(join(userProfile, "AppData", "Local", "herdr", "client", "endpoints.json"));
  }
  const home = getEnvCaseInsensitive(env, "home");
  if (home) {
    defaultCandidates.push(join(home, ".local", "state", "herdr", "client", "endpoints.json"));
  }

  if (!defaultCandidates.some((candidate) => pathExists(candidate))) {
    return env;
  }

  const next = { ...env };
  for (const key of xdgKeys) {
    delete next[key];
  }
  return next;
}

/**
 * @param {{ herdrBin: string, env: Record<string, string | undefined>, commandTimeoutMs: number }} opts
 * @returns {HerdrTransport}
 */
function createDefaultTransport({ herdrBin, env, commandTimeoutMs }) {
  /**
   * @param {string[]} args
   * @param {{ timeoutMs?: number, signal?: AbortSignal, background?: boolean }} [runOpts]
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
      const spawnEnv = resolveHerdrSpawnEnv(args, env);
      let child;
      try {
        child = spawn(herdrBin, args, {
          env: spawnEnv,
          shell: false,
          stdio: runOpts.background ? "ignore" : ["ignore", "pipe", "pipe"],
        });
        if (runOpts.background) child.unref();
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
   * @param {string} socketPath
   * @param {Record<string, unknown>} requestObj
   * @param {SocketHandlers} [handlers]
   * @returns {SocketHandle}
   */
  function connectSocket(socketPath, requestObj, handlers = {}) {
    let closed = false;
    let buffer = "";
    let socket = null;

    const close = () => {
      if (closed) return;
      closed = true;
      handlers.signal?.removeEventListener("abort", close);
      try {
        socket?.destroy();
      } catch {}
    };

    if (handlers.signal?.aborted) {
      closed = true;
      queueMicrotask(() => handlers.onClose?.());
      return { close };
    }

    handlers.signal?.addEventListener("abort", close, { once: true });

    try {
      socket = createConnection(socketPath);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      closed = true;
      handlers.signal?.removeEventListener("abort", close);
      queueMicrotask(() => {
        handlers.onError?.(error);
        handlers.onClose?.();
      });
      return { close };
    }

    socket.on("connect", () => {
      if (closed) return;
      try {
        socket.write(`${JSON.stringify(requestObj)}\n`);
      } catch (err) {
        handlers.onError?.(err instanceof Error ? err : new Error(String(err)));
        close();
      }
    });

    socket.on("data", (chunk) => {
      if (closed) return;
      buffer += chunk.toString("utf8");
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line.length > 0) {
          const parsed = tryParseJson(line);
          handlers.onMessage?.(parsed ?? { raw: line }, line);
          if (closed) return;
        }
        nl = buffer.indexOf("\n");
      }
    });

    socket.on("error", (err) => {
      if (closed) return;
      handlers.onError?.(err);
    });

    socket.on("close", () => {
      const wasClosed = closed;
      closed = true;
      handlers.signal?.removeEventListener("abort", close);
      if (!wasClosed && buffer.trim().length > 0) {
        const line = buffer.trim();
        buffer = "";
        handlers.onMessage?.(tryParseJson(line) ?? { raw: line }, line);
      }
      handlers.onClose?.();
    });

    return { close };
  }

  return { run, connectSocket };
}

/**
 * @param {any} frame
 * @returns {{ eventType: string, data: Record<string, any> } | null}
 */
function parseSocketEventFrame(frame) {
  if (!isPlainObject(frame) || frame.error || frame.result) return null;
  if (typeof frame.event === "string") {
    const data = isPlainObject(frame.data) ? frame.data : {};
    return { eventType: frame.event, data };
  }
  if (isPlainObject(frame.data) && typeof frame.data.type === "string") {
    return { eventType: frame.data.type, data: frame.data };
  }
  return null;
}

/**
 * Create the Herdr multiplexer driver.
 *
 * @param {{
 *   transport?: HerdrTransport,
 *   execLocal?: (argv: string[], opts?: { cwd?: string, env?: Record<string, string>, timeoutMs?: number }) => Promise<{ code: number, stdout: string, stderr: string }>,
 *   putLocal?: (localPath: string, hostPath: string) => Promise<void>,
 *   readLocal?: (localPath: string) => Promise<Buffer>,
 *   statLocal?: (localPath: string) => Promise<{ mode: number }>,
 *   env?: Record<string, string | undefined>,
 *   now?: () => Date,
 *   sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
 *   session?: string | null,
 *   defaultWorkspace?: string | null,
 *   herdrBin?: string,
 *   execNodeBin?: string,
 *   timings?: Partial<typeof DEFAULT_TIMINGS>,
 *   proc?: Pick<NodeJS.Process, "on" | "off" | "listenerCount" | "kill" | "pid">,
 * }} [deps]
 * @returns {LaneDriver}
 */
export function createDriver(deps = {}) {
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? defaultSleep;
  const proc = deps.proc ?? process;
  const usesDefaultTransport = !deps.transport;
  const sessionName = typeof deps.session === "string" && deps.session.length > 0 ? deps.session : null;
  const defaultWorkspace =
    typeof deps.defaultWorkspace === "string" && deps.defaultWorkspace.length > 0
      ? deps.defaultWorkspace
      : null;
  const timings = { ...DEFAULT_TIMINGS, ...(deps.timings ?? {}) };
  const herdrBin = typeof deps.herdrBin === "string" && deps.herdrBin.length > 0 ? deps.herdrBin : "herdr";
  const transport =
    deps.transport ??
    createDefaultTransport({
      herdrBin,
      env,
      commandTimeoutMs: timings.commandTimeoutMs,
    });
  const execLocal = deps.execLocal ?? ((argv, opts = {}) => spawnLocal(argv, opts, env));
  const putLocal = deps.putLocal ?? putLocalAtomic;
  const readLocal = deps.readLocal ?? ((p) => readFile(p));
  const statLocal = deps.statLocal ?? ((p) => stat(p));

  /** @type {string | null} */
  let cachedSocketPath = null;
  let rpcSeq = 0;

  /** @type {Map<string, StatusRecord>} */
  const statusTracker = new Map();

  /**
   * @param {string} key
   * @param {StatusSample} sample
   * @returns {StatusRecord}
   */
  function applyStatusSample(key, sample) {
    const prev = statusTracker.get(key) ?? null;
    const next = advanceStatusRecord(prev, sample);
    if (next !== prev) {
      statusTracker.set(key, next);
    }
    return next;
  }

  /** @type {Map<string, number>} */
  const remoteClockOffsetCache = new Map();

  /** @type {Map<string, string>} */
  const execWorkspaceCache = new Map();

  /**
   * @typedef {{
   *   host: string,
   *   tabId: string | null,
   *   workspaceId: string | null,
   *   paneId: string,
   *   createGuard?: TransportResult["createGuard"],
   *   heartbeat?: NodeJS.Timeout,
   *   renewal?: AbortController,
   * }} ExecHelper
   */

  /** @type {Map<string, ExecHelper>} */
  const execHelpers = new Map();

  /** @type {Map<string, Promise<void>>} */
  const execQueues = new Map();

  /** @type {Set<ExecHelper>} */
  const ownedHelpers = new Set();
  let pendingOpens = 0;
  /** @type {NodeJS.Signals | null} */
  let pendingSignal = null;
  let cleanupHooksAttached = false;

  /**
   * @param {string} host
   * @param {() => Promise<any>} fn
   * @param {AbortSignal} [signal]
   * @returns {Promise<any>}
   */
  async function withHostExecLock(host, fn, signal) {
    signal?.throwIfAborted();
    const key = hostKey(host);
    const previous = execQueues.get(key) ?? Promise.resolve();
    return new Promise((resolve, reject) => {
      const cancel = () => reject(signal?.reason);
      signal?.addEventListener("abort", cancel, { once: true });
      const turn = previous.then(async () => {
        signal?.removeEventListener("abort", cancel);
        if (signal?.aborted) return;
        try {
          resolve(await fn());
        } catch (err) {
          reject(err);
        }
      });
      execQueues.set(key, turn);
      void turn.then(() => {
        if (execQueues.get(key) === turn) execQueues.delete(key);
      });
    });
  }

  function closeArgs(helper) {
    return helper.tabId ? ["tab", "close", helper.tabId] : ["workspace", "close", helper.workspaceId];
  }

  async function closeExecHelper(helper) {
    clearInterval(helper.heartbeat);
    helper.renewal?.abort();
    if (execHelpers.get(hostKey(helper.host)) === helper) execHelpers.delete(hostKey(helper.host));
    try {
      const res = await runHerdr(helper.host, closeArgs(helper));
      if (res.code === 0 || isObjectNotFoundError(res)) {
        helper.createGuard?.release();
        ownedHelpers.delete(helper);
      }
    } finally {
      if (!ownedHelpers.size && !pendingOpens) detachCleanupHooks();
    }
  }

  function onBeforeExit() {
    proc.off("beforeExit", onBeforeExit);
    void Promise.allSettled(Array.from(ownedHelpers, closeExecHelper));
  }

  function onExit() {
    detachCleanupHooks();
    execHelpers.clear();
    for (const helper of ownedHelpers) {
      clearInterval(helper.heartbeat);
      helper.renewal?.abort();
    }
    if (!usesDefaultTransport) return;
    for (const helper of ownedHelpers) {
      if (helper.createGuard) {
        helper.createGuard.abandon();
        continue;
      }
      const args = herdrArgs(helper.host, closeArgs(helper), sessionName);
      spawnSync(herdrBin, args, {
        env: resolveHerdrSpawnEnv(args, env),
        shell: false,
        stdio: "ignore",
        timeout: timings.commandTimeoutMs,
      });
    }
    ownedHelpers.clear();
  }

  function onSignal(signal) {
    if (pendingOpens) {
      // The create response contains the only ID we can safely close.
      pendingSignal = signal;
      return;
    }
    pendingSignal = null;
    onExit();
    if (!proc.listenerCount(signal)) proc.kill(proc.pid, signal);
  }

  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  if (process.platform !== "win32") signals.push("SIGQUIT");

  function attachCleanupHooks() {
    if (cleanupHooksAttached) return;
    cleanupHooksAttached = true;
    proc.on("beforeExit", onBeforeExit);
    proc.on("exit", onExit);
    for (const signal of signals) proc.on(signal, onSignal);
  }

  function detachCleanupHooks() {
    if (!cleanupHooksAttached) return;
    cleanupHooksAttached = false;
    proc.off("beforeExit", onBeforeExit);
    proc.off("exit", onExit);
    for (const signal of signals) proc.off(signal, onSignal);
  }

  /**
   * @param {string | null} host
   * @returns {string}
   */
  function hostKey(host) {
    return host ?? "";
  }

  /**
   * @param {HerdrRef} ref
   * @returns {string}
   */
  function trackerKeyFor(ref) {
    return `${hostKey(ref.host)}::${ref.workspaceId}::${ref.paneId ?? ""}`;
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
   * @param {{ timeoutMs?: number, signal?: AbortSignal, background?: boolean }} [opts]
   * @returns {Promise<TransportResult>}
   */
  function runHerdr(host, args, opts = {}) {
    return transport.run(herdrArgs(host, args, sessionName), opts);
  }

  /**
   * @param {TransportResult} res
   * @param {string} action
   * @returns {never}
   */
  function failHerdr(res, action) {
    const parsed = parseHerdrError(res);
    if (isObjectNotFoundError(res)) {
      throw new LaneError("notFound", `${action} target not found: ${parsed.message}`);
    }
    throw new LaneError("error", `${action} failed (${res.code}): ${parsed.message}`);
  }

  /**
   * @param {string | null} host
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<Record<string, any>>}
   */
  async function readSnapshot(host, opts = {}) {
    const res = await runHerdr(host, ["api", "snapshot"], opts);
    if (res.code !== 0) failHerdr(res, "herdr api snapshot");
    const parsed = tryParseJson(res.stdout);
    const snapshot = parsed?.result?.snapshot;
    if (!isPlainObject(snapshot)) {
      throw new LaneError("error", "herdr api snapshot returned invalid JSON");
    }
    const existingWsId = pickExistingWorkspaceId(host, snapshot);
    if (existingWsId) {
      execWorkspaceCache.set(hostKey(host), existingWsId);
    } else {
      execWorkspaceCache.delete(hostKey(host));
    }
    return snapshot;
  }

  /**
   * @param {TransportResult} waitRes
   * @param {string} startSentinel
   * @param {string} endSentinel
   * @returns {string | null}
   */
  function extractWaitOutputText(waitRes, startSentinel, endSentinel) {
    const parsed = tryParseJson(waitRes.stdout);
    const readObj = parsed?.result?.read;
    if (!isPlainObject(readObj) || typeof readObj.text !== "string" || readObj.truncated === true) {
      return null;
    }
    const clean = stripVTControlCharacters(readObj.text);
    const startIdx = clean.indexOf(startSentinel);
    if (startIdx < 0) return null;
    const endIdx = clean.indexOf(endSentinel, startIdx + startSentinel.length);
    if (endIdx < 0) return null;
    return clean;
  }

  /**
   * @returns {Promise<string | null>}
   */
  async function resolveSocketPath() {
    if (cachedSocketPath) return cachedSocketPath;
    const res = await runHerdr(null, ["status", "--json"]);
    if (res.code !== 0) return null;
    const parsed = tryParseJson(res.stdout);
    const sock = parsed?.server?.socket;
    if (typeof sock === "string" && sock.length > 0) {
      cachedSocketPath = sock;
      return sock;
    }
    return null;
  }

  /**
   * @param {string} socketPath
   * @param {string} method
   * @param {Record<string, unknown>} params
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [opts]
   * @returns {Promise<{ ok: boolean, result?: any, error?: any }>}
   */
  function callLocalSocketRpc(socketPath, method, params, opts = {}) {
    const id = `lane-herdr-${++rpcSeq}`;
    const timeoutMs = opts.timeoutMs ?? timings.socketRpcTimeoutMs;
    return new Promise((resolveRpc) => {
      let settled = false;
      /** @type {SocketHandle | null} */
      let handle = null;
      /** @type {ReturnType<typeof setTimeout> | null} */
      let timer = null;

      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        try {
          handle?.close();
        } catch {}
        resolveRpc(outcome);
      };

      timer = setTimeout(() => {
        finish({ ok: false, error: { message: "socket RPC timed out" } });
      }, timeoutMs);
      timer.unref?.();

      handle = transport.connectSocket(
        socketPath,
        { id, method, params },
        {
          signal: opts.signal,
          onMessage(msg) {
            if (!isPlainObject(msg)) return;
            if (msg.id !== undefined && msg.id !== id) return;
            if (msg.error) {
              finish({ ok: false, error: msg.error });
            } else {
              finish({ ok: true, result: msg.result });
            }
          },
          onError(err) {
            finish({ ok: false, error: { message: err.message } });
          },
          onClose() {
            finish({ ok: false, error: { message: "socket closed before response" } });
          },
        },
      );
    });
  }

  /**
   * @param {string | null} host
   * @param {string} paneId
   * @param {AbortSignal} [signal]
   * @returns {Promise<string | null>}
   */
  async function waitForPaneShell(host, paneId, signal) {
    const deadline = Date.now() + timings.readyTimeoutMs;
    let consecutiveReady = 0;
    while (!signal?.aborted) {
      const res = await runHerdr(host, ["pane", "process-info", "--pane", paneId], { signal });
      if (res.code !== 0) {
        if (isConnectionError(res)) failHerdr(res, "herdr pane process-info");
        consecutiveReady = 0;
      } else {
        const parsed = tryParseJson(res.stdout);
        const procInfo = parsed?.result?.process_info;
        if (isPlainObject(procInfo)) {
          const fgList = Array.isArray(procInfo.foreground_processes) ? procInfo.foreground_processes : [];
          const hasMatchingPgid =
            typeof procInfo.shell_pid !== "number" ||
            procInfo.shell_pid <= 0 ||
            typeof procInfo.foreground_process_group_id !== "number" ||
            procInfo.foreground_process_group_id <= 0 ||
            procInfo.foreground_process_group_id === procInfo.shell_pid;
          const singleShell = fgList.length === 1 && isInteractiveShellProcess(fgList[0]);
          const hasMatchingPid =
            !singleShell ||
            typeof procInfo.shell_pid !== "number" ||
            procInfo.shell_pid <= 0 ||
            typeof fgList[0]?.pid !== "number" ||
            fgList[0].pid <= 0 ||
            fgList[0].pid === procInfo.shell_pid;
          if (singleShell && hasMatchingPgid && hasMatchingPid) {
            const shellName = extractProcessName(fgList[0]);
            if (host !== null) {
              return shellName;
            }
            const readRes = await runHerdr(null, ["pane", "read", paneId, "--source", "visible"], { signal });
            if (readRes.code === 0 && readRes.stdout.trim().length > 0) {
              return shellName;
            }
            consecutiveReady += 1;
            if (consecutiveReady >= 3) {
              return shellName;
            }
          } else {
            consecutiveReady = 0;
          }
        } else {
          consecutiveReady = 0;
        }
      }
      if (Date.now() >= deadline) break;
      await sleep(timings.readyPollMs, signal);
    }
    return null;
  }

  /**
   * @param {Record<string, any>} snapshot
   * @param {string} tabId
   * @returns {string | null}
   */
  function pickPaneForTab(snapshot, tabId) {
    const panes = Array.isArray(snapshot.panes) ? snapshot.panes : [];
    const tabPanes = panes.filter((p) => isPlainObject(p) && p.tab_id === tabId && typeof p.pane_id === "string");
    if (tabPanes.length === 0) return null;
    if (typeof snapshot.focused_pane_id === "string") {
      const globalFocused = tabPanes.find((p) => p.pane_id === snapshot.focused_pane_id);
      if (globalFocused) return globalFocused.pane_id;
    }
    const localFocused = tabPanes.find((p) => p.focused === true);
    return (localFocused ?? tabPanes[0]).pane_id;
  }

  /**
   * @param {Array<Record<string, any>>} workspaces
   * @param {string | null} candidate
   * @returns {Record<string, any> | null}
   */
  function findWorkspaceByIdOrLabel(workspaces, candidate) {
    if (!candidate) return null;
    return (
      workspaces.find((w) => isPlainObject(w) && w.workspace_id === candidate) ??
      workspaces.find((w) => isPlainObject(w) && w.label === candidate) ??
      null
    );
  }

  /**
   * @param {string | null} host
   * @param {Record<string, any>} snapshot
   * @returns {Array<Record<string, any>>}
   */
  function selectableWorkspaces(host, snapshot) {
    const workspaces = Array.isArray(snapshot.workspaces) ? snapshot.workspaces : [];
    const owned = new Set();
    for (const helper of ownedHelpers) {
      if (helper.host === host && helper.workspaceId) owned.add(helper.workspaceId);
    }
    // The generated label also identifies helper workspaces owned by other lane commands.
    return workspaces.filter((ws) => {
      if (!isPlainObject(ws) || owned.has(ws.workspace_id)) return false;
      return typeof ws.label !== "string" || !/^lane-exec-[0-9a-f]{12}$/.test(ws.label);
    });
  }

  /**
   * @param {string | null} host
   * @param {Record<string, any>} snapshot
   * @param {Array<Record<string, any>>} [workspaces]
   * @returns {string | null}
   */
  function pickExistingWorkspaceId(host, snapshot, workspaces = selectableWorkspaces(host, snapshot)) {
    if (defaultWorkspace) {
      const match = findWorkspaceByIdOrLabel(workspaces, defaultWorkspace);
      if (match?.workspace_id) return match.workspace_id;
    }
    if (host === null && typeof env.HERDR_WORKSPACE_ID === "string" && env.HERDR_WORKSPACE_ID.trim().length > 0) {
      const callerWs = findWorkspaceByIdOrLabel(workspaces, env.HERDR_WORKSPACE_ID.trim());
      if (callerWs?.workspace_id) return callerWs.workspace_id;
    }
    if (typeof snapshot.focused_workspace_id === "string" && snapshot.focused_workspace_id.length > 0) {
      const focusedWs = workspaces.find((w) => isPlainObject(w) && w.workspace_id === snapshot.focused_workspace_id);
      if (focusedWs?.workspace_id) return focusedWs.workspace_id;
    }
    const first = workspaces.find((w) => isPlainObject(w) && typeof w.workspace_id === "string");
    return first?.workspace_id ?? null;
  }

  /**
   * @param {string | null} host
   * @param {Record<string, any>} snapshot
   * @param {OpenOpts} opts
   * @returns {{ kind: "existing", workspaceId: string } | { kind: "create", label: string }}
   */
  function resolveWindowWorkspace(host, snapshot, opts) {
    const workspaces = selectableWorkspaces(host, snapshot);
    if (typeof opts.parentSession === "string" && opts.parentSession.length > 0) {
      const existing = workspaces.find(
        (w) => isPlainObject(w) && w.label === opts.parentSession && typeof w.workspace_id === "string",
      );
      if (existing) {
        return { kind: "existing", workspaceId: existing.workspace_id };
      }
      return { kind: "create", label: opts.parentSession };
    }

    if (opts.group) {
      let callerTabLabel = null;
      let callerWorkspaceLabel = null;
      if (host === null) {
        const wsEnv = typeof env.HERDR_WORKSPACE_ID === "string" ? env.HERDR_WORKSPACE_ID.trim() : "";
        const tabEnv = typeof env.HERDR_TAB_ID === "string" ? env.HERDR_TAB_ID.trim() : "";
        if (wsEnv) {
          const wsObj = workspaces.find((w) => isPlainObject(w) && w.workspace_id === wsEnv);
          if (typeof wsObj?.label === "string") callerWorkspaceLabel = wsObj.label;
        }
        if (tabEnv) {
          const tabObj = (Array.isArray(snapshot.tabs) ? snapshot.tabs : []).find(
            (t) => isPlainObject(t) && t.tab_id === tabEnv,
          );
          if (typeof tabObj?.label === "string") callerTabLabel = tabObj.label;
        }
      }
      const groupLabel = groupedSessionLabel({
        callerTabLabel,
        callerWorkspaceLabel,
        project: opts.group.project,
        isLocal: host === null,
      });
      const existingGroupWs = workspaces.find(
        (w) => isPlainObject(w) && w.label === groupLabel && typeof w.workspace_id === "string",
      );
      if (existingGroupWs) {
        return { kind: "existing", workspaceId: existingGroupWs.workspace_id };
      }
      return { kind: "create", label: groupLabel };
    }

    const targetWsId = pickExistingWorkspaceId(host, snapshot, workspaces);
    if (targetWsId) {
      return { kind: "existing", workspaceId: targetWsId };
    }
    return { kind: "create", label: opts.name === "lane" ? "lane-workspace" : "lane" };
  }

  /**
   * @param {string} host
   * @param {string[]} args
   * @returns {Promise<TransportResult>}
   */
  async function createHelperResource(host, args) {
    if (!usesDefaultTransport) return runHerdr(host, args);
    const prefix = herdrArgs(host, [], sessionName);
    const child = fork(new URL("./herdr-create.mjs", import.meta.url), [], {
      env: resolveHerdrSpawnEnv([...prefix, ...args], env),
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      execArgv: [],
      detached: process.platform !== "win32",
      serialization: "json",
    });
    return new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => reject(new LaneError("error", `herdr create guard exited (${signal ?? code})`)));
      child.once("message", (reply) => {
        child.unref();
        child.channel?.unref?.();
        const abandon = () => { if (child.connected) child.disconnect(); };
        const release = () => { if (child.connected) child.send("release", () => {}); };
        resolve({ ...reply, createGuard: { release, abandon } });
      });
      child.send({ bin: herdrBin, prefix, args, timeout: timings.commandTimeoutMs }, (err) => {
        if (err) reject(err);
      });
    });
  }

  /**
   * @param {string} host
   * @param {string} initKind
   * @param {string} initMetaB64
   * @param {string} initDataB64
   * @param {string} labelToken
   * @param {AbortSignal} [signal]
   * @returns {Promise<ExecHelper>}
   */
  async function openExecHelper(host, initKind, initMetaB64, initDataB64, labelToken, signal) {
    /** @type {Record<string, string>} */
    const helperEnv = {
      LANE_HERDR_S: REMOTE_EXEC_SCRIPT_B64,
      LANE_HERDR_LEASE: String(timings.helperLeaseMs),
      LANE_HERDR_P: `${initKind}:${initMetaB64}`,
      LANE_HERDR_E: "base64",
    };
    if (initDataB64) {
      helperEnv.LANE_HERDR_D = initDataB64;
    }

    const hKey = hostKey(host);
    const cachedWsId = execWorkspaceCache.get(hKey) ?? null;
    let existingWsId = cachedWsId;
    if (!existingWsId) {
      const snapshot = await readSnapshot(host, { signal });
      existingWsId = pickExistingWorkspaceId(host, snapshot);
    }

    /** @type {string | null} */
    let disposableWsId = null;
    /** @type {string | null} */
    let disposableTabId = null;
    /** @type {string | null} */
    let paneId = null;

    let helper;
    let createGuard;
    let opening = true;
    pendingOpens++;
    attachCleanupHooks();

    function finishOpen() {
      opening = false;
      pendingOpens--;
      if (!pendingOpens && pendingSignal) onSignal(pendingSignal);
      if (!pendingOpens && !ownedHelpers.size) detachCleanupHooks();
    }

    try {
      if (existingWsId) {
        const createArgs = ["tab", "create", "--workspace", existingWsId, "--label", `lane-exec-${labelToken}`];
        appendEnvArgs(createArgs, helperEnv);
        createArgs.push("--no-focus");
        let created = await createHelperResource(host, createArgs);
        if (created.code !== 0 && cachedWsId && isObjectNotFoundError(created)) {
          execWorkspaceCache.delete(hKey);
          const snapshot = await readSnapshot(host, { signal });
          existingWsId = pickExistingWorkspaceId(host, snapshot);
          if (existingWsId) {
            const retryArgs = ["tab", "create", "--workspace", existingWsId, "--label", `lane-exec-${labelToken}`];
            appendEnvArgs(retryArgs, helperEnv);
            retryArgs.push("--no-focus");
            created = await createHelperResource(host, retryArgs);
          } else {
            created = null;
          }
        }
        if (created !== null) {
          if (created.code !== 0) failHerdr(created, "herdr tab create (exec)");
          const r = tryParseJson(created.stdout)?.result ?? {};
          createGuard = created.createGuard;
          disposableTabId = r.tab?.tab_id ?? null;
          paneId = r.root_pane?.pane_id ?? null;
        }
      }
      if (!existingWsId) {
        const createArgs = ["workspace", "create", "--label", `lane-exec-${labelToken}`];
        appendEnvArgs(createArgs, helperEnv);
        createArgs.push("--no-focus");
        const created = await createHelperResource(host, createArgs);
        if (created.code !== 0) failHerdr(created, "herdr workspace create (exec)");
        const r = tryParseJson(created.stdout)?.result ?? {};
        createGuard = created.createGuard;
        disposableWsId = r.workspace?.workspace_id ?? null;
        paneId = r.root_pane?.pane_id ?? null;
      }

      if (disposableTabId || disposableWsId) {
        helper = { host, tabId: disposableTabId, workspaceId: disposableWsId, paneId, createGuard };
        ownedHelpers.add(helper);
      }
      const interrupted = Boolean(pendingSignal) || signal?.aborted;
      finishOpen();
      if (interrupted) throw new LaneError("error", "herdr exec interrupted during helper creation");
      if (!helper || typeof paneId !== "string" || !paneId) {
        throw new LaneError("error", "herdr exec failed to obtain disposable pane ID");
      }
      execHelpers.set(hKey, helper);
      const shellName = await waitForPaneShell(host, paneId, signal);
      const execCmd = formatNodeLaunchCommand(jsBinFor(host), shellName, EXEC_BOOTSTRAP_EXPR);
      const runRes = await runHerdr(host, ["pane", "run", paneId, execCmd], { signal });
      if (runRes.code !== 0) failHerdr(runRes, "herdr pane run (exec)");
      helper.heartbeat = setInterval(async () => {
        if (helper.renewal) return;
        helper.renewal = new AbortController();
        try {
          await runHerdr(host, ["pane", "send-text", paneId, "."], { background: true, signal: helper.renewal.signal });
        } catch {
          // If the transport stays down, the worker's own lease expires.
        } finally {
          delete helper.renewal;
        }
      }, Math.max(1, Math.floor(timings.helperLeaseMs / 3)));
      helper.heartbeat.unref();
      return helper;
    } catch (err) {
      if (opening) finishOpen();
      if (helper && ownedHelpers.has(helper)) await closeExecHelper(helper);
      throw err;
    }
  }

  async function sendWorkerRequest(helper, line, signal) {
    for (let offset = 0; offset < line.length; offset += PANE_INPUT_LIMIT) {
      const part = line.slice(offset, offset + PANE_INPUT_LIMIT);
      const command = offset + part.length === line.length ? "run" : "send-text";
      const res = await runHerdr(helper.host, ["pane", command, helper.paneId, part], { signal });
      if (res.code !== 0) {
        await closeExecHelper(helper);
        if (isObjectNotFoundError(res)) return false;
        failHerdr(res, "herdr pane input (exec)");
      }
      helper.heartbeat?.refresh();
    }
    return true;
  }

  /**
   * @param {string} host
   * @param {"E" | "P" | "U" | "H"} kind
   * @param {Record<string, any> & { startSentinel: string, endSentinel: string }} meta
   * @param {string} dataB64
   * @param {string} labelToken
   * @param {number} waitTimeoutMs
   * @param {AbortSignal | undefined} signal
   * @returns {Promise<{ helper: ExecHelper, timedOut: true } | { helper: ExecHelper, timedOut: false, envelope: Record<string, any> }>}
   */
  async function dispatchHelperEnvelope(host, kind, meta, dataB64, labelToken, waitTimeoutMs, signal) {
    const hKey = hostKey(host);
    const metaB64 = Buffer.from(JSON.stringify(meta)).toString("base64");
    const line = `${EXEC_REQ_PREFIX}${kind}:${metaB64}${dataB64 ? ":" + dataB64 : ""}`;
    let helper = execHelpers.get(hKey) ?? null;
    if (helper && !await sendWorkerRequest(helper, line, signal)) helper = null;

    if (!helper) {
      if (metaB64.length + 2 <= INITIAL_REQUEST_LIMIT && dataB64.length <= INITIAL_REQUEST_LIMIT) {
        helper = await openExecHelper(host, kind, metaB64, dataB64, labelToken, signal);
      } else {
        // Wait until the worker owns the terminal before sending large frames.
        const ready = await dispatchHelperEnvelope(host, "H", {
          startSentinel: `__LH_READY_S_${labelToken}__`,
          endSentinel: `__LH_READY_E_${labelToken}__`,
        }, "", labelToken, timings.execWaitMs, signal);
        if (ready.timedOut) return ready;
        helper = ready.helper;
        if (!await sendWorkerRequest(helper, line, signal)) {
          throw new LaneError("notFound", "herdr exec helper disappeared during startup");
        }
      }
    }

    const waitRes = await runHerdr(
      host,
      [
        "pane",
        "wait-output",
        helper.paneId,
        "--match",
        meta.endSentinel,
        "--source",
        "recent-unwrapped",
        "--timeout",
        String(waitTimeoutMs),
      ],
      { timeoutMs: waitTimeoutMs + 5_000, signal },
    );
    if (waitRes.code !== 0) {
      const parsedWaitErr = parseHerdrError(waitRes);
      const waitErrCode = (parsedWaitErr.code ?? "").toLowerCase();
      if (waitErrCode === "timeout") {
        await closeExecHelper(helper);
        return { helper, timedOut: true };
      }
      await closeExecHelper(helper);
      failHerdr(waitRes, "herdr pane wait-output (exec)");
    }

    let envelope = null;
    const waitClean = extractWaitOutputText(waitRes, meta.startSentinel, meta.endSentinel);
    if (waitClean !== null) {
      const wStart = waitClean.indexOf(meta.startSentinel);
      const wEnd = wStart >= 0 ? waitClean.indexOf(meta.endSentinel, wStart + meta.startSentinel.length) : -1;
      if (wStart >= 0 && wEnd >= 0) {
        const wB64 = waitClean.slice(wStart + meta.startSentinel.length, wEnd).replace(/\s+/g, "");
        try {
          const parsed = JSON.parse(Buffer.from(wB64, "base64").toString("utf8"));
          if (isPlainObject(parsed)) {
            envelope = parsed;
          }
        } catch {}
      }
    }
    if (envelope === null) {
      const readRes = await runHerdr(
        host,
        ["pane", "read", helper.paneId, "--source", "recent-unwrapped", "--lines", "4000"],
        { signal },
      );
      if (readRes.code !== 0) {
        await closeExecHelper(helper);
        failHerdr(readRes, "herdr pane read (exec)");
      }
      const clean = stripVTControlCharacters(readRes.stdout);
      const startIdx = clean.indexOf(meta.startSentinel);
      const endIdx = startIdx >= 0 ? clean.indexOf(meta.endSentinel, startIdx + meta.startSentinel.length) : -1;
      if (startIdx < 0 || endIdx < 0) {
        await closeExecHelper(helper);
        throw new LaneError("error", "herdr remote exec output missing framing sentinels");
      }
      const framedB64 = clean.slice(startIdx + meta.startSentinel.length, endIdx).replace(/\s+/g, "");
      try {
        envelope = JSON.parse(Buffer.from(framedB64, "base64").toString("utf8"));
      } catch {
        await closeExecHelper(helper);
        throw new LaneError("error", "herdr remote exec returned corrupt framing payload");
      }
      if (!isPlainObject(envelope)) {
        await closeExecHelper(helper);
        throw new LaneError("error", "herdr remote exec returned non-object framing payload");
      }
    }

    if (typeof envelope.workerError === "string") {
      await closeExecHelper(helper);
      throw new LaneError("error", `herdr remote worker failed: ${envelope.workerError}`);
    }
    helper.createGuard?.release();
    delete helper.createGuard;
    return { helper, timedOut: false, envelope };
  }

  /**
   * @param {string} host
   * @param {string[]} argv
   * @param {{ cwd?: string, env?: Record<string, string>, timeoutMs?: number }} opts
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
   */
  async function execOnHelper(host, argv, opts = {}, signal) {
    if (signal?.aborted) {
      throw new LaneError("error", "herdr remote exec aborted");
    }
    const token = randomBytes(6).toString("hex");
    const startSentinel = `__LANE_HERDR_S_${token}__`;
    const endSentinel = `__LANE_HERDR_E_${token}__`;
    const payload = {
      argv,
      cwd: opts.cwd,
      env: opts.env,
      timeoutMs: opts.timeoutMs,
      token,
      maxInlineB64: REMOTE_EXEC_CHUNK_B64_LEN,
      startSentinel,
      endSentinel,
    };

    const hasCallerTimeout =
      typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0;
    const waitTimeoutMs = hasCallerTimeout
      ? Math.max(Math.ceil(opts.timeoutMs) + timings.execWaitGraceMs, timings.execWaitGraceMs)
      : timings.execWaitMs;

    const dispatched = await dispatchHelperEnvelope(host, "E", payload, "", token, waitTimeoutMs, signal);
    if (dispatched.timedOut) {
      return {
        code: 1,
        stdout: "",
        stderr: `remote exec timed out waiting for output after ${waitTimeoutMs}ms`,
      };
    }

    const helper = dispatched.helper;
    let envelope = dispatched.envelope;
    if (
      typeof envelope.__laneHerdrFile === "string" &&
      envelope.__laneHerdrFile.length > 0 &&
      typeof envelope.len === "number" &&
      Number.isFinite(envelope.len) &&
      envelope.len > 0
    ) {
      const remoteSpillFile = envelope.__laneHerdrFile;
      try {
        const totalLen = Math.floor(envelope.len);
        const chunks = [];
        const chunkTimeoutMs = Math.max(timings.execWaitGraceMs, 15_000);
        for (let offset = 0; offset < totalLen; offset += REMOTE_EXEC_CHUNK_B64_LEN) {
          const len = Math.min(REMOTE_EXEC_CHUNK_B64_LEN, totalLen - offset);
          const isLast = offset + len >= totalLen;
          const chunkToken = randomBytes(6).toString("hex");
          const chunkStart = `__LHRC_S_${chunkToken}__`;
          const chunkEnd = `__LHRC_E_${chunkToken}__`;
          const reqB64Url = Buffer.from(
            JSON.stringify({
              file: remoteSpillFile,
              offset,
              len,
              start: chunkStart,
              end: chunkEnd,
              unlink: isLast,
            }),
            "utf8",
          ).toString("base64url");
          const chunkRunRes = await runHerdr(host, ["pane", "run", helper.paneId, `${EXEC_REQ_PREFIX}R:${reqB64Url}`], {
            signal,
          });
          if (chunkRunRes.code !== 0) {
            failHerdr(chunkRunRes, "herdr pane run (exec chunk)");
          }

          const chunkWaitRes = await runHerdr(
            host,
            [
              "pane",
              "wait-output",
              helper.paneId,
              "--match",
              chunkEnd,
              "--source",
              "recent-unwrapped",
              "--timeout",
              String(chunkTimeoutMs),
            ],
            { timeoutMs: chunkTimeoutMs + 5_000, signal },
          );
          if (chunkWaitRes.code !== 0) {
            failHerdr(chunkWaitRes, "herdr pane wait-output (exec chunk)");
          }

          let chunkClean = extractWaitOutputText(chunkWaitRes, chunkStart, chunkEnd);
          if (chunkClean === null) {
            const chunkReadRes = await runHerdr(
              host,
              ["pane", "read", helper.paneId, "--source", "recent-unwrapped", "--lines", "4000"],
              { signal },
            );
            if (chunkReadRes.code !== 0) {
              failHerdr(chunkReadRes, "herdr pane read (exec chunk)");
            }
            chunkClean = stripVTControlCharacters(chunkReadRes.stdout);
          }
          const cStart = chunkClean.indexOf(chunkStart);
          const cEnd = cStart >= 0 ? chunkClean.indexOf(chunkEnd, cStart + chunkStart.length) : -1;
          if (cStart < 0 || cEnd < 0) {
            throw new LaneError("error", "herdr remote exec chunk output missing framing sentinels");
          }
          const chunk = chunkClean.slice(cStart + chunkStart.length, cEnd).replace(/\s+/g, "");
          if (chunk.length !== len) throw new LaneError("error", "herdr remote exec returned an incomplete chunk");
          chunks.push(chunk);
        }
        try {
          envelope = JSON.parse(Buffer.from(chunks.join(""), "base64").toString("utf8"));
        } catch {
          throw new LaneError("error", "herdr remote exec returned corrupt chunked framing payload");
        }
        if (!isPlainObject(envelope)) {
          throw new LaneError("error", "herdr remote exec returned non-object chunked framing payload");
        }
      } catch (err) {
        await closeExecHelper(helper).catch(() => {});
        try {
          const cleanToken = randomBytes(6).toString("hex");
          await dispatchHelperEnvelope(host, "U", {
            file: remoteSpillFile,
            startSentinel: `__LHRC_S_${cleanToken}__`,
            endSentinel: `__LHRC_E_${cleanToken}__`,
          }, "", cleanToken, 5_000);
        } catch {
          const replacement = execHelpers.get(hostKey(host));
          if (replacement) await closeExecHelper(replacement).catch(() => {});
        }
        throw err;
      }
    }

    const stdout = typeof envelope.stdout === "string" ? envelope.stdout : "";
    const stderr = typeof envelope.stderr === "string" ? envelope.stderr : "";

    if (typeof envelope.spawnError === "string" && envelope.spawnError.length > 0) {
      throw new LaneError("error", `failed to run "${argv[0]}": ${envelope.spawnError}`);
    }
    if (envelope.timedOut) {
      const diagnostic = `command timed out: ${argv[0]}`;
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
  }

  /**
   * @param {string} host
   * @param {string} hostPath
   * @param {string} tmpSuffix
   * @param {number | null} mode
   * @param {string} chunkB64
   * @param {boolean} isFirst
   * @param {boolean} isLast
   * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
   */
  async function putChunkRemote(host, hostPath, tmpSuffix, mode, chunkB64, isFirst, isLast) {
    return withHostExecLock(host, async () => {
      const token = randomBytes(6).toString("hex");
      const meta = {
        dst: hostPath,
        tmp: tmpSuffix,
        mode,
        isFirst,
        isLast,
        length: chunkB64.length,
        startSentinel: `__LANE_HERDR_S_${token}__`,
        endSentinel: `__LANE_HERDR_E_${token}__`,
      };
      const dispatched = await dispatchHelperEnvelope(host, "P", meta, chunkB64, token, timings.execWaitMs, undefined);
      if (dispatched.timedOut) {
        return {
          code: 1,
          stdout: "",
          stderr: `remote put timed out waiting for output after ${timings.execWaitMs}ms`,
        };
      }
      return {
        code: typeof dispatched.envelope.code === "number" ? dispatched.envelope.code : 1,
        stdout: typeof dispatched.envelope.stdout === "string" ? dispatched.envelope.stdout : "",
        stderr: typeof dispatched.envelope.stderr === "string" ? dispatched.envelope.stderr : "",
      };
    });
  }

  /**
   * @param {string} host
   * @param {string} hostPath
   * @param {string} tmpSuffix
   */
  async function unlinkPutTmpRemote(host, hostPath, tmpSuffix) {
    return withHostExecLock(host, async () => {
      const token = randomBytes(6).toString("hex");
      const meta = {
        dst: hostPath,
        tmp: tmpSuffix,
        startSentinel: `__LANE_HERDR_S_${token}__`,
        endSentinel: `__LANE_HERDR_E_${token}__`,
      };
      await dispatchHelperEnvelope(host, "U", meta, "", token, timings.execWaitGraceMs, undefined);
    });
  }

  /**
   * @param {string} host
   * @param {AbortSignal} [signal]
   * @returns {Promise<number>}
   */
  async function measureRemoteClockOffset(host, signal) {
    const key = hostKey(host);
    if (remoteClockOffsetCache.has(key)) {
      return remoteClockOffsetCache.get(key) ?? 0;
    }
    return withHostExecLock(host, async () => {
      if (remoteClockOffsetCache.has(key)) return remoteClockOffsetCache.get(key);
      try {
        const t0 = now().getTime();
        const res = await execOnHelper(
          host,
          [jsBinFor(host), "-e", "process.stdout.write(String(Date.now()))"],
          { timeoutMs: timings.clockProbeTimeoutMs },
          signal,
        );
        signal?.throwIfAborted();
        const t1 = now().getTime();
        const remoteMs = Number(res.stdout.trim());
        if (res.code === 0 && Number.isFinite(remoteMs) && remoteMs > 0) {
          const offset = remoteMs - Math.round((t0 + t1) / 2);
          remoteClockOffsetCache.set(key, offset);
          return offset;
        }
      } catch {
        signal?.throwIfAborted();
      }
      return 0;
    }, signal);
  }

  /**
   * @param {string | null} host
   * @param {string} workspaceId
   * @param {string | null} tabId
   * @param {string | null} paneId
   * @param {HerdrRef["kind"]} [kind]
   */
  async function focusTarget(host, workspaceId, tabId, paneId, kind = "window") {
    if (host === null && paneId) {
      const socketPath = await resolveSocketPath();
      if (socketPath) {
        const rpc = await callLocalSocketRpc(socketPath, "pane.focus", { pane_id: paneId });
        if (rpc.ok) return;
        const rpcCode = typeof rpc.error?.code === "string" ? rpc.error.code.toLowerCase() : "";
        if (
          rpcCode === "workspace_not_found" ||
          (rpcCode === "tab_not_found" && kind !== "session") ||
          (rpcCode === "pane_not_found" && kind === "pane")
        ) {
          throw new LaneError("notFound", `herdr pane.focus target not found: ${rpc.error?.message ?? paneId}`);
        }
      }
    }

    if (kind === "pane" && paneId) {
      const paneCheck = await runHerdr(host, ["pane", "get", paneId]);
      if (paneCheck.code !== 0) failHerdr(paneCheck, "herdr pane get");
    } else if (kind === "window" && tabId) {
      const tabCheck = await runHerdr(host, ["tab", "get", tabId]);
      if (tabCheck.code !== 0) failHerdr(tabCheck, "herdr tab get");
    }

    const wsRes = await runHerdr(host, ["workspace", "focus", workspaceId]);
    if (wsRes.code !== 0) failHerdr(wsRes, "herdr workspace focus");

    if (tabId) {
      const tabRes = await runHerdr(host, ["tab", "focus", tabId]);
      if (tabRes.code !== 0) {
        if (!(kind === "session" && isObjectNotFoundError(tabRes))) {
          failHerdr(tabRes, "herdr tab focus");
        }
      }
    }

    if (paneId) {
      const agentRes = await runHerdr(host, ["agent", "focus", paneId]);
      if (agentRes.code !== 0 && !isAgentNotFoundError(agentRes) && !isObjectNotFoundError(agentRes)) {
        if (isConnectionError(agentRes)) failHerdr(agentRes, "herdr agent focus");
      }
    }
  }

  /**
   * @param {Record<string, string> | undefined} baseEnv
   * @param {Pane} pane
   * @returns {Record<string, string>}
   */
  function buildPaneEnv(baseEnv, pane) {
    const merged = mergeEnv(baseEnv, pane.env);
    if (Array.isArray(pane.argv) && pane.argv.length > 0) {
      merged.LANE_HERDR_ARGV = Buffer.from(JSON.stringify(pane.argv), "utf8").toString("base64");
      merged.LANE_HERDR_ARGV_S = ARGV_LAUNCHER_SCRIPT_B64;
      merged.LANE_HERDR_E = "base64";
    }
    return merged;
  }

  /**
   * @param {string | null} host
   * @param {string} paneId
   * @param {Pane} pane
   */
  async function launchPaneProgram(host, paneId, pane) {
    const hasArgv = Array.isArray(pane.argv) && pane.argv.length > 0;
    const hasRun = typeof pane.run === "string" && pane.run.length > 0;
    if (!hasArgv && !hasRun) return;

    const shellName = await waitForPaneShell(host, paneId);
    const command = hasArgv
      ? formatNodeLaunchCommand(jsBinFor(host), shellName, ARGV_BOOTSTRAP_EXPR)
      : wrapForNonPosixShell(/** @type {string} */ (pane.run), shellName);

    const res = await runHerdr(host, ["pane", "run", paneId, command]);
    if (res.code !== 0) failHerdr(res, "herdr pane run");
  }

  /**
   * @param {HerdrRef} ref
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<AgentObservation | null>}
   */
  async function readStatus(ref, opts = {}) {
    const tKey = trackerKeyFor(ref);
    if (!ref.paneId) {
      applyStatusSample(tKey, { kind: "gone" });
      return null;
    }

    const startedAtVersion = statusTracker.get(tKey)?.version ?? 0;

    const [paneRes, procRes, agentRes] = await Promise.all([
      runHerdr(ref.host, ["pane", "get", ref.paneId], opts),
      runHerdr(ref.host, ["pane", "process-info", "--pane", ref.paneId], opts),
      runHerdr(ref.host, ["agent", "get", ref.paneId], opts),
    ]);

    for (const r of [paneRes, procRes, agentRes]) {
      if (r.code !== 0 && isConnectionError(r)) {
        failHerdr(r, "herdr status");
      }
    }

    if (
      (paneRes.code !== 0 && isObjectNotFoundError(paneRes)) ||
      (procRes.code !== 0 && isObjectNotFoundError(procRes))
    ) {
      const next = applyStatusSample(tKey, { kind: "gone", startedAtVersion });
      if (next.kind !== "reported") return null;
      const hostNowMs =
        ref.host === null
          ? now().getTime()
          : (await measureRemoteClockOffset(ref.host, opts.signal)) + now().getTime();
      return observationFromRecord(next, hostNowMs);
    }

    if (paneRes.code !== 0) failHerdr(paneRes, "herdr pane get");
    if (procRes.code !== 0) failHerdr(procRes, "herdr pane process-info");

    /** @type {Record<string, any> | null} */
    let agentInfo = null;
    if (agentRes.code === 0) {
      const parsedAgent = tryParseJson(agentRes.stdout);
      agentInfo = isPlainObject(parsedAgent?.result?.agent) ? parsedAgent.result.agent : null;
    } else if (!isAgentNotFoundError(agentRes) && !isObjectNotFoundError(agentRes)) {
      failHerdr(agentRes, "herdr agent get");
    }

    const paneInfo = tryParseJson(paneRes.stdout)?.result?.pane;
    const procInfo = tryParseJson(procRes.stdout)?.result?.process_info;
    if (!isPlainObject(paneInfo)) {
      throw new LaneError("error", "herdr pane get returned invalid JSON");
    }
    if (!isPlainObject(procInfo)) {
      throw new LaneError("error", "herdr pane process-info returned invalid JSON");
    }

    const fgList = Array.isArray(procInfo.foreground_processes) ? procInfo.foreground_processes : [];
    const nonShellProcs = fgList.filter((p) => !isShellProcess(p));
    if (fgList.length === 0 || nonShellProcs.length === 0) {
      const next = applyStatusSample(tKey, { kind: "gone", startedAtVersion });
      if (next.kind !== "reported") return null;
      const hostNowMs =
        ref.host === null
          ? now().getTime()
          : (await measureRemoteClockOffset(ref.host, opts.signal)) + now().getTime();
      return observationFromRecord(next, hostNowMs);
    }

    const primaryProc = nonShellProcs[0];
    const rawApp = extractProcessName(primaryProc);
    const app = rawApp ? exeBasename(rawApp).replace(/^-+/, "") : "";

    const rawTitle =
      paneInfo.terminal_title_stripped ??
      paneInfo.terminal_title ??
      paneInfo.title ??
      paneInfo.label ??
      null;
    const title = typeof rawTitle === "string" && rawTitle.length > 0 ? rawTitle : undefined;

    const sampledAt = now().getTime();
    const offset = ref.host === null ? 0 : await measureRemoteClockOffset(ref.host, opts.signal);
    const hostNowMs = ref.host === null ? sampledAt : now().getTime() + offset;
    const flooredHostMs = Math.floor(hostNowMs / 1000) * 1000;

    const rawState = agentInfo?.agent_status ?? paneInfo.agent_status ?? "unknown";
    const state = /** @type {DriverState} */ (VALID_DRIVER_STATES.has(rawState) ? rawState : "unknown");
    const stateChangeSeq = typeof agentInfo?.state_change_seq === "number" ? agentInfo.state_change_seq : 0;
    const revision =
      typeof agentInfo?.revision === "number"
        ? agentInfo.revision
        : typeof paneInfo.revision === "number"
          ? paneInfo.revision
          : 0;

    if (agentInfo === null || (state === "unknown" && stateChangeSeq === 0)) {
      const next = applyStatusSample(tKey, { kind: "unreported", startedAtVersion });
      if (next.kind === "reported") {
        return observationFromRecord(next, hostNowMs);
      }
      if (next.kind === "gone") {
        return null;
      }
      /** @type {AgentObservation} */
      const obs = {
        state: "unknown",
        changedAt: null,
        activeAt: null,
        now: new Date(flooredHostMs).toISOString(),
      };
      if (title !== undefined) obs.title = title;
      if (app.length > 0) obs.app = app;
      return obs;
    }

    const record = applyStatusSample(tKey, {
      kind: "reported",
      state,
      stateChangeSeq,
      revision,
      atMs: sampledAt + offset,
      startedAtVersion,
      title,
      app: app.length > 0 ? app : undefined,
    });
    return observationFromRecord(record, hostNowMs);
  }

  /** @type {LaneDriver} */
  const driver = {
    id: "herdr",

    async available(host) {
      try {
        if (host === null) {
          const res = await runHerdr(null, ["status", "--json"]);
          if (res.code !== 0) return false;
          const parsed = tryParseJson(res.stdout);
          if (typeof parsed?.server?.socket === "string" && parsed.server.socket.length > 0) {
            cachedSocketPath = parsed.server.socket;
          }
          return parsed?.server?.running === true && parsed?.server?.compatible !== false;
        }
        const res = await runHerdr(host, ["api", "snapshot"]);
        if (res.code !== 0) return false;
        const parsed = tryParseJson(res.stdout);
        return isPlainObject(parsed?.result?.snapshot);
      } catch {
        return false;
      }
    },

    async epoch(_host) {
      return null;
    },

    async exec(host, argv, opts = {}) {
      assertValidArgv(argv, "exec");
      if (host === null) {
        return execLocal(argv, {
          cwd: opts?.cwd,
          env: opts?.env,
          timeoutMs: opts?.timeoutMs,
        });
      }
      return withHostExecLock(host, () => execOnHelper(host, argv, opts));
    },

    async put(host, localPath, hostPath) {
      if (typeof localPath !== "string" || localPath.length === 0) {
        throw new LaneError("error", "put requires a non-empty localPath");
      }
      if (typeof hostPath !== "string" || hostPath.length === 0) {
        throw new LaneError("error", "put requires a non-empty hostPath");
      }
      if (host === null) {
        await putLocal(localPath, hostPath);
        return;
      }

      let bytes;
      /** @type {number | null} */
      let mode = null;
      try {
        bytes = await readLocal(localPath);
      } catch (err) {
        throw new LaneError(
          "error",
          `failed to read local file "${localPath}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      try {
        const info = await statLocal(localPath);
        if (typeof info?.mode === "number") mode = info.mode & 0o777;
      } catch {}

      const b64 = Buffer.from(bytes).toString("base64");
      const tmpSuffix = `.lane-put-${process.pid}-${randomBytes(6).toString("hex")}.tmp`;

      const firstLimit = execHelpers.has(hostKey(host)) ? REMOTE_PUT_CHUNK_B64_LEN : INITIAL_REQUEST_LIMIT;
      if (b64.length <= firstLimit) {
        const res = await putChunkRemote(host, hostPath, tmpSuffix, mode, b64, true, true);
        if (res.code !== 0) {
          throw new LaneError(
            "error",
            `remote put failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`,
          );
        }
        return;
      }

      let attemptedTmp = false;
      try {
        for (let offset = 0; offset < b64.length;) {
          const chunk = b64.slice(offset, offset + (offset === 0 ? firstLimit : REMOTE_PUT_CHUNK_B64_LEN));
          const isFirst = offset === 0;
          offset += chunk.length;
          const isLast = offset === b64.length;
          if (isFirst) attemptedTmp = true;
          const res = await putChunkRemote(host, hostPath, tmpSuffix, mode, chunk, isFirst, isLast);
          if (res.code !== 0) {
            throw new LaneError(
              "error",
              `remote chunked put failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`,
            );
          }
          if (isLast) attemptedTmp = false;
        }
      } catch (err) {
        if (attemptedTmp) {
          try {
            await unlinkPutTmpRemote(host, hostPath, tmpSuffix);
          } catch {}
        }
        throw err;
      }
    },

    async open(host, opts) {
      validateOpenOpts(opts);

      /** @type {string} */
      let workspaceId;
      /** @type {string | null} */
      let createdWorkspaceId = null;
      /** @type {string[]} */
      const createdTabIds = [];
      /** @type {Array<{ win: OpenOpts["windows"][number], tabId: string, paneToId: Map<number, string> }>} */
      const createdWindows = [];

      /**
       * @param {OpenOpts["windows"][number]} win
       * @param {string} tabId
       * @param {string} rootPaneId
       */
      async function populateWindowPanes(win, tabId, rootPaneId) {
        /** @type {Map<number, string>} */
        const paneToId = new Map([[0, rootPaneId]]);
        let lastPaneId = rootPaneId;

        if (typeof win.panes[0].name === "string" && win.panes[0].name.length > 0) {
          const renRes = await runHerdr(host, ["pane", "rename", rootPaneId, win.panes[0].name]);
          if (renRes.code !== 0) failHerdr(renRes, "herdr pane rename");
        }

        for (let pIdx = 1; pIdx < win.panes.length; pIdx += 1) {
          const pane = win.panes[pIdx];
          if (pane.split !== "horizontal" && pane.split !== "vertical") continue;

          const targetPaneId =
            typeof pane.target === "number" && Number.isInteger(pane.target) && paneToId.has(pane.target)
              ? /** @type {string} */ (paneToId.get(pane.target))
              : lastPaneId;
          const direction = pane.split === "vertical" ? "down" : "right";
          const splitArgs = ["pane", "split", targetPaneId, "--direction", direction];
          if (typeof pane.percentage === "number" && Number.isFinite(pane.percentage)) {
            splitArgs.push("--ratio", String(ratioFromPercentage(pane.percentage)));
          }
          splitArgs.push("--cwd", opts.cwd);
          appendEnvArgs(splitArgs, buildPaneEnv(opts.env, pane));
          splitArgs.push("--no-focus");

          const splitRes = await runHerdr(host, splitArgs);
          if (splitRes.code !== 0) failHerdr(splitRes, "herdr pane split");
          const newPaneId = tryParseJson(splitRes.stdout)?.result?.pane?.pane_id;
          if (typeof newPaneId !== "string" || newPaneId.length === 0) {
            throw new LaneError("error", "herdr pane split returned no pane ID");
          }

          if (typeof pane.name === "string" && pane.name.length > 0) {
            const renRes = await runHerdr(host, ["pane", "rename", newPaneId, pane.name]);
            if (renRes.code !== 0) failHerdr(renRes, "herdr pane rename");
          }

          paneToId.set(pIdx, newPaneId);
          lastPaneId = newPaneId;
        }

        createdWindows.push({ win, tabId, paneToId });
      }

      /**
       * @param {OpenOpts["windows"][number]} win
       * @param {string | null} label
       * @param {boolean} focusTab
       */
      async function createTabWindow(win, label, focusTab) {
        const tabArgs = ["tab", "create", "--workspace", workspaceId];
        if (typeof label === "string" && label.length > 0) {
          tabArgs.push("--label", label);
        }
        tabArgs.push("--cwd", opts.cwd);
        appendEnvArgs(tabArgs, buildPaneEnv(opts.env, win.panes[0]));
        tabArgs.push(focusTab ? "--focus" : "--no-focus");

        const tabRes = await runHerdr(host, tabArgs);
        if (tabRes.code !== 0) failHerdr(tabRes, "herdr tab create");
        const r = tryParseJson(tabRes.stdout)?.result ?? {};
        const tabId = r.tab?.tab_id;
        const rootPaneId = r.root_pane?.pane_id;
        if (typeof tabId !== "string" || tabId.length === 0 || typeof rootPaneId !== "string" || rootPaneId.length === 0) {
          throw new LaneError("error", "herdr tab create returned no tab/pane ID");
        }
        createdTabIds.push(tabId);
        await populateWindowPanes(win, tabId, rootPaneId);
      }

      /**
       * @param {string} wsLabel
       * @param {string | null} initialTabLabel
       */
      async function createWorkspaceWithFirstWindow(wsLabel, initialTabLabel) {
        const win0 = opts.windows[0];
        const wsArgs = ["workspace", "create", "--label", wsLabel, "--cwd", opts.cwd];
        appendEnvArgs(wsArgs, buildPaneEnv(opts.env, win0.panes[0]));
        wsArgs.push(opts.focus ? "--focus" : "--no-focus");

        const wsRes = await runHerdr(host, wsArgs);
        if (wsRes.code !== 0) failHerdr(wsRes, "herdr workspace create");
        const r = tryParseJson(wsRes.stdout)?.result ?? {};
        const wsId = r.workspace?.workspace_id;
        const tabId = r.tab?.tab_id;
        const rootPaneId = r.root_pane?.pane_id;
        if (
          typeof wsId !== "string" ||
          wsId.length === 0 ||
          typeof tabId !== "string" ||
          tabId.length === 0 ||
          typeof rootPaneId !== "string" ||
          rootPaneId.length === 0
        ) {
          throw new LaneError("error", "herdr workspace create returned incomplete IDs");
        }
        workspaceId = wsId;
        createdWorkspaceId = wsId;
        if (typeof initialTabLabel === "string" && initialTabLabel.length > 0) {
          const renRes = await runHerdr(host, ["tab", "rename", tabId, initialTabLabel]);
          if (renRes.code !== 0) failHerdr(renRes, "herdr tab rename");
        }
        await populateWindowPanes(win0, tabId, rootPaneId);
      }

      try {
        if (opts.mode === "session") {
          const tab0Name =
            typeof opts.windows[0].name === "string" && opts.windows[0].name.length > 0
              ? opts.windows[0].name
              : null;
          await createWorkspaceWithFirstWindow(opts.name, tab0Name);
          for (let wIdx = 1; wIdx < opts.windows.length; wIdx += 1) {
            const win = opts.windows[wIdx];
            const label = typeof win.name === "string" && win.name.length > 0 ? win.name : null;
            await createTabWindow(win, label, false);
          }
        } else {
          const snapshot = await readSnapshot(host);
          const target = resolveWindowWorkspace(host, snapshot, opts);
          if (target.kind === "existing") {
            workspaceId = target.workspaceId;
            await createTabWindow(opts.windows[0], opts.name, Boolean(opts.focus));
          } else {
            await createWorkspaceWithFirstWindow(target.label, opts.name);
          }
          for (let wIdx = 1; wIdx < opts.windows.length; wIdx += 1) {
            const win = opts.windows[wIdx];
            const label = typeof win.name === "string" && win.name.length > 0 ? win.name : null;
            await createTabWindow(win, label, false);
          }
        }

        /** @type {{ tabId: string, paneId: string, zoom: boolean } | null} */
        let focusTargetPane = null;

        for (const cw of createdWindows) {
          for (let pIdx = 0; pIdx < cw.win.panes.length; pIdx += 1) {
            const paneId = cw.paneToId.get(pIdx);
            if (!paneId) continue;
            const pane = cw.win.panes[pIdx];
            if (pane.focus || pane.zoom) {
              focusTargetPane = { tabId: cw.tabId, paneId, zoom: Boolean(pane.zoom) };
            }
            await launchPaneProgram(host, paneId, pane);
          }
        }

        const openKind = opts.mode === "session" ? "session" : "window";
        if (opts.focus) {
          const chosenFocus = focusTargetPane ?? {
            tabId: createdWindows[0].tabId,
            paneId: /** @type {string} */ (createdWindows[0].paneToId.get(0)),
            zoom: false,
          };
          await focusTarget(host, workspaceId, chosenFocus.tabId, chosenFocus.paneId, openKind);
          if (chosenFocus.zoom) {
            try {
              await runHerdr(host, ["pane", "zoom", chosenFocus.paneId, "--on"]);
            } catch {}
          }
        }

        /** @type {{ tabId: string, paneId: string } | null} */
        let returnedPane = null;
        for (const cw of createdWindows) {
          for (let pIdx = 0; pIdx < cw.win.panes.length; pIdx += 1) {
            if (cw.win.panes[pIdx].agent === true) {
              const paneId = cw.paneToId.get(pIdx);
              if (paneId) {
                returnedPane = { tabId: cw.tabId, paneId };
                break;
              }
            }
          }
          if (returnedPane) break;
        }

        if (!returnedPane) {
          const firstWin = createdWindows[0];
          returnedPane = {
            tabId: firstWin.tabId,
            paneId: /** @type {string} */ (firstWin.paneToId.get(0)),
          };
        }

        return encodeRef({
          v: 1,
          kind: openKind,
          host,
          workspaceId,
          tabId: returnedPane.tabId,
          paneId: returnedPane.paneId,
        });
      } catch (err) {
        if (createdWorkspaceId) {
          try {
            await runHerdr(host, ["workspace", "close", createdWorkspaceId]);
          } catch {}
        } else {
          for (const tabId of [...createdTabIds].reverse()) {
            try {
              await runHerdr(host, ["tab", "close", tabId]);
            } catch {}
          }
        }
        throw err;
      }
    },

    async split(session, pane) {
      const ref = decodeRef(session);
      if (!ref.paneId) {
        throw new LaneError("notFound", "cannot split a reference without a pane ID");
      }
      validatePane(pane);

      const direction = pane.split === "vertical" ? "down" : "right";
      const splitArgs = ["pane", "split", ref.paneId, "--direction", direction];
      if (typeof pane.percentage === "number" && Number.isFinite(pane.percentage)) {
        splitArgs.push("--ratio", String(ratioFromPercentage(pane.percentage)));
      }
      if (typeof pane.cwd === "string" && pane.cwd.length > 0) {
        splitArgs.push("--cwd", pane.cwd);
      }
      appendEnvArgs(splitArgs, buildPaneEnv(undefined, pane));
      splitArgs.push(pane.focus || pane.zoom ? "--focus" : "--no-focus");

      const res = await runHerdr(ref.host, splitArgs);
      if (res.code !== 0) failHerdr(res, "herdr pane split");

      const newPane = tryParseJson(res.stdout)?.result?.pane;
      const newPaneId = newPane?.pane_id;
      if (typeof newPaneId !== "string" || newPaneId.length === 0) {
        throw new LaneError("error", "herdr pane split returned no pane ID");
      }

      try {
        if (typeof pane.name === "string" && pane.name.length > 0) {
          const renRes = await runHerdr(ref.host, ["pane", "rename", newPaneId, pane.name]);
          if (renRes.code !== 0) failHerdr(renRes, "herdr pane rename");
        }

        await launchPaneProgram(ref.host, newPaneId, pane);

        if (pane.zoom) {
          try {
            await runHerdr(ref.host, ["pane", "zoom", newPaneId, "--on"]);
          } catch {}
        }
      } catch (err) {
        try {
          await runHerdr(ref.host, ["pane", "close", newPaneId]);
        } catch {}
        throw err;
      }

      return encodeRef({
        v: 1,
        kind: "pane",
        host: ref.host,
        workspaceId: typeof newPane.workspace_id === "string" ? newPane.workspace_id : ref.workspaceId,
        tabId: typeof newPane.tab_id === "string" ? newPane.tab_id : ref.tabId,
        paneId: newPaneId,
      });
    },

    async send(session, text, opts = { submit: false, paste: false }) {
      const ref = decodeRef(session);
      if (!ref.paneId) {
        throw new LaneError("notFound", "cannot send text to a reference without a pane ID");
      }
      if (typeof text !== "string") {
        throw new LaneError("error", "send requires text to be a string");
      }
      const paste = Boolean(opts?.paste);
      const submit = Boolean(opts?.submit);

      if (paste) {
        const payload = `\x1b[200~${text}\x1b[201~`;
        const sendRes = await runHerdr(ref.host, ["pane", "send-text", ref.paneId, payload]);
        if (sendRes.code !== 0) failHerdr(sendRes, "herdr pane send-text");
        if (submit) {
          await sleep(timings.pasteSettleMs);
          const keyRes = await runHerdr(ref.host, ["pane", "send-keys", ref.paneId, "enter"]);
          if (keyRes.code !== 0) failHerdr(keyRes, "herdr pane send-keys");
        }
        return;
      }

      if (text.length > 0) {
        const chunks = HERDR_CLI_GLOBAL_FLAG_RE.test(text) ? ["-", text.slice(1)] : [text];
        for (const chunk of chunks) {
          const sendRes = await runHerdr(ref.host, ["pane", "send-text", ref.paneId, chunk]);
          if (sendRes.code !== 0) failHerdr(sendRes, "herdr pane send-text");
        }
      }
      if (submit) {
        if (text.includes("\n")) {
          await sleep(timings.pasteSettleMs);
        }
        const keyRes = await runHerdr(ref.host, ["pane", "send-keys", ref.paneId, "enter"]);
        if (keyRes.code !== 0) failHerdr(keyRes, "herdr pane send-keys");
      }
    },

    async keys(session, keyList) {
      const ref = decodeRef(session);
      if (!Array.isArray(keyList)) {
        throw new LaneError("error", "keys requires an array of key names");
      }
      if (keyList.length === 0) return;
      if (!ref.paneId) {
        throw new LaneError("notFound", "cannot send keys to a reference without a pane ID");
      }
      const translated = keyList.map((k) => translateKey(k));
      const res = await runHerdr(ref.host, ["pane", "send-keys", ref.paneId, ...translated]);
      if (res.code !== 0) failHerdr(res, "herdr pane send-keys");
    },

    async capture(session, opts = {}) {
      const ref = decodeRef(session);
      if (!ref.paneId) {
        throw new LaneError("notFound", "cannot capture a reference without a pane ID");
      }

      const args = ["pane", "read", ref.paneId, "--source", "recent-unwrapped"];
      const hasLineLimit = typeof opts?.lines === "number" && Number.isFinite(opts.lines) && opts.lines > 0;
      const lineCount = hasLineLimit ? Math.floor(/** @type {number} */ (opts.lines)) : null;
      if (lineCount !== null) {
        args.push("--lines", String(lineCount));
      }

      const res = await runHerdr(ref.host, args);
      if (res.code !== 0) failHerdr(res, "herdr pane read");
      if (opts?.lines === 0) return "";
      const raw = res.stdout;
      if (lineCount !== null) {
        const lines = raw.split("\n");
        if (lines.length > 0 && lines[lines.length - 1] === "") {
          lines.pop();
        }
        return lines.slice(-lineCount).join("\n");
      }
      return raw;
    },

    async status(session) {
      return readStatus(decodeRef(session));
    },

    async watch(session, onChange, signal) {
      const ref = decodeRef(session);
      if (signal?.aborted) return;
      if (!ref.paneId) {
        onChange(null);
        return;
      }

      const watchAc = new AbortController();
      let stopped = false;
      let emittedNull = false;
      /** @type {string | null | undefined} */
      let lastKey = undefined;
      let inFlight = false;
      let pendingRefresh = false;
      /** @type {SocketHandle | null} */
      let socketHandle = null;

      /** @type {() => void} */
      let resolveWatch;
      /** @type {(err: unknown) => void} */
      let rejectWatch;
      const donePromise = new Promise((resolve, reject) => {
        resolveWatch = resolve;
        rejectWatch = reject;
      });

      const stopAndResolve = () => {
        if (stopped) return;
        stopped = true;
        watchAc.abort();
        try {
          socketHandle?.close();
        } catch {}
        resolveWatch();
      };

      const onOuterAbort = () => stopAndResolve();
      signal?.addEventListener("abort", onOuterAbort, { once: true });

      const pollMs = Math.max(
        10,
        ref.host === null ? timings.pollIntervalMs : timings.remotePollIntervalMs,
      );

      const stopAndReject = (err) => {
        if (stopped) return;
        stopped = true;
        watchAc.abort();
        try {
          socketHandle?.close();
        } catch {}
        rejectWatch(err);
      };

      /**
       * @param {AgentObservation | null} obs
       */
      const emit = (obs) => {
        if (stopped || signal?.aborted) return;
        if (obs === null) {
          if (emittedNull) return;
          emittedNull = true;
          stopAndResolve();
          onChange(null);
          return;
        }
        const key = observationKey(obs);
        if (key !== lastKey) {
          lastKey = key;
          onChange(obs);
        }
      };

      const triggerRefresh = async () => {
        if (stopped || signal?.aborted) return;
        if (inFlight) {
          pendingRefresh = true;
          return;
        }
        inFlight = true;
        try {
          do {
            pendingRefresh = false;
            if (stopped || signal?.aborted) break;
            const obs = await readStatus(ref, { signal: watchAc.signal });
            if (stopped || signal?.aborted) break;
            emit(obs);
          } while (pendingRefresh && !stopped && !signal?.aborted);
        } catch (err) {
          if (!stopped && !signal?.aborted) {
            stopAndReject(err);
          }
        } finally {
          inFlight = false;
        }
      };

      try {
        if (ref.host === null) {
          const socketPath = await resolveSocketPath();
          if (!stopped && !signal?.aborted && socketPath) {
            const subReq = {
              id: `lane-herdr-sub-${++rpcSeq}`,
              method: "events.subscribe",
              params: {
                subscriptions: [
                  { type: "pane.agent_status_changed", pane_id: ref.paneId },
                  { type: "pane.updated" },
                  { type: "pane.exited" },
                  { type: "pane.closed" },
                  { type: "tab.closed" },
                  { type: "workspace.closed" },
                ],
              },
            };
            socketHandle = transport.connectSocket(socketPath, subReq, {
              signal: watchAc.signal,
              onMessage(msg) {
                if (stopped || signal?.aborted) return;
                const ev = parseSocketEventFrame(msg);
                if (!ev) return;
                const evType = ev.eventType;
                const data = ev.data;
                const evPaneId = data.pane_id ?? data.pane?.pane_id ?? null;
                const evTabId = data.tab_id ?? data.tab?.tab_id ?? null;
                const evWsId = data.workspace_id ?? data.workspace?.workspace_id ?? null;

                if (
                  ((evType === "pane.closed" || evType === "pane_closed") && evPaneId === ref.paneId) ||
                  ((evType === "tab.closed" || evType === "tab_closed") && ref.tabId && evTabId === ref.tabId) ||
                  ((evType === "workspace.closed" || evType === "workspace_closed") && evWsId === ref.workspaceId)
                ) {
                  applyStatusSample(trackerKeyFor(ref), { kind: "gone" });
                  emit(null);
                  return;
                }

                if (
                  ((evType === "pane.agent_status_changed" || evType === "pane_agent_status_changed") &&
                    evPaneId === ref.paneId) ||
                  ((evType === "pane.updated" || evType === "pane_updated") && evPaneId === ref.paneId) ||
                  ((evType === "pane.exited" || evType === "pane_exited") && evPaneId === ref.paneId)
                ) {
                  void triggerRefresh();
                }
              },
              onClose() {
                socketHandle = null;
              },
            });
          }
        }

        await triggerRefresh();

        const pollLoop = (async () => {
          while (!stopped && !signal?.aborted) {
            await sleep(pollMs, watchAc.signal);
            if (stopped || signal?.aborted) break;
            await triggerRefresh();
          }
        })();

        await Promise.race([donePromise, pollLoop.then(() => donePromise)]);
      } finally {
        signal?.removeEventListener("abort", onOuterAbort);
        watchAc.abort();
        try {
          socketHandle?.close();
        } catch {}
      }
    },

    async alive(session) {
      const ref = decodeRef(session);
      /** @type {string[]} */
      let args;
      if (ref.kind === "session") {
        args = ["workspace", "get", ref.workspaceId];
      } else if (ref.kind === "window") {
        args = ref.tabId ? ["tab", "get", ref.tabId] : ["workspace", "get", ref.workspaceId];
      } else {
        args = ref.paneId
          ? ["pane", "get", ref.paneId]
          : ref.tabId
            ? ["tab", "get", ref.tabId]
            : ["workspace", "get", ref.workspaceId];
      }
      const res = await runHerdr(ref.host, args);
      if (res.code === 0) return true;
      if (isObjectNotFoundError(res)) return false;
      failHerdr(res, "herdr alive");
    },

    reportsState(kind) {
      return typeof kind === "string" && REPORTED_AGENT_KINDS.has(kind);
    },

    async rename(session, name) {
      const ref = decodeRef(session);
      if (typeof name !== "string" || name.length === 0) {
        throw new LaneError("error", "rename requires a non-empty name");
      }
      /** @type {string[]} */
      let args;
      if (ref.kind === "session") {
        args = ["workspace", "rename", ref.workspaceId, name];
      } else if (ref.kind === "window") {
        if (!ref.tabId) throw new LaneError("notFound", "cannot rename window reference without a tab ID");
        args = ["tab", "rename", ref.tabId, name];
      } else {
        if (!ref.paneId) throw new LaneError("notFound", "cannot rename pane reference without a pane ID");
        args = ["pane", "rename", ref.paneId, name];
      }
      const res = await runHerdr(ref.host, args);
      if (res.code !== 0) failHerdr(res, "herdr rename");
    },

    async focus(session) {
      const ref = decodeRef(session);
      await focusTarget(ref.host, ref.workspaceId, ref.tabId, ref.paneId, ref.kind);
    },

    async close(session) {
      const ref = decodeRef(session);
      applyStatusSample(trackerKeyFor(ref), { kind: "gone" });
      /** @type {string[]} */
      let args;
      if (ref.kind === "session") {
        args = ["workspace", "close", ref.workspaceId];
      } else if (ref.kind === "window") {
        args = ref.tabId ? ["tab", "close", ref.tabId] : ["workspace", "close", ref.workspaceId];
      } else {
        args = ref.paneId
          ? ["pane", "close", ref.paneId]
          : ref.tabId
            ? ["tab", "close", ref.tabId]
            : ["workspace", "close", ref.workspaceId];
      }
      const res = await runHerdr(ref.host, args);
      if (res.code !== 0 && !isObjectNotFoundError(res)) {
        failHerdr(res, "herdr close");
      }
    },

    async isCurrent(session) {
      const ref = decodeRef(session);
      if (ref.host !== null) return false;
      const wsEnv = typeof env.HERDR_WORKSPACE_ID === "string" ? env.HERDR_WORKSPACE_ID.trim() : "";
      const tabEnv = typeof env.HERDR_TAB_ID === "string" ? env.HERDR_TAB_ID.trim() : "";
      const paneEnv = typeof env.HERDR_PANE_ID === "string" ? env.HERDR_PANE_ID.trim() : "";

      if (ref.kind === "session") {
        return wsEnv.length > 0 && wsEnv === ref.workspaceId;
      }
      if (ref.kind === "window") {
        return tabEnv.length > 0 && ref.tabId !== null && tabEnv === ref.tabId;
      }
      return paneEnv.length > 0 && ref.paneId !== null && paneEnv === ref.paneId;
    },

    async find(host, name) {
      if (typeof name !== "string" || name.length === 0) return null;
      const snapshot = await readSnapshot(host);
      const workspaces = Array.isArray(snapshot.workspaces) ? snapshot.workspaces : [];
      const tabs = Array.isArray(snapshot.tabs) ? snapshot.tabs : [];
      const panes = Array.isArray(snapshot.panes) ? snapshot.panes : [];

      const matchingTabs = tabs.filter(
        (t) => isPlainObject(t) && t.label === name && typeof t.tab_id === "string" && typeof t.workspace_id === "string",
      );
      if (matchingTabs.length > 0) {
        const preferredWsIds = [];
        if (host === null && typeof env.HERDR_WORKSPACE_ID === "string" && env.HERDR_WORKSPACE_ID.trim().length > 0) {
          preferredWsIds.push(env.HERDR_WORKSPACE_ID.trim());
        }
        if (defaultWorkspace) {
          const defWs = findWorkspaceByIdOrLabel(workspaces, defaultWorkspace);
          if (defWs?.workspace_id) preferredWsIds.push(defWs.workspace_id);
        }
        if (typeof snapshot.focused_workspace_id === "string" && snapshot.focused_workspace_id.length > 0) {
          preferredWsIds.push(snapshot.focused_workspace_id);
        }

        let chosenTab = null;
        for (const wsId of preferredWsIds) {
          const hit = matchingTabs.find((t) => t.workspace_id === wsId);
          if (hit) {
            chosenTab = hit;
            break;
          }
        }
        chosenTab ??= matchingTabs[0];
        return encodeRef({
          v: 1,
          kind: "window",
          host,
          workspaceId: chosenTab.workspace_id,
          tabId: chosenTab.tab_id,
          paneId: pickPaneForTab(snapshot, chosenTab.tab_id),
        });
      }

      const wsMatch = workspaces.find(
        (w) => isPlainObject(w) && w.label === name && typeof w.workspace_id === "string",
      );
      if (wsMatch) {
        const wsTabs = tabs.filter((t) => isPlainObject(t) && t.workspace_id === wsMatch.workspace_id);
        const activeTab =
          (typeof wsMatch.active_tab_id === "string" &&
            wsTabs.find((t) => t.tab_id === wsMatch.active_tab_id)) ||
          wsTabs[0] ||
          null;
        const tabId = typeof activeTab?.tab_id === "string" ? activeTab.tab_id : null;
        const paneId = tabId
          ? pickPaneForTab(snapshot, tabId)
          : panes.find((p) => isPlainObject(p) && p.workspace_id === wsMatch.workspace_id)?.pane_id ?? null;
        return encodeRef({
          v: 1,
          kind: "session",
          host,
          workspaceId: wsMatch.workspace_id,
          tabId,
          paneId,
        });
      }

      return null;
    },

    async adopt(host, nativeId) {
      if (typeof nativeId !== "string" || nativeId.length === 0) return null;
      const snapshot = await readSnapshot(host);
      const workspaces = Array.isArray(snapshot.workspaces) ? snapshot.workspaces : [];
      const tabs = Array.isArray(snapshot.tabs) ? snapshot.tabs : [];
      const panes = Array.isArray(snapshot.panes) ? snapshot.panes : [];

      const paneMatch = panes.find((p) => isPlainObject(p) && p.pane_id === nativeId);
      if (paneMatch && typeof paneMatch.workspace_id === "string") {
        return encodeRef({
          v: 1,
          kind: "pane",
          host,
          workspaceId: paneMatch.workspace_id,
          tabId: typeof paneMatch.tab_id === "string" ? paneMatch.tab_id : null,
          paneId: paneMatch.pane_id,
        });
      }

      const tabMatch = tabs.find((t) => isPlainObject(t) && t.tab_id === nativeId);
      if (tabMatch && typeof tabMatch.workspace_id === "string") {
        return encodeRef({
          v: 1,
          kind: "window",
          host,
          workspaceId: tabMatch.workspace_id,
          tabId: tabMatch.tab_id,
          paneId: pickPaneForTab(snapshot, tabMatch.tab_id),
        });
      }

      const wsMatch = workspaces.find((w) => isPlainObject(w) && w.workspace_id === nativeId);
      if (wsMatch) {
        const wsTabs = tabs.filter((t) => isPlainObject(t) && t.workspace_id === wsMatch.workspace_id);
        const activeTab =
          (typeof wsMatch.active_tab_id === "string" &&
            wsTabs.find((t) => t.tab_id === wsMatch.active_tab_id)) ||
          wsTabs[0] ||
          null;
        const tabId = typeof activeTab?.tab_id === "string" ? activeTab.tab_id : null;
        return encodeRef({
          v: 1,
          kind: "session",
          host,
          workspaceId: wsMatch.workspace_id,
          tabId,
          paneId: tabId ? pickPaneForTab(snapshot, tabId) : null,
        });
      }

      return null;
    },
  };

  return driver;
}
