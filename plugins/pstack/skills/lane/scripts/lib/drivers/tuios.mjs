import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import net from "node:net";
import { basename, dirname } from "node:path";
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
 *   state: DriverState | null,
 *   at: number,
 *   changedAt: number | null,
 * }} StateRecord
 */

/**
 * @typedef {{
 *   v: 1,
 *   kind: "session" | "window" | "pane",
 *   host: string | null,
 *   session: string,
 *   windowId: string | null,
 *   workspace: number | null,
 *   paneIds?: string[],
 * }} TuiosRef
 */

/**
 * @typedef {{
 *   code: number,
 *   stdout: string,
 *   stderr: string,
 *   timedOut?: boolean,
 *   spawnError?: string,
 * }} CliResult
 */

/**
 * @typedef {{
 *   ack: Record<string, any>,
 *   onEvent: (fn: (event: Record<string, any>) => void) => void,
 *   onClose: (fn: (err?: Error) => void) => void,
 *   close: () => void,
 * }} SubscribeHandle
 */

/**
 * @typedef {{
 *   call: (host: string | null, verb: string, params?: Record<string, unknown>, opts?: { timeoutMs?: number, signal?: AbortSignal }) => Promise<Record<string, any>>,
 *   subscribe: (host: string | null, params?: Record<string, unknown>, opts?: { signal?: AbortSignal }) => Promise<SubscribeHandle>,
 *   cli: (args: string[], opts?: { timeoutMs?: number, signal?: AbortSignal }) => Promise<CliResult>,
 * }} TuiosTransport
 */

const REF_PREFIX = "tuios:1:";
const FALLBACK_WINDOW_SESSION = "__lane_window_host__";
const FALLBACK_WINDOW_SESSION_ALT = "__lane_window_host_2__";
const FALLBACK_WINDOW_SESSIONS = new Set([FALLBACK_WINDOW_SESSION, FALLBACK_WINDOW_SESSION_ALT]);
const VALID_REF_KINDS = new Set(["session", "window", "pane"]);
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const POSIX_EXEC_SH_SCRIPT = 'if (PATH=/dev/null exec -- /bin/sh -c :) 2>/dev/null; then exec -- "$@"; else exec "$@"; fi';

/**
 * AgentLaunch.kind values whose state tuios reports via hooks, program rules, or detection.
 */
export const REPORTED_AGENT_KINDS = Object.freeze(
  new Set([
    "claude",
    "codex",
    "copilot",
    "gemini",
    "omp",
    "opencode",
    "pi",
    "amp",
    "cursor-agent",
    "kilo",
    "kimi",
    "qwen",
    "agy",
    "grok",
  ]),
);

const STATE_MAP = Object.freeze({
  working: "working",
  needs_input: "blocked",
  done: "done",
  errored: "error",
  idle: "idle",
  none: "unknown",
  unknown: "unknown",
  limit_reached: "unknown",
});

const NAMED_KEYS = Object.freeze({
  Enter: "Enter",
  Escape: "Escape",
  Tab: "Tab",
  BTab: "BTab",
  "S-Tab": "BTab",
  Space: "Space",
  " ": "Space",
  Comma: "Comma",
  ",": "Comma",
  BSpace: "Backspace",
  Backspace: "Backspace",
  DC: "Delete",
  Delete: "Delete",
  IC: "Insert",
  Insert: "Insert",
  Up: "Up",
  Down: "Down",
  Left: "Left",
  Right: "Right",
  Home: "Home",
  End: "End",
  PPage: "PageUp",
  PgUp: "PageUp",
  PageUp: "PageUp",
  NPage: "PageDown",
  PgDn: "PageDown",
  PageDown: "PageDown",
  F1: "F1",
  F2: "F2",
  F3: "F3",
  F4: "F4",
  F5: "F5",
  F6: "F6",
  F7: "F7",
  F8: "F8",
  F9: "F9",
  F10: "F10",
  F11: "F11",
  F12: "F12",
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
  readyTimeoutMs: 4_000,
  readyPollMs: 50,
  shellSettleMs: 200,
  clockProbeTimeoutMs: 2_000,
  watchLivenessPollMs: 2_000,
});

const CONNECTION_RPC_CODES = new Set([
  "unknown_host",
  "host_offline",
  "host_unreachable",
  "host_disconnected",
  "connection_failed",
  "connect_failed",
  "dial_failed",
  "timeout",
  "timed_out",
]);

const NOT_FOUND_RPC_CODES = new Set(["window_not_found", "session_not_found", "pane_not_found", "not_found"]);

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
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
 * @param {string} text
 * @returns {Array<Record<string, any>>}
 */
function parseJsonLines(text) {
  /** @type {Array<Record<string, any>>} */
  const out = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    const parsed = tryParseJson(trimmed);
    if (isPlainObject(parsed)) out.push(parsed);
  }
  return out;
}

/**
 * @param {unknown} raw
 * @returns {"macos" | "linux" | "windows"}
 */
function normalizeOs(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "darwin" || value === "macos" || value === "mac") return "macos";
  if (value === "win32" || value === "windows" || value === "win") return "windows";
  return "linux";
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
 * Encode an opaque self-contained tuios session reference.
 *
 * @param {TuiosRef} ref
 * @returns {string}
 */
export function encodeRef(ref) {
  if (!isPlainObject(ref) || !VALID_REF_KINDS.has(ref.kind)) {
    throw new LaneError("error", "invalid tuios reference kind");
  }
  if (ref.host !== null && (typeof ref.host !== "string" || ref.host.length === 0)) {
    throw new LaneError("error", "invalid tuios reference host");
  }
  if (typeof ref.session !== "string" || ref.session.length === 0) {
    throw new LaneError("error", "invalid tuios reference session");
  }
  if (ref.windowId !== null && (typeof ref.windowId !== "string" || ref.windowId.length === 0)) {
    throw new LaneError("error", "invalid tuios reference windowId");
  }
  if (
    ref.workspace !== null &&
    (typeof ref.workspace !== "number" || !Number.isInteger(ref.workspace) || ref.workspace < 1 || ref.workspace > 9)
  ) {
    throw new LaneError("error", "invalid tuios reference workspace");
  }
  if (ref.paneIds !== undefined) {
    if (
      !Array.isArray(ref.paneIds) ||
      ref.paneIds.some((id) => typeof id !== "string" || id.length === 0)
    ) {
      throw new LaneError("error", "invalid tuios reference paneIds");
    }
  }

  /** @type {TuiosRef} */
  const payload = {
    v: 1,
    kind: ref.kind,
    host: ref.host,
    session: ref.session,
    windowId: ref.windowId,
    workspace: ref.workspace,
    ...(ref.paneIds !== undefined ? { paneIds: [...ref.paneIds] } : {}),
  };
  return `${REF_PREFIX}${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}`;
}

/**
 * Decode and validate an opaque tuios session reference.
 *
 * @param {unknown} raw
 * @returns {TuiosRef}
 */
export function decodeRef(raw) {
  if (typeof raw !== "string" || !raw.startsWith(REF_PREFIX) || raw.length <= REF_PREFIX.length) {
    throw new LaneError("error", `malformed tuios session reference: ${String(raw)}`);
  }
  const encoded = raw.slice(REF_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) {
    throw new LaneError("error", `malformed tuios session reference: ${raw}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw new LaneError("error", `malformed tuios session reference: ${raw}`);
  }
  if (
    !isPlainObject(parsed) ||
    parsed.v !== 1 ||
    typeof parsed.kind !== "string" ||
    !VALID_REF_KINDS.has(parsed.kind) ||
    (parsed.host !== null && (typeof parsed.host !== "string" || parsed.host.length === 0)) ||
    typeof parsed.session !== "string" ||
    parsed.session.length === 0 ||
    (parsed.windowId !== null && (typeof parsed.windowId !== "string" || parsed.windowId.length === 0)) ||
    (parsed.workspace !== null &&
      (typeof parsed.workspace !== "number" ||
        !Number.isInteger(parsed.workspace) ||
        parsed.workspace < 1 ||
        parsed.workspace > 9)) ||
    (parsed.paneIds !== undefined &&
      (!Array.isArray(parsed.paneIds) ||
        parsed.paneIds.some((id) => typeof id !== "string" || id.length === 0)))
  ) {
    throw new LaneError("error", `malformed tuios session reference: ${raw}`);
  }

  /** @type {TuiosRef} */
  const out = {
    v: 1,
    kind: /** @type {TuiosRef["kind"]} */ (parsed.kind),
    host: /** @type {string | null} */ (parsed.host),
    session: /** @type {string} */ (parsed.session),
    windowId: /** @type {string | null} */ (parsed.windowId),
    workspace: /** @type {number | null} */ (parsed.workspace),
  };
  if (parsed.paneIds !== undefined) {
    out.paneIds = [.../** @type {string[]} */ (parsed.paneIds)];
  }
  return out;
}

/**
 * Translate a tmux key name to tuios `send-keys` syntax.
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
    if (modifiers.length === 0 && Object.hasOwn(NAMED_KEYS, rest)) {
      return NAMED_KEYS[/** @type {keyof typeof NAMED_KEYS} */ (rest)];
    }
    for (const [prefix, mod] of MODIFIER_PREFIXES) {
      if (rest.startsWith(prefix) && rest.length > prefix.length) {
        modifiers.push(mod);
        rest = rest.slice(prefix.length);
        matched = true;
        break;
      }
    }
  }

  let base;
  if (Object.hasOwn(NAMED_KEYS, rest)) {
    base = NAMED_KEYS[/** @type {keyof typeof NAMED_KEYS} */ (rest)];
  } else if (
    (modifiers.includes("ctrl") || modifiers.includes("alt")) &&
    /^[A-Za-z]$/.test(rest)
  ) {
    base = rest.toLowerCase();
  } else {
    base = rest;
  }

  return modifiers.length > 0 ? `${modifiers.join("+")}+${base}` : base;
}

/**
 * Map a raw tuios agent state string to a `DriverState`.
 *
 * @param {unknown} rawState
 * @returns {DriverState}
 */
export function mapTuiosState(rawState) {
  if (typeof rawState === "string" && Object.hasOwn(STATE_MAP, rawState)) {
    return /** @type {DriverState} */ (STATE_MAP[/** @type {keyof typeof STATE_MAP} */ (rawState)]);
  }
  return "unknown";
}

/**
 * Pure state-record reducer for tracked per-window agent state.
 * Guarantees `changedAt <= at`, ignores older observations at or before
 * `changedAt`, advances `changedAt` when a late intervening observation
 * disproves continuity, and keeps a timed `none` watermark so older reads
 * cannot resurrect cleared state.
 *
 * @param {StateRecord | null | undefined} record
 * @param {{ state: DriverState | null, at: number | null }} obs
 * @returns {StateRecord | null}
 */
export function applyStateObservation(record, obs) {
  const current = record ?? null;
  if (obs.state === null) {
    if (typeof obs.at !== "number" || !Number.isFinite(obs.at) || obs.at <= 0) {
      return null;
    }
    if (!current) {
      return { state: null, at: obs.at, changedAt: null };
    }
    if (obs.at < current.at) {
      if (current.state !== null && current.changedAt !== null && obs.at > current.changedAt) {
        return { state: current.state, at: current.at, changedAt: current.at };
      }
      return current;
    }
    if (current.state === null && obs.at === current.at) {
      return current;
    }
    return { state: null, at: obs.at, changedAt: null };
  }
  if (typeof obs.at !== "number" || !Number.isFinite(obs.at) || obs.at <= 0) {
    return current;
  }
  if (!current) {
    return { state: obs.state, at: obs.at, changedAt: obs.at };
  }
  if (obs.at < current.at || (current.state === null && obs.at === current.at)) {
    if (
      current.state !== null &&
      current.changedAt !== null &&
      obs.state !== current.state &&
      obs.at > current.changedAt
    ) {
      return { state: current.state, at: current.at, changedAt: current.at };
    }
    return current;
  }
  if (obs.state !== current.state) {
    return { state: obs.state, at: obs.at, changedAt: obs.at };
  }
  if (obs.at === current.at) {
    return current;
  }
  return { state: current.state, at: obs.at, changedAt: current.changedAt };
}

/**
 * @param {string} value
 * @returns {string}
 */
function quotePosixSingle(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/**
 * @param {string} value
 * @returns {string}
 */
function quotePowerShellSingle(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * @param {string} value
 * @returns {string}
 */
function quotePowerShellNativeArg(value) {
  return quotePowerShellSingle(String(value).replace(/(\\*)"/g, '$1$1\\"'));
}

/**
 * @param {string[]} argv
 * @param {Record<string, string> | undefined} env
 * @returns {Array<[string, string]>}
 */
function validateArgvAndEnv(argv, env) {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new LaneError("error", "exec requires a non-empty argv array");
  }
  for (const arg of argv) {
    if (typeof arg !== "string" || arg.includes("\0")) {
      throw new LaneError("error", "argv elements must be strings without NUL bytes");
    }
  }
  /** @type {Array<[string, string]>} */
  const envEntries = [];
  if (env !== undefined && env !== null) {
    if (!isPlainObject(env)) {
      throw new LaneError("error", "env must be an object");
    }
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined || v === null) continue;
      if (typeof k !== "string" || !ENV_KEY_RE.test(k) || k.includes("\0")) {
        throw new LaneError("error", `invalid environment variable name: ${String(k)}`);
      }
      const strVal = String(v);
      if (strVal.includes("\0")) {
        throw new LaneError("error", `environment variable "${k}" contains a NUL byte`);
      }
      envEntries.push([k, strVal]);
    }
  }
  return envEntries;
}

/**
 * @param {string[]} argv
 * @param {Array<[string, string]>} envEntries
 * @returns {string}
 */
function encodePowerShellExec(argv, envEntries) {
  const lines = [];
  for (const [k, v] of envEntries) {
    lines.push(`$env:${k} = ${quotePowerShellSingle(v)}`);
  }
  const [cmd, ...args] = argv;
  const callParts = [`& ${quotePowerShellSingle(cmd)}`, ...args.map(quotePowerShellNativeArg)];
  lines.push(callParts.join(" "));
  lines.push("exit $LASTEXITCODE");
  return Buffer.from(lines.join("\n"), "utf16le").toString("base64");
}

/**
 * Build a command line string for the tuios `exec` verb on POSIX or Windows hosts.
 *
 * @param {string} hostOs
 * @param {string[]} argv
 * @param {Record<string, string>} [env]
 * @returns {string}
 */
export function buildExecLine(hostOs, argv, env = {}) {
  const envEntries = validateArgvAndEnv(argv, env);
  const osKind = normalizeOs(hostOs);

  if (osKind === "windows") {
    const encoded = encodePowerShellExec(argv, envEntries);
    return `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`;
  }

  const parts = [];
  if (envEntries.length > 0) {
    parts.push("env");
    for (const [k, v] of envEntries) {
      parts.push(`${k}=${quotePosixSingle(v)}`);
    }
    if (argv[0].includes("=") || argv[0].startsWith("-")) {
      parts.push("/bin/sh", "-c", quotePosixSingle(POSIX_EXEC_SH_SCRIPT), "_");
    }
  }
  for (const arg of argv) {
    parts.push(quotePosixSingle(arg));
  }
  return parts.join(" ");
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
  if (
    isLocal &&
    typeof callerSessionLabel === "string" &&
    callerSessionLabel.length > 0 &&
    base === callerSessionLabel
  ) {
    return `${base} (worktrees)`;
  }
  return base;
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
    let quoted = "'";
    for (const ch of command) {
      if (ch === "'") quoted += "'\\''";
      else if (ch === "!") quoted += "'\\!'";
      else if (ch === "\n") quoted += "\\\n";
      else quoted += ch;
    }
    quoted += "'";
    return `sh -c ${quoted}`;
  }
  const escaped = command.replace(/'/g, "'\\''");
  return `sh -c '${escaped}'`;
}

class TuiosTransportError extends Error {
  /**
   * @param {string} message
   * @param {{ rpcCode?: string | null, rpcMessage?: string | null, isConnectionError?: boolean, isTimeout?: boolean }} [meta]
   */
  constructor(message, meta = {}) {
    super(message);
    this.name = "TuiosTransportError";
    this.rpcCode = meta.rpcCode ?? null;
    this.rpcMessage = meta.rpcMessage ?? null;
    this.isConnectionError = Boolean(meta.isConnectionError);
    this.isTimeout = Boolean(meta.isTimeout);
  }
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
function isNotFoundRpcError(err) {
  if (!err || typeof err !== "object") return false;
  const code = /** @type {any} */ (err).rpcCode ?? /** @type {any} */ (err).code;
  if (typeof code === "string" && NOT_FOUND_RPC_CODES.has(code)) return true;
  if (/** @type {any} */ (err).isConnectionError) return false;
  const msg = String(/** @type {any} */ (err).rpcMessage ?? /** @type {any} */ (err).message ?? "");
  return /window_not_found|session_not_found|no window found|session .* not found/i.test(msg);
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
function isConnectionTransportError(err) {
  if (!err || typeof err !== "object") return false;
  const anyErr = /** @type {any} */ (err);
  if (anyErr.isConnectionError || anyErr.isTimeout) return true;
  const code = anyErr.rpcCode ?? anyErr.code;
  if (typeof code === "string" && CONNECTION_RPC_CODES.has(code)) return true;
  if (typeof code === "string" && ["ENOENT", "ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT", "EHOSTUNREACH"].includes(code)) {
    return true;
  }
  const msg = String(anyErr.rpcMessage ?? anyErr.message ?? "");
  return /unknown host|host .* offline|unreachable|connection refused|socket closed|timed out|dial (?:tcp|unix)/i.test(
    msg,
  );
}

/**
 * @param {number} id
 * @param {string} verb
 * @param {Record<string, unknown> | undefined} params
 * @returns {string}
 */
function formatRpcRequest(id, verb, params) {
  const payload = params && Object.keys(params).length > 0 ? { id, verb, params } : { id, verb };
  return `${JSON.stringify(payload)}\n`;
}

/**
 * @param {net.Socket} socket
 */
function createSocketLineReader(socket) {
  let buffer = "";
  /** @type {string[]} */
  const lines = [];
  /** @type {Array<{ resolve: (line: string) => void, reject: (err: Error) => void }>} */
  const waiters = [];
  let closed = false;
  /** @type {Error | null} */
  let closeError = null;
  /** @type {((line: string) => void) | null} */
  let streamHandler = null;
  /** @type {((err?: Error) => void) | null} */
  let closeHandler = null;
  let closeNotified = false;

  const notifyClose = () => {
    if (closeNotified || !closed) return;
    if (closeHandler) {
      closeNotified = true;
      closeHandler(closeError ?? undefined);
    }
  };

  const flush = () => {
    while (waiters.length > 0 && (lines.length > 0 || closed)) {
      const waiter = /** @type {{ resolve: (line: string) => void, reject: (err: Error) => void }} */ (
        waiters.shift()
      );
      if (lines.length > 0) {
        waiter.resolve(/** @type {string} */ (lines.shift()));
      } else {
        waiter.reject(
          closeError ?? new TuiosTransportError("tuios socket closed before response", { isConnectionError: true }),
        );
      }
    }
    if (streamHandler) {
      while (lines.length > 0) {
        streamHandler(/** @type {string} */ (lines.shift()));
      }
    }
    if (closed && lines.length === 0) {
      notifyClose();
    }
  };

  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    buffer += chunk;
    let idx = buffer.indexOf("\n");
    while (idx !== -1) {
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      if (line.trim().length > 0) lines.push(line);
      idx = buffer.indexOf("\n");
    }
    flush();
  });
  socket.on("error", (err) => {
    closed = true;
    closeError = new TuiosTransportError(`tuios socket error: ${err.message}`, { isConnectionError: true });
    flush();
  });
  socket.on("close", () => {
    closed = true;
    flush();
  });

  return {
    /**
     * @param {number} timeoutMs
     * @param {AbortSignal} [signal]
     * @returns {Promise<Record<string, any>>}
     */
    nextJson(timeoutMs, signal) {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(new TuiosTransportError("tuios request aborted", { isConnectionError: true }));
          return;
        }
        let settled = false;
        /** @type {ReturnType<typeof setTimeout> | null} */
        let timer = null;

        const onAbort = () => {
          finish(new TuiosTransportError("tuios request aborted", { isConnectionError: true }));
        };

        /**
         * @param {Error | null} err
         * @param {string} [line]
         */
        const finish = (err, line) => {
          if (settled) return;
          settled = true;
          if (timer !== null) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          const idx = waiters.indexOf(entry);
          if (idx !== -1) waiters.splice(idx, 1);
          if (err) {
            reject(err);
            return;
          }
          try {
            resolve(JSON.parse(/** @type {string} */ (line)));
          } catch (parseErr) {
            reject(
              new TuiosTransportError(
                `invalid JSON from tuios socket: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
                { isConnectionError: true },
              ),
            );
          }
        };

        const entry = {
          resolve: (/** @type {string} */ line) => finish(null, line),
          reject: (/** @type {Error} */ err) => finish(err),
        };

        if (lines.length > 0) {
          finish(null, lines.shift());
          return;
        }
        if (closed) {
          finish(
            closeError ?? new TuiosTransportError("tuios socket closed before response", { isConnectionError: true }),
          );
          return;
        }

        if (typeof timeoutMs === "number" && timeoutMs > 0) {
          timer = setTimeout(() => {
            finish(
              new TuiosTransportError(`timed out after ${timeoutMs}ms waiting for tuios socket reply`, {
                isConnectionError: true,
                isTimeout: true,
              }),
            );
          }, timeoutMs);
          timer.unref?.();
        }
        signal?.addEventListener("abort", onAbort, { once: true });
        waiters.push(entry);
      });
    },

    /**
     * @param {(line: string) => void} fn
     */
    setStreamHandler(fn) {
      streamHandler = fn;
      flush();
    },

    /**
     * @param {(err?: Error) => void} fn
     */
    setCloseHandler(fn) {
      closeHandler = fn;
      if (closed && lines.length === 0) {
        notifyClose();
      }
    },
  };
}

/**
 * @param {string} sockPath
 * @param {number} timeoutMs
 * @param {AbortSignal} [signal]
 * @returns {Promise<net.Socket>}
 */
function connectUnixSocket(sockPath, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new TuiosTransportError("tuios socket connect aborted", { isConnectionError: true }));
      return;
    }
    const socket = net.createConnection(sockPath);
    let settled = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer = null;

    const cleanup = () => {
      if (timer !== null) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(new TuiosTransportError("tuios socket connect aborted", { isConnectionError: true }));
    };

    if (typeof timeoutMs === "number" && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        socket.destroy();
        reject(
          new TuiosTransportError(`timed out after ${timeoutMs}ms connecting to tuios socket`, {
            isConnectionError: true,
            isTimeout: true,
          }),
        );
      }, timeoutMs);
      timer.unref?.();
    }

    signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("connect", () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    });
    socket.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(new TuiosTransportError(`failed to connect to tuios socket: ${err.message}`, { isConnectionError: true }));
    });
  });
}

/**
 * @param {{ tuiosBin?: string, env?: Record<string, string | undefined>, commandTimeoutMs?: number }} [opts]
 * @returns {TuiosTransport}
 */
function createDefaultTransport({ tuiosBin = "tuios", env = process.env, commandTimeoutMs = DEFAULT_TIMINGS.commandTimeoutMs } = {}) {
  /** @type {string | null} */
  let cachedSocketPath = null;

  /**
   * @param {string[]} args
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [opts]
   * @returns {Promise<CliResult>}
   */
  async function cli(args, opts = {}) {
    const timeoutMs = opts.timeoutMs ?? commandTimeoutMs;
    const signal = opts.signal;
    if (signal?.aborted) {
      return { code: 1, stdout: "", stderr: "aborted", timedOut: false, spawnError: "aborted" };
    }

    return new Promise((resolve) => {
      const child = spawn(tuiosBin, args, {
        stdio: ["ignore", "pipe", "pipe"],
        env,
        shell: false,
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      /** @type {ReturnType<typeof setTimeout> | null} */
      let timer = null;

      const finish = (/** @type {CliResult} */ result) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };

      const onAbort = () => {
        try {
          child.kill("SIGKILL");
        } catch {}
        finish({ code: 1, stdout, stderr: stderr || "aborted", timedOut: false, spawnError: "aborted" });
      };

      if (typeof timeoutMs === "number" && timeoutMs > 0) {
        timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {}
          finish({
            code: 124,
            stdout,
            stderr: `${stderr}\ntimed out after ${timeoutMs}ms`.trim(),
            timedOut: true,
          });
        }, timeoutMs);
        timer.unref?.();
      }

      signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", (err) => {
        finish({ code: 127, stdout, stderr: err.message, timedOut: false, spawnError: err.message });
      });
      child.on("close", (code) => {
        finish({ code: code ?? 1, stdout, stderr, timedOut: false });
      });
    });
  }

  /**
   * @param {AbortSignal} [signal]
   * @returns {Promise<string>}
   */
  async function resolveSocketPath(signal) {
    if (cachedSocketPath) return cachedSocketPath;
    if (typeof env.TUIOS_SOCKET === "string" && env.TUIOS_SOCKET.trim().length > 0) {
      cachedSocketPath = env.TUIOS_SOCKET.trim();
      return cachedSocketPath;
    }
    const res = await cli(["whoami", "--json"], { timeoutMs: 10_000, signal });
    if (res.code !== 0 || res.spawnError || res.timedOut) {
      throw new TuiosTransportError(
        `tuios whoami --json failed (${res.code}): ${res.stderr.trim() || res.stdout.trim() || res.spawnError || "unknown error"}`,
        { isConnectionError: true, isTimeout: Boolean(res.timedOut) },
      );
    }
    const parsed = tryParseJson(res.stdout);
    const sock = parsed?.daemon?.socket ?? parsed?.socket;
    if (typeof sock !== "string" || sock.length === 0) {
      throw new TuiosTransportError("tuios whoami --json returned no daemon.socket", { isConnectionError: true });
    }
    cachedSocketPath = sock;
    return sock;
  }

  /**
   * @param {string | null} host
   * @param {number} timeoutMs
   * @param {AbortSignal} [signal]
   */
  async function openConnection(host, timeoutMs, signal) {
    const sock = await resolveSocketPath(signal);
    let socket;
    try {
      socket = await connectUnixSocket(sock, timeoutMs, signal);
    } catch (err) {
      cachedSocketPath = null;
      throw err;
    }
    const reader = createSocketLineReader(socket);
    let nextId = 1;

    if (host !== null) {
      const id = nextId++;
      try {
        socket.write(formatRpcRequest(id, "open-host-connection", { host }));
        const reply = await reader.nextJson(timeoutMs, signal);
        if (reply?.error) {
          throw new TuiosTransportError(
            `${reply.error.code ?? "error"}: ${reply.error.message ?? "open-host-connection failed"}`,
            {
              rpcCode: reply.error.code ?? null,
              rpcMessage: reply.error.message ?? null,
              isConnectionError: true,
            },
          );
        }
      } catch (err) {
        socket.destroy();
        throw err;
      }
    }

    return { socket, reader, nextId };
  }

  /**
   * @param {string | null} host
   * @param {string} verb
   * @param {Record<string, unknown>} [params]
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [opts]
   * @returns {Promise<Record<string, any>>}
   */
  async function call(host, verb, params = {}, opts = {}) {
    const timeoutMs = opts.timeoutMs ?? commandTimeoutMs;
    const { socket, reader, nextId } = await openConnection(host, timeoutMs, opts.signal);
    try {
      socket.write(formatRpcRequest(nextId, verb, params));
      const reply = await reader.nextJson(timeoutMs, opts.signal);
      if (reply?.error) {
        const rpcCode = typeof reply.error.code === "string" ? reply.error.code : null;
        const rpcMessage = typeof reply.error.message === "string" ? reply.error.message : "rpc error";
        throw new TuiosTransportError(`${rpcCode ?? "error"}: ${rpcMessage}`, {
          rpcCode,
          rpcMessage,
          isConnectionError: rpcCode !== null && CONNECTION_RPC_CODES.has(rpcCode),
        });
      }
      return isPlainObject(reply?.result) ? reply.result : {};
    } catch (err) {
      if (err instanceof TuiosTransportError && err.isConnectionError && !err.rpcCode) {
        cachedSocketPath = null;
      }
      throw err;
    } finally {
      socket.destroy();
    }
  }

  /**
   * @param {string | null} host
   * @param {Record<string, unknown>} [params]
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<SubscribeHandle>}
   */
  async function subscribe(host, params = {}, opts = {}) {
    const signal = opts.signal;
    const { socket, reader, nextId } = await openConnection(host, commandTimeoutMs, signal);

    let ack;
    try {
      socket.write(formatRpcRequest(nextId, "subscribe", params));
      const ackReply = await reader.nextJson(commandTimeoutMs, signal);
      if (ackReply?.error) {
        const rpcCode = typeof ackReply.error.code === "string" ? ackReply.error.code : null;
        const rpcMessage = typeof ackReply.error.message === "string" ? ackReply.error.message : "subscribe error";
        throw new TuiosTransportError(`${rpcCode ?? "error"}: ${rpcMessage}`, {
          rpcCode,
          rpcMessage,
          isConnectionError: rpcCode !== null && CONNECTION_RPC_CODES.has(rpcCode),
        });
      }
      ack = isPlainObject(ackReply?.result) ? ackReply.result : ackReply ?? {};
    } catch (err) {
      socket.destroy();
      throw err;
    }

    const onAbort = () => {
      socket.destroy();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    /** @type {((event: Record<string, any>) => void) | null} */
    let eventFn = null;
    /** @type {Array<Record<string, any>>} */
    const queuedEvents = [];

    reader.setStreamHandler((line) => {
      const parsed = tryParseJson(line);
      if (!isPlainObject(parsed)) return;
      const ev = isPlainObject(parsed.event) ? parsed.event : parsed;
      if (eventFn) {
        eventFn(ev);
      } else {
        queuedEvents.push(ev);
      }
    });

    return {
      ack,
      onEvent(fn) {
        eventFn = fn;
        while (queuedEvents.length > 0) {
          fn(/** @type {Record<string, any>} */ (queuedEvents.shift()));
        }
      },
      onClose(fn) {
        reader.setCloseHandler((err) => {
          signal?.removeEventListener("abort", onAbort);
          fn(err);
        });
      },
      close() {
        signal?.removeEventListener("abort", onAbort);
        socket.destroy();
      },
    };
  }

  return { call, subscribe, cli };
}

/**
 * @param {Record<string, string> | undefined} baseEnv
 * @param {Record<string, string> | undefined} paneEnv
 * @returns {Record<string, string>}
 */
function mergeAndFilterEnv(baseEnv, paneEnv) {
  /** @type {Record<string, string>} */
  const merged = {};
  for (const src of [baseEnv, paneEnv]) {
    if (!isPlainObject(src)) continue;
    for (const [k, v] of Object.entries(src)) {
      if (typeof v !== "string") continue;
      if (k.startsWith("TUIOS_") || k === "TMUX" || k === "TMUX_PANE") continue;
      merged[k] = v;
    }
  }
  return merged;
}

/**
 * @param {Record<string, string>} envMap
 * @param {"macos" | "linux" | "windows"} hostOs
 * @param {string | null | undefined} shellName
 * @returns {string}
 */
function buildShellEnvExport(envMap, hostOs, shellName) {
  const entries = Object.entries(envMap);
  if (entries.length === 0) return "";
  for (const [k, v] of entries) {
    if (!ENV_KEY_RE.test(k) || k.includes("\0") || v.includes("\0")) {
      throw new LaneError("error", `invalid environment variable: ${k}`);
    }
  }
  const normShell = normalizeExeName(shellName);
  if (hostOs === "windows" || WINDOWS_SHELLS.has(normShell)) {
    return entries.map(([k, v]) => `$env:${k} = ${quotePowerShellSingle(v)}`).join("; ");
  }
  if (normShell === "fish") {
    return entries
      .map(([k, v]) => `set -gx ${k} '${v.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`)
      .join("; ");
  }
  if (normShell === "nu" || normShell === "nushell") {
    return entries
      .map(([k, v]) => `$env.${k} = "${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`)
      .join("; ");
  }
  if (normShell === "csh" || normShell === "tcsh") {
    return entries.map(([k, v]) => `setenv ${k} ${quotePosixSingle(v)}`).join("; ");
  }
  return `export ${entries.map(([k, v]) => `${k}=${quotePosixSingle(v)}`).join(" ")}`;
}

/**
 * @param {any} win
 * @returns {string | null}
 */
function extractWindowId(win) {
  const id = win?.window_id ?? win?.id;
  return typeof id === "string" && id.length > 0 ? id : null;
}

/**
 * @param {any} res
 * @returns {Array<Record<string, any>>}
 */
function extractWindows(res) {
  if (Array.isArray(res)) return res;
  if (isPlainObject(res) && Array.isArray(res.windows)) return res.windows;
  return [];
}

/**
 * @param {any} res
 * @returns {Array<Record<string, any>>}
 */
function extractSessions(res) {
  const list = Array.isArray(res) ? res : isPlainObject(res) && Array.isArray(res.sessions) ? res.sessions : [];
  return list
    .map((entry) => (typeof entry === "string" ? { name: entry } : isPlainObject(entry) ? entry : null))
    .filter(Boolean);
}

/**
 * @param {any} res
 * @returns {Array<Record<string, any>>}
 */
function extractWorkspaces(res) {
  if (isPlainObject(res) && Array.isArray(res.workspaces)) return res.workspaces;
  return [];
}

/**
 * @param {string} value
 * @returns {string}
 */
function decodeBase64Utf8(value) {
  if (value === null || value === undefined || value === "") return "";
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  if (typeof value === "string") return Buffer.from(value, "base64").toString("utf8");
  return String(value);
}

/**
 * @param {string} hostPath
 * @returns {string}
 */
function parentDirOf(hostPath) {
  if (/^[A-Za-z]:[\\/]/.test(hostPath)) {
    const normalized = hostPath.replace(/[\\/]+$/, "");
    const lastSep = Math.max(normalized.lastIndexOf("\\"), normalized.lastIndexOf("/"));
    if (lastSep <= 2) return normalized.slice(0, 3);
    return normalized.slice(0, lastSep);
  }
  return dirname(hostPath);
}

/**
 * @param {string} hostPath
 * @param {string} suffix
 * @returns {string}
 */
function siblingTempPath(hostPath, suffix) {
  const isWin = /^[A-Za-z]:[\\/]/.test(hostPath) || (hostPath.includes("\\") && !hostPath.includes("/"));
  const sep = isWin ? "\\" : "/";
  const dir = parentDirOf(hostPath).replace(/[\\/]+$/, "");
  const name = `.lane-put-${suffix}.tmp`;
  return dir ? `${dir}${sep}${name}` : name;
}

/**
 * @param {string} dst
 * @param {string} fileName
 * @param {string | null} host
 * @returns {string}
 */
function normalizeStagedDst(dst, fileName, host) {
  let clean = typeof dst === "string" ? dst.trim() : "";
  if (host && clean.startsWith(`${host}:`)) {
    clean = clean.slice(host.length + 1);
  }
  if (!clean) return `~/Downloads/tuios/${fileName}`;
  const slashNorm = clean.replace(/\\/g, "/");
  if (slashNorm.endsWith(`/${fileName}`) || slashNorm === fileName) return clean;
  const sep = clean.includes("\\") ? "\\" : "/";
  return clean.endsWith(sep) ? `${clean}${fileName}` : `${clean}${sep}${fileName}`;
}

/**
 * @param {string} remotePath
 * @returns {string}
 */
function toPowerShellPathExpr(remotePath) {
  if (remotePath.startsWith("~/") || remotePath.startsWith("~\\")) {
    const rel = remotePath.slice(2).replace(/\//g, "\\");
    return `(Join-Path $env:USERPROFILE ${quotePowerShellSingle(rel)})`;
  }
  return quotePowerShellSingle(remotePath.replace(/\//g, "\\"));
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

/**
 * Create the tuios multiplexer driver.
 *
 * @param {{
 *   transport?: TuiosTransport,
 *   tuiosBin?: string,
 *   env?: Record<string, string | undefined>,
 *   now?: () => Date,
 *   defaultSession?: string | null,
 *   timings?: Partial<typeof DEFAULT_TIMINGS>,
 *   hostOsByHost?: Map<string, string> | Record<string, string>,
 *   mkdirParent?: (dir: string) => Promise<void>,
 * }} [deps]
 * @returns {LaneDriver}
 */
export function createDriver(deps = {}) {
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => new Date());
  const defaultSession = typeof deps.defaultSession === "string" && deps.defaultSession.length > 0
    ? deps.defaultSession
    : null;
  const timings = { ...DEFAULT_TIMINGS, ...(deps.timings ?? {}) };
  const mkdirParent = deps.mkdirParent ?? (async (dir) => {
    await mkdir(dir, { recursive: true });
  });
  const transport =
    deps.transport ??
    createDefaultTransport({
      tuiosBin: deps.tuiosBin ?? "tuios",
      env,
      commandTimeoutMs: timings.commandTimeoutMs,
    });

  /** @type {Map<string, "macos" | "linux" | "windows">} */
  const hostOsCache = new Map();
  if (deps.hostOsByHost instanceof Map) {
    for (const [k, v] of deps.hostOsByHost.entries()) {
      hostOsCache.set(k, normalizeOs(v));
    }
  } else if (isPlainObject(deps.hostOsByHost)) {
    for (const [k, v] of Object.entries(deps.hostOsByHost)) {
      if (typeof v === "string") hostOsCache.set(k, normalizeOs(v));
    }
  }

  /** @type {Map<string, StateRecord>} */
  const stateRecords = new Map();
  /** @type {Map<string, number>} */
  const remoteClockOffsetCache = new Map();
  /** @type {Map<string, string>} */
  const sessionAliases = new Map();
  /** @type {Set<string>} */
  const windowContainerSessions = new Set();
  /** @type {Set<string>} */
  const sessionModeSessions = new Set();

  /**
   * @param {string} key
   * @param {{ state: DriverState | null, at: number | null }} obs
   * @returns {StateRecord | null}
   */
  function writeStateRecord(key, obs) {
    const next = applyStateObservation(stateRecords.get(key) ?? null, obs);
    if (next === null) {
      stateRecords.delete(key);
    } else {
      stateRecords.set(key, next);
    }
    return next;
  }

  /**
   * @param {string | null} host
   * @returns {number}
   */
  function estimateHostNowMs(host) {
    if (host === null) return now().getTime();
    if (remoteClockOffsetCache.has(hostKey(host))) {
      return now().getTime() + /** @type {number} */ (remoteClockOffsetCache.get(hostKey(host)));
    }
    return now().getTime();
  }

  /**
   * @param {StateRecord & { state: DriverState, changedAt: number }} record
   * @param {number} hostNowMs
   * @param {{ title?: string, app?: string }} [meta]
   * @returns {AgentObservation}
   */
  function observationFromRecord(record, hostNowMs, meta = {}) {
    const safeHostNowMs = Number.isFinite(hostNowMs) ? hostNowMs : now().getTime();
    const atMs = Math.floor(record.at / 1e3);
    const changedAtMs = Math.floor(record.changedAt / 1e3);
    const flooredNowMs = Math.max(safeHostNowMs, atMs, changedAtMs);
    return {
      state: record.state,
      changedAt: truncateToWholeSecond(changedAtMs),
      activeAt: truncateToWholeSecond(atMs),
      now:
        truncateToWholeSecond(flooredNowMs) ??
        new Date(Math.floor(now().getTime() / 1000) * 1000).toISOString(),
      ...(meta.title ? { title: meta.title } : {}),
      ...(meta.app ? { app: meta.app } : {}),
    };
  }

  /**
   * @param {string | null} host
   * @returns {string}
   */
  const hostKey = (host) => (host === null ? "__local__" : host);
  /**
   * @param {string | null} host
   * @param {string} name
   * @returns {string}
   */
  const sessionRoleKey = (host, name) => `${hostKey(host)}\0${name}`;

  /**
   * @param {string | null} host
   * @param {string} session
   * @returns {string}
   */
  function resolveSessionName(host, session) {
    const prefix = `${hostKey(host)}\0`;
    let current = session;
    const seen = new Set();
    while (sessionAliases.has(`${prefix}${current}`) && !seen.has(current)) {
      seen.add(current);
      current = /** @type {string} */ (sessionAliases.get(`${prefix}${current}`));
    }
    return current;
  }

  /**
   * @param {string | null} host
   * @param {string} oldName
   * @param {string} newName
   */
  function recordSessionAlias(host, oldName, newName) {
    const prefix = `${hostKey(host)}\0`;
    clearSessionAliases(host, newName);
    if (oldName === newName) return;
    sessionAliases.set(`${prefix}${oldName}`, newName);
  }

  /**
   * @param {string | null} host
   * @param {string} name
   * @param {{ includeIncoming?: boolean }} [opts]
   */
  function clearSessionAliases(host, name, opts = {}) {
    const prefix = `${hostKey(host)}\0`;
    const target = resolveSessionName(host, name);
    sessionAliases.delete(`${prefix}${name}`);
    if (!opts.includeIncoming) {
      if (target !== name) {
        for (const [key, value] of sessionAliases.entries()) {
          if (key.startsWith(prefix) && value === name) {
            sessionAliases.set(key, target);
          }
        }
      }
      return;
    }
    const targets = new Set([name]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const [key, value] of sessionAliases.entries()) {
        if (key.startsWith(prefix) && targets.has(value)) {
          const source = key.slice(prefix.length);
          sessionAliases.delete(key);
          if (!targets.has(source)) {
            targets.add(source);
            changed = true;
          }
        }
      }
    }
  }

  /**
   * @param {string | null} host
   * @param {string | null} windowId
   * @returns {string}
   */
  const trackerKey = (host, windowId) => `${hostKey(host)}\0${windowId ?? ""}`;

  /**
   * @param {string | null} host
   * @param {number} hostNowMs
   */
  function recordRemoteClockSample(host, hostNowMs) {
    if (host === null || !Number.isFinite(hostNowMs)) return;
    remoteClockOffsetCache.set(hostKey(host), hostNowMs - now().getTime());
  }

  /**
   * @param {string | null} host
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<"macos" | "linux" | "windows">}
   */
  async function resolveHostOs(host, opts = {}) {
    const key = host === null ? "local" : host;
    if (hostOsCache.has(key)) return /** @type {"macos" | "linux" | "windows"} */ (hostOsCache.get(key));
    if (host === null) {
      const localOs = normalizeOs(process.platform);
      hostOsCache.set(key, localOs);
      return localOs;
    }
    try {
      const hello = await transport.call(
        host,
        "hello",
        { client: "lane", version: "1", protocol: 1 },
        { timeoutMs: timings.commandTimeoutMs, signal: opts.signal },
      );
      const osKind = normalizeOs(hello?.os ?? "linux");
      hostOsCache.set(key, osKind);
      return osKind;
    } catch (err) {
      throw wrapTransportError(err, `tuios hello failed on "${host}"`);
    }
  }

  /**
   * @param {unknown} err
   * @param {string} context
   * @returns {LaneError}
   */
  function wrapTransportError(err, context) {
    if (err instanceof LaneError) return err;
    const msg = err instanceof Error ? err.message : String(err);
    return new LaneError("error", `${context}: ${msg}`);
  }

  /**
   * @param {string | null} host
   * @param {string[]} argv
   * @param {{ cwd?: string, env?: Record<string, string>, timeoutMs?: number, signal?: AbortSignal }} [opts]
   * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
   */
  async function execInternal(host, argv, opts = {}) {
    validateArgvAndEnv(argv, opts?.env);
    const hostOs = await resolveHostOs(host, { signal: opts?.signal });
    const line = buildExecLine(hostOs, argv, opts?.env);

    /** @type {Record<string, unknown>} */
    const params = { line };
    if (typeof opts?.cwd === "string" && opts.cwd.length > 0) {
      params.cwd = opts.cwd;
    }
    const reqTimeoutMs =
      typeof opts?.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
        ? Math.ceil(opts.timeoutMs)
        : undefined;
    if (reqTimeoutMs !== undefined) {
      params.timeout_ms = reqTimeoutMs;
    }

    const callTimeoutMs = reqTimeoutMs !== undefined ? reqTimeoutMs + 5_000 : timings.commandTimeoutMs;
    let res;
    try {
      res = await transport.call(host, "exec", params, {
        timeoutMs: callTimeoutMs,
        signal: opts?.signal,
      });
    } catch (err) {
      throw wrapTransportError(err, "tuios exec failed");
    }

    if (res?.timed_out === true) {
      throw new LaneError("error", `tuios exec timed out${reqTimeoutMs ? ` after ${reqTimeoutMs}ms` : ""}`);
    }

    const code =
      typeof res?.exit === "number"
        ? res.exit
        : typeof res?.exit_code === "number"
          ? res.exit_code
          : typeof res?.signal_number === "number"
            ? 128 + res.signal_number
            : 0;

    return {
      code,
      stdout: decodeBase64Utf8(res?.stdout),
      stderr: decodeBase64Utf8(res?.stderr),
    };
  }

  /**
   * @param {string} host
   * @param {AbortSignal} [signal]
   * @returns {Promise<number | null>}
   */
  async function probeRemoteClockMs(host, signal) {
    try {
      const hostOs = await resolveHostOs(host, { signal });
      const argv =
        hostOs === "windows"
          ? [
              "powershell",
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              "[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()",
            ]
          : ["date", "+%s"];
      const res = await execInternal(host, argv, {
        timeoutMs: timings.clockProbeTimeoutMs,
        signal,
      });
      if (res.code !== 0) return null;
      const num = Number(res.stdout.trim());
      if (!Number.isFinite(num) || num <= 0) return null;
      const ms = hostOs === "windows" ? num : num * 1000;
      recordRemoteClockSample(host, ms);
      return ms;
    } catch {
      return null;
    }
  }

  /**
   * @param {string | null} host
   * @param {string} session
   * @param {string} windowId
   * @returns {Promise<void>}
   */
  async function waitForShellReady(host, session, windowId) {
    const deadline = Date.now() + timings.readyTimeoutMs;
    /** @type {number | null} */
    let firstOutputAt = null;

    while (true) {
      let win;
      try {
        win = await transport.call(host, "get-window", { session, window: windowId });
      } catch {
        return;
      }
      if (win?.at_prompt === true) return;
      if (typeof win?.revision !== "number") return;
      if (win.revision > 0) {
        if (firstOutputAt === null) firstOutputAt = Date.now();
        if (Date.now() - firstOutputAt >= timings.shellSettleMs) return;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      await sleep(Math.min(timings.readyPollMs, remaining));
    }
  }

  /**
   * @param {string | null} host
   * @param {string} session
   * @param {string} windowId
   * @param {string | null} runCommand
   * @param {Record<string, string>} filteredEnv
   * @param {string | null | undefined} shellName
   * @param {"macos" | "linux" | "windows"} hostOs
   */
  async function typePaneStartup(host, session, windowId, runCommand, filteredEnv, shellName, hostOs) {
    const isRemote = host !== null;
    const hasRemoteEnv = isRemote && Object.keys(filteredEnv).length > 0;
    const hasRun = typeof runCommand === "string" && runCommand.length > 0;
    if (!hasRun && !hasRemoteEnv) return;

    await waitForShellReady(host, session, windowId);

    let textToType = "";
    if (hasRun) {
      let cmd = runCommand;
      if (hasRemoteEnv) {
        const exportPrefix = buildShellEnvExport(
          filteredEnv,
          hostOs,
          hostOs === "windows" ? "powershell" : "sh",
        );
        cmd = `${exportPrefix}; ${cmd}`;
      }
      textToType = hostOs === "windows" ? cmd : wrapForNonPosixShell(cmd, shellName);
    } else if (hasRemoteEnv) {
      textToType = buildShellEnvExport(filteredEnv, hostOs, shellName);
    }

    if (textToType.length > 0) {
      await transport.call(host, "send-text", {
        session,
        window: windowId,
        text: textToType,
        paste: false,
        submit: false,
      });
      await transport.call(host, "send-keys", {
        session,
        window: windowId,
        keys: "Enter",
      });
    }
  }

  /**
   * @param {string | null} host
   * @param {Pane} pane
   * @param {{ cwd: string, env?: Record<string, string>, hostOs: "macos" | "linux" | "windows" }} ctx
   * @returns {{ verbFields: Record<string, unknown>, filteredEnv: Record<string, string> }}
   */
  function buildPaneVerbFields(host, pane, { cwd, env: baseEnv, hostOs }) {
    const filteredEnv = mergeAndFilterEnv(baseEnv, pane.env);
    const hasEnv = Object.keys(filteredEnv).length > 0;
    /** @type {Record<string, unknown>} */
    const verbFields = { cwd };

    if (Array.isArray(pane.argv) && pane.argv.length > 0) {
      const envEntries = validateArgvAndEnv(pane.argv, filteredEnv);
      verbFields.close_on_exit = true;
      if (host === null) {
        verbFields.command = [...pane.argv];
        if (hasEnv) verbFields.env = filteredEnv;
      } else if (hasEnv) {
        if (hostOs === "windows") {
          verbFields.command = [
            "powershell",
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            encodePowerShellExec(pane.argv, envEntries),
          ];
        } else if (pane.argv[0].includes("=") || pane.argv[0].startsWith("-")) {
          verbFields.command = [
            "env",
            ...envEntries.map(([k, v]) => `${k}=${v}`),
            "/bin/sh",
            "-c",
            POSIX_EXEC_SH_SCRIPT,
            "_",
            ...pane.argv,
          ];
        } else {
          verbFields.command = ["env", ...envEntries.map(([k, v]) => `${k}=${v}`), ...pane.argv];
        }
      } else {
        verbFields.command = [...pane.argv];
      }
    } else if (host === null && hasEnv) {
      verbFields.env = filteredEnv;
    }

    return { verbFields, filteredEnv };
  }

  /**
   * @param {TuiosRef} ref
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<AgentObservation | null>}
   */
  async function readStatus(ref, opts = {}) {
    if (!ref.windowId) return null;
    const sessionName = resolveSessionName(ref.host, ref.session);
    const tKey = trackerKey(ref.host, ref.windowId);
    const callOpts = { timeoutMs: timings.commandTimeoutMs, signal: opts.signal };
    const recordBefore = stateRecords.get(tKey) ?? null;

    const [stateSettled, winSettled, detectSettled] = await Promise.allSettled([
      transport.call(ref.host, "get-agent-state", { session: sessionName, window: ref.windowId }, callOpts),
      transport.call(ref.host, "get-window", { session: sessionName, window: ref.windowId }, callOpts),
      transport.call(ref.host, "explain-agent-detect", { session: sessionName, window: ref.windowId }, callOpts),
    ]);

    for (const settled of [stateSettled, winSettled, detectSettled]) {
      if (settled.status === "rejected" && isConnectionTransportError(settled.reason)) {
        throw wrapTransportError(settled.reason, "tuios status failed");
      }
    }

    if (
      (stateSettled.status === "rejected" && isNotFoundRpcError(stateSettled.reason)) ||
      (winSettled.status === "rejected" && isNotFoundRpcError(winSettled.reason))
    ) {
      if ((stateRecords.get(tKey) ?? null) === recordBefore) {
        writeStateRecord(tKey, { state: null, at: null });
      }
      return null;
    }

    if (stateSettled.status === "rejected") {
      throw wrapTransportError(stateSettled.reason, "tuios get-agent-state failed");
    }
    if (winSettled.status === "rejected") {
      throw wrapTransportError(winSettled.reason, "tuios get-window failed");
    }

    const stateRes = stateSettled.value;
    const win = winSettled.value;
    const detect = detectSettled.status === "fulfilled" ? detectSettled.value : null;

    const proc = isPlainObject(detect?.process) ? detect.process : null;
    let isAtShell = false;
    if (proc) {
      const fgName = normalizeExeName(
        (typeof proc.comm === "string" && proc.comm) ||
          (typeof proc.argv0 === "string" && proc.argv0) ||
          (typeof proc.exe === "string" && proc.exe) ||
          (Array.isArray(proc.argv) && typeof proc.argv[0] === "string" && proc.argv[0]) ||
          "",
      );
      if (fgName && (SHELL_NAMES.has(fgName) || LOGIN_WRAPPERS.has(fgName))) {
        isAtShell = true;
      }
    } else if (
      win?.at_prompt === true ||
      (typeof detect?.verdict === "string" && /at its shell prompt/i.test(detect.verdict))
    ) {
      isAtShell = true;
    }

    const rawState = typeof stateRes?.state === "string" ? stateRes.state : "none";
    const stateAtNs = typeof stateRes?.agent_state_at === "number" ? stateRes.agent_state_at : 0;
    const stateAtUs = stateAtNs > 0 ? Math.floor(stateAtNs / 1e3) : 0;
    const evidenceAgeMs =
      typeof stateRes?.evidence_age_ms === "number" && Number.isFinite(stateRes.evidence_age_ms)
        ? Math.max(0, stateRes.evidence_age_ms)
        : null;

    if (isAtShell) {
      const shellHostNowMs =
        stateAtNs > 0 && evidenceAgeMs !== null ? Math.floor(stateAtNs / 1e6) + evidenceAgeMs : estimateHostNowMs(ref.host);
      if (stateAtNs > 0 && evidenceAgeMs !== null) recordRemoteClockSample(ref.host, shellHostNowMs);
      if (rawState === "none" && stateAtUs > 0) {
        const record = writeStateRecord(tKey, { state: null, at: stateAtUs });
        if (record !== null && record.state !== null) {
          return observationFromRecord(record, shellHostNowMs);
        }
        return null;
      }
      const current = stateRecords.get(tKey) ?? null;
      const supersededInFlight =
        current !== null &&
        current.state !== null &&
        current !== recordBefore &&
        (stateAtUs === 0 || stateAtUs <= current.at);
      const olderMismatchedState =
        current !== null &&
        current.state !== null &&
        rawState !== "none" &&
        stateAtUs > 0 &&
        stateAtUs < current.at &&
        mapTuiosState(rawState) !== current.state;
      if (supersededInFlight || olderMismatchedState) {
        if (rawState !== "none" && stateAtUs > 0 && stateAtUs < current.at) {
          writeStateRecord(tKey, { state: mapTuiosState(rawState), at: stateAtUs });
        }
        const latest = stateRecords.get(tKey) ?? current;
        if (latest !== null && latest.state !== null) {
          return observationFromRecord(latest, shellHostNowMs);
        }
        return null;
      }
      const clearAt = Math.max(current?.at ?? 0, stateAtUs);
      writeStateRecord(tKey, { state: null, at: clearAt > 0 ? clearAt : null });
      return null;
    }

    const rawTitle =
      (typeof win?.title === "string" && win.title.length > 0 && win.title) ||
      (typeof win?.display_name === "string" && win.display_name.length > 0 && win.display_name) ||
      (typeof win?.custom_name === "string" && win.custom_name.length > 0 && win.custom_name) ||
      undefined;

    const rawApp =
      (typeof proc?.comm === "string" && proc.comm.length > 0 && proc.comm) ||
      (typeof proc?.argv0 === "string" && proc.argv0.length > 0 && exeBasename(proc.argv0)) ||
      (typeof proc?.exe === "string" && proc.exe.length > 0 && exeBasename(proc.exe)) ||
      undefined;

    let hostNowMs;
    if (stateAtNs > 0 && evidenceAgeMs !== null) {
      hostNowMs = Math.floor(stateAtNs / 1e6) + evidenceAgeMs;
      recordRemoteClockSample(ref.host, hostNowMs);
    } else if (ref.host === null) {
      hostNowMs = now().getTime();
    } else if (remoteClockOffsetCache.has(hostKey(ref.host))) {
      hostNowMs = now().getTime() + /** @type {number} */ (remoteClockOffsetCache.get(hostKey(ref.host)));
    } else {
      const probed = await probeRemoteClockMs(ref.host, opts.signal);
      hostNowMs = probed ?? now().getTime();
    }

    if (rawState === "none" || !(stateAtUs > 0)) {
      if (rawState === "none" && stateAtUs > 0) {
        const prevBeforeWrite = stateRecords.get(tKey) ?? null;
        const record = writeStateRecord(tKey, { state: null, at: stateAtUs });
        const isStaleMeta = Boolean(
          prevBeforeWrite !== null &&
            stateAtUs < prevBeforeWrite.at &&
            (prevBeforeWrite !== recordBefore || prevBeforeWrite.state !== null),
        );
        if (record !== null && record.state !== null) {
          return observationFromRecord(record, hostNowMs);
        }
        const flooredNowMs = record ? Math.max(hostNowMs, Math.floor(record.at / 1e3)) : hostNowMs;
        return {
          state: "unknown",
          changedAt: null,
          activeAt: null,
          now: truncateToWholeSecond(flooredNowMs) ?? new Date(Math.floor(now().getTime() / 1000) * 1000).toISOString(),
          ...(!isStaleMeta && rawTitle ? { title: rawTitle } : {}),
          ...(!isStaleMeta && rawApp ? { app: rawApp } : {}),
        };
      }
      const current = stateRecords.get(tKey) ?? null;
      if (current !== recordBefore && current !== null) {
        if (current.state !== null) {
          return observationFromRecord(current, hostNowMs);
        }
        const flooredNowMs = Math.max(hostNowMs, Math.floor(current.at / 1e3));
        return {
          state: "unknown",
          changedAt: null,
          activeAt: null,
          now: truncateToWholeSecond(flooredNowMs) ?? new Date(Math.floor(now().getTime() / 1000) * 1000).toISOString(),
        };
      }
      if (current === recordBefore && current !== null && current.state !== null) {
        writeStateRecord(tKey, { state: null, at: null });
      }
      return {
        state: "unknown",
        changedAt: null,
        activeAt: null,
        now: truncateToWholeSecond(hostNowMs) ?? new Date(Math.floor(now().getTime() / 1000) * 1000).toISOString(),
        ...(rawTitle ? { title: rawTitle } : {}),
        ...(rawApp ? { app: rawApp } : {}),
      };
    }

    const state = mapTuiosState(rawState);
    const prevBeforeWrite = stateRecords.get(tKey) ?? null;
    const record = writeStateRecord(tKey, { state, at: stateAtUs });
    const isStaleMeta = Boolean(
      prevBeforeWrite !== null &&
        ((stateAtUs < prevBeforeWrite.at &&
          (prevBeforeWrite !== recordBefore || !record || record.state === null || state !== record.state)) ||
          (stateAtUs === prevBeforeWrite.at && (!record || record.state === null))),
    );
    if (!record || record.state === null) {
      const flooredNowMs = record ? Math.max(hostNowMs, Math.floor(record.at / 1e3)) : hostNowMs;
      return {
        state: "unknown",
        changedAt: null,
        activeAt: null,
        now: truncateToWholeSecond(flooredNowMs) ?? new Date(Math.floor(now().getTime() / 1000) * 1000).toISOString(),
        ...(!isStaleMeta && rawTitle ? { title: rawTitle } : {}),
        ...(!isStaleMeta && rawApp ? { app: rawApp } : {}),
      };
    }

    if (isStaleMeta) {
      return observationFromRecord(record, hostNowMs);
    }

    return observationFromRecord(record, hostNowMs, {
      ...(rawTitle ? { title: rawTitle } : {}),
      ...(rawApp ? { app: rawApp } : {}),
    });
  }

  /**
   * @param {Record<string, any>} wsRes
   * @param {"current" | "last" | undefined} after
   * @param {Set<number>} reserved
   * @returns {{ workspace: number, dedicated: boolean }}
   */
  function pickWorkspace(wsRes, after, reserved) {
    const workspaces = extractWorkspaces(wsRes);
    const currentWs =
      typeof wsRes?.current_workspace === "number" && wsRes.current_workspace >= 1 && wsRes.current_workspace <= 9
        ? wsRes.current_workspace
        : 1;

    /** @type {Map<number, number>} */
    const counts = new Map();
    for (let i = 1; i <= 9; i += 1) counts.set(i, 0);
    for (const ws of workspaces) {
      if (typeof ws?.workspace === "number" && ws.workspace >= 1 && ws.workspace <= 9) {
        counts.set(ws.workspace, typeof ws.window_count === "number" ? ws.window_count : 0);
      }
    }

    const isEmpty = (/** @type {number} */ n) => (counts.get(n) ?? 0) === 0 && !reserved.has(n);

    if (after === "current") {
      for (let offset = 1; offset <= 9; offset += 1) {
        const candidate = ((currentWs - 1 + offset) % 9) + 1;
        if (isEmpty(candidate)) {
          reserved.add(candidate);
          return { workspace: candidate, dedicated: true };
        }
      }
      return { workspace: currentWs, dedicated: false };
    }

    let highestOccupied = 0;
    for (let i = 1; i <= 9; i += 1) {
      if (!isEmpty(i)) highestOccupied = i;
    }
    for (let candidate = highestOccupied + 1; candidate <= 9; candidate += 1) {
      if (isEmpty(candidate)) {
        reserved.add(candidate);
        return { workspace: candidate, dedicated: true };
      }
    }
    for (let candidate = 1; candidate <= 9; candidate += 1) {
      if (isEmpty(candidate)) {
        reserved.add(candidate);
        return { workspace: candidate, dedicated: true };
      }
    }
    return { workspace: currentWs, dedicated: false };
  }

  /**
   * @param {string | null} host
   * @param {Array<Record<string, any>>} sessions
   * @returns {Array<Record<string, any>>}
   */
  function orderSessionsForHost(host, sessions) {
    /** @type {string[]} */
    const preferred = [];
    if (host === null && typeof env.TUIOS_SESSION === "string" && env.TUIOS_SESSION.trim().length > 0) {
      preferred.push(resolveSessionName(null, env.TUIOS_SESSION.trim()));
    }
    if (defaultSession) {
      preferred.push(resolveSessionName(host, defaultSession));
    }
    if (preferred.length === 0) return sessions;

    /** @type {Array<Record<string, any>>} */
    const front = [];
    /** @type {Array<Record<string, any>>} */
    const rest = [];
    for (const s of sessions) {
      if (typeof s.name === "string" && preferred.includes(s.name)) {
        front.push(s);
      } else {
        rest.push(s);
      }
    }
    return [...front, ...rest];
  }

  /** @type {LaneDriver} */
  const driver = {
    id: "tuios",

    async available(host) {
      try {
        const hello = await transport.call(
          host,
          "hello",
          { client: "lane", version: "1", protocol: 1 },
          { timeoutMs: timings.commandTimeoutMs },
        );
        if (typeof hello?.os === "string" && hello.os.length > 0) {
          hostOsCache.set(host === null ? "local" : host, normalizeOs(hello.os));
        }
        return true;
      } catch {
        return false;
      }
    },

    async epoch(host) {
      let hello;
      try {
        hello = await transport.call(
          host,
          "hello",
          { client: "lane", version: "1", protocol: 1 },
          { timeoutMs: timings.commandTimeoutMs },
        );
      } catch (err) {
        throw wrapTransportError(err, "tuios epoch failed");
      }

      if (typeof hello?.os === "string" && hello.os.length > 0) {
        hostOsCache.set(host === null ? "local" : host, normalizeOs(hello.os));
      }
      if (typeof hello?.instance === "string" && hello.instance.length > 0) {
        return hello.instance;
      }

      let sub = null;
      try {
        sub = await transport.subscribe(host, { types: ["agent-state"] });
        const bootId = sub.ack?.boot_id;
        return typeof bootId === "string" && bootId.length > 0 ? bootId : null;
      } catch (err) {
        throw wrapTransportError(err, "tuios epoch subscribe fallback failed");
      } finally {
        sub?.close();
      }
    },

    async exec(host, argv, opts = {}) {
      return execInternal(host, argv, opts);
    },

    async put(host, localPath, hostPath) {
      if (typeof localPath !== "string" || localPath.length === 0 || localPath.includes("\0")) {
        throw new LaneError("error", "put requires a non-empty localPath without NUL bytes");
      }
      if (typeof hostPath !== "string" || hostPath.length === 0 || hostPath.includes("\0")) {
        throw new LaneError("error", "put requires a non-empty hostPath without NUL bytes");
      }

      const targetSpec = host !== null ? `${host}:${hostPath}` : hostPath;
      const runCp = (/** @type {string} */ dst) =>
        transport.cli(["cp", "--json", "--conflict", "replace", localPath, dst]);

      /**
       * @param {CliResult} res
       */
      const inspectCpFailure = (res) => {
        const events = parseJsonLines(res.stdout);
        const failEv = events.find((e) => e.event === "failed");
        const code = typeof failEv?.code === "string" ? failEv.code : "";
        const msg = `${failEv?.message ?? ""}\n${res.stderr ?? ""}\n${res.stdout ?? ""}`;
        const isForbidden = res.code === 4 || code === "forbidden";
        const isMissingParent =
          !isForbidden &&
          (code === "no_file" || /does not exist|no such file or directory|cannot find the path|enoent/i.test(msg));
        return { isForbidden, isMissingParent, detail: failEv?.message || res.stderr.trim() || res.stdout.trim() };
      };

      const ensureParentDir = async (/** @type {"macos" | "linux" | "windows"} */ hostOs) => {
        const dir = parentDirOf(hostPath);
        if (!dir || dir === "." || dir === "/" || /^[A-Za-z]:[\\/]?$/.test(dir)) return;
        if (host === null) {
          try {
            await mkdirParent(dir);
          } catch (err) {
            throw wrapTransportError(err, `failed to create local parent directory "${dir}"`);
          }
          return;
        }
        const mkRes =
          hostOs === "windows"
            ? await execInternal(host, [
                "powershell",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                `New-Item -ItemType Directory -Force -Path ${quotePowerShellSingle(dir)} | Out-Null`,
              ])
            : await execInternal(host, ["mkdir", "-p", dir]);
        if (mkRes.code !== 0) {
          throw new LaneError(
            "error",
            `failed to create remote parent directory "${dir}": ${mkRes.stderr.trim() || mkRes.stdout.trim()}`,
          );
        }
      };

      let directRes = await runCp(targetSpec);
      if (directRes.code === 0 && !directRes.spawnError && !directRes.timedOut) return;

      let failure = inspectCpFailure(directRes);
      if (failure.isMissingParent && !directRes.spawnError && !directRes.timedOut) {
        const hostOs = host === null ? normalizeOs(process.platform) : await resolveHostOs(host);
        await ensureParentDir(hostOs);
        directRes = await runCp(targetSpec);
        if (directRes.code === 0 && !directRes.spawnError && !directRes.timedOut) return;
        failure = inspectCpFailure(directRes);
      }

      if (host !== null && failure.isForbidden) {
        const stageRes = await runCp(`${host}:`);
        if (stageRes.code !== 0 || stageRes.spawnError || stageRes.timedOut) {
          const stageFail = inspectCpFailure(stageRes);
          throw new LaneError(
            "error",
            `tuios cp staging failed (${stageRes.code}): ${stageFail.detail || stageRes.spawnError || "unknown error"}`,
          );
        }

        const stageEvents = parseJsonLines(stageRes.stdout);
        const doneEv = stageEvents.find((e) => e.event === "done");
        const stagedPath = normalizeStagedDst(doneEv?.dst, basename(localPath), host);
        const hostOs = await resolveHostOs(host);
        const tmpPath = siblingTempPath(hostPath, randomBytes(6).toString("hex"));
        const parentDir = parentDirOf(hostPath);

        if (hostOs === "windows") {
          const stagedExpr = toPowerShellPathExpr(stagedPath);
          const tmpExpr = toPowerShellPathExpr(tmpPath);
          const dstExpr = toPowerShellPathExpr(hostPath);
          const parentExpr = toPowerShellPathExpr(parentDir);
          const psScript = [
            "$ErrorActionPreference = 'Stop'",
            `$staged = ${stagedExpr}`,
            `$tmp = ${tmpExpr}`,
            `$dst = ${dstExpr}`,
            `$parent = ${parentExpr}`,
            "try {",
            "  New-Item -ItemType Directory -Force -Path $parent | Out-Null",
            "  Copy-Item -Force -LiteralPath $staged -Destination $tmp",
            "  try { [System.IO.File]::Move($tmp, $dst, $true) } catch { Move-Item -Force -LiteralPath $tmp -Destination $dst }",
            "  Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $staged",
            "} catch {",
            "  Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $tmp",
            "  Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $staged",
            "  throw",
            "}",
          ].join("\n");
          const moveRes = await execInternal(host, [
            "powershell",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            psScript,
          ]);
          if (moveRes.code !== 0) {
            throw new LaneError(
              "error",
              `tuios staged put failed on "${host}" (${moveRes.code}): ${moveRes.stderr.trim() || moveRes.stdout.trim()}`,
            );
          }
          return;
        }

        const posixScript = [
          'staged="$1"; tmp="$2"; dst="$3"; parent="$4"',
          'case "$staged" in "~/"*) staged="$HOME/${staged#~/}" ;; esac',
          'mkdir -p "$parent" && cp "$staged" "$tmp" && mv -f "$tmp" "$dst" && rm -f "$staged"',
          'rc=$?',
          'if [ "$rc" -ne 0 ]; then rm -f "$tmp" "$staged"; exit "$rc"; fi',
        ].join("\n");
        const moveRes = await execInternal(host, ["sh", "-c", posixScript, "_", stagedPath, tmpPath, hostPath, parentDir]);
        if (moveRes.code !== 0) {
          throw new LaneError(
            "error",
            `tuios staged put failed on "${host}" (${moveRes.code}): ${moveRes.stderr.trim() || moveRes.stdout.trim()}`,
          );
        }
        return;
      }

      throw new LaneError(
        "error",
        `tuios cp failed (${directRes.code}): ${failure.detail || directRes.spawnError || "unknown error"}`,
      );
    },

    async open(host, opts) {
      if (!isPlainObject(opts)) {
        throw new LaneError("error", "open requires an options object");
      }
      if (typeof opts.name !== "string" || opts.name.length === 0) {
        throw new LaneError("error", "open requires a non-empty name");
      }
      if (typeof opts.cwd !== "string" || opts.cwd.length === 0) {
        throw new LaneError("error", "open requires a non-empty cwd");
      }
      if (opts.mode !== "window" && opts.mode !== "session") {
        throw new LaneError("error", `open mode must be "window" or "session" (got ${String(opts.mode)})`);
      }
      if (!Array.isArray(opts.windows) || opts.windows.length === 0) {
        throw new LaneError("error", "open requires at least one window");
      }
      for (const win of opts.windows) {
        if (!isPlainObject(win) || !Array.isArray(win.panes) || win.panes.length === 0) {
          throw new LaneError("error", "each window requires at least one pane");
        }
      }

      const hostOs = await resolveHostOs(host);

      /** @type {{ wIdx: number, pIdx: number }} */
      let primaryPos = { wIdx: 0, pIdx: 0 };
      let foundAgentPos = false;
      for (let wIdx = 0; wIdx < opts.windows.length && !foundAgentPos; wIdx += 1) {
        const panes = opts.windows[wIdx].panes;
        for (let pIdx = 0; pIdx < panes.length; pIdx += 1) {
          if (pIdx > 0 && panes[pIdx].split !== "horizontal" && panes[pIdx].split !== "vertical") {
            continue;
          }
          if (panes[pIdx].agent === true) {
            primaryPos = { wIdx, pIdx };
            foundAgentPos = true;
            break;
          }
        }
      }

      /** @type {string} */
      let sessionName;
      let createdNewSession = false;

      if (opts.mode === "session") {
        const created = await transport
          .call(host, "new-session", {
            name: opts.name,
            window: false,
            cwd: opts.cwd,
            width: 120,
            height: 40,
          })
          .catch((err) => {
            throw wrapTransportError(err, "tuios new-session failed");
          });
        sessionName = typeof created?.session === "string" && created.session.length > 0 ? created.session : opts.name;
        clearSessionAliases(host, opts.name);
        clearSessionAliases(host, sessionName);
        sessionModeSessions.add(sessionRoleKey(host, sessionName));
        windowContainerSessions.delete(sessionRoleKey(host, sessionName));
        createdNewSession = true;
      } else {
        const sessions = extractSessions(
          await transport.call(host, "list-sessions", {}).catch((err) => {
            throw wrapTransportError(err, "tuios list-sessions failed");
          }),
        );

        /** @type {string | null} */
        let targetSession = null;

        if (opts.group) {
          /** @type {string | null} */
          let callerTabLabel = null;
          /** @type {string | null} */
          let callerSessionLabel = null;
          if (host === null && typeof env.TUIOS_SESSION === "string" && env.TUIOS_SESSION.trim().length > 0) {
            callerSessionLabel = env.TUIOS_SESSION.trim();
            const callerPaneId = typeof env.TUIOS_PANE_ID === "string" ? env.TUIOS_PANE_ID.trim() : "";
            try {
              const [callerWins, callerWs] = await Promise.all([
                transport.call(null, "list-windows", { session: callerSessionLabel }),
                transport.call(null, "list-workspaces", { session: callerSessionLabel }),
              ]);
              const matchedWin = callerPaneId
                ? extractWindows(callerWins).find((w) => extractWindowId(w) === callerPaneId)
                : null;
              if (matchedWin) {
                const wsEntry = extractWorkspaces(callerWs).find((ws) => ws?.workspace === matchedWin.workspace);
                callerTabLabel =
                  (typeof wsEntry?.name === "string" && wsEntry.name.length > 0 ? wsEntry.name : null) ??
                  (typeof matchedWin.custom_name === "string" && matchedWin.custom_name.length > 0
                    ? matchedWin.custom_name
                    : null);
              }
            } catch {}
          }
          const groupLabel = groupedSessionLabel({
            callerTabLabel,
            callerSessionLabel,
            project: opts.group.project,
            isLocal: host === null,
          });
          const existing = sessions.find((s) => s.name === groupLabel);
          if (existing?.name) {
            targetSession = existing.name;
          } else {
            const created = await transport
              .call(host, "new-session", {
                name: groupLabel,
                window: false,
                cwd: opts.cwd,
                width: 120,
                height: 40,
              })
              .catch((err) => {
                throw wrapTransportError(err, "tuios new-session (grouped) failed");
              });
            targetSession =
              typeof created?.session === "string" && created.session.length > 0 ? created.session : groupLabel;
            clearSessionAliases(host, groupLabel);
            clearSessionAliases(host, targetSession);
            createdNewSession = true;
          }
        } else {
          const rawEnvSess = host === null && typeof env.TUIOS_SESSION === "string" ? env.TUIOS_SESSION.trim() : "";
          const envSess = rawEnvSess.length > 0 ? resolveSessionName(null, rawEnvSess) : "";
          if (envSess && sessions.some((s) => s.name === envSess)) {
            targetSession = envSess;
          } else if (defaultSession) {
            const resolvedDef = resolveSessionName(host, defaultSession);
            const matchedDef = sessions.find(
              (s) => s.name === resolvedDef || s.id === resolvedDef || s.session_id === resolvedDef,
            );
            if (matchedDef?.name) {
              targetSession = matchedDef.name;
            } else {
              const fallbackContainer =
                opts.name === FALLBACK_WINDOW_SESSION ? FALLBACK_WINDOW_SESSION_ALT : FALLBACK_WINDOW_SESSION;
              const containerName = resolvedDef === opts.name ? fallbackContainer : resolvedDef;
              const existingContainer = sessions.find((s) => s.name === containerName);
              if (existingContainer?.name) {
                targetSession = existingContainer.name;
              } else {
                const created = await transport
                  .call(host, "new-session", {
                    name: containerName,
                    window: false,
                    cwd: opts.cwd,
                    width: 120,
                    height: 40,
                  })
                  .catch((err) => {
                    throw wrapTransportError(err, "tuios new-session failed");
                  });
                targetSession =
                  typeof created?.session === "string" && created.session.length > 0 ? created.session : containerName;
                clearSessionAliases(host, containerName);
                clearSessionAliases(host, targetSession);
                createdNewSession = true;
              }
            }
          } else {
            const containerName =
              opts.name === FALLBACK_WINDOW_SESSION ? FALLBACK_WINDOW_SESSION_ALT : FALLBACK_WINDOW_SESSION;
            const existingContainer = sessions.find((s) => s.name === containerName);
            if (existingContainer?.name) {
              targetSession = existingContainer.name;
            } else {
              const created = await transport
                .call(host, "new-session", {
                  name: containerName,
                  window: false,
                  cwd: opts.cwd,
                  width: 120,
                  height: 40,
                })
                .catch((err) => {
                  throw wrapTransportError(err, "tuios new-session failed");
                });
              targetSession =
                typeof created?.session === "string" && created.session.length > 0 ? created.session : containerName;
              clearSessionAliases(host, containerName);
              clearSessionAliases(host, targetSession);
              createdNewSession = true;
            }
          }
        }

        sessionName = targetSession;
        windowContainerSessions.add(sessionRoleKey(host, sessionName));
        sessionModeSessions.delete(sessionRoleKey(host, sessionName));
      }

      /** @type {Record<string, any> | null} */
      let wsListRes = null;
      if (opts.mode === "window") {
        wsListRes = await transport.call(host, "list-workspaces", { session: sessionName }).catch(() => null);
      }
      /** @type {Set<number>} */
      const reservedWorkspaces = new Set();

      /** @type {Array<{ wIdx: number, workspace: number, dedicated: boolean, paneToWindowId: Map<number, string> }>} */
      const createdWindows = [];
      /** @type {string[]} */
      const allPaneIds = [];
      /** @type {Array<{ windowId: string, run: string | null, filteredEnv: Record<string, string> }>} */
      const startupTasks = [];

      for (let wIdx = 0; wIdx < opts.windows.length; wIdx += 1) {
        const win = opts.windows[wIdx];
        let workspace;
        let dedicated = true;

        if (opts.mode === "session") {
          workspace = Math.min(wIdx + 1, 9);
          if (typeof win.name === "string" && win.name.length > 0) {
            await transport
              .call(host, "set-workspace-name", { session: sessionName, workspace, name: win.name })
              .catch((err) => {
                throw wrapTransportError(err, "tuios set-workspace-name failed");
              });
          }
        } else {
          const picked = wsListRes
            ? pickWorkspace(wsListRes, opts.after, reservedWorkspaces)
            : { workspace: Math.min(wIdx + 1, 9), dedicated: true };
          workspace = picked.workspace;
          dedicated = picked.dedicated;
          const wsLabel = wIdx === 0 ? opts.name : win.name;
          if (dedicated && typeof wsLabel === "string" && wsLabel.length > 0) {
            await transport
              .call(host, "set-workspace-name", { session: sessionName, workspace, name: wsLabel })
              .catch((err) => {
                throw wrapTransportError(err, "tuios set-workspace-name failed");
              });
          }
        }

        /** @type {Map<number, string>} */
        const paneToWindowId = new Map();
        let lastCreatedPaneIndex = 0;

        for (let pIdx = 0; pIdx < win.panes.length; pIdx += 1) {
          const pane = win.panes[pIdx];
          if (pIdx > 0 && pane.split !== "horizontal" && pane.split !== "vertical") {
            continue;
          }

          const isPrimary = wIdx === primaryPos.wIdx && pIdx === primaryPos.pIdx;
          const paneName =
            typeof pane.name === "string" && pane.name.length > 0
              ? pane.name
              : opts.mode === "window" && isPrimary
                ? opts.name
                : undefined;

          const { verbFields, filteredEnv } = buildPaneVerbFields(host, pane, {
            cwd: opts.cwd,
            env: opts.env,
            hostOs,
          });

          let createdId;
          if (pIdx === 0) {
            /** @type {Record<string, unknown>} */
            const newWinParams = {
              session: sessionName,
              workspace,
              focus: false,
              ...verbFields,
            };
            if (paneName) newWinParams.name = paneName;

            const nwRes = await transport.call(host, "new-window", newWinParams).catch((err) => {
              throw wrapTransportError(err, "tuios new-window failed");
            });
            createdId = extractWindowId(nwRes);
            if (!createdId) {
              throw new LaneError("error", "tuios new-window returned no window_id");
            }
          } else {
            const targetIdx =
              typeof pane.target === "number" && Number.isInteger(pane.target) && paneToWindowId.has(pane.target)
                ? pane.target
                : lastCreatedPaneIndex;
            const targetWindowId = paneToWindowId.get(targetIdx);
            if (!targetWindowId) continue;

            /** @type {Record<string, unknown>} */
            const splitParams = {
              session: sessionName,
              window: targetWindowId,
              side: pane.split === "vertical" ? "down" : "right",
              focus: false,
              ...verbFields,
            };
            if (typeof pane.percentage === "number" && Number.isFinite(pane.percentage)) {
              splitParams.ratio = Math.max(1, Math.min(99, Math.round(pane.percentage)));
            }
            if (paneName) splitParams.name = paneName;

            const swRes = await transport.call(host, "split-window", splitParams).catch((err) => {
              throw wrapTransportError(err, "tuios split-window failed");
            });
            createdId = extractWindowId(swRes);
            if (!createdId) {
              throw new LaneError("error", "tuios split-window returned no window_id");
            }
          }

          paneToWindowId.set(pIdx, createdId);
          allPaneIds.push(createdId);
          lastCreatedPaneIndex = pIdx;

          if (!Array.isArray(pane.argv) || pane.argv.length === 0) {
            const runCmd = typeof pane.run === "string" && pane.run.length > 0 ? pane.run : null;
            if (runCmd !== null || (host !== null && Object.keys(filteredEnv).length > 0)) {
              startupTasks.push({ windowId: createdId, run: runCmd, filteredEnv });
            }
          }
        }

        createdWindows.push({ wIdx, workspace, dedicated, paneToWindowId });
      }

      if (startupTasks.length > 0) {
        let shellName = null;
        try {
          const listRes = await transport.call(host, "list-windows", { session: sessionName });
          shellName = typeof listRes?.shell === "string" ? listRes.shell : null;
        } catch {}

        await Promise.all(
          startupTasks.map((task) =>
            typePaneStartup(host, sessionName, task.windowId, task.run, task.filteredEnv, shellName, hostOs).catch(
              (err) => {
                throw wrapTransportError(err, "tuios pane startup failed");
              },
            ),
          ),
        );
      }

      /** @type {string | null} */
      let focusWindowId = createdWindows[0]?.paneToWindowId.get(0) ?? allPaneIds[0] ?? null;
      let hasExplicitFocus = false;
      /** @type {string | null} */
      let zoomWindowId = null;

      for (const cw of createdWindows) {
        const panes = opts.windows[cw.wIdx].panes;
        for (let pIdx = 0; pIdx < panes.length; pIdx += 1) {
          const wid = cw.paneToWindowId.get(pIdx);
          if (!wid) continue;
          const pane = panes[pIdx];
          if (pane.focus || pane.zoom) {
            focusWindowId = wid;
            hasExplicitFocus = true;
          }
          if (pane.zoom) {
            zoomWindowId = wid;
          }
        }
      }

      if (opts.focus === true) {
        if (focusWindowId) {
          await transport.call(host, "focus-window", { session: sessionName, window: focusWindowId }).catch((err) => {
            throw wrapTransportError(err, "tuios focus-window failed");
          });
        }
        if (zoomWindowId) {
          await transport
            .call(host, "zoom-window", { session: sessionName, window: zoomWindowId, zoom: true })
            .catch(() => {});
        }
        if (opts.mode === "session" || createdNewSession || opts.group || FALLBACK_WINDOW_SESSIONS.has(sessionName)) {
          try {
            await transport.call(host, "switch-session", { name: sessionName });
          } catch (err) {
            const code = /** @type {any} */ (err)?.rpcCode ?? /** @type {any} */ (err)?.code;
            if (code !== "needs_client") {
              throw wrapTransportError(err, "tuios switch-session failed");
            }
          }
        }
      } else if (createdNewSession && hasExplicitFocus) {
        if (focusWindowId) {
          await transport.call(host, "focus-window", { session: sessionName, window: focusWindowId }).catch((err) => {
            throw wrapTransportError(err, "tuios focus-window failed");
          });
        }
        if (zoomWindowId) {
          await transport
            .call(host, "zoom-window", { session: sessionName, window: zoomWindowId, zoom: true })
            .catch(() => {});
        }
      }

      const primaryCw = createdWindows[primaryPos.wIdx] ?? createdWindows[0];
      const primaryWindowId =
        primaryCw?.paneToWindowId.get(primaryPos.pIdx) ??
        createdWindows[0]?.paneToWindowId.get(0) ??
        allPaneIds[0] ??
        null;

      if (opts.mode === "session") {
        return encodeRef({
          v: 1,
          kind: "session",
          host,
          session: sessionName,
          windowId: primaryWindowId,
          workspace: primaryCw?.workspace ?? 1,
        });
      }

      return encodeRef({
        v: 1,
        kind: "window",
        host,
        session: sessionName,
        windowId: primaryWindowId,
        workspace: primaryCw?.dedicated ? primaryCw.workspace : null,
        paneIds: allPaneIds,
      });
    },

    async split(session, pane) {
      const ref = decodeRef(session);
      if (!ref.windowId) {
        throw new LaneError("notFound", "cannot split a reference without a windowId");
      }
      if (!isPlainObject(pane) || typeof pane.cwd !== "string" || pane.cwd.length === 0) {
        throw new LaneError("error", "split requires a pane with a non-empty cwd");
      }

      const sessionName = resolveSessionName(ref.host, ref.session);
      const hostOs = await resolveHostOs(ref.host);
      const { verbFields, filteredEnv } = buildPaneVerbFields(ref.host, pane, {
        cwd: pane.cwd,
        env: undefined,
        hostOs,
      });

      /** @type {Record<string, unknown>} */
      const splitParams = {
        session: sessionName,
        window: ref.windowId,
        side: pane.split === "vertical" ? "down" : "right",
        focus: Boolean(pane.focus),
        ...verbFields,
      };
      if (typeof pane.percentage === "number" && Number.isFinite(pane.percentage)) {
        splitParams.ratio = Math.max(1, Math.min(99, Math.round(pane.percentage)));
      }
      if (typeof pane.name === "string" && pane.name.length > 0) {
        splitParams.name = pane.name;
      }

      const swRes = await transport.call(ref.host, "split-window", splitParams).catch((err) => {
        if (isNotFoundRpcError(err)) {
          throw new LaneError("notFound", `split target "${ref.windowId}" not found`);
        }
        throw wrapTransportError(err, "tuios split-window failed");
      });

      const newWindowId = extractWindowId(swRes);
      if (!newWindowId) {
        throw new LaneError("error", "tuios split-window returned no window_id");
      }

      if (!Array.isArray(pane.argv) || pane.argv.length === 0) {
        const runCmd = typeof pane.run === "string" && pane.run.length > 0 ? pane.run : null;
        if (runCmd !== null || (ref.host !== null && Object.keys(filteredEnv).length > 0)) {
          let shellName = null;
          try {
            const listRes = await transport.call(ref.host, "list-windows", { session: sessionName });
            shellName = typeof listRes?.shell === "string" ? listRes.shell : null;
          } catch {}
          await typePaneStartup(ref.host, sessionName, newWindowId, runCmd, filteredEnv, shellName, hostOs).catch(
            (err) => {
              throw wrapTransportError(err, "tuios split pane startup failed");
            },
          );
        }
      }

      if (pane.zoom) {
        await transport
          .call(ref.host, "zoom-window", { session: sessionName, window: newWindowId, zoom: true })
          .catch(() => {});
      }

      const wsNum =
        typeof swRes?.workspace === "number" && Number.isInteger(swRes.workspace) && swRes.workspace >= 1 && swRes.workspace <= 9
          ? swRes.workspace
          : ref.workspace;

      return encodeRef({
        v: 1,
        kind: "pane",
        host: ref.host,
        session: sessionName,
        windowId: newWindowId,
        workspace: wsNum,
      });
    },

    async send(session, text, opts) {
      const ref = decodeRef(session);
      if (!ref.windowId) {
        throw new LaneError("notFound", "cannot send to a reference without a windowId");
      }
      if (typeof text !== "string") {
        throw new LaneError("error", "send requires string text");
      }

      const sessionName = resolveSessionName(ref.host, ref.session);
      const paste = Boolean(opts?.paste);
      const submit = Boolean(opts?.submit);

      try {
        if (paste) {
          await transport.call(ref.host, "send-text", {
            session: sessionName,
            window: ref.windowId,
            text,
            paste: true,
            submit,
            allow_blocked: true,
          });
        } else {
          if (text.length > 0) {
            await transport.call(ref.host, "send-text", {
              session: sessionName,
              window: ref.windowId,
              text,
              paste: false,
              submit: false,
              allow_blocked: true,
            });
          }
          if (submit) {
            await transport.call(ref.host, "send-keys", {
              session: sessionName,
              window: ref.windowId,
              keys: "Enter",
              allow_blocked: true,
            });
          }
        }
      } catch (err) {
        if (isNotFoundRpcError(err)) {
          throw new LaneError("notFound", `send target "${ref.windowId}" not found`);
        }
        throw wrapTransportError(err, "tuios send failed");
      }
    },

    async keys(session, keyList) {
      const ref = decodeRef(session);
      if (!Array.isArray(keyList)) {
        throw new LaneError("error", "keys requires an array of key names");
      }
      if (keyList.length === 0) return;
      if (!ref.windowId) {
        throw new LaneError("notFound", "cannot send keys to a reference without a windowId");
      }

      const translated = keyList.map((k) => translateKey(k));
      const sessionName = resolveSessionName(ref.host, ref.session);

      try {
        await transport.call(ref.host, "send-keys", {
          session: sessionName,
          window: ref.windowId,
          keys: translated.join(" "),
          allow_blocked: true,
        });
      } catch (err) {
        if (isNotFoundRpcError(err)) {
          throw new LaneError("notFound", `keys target "${ref.windowId}" not found`);
        }
        throw wrapTransportError(err, "tuios send-keys failed");
      }
    },

    async capture(session, opts = {}) {
      const ref = decodeRef(session);
      if (!ref.windowId) {
        throw new LaneError("notFound", "cannot capture a reference without a windowId");
      }
      if (typeof opts?.lines === "number" && opts.lines === 0) {
        return "";
      }

      const sessionName = resolveSessionName(ref.host, ref.session);
      /** @type {Record<string, unknown>} */
      const params = {
        session: sessionName,
        window: ref.windowId,
        source: "recent",
        trim: false,
      };
      if (typeof opts?.lines === "number" && Number.isFinite(opts.lines) && opts.lines > 0) {
        params.lines = Math.floor(opts.lines);
      }

      try {
        const res = await transport.call(ref.host, "capture-pane", params);
        return typeof res?.content === "string" ? res.content : "";
      } catch (err) {
        if (isNotFoundRpcError(err)) {
          throw new LaneError("notFound", `capture target "${ref.windowId}" not found`);
        }
        throw wrapTransportError(err, "tuios capture-pane failed");
      }
    },

    async status(session) {
      return readStatus(decodeRef(session));
    },

    async watch(session, onChange, signal) {
      const ref = decodeRef(session);
      if (signal?.aborted) return;
      if (!ref.windowId) {
        onChange(null);
        return;
      }

      const resolvedSession = resolveSessionName(ref.host, ref.session);
      const watchAc = new AbortController();
      const onOuterAbort = () => watchAc.abort();
      signal?.addEventListener("abort", onOuterAbort, { once: true });

      let sub;
      try {
        sub = await transport.subscribe(
          ref.host,
          {
            session: resolvedSession,
            types: [
              "agent-state",
              "window-closed",
              "window-exit",
              "session-closed",
              "command-finished",
              "prompt",
              "gap",
            ],
          },
          { signal: watchAc.signal },
        );
      } catch (err) {
        signal?.removeEventListener("abort", onOuterAbort);
        if (signal?.aborted) return;
        if (isNotFoundRpcError(err)) {
          onChange(null);
          return;
        }
        throw wrapTransportError(err, "tuios subscribe failed");
      }

      if (signal?.aborted) {
        signal.removeEventListener("abort", onOuterAbort);
        sub.close();
        return;
      }

      await new Promise((resolve, reject) => {
        let finished = false;
        /** @type {string | null} */
        let lastEmittedKey = null;
        let refreshing = false;
        let pendingRefresh = false;
        let pendingEmitUnknown = false;
        let streamGen = 0;
        let lastKnownSession = resolvedSession;
        /** @type {Set<string>} */
        const retiredSessions = new Set();
        /** @type {ReturnType<typeof setInterval> | null} */
        let livenessTimer = null;

        /**
         * @param {AgentObservation} obs
         * @returns {string}
         */
        const observationKey = (obs) =>
          JSON.stringify([obs.state, obs.changedAt, obs.activeAt, obs.title ?? "", obs.app ?? ""]);

        /**
         * @param {boolean} emitNull
         * @param {Error | null} [err]
         */
        const finish = (emitNull, err = null) => {
          if (finished) return;
          finished = true;
          if (livenessTimer !== null) {
            clearInterval(livenessTimer);
            livenessTimer = null;
          }
          signal?.removeEventListener("abort", onAbort);
          signal?.removeEventListener("abort", onOuterAbort);
          watchAc.abort();
          try {
            sub.close();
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

        const drainRefresh = async () => {
          if (refreshing || finished || watchAc.signal.aborted) return;
          refreshing = true;
          try {
            while (pendingRefresh && !finished && !watchAc.signal.aborted) {
              const emitUnknown = pendingEmitUnknown;
              const genBefore = streamGen;
              pendingRefresh = false;
              pendingEmitUnknown = false;

              let obs;
              try {
                obs = await readStatus(ref, { signal: watchAc.signal });
              } catch (err) {
                if (!finished && !watchAc.signal.aborted) {
                  finish(false, wrapTransportError(err, "tuios watch status refresh failed"));
                }
                return;
              }
              if (finished || watchAc.signal.aborted) return;
              if (streamGen !== genBefore) {
                pendingRefresh = true;
                if (emitUnknown) pendingEmitUnknown = true;
                continue;
              }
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
            }
          } finally {
            refreshing = false;
            if (pendingRefresh && !finished && !watchAc.signal.aborted) {
              void drainRefresh();
            }
          }
        };

        /**
         * @param {boolean} emitUnknown
         */
        const scheduleRefresh = (emitUnknown) => {
          if (finished || watchAc.signal.aborted) return;
          pendingRefresh = true;
          if (emitUnknown) pendingEmitUnknown = true;
          void drainRefresh();
        };

        sub.onEvent((ev) => {
          if (finished || watchAc.signal.aborted) return;
          if (typeof ev?.time === "number" && ev.time > 0) {
            recordRemoteClockSample(ref.host, Math.floor(ev.time / 1e6));
          }
          const currentSession = resolveSessionName(ref.host, ref.session);
          if (currentSession !== lastKnownSession) {
            retiredSessions.add(lastKnownSession);
            lastKnownSession = currentSession;
          }
          const evSess = typeof ev?.session === "string" && ev.session.length > 0 ? ev.session : null;
          const evType = typeof ev?.type === "string" ? ev.type : "";
          const evWin =
            (typeof ev?.window === "string" && ev.window.length > 0 && ev.window) ||
            (typeof ev?.window_id === "string" && ev.window_id.length > 0 && ev.window_id) ||
            null;

          if (
            evWin === ref.windowId &&
            evSess &&
            evSess !== currentSession &&
            !retiredSessions.has(evSess) &&
            resolveSessionName(ref.host, evSess) !== currentSession
          ) {
            retiredSessions.add(currentSession);
            recordSessionAlias(ref.host, currentSession, evSess);
            recordSessionAlias(ref.host, ref.session, evSess);
            lastKnownSession = evSess;
          }

          if (evType === "session-closed") {
            const latestSession = resolveSessionName(ref.host, ref.session);
            if (!evSess || evSess === latestSession) {
              writeStateRecord(trackerKey(ref.host, ref.windowId), { state: null, at: null });
              finish(true);
            } else {
              scheduleRefresh(true);
            }
            return;
          }

          if (!evWin && evSess && evSess !== resolveSessionName(ref.host, ref.session)) {
            return;
          }

          if (evType === "window-closed" && (!evWin || evWin === ref.windowId)) {
            writeStateRecord(trackerKey(ref.host, ref.windowId), { state: null, at: null });
            finish(true);
            return;
          }
          if (evType === "gap") {
            scheduleRefresh(true);
            return;
          }
          if (evType === "agent-state" && (!evWin || evWin === ref.windowId)) {
            const evRawState =
              typeof ev?.state === "string"
                ? ev.state
                : typeof ev?.new_state === "string"
                  ? ev.new_state
                  : null;
            if (evRawState !== null) {
              const tKey = trackerKey(ref.host, ref.windowId);
              streamGen += 1;
              const rawNs =
                typeof ev?.agent_state_at === "number" && ev.agent_state_at > 0
                  ? ev.agent_state_at
                  : typeof ev?.time === "number" && ev.time > 0
                    ? ev.time
                    : 0;
              const evUs = rawNs > 0 ? Math.floor(rawNs / 1e3) : 0;
              if (evRawState === "none") {
                writeStateRecord(tKey, { state: null, at: evUs > 0 ? evUs : null });
              } else if (evUs > 0) {
                writeStateRecord(tKey, { state: mapTuiosState(evRawState), at: evUs });
              }
            }
            scheduleRefresh(true);
            return;
          }
          if (
            (evType === "window-exit" || evType === "command-finished" || evType === "prompt") &&
            (!evWin || evWin === ref.windowId)
          ) {
            scheduleRefresh(true);
          }
        });

        sub.onClose((closeErr) => {
          if (finished || watchAc.signal.aborted) return;
          void (async () => {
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
                    `tuios subscribe stream closed unexpectedly${closeErr ? `: ${closeErr.message}` : ""}`,
                  ),
                );
              }
            } catch (err) {
              if (!finished && !watchAc.signal.aborted) {
                finish(false, wrapTransportError(err, "tuios subscribe stream disconnected"));
              }
            }
          })();
        });

        if (typeof timings.watchLivenessPollMs === "number" && timings.watchLivenessPollMs > 0) {
          livenessTimer = setInterval(() => {
            if (!finished && !watchAc.signal.aborted && !refreshing && !pendingRefresh) {
              scheduleRefresh(false);
            }
          }, timings.watchLivenessPollMs);
          livenessTimer.unref?.();
        }

        scheduleRefresh(false);
      });
    },

    async alive(session) {
      const ref = decodeRef(session);
      const sessionName = resolveSessionName(ref.host, ref.session);

      try {
        if (ref.windowId) {
          await transport.call(ref.host, "get-window", { session: sessionName, window: ref.windowId });
          return true;
        }
        await transport.call(ref.host, "list-windows", { session: sessionName });
        return true;
      } catch (err) {
        if (isConnectionTransportError(err)) {
          throw wrapTransportError(err, "tuios alive failed");
        }
        if (isNotFoundRpcError(err)) return false;
        throw wrapTransportError(err, "tuios alive failed");
      }
    },

    reportsState(kind) {
      return typeof kind === "string" && REPORTED_AGENT_KINDS.has(kind);
    },

    async rename(session, name) {
      const ref = decodeRef(session);
      if (typeof name !== "string" || name.length === 0) {
        throw new LaneError("error", "rename requires a non-empty name");
      }
      const sessionName = resolveSessionName(ref.host, ref.session);

      try {
        if (ref.kind === "session") {
          await transport.call(ref.host, "rename-session", { session: sessionName, name });
          recordSessionAlias(ref.host, sessionName, name);
          recordSessionAlias(ref.host, ref.session, name);
          const oldRoleKey = sessionRoleKey(ref.host, sessionName);
          const newRoleKey = sessionRoleKey(ref.host, name);
          if (sessionModeSessions.delete(oldRoleKey)) {
            sessionModeSessions.add(newRoleKey);
            windowContainerSessions.delete(newRoleKey);
          } else if (windowContainerSessions.delete(oldRoleKey)) {
            windowContainerSessions.add(newRoleKey);
            sessionModeSessions.delete(newRoleKey);
          } else {
            sessionModeSessions.delete(newRoleKey);
            windowContainerSessions.delete(newRoleKey);
          }
          return;
        }

        if (ref.windowId) {
          await transport.call(ref.host, "set-window", { session: sessionName, window: ref.windowId, name });
        }
        if (ref.kind === "window" && ref.workspace !== null) {
          await transport.call(ref.host, "set-workspace-name", {
            session: sessionName,
            workspace: ref.workspace,
            name,
          });
        }
      } catch (err) {
        if (isNotFoundRpcError(err)) {
          throw new LaneError("notFound", `rename target "${ref.windowId ?? sessionName}" not found`);
        }
        throw wrapTransportError(err, "tuios rename failed");
      }
    },

    async focus(session) {
      const ref = decodeRef(session);
      const sessionName = resolveSessionName(ref.host, ref.session);

      try {
        if (ref.windowId) {
          await transport.call(ref.host, "focus-window", { session: sessionName, window: ref.windowId });
        } else if (ref.kind === "session") {
          await transport.call(ref.host, "list-windows", { session: sessionName });
        } else {
          throw new LaneError("notFound", "cannot focus a reference without a windowId");
        }
      } catch (err) {
        if (isNotFoundRpcError(err)) {
          throw new LaneError("notFound", `focus target "${ref.windowId ?? sessionName}" not found`);
        }
        throw wrapTransportError(err, "tuios focus failed");
      }

      try {
        await transport.call(ref.host, "switch-session", { name: sessionName });
      } catch (err) {
        const code = /** @type {any} */ (err)?.rpcCode ?? /** @type {any} */ (err)?.code;
        if (code !== "needs_client") {
          throw wrapTransportError(err, "tuios switch-session failed");
        }
      }
    },

    async close(session) {
      const ref = decodeRef(session);
      const sessionName = resolveSessionName(ref.host, ref.session);

      if (ref.windowId) writeStateRecord(trackerKey(ref.host, ref.windowId), { state: null, at: null });
      if (Array.isArray(ref.paneIds)) {
        for (const pid of ref.paneIds) writeStateRecord(trackerKey(ref.host, pid), { state: null, at: null });
      }

      if (ref.kind === "session") {
        try {
          await transport.call(ref.host, "kill-session", { session: sessionName });
        } catch (err) {
          if (!isNotFoundRpcError(err)) {
            throw wrapTransportError(err, "tuios kill-session failed");
          }
        }
        clearSessionAliases(ref.host, ref.session, { includeIncoming: true });
        clearSessionAliases(ref.host, sessionName, { includeIncoming: true });
        sessionModeSessions.delete(sessionRoleKey(ref.host, ref.session));
        sessionModeSessions.delete(sessionRoleKey(ref.host, sessionName));
        windowContainerSessions.delete(sessionRoleKey(ref.host, ref.session));
        windowContainerSessions.delete(sessionRoleKey(ref.host, sessionName));
        return;
      }

      if (ref.kind === "window") {
        const targets = [
          ...new Set(
            Array.isArray(ref.paneIds) && ref.paneIds.length > 0
              ? ref.paneIds
              : ref.windowId
                ? [ref.windowId]
                : [],
          ),
        ];
        for (const wid of targets) {
          try {
            await transport.call(ref.host, "close-window", { session: sessionName, window: wid });
          } catch (err) {
            if (isNotFoundRpcError(err)) continue;
            throw wrapTransportError(err, "tuios close-window failed");
          }
        }
        if (ref.workspace !== null) {
          try {
            const wsRes = await transport.call(ref.host, "list-workspaces", { session: sessionName });
            const wsEntry = extractWorkspaces(wsRes).find((w) => w?.workspace === ref.workspace);
            if (!wsEntry || (wsEntry.window_count ?? 0) === 0) {
              await transport.call(ref.host, "set-workspace-name", {
                session: sessionName,
                workspace: ref.workspace,
                name: "",
              });
            }
          } catch {}
        }
        return;
      }

      if (ref.windowId) {
        try {
          await transport.call(ref.host, "close-window", { session: sessionName, window: ref.windowId });
        } catch (err) {
          if (isNotFoundRpcError(err)) return;
          throw wrapTransportError(err, "tuios close-window failed");
        }
      }
    },

    async isCurrent(session) {
      const ref = decodeRef(session);
      if (ref.host !== null) return false;

      let callerPaneId = typeof env.TUIOS_PANE_ID === "string" ? env.TUIOS_PANE_ID.trim() : "";
      const inTuiosEnv = env.TUIOS_ENV === "1";

      if (!callerPaneId && !inTuiosEnv) return false;

      if (!callerPaneId && inTuiosEnv) {
        const whoRes = await transport.cli(["whoami", "--json"]);
        if (whoRes.code !== 0 || whoRes.spawnError || whoRes.timedOut) return false;
        const parsed = tryParseJson(whoRes.stdout);
        if (!parsed?.in_pane) return false;
        callerPaneId =
          (typeof parsed.window_id === "string" && parsed.window_id) ||
          (typeof parsed.pane?.window_id === "string" && parsed.pane.window_id) ||
          (typeof parsed.pane?.id === "string" && parsed.pane.id) ||
          "";
      }

      if (!callerPaneId) return false;

      const sessionName = resolveSessionName(null, ref.session);

      let listRes;
      try {
        listRes = await transport.call(null, "list-windows", { session: sessionName });
      } catch (err) {
        if (isNotFoundRpcError(err)) return false;
        throw wrapTransportError(err, "tuios isCurrent failed");
      }

      const windows = extractWindows(listRes);
      const callerWin = windows.find((w) => extractWindowId(w) === callerPaneId);
      if (!callerWin) return false;

      if (ref.kind === "session") return true;
      if (ref.kind === "pane") return ref.windowId !== null && callerPaneId === ref.windowId;

      if (Array.isArray(ref.paneIds) && ref.paneIds.length > 0 && ref.paneIds.includes(callerPaneId)) {
        return true;
      }
      if (ref.windowId !== null && callerPaneId === ref.windowId) {
        return true;
      }
      if (ref.workspace !== null && callerWin.workspace === ref.workspace) {
        const windowIds = new Set(
          windows
            .filter((w) => w?.workspace === ref.workspace)
            .map((w) => extractWindowId(w))
            .filter((id) => typeof id === "string"),
        );
        const refIds =
          Array.isArray(ref.paneIds) && ref.paneIds.length > 0
            ? ref.paneIds
            : ref.windowId !== null
              ? [ref.windowId]
              : [];
        if (refIds.length === 0 || refIds.some((id) => windowIds.has(id))) {
          return true;
        }
      }
      return false;
    },

    async find(host, name) {
      if (typeof name !== "string" || name.length === 0) return null;

      const sessions = extractSessions(
        await transport.call(host, "list-sessions", {}).catch((err) => {
          throw wrapTransportError(err, "tuios find list-sessions failed");
        }),
      );

      /** @type {Map<string, { listRes: Record<string, any>, windows: Array<Record<string, any>>, workspaces: Array<Record<string, any>> } | null>} */
      const inspected = new Map();

      /**
       * @param {string} sName
       */
      const getSessionDetails = async (sName) => {
        if (inspected.has(sName)) return inspected.get(sName) ?? null;
        try {
          const [listRes, wsRes] = await Promise.all([
            transport.call(host, "list-windows", { session: sName }),
            transport.call(host, "list-workspaces", { session: sName }).catch(() => ({ workspaces: [] })),
          ]);
          const entry = {
            listRes,
            windows: extractWindows(listRes),
            workspaces: extractWorkspaces(wsRes),
          };
          inspected.set(sName, entry);
          return entry;
        } catch (err) {
          if (isNotFoundRpcError(err)) {
            inspected.set(sName, null);
            return null;
          }
          throw wrapTransportError(err, "tuios find inspect session failed");
        }
      };

      /**
       * @param {string} sName
       * @param {Array<Record<string, any>>} windows
       * @param {Array<Record<string, any>>} workspaces
       * @param {boolean} matchDisplay
       * @returns {string | null}
       */
      const findWindowOrWorkspaceInSession = (sName, windows, workspaces, matchDisplay) => {
        for (const win of windows) {
          const matchesWindowName = matchDisplay
            ? win?.display_name === name
            : win?.custom_name === name || win?.name === name;
          if (!matchesWindowName) continue;
          const wid = extractWindowId(win);
          if (!wid) continue;
          const wsNum =
            typeof win?.workspace === "number" && win.workspace >= 1 && win.workspace <= 9 ? win.workspace : null;
          const wsEntry = wsNum !== null ? workspaces.find((w) => w?.workspace === wsNum) : null;
          const dedicated = Boolean(wsEntry && wsEntry.name === name);
          const paneIds = dedicated
            ? windows
                .filter((w) => w?.workspace === wsNum)
                .map((w) => extractWindowId(w))
                .filter((id) => typeof id === "string")
            : [wid];
          return encodeRef({
            v: 1,
            kind: "window",
            host,
            session: sName,
            windowId: wid,
            workspace: dedicated ? wsNum : null,
            paneIds: paneIds.length > 0 ? /** @type {string[]} */ (paneIds) : [wid],
          });
        }
        if (!matchDisplay) {
          for (const ws of workspaces) {
            if (ws?.name !== name || typeof ws?.workspace !== "number") continue;
            const wsWindows = windows.filter((w) => w?.workspace === ws.workspace);
            if (wsWindows.length === 0) continue;
            const focusedId =
              typeof ws.focused_window_id === "string" && ws.focused_window_id.length > 0
                ? ws.focused_window_id
                : null;
            const primary =
              (focusedId ? wsWindows.find((w) => extractWindowId(w) === focusedId) : null) ?? wsWindows[0];
            const wid = extractWindowId(primary);
            if (!wid) continue;
            const paneIds = wsWindows.map((w) => extractWindowId(w)).filter((id) => typeof id === "string");
            return encodeRef({
              v: 1,
              kind: "window",
              host,
              session: sName,
              windowId: wid,
              workspace: ws.workspace,
              paneIds: /** @type {string[]} */ (paneIds),
            });
          }
        }
        return null;
      };

      const rawEnvSess = host === null && typeof env.TUIOS_SESSION === "string" ? env.TUIOS_SESSION.trim() : "";
      const envSess = rawEnvSess.length > 0 ? resolveSessionName(null, rawEnvSess) : "";
      const resolvedDef = defaultSession ? resolveSessionName(host, defaultSession) : "";

      for (const s of sessions) {
        if (typeof s.name === "string" && s.name === name && !FALLBACK_WINDOW_SESSIONS.has(s.name)) {
          const roleKey = sessionRoleKey(host, s.name);
          const isWindowContainer =
            !sessionModeSessions.has(roleKey) &&
            (windowContainerSessions.has(roleKey) ||
              (envSess.length > 0 && s.name === envSess) ||
              (resolvedDef.length > 0 && s.name === resolvedDef));

          let windowId = null;
          let workspace = null;
          try {
            const details = await getSessionDetails(s.name);
            if (details) {
              if (isWindowContainer) {
                const winRef = findWindowOrWorkspaceInSession(s.name, details.windows, details.workspaces, false);
                if (winRef) return winRef;
              }
              const focusedId =
                typeof details.listRes?.focused_window_id === "string" && details.listRes.focused_window_id.length > 0
                  ? details.listRes.focused_window_id
                  : null;
              const picked =
                (focusedId ? details.windows.find((w) => extractWindowId(w) === focusedId) : null) ??
                details.windows[0] ??
                null;
              windowId = extractWindowId(picked);
              workspace =
                typeof picked?.workspace === "number" && picked.workspace >= 1 && picked.workspace <= 9
                  ? picked.workspace
                  : null;
            }
          } catch {}
          return encodeRef({
            v: 1,
            kind: "session",
            host,
            session: s.name,
            windowId,
            workspace,
          });
        }
      }

      const orderedSessions = orderSessionsForHost(host, sessions);

      for (const matchDisplay of [false, true]) {
        for (const s of orderedSessions) {
          if (typeof s.name !== "string" || s.name.length === 0) continue;
          const details = await getSessionDetails(s.name);
          if (!details) continue;
          const winRef = findWindowOrWorkspaceInSession(s.name, details.windows, details.workspaces, matchDisplay);
          if (winRef) return winRef;
        }
      }

      return null;
    },

    async adopt(host, nativeId) {
      if (typeof nativeId !== "string" || nativeId.length === 0) return null;

      const sessions = extractSessions(
        await transport.call(host, "list-sessions", {}).catch((err) => {
          throw wrapTransportError(err, "tuios adopt list-sessions failed");
        }),
      );

      for (const s of sessions) {
        if (s.name === nativeId || s.id === nativeId || s.session_id === nativeId) {
          let windowId = null;
          let workspace = null;
          try {
            const listRes = await transport.call(host, "list-windows", { session: s.name });
            const windows = extractWindows(listRes);
            const focusedId =
              typeof listRes?.focused_window_id === "string" && listRes.focused_window_id.length > 0
                ? listRes.focused_window_id
                : null;
            const picked =
              (focusedId ? windows.find((w) => extractWindowId(w) === focusedId) : null) ?? windows[0] ?? null;
            windowId = extractWindowId(picked);
            workspace =
              typeof picked?.workspace === "number" && picked.workspace >= 1 && picked.workspace <= 9
                ? picked.workspace
                : null;
          } catch {}
          return encodeRef({
            v: 1,
            kind: "session",
            host,
            session: s.name,
            windowId,
            workspace,
          });
        }
      }

      const orderedSessions = orderSessionsForHost(host, sessions);

      for (const s of orderedSessions) {
        if (typeof s.name !== "string" || s.name.length === 0) continue;
        let listRes;
        try {
          listRes = await transport.call(host, "list-windows", { session: s.name });
        } catch (err) {
          if (isNotFoundRpcError(err)) continue;
          throw wrapTransportError(err, "tuios adopt list-windows failed");
        }
        const matched = extractWindows(listRes).find((w) => extractWindowId(w) === nativeId);
        if (matched) {
          const wsNum =
            typeof matched.workspace === "number" && matched.workspace >= 1 && matched.workspace <= 9
              ? matched.workspace
              : null;
          return encodeRef({
            v: 1,
            kind: "pane",
            host,
            session: s.name,
            windowId: nativeId,
            workspace: wsNum,
          });
        }
      }

      return null;
    },
  };

  return driver;
}
