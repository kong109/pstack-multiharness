import { isAbsolute, join } from "node:path";
import { COMMAND_SCHEMAS } from "./policy.mjs";

export const VALID_MUXES = Object.freeze(["rex", "tuios", "herdr", "tmux"]);
export const MUX_DISPLAY_NAMES = Object.freeze({
  rex: "Rex",
  tuios: "tuios",
  herdr: "herdr",
  tmux: "tmux",
});
export const MUX_TOP_COMMANDS = new Set(["add", "open", "worktrees"]);

export function muxDisplayName(mux) {
  if (typeof mux !== "string" || !Object.hasOwn(MUX_DISPLAY_NAMES, mux)) return null;
  return MUX_DISPLAY_NAMES[mux];
}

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

export function pathBase(p) {
  return String(p ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
}

export function extractPrefixedSessionCandidates({
  expandedCase = null,
  worktrees = [],
  branches = [],
  runPrefix = "",
} = {}) {
  if (!nonEmpty(runPrefix)) return [];
  const candidates = new Set();

  const addName = (raw) => {
    if (typeof raw !== "string" || raw.length === 0 || !raw.includes(runPrefix)) return;
    const base = raw.startsWith("wr-") && raw.slice(3).includes(runPrefix) ? raw.slice(3) : raw;
    candidates.add(base);
    candidates.add(`wr-${base}`);
    if (!base.endsWith("-shell")) {
      candidates.add(`${base}-shell`);
      candidates.add(`wr-${base}-shell`);
    }
    if (raw !== base) {
      candidates.add(raw);
    }
  };

  const addToken = (tok) => {
    if (typeof tok !== "string" || !tok.includes(runPrefix)) return;
    if (tok.startsWith("-")) {
      const eqIdx = tok.indexOf("=");
      if (eqIdx !== -1) {
        const val = tok.slice(eqIdx + 1);
        if (val.includes(runPrefix)) addName(val);
      }
      return;
    }
    addName(tok);
  };

  addName(runPrefix);

  for (const tok of expandedCase?.argv ?? []) {
    addToken(tok);
  }
  for (const step of expandedCase?.setup ?? []) {
    if (!Array.isArray(step) || step.length === 0) continue;
    if (step[0] === "{tool}") {
      for (const tok of step.slice(1)) {
        addToken(tok);
      }
    } else if (step[0] === "branch") {
      for (const tok of step.slice(1)) {
        if (typeof tok === "string" && tok.includes(runPrefix)) {
          addName(tok);
        }
      }
    }
  }

  for (const wt of worktrees ?? []) {
    const wtPath = typeof wt === "string" ? wt : wt?.path;
    const base = pathBase(wtPath);
    if (base.includes(runPrefix)) addName(base);
    if (wt && typeof wt.branch === "string" && wt.branch.includes(runPrefix)) {
      addName(wt.branch);
    }
  }

  for (const br of branches ?? []) {
    const name = typeof br === "string" ? br : br?.name;
    if (typeof name === "string" && name.includes(runPrefix)) {
      addName(name);
    }
  }

  return [...candidates];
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

const MAX_NON_REX_CLOSE_PASSES = 16;

function normalizeTargetHandle(raw) {
  if (typeof raw !== "string") return "";
  let out = raw.trim();
  const atIdx = out.indexOf("@");
  if (atIdx > 0) out = out.slice(0, atIdx);
  const colonIdx = out.lastIndexOf(":");
  if (colonIdx !== -1 && colonIdx < out.length - 1) out = out.slice(colonIdx + 1);
  return out;
}

function buildFlagArityMaps(cmd) {
  const valueFlags = new Set(["--mux", "--host", "--config"]);
  const optValueFlags = new Set();
  const schema = COMMAND_SCHEMAS[cmd];
  for (const opt of schema?.options ?? []) {
    const target =
      opt.arity === "value"
        ? valueFlags
        : opt.arity === "opt-value"
          ? optValueFlags
          : null;
    if (!target) continue;
    if (opt.long) target.add(opt.long);
    if (opt.short) target.add(`-${opt.short}`);
  }
  return { valueFlags, optValueFlags };
}

function extractCommandPositionals(argv, { captureNamedFlags = [] } = {}) {
  if (!Array.isArray(argv) || argv.length === 0) {
    return { positionals: [], namedValues: [] };
  }
  const cmd = argv[0];
  const { valueFlags, optValueFlags } = buildFlagArityMaps(cmd);
  const captureSet = new Set(captureNamedFlags);
  const sepIdx = argv.indexOf("--");
  const limit = sepIdx === -1 ? argv.length : sepIdx;
  const positionals = [];
  const namedValues = [];

  for (let i = 1; i < limit; i += 1) {
    const tok = argv[i];
    if (typeof tok !== "string") continue;
    if (tok.startsWith("-")) {
      const eqIdx = tok.indexOf("=");
      if (eqIdx !== -1) {
        const flag = tok.slice(0, eqIdx);
        if (captureSet.has(flag)) namedValues.push(tok.slice(eqIdx + 1));
        continue;
      }
      if (valueFlags.has(tok)) {
        if (i + 1 < limit) {
          if (captureSet.has(tok)) namedValues.push(argv[i + 1]);
          i += 1;
        }
        continue;
      }
      if (optValueFlags.has(tok)) {
        if (i + 1 < limit && typeof argv[i + 1] === "string" && !argv[i + 1].startsWith("-")) {
          let nonFlagAhead = 0;
          for (let j = i + 1; j < limit; j += 1) {
            if (typeof argv[j] === "string" && !argv[j].startsWith("-")) nonFlagAhead += 1;
          }
          if (nonFlagAhead >= 2 || argv[i + 1] === "{host}" || argv[i + 1] === "local") {
            i += 1;
          }
        }
        continue;
      }
      continue;
    }
    positionals.push(tok);
  }
  return { positionals, namedValues };
}

function collectCreatedAgentHandles(setupToolArgvs) {
  const handles = new Set();
  let hasUnnamedAgent = false;
  for (const inv of setupToolArgvs) {
    if (!isNonHeadlessAgentCreate(inv)) continue;
    const { positionals, namedValues } = extractCommandPositionals(inv, {
      captureNamedFlags: ["--name", "--target-name"],
    });
    const candidates = [...positionals, ...namedValues]
      .map(normalizeTargetHandle)
      .filter(Boolean);
    if (candidates.length === 0) {
      hasUnnamedAgent = true;
    } else {
      for (const handle of candidates) {
        handles.add(handle);
      }
    }
  }
  return { handles, hasUnnamedAgent };
}

export function caseNeedsAgentState(parityCase) {
  const { setupToolArgvs, mainArgv } = extractToolInvocations(parityCase);
  const { handles: createdHandles, hasUnnamedAgent } = collectCreatedAgentHandles(setupToolArgvs);
  if (createdHandles.size === 0 && !hasUnnamedAgent) {
    return false;
  }

  const targetsLiveAgent = (targets) => {
    if (hasUnnamedAgent) return true;
    if (!Array.isArray(targets) || targets.length === 0) return true;
    return targets.some((t) => createdHandles.has(normalizeTargetHandle(t)));
  };

  for (const inv of [...setupToolArgvs, mainArgv]) {
    if (!Array.isArray(inv) || inv.length === 0) continue;
    if (inv[0] === "wait") {
      const { positionals } = extractCommandPositionals(inv);
      if (targetsLiveAgent(positionals)) {
        return true;
      }
    }
    if (inv[0] === "send" && isSendStateDependent(inv)) {
      const { positionals } = extractCommandPositionals(inv);
      const target = positionals.length > 0 ? [positionals[0]] : [];
      if (targetsLiveAgent(target)) {
        return true;
      }
    }
  }

  if (parityCase?.command === "status") {
    const { positionals } = extractCommandPositionals(mainArgv);
    if (targetsLiveAgent(positionals)) {
      return true;
    }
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

const REF_SCOPE_RANK = Object.freeze({
  session: 3,
  window: 2,
  pane: 1,
});

function parseEncodedJsonRef(ref, prefix) {
  if (typeof ref !== "string" || !ref.startsWith(prefix)) return null;
  const encoded = ref.slice(prefix.length);
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function decodeHerdrSessionRef(ref) {
  const parsed = parseEncodedJsonRef(ref, "herdr:1:");
  if (!parsed) return null;
  return {
    workspaceId: nonEmpty(parsed.workspaceId) ? parsed.workspaceId : null,
    tabId: nonEmpty(parsed.tabId) ? parsed.tabId : null,
    paneId: nonEmpty(parsed.paneId) ? parsed.paneId : null,
  };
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

function parseDriverRefIdentity(ref) {
  const tmux = parseTmuxSessionRef(ref);
  if (tmux) {
    return {
      driver: "tmux",
      scope: tmux.scope,
      sessionKey: tmux.scope === "session" ? `tmux:${tmux.epoch}:${tmux.targetId}` : null,
      windowKey: tmux.scope === "window" ? `tmux:${tmux.epoch}:${tmux.targetId}` : null,
      paneKey: `tmux:${tmux.epoch}:${tmux.paneId}`,
    };
  }

  const herdr = parseEncodedJsonRef(ref, "herdr:1:");
  if (herdr) {
    const scope =
      typeof herdr.kind === "string" && Object.hasOwn(REF_SCOPE_RANK, herdr.kind)
        ? herdr.kind
        : null;
    const sessionKey = nonEmpty(herdr.workspaceId) ? `herdr:ws:${herdr.workspaceId}` : null;
    const paneKey = nonEmpty(herdr.paneId)
      ? `herdr:pane:${herdr.paneId}`
      : nonEmpty(herdr.tabId)
        ? `herdr:tab:${herdr.tabId}`
        : null;
    return { driver: "herdr", scope, sessionKey, windowKey: null, paneKey };
  }

  const tuios = parseEncodedJsonRef(ref, "tuios:1:");
  if (tuios) {
    const scope =
      typeof tuios.kind === "string" && Object.hasOwn(REF_SCOPE_RANK, tuios.kind)
        ? tuios.kind
        : null;
    const hostPart = nonEmpty(tuios.host) ? tuios.host : "";
    const sessionKey = nonEmpty(tuios.session) ? `tuios:sess:${hostPart}:${tuios.session}` : null;
    const paneKey = nonEmpty(tuios.windowId)
      ? `tuios:win:${hostPart}:${tuios.session ?? ""}:${tuios.windowId}`
      : null;
    return { driver: "tuios", scope, sessionKey, windowKey: null, paneKey };
  }

  return null;
}

function refScopeRank(identity) {
  return identity?.scope ? (REF_SCOPE_RANK[identity.scope] ?? 0) : 0;
}

function addMapSetEntry(map, key, value) {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(value);
}

async function queryTmuxTopology(driver, muxServerEnv, sourceEnv) {
  if (typeof driver?.exec !== "function") return null;
  const tmuxSocketEnv = nonEmpty(muxServerEnv?.TMUX)
    ? muxServerEnv.TMUX
    : nonEmpty(sourceEnv?.TMUX)
      ? sourceEnv.TMUX
      : null;
  if (!tmuxSocketEnv) return null;
  let res = null;
  try {
    res = await driver.exec(
      null,
      ["tmux", "list-panes", "-a", "-F", "#{pid}-#{start_time}\t#{session_id}\t#{window_id}\t#{pane_id}"],
      { env: { TMUX: tmuxSocketEnv } },
    );
  } catch {
    return null;
  }
  if (!res || res.code !== 0 || typeof res.stdout !== "string") return null;

  const sessionKeysByPane = new Map();
  const sessionKeysByWindow = new Map();
  const windowsBySession = new Map();
  const panesBySession = new Map();
  const panesByWindow = new Map();

  for (const rawLine of res.stdout.replace(/\r\n/g, "\n").split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const [epoch = "", sessionId = "", windowId = "", paneId = ""] = line.split("\t");
    if (
      !/^\d+-\d+$/.test(epoch) ||
      !/^\$\d+$/.test(sessionId) ||
      !/^@\d+$/.test(windowId) ||
      !/^%\d+$/.test(paneId)
    ) {
      continue;
    }
    const sessionKey = `tmux:${epoch}:${sessionId}`;
    const windowKey = `tmux:${epoch}:${windowId}`;
    const paneKey = `tmux:${epoch}:${paneId}`;
    addMapSetEntry(sessionKeysByPane, paneKey, sessionKey);
    addMapSetEntry(sessionKeysByWindow, windowKey, sessionKey);
    addMapSetEntry(windowsBySession, sessionKey, windowId);
    addMapSetEntry(panesBySession, sessionKey, paneId);
    addMapSetEntry(panesByWindow, windowKey, paneId);
  }

  if (windowsBySession.size === 0) return null;
  return {
    sessionKeysByPane,
    sessionKeysByWindow,
    windowsBySession,
    panesBySession,
    panesByWindow,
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
      const callerRef =
        typeof callerSession === "string"
          ? callerSession
          : nonEmpty(callerSession?.ref)
            ? callerSession.ref
            : null;
      if (callerRef) seenRefs.add(callerRef);
      const callerIdentity = callerRef ? parseDriverRefIdentity(callerRef) : null;
      const callerLabel = nonEmpty(callerSession?.label) ? callerSession.label : null;

      if (typeof driver.find === "function") {
        const names = new Set();
        for (const name of candidateNames) {
          if (typeof name === "string" && name.includes(prefix)) {
            names.add(name);
          }
        }

        const resolved = [];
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
          const identity = parseDriverRefIdentity(ref);
          const hasBothSessionKeys = Boolean(callerIdentity?.sessionKey && identity?.sessionKey);
          const isCallerSession =
            identity?.scope === "session" &&
            (hasBothSessionKeys
              ? identity.sessionKey === callerIdentity.sessionKey
              : callerRef !== null &&
                (label === prefix || (callerLabel !== null && label === callerLabel)));
          if (isCallerSession) continue;
          if (
            identity?.scope !== "session" &&
            callerIdentity?.paneKey &&
            identity?.paneKey === callerIdentity.paneKey
          ) {
            continue;
          }
          createdRefs.add(ref);
          resolved.push({ label, ref, identity });
        }

        const tmuxTopology =
          mux === "tmux" && resolved.some((entry) => entry.identity?.driver === "tmux")
            ? await queryTmuxTopology(driver, muxServerEnv, sourceEnv)
            : null;

        const ownedSessionKeys = new Set();
        const ownedSessionPaneKeys = new Set();
        for (const entry of resolved) {
          if (entry.identity?.scope === "session") {
            if (entry.identity.sessionKey) ownedSessionKeys.add(entry.identity.sessionKey);
            if (entry.identity.paneKey) ownedSessionPaneKeys.add(entry.identity.paneKey);
          }
        }

        const isOwnedByCollectedSession = (entry) => {
          const identity = entry.identity;
          if (!identity) return false;
          if (identity.sessionKey && ownedSessionKeys.has(identity.sessionKey)) return true;
          if (tmuxTopology) {
            const winOwners = identity.windowKey
              ? tmuxTopology.sessionKeysByWindow.get(identity.windowKey)
              : null;
            if (winOwners) {
              for (const owner of winOwners) {
                if (ownedSessionKeys.has(owner)) return true;
              }
            }
            const paneOwners = identity.paneKey
              ? tmuxTopology.sessionKeysByPane.get(identity.paneKey)
              : null;
            if (paneOwners) {
              for (const owner of paneOwners) {
                if (ownedSessionKeys.has(owner)) return true;
              }
            }
          }
          return Boolean(identity.paneKey && ownedSessionPaneKeys.has(identity.paneKey));
        };

        const deduped = [];
        const seenSessionKeys = new Set();
        const nonSessionByPaneKey = new Map();
        for (const entry of resolved) {
          if (entry.identity?.scope === "session") {
            if (entry.identity.sessionKey) {
              if (seenSessionKeys.has(entry.identity.sessionKey)) continue;
              seenSessionKeys.add(entry.identity.sessionKey);
            }
            deduped.push(entry);
            continue;
          }
          if (isOwnedByCollectedSession(entry)) continue;
          const paneKey = entry.identity?.paneKey ?? null;
          if (!paneKey) {
            deduped.push(entry);
            continue;
          }
          const existingIdx = nonSessionByPaneKey.get(paneKey);
          if (existingIdx === undefined) {
            nonSessionByPaneKey.set(paneKey, deduped.length);
            deduped.push(entry);
          } else if (refScopeRank(entry.identity) > refScopeRank(deduped[existingIdx].identity)) {
            deduped[existingIdx] = entry;
          }
        }

        for (const { label, ref, identity } of deduped) {
          let kind = "session";
          let windowCount = 1;
          let blockCount = 1;
          if (tmuxTopology) {
            if (
              identity?.scope === "session" &&
              identity.sessionKey &&
              tmuxTopology.windowsBySession.has(identity.sessionKey)
            ) {
              windowCount = tmuxTopology.windowsBySession.get(identity.sessionKey).size;
              blockCount = tmuxTopology.panesBySession.get(identity.sessionKey).size;
            } else if (
              identity?.scope === "window" &&
              identity.windowKey &&
              tmuxTopology.panesByWindow.has(identity.windowKey)
            ) {
              windowCount = 1;
              blockCount = tmuxTopology.panesByWindow.get(identity.windowKey).size;
            }
          }
          if (typeof driver.sessionStats === "function") {
            try {
              const stats = await driver.sessionStats(ref);
              if (stats && typeof stats === "object") {
                if (typeof stats.kind === "string" && stats.kind.length > 0) kind = stats.kind;
                if (typeof stats.windowCount === "number") windowCount = stats.windowCount;
                if (typeof stats.blockCount === "number") blockCount = stats.blockCount;
              }
            } catch {
            }
          }
          descriptors.push({
            kind,
            label,
            windowCount,
            blockCount,
          });
        }
      }

      descriptors.sort(
        (a, b) => a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label),
      );
      return descriptors;
    },

    async resetSessions(candidateNames = []) {
      const namesToCheck = new Set();
      if (nonEmpty(runPrefix)) {
        namesToCheck.add(runPrefix);
        namesToCheck.add(`wr-${runPrefix}`);
      }
      for (const name of candidateNames ?? []) {
        if (typeof name === "string" && name.length > 0 && (!runPrefix || name.includes(runPrefix))) {
          namesToCheck.add(name);
        }
      }

      const initialRefs = new Set(createdRefs);
      createdRefs.clear();
      activeRef = null;
      const errors = [];
      for (const ref of initialRefs) {
        try {
          await driver.close(ref);
        } catch (err) {
          const msg = err?.message ?? String(err);
          if (!/not found|already closed|no such/i.test(msg)) {
            errors.push(err);
          }
        }
      }

      if (typeof driver.find === "function") {
        for (const name of namesToCheck) {
          const attemptedRefs = new Set();
          for (let pass = 0; pass < MAX_NON_REX_CLOSE_PASSES; pass += 1) {
            let ref = null;
            try {
              ref = await driver.find(null, name);
            } catch (err) {
              errors.push(
                new Error(`find(${name}) failed: ${err?.message ?? String(err)}`),
              );
              break;
            }
            if (!ref) break;
            if (typeof driver.alive === "function") {
              let alive = true;
              try {
                alive = Boolean(await driver.alive(ref));
              } catch (err) {
                errors.push(
                  new Error(`alive(${name}, ${ref}) failed: ${err?.message ?? String(err)}`),
                );
                break;
              }
              if (!alive) break;
            }
            if (attemptedRefs.has(ref)) break;
            attemptedRefs.add(ref);
            try {
              await driver.close(ref);
            } catch (err) {
              const msg = err?.message ?? String(err);
              if (!/not found|already closed|no such/i.test(msg)) {
                errors.push(err);
                break;
              }
            }
          }
        }
      }

      const survivors = [];
      if (typeof driver.find === "function") {
        for (const name of namesToCheck) {
          let ref = null;
          try {
            ref = await driver.find(null, name);
          } catch (err) {
            errors.push(
              new Error(`verify find(${name}) failed: ${err?.message ?? String(err)}`),
            );
            continue;
          }
          if (!ref) continue;
          let stillAlive = true;
          if (typeof driver.alive === "function") {
            try {
              stillAlive = Boolean(await driver.alive(ref));
            } catch (err) {
              errors.push(
                new Error(`verify alive(${name}, ${ref}) failed: ${err?.message ?? String(err)}`),
              );
              continue;
            }
          }
          if (stillAlive) {
            survivors.push(`${name} (${ref})`);
          }
        }
      }

      if (errors.length > 0 || survivors.length > 0) {
        const parts = [];
        if (errors.length > 0) {
          parts.push(errors.map((e) => e?.message ?? String(e)).join("; "));
        }
        if (survivors.length > 0) {
          parts.push(`surviving local sessions: ${survivors.join(", ")}`);
        }
        throw new Error(`driver "${mux}" session reset failed: ${parts.join("; ")}`);
      }
    },
  };
}
