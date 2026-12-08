import { LaneError } from "./errors.mjs";

/**
 * @typedef {import("./types.mjs").AgentEntry} AgentEntry
 * @typedef {import("./types.mjs").AgentLaunch} AgentLaunch
 * @typedef {import("./types.mjs").Config} Config
 * @typedef {import("./types.mjs").Io} Io
 */

/**
 * @typedef {object} AgentProfile
 * @property {readonly string[] | null} prompt
 * @property {readonly string[] | null} continueArgs
 * @property {string | null} defaultSubcommand
 * @property {readonly string[]} launchFlags
 * @property {Readonly<Record<string, readonly string[]>>} flagAliases
 * @property {"type" | "paste"} input
 * @property {boolean} bangDelay
 * @property {readonly string[] | null} nameCommand
 * @property {"claude" | "codex" | "pi" | null} forker
 */

/**
 * @param {AgentProfile} profile
 * @returns {Readonly<AgentProfile>}
 */
function freezeProfile(profile) {
  /** @type {Record<string, readonly string[]>} */
  const frozenAliases = {};
  for (const [flag, aliases] of Object.entries(profile.flagAliases)) {
    frozenAliases[flag] = Object.freeze([...aliases]);
  }
  return Object.freeze({
    prompt: profile.prompt ? Object.freeze([...profile.prompt]) : null,
    continueArgs: profile.continueArgs ? Object.freeze([...profile.continueArgs]) : null,
    defaultSubcommand: profile.defaultSubcommand,
    launchFlags: Object.freeze([...profile.launchFlags]),
    flagAliases: Object.freeze(frozenAliases),
    input: profile.input,
    bangDelay: profile.bangDelay,
    nameCommand: profile.nameCommand ? Object.freeze([...profile.nameCommand]) : null,
    forker: profile.forker,
  });
}

/** @type {Readonly<Record<string, Readonly<AgentProfile>>>} */
export const PROFILES = Object.freeze({
  claude: freezeProfile({
    prompt: ["--", "{prompt}"],
    continueArgs: ["--continue"],
    defaultSubcommand: null,
    launchFlags: [],
    flagAliases: {},
    input: "type",
    bangDelay: true,
    nameCommand: ["claude", "--model", "haiku", "--no-session-persistence", "-p"],
    forker: "claude",
  }),
  gemini: freezeProfile({
    prompt: ["-i", "{prompt}"],
    continueArgs: ["--resume"],
    defaultSubcommand: null,
    launchFlags: [],
    flagAliases: {},
    input: "type",
    bangDelay: false,
    nameCommand: ["gemini", "-m", "gemini-2.5-flash-lite", "-p"],
    forker: null,
  }),
  copilot: freezeProfile({
    prompt: ["--interactive={prompt}"],
    continueArgs: ["--continue"],
    defaultSubcommand: null,
    launchFlags: [],
    flagAliases: {},
    input: "type",
    bangDelay: false,
    nameCommand: null,
    forker: null,
  }),
  agy: freezeProfile({
    prompt: ["-i", "{prompt}"],
    continueArgs: ["--continue"],
    defaultSubcommand: null,
    launchFlags: [],
    flagAliases: {},
    input: "type",
    bangDelay: false,
    nameCommand: ["sh", "-c", 'agy -p "$(cat)"'],
    forker: null,
  }),
  opencode: freezeProfile({
    prompt: ["--prompt", "{prompt}"],
    continueArgs: ["--continue"],
    defaultSubcommand: null,
    launchFlags: [],
    flagAliases: {},
    input: "type",
    bangDelay: false,
    nameCommand: ["opencode", "run"],
    forker: null,
  }),
  codex: freezeProfile({
    prompt: ["--", "{prompt}"],
    continueArgs: ["resume", "--last"],
    defaultSubcommand: null,
    launchFlags: ["--no-daemon"],
    flagAliases: {},
    input: "paste",
    bangDelay: false,
    nameCommand: [
      "codex",
      "exec",
      "--ephemeral",
      "--config",
      "model_reasoning_effort=low",
      "-m",
      "gpt-6-luna",
    ],
    forker: "codex",
  }),
  "kiro-cli": freezeProfile({
    prompt: ["{prompt}"],
    continueArgs: ["--resume"],
    defaultSubcommand: "chat",
    launchFlags: [],
    flagAliases: {},
    input: "type",
    bangDelay: false,
    nameCommand: ["kiro-cli", "chat", "--no-interactive"],
    forker: null,
  }),
  vibe: freezeProfile({
    prompt: ["{prompt}"],
    continueArgs: ["--continue"],
    defaultSubcommand: null,
    launchFlags: [],
    flagAliases: {},
    input: "type",
    bangDelay: false,
    nameCommand: null,
    forker: null,
  }),
  grok: freezeProfile({
    prompt: ["{prompt}"],
    continueArgs: ["--continue"],
    defaultSubcommand: null,
    launchFlags: [],
    flagAliases: {},
    input: "type",
    bangDelay: false,
    nameCommand: null,
    forker: null,
  }),
  muse: freezeProfile({
    prompt: ["{prompt}"],
    continueArgs: null,
    defaultSubcommand: null,
    launchFlags: [],
    flagAliases: {},
    input: "type",
    bangDelay: false,
    nameCommand: null,
    forker: null,
  }),
  pi: freezeProfile({
    prompt: ["{prompt}"],
    continueArgs: ["--continue"],
    defaultSubcommand: null,
    launchFlags: [],
    flagAliases: {},
    input: "type",
    bangDelay: false,
    nameCommand: ["pi", "--no-session", "-p"],
    forker: "pi",
  }),
  omp: freezeProfile({
    prompt: ["{prompt}"],
    continueArgs: ["--continue"],
    defaultSubcommand: null,
    launchFlags: [],
    flagAliases: {},
    input: "type",
    bangDelay: false,
    nameCommand: ["omp", "--no-session", "-p"],
    forker: null,
  }),
});

/** @type {Readonly<AgentProfile>} */
export const DEFAULT_PROFILE = freezeProfile({
  prompt: ["--", "{prompt}"],
  continueArgs: null,
  defaultSubcommand: null,
  launchFlags: [],
  flagAliases: {},
  input: "type",
  bangDelay: false,
  nameCommand: null,
  forker: null,
});

/** @type {readonly string[]} */
export const KNOWN_AGENT_KINDS = Object.freeze(Object.keys(PROFILES));

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_VALUE_SHORT_FLAGS = new Set(["u", "P", "C", "S"]);
const ENV_VALUE_LONG_FLAGS = new Set(["--unset", "--chdir", "--split-string"]);

/**
 * Split a POSIX shell command string into words.
 *
 * @param {string} input
 * @returns {string[]}
 */
export function splitShellWords(input) {
  if (typeof input !== "string") {
    throw new LaneError("error", "agent command must be a string");
  }

  /** @type {string[]} */
  const words = [];
  let current = "";
  let inWord = false;
  let winDriveWord = false;
  let i = 0;
  const len = input.length;

  while (i < len) {
    const ch = input[i];

    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      if (inWord) {
        words.push(current);
        current = "";
        inWord = false;
        winDriveWord = false;
      }
      i++;
      continue;
    }

    if (!inWord && i + 2 < len && /[A-Za-z]/.test(ch) && input[i + 1] === ":" && input[i + 2] === "\\") {
      winDriveWord = true;
    }

    if (ch === "'") {
      inWord = true;
      i++;
      let closed = false;
      while (i < len) {
        if (input[i] === "'") {
          closed = true;
          i++;
          break;
        }
        current += input[i];
        i++;
      }
      if (!closed) {
        throw new LaneError("error", `unclosed single quote in command: ${input}`);
      }
      continue;
    }

    if (ch === '"') {
      inWord = true;
      i++;
      let closed = false;
      while (i < len) {
        const c = input[i];
        if (c === '"') {
          closed = true;
          i++;
          break;
        }
        if (c === "\\") {
          if (i + 1 >= len) {
            throw new LaneError("error", `unclosed double quote in command: ${input}`);
          }
          const next = input[i + 1];
          if (next === "\n") {
            i += 2;
            continue;
          }
          if (next === '"' || next === "\\" || next === "$" || next === "`") {
            current += next;
            i += 2;
            continue;
          }
          current += "\\";
          i++;
          continue;
        }
        current += c;
        i++;
      }
      if (!closed) {
        throw new LaneError("error", `unclosed double quote in command: ${input}`);
      }
      continue;
    }

    if (ch === "\\") {
      if (i + 1 >= len) {
        throw new LaneError("error", `trailing backslash in command: ${input}`);
      }
      const next = input[i + 1];
      if (next === "\n") {
        i += 2;
        continue;
      }
      inWord = true;
      if (
        winDriveWord &&
        next !== "\\" &&
        next !== " " &&
        next !== "\t" &&
        next !== "'" &&
        next !== '"'
      ) {
        current += "\\";
        i++;
        continue;
      }
      current += next;
      i += 2;
      continue;
    }

    inWord = true;
    current += ch;
    i++;
  }

  if (inWord) {
    words.push(current);
  }

  return words;
}

/**
 * @param {string} token
 * @returns {[string, string] | null}
 */
function parseEnvAssignment(token) {
  const eq = token.indexOf("=");
  if (eq <= 0) return null;
  const key = token.slice(0, eq);
  if (!ENV_KEY_RE.test(key)) return null;
  return [key, token.slice(eq + 1)];
}

/**
 * Extract the executable stem from a program path, matching Rust `Path::file_stem()`.
 * Handles both POSIX `/` and Windows `\` path separators.
 *
 * @param {string} program
 * @returns {string}
 */
export function extractExecutableStem(program) {
  if (typeof program !== "string" || program.length === 0) return "";
  const lastSlash = Math.max(program.lastIndexOf("/"), program.lastIndexOf("\\"));
  const base = lastSlash >= 0 ? program.slice(lastSlash + 1) : program;
  if (base === "" || base === "." || base === "..") return "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return base;
  return base.slice(0, dot);
}

/**
 * Parse an agent command line, separating leading `VAR=val` assignments,
 * optional `env` wrappers, the executable program, and its arguments.
 *
 * @param {string} command
 * @returns {{
 *   prefixArgv: string[],
 *   envBin: string | null,
 *   envFlags: string[],
 *   envIgnores: boolean,
 *   envUnsets: Set<string>,
 *   sawDoubleDash: boolean,
 *   leadingEnv: Array<[string, string]>,
 *   postEnvAssignments: Array<[string, string]>,
 *   program: string,
 *   args: string[],
 *   inlineEnv: Array<[string, string]>,
 * }}
 */
export function parseAgentCommand(command) {
  const tokens = splitShellWords(command);
  if (tokens.length === 0) {
    throw new LaneError("error", "agent command is empty");
  }

  /** @type {Array<[string, string]>} */
  const leadingEnv = [];
  let i = 0;

  while (i < tokens.length) {
    const pair = parseEnvAssignment(tokens[i]);
    if (!pair) break;
    leadingEnv.push(pair);
    i++;
  }

  if (i >= tokens.length) {
    throw new LaneError("error", `agent command has no executable: ${command}`);
  }

  /** @type {string | null} */
  let envBin = null;
  /** @type {string[]} */
  const envFlags = [];
  let envIgnores = false;
  /** @type {Set<string>} */
  const envUnsets = new Set();
  let sawDoubleDash = false;
  /** @type {Array<[string, string]>} */
  const postEnvAssignments = [];

  if (extractExecutableStem(tokens[i]) === "env") {
    envBin = tokens[i];
    i++;
    let inFlags = true;

    while (i < tokens.length) {
      const tok = tokens[i];

      if (inFlags && postEnvAssignments.length === 0 && tok === "--") {
        sawDoubleDash = true;
        inFlags = false;
        i++;
        continue;
      }

      if (inFlags && postEnvAssignments.length === 0 && tok.startsWith("-")) {
        if (tok === "-") {
          envFlags.push(tok);
          envIgnores = true;
          i++;
          continue;
        }
        if (tok.startsWith("--")) {
          if (
            tok.length >= "--ignore-e".length &&
            "--ignore-environment".startsWith(tok)
          ) {
            envIgnores = true;
          }
          const eq = tok.indexOf("=");
          if (eq !== -1 && tok.startsWith("--unset=")) {
            const unsetKey = tok.slice("--unset=".length);
            if (unsetKey) envUnsets.add(unsetKey);
          }
          if (eq === -1 && ENV_VALUE_LONG_FLAGS.has(tok)) {
            if (i + 1 >= tokens.length) {
              throw new LaneError("error", `env flag ${tok} requires a value: ${command}`);
            }
            if (tok === "--unset") {
              envUnsets.add(tokens[i + 1]);
            }
            envFlags.push(tok, tokens[i + 1]);
            i += 2;
            continue;
          }
          envFlags.push(tok);
          i++;
          continue;
        }

        envFlags.push(tok);
        let needsNextArg = false;
        let nextArgIsUnset = false;
        for (let k = 1; k < tok.length; k++) {
          const flagCh = tok[k];
          if (flagCh === "i") {
            envIgnores = true;
          }
          if (ENV_VALUE_SHORT_FLAGS.has(flagCh)) {
            if (k === tok.length - 1) {
              needsNextArg = true;
              nextArgIsUnset = flagCh === "u";
            } else if (flagCh === "u") {
              envUnsets.add(tok.slice(k + 1));
            }
            break;
          }
        }
        i++;
        if (needsNextArg) {
          if (i >= tokens.length) {
            throw new LaneError("error", `env flag ${tok} requires a value: ${command}`);
          }
          if (nextArgIsUnset) {
            envUnsets.add(tokens[i]);
          }
          envFlags.push(tokens[i]);
          i++;
        }
        continue;
      }

      const pair = parseEnvAssignment(tok);
      if (pair) {
        postEnvAssignments.push(pair);
        i++;
        continue;
      }

      break;
    }

    if (i >= tokens.length) {
      throw new LaneError("error", `agent command has no executable after env: ${command}`);
    }
  }

  /** @type {string[]} */
  const prefixArgv = [];
  if (envBin && envFlags.length > 0) {
    prefixArgv.push(envBin, ...envFlags);
    if (sawDoubleDash) {
      prefixArgv.push("--");
    }
  }

  /** @type {Array<[string, string]>} */
  const inlineEnv = [
    ...(envIgnores ? [] : leadingEnv.filter(([k]) => !envUnsets.has(k))),
    ...postEnvAssignments,
  ];

  return {
    prefixArgv,
    envBin,
    envFlags,
    envIgnores,
    envUnsets,
    sawDoubleDash,
    leadingEnv,
    postEnvAssignments,
    program: tokens[i],
    args: tokens.slice(i + 1),
    inlineEnv,
  };
}

/**
 * Resolve a canonical agent profile kind from a command line and optional `type` override.
 * Executable stem matching runs first; `typeOverride` applies only when the stem is unknown.
 *
 * @param {string} command
 * @param {string | null} [typeOverride]
 * @returns {string | null}
 */
export function resolveProfileKind(command, typeOverride = null) {
  if (typeof command === "string" && command.trim().length > 0) {
    try {
      const parsed = parseAgentCommand(command);
      const stem = extractExecutableStem(parsed.program);
      if (Object.hasOwn(PROFILES, stem)) {
        return stem;
      }
    } catch {
      return null;
    }
  }

  if (typeof typeOverride === "string" && typeOverride.trim().length > 0) {
    const normalized = typeOverride.trim();
    if (Object.hasOwn(PROFILES, normalized)) {
      return normalized;
    }
  }

  return null;
}

/**
 * Return `true` iff the command's executable stem matches a known built-in profile.
 *
 * @param {string} command
 * @returns {boolean}
 */
export function isKnownAgent(command) {
  return resolveProfileKind(command, null) !== null;
}

/**
 * @param {string} raw
 * @returns {string}
 */
function normalizeForkKind(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  const firstToken = trimmed.split(/\s+/)[0];
  return extractExecutableStem(firstToken).toLowerCase();
}

/**
 * @param {string[]} args
 * @param {Readonly<AgentProfile>} profile
 * @returns {string[]}
 */
function prependLaunchFlags(args, profile) {
  if (profile.launchFlags.length === 0) return args;

  const ddIdx = args.indexOf("--");
  const head = ddIdx === -1 ? args : args.slice(0, ddIdx);
  /** @type {string[]} */
  const missing = [];

  for (const flag of profile.launchFlags) {
    const candidates = [flag, ...(profile.flagAliases[flag] ?? [])];
    const present = head.some((tok) =>
      candidates.some((cand) => tok === cand || tok.startsWith(`${cand}=`)),
    );
    if (!present) {
      missing.push(flag);
    }
  }

  return missing.length > 0 ? [...missing, ...args] : args;
}

/**
 * Resolve an agent profile name or raw command line into an `AgentLaunch`.
 *
 * @param {Config["agents"] | null | undefined} agents
 * @param {string} name
 * @param {{
 *   resume?: boolean,
 *   fork?: { session: string, worktree?: string, cwd?: string } | null,
 *   env?: Record<string, string | undefined>,
 * }} [opts]
 * @returns {AgentLaunch}
 */
export function resolveAgent(agents, name, opts = {}) {
  if (typeof name !== "string" || name.trim().length === 0) {
    throw new LaneError("error", "agent name or command must be non-empty");
  }

  const resume = Boolean(opts?.resume);
  const fork = opts?.fork ?? null;

  if (resume && fork) {
    throw new LaneError("error", "cannot specify both resume and fork options");
  }

  if (fork !== null && fork !== undefined) {
    if (typeof fork.session !== "string" || fork.session.trim().length === 0) {
      throw new LaneError("error", "fork option requires a non-empty session");
    }
  }

  const hasEntry =
    agents !== null &&
    agents !== undefined &&
    typeof agents === "object" &&
    Object.hasOwn(agents, name);
  /** @type {AgentEntry | null} */
  const entry = hasEntry ? agents[name] : null;
  const rawCommand = entry ? entry.command : name;

  if (typeof rawCommand !== "string" || rawCommand.trim().length === 0) {
    throw new LaneError("error", `agent "${name}" has an empty command`);
  }

  const parsed = parseAgentCommand(rawCommand);
  const stem = extractExecutableStem(parsed.program);
  /** @type {string | null} */
  let kind = null;
  if (Object.hasOwn(PROFILES, stem)) {
    kind = stem;
  } else if (typeof entry?.type === "string" && entry.type.trim().length > 0) {
    const normalizedType = entry.type.trim();
    if (Object.hasOwn(PROFILES, normalizedType)) {
      kind = normalizedType;
    }
  }

  const profile = kind ? PROFILES[kind] : DEFAULT_PROFILE;

  /** @type {Record<string, string>} */
  const env = {};
  for (const [k, v] of parsed.inlineEnv) {
    env[k] = v;
  }

  if (entry?.env && typeof entry.env === "object") {
    const callerEnv = opts?.env ?? process.env;
    for (const [k, spec] of Object.entries(entry.env)) {
      if (typeof spec === "string") {
        env[k] = spec;
      } else if (spec && typeof spec === "object" && typeof spec.from_env === "string") {
        const val = Object.hasOwn(callerEnv, spec.from_env) ? callerEnv[spec.from_env] : undefined;
        if (typeof val === "string") {
          env[k] = val;
        } else {
          delete env[k];
        }
      }
    }
  }

  /** @type {string[]} */
  const envPrefixArgv = [];
  if (parsed.envBin && parsed.envFlags.length > 0) {
    envPrefixArgv.push(parsed.envBin, ...parsed.envFlags);
    if (parsed.sawDoubleDash) {
      envPrefixArgv.push("--");
    }
    if (parsed.envIgnores) {
      for (const [k, v] of Object.entries(env)) {
        envPrefixArgv.push(`${k}=${v}`);
      }
    } else {
      for (const [k, v] of Object.entries(env)) {
        if (parsed.envUnsets.has(k)) {
          envPrefixArgv.push(`${k}=${v}`);
        }
      }
    }
  }

  /** @type {string[]} */
  let args = [...parsed.args];
  if (Array.isArray(entry?.args) && entry.args.length > 0) {
    args.push(...entry.args);
  }

  if (profile.defaultSubcommand !== null) {
    if (args.length === 0 || args[0].startsWith("-")) {
      args.unshift(profile.defaultSubcommand);
    }
  }

  if (resume) {
    if (profile.continueArgs) {
      args.push(...profile.continueArgs);
    }
  } else if (fork) {
    const session = fork.session;
    if (profile.forker === "claude") {
      args.push("--resume", session);
    } else if (profile.forker === "pi") {
      args.push("--fork", session);
    } else if (profile.forker === "codex") {
      const forkDir =
        typeof fork.cwd === "string" && fork.cwd.trim().length > 0
          ? fork.cwd
          : typeof fork.worktree === "string" && fork.worktree.trim().length > 0
            ? fork.worktree
            : null;
      if (!forkDir) {
        throw new LaneError("error", "codex fork requires a target directory (worktree or cwd) for -C");
      }
      args.push("fork", "-C", forkDir, session);
    }
  }

  args = prependLaunchFlags(args, profile);

  return {
    agent: name,
    kind,
    argv: [...envPrefixArgv, parsed.program, ...args],
    env,
    prompt: profile.prompt ? [...profile.prompt] : null,
    input: profile.input,
    bangDelay: profile.bangDelay,
    nameCommand: profile.nameCommand ? [...profile.nameCommand] : null,
  };
}

const HOST_FORK_SCRIPT = `
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function fail(message) {
  process.stdout.write(JSON.stringify({ ok: false, error: message }));
  process.exit(0);
}

function ok(result) {
  process.stdout.write(JSON.stringify({ ok: true, result }));
  process.exit(0);
}

function resolveHome() {
  if (process.platform === "win32") {
    return (
      process.env.USERPROFILE ||
      process.env.HOME ||
      (process.env.HOMEDRIVE && process.env.HOMEPATH
        ? process.env.HOMEDRIVE + process.env.HOMEPATH
        : "") ||
      os.homedir()
    );
  }
  return process.env.HOME || os.homedir();
}

function expandTilde(raw, home) {
  if (raw === "~") return home;
  if (raw.startsWith("~/") || raw.startsWith("~\\\\")) {
    return path.join(home, raw.slice(2));
  }
  return raw;
}

function stripTrailing(p) {
  if (!p) return p;
  const resolved = path.normalize(p);
  if (resolved.length <= 1) return resolved;
  if (process.platform === "win32" && /^[A-Za-z]:\\\\$/.test(resolved)) return resolved;
  return resolved.replace(/[\\\\/]+$/, "") || resolved;
}

function tryRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function pathsMatch(a, b) {
  if (!a || !b) return false;
  if (stripTrailing(a) === stripTrailing(b)) return true;
  const ra = tryRealpath(a);
  const rb = tryRealpath(b);
  const na = stripTrailing(ra || a);
  const nb = stripTrailing(rb || b);
  return na === nb;
}

function readFirstLine(filePath) {
  const fd = fs.openSync(filePath, "r");
  try {
    const chunks = [];
    const buf = Buffer.alloc(4096);
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      const slice = buf.subarray(0, n);
      const nl = slice.indexOf(10);
      if (nl !== -1) {
        chunks.push(slice.subarray(0, nl));
        break;
      }
      chunks.push(Buffer.from(slice));
      if (chunks.reduce((acc, c) => acc + c.length, 0) > 1024 * 1024) break;
    }
    return Buffer.concat(chunks).toString("utf8").replace(/\\r$/, "");
  } finally {
    fs.closeSync(fd);
  }
}

function encodeClaudePath(p) {
  return p.replace(/[^\\p{L}\\p{N}-]/gu, "-");
}

function forkClaude(sourceRepo, worktree, session) {
  const home = resolveHome();
  const baseDir =
    process.env.CLAUDE_CONFIG_DIR && process.env.CLAUDE_CONFIG_DIR.length > 0
      ? process.env.CLAUDE_CONFIG_DIR
      : path.join(home, ".claude");
  const projectsDir = path.join(baseDir, "projects");

  const sourceCandidates = [path.join(projectsDir, encodeClaudePath(sourceRepo))];
  const realSource = tryRealpath(sourceRepo);
  if (realSource && realSource !== sourceRepo) {
    sourceCandidates.push(path.join(projectsDir, encodeClaudePath(realSource)));
  }

  let sourceProjectDir = null;
  let files = [];
  for (const dir of sourceCandidates) {
    if (!fs.existsSync(dir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const found = [];
    for (const entry of entries) {
      if (!entry.name.endsWith(".jsonl")) continue;
      const fullPath = path.join(dir, entry.name);
      let st;
      try {
        st = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      found.push({
        id: entry.name.slice(0, -".jsonl".length),
        filePath: fullPath,
        mtimeMs: st.mtimeMs,
      });
    }
    if (found.length > 0) {
      sourceProjectDir = dir;
      files = found;
      break;
    }
  }

  if (!sourceProjectDir || files.length === 0) {
    fail("no Claude conversation found for '" + sourceRepo + "'");
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.id.localeCompare(b.id));

  let chosen;
  if (session === null || session === undefined || session === "") {
    chosen = files[0];
  } else {
    chosen =
      files.find((f) => f.id === session) ||
      files.find((f) => f.id.startsWith(session));
    if (!chosen) {
      fail("no Claude conversation matching '" + session + "' in '" + sourceRepo + "'");
    }
  }

  const targetProjectDir = path.join(projectsDir, encodeClaudePath(worktree));
  fs.mkdirSync(targetProjectDir, { recursive: true });

  const targetFile = path.join(targetProjectDir, chosen.id + ".jsonl");
  if (path.resolve(chosen.filePath) !== path.resolve(targetFile)) {
    fs.copyFileSync(chosen.filePath, targetFile);
  }

  const sourceSubdir = path.join(sourceProjectDir, chosen.id);
  try {
    if (fs.existsSync(sourceSubdir) && fs.statSync(sourceSubdir).isDirectory()) {
      const targetSubdir = path.join(targetProjectDir, chosen.id);
      if (path.resolve(sourceSubdir) !== path.resolve(targetSubdir)) {
        fs.cpSync(sourceSubdir, targetSubdir, { recursive: true, force: true });
      }
    }
  } catch (err) {
    fail("failed to copy Claude session directory: " + String(err && err.message || err));
  }

  ok({ session: chosen.id });
}

const CODEX_ROLLOUT_RE =
  /^rollout-(?:.*-)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\\.jsonl$/i;

function walkCodexRollouts(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkCodexRollouts(full, out);
    } else if (entry.isFile() && CODEX_ROLLOUT_RE.test(entry.name)) {
      out.push(full);
    }
  }
}

function forkCodex(sourceRepo, worktree, session) {
  const home = resolveHome();
  const codexHome =
    process.env.CODEX_HOME && process.env.CODEX_HOME.length > 0
      ? process.env.CODEX_HOME
      : path.join(home, ".codex");
  const sessionsDir = path.join(codexHome, "sessions");

  const rolloutFiles = [];
  if (fs.existsSync(sessionsDir)) {
    walkCodexRollouts(sessionsDir, rolloutFiles);
  }

  const allRollouts = [];
  for (const filePath of rolloutFiles) {
    const match = CODEX_ROLLOUT_RE.exec(path.basename(filePath));
    if (!match) continue;
    let st;
    try {
      st = fs.statSync(filePath);
    } catch {
      continue;
    }
    allRollouts.push({ id: match[1], filePath, mtimeMs: st.mtimeMs });
  }
  allRollouts.sort((a, b) => b.mtimeMs - a.mtimeMs || a.filePath.localeCompare(b.filePath));

  if (session === null || session === undefined || session === "") {
    const threadId = typeof process.env.CODEX_THREAD_ID === "string"
      ? process.env.CODEX_THREAD_ID.trim()
      : "";
    if (threadId.length > 0) {
      const byThread = allRollouts.find((r) => r.id === threadId);
      if (byThread) {
        if (!fs.existsSync(byThread.filePath)) {
          fail("Codex rollout file missing: " + byThread.filePath);
        }
        ok({ session: byThread.id, worktree });
      }
    }
  }

  const candidates = [];
  for (const rollout of allRollouts) {
    const filePath = rollout.filePath;
    let line;
    try {
      line = readFirstLine(filePath);
    } catch {
      continue;
    }
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || parsed.type !== "session_meta" || !parsed.payload || typeof parsed.payload !== "object") {
      continue;
    }
    const payload = parsed.payload;
    const id = payload.id || payload.session_id;
    const cwd = payload.cwd;
    if (typeof id !== "string" || id.length === 0 || typeof cwd !== "string" || cwd.length === 0) {
      continue;
    }
    const src = payload.source;
    if (src !== undefined && src !== "cli" && src !== "vscode") {
      continue;
    }
    if (!pathsMatch(cwd, sourceRepo)) {
      continue;
    }
    candidates.push({ id, filePath, mtimeMs: rollout.mtimeMs });
  }

  if (candidates.length === 0) {
    fail("no Codex conversation found for '" + sourceRepo + "'");
  }

  let chosen;
  if (session === null || session === undefined || session === "") {
    chosen = candidates[0];
  } else {
    const exact = candidates.find((c) => c.id === session);
    if (exact) {
      chosen = exact;
    } else {
      const seen = new Map();
      for (const c of candidates) {
        if (c.id.startsWith(session) && !seen.has(c.id)) {
          seen.set(c.id, c);
        }
      }
      const matches = [...seen.values()];
      if (matches.length === 0) {
        fail("no Codex conversation matching '" + session + "' in '" + sourceRepo + "'");
      }
      if (matches.length > 1) {
        fail("ambiguous Codex session prefix '" + session + "'; provide a longer prefix");
      }
      chosen = matches[0];
    }
  }

  if (!fs.existsSync(chosen.filePath)) {
    fail("Codex rollout file missing: " + chosen.filePath);
  }

  ok({ session: chosen.id, worktree });
}

function forkPi(sourceRepo, _worktree, session) {
  const home = resolveHome();
  const scanDirs = [];
  if (process.env.PI_CODING_AGENT_SESSION_DIR && process.env.PI_CODING_AGENT_SESSION_DIR.length > 0) {
    scanDirs.push(expandTilde(process.env.PI_CODING_AGENT_SESSION_DIR, home));
  } else {
    const agentDir =
      process.env.PI_CODING_AGENT_DIR && process.env.PI_CODING_AGENT_DIR.length > 0
        ? expandTilde(process.env.PI_CODING_AGENT_DIR, home)
        : path.join(home, ".pi", "agent");
    const sessionsRoot = path.join(agentDir, "sessions");
    if (fs.existsSync(sessionsRoot)) {
      try {
        const entries = fs.readdirSync(sessionsRoot, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory()) {
            scanDirs.push(path.join(sessionsRoot, entry.name));
          }
        }
      } catch {}
    }
  }

  const candidates = [];
  for (const dir of scanDirs) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.name.endsWith(".jsonl")) continue;
      const fullPath = path.join(dir, entry.name);
      let st;
      try {
        st = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      let line;
      try {
        line = readFirstLine(fullPath);
      } catch {
        continue;
      }
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (
        !parsed ||
        parsed.type !== "session" ||
        typeof parsed.id !== "string" ||
        parsed.id.length === 0 ||
        typeof parsed.cwd !== "string" ||
        parsed.cwd.length === 0
      ) {
        continue;
      }
      if (!pathsMatch(parsed.cwd, sourceRepo)) {
        continue;
      }
      candidates.push({ id: parsed.id, filePath: fullPath, mtimeMs: st.mtimeMs });
    }
  }

  if (candidates.length === 0) {
    fail("no Pi conversation found for '" + sourceRepo + "'");
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.filePath.localeCompare(b.filePath));

  let chosen;
  if (session === null || session === undefined || session === "") {
    chosen = candidates[0];
  } else {
    const exact = candidates.find((c) => c.id === session);
    if (exact) {
      chosen = exact;
    } else {
      const seen = new Map();
      for (const c of candidates) {
        if (c.id.startsWith(session) && !seen.has(c.id)) {
          seen.set(c.id, c);
        }
      }
      const matches = [...seen.values()];
      if (matches.length === 0) {
        fail("no Pi conversation matching '" + session + "' in '" + sourceRepo + "'");
      }
      if (matches.length > 1) {
        fail("ambiguous Pi session prefix '" + session + "'; provide a longer prefix");
      }
      chosen = matches[0];
    }
  }

  const canonical = tryRealpath(chosen.filePath) || path.resolve(chosen.filePath);
  ok({ session: canonical });
}

try {
  const payload = JSON.parse(process.argv[1]);
  if (payload.kind === "claude") {
    forkClaude(payload.sourceRepo, payload.worktree, payload.session);
  } else if (payload.kind === "codex") {
    forkCodex(payload.sourceRepo, payload.worktree, payload.session);
  } else if (payload.kind === "pi") {
    forkPi(payload.sourceRepo, payload.worktree, payload.session);
  } else {
    fail("Agent '" + payload.kind + "' does not support conversation forking");
  }
} catch (err) {
  fail(String(err && err.message || err));
}
`;

/**
 * Prepare a forked agent conversation for a new worktree.
 *
 * @param {Io} io
 * @param {{
 *   kind: string,
 *   sourceRepo: string,
 *   worktree: string,
 *   session: string | null,
 *   workingDir?: string,
 *   env?: Record<string, string>,
 * }} opts
 * @returns {Promise<{ session: string, worktree?: string, cwd?: string }>}
 */
export async function prepareFork(io, opts) {
  const normalizedKind = normalizeForkKind(opts?.kind);
  const profile = Object.hasOwn(PROFILES, normalizedKind) ? PROFILES[normalizedKind] : null;
  if (!profile || !profile.forker) {
    throw new LaneError("error", `Agent '${normalizedKind}' does not support conversation forking`);
  }

  const sourceRepo = opts?.sourceRepo;
  const worktree = opts?.worktree;
  const session = opts?.session ?? null;
  const workingDir =
    typeof opts?.workingDir === "string" && opts.workingDir.trim().length > 0
      ? opts.workingDir
      : null;

  if (typeof sourceRepo !== "string" || sourceRepo.trim().length === 0) {
    throw new LaneError("error", "prepareFork requires a non-empty sourceRepo");
  }
  if (typeof worktree !== "string" || worktree.trim().length === 0) {
    throw new LaneError("error", "prepareFork requires a non-empty worktree");
  }

  const payload = JSON.stringify({
    kind: profile.forker,
    sourceRepo,
    worktree,
    session,
  });

  const execOpts = opts?.env ? { env: opts.env } : {};
  const res = await io.exec(["node", "-e", HOST_FORK_SCRIPT, "--", payload], execOpts);

  if (res.code !== 0) {
    throw new LaneError(
      "error",
      `failed to prepare ${profile.forker} fork: ${res.stderr.trim() || `exit ${res.code}`}`,
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    throw new LaneError(
      "error",
      `failed to parse ${profile.forker} fork result: ${res.stderr.trim() || res.stdout.trim()}`,
    );
  }

  if (!parsed || parsed.ok !== true || !parsed.result || typeof parsed.result.session !== "string") {
    throw new LaneError("error", parsed?.error || `failed to prepare ${profile.forker} fork`);
  }

  if (profile.forker === "codex" && workingDir) {
    return { ...parsed.result, cwd: workingDir };
  }

  return parsed.result;
}
