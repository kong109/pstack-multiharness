import { isAbsolute, join } from "node:path";

export const VALID_MUXES = Object.freeze(["rex", "tuios", "herdr", "tmux"]);
export const MUX_TOP_COMMANDS = new Set(["add", "open", "worktrees"]);
export const MUX_REMOTE_SUBCOMMANDS = new Set(["doctor", "gc", "pull"]);

export const MUX_ENV_ALLOWLIST = Object.freeze({
  rex: Object.freeze(["REX_SERVER", "REX_SESSION", "REX_BLOCK"]),
  herdr: Object.freeze([
    "HERDR_SOCKET_PATH",
    "HERDR_CONFIG_PATH",
    "HERDR_SESSION",
    "HERDR_ENV",
    "HERDR_WORKSPACE_ID",
    "HERDR_TAB_ID",
    "HERDR_PANE_ID",
  ]),
  tuios: Object.freeze([
    "TUIOS_SERVER",
    "TUIOS_SOCKET",
    "XDG_RUNTIME_DIR",
    "TUIOS_ENV",
    "TUIOS_SESSION",
    "TUIOS_PANE_ID",
    "TUIOS_WINDOW_ID",
  ]),
  tmux: Object.freeze(["TMUX", "TMUX_PANE"]),
});

const STUB_STATE_TOKENS = new Set([
  "working",
  "waiting",
  "blocked",
  "done",
  "error",
  "idle",
  "clear",
]);

const TMUX_REF_RE = /^tmux:(session|window|pane):([$@%]\d+):(%\d+):(\d+-\d+)$/;

function nonEmpty(val) {
  return typeof val === "string" && val.length > 0;
}

export function injectMuxFlag(argv, mux) {
  if (!Array.isArray(argv)) return argv;
  if (argv.length === 0 || !nonEmpty(mux)) return [...argv];

  const sepIdx = argv.indexOf("--");
  const limit = sepIdx === -1 ? argv.length : sepIdx;

  for (let i = 0; i < limit; i += 1) {
    if (argv[i] === "--mux" || argv[i].startsWith("--mux=")) {
      return [...argv];
    }
  }

  const cmd = argv[0];
  if (MUX_TOP_COMMANDS.has(cmd)) {
    return [cmd, "--mux", mux, ...argv.slice(1)];
  }

  if (cmd === "remote" && limit >= 2 && MUX_REMOTE_SUBCOMMANDS.has(argv[1])) {
    return [cmd, argv[1], "--mux", mux, ...argv.slice(2)];
  }

  return [...argv];
}

function extractToolInvocations(parityCase) {
  const setupToolArgvs = [];
  for (const step of parityCase?.setup ?? []) {
    if (Array.isArray(step) && step[0] === "{tool}" && step.length > 1) {
      setupToolArgvs.push(step.slice(1));
    }
  }
  const mainArgv = Array.isArray(parityCase?.argv) ? parityCase.argv : [];
  return { setupToolArgvs, mainArgv };
}

function isNonHeadlessAgentCreate(argv) {
  if (!Array.isArray(argv) || argv.length === 0) return false;
  if (argv[0] !== "add" && argv[0] !== "open") return false;
  const sepIdx = argv.indexOf("--");
  const limit = sepIdx === -1 ? argv.length : sepIdx;
  for (let i = 1; i < limit; i += 1) {
    const tok = argv[i];
    if (
      tok === "--headless" ||
      tok === "-C" ||
      tok === "--no-commands" ||
      tok === "--no-pane-cmds" ||
      tok === "--dry-run"
    ) {
      return false;
    }
  }
  return true;
}

function isWaitStateDependent(argv, setupCreatesLane) {
  if (setupCreatesLane) return true;
  const sepIdx = argv.indexOf("--");
  const limit = sepIdx === -1 ? argv.length : sepIdx;
  const valueFlags = new Set(["--status", "--timeout"]);

  for (let i = 1; i < limit; i += 1) {
    const tok = argv[i];
    if (typeof tok !== "string") continue;
    if (tok.includes("{prefix}")) return true;
    if (valueFlags.has(tok)) {
      i += 1;
      continue;
    }
    if (tok.startsWith("--status=") || tok.startsWith("--timeout=")) {
      continue;
    }
    if (tok === "--any") return true;
    if (!tok.startsWith("-")) return true;
  }
  return false;
}

function isSendStateDependent(argv) {
  const sepIdx = argv.indexOf("--");
  const limit = sepIdx === -1 ? argv.length : sepIdx;
  const valueFlags = new Set(["--file", "-f", "--until", "--timeout"]);
  const positionals = [];

  for (let i = 1; i < limit; i += 1) {
    const tok = argv[i];
    if (typeof tok !== "string") continue;
    if (tok === "--wait" || tok === "-w") return true;
    if (valueFlags.has(tok)) {
      i += 1;
      continue;
    }
    if (
      tok.startsWith("--file=") ||
      tok.startsWith("-f=") ||
      tok.startsWith("--until=") ||
      tok.startsWith("--timeout=")
    ) {
      continue;
    }
    if (tok.startsWith("-")) continue;
    positionals.push(tok);
  }

  const messageParts = positionals.length >= 2 ? positionals.slice(1) : [];
  const text = messageParts.join(" ").trim().toLowerCase();
  if (!text) return false;
  if (STUB_STATE_TOKENS.has(text)) return true;
  if (text === "state" || text.startsWith("state ")) return true;
  return false;
}

export function caseNeedsAgentState(parityCase) {
  const { setupToolArgvs, mainArgv } = extractToolInvocations(parityCase);
  const setupCreatesLane = setupToolArgvs.some(
    (inv) => inv[0] === "add" || inv[0] === "open",
  );

  for (const inv of [...setupToolArgvs, mainArgv]) {
    if (!Array.isArray(inv) || inv.length === 0) continue;
    if (inv[0] === "wait" && isWaitStateDependent(inv, setupCreatesLane)) {
      return true;
    }
    if (inv[0] === "send" && isSendStateDependent(inv)) {
      return true;
    }
  }

  if (parityCase?.command === "status" && setupToolArgvs.some(isNonHeadlessAgentCreate)) {
    return true;
  }

  return false;
}

export function resolveCaseAgentKind(parityCase, agents = {}) {
  const { setupToolArgvs, mainArgv } = extractToolInvocations(parityCase);
  let agentName = null;

  for (const inv of [...setupToolArgvs, mainArgv]) {
    const sepIdx = inv.indexOf("--");
    const limit = sepIdx === -1 ? inv.length : sepIdx;
    for (let i = 1; i < limit; i += 1) {
      const tok = inv[i];
      if ((tok === "--agent" || tok === "-a") && i + 1 < limit) {
        agentName = inv[i + 1];
        i += 1;
      } else if (tok.startsWith("--agent=")) {
        agentName = tok.slice("--agent=".length);
      } else if (tok.startsWith("-a=")) {
        agentName = tok.slice("-a=".length);
      }
    }
  }

  const resolvedName = nonEmpty(agentName) ? agentName : "claude";
  if (agents && typeof agents === "object" && Object.hasOwn(agents, resolvedName)) {
    const entry = agents[resolvedName];
    if (typeof entry === "string" && entry.length > 0) return entry;
    if (entry && typeof entry.type === "string" && entry.type.length > 0) return entry.type;
  }
  return resolvedName;
}

export function resolveMuxServerEnv(mux, sourceEnv = {}, execCommand = null) {
  if (mux === "rex") return {};

  if (mux === "herdr") {
    const out = {};
    if (nonEmpty(sourceEnv.HERDR_SOCKET_PATH)) {
      out.HERDR_SOCKET_PATH = sourceEnv.HERDR_SOCKET_PATH;
    } else {
      let discovered = null;
      if (typeof execCommand === "function") {
        try {
          const res = execCommand("herdr", ["status", "--json"], {
            env: sourceEnv,
            timeoutMs: 5_000,
          });
          if (res && res.code === 0 && nonEmpty(res.stdout)) {
            const parsed = JSON.parse(res.stdout);
            if (nonEmpty(parsed?.server?.socket)) {
              discovered = parsed.server.socket;
            }
          }
        } catch {
          discovered = null;
        }
      }
      if (discovered) {
        out.HERDR_SOCKET_PATH = discovered;
      } else if (nonEmpty(sourceEnv.XDG_CONFIG_HOME) && isAbsolute(sourceEnv.XDG_CONFIG_HOME)) {
        out.HERDR_SOCKET_PATH = join(sourceEnv.XDG_CONFIG_HOME, "herdr", "herdr.sock");
      } else if (nonEmpty(sourceEnv.HOME)) {
        out.HERDR_SOCKET_PATH = join(sourceEnv.HOME, ".config", "herdr", "herdr.sock");
      }
    }
    if (nonEmpty(sourceEnv.HERDR_SESSION)) out.HERDR_SESSION = sourceEnv.HERDR_SESSION;
    if (nonEmpty(sourceEnv.HERDR_CONFIG_PATH)) out.HERDR_CONFIG_PATH = sourceEnv.HERDR_CONFIG_PATH;
    return out;
  }

  if (mux === "tuios") {
    const out = {};
    if (nonEmpty(sourceEnv.TUIOS_SERVER)) out.TUIOS_SERVER = sourceEnv.TUIOS_SERVER;
    if (nonEmpty(sourceEnv.XDG_RUNTIME_DIR)) out.XDG_RUNTIME_DIR = sourceEnv.XDG_RUNTIME_DIR;
    if (nonEmpty(sourceEnv.TUIOS_SOCKET)) {
      out.TUIOS_SOCKET = sourceEnv.TUIOS_SOCKET;
    } else if (typeof execCommand === "function") {
      try {
        const res = execCommand("tuios", ["whoami", "--json"], {
          env: sourceEnv,
          timeoutMs: 5_000,
        });
        if (res && res.code === 0 && nonEmpty(res.stdout)) {
          const parsed = JSON.parse(res.stdout);
          if (nonEmpty(parsed?.daemon?.socket)) {
            out.TUIOS_SOCKET = parsed.daemon.socket;
          }
        }
      } catch {
        // Leave TUIOS_SOCKET unset so tuios resolves from TUIOS_SERVER / XDG_RUNTIME_DIR.
      }
    }
    return out;
  }

  if (mux === "tmux") {
    const out = {};
    if (nonEmpty(sourceEnv.TMUX)) out.TMUX = sourceEnv.TMUX;
    return out;
  }

  return {};
}

export function decodeHerdrSessionRef(ref) {
  if (typeof ref !== "string" || !ref.startsWith("herdr:1:")) return null;
  const encoded = ref.slice("herdr:1:".length);
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    return {
      workspaceId: nonEmpty(parsed.workspaceId) ? parsed.workspaceId : null,
      tabId: nonEmpty(parsed.tabId) ? parsed.tabId : null,
      paneId: nonEmpty(parsed.paneId) ? parsed.paneId : null,
    };
  } catch {
    return null;
  }
}

export function parseTmuxSessionRef(ref) {
  if (typeof ref !== "string") return null;
  const match = TMUX_REF_RE.exec(ref);
  if (!match) return null;
  return {
    scope: match[1],
    targetId: match[2],
    paneId: match[3],
    epoch: match[4],
  };
}

export function createDriverSessionAdapter({
  mux,
  driver,
  runPrefix,
  muxServerEnv = {},
  sourceEnv = {},
}) {
  const createdRefs = new Set();
  let activeRef = null;

  const buildCallerEnv = (ref) => {
    const env = {};
    const allowlist = new Set(MUX_ENV_ALLOWLIST[mux] ?? []);
    for (const [k, v] of Object.entries(muxServerEnv ?? {})) {
      if (allowlist.has(k) && nonEmpty(v)) {
        env[k] = v;
      }
    }

    if (mux === "herdr") {
      env.HERDR_ENV = "1";
      const decoded = decodeHerdrSessionRef(ref);
      if (decoded) {
        if (decoded.workspaceId && decoded.workspaceId !== sourceEnv.HERDR_WORKSPACE_ID) {
          env.HERDR_WORKSPACE_ID = decoded.workspaceId;
        }
        if (decoded.tabId && decoded.tabId !== sourceEnv.HERDR_TAB_ID) {
          env.HERDR_TAB_ID = decoded.tabId;
        }
        if (decoded.paneId && decoded.paneId !== sourceEnv.HERDR_PANE_ID) {
          env.HERDR_PANE_ID = decoded.paneId;
        }
      } else if (nonEmpty(ref) && ref !== sourceEnv.HERDR_PANE_ID) {
        env.HERDR_PANE_ID = ref;
      }
    } else if (mux === "tuios") {
      env.TUIOS_ENV = "1";
      if (nonEmpty(ref) && ref !== sourceEnv.TUIOS_PANE_ID) {
        env.TUIOS_PANE_ID = ref;
      }
    } else if (mux === "tmux") {
      const parsed = parseTmuxSessionRef(ref);
      if (parsed?.paneId && parsed.paneId !== sourceEnv.TMUX_PANE) {
        env.TMUX_PANE = parsed.paneId;
      }
    }

    return env;
  };

  return {
    mux,
    runPrefix,

    async createSession(label, cwd) {
      const ref = await driver.open(null, {
        name: label,
        cwd,
        windows: [{ panes: [{}] }],
        mode: "session",
        focus: false,
      });
      createdRefs.add(ref);
      activeRef = ref;
      const env = buildCallerEnv(ref);
      return { ref, sessionId: ref, label, cwd, env };
    },

    isActive() {
      return activeRef !== null && createdRefs.has(activeRef);
    },

    trackRef(ref) {
      if (nonEmpty(ref)) createdRefs.add(ref);
    },

    async collectSessions(callerSession, prefix, candidateNames = []) {
      const descriptors = [];
      const seenRefs = new Set();
      if (callerSession?.ref) seenRefs.add(callerSession.ref);
      if (typeof callerSession === "string") seenRefs.add(callerSession);

      if (typeof driver.find === "function") {
        const names = new Set();
        for (const name of candidateNames) {
          if (typeof name === "string" && name.includes(prefix)) {
            names.add(name);
          }
        }
        for (const label of names) {
          let ref = null;
          try {
            ref = await driver.find(null, label);
          } catch {
            ref = null;
          }
          if (!ref || seenRefs.has(ref)) continue;
          let isAlive = true;
          if (typeof driver.alive === "function") {
            try {
              isAlive = await driver.alive(ref);
            } catch {
              isAlive = false;
            }
          }
          if (!isAlive) continue;
          seenRefs.add(ref);
          createdRefs.add(ref);
          descriptors.push({
            kind: "session",
            label,
            windowCount: 1,
            blockCount: 1,
          });
        }
      }

      descriptors.sort(
        (a, b) => a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label),
      );
      return descriptors;
    },

    async resetSessions() {
      const refs = [...createdRefs];
      createdRefs.clear();
      activeRef = null;
      const errors = [];
      for (const ref of refs) {
        try {
          await driver.close(ref);
        } catch (err) {
          const msg = err?.message ?? String(err);
          if (!/not found|already closed|no such/i.test(msg)) {
            errors.push(err);
          }
        }
      }
      if (errors.length > 0) {
        throw new Error(
          `driver "${mux}" session reset failed: ${errors.map((e) => e?.message ?? String(e)).join("; ")}`,
        );
      }
    },
  };
}
