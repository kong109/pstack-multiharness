#!/usr/bin/env bun

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";

import { isMain } from "../plugin.mjs";

export const REPORT_TOOL_NAME = "tools/lane-probe/rex.mjs";

export const OPERATIONS = Object.freeze([
  "available",
  "exec",
  "put",
  "open",
  "send",
  "keys",
  "capture",
  "status",
  "watch",
  "alive",
  "rename",
  "focus",
  "close",
  "isCurrent",
  "split",
  "adopt",
  "find",
  "epoch",
]);

export const OP_STATUSES = Object.freeze(["pass", "fail", "partial", "not_possible"]);

export const FAILURE_KINDS = Object.freeze([
  "timeout",
  "refused",
  "not-found",
  "exit-nonzero",
  "bad-reply",
  "aborted",
  "unknown",
]);

export const DETAIL_CODES = Object.freeze([
  "ok",
  "failed",
  "partial",
  "no-rex-host",
  "host-unreachable",
  "no-js-or-shell-runtime",
  "no-pre-existing-session",
  "pre-existing-session-empty",
  "missing-pre-existing-target",
  "discovery-failed",
  "block-create-failed",
  "cp-failed",
  "epoch-unstable",
  "active-window-unchanged",
  "session-create-failed",
  ...FAILURE_KINDS,
]);

export const VALID_OS = Object.freeze(["macos", "linux", "windows"]);
const VALID_OS_SET = new Set(VALID_OS);

export const NODE_BIN_SOURCES = Object.freeze([
  "direct-node",
  "login-node",
  "interactive-node",
  "login-bun",
  "interactive-bun",
  "controller-execPath",
  "none",
]);

export const ENV_MODES = Object.freeze(["options.env", "posix-env-wrapper"]);

export const WATCH_STATES = Object.freeze(["working", "blocked", "done", "error", "idle", "unknown"]);
const WATCH_STATES_SET = new Set(WATCH_STATES);

export const ADOPT_METHODS = Object.freeze(["target.resolve", "block inspect"]);

export const FIND_METHODS = Object.freeze([
  "target.resolve",
  "ls --json",
  "session inspect --json",
]);

export const GH_AUTH_STORES = Object.freeze(["keyring", "configured", "unknown"]);

export const GH_AUTH_PROTOCOLS = Object.freeze(["https", "ssh", "unknown"]);

export const SERVER_CLOCK_FIELDS = Object.freeze(["now", "server_time"]);

export const CLEANUP_ERROR_KINDS = Object.freeze([
  "in-flight-creates",
  "remote-temp-remove-failed",
  "remote-temp-no-session",
  "kill-failed",
  "sweep-kill-failed",
  "orphan-sweep-failed",
  "local-temp-remove-failed",
  "verify-ls-failed",
  "verify-error",
]);

const NON_SESSION_NOT_FOUND_RE =
  /\b(?:host|transport|endpoint|network|connection|socket|file|dir|directory|path|command|binary|executable|device|address|route|user|exec)\b/i;

const EXPLICIT_SESSION_NOT_FOUND_RE =
  /\bsession(?:\s+[^\s:;,\r\n]+)?\s+not\s+found\b|\bno\s+such\s+session\b|\bunknown\s+session\b/i;

const OS_ROLE_LABELS = Object.freeze({
  linux: "the Linux host",
  macos: "the macOS host",
  windows: "the Windows host",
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
  Up: "up",
  Down: "down",
  Left: "left",
  Right: "right",
  Home: "home",
  End: "end",
  PPage: "pageup",
  NPage: "pagedown",
});

const MODIFIER_PREFIXES = Object.freeze([
  ["C-", "ctrl"],
  ["M-", "alt"],
  ["S-", "shift"],
]);

const STATUS_URGENCY = Object.freeze({
  blocked: 4,
  working: 3,
  error: 2,
  done: 1,
});

const DEFAULT_TIMINGS = Object.freeze({
  commandTimeoutMs: 20_000,
  waitTimeoutSec: 15,
  pollIntervalMs: 120,
  readyTimeoutMs: 4_000,
  repeatStatusDelayMs: 1_150,
  typeStatusDelayMs: 1_100,
  afterTypeSettleMs: 250,
  watchTimeoutMs: 8_000,
  abortSettleTimeoutMs: 2_000,
  cleanupKillRetries: 2,
});

export function normalizePlatform(platform = process.platform) {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  if (platform === "linux") return "linux";
  return String(platform);
}

export function resolveConfigPath({ cliConfig = null, env = process.env, home = homedir() } = {}) {
  if (cliConfig) return resolve(cliConfig);
  const xdg = env?.XDG_CONFIG_HOME;
  if (typeof xdg === "string" && xdg.trim() && isAbsolute(xdg.trim())) {
    return join(xdg.trim(), "lane", "config.yaml");
  }
  return join(home, ".config", "lane", "config.yaml");
}

export function resolveStateDir({ cliStateDir = null, env = process.env, home = homedir() } = {}) {
  if (typeof cliStateDir === "string" && cliStateDir.trim()) {
    return resolve(cliStateDir.trim());
  }
  const xdg = env?.XDG_STATE_HOME;
  if (typeof xdg === "string" && xdg.trim() && isAbsolute(xdg.trim())) {
    return xdg.trim();
  }
  return join(home, ".local", "state");
}

export function classifyFailure({
  code = null,
  timedOut = false,
  aborted = false,
  stdout = "",
  stderr = "",
  err = null,
  badReply = false,
} = {}) {
  if (aborted || err?.name === "AbortError") return "aborted";
  if (timedOut || code === 124) return "timeout";
  const text = [err?.message, stderr, stdout]
    .filter((s) => typeof s === "string" && s.length > 0)
    .join("\n");
  if (/\btimed?\s*out\b|\bETIMEDOUT\b/i.test(text)) return "timeout";
  if (
    /\bconnection refused\b|\bECONNREFUSED\b|\bno such host\b|\bcannot dial\b|\bdial\b[^\r\n]*\bfailed\b|\bunreachable\b/i.test(
      text,
    )
  ) {
    return "refused";
  }
  if (badReply) return "bad-reply";
  if (
    code === 127 ||
    /\bnot[\s_-]?found\b|\bno such\b|\bcommand not found\b|\bnot recognized\b/i.test(text)
  ) {
    return "not-found";
  }
  if (typeof code === "number" && code !== 0) return "exit-nonzero";
  return "unknown";
}

export function createRawLog({ stateDir, issueNumber, runId }) {
  const fileName = `rex-issue-${issueNumber}-${runId}.jsonl`;
  const relativePath = `lane-probe/${fileName}`;
  const dirAbs = join(stateDir, "lane-probe");
  const fileAbs = join(dirAbs, fileName);

  mkdirSync(dirAbs, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      chmodSync(dirAbs, 0o700);
    } catch {}
  }

  const fd = openSync(fileAbs, "a", 0o600);
  closeSync(fd);
  if (process.platform !== "win32") {
    try {
      chmodSync(fileAbs, 0o600);
    } catch {}
  }

  let entryCount = 0;
  let withheldBytes = 0;

  function record(hostRole, scope, field, text) {
    if (typeof text !== "string" || text.length === 0) return 0;
    const bytes = Buffer.byteLength(text, "utf8");
    const line = `${JSON.stringify({
      ts: new Date().toISOString(),
      hostRole,
      scope,
      field,
      text,
    })}\n`;
    appendFileSync(fileAbs, line, { encoding: "utf8", mode: 0o600 });
    entryCount += 1;
    withheldBytes += bytes;
    return bytes;
  }

  function summary() {
    return {
      exists: existsSync(fileAbs),
      relativePath,
      entryCount,
      withheldBytes,
    };
  }

  return { record, summary, relativePath, fileAbs };
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseLaneConfig(yamlText) {
  if (typeof yamlText !== "string") {
    throw new Error("lane config must be a string");
  }
  if (typeof Bun === "undefined" || typeof Bun.YAML?.parse !== "function") {
    throw new Error("Bun.YAML.parse is required; run this tool with bun");
  }
  let parsed;
  try {
    parsed = Bun.YAML.parse(yamlText);
  } catch (err) {
    throw new Error(`failed to parse lane config YAML: ${err.message}`);
  }
  if (parsed === null || parsed === undefined) {
    return { hosts: {}, parity: { repo: null }, github: { author: null, reviewer: null } };
  }
  if (!isPlainObject(parsed)) {
    throw new Error("lane config root must be a YAML mapping");
  }

  const hosts = {};
  if (parsed.hosts !== undefined && parsed.hosts !== null) {
    if (!isPlainObject(parsed.hosts)) {
      throw new Error("lane config 'hosts' must be a mapping");
    }
    for (const [key, entry] of Object.entries(parsed.hosts)) {
      if (!isPlainObject(entry)) {
        throw new Error(`lane config host '${key}' must be a mapping`);
      }
      const os = typeof entry.os === "string" ? entry.os.trim().toLowerCase() : "";
      if (!VALID_OS_SET.has(os)) {
        throw new Error(`lane config host '${key}' has invalid os '${entry.os ?? ""}'`);
      }
      const projects =
        typeof entry.projects === "string" && entry.projects.trim() ? entry.projects.trim() : null;
      const rex = typeof entry.rex === "string" && entry.rex.trim() ? entry.rex.trim() : null;
      hosts[key] = { os, projects, ...(rex !== null ? { rex } : {}) };
    }
  }

  let repo = null;
  if (parsed.parity !== undefined && parsed.parity !== null) {
    if (!isPlainObject(parsed.parity)) {
      throw new Error("lane config 'parity' must be a mapping");
    }
    if (typeof parsed.parity.repo === "string" && parsed.parity.repo.trim()) {
      repo = parsed.parity.repo.trim();
    }
  }

  let author = null;
  let reviewer = null;
  if (isPlainObject(parsed.github)) {
    if (typeof parsed.github.author === "string" && parsed.github.author.trim()) {
      author = parsed.github.author.trim();
    }
    if (typeof parsed.github.reviewer === "string" && parsed.github.reviewer.trim()) {
      reviewer = parsed.github.reviewer.trim();
    }
  }

  return { hosts, parity: { repo }, github: { author, reviewer } };
}

export function loadConfigFromDisk(configPath) {
  if (!existsSync(configPath)) {
    throw new Error(`lane config not found at ${configPath}`);
  }
  let text;
  try {
    text = readFileSync(configPath, "utf8");
  } catch (err) {
    throw new Error(`failed to read lane config at ${configPath}: ${err.message}`);
  }
  return parseLaneConfig(text);
}

export function assignHostRoles(hosts = {}, localOs = normalizePlatform()) {
  const targets = [
    {
      role: "the controller",
      key: "local",
      os: localOs,
      rexHost: null,
      projects: null,
    },
  ];
  const counts = new Map();
  for (const [key, entry] of Object.entries(hosts)) {
    const os = entry.os;
    const baseRole = OS_ROLE_LABELS[os] ?? `the ${os} host`;
    const seen = (counts.get(os) ?? 0) + 1;
    counts.set(os, seen);
    const role = seen === 1 ? baseRole : `${baseRole} #${seen}`;
    targets.push({
      role,
      key,
      os,
      rexHost: entry.rex ?? null,
      projects: entry.projects ?? null,
    });
  }
  return targets;
}

export function rexArgs(rexHost, args = []) {
  return rexHost ? ["-S", rexHost, ...args] : [...args];
}

export function translateKey(tmuxKey) {
  if (typeof tmuxKey !== "string" || tmuxKey.length === 0) {
    throw new Error("tmux key must be a non-empty string");
  }
  if (Object.hasOwn(NAMED_KEYS, tmuxKey)) {
    return NAMED_KEYS[tmuxKey];
  }

  const modifiers = [];
  let rest = tmuxKey;
  let matched = true;
  while (matched) {
    matched = false;
    if (Object.hasOwn(NAMED_KEYS, rest)) {
      const mapped = NAMED_KEYS[rest];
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
    ? NAMED_KEYS[rest]
    : modifiers.length > 0 && /^[A-Za-z]$/.test(rest)
      ? rest.toLowerCase()
      : rest;

  return modifiers.length > 0 ? `${modifiers.join("+")}+${base}` : base;
}

function matchesForegroundName(ownerName, foreground) {
  if (typeof ownerName !== "string" || !ownerName) return false;
  const candidates = new Set();
  for (const field of [foreground.name, foreground.argv0, foreground.command]) {
    if (typeof field === "string" && field) {
      candidates.add(field);
      candidates.add(basename(field));
    }
  }
  if (Array.isArray(foreground.argv) && typeof foreground.argv[0] === "string" && foreground.argv[0]) {
    candidates.add(foreground.argv[0]);
    candidates.add(basename(foreground.argv[0]));
  }
  return candidates.has(ownerName);
}

function parseTimestamp(ts) {
  if (typeof ts !== "string" || !ts) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(ts);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}

export function selectProgramStatus(records, foreground = null) {
  if (!Array.isArray(records) || records.length === 0) return null;

  const eligible = records.filter((record) => {
    if (!isPlainObject(record)) return false;
    if (!record.owner || !foreground) return true;
    if (record.owner.pid !== undefined && foreground.pid !== undefined && record.owner.pid !== foreground.pid) {
      return false;
    }
    if (record.owner.name !== undefined && !matchesForegroundName(record.owner.name, foreground)) {
      return false;
    }
    return true;
  });

  if (eligible.length === 0) return null;

  let best = eligible[0];
  let bestUrgency = STATUS_URGENCY[best.state] ?? 0;
  let bestTime = parseTimestamp(best.updated_at);

  for (let i = 1; i < eligible.length; i += 1) {
    const candidate = eligible[i];
    const urgency = STATUS_URGENCY[candidate.state] ?? 0;
    const time = parseTimestamp(candidate.updated_at);
    if (urgency > bestUrgency || (urgency === bestUrgency && time > bestTime)) {
      best = candidate;
      bestUrgency = urgency;
      bestTime = time;
    }
  }

  return {
    state: best.state ?? "unknown",
    updatedAt: best.updated_at ?? null,
    record: best,
  };
}

export function buildTerminalOptions({
  argv,
  cwd,
  env,
  shell,
  keepOpen,
  apiRevision,
  os = "linux",
} = {}) {
  const options = {};
  const envEntries = isPlainObject(env) ? Object.entries(env) : [];
  const hasEnv = envEntries.length > 0;
  const supportsNativeEnv = typeof apiRevision === "number" && apiRevision >= 31;

  if (Array.isArray(argv) && argv.length > 0) {
    if (hasEnv && !supportsNativeEnv && os !== "windows") {
      options.command = ["env", ...envEntries.map(([k, v]) => `${k}=${v}`), ...argv];
    } else {
      options.command = [...argv];
    }
  }

  if (shell !== undefined) {
    options.shell = shell;
    if (shell === "none") {
      options.login = false;
    }
  }
  if (cwd !== undefined && cwd !== null) {
    options.cwd = cwd;
  }
  if (hasEnv && supportsNativeEnv) {
    options.env = Object.fromEntries(envEntries);
  }
  if (keepOpen !== undefined) {
    options.exit = { on_completion: !keepOpen };
  }

  return options;
}

export function stripAnsi(text) {
  if (typeof text !== "string") return "";
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/\r\n/g, "\n");
}

export function assertPrefixed(name, prefix) {
  if (typeof name !== "string" || !name.startsWith(prefix)) {
    throw new Error(`probe resource '${name}' must start with prefix '${prefix}'`);
  }
  return name;
}

export function createResourceTracker({
  issueNumber = 53,
  runId = randomBytes(3).toString("hex"),
} = {}) {
  const issuePrefix = `probe-${issueNumber}-`;
  const runPrefix = `probe-${issueNumber}-${runId}-`;
  const sessions = new Set();
  const allCreatedSessions = new Set();
  const sessionLabels = new Map();
  const createdLabels = new Set();
  const remoteTempPaths = [];
  const localTempPaths = new Set();

  return {
    issuePrefix,
    runPrefix,
    sessions,
    allCreatedSessions,
    sessionLabels,
    createdLabels,
    remoteTempPaths,
    localTempPaths,
    name(suffix) {
      const full = assertPrefixed(`${runPrefix}${suffix}`, issuePrefix);
      createdLabels.add(full);
      return full;
    },
    trackSession(sessionId, label) {
      assertPrefixed(label, issuePrefix);
      sessions.add(sessionId);
      allCreatedSessions.add(sessionId);
      sessionLabels.set(sessionId, label);
      createdLabels.add(label);
    },
    untrackSession(sessionId) {
      sessions.delete(sessionId);
    },
    trackRemoteTempPath({ path, os, relToHome = false }) {
      assertPrefixed(basename(path), issuePrefix);
      remoteTempPaths.push({ path, os, relToHome });
    },
    removeTrackedRemoteTempPath(path) {
      const idx = remoteTempPaths.findIndex((item) => item.path === path);
      if (idx !== -1) remoteTempPaths.splice(idx, 1);
    },
    trackLocalTempPath(path) {
      localTempPaths.add(path);
    },
  };
}

function createAbortError(reason) {
  const err = new Error(typeof reason === "string" && reason ? reason : "probe aborted");
  err.name = "AbortError";
  return err;
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }
}

function isSessionCreateCommand(args) {
  if (!Array.isArray(args)) return false;
  const rest = args[0] === "-S" ? args.slice(2) : args;
  if (rest[0] === "new") return true;
  if (rest[0] === "api" && rest[1] === "call") {
    const method = rest[2] === "-s" || rest[2] === "--session" ? rest[4] : rest[2];
    return method === "session.create";
  }
  return false;
}

function isCreateCommand(args) {
  if (!Array.isArray(args)) return false;
  const rest = args[0] === "-S" ? args.slice(2) : args;
  return rest[0] === "cp" || isSessionCreateCommand(args);
}

function wrapAbortableRunner(runner, signal) {
  const inFlightCreates = new Set();
  const abortedCreates = new Set();

  const markInFlightAborted = () => {
    for (const entry of inFlightCreates) {
      entry.abortedWhileInFlight = true;
      abortedCreates.add(entry);
    }
  };

  if (signal) {
    signal.addEventListener("abort", markInFlightAborted, { once: true });
  }

  return {
    run(args, opts = {}) {
      if (signal) throwIfAborted(signal);
      let onAbort;
      const abortPromise = signal
        ? new Promise((_, reject) => {
            onAbort = () => reject(createAbortError(signal.reason));
            signal.addEventListener("abort", onAbort, { once: true });
          })
        : null;
      const isCreate = isCreateCommand(args);
      const isSessCreate = isSessionCreateCommand(args);
      const createAbort = isCreate && signal ? new AbortController() : null;
      const childOpts = isCreate
        ? { ...opts, ...(createAbort ? { signal: createAbort.signal } : {}) }
        : { ...opts, ...(signal ? { signal } : {}) };
      const entry = isCreate
        ? {
            promise: null,
            sessionId: null,
            abortedWhileInFlight: false,
            indeterminate: false,
            abortController: createAbort,
          }
        : null;
      if (entry) {
        inFlightCreates.add(entry);
      }
      const underlying = Promise.resolve(runner.run(args, childOpts));
      if (entry) {
        if (signal?.aborted) {
          entry.abortedWhileInFlight = true;
          abortedCreates.add(entry);
        }
        entry.promise = underlying
          .then((res) => {
            const parsed = res?.code === 0 && !res?.timedOut && !res?.aborted ? tryParseJson(res.stdout) : null;
            entry.sessionId = parsed?.session_id ?? parsed?.id ?? null;
            if (entry.abortedWhileInFlight || signal?.aborted) {
              abortedCreates.add(entry);
              if (!res || res.code !== 0 || res.timedOut || res.aborted || (isSessCreate && !entry.sessionId)) {
                entry.indeterminate = true;
              }
            }
          })
          .catch(() => {
            if (entry.abortedWhileInFlight || signal?.aborted) {
              abortedCreates.add(entry);
              entry.indeterminate = true;
            }
          })
          .finally(() => {
            inFlightCreates.delete(entry);
          });
      }
      if (!signal) return underlying;
      return Promise.race([underlying, abortPromise]).finally(() => {
        signal.removeEventListener("abort", onAbort);
      });
    },
    spawnStreaming(args, opts = {}) {
      if (signal) throwIfAborted(signal);
      const stream = runner.spawnStreaming(args, { ...opts, ...(signal ? { signal } : {}) });
      if (!signal) return stream;
      const onAbort = () => stream.kill();
      signal.addEventListener("abort", onAbort, { once: true });
      const origKill = stream.kill.bind(stream);
      return {
        ...stream,
        kill() {
          signal.removeEventListener("abort", onAbort);
          origKill();
        },
      };
    },
    async settleInFlightCreates(timeoutMs = DEFAULT_TIMINGS.abortSettleTimeoutMs) {
      if (signal) {
        signal.removeEventListener("abort", markInFlightAborted);
        if (signal.aborted) markInFlightAborted();
      }
      const pendingEntries = [...inFlightCreates];
      if (pendingEntries.length > 0) {
        let timer;
        await Promise.race([
          Promise.allSettled(pendingEntries.map((e) => e.promise)),
          new Promise((resolveTimer) => {
            timer = setTimeout(resolveTimer, Math.max(0, timeoutMs));
          }),
        ]);
        clearTimeout(timer);
      }
      for (const entry of [...inFlightCreates]) {
        entry.indeterminate = true;
        abortedCreates.add(entry);
        entry.abortController?.abort("abort settle timeout");
      }
      let pendingCount = 0;
      const createdSessionIds = [];
      for (const entry of abortedCreates) {
        if (entry.sessionId) createdSessionIds.push(entry.sessionId);
        if (entry.indeterminate || inFlightCreates.has(entry)) pendingCount += 1;
      }
      return { pendingCount, createdSessionIds };
    },
  };
}

export function createDefaultRunner() {
  function run(args, { timeoutMs = DEFAULT_TIMINGS.commandTimeoutMs, env = process.env, signal = null } = {}) {
    return new Promise((resolveRun) => {
      if (signal?.aborted) {
        resolveRun({ code: 143, stdout: "", stderr: "aborted", durationMs: 0, timedOut: false });
        return;
      }
      const started = performance.now();
      const child = spawn("rex", args, {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let timedOut = false;

      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });

      const killChild = () => {
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 500).unref();
      };

      const onAbort = () => {
        killChild();
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        timedOut = true;
        killChild();
      }, timeoutMs);

      const cleanupListeners = () => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
      };

      child.on("error", (err) => {
        cleanupListeners();
        resolveRun({
          code: 127,
          stdout,
          stderr: stderr ? `${stderr}\n${err.message}` : err.message,
          durationMs: Math.round(performance.now() - started),
          timedOut,
        });
      });

      child.on("close", (code, sig) => {
        cleanupListeners();
        resolveRun({
          code: code ?? (timedOut ? 124 : sig === "SIGTERM" ? 143 : sig === "SIGINT" ? 130 : 1),
          stdout,
          stderr,
          durationMs: Math.round(performance.now() - started),
          timedOut,
        });
      });
    });
  }

  function spawnStreaming(args, { env = process.env } = {}) {
    const child = spawn("rex", args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const lineListeners = [];
    const closeListeners = [];
    let buffer = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const line = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        for (const fn of lineListeners) fn(line);
        nl = buffer.indexOf("\n");
      }
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    child.on("close", (code) => {
      if (buffer.trim()) {
        for (const fn of lineListeners) fn(buffer.trim());
        buffer = "";
      }
      for (const fn of closeListeners) fn(code ?? 0, stderr);
    });

    return {
      onLine(fn) {
        lineListeners.push(fn);
      },
      onClose(fn) {
        closeListeners.push(fn);
      },
      kill() {
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 300).unref();
      },
    };
  }

  return { run, spawnStreaming };
}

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

function isCommandOk(res) {
  return Boolean(res && res.code === 0 && !res.timedOut && !res.aborted);
}

function extractSessionsList(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (isPlainObject(parsed) && Array.isArray(parsed.sessions)) return parsed.sessions;
  return null;
}

function extractLiveWindowsList(sessionJson) {
  if (!isPlainObject(sessionJson)) return null;
  if (Array.isArray(sessionJson.windows)) return sessionJson.windows;
  return null;
}

function extractWindowsListOrNull(sessionJson) {
  if (!isPlainObject(sessionJson)) return null;
  if (Array.isArray(sessionJson.windows)) return sessionJson.windows;
  if (Array.isArray(sessionJson.initial_windows)) return sessionJson.initial_windows;
  return null;
}

function extractWindowsList(sessionJson) {
  return extractWindowsListOrNull(sessionJson) ?? [];
}

function extractWindowBlockList(win) {
  if (!isPlainObject(win)) return null;
  if (Array.isArray(win.block_ids)) {
    const ids = [];
    for (const id of win.block_ids) {
      if (typeof id !== "string" || id.length === 0) return null;
      ids.push(id);
    }
    return ids;
  }
  if (Array.isArray(win.blocks)) {
    const ids = [];
    for (const b of win.blocks) {
      const id = typeof b === "string" ? b : b?.block_id ?? b?.id;
      if (typeof id !== "string" || id.length === 0) return null;
      ids.push(id);
    }
    return ids;
  }
  if (Array.isArray(win.layers)) {
    const ids = [];
    let sawBlocksArray = false;
    for (const layer of win.layers) {
      if (!Array.isArray(layer?.blocks)) continue;
      sawBlocksArray = true;
      for (const b of layer.blocks) {
        const id = typeof b === "string" ? b : b?.block_id ?? b?.id;
        if (typeof id !== "string" || id.length === 0) return null;
        ids.push(id);
      }
    }
    return sawBlocksArray ? ids : null;
  }
  return null;
}

function extractBlockIdsFromWindow(win) {
  const list = extractWindowBlockList(win);
  if (Array.isArray(list) && list.length > 0) return list;
  if (isPlainObject(win) && typeof win.focused_block_id === "string" && win.focused_block_id) {
    return [win.focused_block_id];
  }
  return [];
}

function extractProgramStatusStatesFromEvent(evt) {
  if (!isPlainObject(evt)) return [];
  const inner =
    evt.type === "session_event" && isPlainObject(evt.payload?.event)
      ? evt.payload.event
      : evt;
  if (inner.type === "block_event" && isPlainObject(inner.payload)) {
    const name = inner.payload.name ?? "";
    if (name === "program_status_changed" || name.includes("program_status")) {
      const rec = inner.payload.payload?.record;
      if (rec?.state) return [rec.state];
      if (Array.isArray(inner.payload.payload?.records)) {
        return inner.payload.payload.records.map((r) => r?.state).filter(Boolean);
      }
    }
    return [];
  }
  const type = inner.type ?? inner.event ?? "";
  if (type === "program_status_changed" || type.includes("program_status")) {
    if (inner.record?.state) return [inner.record.state];
    if (inner.payload?.record?.state) return [inner.payload.record.state];
    if (Array.isArray(inner.records)) return inner.records.map((r) => r?.state).filter(Boolean);
    if (Array.isArray(inner.payload?.records)) return inner.payload.records.map((r) => r?.state).filter(Boolean);
    if (inner.state) return [inner.state];
    if (inner.payload?.state) return [inner.payload.state];
  }
  return [];
}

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

function formatCmd(rexHost, args) {
  const full = rexHost ? ["rex", "-S", "<host>", ...args] : ["rex", ...args];
  return full
    .map((part) => (/\s|['"{}]/.test(part) ? JSON.stringify(part) : part))
    .join(" ");
}

function sleep(ms, signal = null) {
  if (signal?.aborted) return Promise.reject(createAbortError(signal.reason));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolveSleep, rejectSleep) => {
    const onAbort = () => {
      clearTimeout(timer);
      rejectSleep(createAbortError(signal.reason));
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolveSleep();
    }, ms);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

function extractWhoamiFields(data) {
  const server = isPlainObject(data?.server) ? data.server : data ?? {};
  const location = isPlainObject(data?.location) ? data.location : data ?? {};
  const tailscale = isPlainObject(data?.tailscale) ? data.tailscale : isPlainObject(server?.tailscale) ? server.tailscale : null;
  return {
    rexVersion: server.rex_version ?? data?.rex_version ?? server.version ?? null,
    apiRevision: server.api_revision ?? data?.api_revision ?? null,
    instanceId: server.instance_id ?? data?.instance_id ?? null,
    hostId: server.host_id ?? data?.host_id ?? null,
    account: data?.account ?? server.account ?? null,
    logPath: data?.log_path ?? server.log_path ?? null,
    tailscaleDns: tailscale?.dns_name ?? null,
    tailscaleLogin: tailscale?.account?.login_name ?? null,
    sessionId: location.session_id ?? null,
    windowId: location.window_id ?? null,
    blockId: location.block_id ?? null,
  };
}

async function callBlockMethod(runner, rexHost, sessionId, blockId, method, argsObj, timings) {
  const baseArgs = ["block", "call", "-s", sessionId, "-b", blockId, method];
  if (argsObj !== undefined) baseArgs.push(JSON.stringify(argsObj));
  let res = await runner.run(rexArgs(rexHost, baseArgs), { timeoutMs: timings.commandTimeoutMs });
  if (res.code !== 0 && method.includes(".")) {
    const shortMethod = method.split(".").pop();
    const fallbackArgs = ["block", "call", "-s", sessionId, "-b", blockId, shortMethod];
    if (argsObj !== undefined) fallbackArgs.push(JSON.stringify(argsObj));
    const retry = await runner.run(rexArgs(rexHost, fallbackArgs), { timeoutMs: timings.commandTimeoutMs });
    if (retry.code === 0) res = retry;
  }
  return { ...res, parsed: tryParseJson(res.stdout) };
}

async function execInSession({
  runner,
  target,
  sessionId,
  argv,
  cwd,
  env,
  shell,
  interactive,
  keepOpen = true,
  apiRevision,
  timings,
}) {
  const started = performance.now();
  const options = buildTerminalOptions({
    argv,
    cwd,
    env,
    shell,
    keepOpen,
    apiRevision,
    os: target.os,
  });
  if (interactive) {
    options.interactive = true;
  }
  const payload = {
    flavor: "com.superlogical.terminal.shell",
    options,
  };
  const createArgs = ["api", "call", "-s", sessionId, "session.new_block", JSON.stringify(payload)];
  const created = await runner.run(rexArgs(target.rexHost, createArgs), {
    timeoutMs: timings.commandTimeoutMs,
  });
  const createdJson = tryParseJson(created.stdout);
  const blockId = createdJson?.block_id ?? createdJson?.block?.block_id ?? createdJson?.id ?? null;

  if (created.code !== 0 || !blockId) {
    return {
      ok: false,
      exitCode: null,
      output: "",
      stderr: created.stderr || created.stdout,
      blockId: null,
      durationMs: Math.round(performance.now() - started),
      command: formatCmd(target.rexHost, ["api", "call", "-s", "<session>", "session.new_block", "..."]),
    };
  }

  try {
    const waitArgs = [
      "wait",
      "-s",
      sessionId,
      blockId,
      "--for",
      `${timings.waitTimeoutSec}s`,
      "--json",
    ];
    const waitRes = await runner.run(rexArgs(target.rexHost, waitArgs), {
      timeoutMs: Math.max(timings.commandTimeoutMs, (timings.waitTimeoutSec + 5) * 1000),
    });
    const waitJson = tryParseJson(waitRes.stdout);
    let exitCode =
      typeof waitJson?.exit_code === "number"
        ? waitJson.exit_code
        : typeof waitJson?.payload?.exit_code === "number"
          ? waitJson.payload.exit_code
          : typeof waitJson?.exit_status === "number"
            ? waitJson.exit_status
            : null;

    if (exitCode === null) {
      const proc = await callBlockMethod(
        runner,
        target.rexHost,
        sessionId,
        blockId,
        "com.superlogical.terminal.process",
        undefined,
        timings,
      );
      if (typeof proc.parsed?.last_exit?.exit_code === "number") {
        exitCode = proc.parsed.last_exit.exit_code;
      }
    }

    const capArgs = ["capture", "-s", sessionId, "-b", blockId, "--trim", "--unwrap"];
    const capRes = await runner.run(rexArgs(target.rexHost, capArgs), {
      timeoutMs: timings.commandTimeoutMs,
    });
    const output = stripAnsi(capRes.stdout).trim();

    return {
      ok: exitCode !== null,
      exitCode,
      output,
      stderr: waitRes.stderr || capRes.stderr || "",
      blockId,
      durationMs: Math.round(performance.now() - started),
      command: formatCmd(target.rexHost, ["api", "call", "-s", "<session>", "session.new_block", "..."]),
    };
  } finally {
    await runner.run(rexArgs(target.rexHost, ["block", "close", "-s", sessionId, blockId]), {
      timeoutMs: timings.commandTimeoutMs,
    });
  }
}

async function pollCaptureForMarker({
  runner,
  rexHost,
  sessionId,
  blockId,
  marker,
  timings,
  signal = null,
}) {
  const deadline = performance.now() + timings.readyTimeoutMs;
  let lastOutput = "";
  while (performance.now() <= deadline) {
    if (signal?.aborted) throw createAbortError(signal.reason);
    const cap = await runner.run(
      rexArgs(rexHost, ["capture", "-s", sessionId, "-b", blockId, "--trim", "--unwrap"]),
      { timeoutMs: timings.commandTimeoutMs },
    );
    lastOutput = stripAnsi(cap.stdout);
    if (lastOutput.includes(marker)) {
      return { found: true, output: lastOutput };
    }
    if (timings.pollIntervalMs <= 0) break;
    await sleep(timings.pollIntervalMs, signal);
  }
  return { found: lastOutput.includes(marker), output: lastOutput };
}

async function probeToolingPath({ runner, target, sessionId, apiRevision, timings, recordRaw }) {
  const tools = ["git", "gh", "node"];
  const report = {
    loginShell: {},
    directNoShell: {},
    nodeBinResolvedViaLoginShell: false,
    nodeBinSource: "direct-node",
    hasJsRuntime: false,
    nodeBinWithheldBytes: 0,
  };
  let nodeBin = "node";

  for (const mode of ["loginShell", "directNoShell"]) {
    const shellOpt = mode === "directNoShell" ? "none" : undefined;
    for (const tool of tools) {
      const execRes = await execInSession({
        runner,
        target,
        sessionId,
        argv: [tool, "--version"],
        shell: shellOpt,
        apiRevision,
        timings,
      });
      const lines = execRes.output.split("\n").map((l) => l.trim()).filter(Boolean);
      const firstLine = lines[0] ?? "";
      const found = execRes.exitCode === 0 && firstLine.length > 0;
      const withheldBytes =
        recordRaw(`toolingPath.${mode}.${tool}`, "stdout", execRes.output) +
        recordRaw(`toolingPath.${mode}.${tool}`, "stderr", execRes.stderr);
      const exitCode =
        typeof execRes.exitCode === "number" && Number.isFinite(execRes.exitCode)
          ? execRes.exitCode
          : null;
      const failureKind = found
        ? null
        : classifyFailure({
            code: exitCode,
            stdout: execRes.output,
            stderr: execRes.stderr,
          });
      const signalOrDyldError =
        !found && /dyld|abort|signal/i.test(`${execRes.output}\n${execRes.stderr}`);
      report[mode][tool] = {
        found,
        exitCode,
        failureKind,
        signalOrDyldError,
        withheldBytes,
      };
    }
  }

  if (report.directNoShell.node?.found) {
    report.hasJsRuntime = true;
  } else {
    const candidates = [
      ...(report.loginShell.node?.found
        ? [{ label: "login-node", opts: { argv: ["node", "-e", "console.log(process.execPath)"], shell: undefined } }]
        : []),
      {
        label: "interactive-node",
        opts: { argv: ["node", "-e", "console.log(process.execPath)"], shell: undefined, interactive: true },
      },
      {
        label: "login-bun",
        opts: { argv: ["bun", "-e", "console.log(process.execPath)"], shell: undefined },
      },
      {
        label: "interactive-bun",
        opts: { argv: ["bun", "-e", "console.log(process.execPath)"], shell: undefined, interactive: true },
      },
    ];
    for (const cand of candidates) {
      const pathRes = await execInSession({
        runner,
        target,
        sessionId,
        argv: cand.opts.argv,
        shell: cand.opts.shell,
        interactive: cand.opts.interactive,
        apiRevision,
        timings,
      });
      const resolved = pathRes.output
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !/^Last login:/i.test(l))
        .pop();
      if (pathRes.exitCode === 0 && resolved && (resolved.startsWith("/") || /^[A-Za-z]:[\\/]/.test(resolved))) {
        nodeBin = resolved;
        report.nodeBinResolvedViaLoginShell = cand.label === "login-node";
        report.nodeBinSource = cand.label;
        report.hasJsRuntime = true;
        report.nodeBinWithheldBytes += recordRaw("toolingPath.nodeBin", "path", resolved);
        break;
      }
    }
    if (!report.hasJsRuntime && target.key === "local" && process.execPath) {
      const localCheck = await execInSession({
        runner,
        target,
        sessionId,
        argv: [process.execPath, "-e", "console.log('PROBE_JS_OK')"],
        shell: "none",
        apiRevision,
        timings,
      });
      if (localCheck.exitCode === 0 && localCheck.output.includes("PROBE_JS_OK")) {
        nodeBin = process.execPath;
        report.nodeBinSource = "controller-execPath";
        report.hasJsRuntime = true;
        report.nodeBinWithheldBytes += recordRaw("toolingPath.nodeBin", "path", process.execPath);
      } else {
        report.nodeBinSource = "none";
      }
    } else if (!report.hasJsRuntime) {
      report.nodeBinSource = "none";
    }
  }

  return { report, nodeBin, hasJsRuntime: report.hasJsRuntime };
}

async function readRemoteTempFile({ runner, target, sessionId, remoteRel, nodeBin, hasJsRuntime, apiRevision, timings }) {
  if (hasJsRuntime) {
    return execInSession({
      runner,
      target,
      sessionId,
      argv: [
        nodeBin,
        "-e",
        "const fs=require('fs'),os=require('os'),p=require('path');console.log(fs.readFileSync(p.join(os.homedir(),process.argv[1]),'utf8').trim())",
        remoteRel,
      ],
      shell: "none",
      apiRevision,
      timings,
    });
  }
  if (target.os === "windows") {
    return execInSession({
      runner,
      target,
      sessionId,
      argv: ["cmd", "/c", `type "%USERPROFILE%\\${remoteRel}"`],
      shell: "none",
      apiRevision,
      timings,
    });
  }
  return execInSession({
    runner,
    target,
    sessionId,
    argv: ["sh", "-c", 'cat -- "$HOME/$1"', "_", remoteRel],
    shell: "none",
    apiRevision,
    timings,
  });
}

async function removeRemoteTempFile({ runner, target, sessionId, entry, nodeBin, hasJsRuntime, apiRevision, timings }) {
  if (hasJsRuntime) {
    const mode = entry.relToHome ? "rel" : "abs";
    const rmScript =
      "const fs=require('fs'),os=require('os'),p=require('path');" +
      "const t=process.argv[1]==='rel'?p.join(os.homedir(),process.argv[2]):process.argv[2];" +
      "fs.rmSync(t,{recursive:true,force:true});" +
      "console.log(fs.existsSync(t)?'STILL_EXISTS':'REMOVED');";
    return execInSession({
      runner,
      target,
      sessionId,
      argv: [nodeBin, "-e", rmScript, mode, entry.path],
      shell: "none",
      apiRevision,
      timings,
    });
  }
  if (target.os === "windows") {
    const fullExpr = entry.relToHome ? `%USERPROFILE%\\${entry.path}` : entry.path;
    return execInSession({
      runner,
      target,
      sessionId,
      argv: ["cmd", "/c", `del /f /q "${fullExpr}" & if not exist "${fullExpr}" echo REMOVED`],
      shell: "none",
      apiRevision,
      timings,
    });
  }
  const shScript = entry.relToHome
    ? 'f="$HOME/$1"; rm -f -- "$f" && [ ! -e "$f" ] && echo REMOVED'
    : 'f="$1"; rm -f -- "$f" && [ ! -e "$f" ] && echo REMOVED';
  return execInSession({
    runner,
    target,
    sessionId,
    argv: ["sh", "-c", shScript, "_", entry.path],
    shell: "none",
    apiRevision,
    timings,
  });
}

async function probeWindowsGithub({ runner, target, sessionId, parityRepo, apiRevision, timings, recordRaw }) {
  if (target.os !== "windows" || !parityRepo) return null;

  const ghAuth = await execInSession({
    runner,
    target,
    sessionId,
    argv: ["gh", "auth", "status"],
    shell: undefined,
    apiRevision,
    timings,
  });

  const gitLsRemote = await execInSession({
    runner,
    target,
    sessionId,
    argv: ["git", "ls-remote", `https://github.com/${parityRepo}.git`, "HEAD"],
    shell: undefined,
    apiRevision,
    timings,
  });

  const ghWithheldBytes =
    recordRaw("windowsGithub.ghAuth", "stdout", ghAuth.output) +
    recordRaw("windowsGithub.ghAuth", "stderr", ghAuth.stderr);
  const gitWithheldBytes =
    recordRaw("windowsGithub.gitLsRemote", "stdout", gitLsRemote.output) +
    recordRaw("windowsGithub.gitLsRemote", "stderr", gitLsRemote.stderr);

  const ghOk = ghAuth.exitCode === 0;
  const ghCode =
    typeof ghAuth.exitCode === "number" && Number.isFinite(ghAuth.exitCode) ? ghAuth.exitCode : null;
  const store = ghOk ? (/keyring/i.test(ghAuth.output) ? "keyring" : "configured") : "unknown";
  const protoMatch = /protocol:\s*(https|ssh)\b/i.exec(ghAuth.output);
  const protocol = protoMatch ? protoMatch[1].toLowerCase() : "unknown";

  const gitOk = gitLsRemote.exitCode === 0;
  const gitCode =
    typeof gitLsRemote.exitCode === "number" && Number.isFinite(gitLsRemote.exitCode)
      ? gitLsRemote.exitCode
      : null;

  return {
    ghAuth: {
      ok: ghOk,
      code: ghCode,
      store,
      protocol,
      failureKind: ghOk
        ? null
        : classifyFailure({ code: ghCode, stdout: ghAuth.output, stderr: ghAuth.stderr }),
      withheldBytes: ghWithheldBytes,
    },
    gitLsRemote: {
      ok: gitOk,
      code: gitCode,
      failureKind: gitOk
        ? null
        : classifyFailure({ code: gitCode, stdout: gitLsRemote.output, stderr: gitLsRemote.stderr }),
      withheldBytes: gitWithheldBytes,
    },
  };
}

function makeSkippedOps(detailCode) {
  const ops = {};
  for (const op of OPERATIONS) {
    if (op === "available") continue;
    ops[op] = {
      status: "not_possible",
      ok: false,
      command: "-",
      durationMs: 0,
      failureKind: null,
      detail: detailCode,
      withheldBytes: 0,
    };
  }
  return ops;
}

async function runOpSafe(fn, fallbackCommand = "-", recordRaw = null, opName = "op") {
  const started = performance.now();
  try {
    return await fn(started);
  } catch (err) {
    if (err?.name === "AbortError") throw err;
    const rawMsg = err?.stack || err?.message || String(err);
    const withheldBytes = recordRaw ? recordRaw(`operations.${opName}`, "error", rawMsg) : 0;
    const failureKind = classifyFailure({ err });
    return {
      status: "fail",
      ok: false,
      command: fallbackCommand,
      durationMs: Math.round(performance.now() - started),
      failureKind,
      detail: failureKind,
      withheldBytes,
    };
  }
}

function isSessionNotFoundStderr(stderr) {
  if (typeof stderr !== "string" || !stderr) return false;
  if (NON_SESSION_NOT_FOUND_RE.test(stderr)) return false;
  if (EXPLICIT_SESSION_NOT_FOUND_RE.test(stderr)) return true;
  if (/\bserver\b/i.test(stderr)) return false;
  return /\b(?:not_found|not\s+found)\b/i.test(stderr);
}

async function killSessionWithRetry({ runner, rexHost, sessionId, timings, recordRaw, scope }) {
  const maxAttempts = Math.max(1, (timings.cleanupKillRetries ?? 2) + 1);
  let lastFailureKind = "unknown";
  let lastExitCode = null;
  let withheldBytes = 0;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const killRes = await runner.run(rexArgs(rexHost, ["kill", sessionId]), {
        timeoutMs: timings.commandTimeoutMs,
      });
      if (isCommandOk(killRes) || (!killRes.timedOut && !killRes.aborted && isSessionNotFoundStderr(killRes.stderr))) {
        if (killRes.stderr) {
          recordRaw(scope, "stderr", killRes.stderr);
        }
        return { ok: true, failureKind: null, exitCode: 0, withheldBytes: 0 };
      }
      withheldBytes += recordRaw(scope, "stderr", `session=${sessionId} ${killRes.stderr}`);
      lastExitCode = typeof killRes.code === "number" && Number.isFinite(killRes.code) ? killRes.code : null;
      lastFailureKind = classifyFailure({
        code: lastExitCode,
        timedOut: killRes.timedOut,
        aborted: killRes.aborted,
        stdout: killRes.stdout,
        stderr: killRes.stderr,
      });
    } catch (err) {
      withheldBytes += recordRaw(scope, "error", `session=${sessionId} ${err?.message ?? String(err)}`);
      lastExitCode = null;
      lastFailureKind = classifyFailure({ err });
    }
    if (attempt < maxAttempts && timings.pollIntervalMs > 0) {
      await sleep(timings.pollIntervalMs);
    }
  }
  return { ok: false, failureKind: lastFailureKind, exitCode: lastExitCode, withheldBytes };
}

async function cleanupHost({
  runner,
  target,
  tracker,
  mainSessionId,
  nodeBin,
  hasJsRuntime = true,
  apiRevision,
  timings,
  fsOps,
  pendingCreates = 0,
  recordRaw,
}) {
  const remainingFiles = [];
  const remainingSessions = [];
  const errors = [];

  if (pendingCreates > 0) {
    errors.push({
      kind: "in-flight-creates",
      failureKind: "aborted",
      target: null,
      exitCode: null,
      count: pendingCreates,
      withheldBytes: 0,
    });
  }

  if (mainSessionId && tracker.remoteTempPaths.length > 0) {
    for (const entry of [...tracker.remoteTempPaths]) {
      const safeTarget = entry.relToHome ? entry.path : null;
      try {
        const res = await removeRemoteTempFile({
          runner,
          target,
          sessionId: mainSessionId,
          entry,
          nodeBin,
          hasJsRuntime,
          apiRevision,
          timings,
        });
        if (res.exitCode !== 0 || !res.output.includes("REMOVED")) {
          if (safeTarget) remainingFiles.push(safeTarget);
          const withheldBytes =
            recordRaw("cleanup.remoteTemp", "stdout", res.output) +
            recordRaw("cleanup.remoteTemp", "stderr", res.stderr) +
            (safeTarget ? 0 : recordRaw("cleanup.remoteTemp", "path", entry.path));
          const exitCode =
            typeof res.exitCode === "number" && Number.isFinite(res.exitCode) ? res.exitCode : null;
          errors.push({
            kind: "remote-temp-remove-failed",
            failureKind: classifyFailure({ code: exitCode, stdout: res.output, stderr: res.stderr }),
            target: safeTarget,
            exitCode,
            withheldBytes,
          });
        } else {
          tracker.removeTrackedRemoteTempPath(entry.path);
        }
      } catch (err) {
        if (safeTarget) remainingFiles.push(safeTarget);
        const withheldBytes =
          recordRaw("cleanup.remoteTemp", "error", err?.message ?? String(err)) +
          (safeTarget ? 0 : recordRaw("cleanup.remoteTemp", "path", entry.path));
        errors.push({
          kind: "remote-temp-remove-failed",
          failureKind: classifyFailure({ err }),
          target: safeTarget,
          exitCode: null,
          withheldBytes,
        });
      }
    }
  } else if (tracker.remoteTempPaths.length > 0) {
    for (const entry of tracker.remoteTempPaths) {
      const safeTarget = entry.relToHome ? entry.path : null;
      if (safeTarget) remainingFiles.push(safeTarget);
      const withheldBytes = safeTarget ? 0 : recordRaw("cleanup.remoteTemp", "path", entry.path);
      errors.push({
        kind: "remote-temp-no-session",
        failureKind: "not-found",
        target: safeTarget,
        exitCode: null,
        withheldBytes,
      });
    }
  }

  const killedIds = new Set();
  for (const sessionId of [...tracker.sessions]) {
    const res = await killSessionWithRetry({
      runner,
      rexHost: target.rexHost,
      sessionId,
      timings,
      recordRaw,
      scope: "cleanup.kill",
    });
    if (res.ok) {
      tracker.untrackSession(sessionId);
      killedIds.add(sessionId);
    } else {
      const safeLabel = tracker.sessionLabels.get(sessionId) ?? null;
      errors.push({
        kind: "kill-failed",
        failureKind: res.failureKind,
        target: safeLabel,
        exitCode: res.exitCode,
        withheldBytes: res.withheldBytes,
      });
    }
  }

  if (target.rexHost !== null || target.key === "local") {
    try {
      const sweepLsRes = await runner.run(rexArgs(target.rexHost, ["ls", "--json"]), {
        timeoutMs: timings.commandTimeoutMs,
      });
      const sweepList = extractSessionsList(tryParseJson(sweepLsRes.stdout));
      if (isCommandOk(sweepLsRes) && Array.isArray(sweepList)) {
        const orphans = sweepList.filter((sess) => {
          const id = sess?.session_id ?? sess?.id ?? "";
          const label = sess?.label ?? sess?.name ?? "";
          return (
            id &&
            !killedIds.has(id) &&
            (label.startsWith(tracker.runPrefix) || tracker.allCreatedSessions.has(id))
          );
        });
        for (const orphan of orphans) {
          const orphanId = orphan.session_id ?? orphan.id;
          const orphanLabel = orphan?.label ?? orphan?.name ?? "";
          const res = await killSessionWithRetry({
            runner,
            rexHost: target.rexHost,
            sessionId: orphanId,
            timings,
            recordRaw,
            scope: "cleanup.sweepKill",
          });
          if (res.ok) {
            tracker.untrackSession(orphanId);
          } else {
            const safeLabel =
              tracker.sessionLabels.get(orphanId) ??
              (tracker.createdLabels.has(orphanLabel) ? orphanLabel : null);
            errors.push({
              kind: "sweep-kill-failed",
              failureKind: res.failureKind,
              target: safeLabel,
              exitCode: res.exitCode,
              withheldBytes: res.withheldBytes,
            });
          }
        }
      }
    } catch (err) {
      const withheldBytes = recordRaw("cleanup.orphanSweep", "error", err?.message ?? String(err));
      errors.push({
        kind: "orphan-sweep-failed",
        failureKind: classifyFailure({ err }),
        target: null,
        exitCode: null,
        withheldBytes,
      });
    }
  }

  for (const localPath of [...tracker.localTempPaths]) {
    try {
      fsOps.rmSync(localPath, { recursive: true, force: true });
      tracker.localTempPaths.delete(localPath);
    } catch (err) {
      const withheldBytes = recordRaw(
        "cleanup.localTemp",
        "error",
        `${localPath}: ${err?.message ?? String(err)}`,
      );
      errors.push({
        kind: "local-temp-remove-failed",
        failureKind: classifyFailure({ err }),
        target: null,
        exitCode: null,
        withheldBytes,
      });
    }
  }

  if (target.rexHost !== null || target.key === "local") {
    try {
      const lsRes = await runner.run(rexArgs(target.rexHost, ["ls", "--json"]), {
        timeoutMs: timings.commandTimeoutMs,
      });
      const parsed = tryParseJson(lsRes.stdout);
      const list = extractSessionsList(parsed);
      if (!isCommandOk(lsRes) || !list) {
        const withheldBytes =
          recordRaw("cleanup.verifyLs", "stderr", lsRes.stderr) +
          recordRaw("cleanup.verifyLs", "stdout", lsRes.stdout);
        const exitCode =
          typeof lsRes.code === "number" && Number.isFinite(lsRes.code) ? lsRes.code : null;
        errors.push({
          kind: "verify-ls-failed",
          failureKind: classifyFailure({
            code: exitCode,
            timedOut: lsRes.timedOut,
            aborted: lsRes.aborted,
            stdout: lsRes.stdout,
            stderr: lsRes.stderr,
            badReply: isCommandOk(lsRes) && !list,
          }),
          target: null,
          exitCode,
          withheldBytes,
        });
      } else {
        for (const sess of list) {
          const id = sess?.session_id ?? sess?.id ?? "";
          const label = sess?.label ?? sess?.name ?? "";
          if (label.startsWith(tracker.runPrefix) || tracker.allCreatedSessions.has(id)) {
            const safeLabel =
              tracker.sessionLabels.get(id) ??
              (tracker.createdLabels.has(label) ? label : null);
            if (safeLabel) {
              remainingSessions.push(safeLabel);
            } else {
              recordRaw("cleanup.remainingSession", "session", `${label || id} (id=${id})`);
              remainingSessions.push("untracked-probe-session");
            }
          }
        }
      }
    } catch (err) {
      const withheldBytes = recordRaw("cleanup.verify", "error", err?.message ?? String(err));
      errors.push({
        kind: "verify-error",
        failureKind: classifyFailure({ err }),
        target: null,
        exitCode: null,
        withheldBytes,
      });
    }
  }

  return {
    verified: remainingSessions.length === 0 && remainingFiles.length === 0 && errors.length === 0,
    remainingSessions,
    remainingFiles,
    errors,
  };
}

export async function probeHost({
  target,
  runner: rawRunner,
  rawLog = null,
  parityRepo = null,
  issueNumber = 53,
  runId = randomBytes(3).toString("hex"),
  env = process.env,
  timings = DEFAULT_TIMINGS,
  fsOps = { mkdtempSync, writeFileSync, rmSync },
  signal = null,
}) {
  const effectiveTimings = { ...DEFAULT_TIMINGS, ...timings };
  const runner = wrapAbortableRunner(rawRunner, signal);
  const tracker = createResourceTracker({ issueNumber, runId });
  const operations = {};
  const recordRaw = (scope, field, text) => {
    if (typeof text !== "string" || text.length === 0) return 0;
    return rawLog ? rawLog.record(target.role, scope, field, text) : Buffer.byteLength(text, "utf8");
  };

  if (target.key !== "local" && !target.rexHost) {
    return {
      role: target.role,
      os: target.os,
      available: false,
      rexVersionPresent: false,
      rexVersionWithheldBytes: 0,
      apiRevision: null,
      toolingPath: null,
      windowsGithub: null,
      operations: {
        available: {
          status: "not_possible",
          ok: false,
          command: "-",
          durationMs: 0,
          failureKind: null,
          detail: "no-rex-host",
          withheldBytes: 0,
        },
        ...makeSkippedOps("no-rex-host"),
      },
      cleanup: { verified: true, remainingSessions: [], remainingFiles: [], errors: [] },
    };
  }

  const whoamiCmd = formatCmd(target.rexHost, ["whoami", "--json"]);
  const whoamiRes = await runner.run(rexArgs(target.rexHost, ["whoami", "--json"]), {
    timeoutMs: effectiveTimings.commandTimeoutMs,
  });
  const whoamiJson = tryParseJson(whoamiRes.stdout);

  if (whoamiRes.code !== 0 || !whoamiJson) {
    const withheldBytes =
      recordRaw("operations.available", "stderr", whoamiRes.stderr) +
      recordRaw("operations.available", "stdout", whoamiRes.stdout);
    const failureKind = classifyFailure({
      code: whoamiRes.code,
      timedOut: whoamiRes.timedOut,
      aborted: whoamiRes.aborted,
      stdout: whoamiRes.stdout,
      stderr: whoamiRes.stderr,
      badReply: whoamiRes.code === 0 && !whoamiJson,
    });
    return {
      role: target.role,
      os: target.os,
      available: false,
      rexVersionPresent: false,
      rexVersionWithheldBytes: 0,
      apiRevision: null,
      toolingPath: null,
      windowsGithub: null,
      operations: {
        available: {
          status: "fail",
          ok: false,
          command: whoamiCmd,
          durationMs: whoamiRes.durationMs,
          failureKind,
          detail: "host-unreachable",
          withheldBytes,
        },
        ...makeSkippedOps("host-unreachable"),
      },
      cleanup: { verified: true, remainingSessions: [], remainingFiles: [], errors: [] },
    };
  }

  const whoami = extractWhoamiFields(whoamiJson);
  const rexVersionStr = typeof whoami.rexVersion === "string" && whoami.rexVersion.trim() ? whoami.rexVersion : null;
  const rexVersionWithheldBytes = rexVersionStr ? recordRaw("host.whoami", "rex_version", rexVersionStr) : 0;
  let apiRevision = null;
  if (typeof whoami.apiRevision === "number" && Number.isFinite(whoami.apiRevision)) {
    apiRevision = whoami.apiRevision;
  } else if (whoami.apiRevision !== null && whoami.apiRevision !== undefined) {
    recordRaw("host.whoami", "api_revision", String(whoami.apiRevision));
  }
  if (whoamiRes.stderr) recordRaw("host.whoami", "stderr", whoamiRes.stderr);
  if (whoami.instanceId) recordRaw("host.whoami", "instance_id", String(whoami.instanceId));
  if (whoami.account) recordRaw("host.whoami", "account", String(whoami.account));
  if (whoami.logPath) recordRaw("host.whoami", "log_path", String(whoami.logPath));
  if (whoami.tailscaleDns) recordRaw("host.whoami", "tailscale_dns", String(whoami.tailscaleDns));

  operations.available = {
    status: "pass",
    ok: true,
    command: whoamiCmd,
    durationMs: whoamiRes.durationMs,
    failureKind: null,
    detail: "ok",
    withheldBytes: rexVersionWithheldBytes,
  };

  let mainSessionId = null;
  let toolingPath = null;
  let windowsGithub = null;
  let nodeBin = "node";
  let hasJsRuntime = false;
  let cleanup = { verified: false, remainingSessions: [], remainingFiles: [], errors: [] };

  try {
    operations.epoch = await runOpSafe(async (started) => {
      let id1 = whoami.instanceId;
      let id2 = null;
      let usedCmd = whoamiCmd;
      let withheldBytes = 0;
      if (id1) {
        const secondRes = await runner.run(rexArgs(target.rexHost, ["whoami", "--json"]), {
          timeoutMs: effectiveTimings.commandTimeoutMs,
        });
        if (secondRes.stderr) withheldBytes += recordRaw("operations.epoch", "stderr", secondRes.stderr);
        id2 = extractWhoamiFields(tryParseJson(secondRes.stdout)).instanceId;
      }
      if (!id1 || !id2) {
        usedCmd = formatCmd(target.rexHost, ["api", "call", "server.status", "{}"]);
        const s1Res = await runner.run(
          rexArgs(target.rexHost, ["api", "call", "server.status", "{}"]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        const s2Res = await runner.run(
          rexArgs(target.rexHost, ["api", "call", "server.status", "{}"]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        if (s1Res.stderr) withheldBytes += recordRaw("operations.epoch", "stderr", s1Res.stderr);
        if (s2Res.stderr) withheldBytes += recordRaw("operations.epoch", "stderr", s2Res.stderr);
        id1 = s1Res.code === 0 ? tryParseJson(s1Res.stdout)?.instance_id ?? null : null;
        id2 = s2Res.code === 0 ? tryParseJson(s2Res.stdout)?.instance_id ?? null : null;
      }
      const stable = typeof id1 === "string" && id1.length > 0 && id1 === id2;
      return {
        status: stable ? "pass" : "fail",
        ok: stable,
        command: usedCmd,
        durationMs: Math.round(performance.now() - started),
        failureKind: stable ? null : "bad-reply",
        detail: stable ? "ok" : "epoch-unstable",
        withheldBytes,
      };
    }, whoamiCmd, recordRaw, "epoch");

    const initialLsRes = await runner.run(rexArgs(target.rexHost, ["ls", "--json"]), {
      timeoutMs: effectiveTimings.commandTimeoutMs,
    });
    const initialSessionsList =
      isCommandOk(initialLsRes) ? extractSessionsList(tryParseJson(initialLsRes.stdout)) : null;
    const initialLsOk = Array.isArray(initialSessionsList);
    const initialSessions = initialSessionsList ?? [];
    const nonProbeSessions = initialSessions.filter((s) => {
      const label = s?.label ?? s?.name ?? "";
      return !label.startsWith(tracker.issuePrefix);
    });
    const preExistingSession =
      nonProbeSessions.find((s) => Boolean((s?.label ?? s?.name ?? "").trim())) ??
      nonProbeSessions[0] ??
      null;

    const mainLabel = tracker.name("main");
    const newMainRes = await runner.run(rexArgs(target.rexHost, ["new", mainLabel, "--json"]), {
      timeoutMs: effectiveTimings.commandTimeoutMs,
    });
    const newMainJson = tryParseJson(newMainRes.stdout);
    mainSessionId = newMainJson?.session_id ?? newMainJson?.id ?? null;
    if (newMainRes.code !== 0 || !mainSessionId) {
      recordRaw("host.mainSession", "stderr", newMainRes.stderr);
      recordRaw("host.mainSession", "stdout", newMainRes.stdout);
      const err = new Error("session-create-failed");
      err.failureKind = classifyFailure({
        code: newMainRes.code,
        timedOut: newMainRes.timedOut,
        aborted: newMainRes.aborted,
        stdout: newMainRes.stdout,
        stderr: newMainRes.stderr,
        badReply: newMainRes.code === 0 && !mainSessionId,
      });
      throw err;
    }
    tracker.trackSession(mainSessionId, mainLabel);

    const toolingRes = await probeToolingPath({
      runner,
      target,
      sessionId: mainSessionId,
      apiRevision,
      timings: effectiveTimings,
      recordRaw,
    });
    toolingPath = toolingRes.report;
    nodeBin = toolingRes.nodeBin;
    hasJsRuntime = toolingRes.hasJsRuntime;

    windowsGithub = await probeWindowsGithub({
      runner,
      target,
      sessionId: mainSessionId,
      parityRepo,
      apiRevision,
      timings: effectiveTimings,
      recordRaw,
    });

    operations.exec = await runOpSafe(async (started) => {
      const argvRes = await execInSession({
        runner,
        target,
        sessionId: mainSessionId,
        argv: [
          nodeBin,
          "-e",
          "console.log(JSON.stringify(process.argv.slice(1)))",
          "--",
          "hello world",
          "$HOME;echo no",
        ],
        shell: "none",
        apiRevision,
        timings: effectiveTimings,
      });
      const argvOk = argvRes.exitCode === 0 && argvRes.output.includes('["hello world","$HOME;echo no"]');

      const exitRes = await execInSession({
        runner,
        target,
        sessionId: mainSessionId,
        argv: [nodeBin, "-e", "process.exit(7)"],
        shell: "none",
        apiRevision,
        timings: effectiveTimings,
      });
      const exitOk = exitRes.exitCode === 7;

      const outRes = await execInSession({
        runner,
        target,
        sessionId: mainSessionId,
        argv: [nodeBin, "-e", "console.log('PROBE_OUT_OK'); console.error('PROBE_ERR_OK')"],
        shell: "none",
        apiRevision,
        timings: effectiveTimings,
      });
      const outOk =
        outRes.exitCode === 0 &&
        outRes.output.includes("PROBE_OUT_OK") &&
        outRes.output.includes("PROBE_ERR_OK");

      const envRes = await execInSession({
        runner,
        target,
        sessionId: mainSessionId,
        argv: [nodeBin, "-e", "console.log(process.env.PROBE_ENV_53 || '')"],
        env: { PROBE_ENV_53: "env-ok-53" },
        shell: "none",
        apiRevision,
        timings: effectiveTimings,
      });
      const envOk = envRes.exitCode === 0 && envRes.output.includes("env-ok-53");

      let withheldBytes = 0;
      for (const [label, r] of [
        ["argv", argvRes],
        ["exit", exitRes],
        ["out", outRes],
        ["env", envRes],
      ]) {
        if (r.stderr) withheldBytes += recordRaw(`operations.exec.${label}`, "stderr", r.stderr);
      }

      const observedExitCode =
        typeof exitRes.exitCode === "number" && Number.isFinite(exitRes.exitCode)
          ? exitRes.exitCode
          : null;
      const allOk = argvOk && exitOk && outOk && envOk;
      return {
        status: allOk ? "pass" : "fail",
        ok: allOk,
        command: formatCmd(target.rexHost, ["api", "call", "-s", "<session>", "session.new_block", "..."]),
        durationMs: Math.round(performance.now() - started),
        failureKind: allOk ? null : "exit-nonzero",
        detail: allOk ? "ok" : "failed",
        withheldBytes,
        data: {
          argv: argvOk,
          exitCode: exitOk,
          observedExitCode,
          output: outOk,
          ptyMergedStreams: true,
          env: envOk,
          envMode:
            typeof apiRevision === "number" && apiRevision >= 31
              ? "options.env"
              : "posix-env-wrapper",
        },
      };
    }, formatCmd(target.rexHost, ["api", "call", "-s", "<session>", "session.new_block", "..."]), recordRaw, "exec");

    operations.put = await runOpSafe(async (started) => {
      if (!hasJsRuntime) {
        const probeShell =
          target.os === "windows"
            ? await execInSession({
                runner,
                target,
                sessionId: mainSessionId,
                argv: ["cmd", "/c", "echo CAN_CLEAN"],
                shell: "none",
                apiRevision,
                timings: effectiveTimings,
              })
            : await execInSession({
                runner,
                target,
                sessionId: mainSessionId,
                argv: ["sh", "-c", "echo CAN_CLEAN"],
                shell: "none",
                apiRevision,
                timings: effectiveTimings,
              });
        if (probeShell.exitCode !== 0 || !probeShell.output.includes("CAN_CLEAN")) {
          const withheldBytes =
            recordRaw("operations.put.shellCheck", "stdout", probeShell.output) +
            recordRaw("operations.put.shellCheck", "stderr", probeShell.stderr);
          return {
            status: "not_possible",
            ok: false,
            command: formatCmd(target.rexHost, ["cp", "-s", "<session>", "<local>", ":<remote>"]),
            durationMs: Math.round(performance.now() - started),
            failureKind: null,
            detail: "no-js-or-shell-runtime",
            withheldBytes,
          };
        }
      }

      const localDir = fsOps.mkdtempSync(join(tmpdir(), tracker.runPrefix));
      tracker.trackLocalTempPath(localDir);
      const payload = `probe-${issueNumber}-put-payload-${runId}`;
      const localFile = join(localDir, tracker.name("put-local.txt"));
      fsOps.writeFileSync(localFile, `${payload}\n`, "utf8");

      const remoteRel = tracker.name("put.txt");
      tracker.trackRemoteTempPath({ path: remoteRel, os: target.os, relToHome: true });

      const cpArgs = ["cp", "-s", mainSessionId, localFile, `:${remoteRel}`];
      const cpRes = await runner.run(rexArgs(target.rexHost, cpArgs), {
        timeoutMs: effectiveTimings.commandTimeoutMs,
      });
      if (cpRes.code !== 0) {
        const withheldBytes =
          recordRaw("operations.put.cp", "stderr", cpRes.stderr) +
          recordRaw("operations.put.cp", "stdout", cpRes.stdout);
        return {
          status: "fail",
          ok: false,
          command: formatCmd(target.rexHost, ["cp", "-s", "<session>", "<local>", ":<remote>"]),
          durationMs: Math.round(performance.now() - started),
          failureKind: classifyFailure({
            code: cpRes.code,
            timedOut: cpRes.timedOut,
            aborted: cpRes.aborted,
            stdout: cpRes.stdout,
            stderr: cpRes.stderr,
          }),
          detail: "cp-failed",
          withheldBytes,
        };
      }

      const readRes = await readRemoteTempFile({
        runner,
        target,
        sessionId: mainSessionId,
        remoteRel,
        nodeBin,
        hasJsRuntime,
        apiRevision,
        timings: effectiveTimings,
      });
      const matched = readRes.exitCode === 0 && readRes.output.includes(payload);

      const rmRes = await removeRemoteTempFile({
        runner,
        target,
        sessionId: mainSessionId,
        entry: { path: remoteRel, os: target.os, relToHome: true },
        nodeBin,
        hasJsRuntime,
        apiRevision,
        timings: effectiveTimings,
      });
      const removed = rmRes.exitCode === 0 && rmRes.output.includes("REMOVED");
      if (removed) {
        tracker.removeTrackedRemoteTempPath(remoteRel);
      }

      const withheldBytes =
        recordRaw("operations.put.cp", "stderr", cpRes.stderr) +
        recordRaw("operations.put.read", "stderr", readRes.stderr) +
        recordRaw("operations.put.rm", "stderr", rmRes.stderr);
      const ok = matched && removed;
      return {
        status: ok ? "pass" : "fail",
        ok,
        command: formatCmd(target.rexHost, ["cp", "-s", "<session>", "<local>", ":<remote>"]),
        durationMs: Math.round(performance.now() - started),
        failureKind: ok ? null : "exit-nonzero",
        detail: ok ? "ok" : "failed",
        withheldBytes,
        data: { copied: cpRes.code === 0, matched, cleaned: removed },
      };
    }, formatCmd(target.rexHost, ["cp", "-s", "<session>", "<local>", ":<remote>"]), recordRaw, "put");

    operations.open = await runOpSafe(async (started) => {
      const variants = {};
      const createdWindows = [];
      const createdSessions = [];
      let withheldBytes = 0;

      const inspectActiveWindow = async () => {
        const res = await runner.run(rexArgs(target.rexHost, ["session", "inspect", mainSessionId, "--json"]), {
          timeoutMs: effectiveTimings.commandTimeoutMs,
        });
        if (res.stderr) withheldBytes += recordRaw("operations.open.inspect", "stderr", res.stderr);
        if (!isCommandOk(res)) return { ok: false, json: null, activeWindowId: null };
        const json = tryParseJson(res.stdout);
        return { ok: Boolean(json), json, activeWindowId: json?.active_window_id ?? null };
      };

      try {
        const w1Label = tracker.name("win-1");
        const w1Res = await runner.run(
          rexArgs(target.rexHost, ["window", "new", "-s", mainSessionId, w1Label, "--focus=true", "--json"]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        if (w1Res.stderr) withheldBytes += recordRaw("operations.open.w1", "stderr", w1Res.stderr);
        const w1Json = tryParseJson(w1Res.stdout);
        const w1Id = w1Json?.window_id ?? w1Json?.id ?? null;
        if (w1Id) createdWindows.push(w1Id);

        const insp1 = await inspectActiveWindow();
        let w1Blocks = extractWindowBlockList(w1Json?.window ?? w1Json);
        if (w1Blocks === null && w1Id && insp1.ok) {
          const foundWin = (extractLiveWindowsList(insp1.json) ?? []).find((w) => (w?.window_id ?? w?.id) === w1Id);
          w1Blocks = extractWindowBlockList(foundWin);
        }
        variants.windowOnePaneFocus = Boolean(
          isCommandOk(w1Res) &&
            w1Id &&
            Array.isArray(w1Blocks) &&
            w1Blocks.length === 1 &&
            insp1.ok &&
            insp1.activeWindowId === w1Id,
        );

        const baselineBeforeWBg = insp1.ok ? insp1.activeWindowId : null;
        const wBgLabel = tracker.name("win-bg");
        const wBgRes = await runner.run(
          rexArgs(target.rexHost, ["window", "new", "-s", mainSessionId, wBgLabel, "--focus=false", "--json"]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        if (wBgRes.stderr) withheldBytes += recordRaw("operations.open.wBg", "stderr", wBgRes.stderr);
        const wBgJson = tryParseJson(wBgRes.stdout);
        const wBgId = wBgJson?.window_id ?? wBgJson?.id ?? null;
        if (wBgId) createdWindows.push(wBgId);

        const inspBg = await inspectActiveWindow();
        let wBgBlocks = extractWindowBlockList(wBgJson?.window ?? wBgJson);
        if (wBgBlocks === null && wBgId && inspBg.ok) {
          const foundWin = (extractLiveWindowsList(inspBg.json) ?? []).find((w) => (w?.window_id ?? w?.id) === wBgId);
          wBgBlocks = extractWindowBlockList(foundWin);
        }
        variants.windowOnePaneBg = Boolean(
          isCommandOk(wBgRes) &&
            wBgId &&
            Array.isArray(wBgBlocks) &&
            wBgBlocks.length === 1 &&
            baselineBeforeWBg !== null &&
            inspBg.ok &&
            inspBg.activeWindowId === baselineBeforeWBg &&
            inspBg.activeWindowId !== wBgId,
        );

        const twoPaneLayout = {
          split: {
            direction: "horizontal",
            ratio: 0.5,
            before: { block: { flavor: "com.superlogical.terminal.shell" } },
            after: { block: { flavor: "com.superlogical.terminal.shell" } },
          },
        };

        const w2FocusLabel = tracker.name("win-2p-fg");
        const w2FocusRes = await runner.run(
          rexArgs(target.rexHost, [
            "api",
            "call",
            "-s",
            mainSessionId,
            "session.new_window",
            JSON.stringify({ window_label: w2FocusLabel, focus: true, layout: twoPaneLayout }),
          ]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        if (w2FocusRes.stderr) withheldBytes += recordRaw("operations.open.w2Focus", "stderr", w2FocusRes.stderr);
        const w2FocusJson = tryParseJson(w2FocusRes.stdout);
        const w2FocusId = w2FocusJson?.window_id ?? w2FocusJson?.window?.window_id ?? null;
        if (w2FocusId) createdWindows.push(w2FocusId);
        const insp2Focus = await inspectActiveWindow();
        let w2FocusBlocks = extractWindowBlockList(w2FocusJson?.window ?? w2FocusJson);
        if (w2FocusBlocks === null && w2FocusId && insp2Focus.ok) {
          const foundWin = (extractLiveWindowsList(insp2Focus.json) ?? []).find(
            (w) => (w?.window_id ?? w?.id) === w2FocusId,
          );
          w2FocusBlocks = extractWindowBlockList(foundWin);
        }
        variants.windowTwoPanesFocus = Boolean(
          isCommandOk(w2FocusRes) &&
            w2FocusId &&
            Array.isArray(w2FocusBlocks) &&
            w2FocusBlocks.length === 2 &&
            insp2Focus.ok &&
            insp2Focus.activeWindowId === w2FocusId,
        );

        const baselineBeforeW2Bg = insp2Focus.ok ? insp2Focus.activeWindowId : null;
        const w2BgLabel = tracker.name("win-2p-bg");
        const w2BgRes = await runner.run(
          rexArgs(target.rexHost, [
            "api",
            "call",
            "-s",
            mainSessionId,
            "session.new_window",
            JSON.stringify({ window_label: w2BgLabel, focus: false, layout: twoPaneLayout }),
          ]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        if (w2BgRes.stderr) withheldBytes += recordRaw("operations.open.w2Bg", "stderr", w2BgRes.stderr);
        const w2BgJson = tryParseJson(w2BgRes.stdout);
        const w2BgId = w2BgJson?.window_id ?? w2BgJson?.window?.window_id ?? null;
        if (w2BgId) createdWindows.push(w2BgId);
        const insp2Bg = await inspectActiveWindow();
        let w2BgBlocks = extractWindowBlockList(w2BgJson?.window ?? w2BgJson);
        if (w2BgBlocks === null && w2BgId && insp2Bg.ok) {
          const foundWin = (extractLiveWindowsList(insp2Bg.json) ?? []).find((w) => (w?.window_id ?? w?.id) === w2BgId);
          w2BgBlocks = extractWindowBlockList(foundWin);
        }
        variants.windowTwoPanesBg = Boolean(
          isCommandOk(w2BgRes) &&
            w2BgId &&
            Array.isArray(w2BgBlocks) &&
            w2BgBlocks.length === 2 &&
            baselineBeforeW2Bg !== null &&
            insp2Bg.ok &&
            insp2Bg.activeWindowId === baselineBeforeW2Bg &&
            insp2Bg.activeWindowId !== w2BgId,
        );

        const prevActiveBeforeSessions = insp2Bg.ok ? insp2Bg.activeWindowId : null;
        const hasAnyLocation = (loc) => Boolean(loc && (loc.sessionId || loc.windowId || loc.blockId));
        const hasCompleteLocation = (loc) =>
          Boolean(loc && loc.sessionId && loc.windowId && loc.blockId);
        const sameLocation = (a, b) =>
          Boolean(
            a &&
              b &&
              a.sessionId === b.sessionId &&
              a.windowId === b.windowId &&
              a.blockId === b.blockId,
          );
        const readCallerWhoami = async () => {
          const res = await runner.run(rexArgs(target.rexHost, ["whoami", "--json"]), {
            timeoutMs: effectiveTimings.commandTimeoutMs,
          });
          if (res.stderr) withheldBytes += recordRaw("operations.open.whoami", "stderr", res.stderr);
          const json = isCommandOk(res) ? tryParseJson(res.stdout) : null;
          if (!json) return { ok: false, sessionId: null, windowId: null, blockId: null };
          const fields = extractWhoamiFields(json);
          return {
            ok: true,
            sessionId: fields.sessionId,
            windowId: fields.windowId,
            blockId: fields.blockId,
          };
        };

        const expectCallerLocation = hasAnyLocation(whoami);
        const beforeS1Whoami = prevActiveBeforeSessions !== null ? await readCallerWhoami() : null;

        const evaluateSessionSideEffects = ({
          createdSessionId,
          beforeActive,
          beforeWhoami,
          afterWhoami,
          afterInsp,
          anchorWhoami = null,
        }) => {
          if (
            prevActiveBeforeSessions === null ||
            beforeActive === null ||
            !beforeWhoami?.ok ||
            !afterWhoami?.ok ||
            !afterInsp?.ok
          ) {
            return { ok: false, callerComplete: false };
          }
          const activeWinUnchanged =
            afterInsp.activeWindowId === beforeActive &&
            afterInsp.activeWindowId === prevActiveBeforeSessions;
          if (expectCallerLocation) {
            const callerComplete =
              hasCompleteLocation(beforeWhoami) && hasCompleteLocation(afterWhoami);
            const anchorMatches =
              !anchorWhoami ||
              (anchorWhoami.ok &&
                hasCompleteLocation(anchorWhoami) &&
                sameLocation(anchorWhoami, afterWhoami));
            const callerUnchanged =
              callerComplete &&
              sameLocation(beforeWhoami, afterWhoami) &&
              anchorMatches &&
              afterWhoami.sessionId !== createdSessionId;
            return { ok: callerUnchanged && activeWinUnchanged, callerComplete };
          }
          const callerAbsent = !hasAnyLocation(beforeWhoami) && !hasAnyLocation(afterWhoami);
          return { ok: callerAbsent && activeWinUnchanged, callerComplete: false };
        };

        const s1Label = tracker.name("sess-1");
        const s1WinLabel = tracker.name("w1");
        const s1Res = await runner.run(
          rexArgs(target.rexHost, ["new", s1Label, "--window", s1WinLabel, "--json"]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        if (s1Res.stderr) withheldBytes += recordRaw("operations.open.s1", "stderr", s1Res.stderr);
        const s1Json = tryParseJson(s1Res.stdout);
        const s1Id = s1Json?.session_id ?? s1Json?.id ?? null;
        if (s1Id) {
          tracker.trackSession(s1Id, s1Label);
          createdSessions.push(s1Id);
        }
        const s1FirstWin = extractWindowsList(s1Json)[0];
        let s1Blocks = extractWindowBlockList(s1FirstWin);
        if (s1Blocks === null && s1Id) {
          const inspS1Res = await runner.run(rexArgs(target.rexHost, ["session", "inspect", s1Id, "--json"]), {
            timeoutMs: effectiveTimings.commandTimeoutMs,
          });
          if (inspS1Res.stderr) withheldBytes += recordRaw("operations.open.s1Inspect", "stderr", inspS1Res.stderr);
          const inspS1 = isCommandOk(inspS1Res) ? tryParseJson(inspS1Res.stdout) : null;
          s1Blocks = extractWindowBlockList((extractLiveWindowsList(inspS1) ?? [])[0]);
        }
        let afterS1Whoami = null;
        let afterS1Insp = null;
        let s1Check = { ok: false, callerComplete: false };
        if (prevActiveBeforeSessions !== null && isCommandOk(s1Res) && s1Id) {
          [afterS1Whoami, afterS1Insp] = await Promise.all([readCallerWhoami(), inspectActiveWindow()]);
          s1Check = evaluateSessionSideEffects({
            createdSessionId: s1Id,
            beforeActive: prevActiveBeforeSessions,
            beforeWhoami: beforeS1Whoami,
            afterWhoami: afterS1Whoami,
            afterInsp: afterS1Insp,
          });
        }
        variants.sessionOnePaneCreated = Boolean(
          s1Check.ok && Array.isArray(s1Blocks) && s1Blocks.length === 1,
        );

        let beforeS2Whoami = null;
        let beforeS2Active = null;
        const s1PostReadLost =
          (afterS1Whoami !== null && !afterS1Whoami.ok) ||
          (afterS1Insp !== null && !afterS1Insp.ok);
        if (prevActiveBeforeSessions !== null && !s1PostReadLost) {
          const [freshWhoami, freshInsp] = await Promise.all([
            readCallerWhoami(),
            inspectActiveWindow(),
          ]);
          beforeS2Whoami = freshWhoami.ok ? freshWhoami : null;
          beforeS2Active = freshInsp.ok ? freshInsp.activeWindowId : null;
        }

        const s2Label = tracker.name("sess-2p");
        const s2WinLabel = tracker.name("w2p");
        const s2Res = await runner.run(
          rexArgs(target.rexHost, [
            "api",
            "call",
            "session.create",
            JSON.stringify({
              label: s2Label,
              initial_windows: [{ window_label: s2WinLabel, layout: twoPaneLayout }],
            }),
          ]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        if (s2Res.stderr) withheldBytes += recordRaw("operations.open.s2", "stderr", s2Res.stderr);
        const s2Json = tryParseJson(s2Res.stdout);
        const s2Id = s2Json?.session_id ?? s2Json?.id ?? null;
        if (s2Id) {
          tracker.trackSession(s2Id, s2Label);
          createdSessions.push(s2Id);
        }
        const s2FirstWin = extractWindowsList(s2Json)[0];
        let s2Blocks = extractWindowBlockList(s2FirstWin);
        if (s2Blocks === null && s2Id) {
          const inspS2Res = await runner.run(rexArgs(target.rexHost, ["session", "inspect", s2Id, "--json"]), {
            timeoutMs: effectiveTimings.commandTimeoutMs,
          });
          if (inspS2Res.stderr) withheldBytes += recordRaw("operations.open.s2Inspect", "stderr", inspS2Res.stderr);
          const inspS2 = isCommandOk(inspS2Res) ? tryParseJson(inspS2Res.stdout) : null;
          s2Blocks = extractWindowBlockList((extractLiveWindowsList(inspS2) ?? [])[0]);
        }
        let s2Check = { ok: false, callerComplete: false };
        if (
          prevActiveBeforeSessions !== null &&
          beforeS2Active !== null &&
          beforeS2Whoami?.ok &&
          isCommandOk(s2Res) &&
          s2Id
        ) {
          const [afterS2Whoami, afterS2Insp] = await Promise.all([
            readCallerWhoami(),
            inspectActiveWindow(),
          ]);
          s2Check = evaluateSessionSideEffects({
            createdSessionId: s2Id,
            beforeActive: beforeS2Active,
            beforeWhoami: beforeS2Whoami,
            afterWhoami: afterS2Whoami,
            afterInsp: afterS2Insp,
            anchorWhoami: beforeS1Whoami,
          });
        }
        variants.sessionTwoPanesCreated = Boolean(
          s2Check.ok && Array.isArray(s2Blocks) && s2Blocks.length === 2,
        );

        const callerLocationChecked = Boolean(
          expectCallerLocation && s1Check.callerComplete && s2Check.callerComplete,
        );

        const allOk = Object.values(variants).every(Boolean);
        return {
          status: allOk ? "pass" : "fail",
          ok: allOk,
          command: formatCmd(target.rexHost, ["window", "new", "..."]),
          durationMs: Math.round(performance.now() - started),
          failureKind: allOk ? null : "unknown",
          detail: allOk ? "ok" : "failed",
          withheldBytes,
          data: { ...variants, callerLocationChecked },
        };
      } finally {
        for (const wid of createdWindows) {
          await runner.run(rexArgs(target.rexHost, ["window", "close", "-s", mainSessionId, wid]), {
            timeoutMs: effectiveTimings.commandTimeoutMs,
          });
        }
        for (const sid of createdSessions) {
          const k = await runner.run(rexArgs(target.rexHost, ["kill", sid]), {
            timeoutMs: effectiveTimings.commandTimeoutMs,
          });
          if (k.code === 0) tracker.untrackSession(sid);
        }
      }
    }, formatCmd(target.rexHost, ["window", "new", "..."]), recordRaw, "open");

    operations.send = await runOpSafe(async (started) => {
      const echoScript =
        "const rl=require('readline').createInterface({input:process.stdin});" +
        "setTimeout(()=>process.exit(0),15000);" +
        "console.log('READY_SEND');" +
        "rl.on('line',l=>{console.log('ECHO:'+l);if(l.includes('PROBE_SEND_DONE'))process.exit(0);});";
      const createRes = await runner.run(
        rexArgs(target.rexHost, [
          "api",
          "call",
          "-s",
          mainSessionId,
          "session.new_block",
          JSON.stringify({
            flavor: "com.superlogical.terminal.shell",
            options: buildTerminalOptions({
              argv: [nodeBin, "-e", echoScript],
              shell: "none",
              keepOpen: true,
              apiRevision,
              os: target.os,
            }),
          }),
        ]),
        { timeoutMs: effectiveTimings.commandTimeoutMs },
      );
      let withheldBytes = recordRaw("operations.send.create", "stderr", createRes.stderr);
      const blockId = tryParseJson(createRes.stdout)?.block_id ?? null;
      if (!blockId) {
        withheldBytes += recordRaw("operations.send.create", "stdout", createRes.stdout);
        return {
          status: "fail",
          ok: false,
          command: formatCmd(target.rexHost, ["send", "-s", "<session>", "-b", "<block>", "--", "<text>"]),
          durationMs: Math.round(performance.now() - started),
          failureKind: classifyFailure({
            code: createRes.code,
            timedOut: createRes.timedOut,
            aborted: createRes.aborted,
            stdout: createRes.stdout,
            stderr: createRes.stderr,
            badReply: createRes.code === 0 && !blockId,
          }),
          detail: "block-create-failed",
          withheldBytes,
        };
      }

      try {
        await pollCaptureForMarker({
          runner,
          rexHost: target.rexHost,
          sessionId: mainSessionId,
          blockId,
          marker: "READY_SEND",
          timings: effectiveTimings,
          signal,
        });

        await runner.run(
          rexArgs(target.rexHost, ["send", "-s", mainSessionId, "-b", blockId, "--", "PROBE_TYPE_53"]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        await runner.run(
          rexArgs(target.rexHost, ["send-key", "-s", mainSessionId, "-b", blockId, translateKey("Enter")]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );

        const pasteEvent = {
          block_id: blockId,
          event: { type: "paste", payload: { text: "PROBE_PASTE_53" } },
        };
        const pasteRes = await runner.run(
          rexArgs(target.rexHost, ["api", "call", "-s", mainSessionId, "block.event", JSON.stringify(pasteEvent)]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        if (pasteRes.stderr) withheldBytes += recordRaw("operations.send.paste", "stderr", pasteRes.stderr);
        await runner.run(
          rexArgs(target.rexHost, ["send-key", "-s", mainSessionId, "-b", blockId, translateKey("Enter")]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );

        await runner.run(
          rexArgs(target.rexHost, ["send", "-s", mainSessionId, "-b", blockId, "--", "PROBE_SEND_DONE"]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        await runner.run(
          rexArgs(target.rexHost, ["send-key", "-s", mainSessionId, "-b", blockId, translateKey("Enter")]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );

        const cap = await pollCaptureForMarker({
          runner,
          rexHost: target.rexHost,
          sessionId: mainSessionId,
          blockId,
          marker: "ECHO:PROBE_SEND_DONE",
          timings: effectiveTimings,
          signal,
        });
        const typeOk = cap.output.includes("ECHO:PROBE_TYPE_53");
        const pasteOk = pasteRes.code === 0 && cap.output.includes("ECHO:PROBE_PASTE_53");
        const ok = typeOk && pasteOk;

        return {
          status: ok ? "pass" : "fail",
          ok,
          command: formatCmd(target.rexHost, ["send", "-s", "<session>", "-b", "<block>", "--", "<text>"]),
          durationMs: Math.round(performance.now() - started),
          failureKind: ok ? null : "unknown",
          detail: ok ? "ok" : "failed",
          withheldBytes,
          data: { type: typeOk, paste: pasteOk },
        };
      } finally {
        await runner.run(rexArgs(target.rexHost, ["block", "close", "-s", mainSessionId, blockId]), {
          timeoutMs: effectiveTimings.commandTimeoutMs,
        });
      }
    }, formatCmd(target.rexHost, ["send", "-s", "<session>", "-b", "<block>", "--", "<text>"]), recordRaw, "send");

    operations.keys = await runOpSafe(async (started) => {
      const sigScript =
        "process.on('SIGINT',()=>{console.log('GOT_SIGINT');process.exit(0);});" +
        "console.log('READY_KEYS');" +
        "setInterval(()=>{},1000);" +
        "setTimeout(()=>process.exit(2),15000);";
      const createRes = await runner.run(
        rexArgs(target.rexHost, [
          "api",
          "call",
          "-s",
          mainSessionId,
          "session.new_block",
          JSON.stringify({
            flavor: "com.superlogical.terminal.shell",
            options: buildTerminalOptions({
              argv: [nodeBin, "-e", sigScript],
              shell: "none",
              keepOpen: true,
              apiRevision,
              os: target.os,
            }),
          }),
        ]),
        { timeoutMs: effectiveTimings.commandTimeoutMs },
      );
      let withheldBytes = recordRaw("operations.keys.create", "stderr", createRes.stderr);
      const blockId = tryParseJson(createRes.stdout)?.block_id ?? null;
      if (!blockId) {
        withheldBytes += recordRaw("operations.keys.create", "stdout", createRes.stdout);
        return {
          status: "fail",
          ok: false,
          command: formatCmd(target.rexHost, ["send-key", "-s", "<session>", "-b", "<block>", "ctrl+c"]),
          durationMs: Math.round(performance.now() - started),
          failureKind: classifyFailure({
            code: createRes.code,
            timedOut: createRes.timedOut,
            aborted: createRes.aborted,
            stdout: createRes.stdout,
            stderr: createRes.stderr,
            badReply: createRes.code === 0 && !blockId,
          }),
          detail: "block-create-failed",
          withheldBytes,
        };
      }

      try {
        await pollCaptureForMarker({
          runner,
          rexHost: target.rexHost,
          sessionId: mainSessionId,
          blockId,
          marker: "READY_KEYS",
          timings: effectiveTimings,
          signal,
        });

        const syntaxRes = await runner.run(
          rexArgs(target.rexHost, [
            "send-key",
            "-s",
            mainSessionId,
            "-b",
            blockId,
            translateKey("Enter"),
            translateKey("Escape"),
            translateKey("BSpace"),
          ]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        if (syntaxRes.stderr) withheldBytes += recordRaw("operations.keys.syntax", "stderr", syntaxRes.stderr);
        const syntaxOk = syntaxRes.code === 0;

        const ctrlCRes = await runner.run(
          rexArgs(target.rexHost, ["send-key", "-s", mainSessionId, "-b", blockId, translateKey("C-c")]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        if (ctrlCRes.stderr) withheldBytes += recordRaw("operations.keys.ctrlC", "stderr", ctrlCRes.stderr);

        const waitRes = await runner.run(
          rexArgs(target.rexHost, ["wait", "-s", mainSessionId, blockId, "--for", "10s", "--json"]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        if (waitRes.stderr) withheldBytes += recordRaw("operations.keys.wait", "stderr", waitRes.stderr);
        const capRes = await runner.run(
          rexArgs(target.rexHost, ["capture", "-s", mainSessionId, "-b", blockId, "--trim", "--unwrap"]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        if (capRes.stderr) withheldBytes += recordRaw("operations.keys.capture", "stderr", capRes.stderr);
        const capText = stripAnsi(capRes.stdout);
        const waitJson = tryParseJson(waitRes.stdout);
        const rawExitCode = waitJson?.exit_code ?? waitJson?.payload?.exit_code ?? null;
        const exitCode =
          typeof rawExitCode === "number" && Number.isFinite(rawExitCode) ? rawExitCode : null;
        if (rawExitCode !== null && exitCode === null) {
          withheldBytes += recordRaw("operations.keys.wait", "exit_code", String(rawExitCode));
        }
        const isWinCtrlC = target.os === "windows" && (exitCode === 3221225786 || exitCode === -1073741510);
        const sigintOk =
          ctrlCRes.code === 0 && (capText.includes("GOT_SIGINT") || exitCode === 0 || exitCode === 130 || isWinCtrlC);
        const ok = syntaxOk && sigintOk;

        return {
          status: ok ? "pass" : "fail",
          ok,
          command: formatCmd(target.rexHost, ["send-key", "-s", "<session>", "-b", "<block>", "ctrl+c"]),
          durationMs: Math.round(performance.now() - started),
          failureKind: ok ? null : "unknown",
          detail: ok ? "ok" : "failed",
          withheldBytes,
          data: { ctrlC: sigintOk, syntax: syntaxOk, exitCode },
        };
      } finally {
        await runner.run(rexArgs(target.rexHost, ["block", "close", "-s", mainSessionId, blockId]), {
          timeoutMs: effectiveTimings.commandTimeoutMs,
        });
      }
    }, formatCmd(target.rexHost, ["send-key", "-s", "<session>", "-b", "<block>", "ctrl+c"]), recordRaw, "keys");

    operations.capture = await runOpSafe(async (started) => {
      const linesScript =
        "for(let i=1;i<=5;i++)console.log('PROBE_LINE_'+i);";
      const createRes = await runner.run(
        rexArgs(target.rexHost, [
          "api",
          "call",
          "-s",
          mainSessionId,
          "session.new_block",
          JSON.stringify({
            flavor: "com.superlogical.terminal.shell",
            options: buildTerminalOptions({
              argv: [nodeBin, "-e", linesScript],
              shell: "none",
              keepOpen: true,
              apiRevision,
              os: target.os,
            }),
          }),
        ]),
        { timeoutMs: effectiveTimings.commandTimeoutMs },
      );
      let withheldBytes = recordRaw("operations.capture.create", "stderr", createRes.stderr);
      const blockId = tryParseJson(createRes.stdout)?.block_id ?? null;
      if (!blockId) {
        withheldBytes += recordRaw("operations.capture.create", "stdout", createRes.stdout);
        return {
          status: "fail",
          ok: false,
          command: formatCmd(target.rexHost, ["capture", "-s", "<session>", "-b", "<block>", "--trim", "--unwrap"]),
          durationMs: Math.round(performance.now() - started),
          failureKind: classifyFailure({
            code: createRes.code,
            timedOut: createRes.timedOut,
            aborted: createRes.aborted,
            stdout: createRes.stdout,
            stderr: createRes.stderr,
            badReply: createRes.code === 0 && !blockId,
          }),
          detail: "block-create-failed",
          withheldBytes,
        };
      }

      try {
        await runner.run(
          rexArgs(target.rexHost, ["wait", "-s", mainSessionId, blockId, "--for", "10s", "--json"]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        const cliCap = await runner.run(
          rexArgs(target.rexHost, ["capture", "-s", mainSessionId, "-b", blockId, "--trim", "--unwrap"]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        if (cliCap.stderr) withheldBytes += recordRaw("operations.capture.cli", "stderr", cliCap.stderr);
        const cliText = stripAnsi(cliCap.stdout);

        const methodCap = await callBlockMethod(
          runner,
          target.rexHost,
          mainSessionId,
          blockId,
          "format",
          { format: "text", trim: true, unwrap: true },
          effectiveTimings,
        );
        if (methodCap.stderr) withheldBytes += recordRaw("operations.capture.method", "stderr", methodCap.stderr);
        const methodText = stripAnsi(
          typeof methodCap.parsed === "string"
            ? methodCap.parsed
            : methodCap.parsed?.text ?? methodCap.parsed?.content ?? methodCap.stdout,
        );

        const expected = ["PROBE_LINE_1", "PROBE_LINE_2", "PROBE_LINE_3", "PROBE_LINE_4", "PROBE_LINE_5"];
        const cliOk = cliCap.code === 0 && expected.every((line) => cliText.includes(line));
        const methodOk = methodCap.code === 0 && expected.every((line) => methodText.includes(line));
        const ok = cliOk && methodOk;

        return {
          status: ok ? "pass" : "fail",
          ok,
          command: formatCmd(target.rexHost, ["capture", "-s", "<session>", "-b", "<block>", "--trim", "--unwrap"]),
          durationMs: Math.round(performance.now() - started),
          failureKind: ok ? null : "unknown",
          detail: ok ? "ok" : "failed",
          withheldBytes,
          data: { cliCapture: cliOk, blockFormat: methodOk },
        };
      } finally {
        await runner.run(rexArgs(target.rexHost, ["block", "close", "-s", mainSessionId, blockId]), {
          timeoutMs: effectiveTimings.commandTimeoutMs,
        });
      }
    }, formatCmd(target.rexHost, ["capture", "-s", "<session>", "-b", "<block>", "--trim", "--unwrap"]), recordRaw, "capture");

    operations.status = await runOpSafe(async (started) => {
      const expectedTitle = `probe-${issueNumber}-title`;
      const nodeBase = basename(nodeBin).toLowerCase().replace(/\.exe$/, "");
      const expectedApp = nodeBase === "bun" ? "bun" : hasJsRuntime ? "node" : "sh";
      const statusScript =
        "const rl=require('readline').createInterface({input:process.stdin});" +
        "setTimeout(()=>process.exit(0),90000);" +
        `process.stdout.write('\\x1b]0;${expectedTitle}\\x07');` +
        "process.stdout.write('\\x1b]7501;state=working:app=probe53\\x07');" +
        "console.log('STAGE_WORKING_1');" +
        "rl.on('line',l=>{" +
        "if(l.includes('REPEAT')){process.stdout.write('\\x1b]7501;state=working:app=probe53\\x07');console.log('STAGE_WORKING_2');}" +
        "else if(l.includes('BLOCKED')){process.stdout.write('\\x1b]7501;state=blocked:kind=question:app=probe53\\x07');console.log('STAGE_BLOCKED');}" +
        "else if(l.includes('DONE')){process.stdout.write('\\x1b]7501;state=done:app=probe53\\x07');console.log('STAGE_DONE');}" +
        "else if(l.includes('EXIT')){process.exit(0);}" +
        "});";

      const createRes = await runner.run(
        rexArgs(target.rexHost, [
          "api",
          "call",
          "-s",
          mainSessionId,
          "session.new_block",
          JSON.stringify({
            flavor: "com.superlogical.terminal.shell",
            options: buildTerminalOptions({
              argv: [nodeBin, "-e", statusScript],
              shell: "none",
              keepOpen: true,
              apiRevision,
              os: target.os,
            }),
          }),
        ]),
        { timeoutMs: effectiveTimings.commandTimeoutMs },
      );
      let withheldBytes = recordRaw("operations.status.create", "stderr", createRes.stderr);
      const blockId = tryParseJson(createRes.stdout)?.block_id ?? null;
      if (!blockId) {
        withheldBytes += recordRaw("operations.status.create", "stdout", createRes.stdout);
        return {
          status: "fail",
          ok: false,
          command: formatCmd(target.rexHost, ["block", "call", "-s", "<session>", "-b", "<block>", "com.superlogical.terminal.program_status"]),
          durationMs: Math.round(performance.now() - started),
          failureKind: classifyFailure({
            code: createRes.code,
            timedOut: createRes.timedOut,
            aborted: createRes.aborted,
            stdout: createRes.stdout,
            stderr: createRes.stderr,
            badReply: createRes.code === 0 && !blockId,
          }),
          detail: "block-create-failed",
          withheldBytes,
        };
      }

      try {
        await pollCaptureForMarker({
          runner,
          rexHost: target.rexHost,
          sessionId: mainSessionId,
          blockId,
          marker: "STAGE_WORKING_1",
          timings: effectiveTimings,
          signal,
        });

        const readObs = async () => {
          const [psRes, procRes, titleRes] = await Promise.all([
            callBlockMethod(runner, target.rexHost, mainSessionId, blockId, "com.superlogical.terminal.program_status", undefined, effectiveTimings),
            callBlockMethod(runner, target.rexHost, mainSessionId, blockId, "com.superlogical.terminal.process", undefined, effectiveTimings),
            callBlockMethod(runner, target.rexHost, mainSessionId, blockId, "com.superlogical.terminal.title", undefined, effectiveTimings),
          ]);
          if (psRes.stderr) withheldBytes += recordRaw("operations.status.program_status", "stderr", psRes.stderr);
          if (procRes.stderr) withheldBytes += recordRaw("operations.status.process", "stderr", procRes.stderr);
          if (titleRes.stderr) withheldBytes += recordRaw("operations.status.title", "stderr", titleRes.stderr);
          const records = Array.isArray(psRes.parsed)
            ? psRes.parsed
            : Array.isArray(psRes.parsed?.records)
              ? psRes.parsed.records
              : Array.isArray(psRes.parsed?.statuses)
                ? psRes.parsed.statuses
                : [];
          const fg = procRes.parsed?.foreground ?? null;
          const selected = selectProgramStatus(records, fg);
          const title =
            typeof titleRes.parsed === "string"
              ? titleRes.parsed
              : titleRes.parsed?.title ?? titleRes.parsed?.effective ?? null;
          return { selected, fg, proc: procRes.parsed, title, psRaw: psRes.parsed };
        };

        const obs1 = await readObs();
        const working1Ok = obs1.selected?.state === "working";
        const titleOk = typeof obs1.title === "string" && obs1.title.includes(expectedTitle);
        const titleWithheldBytes =
          typeof obs1.title === "string" ? recordRaw("operations.status.title", "observed", obs1.title) : 0;
        const appName = obs1.fg?.name ?? obs1.fg?.argv0 ?? obs1.fg?.script ?? null;
        const appOk = Boolean(appName);
        const appWithheldBytes =
          typeof appName === "string" ? recordRaw("operations.status.app", "observed", appName) : 0;
        withheldBytes += titleWithheldBytes + appWithheldBytes;

        await sleep(effectiveTimings.repeatStatusDelayMs, signal);
        await runner.run(rexArgs(target.rexHost, ["send", "-s", mainSessionId, "-b", blockId, "--", "REPEAT"]), {
          timeoutMs: effectiveTimings.commandTimeoutMs,
        });
        await runner.run(rexArgs(target.rexHost, ["send-key", "-s", mainSessionId, "-b", blockId, translateKey("Enter")]), {
          timeoutMs: effectiveTimings.commandTimeoutMs,
        });
        await pollCaptureForMarker({
          runner,
          rexHost: target.rexHost,
          sessionId: mainSessionId,
          blockId,
          marker: "STAGE_WORKING_2",
          timings: effectiveTimings,
          signal,
        });
        const obs2 = await readObs();
        const hasRepeatTimestamps = Boolean(obs1.selected?.updatedAt && obs2.selected?.updatedAt);
        const repeatMovesUpdatedAt = hasRepeatTimestamps
          ? obs1.selected.updatedAt !== obs2.selected.updatedAt
          : null;

        await sleep(effectiveTimings.typeStatusDelayMs, signal);
        await runner.run(rexArgs(target.rexHost, ["send", "-s", mainSessionId, "-b", blockId, "--", "x"]), {
          timeoutMs: effectiveTimings.commandTimeoutMs,
        });
        await sleep(effectiveTimings.afterTypeSettleMs, signal);
        const obsAfterType = await readObs();
        const hasTypeTimestamps = Boolean(obs2.selected?.updatedAt && obsAfterType.selected?.updatedAt);
        const typingMovesUpdatedAt = hasTypeTimestamps
          ? obs2.selected.updatedAt !== obsAfterType.selected.updatedAt
          : null;

        let tsWithheldBytes = 0;
        if (typeof obs1.selected?.updatedAt === "string") {
          tsWithheldBytes += recordRaw("operations.status.timestamps", "updatedAt1", obs1.selected.updatedAt);
        }
        if (typeof obs2.selected?.updatedAt === "string") {
          tsWithheldBytes += recordRaw("operations.status.timestamps", "updatedAt2", obs2.selected.updatedAt);
        }
        if (typeof obsAfterType.selected?.updatedAt === "string") {
          tsWithheldBytes += recordRaw("operations.status.timestamps", "updatedAtAfterType", obsAfterType.selected.updatedAt);
        }
        withheldBytes += tsWithheldBytes;

        await runner.run(rexArgs(target.rexHost, ["send", "-s", mainSessionId, "-b", blockId, "--", "BLOCKED"]), {
          timeoutMs: effectiveTimings.commandTimeoutMs,
        });
        await runner.run(rexArgs(target.rexHost, ["send-key", "-s", mainSessionId, "-b", blockId, translateKey("Enter")]), {
          timeoutMs: effectiveTimings.commandTimeoutMs,
        });
        await pollCaptureForMarker({
          runner,
          rexHost: target.rexHost,
          sessionId: mainSessionId,
          blockId,
          marker: "STAGE_BLOCKED",
          timings: effectiveTimings,
          signal,
        });
        const obsBlocked = await readObs();
        const blockedOk = obsBlocked.selected?.state === "blocked";

        await runner.run(rexArgs(target.rexHost, ["send", "-s", mainSessionId, "-b", blockId, "--", "DONE"]), {
          timeoutMs: effectiveTimings.commandTimeoutMs,
        });
        await runner.run(rexArgs(target.rexHost, ["send-key", "-s", mainSessionId, "-b", blockId, translateKey("Enter")]), {
          timeoutMs: effectiveTimings.commandTimeoutMs,
        });
        await pollCaptureForMarker({
          runner,
          rexHost: target.rexHost,
          sessionId: mainSessionId,
          blockId,
          marker: "STAGE_DONE",
          timings: effectiveTimings,
          signal,
        });
        const obsDone = await readObs();
        const doneOk = obsDone.selected?.state === "done";

        await runner.run(rexArgs(target.rexHost, ["send", "-s", mainSessionId, "-b", blockId, "--", "EXIT"]), {
          timeoutMs: effectiveTimings.commandTimeoutMs,
        });
        await runner.run(rexArgs(target.rexHost, ["send-key", "-s", mainSessionId, "-b", blockId, translateKey("Enter")]), {
          timeoutMs: effectiveTimings.commandTimeoutMs,
        });
        await runner.run(rexArgs(target.rexHost, ["wait", "-s", mainSessionId, blockId, "--for", "10s", "--json"]), {
          timeoutMs: effectiveTimings.commandTimeoutMs,
        });
        const afterExitProc = await callBlockMethod(
          runner,
          target.rexHost,
          mainSessionId,
          blockId,
          "com.superlogical.terminal.process",
          undefined,
          effectiveTimings,
        );
        const postExitSeen = Boolean(
          afterExitProc.parsed?.last_exit !== undefined || afterExitProc.parsed?.foreground === null,
        );

        const srvStatusRes = await runner.run(
          rexArgs(target.rexHost, ["api", "call", "server.status", "{}"]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        if (srvStatusRes.stderr) withheldBytes += recordRaw("operations.status.serverStatus", "stderr", srvStatusRes.stderr);
        const srvStatusJson = tryParseJson(srvStatusRes.stdout);
        let serverClockField = null;
        if (obs1.psRaw?.now || srvStatusJson?.now) {
          serverClockField = "now";
          withheldBytes += recordRaw(
            "operations.status.serverClock",
            "now",
            String(obs1.psRaw?.now ?? srvStatusJson?.now),
          );
        } else if (obs1.psRaw?.server_time || srvStatusJson?.server_time) {
          serverClockField = "server_time";
          withheldBytes += recordRaw(
            "operations.status.serverClock",
            "server_time",
            String(obs1.psRaw?.server_time ?? srvStatusJson?.server_time),
          );
        }

        const statesOk = working1Ok && blockedOk && doneOk;
        const timestampsPresent = hasRepeatTimestamps && hasTypeTimestamps;
        const ok = statesOk && titleOk && appOk && timestampsPresent;
        const status = ok ? "pass" : statesOk ? "partial" : "fail";

        return {
          status,
          ok,
          command: formatCmd(target.rexHost, [
            "block",
            "call",
            "-s",
            "<session>",
            "-b",
            "<block>",
            "com.superlogical.terminal.program_status",
          ]),
          durationMs: Math.round(performance.now() - started),
          failureKind: ok ? null : "unknown",
          detail: ok ? "ok" : status === "partial" ? "partial" : "failed",
          withheldBytes,
          data: {
            state: { working: working1Ok, blocked: blockedOk, done: doneOk },
            timestampsPresent,
            changedAtVsActiveAt: {
              timestampsPresent,
              repeatMovesUpdatedAt,
              typingMovesUpdatedAt,
              withheldBytes: tsWithheldBytes,
            },
            now: { serverClockField },
            title: { ok: titleOk, expected: expectedTitle, withheldBytes: titleWithheldBytes },
            app: { ok: appOk, expected: expectedApp, postExitSeen, withheldBytes: appWithheldBytes },
          },
        };
      } finally {
        await runner.run(rexArgs(target.rexHost, ["block", "close", "-s", mainSessionId, blockId]), {
          timeoutMs: effectiveTimings.commandTimeoutMs,
        });
      }
    }, formatCmd(target.rexHost, ["block", "call", "-s", "<session>", "-b", "<block>", "com.superlogical.terminal.program_status"]), recordRaw, "status");

    operations.watch = await runOpSafe(async (started) => {
      const streamArgs = rexArgs(target.rexHost, ["events", "-s", mainSessionId, "--json"]);
      const stream = runner.spawnStreaming(streamArgs, { env });
      const seenStates = [];
      let firstLatencyMs = null;
      let emitStart = null;
      let watchBlockId = null;
      let withheldBytes = 0;

      let resolveDone;
      const donePromise = new Promise((r) => {
        resolveDone = r;
      });

      stream.onLine((line) => {
        const evt = tryParseJson(line);
        if (!evt) return;
        const states = extractProgramStatusStatesFromEvent(evt);
        if (states.length > 0) {
          if (firstLatencyMs === null && emitStart !== null) {
            firstLatencyMs = Math.max(0, Math.round(performance.now() - emitStart));
          }
          for (const st of states) {
            if (typeof st === "string" && WATCH_STATES_SET.has(st)) {
              seenStates.push(st);
            } else {
              withheldBytes += recordRaw("operations.watch.event", "state", String(st));
              seenStates.push("unknown");
            }
          }
          if (seenStates.includes("working") && seenStates.includes("done")) {
            resolveDone(true);
          }
        }
      });

      try {
        const watchScript =
          "process.stdout.write('\\x1b]7501;state=working:app=probe53\\x07');" +
          "setTimeout(()=>{process.stdout.write('\\x1b]7501;state=done:app=probe53\\x07');setTimeout(()=>process.exit(0),150);},150);";
        emitStart = performance.now();
        const createRes = await runner.run(
          rexArgs(target.rexHost, [
            "api",
            "call",
            "-s",
            mainSessionId,
            "session.new_block",
            JSON.stringify({
              flavor: "com.superlogical.terminal.shell",
              options: buildTerminalOptions({
                argv: [nodeBin, "-e", watchScript],
                shell: "none",
                keepOpen: false,
                apiRevision,
                os: target.os,
              }),
            }),
          ]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        if (createRes.stderr) withheldBytes += recordRaw("operations.watch.create", "stderr", createRes.stderr);
        watchBlockId = tryParseJson(createRes.stdout)?.block_id ?? null;

        await Promise.race([
          donePromise,
          sleep(effectiveTimings.watchTimeoutMs, signal),
        ]);
      } finally {
        stream.kill();
        if (watchBlockId) {
          await runner.run(rexArgs(target.rexHost, ["block", "close", "-s", mainSessionId, watchBlockId]), {
            timeoutMs: effectiveTimings.commandTimeoutMs,
          });
        }
      }

      const ok = seenStates.includes("working") && seenStates.includes("done");
      const status = ok ? "pass" : seenStates.length > 0 ? "partial" : "fail";
      return {
        status,
        ok,
        command: formatCmd(target.rexHost, ["events", "-s", "<session>", "--json"]),
        durationMs: Math.round(performance.now() - started),
        failureKind: ok ? null : "timeout",
        detail: ok ? "ok" : status === "partial" ? "partial" : "failed",
        withheldBytes,
        data: { seenStates, latencyMs: firstLatencyMs },
      };
    }, formatCmd(target.rexHost, ["events", "-s", "<session>", "--json"]), recordRaw, "watch");

    operations.alive = await runOpSafe(async (started) => {
      const createRes = await runner.run(
        rexArgs(target.rexHost, [
          "api",
          "call",
          "-s",
          mainSessionId,
          "session.new_block",
          JSON.stringify({
            flavor: "com.superlogical.terminal.shell",
            options: buildTerminalOptions({
              argv: [nodeBin, "-e", "process.exit(0)"],
              shell: "none",
              keepOpen: true,
              apiRevision,
              os: target.os,
            }),
          }),
        ]),
        { timeoutMs: effectiveTimings.commandTimeoutMs },
      );
      let withheldBytes = recordRaw("operations.alive.create", "stderr", createRes.stderr);
      const blockId = tryParseJson(createRes.stdout)?.block_id ?? null;
      if (!blockId) {
        withheldBytes += recordRaw("operations.alive.create", "stdout", createRes.stdout);
        return {
          status: "fail",
          ok: false,
          command: formatCmd(target.rexHost, ["block", "inspect", "-s", "<session>", "<block>", "--json"]),
          durationMs: Math.round(performance.now() - started),
          failureKind: classifyFailure({
            code: createRes.code,
            timedOut: createRes.timedOut,
            aborted: createRes.aborted,
            stdout: createRes.stdout,
            stderr: createRes.stderr,
            badReply: createRes.code === 0 && !blockId,
          }),
          detail: "block-create-failed",
          withheldBytes,
        };
      }

      const beforeRes = await runner.run(
        rexArgs(target.rexHost, ["block", "inspect", "-s", mainSessionId, blockId, "--json"]),
        { timeoutMs: effectiveTimings.commandTimeoutMs },
      );
      await runner.run(
        rexArgs(target.rexHost, ["block", "close", "-s", mainSessionId, blockId]),
        { timeoutMs: effectiveTimings.commandTimeoutMs },
      );
      const afterRes = await runner.run(
        rexArgs(target.rexHost, ["block", "inspect", "-s", mainSessionId, blockId, "--json"]),
        { timeoutMs: effectiveTimings.commandTimeoutMs },
      );
      if (beforeRes.stderr) withheldBytes += recordRaw("operations.alive.before", "stderr", beforeRes.stderr);
      if (afterRes.stderr) withheldBytes += recordRaw("operations.alive.after", "stderr", afterRes.stderr);

      const aliveBefore = beforeRes.code === 0;
      const aliveAfter = afterRes.code === 0;
      const ok = aliveBefore && !aliveAfter;

      return {
        status: ok ? "pass" : "fail",
        ok,
        command: formatCmd(target.rexHost, ["block", "inspect", "-s", "<session>", "<block>", "--json"]),
        durationMs: Math.round(performance.now() - started),
        failureKind: ok ? null : "unknown",
        detail: ok ? "ok" : "failed",
        withheldBytes,
        data: { aliveBefore, aliveAfter },
      };
    }, formatCmd(target.rexHost, ["block", "inspect", "-s", "<session>", "<block>", "--json"]), recordRaw, "alive");

    operations.rename = await runOpSafe(async (started) => {
      let winId = null;
      let sessId = null;
      let withheldBytes = 0;
      try {
        const wOld = tracker.name("ren-w1");
        const wNew = tracker.name("ren-w2");
        const wRes = await runner.run(
          rexArgs(target.rexHost, ["window", "new", "-s", mainSessionId, wOld, "--focus=false", "--json"]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        if (wRes.stderr) withheldBytes += recordRaw("operations.rename.winNew", "stderr", wRes.stderr);
        winId = tryParseJson(wRes.stdout)?.window_id ?? null;
        if (winId) {
          const wr = await runner.run(
            rexArgs(target.rexHost, ["window", "rename", "-s", mainSessionId, winId, wNew]),
            { timeoutMs: effectiveTimings.commandTimeoutMs },
          );
          if (wr.stderr) withheldBytes += recordRaw("operations.rename.winRename", "stderr", wr.stderr);
        }
        const sInspRes = await runner.run(rexArgs(target.rexHost, ["session", "inspect", mainSessionId, "--json"]), {
          timeoutMs: effectiveTimings.commandTimeoutMs,
        });
        if (sInspRes.stderr) withheldBytes += recordRaw("operations.rename.inspect", "stderr", sInspRes.stderr);
        const sInsp = tryParseJson(sInspRes.stdout);
        const winRenamed = (extractLiveWindowsList(sInsp) ?? []).some(
          (w) => (w?.window_id ?? w?.id) === winId && (w?.label ?? w?.name) === wNew,
        );

        const sOld = tracker.name("ren-s1");
        const sNew = tracker.name("ren-s2");
        const sRes = await runner.run(rexArgs(target.rexHost, ["new", sOld, "--json"]), {
          timeoutMs: effectiveTimings.commandTimeoutMs,
        });
        if (sRes.stderr) withheldBytes += recordRaw("operations.rename.sessNew", "stderr", sRes.stderr);
        sessId = tryParseJson(sRes.stdout)?.session_id ?? null;
        if (sessId) {
          tracker.trackSession(sessId, sOld);
          const sr = await runner.run(rexArgs(target.rexHost, ["session", "rename", sessId, sNew]), {
            timeoutMs: effectiveTimings.commandTimeoutMs,
          });
          if (sr.stderr) withheldBytes += recordRaw("operations.rename.sessRename", "stderr", sr.stderr);
          tracker.sessionLabels.set(sessId, sNew);
        }
        const lsRes = await runner.run(rexArgs(target.rexHost, ["ls", "--json"]), {
          timeoutMs: effectiveTimings.commandTimeoutMs,
        });
        if (lsRes.stderr) withheldBytes += recordRaw("operations.rename.ls", "stderr", lsRes.stderr);
        const lsList = extractSessionsList(tryParseJson(lsRes.stdout)) ?? [];
        const sessRenamed = lsList.some(
          (s) => (s?.session_id ?? s?.id) === sessId && (s?.label ?? s?.name) === sNew,
        );

        const ok = winRenamed && sessRenamed;
        return {
          status: ok ? "pass" : "fail",
          ok,
          command: formatCmd(target.rexHost, ["window", "rename", "..."]),
          durationMs: Math.round(performance.now() - started),
          failureKind: ok ? null : "unknown",
          detail: ok ? "ok" : "failed",
          withheldBytes,
          data: { windowRename: winRenamed, sessionRename: sessRenamed },
        };
      } finally {
        if (winId) {
          await runner.run(rexArgs(target.rexHost, ["window", "close", "-s", mainSessionId, winId]), {
            timeoutMs: effectiveTimings.commandTimeoutMs,
          });
        }
        if (sessId) {
          const k = await runner.run(rexArgs(target.rexHost, ["kill", sessId]), {
            timeoutMs: effectiveTimings.commandTimeoutMs,
          });
          if (k.code === 0) tracker.untrackSession(sessId);
        }
      }
    }, formatCmd(target.rexHost, ["window", "rename", "..."]), recordRaw, "rename");

    operations.focus = await runOpSafe(async (started) => {
      let winA = null;
      let winB = null;
      let withheldBytes = 0;
      try {
        const resA = await runner.run(
          rexArgs(target.rexHost, ["window", "new", "-s", mainSessionId, tracker.name("foc-a"), "--focus=true", "--json"]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        if (resA.stderr) withheldBytes += recordRaw("operations.focus.winA", "stderr", resA.stderr);
        winA = tryParseJson(resA.stdout)?.window_id ?? null;

        const resB = await runner.run(
          rexArgs(target.rexHost, ["window", "new", "-s", mainSessionId, tracker.name("foc-b"), "--focus=false", "--json"]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        if (resB.stderr) withheldBytes += recordRaw("operations.focus.winB", "stderr", resB.stderr);
        winB = tryParseJson(resB.stdout)?.window_id ?? null;

        const focusRes = await runner.run(
          rexArgs(target.rexHost, ["focus", "-s", mainSessionId, winB]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        if (focusRes.stderr) withheldBytes += recordRaw("operations.focus.focus", "stderr", focusRes.stderr);
        const inspRes = await runner.run(rexArgs(target.rexHost, ["session", "inspect", mainSessionId, "--json"]), {
          timeoutMs: effectiveTimings.commandTimeoutMs,
        });
        if (inspRes.stderr) withheldBytes += recordRaw("operations.focus.inspect", "stderr", inspRes.stderr);
        const insp = tryParseJson(inspRes.stdout);
        const ok = Boolean(winA && winB && focusRes.code === 0 && insp?.active_window_id === winB);
        return {
          status: ok ? "pass" : "fail",
          ok,
          command: formatCmd(target.rexHost, ["focus", "-s", "<session>", "<window>"]),
          durationMs: Math.round(performance.now() - started),
          failureKind: ok ? null : "unknown",
          detail: ok ? "ok" : "active-window-unchanged",
          withheldBytes,
        };
      } finally {
        for (const wid of [winB, winA].filter(Boolean)) {
          await runner.run(rexArgs(target.rexHost, ["window", "close", "-s", mainSessionId, wid]), {
            timeoutMs: effectiveTimings.commandTimeoutMs,
          });
        }
      }
    }, formatCmd(target.rexHost, ["focus", "-s", "<session>", "<window>"]), recordRaw, "focus");

    operations.close = await runOpSafe(async (started) => {
      let winId = null;
      let sessId = null;
      let withheldBytes = 0;
      try {
        const wRes = await runner.run(
          rexArgs(target.rexHost, ["window", "new", "-s", mainSessionId, tracker.name("cls-w"), "--focus=false", "--json"]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        if (wRes.stderr) withheldBytes += recordRaw("operations.close.winNew", "stderr", wRes.stderr);
        const wJson = tryParseJson(wRes.stdout);
        winId = wJson?.window_id ?? null;
        const origBlock = extractBlockIdsFromWindow(wJson)[0] ?? null;

        let paneCloseOk = false;
        if (winId && origBlock) {
          const spRes = await runner.run(
            rexArgs(target.rexHost, [
              "split",
              "-s",
              mainSessionId,
              "-b",
              origBlock,
              "--split=right",
              "--ratio",
              "40",
              "--focus=false",
              "--json",
            ]),
            { timeoutMs: effectiveTimings.commandTimeoutMs },
          );
          if (spRes.stderr) withheldBytes += recordRaw("operations.close.split", "stderr", spRes.stderr);
          const spJson = tryParseJson(spRes.stdout);
          const splitBlock = spJson?.block_ids?.[0] ?? spJson?.block_id ?? null;
          if (splitBlock) {
            const bcRes = await runner.run(rexArgs(target.rexHost, ["block", "close", "-s", mainSessionId, splitBlock]), {
              timeoutMs: effectiveTimings.commandTimeoutMs,
            });
            if (bcRes.stderr) withheldBytes += recordRaw("operations.close.blockClose", "stderr", bcRes.stderr);
            const origInspectRes = await runner.run(
              rexArgs(target.rexHost, ["block", "inspect", "-s", mainSessionId, origBlock, "--json"]),
              { timeoutMs: effectiveTimings.commandTimeoutMs },
            );
            const origAlive = isCommandOk(origInspectRes) && Boolean(tryParseJson(origInspectRes.stdout));
            const winInspectRes = await runner.run(
              rexArgs(target.rexHost, ["session", "inspect", mainSessionId, "--json"]),
              { timeoutMs: effectiveTimings.commandTimeoutMs },
            );
            if (winInspectRes.stderr) withheldBytes += recordRaw("operations.close.winInspect", "stderr", winInspectRes.stderr);
            const winInspectJson = isCommandOk(winInspectRes) ? tryParseJson(winInspectRes.stdout) : null;
            const liveWinList = winInspectJson ? extractLiveWindowsList(winInspectJson) : null;
            const targetWin = Array.isArray(liveWinList)
              ? liveWinList.find((w) => (w?.window_id ?? w?.id) === winId)
              : null;
            const winBlocks = targetWin ? extractWindowBlockList(targetWin) : null;
            const splitGone =
              isCommandOk(winInspectRes) &&
              Array.isArray(winBlocks) &&
              !winBlocks.includes(splitBlock) &&
              winBlocks.includes(origBlock);
            paneCloseOk = isCommandOk(bcRes) && splitGone && origAlive;
          }
        }

        let windowCloseOk = false;
        if (winId) {
          const wc = await runner.run(
            rexArgs(target.rexHost, ["window", "close", "-s", mainSessionId, winId]),
            { timeoutMs: effectiveTimings.commandTimeoutMs },
          );
          if (wc.stderr) withheldBytes += recordRaw("operations.close.winClose", "stderr", wc.stderr);
          const inspRes = await runner.run(rexArgs(target.rexHost, ["session", "inspect", mainSessionId, "--json"]), {
            timeoutMs: effectiveTimings.commandTimeoutMs,
          });
          if (inspRes.stderr) withheldBytes += recordRaw("operations.close.afterWinClose", "stderr", inspRes.stderr);
          const insp = isCommandOk(inspRes) ? tryParseJson(inspRes.stdout) : null;
          const inspWindows = insp ? extractLiveWindowsList(insp) : null;
          windowCloseOk =
            isCommandOk(wc) &&
            isCommandOk(inspRes) &&
            Array.isArray(inspWindows) &&
            !inspWindows.some((w) => (w?.window_id ?? w?.id) === winId);
          if (windowCloseOk) {
            winId = null;
          }
        }

        const sLabel = tracker.name("cls-s");
        const sRes = await runner.run(rexArgs(target.rexHost, ["new", sLabel, "--json"]), {
          timeoutMs: effectiveTimings.commandTimeoutMs,
        });
        if (sRes.stderr) withheldBytes += recordRaw("operations.close.sessNew", "stderr", sRes.stderr);
        sessId = tryParseJson(sRes.stdout)?.session_id ?? null;
        let sessionCloseOk = false;
        if (sessId) {
          tracker.trackSession(sessId, sLabel);
          const killRes = await runner.run(rexArgs(target.rexHost, ["kill", sessId]), {
            timeoutMs: effectiveTimings.commandTimeoutMs,
          });
          if (killRes.stderr) withheldBytes += recordRaw("operations.close.kill", "stderr", killRes.stderr);
          const lsRes = await runner.run(rexArgs(target.rexHost, ["ls", "--json"]), {
            timeoutMs: effectiveTimings.commandTimeoutMs,
          });
          if (lsRes.stderr) withheldBytes += recordRaw("operations.close.ls", "stderr", lsRes.stderr);
          const lsList = isCommandOk(lsRes) ? extractSessionsList(tryParseJson(lsRes.stdout)) : null;
          sessionCloseOk =
            isCommandOk(killRes) &&
            isCommandOk(lsRes) &&
            Array.isArray(lsList) &&
            !lsList.some((s) => (s?.session_id ?? s?.id) === sessId);
          if (sessionCloseOk) {
            tracker.untrackSession(sessId);
            sessId = null;
          }
        }

        const closeCmdLabel = target.rexHost
          ? "rex -S <host> block close / window close / kill"
          : "rex block close / window close / kill";
        const ok = paneCloseOk && windowCloseOk && sessionCloseOk;
        return {
          status: ok ? "pass" : "fail",
          ok,
          command: closeCmdLabel,
          durationMs: Math.round(performance.now() - started),
          failureKind: ok ? null : "unknown",
          detail: ok ? "ok" : "failed",
          withheldBytes,
          data: { pane: paneCloseOk, window: windowCloseOk, session: sessionCloseOk },
        };
      } finally {
        if (winId) {
          await runner.run(rexArgs(target.rexHost, ["window", "close", "-s", mainSessionId, winId]), {
            timeoutMs: effectiveTimings.commandTimeoutMs,
          });
        }
        if (sessId) {
          const k = await runner.run(rexArgs(target.rexHost, ["kill", sessId]), {
            timeoutMs: effectiveTimings.commandTimeoutMs,
          });
          if (isCommandOk(k)) tracker.untrackSession(sessId);
        }
      }
    }, target.rexHost ? "rex -S <host> block close / window close / kill" : "rex block close / window close / kill", recordRaw, "close");

    operations.isCurrent = await runOpSafe(async (started) => {
      const envBlock = target.rexHost === null && typeof env?.REX_BLOCK === "string" && env.REX_BLOCK.trim()
        ? env.REX_BLOCK.trim()
        : null;
      const callerBlock = whoami.blockId ?? null;
      const callerWindow = whoami.windowId ?? null;
      const callerSession = whoami.sessionId ?? null;
      const probeIsCurrent = callerSession !== null && callerSession === mainSessionId;
      let withheldBytes = 0;

      if (target.rexHost !== null) {
        const ok = callerSession === null && callerWindow === null && callerBlock === null && !probeIsCurrent;
        return {
          status: ok ? "pass" : "fail",
          ok,
          command: whoamiCmd,
          durationMs: Math.round(performance.now() - started),
          failureKind: ok ? null : "unknown",
          detail: ok ? "ok" : "failed",
          withheldBytes,
          data: {
            insideRex: false,
            envRexBlockSet: false,
            ownIsCurrent: false,
            liveBlockVerified: false,
            probeIsCurrent,
          },
        };
      }

      if (envBlock) {
        let liveBlockVerified = false;
        if (callerSession && callerBlock) {
          const inspRes = await runner.run(
            rexArgs(null, ["block", "inspect", "-s", callerSession, callerBlock, "--json"]),
            { timeoutMs: effectiveTimings.commandTimeoutMs },
          );
          if (inspRes.stderr) withheldBytes += recordRaw("operations.isCurrent.inspect", "stderr", inspRes.stderr);
          liveBlockVerified = isCommandOk(inspRes) && Boolean(tryParseJson(inspRes.stdout));
        }
        const envMatches = callerBlock !== null && callerBlock === envBlock;
        const ownIsCurrent = Boolean(callerSession && envMatches && liveBlockVerified);
        const ok = ownIsCurrent && !probeIsCurrent;
        return {
          status: ok ? "pass" : "fail",
          ok,
          command: whoamiCmd,
          durationMs: Math.round(performance.now() - started),
          failureKind: ok ? null : "unknown",
          detail: ok ? "ok" : "failed",
          withheldBytes,
          data: {
            insideRex: true,
            envRexBlockSet: true,
            ownIsCurrent,
            liveBlockVerified,
            probeIsCurrent,
          },
        };
      }

      let liveBlockVerified = false;
      if (callerSession && callerBlock) {
        const inspRes = await runner.run(
          rexArgs(null, ["block", "inspect", "-s", callerSession, callerBlock, "--json"]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        if (inspRes.stderr) withheldBytes += recordRaw("operations.isCurrent.inspect", "stderr", inspRes.stderr);
        liveBlockVerified = isCommandOk(inspRes) && Boolean(tryParseJson(inspRes.stdout));
      }
      const insideRex = Boolean(callerSession || callerWindow || callerBlock);
      const ownIsCurrent = Boolean(callerSession && callerBlock && liveBlockVerified);
      const ok = !probeIsCurrent && (!insideRex || ownIsCurrent);
      return {
        status: ok ? "pass" : "fail",
        ok,
        command: whoamiCmd,
        durationMs: Math.round(performance.now() - started),
        failureKind: ok ? null : "unknown",
        detail: ok ? "ok" : "failed",
        withheldBytes,
        data: {
          insideRex,
          envRexBlockSet: false,
          ownIsCurrent,
          liveBlockVerified,
          probeIsCurrent,
        },
      };
    }, whoamiCmd, recordRaw, "isCurrent");

    operations.split = await runOpSafe(async (started) => {
      let winId = null;
      let withheldBytes = 0;
      try {
        const wRes = await runner.run(
          rexArgs(target.rexHost, ["window", "new", "-s", mainSessionId, tracker.name("spl-w"), "--focus=false", "--json"]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        if (wRes.stderr) withheldBytes += recordRaw("operations.split.winNew", "stderr", wRes.stderr);
        const wJson = tryParseJson(wRes.stdout);
        winId = wJson?.window_id ?? null;
        const origBlock = extractBlockIdsFromWindow(wJson)[0] ?? null;

        const spRes = await runner.run(
          rexArgs(target.rexHost, [
            "split",
            "-s",
            mainSessionId,
            "-b",
            origBlock,
            "--split=right",
            "--ratio",
            "40",
            "--focus=false",
            "--json",
          ]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        if (spRes.stderr) withheldBytes += recordRaw("operations.split.split", "stderr", spRes.stderr);
        const spJson = tryParseJson(spRes.stdout);
        const splitBlock = spJson?.block_ids?.[0] ?? spJson?.block_id ?? null;

        const inspRes = await runner.run(rexArgs(target.rexHost, ["session", "inspect", mainSessionId, "--json"]), {
          timeoutMs: effectiveTimings.commandTimeoutMs,
        });
        if (inspRes.stderr) withheldBytes += recordRaw("operations.split.inspect", "stderr", inspRes.stderr);
        const insp = tryParseJson(inspRes.stdout);
        const targetWin = (extractLiveWindowsList(insp) ?? []).find((w) => (w?.window_id ?? w?.id) === winId);
        const splitBlocks = extractWindowBlockList(targetWin);
        const twoBlocks = Array.isArray(splitBlocks) && splitBlocks.length === 2;

        let closeSplitOk = false;
        if (splitBlock) {
          await runner.run(rexArgs(target.rexHost, ["block", "close", "-s", mainSessionId, splitBlock]), {
            timeoutMs: effectiveTimings.commandTimeoutMs,
          });
          const origStillAlive =
            (
              await runner.run(rexArgs(target.rexHost, ["block", "inspect", "-s", mainSessionId, origBlock, "--json"]), {
                timeoutMs: effectiveTimings.commandTimeoutMs,
              })
            ).code === 0;
          const splitGone =
            (
              await runner.run(rexArgs(target.rexHost, ["block", "inspect", "-s", mainSessionId, splitBlock, "--json"]), {
                timeoutMs: effectiveTimings.commandTimeoutMs,
              })
            ).code !== 0;
          closeSplitOk = origStillAlive && splitGone;
        }

        const ok = Boolean(spRes.code === 0 && splitBlock && twoBlocks && closeSplitOk);
        return {
          status: ok ? "pass" : "fail",
          ok,
          command: formatCmd(target.rexHost, ["split", "-s", "<session>", "-b", "<block>", "--split=right", "--ratio", "40", "--focus=false", "--json"]),
          durationMs: Math.round(performance.now() - started),
          failureKind: ok ? null : "unknown",
          detail: ok ? "ok" : "failed",
          withheldBytes,
          data: { splitCreated: Boolean(splitBlock), twoBlocks, singlePaneClose: closeSplitOk },
        };
      } finally {
        if (winId) {
          await runner.run(rexArgs(target.rexHost, ["window", "close", "-s", mainSessionId, winId]), {
            timeoutMs: effectiveTimings.commandTimeoutMs,
          });
        }
      }
    }, formatCmd(target.rexHost, ["split", "-s", "<session>", "-b", "<block>", "--split=right", "--ratio", "40", "--focus=false", "--json"]), recordRaw, "split");

    operations.adopt = await runOpSafe(async (started) => {
      if (!preExistingSession) {
        return {
          status: "not_possible",
          ok: false,
          command: formatCmd(target.rexHost, ["ls", "--json"]),
          durationMs: Math.round(performance.now() - started),
          failureKind: null,
          detail: "no-pre-existing-session",
          withheldBytes: 0,
          data: { preExistingFound: false },
        };
      }
      let withheldBytes = 0;
      const existingId = preExistingSession.session_id ?? preExistingSession.id;
      const inspRes = await runner.run(
        rexArgs(target.rexHost, ["session", "inspect", existingId, "--json"]),
        { timeoutMs: effectiveTimings.commandTimeoutMs },
      );
      if (inspRes.stderr) withheldBytes += recordRaw("operations.adopt.inspect", "stderr", inspRes.stderr);
      const inspJson = tryParseJson(inspRes.stdout);
      const firstWin = (extractLiveWindowsList(inspJson) ?? [])[0];
      const existingWinId = firstWin?.window_id ?? firstWin?.id ?? null;
      const existingBlockId = extractBlockIdsFromWindow(firstWin)[0] ?? null;

      if (!existingBlockId && !existingWinId) {
        return {
          status: "partial",
          ok: false,
          command: formatCmd(target.rexHost, ["session", "inspect", "<existing>", "--json"]),
          durationMs: Math.round(performance.now() - started),
          failureKind: null,
          detail: "pre-existing-session-empty",
          withheldBytes,
        };
      }

      const targetNative = existingBlockId ?? existingWinId;
      const targetKind = existingBlockId ? "block" : "window";
      let resolved = false;
      let methodUsed = "target.resolve";
      const resolveRes = await runner.run(
        rexArgs(target.rexHost, [
          "api",
          "call",
          "target.resolve",
          JSON.stringify({
            kinds: [targetKind],
            queries: [targetNative],
            scope: { session: existingId },
          }),
        ]),
        { timeoutMs: effectiveTimings.commandTimeoutMs },
      );
      if (resolveRes.stderr) withheldBytes += recordRaw("operations.adopt.resolve", "stderr", resolveRes.stderr);
      const resolveHit = extractTargetResolveHit(tryParseJson(resolveRes.stdout));
      if (resolveRes.code === 0 && resolveHit && (resolveHit.block_id || resolveHit.window_id || resolveHit.id)) {
        resolved = true;
      } else if (existingBlockId) {
        methodUsed = "block inspect";
        const bi = await runner.run(
          rexArgs(target.rexHost, ["block", "inspect", "-s", existingId, existingBlockId, "--json"]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        if (bi.stderr) withheldBytes += recordRaw("operations.adopt.blockInspect", "stderr", bi.stderr);
        resolved = bi.code === 0 && Boolean(tryParseJson(bi.stdout));
      }

      const adoptCommand =
        methodUsed === "target.resolve"
          ? formatCmd(target.rexHost, ["api", "call", "target.resolve", "..."])
          : formatCmd(target.rexHost, ["block", "inspect", "-s", "<session>", "<block>", "--json"]);

      return {
        status: resolved ? "pass" : "fail",
        ok: resolved,
        command: adoptCommand,
        durationMs: Math.round(performance.now() - started),
        failureKind: resolved ? null : "unknown",
        detail: resolved ? "ok" : "failed",
        withheldBytes,
        data: { preExistingFound: true, resolved, methodUsed },
      };
    }, formatCmd(target.rexHost, ["api", "call", "target.resolve", "..."]), recordRaw, "adopt");

    operations.find = await runOpSafe(async (started) => {
      let ownWinId = null;
      let withheldBytes = 0;
      try {
        const ownWinLabel = tracker.name("find-w");
        const wRes = await runner.run(
          rexArgs(target.rexHost, ["window", "new", "-s", mainSessionId, ownWinLabel, "--focus=false", "--json"]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        if (wRes.stderr) withheldBytes += recordRaw("operations.find.winNew", "stderr", wRes.stderr);
        ownWinId = isCommandOk(wRes) ? tryParseJson(wRes.stdout)?.window_id ?? null : null;

        let ownSessionOk = false;
        let ownSessionUsedTR = false;
        const trSess = await runner.run(
          rexArgs(target.rexHost, [
            "api",
            "call",
            "target.resolve",
            JSON.stringify({ kinds: ["session"], queries: [mainLabel] }),
          ]),
          { timeoutMs: effectiveTimings.commandTimeoutMs },
        );
        if (trSess.stderr) withheldBytes += recordRaw("operations.find.trSess", "stderr", trSess.stderr);
        const trSessHit = isCommandOk(trSess) ? extractTargetResolveHit(tryParseJson(trSess.stdout)) : null;
        if (trSessHit && (trSessHit.session_id === mainSessionId || trSessHit.id === mainSessionId)) {
          ownSessionOk = true;
          ownSessionUsedTR = true;
        } else {
          const lsRes = await runner.run(rexArgs(target.rexHost, ["ls", "--json"]), {
            timeoutMs: effectiveTimings.commandTimeoutMs,
          });
          if (lsRes.stderr) withheldBytes += recordRaw("operations.find.lsSess", "stderr", lsRes.stderr);
          const lsList = isCommandOk(lsRes) ? extractSessionsList(tryParseJson(lsRes.stdout)) : null;
          ownSessionOk =
            Array.isArray(lsList) &&
            lsList.some((s) => (s?.label ?? s?.name) === mainLabel && (s?.session_id ?? s?.id) === mainSessionId);
        }

        let ownWindowOk = false;
        let ownWindowUsedTR = false;
        if (ownWinId) {
          const trWin = await runner.run(
            rexArgs(target.rexHost, [
              "api",
              "call",
              "target.resolve",
              JSON.stringify({ kinds: ["window"], queries: [ownWinLabel], scope: { session: mainSessionId } }),
            ]),
            { timeoutMs: effectiveTimings.commandTimeoutMs },
          );
          if (trWin.stderr) withheldBytes += recordRaw("operations.find.trWin", "stderr", trWin.stderr);
          const trWinHit = isCommandOk(trWin) ? extractTargetResolveHit(tryParseJson(trWin.stdout)) : null;
          if (trWinHit && (trWinHit.window_id === ownWinId || trWinHit.id === ownWinId)) {
            ownWindowOk = true;
            ownWindowUsedTR = true;
          } else {
            const inspRes = await runner.run(rexArgs(target.rexHost, ["session", "inspect", mainSessionId, "--json"]), {
              timeoutMs: effectiveTimings.commandTimeoutMs,
            });
            if (inspRes.stderr) withheldBytes += recordRaw("operations.find.inspOwnWin", "stderr", inspRes.stderr);
            const insp = isCommandOk(inspRes) ? tryParseJson(inspRes.stdout) : null;
            ownWindowOk =
              insp !== null &&
              (extractLiveWindowsList(insp) ?? []).some(
                (w) => (w?.label ?? w?.name) === ownWinLabel && (w?.window_id ?? w?.id) === ownWinId,
              );
          }
        }

        let preExistingSessionChecked = false;
        let preExistingSessionOk = false;
        let preExistingSessionUsedTR = false;
        const preLabel = preExistingSession?.label ?? preExistingSession?.name ?? "";
        const preId = preExistingSession?.session_id ?? preExistingSession?.id ?? null;
        if (preLabel && preId) {
          preExistingSessionChecked = true;
          const trPre = await runner.run(
            rexArgs(target.rexHost, [
              "api",
              "call",
              "target.resolve",
              JSON.stringify({ kinds: ["session"], queries: [preLabel] }),
            ]),
            { timeoutMs: effectiveTimings.commandTimeoutMs },
          );
          if (trPre.stderr) withheldBytes += recordRaw("operations.find.trPreSess", "stderr", trPre.stderr);
          const trPreHit = isCommandOk(trPre) ? extractTargetResolveHit(tryParseJson(trPre.stdout)) : null;
          if (trPreHit && (trPreHit.session_id === preId || trPreHit.id === preId)) {
            preExistingSessionOk = true;
            preExistingSessionUsedTR = true;
          } else {
            const lsRes = await runner.run(rexArgs(target.rexHost, ["ls", "--json"]), {
              timeoutMs: effectiveTimings.commandTimeoutMs,
            });
            if (lsRes.stderr) withheldBytes += recordRaw("operations.find.lsPreSess", "stderr", lsRes.stderr);
            const lsList = isCommandOk(lsRes) ? extractSessionsList(tryParseJson(lsRes.stdout)) : null;
            preExistingSessionOk =
              Array.isArray(lsList) &&
              lsList.some((s) => (s?.label ?? s?.name) === preLabel && (s?.session_id ?? s?.id) === preId);
          }
        }

        let preExistingWindowChecked = false;
        let preExistingWindowOk = false;
        let preExistingWindowUsedTR = false;
        let preExistingWindowDiscoveryFailed = !initialLsOk;
        let foreignWin = null;
        for (const sess of initialSessions) {
          const sid = sess?.session_id ?? sess?.id ?? null;
          const slabel = sess?.label ?? sess?.name ?? "";
          if (!sid || slabel.startsWith(tracker.issuePrefix)) continue;
          const inspRes = await runner.run(rexArgs(target.rexHost, ["session", "inspect", sid, "--json"]), {
            timeoutMs: effectiveTimings.commandTimeoutMs,
          });
          if (inspRes.stderr) withheldBytes += recordRaw("operations.find.discoverPreWin", "stderr", inspRes.stderr);
          const insp = isCommandOk(inspRes) ? tryParseJson(inspRes.stdout) : null;
          const wins = insp ? extractLiveWindowsList(insp) : null;
          if (!isCommandOk(inspRes) || !Array.isArray(wins)) {
            preExistingWindowDiscoveryFailed = true;
            continue;
          }
          const labelCounts = new Map();
          for (const w of wins) {
            const wl = (w?.label ?? w?.name ?? "").trim();
            if (wl) labelCounts.set(wl.toLowerCase(), (labelCounts.get(wl.toLowerCase()) ?? 0) + 1);
          }
          const candidate = wins.find((w) => {
            const wl = (w?.label ?? w?.name ?? "").trim();
            return wl && (w?.window_id ?? w?.id) && labelCounts.get(wl.toLowerCase()) === 1;
          });
          if (candidate) {
            foreignWin = {
              sessionId: sid,
              windowId: candidate.window_id ?? candidate.id,
              label: (candidate.label ?? candidate.name).trim(),
            };
            break;
          }
        }

        if (foreignWin) {
          preExistingWindowChecked = true;
          const trPreWin = await runner.run(
            rexArgs(target.rexHost, [
              "api",
              "call",
              "target.resolve",
              JSON.stringify({
                kinds: ["window"],
                queries: [foreignWin.label],
                scope: { session: foreignWin.sessionId },
              }),
            ]),
            { timeoutMs: effectiveTimings.commandTimeoutMs },
          );
          if (trPreWin.stderr) withheldBytes += recordRaw("operations.find.trPreWin", "stderr", trPreWin.stderr);
          const trPreWinHit = isCommandOk(trPreWin) ? extractTargetResolveHit(tryParseJson(trPreWin.stdout)) : null;
          if (
            trPreWinHit &&
            (trPreWinHit.window_id === foreignWin.windowId || trPreWinHit.id === foreignWin.windowId)
          ) {
            preExistingWindowOk = true;
            preExistingWindowUsedTR = true;
          } else {
            const inspRes = await runner.run(
              rexArgs(target.rexHost, ["session", "inspect", foreignWin.sessionId, "--json"]),
              { timeoutMs: effectiveTimings.commandTimeoutMs },
            );
            if (inspRes.stderr) withheldBytes += recordRaw("operations.find.inspPreWin", "stderr", inspRes.stderr);
            const insp = isCommandOk(inspRes) ? tryParseJson(inspRes.stdout) : null;
            preExistingWindowOk =
              insp !== null &&
              (extractLiveWindowsList(insp) ?? []).some(
                (w) =>
                  (w?.label ?? w?.name)?.trim() === foreignWin.label &&
                  (w?.window_id ?? w?.id) === foreignWin.windowId,
              );
          }
        }

        const anyUsedTR =
          (ownSessionOk && ownSessionUsedTR) ||
          (ownWindowOk && ownWindowUsedTR) ||
          (preExistingSessionChecked && preExistingSessionOk && preExistingSessionUsedTR) ||
          (preExistingWindowChecked && preExistingWindowOk && preExistingWindowUsedTR);
        const anyUsedLs =
          (ownSessionOk && !ownSessionUsedTR) ||
          (preExistingSessionChecked && preExistingSessionOk && !preExistingSessionUsedTR);
        const anyUsedInspect =
          (ownWindowOk && !ownWindowUsedTR) ||
          (preExistingWindowChecked && preExistingWindowOk && !preExistingWindowUsedTR);
        const usedTargetResolve =
          ownSessionUsedTR &&
          ownWindowUsedTR &&
          (!preExistingSessionChecked || preExistingSessionUsedTR) &&
          (!preExistingWindowChecked || preExistingWindowUsedTR);

        const methodsUsed = [];
        if (anyUsedTR) methodsUsed.push("target.resolve");
        if (anyUsedLs) methodsUsed.push("ls --json");
        if (anyUsedInspect) methodsUsed.push("session inspect --json");

        let findCommand;
        if (usedTargetResolve && anyUsedTR) {
          findCommand = formatCmd(target.rexHost, ["api", "call", "target.resolve", "..."]);
        } else if (methodsUsed.length > 0) {
          const cmdParts = [];
          if (anyUsedTR) cmdParts.push("api call target.resolve ...");
          if (anyUsedLs) cmdParts.push("ls --json");
          if (anyUsedInspect) cmdParts.push("session inspect --json");
          findCommand = target.rexHost
            ? `rex -S <host> ${cmdParts.join(" / ")}`
            : `rex ${cmdParts.join(" / ")}`;
        } else {
          findCommand = formatCmd(target.rexHost, ["api", "call", "target.resolve", "..."]);
        }

        const ownAndPreSessionOk =
          ownSessionOk && ownWindowOk && (!preExistingSessionChecked || preExistingSessionOk);
        const ok =
          ownAndPreSessionOk &&
          preExistingSessionChecked &&
          preExistingWindowChecked &&
          preExistingWindowOk;
        const status = ok
          ? "pass"
          : !preExistingWindowDiscoveryFailed &&
              (!preExistingSessionChecked || !preExistingWindowChecked) &&
              ownAndPreSessionOk &&
              (!preExistingWindowChecked || preExistingWindowOk)
            ? "partial"
            : "fail";
        const detail = ok
          ? "ok"
          : status === "partial"
            ? "missing-pre-existing-target"
            : preExistingWindowDiscoveryFailed
              ? "discovery-failed"
              : "failed";
        return {
          status,
          ok,
          command: findCommand,
          durationMs: Math.round(performance.now() - started),
          failureKind: ok ? null : status === "partial" ? null : "unknown",
          detail,
          withheldBytes,
          data: {
            ownSessionOk,
            ownWindowOk,
            preExistingChecked: preExistingSessionChecked,
            preExistingOk: preExistingSessionOk,
            preExistingWindowChecked,
            preExistingWindowOk,
            preExistingWindowDiscoveryFailed,
            usedTargetResolve,
            methodsUsed,
          },
        };
      } finally {
        if (ownWinId) {
          await runner.run(rexArgs(target.rexHost, ["window", "close", "-s", mainSessionId, ownWinId]), {
            timeoutMs: effectiveTimings.commandTimeoutMs,
          });
        }
      }
    }, formatCmd(target.rexHost, ["api", "call", "target.resolve", "..."]), recordRaw, "find");
  } catch (err) {
    const rawErr = err?.stack || err?.message || String(err);
    const withheldBytes = recordRaw("host.abort", "error", rawErr);
    const failureKind = err?.failureKind ?? classifyFailure({ err, aborted: err?.name === "AbortError" });
    for (const op of OPERATIONS) {
      if (!operations[op]) {
        operations[op] = {
          status: "fail",
          ok: false,
          command: "-",
          durationMs: 0,
          failureKind,
          detail: failureKind,
          withheldBytes,
        };
      }
    }
  } finally {
    const settled = await runner.settleInFlightCreates(effectiveTimings.abortSettleTimeoutMs);
    for (const sid of settled.createdSessionIds) {
      tracker.sessions.add(sid);
      tracker.allCreatedSessions.add(sid);
    }
    cleanup = await cleanupHost({
      runner: rawRunner,
      target,
      tracker,
      mainSessionId,
      nodeBin,
      hasJsRuntime,
      apiRevision,
      timings: effectiveTimings,
      fsOps,
      pendingCreates: settled.pendingCount,
      recordRaw,
    });
  }

  return {
    role: target.role,
    os: target.os,
    available: true,
    rexVersionPresent: Boolean(rexVersionStr),
    rexVersionWithheldBytes,
    apiRevision,
    toolingPath,
    windowsGithub,
    operations,
    cleanup,
  };
}

export async function runProbe({
  config,
  targets = null,
  hostFilter = null,
  runner = createDefaultRunner(),
  issueNumber = 53,
  runId = randomBytes(3).toString("hex"),
  env = process.env,
  platform = process.platform,
  localHome = homedir(),
  stateDir = null,
  timings = DEFAULT_TIMINGS,
  now = () => new Date().toISOString(),
  fsOps = { mkdtempSync, writeFileSync, rmSync },
  signal = null,
  handleSignals = true,
} = {}) {
  const localOs = normalizePlatform(platform);
  const allTargets = targets ?? assignHostRoles(config?.hosts ?? {}, localOs);
  const selectedTargets = hostFilter
    ? allTargets.filter(
        (t) =>
          t.role.toLowerCase() === hostFilter.toLowerCase() ||
          t.key.toLowerCase() === hostFilter.toLowerCase() ||
          t.os.toLowerCase() === hostFilter.toLowerCase(),
      )
    : allTargets;

  const resolvedStateDir = resolveStateDir({ cliStateDir: stateDir, env, home: localHome });
  const rawLog = createRawLog({ stateDir: resolvedStateDir, issueNumber, runId });

  const controller = new AbortController();
  let receivedSignal = null;
  const onExternalAbort = () => controller.abort(signal?.reason ?? "aborted");
  if (signal) {
    if (signal.aborted) {
      controller.abort(signal.reason ?? "aborted");
    } else {
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  const onSigTerm = () => {
    receivedSignal = "SIGTERM";
    controller.abort("received SIGTERM");
  };
  const onSigInt = () => {
    receivedSignal = "SIGINT";
    controller.abort("received SIGINT");
  };
  if (handleSignals) {
    process.on("SIGTERM", onSigTerm);
    process.on("SIGINT", onSigInt);
  }

  const hostReports = [];
  try {
    for (const target of selectedTargets) {
      if (controller.signal.aborted) break;
      const hostReport = await probeHost({
        target,
        runner,
        rawLog,
        parityRepo: config?.parity?.repo ?? null,
        issueNumber,
        runId,
        env,
        timings,
        fsOps,
        signal: controller.signal,
      });
      hostReports.push(hostReport);
      if (controller.signal.aborted) break;
    }
  } finally {
    if (handleSignals) {
      process.removeListener("SIGTERM", onSigTerm);
      process.removeListener("SIGINT", onSigInt);
    }
    if (signal) {
      signal.removeEventListener("abort", onExternalAbort);
    }
  }

  if (receivedSignal) {
    process.exitCode = receivedSignal === "SIGINT" ? 130 : 143;
  }

  return {
    tool: REPORT_TOOL_NAME,
    issue: issueNumber,
    runId,
    generatedAt: now(),
    aborted: Boolean(receivedSignal || controller.signal.aborted),
    operations: [...OPERATIONS],
    rawLog: rawLog.summary(),
    hosts: hostReports,
  };
}

function escapeMdCell(value) {
  return String(value ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
}

export function formatMarkdownReport(report) {
  const lines = [];
  lines.push(`# Rex LaneDriver Probe Matrix (Issue #${report.issue})`);
  lines.push("");
  lines.push(`Generated: ${report.generatedAt}`);
  if (report.rawLog?.exists) {
    lines.push(
      `Raw log: ${report.rawLog.relativePath} (relative to state dir, ${report.rawLog.withheldBytes} bytes withheld)`,
    );
  }
  lines.push("");

  lines.push("## Hosts");
  lines.push("");
  lines.push("| Host | OS | Available | Rex Version | API Rev | Cleanup Verified |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (const host of report.hosts) {
    const versionState = host.rexVersionPresent ? "present" : "missing";
    lines.push(
      `| ${escapeMdCell(host.role)} | ${escapeMdCell(host.os)} | ${host.available ? "yes" : "no"} | ${versionState} | ${escapeMdCell(host.apiRevision ?? "-")} | ${host.cleanup?.verified ? "yes" : "no"} |`,
    );
  }
  lines.push("");

  lines.push("## Operations Matrix");
  lines.push("");
  const headers = ["Operation", ...report.hosts.map((h) => escapeMdCell(h.role))];
  lines.push(`| ${headers.join(" | ")} |`);
  lines.push(`| ${headers.map(() => "---").join(" | ")} |`);

  for (const op of report.operations ?? OPERATIONS) {
    const cells = [op];
    for (const host of report.hosts) {
      const entry = host.operations?.[op];
      if (!entry) {
        cells.push("-");
      } else if (entry.status === "not_possible") {
        cells.push(`not possible (${escapeMdCell(entry.detail)})`);
      } else {
        cells.push(
          `${entry.status} (\`${escapeMdCell(entry.command)}\`, ${entry.durationMs} ms)`,
        );
      }
    }
    lines.push(`| ${cells.join(" | ")} |`);
  }
  lines.push("");

  lines.push("## Tooling PATH Check");
  lines.push("");
  lines.push("| Host | Shell Mode | git | gh | node |");
  lines.push("| --- | --- | --- | --- | --- |");
  for (const host of report.hosts) {
    if (!host.toolingPath) {
      lines.push(`| ${escapeMdCell(host.role)} | - | - | - | - |`);
      continue;
    }
    for (const [label, key] of [
      ["login shell", "loginShell"],
      ["--shell=none", "directNoShell"],
    ]) {
      const row = host.toolingPath[key] ?? {};
      const fmt = (t) => {
        if (t?.found) return "found";
        if (t?.signalOrDyldError) return `broken (${escapeMdCell(t.failureKind ?? "unknown")})`;
        return `missing (${escapeMdCell(t?.failureKind ?? "not-found")})`;
      };
      lines.push(
        `| ${escapeMdCell(host.role)} | ${label} | ${fmt(row.git)} | ${fmt(row.gh)} | ${fmt(row.node)} |`,
      );
    }
  }
  lines.push("");

  const winHosts = report.hosts.filter((h) => h.windowsGithub);
  if (winHosts.length > 0) {
    lines.push("## Windows GitHub Check");
    lines.push("");
    lines.push("| Host | gh auth status | git ls-remote |");
    lines.push("| --- | --- | --- |");
    for (const host of winHosts) {
      const wg = host.windowsGithub;
      const ghStr = `${wg.ghAuth.ok ? "pass" : "fail"} (exit ${wg.ghAuth.code ?? "-"})`;
      const gitStr = `${wg.gitLsRemote.ok ? "pass" : "fail"} (exit ${wg.gitLsRemote.code ?? "-"})`;
      lines.push(`| ${escapeMdCell(host.role)} | ${ghStr} | ${gitStr} |`);
    }
    lines.push("");
  }

  lines.push("## Operation Details & Cleanup");
  lines.push("");
  for (const host of report.hosts) {
    lines.push(`### ${host.role} (${host.os})`);
    lines.push("");
    for (const op of report.operations ?? OPERATIONS) {
      const entry = host.operations?.[op];
      if (!entry) continue;
      const extras = [
        `detail=${entry.detail}`,
        ...(entry.failureKind ? [`failure=${entry.failureKind}`] : []),
        ...(entry.withheldBytes ? [`withheld=${entry.withheldBytes}B`] : []),
      ].join(", ");
      lines.push(`- **${op}**: ${entry.status} (${extras})`);
    }
    const c = host.cleanup ?? { verified: false, remainingSessions: [], remainingFiles: [], errors: [] };
    lines.push(
      `- **cleanup**: verified=${c.verified}, remainingSessions=${c.remainingSessions.length}, remainingFiles=${c.remainingFiles.length}, errors=${c.errors.length}`,
    );
    lines.push("");
  }

  return lines.join("\n");
}

export function parseCliArgs(argv) {
  const opts = {
    config: null,
    stateDir: null,
    host: null,
    format: "both",
    jsonOut: null,
    mdOut: null,
    issue: 53,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--config" && i + 1 < argv.length) {
      opts.config = argv[++i];
    } else if (arg === "--state-dir" && i + 1 < argv.length) {
      opts.stateDir = argv[++i];
    } else if (arg === "--host" && i + 1 < argv.length) {
      opts.host = argv[++i];
    } else if (arg === "--format" && i + 1 < argv.length) {
      opts.format = argv[++i];
    } else if (arg === "--json-out" && i + 1 < argv.length) {
      opts.jsonOut = argv[++i];
    } else if (arg === "--md-out" && i + 1 < argv.length) {
      opts.mdOut = argv[++i];
    } else if (arg === "--issue" && i + 1 < argv.length) {
      const parsed = Number.parseInt(argv[++i], 10);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error("--issue must be a positive integer");
      }
      opts.issue = parsed;
    } else {
      throw new Error(`unknown or incomplete argument: ${arg}`);
    }
  }

  if (!["both", "json", "markdown"].includes(opts.format)) {
    throw new Error(`--format must be one of: both, json, markdown (got '${opts.format}')`);
  }

  return opts;
}

export function usageText() {
  return [
    "Usage: bun tools/lane-probe/rex.mjs [options]",
    "",
    "Probe every LaneDriver operation against Rex on the controller and hosts in lane config.",
    "",
    "Options:",
    "  --config <path>          Path to lane config.yaml (default: $XDG_CONFIG_HOME/lane/config.yaml or ~/.config/lane/config.yaml)",
    "  --state-dir <path>       State directory for owner-only raw log (default: $XDG_STATE_HOME or ~/.local/state)",
    "  --host <role-or-key>     Probe only one host by config key, role, or OS",
    "  --format <mode>          Output format: both | json | markdown (default: both)",
    "  --json-out <file>        Write closed-vocabulary JSON report to file",
    "  --md-out <file>          Write closed-vocabulary Markdown matrix to file",
    "  --issue <num>            Issue number for probe-<num>- resource prefix (default: 53)",
    "  -h, --help               Show this help message",
  ].join("\n");
}

async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    console.error(`error: ${err.message}\n\n${usageText()}`);
    process.exit(2);
  }

  if (opts.help) {
    console.log(usageText());
    return;
  }

  const configPath = resolveConfigPath({ cliConfig: opts.config });
  const config = loadConfigFromDisk(configPath);
  const report = await runProbe({
    config,
    hostFilter: opts.host,
    issueNumber: opts.issue,
    stateDir: opts.stateDir,
  });

  if (report.rawLog?.relativePath) {
    process.stderr.write(`raw log (relative to state dir): ${report.rawLog.relativePath}\n`);
  }

  if (opts.host && report.hosts.length === 0) {
    throw new Error(`no host matched --host '${opts.host}'`);
  }

  const jsonText = `${JSON.stringify(report, null, 2)}\n`;
  const mdText = `${formatMarkdownReport(report)}\n`;

  if (opts.jsonOut) {
    writeFileSync(resolve(opts.jsonOut), jsonText, "utf8");
  }
  if (opts.mdOut) {
    writeFileSync(resolve(opts.mdOut), mdText, "utf8");
  }

  if (opts.format === "json") {
    if (!opts.jsonOut) process.stdout.write(jsonText);
  } else if (opts.format === "markdown") {
    if (!opts.mdOut) process.stdout.write(mdText);
  } else {
    if (!opts.jsonOut) {
      process.stdout.write("=== JSON REPORT ===\n");
      process.stdout.write(jsonText);
    }
    if (!opts.mdOut) {
      process.stdout.write("=== MARKDOWN MATRIX ===\n");
      process.stdout.write(mdText);
    }
  }

  const anyUnverifiedCleanup = report.hosts.some((h) => !h.cleanup?.verified);
  if (anyUnverifiedCleanup) {
    process.exitCode = 1;
  }
}

if (isMain(import.meta.url)) {
  main().catch((err) => {
    console.error(`fatal: ${err?.message ?? String(err)}`);
    process.exit(1);
  });
}
