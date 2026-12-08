#!/usr/bin/env bun
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const DEFAULT_ISSUE = "54";
const DEFAULT_CALL_TIMEOUT_MS = 15_000;
const DEFAULT_CLI_TIMEOUT_MS = 30_000;
const DEFAULT_WATCH_TIMEOUT_MS = 8_000;
const DEFAULT_STATUS_WAIT_MS = 1_100;
const DEFAULT_POLL_TIMEOUT_MS = 4_000;

const ROLE_BY_OS = {
  macos: "macOS host",
  linux: "Linux host",
  windows: "Windows host",
};

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const POSIX_SAFE_RE = /^[A-Za-z0-9_./:=@+-]+$/;

function normalizeOs(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "darwin" || value === "macos" || value === "mac") return "macos";
  if (value === "win32" || value === "windows" || value === "win") return "windows";
  return "linux";
}

function defaultConfigPath(env = process.env, homedir = os.homedir()) {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  const base = xdg ? xdg : path.join(homedir, ".config");
  return path.join(base, "lane", "config.yaml");
}

function stripYamlComment(raw) {
  let quote = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === "\\" && quote === '"') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function parseYamlScalar(raw) {
  const text = stripYamlComment(raw).trim();
  if (text === "" || text === "null" || text === "~") return null;
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    return text.slice(1, -1).replace(/\\(["\\nrt])/g, (_, esc) => {
      if (esc === "n") return "\n";
      if (esc === "r") return "\r";
      if (esc === "t") return "\t";
      return esc;
    });
  }
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replace(/''/g, "'");
  }
  return text;
}

function parseYamlKeyValue(trimmed) {
  let quote = null;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === ":" && (i + 1 === trimmed.length || /\s/.test(trimmed[i + 1]))) {
      const key = parseYamlScalar(trimmed.slice(0, i));
      const rest = trimmed.slice(i + 1).trim();
      return key ? { key: String(key), rest } : null;
    }
  }
  return null;
}

function parseInlineYamlMapping(text) {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  const inner = trimmed.slice(1, -1);
  const out = {};
  let part = "";
  let quote = null;
  let depth = 0;
  const flushPart = () => {
    const piece = part.trim();
    part = "";
    if (!piece) return;
    const kv = parseYamlKeyValue(piece);
    if (kv && !kv.rest.startsWith("{") && !kv.rest.startsWith("[")) {
      out[kv.key] = parseYamlScalar(kv.rest);
    }
  };
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      part += ch;
      if (ch === "\\" && quote === '"' && i + 1 < inner.length) {
        part += inner[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if ((ch === "'" || ch === '"') && (part.trim() === "" || /:\s*$/.test(part))) {
      quote = ch;
      part += ch;
    } else if (ch === "{" || ch === "[") {
      depth++;
      part += ch;
    } else if (ch === "}" || ch === "]") {
      depth = Math.max(0, depth - 1);
      part += ch;
    } else if (ch === "," && depth === 0) {
      flushPart();
    } else {
      part += ch;
    }
  }
  flushPart();
  return out;
}

export function parseHostsConfig(yamlText, localOs = normalizeOs(process.platform)) {
  const normalizedLocalOs = normalizeOs(localOs);
  const rawHosts = {};
  let parityRepo = null;

  let section = null;
  let sectionIndent = -1;
  let currentHost = null;
  let hostIndent = -1;
  let hostFieldIndent = -1;

  for (const rawLine of String(yamlText ?? "").split(/\r?\n/)) {
    const cleaned = stripYamlComment(rawLine);
    if (!cleaned.trim()) continue;
    const indent = cleaned.length - cleaned.trimStart().length;
    const trimmed = cleaned.trim();
    if (trimmed.startsWith("-")) continue;

    if (indent === 0) {
      currentHost = null;
      hostIndent = -1;
      hostFieldIndent = -1;
      const kv = parseYamlKeyValue(trimmed);
      if (!kv) {
        section = null;
        sectionIndent = -1;
        continue;
      }
      if ((kv.key === "hosts" || kv.key === "parity") && kv.rest === "") {
        section = kv.key;
        sectionIndent = indent;
      } else {
        section = null;
        sectionIndent = -1;
      }
      continue;
    }

    if (!section || indent <= sectionIndent) continue;

    if (section === "parity") {
      const kv = parseYamlKeyValue(trimmed);
      if (kv && kv.key === "repo") {
        const val = parseYamlScalar(kv.rest);
        parityRepo = typeof val === "string" && val.length > 0 ? val : null;
      }
      continue;
    }

    if (section === "hosts") {
      const kv = parseYamlKeyValue(trimmed);
      if (!kv) continue;
      if (hostIndent === -1 || indent <= hostIndent) {
        hostIndent = indent;
        hostFieldIndent = -1;
        currentHost = kv.key;
        if (kv.rest.startsWith("{")) {
          rawHosts[currentHost] = parseInlineYamlMapping(kv.rest) ?? {};
          currentHost = null;
        } else {
          rawHosts[currentHost] = {};
        }
        continue;
      }
      if (currentHost && indent > hostIndent) {
        if (hostFieldIndent === -1) {
          hostFieldIndent = indent;
        }
        if (indent !== hostFieldIndent) continue;
        if (kv.rest === "") continue;
        rawHosts[currentHost][kv.key] = parseYamlScalar(kv.rest);
      }
    }
  }

  const hosts = [
    {
      key: "local",
      role: "controller",
      os: normalizedLocalOs,
      tuiosHost: null,
      projects: null,
    },
  ];

  const osCounts = { macos: 0, linux: 0, windows: 0 };
  for (const [key, entry] of Object.entries(rawHosts)) {
    const hostOs = normalizeOs(entry.os ?? "linux");
    osCounts[hostOs] = (osCounts[hostOs] ?? 0) + 1;
    const baseRole = ROLE_BY_OS[hostOs] ?? "Linux host";
    const role = osCounts[hostOs] === 1 ? baseRole : `${baseRole} #${osCounts[hostOs]}`;
    hosts.push({
      key,
      role,
      os: hostOs,
      tuiosHost: typeof entry.tuios === "string" && entry.tuios.length > 0 ? entry.tuios : null,
      projects: typeof entry.projects === "string" && entry.projects.length > 0 ? entry.projects : null,
    });
  }

  return { hosts, parityRepo };
}

function quotePosixArg(arg) {
  const s = String(arg);
  if (s === "") return "''";
  if (POSIX_SAFE_RE.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function quotePowerShellSingle(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function quotePowerShellNativeArg(value) {
  return quotePowerShellSingle(String(value).replace(/(\\*)"/g, '$1$1\\"'));
}

export function buildExecLine(targetOs, argv, env = {}) {
  const osKind = normalizeOs(targetOs);
  const envEntries = Object.entries(env ?? {}).filter(([, v]) => v !== undefined && v !== null);
  for (const [key] of envEntries) {
    if (!ENV_KEY_RE.test(key)) {
      throw new Error(`Invalid environment variable name: ${key}`);
    }
  }

  if (osKind === "windows") {
    const lines = [];
    for (const [k, v] of envEntries) {
      lines.push(`$env:${k} = ${quotePowerShellSingle(v)}`);
    }
    const [cmd, ...args] = argv;
    const callParts = [`& ${quotePowerShellSingle(cmd)}`, ...args.map(quotePowerShellNativeArg)];
    lines.push(callParts.join(" "));
    lines.push("exit $LASTEXITCODE");
    const encoded = Buffer.from(lines.join("\n"), "utf16le").toString("base64");
    return `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`;
  }

  const parts = [];
  if (envEntries.length > 0) {
    parts.push("env");
    for (const [k, v] of envEntries) {
      parts.push(`${k}=${quotePosixArg(String(v))}`);
    }
  }
  for (const arg of argv) {
    parts.push(quotePosixArg(arg));
  }
  return parts.join(" ");
}

function decodeExecBytes(value) {
  if (value === null || value === undefined || value === "") return "";
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  if (typeof value === "string") return Buffer.from(value, "base64").toString("utf8");
  return String(value);
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const SCHEMA_PROTECTED_WORDS = new Set(["linux", "macos", "windows", "local", "controller"]);

function buildSecretsMap(hosts, parityRepo, env = process.env) {
  const entries = [];
  const add = (raw, replacement, { kind = "ident", caseInsensitive = false } = {}) => {
    if (typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (kind === "ident" && SCHEMA_PROTECTED_WORDS.has(trimmed.toLowerCase())) return;
    entries.push({ raw: trimmed, replacement, kind, caseInsensitive });
  };

  if (parityRepo) add(parityRepo, "<parity-repo>", { kind: "path" });

  const remoteHomeRe = /^(\/(?:home|Users)\/([^/]+)|([A-Za-z]:[\\/])Users[\\/]([^\\/]+))/i;

  for (const host of hosts ?? []) {
    const isWin = host.os === "windows";
    if (host.projects) {
      add(host.projects, "<projects>", { kind: "path", caseInsensitive: isWin });
      add(host.projects.replace(/\//g, "\\"), "<projects>", { kind: "path", caseInsensitive: isWin });
      add(host.projects.replace(/\\/g, "/"), "<projects>", { kind: "path", caseInsensitive: isWin });
      const match = host.projects.match(remoteHomeRe);
      if (match) {
        const remoteHome = match[1];
        const remoteUser = match[2] ?? match[4];
        add(remoteHome, "<home>", { kind: "path", caseInsensitive: isWin });
        add(remoteHome.replace(/\//g, "\\"), "<home>", { kind: "path", caseInsensitive: isWin });
        add(remoteHome.replace(/\\/g, "/"), "<home>", { kind: "path", caseInsensitive: isWin });
        if (remoteUser) add(remoteUser, "<user>", { kind: "ident", caseInsensitive: isWin });
      }
    }
    if (host.tuiosHost) add(host.tuiosHost, "<host>", { kind: "ident" });
    if (host.key && host.key !== "local") add(host.key, "<host>", { kind: "ident" });
  }

  const home = env.HOME || os.homedir();
  if (home) {
    const winHome = /^[A-Za-z]:[\\/]/.test(home);
    add(home, "<home>", { kind: "path", caseInsensitive: winHome });
    add(home.replace(/\//g, "\\"), "<home>", { kind: "path", caseInsensitive: winHome });
  }

  const user = env.USER || env.LOGNAME || safeUsername();
  if (user) add(user, "<user>", { kind: "ident" });

  const hostname = safeHostname();
  if (hostname) {
    add(hostname, "<host>", { kind: "ident" });
    const shortHost = hostname.split(".")[0];
    if (shortHost && shortHost !== hostname) add(shortHost, "<host>", { kind: "ident" });
  }

  const deduped = new Map();
  for (const entry of entries) {
    const key = `${entry.kind}:${entry.caseInsensitive ? entry.raw.toLowerCase() : entry.raw}`;
    if (!deduped.has(key)) deduped.set(key, entry);
  }
  return [...deduped.values()].sort((a, b) => b.raw.length - a.raw.length);
}

function safeUsername() {
  try {
    return os.userInfo().username;
  } catch {
    return "";
  }
}

function safeHostname() {
  try {
    return os.hostname();
  } catch {
    return "";
  }
}

const GENERIC_POSIX_HOME_RE = /\/(?:home|Users)\/[A-Za-z0-9._-]+/g;
const GENERIC_WIN_HOME_RE = /[A-Za-z]:[\\/]Users[\\/][A-Za-z0-9._-]+/gi;

function sanitizeString(text, secretEntries) {
  let out = text;
  for (const entry of secretEntries) {
    const secret = Array.isArray(entry) ? entry[0] : entry.raw;
    const replacement = Array.isArray(entry) ? entry[1] : entry.replacement;
    const kind = Array.isArray(entry) ? "path" : entry.kind;
    const flags = Array.isArray(entry) ? "g" : entry.caseInsensitive ? "gi" : "g";
    if (!secret) continue;
    const escaped = escapeRegExp(secret);
    const re =
      kind === "ident"
        ? new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`, flags)
        : new RegExp(escaped, flags);
    out = out.replace(re, replacement);
  }
  out = out.replace(GENERIC_POSIX_HOME_RE, "<home>");
  out = out.replace(GENERIC_WIN_HOME_RE, "<home>");
  return out;
}

export function sanitizeValue(value, secrets) {
  const secretEntries = Array.isArray(secrets)
    ? secrets
    : buildSecretsMap(secrets?.hosts, secrets?.parityRepo, secrets?.env);

  if (typeof value === "string") return sanitizeString(value, secretEntries);
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, secretEntries));
  if (value && typeof value === "object") {
    const result = {};
    for (const [k, v] of Object.entries(value)) {
      result[k] = sanitizeValue(v, secretEntries);
    }
    return result;
  }
  return value;
}

class TuiosRpcError extends Error {
  constructor(code, message, hint) {
    super(`${code}: ${message}`);
    this.name = "TuiosRpcError";
    this.code = code;
    this.rpcMessage = message;
    this.hint = hint;
  }
}

function createLineReader(socket) {
  let buffer = "";
  const lines = [];
  const waiters = [];
  let closed = false;
  let closeError = null;

  const flush = () => {
    while (waiters.length > 0 && (lines.length > 0 || closed)) {
      const waiter = waiters.shift();
      if (lines.length > 0) {
        waiter.resolve(lines.shift());
      } else {
        waiter.reject(closeError ?? new Error("tuios socket closed before response"));
      }
    }
  };

  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    buffer += chunk;
    let idx = buffer.indexOf("\n");
    while (idx !== -1) {
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      if (line.trim()) lines.push(line);
      idx = buffer.indexOf("\n");
    }
    flush();
  });
  socket.on("error", (err) => {
    closed = true;
    closeError = err;
    flush();
  });
  socket.on("close", () => {
    closed = true;
    flush();
  });

  return {
    nextJson(timeoutMs) {
      return new Promise((resolve, reject) => {
        const finish = (err, line) => {
          clearTimeout(timer);
          if (err) return reject(err);
          try {
            resolve(JSON.parse(line));
          } catch (parseErr) {
            reject(new Error(`Invalid JSON from tuios socket: ${parseErr.message}`));
          }
        };
        const timer = setTimeout(() => {
          const i = waiters.indexOf(entry);
          if (i !== -1) waiters.splice(i, 1);
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for tuios socket reply`));
        }, timeoutMs);
        const entry = {
          resolve: (line) => finish(null, line),
          reject: (err) => finish(err),
        };
        if (lines.length > 0) {
          finish(null, lines.shift());
        } else if (closed) {
          finish(closeError ?? new Error("tuios socket closed before response"));
        } else {
          waiters.push(entry);
        }
      });
    },
  };
}

function connectSocket(sockPath, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(sockPath);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`Timed out after ${timeoutMs}ms connecting to tuios socket`));
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function formatRpcRequest(id, verb, params) {
  const payload =
    params && Object.keys(params).length > 0 ? { id, verb, params } : { id, verb };
  return `${JSON.stringify(payload)}\n`;
}

export function createTransport({ binary = "tuios", env = process.env } = {}) {
  let cachedSocketPath = null;

  async function cli(args, opts = {}) {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
    const started = performance.now();
    return new Promise((resolve) => {
      const child = spawn(binary, args, {
        stdio: ["ignore", "pipe", "pipe"],
        env: opts.env ? { ...env, ...opts.env } : env,
      });
      let stdout = "";
      let stderr = "";
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill("SIGKILL");
        resolve({
          code: 124,
          stdout,
          stderr: `${stderr}\nTimed out after ${timeoutMs}ms`.trim(),
          ms: Math.round(performance.now() - started),
        });
      }, timeoutMs);

      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          code: 127,
          stdout,
          stderr: err.message,
          ms: Math.round(performance.now() - started),
        });
      });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          code: code ?? 1,
          stdout,
          stderr,
          ms: Math.round(performance.now() - started),
        });
      });
    });
  }

  async function socketPath() {
    if (cachedSocketPath) return cachedSocketPath;
    if (env.TUIOS_SOCKET?.trim()) {
      cachedSocketPath = env.TUIOS_SOCKET.trim();
      return cachedSocketPath;
    }
    const res = await cli(["whoami", "--json"], { timeoutMs: 10_000 });
    if (res.code !== 0) {
      throw new Error(`tuios whoami --json failed (exit ${res.code}): ${res.stderr || res.stdout}`);
    }
    const parsed = JSON.parse(res.stdout);
    const sock = parsed?.daemon?.socket ?? parsed?.socket;
    if (!sock) {
      throw new Error("tuios whoami --json returned no daemon.socket");
    }
    cachedSocketPath = sock;
    return sock;
  }

  async function openConnection(host, timeoutMs) {
    const sock = await socketPath();
    const socket = await connectSocket(sock, timeoutMs);
    const reader = createLineReader(socket);
    let nextId = 1;
    if (host) {
      const id = nextId++;
      try {
        socket.write(formatRpcRequest(id, "open-host-connection", { host }));
        const reply = await reader.nextJson(timeoutMs);
        if (reply.error) {
          throw new TuiosRpcError(reply.error.code, reply.error.message, reply.error.hint);
        }
      } catch (err) {
        socket.destroy();
        throw err;
      }
    }
    return { socket, reader, nextId };
  }

  async function call(host, verb, params = {}, timeoutMs = DEFAULT_CALL_TIMEOUT_MS) {
    const { socket, reader, nextId } = await openConnection(host, timeoutMs);
    try {
      socket.write(formatRpcRequest(nextId, verb, params));
      const reply = await reader.nextJson(timeoutMs);
      if (reply.error) {
        throw new TuiosRpcError(reply.error.code, reply.error.message, reply.error.hint);
      }
      return reply.result ?? {};
    } finally {
      socket.destroy();
    }
  }

  async function subscribeOnce(host, params, trigger, match, timeoutMs = DEFAULT_WATCH_TIMEOUT_MS) {
    const { socket, reader, nextId } = await openConnection(host, timeoutMs);
    try {
      socket.write(formatRpcRequest(nextId, "subscribe", params));
      const ackReply = await reader.nextJson(timeoutMs);
      if (ackReply.error) {
        throw new TuiosRpcError(ackReply.error.code, ackReply.error.message, ackReply.error.hint);
      }
      const ack = ackReply.result ?? ackReply;
      if (!trigger && !match) {
        return { ack, event: null };
      }

      const deadline = Date.now() + timeoutMs;
      let triggerError = null;
      const triggerDone = Promise.resolve()
        .then(() => (trigger ? trigger() : undefined))
        .catch((err) => {
          triggerError = err;
        });

      while (Date.now() < deadline) {
        const remaining = Math.max(50, deadline - Date.now());
        let msg;
        try {
          msg = await reader.nextJson(remaining);
        } catch {
          break;
        }
        const ev = msg.event ?? msg.result ?? msg;
        if (!match || match(ev)) {
          await triggerDone;
          if (triggerError) throw triggerError;
          return { ack, event: ev };
        }
      }

      await triggerDone;
      if (triggerError) throw triggerError;
      return { ack, event: null };
    } finally {
      socket.destroy();
    }
  }

  return { socketPath, call, subscribeOnce, cli };
}

function extractSessionNames(res) {
  const list = Array.isArray(res) ? res : (res?.sessions ?? []);
  return list
    .map((entry) => (typeof entry === "string" ? entry : (entry?.name ?? entry?.session ?? "")))
    .filter(Boolean);
}

function extractWindows(res) {
  return Array.isArray(res) ? res : (res?.windows ?? []);
}

function extractWindowId(win) {
  return win?.window_id ?? win?.id ?? null;
}

function extractWindowName(win) {
  return win?.display_name ?? win?.name ?? win?.title ?? null;
}

function extractFocusedWindowId(res) {
  if (res?.focused_window_id) return res.focused_window_id;
  const focused = extractWindows(res).find((w) => w?.focused);
  return focused ? extractWindowId(focused) : null;
}

function parseJsonLines(text) {
  const out = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {}
  }
  return out;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function execOnHost(ctx, argv, { env, cwd, timeoutMs = DEFAULT_CALL_TIMEOUT_MS } = {}) {
  const line = buildExecLine(ctx.hostSpec.os, argv, env);
  const params = { line, timeout_ms: timeoutMs };
  if (cwd) params.cwd = cwd;
  const res = await ctx.transport.call(ctx.tuiosHost, "exec", params, timeoutMs + 5_000);
  return {
    exit: res.exit ?? (res.timed_out ? 124 : 0),
    stdout: decodeExecBytes(res.stdout),
    stderr: decodeExecBytes(res.stderr),
    timedOut: Boolean(res.timed_out),
    durationMs: res.duration_ms ?? null,
    line,
  };
}

async function ensureMainSession(ctx) {
  if (ctx.state.mainSession && ctx.state.mainWindowId) {
    return { session: ctx.state.mainSession, windowId: ctx.state.mainWindowId };
  }
  const name = `${ctx.prefix}-main`;
  const params = { name, window_name: "shell", width: 120, height: 40 };
  if (ctx.probeCwd) params.cwd = ctx.probeCwd;
  const created = await ctx.transport.call(ctx.tuiosHost, "new-session", params);
  ctx.state.mainSession = created.session ?? name;
  ctx.state.mainWindowId = created.window_id;
  ctx.cleanup.sessions.add(ctx.state.mainSession);
  return { session: ctx.state.mainSession, windowId: ctx.state.mainWindowId };
}

async function pollCaptureFor(ctx, session, windowId, needle) {
  const deadline = Date.now() + ctx.pollTimeoutMs;
  let lastContent = "";
  for (let attempt = 0; attempt < 25; attempt++) {
    const res = await ctx.transport.call(ctx.tuiosHost, "capture-pane", {
      session,
      window: windowId,
      source: "recent",
      lines: 40,
      trim: true,
    });
    lastContent = res.content ?? "";
    if (lastContent.includes(needle)) return { matched: true, content: lastContent, raw: res };
    if (Date.now() >= deadline) break;
    await ctx.sleep(ctx.pollIntervalMs);
  }
  return { matched: false, content: lastContent, raw: null };
}

async function opAvailable(ctx) {
  const hello = await ctx.transport.call(ctx.tuiosHost, "hello", {
    client: "lane-probe",
    version: "1",
    protocol: 1,
  });

  let hostEntry = null;
  if (ctx.tuiosHost) {
    const cliRes = await ctx.transport.cli(["hosts", "--json"]);
    if (cliRes.code === 0) {
      try {
        const parsed = JSON.parse(cliRes.stdout);
        const list = Array.isArray(parsed) ? parsed : (parsed?.hosts ?? []);
        hostEntry = list.find((h) => h?.host === ctx.tuiosHost || h?.name === ctx.tuiosHost) ?? null;
      } catch {
        hostEntry = null;
      }
    }
  }

  const version =
    hello.daemon_version ?? hello.version ?? hostEntry?.daemon_version ?? hostEntry?.version ?? null;
  ctx.state.version = version;
  ctx.state.helloInstance = hello.instance ?? null;
  ctx.state.hostEntry = hostEntry;

  const detail = [
    version ? `v${version}` : "version unknown",
    hello.protocol !== undefined ? `proto=${hello.protocol}` : null,
    hello.os ? `os=${hello.os}` : null,
    hostEntry?.status ? `link=${hostEntry.status}` : null,
  ]
    .filter(Boolean)
    .join(", ");

  return {
    status: "ok",
    command: ctx.tuiosHost ? "tuios hosts --json + open-host-connection + hello" : "hello",
    detail,
    data: {
      daemon_version: version,
      protocol: hello.protocol ?? null,
      os: hello.os ?? null,
      pid: hello.pid ?? null,
      instance: hello.instance ?? null,
      link_status: hostEntry?.status ?? (ctx.tuiosHost ? null : "local"),
    },
  };
}

async function opExec(ctx) {
  const osKind = ctx.hostSpec.os;
  let argCheckOk = false;
  let envCheckOk = false;
  let stdoutOk = false;
  let stderrOk = false;

  if (osKind === "windows") {
    const combined = await execOnHost(
      ctx,
      [
        "node",
        "-e",
        "console.log('arg=' + process.argv[1] + '|env=' + process.env.LANE_PROBE_ENV); console.error('probe-stderr')",
        "hello world & 'quoted'",
      ],
      { env: { LANE_PROBE_ENV: "env with spaces", GIT_TERMINAL_PROMPT: "0" } },
    );
    argCheckOk = combined.exit === 0 && combined.stdout.includes("arg=hello world & 'quoted'");
    envCheckOk = combined.exit === 0 && combined.stdout.includes("env=env with spaces");
    stdoutOk = argCheckOk && envCheckOk;
    stderrOk = combined.stderr.includes("probe-stderr");
  } else {
    const combined = await execOnHost(
      ctx,
      [
        "sh",
        "-c",
        "printf 'arg=%s|env=%s\\n' \"$1\" \"$LANE_PROBE_ENV\"; printf 'probe-stderr\\n' >&2",
        "_",
        "hello world & 'quoted'",
      ],
      { env: { LANE_PROBE_ENV: "env with spaces", GIT_TERMINAL_PROMPT: "0" } },
    );
    argCheckOk = combined.exit === 0 && combined.stdout.includes("arg=hello world & 'quoted'");
    envCheckOk = combined.exit === 0 && combined.stdout.includes("env=env with spaces");
    stdoutOk = argCheckOk && envCheckOk;
    stderrOk = combined.stderr.includes("probe-stderr");
  }

  const exitRun = await execOnHost(
    ctx,
    osKind === "windows" ? ["cmd", "/c", "exit", "7"] : ["sh", "-c", "exit 7"],
  );
  const exitCodeOk = exitRun.exit === 7;

  let cliRunOk = null;
  if (ctx.tuiosHost) {
    const cliArgs = [
      "run",
      "--host",
      ctx.tuiosHost,
      "--timeout",
      "15000",
      "--",
      ...(osKind === "windows" ? ["cmd", "/c", "echo", "cli-run-ok"] : ["echo", "cli-run-ok"]),
    ];
    const cliRes = await ctx.transport.cli(cliArgs, { timeoutMs: 20_000 });
    cliRunOk = cliRes.code === 0 && cliRes.stdout.includes("cli-run-ok");
  }

  const allCore = argCheckOk && envCheckOk && stdoutOk && stderrOk && exitCodeOk;
  const status = allCore && (cliRunOk === null || cliRunOk) ? "ok" : allCore ? "partial" : "error";
  const detail = [
    `args=${argCheckOk}`,
    `env=${envCheckOk}`,
    `stdout=${stdoutOk}`,
    `stderr=${stderrOk}`,
    `exit7=${exitCodeOk}(got ${exitRun.exit})`,
    cliRunOk !== null ? `cli_run=${cliRunOk}` : null,
  ]
    .filter(Boolean)
    .join(", ");

  return {
    status,
    command: ctx.tuiosHost ? "exec verb + tuios run --host" : "exec verb",
    detail,
    data: { argCheckOk, envCheckOk, stdoutOk, stderrOk, exitCode: exitRun.exit, cliRunOk },
  };
}

function stripHostPrefix(dst, tuiosHost) {
  if (!dst) return dst;
  if (tuiosHost && dst.startsWith(`${tuiosHost}:`)) {
    return dst.slice(tuiosHost.length + 1);
  }
  return dst;
}

function joinRemoteFile(dst, fileName, osKind, tuiosHost = null) {
  const cleanDst = stripHostPrefix(dst, tuiosHost);
  if (!cleanDst) return `~/Downloads/tuios/${fileName}`;
  const normalized = cleanDst.replace(/\\/g, "/");
  if (normalized.endsWith(`/${fileName}`) || normalized === fileName) return cleanDst;
  const sep = cleanDst.includes("\\") ? "\\" : "/";
  return cleanDst.endsWith(sep) ? `${cleanDst}${fileName}` : `${cleanDst}${sep}${fileName}`;
}

function toWindowsPath(remotePath) {
  if (remotePath.startsWith("~/") || remotePath.startsWith("~\\")) {
    return `%USERPROFILE%\\${remotePath.slice(2).replace(/\//g, "\\")}`;
  }
  return remotePath.replace(/\//g, "\\");
}

function toPowerShellPathExpr(remotePath) {
  if (remotePath.startsWith("~/") || remotePath.startsWith("~\\")) {
    const rel = remotePath.slice(2).replace(/\//g, "\\");
    return `(Join-Path $env:USERPROFILE ${quotePowerShellSingle(rel)})`;
  }
  return quotePowerShellSingle(remotePath.replace(/\//g, "\\"));
}

async function readRemoteFileViaExec(ctx, remotePath) {
  const osKind = ctx.hostSpec.os;
  if (osKind === "windows") {
    return execOnHost(ctx, ["cmd", "/c", "type", toWindowsPath(remotePath)]);
  }
  if (remotePath.startsWith("~/")) {
    return execOnHost(ctx, ["sh", "-c", 'cat "$HOME/$1"', "_", remotePath.slice(2)]);
  }
  return execOnHost(ctx, ["cat", remotePath]);
}

async function removeRemoteFile(ctx, remotePath) {
  try {
    await ctx.transport.call(ctx.tuiosHost, "file-remove", { path: remotePath });
    return true;
  } catch {
    const osKind = ctx.hostSpec.os;
    const res =
      osKind === "windows"
        ? await execOnHost(ctx, ["cmd", "/c", "del", "/f", "/q", toWindowsPath(remotePath)])
        : remotePath.startsWith("~/")
          ? await execOnHost(ctx, ["sh", "-c", 'rm -f "$HOME/$1"', "_", remotePath.slice(2)])
          : await execOnHost(ctx, ["rm", "-f", remotePath]);
    return res.exit === 0;
  }
}

async function opPut(ctx) {
  const fileName = `${ctx.prefix}-put.txt`;
  const payload = `lane-probe-${ctx.issue}-put-payload`;
  const localSrc = path.join(ctx.localTmpDir, fileName);
  ctx.fs.writeFile(localSrc, `${payload}\n`);
  ctx.cleanup.localFiles.add(localSrc);

  if (!ctx.tuiosHost) {
    const localDst = path.join(ctx.localTmpDir, `${ctx.prefix}-put-dst.txt`);
    ctx.cleanup.localFiles.add(localDst);
    const cpRes = await ctx.transport.cli([
      "cp",
      "--json",
      "--conflict",
      "replace",
      localSrc,
      localDst,
    ]);
    const readRes = await readRemoteFileViaExec(ctx, localDst);
    const verified = cpRes.code === 0 && readRes.exit === 0 && readRes.stdout.includes(payload);
    ctx.fs.rm(localDst);
    ctx.fs.rm(localSrc);
    return {
      status: verified ? "ok" : "error",
      command: "tuios cp --json --conflict replace <local> <local-dst>",
      detail: verified ? "local copy verified and cleaned" : `cp exit=${cpRes.code}, read exit=${readRes.exit}`,
      data: { cpExit: cpRes.code, verified },
    };
  }

  const outsideTarget = ctx.hostSpec.projects
    ? `${ctx.hostSpec.projects.replace(/[\\/]+$/, "")}/${fileName}`
    : ctx.hostSpec.os === "windows"
      ? `C:/Temp/${fileName}`
      : `/tmp/${fileName}`;

  const directRes = await ctx.transport.cli([
    "cp",
    "--json",
    "--conflict",
    "replace",
    localSrc,
    `${ctx.tuiosHost}:${outsideTarget}`,
  ]);
  const directEvents = parseJsonLines(directRes.stdout);
  const directFail = directEvents.find((e) => e.event === "failed");
  const directRefused = directRes.code === 4 || directFail?.code === "forbidden";
  if (!directRefused) {
    ctx.cleanup.remoteFiles.add(outsideTarget);
    await removeRemoteFile(ctx, outsideTarget);
  }

  ctx.cleanup.remoteFiles.add(`~/Downloads/tuios/${fileName}`);
  const recvRes = await ctx.transport.cli([
    "cp",
    "--json",
    "--conflict",
    "replace",
    localSrc,
    `${ctx.tuiosHost}:`,
  ]);
  const recvEvents = parseJsonLines(recvRes.stdout);
  const doneEvent = recvEvents.find((e) => e.event === "done");
  const remoteDst = joinRemoteFile(doneEvent?.dst, fileName, ctx.hostSpec.os, ctx.tuiosHost);
  ctx.cleanup.remoteFiles.add(remoteDst);

  let verified = false;
  let movedVerified = false;
  const movedTarget = ctx.hostSpec.projects
    ? `${ctx.hostSpec.projects.replace(/[\\/]+$/, "")}/${ctx.prefix}-put-moved.txt`
    : ctx.hostSpec.os === "windows"
      ? `C:/Temp/${ctx.prefix}-put-moved.txt`
      : `/tmp/${ctx.prefix}-put-moved.txt`;
  if (recvRes.code === 0) {
    const readRes = await readRemoteFileViaExec(ctx, remoteDst);
    verified = readRes.exit === 0 && readRes.stdout.includes(payload);
    if (verified) {
      ctx.cleanup.remoteFiles.add(movedTarget);
      const moveRes =
        ctx.hostSpec.os === "windows"
          ? await execOnHost(ctx, [
              "powershell",
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              `Move-Item -Force -LiteralPath ${toPowerShellPathExpr(remoteDst)} -Destination ${toPowerShellPathExpr(movedTarget)}`,
            ])
          : await execOnHost(ctx, ["mv", "-f", remoteDst, movedTarget]);
      if (moveRes.exit === 0) {
        const readMoved = await readRemoteFileViaExec(ctx, movedTarget);
        movedVerified = readMoved.exit === 0 && readMoved.stdout.includes(payload);
      }
      await removeRemoteFile(ctx, movedTarget);
    }
  }
  const removed = await removeRemoteFile(ctx, remoteDst);
  ctx.fs.rm(localSrc);

  const status =
    directRes.code === 0 && verified && movedVerified
      ? "ok"
      : directRefused && verified && movedVerified
        ? "partial"
        : "error";

  const detail = [
    directRes.code === 0
      ? "direct path allowed"
      : directRefused
        ? `direct refused (exit ${directRes.code}, files_roots)`
        : `direct failed (exit ${directRes.code})`,
    `receive_dir=${verified ? "ok" : `failed(exit ${recvRes.code})`}`,
    `move_via_exec=${movedVerified ? "ok" : "failed"}`,
    `removed=${removed}`,
  ].join(", ");

  return {
    status,
    command: "tuios cp --json --conflict replace <local> <host>:<path> & <host>: + mv via exec",
    detail,
    data: {
      directExit: directRes.code,
      directRefused,
      directErrorCode: directFail?.code ?? null,
      receiveExit: recvRes.code,
      receiveVerified: verified,
      movedVerified,
      removed,
    },
  };
}

async function opOpen(ctx) {
  const sessName = `${ctx.prefix}-open`;
  const sessionParams = {
    name: sessName,
    window_name: "win-1",
    width: 120,
    height: 40,
  };
  if (ctx.probeCwd) sessionParams.cwd = ctx.probeCwd;

  const sess = await ctx.transport.call(ctx.tuiosHost, "new-session", sessionParams);
  ctx.cleanup.sessions.add(sess.session ?? sessName);
  const win1Id = sess.window_id;
  if (!win1Id) {
    return {
      status: "error",
      command: "new-session + split-window + new-window",
      detail: "new-session returned no window_id",
      data: { sess },
    };
  }

  const splitRes = await ctx.transport.call(ctx.tuiosHost, "split-window", {
    session: sessName,
    window: win1Id,
    side: "right",
    focus: false,
    name: "pane-2",
  });
  const splitOk = Boolean(splitRes.window_id && splitRes.window_id !== win1Id);

  const beforeBg = await ctx.transport.call(ctx.tuiosHost, "list-windows", { session: sessName });
  const focusBeforeBg = extractFocusedWindowId(beforeBg);

  const bgWin = await ctx.transport.call(ctx.tuiosHost, "new-window", {
    session: sessName,
    name: "bg-win",
    focus: false,
    ...(ctx.probeCwd ? { cwd: ctx.probeCwd } : {}),
  });
  const afterBg = await ctx.transport.call(ctx.tuiosHost, "list-windows", { session: sessName });
  const focusAfterBg = extractFocusedWindowId(afterBg);
  const bgKeptFocus = focusBeforeBg === focusAfterBg && focusAfterBg !== bgWin.window_id;

  const fgWin = await ctx.transport.call(ctx.tuiosHost, "new-window", {
    session: sessName,
    name: "fg-win",
    focus: true,
    ...(ctx.probeCwd ? { cwd: ctx.probeCwd } : {}),
  });
  const afterFg = await ctx.transport.call(ctx.tuiosHost, "list-windows", { session: sessName });
  const focusAfterFg = extractFocusedWindowId(afterFg);
  const fgMovedFocus = focusAfterFg === fgWin.window_id;

  const argvCommand =
    ctx.hostSpec.os === "windows"
      ? ["cmd", "/c", "echo argv-ok"]
      : ["sh", "-c", "printf 'argv-ok\\n'"];
  const argvWin = await ctx.transport.call(ctx.tuiosHost, "new-window", {
    session: sessName,
    name: "argv-win",
    focus: false,
    keep_open: true,
    command: argvCommand,
  });
  const argvOk = Boolean(argvWin.window_id);

  let envAllowed = false;
  let envErrorCode = null;
  let envErrorMessage = null;
  try {
    const envWin = await ctx.transport.call(ctx.tuiosHost, "new-window", {
      session: sessName,
      name: "env-win",
      focus: false,
      env: { LANE_PROBE_OPEN_ENV: "ok" },
    });
    envAllowed = Boolean(envWin.window_id);
  } catch (err) {
    envErrorCode = err.code ?? "error";
    envErrorMessage = err.rpcMessage ?? err.message;
  }

  await ctx.transport.call(ctx.tuiosHost, "kill-session", { session: sessName }).catch(() => {});

  const coreOk = Boolean(win1Id) && splitOk && bgKeptFocus && fgMovedFocus && argvOk;
  const status = !coreOk ? "error" : envAllowed ? "ok" : "partial";
  const detail = [
    `session=ok`,
    `2panes=${splitOk}`,
    `bg_no_focus=${bgKeptFocus}`,
    `fg_focus=${fgMovedFocus}`,
    `argv=${argvOk}`,
    envAllowed ? "env=allowed" : `env=refused(${envErrorCode})`,
  ].join(", ");

  return {
    status,
    command: "new-session + split-window + new-window(focus/bg/argv/env)",
    detail,
    data: {
      sessionOk: Boolean(win1Id),
      splitOk,
      bgKeptFocus,
      fgMovedFocus,
      argvOk,
      envAllowed,
      envErrorCode,
      envErrorMessage,
    },
  };
}

async function opSend(ctx) {
  const { session, windowId } = await ensureMainSession(ctx);
  const typePrefix = `PROBE_TYPE_`;
  const pastePrefix = `PROBE_PASTE_`;
  const typeMarker = `${typePrefix}${ctx.issue}`;
  const pasteMarker = `${pastePrefix}${ctx.issue}`;
  const typeCmd =
    ctx.hostSpec.os === "windows"
      ? `Write-Output ('${typePrefix}' + '${ctx.issue}')`
      : `printf '%s%s\\n' '${typePrefix}' '${ctx.issue}'`;
  const pasteCmd =
    ctx.hostSpec.os === "windows"
      ? `Write-Output ('${pastePrefix}' + '${ctx.issue}')`
      : `printf '%s%s\\n' '${pastePrefix}' '${ctx.issue}'`;

  await ctx.transport.call(ctx.tuiosHost, "send-text", {
    session,
    window: windowId,
    text: typeCmd,
    paste: false,
    submit: true,
  });
  const typed = await pollCaptureFor(ctx, session, windowId, typeMarker);

  await ctx.transport.call(ctx.tuiosHost, "send-text", {
    session,
    window: windowId,
    text: pasteCmd,
    paste: true,
    submit: true,
  });
  const pasted = await pollCaptureFor(ctx, session, windowId, pasteMarker);

  ctx.state.lastMarker = pasteMarker;
  const ok = typed.matched && pasted.matched;
  return {
    status: ok ? "ok" : "error",
    command: "send-text(paste=false/true, submit=true) + capture-pane",
    detail: `type=${typed.matched}, paste=${pasted.matched}`,
    data: { typedMatched: typed.matched, pastedMatched: pasted.matched },
  };
}

async function opKeys(ctx) {
  const { session } = await ensureMainSession(ctx);
  const win = await ctx.transport.call(ctx.tuiosHost, "new-window", {
    session,
    name: "keys-probe",
    focus: false,
  });
  const windowId = win.window_id;
  try {
    const blockCmd = ctx.hostSpec.os === "windows" ? "ping -n 30 127.0.0.1" : "sleep 30";
    await ctx.transport.call(ctx.tuiosHost, "send-text", {
      session,
      window: windowId,
      text: blockCmd,
      paste: false,
      submit: true,
    });
    await ctx.sleep(ctx.shortWaitMs);

    const sequence = ["C-c", "Escape", "Up", "C-c", "Enter"];
    const results = {};
    for (const key of sequence) {
      const res = await ctx.transport.call(ctx.tuiosHost, "send-keys", {
        session,
        window: windowId,
        keys: key,
      });
      results[key] = res.keys ?? 1;
    }

    return {
      status: "ok",
      command: "send-keys(C-c, Escape, Up, Enter)",
      detail: "accepted C-c, Escape, Up, Enter",
      data: { results },
    };
  } finally {
    await ctx.transport.call(ctx.tuiosHost, "close-window", { session, window: windowId }).catch(() => {});
  }
}

async function opCapture(ctx) {
  const { session, windowId } = await ensureMainSession(ctx);
  const marker = ctx.state.lastMarker ?? `PROBE_CAP_${ctx.issue}`;
  if (!ctx.state.lastMarker) {
    await ctx.transport.call(ctx.tuiosHost, "send-text", {
      session,
      window: windowId,
      text: `echo ${marker}`,
      paste: false,
      submit: true,
    });
    await pollCaptureFor(ctx, session, windowId, marker);
  }

  const visible = await ctx.transport.call(ctx.tuiosHost, "capture-pane", {
    session,
    window: windowId,
    source: "visible",
    trim: true,
  });
  const recent = await ctx.transport.call(ctx.tuiosHost, "capture-pane", {
    session,
    window: windowId,
    source: "recent",
    lines: 10,
    trim: true,
  });

  const visibleOk = typeof visible.content === "string";
  const recentOk = typeof recent.content === "string" && recent.content.includes(marker);
  return {
    status: visibleOk && recentOk ? "ok" : "error",
    command: "capture-pane(visible & recent, lines=10, trim=true)",
    detail: `visible=${visibleOk}, recent_marker=${recentOk}, boot_id=${Boolean(recent.boot_id)}`,
    data: {
      visibleLen: visible.content?.length ?? 0,
      recentLen: recent.content?.length ?? 0,
      markerFound: recentOk,
      trimmed: recent.trimmed ?? null,
      historyRows: recent.history_rows ?? null,
      bootId: recent.boot_id ?? null,
    },
  };
}

async function opStatus(ctx) {
  const { session } = await ensureMainSession(ctx);
  const winRes = await ctx.transport.call(ctx.tuiosHost, "new-window", {
    session,
    name: "status-probe",
    focus: false,
  });
  const windowId = winRes.window_id;
  ctx.state.statusWindowId = windowId;

  const initial = await ctx.transport.call(ctx.tuiosHost, "get-agent-state", {
    session,
    window: windowId,
  });
  const initialNone = (initial.state ?? "none") === "none" && (initial.agent_state_at ?? 0) === 0;

  await ctx.transport.call(ctx.tuiosHost, "set-agent-state", {
    session,
    window: windowId,
    state: "working",
    message: "probe A3 check",
  });
  const first = await ctx.transport.call(ctx.tuiosHost, "get-agent-state", {
    session,
    window: windowId,
  });

  await ctx.sleep(ctx.statusWaitMs);
  await ctx.transport.call(ctx.tuiosHost, "set-agent-state", {
    session,
    window: windowId,
    state: "working",
    message: "probe A3 check",
  });
  const second = await ctx.transport.call(ctx.tuiosHost, "get-agent-state", {
    session,
    window: windowId,
  });

  await ctx.transport.call(ctx.tuiosHost, "send-text", {
    session,
    window: windowId,
    text: "echo status-typing-check",
    paste: false,
    submit: true,
  });
  await ctx.sleep(ctx.shortWaitMs);
  const afterType = await ctx.transport.call(ctx.tuiosHost, "get-agent-state", {
    session,
    window: windowId,
  });

  const at1 = first.agent_state_at ?? 0;
  const at2 = second.agent_state_at ?? 0;
  const at3 = afterType.agent_state_at ?? 0;
  const repeatMovedTimestamp = at1 > 0 && at2 !== at1;
  const typingMovedTimestamp = at2 > 0 && at3 !== at2;

  const hasHostClockFromState =
    typeof afterType.agent_state_at === "number" &&
    afterType.agent_state_at > 0 &&
    typeof afterType.evidence_age_ms === "number";

  const winInfo = await ctx.transport.call(ctx.tuiosHost, "get-window", {
    session,
    window: windowId,
  });
  const title = extractWindowName(winInfo);

  let defaultTitle = null;
  try {
    const unnamedWin = await ctx.transport.call(ctx.tuiosHost, "new-window", {
      session,
      focus: false,
    });
    if (unnamedWin?.window_id) {
      await ctx.sleep(ctx.shortWaitMs);
      const unnamedInfo = await ctx.transport.call(ctx.tuiosHost, "get-window", {
        session,
        window: unnamedWin.window_id,
      });
      defaultTitle = unnamedInfo?.title ?? extractWindowName(unnamedInfo);
      await ctx.transport
        .call(ctx.tuiosHost, "close-window", { session, window: unnamedWin.window_id })
        .catch(() => {});
    }
  } catch {}

  let app = null;
  let detectNote = null;
  try {
    const detect = await ctx.transport.call(ctx.tuiosHost, "explain-agent-detect", {
      session,
      window: windowId,
    });
    app = detect?.process?.comm ?? detect?.process?.argv0 ?? detect?.process?.name ?? null;
    if (!app) detectNote = detect?.reason ?? detect?.verdict ?? detect?.note ?? "no process info";
  } catch (err) {
    detectNote = err.code ?? err.message;
  }

  const cleanA3 = !repeatMovedTimestamp && !typingMovedTimestamp;
  const status =
    initialNone && first.state === "working" && cleanA3 && Boolean(app) ? "ok" : "partial";

  const detail = [
    `init_none=${initialNone}`,
    `repeat_moved_ts=${repeatMovedTimestamp}`,
    `typing_moved_ts=${typingMovedTimestamp}`,
    `clock=${hasHostClockFromState ? "from_state" : "needs_exec"}`,
    `title=${Boolean(title)}`,
    app ? `app=${app}` : `app=not_possible(${detectNote ?? "absent"})`,
  ].join(", ");

  return {
    status,
    command: "get-agent-state + set-agent-state + get-window + explain-agent-detect",
    detail,
    data: {
      initialState: initial.state ?? null,
      initialAt: initial.agent_state_at ?? null,
      at1,
      at2,
      at3,
      evidenceAgeMs: afterType.evidence_age_ms ?? null,
      repeatMovedTimestamp,
      typingMovedTimestamp,
      hasHostClockFromState,
      title,
      defaultTitle,
      app,
      appAvailable: Boolean(app),
      detectNote,
    },
  };
}

async function opWatch(ctx) {
  const { session, windowId: fallbackWin } = await ensureMainSession(ctx);
  const windowId = ctx.state.statusWindowId ?? fallbackWin;

  const subRes = await ctx.transport.subscribeOnce(
    ctx.tuiosHost,
    { session, window: windowId, types: ["agent-state"] },
    async () => {
      await ctx.transport.call(ctx.tuiosHost, "set-agent-state", {
        session,
        window: windowId,
        state: "done",
        message: "probe watch trigger",
      });
    },
    (ev) => {
      if (ev?.type !== "agent-state") return false;
      const evWin = ev.window ?? ev.window_id;
      if (evWin && evWin !== windowId) return false;
      return (ev.state ?? ev.new_state) === "done";
    },
    DEFAULT_WATCH_TIMEOUT_MS,
  );

  let cliHostsAck = null;
  if (!ctx.tuiosHost) {
    const cliRes = await ctx.transport.cli(
      ["subscribe", "--hosts", "--types", "agent-state", "--timeout", "300"],
      { timeoutMs: 5_000 },
    );
    const lines = parseJsonLines(cliRes.stdout);
    const first = lines[0] ?? null;
    cliHostsAck = Boolean(first?.boot_id && typeof first?.seq === "number");
  }

  const streamOk = Boolean(subRes.ack?.boot_id) && Boolean(subRes.event);
  const status =
    streamOk && (cliHostsAck === null || cliHostsAck)
      ? "ok"
      : streamOk
        ? "partial"
        : "error";

  const detail = [
    `ack_boot_id=${Boolean(subRes.ack?.boot_id)}`,
    `event_received=${Boolean(subRes.event)}`,
    cliHostsAck !== null ? `cli_hosts_ack=${cliHostsAck}` : null,
  ]
    .filter(Boolean)
    .join(", ");

  return {
    status,
    command: ctx.tuiosHost
      ? "subscribe(agent-state) + set-agent-state(done)"
      : "subscribe(agent-state) + tuios subscribe --hosts --timeout 300",
    detail,
    data: {
      bootId: subRes.ack?.boot_id ?? null,
      seq: subRes.ack?.seq ?? null,
      eventType: subRes.event?.type ?? null,
      eventState: subRes.event?.state ?? subRes.event?.new_state ?? null,
      cliHostsAck,
    },
  };
}

async function opAlive(ctx) {
  const { session } = await ensureMainSession(ctx);
  const win = await ctx.transport.call(ctx.tuiosHost, "new-window", {
    session,
    name: "alive-check",
    focus: false,
  });
  const winId = win.window_id;

  const beforeGet = await ctx.transport.call(ctx.tuiosHost, "get-window", {
    session,
    window: winId,
  });
  const beforeList = await ctx.transport.call(ctx.tuiosHost, "list-windows", { session });
  const aliveBefore =
    extractWindowId(beforeGet) === winId &&
    extractWindows(beforeList).some((w) => extractWindowId(w) === winId);

  await ctx.transport.call(ctx.tuiosHost, "close-window", { session, window: winId });

  let afterErrorCode = null;
  try {
    await ctx.transport.call(ctx.tuiosHost, "get-window", { session, window: winId });
  } catch (err) {
    afterErrorCode = err.code ?? "error";
  }
  const afterList = await ctx.transport.call(ctx.tuiosHost, "list-windows", { session });
  const absentAfter =
    Boolean(afterErrorCode) &&
    !extractWindows(afterList).some((w) => extractWindowId(w) === winId);

  return {
    status: aliveBefore && absentAfter ? "ok" : "error",
    command: "get-window + list-windows before/after close-window",
    detail: `before=${aliveBefore}, after_gone=${absentAfter}(${afterErrorCode ?? "still_present"})`,
    data: { aliveBefore, absentAfter, afterErrorCode },
  };
}

async function opRename(ctx) {
  const oldSess = `${ctx.prefix}-rename-old`;
  const newSess = `${ctx.prefix}-rename-new`;

  const created = await ctx.transport.call(ctx.tuiosHost, "new-session", {
    name: oldSess,
    window_name: "before-win",
    width: 120,
    height: 40,
  });
  ctx.cleanup.sessions.add(created.session ?? oldSess);
  const winId = created.window_id;

  await ctx.transport.call(ctx.tuiosHost, "set-window", {
    session: oldSess,
    window: winId,
    name: "after-win",
  });
  const winAfter = await ctx.transport.call(ctx.tuiosHost, "get-window", {
    session: oldSess,
    window: winId,
  });
  const winRenamed = extractWindowName(winAfter) === "after-win";

  await ctx.transport.call(ctx.tuiosHost, "rename-session", {
    session: oldSess,
    name: newSess,
  });
  ctx.cleanup.sessions.add(newSess);
  const sessionsAfter = extractSessionNames(
    await ctx.transport.call(ctx.tuiosHost, "list-sessions"),
  );
  const sessRenamed = sessionsAfter.includes(newSess) && !sessionsAfter.includes(oldSess);

  await ctx.transport.call(ctx.tuiosHost, "kill-session", { session: newSess }).catch(() => {});

  return {
    status: winRenamed && sessRenamed ? "ok" : "error",
    command: "set-window(name) + rename-session",
    detail: `window_rename=${winRenamed}, session_rename=${sessRenamed}`,
    data: { winRenamed, sessRenamed },
  };
}

async function opFocus(ctx) {
  const { session, windowId: winA } = await ensureMainSession(ctx);
  const winBRes = await ctx.transport.call(ctx.tuiosHost, "new-window", {
    session,
    name: "focus-b",
    focus: false,
  });
  const winB = winBRes.window_id;

  await ctx.transport.call(ctx.tuiosHost, "focus-window", { session, window: winA });
  const listA = await ctx.transport.call(ctx.tuiosHost, "list-windows", { session });
  const focusedA = extractFocusedWindowId(listA) === winA;

  await ctx.transport.call(ctx.tuiosHost, "focus-window", { session, window: winB });
  const listB = await ctx.transport.call(ctx.tuiosHost, "list-windows", { session });
  const focusedB = extractFocusedWindowId(listB) === winB;

  let switchStatus = "ok";
  try {
    await ctx.transport.call(ctx.tuiosHost, "switch-session", { name: session });
  } catch (err) {
    switchStatus = err.code ?? "error";
  }

  await ctx.transport.call(ctx.tuiosHost, "close-window", { session, window: winB }).catch(() => {});

  return {
    status: focusedA && focusedB ? "ok" : "error",
    command: "focus-window + switch-session",
    detail: `focus_a=${focusedA}, focus_b=${focusedB}, switch_session=${switchStatus}`,
    data: { focusedA, focusedB, switchSession: switchStatus },
  };
}

async function opClose(ctx) {
  const closeSess = `${ctx.prefix}-close`;

  const created = await ctx.transport.call(ctx.tuiosHost, "new-session", {
    name: closeSess,
    window_name: "p1",
    width: 120,
    height: 40,
  });
  ctx.cleanup.sessions.add(created.session ?? closeSess);
  const w1 = created.window_id;
  const split = await ctx.transport.call(ctx.tuiosHost, "split-window", {
    session: closeSess,
    window: w1,
    side: "right",
    focus: false,
    name: "p2",
  });
  const w2 = split.window_id;

  await ctx.transport.call(ctx.tuiosHost, "close-window", { session: closeSess, window: w2 });
  const afterCloseWin = extractWindows(
    await ctx.transport.call(ctx.tuiosHost, "list-windows", { session: closeSess }),
  );
  const paneClosedSessionAlive =
    afterCloseWin.some((w) => extractWindowId(w) === w1) &&
    !afterCloseWin.some((w) => extractWindowId(w) === w2);

  await ctx.transport.call(ctx.tuiosHost, "kill-session", { session: closeSess });
  const sessionsAfterKill = extractSessionNames(
    await ctx.transport.call(ctx.tuiosHost, "list-sessions"),
  );
  const sessionKilled = !sessionsAfterKill.includes(closeSess);

  return {
    status: paneClosedSessionAlive && sessionKilled ? "ok" : "error",
    command: "close-window + kill-session",
    detail: `close_pane_keeps_session=${paneClosedSessionAlive}, kill_session=${sessionKilled}`,
    data: { paneClosedSessionAlive, sessionKilled },
  };
}

async function opIsCurrent(ctx) {
  const { session } = await ensureMainSession(ctx);

  const probeCmd =
    ctx.hostSpec.os === "windows"
      ? [
          "cmd",
          "/c",
          "echo PROBE_IC env=%TUIOS_ENV% pane=%TUIOS_PANE_ID% sess=%TUIOS_SESSION%& tuios whoami --json",
        ]
      : [
          "sh",
          "-c",
          'printf "PROBE_IC env=%s pane=%s sess=%s\\n" "$TUIOS_ENV" "$TUIOS_PANE_ID" "$TUIOS_SESSION"; (command -v tuios >/dev/null && tuios whoami --json) || "$HOME/.local/bin/tuios" whoami --json',
        ];

  const win = await ctx.transport.call(ctx.tuiosHost, "new-window", {
    session,
    name: "is-current-probe",
    focus: false,
    keep_open: true,
    command: probeCmd,
  });
  const winId = win.window_id;

  let outsideInPane = null;
  let outsideMatchesProbe = false;
  if (!ctx.tuiosHost) {
    const outCli = await ctx.transport.cli(["whoami", "--json"]);
    if (outCli.code === 0) {
      try {
        const parsed = JSON.parse(outCli.stdout);
        outsideInPane = Boolean(parsed.in_pane);
        outsideMatchesProbe = parsed.window_id === winId;
      } catch {
        outsideInPane = null;
      }
    }
  } else {
    const outExec =
      ctx.hostSpec.os === "windows"
        ? await execOnHost(ctx, ["tuios", "whoami", "--json"])
        : await execOnHost(ctx, [
            "sh",
            "-c",
            '(command -v tuios >/dev/null && tuios whoami --json) || "$HOME/.local/bin/tuios" whoami --json',
          ]);
    if (outExec.exit === 0) {
      try {
        const parsed = JSON.parse(outExec.stdout);
        outsideInPane = Boolean(parsed.in_pane);
        outsideMatchesProbe = parsed.window_id === winId;
      } catch {
        outsideInPane = null;
      }
    }
  }

  const captured = await pollCaptureFor(ctx, session, winId, '"in_pane"');
  const fallbackCaptured = captured.matched ? captured : await pollCaptureFor(ctx, session, winId, "PROBE_IC");
  const content = fallbackCaptured.content;
  const hasEnv1 = content.includes("env=1");
  const hasPaneId = content.includes(`pane=${winId}`);
  const hasSession = content.includes(`sess=${session}`);
  let insideWhoami = parseJsonLines(content).find(
    (obj) => obj && ("in_pane" in obj || "window_id" in obj),
  );
  if (!insideWhoami) {
    const start = content.indexOf("{");
    const end = content.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        const parsed = JSON.parse(content.slice(start, end + 1));
        if (parsed && ("in_pane" in parsed || "window_id" in parsed)) insideWhoami = parsed;
      } catch {}
    }
  }
  const insideWhoamiOk = Boolean(
    insideWhoami &&
      insideWhoami.in_pane &&
      (insideWhoami.window_id === winId || insideWhoami.pane?.window_id === winId || insideWhoami.pane?.id === winId),
  );

  await ctx.transport.call(ctx.tuiosHost, "close-window", { session, window: winId }).catch(() => {});

  const envVarsOk = hasEnv1 && hasPaneId && hasSession;
  const ok = !outsideMatchesProbe && (envVarsOk || insideWhoamiOk);
  const status = ok && envVarsOk && insideWhoamiOk ? "ok" : ok ? "partial" : "error";
  const detail = [
    `outside_in_pane=${outsideInPane}`,
    `outside_matches_probe=${outsideMatchesProbe}`,
    `env_vars=${envVarsOk}`,
    `inside_whoami=${insideWhoamiOk}`,
  ].join(", ");

  return {
    status,
    command: "whoami --json (outside & inside pane) + TUIOS_* env vars",
    detail,
    data: {
      outsideInPane,
      outsideMatchesProbe,
      hasEnv1,
      hasPaneId,
      hasSession,
      insideWhoamiOk,
    },
  };
}

async function opSplit(ctx) {
  const { session, windowId } = await ensureMainSession(ctx);

  const splitV = await ctx.transport.call(ctx.tuiosHost, "split-window", {
    session,
    window: windowId,
    side: "right",
    focus: false,
    name: "split-v",
  });
  const splitH = await ctx.transport.call(ctx.tuiosHost, "split-window", {
    session,
    window: windowId,
    side: "down",
    focus: false,
    name: "split-h",
  });

  const vId = splitV.window_id;
  const hId = splitH.window_id;
  const distinct = Boolean(vId && hId && vId !== windowId && hId !== windowId && vId !== hId);

  const marker = `PROBE_SPLIT_${ctx.issue}`;
  await ctx.transport.call(ctx.tuiosHost, "send-text", {
    session,
    window: vId,
    text: `echo ${marker}`,
    paste: false,
    submit: true,
  });
  const cap = await pollCaptureFor(ctx, session, vId, marker);

  await ctx.transport.call(ctx.tuiosHost, "close-window", { session, window: vId });
  await ctx.transport.call(ctx.tuiosHost, "close-window", { session, window: hId });
  const remaining = extractWindows(
    await ctx.transport.call(ctx.tuiosHost, "list-windows", { session }),
  );
  const closedCleanly =
    !remaining.some((w) => extractWindowId(w) === vId) &&
    !remaining.some((w) => extractWindowId(w) === hId);

  return {
    status: distinct && cap.matched && closedCleanly ? "ok" : "error",
    command: "split-window(vertical/right & horizontal/down) + send/capture/close",
    detail: `distinct=${distinct}, addressable=${cap.matched}, closed=${closedCleanly}`,
    data: { distinct, addressable: cap.matched, closedCleanly },
  };
}

async function opAdopt(ctx) {
  const adoptSess = `${ctx.prefix}-adopt`;

  const created = await ctx.transport.call(ctx.tuiosHost, "new-session", {
    name: adoptSess,
    window_name: "adopt-target",
    width: 120,
    height: 40,
  });
  ctx.cleanup.sessions.add(created.session ?? adoptSess);

  const listed = extractWindows(
    await ctx.transport.call(ctx.tuiosHost, "list-windows", { session: adoptSess }),
  );
  const nativeId = extractWindowId(listed[0]);
  if (!nativeId) {
    return {
      status: "error",
      command: "list-windows -> get-window + capture-pane + get-agent-state",
      detail: "list-windows returned no native window_id",
      data: {},
    };
  }

  const win = await ctx.transport.call(ctx.tuiosHost, "get-window", {
    session: adoptSess,
    window: nativeId,
  });
  const cap = await ctx.transport.call(ctx.tuiosHost, "capture-pane", {
    session: adoptSess,
    window: nativeId,
    source: "visible",
    trim: true,
  });
  const state = await ctx.transport.call(ctx.tuiosHost, "get-agent-state", {
    session: adoptSess,
    window: nativeId,
  });

  await ctx.transport.call(ctx.tuiosHost, "kill-session", { session: adoptSess }).catch(() => {});

  const ok =
    extractWindowId(win) === nativeId &&
    typeof cap.content === "string" &&
    typeof state.state === "string";

  return {
    status: ok ? "ok" : "error",
    command: "list-windows -> get-window + capture-pane + get-agent-state",
    detail: `adopted=${ok}, state=${state.state ?? "none"}`,
    data: { adopted: ok, state: state.state ?? null },
  };
}

async function opFind(ctx) {
  const { session: ownSession } = await ensureMainSession(ctx);
  const extSession = `${ctx.prefix}-ext`;
  const extWinName = `${ctx.prefix}-ext-win`;

  const created = await ctx.transport.call(ctx.tuiosHost, "new-session", {
    name: extSession,
    window_name: extWinName,
    width: 120,
    height: 40,
  });
  ctx.cleanup.sessions.add(created.session ?? extSession);

  const sessions = extractSessionNames(await ctx.transport.call(ctx.tuiosHost, "list-sessions"));
  const foundOwnSession = sessions.includes(ownSession);
  const foundExtSession = sessions.includes(extSession);

  const extWindows = extractWindows(
    await ctx.transport.call(ctx.tuiosHost, "list-windows", { session: extSession }),
  );
  const foundExtWindow = extWindows.some((w) => extractWindowName(w) === extWinName);

  const missingName = `${ctx.prefix}-does-not-exist`;
  const missingIsNull =
    !sessions.includes(missingName) &&
    !extWindows.some((w) => extractWindowName(w) === missingName);

  await ctx.transport.call(ctx.tuiosHost, "kill-session", { session: extSession }).catch(() => {});

  const ok = foundOwnSession && foundExtSession && foundExtWindow && missingIsNull;
  return {
    status: ok ? "ok" : "error",
    command: "list-sessions + list-windows (own, external, missing)",
    detail: `own=${foundOwnSession}, ext_sess=${foundExtSession}, ext_win=${foundExtWindow}, missing_null=${missingIsNull}`,
    data: { foundOwnSession, foundExtSession, foundExtWindow, missingIsNull },
  };
}

async function opEpoch(ctx) {
  const hello1 = await ctx.transport.call(ctx.tuiosHost, "hello", {
    client: "lane-probe",
    version: "1",
    protocol: 1,
  });
  const hello2 = await ctx.transport.call(ctx.tuiosHost, "hello", {
    client: "lane-probe",
    version: "1",
    protocol: 1,
  });

  const sub1 = await ctx.transport.subscribeOnce(
    ctx.tuiosHost,
    { types: ["agent-state"] },
    null,
    null,
    100,
  );
  const sub2 = await ctx.transport.subscribeOnce(
    ctx.tuiosHost,
    { types: ["agent-state"] },
    null,
    null,
    100,
  );

  let hostInstance = ctx.state.hostEntry?.instance ?? null;
  if (ctx.tuiosHost && !hostInstance) {
    const cliRes = await ctx.transport.cli(["hosts", "--json"]);
    if (cliRes.code === 0) {
      try {
        const parsed = JSON.parse(cliRes.stdout);
        const list = Array.isArray(parsed) ? parsed : (parsed?.hosts ?? []);
        hostInstance =
          list.find((h) => h?.host === ctx.tuiosHost || h?.name === ctx.tuiosHost)?.instance ?? null;
      } catch {
        hostInstance = null;
      }
    }
  }

  const inst1 = hello1.instance ?? null;
  const inst2 = hello2.instance ?? null;
  const boot1 = sub1.ack?.boot_id ?? null;
  const boot2 = sub2.ack?.boot_id ?? null;

  const instanceStable = Boolean(inst1 && inst1 === inst2);
  const bootIdStable = Boolean(boot1 && boot1 === boot2);
  const status =
    instanceStable && bootIdStable
      ? "ok"
      : instanceStable || bootIdStable
        ? "partial"
        : "error";

  const detail = [
    `hello.instance=${instanceStable ? "stable" : "absent/changed"}`,
    `subscribe.boot_id=${bootIdStable ? "stable" : "absent/changed"}`,
    ctx.tuiosHost ? `hosts.instance=${Boolean(hostInstance)}` : null,
  ]
    .filter(Boolean)
    .join(", ");

  return {
    status,
    command: "hello.instance x2 + subscribe.boot_id x2 (no restart)",
    detail,
    data: {
      instancePresent: Boolean(inst1),
      instanceStable,
      bootIdPresent: Boolean(boot1),
      bootIdStable,
      hostInstancePresent: Boolean(hostInstance),
    },
  };
}

export const OPERATIONS = [
  { name: "available", summary: "Daemon reachability and version", run: opAvailable },
  { name: "exec", summary: "Argv quoting, env, stdout/stderr, non-zero exit", run: opExec },
  { name: "put", summary: "File copy via tuios cp (direct & receive folder)", run: opPut },
  { name: "open", summary: "Session/window modes, focus/bg, 2 panes, argv, env", run: opOpen },
  { name: "send", summary: "send-text plain typing, bracketed paste, submit", run: opSend },
  { name: "keys", summary: "send-keys with tmux-style key names", run: opKeys },
  { name: "capture", summary: "capture-pane visible and recent scrollback", run: opCapture },
  { name: "status", summary: "AgentObservation fields and Audit A3 timestamps", run: opStatus },
  { name: "watch", summary: "Live agent-state event subscription", run: opWatch },
  { name: "alive", summary: "Window presence before and after close-window", run: opAlive },
  { name: "rename", summary: "set-window name and rename-session", run: opRename },
  { name: "focus", summary: "focus-window switching and switch-session check", run: opFocus },
  { name: "close", summary: "close-window single pane and kill-session", run: opClose },
  { name: "isCurrent", summary: "whoami and TUIOS_* pane identity", run: opIsCurrent },
  { name: "split", summary: "split-window vertical/horizontal addressability", run: opSplit },
  { name: "adopt", summary: "Address pre-existing window by native window_id", run: opAdopt },
  { name: "find", summary: "Find own/external session & window by full name", run: opFind },
  { name: "epoch", summary: "Stable daemon instance and boot_id (no restart)", run: opEpoch },
];

async function checkTools(ctx) {
  const names = ["git", "gh", "node"];
  const results = {};
  for (const tool of names) {
    const started = performance.now();
    try {
      const argv =
        ctx.hostSpec.os === "windows"
          ? ["where.exe", tool]
          : ["sh", "-c", 'command -v "$1"', "_", tool];
      const res = await execOnHost(ctx, argv, { env: { GIT_TERMINAL_PROMPT: "0" } });
      const firstLine = res.stdout.trim().split(/\r?\n/)[0]?.trim() || null;
      results[tool] = {
        found: res.exit === 0 && Boolean(firstLine),
        path: firstLine,
        exitCode: res.exit,
        ms: Math.round(performance.now() - started),
      };
    } catch (err) {
      results[tool] = {
        found: false,
        path: null,
        exitCode: 1,
        ms: Math.round(performance.now() - started),
        detail: err.message,
      };
    }
  }
  return results;
}

async function checkGithub(ctx) {
  if (!ctx.parityRepo) return { ghAuth: null, gitLsRemote: null };

  const ghStarted = performance.now();
  let ghAuth;
  try {
    const res = await execOnHost(ctx, ["gh", "auth", "status"], {
      env: { GIT_TERMINAL_PROMPT: "0" },
    });
    ghAuth = {
      found: res.exit === 0,
      path: null,
      exitCode: res.exit,
      ms: Math.round(performance.now() - ghStarted),
      detail: res.exit === 0 ? "authenticated" : `exit ${res.exit}`,
    };
  } catch (err) {
    ghAuth = {
      found: false,
      path: null,
      exitCode: 1,
      ms: Math.round(performance.now() - ghStarted),
      detail: err.code ?? "error",
    };
  }

  const gitStarted = performance.now();
  let gitLsRemote;
  try {
    const res = await execOnHost(
      ctx,
      ["git", "ls-remote", `https://github.com/${ctx.parityRepo}.git`, "HEAD"],
      { env: { GIT_TERMINAL_PROMPT: "0" }, timeoutMs: 20_000 },
    );
    gitLsRemote = {
      found: res.exit === 0,
      path: null,
      exitCode: res.exit,
      ms: Math.round(performance.now() - gitStarted),
      detail: res.exit === 0 ? "reachable" : `exit ${res.exit}`,
    };
  } catch (err) {
    gitLsRemote = {
      found: false,
      path: null,
      exitCode: 1,
      ms: Math.round(performance.now() - gitStarted),
      detail: err.code ?? "error",
    };
  }

  return { ghAuth, gitLsRemote };
}

async function remoteFileExists(ctx, remotePath) {
  try {
    const stat = await ctx.transport.call(ctx.tuiosHost, "file-stat", { path: remotePath });
    if (typeof stat?.exists === "boolean") {
      return stat.exists ? "exists" : "absent";
    }
  } catch {}

  try {
    if (ctx.hostSpec.os === "windows") {
      const res = await execOnHost(ctx, [
        "powershell",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `if (Test-Path -LiteralPath ${toPowerShellPathExpr(remotePath)}) { Write-Output 'EXISTS' } else { Write-Output 'ABSENT' }`,
      ]);
      if (res.exit !== 0 || res.timedOut) return "unverified";
      if (res.stdout.includes("EXISTS")) return "exists";
      if (res.stdout.includes("ABSENT")) return "absent";
      return "unverified";
    }
    const res = remotePath.startsWith("~/")
      ? await execOnHost(ctx, ["sh", "-c", 'test -e "$HOME/$1"', "_", remotePath.slice(2)])
      : await execOnHost(ctx, ["test", "-e", remotePath]);
    if (res.timedOut) return "unverified";
    if (res.exit === 0) return "exists";
    if (res.exit === 1) return "absent";
    return "unverified";
  } catch {
    return "unverified";
  }
}

async function cleanupHost(ctx, reachable) {
  const leftoverSessions = [];
  const leftoverFiles = [];

  for (const localPath of ctx.cleanup.localFiles) {
    try {
      ctx.fs.rm(localPath);
    } catch {}
    try {
      if (ctx.fs.exists(localPath)) leftoverFiles.push(localPath);
    } catch {
      leftoverFiles.push(`${localPath} (unverified)`);
    }
  }

  if (!reachable) {
    return {
      ok: leftoverSessions.length === 0 && leftoverFiles.length === 0,
      leftoverSessions,
      leftoverFiles,
    };
  }

  const ownSessions = new Set(ctx.cleanup.sessions);
  for (const name of ownSessions) {
    try {
      await ctx.transport.call(ctx.tuiosHost, "kill-session", { session: name });
    } catch {}
  }

  for (const remotePath of ctx.cleanup.remoteFiles) {
    try {
      await removeRemoteFile(ctx, remotePath);
    } catch {}
  }

  if (ownSessions.size > 0) {
    try {
      const remaining = new Set(
        extractSessionNames(await ctx.transport.call(ctx.tuiosHost, "list-sessions")),
      );
      for (const name of ownSessions) {
        if (remaining.has(name)) leftoverSessions.push(name);
      }
    } catch {
      for (const name of ownSessions) leftoverSessions.push(name);
    }
  }

  for (const remotePath of ctx.cleanup.remoteFiles) {
    const state = await remoteFileExists(ctx, remotePath);
    if (state === "exists") {
      leftoverFiles.push(remotePath);
    } else if (state === "unverified") {
      leftoverFiles.push(`${remotePath} (unverified)`);
    }
  }

  return {
    ok: leftoverSessions.length === 0 && leftoverFiles.length === 0,
    leftoverSessions,
    leftoverFiles,
  };
}

function defaultFsAdapter() {
  return {
    writeFile: (p, content) => {
      mkdirSync(path.dirname(p), { recursive: true });
      writeFileSync(p, content, "utf8");
    },
    rm: (p) => rmSync(p, { force: true }),
    exists: (p) => existsSync(p),
  };
}

function emptyTools() {
  const miss = { found: false, path: null, exitCode: -1, ms: 0, detail: "host unreachable" };
  return { git: { ...miss }, gh: { ...miss }, node: { ...miss } };
}

export async function runHostProbe(hostSpec, opts = {}) {
  const issue = String(opts.issue ?? DEFAULT_ISSUE);
  const runId = String(opts.runId ?? randomBytes(3).toString("hex"));
  const transport = opts.transport ?? createTransport();
  const isLocal = hostSpec.key === "local" || hostSpec.role === "controller";
  const prefix = `probe-${issue}-${runId}`;

  if (!isLocal && !hostSpec.tuiosHost) {
    const operations = {};
    for (const op of OPERATIONS) {
      operations[op.name] = {
        op: op.name,
        status: "not_possible",
        command: "",
        ms: 0,
        detail: "no tuios host configured for this entry",
      };
    }
    return {
      role: hostSpec.role,
      os: hostSpec.os,
      version: null,
      reachable: false,
      operations,
      tools: emptyTools(),
      githubCheck: { ghAuth: null, gitLsRemote: null },
      cleanup: { ok: true, leftoverSessions: [], leftoverFiles: [] },
    };
  }

  const ctx = {
    hostSpec,
    tuiosHost: isLocal ? null : hostSpec.tuiosHost,
    issue,
    prefix,
    parityRepo: opts.parityRepo ?? null,
    transport,
    probeCwd: isLocal ? (opts.localTmpDir ?? os.tmpdir()) : hostSpec.projects,
    localTmpDir: opts.localTmpDir ?? os.tmpdir(),
    fs: opts.fs ?? defaultFsAdapter(),
    sleep: opts.sleep ?? sleep,
    statusWaitMs: opts.statusWaitMs ?? DEFAULT_STATUS_WAIT_MS,
    shortWaitMs: opts.shortWaitMs ?? 200,
    pollTimeoutMs: opts.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS,
    pollIntervalMs: opts.pollIntervalMs ?? 150,
    state: { version: null, mainSession: null, mainWindowId: null },
    cleanup: { sessions: new Set(), localFiles: new Set(), remoteFiles: new Set() },
  };

  const operations = {};
  let reachable = false;
  let tools = emptyTools();
  let githubCheck = { ghAuth: null, gitLsRemote: null };
  let cleanup = { ok: true, leftoverSessions: [], leftoverFiles: [] };

  if (opts.activeContexts) opts.activeContexts.add(ctx);
  try {
    const availOp = OPERATIONS[0];
    const availStart = performance.now();
    try {
      const res = await availOp.run(ctx);
      operations.available = {
        op: "available",
        status: res.status,
        command: res.command,
        ms: Math.round(performance.now() - availStart),
        detail: res.detail,
        ...(res.data ? { data: res.data } : {}),
      };
      reachable = res.status === "ok" || res.status === "partial";
    } catch (err) {
      operations.available = {
        op: "available",
        status: "error",
        command: ctx.tuiosHost ? "open-host-connection + hello" : "hello",
        ms: Math.round(performance.now() - availStart),
        detail: err.message,
      };
      reachable = false;
    }

    if (!reachable) {
      for (const op of OPERATIONS.slice(1)) {
        operations[op.name] = {
          op: op.name,
          status: "error",
          command: "",
          ms: 0,
          detail: "host unreachable",
        };
      }
    } else {
      for (const op of OPERATIONS.slice(1)) {
        const started = performance.now();
        try {
          const res = await op.run(ctx);
          operations[op.name] = {
            op: op.name,
            status: res.status,
            command: res.command,
            ms: Math.round(performance.now() - started),
            detail: res.detail,
            ...(res.data ? { data: res.data } : {}),
          };
        } catch (err) {
          operations[op.name] = {
            op: op.name,
            status: "error",
            command: op.name,
            ms: Math.round(performance.now() - started),
            detail: err.message,
          };
        }
      }

      tools = await checkTools(ctx);
      githubCheck = await checkGithub(ctx);
    }
  } finally {
    cleanup = await cleanupHost(ctx, reachable);
    if (opts.activeContexts) opts.activeContexts.delete(ctx);
  }

  return {
    role: hostSpec.role,
    os: hostSpec.os,
    version: ctx.state.version,
    reachable,
    operations,
    tools,
    githubCheck,
    cleanup,
  };
}

export function computeExitCode(report) {
  const hosts = report?.hosts ?? [];
  return hosts.some((h) => h?.cleanup?.ok === false) ? 1 : 0;
}

export async function runProbe(opts = {}) {
  const issue = String(opts.issue ?? DEFAULT_ISSUE);
  const runId = String(opts.runId ?? randomBytes(3).toString("hex"));
  const env = opts.env ?? process.env;

  let hosts = opts.hosts;
  let parityRepo = opts.parityRepo ?? null;
  if (!hosts) {
    const configPath = opts.configPath ?? defaultConfigPath(env);
    const yamlText = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
    const parsed = parseHostsConfig(yamlText, opts.localOs ?? normalizeOs(process.platform));
    hosts = parsed.hosts;
    parityRepo = parsed.parityRepo;
  }

  let selectedHosts = hosts;
  if (opts.hostFilter && opts.hostFilter.length > 0) {
    const wanted = new Set(opts.hostFilter.map((h) => h.toLowerCase()));
    selectedHosts = hosts.filter(
      (h) =>
        wanted.has(h.key.toLowerCase()) ||
        wanted.has(h.role.toLowerCase()) ||
        (h.tuiosHost && wanted.has(h.tuiosHost.toLowerCase())),
    );
  }

  const transport = opts.transport ?? createTransport({ env });
  const activeContexts = new Set();
  const installSignals = opts.installSignalHandlers ?? false;
  let signalCleaning = false;
  const onSignal = (sig) => {
    if (signalCleaning) return;
    signalCleaning = true;
    Promise.all([...activeContexts].map((c) => cleanupHost(c, true).catch(() => {}))).finally(() => {
      process.exit(sig === "SIGINT" ? 130 : 143);
    });
  };
  if (installSignals) {
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  }
  const reports = [];
  try {
    for (const hostSpec of selectedHosts) {
      reports.push(
        await runHostProbe(hostSpec, {
          ...opts,
          issue,
          runId,
          parityRepo,
          transport,
          activeContexts,
        }),
      );
    }
  } finally {
    if (installSignals) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
  }

  const rawReport = {
    driver: "tuios",
    issue,
    generatedAt: (opts.now ? opts.now() : new Date()).toISOString(),
    hosts: reports,
  };

  const secretPairs = buildSecretsMap(hosts, parityRepo, env);
  return sanitizeValue(rawReport, secretPairs);
}

function escapeMdCell(text) {
  return String(text ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ");
}

function formatOpCell(opRes) {
  if (!opRes) return "-";
  if (opRes.status === "not_possible") return `not possible: ${opRes.detail}`;
  const ms = typeof opRes.ms === "number" ? ` (${opRes.ms}ms)` : "";
  const cmd = opRes.command ? `\`${opRes.command}\`` : "";
  if (opRes.status === "ok") return cmd ? `${cmd}${ms}` : `ok${ms}`;
  return cmd ? `${opRes.status}: ${cmd}${ms}, ${opRes.detail}` : `${opRes.status}${ms}: ${opRes.detail}`;
}

function formatToolCell(check) {
  if (!check) return "-";
  if (check.found) return `ok (${check.ms}ms)`;
  return `fail (exit ${check.exitCode})`;
}

export function formatMarkdown(report) {
  const hosts = report?.hosts ?? [];
  const lines = [];

  lines.push(`# tuios LaneDriver Probe Matrix (Issue #${report.issue})`);
  lines.push("");
  lines.push(`Generated: ${report.generatedAt}`);
  lines.push("");

  lines.push("## Hosts");
  lines.push("");
  lines.push("| Role | OS | Reachable | tuios Version |");
  lines.push("| --- | --- | --- | --- |");
  for (const h of hosts) {
    lines.push(
      `| ${escapeMdCell(h.role)} | ${escapeMdCell(h.os)} | ${h.reachable ? "yes" : "no"} | ${escapeMdCell(h.version ?? "-")} |`,
    );
  }
  lines.push("");

  lines.push("## Operations");
  lines.push("");
  const opHeader = ["Operation", ...hosts.map((h) => `${h.role} (${h.os})`)];
  lines.push(`| ${opHeader.map(escapeMdCell).join(" | ")} |`);
  lines.push(`| ${opHeader.map(() => "---").join(" | ")} |`);
  for (const op of OPERATIONS) {
    const row = [op.name, ...hosts.map((h) => formatOpCell(h.operations?.[op.name]))];
    lines.push(`| ${row.map(escapeMdCell).join(" | ")} |`);
  }
  lines.push("");

  const notes = [];
  for (const h of hosts) {
    for (const op of OPERATIONS) {
      const res = h.operations?.[op.name];
      if (!res || res.status === "ok") continue;
      notes.push(`- **${h.role} / \`${op.name}\` (${res.status})**: ${res.detail}`);
    }
  }
  if (notes.length > 0) {
    lines.push("## Findings & Partial/Error Details");
    lines.push("");
    lines.push(...notes);
    lines.push("");
  }

  lines.push("## Tools & GitHub Access");
  lines.push("");
  lines.push("| Host | git | gh | node | gh auth | git ls-remote |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (const h of hosts) {
    lines.push(
      `| ${escapeMdCell(h.role)} | ${formatToolCell(h.tools?.git)} | ${formatToolCell(h.tools?.gh)} | ${formatToolCell(h.tools?.node)} | ${formatToolCell(h.githubCheck?.ghAuth)} | ${formatToolCell(h.githubCheck?.gitLsRemote)} |`,
    );
  }
  lines.push("");

  lines.push("## Cleanup Verification");
  lines.push("");
  lines.push("| Host | Clean | Leftover Sessions | Leftover Files |");
  lines.push("| --- | --- | --- | --- |");
  for (const h of hosts) {
    const sessions = h.cleanup?.leftoverSessions?.length
      ? h.cleanup.leftoverSessions.join(", ")
      : "none";
    const files = h.cleanup?.leftoverFiles?.length ? h.cleanup.leftoverFiles.join(", ") : "none";
    lines.push(
      `| ${escapeMdCell(h.role)} | ${h.cleanup?.ok ? "yes" : "NO"} | ${escapeMdCell(sessions)} | ${escapeMdCell(files)} |`,
    );
  }

  return lines.join("\n");
}

function createFakeHostState({
  osKind,
  version,
  instance,
  bootId,
  reachable = true,
  refuseRemoteEnv = false,
  refuseDirectCp = false,
  timeoutDirectCpAfterWrite = false,
  timeoutReceiveCpAfterWrite = false,
  failFileRemove = false,
  failFileStat = false,
  timeoutFileExistExec = false,
  echoOnlySend = false,
  initialSessions = [],
  hasProcessDetect = true,
  bumpTsOnRepeat = false,
  bumpTsOnType = false,
  switchNeedsClient = true,
  stubbornSession = null,
}) {
  let seq = 100;
  let winCounter = 0;
  let clock = 1_780_000_000;
  const sessions = new Map();
  const files = new Map();

  for (const preName of initialSessions) {
    const id = `${osKind}-pre-${++winCounter}`;
    const w = {
      window_id: id,
      display_name: "shell",
      lines: [],
      state: "none",
      agent_state_at: 0,
      evidence_age_ms: 0,
    };
    sessions.set(preName, {
      name: preName,
      focused_window_id: id,
      windows: new Map([[id, w]]),
    });
  }

  const getSession = (name) => {
    const s = sessions.get(name);
    if (!s) throw new TuiosRpcError("session_not_found", `no session ${name}`);
    return s;
  };
  const getWindow = (sessName, winRef) => {
    const s = getSession(sessName);
    for (const w of s.windows.values()) {
      if (w.window_id === winRef || w.display_name === winRef) return { s, w };
    }
    throw new TuiosRpcError("window_not_found", `no window ${winRef}`);
  };
  const makeWindow = (sessName, { name, command }) => {
    const id = `${osKind}-win-${++winCounter}`;
    const lines = [];
    if (Array.isArray(command)) {
      const joined = command.join(" ");
      if (joined.includes("PROBE_IC")) {
        lines.push(`PROBE_IC env=1 pane=${id} sess=${sessName}`);
        lines.push(JSON.stringify({ in_pane: true, window_id: id, session: sessName }));
      } else if (joined.includes("argv-ok")) {
        lines.push("argv-ok");
      }
    }
    return {
      window_id: id,
      display_name: name ?? `win-${winCounter}`,
      lines,
      state: "none",
      agent_state_at: 0,
      evidence_age_ms: 0,
    };
  };

  return {
    osKind,
    version,
    instance,
    bootId,
    reachable,
    refuseDirectCp,
    timeoutDirectCpAfterWrite,
    timeoutReceiveCpAfterWrite,
    sessions,
    files,
    nextSeq: () => ++seq,
    handleVerb(verb, params = {}) {
      if (!reachable) throw new TuiosRpcError("host_unreachable", "link down");
      switch (verb) {
        case "hello":
          return {
            daemon_version: version,
            protocol: 1,
            os: osKind,
            pid: 4242,
            instance,
          };
        case "exec": {
          const rawLine = String(params.line ?? "");
          const encMatch = rawLine.match(/-EncodedCommand\s+([A-Za-z0-9+/=]+)/);
          const line = encMatch
            ? Buffer.from(encMatch[1], "base64").toString("utf16le")
            : rawLine;
          if (line.includes("exit 7") || (line.includes("'exit'") && line.includes("'7'"))) {
            return { exit: 7, stdout: "", stderr: "", timed_out: false, duration_ms: 2 };
          }
          if (line.includes("command -v") || /(?:^|&&|&\s*')where/.test(line)) {
            const tool = line.includes("git") ? "git" : line.includes("gh") ? "gh" : "node";
            const toolPath =
              osKind === "windows" ? `C:\\Program Files\\${tool}\\${tool}.exe\r\n` : `/usr/bin/${tool}\n`;
            return {
              exit: 0,
              stdout: Buffer.from(toolPath).toString("base64"),
              stderr: "",
              timed_out: false,
              duration_ms: 2,
            };
          }
          if (line.includes("gh auth status") || (line.includes("'gh'") && line.includes("'auth'") && line.includes("'status'"))) {
            return {
              exit: 0,
              stdout: Buffer.from("Logged in to github.com account fakeuser\n").toString("base64"),
              stderr: "",
              timed_out: false,
              duration_ms: 3,
            };
          }
          if (line.includes("git ls-remote") || (line.includes("'git'") && line.includes("'ls-remote'"))) {
            return {
              exit: 0,
              stdout: Buffer.from("deadbeef\tHEAD\n").toString("base64"),
              stderr: "",
              timed_out: false,
              duration_ms: 3,
            };
          }
          if (line.includes("tuios whoami --json") || (line.includes("'tuios'") && line.includes("'whoami'"))) {
            return {
              exit: 0,
              stdout: Buffer.from(JSON.stringify({ in_pane: false })).toString("base64"),
              stderr: "",
              timed_out: false,
              duration_ms: 2,
            };
          }
          if (line.includes("LANE_PROBE_ENV")) {
            return {
              exit: 0,
              stdout: Buffer.from(
                "arg=hello world & 'quoted'|env=env with spaces\n",
              ).toString("base64"),
              stderr: Buffer.from("probe-stderr\n").toString("base64"),
              timed_out: false,
              duration_ms: 2,
            };
          }
          const psCmdMatch = line.match(/'-Command'\s+'((?:[^']|'')*)'/);
          const psCmd = psCmdMatch ? psCmdMatch[1].replace(/''/g, "'") : line;
          const resolveFakePsPath = (expr) => {
            const clean = expr.trim();
            const jp = clean.match(/^\(Join-Path\s+\$env:USERPROFILE\s+'((?:[^']|'')*)'\)$/i);
            if (jp) return `~/${jp[1].replace(/''/g, "'").replace(/\\/g, "/")}`;
            const lit = clean.match(/^'((?:[^']|'')*)'$/);
            if (lit) return lit[1].replace(/''/g, "'").replace(/\\/g, "/");
            return clean.replace(/\\/g, "/");
          };
          if (psCmd.includes("Test-Path") || line.includes("test -e")) {
            if (timeoutFileExistExec) {
              return { exit: 124, stdout: "", stderr: "timed out", timed_out: true, duration_ms: 5 };
            }
            if (psCmd.includes("Test-Path")) {
              const m = psCmd.match(
                /Test-Path\s+-LiteralPath\s+(\(Join-Path\s+\$env:USERPROFILE\s+'(?:[^']|'')*'\)|'(?:[^']|'')*')/,
              );
              const resolved = m ? resolveFakePsPath(m[1]).toLowerCase() : "";
              const matched = Boolean(resolved) && !resolved.includes("%") && [...files.keys()].some(
                (k) => k.replace(/\\/g, "/").toLowerCase() === resolved,
              );
              return {
                exit: 0,
                stdout: Buffer.from(matched ? "EXISTS\r\n" : "ABSENT\r\n").toString("base64"),
                stderr: "",
                timed_out: false,
                duration_ms: 2,
              };
            }
            const normLine = line.replace(/\\/g, "/").toLowerCase();
            const matched = [...files.keys()].some((k) =>
              normLine.includes(k.replace(/^~\//, "").replace(/\\/g, "/").toLowerCase()),
            );
            return { exit: matched ? 0 : 1, stdout: "", stderr: "", timed_out: false, duration_ms: 2 };
          }
          if (line.startsWith("mv -f ") || psCmd.includes("Move-Item")) {
            let srcPath = null;
            let dstPath = null;
            if (line.startsWith("mv -f ")) {
              const tokens = line.slice("mv -f ".length).trim().split(/\s+/).map((t) => t.replace(/^'|'$/g, ""));
              srcPath = tokens[0];
              dstPath = tokens[1];
            } else {
              const m = psCmd.match(
                /-LiteralPath\s+(\(Join-Path\s+\$env:USERPROFILE\s+'(?:[^']|'')*'\)|'(?:[^']|'')*')\s+-Destination\s+(\(Join-Path\s+\$env:USERPROFILE\s+'(?:[^']|'')*'\)|'(?:[^']|'')*')/,
              );
              if (m) {
                srcPath = resolveFakePsPath(m[1]);
                dstPath = resolveFakePsPath(m[2]);
              }
            }
            if (srcPath && dstPath && !srcPath.includes("%") && !dstPath.includes("%")) {
              const normSrc = srcPath.replace(/\\/g, "/");
              const normDst = dstPath.replace(/\\/g, "/");
              const entry = [...files.entries()].find(
                ([k]) => k.replace(/\\/g, "/").toLowerCase() === normSrc.toLowerCase(),
              );
              if (entry) {
                files.delete(entry[0]);
                files.set(normDst, entry[1]);
                return { exit: 0, stdout: "", stderr: "", timed_out: false, duration_ms: 2 };
              }
            }
            return { exit: 1, stdout: "", stderr: Buffer.from("mv failed").toString("base64"), timed_out: false, duration_ms: 2 };
          }
          if (line.includes("rm -f") || line.includes("'del'") || line.includes("del /f")) {
            if (failFileRemove) {
              return { exit: 1, stdout: "", stderr: Buffer.from("rm refused").toString("base64"), timed_out: false, duration_ms: 2 };
            }
            const normLine = line.replace(/\\/g, "/").toLowerCase();
            for (const k of [...files.keys()]) {
              if (normLine.includes(k.replace(/^~\//, "").replace(/\\/g, "/").toLowerCase())) {
                files.delete(k);
              }
            }
            return { exit: 0, stdout: "", stderr: "", timed_out: false, duration_ms: 2 };
          }
          if (line.includes("cat ") || line.includes("type ") || line.includes("'type'")) {
            const matched = [...files.entries()].find(([k]) =>
              line.replace(/\\/g, "/").toLowerCase().includes(k.replace(/^~\//, "").replace(/\\/g, "/").toLowerCase()),
            );
            if (!matched) {
              return { exit: 1, stdout: "", stderr: Buffer.from("missing").toString("base64") };
            }
            return {
              exit: 0,
              stdout: Buffer.from(matched[1]).toString("base64"),
              stderr: "",
              timed_out: false,
              duration_ms: 2,
            };
          }
          return { exit: 0, stdout: "", stderr: "", timed_out: false, duration_ms: 1 };
        }
        case "file-remove": {
          if (failFileRemove) throw new TuiosRpcError("no_permission", "simulated file-remove failure");
          const normTarget = String(params.path ?? "").replace(/\\/g, "/").toLowerCase();
          for (const k of [...files.keys()]) {
            if (k.replace(/\\/g, "/").toLowerCase() === normTarget) files.delete(k);
          }
          return { path: params.path };
        }
        case "file-stat": {
          if (failFileStat) throw new TuiosRpcError("transport", "simulated file-stat failure");
          const normTarget = String(params.path ?? "").replace(/\\/g, "/").toLowerCase();
          const exists = [...files.keys()].some((k) => k.replace(/\\/g, "/").toLowerCase() === normTarget);
          return { path: params.path, exists };
        }
        case "new-session": {
          if (sessions.has(params.name)) {
            throw new TuiosRpcError("session_exists", `session ${params.name} exists`);
          }
          const w = makeWindow(params.name, { name: params.window_name, command: params.command });
          const s = {
            name: params.name,
            focused_window_id: w.window_id,
            windows: new Map([[w.window_id, w]]),
          };
          sessions.set(params.name, s);
          return { session: params.name, window_id: w.window_id, window_name: w.display_name };
        }
        case "new-window": {
          if (refuseRemoteEnv && params.env && Object.keys(params.env).length > 0) {
            throw new TuiosRpcError("forbidden", "env from another machine is refused");
          }
          const s = getSession(params.session);
          const w = makeWindow(params.session, { name: params.name, command: params.command });
          s.windows.set(w.window_id, w);
          if (params.focus !== false) s.focused_window_id = w.window_id;
          return { window_id: w.window_id, name: w.display_name, focused: params.focus !== false };
        }
        case "split-window": {
          const { s } = getWindow(params.session, params.window);
          const w = makeWindow(params.session, { name: params.name, command: params.command });
          s.windows.set(w.window_id, w);
          if (params.focus) s.focused_window_id = w.window_id;
          return {
            window_id: w.window_id,
            direction: params.direction,
            side: params.side,
            name: w.display_name,
          };
        }
        case "list-sessions":
          return { sessions: [...sessions.keys()].map((name) => ({ name })) };
        case "list-windows": {
          const s = getSession(params.session);
          return {
            focused_window_id: s.focused_window_id,
            windows: [...s.windows.values()].map((w) => ({
              window_id: w.window_id,
              display_name: w.display_name,
              focused: w.window_id === s.focused_window_id,
            })),
          };
        }
        case "get-window": {
          const { w } = getWindow(params.session, params.window);
          return {
            window_id: w.window_id,
            display_name: w.display_name,
            agent_state: w.state,
          };
        }
        case "set-window": {
          const { w } = getWindow(params.session, params.window);
          if (params.name) w.display_name = params.name;
          return { window_id: w.window_id, display_name: w.display_name };
        }
        case "rename-session": {
          const s = getSession(params.session);
          if (sessions.has(params.name)) {
            throw new TuiosRpcError("session_exists", `session ${params.name} exists`);
          }
          sessions.delete(params.session);
          s.name = params.name;
          sessions.set(params.name, s);
          return { session: params.name, old_name: params.session };
        }
        case "focus-window": {
          const { s, w } = getWindow(params.session, params.window);
          s.focused_window_id = w.window_id;
          return { focused_window_id: w.window_id };
        }
        case "switch-session": {
          if (switchNeedsClient) throw new TuiosRpcError("needs_client", "no client attached");
          getSession(params.name);
          return { session: params.name };
        }
        case "send-text": {
          const { w } = getWindow(params.session, params.window);
          const text = String(params.text ?? "");
          w.lines.push(text);
          if (!echoOnlySend) {
            const printfMatch = text.match(/^printf\s+'%s%s\\n'\s+'([^']+)'\s+'([^']+)'$/);
            const psMatch = text.match(/^Write-Output\s+\('([^']+)'\s*\+\s*'([^']+)'\)$/);
            const echoMatch = text.match(/^echo\s+(.+)$/);
            if (printfMatch) w.lines.push(`${printfMatch[1]}${printfMatch[2]}`);
            else if (psMatch) w.lines.push(`${psMatch[1]}${psMatch[2]}`);
            else if (echoMatch) w.lines.push(echoMatch[1]);
          }
          if (bumpTsOnType && w.agent_state_at > 0) w.agent_state_at += 1;
          return { ok: true };
        }
        case "send-keys": {
          const { w } = getWindow(params.session, params.window);
          return { window_id: w.window_id, keys: String(params.keys ?? "").split(/\s+/).length };
        }
        case "capture-pane": {
          const { w } = getWindow(params.session, params.window);
          const content = w.lines.slice(-(params.lines ?? 50)).join("\n");
          return {
            content,
            source: params.source ?? "visible",
            trimmed: Boolean(params.trim),
            history_rows: w.lines.length,
            boot_id: bootId,
          };
        }
        case "get-agent-state": {
          const { w } = getWindow(params.session, params.window);
          return {
            window_id: w.window_id,
            state: w.state,
            agent_state_at: w.agent_state_at,
            evidence_age_ms: w.agent_state_at > 0 ? 50 : 0,
          };
        }
        case "set-agent-state": {
          const { w } = getWindow(params.session, params.window);
          const changed = w.state !== params.state;
          w.state = params.state;
          if (changed || w.agent_state_at === 0 || bumpTsOnRepeat) {
            clock += 2;
            w.agent_state_at = clock;
          }
          return { state: w.state, applied: true, session: params.session, window: w.window_id };
        }
        case "explain-agent-detect": {
          const { w } = getWindow(params.session, params.window);
          return {
            window_id: w.window_id,
            state: w.state,
            process: hasProcessDetect
              ? { comm: osKind === "macos" ? "zsh" : "bash", argv0: "-sh" }
              : null,
            note: hasProcessDetect ? "" : "ConPTY does not expose foreground child process",
          };
        }
        case "close-window": {
          const { s, w } = getWindow(params.session, params.window);
          s.windows.delete(w.window_id);
          if (s.focused_window_id === w.window_id) {
            s.focused_window_id = [...s.windows.keys()][0] ?? null;
          }
          return { ok: true };
        }
        case "kill-session": {
          if (stubbornSession && params.session.includes(stubbornSession)) {
            throw new TuiosRpcError("busy", "simulated stubborn session");
          }
          sessions.delete(params.session);
          return { ok: true };
        }
        default:
          throw new TuiosRpcError("unknown_verb", `unknown verb ${verb}`);
      }
    },
  };
}

function createFakeTransport(hostStates, virtualFs) {
  const getState = (host) => {
    const key = host ?? "local";
    const state = hostStates[key];
    if (!state) throw new TuiosRpcError("unknown_host", `unknown host ${key}`);
    return state;
  };

  const listeners = new Map();

  return {
    socketPath: async () => "/tmp/fake-tuios.sock",
    async call(host, verb, params = {}) {
      const state = getState(host);
      const result = state.handleVerb(verb, params);
      if (verb === "set-agent-state") {
        const key = host ?? "local";
        const subs = listeners.get(key) ?? [];
        const ev = {
          seq: state.nextSeq(),
          type: "agent-state",
          session: params.session,
          window: result.window ?? params.window,
          state: params.state,
          boot_id: state.bootId,
        };
        for (const fn of subs) fn(ev);
      }
      return result;
    },
    async subscribeOnce(host, params, trigger, match) {
      const state = getState(host);
      if (!state.reachable) throw new TuiosRpcError("host_unreachable", "link down");
      const ack = { boot_id: state.bootId, seq: state.nextSeq(), type: "subscribed" };
      const key = host ?? "local";
      let captured = null;
      const onEvent = (ev) => {
        if (!captured && (!match || match(ev))) captured = ev;
      };
      const subs = listeners.get(key) ?? [];
      subs.push(onEvent);
      listeners.set(key, subs);
      try {
        if (trigger) await trigger();
        return { ack, event: captured };
      } finally {
        const arr = listeners.get(key) ?? [];
        const idx = arr.indexOf(onEvent);
        if (idx !== -1) arr.splice(idx, 1);
      }
    },
    async cli(args) {
      const cmd = args[0];
      if (cmd === "whoami") {
        return {
          code: 0,
          stdout: JSON.stringify({ in_pane: false, daemon: { socket: "/tmp/fake-tuios.sock" } }),
          stderr: "",
          ms: 2,
        };
      }
      if (cmd === "hosts") {
        const hosts = Object.entries(hostStates)
          .filter(([k]) => k !== "local")
          .map(([name, s]) => ({
            name,
            status: s.reachable ? "up" : "unreachable",
            daemon_version: s.version,
            instance: s.instance,
          }));
        return { code: 0, stdout: JSON.stringify({ hosts }), stderr: "", ms: 2 };
      }
      if (cmd === "subscribe") {
        const local = hostStates.local;
        return {
          code: 0,
          stdout: `${JSON.stringify({ boot_id: local.bootId, seq: local.nextSeq(), type: "subscribed" })}\n`,
          stderr: "",
          ms: 5,
        };
      }
      if (cmd === "run") {
        const hostIdx = args.indexOf("--host");
        const hostName = hostIdx !== -1 ? args[hostIdx + 1] : "local";
        const state = getState(hostName);
        if (!state.reachable) return { code: 1, stdout: "", stderr: "host_unreachable", ms: 2 };
        return { code: 0, stdout: "cli-run-ok\n", stderr: "", ms: 3 };
      }
      if (cmd === "cp") {
        const src = args[args.length - 2];
        const dst = args[args.length - 1];
        const content = virtualFs.files.get(src) ?? "";
        const colon = dst.indexOf(":");
        if (colon > 1 && !dst.startsWith("/")) {
          const targetHost = dst.slice(0, colon);
          const remotePath = dst.slice(colon + 1);
          const state = getState(targetHost);
          if (!state.reachable) return { code: 5, stdout: "", stderr: "unreachable", ms: 2 };
          if (remotePath && state.timeoutDirectCpAfterWrite) {
            state.files.set(remotePath, content);
            return {
              code: 124,
              stdout: "",
              stderr: "Timed out after 30000ms",
              ms: 2,
            };
          }
          if (remotePath && state.refuseDirectCp) {
            return {
              code: 4,
              stdout: `${JSON.stringify({ event: "failed", code: "forbidden", message: "outside files_roots", exit: 4 })}\n`,
              stderr: "forbidden: files_roots",
              ms: 2,
            };
          }
          if (!remotePath && state.timeoutReceiveCpAfterWrite) {
            const recvPath = `~/Downloads/tuios/${path.basename(src)}`;
            state.files.set(recvPath, content);
            return {
              code: 124,
              stdout: "",
              stderr: "Timed out after 30000ms",
              ms: 2,
            };
          }
          const finalPath = remotePath || `~/Downloads/tuios/${path.basename(src)}`;
          state.files.set(finalPath, content);
          return {
            code: 0,
            stdout: `${JSON.stringify({ event: "done", dst: `${targetHost}:${finalPath}`, exit: 0 })}\n`,
            stderr: "",
            ms: 2,
          };
        }
        virtualFs.files.set(dst, content);
        hostStates.local.files.set(dst, content);
        return {
          code: 0,
          stdout: `${JSON.stringify({ event: "done", dst, exit: 0 })}\n`,
          stderr: "",
          ms: 2,
        };
      }
      return { code: 2, stdout: "", stderr: `unknown cli cmd ${cmd}`, ms: 1 };
    },
  };
}

function createVirtualFs() {
  const files = new Map();
  return {
    files,
    writeFile: (p, content) => files.set(p, content),
    rm: (p) => files.delete(p),
    exists: (p) => files.has(p),
  };
}

export async function runSelfTest() {
  const checks = [];
  const check = (name, fn) => checks.push({ name, fn });

  check("parseHostsConfig parses hosts, roles, disambiguation, and parity.repo", () => {
    const yaml = `
# sample lane config
hosts:
  linux-box:
    os: linux
    projects: /home/user/projects # inline comment
    tuios: linux-box
  mac-box:
    os: macos
    projects: "/Users/user/projects"
    tuios: mac-box
  mac-box-two:
    os: darwin
    projects: '/Users/user/work'
    tuios: mac-box-two
  win-box:
    os: windows
    projects: C:/Users/user/projects
    tuios: win-box
post_create:
  - echo ignored list item
parity:
  repo: owner/scratch
`;
    const parsed = parseHostsConfig(yaml, "macos");
    assert.equal(parsed.parityRepo, "owner/scratch");
    assert.equal(parsed.hosts.length, 5);
    assert.deepEqual(
      parsed.hosts.map((h) => h.role),
      ["controller", "Linux host", "macOS host", "macOS host #2", "Windows host"],
    );
    assert.equal(parsed.hosts[1].projects, "/home/user/projects");
    assert.equal(parsed.hosts[4].tuiosHost, "win-box");
  });

  check("buildExecLine quotes POSIX and Windows argv + env safely", () => {
    const posix = buildExecLine(
      "linux",
      ["sh", "-c", "echo $FOO", "_", "a b'c"],
      { FOO: "hello world" },
    );
    assert.equal(posix, `env FOO='hello world' sh -c 'echo $FOO' _ 'a b'\\''c'`);

    const win = buildExecLine(
      "windows",
      ["git", "commit", "-m", "hello world & 'quoted'"],
      { FOO: "bar baz" },
    );
    assert.ok(win.startsWith("powershell -NoProfile -NonInteractive -EncodedCommand "));
    const decodedWin = Buffer.from(win.split(" ").at(-1), "base64").toString("utf16le");
    assert.ok(decodedWin.includes("$env:FOO = 'bar baz'"));
    assert.ok(decodedWin.includes("& 'git' 'commit' '-m' 'hello world & ''quoted'''"));
    assert.ok(decodedWin.includes("exit $LASTEXITCODE"));
  });

  check("sanitizeValue removes host names, paths, parity repo, home, and user", () => {
    const hosts = [
      { key: "linux-box", role: "Linux host", os: "linux", tuiosHost: "linux-box", projects: "/home/linuxuser/projects" },
      { key: "win-box", role: "Windows host", os: "windows", tuiosHost: "win-box", projects: "C:/Users/winuser/projects" },
    ];
    const dirty = {
      msg: "ran on linux-box in /home/linuxuser/projects and C:\\Users\\winuser\\AppData\\node.exe for owner/scratch by testuser at /home/testuser",
      nested: ["win-box"],
    };
    const clean = sanitizeValue(dirty, {
      hosts,
      parityRepo: "owner/scratch",
      env: { HOME: "/home/testuser", USER: "testuser" },
    });
    const text = JSON.stringify(clean);
    for (const secret of [
      "linux-box",
      "win-box",
      "/home/linuxuser/projects",
      "linuxuser",
      "winuser",
      "owner/scratch",
      "testuser",
    ]) {
      assert.equal(text.includes(secret), false, `expected secret scrubbed: ${secret}`);
    }
    assert.ok(text.includes("<host>"));
    assert.ok(text.includes("<projects>"));
    assert.ok(text.includes("<parity-repo>"));
    assert.ok(text.includes("<home>"));
    assert.ok(text.includes("<user>"));
  });

  check("createTransport speaks NDJSON over a real Unix socket with host tunneling and subscribe", async () => {
    const sockPath = path.join(os.tmpdir(), `lane-probe-selftest-${process.pid}-${Date.now()}.sock`);
    rmSync(sockPath, { force: true });
    let activeSubSocket = null;

    const server = net.createServer((socket) => {
      let buf = "";
      let tunneledHost = null;
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        buf += chunk;
        let idx = buf.indexOf("\n");
        while (idx !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) {
            const req = JSON.parse(line);
            if (req.verb === "open-host-connection") {
              tunneledHost = req.params?.host;
              socket.write(`${JSON.stringify({ id: req.id, result: { host: tunneledHost, daemon_version: "0.13.3", protocol: 1 } })}\n`);
            } else if (req.verb === "hello") {
              socket.write(`${JSON.stringify({ id: req.id, result: { daemon_version: "0.13.3", protocol: 1, instance: tunneledHost ? `inst-${tunneledHost}` : "inst-local" } })}\n`);
            } else if (req.verb === "subscribe") {
              activeSubSocket = socket;
              socket.write(`${JSON.stringify({ id: req.id, result: { boot_id: "boot-sock", seq: 7 } })}\n`);
            } else if (req.verb === "set-agent-state") {
              socket.write(`${JSON.stringify({ id: req.id, result: { state: req.params.state, applied: true } })}\n`);
              if (activeSubSocket && !activeSubSocket.destroyed) {
                activeSubSocket.write(`${JSON.stringify({ seq: 8, type: "agent-state", window: req.params.window, state: req.params.state })}\n`);
              }
            } else {
              socket.write(`${JSON.stringify({ id: req.id, error: { code: "unknown_verb", message: req.verb } })}\n`);
            }
          }
          idx = buf.indexOf("\n");
        }
      });
    });

    await new Promise((resolve) => server.listen(sockPath, resolve));
    try {
      const transport = createTransport({ env: { ...process.env, TUIOS_SOCKET: sockPath } });
      assert.equal(await transport.socketPath(), sockPath);

      const localHello = await transport.call(null, "hello", { client: "lane-probe", version: "1", protocol: 1 });
      assert.equal(localHello.instance, "inst-local");

      const remoteHello = await transport.call("linux-box", "hello", { client: "lane-probe", version: "1", protocol: 1 });
      assert.equal(remoteHello.instance, "inst-linux-box");

      await assert.rejects(
        () => transport.call(null, "nope"),
        (err) => err.code === "unknown_verb",
      );

      const sub = await transport.subscribeOnce(
        "linux-box",
        { types: ["agent-state"] },
        () => transport.call("linux-box", "set-agent-state", { window: "w1", state: "done" }),
        (ev) => ev.type === "agent-state" && ev.state === "done",
        2_000,
      );
      assert.equal(sub.ack.boot_id, "boot-sock");
      assert.equal(sub.event?.state, "done");
    } finally {
      await new Promise((resolve) => server.close(resolve));
      rmSync(sockPath, { force: true });
    }
  });

  check("runProbe exercises all 18 operations across 4 fake hosts and cleans up", async () => {
    const virtualFs = createVirtualFs();
    const hostStates = {
      local: createFakeHostState({
        osKind: "macos",
        version: "0.13.3",
        instance: "inst-local-1",
        bootId: "boot-local-1",
      }),
      "linux-box": createFakeHostState({
        osKind: "linux",
        version: "0.13.3",
        instance: "inst-linux-1",
        bootId: "boot-linux-1",
        refuseRemoteEnv: true,
        refuseDirectCp: true,
      }),
      "mac-box": createFakeHostState({
        osKind: "macos",
        version: "0.13.3",
        instance: "inst-mac-1",
        bootId: "boot-mac-1",
        refuseRemoteEnv: true,
        refuseDirectCp: true,
      }),
      "win-box": createFakeHostState({
        osKind: "windows",
        version: "0.13.3",
        instance: "inst-win-1",
        bootId: "boot-win-1",
        refuseRemoteEnv: true,
        refuseDirectCp: true,
        hasProcessDetect: false,
      }),
    };
    const transport = createFakeTransport(hostStates, virtualFs);
    const hosts = [
      { key: "local", role: "controller", os: "macos", tuiosHost: null, projects: null },
      { key: "linux-box", role: "Linux host", os: "linux", tuiosHost: "linux-box", projects: "/home/testuser/projects" },
      { key: "mac-box", role: "macOS host", os: "macos", tuiosHost: "mac-box", projects: "/Users/testuser/projects" },
      { key: "win-box", role: "Windows host", os: "windows", tuiosHost: "win-box", projects: "C:/Users/testuser/projects" },
    ];

    const report = await runProbe({
      hosts,
      parityRepo: "owner/scratch",
      issue: "54",
      transport,
      fs: virtualFs,
      localTmpDir: "/tmp/lane-probe-selftest",
      sleep: async () => {},
      statusWaitMs: 0,
      shortWaitMs: 0,
      pollIntervalMs: 0,
      pollTimeoutMs: 500,
      env: { HOME: "/home/testuser", USER: "testuser" },
      now: () => new Date("2026-12-08T12:00:00.000Z"),
    });

    assert.equal(report.hosts.length, 4);
    for (const h of report.hosts) {
      assert.equal(h.reachable, true, `${h.role} should be reachable`);
      assert.equal(h.cleanup.ok, true, `${h.role} cleanup should be clean`);
      assert.equal(h.cleanup.leftoverSessions.length, 0);
      assert.equal(h.cleanup.leftoverFiles.length, 0);
      assert.equal(h.tools.git.found, true);
      assert.equal(h.tools.gh.found, true);
      assert.equal(h.tools.node.found, true);
      assert.equal(h.githubCheck.ghAuth.found, true);
      assert.equal(h.githubCheck.gitLsRemote.found, true);
      for (const op of OPERATIONS) {
        assert.ok(h.operations[op.name], `${h.role} missing op ${op.name}`);
        assert.notEqual(
          h.operations[op.name].status,
          "error",
          `${h.role} op ${op.name} errored: ${h.operations[op.name].detail}`,
        );
      }
    }

    const controller = report.hosts[0];
    assert.equal(controller.operations.open.status, "ok");
    assert.equal(controller.operations.put.status, "ok");
    assert.equal(controller.operations.status.status, "ok");

    const linux = report.hosts[1];
    assert.equal(linux.operations.open.status, "partial");
    assert.equal(linux.operations.open.data.envErrorCode, "forbidden");
    assert.equal(linux.operations.put.status, "partial");
    assert.equal(linux.operations.put.data.directRefused, true);
    assert.equal(linux.operations.put.data.receiveVerified, true);

    const win = report.hosts[3];
    assert.equal(win.operations.status.status, "partial");
    assert.equal(win.operations.status.data.appAvailable, false);

    const md = formatMarkdown(report);
    const serialized = `${md}\n${JSON.stringify(report)}`;
    for (const secret of ["linux-box", "mac-box", "win-box", "/home/testuser/projects", "owner/scratch", "testuser"]) {
      assert.equal(serialized.includes(secret), false, `report leaked secret: ${secret}`);
    }
    for (const op of OPERATIONS) {
      assert.ok(md.includes(`| ${op.name} |`), `markdown missing op row: ${op.name}`);
    }
  });

  check("Audit A3 detects timestamp movement on repeat state or typing", async () => {
    const virtualFs = createVirtualFs();
    const hostStates = {
      local: createFakeHostState({
        osKind: "linux",
        version: "0.13.3",
        instance: "inst-a3",
        bootId: "boot-a3",
        bumpTsOnRepeat: true,
        bumpTsOnType: true,
      }),
    };
    const report = await runHostProbe(
      { key: "local", role: "controller", os: "linux", tuiosHost: null, projects: null },
      {
        issue: "54",
        transport: createFakeTransport(hostStates, virtualFs),
        fs: virtualFs,
        localTmpDir: "/tmp/lane-probe-a3",
        sleep: async () => {},
        statusWaitMs: 0,
        shortWaitMs: 0,
        pollIntervalMs: 0,
      },
    );
    assert.equal(report.operations.status.status, "partial");
    assert.equal(report.operations.status.data.repeatMovedTimestamp, true);
    assert.equal(report.operations.status.data.typingMovedTimestamp, true);
  });

  check("unreachable host and leftover cleanup failure are reported cleanly", async () => {
    const virtualFs = createVirtualFs();
    const unreachableTransport = createFakeTransport(
      {
        "down-box": createFakeHostState({
          osKind: "linux",
          version: "0.13.3",
          instance: "inst-down",
          bootId: "boot-down",
          reachable: false,
        }),
      },
      virtualFs,
    );
    const downReport = await runHostProbe(
      { key: "down-box", role: "Linux host", os: "linux", tuiosHost: "down-box", projects: null },
      { issue: "54", transport: unreachableTransport, fs: virtualFs, sleep: async () => {} },
    );
    assert.equal(downReport.reachable, false);
    assert.equal(downReport.operations.available.status, "error");
    assert.equal(downReport.cleanup.ok, true);

    const stubbornTransport = createFakeTransport(
      {
        local: createFakeHostState({
          osKind: "linux",
          version: "0.13.3",
          instance: "inst-stubborn",
          bootId: "boot-stubborn",
          stubbornSession: "main",
        }),
      },
      virtualFs,
    );
    const stubbornReport = await runHostProbe(
      { key: "local", role: "controller", os: "linux", tuiosHost: null, projects: null },
      {
        issue: "54",
        runId: "stub1",
        transport: stubbornTransport,
        fs: virtualFs,
        localTmpDir: "/tmp/lane-probe-stubborn",
        sleep: async () => {},
        statusWaitMs: 0,
        shortWaitMs: 0,
        pollIntervalMs: 0,
      },
    );
    assert.equal(stubbornReport.cleanup.ok, false);
    assert.ok(stubbornReport.cleanup.leftoverSessions.includes("probe-54-stub1-main"));
    assert.equal(computeExitCode({ hosts: [stubbornReport] }), 1);
    assert.equal(computeExitCode({ hosts: [downReport] }), 0);
  });

  check("parseHostsConfig supports inline YAML mappings and ignores nested host sub-maps", () => {
    const yaml = `
hosts:
  inline-linux: { os: linux, projects: /home/u/projects, rex: r1, tuios: inline-linux }
  inline-win: { os: windows, projects: "C:/Users/u/projects", tuios: inline-win } # comment
  block-mac:
    os: macos
    projects: /Users/u/projects
    tuios: block-mac
    nested:
      os: windows
      tuios: wrong-tuios
`;
    const parsed = parseHostsConfig(yaml, "macos");
    assert.equal(parsed.hosts.length, 4);
    assert.equal(parsed.hosts[1].os, "linux");
    assert.equal(parsed.hosts[1].tuiosHost, "inline-linux");
    assert.equal(parsed.hosts[1].projects, "/home/u/projects");
    assert.equal(parsed.hosts[2].os, "windows");
    assert.equal(parsed.hosts[2].tuiosHost, "inline-win");
    assert.equal(parsed.hosts[3].os, "macos");
    assert.equal(parsed.hosts[3].tuiosHost, "block-mac");
  });

  check("sanitizeValue preserves schema words and scrubs external homes and Windows paths case-insensitively", () => {
    const hosts = [
      { key: "win", role: "Windows host", os: "windows", tuiosHost: "win", projects: "C:/Users/WinUser/projects" },
      { key: "mac", role: "macOS host", os: "macos", tuiosHost: "mac", projects: "/srv/projects" },
      { key: "linux", role: "Linux host", os: "linux", tuiosHost: "linux", projects: "/opt/repos" },
    ];
    const dirty = {
      window: "macos windows linux host win and mac",
      toolLinux: "/home/alice/.local/bin/node",
      toolWin: "c:\\users\\winuser\\appdata\\local\\node.exe",
      projWin: "c:/users/winuser/projects/app",
    };
    const clean = sanitizeValue(dirty, {
      hosts,
      parityRepo: "owner/scratch",
      env: { HOME: "/Users/localuser", USER: "localuser" },
    });
    assert.ok("window" in clean, "schema key window must not be rewritten");
    assert.ok(clean.window.includes("macos"), "word macos must stay intact");
    assert.ok(clean.window.includes("windows"), "word windows must stay intact");
    assert.ok(clean.window.includes("linux"), "word linux must stay intact");
    assert.ok(!/\bwin\b/.test(clean.window), "standalone host name win must be scrubbed");
    assert.ok(!/\bmac\b/.test(clean.window), "standalone host name mac must be scrubbed");
    assert.equal(clean.toolLinux, "<home>/.local/bin/node");
    assert.equal(clean.toolWin.includes("winuser"), false);
    assert.equal(clean.projWin, "<projects>/app");
  });

  check("cleanupHost removes only this run's sessions and preserves pre-existing probe-54-* sessions", async () => {
    const virtualFs = createVirtualFs();
    const state = createFakeHostState({
      osKind: "linux",
      version: "0.13.3",
      instance: "inst-iso",
      bootId: "boot-iso",
      initialSessions: ["probe-54-other-run"],
    });
    const transport = createFakeTransport({ local: state }, virtualFs);
    const report = await runHostProbe(
      { key: "local", role: "controller", os: "linux", tuiosHost: null, projects: null },
      {
        issue: "54",
        runId: "r2test",
        transport,
        fs: virtualFs,
        localTmpDir: "/tmp/lane-probe-iso",
        sleep: async () => {},
        statusWaitMs: 0,
        shortWaitMs: 0,
        pollIntervalMs: 0,
      },
    );
    assert.equal(report.cleanup.ok, true);
    assert.equal(state.sessions.has("probe-54-other-run"), true, "foreign probe-54-* session must remain alive");
    assert.equal(state.sessions.size, 1);
  });

  check("cleanupHost flags unverified files on timeout/error and tracks direct cp timeouts", async () => {
    const virtualFs = createVirtualFs();
    const unverifiedState = createFakeHostState({
      osKind: "linux",
      version: "0.13.3",
      instance: "inst-unv",
      bootId: "boot-unv",
      timeoutDirectCpAfterWrite: true,
      failFileRemove: true,
      failFileStat: true,
      timeoutFileExistExec: true,
    });
    const transport = createFakeTransport({ "unv-box": unverifiedState }, virtualFs);
    const report = await runHostProbe(
      { key: "unv-box", role: "Linux host", os: "linux", tuiosHost: "unv-box", projects: "/home/u/projects" },
      {
        issue: "54",
        runId: "unv1",
        transport,
        fs: virtualFs,
        localTmpDir: "/tmp/lane-probe-unv",
        sleep: async () => {},
        statusWaitMs: 0,
        shortWaitMs: 0,
        pollIntervalMs: 0,
      },
    );
    assert.equal(report.cleanup.ok, false, "unverified remote file must fail cleanup.ok");
    assert.ok(
      report.cleanup.leftoverFiles.some((f) => f.includes("probe-54-unv1-put.txt") && f.includes("unverified")),
      `expected direct cp timeout path flagged unverified, got: ${JSON.stringify(report.cleanup.leftoverFiles)}`,
    );
    assert.equal(computeExitCode({ hosts: [report] }), 1);
  });

  check("opSend rejects input echo alone when shell does not evaluate expression", async () => {
    const virtualFs = createVirtualFs();
    const echoState = createFakeHostState({
      osKind: "linux",
      version: "0.13.3",
      instance: "inst-echo",
      bootId: "boot-echo",
      echoOnlySend: true,
    });
    const report = await runHostProbe(
      { key: "local", role: "controller", os: "linux", tuiosHost: null, projects: null },
      {
        issue: "54",
        runId: "echo1",
        transport: createFakeTransport({ local: echoState }, virtualFs),
        fs: virtualFs,
        localTmpDir: "/tmp/lane-probe-echo",
        sleep: async () => {},
        statusWaitMs: 0,
        shortWaitMs: 0,
        pollIntervalMs: 0,
        pollTimeoutMs: 5,
      },
    );
    assert.equal(report.operations.send.status, "error");
    assert.equal(report.operations.send.data.typedMatched, false);
    assert.equal(report.operations.send.data.pastedMatched, false);
  });

  check("openConnection closes socket on handshake timeout", async () => {
    const sockPath = path.join(os.tmpdir(), `lane-probe-hs-timeout-${process.pid}-${Date.now()}.sock`);
    rmSync(sockPath, { force: true });
    let closedOnServer = false;
    const server = net.createServer((conn) => {
      conn.on("close", () => {
        closedOnServer = true;
      });
    });
    await new Promise((resolve) => server.listen(sockPath, resolve));
    try {
      const transport = createTransport({ env: { ...process.env, TUIOS_SOCKET: sockPath } });
      await assert.rejects(() => transport.call("hung-host", "hello", {}, 80), /Timed out/);
      await sleep(50);
      assert.equal(closedOnServer, true, "socket must be destroyed when open-host-connection times out");
    } finally {
      await new Promise((resolve) => server.close(resolve));
      rmSync(sockPath, { force: true });
    }
  });

  check("Windows receive cp timeout with failing file-remove and file-stat detects leftover via $env:USERPROFILE", async () => {
    const virtualFs = createVirtualFs();
    const winState = createFakeHostState({
      osKind: "windows",
      version: "0.13.3",
      instance: "inst-win-leftover",
      bootId: "boot-win-leftover",
      refuseDirectCp: true,
      timeoutReceiveCpAfterWrite: true,
      failFileRemove: true,
      failFileStat: true,
    });
    const transport = createFakeTransport({ "win-box": winState }, virtualFs);
    const report = await runHostProbe(
      { key: "win-box", role: "Windows host", os: "windows", tuiosHost: "win-box", projects: "C:/Users/u/projects" },
      {
        issue: "54",
        runId: "winlo",
        transport,
        fs: virtualFs,
        localTmpDir: "/tmp/lane-probe-winlo",
        sleep: async () => {},
        statusWaitMs: 0,
        shortWaitMs: 0,
        pollIntervalMs: 0,
      },
    );
    assert.equal(report.cleanup.ok, false, "leftover ~/Downloads/tuios file on Windows must fail cleanup.ok");
    assert.ok(
      report.cleanup.leftoverFiles.some((f) => f === "~/Downloads/tuios/probe-54-winlo-put.txt"),
      `expected leftover path in leftoverFiles, got: ${JSON.stringify(report.cleanup.leftoverFiles)}`,
    );
    assert.equal(computeExitCode({ hosts: [report] }), 1);
  });

  check("pre-existing session with exact generated name or rename destination is not killed on creation failure", async () => {
    const virtualFs = createVirtualFs();
    const state = createFakeHostState({
      osKind: "linux",
      version: "0.13.3",
      instance: "inst-coll",
      bootId: "boot-coll",
      initialSessions: ["probe-54-coll1-open", "probe-54-coll1-rename-new"],
    });
    const transport = createFakeTransport({ local: state }, virtualFs);
    await runHostProbe(
      { key: "local", role: "controller", os: "linux", tuiosHost: null, projects: null },
      {
        issue: "54",
        runId: "coll1",
        transport,
        fs: virtualFs,
        localTmpDir: "/tmp/lane-probe-coll",
        sleep: async () => {},
        statusWaitMs: 0,
        shortWaitMs: 0,
        pollIntervalMs: 0,
      },
    );
    assert.equal(state.sessions.has("probe-54-coll1-open"), true, "pre-existing colliding open session must survive");
    assert.equal(state.sessions.has("probe-54-coll1-rename-new"), true, "pre-existing colliding rename target must survive");
  });

  check("inline YAML mapping preserves fields after an apostrophe inside a plain scalar", () => {
    const yaml = `
hosts:
  lab: { os: linux, projects: /home/o'brien/projects, tuios: lab-box }
`;
    const parsed = parseHostsConfig(yaml, "macos");
    assert.equal(parsed.hosts[1].projects, "/home/o'brien/projects");
    assert.equal(parsed.hosts[1].tuiosHost, "lab-box");
  });

  let passed = 0;
  for (const c of checks) {
    await c.fn();
    passed++;
    console.log(`PASS: ${c.name}`);
  }
  console.log(`Self-test passed (${passed}/${checks.length}).`);
  return { passed, total: checks.length };
}

function parseCliArgs(argv) {
  const args = {
    configPath: null,
    hostFilter: [],
    issue: DEFAULT_ISSUE,
    json: false,
    markdown: false,
    jsonOut: null,
    mdOut: null,
    selfTest: false,
  };
  const nextVal = (flag, idx) => {
    if (idx + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
    return argv[idx + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--config") {
      args.configPath = nextVal(arg, i);
      i++;
    } else if (arg === "--host") {
      args.hostFilter.push(nextVal(arg, i));
      i++;
    } else if (arg === "--issue") {
      args.issue = nextVal(arg, i);
      i++;
    } else if (arg === "--json") args.json = true;
    else if (arg === "--markdown") args.markdown = true;
    else if (arg === "--json-out") {
      args.jsonOut = nextVal(arg, i);
      i++;
    } else if (arg === "--md-out") {
      args.mdOut = nextVal(arg, i);
      i++;
    } else if (arg === "--self-test") args.selfTest = true;
    else if (arg === "-h" || arg === "--help") {
      console.log(
        "Usage: bun tools/lane-probe/tuios.mjs [--config <path>] [--host <key-or-role>] [--issue <n>] [--json] [--markdown] [--json-out <path>] [--md-out <path>] [--self-test]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.selfTest) {
    await runSelfTest();
    return;
  }

  const report = await runProbe({
    configPath: args.configPath ?? undefined,
    hostFilter: args.hostFilter,
    issue: args.issue,
    installSignalHandlers: true,
  });

  const md = formatMarkdown(report);
  const json = `${JSON.stringify(report, null, 2)}\n`;

  if (args.jsonOut) {
    mkdirSync(path.dirname(path.resolve(args.jsonOut)), { recursive: true });
    writeFileSync(args.jsonOut, json, "utf8");
  }
  if (args.mdOut) {
    mkdirSync(path.dirname(path.resolve(args.mdOut)), { recursive: true });
    writeFileSync(args.mdOut, `${md}\n`, "utf8");
  }

  if (args.json && !args.markdown) {
    process.stdout.write(json);
  } else if (args.markdown && !args.json) {
    process.stdout.write(`${md}\n`);
  } else {
    process.stdout.write(`${md}\n\n\`\`\`json\n${json}\`\`\`\n`);
  }

  const exitCode = computeExitCode(report);
  if (exitCode !== 0) process.exitCode = exitCode;
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  });
}
