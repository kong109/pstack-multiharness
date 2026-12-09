import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { LaneError } from "../errors.mjs";
import { PANE_MARKER_PROGRAM } from "./contract.mjs";

/**
 * @typedef {import("../types.mjs").AgentObservation} AgentObservation
 * @typedef {import("../types.mjs").DriverState} DriverState
 * @typedef {import("../types.mjs").LaneDriver} LaneDriver
 * @typedef {import("../types.mjs").OpenOpts} OpenOpts
 * @typedef {import("../types.mjs").Pane} Pane
 */

/**
 * @returns {Record<string, string>}
 */
function snapshotEnv() {
  const { env: source } = process;
  /** @type {Record<string, string>} */
  const copy = {};
  for (const [name, val] of Object.entries(source)) {
    if (typeof val === "string") copy[name] = val;
  }
  return copy;
}

/**
 * @param {string[]} argv
 * @param {{ cwd?: string, env?: Record<string, string>, timeoutMs?: number }} opts
 * @param {Record<string, string>} baseEnv
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
function runLocalExec(argv, opts, baseEnv) {
  if (!Array.isArray(argv) || argv.length === 0 || typeof argv[0] !== "string" || argv[0].length === 0) {
    return Promise.reject(new LaneError("error", "exec requires a non-empty argv array"));
  }
  for (const arg of argv) {
    if (typeof arg !== "string" || arg.includes("\0")) {
      return Promise.reject(new LaneError("error", "exec argv elements must be strings without NUL bytes"));
    }
  }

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
async function runLocalPut(localPath, hostPath) {
  const parent = dirname(hostPath);
  const tmpPath = join(parent, `.lane-test-put-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  let wroteTmp = false;

  try {
    const [bytes, info] = await Promise.all([readFile(localPath), stat(localPath)]);
    await mkdir(parent, { recursive: true });
    await writeFile(tmpPath, bytes);
    wroteTmp = true;
    try {
      await chmod(tmpPath, info.mode & 0o777);
    } catch {
      // ignore chmod failures on filesystems that disallow it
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
 * Create an in-memory multiplexer driver whose `exec` and `put` run for real locally.
 *
 * @param {{
 *   id?: LaneDriver["id"],
 *   now?: () => Date,
 *   env?: Record<string, string>,
 *   available?: boolean | ((host: string | null) => boolean),
 *   epoch?: string | null | ((host: string | null) => string | null),
 *   reportsState?: boolean | Set<string> | ((kind: string) => boolean),
 *   isCurrent?: boolean | string | null | Set<string> | ((session: string) => boolean),
 *   adopt?: Map<string, string> | Record<string, string> | ((host: string | null, nativeId: string) => string | null),
 *   find?: Map<string, string | null> | Record<string, string | null> | ((host: string | null, name: string) => string | null | undefined),
 *   unreachableHosts?: Iterable<string | null>,
 *   onKeys?: (session: string, keys: string[]) => void,
 *   ignoreSigint?: boolean,
 *   statusMany?: boolean,
 *   defaultSession?: string | null,
 *   callerSession?: string | null,
 * }} [options]
 * @returns {LaneDriver & {
 *   calls: {
 *     open: Array<{ host: string | null, opts: OpenOpts, session: string }>,
 *     send: Array<{ session: string, text: string, opts: { submit: boolean, paste: boolean } }>,
 *     keys: Array<{ session: string, keys: string[] }>,
 *     status: Array<{ session: string }>,
 *     statusMany: Array<{ sessions: string[] }>,
 *     focus: Array<{ session: string }>,
 *     rename: Array<{ session: string, name: string }>,
 *     close: Array<{ session: string }>,
 *     split: Array<{ session: string, pane: Pane & { cwd: string }, ref: string }>,
 *   },
 *   setStatus: (session: string, obsOrNull: Partial<AgentObservation> & { state: DriverState } | null) => void,
 *   enqueueStatus: (session: string, entries: Array<(Partial<AgentObservation> & { state: DriverState }) | null>) => void,
 *   exitProgram: (session: string) => void,
 *   setUnreachable: (host: string | null, flag: boolean) => void,
 *   setCurrent: (rule: boolean | string | null | Set<string> | ((session: string) => boolean)) => void,
 *   setAdopt: (rule: Map<string, string> | Record<string, string> | ((host: string | null, nativeId: string) => string | null) | null) => void,
 *   setFind: (rule: Map<string, string | null> | Record<string, string | null> | ((host: string | null, name: string) => string | null | undefined) | null) => void,
 *   setEpoch: (valOrFn: string | null | ((host: string | null) => string | null)) => void,
 *   setReportsState: (rule: boolean | Set<string> | ((kind: string) => boolean)) => void,
 *   readFocus: (host: string | null) => string | null,
 *   readPaneMarker: (path: string) => string | null,
 *   readParentSession: (session: string) => string | null,
 *   hasParentSession: (host: string | null, name: string) => boolean,
 *   setDefaultSession: (name: string | null) => void,
 *   paneInfo: (session: string) => { windowIndex: number, paneIndex: number, isSplit: boolean, spec: Pane, host: string | null } | null,
 * }}
 */
export function createTestDriver(options = {}) {
  const id = options.id ?? "rex";
  const now = options.now ?? (() => new Date());
  const baseEnv = options.env ? Object.assign({}, options.env) : snapshotEnv();

  /** @type {Set<string | null>} */
  const unreachableHosts = new Set(options.unreachableHosts ?? []);
  let availableRule = options.available;
  let epochRule = options.epoch !== undefined ? options.epoch : "test-epoch-1";
  let reportsStateRule = options.reportsState;
  let currentRule = options.isCurrent ?? false;
  let adoptRule = options.adopt ?? null;
  let findRule = options.find ?? null;
  let defaultSession = options.defaultSession ?? null;
  const callerSession = options.callerSession ?? null;

  let sessionSeq = 0;
  let paneSeq = 0;
  let parentSessionSeq = 0;

  /**
   * @typedef {{
   *   id: string,
   *   host: string | null,
   *   name: string,
   *   opts: OpenOpts,
   *   parentSession: string | null,
   *   primaryRef: string,
   *   paneRefs: Set<string>,
   *   closed: boolean,
   * }} SessionRecord
   *
   * @typedef {{
   *   ref: string,
   *   sessionId: string,
   *   host: string | null,
   *   isSplit: boolean,
   *   windowIndex: number,
   *   paneIndex: number,
   *   spec: Pane,
   *   output: string,
   *   atShell: boolean,
   *   closed: boolean,
   *   observation: AgentObservation | null,
   *   watchers: Set<{ onChange: (seen: AgentObservation | null) => void, done: () => void }>,
   * }} PaneRecord
   */

  /**
   * @typedef {{
   *   id: string,
   *   ownerSessionId: string | null,
   *   children: Set<string>,
   * }} ParentSessionRecord
   */

  /** @type {Map<string, SessionRecord>} */
  const sessions = new Map();
  /** @type {Map<string | null, Map<string, ParentSessionRecord>>} */
  const parentSessions = new Map();
  /** @type {Map<string | null, string>} */
  const focusedSessions = new Map();
  /** @type {Map<string, string>} */
  const paneMarkers = new Map();
  /** @type {Map<string, PaneRecord>} */
  const panes = new Map();
  /** @type {Map<string, Array<(Partial<AgentObservation> & { state: DriverState }) | null>>} */
  const statusQueues = new Map();

  const calls = {
    /** @type {Array<{ host: string | null, opts: OpenOpts, session: string }>} */
    open: [],
    /** @type {Array<{ session: string, text: string, opts: { submit: boolean, paste: boolean } }>} */
    send: [],
    /** @type {Array<{ session: string, keys: string[] }>} */
    keys: [],
    /** @type {Array<{ session: string }>} */
    status: [],
    /** @type {Array<{ sessions: string[] }>} */
    statusMany: [],
    /** @type {Array<{ session: string }>} */
    focus: [],
    /** @type {Array<{ session: string, name: string }>} */
    rename: [],
    /** @type {Array<{ session: string }>} */
    close: [],
    /** @type {Array<{ session: string, pane: Pane & { cwd: string }, ref: string }>} */
    split: [],
  };

  /**
   * @param {string | null} host
   * @param {boolean} [create]
   * @returns {Map<string, ParentSessionRecord> | undefined}
   */
  function getHostParentSessions(host, create = false) {
    let byName = parentSessions.get(host);
    if (!byName && create) {
      byName = new Map();
      parentSessions.set(host, byName);
    }
    return byName;
  }

  /**
   * @param {SessionRecord} sess
   */
  function closeSessionRecord(sess) {
    if (sess.closed) return;
    sess.closed = true;

    for (const pRef of sess.paneRefs) {
      const p = panes.get(pRef);
      if (p && !p.closed) {
        p.closed = true;
        p.observation = null;
        notifyWatchers(p, null, true);
      }
    }

    if (sess.opts.mode === "window" && sess.parentSession !== null) {
      parentSessions.get(sess.host)?.get(sess.parentSession)?.children.delete(sess.id);
    } else if (sess.opts.mode === "session") {
      const byName = parentSessions.get(sess.host);
      const entry = byName?.get(sess.name);
      if (entry && entry.ownerSessionId === sess.id) {
        byName.delete(sess.name);
        if (byName.size === 0) parentSessions.delete(sess.host);
        for (const childId of [...entry.children]) {
          const child = sessions.get(childId);
          if (child && !child.closed) {
            closeSessionRecord(child);
          }
        }
      }
    }
  }

  /**
   * @param {string | null} host
   */
  function assertReachable(host) {
    if (unreachableHosts.has(host)) {
      throw new LaneError("error", `host "${host ?? "local"}" is unreachable`);
    }
  }

  /**
   * @param {PaneRecord} pane
   * @param {AgentObservation | null} seen
   * @param {boolean} finish
   */
  function notifyWatchers(pane, seen, finish) {
    for (const watcher of [...pane.watchers]) {
      watcher.onChange(seen ? { ...seen } : null);
      if (finish) {
        pane.watchers.delete(watcher);
        watcher.done();
      }
    }
  }

  /**
   * @param {PaneRecord} pane
   * @param {Partial<AgentObservation> & { state: DriverState }} input
   * @returns {AgentObservation}
   */
  function applyObservation(pane, input) {
    const prev = pane.observation;
    const ts = input.now ?? now().toISOString();
    let changedAt;
    if (input.changedAt !== undefined) {
      changedAt = input.changedAt;
    } else if (prev && prev.state === input.state && prev.changedAt !== null) {
      changedAt = prev.changedAt;
    } else {
      changedAt = ts;
    }
    const activeAt = input.activeAt !== undefined ? input.activeAt : ts;
    /** @type {AgentObservation} */
    const next = {
      state: input.state,
      changedAt,
      activeAt,
      now: ts,
    };
    if (input.title !== undefined) next.title = input.title;
    if (input.app !== undefined) next.app = input.app;
    pane.atShell = false;
    pane.observation = next;
    return next;
  }

  /**
   * @param {string} sessionRef
   * @param {(Partial<AgentObservation> & { state: DriverState }) | null} obsOrNull
   */
  function setStatus(sessionRef, obsOrNull) {
    const pane = panes.get(sessionRef);
    if (!pane || pane.closed) return;
    if (obsOrNull === null) {
      pane.atShell = true;
      pane.observation = null;
      notifyWatchers(pane, null, true);
      return;
    }
    const next = applyObservation(pane, obsOrNull);
    notifyWatchers(pane, next, false);
  }

  /**
   * @param {string} sessionRef
   * @param {Array<(Partial<AgentObservation> & { state: DriverState }) | null>} entries
   */
  function enqueueStatus(sessionRef, entries) {
    const existing = statusQueues.get(sessionRef) ?? [];
    existing.push(...entries);
    statusQueues.set(sessionRef, existing);
  }

  /**
   * Simulate the pane's foreground program exiting:
   * `argv` panes close; `run` / shell panes stay alive with `status` returning `null`.
   * @param {string} sessionRef
   */
  function exitProgram(sessionRef) {
    const pane = panes.get(sessionRef);
    if (!pane || pane.closed) return;
    statusQueues.delete(sessionRef);
    if (Array.isArray(pane.spec.argv)) {
      pane.closed = true;
      pane.observation = null;
      notifyWatchers(pane, null, true);
      const sess = sessions.get(pane.sessionId);
      if (sess) {
        const anyAlive = [...sess.paneRefs].some((pRef) => {
          const p = panes.get(pRef);
          return p && !p.closed;
        });
        if (!anyAlive) {
          closeSessionRecord(sess);
        }
      }
    } else {
      pane.atShell = true;
      pane.observation = null;
      notifyWatchers(pane, null, true);
    }
  }

  function advancePaneStatus(pane) {
    if (pane.closed) return null;

    const queue = statusQueues.get(pane.ref);
    if (queue && queue.length > 0) {
      const nextEntry = queue.shift();
      if (nextEntry === null || nextEntry === undefined) {
        pane.atShell = true;
        pane.observation = null;
        notifyWatchers(pane, null, true);
        return null;
      }
      const next = applyObservation(pane, nextEntry);
      notifyWatchers(pane, next, false);
      return { ...next };
    }

    if (pane.atShell) return null;

    if (pane.observation) {
      return { ...pane.observation, now: now().toISOString() };
    }

    return {
      state: "unknown",
      changedAt: null,
      activeAt: null,
      now: now().toISOString(),
    };
  }

  /**
   * @param {Pane} spec
   * @param {Record<string, string>} [openEnv]
   * @returns {{ output: string, atShell: boolean }}
   */
  function initialPaneState(spec, openEnv) {
    if (spec.run === undefined && spec.argv === undefined) {
      return { output: "", atShell: true };
    }
    if (spec.run?.endsWith(` -e '${PANE_MARKER_PROGRAM}'`) ||
        (spec.argv?.[1] === "-e" && spec.argv[2] === PANE_MARKER_PROGRAM)) {
      const env = { ...baseEnv, ...openEnv, ...spec.env };
      const text = env.LANE_CONF_PREFIX + env.LANE_CONF_SUFFIX;
      if (env.LANE_CONF_PATH) paneMarkers.set(env.LANE_CONF_PATH, text);
      return { output: `${text}\n`, atShell: false };
    }
    if (typeof spec.run === "string") {
      return { output: `${spec.run}\n`, atShell: false };
    }
    if (Array.isArray(spec.argv)) {
      return { output: `${spec.argv.join(" ")}\n`, atShell: false };
    }
    return { output: "", atShell: false };
  }

  const driver = {
    id,
    calls,
    setStatus,
    enqueueStatus,
    exitProgram,
    setUnreachable(host, flag) {
      if (flag) unreachableHosts.add(host);
      else unreachableHosts.delete(host);
    },
    setCurrent(rule) {
      currentRule = rule;
    },
    setAdopt(rule) {
      adoptRule = rule;
    },
    setFind(rule) {
      findRule = rule;
    },
    setEpoch(valOrFn) {
      epochRule = valOrFn;
    },
    setReportsState(rule) {
      reportsStateRule = rule;
    },
    readFocus(host) {
      const session = sessions.get(focusedSessions.get(host));
      return session && !session.closed ? session.id : null;
    },
    readPaneMarker(path) {
      return paneMarkers.get(path) ?? null;
    },
    readParentSession(sessionRef) {
      const pane = panes.get(sessionRef);
      if (!pane) return null;
      const sess = sessions.get(pane.sessionId);
      return sess && !sess.closed ? sess.parentSession : null;
    },
    hasParentSession(host, name) {
      return parentSessions.get(host)?.has(name) ?? false;
    },
    setDefaultSession(name) {
      defaultSession = name ?? null;
    },
    paneInfo(sessionRef) {
      const pane = panes.get(sessionRef);
      if (!pane) return null;
      return {
        windowIndex: pane.windowIndex,
        paneIndex: pane.paneIndex,
        isSplit: pane.isSplit,
        spec: pane.spec,
        host: pane.host,
      };
    },

    async available(host) {
      if (unreachableHosts.has(host)) return false;
      if (typeof availableRule === "function") return Boolean(availableRule(host));
      if (typeof availableRule === "boolean") return availableRule;
      return true;
    },

    async exec(host, argv, opts = {}) {
      assertReachable(host);
      return runLocalExec(argv, opts, baseEnv);
    },

    async put(host, localPath, hostPath) {
      assertReachable(host);
      return runLocalPut(localPath, hostPath);
    },

    async find(host, name) {
      assertReachable(host);
      if (typeof findRule === "function") {
        const override = findRule(host, name);
        if (override !== undefined) return override;
      } else if (findRule instanceof Map) {
        const scoped = `${host ?? "local"}:${name}`;
        if (findRule.has(scoped)) return findRule.get(scoped) ?? null;
        if (findRule.has(name)) return findRule.get(name) ?? null;
      } else if (findRule && typeof findRule === "object") {
        const scoped = `${host ?? "local"}:${name}`;
        if (Object.hasOwn(findRule, scoped)) return findRule[scoped] ?? null;
        if (Object.hasOwn(findRule, name)) return findRule[name] ?? null;
      }

      for (const sess of sessions.values()) {
        if (!sess.closed && sess.host === host && sess.name === name) {
          return sess.primaryRef;
        }
      }
      return null;
    },

    async epoch(host) {
      assertReachable(host);
      if (typeof epochRule === "function") return epochRule(host);
      return epochRule;
    },

    async open(host, opts) {
      assertReachable(host);
      if (!Array.isArray(opts.windows) || opts.windows.length === 0) {
        throw new LaneError("error", "open requires at least one window");
      }
      if (opts.parentSession !== undefined && opts.parentSession !== null && typeof opts.parentSession !== "string") {
        throw new LaneError("error", "open parentSession must be a string or null");
      }
      const requestedParent =
        typeof opts.parentSession === "string" && opts.parentSession.length > 0 ? opts.parentSession : null;
      if (opts.mode === "session" && requestedParent !== null) {
        throw new LaneError("error", "open cannot set parentSession in session mode");
      }
      const resolvedParent =
        opts.mode === "window" ? (requestedParent ?? defaultSession ?? callerSession ?? null) : null;

      const sessionId = `test-session-${++sessionSeq}`;
      /** @type {Set<string>} */
      const paneRefs = new Set();
      /** @type {PaneRecord | null} */
      let firstPane = null;
      /** @type {PaneRecord | null} */
      let agentPane = null;

      for (let wIdx = 0; wIdx < opts.windows.length; wIdx++) {
        const win = opts.windows[wIdx];
        if (!Array.isArray(win.panes) || win.panes.length === 0) {
          throw new LaneError("error", "each window requires at least one pane");
        }
        for (let pIdx = 0; pIdx < win.panes.length; pIdx++) {
          const spec = win.panes[pIdx];
          const ref = `test-pane-${++paneSeq}`;
          const init = initialPaneState(spec, opts.env);
          /** @type {PaneRecord} */
          const pane = {
            ref,
            sessionId,
            host,
            isSplit: false,
            windowIndex: wIdx,
            paneIndex: pIdx,
            spec,
            output: init.output,
            atShell: init.atShell,
            closed: false,
            observation: null,
            watchers: new Set(),
          };
          panes.set(ref, pane);
          paneRefs.add(ref);
          if (!firstPane) firstPane = pane;
          if (!agentPane && spec.agent === true) agentPane = pane;
        }
      }

      const chosen = agentPane ?? firstPane;
      if (!chosen) {
        throw new LaneError("error", "open created no panes");
      }

      sessions.set(sessionId, {
        id: sessionId,
        host,
        name: opts.name,
        opts,
        parentSession: resolvedParent,
        primaryRef: chosen.ref,
        paneRefs,
        closed: false,
      });

      if (opts.mode === "session") {
        const byName = getHostParentSessions(host, true);
        const existing = byName.get(opts.name);
        if (existing) {
          existing.ownerSessionId = sessionId;
        } else {
          byName.set(opts.name, {
            id: sessionId,
            ownerSessionId: sessionId,
            children: new Set(),
          });
        }
      } else if (resolvedParent !== null) {
        const byName = getHostParentSessions(host, true);
        let entry = byName.get(resolvedParent);
        if (!entry) {
          entry = {
            id: `test-parent-${++parentSessionSeq}`,
            ownerSessionId: null,
            children: new Set(),
          };
          byName.set(resolvedParent, entry);
        }
        entry.children.add(sessionId);
      }

      if (opts.focus) focusedSessions.set(host, sessionId);
      calls.open.push({ host, opts, session: chosen.ref });
      return chosen.ref;
    },

    async send(sessionRef, text, opts) {
      const pane = panes.get(sessionRef);
      if (pane) assertReachable(pane.host);
      calls.send.push({ session: sessionRef, text, opts });
      if (!pane || pane.closed) return;
      pane.output += opts?.submit ? `${text}\n` : text;
      if (pane.observation) {
        pane.observation = {
          ...pane.observation,
          activeAt: now().toISOString(),
        };
      }
    },

    async keys(sessionRef, keyList) {
      const pane = panes.get(sessionRef);
      if (pane) assertReachable(pane.host);
      const copied = [...keyList];
      calls.keys.push({ session: sessionRef, keys: copied });
      if (typeof options.onKeys === "function") {
        options.onKeys(sessionRef, copied);
      }
      if (pane && !pane.closed && !pane.atShell && copied.includes("C-c") && options.ignoreSigint !== true) {
        exitProgram(sessionRef);
      }
    },

    async capture(sessionRef, opts = {}) {
      const pane = panes.get(sessionRef);
      if (pane) assertReachable(pane.host);
      if (!pane || pane.closed) return "";
      if (typeof opts?.lines === "number" && opts.lines >= 0) {
        if (opts.lines === 0) return "";
        const lines = pane.output.split("\n");
        if (lines.length > 0 && lines[lines.length - 1] === "") {
          lines.pop();
        }
        return lines.slice(-opts.lines).join("\n");
      }
      return pane.output;
    },

    async status(sessionRef) {
      calls.status.push({ session: sessionRef });
      const pane = panes.get(sessionRef);
      if (!pane) return null;
      assertReachable(pane.host);
      return advancePaneStatus(pane);
    },

    async watch(sessionRef, onChange, signal) {
      if (signal?.aborted) return;
      const pane = panes.get(sessionRef);
      if (!pane) {
        onChange(null);
        return;
      }
      assertReachable(pane.host);
      if (pane.closed || pane.atShell) {
        onChange(null);
        return;
      }

      await new Promise((resolve) => {
        let finished = false;
        const done = () => {
          if (finished) return;
          finished = true;
          pane.watchers.delete(entry);
          signal?.removeEventListener("abort", onAbort);
          resolve(undefined);
        };
        const onAbort = () => done();
        const entry = { onChange, done };
        pane.watchers.add(entry);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },

    async alive(sessionRef) {
      const pane = panes.get(sessionRef);
      if (!pane) return false;
      assertReachable(pane.host);
      return !pane.closed;
    },

    reportsState(kind) {
      if (typeof reportsStateRule === "function") return Boolean(reportsStateRule(kind));
      if (reportsStateRule instanceof Set) return reportsStateRule.has(kind);
      if (typeof reportsStateRule === "boolean") return reportsStateRule;
      return typeof kind === "string" && kind.length > 0;
    },

    async rename(sessionRef, newName) {
      const pane = panes.get(sessionRef);
      if (!pane || pane.closed) {
        throw new LaneError("notFound", `session "${sessionRef}" not found`);
      }
      assertReachable(pane.host);
      const sess = sessions.get(pane.sessionId);
      if (sess) sess.name = newName;
      calls.rename.push({ session: sessionRef, name: newName });
    },

    async focus(sessionRef) {
      const pane = panes.get(sessionRef);
      if (pane) {
        assertReachable(pane.host);
        if (!pane.closed) focusedSessions.set(pane.host, pane.sessionId);
      }
      calls.focus.push({ session: sessionRef });
    },

    async close(sessionRef) {
      calls.close.push({ session: sessionRef });
      const pane = panes.get(sessionRef);
      if (!pane) return;
      const sess = sessions.get(pane.sessionId);

      if (pane.isSplit) {
        if (pane.closed) return;
        assertReachable(pane.host);
        pane.closed = true;
        pane.observation = null;
        sess?.paneRefs.delete(pane.ref);
        notifyWatchers(pane, null, true);
        return;
      }

      if (pane.closed && (!sess || sess.closed)) return;
      assertReachable(pane.host);

      if (sess) {
        closeSessionRecord(sess);
      } else {
        pane.closed = true;
        pane.observation = null;
        notifyWatchers(pane, null, true);
      }
    },

    async isCurrent(sessionRef) {
      if (typeof currentRule === "function") return Boolean(currentRule(sessionRef));
      if (currentRule instanceof Set) return currentRule.has(sessionRef);
      if (typeof currentRule === "string") return currentRule === sessionRef;
      return Boolean(currentRule);
    },

    async split(sessionRef, paneSpec) {
      const parentPane = panes.get(sessionRef);
      if (!parentPane || parentPane.closed) {
        throw new LaneError("notFound", `session "${sessionRef}" not found`);
      }
      assertReachable(parentPane.host);

      const ref = `test-pane-${++paneSeq}`;
      const init = initialPaneState(paneSpec, sessions.get(parentPane.sessionId)?.opts.env);
      /** @type {PaneRecord} */
      const childPane = {
        ref,
        sessionId: parentPane.sessionId,
        host: parentPane.host,
        isSplit: true,
        windowIndex: parentPane.windowIndex,
        paneIndex: parentPane.paneIndex + 1,
        spec: paneSpec,
        output: init.output,
        atShell: init.atShell,
        closed: false,
        observation: null,
        watchers: new Set(),
      };
      panes.set(ref, childPane);
      const sess = sessions.get(parentPane.sessionId);
      sess?.paneRefs.add(ref);
      calls.split.push({ session: sessionRef, pane: paneSpec, ref });
      return ref;
    },

    async adopt(host, nativeId) {
      assertReachable(host);
      if (typeof adoptRule === "function") {
        return adoptRule(host, nativeId) ?? null;
      }
      if (adoptRule instanceof Map) {
        const scoped = `${host ?? "local"}:${nativeId}`;
        return adoptRule.get(scoped) ?? adoptRule.get(nativeId) ?? null;
      }
      if (adoptRule && typeof adoptRule === "object") {
        const scoped = `${host ?? "local"}:${nativeId}`;
        if (Object.hasOwn(adoptRule, scoped)) return adoptRule[scoped] ?? null;
        if (Object.hasOwn(adoptRule, nativeId)) return adoptRule[nativeId] ?? null;
      }
      return null;
    },
  };

  if (options.statusMany !== false) {
    driver.statusMany = async function statusMany(sessions) {
      if (sessions.length === 0) return new Map();
      const unique = [...new Set(sessions)];
      calls.statusMany.push({ sessions: [...sessions] });
      const targets = unique.map((sessionRef) => {
        const pane = panes.get(sessionRef) ?? null;
        if (pane) assertReachable(pane.host);
        return { sessionRef, pane };
      });
      /** @type {Map<string, AgentObservation | null>} */
      const out = new Map();
      for (const { sessionRef, pane } of targets) {
        out.set(sessionRef, pane ? advancePaneStatus(pane) : null);
      }
      return out;
    };
  }

  return driver;
}
