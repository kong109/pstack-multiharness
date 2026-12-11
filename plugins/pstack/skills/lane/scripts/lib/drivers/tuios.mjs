import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, mkdtemp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { basename, dirname, join, posix, win32 } from "node:path";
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
 *   session: string,
 *   windowId: string | null,
 *   workspace: number | null,
 *   paneIds?: string[],
 * }} TuiosRef
 */

/** @typedef {{ shell: string, text: string, windows: boolean, envOnly: boolean, preferPrompt: boolean }} PaneStartup */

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
 *   cli: (args: string[], opts?: { timeoutMs?: number, signal?: AbortSignal, stripXdgConfigHome?: boolean }) => Promise<CliResult>,
 * }} TuiosTransport
 */

const REF_PREFIX = "tuios:1:";
const RESERVED_NAME_PREFIX = "__lane_";
const FALLBACK_WINDOW_SESSION = "__lane_window_host__";
const MAX_WINDOW_SESSION_ATTEMPTS = 3;
const VALID_REF_KINDS = new Set(["session", "window", "pane"]);
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const POSIX_EXEC_SH_SCRIPT = 'if (PATH=/dev/null exec -- /bin/sh -c :) 2>/dev/null; then exec -- "$@"; else exec "$@"; fi';
const POSIX_REMOTE_FALLBACK_PATH =
  'PATH="${PATH:+$PATH:}${HOME:+$HOME/.local/bin:$HOME/.local/share/mise/shims:$HOME/.bun/bin:}/opt/homebrew/bin:/usr/local/bin"; export PATH; ';
// Multi-pane layouts keep argv programs idle until their siblings are ready.
// Resolve the executable in the gate's own cwd and PATH, including empty PATH entries.
const POSIX_ARGV_STARTUP = `
(
  path=$1
  case "$path" in
    */*) ;;
    *) dirs=$PATH:
       while [ -n "$dirs" ]; do
         dir=\${dirs%%:*}; dirs=\${dirs#*:}
         path=\${dir:-.}/$1
         [ -f "$path" ] && [ -x "$path" ] && break
       done ;;
  esac
  [ -f "$path" ] && [ -x "$path" ] || exit 127
  if [ -r "$path" ]; then
    if /usr/bin/head -c 2 < "$path" | /usr/bin/grep -q '^#!'; then
      IFS= read -r header < "$path"
      set -f
      set -- \${header#??}
      [ -f "$1" ] && [ -x "$1" ] || exit 126
    elif [ ! -s "$path" ] || LC_ALL=C /usr/bin/grep -Iq '^' < "$path"; then
      # sh would interpret executable text on ENOEXEC. A direct argv spawn rejects it.
      exit 126
    fi
  fi
) || exec /bin/sh -c 'IFS= read -r release; exit 127' "$0-failed"
exec /bin/sh -c '(IFS= read -r release) || exit 1; ${POSIX_EXEC_SH_SCRIPT}' "$0-ready" "$@"
`.trim();
// The pane PID survives exec. Query its gate tag on the target. Only the exit
// status crosses the transport, even when the program's arguments are private.
const POSIX_ARGV_STATE = `
image=$(/bin/ps -ww -p "$1" -o stat= -o args=) || exit 1
case "$image" in
  *"$2-failed"*) exit 3 ;;
  *"$2-ready"*) [ "$3" = ready ] && exit 0; exit 2 ;;
  *"$2"*) exit 2 ;;
esac
[ "$3" = exec ] || exit 1
set -f; set -- $image
[ "$#" -gt 0 ] && [ "\${1#Z}" = "$1" ]
`.trim();
const WINDOWS_ARGV_STARTUP = `
const [marker, env, program, ...args] = process.argv.slice(1);
Object.assign(process.env, JSON.parse(env));
const fs = require("node:fs");
const path = require("node:path");
const dirs = path.dirname(program) === "." ? [process.cwd(), ...(process.env.PATH || "").split(path.delimiter)] : [""];
const extensions = process.platform === "win32" ? ["", ".com", ".exe"] : [""];
if (!dirs.some(dir => extensions.some(ext => fs.statSync(path.resolve(dir, program + ext), { throwIfNoEntry: false })?.isFile()))) {
  console.error("failed to start " + program);
  process.exit(1);
}
process.stdout.write(marker + "\\n");
if (!fs.readSync(0, Buffer.alloc(4096), 0, 4096, null)) process.exit(1);
const child = require("node:child_process").spawn(program, args, { stdio: "inherit" });
child.on("error", err => { console.error(err.message); process.exit(1); });
child.on("spawn", () => process.stdout.write(marker + "exec\\n"));
child.on("exit", code => process.exit(code ?? 1));
`.trim();
const WINDOWS_EXEC_MAX_INLINE_LEN = 6000;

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
  readyTimeoutMs: 30_000,
  readyPollMs: 50,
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
 * Check whether a name uses the reserved internal container prefix (`__lane_`).
 *
 * @param {unknown} name
 * @returns {boolean}
 */
export function isReservedContainerName(name) {
  return typeof name === "string" && name.startsWith(RESERVED_NAME_PREFIX);
}

/**
 * @param {Record<string, any> | null | undefined} win
 * @param {Record<string, any> | null | undefined} detect
 * @returns {boolean}
 */
function isPaneAtShell(win, detect) {
  const proc = isPlainObject(detect?.process) ? detect.process : null;
  if (proc) {
    const fgName = normalizeExeName(
      (typeof proc.comm === "string" && proc.comm) ||
        (typeof proc.argv0 === "string" && proc.argv0) ||
        (typeof proc.exe === "string" && proc.exe) ||
        (Array.isArray(proc.argv) && typeof proc.argv[0] === "string" && proc.argv[0]) ||
        "",
    );
    return Boolean(fgName && (SHELL_NAMES.has(fgName) || LOGIN_WRAPPERS.has(fgName)));
  }
  return (
    win?.at_prompt === true ||
    (typeof detect?.verdict === "string" && /at its shell prompt/i.test(detect.verdict))
  );
}

/**
 * Build a single `AgentObservation` (or `null` at a shell prompt) from one
 * `get-agent-state` / `get-window` / `explain-agent-detect` reply tuple.
 *
 * Pure function of one reply: `changedAt` and `activeAt` both come from
 * `agent_state_at`, and `changedAt <= activeAt <= now` holds on every non-null
 * observation.
 *
 * @param {{
 *   stateRes?: Record<string, any> | null,
 *   win?: Record<string, any> | null,
 *   detect?: Record<string, any> | null,
 *   hostNowMs: number,
 * }} input
 * @returns {AgentObservation | null}
 */
export function buildObservation({ stateRes, win, detect, hostNowMs }) {
  if (isPaneAtShell(win, detect)) return null;

  const proc = isPlainObject(detect?.process) ? detect.process : null;
  const title =
    (typeof win?.title === "string" && win.title.length > 0 && win.title) ||
    (typeof win?.display_name === "string" && win.display_name.length > 0 && win.display_name) ||
    (typeof win?.custom_name === "string" && win.custom_name.length > 0 && win.custom_name) ||
    undefined;

  const app =
    (typeof proc?.comm === "string" && proc.comm.length > 0 && proc.comm) ||
    (typeof proc?.argv0 === "string" && proc.argv0.length > 0 && exeBasename(proc.argv0)) ||
    (typeof proc?.exe === "string" && proc.exe.length > 0 && exeBasename(proc.exe)) ||
    undefined;

  const rawState = typeof stateRes?.state === "string" ? stateRes.state : "none";
  const stateAtNs =
    typeof stateRes?.agent_state_at === "number" && Number.isFinite(stateRes.agent_state_at)
      ? stateRes.agent_state_at
      : 0;
  const evidenceAgeMs =
    typeof stateRes?.evidence_age_ms === "number" && Number.isFinite(stateRes.evidence_age_ms)
      ? Math.max(0, stateRes.evidence_age_ms)
      : null;

  const derivedNowMs =
    stateAtNs > 0 && evidenceAgeMs !== null
      ? Math.floor(stateAtNs / 1e6) + evidenceAgeMs
      : Number.isFinite(hostNowMs)
        ? hostNowMs
        : Date.now();

  if (rawState === "none" || !(stateAtNs > 0)) {
    return {
      state: "unknown",
      changedAt: null,
      activeAt: null,
      now: truncateToWholeSecond(derivedNowMs) ?? new Date(Math.floor(Date.now() / 1000) * 1000).toISOString(),
      ...(title ? { title } : {}),
      ...(app ? { app } : {}),
    };
  }

  const state = mapTuiosState(rawState);
  const stateAtMs = Math.floor(stateAtNs / 1e6);
  const flooredNowMs = Math.max(derivedNowMs, stateAtMs);
  const ts = truncateToWholeSecond(stateAtMs);
  return {
    state,
    changedAt: ts,
    activeAt: ts,
    now: truncateToWholeSecond(flooredNowMs) ?? ts ?? new Date(Math.floor(Date.now() / 1000) * 1000).toISOString(),
    ...(title ? { title } : {}),
    ...(app ? { app } : {}),
  };
}

/**
 * Pure two-pass lookup over a single daemon listing (narrowest match first):
 * Pass 1 matches an exact window (`custom_name` or `name`, never `display_name`
 * or `title`) or workspace name (`ws.name`); Pass 2 matches an exact session
 * name excluding reserved `__lane_*` containers.
 *
 * @param {string | null} host
 * @param {string} name
 * @param {Array<{
 *   session: string,
 *   windows: Array<Record<string, any>>,
 *   workspaces: Array<Record<string, any>>,
 *   focusedWindowId?: string | null,
 * }>} listing
 * @returns {string | null}
 */
export function findInListing(host, name, listing) {
  if (typeof name !== "string" || name.length === 0 || !Array.isArray(listing)) return null;

  for (const entry of listing) {
    const sName = entry?.session;
    if (typeof sName !== "string" || sName.length === 0) continue;
    const windows = Array.isArray(entry.windows) ? entry.windows : [];
    const workspaces = Array.isArray(entry.workspaces) ? entry.workspaces : [];

    for (const win of windows) {
      if (win?.custom_name !== name && win?.name !== name) continue;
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

  for (const entry of listing) {
    const sName = entry?.session;
    if (typeof sName !== "string" || sName !== name || isReservedContainerName(sName)) continue;
    const windows = Array.isArray(entry.windows) ? entry.windows : [];
    const focusedId =
      typeof entry.focusedWindowId === "string" && entry.focusedWindowId.length > 0
        ? entry.focusedWindowId
        : null;
    const picked =
      (focusedId ? windows.find((w) => extractWindowId(w) === focusedId) : null) ?? windows[0] ?? null;
    const windowId = extractWindowId(picked);
    const workspace =
      typeof picked?.workspace === "number" && picked.workspace >= 1 && picked.workspace <= 9
        ? picked.workspace
        : null;
    const paneIds = windows.map((w) => extractWindowId(w)).filter((id) => typeof id === "string");
    return encodeRef({
      v: 1,
      kind: "session",
      host,
      session: sName,
      windowId,
      workspace,
      ...(paneIds.length > 0 ? { paneIds: /** @type {string[]} */ (paneIds) } : {}),
    });
  }

  return null;
}

/**
 * @param {TuiosRef} ref
 * @returns {string[]}
 */
function refPaneIds(ref) {
  if (Array.isArray(ref.paneIds) && ref.paneIds.length > 0) {
    return ref.paneIds;
  }
  return ref.windowId ? [ref.windowId] : [];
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
function buildPowerShellExecScript(argv, envEntries) {
  const lines = [];
  for (const [k, v] of envEntries) {
    lines.push(`$env:${k} = ${quotePowerShellSingle(v)}`);
  }
  const [cmd, ...args] = argv;
  const callParts = [`& ${quotePowerShellSingle(cmd)}`, ...args.map(quotePowerShellNativeArg)];
  lines.push(callParts.join(" "));
  lines.push("exit $LASTEXITCODE");
  return lines.join("\n");
}

/**
 * @param {string[]} argv
 * @param {Array<[string, string]>} envEntries
 * @returns {string}
 */
function encodePowerShellExec(argv, envEntries) {
  return Buffer.from(buildPowerShellExecScript(argv, envEntries), "utf16le").toString("base64");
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
function isSessionExistsRpcError(err) {
  if (!err || typeof err !== "object") return false;
  const anyErr = /** @type {any} */ (err);
  const code = anyErr.rpcCode ?? anyErr.code;
  if (code === "session_exists") return true;
  if (anyErr.isConnectionError) return false;
  const msg = `${anyErr.rpcMessage ?? ""}\n${anyErr.message ?? ""}`;
  return /already exists/i.test(msg);
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
function isSessionNotFoundRpcError(err) {
  if (!err || typeof err !== "object") return false;
  const anyErr = /** @type {any} */ (err);
  const code = anyErr.rpcCode ?? anyErr.code;
  if (code === "session_not_found") return true;
  if (anyErr.isConnectionError) return false;
  const msg = `${anyErr.rpcMessage ?? ""}\n${anyErr.message ?? ""}`;
  return /session.*not found/i.test(msg);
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
   * @param {{ timeoutMs?: number, signal?: AbortSignal, stripXdgConfigHome?: boolean }} [opts]
   * @returns {Promise<CliResult>}
   */
  async function cli(args, opts = {}) {
    const timeoutMs = opts.timeoutMs ?? commandTimeoutMs;
    const signal = opts.signal;
    if (signal?.aborted) {
      return { code: 1, stdout: "", stderr: "aborted", timedOut: false, spawnError: "aborted" };
    }

    let childEnv = env;
    if (opts.stripXdgConfigHome && env && Object.hasOwn(env, "XDG_CONFIG_HOME")) {
      childEnv = { ...env };
      delete childEnv.XDG_CONFIG_HOME;
    }

    return new Promise((resolve) => {
      const child = spawn(tuiosBin, args, {
        stdio: ["ignore", "pipe", "pipe"],
        env: childEnv,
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
 * @param {string | null | undefined} shellName
 * @returns {string}
 */
function buildShellEnvExport(envMap, shellName) {
  const entries = Object.entries(envMap);
  if (entries.length === 0) return "";
  for (const [k, v] of entries) {
    if (!ENV_KEY_RE.test(k) || k.includes("\0") || v.includes("\0")) {
      throw new LaneError("error", `invalid environment variable: ${k}`);
    }
  }
  const normShell = normalizeExeName(shellName);
  if (WINDOWS_SHELLS.has(normShell)) {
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

// The controller may rename an unclaimed ticket for another delivery. Only
// the terminal line holding its current name can claim it. Older queued lines
// therefore finish before the user's command can read from the terminal.
const POSIX_PROMPT_GATE = `payload=\${0%.ticket*}
/bin/mv "$0" "$payload.ready" 2>/dev/null || exit 1
while [ ! -f "\${payload%/*}/release" ]; do
  [ -f "$payload" ] || exit 1
  /bin/sleep 0.05
done
`;

/**
 * @param {PaneStartup} startup
 * @param {string} path
 * @param {string} release
 */
function promptDelivery({ shell, text, envOnly, windows }, path, release) {
  if (WINDOWS_SHELLS.has(shell)) {
    const file = quotePowerShellSingle(path);
    const wait = `while (![IO.File]::Exists(${quotePowerShellSingle(release)})) { if (![IO.File]::Exists(${file})) { return }; Start-Sleep -Milliseconds 50 }`;
    if (shell === "cmd") {
      const gate = `try { [IO.File]::Move(${file} + '.ticket' + $env:_lane_attempt,${file} + '.ready') } catch [IO.IOException] { exit 1 }\n${wait.replace("return", "exit 1")}`;
      const encoded = Buffer.from(gate, "utf16le").toString("base64");
      return {
        ticket: "",
        line: (/** @type {string} */ attempt) => `if exist "${path}.ticket${attempt}" call "${path}" "${attempt}"`,
        script: `@setlocal\r\n@set "_lane_attempt=%~1"\r\n@powershell -NoProfile -NonInteractive -EncodedCommand ${encoded} || exit /b\r\n@endlocal\r\n@(\r\n@type nul > "${path}.taken"\r\n${text}\r\n)\r\n`,
      };
    }
    return {
      ticket: "",
      line: (/** @type {string} */ attempt) => {
        const ticket = quotePowerShellSingle(path + ".ticket" + attempt);
        return `if ($(try { [IO.File]::Move(${ticket},${file} + '.ready'); $true } catch [IO.IOException] { $false })) { . ([scriptblock]::Create([IO.File]::ReadAllText(${file}))) }`;
      },
      script: `${wait}\n[IO.File]::WriteAllText(${file} + '.taken','')\n${text}`,
    };
  }
  const shellPath = windows ? path.replaceAll("\\", "/") : path;
  const file = quotePosixSingle(shellPath);
  const ticketPath = (/** @type {string} */ attempt) => quotePosixSingle(shellPath + ".ticket" + attempt);
  const wait = (/** @type {string} */ attempt) => `/bin/sh ${ticketPath(attempt)}`;
  const taken = `: > ${file}.taken`;
  if (!shell || POSIX_SHELLS.has(shell) || LOGIN_WRAPPERS.has(shell)) {
    const evaluate = ["zsh", "bash"].includes(shell) ? "builtin eval" : "eval";
    return {
      ticket: POSIX_PROMPT_GATE + 'exec /bin/cat "$payload"\n',
      line: (/** @type {string} */ attempt) => ` ${evaluate} "$(${wait(attempt)} 2>/dev/null)"`,
      script: `${taken}\n${text}\n`,
    };
  }
  if (!envOnly) {
    // Lane supplies POSIX run text even when the user's prompt is fish or csh.
    return {
      ticket: POSIX_PROMPT_GATE + 'exec /bin/sh "$payload"\n',
      line: (/** @type {string} */ attempt) => `/bin/sh -c 'if [ -f "$1" ]; then exec /bin/sh "$1"; fi' sh ${ticketPath(attempt)}`,
      script: `${taken}\n${text}\n`,
    };
  }
  // An environment-only open needs to modify the interactive shell itself.
  if (shell === "fish") return {
    ticket: POSIX_PROMPT_GATE,
    line: (/** @type {string} */ attempt) => `test -f ${file}.ticket${attempt}; and ${wait(attempt)}; and source ${file}`,
    script: `${text}\necho > ${file}.taken\n`,
  };
  if (shell === "csh" || shell === "tcsh") return {
    ticket: POSIX_PROMPT_GATE,
    line: (/** @type {string} */ attempt) => `if ( -f ${file}.ticket${attempt} && { ${wait(attempt)} } ) source ${file}`,
    script: `${text}\necho > ${file}.taken\n`,
  };
  if (shell === "nu" || shell === "nushell") return {
    ticket: POSIX_PROMPT_GATE,
    line: (/** @type {string} */ attempt) => `${wait(attempt)}; if $env.LAST_EXIT_CODE == 0 { source-env ${file} }`,
    script: `${text}\n'' | save -f '${path}.taken'\n`,
  };
  return {
    ticket: POSIX_PROMPT_GATE,
    line: (/** @type {string} */ attempt) => `[ -f ${file}.ticket${attempt} ] && ${wait(attempt)} && . ${file}`,
    script: `${text}\n${taken}\n`,
  };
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

  /** @type {Map<string, number>} */
  const remoteClockOffsetCache = new Map();

  /**
   * @param {string | null} host
   * @returns {string}
   */
  const hostKey = (host) => (host === null ? "__local__" : host);

  /**
   * @param {string | null} host
   * @param {number} hostNowMs
   */
  function recordRemoteClockSample(host, hostNowMs) {
    if (host === null || !Number.isFinite(hostNowMs)) return;
    remoteClockOffsetCache.set(hostKey(host), hostNowMs - now().getTime());
  }

  /**
   * @param {TuiosRef} ref
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<{ session: string, windows: Array<Record<string, any>> } | null>}
   */
  async function findSessionForRef(ref, opts = {}) {
    const ids = refPaneIds(ref);
    const idSet = new Set(ids);
    const callOpts = { timeoutMs: timings.commandTimeoutMs, signal: opts.signal };

    try {
      const hintRes = await transport.call(ref.host, "list-windows", { session: ref.session }, callOpts);
      const hintWindows = extractWindows(hintRes);
      if (
        idSet.size === 0 ||
        hintWindows.some((w) => {
          const wid = extractWindowId(w);
          return wid !== null && idSet.has(wid);
        })
      ) {
        return { session: ref.session, windows: hintWindows };
      }
    } catch (err) {
      if (isConnectionTransportError(err)) throw err;
      if (!isNotFoundRpcError(err)) throw err;
    }

    if (idSet.size === 0) return null;

    const sessionsRes = await transport.call(ref.host, "list-sessions", {}, callOpts);
    const sessions = extractSessions(sessionsRes);
    for (const s of sessions) {
      if (typeof s.name !== "string" || s.name.length === 0 || s.name === ref.session) continue;
      try {
        const listRes = await transport.call(ref.host, "list-windows", { session: s.name }, callOpts);
        const windows = extractWindows(listRes);
        if (
          windows.some((w) => {
            const wid = extractWindowId(w);
            return wid !== null && idSet.has(wid);
          })
        ) {
          return { session: s.name, windows };
        }
      } catch (err) {
        if (isConnectionTransportError(err)) throw err;
        if (isNotFoundRpcError(err)) continue;
        throw err;
      }
    }
    return null;
  }

  /**
   * @template T
   * @param {TuiosRef} ref
   * @param {(sessionName: string) => Promise<T>} fn
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<{ sessionName: string, result: T }>}
   */
  async function withResolvedWindowSession(ref, fn, opts = {}) {
    try {
      const result = await fn(ref.session);
      return { sessionName: ref.session, result };
    } catch (err) {
      if (!isNotFoundRpcError(err)) throw err;
      const live = await findSessionForRef(ref, opts);
      if (!live || live.session === ref.session) throw err;
      const result = await fn(live.session);
      return { sessionName: live.session, result };
    }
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
   * Run `tuios cp --json --conflict replace`, retrying once without `XDG_CONFIG_HOME`
   * when an isolated XDG config directory hides the running daemon's host table.
   *
   * @param {string | null} host
   * @param {string} localPath
   * @param {string} dst
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [opts]
   * @returns {Promise<CliResult>}
   */
  async function runTuiosCp(host, localPath, dst, opts = {}) {
    const args = ["cp", "--json", "--conflict", "replace", localPath, dst];
    let first;
    try {
      first = await transport.cli(args, opts);
    } catch (err) {
      throw wrapTransportError(err, "tuios cp failed");
    }
    if (
      host !== null &&
      first.code !== 0 &&
      !first.spawnError &&
      !first.timedOut &&
      typeof env?.XDG_CONFIG_HOME === "string" &&
      env.XDG_CONFIG_HOME.length > 0 &&
      /names the host "[^"]+", and no host has that name/i.test(`${first.stderr ?? ""}\n${first.stdout ?? ""}`)
    ) {
      try {
        return await transport.cli(args, { ...opts, stripXdgConfigHome: true });
      } catch (err) {
        throw wrapTransportError(err, "tuios cp failed");
      }
    }
    return first;
  }

  /**
   * Best-effort removal of a staged remote Windows exec script when the main exec
   * call threw or timed out before PowerShell could delete it.
   *
   * @param {string} host
   * @param {string} targetScriptExpr
   * @returns {Promise<void>}
   */
  async function cleanupRemoteStagedWindowsScript(host, targetScriptExpr) {
    const rmScript = `Remove-Item -LiteralPath ${targetScriptExpr} -Force -ErrorAction SilentlyContinue`;
    const rmEncoded = Buffer.from(rmScript, "utf16le").toString("base64");
    const rmLine = `powershell -NoProfile -NonInteractive -EncodedCommand ${rmEncoded}`;
    await transport
      .call(host, "exec", { line: rmLine, timeout_ms: 5_000 }, { timeoutMs: 5_000 })
      .catch(() => {});
  }

  /**
   * @param {string | null} host
   * @param {string[]} argv
   * @param {{ cwd?: string, env?: Record<string, string>, timeoutMs?: number, signal?: AbortSignal }} [opts]
   * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
   */
  async function execInternal(host, argv, opts = {}) {
    const envEntries = validateArgvAndEnv(argv, opts?.env);
    const hostOs = await resolveHostOs(host, { signal: opts?.signal });
    const hasExplicitPath =
      opts?.env !== undefined &&
      opts?.env !== null &&
      Object.hasOwn(opts.env, "PATH") &&
      opts.env.PATH !== undefined &&
      opts.env.PATH !== null;
    let line = buildExecLine(hostOs, argv, opts?.env);
    if (host !== null && hostOs !== "windows" && !hasExplicitPath) {
      line = `${POSIX_REMOTE_FALLBACK_PATH}${line}`;
    }

    /** @type {string | null} */
    let localScriptDir = null;
    /** @type {string | null} */
    let stagedRemoteExpr = null;
    try {
      if (hostOs === "windows" && line.length > WINDOWS_EXEC_MAX_INLINE_LEN) {
        const scriptContent = buildPowerShellExecScript(argv, envEntries);
        /** @type {string} */
        let targetScriptExpr;
        try {
          localScriptDir = await mkdtemp(join(tmpdir(), "lane-tuios-exec-"));
          const scriptName = `lane-exec-${randomBytes(8).toString("hex")}.ps1`;
          const localScriptPath = join(localScriptDir, scriptName);
          await writeFile(localScriptPath, `\uFEFF${scriptContent}`, "utf8");

          if (host === null) {
            targetScriptExpr = toPowerShellPathExpr(localScriptPath);
          } else {
            const stageRes = await runTuiosCp(host, localScriptPath, `${host}:`, { signal: opts?.signal });
            if (stageRes.code !== 0 || stageRes.spawnError || stageRes.timedOut) {
              const detail = stageRes.stderr.trim() || stageRes.stdout.trim() || stageRes.spawnError || "unknown error";
              throw new LaneError("error", `tuios exec staging failed (${stageRes.code}): ${detail}`);
            }
            const stageEvents = parseJsonLines(stageRes.stdout);
            const doneEv = stageEvents.find((e) => e.event === "done");
            const stagedPath = normalizeStagedDst(doneEv?.dst, scriptName, host);
            targetScriptExpr = toPowerShellPathExpr(stagedPath);
            stagedRemoteExpr = targetScriptExpr;
          }
        } catch (err) {
          throw wrapTransportError(err, "tuios exec staging failed");
        }

        const wrapperLines = [
          `$p = ${targetScriptExpr}`,
          "try { $code = [System.IO.File]::ReadAllText($p, [System.Text.Encoding]::UTF8) } finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }",
          "& ([scriptblock]::Create($code))",
        ];
        const wrapperEncoded = Buffer.from(wrapperLines.join("\n"), "utf16le").toString("base64");
        line = `powershell -NoProfile -NonInteractive -EncodedCommand ${wrapperEncoded}`;
      }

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
        if (host !== null && stagedRemoteExpr !== null) {
          await cleanupRemoteStagedWindowsScript(host, stagedRemoteExpr);
        }
        throw wrapTransportError(err, "tuios exec failed");
      }

      if (res?.timed_out === true) {
        if (host !== null && stagedRemoteExpr !== null) {
          await cleanupRemoteStagedWindowsScript(host, stagedRemoteExpr);
        }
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
    } finally {
      if (localScriptDir !== null) {
        await rm(localScriptDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  /**
   * @param {string | null} host
   * @param {boolean} windows
   */
  async function createPromptStage(host, windows) {
    const local = await mkdtemp(join(host === null && process.platform !== "win32" && !windows ? "/tmp" : tmpdir(), "lane-tuios-"));
    let directory = local;
    const targetJoin = windows ? win32.join : posix.join;
    const powershell = (/** @type {string} */ script) =>
      execInternal(host, ["powershell", "-NoProfile", "-NonInteractive", "-Command", script]);
    const check = (/** @type {{ code: number, stderr: string }} */ res) => {
      if (res.code !== 0) throw new LaneError("error", `tuios startup staging failed: ${res.stderr.trim()}`);
    };
    const remove = async () => {
      try {
        if (host !== null && directory !== local) {
          check(windows
            ? await powershell(`Remove-Item -LiteralPath ${quotePowerShellSingle(directory)} -Force -Recurse -ErrorAction Stop`)
            : await execInternal(host, ["rm", "-rf", directory]));
        }
      } finally {
        await rm(local, { recursive: true, force: true });
      }
    };
    try {
      if (host !== null) {
        const name = `lane-tuios-${randomBytes(12).toString("hex")}`;
        if (windows) {
          const created = await powershell(`$ErrorActionPreference='Stop'; (New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) '${name}')).FullName`);
          check(created);
          const target = created.stdout.trim();
          if (!win32.isAbsolute(target) || win32.basename(target) !== name) {
            throw new LaneError("error", "tuios could not resolve the remote startup directory");
          }
          directory = target;
        } else {
          const target = `/tmp/${name}`;
          check(await execInternal(host, ["mkdir", "-m", "700", target]));
          directory = target;
        }
      }
      const pathFor = (/** @type {string} */ name) => targetJoin(directory, name);
      const put = async (/** @type {string} */ name, /** @type {string} */ content) => {
        const localPath = join(local, name);
        await writeFile(localPath, content, { mode: 0o600 });
        if (host !== null) await driver.put(host, localPath, pathFor(name));
      };
      return {
        pathFor, put, remove,
        async exists(/** @type {string} */ path) {
          if (host === null) {
            try { await access(path); return true; } catch (err) {
              if (/** @type {NodeJS.ErrnoException} */ (err).code === "ENOENT") return false;
              throw err;
            }
          }
          const res = windows
            ? await powershell(`if (!(Test-Path -LiteralPath ${quotePowerShellSingle(path)})) { exit 1 }`)
            : await execInternal(host, ["test", "-e", path]);
          if (res.code !== 1) check(res);
          return res.code === 0;
        },
        async renew(/** @type {string} */ ticket, /** @type {string} */ next) {
          if (host === null) {
            try { await rename(ticket, next); return true; } catch (err) {
              if (/** @type {NodeJS.ErrnoException} */ (err).code === "ENOENT") return false;
              throw err;
            }
          }
          const res = windows
            ? await powershell(`try { [IO.File]::Move(${quotePowerShellSingle(ticket)},${quotePowerShellSingle(next)}) } catch [IO.FileNotFoundException] { exit 1 }`)
            : await execInternal(host, ["mv", ticket, next]);
          if (res.code === 1) return false;
          check(res);
          return true;
        },
        async release() {
          const path = pathFor("release");
          if (host === null) await writeFile(path, "", { mode: 0o600 });
          else check(windows ? await powershell(`[IO.File]::WriteAllText(${quotePowerShellSingle(path)},'')`)
            : await execInternal(host, ["touch", path]));
        },
      };
    } catch (err) {
      await remove();
      throw err;
    }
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
   * @param {Array<{ windowId: string, startup: PaneStartup }>} tasks
   * @param {() => Promise<void>} [beforeRun]
   */
  async function startPanes(host, session, tasks, beforeRun = async () => {}) {
    if (!tasks.length) return beforeRun();
    const stage = await createPromptStage(host, tasks[0].startup.windows);
    const controller = new AbortController();
    const { signal } = controller;
    /** @template T @param {Promise<T>[]} work */
    async function together(work) {
      try {
        return await Promise.all(work);
      } catch (err) {
        controller.abort();
        await Promise.allSettled(work);
        throw err;
      }
    }
    try {
      const panes = await together(tasks.map(async ({ windowId, startup }) => {
        const ext = startup.shell === "cmd" ? ".cmd" : WINDOWS_SHELLS.has(startup.shell) ? ".ps1" : "";
        const name = `run-${randomBytes(8).toString("hex")}${ext}`;
        const path = stage.pathFor(name);
        const { script, ticket, line } = promptDelivery(startup, path, stage.pathFor("release"));
        await stage.put(name, script);
        await stage.put(name + ".ticket", ticket);
        return { path, line, windowId, startup };
      }));
      let deadline = Date.now() + timings.readyTimeoutMs;
      const poll = () => delay(Math.min(timings.readyPollMs, Math.max(0, deadline - Date.now())), undefined, { signal });
      const timeout = (/** @type {string} */ id, /** @type {string} */ phase) =>
        new LaneError("error", `tuios window ${id} did not acknowledge ${phase} within ${timings.readyTimeoutMs}ms`);

      await together(panes.map(async ({ path, line, windowId, startup }) => {
        const target = { session, window: windowId };
        // A first prompt can arrive while the line editor is still starting.
        // If marks are unavailable, probe with a simple command before sending
        // shell syntax that a partial read could leave at a continuation prompt.
        if (startup.preferPrompt) {
          let nextProbe = Date.now() + 1500;
          let probed = false;
          const probe = path + ".prompt";
          while (true) {
            const win = await transport.call(host, "get-window", target, { signal });
            if (win.at_prompt || (probed && await stage.exists(probe))) break;
            if (Date.now() >= deadline) throw timeout(windowId, "the shell prompt");
            if (Date.now() >= nextProbe) {
              const shellPath = startup.windows ? probe.replaceAll("\\", "/") : probe;
              const argument = /^[/A-Za-z0-9_.-]+$/.test(shellPath) ? shellPath : quotePosixSingle(shellPath);
              await transport.call(host, "send-text", { ...target, text: `/usr/bin/touch ${argument}`, paste: false, submit: false }, { signal });
              await transport.call(host, "send-keys", { ...target, keys: "Enter" }, { signal });
              nextProbe = Date.now() + 1500;
              probed = true;
            }
            await poll();
          }
        }
        let attempt = "";
        let retries = 0;
        let retryAt = 0;
        let interval = 250;
        do {
          signal.throwIfAborted();
          if (await stage.exists(path + ".ready")) return;
          if (Date.now() >= retryAt) {
            if (retryAt !== 0) {
              const next = `-${++retries}`;
              if (!await stage.renew(path + ".ticket" + attempt, path + ".ticket" + next)) {
                if (await stage.exists(path + ".ready")) return;
                throw new LaneError("error", `tuios window ${windowId} lost its startup ticket`);
              }
              attempt = next;
            }
            const submit = startup.shell === "zsh";
            await transport.call(host, "send-text", { ...target, text: line(attempt), paste: false, submit }, { signal });
            if (!submit) await transport.call(host, "send-keys", { ...target, keys: "Enter" }, { signal });
            retryAt = Date.now() + interval;
            interval = Math.min(5000, interval * 2);
          }
          await poll();
        } while (Date.now() < deadline);
        throw timeout(windowId, "the shell prompt");
      }));
      await beforeRun();
      await stage.release();
      deadline = Date.now() + timings.readyTimeoutMs;
      await together(panes.map(async ({ path, windowId }) => {
        do {
          if (await stage.exists(path + ".taken")) return;
          await poll();
        } while (Date.now() < deadline);
        throw timeout(windowId, "the start command");
      }));
    } finally {
      await stage.remove();
    }
  }

  /**
   * @param {string | null} host
   * @param {string} session
   * @param {string} hostOs
   * @param {Array<{ windowId: string, program: string, marker?: string }>} panes
   */
  async function prepareArgv(host, session, hostOs, panes) {
    let deadline = Date.now() + timings.readyTimeoutMs;
    const remaining = () => Math.max(1, deadline - Date.now());
    const gates = [];
    for (const { windowId, program, marker } of panes) {
      if (!marker) continue;
      const target = { session, window: windowId };
      const fail = (/** @type {unknown} */ err) =>
        wrapTransportError(err, `tuios window ${windowId} failed to start ${program}`);
      const { pid } = await transport.call(host, "get-window", target).catch((err) => { throw fail(err); });
      const waitFor = async (/** @type {"ready" | "exec"} */ phase) => {
        if (hostOs === "windows") {
          const value = phase === "ready" ? marker : marker + "exec";
          await transport.call(host, "wait-for", {
            ...target, condition: "window-output", pattern: [...value].join("\n?"), timeout: remaining(),
          }, { timeoutMs: remaining() });
          return;
        }
        if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("missing pane PID");
        const argv = ["/bin/sh", "-c", POSIX_ARGV_STATE, "_", String(pid), marker, phase];
        while (true) {
          const { code } = await execInternal(host, argv, { timeoutMs: remaining() });
          if (code === 0) return;
          if (code === 3) throw new Error("program or interpreter is missing, not executable, or has an invalid format");
          if (code !== 2) throw new Error("program exited before its pane opened");
          if (Date.now() >= deadline) throw new Error(`timed out waiting for ${phase}`);
          await delay(Math.min(timings.readyPollMs, remaining()));
        }
      };
      await waitFor("ready").catch((err) => { throw fail(err); });
      gates.push({ target, waitFor, fail });
    }
    return async () => {
      deadline = Date.now() + timings.readyTimeoutMs;
      for (const { target, waitFor, fail } of gates) {
        await transport.call(host, "send-keys", { ...target, keys: "Enter" }).catch((err) => { throw fail(err); });
        await waitFor("exec").catch((err) => { throw fail(err); });
      }
    };
  }

  /**
   * @param {string | null} host
   * @param {string} session
   * @param {Pane} pane
   * @param {{ cwd: string, env?: Record<string, string>, hostOs: "macos" | "linux" | "windows", deferArgv?: boolean }} ctx
   * @returns {Promise<{ verbFields: Record<string, unknown>, startup: PaneStartup | null, argvMarker?: string }>}
   */
  async function buildPaneVerbFields(host, session, pane, { cwd, env: baseEnv, hostOs, deferArgv = false }) {
    const filteredEnv = mergeAndFilterEnv(baseEnv, pane.env);
    const hasEnv = Object.keys(filteredEnv).length > 0;
    /** @type {Record<string, unknown>} */
    const verbFields = { cwd };

    if (Array.isArray(pane.argv) && pane.argv.length > 0) {
      const envEntries = validateArgvAndEnv(pane.argv, filteredEnv);
      verbFields.close_on_exit = true;
      if (host === null && hasEnv) verbFields.env = filteredEnv;
      if (deferArgv) {
        const marker = `lane${randomBytes(12).toString("hex")}`;
        if (hostOs === "windows") {
          const env = host === null ? {} : Object.fromEntries(envEntries);
          verbFields.command = ["node", "-e", WINDOWS_ARGV_STARTUP, "--", marker, JSON.stringify(env), ...pane.argv];
        } else {
          const gate = ["/bin/sh", "-c", POSIX_ARGV_STARTUP, marker, ...pane.argv];
          verbFields.command = host !== null && hasEnv
            ? ["env", ...envEntries.map(([k, v]) => `${k}=${v}`), ...gate]
            : gate;
        }
        return { verbFields, startup: null, argvMarker: marker };
      }
      let command = [...pane.argv];
      if (host !== null && hasEnv) {
        if (hostOs === "windows") {
          command = [
            "powershell",
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            encodePowerShellExec(pane.argv, envEntries),
          ];
        } else if (pane.argv[0].includes("=") || pane.argv[0].startsWith("-")) {
          command = [
            "env",
            ...envEntries.map(([k, v]) => `${k}=${v}`),
            "/bin/sh",
            "-c",
            POSIX_EXEC_SH_SCRIPT,
            "_",
            ...pane.argv,
          ];
        } else {
          command = ["env", ...envEntries.map(([k, v]) => `${k}=${v}`), ...pane.argv];
        }
      }
      verbFields.command = command;
    } else {
      if (host === null && hasEnv) verbFields.env = filteredEnv;
      const remoteEnv = host !== null && hasEnv;
      if (pane.run || remoteEnv) {
        const listing = await transport.call(host, "list-windows", { session });
        const shell = typeof listing.shell === "string" ? listing.shell : null;
        const name = normalizeExeName(shell);
        const windows = hostOs === "windows";
        const envOnly = !pane.run;
        let text = pane.run || "";
        if (remoteEnv && name === "cmd") {
          // Remote new-window rejects env. Pass it through the same literal
          // argv launcher as a remote program so cmd receives arbitrary values.
          const command = [shell || "cmd"];
          const entries = validateArgvAndEnv(command, filteredEnv);
          verbFields.command = ["powershell", "-NoProfile", "-EncodedCommand", encodePowerShellExec(command, entries)];
          if (envOnly) return { verbFields, startup: null };
        } else if (remoteEnv) {
          const assignments = buildShellEnvExport(filteredEnv, envOnly || WINDOWS_SHELLS.has(name) ? shell : "sh");
          text = text ? `${assignments}\n${text}` : assignments;
        }
        verbFields.shell_integration = "auto";
        const preferPrompt = name === "zsh" || (name === "bash" && hostOs === "linux") || !name || !SHELL_NAMES.has(name);
        return { verbFields, startup: { shell: name, text, windows, envOnly, preferPrompt } };
      }
    }
    return { verbFields, startup: null };
  }

  /**
   * @param {string | null} host
   * @param {string} sessionName
   * @param {string} windowId
   * @param {{ timeoutMs: number, signal?: AbortSignal }} callOpts
   */
  async function fetchStatusTuple(host, sessionName, windowId, callOpts) {
    const [stateSettled, winSettled, detectSettled] = await Promise.allSettled([
      transport.call(host, "get-agent-state", { session: sessionName, window: windowId }, callOpts),
      transport.call(host, "get-window", { session: sessionName, window: windowId }, callOpts),
      transport.call(host, "explain-agent-detect", { session: sessionName, window: windowId }, callOpts),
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
      return null;
    }

    if (stateSettled.status === "rejected") {
      throw wrapTransportError(stateSettled.reason, "tuios get-agent-state failed");
    }
    if (winSettled.status === "rejected") {
      throw wrapTransportError(winSettled.reason, "tuios get-window failed");
    }

    return {
      stateRes: stateSettled.value,
      win: winSettled.value,
      detect: detectSettled.status === "fulfilled" ? detectSettled.value : null,
    };
  }

  /**
   * @param {TuiosRef} ref
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<AgentObservation | null>}
   */
  async function readStatus(ref, opts = {}) {
    if (!ref.windowId) return null;
    const callOpts = { timeoutMs: timings.commandTimeoutMs, signal: opts.signal };

    let tuple = await fetchStatusTuple(ref.host, ref.session, ref.windowId, callOpts);
    if (tuple === null) {
      let live;
      try {
        live = await findSessionForRef(ref, { signal: opts.signal });
      } catch (err) {
        if (isNotFoundRpcError(err)) return null;
        throw wrapTransportError(err, "tuios status failed");
      }
      if (!live || live.session === ref.session) return null;
      tuple = await fetchStatusTuple(ref.host, live.session, ref.windowId, callOpts);
      if (tuple === null) return null;
    }

    const { stateRes, win, detect } = tuple;
    const rawState = typeof stateRes?.state === "string" ? stateRes.state : "none";
    const stateAtNs =
      typeof stateRes?.agent_state_at === "number" && Number.isFinite(stateRes.agent_state_at)
        ? stateRes.agent_state_at
        : 0;
    const evidenceAgeMs =
      typeof stateRes?.evidence_age_ms === "number" && Number.isFinite(stateRes.evidence_age_ms)
        ? Math.max(0, stateRes.evidence_age_ms)
        : null;

    if (stateAtNs > 0 && evidenceAgeMs !== null) {
      recordRemoteClockSample(ref.host, Math.floor(stateAtNs / 1e6) + evidenceAgeMs);
    }

    if (isPaneAtShell(win, detect)) {
      return null;
    }

    const isUnknownObs = rawState === "none" || !(stateAtNs > 0);
    let hostNowMs;
    if (stateAtNs > 0 && evidenceAgeMs !== null) {
      hostNowMs = Math.floor(stateAtNs / 1e6) + evidenceAgeMs;
    } else if (!isUnknownObs || ref.host === null) {
      hostNowMs = now().getTime();
    } else if (remoteClockOffsetCache.has(hostKey(ref.host))) {
      hostNowMs = now().getTime() + /** @type {number} */ (remoteClockOffsetCache.get(hostKey(ref.host)));
    } else {
      const probed = await probeRemoteClockMs(ref.host, opts.signal);
      hostNowMs = probed ?? now().getTime();
    }

    return buildObservation({ stateRes, win, detect, hostNowMs });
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
      preferred.push(env.TUIOS_SESSION.trim());
    }
    if (defaultSession) {
      preferred.push(defaultSession);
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

  /**
   * @param {string | null} host
   * @param {Array<Record<string, any>>} sessions
   * @param {OpenOpts} opts
   * @param {string | null} requestedParent
   * @returns {Promise<{ kind: "existing", sessionName: string } | { kind: "create", sessionName: string, errorLabel: string }>}
   */
  async function resolveWindowSessionTarget(host, sessions, opts, requestedParent) {
    if (requestedParent !== null) {
      const existing = sessions.find((s) => s.name === requestedParent);
      if (existing?.name) {
        return { kind: "existing", sessionName: existing.name };
      }
      return {
        kind: "create",
        sessionName: requestedParent,
        errorLabel: "tuios new-session (parentSession) failed",
      };
    }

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
        return { kind: "existing", sessionName: existing.name };
      }
      return {
        kind: "create",
        sessionName: groupLabel,
        errorLabel: "tuios new-session (grouped) failed",
      };
    }

    const envSess = host === null && typeof env.TUIOS_SESSION === "string" ? env.TUIOS_SESSION.trim() : "";
    if (envSess && sessions.some((s) => s.name === envSess)) {
      return { kind: "existing", sessionName: envSess };
    }

    if (defaultSession) {
      const matchedDef = sessions.find(
        (s) => s.name === defaultSession || s.id === defaultSession || s.session_id === defaultSession,
      );
      if (matchedDef?.name) {
        return { kind: "existing", sessionName: matchedDef.name };
      }
      const containerName = defaultSession === opts.name ? FALLBACK_WINDOW_SESSION : defaultSession;
      const existingContainer = sessions.find((s) => s.name === containerName);
      if (existingContainer?.name) {
        return { kind: "existing", sessionName: existingContainer.name };
      }
      return {
        kind: "create",
        sessionName: containerName,
        errorLabel: "tuios new-session failed",
      };
    }

    const containerName = FALLBACK_WINDOW_SESSION;
    const existingContainer = sessions.find((s) => s.name === containerName);
    if (existingContainer?.name) {
      return { kind: "existing", sessionName: existingContainer.name };
    }
    return {
      kind: "create",
      sessionName: containerName,
      errorLabel: "tuios new-session failed",
    };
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
      const runCp = (/** @type {string} */ dst) => runTuiosCp(host, localPath, dst);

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
      if (isReservedContainerName(opts.name)) {
        throw new LaneError("error", `open name "${opts.name}" uses reserved prefix "${RESERVED_NAME_PREFIX}"`);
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
      if (opts.parentSession !== undefined && opts.parentSession !== null && typeof opts.parentSession !== "string") {
        throw new LaneError("error", "open parentSession must be a string or null");
      }
      if (typeof opts.parentSession === "string" && opts.parentSession.includes("\0")) {
        throw new LaneError("error", "open parentSession must not contain NUL bytes");
      }
      if (typeof opts.parentSession === "string" && /^[\s\u0085]|[\s\u0085]$/.test(opts.parentSession)) {
        throw new LaneError("error", "open parentSession must not have leading or trailing whitespace");
      }
      const requestedParent =
        typeof opts.parentSession === "string" && opts.parentSession.length > 0 ? opts.parentSession : null;
      if (requestedParent !== null && isReservedContainerName(requestedParent)) {
        throw new LaneError(
          "error",
          `open parentSession "${requestedParent}" uses reserved prefix "${RESERVED_NAME_PREFIX}"`,
        );
      }
      if (opts.mode === "session" && requestedParent !== null) {
        throw new LaneError("error", "open cannot set parentSession in session mode");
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
      let sessionName = "";
      let createdNewSession = false;
      /** @type {string | null} */
      let createdParentId = null;
      /** @type {Record<string, any> | null} */
      let wsListRes = null;
      /** @type {Set<number>} */
      const reservedWorkspaces = new Set();
      /** @type {Set<number>} */
      const namedDedicatedWorkspaces = new Set();
      /** @type {Array<{ wIdx: number, workspace: number, dedicated: boolean, paneToWindowId: Map<number, string> }>} */
      const createdWindows = [];
      /** @type {string[]} */
      const allPaneIds = [];
      /** @type {Array<{ windowId: string, startup: PaneStartup }>} */
      const startupTasks = [];
      const deferArgv = opts.windows.length > 1 || opts.windows[0].panes.slice(1).some(
        (pane) => pane.split === "horizontal" || pane.split === "vertical",
      );
      /** @type {Array<{ windowId: string, program: string, marker?: string }>} */
      const argvPanes = [];

      /**
       * @param {number} wIdx
       * @param {number} workspace
       * @returns {Promise<{ createdId: string, startupTask: { windowId: string, startup: PaneStartup } | null }>}
       */
      const createFirstPaneOfWindow = async (wIdx, workspace) => {
        const pane = opts.windows[wIdx].panes[0];
        const isPrimary = wIdx === primaryPos.wIdx && primaryPos.pIdx === 0;
        const paneName =
          typeof pane.name === "string" && pane.name.length > 0
            ? pane.name
            : opts.mode === "window" && isPrimary
              ? opts.name
              : undefined;
        const { verbFields, startup, argvMarker } = await buildPaneVerbFields(host, sessionName, pane, {
          cwd: opts.cwd,
          env: opts.env,
          hostOs,
          deferArgv,
        });
        /** @type {Record<string, unknown>} */
        const newWinParams = {
          session: sessionName,
          workspace,
          focus: false,
          ...verbFields,
        };
        if (paneName) newWinParams.name = paneName;

        const nwRes = await transport.call(host, "new-window", newWinParams);
        const createdId = extractWindowId(nwRes);
        if (!createdId) {
          throw new LaneError("error", "tuios new-window returned no window_id");
        }
        if (pane.argv?.length) argvPanes.push({ windowId: createdId, program: pane.argv[0], marker: argvMarker });
        return { createdId, startupTask: startup ? { windowId: createdId, startup } : null };
      };

      const rollbackOpen = async () => {
        if (!sessionName) return;
        if (opts.mode === "session" && createdNewSession) {
          await transport.call(host, "kill-session", { session: sessionName }).catch(() => {});
          return;
        }
        if (allPaneIds.length > 0) {
          for (const wid of allPaneIds) {
            await transport.call(host, "close-window", { session: sessionName, window: wid }).catch(() => {});
          }
        }
        if (namedDedicatedWorkspaces.size > 0) {
          try {
            const latestWsRes = await transport.call(host, "list-workspaces", { session: sessionName });
            const wsEntries = extractWorkspaces(latestWsRes);
            for (const wsNum of namedDedicatedWorkspaces) {
              const wsEntry = wsEntries.find((w) => w?.workspace === wsNum);
              if (!wsEntry || (wsEntry.window_count ?? 0) === 0) {
                await transport
                  .call(host, "set-workspace-name", { session: sessionName, workspace: wsNum, name: "" })
                  .catch(() => {});
              }
            }
          } catch {}
        }
        if (createdParentId) {
          const listing = await transport.call(host, "list-sessions", {}).catch(() => null);
          const parent = extractSessions(listing).find((s) => s.name === sessionName);
          if (parent?.id === createdParentId && parent.window_count === 0 && parent.attached === false) {
            await transport.call(host, "kill-session", { session: sessionName }).catch(() => {});
          }
        }
      };

      /** @type {{ workspace: number, dedicated: boolean, createdId: string } | null} */
      let initialWindowFirstPane = null;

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
        createdNewSession = true;
      } else {
        for (let attempt = 0; attempt < MAX_WINDOW_SESSION_ATTEMPTS; attempt += 1) {
          sessionName = "";
          createdNewSession = false;
          createdParentId = null;
          wsListRes = null;
          reservedWorkspaces.clear();
          namedDedicatedWorkspaces.clear();

          const sessions = extractSessions(
            await transport.call(host, "list-sessions", {}).catch((err) => {
              throw wrapTransportError(err, "tuios list-sessions failed");
            }),
          );
          const target = await resolveWindowSessionTarget(host, sessions, opts, requestedParent);
          if (target.kind === "existing") {
            sessionName = target.sessionName;
            createdNewSession = false;
          } else {
            try {
              const created = await transport.call(host, "new-session", {
                name: target.sessionName,
                window: false,
                cwd: opts.cwd,
                width: 120,
                height: 40,
              });
              sessionName =
                typeof created?.session === "string" && created.session.length > 0
                  ? created.session
                  : target.sessionName;
              createdNewSession = true;
              createdParentId = typeof created?.session_id === "string" ? created.session_id : null;
            } catch (err) {
              if (!isSessionExistsRpcError(err)) {
                throw wrapTransportError(err, target.errorLabel);
              }
              const refreshed = extractSessions(
                await transport.call(host, "list-sessions", {}).catch((listErr) => {
                  throw wrapTransportError(listErr, "tuios list-sessions failed");
                }),
              );
              const existing = refreshed.find((s) => s.name === target.sessionName);
              if (existing?.name) {
                sessionName = existing.name;
                createdNewSession = false;
              } else if (attempt + 1 < MAX_WINDOW_SESSION_ATTEMPTS) {
                continue;
              } else {
                throw wrapTransportError(err, target.errorLabel);
              }
            }
          }

          let stepLabel = "tuios list-workspaces failed";
          try {
            try {
              wsListRes = await transport.call(host, "list-workspaces", { session: sessionName });
            } catch (err) {
              if (isSessionNotFoundRpcError(err)) throw err;
              wsListRes = null;
            }

            const picked = wsListRes
              ? pickWorkspace(wsListRes, opts.after, reservedWorkspaces)
              : { workspace: 1, dedicated: true };
            if (picked.dedicated && typeof opts.name === "string" && opts.name.length > 0) {
              stepLabel = "tuios set-workspace-name failed";
              await transport.call(host, "set-workspace-name", {
                session: sessionName,
                workspace: picked.workspace,
                name: opts.name,
              });
              namedDedicatedWorkspaces.add(picked.workspace);
            }

            stepLabel = "tuios new-window failed";
            const { createdId, startupTask } = await createFirstPaneOfWindow(0, picked.workspace);
            allPaneIds.push(createdId);
            if (startupTask) startupTasks.push(startupTask);
            initialWindowFirstPane = {
              workspace: picked.workspace,
              dedicated: picked.dedicated,
              createdId,
            };
            break;
          } catch (err) {
            if (isSessionNotFoundRpcError(err) && attempt + 1 < MAX_WINDOW_SESSION_ATTEMPTS) {
              continue;
            }
            await rollbackOpen();
            throw wrapTransportError(err, stepLabel);
          }
        }
      }

      try {
        for (let wIdx = 0; wIdx < opts.windows.length; wIdx += 1) {
          const win = opts.windows[wIdx];
          let workspace;
          let dedicated = true;
          /** @type {Map<number, string>} */
          const paneToWindowId = new Map();
          let lastCreatedPaneIndex = 0;
          let startPaneIdx = 0;

          if (opts.mode === "window" && wIdx === 0 && initialWindowFirstPane) {
            workspace = initialWindowFirstPane.workspace;
            dedicated = initialWindowFirstPane.dedicated;
            paneToWindowId.set(0, initialWindowFirstPane.createdId);
            startPaneIdx = 1;
          } else if (opts.mode === "session") {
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
              namedDedicatedWorkspaces.add(workspace);
            }
          }

          for (let pIdx = startPaneIdx; pIdx < win.panes.length; pIdx += 1) {
            const pane = win.panes[pIdx];
            if (pIdx > 0 && pane.split !== "horizontal" && pane.split !== "vertical") {
              continue;
            }

            if (pIdx === 0) {
              const { createdId, startupTask } = await createFirstPaneOfWindow(wIdx, workspace).catch((err) => {
                throw wrapTransportError(err, "tuios new-window failed");
              });
              paneToWindowId.set(0, createdId);
              allPaneIds.push(createdId);
              lastCreatedPaneIndex = 0;
              if (startupTask) startupTasks.push(startupTask);
              continue;
            }

            const isPrimary = wIdx === primaryPos.wIdx && pIdx === primaryPos.pIdx;
            const paneName =
              typeof pane.name === "string" && pane.name.length > 0
                ? pane.name
                : opts.mode === "window" && isPrimary
                  ? opts.name
                  : undefined;

            const { verbFields, startup, argvMarker } = await buildPaneVerbFields(host, sessionName, pane, {
              cwd: opts.cwd,
              env: opts.env,
              hostOs,
              deferArgv,
            });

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
            const createdId = extractWindowId(swRes);
            if (!createdId) {
              throw new LaneError("error", "tuios split-window returned no window_id");
            }

            paneToWindowId.set(pIdx, createdId);
            allPaneIds.push(createdId);
            lastCreatedPaneIndex = pIdx;

            if (pane.argv?.length) argvPanes.push({ windowId: createdId, program: pane.argv[0], marker: argvMarker });
            if (startup) startupTasks.push({ windowId: createdId, startup });
          }

          createdWindows.push({ wIdx, workspace, dedicated, paneToWindowId });
        }

        const launchArgv = await prepareArgv(host, sessionName, hostOs, argvPanes);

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
          if (
            opts.mode === "session" ||
            createdNewSession ||
            opts.group ||
            requestedParent !== null ||
            isReservedContainerName(sessionName)
          ) {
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
        await startPanes(host, sessionName, startupTasks, launchArgv).catch((err) => {
          throw wrapTransportError(err, "tuios pane startup failed");
        });
        if (deferArgv) {
          for (const { windowId, program } of argvPanes) {
            await transport.call(host, "get-window", { session: sessionName, window: windowId }).catch((err) => {
              throw wrapTransportError(err, `tuios window ${windowId}: ${program} exited during open`);
            });
          }
        }
      } catch (err) {
        await rollbackOpen();
        throw err;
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
          ...(allPaneIds.length > 0 ? { paneIds: allPaneIds } : {}),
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

      const hostOs = await resolveHostOs(ref.host);
      /** @type {Record<string, unknown>} */
      const baseSplitParams = {
        window: ref.windowId,
        side: pane.split === "vertical" ? "down" : "right",
        focus: Boolean(pane.focus),
      };
      if (typeof pane.percentage === "number" && Number.isFinite(pane.percentage)) {
        baseSplitParams.ratio = Math.max(1, Math.min(99, Math.round(pane.percentage)));
      }
      if (typeof pane.name === "string" && pane.name.length > 0) {
        baseSplitParams.name = pane.name;
      }

      const { sessionName, result: { swRes, startup } } = await withResolvedWindowSession(ref, async (sName) => {
        const { verbFields, startup } = await buildPaneVerbFields(ref.host, sName, pane, { cwd: pane.cwd, hostOs });
        const swRes = await transport.call(ref.host, "split-window", { session: sName, ...baseSplitParams, ...verbFields });
        return { swRes, startup };
      }).catch((err) => {
        if (isNotFoundRpcError(err)) {
          throw new LaneError("notFound", `split target "${ref.windowId}" not found`);
        }
        throw wrapTransportError(err, "tuios split-window failed");
      });

      const newWindowId = extractWindowId(swRes);
      if (!newWindowId) {
        throw new LaneError("error", "tuios split-window returned no window_id");
      }

      if (startup) {
        try {
          await startPanes(ref.host, sessionName, [{ windowId: newWindowId, startup }]);
        } catch (err) {
          await transport.call(ref.host, "close-window", { session: sessionName, window: newWindowId }).catch(() => {});
          throw wrapTransportError(err, "tuios split pane startup failed");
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

      const paste = Boolean(opts?.paste);
      const submit = Boolean(opts?.submit);

      try {
        await withResolvedWindowSession(ref, async (sessionName) => {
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
        });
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

      try {
        await withResolvedWindowSession(ref, (sessionName) =>
          transport.call(ref.host, "send-keys", {
            session: sessionName,
            window: ref.windowId,
            keys: translated.join(" "),
            allow_blocked: true,
          }),
        );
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

      /** @type {Record<string, unknown>} */
      const baseParams = {
        window: ref.windowId,
        source: "recent",
        trim: false,
      };
      if (typeof opts?.lines === "number" && Number.isFinite(opts.lines) && opts.lines > 0) {
        baseParams.lines = Math.floor(opts.lines);
      }

      try {
        const { result: res } = await withResolvedWindowSession(ref, (sessionName) =>
          transport.call(ref.host, "capture-pane", { session: sessionName, ...baseParams }),
        );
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

      let live;
      try {
        live = await findSessionForRef(ref, { signal });
      } catch (err) {
        if (signal?.aborted) return;
        if (isNotFoundRpcError(err)) {
          onChange(null);
          return;
        }
        throw wrapTransportError(err, "tuios watch failed");
      }
      if (signal?.aborted) return;
      if (!live) {
        onChange(null);
        return;
      }

      const watchAc = new AbortController();
      const onOuterAbort = () => watchAc.abort();
      signal?.addEventListener("abort", onOuterAbort, { once: true });

      let sub;
      try {
        sub = await transport.subscribe(
          ref.host,
          {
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
        let streamClosed = false;
        /** @type {Error | null} */
        let streamCloseErr = null;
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
              pendingRefresh = false;
              pendingEmitUnknown = false;

              let obs;
              try {
                obs = await readStatus(ref, { signal: watchAc.signal });
              } catch (err) {
                if (!finished && !watchAc.signal.aborted) {
                  finish(
                    false,
                    wrapTransportError(
                      err,
                      streamClosed ? "tuios subscribe stream disconnected" : "tuios watch status refresh failed",
                    ),
                  );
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
            }
            if (streamClosed && !finished && !watchAc.signal.aborted) {
              finish(
                false,
                new LaneError(
                  "error",
                  `tuios subscribe stream closed unexpectedly${streamCloseErr ? `: ${streamCloseErr.message}` : ""}`,
                ),
              );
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
          const evWin =
            (typeof ev?.window === "string" && ev.window.length > 0 && ev.window) ||
            (typeof ev?.window_id === "string" && ev.window_id.length > 0 && ev.window_id) ||
            null;
          if (evWin !== null && evWin !== ref.windowId) return;
          scheduleRefresh(true);
        });

        sub.onClose((closeErr) => {
          if (finished || watchAc.signal.aborted) return;
          streamClosed = true;
          streamCloseErr = closeErr ?? null;
          scheduleRefresh(false);
        });

        if (typeof timings.watchLivenessPollMs === "number" && timings.watchLivenessPollMs > 0) {
          livenessTimer = setInterval(() => {
            if (!finished && !watchAc.signal.aborted && !refreshing && !pendingRefresh) {
              scheduleRefresh(false);
            }
          }, timings.watchLivenessPollMs);
        }

        scheduleRefresh(false);
      });
    },

    async alive(session) {
      const ref = decodeRef(session);

      try {
        if (ref.kind === "session") {
          const live = await findSessionForRef(ref);
          return live !== null;
        }
        if (ref.windowId) {
          await withResolvedWindowSession(ref, (sessionName) =>
            transport.call(ref.host, "get-window", { session: sessionName, window: ref.windowId }),
          );
          return true;
        }
        const live = await findSessionForRef(ref);
        return live !== null;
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

      try {
        if (ref.kind === "session") {
          const live = await findSessionForRef(ref);
          if (!live) {
            throw new LaneError("notFound", `rename target "${ref.windowId ?? ref.session}" not found`);
          }
          await transport.call(ref.host, "rename-session", { session: live.session, name });
          return;
        }

        if (ref.windowId) {
          const { sessionName } = await withResolvedWindowSession(ref, (sName) =>
            transport.call(ref.host, "set-window", { session: sName, window: ref.windowId, name }),
          );
          if (ref.kind === "window" && ref.workspace !== null) {
            await transport.call(ref.host, "set-workspace-name", {
              session: sessionName,
              workspace: ref.workspace,
              name,
            });
          }
          return;
        }

        if (ref.kind === "window" && ref.workspace !== null) {
          const live = await findSessionForRef(ref);
          if (!live) {
            throw new LaneError("notFound", `rename target "${ref.session}" not found`);
          }
          await transport.call(ref.host, "set-workspace-name", {
            session: live.session,
            workspace: ref.workspace,
            name,
          });
        }
      } catch (err) {
        if (err instanceof LaneError) throw err;
        if (isNotFoundRpcError(err)) {
          throw new LaneError("notFound", `rename target "${ref.windowId ?? ref.session}" not found`);
        }
        throw wrapTransportError(err, "tuios rename failed");
      }
    },

    async focus(session) {
      const ref = decodeRef(session);
      /** @type {string} */
      let resolvedSession;

      try {
        if (ref.kind === "session") {
          const live = await findSessionForRef(ref);
          if (!live) {
            throw new LaneError("notFound", `focus target "${ref.windowId ?? ref.session}" not found`);
          }
          resolvedSession = live.session;
          const liveIds = new Set(
            live.windows.map((w) => extractWindowId(w)).filter((id) => typeof id === "string"),
          );
          const targetWindowId =
            ref.windowId && liveIds.has(ref.windowId)
              ? ref.windowId
              : (refPaneIds(ref).find((id) => liveIds.has(id)) ?? null);
          if (targetWindowId) {
            await transport.call(ref.host, "focus-window", { session: resolvedSession, window: targetWindowId });
          }
        } else if (ref.windowId) {
          const { sessionName } = await withResolvedWindowSession(ref, (sName) =>
            transport.call(ref.host, "focus-window", { session: sName, window: ref.windowId }),
          );
          resolvedSession = sessionName;
        } else {
          throw new LaneError("notFound", "cannot focus a reference without a windowId");
        }
      } catch (err) {
        if (err instanceof LaneError) throw err;
        if (isNotFoundRpcError(err)) {
          throw new LaneError("notFound", `focus target "${ref.windowId ?? ref.session}" not found`);
        }
        throw wrapTransportError(err, "tuios focus failed");
      }

      try {
        await transport.call(ref.host, "switch-session", { name: resolvedSession });
      } catch (err) {
        const code = /** @type {any} */ (err)?.rpcCode ?? /** @type {any} */ (err)?.code;
        if (code !== "needs_client") {
          throw wrapTransportError(err, "tuios switch-session failed");
        }
      }
    },

    async close(session) {
      const ref = decodeRef(session);

      if (ref.kind === "session") {
        let live;
        try {
          live = await findSessionForRef(ref);
        } catch (err) {
          throw wrapTransportError(err, "tuios kill-session failed");
        }
        if (!live) return;
        try {
          await transport.call(ref.host, "kill-session", { session: live.session });
        } catch (err) {
          if (!isNotFoundRpcError(err)) {
            throw wrapTransportError(err, "tuios kill-session failed");
          }
        }
        return;
      }

      if (ref.kind === "window") {
        let live;
        try {
          live = await findSessionForRef(ref);
        } catch (err) {
          throw wrapTransportError(err, "tuios close-window failed");
        }
        if (!live) return;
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
            await transport.call(ref.host, "close-window", { session: live.session, window: wid });
          } catch (err) {
            if (isNotFoundRpcError(err)) continue;
            throw wrapTransportError(err, "tuios close-window failed");
          }
        }
        if (ref.workspace !== null) {
          try {
            const wsRes = await transport.call(ref.host, "list-workspaces", { session: live.session });
            const wsEntry = extractWorkspaces(wsRes).find((w) => w?.workspace === ref.workspace);
            if (!wsEntry || (wsEntry.window_count ?? 0) === 0) {
              await transport.call(ref.host, "set-workspace-name", {
                session: live.session,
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
          await withResolvedWindowSession(ref, (sessionName) =>
            transport.call(ref.host, "close-window", { session: sessionName, window: ref.windowId }),
          );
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

      const refIds = refPaneIds(ref);
      if (refIds.length === 0 || !refIds.includes(callerPaneId)) return false;

      let live;
      try {
        live = await findSessionForRef(ref);
      } catch (err) {
        if (isNotFoundRpcError(err)) return false;
        throw wrapTransportError(err, "tuios isCurrent failed");
      }
      if (!live) return false;

      return live.windows.some((w) => extractWindowId(w) === callerPaneId);
    },

    async find(host, name) {
      if (typeof name !== "string" || name.length === 0) return null;

      const sessions = extractSessions(
        await transport.call(host, "list-sessions", {}).catch((err) => {
          throw wrapTransportError(err, "tuios find list-sessions failed");
        }),
      );

      const orderedSessions = orderSessionsForHost(host, sessions);
      /** @type {Array<{ session: string, windows: Array<Record<string, any>>, workspaces: Array<Record<string, any>>, focusedWindowId: string | null }>} */
      const listing = [];

      for (const s of orderedSessions) {
        if (typeof s.name !== "string" || s.name.length === 0) continue;
        try {
          const [listRes, wsRes] = await Promise.all([
            transport.call(host, "list-windows", { session: s.name }),
            transport.call(host, "list-workspaces", { session: s.name }).catch(() => ({ workspaces: [] })),
          ]);
          const focusedWindowId =
            typeof listRes?.focused_window_id === "string" && listRes.focused_window_id.length > 0
              ? listRes.focused_window_id
              : null;
          listing.push({
            session: s.name,
            windows: extractWindows(listRes),
            workspaces: extractWorkspaces(wsRes),
            focusedWindowId,
          });
        } catch (err) {
          if (isNotFoundRpcError(err)) continue;
          throw wrapTransportError(err, "tuios find inspect session failed");
        }
      }

      return findInListing(host, name, listing);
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
          /** @type {string[]} */
          let paneIds = [];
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
            paneIds = /** @type {string[]} */ (
              windows.map((w) => extractWindowId(w)).filter((id) => typeof id === "string")
            );
          } catch {}
          return encodeRef({
            v: 1,
            kind: "session",
            host,
            session: s.name,
            windowId,
            workspace,
            ...(paneIds.length > 0 ? { paneIds } : {}),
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
