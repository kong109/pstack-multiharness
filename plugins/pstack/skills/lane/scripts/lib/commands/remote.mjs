import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { resolveAgent } from "../agents.mjs";
import { UsageError } from "../cli.mjs";
import { hostFor, resolvePlacement } from "../config.mjs";
import { selectDriver } from "../drivers/select.mjs";
import { LaneError } from "../errors.mjs";
import { mainWorktreeRoot } from "../git.mjs";
import { comeHome } from "../homecoming.mjs";
import {
  allLanes,
  findLane,
  listLanes,
  listPointers,
  projectOf,
  readLane,
  removePointer,
  writeLane,
  writePointer,
} from "../lanes.mjs";
import { startSession } from "../session.mjs";
import { removeLane } from "../teardown.mjs";
import { preapprove } from "../trust.mjs";

/**
 * @typedef {import("../types.mjs").Command} Command
 * @typedef {import("../types.mjs").Config} Config
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").Host} Host
 * @typedef {import("../types.mjs").Io} Io
 * @typedef {import("../types.mjs").Lane} Lane
 * @typedef {import("../types.mjs").Pointer} Pointer
 */

/**
 * @typedef {{
 *   name: string,
 *   host: string | null,
 *   is_local: boolean,
 *   is_default: boolean,
 * }} TargetEntry
 */

/**
 * @typedef {{
 *   level: "ok" | "fail" | "warn" | "skip",
 *   label: string,
 *   detail: string,
 *   fix?: string,
 * }} DoctorRow
 */

/**
 * @typedef {{
 *   readonly login: readonly string[],
 *   readonly files: readonly string[],
 *   readonly resolveLocalDir: (env: Record<string, string | undefined>, home: string) => string,
 *   readonly remoteRelDir: string,
 *   readonly noImportReason: string | null,
 * }} LoginAgentSpec
 */

/**
 * Remote-capable multiplexers in priority order.
 * @type {readonly ("rex" | "tuios" | "herdr")[]}
 */
export const REMOTE_MUXES = Object.freeze(["rex", "tuios", "herdr"]);

/**
 * @param {string | undefined} val
 * @returns {string | null}
 */
function nonEmptyEnv(val) {
  return typeof val === "string" && val.trim().length > 0 ? val : null;
}

/** @type {Readonly<Record<string, Readonly<LoginAgentSpec>>>} */
export const LOGIN_AGENTS = Object.freeze({
  claude: Object.freeze({
    login: Object.freeze(["claude", "auth", "login"]),
    files: Object.freeze([".credentials.json"]),
    resolveLocalDir: (env, home) => nonEmptyEnv(env.CLAUDE_CONFIG_DIR) ?? join(home, ".claude"),
    remoteRelDir: ".claude",
    noImportReason: null,
  }),
  codex: Object.freeze({
    login: Object.freeze(["codex", "login"]),
    files: Object.freeze(["auth.json"]),
    resolveLocalDir: (env, home) => nonEmptyEnv(env.CODEX_HOME) ?? join(home, ".codex"),
    remoteRelDir: ".codex",
    noImportReason: null,
  }),
  gemini: Object.freeze({
    login: Object.freeze(["gemini"]),
    files: Object.freeze(["oauth_creds.json", "google_accounts.json"]),
    resolveLocalDir: (env, home) => {
      const custom = nonEmptyEnv(env.GEMINI_CLI_HOME);
      return custom ? join(custom, ".gemini") : join(home, ".gemini");
    },
    remoteRelDir: ".gemini",
    noImportReason: null,
  }),
  opencode: Object.freeze({
    login: Object.freeze(["opencode", "auth", "login"]),
    files: Object.freeze(["auth.json"]),
    resolveLocalDir: (env, home) =>
      join(nonEmptyEnv(env.XDG_CONFIG_HOME) ?? join(home, ".config"), "opencode"),
    remoteRelDir: ".config/opencode",
    noImportReason: null,
  }),
  pi: Object.freeze({
    login: Object.freeze(["pi"]),
    files: Object.freeze(["auth.json"]),
    resolveLocalDir: (_env, home) => join(home, ".pi", "agent"),
    remoteRelDir: ".pi/agent",
    noImportReason: null,
  }),
  omp: Object.freeze({
    login: Object.freeze(["omp", "login"]),
    files: Object.freeze([]),
    resolveLocalDir: (_env, home) => join(home, ".omp"),
    remoteRelDir: ".omp",
    noImportReason:
      "omp stores credentials in agent.db; run `lane remote login <host> omp` instead of --import",
  }),
});

const SUPPORTED_LOGIN_AGENTS = Object.freeze(Object.keys(LOGIN_AGENTS));

const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

const CHECK_DIR_SCRIPT =
  'const fs=require("node:fs");try{const s=fs.statSync(process.argv[1]);process.stdout.write(s.isDirectory()?"dir":"other");}catch(e){if(e&&(e.code==="ENOENT"||e.code==="ENOTDIR")){process.stdout.write("missing");process.exit(0);}process.stderr.write(String(e&&e.message||e));process.exit(1);}';

const HOMEDIR_SCRIPT = "process.stdout.write(require('node:os').homedir())";

const MKDIR_700_SCRIPT =
  'require("node:fs").mkdirSync(process.argv[1],{recursive:true,mode:0o700});';

const LIST_CLONES_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
const root = process.argv[1];
let entries = [];
try {
  entries = fs.readdirSync(root, { withFileTypes: true });
} catch (e) {
  if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) {
    process.stdout.write("[]");
    process.exit(0);
  }
  process.stderr.write(String((e && e.message) || e));
  process.exit(1);
}
const clones = [];
for (const ent of entries) {
  if (!ent.isDirectory()) continue;
  const full = path.join(root, ent.name);
  if (fs.existsSync(path.join(full, ".git"))) {
    clones.push(full);
  }
}
clones.sort();
process.stdout.write(JSON.stringify(clones));
`;

const DOCTOR_SYMBOLS = Object.freeze({
  ok: "✓",
  fail: "✗",
  warn: "!",
  skip: "-",
});

/**
 * @param {string} targetPath
 * @returns {Promise<boolean>}
 */
async function pathExists(targetPath) {
  try {
    await stat(targetPath);
    return true;
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    return true;
  }
}

/**
 * @param {string} targetPath
 * @returns {Promise<boolean>}
 */
async function fileExists(targetPath) {
  try {
    const info = await stat(targetPath);
    return info.isFile();
  } catch {
    return false;
  }
}

/**
 * @param {Context} context
 * @returns {Promise<string>}
 */
async function resolveUserConfigPath(context) {
  const yamlPath = join(context.dirs.config, "config.yaml");
  if (await pathExists(yamlPath)) return yamlPath;
  const ymlPath = join(context.dirs.config, "config.yml");
  if (await pathExists(ymlPath)) return ymlPath;
  return yamlPath;
}

/**
 * @param {string} base
 * @param {string} rel
 * @param {Io["os"]} os
 * @returns {string}
 */
function joinHostPath(base, rel, os) {
  if (os === "windows") {
    const useBackslash = base.includes("\\") && !base.includes("/");
    const sep = useBackslash ? "\\" : "/";
    const cleanBase = base.replace(/[\\/]+$/, "");
    const cleanRel = rel.replace(/^[\\/]+/, "").replaceAll(useBackslash ? "/" : "\\", sep);
    if (!cleanBase) return cleanRel;
    if (!cleanRel) return cleanBase;
    return `${cleanBase}${sep}${cleanRel}`;
  }
  const cleanBase = base === "/" ? "/" : base.replace(/\/+$/, "");
  const cleanRel = rel.replace(/^\/+/, "");
  if (!cleanBase) return cleanRel;
  if (!cleanRel) return cleanBase;
  return cleanBase === "/" ? `/${cleanRel}` : `${cleanBase}/${cleanRel}`;
}

/**
 * @param {string} value
 * @param {string} label
 */
function assertSafeSegment(value, label) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value === "." ||
    value.includes("..") ||
    !SAFE_SEGMENT_RE.test(value)
  ) {
    throw new LaneError("error", `Invalid ${label} '${String(value)}'`);
  }
}

/**
 * @param {Config} config
 * @param {string} name
 * @returns {Host}
 */
function requireRemoteHost(config, name) {
  if (typeof name === "string" && name.trim() === "local") {
    throw new LaneError("error", "'local' is not a remote host");
  }
  const host = hostFor(config, name);
  if (!host) {
    throw new LaneError("error", "'local' is not a remote host");
  }
  return host;
}

/**
 * @param {Config} config
 * @returns {string | null}
 */
function safeDefaultPlacement(config) {
  try {
    return resolvePlacement(config);
  } catch {
    return null;
  }
}

/**
 * @param {string} name
 * @param {Host} entry
 * @returns {string}
 */
function primaryHostTarget(name, entry) {
  return entry.rex ?? entry.tuios ?? entry.herdr ?? name;
}

/**
 * Build the placement targets list (`local` plus configured hosts), default first.
 *
 * @param {Config} config
 * @returns {TargetEntry[]}
 */
export function buildTargets(config) {
  const defaultTarget = safeDefaultPlacement(config);
  const hosts = config?.hosts ?? {};
  const hostNames = Object.keys(hosts).sort();

  /** @type {TargetEntry[]} */
  const entries = [
    {
      name: "local",
      host: null,
      is_local: true,
      is_default: defaultTarget === "local",
    },
  ];

  for (const name of hostNames) {
    entries.push({
      name,
      host: primaryHostTarget(name, hosts[name]),
      is_local: false,
      is_default: defaultTarget === name,
    });
  }

  return entries.sort((a, b) => Number(b.is_default) - Number(a.is_default));
}

/**
 * @param {string[]} headers
 * @param {string[][]} rows
 * @returns {string}
 */
function formatTable(headers, rows) {
  const widths = headers.map((h, col) =>
    rows.reduce((max, row) => Math.max(max, (row[col] ?? "").length), h.length),
  );
  const formatLine = (/** @type {string[]} */ cols) =>
    cols
      .map((val, col) => (col === cols.length - 1 ? val : val.padEnd(widths[col] + 2)))
      .join("");
  return `${[formatLine(headers), ...rows.map(formatLine)].join("\n")}\n`;
}

/**
 * Format placement targets as an aligned `NAME  HOST` table.
 *
 * @param {TargetEntry[]} entries
 * @returns {string}
 */
export function formatTargetsTable(entries) {
  const rows = entries.map((entry) => [
    entry.is_default ? `${entry.name} (default)` : entry.name,
    entry.is_local ? "-" : (entry.host ?? entry.name),
  ]);
  return formatTable(["NAME", "HOST"], rows);
}

/**
 * @param {string} hostKey
 * @param {Host} host
 * @param {DoctorRow[]} rows
 * @returns {string}
 */
function formatDoctorReport(hostKey, host, rows) {
  const labelWidth = rows.reduce((max, row) => Math.max(max, row.label.length), 0);
  const lines = [`Remote ${hostKey} (${host.os}, projects: ${host.projects})`];
  for (const row of rows) {
    const sym = DOCTOR_SYMBOLS[row.level];
    const suffix = row.fix ? ` (${row.fix})` : "";
    lines.push(`  ${sym} ${row.label.padEnd(labelWidth + 2)}${row.detail}${suffix}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * @param {Context} context
 * @param {Host} entry
 * @returns {Promise<string>}
 */
async function probeHostStatus(context, entry) {
  /** @type {string[]} */
  const ready = [];
  /** @type {string[]} */
  const unreachable = [];

  for (const mux of REMOTE_MUXES) {
    const target = entry[mux];
    if (!target) continue;
    let ok = false;
    try {
      const driver = await context.driverFor(mux);
      ok = Boolean(await driver.available(target));
    } catch {
      ok = false;
    }
    if (ok) ready.push(mux);
    else unreachable.push(mux);
  }

  if (ready.length === 0 && unreachable.length === 0) {
    return "unreachable (no multiplexer configured)";
  }
  if (ready.length > 0 && unreachable.length === 0) {
    return `ready (${ready.join(", ")})`;
  }
  if (ready.length > 0) {
    return `ready (${ready.join(", ")}); unreachable (${unreachable.join(", ")})`;
  }
  return `unreachable (${unreachable.join(", ")})`;
}

/**
 * @param {Context} context
 * @param {Config} config
 * @param {string} hostKey
 * @param {Host} host
 * @returns {Promise<DoctorRow[]>}
 */
async function diagnoseHost(context, config, hostKey, host) {
  /** @type {DoctorRow[]} */
  const rows = [];
  /** @type {"rex" | "tuios" | "herdr" | null} */
  let firstAvailableMux = null;
  let anyMuxFailed = false;

  for (const mux of REMOTE_MUXES) {
    const target = host[mux];
    if (!target) {
      rows.push({ level: "skip", label: mux, detail: "not configured" });
      continue;
    }
    try {
      const driver = await context.driverFor(mux);
      const ok = Boolean(await driver.available(target));
      if (ok) {
        rows.push({ level: "ok", label: mux, detail: `reachable (${target})` });
        if (!firstAvailableMux) firstAvailableMux = mux;
      } else {
        anyMuxFailed = true;
        rows.push({
          level: "fail",
          label: mux,
          detail: `unreachable (${target})`,
          fix: `start ${mux} on '${hostKey}'`,
        });
      }
    } catch (err) {
      anyMuxFailed = true;
      rows.push({
        level: "fail",
        label: mux,
        detail: err instanceof Error ? err.message : String(err),
        fix: `check ${mux} setup for '${hostKey}'`,
      });
    }
  }

  if (!firstAvailableMux) {
    if (!anyMuxFailed) {
      rows.push({
        level: "fail",
        label: "multiplexer",
        detail: "no remote multiplexer configured",
        fix: `add rex, tuios, or herdr under hosts.${hostKey}`,
      });
    }
    return rows;
  }

  const io = await context.ioFor(hostKey, firstAvailableMux);

  try {
    const gitRes = await io.exec(["git", "--version"]);
    if (gitRes.code === 0) {
      rows.push({ level: "ok", label: "git", detail: gitRes.stdout.trim() || "available" });
    } else {
      rows.push({
        level: "fail",
        label: "git",
        detail: gitRes.stderr.trim() || `exit ${gitRes.code}`,
        fix: "install git on the host",
      });
    }
  } catch (err) {
    rows.push({
      level: "fail",
      label: "git",
      detail: err instanceof Error ? err.message : String(err),
      fix: "install git on the host",
    });
  }

  try {
    const dirRes = await io.exec(["node", "-e", CHECK_DIR_SCRIPT, "--", host.projects]);
    if (dirRes.code === 0 && dirRes.stdout.trim() === "dir") {
      rows.push({ level: "ok", label: "projects", detail: host.projects });
    } else {
      rows.push({
        level: "fail",
        label: "projects",
        detail: `missing or not a directory (${host.projects})`,
        fix: `create '${host.projects}' on '${hostKey}'`,
      });
    }
  } catch (err) {
    rows.push({
      level: "fail",
      label: "projects",
      detail: err instanceof Error ? err.message : String(err),
      fix: `create '${host.projects}' on '${hostKey}'`,
    });
  }

  const agentName = config.agent;
  if (typeof agentName === "string" && agentName.trim().length > 0) {
    let agentCmd = null;
    try {
      const launch = resolveAgent(config.agents, agentName, { env: context.env });
      agentCmd = launch.argv[0] ?? null;
    } catch (err) {
      rows.push({
        level: "warn",
        label: `agent (${agentName})`,
        detail: err instanceof Error ? err.message : String(err),
      });
    }

    if (agentCmd) {
      try {
        const probeArgv =
          host.os === "windows"
            ? ["where", agentCmd]
            : ["sh", "-c", 'command -v -- "$1"', "sh", agentCmd];
        const agentRes = await io.exec(probeArgv);
        if (agentRes.code === 0) {
          const foundPath = agentRes.stdout.trim().split(/\r?\n/)[0] || agentCmd;
          rows.push({ level: "ok", label: `agent (${agentName})`, detail: foundPath });
        } else {
          rows.push({
            level: "warn",
            label: `agent (${agentName})`,
            detail: `'${agentCmd}' not found on PATH`,
          });
        }
      } catch (err) {
        rows.push({
          level: "warn",
          label: `agent (${agentName})`,
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return rows;
}

/**
 * @param {Context} context
 * @param {string} name
 * @param {Host} host
 * @param {Io} io
 * @returns {Promise<{
 *   orphans: Array<{ lane: Lane, worktree: string, branch: string | null, forgottenPointer: Pointer | null }>,
 *   staleForgottenPointers: Pointer[],
 * }>}
 */
async function planGc(context, name, host, io) {
  const pointers = (await listPointers(context)).filter((p) => p.host === name);
  /** @type {Map<string, Pointer>} */
  const activeByKey = new Map();
  /** @type {Map<string, Pointer>} */
  const forgottenByKey = new Map();

  for (const ptr of pointers) {
    const key = `${ptr.project}\0${ptr.handle}`;
    if (ptr.forgotten) {
      forgottenByKey.set(key, ptr);
    } else {
      activeByKey.set(key, ptr);
    }
  }

  const cloneRes = await io.exec(["node", "-e", LIST_CLONES_SCRIPT, "--", host.projects]);
  if (cloneRes.code !== 0) {
    const detail = cloneRes.stderr.trim() || cloneRes.stdout.trim() || `exit ${cloneRes.code}`;
    throw new LaneError("error", `Failed to scan '${host.projects}' on '${name}': ${detail}`);
  }

  /** @type {string[]} */
  let cloneDirs = [];
  try {
    const parsed = JSON.parse(cloneRes.stdout.trim() || "[]");
    if (Array.isArray(parsed)) {
      cloneDirs = parsed.filter((item) => typeof item === "string" && item.length > 0);
    }
  } catch (err) {
    throw new LaneError(
      "error",
      `Failed to parse clone listing on '${name}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  /** @type {Array<{ lane: Lane, worktree: string, branch: string | null, forgottenPointer: Pointer | null }>} */
  const orphans = [];
  /** @type {Set<string>} */
  const matchedForgotten = new Set();

  for (const cloneDir of cloneDirs) {
    const entries = await listLanes(io, cloneDir, { host: name });
    for (const entry of entries) {
      if (!entry.lane || entry.foreign) continue;
      const key = `${entry.lane.project}\0${entry.lane.handle}`;
      if (activeByKey.has(key)) continue;
      const forgottenPointer = forgottenByKey.get(key) ?? null;
      if (forgottenPointer) {
        matchedForgotten.add(key);
      }
      orphans.push({
        lane: entry.lane,
        worktree: entry.worktree,
        branch: entry.branch,
        forgottenPointer,
      });
    }
  }

  /** @type {Pointer[]} */
  const staleForgottenPointers = [];
  for (const [key, ptr] of forgottenByKey.entries()) {
    if (!matchedForgotten.has(key)) {
      staleForgottenPointers.push(ptr);
    }
  }
  staleForgottenPointers.sort((a, b) =>
    a.handle < b.handle ? -1 : a.handle > b.handle ? 1 : a.worktree.localeCompare(b.worktree),
  );

  return { orphans, staleForgottenPointers };
}

/** @type {Command} */
const listSubcommand = {
  name: "list",
  aliases: [],
  summary: "List local and configured remote placement targets",
  flags: [{ long: "json", summary: "Output targets as JSON" }],
  positionals: [],
  async run(context, args) {
    const config = await context.config();
    const entries = buildTargets(config);
    if (args.json) {
      context.stdout.write(`${JSON.stringify(entries, null, 2)}\n`);
    } else {
      context.stdout.write(formatTargetsTable(entries));
    }
    return 0;
  },
};

/** @type {Command} */
const logsSubcommand = {
  name: "logs",
  aliases: [],
  summary: "List or print local operation logs for a remote host",
  flags: [],
  positionals: [
    { name: "name", required: true },
    { name: "request", required: false },
  ],
  async run(context, args) {
    const name = /** @type {string} */ (args.name);
    const request = /** @type {string | undefined} */ (args.request);
    assertSafeSegment(name, "host name");
    if (request !== undefined) {
      assertSafeSegment(request, "request id");
    }

    const logDir = join(context.dirs.state, "remotes", name, "operation-logs");

    if (request !== undefined) {
      const filePath = join(logDir, `${request}.log`);
      try {
        const content = await readFile(filePath, "utf8");
        context.stdout.write(content);
        return 0;
      } catch {
        throw new LaneError("error", `Failed to open ${filePath}`);
      }
    }

    /** @type {string[]} */
    let entries = [];
    try {
      entries = await readdir(logDir);
    } catch (err) {
      const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw new LaneError(
          "error",
          `Failed to read logs directory '${logDir}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const logPaths = entries
      .filter((entry) => entry.endsWith(".log"))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map((entry) => join(logDir, entry));

    if (logPaths.length === 0) {
      context.stdout.write(`No remote operation logs for '${name}'\n`);
      return 0;
    }

    context.stdout.write(`${logPaths.join("\n")}\n`);
    return 0;
  },
};

/** @type {Command} */
const doctorSubcommand = {
  name: "doctor",
  aliases: [],
  summary: "Check that a remote host can run lanes and agents",
  flags: [],
  positionals: [{ name: "name", required: false }],
  async run(context, args) {
    const config = await context.config();
    const requestedName = /** @type {string | undefined} */ (args.name);

    /** @type {string[]} */
    let hostNames;
    if (requestedName !== undefined) {
      requireRemoteHost(config, requestedName);
      hostNames = [requestedName];
    } else {
      hostNames = Object.keys(config.hosts ?? {}).sort();
      if (hostNames.length === 0) {
        const configPath = await resolveUserConfigPath(context);
        context.stdout.write(
          `No hosts configured. Add one under \`hosts:\` in your global config (${configPath}).\n`,
        );
        return 0;
      }
    }

    /** @type {string | null} */
    let firstFailedHost = null;

    for (let i = 0; i < hostNames.length; i++) {
      const hostKey = hostNames[i];
      const host = config.hosts[hostKey];
      const rows = await diagnoseHost(context, config, hostKey, host);
      if (i > 0) context.stdout.write("\n");
      context.stdout.write(formatDoctorReport(hostKey, host, rows));
      if (!firstFailedHost && rows.some((row) => row.level === "fail")) {
        firstFailedHost = hostKey;
      }
    }

    if (firstFailedHost) {
      throw new LaneError(
        "error",
        `remote '${firstFailedHost}' is not ready: fix the ✗ rows above, then run \`lane remote doctor ${firstFailedHost}\` again`,
      );
    }

    return 0;
  },
};

/** @type {Command} */
const loginSubcommand = {
  name: "login",
  aliases: [],
  summary: "Log an agent in on a remote host or import local credentials",
  flags: [
    { long: "import", summary: "Copy local credential files to the remote host" },
    { long: "setup-token", summary: "Run claude setup-token on the remote host (claude only)" },
  ],
  positionals: [
    { name: "name", required: true },
    { name: "agent", required: true },
    { name: "args", required: false, variadic: true },
  ],
  async run(context, args) {
    const name = /** @type {string} */ (args.name);
    const agent = /** @type {string} */ (args.agent);
    const extraArgs = Array.isArray(args.args) ? /** @type {string[]} */ (args.args) : [];
    const importFlag = Boolean(args.import);
    const setupToken = Boolean(args["setup-token"]);

    if (importFlag && setupToken) {
      throw new UsageError("--import cannot be combined with --setup-token");
    }
    if (importFlag && extraArgs.length > 0) {
      throw new UsageError("--import cannot be combined with extra login arguments");
    }

    const config = await context.config();
    requireRemoteHost(config, name);

    const spec = Object.hasOwn(LOGIN_AGENTS, agent) ? LOGIN_AGENTS[agent] : null;
    if (!spec) {
      throw new LaneError(
        "error",
        `unknown agent '${agent}'; remote logins support ${SUPPORTED_LOGIN_AGENTS.join(", ")}`,
      );
    }

    if (setupToken && agent !== "claude") {
      throw new LaneError("error", "--setup-token is for claude");
    }

    const driver = await selectDriver(context, { host: name });
    const io = await context.ioFor(name, driver.id);

    if (importFlag) {
      if (spec.noImportReason) {
        throw new LaneError("error", spec.noImportReason);
      }

      const localDir = spec.resolveLocalDir(context.env, context.home);
      /** @type {string[]} */
      const presentFiles = [];
      for (const fileName of spec.files) {
        if (await fileExists(join(localDir, fileName))) {
          presentFiles.push(fileName);
        }
      }

      if (presentFiles.length === 0) {
        throw new LaneError(
          "error",
          `no ${agent} credentials in ${localDir} (looked for ${spec.files.join(", ")}); log in on the host with \`lane remote login ${name} ${agent}\``,
        );
      }

      const homeRes = await io.exec(["node", "-e", HOMEDIR_SCRIPT]);
      const remoteHome = homeRes.stdout.trim();
      if (homeRes.code !== 0 || remoteHome.length === 0) {
        const detail = homeRes.stderr.trim() || `exit ${homeRes.code}`;
        throw new LaneError("error", `Failed to resolve home directory on '${name}': ${detail}`);
      }

      const remoteDir = joinHostPath(remoteHome, spec.remoteRelDir, io.os);
      const mkRes = await io.exec(["node", "-e", MKDIR_700_SCRIPT, "--", remoteDir]);
      if (mkRes.code !== 0) {
        const detail = mkRes.stderr.trim() || mkRes.stdout.trim() || `exit ${mkRes.code}`;
        throw new LaneError(
          "error",
          `Failed to create '${remoteDir}' on '${name}': ${detail}`,
        );
      }

      for (const fileName of presentFiles) {
        const localFilePath = join(localDir, fileName);
        const remoteFilePath = joinHostPath(remoteDir, fileName, io.os);
        await io.put(localFilePath, remoteFilePath);
        context.stdout.write(`✓ Wrote ${remoteFilePath} on '${name}'\n`);
      }

      return 0;
    }

    const argv = setupToken
      ? ["claude", "setup-token", ...extraArgs]
      : [...spec.login, ...extraArgs];
    const res = await io.exec(argv, { env: { NO_BROWSER: "true" } });
    if (res.stdout) context.stdout.write(res.stdout);
    if (res.stderr) context.stderr.write(res.stderr);
    return res.code;
  },
};

/** @type {Command} */
const pullSubcommand = {
  name: "pull",
  aliases: [],
  summary: "Bring a remote lane home, open a local window, and remove the remote copy",
  flags: [{ long: "no-hooks", summary: "Skip post_create hooks when creating the local worktree" }],
  positionals: [{ name: "handle", required: true }],
  async run(context, args) {
    const handle = /** @type {string} */ (args.handle);
    const noHooks = Boolean(args["no-hooks"]);

    /** @type {Lane | null} */
    let remoteLane = null;
    let foundLocal = false;

    try {
      const candidate = await findLane(context, handle);
      if (candidate.host !== "local") {
        remoteLane = candidate;
      } else {
        foundLocal = true;
      }
    } catch (err) {
      if (!(err instanceof LaneError && err.kind === "notFound")) {
        throw err;
      }
    }

    if (!remoteLane) {
      let currentProject;
      try {
        currentProject = await projectOf(context.local, context.cwd);
      } catch {
        currentProject = undefined;
      }
      const { lanes } = await allLanes(context, { project: currentProject, pulled: true });
      const resumed = lanes.find(
        (l) =>
          l.host !== "local" &&
          l.homecoming?.stage === "pulled" &&
          (l.handle === handle || l.branch === handle),
      );
      if (resumed) {
        remoteLane = resumed;
      } else if (foundLocal) {
        throw new LaneError("error", `'${handle}' is already a local lane`);
      } else {
        throw new LaneError("notFound", `No remote lane '${handle}' in this repository`);
      }
    }

    const config = await context.config();
    const mainRoot = await mainWorktreeRoot(context.local, context.cwd);

    const { worktree } = await comeHome(context, remoteLane, {
      kind: "pull",
      hooks: !noHooks,
      async land(localWorktree) {
        const workingDir = config.location?.relDir
          ? join(localWorktree, config.location.relDir)
          : localWorktree;
        const localDriver = await selectDriver(context, { host: "local" });
        const agentLaunch = remoteLane.agent
          ? resolveAgent(config.agents, remoteLane.agent, { env: context.env })
          : null;

        if (agentLaunch?.kind) {
          const warnings = await preapprove(context.local, {
            kind: agentLaunch.kind,
            repo: mainRoot,
            worktree: localWorktree,
            workingDir,
            env: agentLaunch.env,
          });
          for (const warning of warnings) {
            context.stderr.write(`lane: ${warning}\n`);
          }
        }

        const epoch = await localDriver.epoch(null);
        /** @type {string | null} */
        let session = null;
        /** @type {Lane["launch"]} */
        let launch = null;
        try {
          const started = await startSession(localDriver, context.local, {
            host: null,
            name: remoteLane.target ?? remoteLane.handle,
            cwd: workingDir,
            worktree: localWorktree,
            launch: agentLaunch,
            agents: config.agents,
            layout: { ...config.layout, mode: remoteLane.mode },
            runCommands: true,
            env: context.env,
            focus: true,
            project: remoteLane.project,
            now: context.now,
          });
          session = started.session;
          launch = started.launch;
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          context.stderr.write(`lane: could not open a window for '${remoteLane.handle}': ${detail}\n`);
        }

        /** @type {Lane} */
        const localLane = {
          handle: remoteLane.handle,
          project: remoteLane.project,
          host: "local",
          mux: localDriver.id,
          worktree: localWorktree,
          branch: remoteLane.branch,
          base: remoteLane.base,
          agent: remoteLane.agent,
          session,
          launch,
          epoch,
          extraWindows: [],
          mode: remoteLane.mode,
          target: remoteLane.target,
          parentSession: remoteLane.parentSession,
          headless: false,
          homecoming: null,
          createdAt: remoteLane.createdAt,
        };

        await writeLane(context.local, localLane);
        await writePointer(context, localLane);
        return "landed";
      },
    });

    context.stdout.write(
      `✓ Brought '${remoteLane.handle}' home from '${remoteLane.host}'\n  Worktree: ${worktree}\n`,
    );

    const hostIo = await context.ioFor(remoteLane.host, remoteLane.mux);
    const updatedRemote =
      (await readLane(hostIo, remoteLane.worktree)) ?? {
        ...remoteLane,
        homecoming: {
          ...(remoteLane.homecoming ?? { head: "", createdBranch: false, createdOnOrigin: false }),
          stage: "pulled",
          local: worktree,
        },
      };

    await removeLane(
      context,
      {
        lane: updatedRemote,
        worktree: remoteLane.worktree,
        branch: remoteLane.branch,
        host: remoteLane.host,
      },
      { hooks: true, keepBranch: false, checked: true },
    );

    context.stdout.write(`✓ Removed the remote lane from '${remoteLane.host}'\n`);
    return 0;
  },
};

/** @type {Command} */
const gcSubcommand = {
  name: "gc",
  aliases: [],
  summary: "List and remove unused lane worktrees and forgotten pointers on a remote host",
  flags: [
    { long: "dry-run", summary: "List unused items without removing them" },
    {
      long: "force",
      summary: "Remove worktrees even if they have unmerged or uncommitted changes",
    },
  ],
  positionals: [{ name: "name", required: true }],
  async run(context, args) {
    const name = /** @type {string} */ (args.name);
    const dryRun = Boolean(args["dry-run"]);
    const force = Boolean(args.force);

    if (dryRun && force) {
      throw new UsageError("--dry-run cannot be combined with --force");
    }

    const config = await context.config();
    const host = requireRemoteHost(config, name);
    const driver = await selectDriver(context, { host: name });
    const io = await context.ioFor(name, driver.id);

    const plan = await planGc(context, name, host, io);
    if (plan.orphans.length === 0 && plan.staleForgottenPointers.length === 0) {
      context.stdout.write(`Nothing to clean up on '${name}'.\n`);
      return 0;
    }

    context.stdout.write(`Unused on '${name}':\n`);
    for (const item of plan.orphans) {
      context.stdout.write(`  lane '${item.lane.handle}' (${item.worktree})\n`);
    }
    for (const ptr of plan.staleForgottenPointers) {
      context.stdout.write(`  forgotten pointer '${ptr.handle}' (${ptr.worktree})\n`);
    }

    if (dryRun) {
      return 0;
    }

    let removed = 0;
    /** @type {string[]} */
    const errors = [];

    for (const item of plan.orphans) {
      try {
        await removeLane(
          context,
          {
            lane: item.lane,
            worktree: item.worktree,
            branch: item.branch,
            host: name,
          },
          { hooks: false, keepBranch: false, checked: force },
        );
        if (item.forgottenPointer) {
          await removePointer(context, item.forgottenPointer);
        }
        removed += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(msg);
        context.stderr.write(`✗ ${item.lane.handle}: ${msg}\n`);
      }
    }

    for (const ptr of plan.staleForgottenPointers) {
      try {
        await removePointer(context, ptr);
        removed += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(msg);
        context.stderr.write(`✗ ${ptr.handle}: ${msg}\n`);
      }
    }

    context.stdout.write(`✓ Removed ${removed} item(s) from '${name}'\n`);

    if (errors.length > 0) {
      throw new LaneError("error", `${errors.length} item(s) could not be removed`);
    }

    return 0;
  },
};

/** @type {Command} */
export const command = {
  name: "remote",
  aliases: [],
  summary: "Manage remote hosts and lanes running on them.",
  flags: [],
  positionals: [],
  subcommands: [
    listSubcommand,
    logsSubcommand,
    doctorSubcommand,
    loginSubcommand,
    pullSubcommand,
    gcSubcommand,
  ],
  async run(context) {
    const config = await context.config();
    const hosts = config.hosts ?? {};
    const hostNames = Object.keys(hosts).sort();

    if (hostNames.length === 0) {
      const configPath = await resolveUserConfigPath(context);
      context.stdout.write(
        `No hosts configured. Add one under \`hosts:\` in your global config (${configPath}).\n`,
      );
      return 0;
    }

    const defaultTarget = safeDefaultPlacement(config);
    const rows = await Promise.all(
      hostNames.map(async (name) => {
        const entry = hosts[name];
        const status = await probeHostStatus(context, entry);
        return [
          defaultTarget === name ? `${name} (default)` : name,
          primaryHostTarget(name, entry),
          status,
        ];
      }),
    );

    context.stdout.write(formatTable(["NAME", "HOST", "STATUS"], rows));
    return 0;
  },
};
