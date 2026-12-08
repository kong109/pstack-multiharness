import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { LaneError } from "../errors.mjs";

/**
 * @typedef {import("../types.mjs").AgentObservation} AgentObservation
 * @typedef {import("../types.mjs").LaneDriver} LaneDriver
 * @typedef {import("../types.mjs").OpenOpts} OpenOpts
 * @typedef {import("../types.mjs").Pane} Pane
 */

/**
 * @typedef {"session" | "window" | "pane"} RefScope
 * @typedef {{ scope: RefScope, targetId: string, paneId: string }} ParsedRef
 * @typedef {{ sessionId: string, sessionName: string, windowId: string, windowName: string, autoRename: string }} CallerInfo
 * @typedef {{ sessionId: string, sessionName: string, windowId: string, windowName: string, paneId: string, windowActive: boolean, paneActive: boolean }} PaneRow
 * @typedef {{ code: number, stdout: string, stderr: string }} ExecResult
 * @typedef {(argv: string[], opts?: { cwd?: string, env?: Record<string, string>, timeoutMs?: number }) => Promise<ExecResult>} Runner
 *
 * @typedef {object} TmuxDriverOptions
 * @property {Runner} [run]
 * @property {(localPath: string, hostPath: string) => Promise<void>} [putFile]
 * @property {Record<string, string>} [env]
 * @property {() => Date} [now]
 * @property {(ms: number) => Promise<void>} [sleep]
 * @property {string} [tmuxBin]
 * @property {string} [socket]
 * @property {number} [pollIntervalMs]
 * @property {number} [pasteSettleMs]
 * @property {number} [shellReadyTimeoutMs]
 * @property {number} [shellReadyPollMs]
 */

const SESSION_REF_RE = /^tmux:(session|window|pane):([$@%]\d+):(%\d+)$/;
const NATIVE_ID_RE = /^[%@$]\d+$/;
const SCOPE_PREFIX = Object.freeze({ session: "$", window: "@", pane: "%" });
const NOT_FOUND_RE =
  /can't find (?:session|window|pane)|no server running|no current (?:target|client|session|window|pane)|(?:session|window|pane) not found/i;
const NO_CURRENT_CLIENT_RE = /no current client/i;

const KNOWN_SHELLS = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ksh",
  "mksh",
  "ash",
  "csh",
  "tcsh",
  "nu",
  "nushell",
  "elvish",
  "xonsh",
  "pwsh",
]);

const NON_POSIX_SHELLS = new Set([
  "fish",
  "csh",
  "tcsh",
  "nu",
  "nushell",
  "elvish",
  "xonsh",
  "pwsh",
]);

const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_PASTE_SETTLE_MS = 100;
const DEFAULT_SHELL_READY_TIMEOUT_MS = 3000;
const DEFAULT_SHELL_READY_POLL_MS = 25;

/**
 * @returns {Record<string, string>}
 */
function snapshotEnv() {
  /** @type {Record<string, string>} */
  const copy = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") copy[k] = v;
  }
  return copy;
}

/**
 * @param {string | null} host
 */
function assertLocalHost(host) {
  if (host !== null) {
    throw new LaneError(
      "error",
      `tmux hosts local lanes only (got host "${host}"); pass --mux to choose a remote-capable multiplexer`,
    );
  }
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
 * @param {unknown} session
 * @returns {ParsedRef | null}
 */
function parseRef(session) {
  if (typeof session !== "string") return null;
  const match = SESSION_REF_RE.exec(session);
  if (!match) return null;
  const scope = /** @type {RefScope} */ (match[1]);
  const targetId = match[2];
  const paneId = match[3];
  if (!targetId.startsWith(SCOPE_PREFIX[scope])) return null;
  return { scope, targetId, paneId };
}

/**
 * @param {unknown} session
 * @returns {ParsedRef}
 */
function requireRef(session) {
  const ref = parseRef(session);
  if (!ref) {
    throw new LaneError("notFound", `invalid tmux session reference "${String(session)}"`);
  }
  return ref;
}

/**
 * @param {RefScope} scope
 * @param {string} targetId
 * @param {string} paneId
 * @returns {string}
 */
function formatRef(scope, targetId, paneId) {
  return `tmux:${scope}:${targetId}:${paneId}`;
}

/**
 * tmux replaces `.` and `:` with `_` in session names.
 * @param {string} name
 * @returns {string}
 */
function sanitizeSessionName(name) {
  return name.replace(/[.:]/g, "_");
}

/**
 * @param {string} name
 * @returns {string}
 */
function stripLeadingDash(name) {
  return name.startsWith("-") ? name.slice(1) : name;
}

/**
 * @param {string} pathOrName
 * @returns {string}
 */
function shellBasename(pathOrName) {
  const leaf = pathOrName.split(/[\\/]/).pop() ?? "";
  return stripLeadingDash(leaf);
}

/**
 * @param {Record<string, string>} env
 * @returns {string}
 */
function resolveInteractiveShell(env) {
  const candidate = typeof env.SHELL === "string" ? env.SHELL.trim() : "";
  return candidate.length > 0 ? candidate : "/bin/bash";
}

/**
 * @param {string} runText
 * @param {string} shellPath
 * @returns {string}
 */
function wrapRunForShell(runText, shellPath) {
  const base = shellBasename(shellPath);
  if (!NON_POSIX_SHELLS.has(base)) return runText;
  const escaped = runText.replaceAll("'", "'\\''");
  return `sh -c '${escaped}'`;
}

/**
 * @param {string} startCmd
 * @param {string} currentCmd
 * @returns {boolean}
 */
function isInteractiveShellForeground(startCmd, currentCmd) {
  const cur = stripLeadingDash(currentCmd.trim());
  if (!cur) return false;

  const rawStart = startCmd.trim();
  if (rawStart.length === 0) {
    return KNOWN_SHELLS.has(cur);
  }

  let unquoted = rawStart;
  if (
    unquoted.length >= 2 &&
    ((unquoted.startsWith('"') && unquoted.endsWith('"')) ||
      (unquoted.startsWith("'") && unquoted.endsWith("'")))
  ) {
    unquoted = unquoted.slice(1, -1);
  }
  if (/\s/.test(unquoted)) return false;

  const startBase = shellBasename(unquoted);
  return KNOWN_SHELLS.has(startBase) && cur === startBase;
}

/**
 * @param {string} stderr
 * @returns {boolean}
 */
function isTmuxNotFound(stderr) {
  return NOT_FOUND_RE.test(stderr);
}

/**
 * @param {string} action
 * @param {ExecResult} res
 * @returns {LaneError}
 */
function tmuxError(action, res) {
  const detail = res.stderr.trim() || `exit ${res.code}`;
  const kind = isTmuxNotFound(res.stderr) ? "notFound" : "error";
  return new LaneError(kind, `${action}: ${detail}`);
}

/**
 * @param {string} tmuxBin
 * @param {string | undefined} socket
 * @param {string[]} subArgs
 * @param {boolean} [includeSocket]
 * @returns {string[]}
 */
function buildTmuxArgv(tmuxBin, socket, subArgs, includeSocket = true) {
  if (includeSocket && typeof socket === "string" && socket.length > 0) {
    return [tmuxBin, "-L", socket, ...subArgs];
  }
  return [tmuxBin, ...subArgs];
}

/**
 * @param {Record<string, string>} mergedEnv
 * @returns {string[]}
 */
function buildEnvFlags(mergedEnv) {
  /** @type {string[]} */
  const flags = [];
  for (const [k, v] of Object.entries(mergedEnv)) {
    if (typeof v === "string") {
      flags.push("-e", `${k}=${v}`);
    }
  }
  return flags;
}

/**
 * @param {{ sessionName: string, windowName?: string, cwd: string, env: Record<string, string>, commandArgv: string[] }} spec
 * @returns {string[]}
 */
function buildNewSessionArgs({ sessionName, windowName, cwd, env, commandArgv }) {
  const args = ["new-session", "-d", "-s", sanitizeSessionName(sessionName)];
  if (windowName) {
    args.push("-n", windowName);
  }
  args.push("-c", cwd, ...buildEnvFlags(env), "-P", "-F", "#{session_id}\t#{window_id}\t#{pane_id}", "--", ...commandArgv);
  return args;
}

/**
 * @param {{ target: string, afterCurrent: boolean, windowName?: string, cwd: string, env: Record<string, string>, commandArgv: string[] }} spec
 * @returns {string[]}
 */
function buildNewWindowArgs({ target, afterCurrent, windowName, cwd, env, commandArgv }) {
  const args = ["new-window", "-d"];
  if (afterCurrent) {
    args.push("-a");
  }
  args.push("-t", target);
  if (windowName) {
    args.push("-n", windowName);
  }
  args.push("-c", cwd, ...buildEnvFlags(env), "-P", "-F", "#{session_id}\t#{window_id}\t#{pane_id}", "--", ...commandArgv);
  return args;
}

/**
 * @param {{ targetPaneId: string, split: "horizontal" | "vertical", size?: number, percentage?: number, cwd: string, env: Record<string, string>, commandArgv: string[] }} spec
 * @returns {string[]}
 */
function buildSplitWindowArgs({ targetPaneId, split, size, percentage, cwd, env, commandArgv }) {
  const args = ["split-window", "-d", split === "vertical" ? "-v" : "-h"];
  if (typeof percentage === "number") {
    args.push("-l", `${percentage}%`);
  } else if (typeof size === "number") {
    args.push("-l", String(size));
  }
  args.push("-t", targetPaneId, "-c", cwd, ...buildEnvFlags(env), "-P", "-F", "#{pane_id}", "--", ...commandArgv);
  return args;
}

/**
 * @param {CallerInfo | null} caller
 * @param {string} project
 * @returns {string}
 */
function resolveGroupSessionName(caller, project) {
  const baseLabel =
    caller && caller.autoRename === "0" && caller.windowName.length > 0 ? caller.windowName : project;
  const safeBase = sanitizeSessionName(baseLabel);
  if (caller && (baseLabel === caller.sessionName || safeBase === caller.sessionName)) {
    return `${safeBase} (worktrees)`;
  }
  return safeBase;
}

/**
 * @param {string} stdout
 * @returns {PaneRow[]}
 */
function parseFindRows(stdout) {
  /** @type {PaneRow[]} */
  const rows = [];
  for (const raw of stdout.replace(/\r\n/g, "\n").split("\n")) {
    if (raw.length === 0) continue;
    const parts = raw.split("\t");
    if (parts.length < 7) continue;
    rows.push({
      sessionId: parts[0],
      sessionName: parts[1],
      windowId: parts[2],
      windowName: parts[3],
      paneId: parts[4],
      windowActive: parts[5] === "1",
      paneActive: parts[6] === "1",
    });
  }
  return rows;
}

/**
 * @param {string} stdout
 * @returns {Array<{ sessionId: string, windowId: string, paneId: string, windowActive: boolean, paneActive: boolean }>}
 */
function parseAdoptRows(stdout) {
  /** @type {Array<{ sessionId: string, windowId: string, paneId: string, windowActive: boolean, paneActive: boolean }>} */
  const rows = [];
  for (const raw of stdout.replace(/\r\n/g, "\n").split("\n")) {
    if (raw.length === 0) continue;
    const parts = raw.split("\t");
    if (parts.length < 5) continue;
    rows.push({
      sessionId: parts[0],
      windowId: parts[1],
      paneId: parts[2],
      windowActive: parts[3] === "1",
      paneActive: parts[4] === "1",
    });
  }
  return rows;
}

/**
 * @template {{ windowActive: boolean, paneActive: boolean }} T
 * @param {T[]} rows
 * @returns {T}
 */
function pickActivePane(rows) {
  return (
    rows.find((r) => r.windowActive && r.paneActive) ??
    rows.find((r) => r.paneActive) ??
    rows.find((r) => r.windowActive) ??
    rows[0]
  );
}

/**
 * @param {PaneRow[]} matchingWindows
 * @param {string | null} callerSessionId
 * @returns {PaneRow}
 */
function pickWindowMatch(matchingWindows, callerSessionId) {
  const inCaller = callerSessionId
    ? matchingWindows.filter((r) => r.sessionId === callerSessionId)
    : [];
  const pool = inCaller.length > 0 ? inCaller : matchingWindows;
  const activeWin = pool.find((r) => r.windowActive);
  const chosenWindowId = (activeWin ?? pool[0]).windowId;
  const winPanes = pool.filter((r) => r.windowId === chosenWindowId);
  return winPanes.find((r) => r.paneActive) ?? winPanes[0];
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
 * @param {Pane} pane
 */
function validatePane(pane) {
  if (!pane || typeof pane !== "object") {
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
  if (!opts || typeof opts !== "object") {
    throw new LaneError("error", "open requires an options object");
  }
  if (typeof opts.name !== "string" || opts.name.length === 0) {
    throw new LaneError("error", "open requires a non-empty name");
  }
  if (typeof opts.cwd !== "string" || opts.cwd.length === 0) {
    throw new LaneError("error", "open requires a non-empty cwd");
  }
  if (!Array.isArray(opts.windows) || opts.windows.length === 0) {
    throw new LaneError("error", "open requires a non-empty windows array");
  }
  for (const win of opts.windows) {
    if (!win || !Array.isArray(win.panes) || win.panes.length === 0) {
      throw new LaneError("error", "each window in open must have a non-empty panes array");
    }
    for (const pane of win.panes) {
      validatePane(pane);
    }
  }
}

/**
 * @param {string[]} argv
 * @param {{ cwd?: string, env?: Record<string, string>, timeoutMs?: number }} opts
 * @param {Record<string, string>} baseEnv
 * @returns {Promise<ExecResult>}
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

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill("SIGTERM");
        const hardKill = setTimeout(() => child.kill("SIGKILL"), 250);
        hardKill.unref?.();
        reject(new LaneError("timeout", `command timed out after ${timeoutMs}ms: ${argv[0]}`));
      }, timeoutMs);
      timer.unref?.();
    }

    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));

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
    } catch {
      // chmod may not apply on all filesystems
    }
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
 * @param {number} ms
 * @returns {Promise<void>}
 */
function defaultSleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Create the local-only tmux multiplexer driver.
 *
 * @param {TmuxDriverOptions} [options]
 * @returns {LaneDriver}
 */
export function createDriver(options = {}) {
  const env = options.env ? Object.assign({}, options.env) : snapshotEnv();
  const now = options.now ?? (() => new Date());
  const customSleep = options.sleep;
  const sleep = customSleep ?? defaultSleep;
  const tmuxBin = options.tmuxBin ?? "tmux";
  const socket = options.socket;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const pasteSettleMs = options.pasteSettleMs ?? DEFAULT_PASTE_SETTLE_MS;
  const shellReadyTimeoutMs = options.shellReadyTimeoutMs ?? DEFAULT_SHELL_READY_TIMEOUT_MS;
  const shellReadyPollMs = options.shellReadyPollMs ?? DEFAULT_SHELL_READY_POLL_MS;
  const runner = options.run ?? ((argv, opts = {}) => spawnLocal(argv, opts, env));
  const putFile = options.putFile ?? putLocalAtomic;

  let bufSeq = 0;

  /**
   * @param {string[]} subArgs
   * @param {boolean} [includeSocket]
   * @returns {Promise<ExecResult>}
   */
  function runTmux(subArgs, includeSocket = true) {
    return runner(buildTmuxArgv(tmuxBin, socket, subArgs, includeSocket), {});
  }

  /**
   * @param {string[]} subArgs
   * @param {string} [label]
   * @returns {Promise<ExecResult>}
   */
  async function tmuxChecked(subArgs, label) {
    const res = await runTmux(subArgs);
    if (res.code !== 0) {
      throw tmuxError(label ?? `tmux ${subArgs[0]} failed`, res);
    }
    return res;
  }

  /**
   * @param {string} sessionId
   * @returns {Promise<void>}
   */
  async function switchClientIfAttached(sessionId) {
    const res = await runTmux(["switch-client", "-t", sessionId]);
    if (res.code !== 0 && !NO_CURRENT_CLIENT_RE.test(res.stderr)) {
      throw tmuxError("tmux switch-client failed", res);
    }
  }

  /**
   * @returns {Promise<CallerInfo | null>}
   */
  async function queryCallerInfo() {
    if (!env.TMUX) return null;
    const args = env.TMUX_PANE
      ? [
          "display-message",
          "-p",
          "-t",
          env.TMUX_PANE,
          "#{session_id}\t#{session_name}\t#{window_id}\t#{window_name}\t#{automatic-rename}",
        ]
      : [
          "display-message",
          "-p",
          "#{session_id}\t#{session_name}\t#{window_id}\t#{window_name}\t#{automatic-rename}",
        ];
    const res = await runTmux(args);
    if (res.code !== 0) return null;
    const parts = res.stdout.replace(/\r?\n$/, "").split("\t");
    const [sessionId = "", sessionName = "", windowId = "", windowName = "", autoRename = ""] = parts;
    if (!/^\$\d+$/.test(sessionId) || !/^@\d+$/.test(windowId)) return null;
    return { sessionId, sessionName, windowId, windowName, autoRename };
  }

  /**
   * @param {string} paneId
   * @param {string} shellPath
   * @returns {Promise<void>}
   */
  async function waitForShellReady(paneId, shellPath) {
    if (shellReadyTimeoutMs <= 0) return;
    const expectedBase = shellBasename(shellPath);
    const pollMs = Math.max(1, shellReadyPollMs);
    const maxAttempts = Math.max(1, Math.ceil(shellReadyTimeoutMs / pollMs));
    const deadline = Date.now() + shellReadyTimeoutMs;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const [capRes, cmdRes] = await Promise.all([
        runTmux(["capture-pane", "-p", "-t", paneId]),
        runTmux(["display-message", "-p", "-t", paneId, "#{pane_current_command}"]),
      ]);
      if (capRes.code !== 0 || cmdRes.code !== 0) return;
      const currentCmd = stripLeadingDash(cmdRes.stdout.trim());
      if (capRes.stdout.trim().length > 0 && currentCmd === expectedBase) {
        return;
      }
      if (Date.now() >= deadline) return;
      await sleep(pollMs);
    }
  }

  /**
   * @param {number} ms
   * @param {AbortSignal | undefined} signal
   * @returns {Promise<void>}
   */
  function sleepAbortable(ms, signal) {
    if (signal?.aborted) return Promise.resolve();
    if (!customSleep) {
      return new Promise((resolve) => {
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, ms);
        timer.unref?.();
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      signal?.addEventListener("abort", finish, { once: true });
      Promise.resolve(customSleep(ms)).then(finish, finish);
    });
  }

  /**
   * @param {string} session
   * @returns {Promise<AgentObservation | null>}
   */
  async function status(session) {
    const ref = parseRef(session);
    if (!ref) return null;
    const res = await runTmux([
      "display-message",
      "-p",
      "-t",
      ref.paneId,
      "#{pane_id}\t#{pane_dead}\t#{pane_current_command}\t#{pane_start_command}\t#{window_activity}\t#{pane_title}",
    ]);
    if (res.code !== 0) return null;
    const line = res.stdout.replace(/\r?\n$/, "");
    const parts = line.split("\t");
    const [paneId = "", paneDead = "", currentCmd = "", startCmd = "", winActivity = "", ...titleParts] = parts;
    const paneTitle = titleParts.join("\t");
    if (paneId !== ref.paneId || paneDead === "1") return null;
    if (isInteractiveShellForeground(startCmd, currentCmd)) return null;

    const activitySecs = /^\d+$/.test(winActivity) ? Number(winActivity) : 0;
    /** @type {AgentObservation} */
    const obs = {
      state: "unknown",
      changedAt: null,
      activeAt: activitySecs > 0 ? new Date(activitySecs * 1000).toISOString() : null,
      now: now().toISOString(),
    };
    if (paneTitle) obs.title = paneTitle;
    if (currentCmd) obs.app = currentCmd;
    return obs;
  }

  /** @type {LaneDriver} */
  return {
    id: "tmux",

    async available(host) {
      if (host !== null) return false;
      try {
        const res = await runTmux(["-V"], false);
        return res.code === 0;
      } catch {
        return false;
      }
    },

    async exec(host, argv, opts = {}) {
      assertLocalHost(host);
      assertValidArgv(argv, "exec");
      return runner(argv, opts);
    },

    async put(host, localPath, hostPath) {
      assertLocalHost(host);
      await putFile(localPath, hostPath);
    },

    async epoch(host) {
      assertLocalHost(host);
      const res = await runTmux(["display-message", "-p", "#{pid}\t#{start_time}"]);
      if (res.code !== 0) return null;
      const [pid = "", startTime = ""] = res.stdout.trim().split("\t");
      if (!/^\d+$/.test(pid) || !/^\d+$/.test(startTime)) return null;
      return `${pid}:${startTime}`;
    },

    async find(host, name) {
      assertLocalHost(host);
      if (typeof name !== "string" || name.length === 0) return null;
      const res = await runTmux([
        "list-panes",
        "-a",
        "-F",
        "#{session_id}\t#{session_name}\t#{window_id}\t#{window_name}\t#{pane_id}\t#{window_active}\t#{pane_active}",
      ]);
      if (res.code !== 0) return null;
      const rows = parseFindRows(res.stdout);

      const sessionRows = rows.filter((r) => r.sessionName === name);
      if (sessionRows.length > 0) {
        const chosen = pickActivePane(sessionRows);
        return formatRef("session", chosen.sessionId, chosen.paneId);
      }

      const windowRows = rows.filter((r) => r.windowName === name);
      if (windowRows.length > 0) {
        const caller = await queryCallerInfo();
        const chosen = pickWindowMatch(windowRows, caller?.sessionId ?? null);
        return formatRef("window", chosen.windowId, chosen.paneId);
      }

      const sanitized = sanitizeSessionName(name);
      if (sanitized !== name) {
        const sanitizedRows = rows.filter((r) => r.sessionName === sanitized);
        if (sanitizedRows.length > 0) {
          const chosen = pickActivePane(sanitizedRows);
          return formatRef("session", chosen.sessionId, chosen.paneId);
        }
      }

      return null;
    },

    async adopt(host, nativeId) {
      assertLocalHost(host);
      if (typeof nativeId !== "string" || !NATIVE_ID_RE.test(nativeId)) return null;
      const res = await runTmux([
        "list-panes",
        "-a",
        "-F",
        "#{session_id}\t#{window_id}\t#{pane_id}\t#{window_active}\t#{pane_active}",
      ]);
      if (res.code !== 0) return null;
      const rows = parseAdoptRows(res.stdout);

      if (nativeId.startsWith("%")) {
        const hit = rows.find((r) => r.paneId === nativeId);
        return hit ? formatRef("window", hit.windowId, hit.paneId) : null;
      }
      if (nativeId.startsWith("@")) {
        const winRows = rows.filter((r) => r.windowId === nativeId);
        if (winRows.length === 0) return null;
        const chosen = pickActivePane(winRows);
        return formatRef("window", chosen.windowId, chosen.paneId);
      }
      const sessRows = rows.filter((r) => r.sessionId === nativeId);
      if (sessRows.length === 0) return null;
      const chosen = pickActivePane(sessRows);
      return formatRef("session", chosen.sessionId, chosen.paneId);
    },

    async open(host, opts) {
      assertLocalHost(host);
      validateOpenOpts(opts);

      const caller = await queryCallerInfo();
      const shell = resolveInteractiveShell(env);
      const baseEnv = opts.env ?? {};
      const commandForPane = (/** @type {Pane} */ pane) =>
        pane.argv !== undefined ? pane.argv : [shell];

      /** @type {RefScope} */
      let scope;
      /** @type {string} */
      let targetSessionId = "";
      let createdNewSession = false;
      /** @type {string[]} */
      const createdWindowIds = [];
      /** @type {Array<{ windowId: string, focusPaneId: string, hasExplicitFocus: boolean }>} */
      const createdWindows = [];
      /** @type {Array<{ paneId: string, run: string }>} */
      const runPanes = [];
      /** @type {{ windowId: string, paneId: string } | null} */
      let firstAgent = null;
      /** @type {{ windowId: string, paneId: string } | null} */
      let firstPane = null;

      try {
        /** @type {"new-session" | "new-window"} */
        let firstWinKind;
        /** @type {string} */
        let firstSessionName = opts.name;
        /** @type {string} */
        let firstWindowTarget = "";
        let firstAfterCurrent = false;
        /** @type {string | undefined} */
        let firstWindowName;

        if (opts.group) {
          scope = "window";
          const groupSession = resolveGroupSessionName(caller, opts.group.project);
          const hasRes = await runTmux(["has-session", "-t", `=${groupSession}`]);
          if (hasRes.code === 0) {
            firstWinKind = "new-window";
            firstWindowTarget = `=${groupSession}:`;
            firstWindowName = opts.name;
          } else {
            firstWinKind = "new-session";
            firstSessionName = groupSession;
            firstWindowName = opts.name;
          }
        } else if (opts.mode === "session") {
          scope = "session";
          firstWinKind = "new-session";
          firstSessionName = opts.name;
          firstWindowName = opts.windows[0].name;
        } else if (caller !== null) {
          scope = "window";
          firstWinKind = "new-window";
          firstAfterCurrent = opts.after === "current";
          firstWindowTarget = firstAfterCurrent ? caller.windowId : `${caller.sessionId}:`;
          firstWindowName = opts.name;
        } else {
          scope = "session";
          firstWinKind = "new-session";
          firstSessionName = opts.name;
          firstWindowName = opts.windows[0].name;
        }

        for (let wIdx = 0; wIdx < opts.windows.length; wIdx++) {
          const win = opts.windows[wIdx];
          const pane0 = win.panes[0];
          const pane0Env = Object.assign({}, baseEnv, pane0.env ?? {});
          const pane0Args =
            wIdx === 0 && firstWinKind === "new-session"
              ? buildNewSessionArgs({
                  sessionName: firstSessionName,
                  windowName: firstWindowName,
                  cwd: opts.cwd,
                  env: pane0Env,
                  commandArgv: commandForPane(pane0),
                })
              : buildNewWindowArgs({
                  target: wIdx === 0 ? firstWindowTarget : `${targetSessionId}:`,
                  afterCurrent: wIdx === 0 ? firstAfterCurrent : false,
                  windowName: wIdx === 0 ? firstWindowName : win.name,
                  cwd: opts.cwd,
                  env: pane0Env,
                  commandArgv: commandForPane(pane0),
                });

          const createRes = await tmuxChecked(pane0Args);
          const [sessionId = "", windowId = "", pane0Id = ""] = createRes.stdout.trim().split("\t");
          if (!/^\$\d+$/.test(sessionId) || !/^@\d+$/.test(windowId) || !/^%\d+$/.test(pane0Id)) {
            throw new LaneError("error", `unexpected tmux creation output: "${createRes.stdout.trim()}"`);
          }

          if (wIdx === 0) {
            targetSessionId = sessionId;
            createdNewSession = firstWinKind === "new-session";
          }
          createdWindowIds.push(windowId);

          /** @type {string[]} */
          const createdPanes = [pane0Id];
          let winFocusPane = pane0Id;
          let winHasExplicitFocus = Boolean(pane0.focus || pane0.zoom);
          /** @type {string | null} */
          let winZoomPane = pane0.zoom ? pane0Id : null;

          if (!firstPane) firstPane = { windowId, paneId: pane0Id };
          if (!firstAgent && pane0.agent) firstAgent = { windowId, paneId: pane0Id };
          if (pane0.name) {
            await tmuxChecked(["select-pane", "-t", pane0Id, "-T", pane0.name]);
          }
          if (typeof pane0.run === "string" && pane0.run.length > 0) {
            runPanes.push({ paneId: pane0Id, run: pane0.run });
          }

          for (let pIdx = 1; pIdx < win.panes.length; pIdx++) {
            const pane = win.panes[pIdx];
            if (!pane.split) continue;

            const targetIdx =
              typeof pane.target === "number" && pane.target >= 0 && pane.target < createdPanes.length
                ? pane.target
                : createdPanes.length - 1;
            const splitArgs = buildSplitWindowArgs({
              targetPaneId: createdPanes[targetIdx],
              split: pane.split,
              size: pane.size,
              percentage: pane.percentage,
              cwd: opts.cwd,
              env: Object.assign({}, baseEnv, pane.env ?? {}),
              commandArgv: commandForPane(pane),
            });
            const splitRes = await tmuxChecked(splitArgs);
            const newPaneId = splitRes.stdout.trim();
            if (!/^%\d+$/.test(newPaneId)) {
              throw new LaneError("error", `unexpected tmux split-window output: "${newPaneId}"`);
            }
            createdPanes.push(newPaneId);

            if (!firstAgent && pane.agent) firstAgent = { windowId, paneId: newPaneId };
            if (pane.focus || pane.zoom) {
              winFocusPane = newPaneId;
              winHasExplicitFocus = true;
            }
            if (pane.zoom) {
              winZoomPane = newPaneId;
            }
            if (pane.name) {
              await tmuxChecked(["select-pane", "-t", newPaneId, "-T", pane.name]);
            }
            if (typeof pane.run === "string" && pane.run.length > 0) {
              runPanes.push({ paneId: newPaneId, run: pane.run });
            }
          }

          if (createdPanes.length > 1 || winZoomPane) {
            await tmuxChecked(["select-pane", "-t", winFocusPane]);
          }
          if (winZoomPane) {
            await tmuxChecked(["resize-pane", "-Z", "-t", winZoomPane]);
          }

          createdWindows.push({
            windowId,
            focusPaneId: winFocusPane,
            hasExplicitFocus: winHasExplicitFocus,
          });
        }

        if (runPanes.length > 0) {
          await Promise.all(runPanes.map((rp) => waitForShellReady(rp.paneId, shell)));
          for (const rp of runPanes) {
            const cmd = wrapRunForShell(rp.run, shell);
            await tmuxChecked(["send-keys", "-t", rp.paneId, "-l", "--", cmd]);
            await tmuxChecked(["send-keys", "-t", rp.paneId, "Enter"]);
          }
        }

        let focusedWindow = createdWindows[0];
        for (const winInfo of createdWindows) {
          if (winInfo.hasExplicitFocus) focusedWindow = winInfo;
        }

        if (opts.focus === true && caller !== null) {
          await tmuxChecked(["select-window", "-t", focusedWindow.windowId]);
          await tmuxChecked(["select-pane", "-t", focusedWindow.focusPaneId]);
          if (targetSessionId !== caller.sessionId) {
            await switchClientIfAttached(targetSessionId);
          }
        } else if (createdWindows.length > 1) {
          await tmuxChecked(["select-window", "-t", focusedWindow.windowId]);
        }

        const chosen = firstAgent ?? /** @type {{ windowId: string, paneId: string }} */ (firstPane);
        if (scope === "session") {
          return formatRef("session", targetSessionId, chosen.paneId);
        }
        return formatRef("window", chosen.windowId, chosen.paneId);
      } catch (err) {
        if (createdNewSession && targetSessionId) {
          await runTmux(["kill-session", "-t", targetSessionId]).catch(() => {});
        } else {
          for (const winId of createdWindowIds.reverse()) {
            await runTmux(["kill-window", "-t", winId]).catch(() => {});
          }
        }
        throw err;
      }
    },

    async send(session, text, opts) {
      const ref = requireRef(session);
      const submit = Boolean(opts?.submit);
      const paste = Boolean(opts?.paste);

      if (text.length > 0) {
        if (paste) {
          const buf = `lane-${process.pid}-${++bufSeq}`;
          const setRes = await runTmux(["set-buffer", "-b", buf, "--", text]);
          if (setRes.code !== 0) {
            throw tmuxError("tmux set-buffer failed", setRes);
          }
          const pasteRes = await runTmux(["paste-buffer", "-p", "-d", "-b", buf, "-t", ref.paneId]);
          if (pasteRes.code !== 0) {
            await runTmux(["delete-buffer", "-b", buf]).catch(() => {});
            throw tmuxError("tmux paste-buffer failed", pasteRes);
          }
        } else {
          const sendRes = await runTmux(["send-keys", "-t", ref.paneId, "-l", "--", text]);
          if (sendRes.code !== 0) {
            throw tmuxError("tmux send-keys failed", sendRes);
          }
        }
      }

      if (submit) {
        if ((paste || text.includes("\n")) && pasteSettleMs > 0) {
          await sleep(pasteSettleMs);
        }
        const enterRes = await runTmux(["send-keys", "-t", ref.paneId, "Enter"]);
        if (enterRes.code !== 0) {
          throw tmuxError("tmux send-keys Enter failed", enterRes);
        }
      }
    },

    async keys(session, keyList) {
      const ref = requireRef(session);
      if (!Array.isArray(keyList) || keyList.length === 0) return;
      await tmuxChecked(["send-keys", "-t", ref.paneId, ...keyList]);
    },

    async capture(session, opts = {}) {
      const ref = requireRef(session);
      if (typeof opts?.lines === "number") {
        if (!Number.isFinite(opts.lines) || opts.lines <= 0) return "";
        const n = Math.floor(opts.lines);
        const res = await tmuxChecked(["capture-pane", "-p", "-J", "-t", ref.paneId, "-S", `-${n}`]);
        const lines = res.stdout.replace(/\r\n/g, "\n").split("\n");
        while (lines.length > 0 && lines[lines.length - 1] === "") {
          lines.pop();
        }
        return lines.slice(-n).join("\n");
      }
      const res = await tmuxChecked(["capture-pane", "-p", "-J", "-t", ref.paneId, "-S", "-"]);
      return res.stdout;
    },

    status,

    async watch(session, onChange, signal) {
      if (signal?.aborted) return;
      const initial = await status(session);
      if (signal?.aborted) return;
      onChange(initial);
      if (initial === null) return;

      let prevKey = observationKey(initial);
      while (!signal?.aborted) {
        await sleepAbortable(pollIntervalMs, signal);
        if (signal?.aborted) return;
        const next = await status(session);
        if (signal?.aborted) return;
        if (next === null) {
          onChange(null);
          return;
        }
        const nextKey = observationKey(next);
        if (nextKey !== prevKey) {
          prevKey = nextKey;
          onChange(next);
        }
      }
    },

    async alive(session) {
      const ref = parseRef(session);
      if (!ref) return false;
      const res = await runTmux(["display-message", "-p", "-t", ref.paneId, "#{pane_id}\t#{pane_dead}"]);
      if (res.code !== 0) return false;
      const [paneId = "", paneDead = ""] = res.stdout.replace(/\r?\n$/, "").split("\t");
      return paneId === ref.paneId && paneDead !== "1";
    },

    reportsState(_kind) {
      return false;
    },

    async rename(session, name) {
      const ref = requireRef(session);
      if (typeof name !== "string" || name.length === 0) {
        throw new LaneError("error", "rename requires a non-empty name");
      }
      if (ref.scope === "session") {
        await tmuxChecked(["rename-session", "-t", ref.targetId, "--", sanitizeSessionName(name)]);
        return;
      }
      const target = ref.scope === "window" ? ref.targetId : ref.paneId;
      await tmuxChecked(["rename-window", "-t", target, "--", name]);
    },

    async focus(session) {
      const ref = requireRef(session);
      const res = await tmuxChecked(
        ["display-message", "-p", "-t", ref.paneId, "#{session_id}\t#{window_id}\t#{pane_id}"],
        "tmux focus target lookup failed",
      );
      const [sessionId = "", windowId = "", paneId = ""] = res.stdout.replace(/\r?\n$/, "").split("\t");
      if (paneId !== ref.paneId || !sessionId || !windowId) {
        throw new LaneError("notFound", `tmux pane "${ref.paneId}" not found`);
      }
      if (!env.TMUX) return;

      const callerArgs = env.TMUX_PANE
        ? ["display-message", "-p", "-t", env.TMUX_PANE, "#{session_id}"]
        : ["display-message", "-p", "#{session_id}"];
      const callerRes = await runTmux(callerArgs);
      const callerSessionId = callerRes.code === 0 ? callerRes.stdout.trim() : "";

      await tmuxChecked(["select-window", "-t", windowId]);
      await tmuxChecked(["select-pane", "-t", ref.paneId]);
      if (ref.scope === "session" || (callerSessionId && sessionId !== callerSessionId)) {
        await switchClientIfAttached(sessionId);
      }
    },

    async close(session) {
      const ref = parseRef(session);
      if (!ref) return;
      const args =
        ref.scope === "session"
          ? ["kill-session", "-t", ref.targetId]
          : ref.scope === "window"
            ? ["kill-window", "-t", ref.targetId]
            : ["kill-pane", "-t", ref.paneId];
      const res = await runTmux(args);
      if (res.code !== 0 && !isTmuxNotFound(res.stderr)) {
        throw new LaneError("error", `tmux ${args[0]} failed: ${res.stderr.trim() || `exit ${res.code}`}`);
      }
    },

    async isCurrent(session) {
      const ref = parseRef(session);
      if (!ref) return false;
      if (!env.TMUX || !env.TMUX_PANE) return false;
      const res = await runTmux([
        "display-message",
        "-p",
        "-t",
        env.TMUX_PANE,
        "#{session_id}\t#{window_id}\t#{pane_id}",
      ]);
      if (res.code !== 0) return false;
      const [callerSessionId = "", callerWindowId = "", callerPaneId = ""] = res.stdout
        .replace(/\r?\n$/, "")
        .split("\t");
      if (callerPaneId !== env.TMUX_PANE) return false;
      if (ref.scope === "session") return callerSessionId === ref.targetId;
      if (ref.scope === "window") return callerWindowId === ref.targetId;
      return callerPaneId === ref.paneId;
    },

    async split(session, pane) {
      const ref = requireRef(session);
      validatePane(pane);
      if (typeof pane.cwd !== "string" || pane.cwd.length === 0) {
        throw new LaneError("error", "split requires a non-empty cwd");
      }

      const shell = resolveInteractiveShell(env);
      const commandArgv = pane.argv !== undefined ? pane.argv : [shell];
      const splitArgs = buildSplitWindowArgs({
        targetPaneId: ref.paneId,
        split: pane.split ?? "horizontal",
        size: pane.size,
        percentage: pane.percentage,
        cwd: pane.cwd,
        env: pane.env ?? {},
        commandArgv,
      });

      const res = await tmuxChecked(splitArgs);
      const newPaneId = res.stdout.trim();
      if (!/^%\d+$/.test(newPaneId)) {
        throw new LaneError("error", `unexpected tmux split-window output: "${newPaneId}"`);
      }

      if (pane.name) {
        await tmuxChecked(["select-pane", "-t", newPaneId, "-T", pane.name]);
      }
      if (typeof pane.run === "string" && pane.run.length > 0) {
        await waitForShellReady(newPaneId, shell);
        const cmd = wrapRunForShell(pane.run, shell);
        await tmuxChecked(["send-keys", "-t", newPaneId, "-l", "--", cmd]);
        await tmuxChecked(["send-keys", "-t", newPaneId, "Enter"]);
      }
      if (pane.zoom || (pane.focus && env.TMUX)) {
        await tmuxChecked(["select-pane", "-t", newPaneId]);
      }
      if (pane.zoom) {
        await tmuxChecked(["resize-pane", "-Z", "-t", newPaneId]);
      }

      return formatRef("pane", newPaneId, newPaneId);
    },
  };
}
