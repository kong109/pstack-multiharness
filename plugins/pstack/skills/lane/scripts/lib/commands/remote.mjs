import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { resolveAgent } from "../agents.mjs";
import { UsageError } from "../cli.mjs";
import { hostFor, resolvePlacement } from "../config.mjs";
import { selectDriver } from "../drivers/select.mjs";
import { LaneError } from "../errors.mjs";
import {
  defaultBranch,
  mainWorktreeRoot,
  normalizeGitPath,
  refreshOriginBase,
  worktreeList,
} from "../git.mjs";
import { comeHome } from "../homecoming.mjs";
import {
  allLanes,
  findLane,
  forgetPointer,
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
 *   kind: "orphan",
 *   cloneDir: string,
 *   lane: Lane,
 *   worktree: string,
 *   branch: string | null,
 *   targetBranch: string | null,
 *   forgottenPointer: Pointer | null,
 *   unrelatedForgottenPointer: Pointer | null,
 *   action: "remove" | "keep",
 *   reasons: string[],
 * }} GcOrphanEntry
 */

/**
 * @typedef {{
 *   kind: "stale-pointer",
 *   pointer: Pointer,
 *   action: "remove",
 *   reasons: string[],
 * }} GcStalePointerEntry
 */

/**
 * @typedef {{
 *   orphans: GcOrphanEntry[],
 *   staleForgottenPointers: GcStalePointerEntry[],
 * }} GcPlan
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
      join(nonEmptyEnv(env.XDG_DATA_HOME) ?? join(home, ".local", "share"), "opencode"),
    remoteRelDir: ".local/share/opencode",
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

const OPENCODE_REMOTE_DIR_SCRIPT =
  'const os=require("node:os"),path=require("node:path");const base=process.env.XDG_DATA_HOME&&process.env.XDG_DATA_HOME.trim()?process.env.XDG_DATA_HOME:path.join(os.homedir(),".local","share");process.stdout.write(path.join(base,"opencode"));';

const MKDIR_700_SCRIPT =
  'require("node:fs").mkdirSync(process.argv[1],{recursive:true,mode:0o700});';

const CHECK_PATH_EXISTS_SCRIPT =
  'const fs=require("node:fs");try{fs.lstatSync(process.argv[1]);process.stdout.write("exists");}catch(e){if(e&&(e.code==="ENOENT"||e.code==="ENOTDIR")){process.stdout.write("missing");process.exit(0);}process.stderr.write(String(e&&e.message||e));process.exit(1);}';

const GEMINI_AUTH_SETTINGS_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
const file = process.argv[1];
let data = {};
let exists = false;
let target = file;
let mode = 0o600;
let raw = null;
try {
  let lst = null;
  try {
    lst = fs.lstatSync(file);
  } catch (e) {
    if (!e || e.code !== "ENOENT") throw e;
  }
  if (lst) {
    if (lst.isSymbolicLink()) {
      let st;
      try {
        st = fs.statSync(file);
      } catch (e) {
        if (e && e.code === "ENOENT") {
          process.stdout.write(JSON.stringify({ status: "warn", note: "settings.json is a dangling symlink; left untouched" }));
          process.exit(0);
        }
        throw e;
      }
      if (!st.isFile()) {
        process.stderr.write("settings.json symlink target is not a regular file");
        process.exit(1);
      }
      exists = true;
      mode = st.mode & 0o777;
      target = fs.realpathSync(file);
    } else {
      if (!lst.isFile()) {
        process.stderr.write("settings.json is not a regular file");
        process.exit(1);
      }
      exists = true;
      mode = lst.mode & 0o777;
    }
    raw = fs.readFileSync(target, "utf8");
  }
} catch (e) {
  process.stderr.write(String((e && e.message) || e));
  process.exit(1);
}
if (raw !== null) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    process.stdout.write(JSON.stringify({ status: "warn", note: "settings.json could not be parsed as JSON; left untouched" }));
    process.exit(0);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    process.stdout.write(JSON.stringify({ status: "warn", note: "settings.json is not a JSON object; left untouched" }));
    process.exit(0);
  }
  data = parsed;
}
const current = data?.security?.auth?.selectedType;
if (current === "oauth-personal") {
  process.stdout.write(JSON.stringify({ status: "unchanged" }));
  process.exit(0);
}
if (typeof current === "string" && current.length > 0) {
  process.stdout.write(JSON.stringify({ status: "warn", note: "settings.json already sets security.auth.selectedType to '" + current + "'; left untouched" }));
  process.exit(0);
}
if (!data.security || typeof data.security !== "object" || Array.isArray(data.security)) data.security = {};
if (!data.security.auth || typeof data.security.auth !== "object" || Array.isArray(data.security.auth)) data.security.auth = {};
data.security.auth.selectedType = "oauth-personal";
fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
const tmp = target + ".tmp-" + process.pid;
fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\\n", { encoding: "utf8", mode });
fs.chmodSync(tmp, mode);
fs.renameSync(tmp, target);
process.stdout.write(JSON.stringify({ status: exists ? "updated" : "created" }));
`;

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
  try {
    if (fs.statSync(path.join(full, ".git")).isDirectory()) {
      clones.push(full);
    }
  } catch {}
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
 * @param {string} targetPath
 * @returns {Promise<boolean>}
 */
async function dirExists(targetPath) {
  try {
    const info = await stat(targetPath);
    return info.isDirectory();
  } catch {
    return false;
  }
}

/**
 * @param {Context} context
 * @param {string} hostName
 * @param {Host} host
 * @returns {Promise<import("../types.mjs").LaneDriver>}
 */
async function selectRemoteHostDriver(context, hostName, host) {
  const configuredMuxes = REMOTE_MUXES.filter((mux) => Boolean(host[mux]));
  if (configuredMuxes.length === 0) {
    throw new LaneError(
      "error",
      `no remote multiplexer configured for host '${hostName}' (add rex, tuios, or herdr under hosts.${hostName})`,
    );
  }
  try {
    return await selectDriver(context, { host: hostName });
  } catch {
    for (const mux of configuredMuxes) {
      const target = host[mux];
      if (!target) continue;
      try {
        const driver = await context.driverFor(mux);
        if (await driver.available(target)) {
          return driver;
        }
      } catch {
        continue;
      }
    }
    throw new LaneError(
      "error",
      `no reachable multiplexer on '${hostName}' (${configuredMuxes.join(", ")}); run \`lane remote doctor ${hostName}\``,
    );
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
  /** @type {Array<"rex" | "tuios" | "herdr">} */
  const reachableMuxes = [];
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
        reachableMuxes.push(mux);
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

  if (reachableMuxes.length === 0) {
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

  const labelFor = (/** @type {string} */ base, /** @type {string} */ mux) =>
    reachableMuxes.length > 1 ? `${base} (${mux})` : base;

  const agentName = config.agent;
  /** @type {string | null} */
  let resolvedAgentCmd = null;
  /** @type {string | null} */
  let agentResolveErr = null;
  if (typeof agentName === "string" && agentName.trim().length > 0) {
    try {
      const launch = resolveAgent(config.agents, agentName, { env: context.env });
      resolvedAgentCmd = launch.argv[0] ?? null;
    } catch (err) {
      agentResolveErr = err instanceof Error ? err.message : String(err);
    }
  }

  for (const mux of reachableMuxes) {
    let io;
    try {
      io = await context.ioFor(hostKey, mux);
    } catch (err) {
      rows.push({
        level: "fail",
        label: labelFor("io", mux),
        detail: err instanceof Error ? err.message : String(err),
        fix: `check ${mux} transport for '${hostKey}'`,
      });
      continue;
    }

    try {
      const gitRes = await io.exec(["git", "--version"]);
      if (gitRes.code === 0) {
        rows.push({
          level: "ok",
          label: labelFor("git", mux),
          detail: gitRes.stdout.trim() || "available",
        });
      } else {
        rows.push({
          level: "fail",
          label: labelFor("git", mux),
          detail: gitRes.stderr.trim() || `exit ${gitRes.code}`,
          fix: "install git on the host",
        });
      }
    } catch (err) {
      rows.push({
        level: "fail",
        label: labelFor("git", mux),
        detail: err instanceof Error ? err.message : String(err),
        fix: "install git on the host",
      });
    }

    try {
      const dirRes = await io.exec(["node", "-e", CHECK_DIR_SCRIPT, "--", host.projects]);
      if (dirRes.code === 0 && dirRes.stdout.trim() === "dir") {
        rows.push({ level: "ok", label: labelFor("projects", mux), detail: host.projects });
      } else {
        rows.push({
          level: "fail",
          label: labelFor("projects", mux),
          detail: `missing or not a directory (${host.projects})`,
          fix: `create '${host.projects}' on '${hostKey}'`,
        });
      }
    } catch (err) {
      rows.push({
        level: "fail",
        label: labelFor("projects", mux),
        detail: err instanceof Error ? err.message : String(err),
        fix: `create '${host.projects}' on '${hostKey}'`,
      });
    }

    if (typeof agentName === "string" && agentName.trim().length > 0) {
      if (agentResolveErr) {
        rows.push({
          level: "warn",
          label: labelFor(`agent (${agentName})`, mux),
          detail: agentResolveErr,
        });
      } else if (resolvedAgentCmd) {
        try {
          const probeArgv =
            host.os === "windows"
              ? ["where", resolvedAgentCmd]
              : ["sh", "-c", 'command -v -- "$1"', "sh", resolvedAgentCmd];
          const agentRes = await io.exec(probeArgv);
          if (agentRes.code === 0) {
            const foundPath = agentRes.stdout.trim().split(/\r?\n/)[0] || resolvedAgentCmd;
            rows.push({
              level: "ok",
              label: labelFor(`agent (${agentName})`, mux),
              detail: foundPath,
            });
          } else {
            rows.push({
              level: "warn",
              label: labelFor(`agent (${agentName})`, mux),
              detail: `'${resolvedAgentCmd}' not found on PATH`,
            });
          }
        } catch (err) {
          rows.push({
            level: "warn",
            label: labelFor(`agent (${agentName})`, mux),
            detail: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  }

  return rows;
}

/**
 * @param {Io} io
 * @param {string[]} argv
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
async function safeExec(io, argv) {
  try {
    return await io.exec(argv);
  } catch (err) {
    return {
      code: -1,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Evaluate whether an orphan worktree is safe to remove without `--force`.
 *
 * @param {Io} io
 * @param {string} cloneDir
 * @param {string} worktree
 * @param {string | null} recordedBranch
 * @param {{ originRefreshFailed?: boolean }} [opts]
 * @returns {Promise<{ action: "remove" | "keep", reasons: string[], targetBranch: string | null }>}
 */
export async function evaluateOrphanSafety(io, cloneDir, worktree, recordedBranch, opts = {}) {
  /** @type {string[]} */
  const reasons = [];
  if (opts.originRefreshFailed) {
    reasons.push("origin base could not be refreshed");
  }

  const statusRes = await safeExec(io, [
    "git",
    "-C",
    worktree,
    "status",
    "--porcelain",
    "--untracked-files=all",
  ]);
  if (statusRes.code !== 0) {
    reasons.push("git status failed");
  } else if (statusRes.stdout.trim().length > 0) {
    reasons.push("dirty working tree");
  }

  const headRes = await safeExec(io, ["git", "-C", worktree, "rev-parse", "--verify", "--quiet", "HEAD"]);
  const worktreeHead = headRes.code === 0 ? headRes.stdout.trim() : "";
  if (worktreeHead.length === 0) {
    reasons.push("worktree HEAD could not be resolved");
  }

  let mergeTargetLabel = "clone HEAD";
  let mergeTargetSha = "";
  try {
    const base = await defaultBranch(io, cloneDir);
    const originBaseRes = await safeExec(io, [
      "git",
      "-C",
      cloneDir,
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/remotes/origin/${base}`,
    ]);
    if (originBaseRes.code === 0 && originBaseRes.stdout.trim().length > 0) {
      mergeTargetSha = originBaseRes.stdout.trim();
      mergeTargetLabel = `origin/${base}`;
    }
  } catch {}

  if (mergeTargetSha.length === 0) {
    const cloneHeadRes = await safeExec(io, [
      "git",
      "-C",
      cloneDir,
      "rev-parse",
      "--verify",
      "--quiet",
      "HEAD",
    ]);
    mergeTargetSha = cloneHeadRes.code === 0 ? cloneHeadRes.stdout.trim() : "";
  }
  if (mergeTargetSha.length === 0) {
    reasons.push("clone HEAD could not be resolved");
  }

  if (worktreeHead.length > 0 && mergeTargetSha.length > 0) {
    const ancRes = await safeExec(io, [
      "git",
      "-C",
      cloneDir,
      "merge-base",
      "--is-ancestor",
      worktreeHead,
      mergeTargetSha,
    ]);
    if (ancRes.code !== 0) {
      reasons.push(`worktree HEAD is not merged into ${mergeTargetLabel}`);
    }
  }

  /** @type {string | null} */
  let checkedOutBranch = null;
  const symRes = await safeExec(io, ["git", "-C", worktree, "symbolic-ref", "-q", "HEAD"]);
  if (symRes.code === 0) {
    const sym = symRes.stdout.trim();
    if (sym.startsWith("refs/heads/")) {
      checkedOutBranch = sym.slice("refs/heads/".length);
    } else {
      reasons.push("unexpected symbolic HEAD");
    }
  } else if (symRes.code !== 1) {
    reasons.push("failed to inspect worktree HEAD");
  }

  const targetBranch = checkedOutBranch ?? recordedBranch ?? null;

  /** @type {string[]} */
  const branchesToCheck = [];
  for (const b of [checkedOutBranch, recordedBranch]) {
    if (typeof b === "string" && b.length > 0 && !branchesToCheck.includes(b)) {
      branchesToCheck.push(b);
    }
  }

  const normWt = normalizeGitPath(worktree);

  for (const branch of branchesToCheck) {
    const refRes = await safeExec(io, [
      "git",
      "-C",
      cloneDir,
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${branch}`,
    ]);
    if (refRes.code === 1) {
      continue;
    }
    if (refRes.code !== 0) {
      reasons.push(`failed to check branch '${branch}'`);
      continue;
    }

    const tipRes = await safeExec(io, [
      "git",
      "-C",
      cloneDir,
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/heads/${branch}`,
    ]);
    const tip = tipRes.code === 0 ? tipRes.stdout.trim() : "";
    if (tip.length === 0) {
      reasons.push(`branch '${branch}' tip could not be resolved`);
      continue;
    }

    if (mergeTargetSha.length > 0) {
      const tipAncRes = await safeExec(io, [
        "git",
        "-C",
        cloneDir,
        "merge-base",
        "--is-ancestor",
        tip,
        mergeTargetSha,
      ]);
      if (tipAncRes.code !== 0) {
        reasons.push(`branch '${branch}' is not merged into ${mergeTargetLabel}`);
      }
    }

    const remoteCfgRes = await safeExec(io, [
      "git",
      "-C",
      cloneDir,
      "config",
      "--get",
      `branch.${branch}.remote`,
    ]);
    if (remoteCfgRes.code === 0) {
      const upRes = await safeExec(io, [
        "git",
        "-C",
        cloneDir,
        "rev-parse",
        "--verify",
        "--quiet",
        `${branch}@{upstream}`,
      ]);
      const upSha = upRes.code === 0 ? upRes.stdout.trim() : "";
      if (upSha.length === 0) {
        reasons.push(`branch '${branch}' upstream could not be resolved`);
      } else {
        const upAncRes = await safeExec(io, [
          "git",
          "-C",
          cloneDir,
          "merge-base",
          "--is-ancestor",
          tip,
          upSha,
        ]);
        if (upAncRes.code !== 0) {
          reasons.push(`branch '${branch}' is ahead of its upstream`);
        }
      }
    } else if (remoteCfgRes.code !== 1) {
      reasons.push(`failed to inspect upstream for branch '${branch}'`);
    }

    if (branch === targetBranch) {
      try {
        const wts = await worktreeList(io, cloneDir);
        if (wts.some((wt) => normalizeGitPath(wt.path) !== normWt && wt.branch === targetBranch)) {
          reasons.push(`branch '${branch}' is checked out in another worktree`);
        }
      } catch {
        reasons.push("failed to list clone worktrees");
      }
    }
  }

  return {
    action: reasons.length === 0 ? "remove" : "keep",
    reasons,
    targetBranch,
  };
}

/**
 * @param {Io} io
 * @param {string} targetPath
 * @returns {Promise<boolean>}
 */
async function hostPathExists(io, targetPath) {
  const res = await io.exec(["node", "-e", CHECK_PATH_EXISTS_SCRIPT, "--", targetPath]);
  return res.code !== 0 || res.stdout.trim() !== "missing";
}

/**
 * @param {Context} context
 * @param {string} name
 * @param {Host} host
 * @param {Io} io
 * @param {{ force?: boolean }} [opts]
 * @returns {Promise<GcPlan>}
 */
export async function planGc(context, name, host, io, opts = {}) {
  const force = Boolean(opts.force);
  const pointers = (await listPointers(context)).filter((p) => p.host === name);
  /** @type {Map<string, Pointer>} */
  const activeByKey = new Map();
  /** @type {Pointer[]} */
  const forgottenPointers = [];

  for (const ptr of pointers) {
    const key = `${ptr.project}\0${ptr.handle}`;
    if (ptr.forgotten) {
      forgottenPointers.push(ptr);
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

  /** @type {GcOrphanEntry[]} */
  const orphans = [];
  /** @type {Set<Pointer>} */
  const matchedForgotten = new Set();
  /** @type {Set<string>} */
  const seenWorktrees = new Set();

  for (const cloneDir of cloneDirs) {
    const entries = await listLanes(io, cloneDir, { host: name });
    let refreshedOrigin = false;
    let originRefreshFailed = false;
    for (const entry of entries) {
      if (!entry.lane || entry.foreign) continue;
      const normWt = normalizeGitPath(entry.worktree);
      if (seenWorktrees.has(normWt)) continue;
      seenWorktrees.add(normWt);

      const key = `${entry.lane.project}\0${entry.lane.handle}`;
      if (activeByKey.has(key)) continue;
      const forgottenPointer =
        forgottenPointers.find(
          (ptr) =>
            ptr.project === entry.lane.project &&
            ptr.handle === entry.lane.handle &&
            normalizeGitPath(ptr.worktree) === normWt,
        ) ?? null;
      if (forgottenPointer) {
        matchedForgotten.add(forgottenPointer);
      }
      const unrelatedForgottenPointer = !forgottenPointer
        ? (forgottenPointers.find(
            (ptr) =>
              ptr.project === entry.lane.project &&
              ptr.handle === entry.lane.handle &&
              normalizeGitPath(ptr.worktree) !== normWt,
          ) ?? null)
        : null;

      /** @type {"remove" | "keep"} */
      let action;
      /** @type {string[]} */
      let reasons;
      /** @type {string | null} */
      let targetBranch;
      if (force) {
        action = "remove";
        reasons = [];
        targetBranch = entry.branch ?? entry.lane.branch ?? null;
      } else {
        if (!refreshedOrigin) {
          refreshedOrigin = true;
          try {
            const base = await defaultBranch(io, cloneDir);
            const refresh = await refreshOriginBase(io, cloneDir, base);
            originRefreshFailed = refresh.hasCachedRef && !refresh.ok;
          } catch {
            // Offline clones may have only a local branch, with no discoverable default.
            const cached = await safeExec(io, [
              "git", "-C", cloneDir, "for-each-ref", "--count=1", "--format=%(refname)", "refs/remotes/origin/",
            ]);
            originRefreshFailed = cached.code !== 0 || cached.stdout.trim().length > 0;
          }
        }
        const safety = await evaluateOrphanSafety(
          io,
          cloneDir,
          entry.worktree,
          entry.lane.branch,
          { originRefreshFailed },
        );
        action = safety.action;
        reasons = safety.reasons;
        targetBranch = safety.targetBranch;
      }

      orphans.push({
        kind: "orphan",
        cloneDir,
        lane: entry.lane,
        worktree: entry.worktree,
        branch: entry.branch,
        targetBranch,
        forgottenPointer,
        unrelatedForgottenPointer,
        action,
        reasons,
      });
    }
  }

  /** @type {Pointer[]} */
  const stalePointers = [];
  for (const ptr of forgottenPointers) {
    if (matchedForgotten.has(ptr)) continue;
    if (!(await hostPathExists(io, ptr.worktree))) {
      stalePointers.push(ptr);
    }
  }
  stalePointers.sort((a, b) =>
    a.handle < b.handle ? -1 : a.handle > b.handle ? 1 : a.worktree.localeCompare(b.worktree),
  );

  /** @type {GcStalePointerEntry[]} */
  const staleForgottenPointers = stalePointers.map((pointer) => ({
    kind: "stale-pointer",
    pointer,
    action: "remove",
    reasons: [],
  }));

  return { orphans, staleForgottenPointers };
}

/**
 * @param {Context} context
 * @returns {Promise<boolean>}
 */
async function confirmGcRemoval(context) {
  const stdin =
    /** @type {{ isTTY?: boolean, once?: Function, setEncoding?: Function, resume?: Function, pause?: Function } | null} */ (
      /** @type {Record<string, unknown>} */ (context).stdin ??
        (context.stdout === process.stdout ? process.stdin : null)
    );
  if (!stdin || !stdin.isTTY) {
    throw new LaneError(
      "error",
      "Nothing removed: pass --force to remove without asking, or --dry-run to list",
    );
  }
  context.stdout.write("Remove these? [y/N] ");
  const line = await new Promise((resolve) => {
    let buf = "";
    const onData = (/** @type {string | Buffer} */ chunk) => {
      buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        cleanup();
        resolve(buf.slice(0, nl));
      }
    };
    const onEnd = () => {
      cleanup();
      resolve(buf);
    };
    const cleanup = () => {
      if (typeof /** @type {any} */ (stdin).off === "function") {
        /** @type {any} */ (stdin).off("data", onData);
        /** @type {any} */ (stdin).off("end", onEnd);
      } else if (typeof /** @type {any} */ (stdin).removeListener === "function") {
        /** @type {any} */ (stdin).removeListener("data", onData);
        /** @type {any} */ (stdin).removeListener("end", onEnd);
      }
      if (typeof stdin.pause === "function") stdin.pause();
    };
    if (typeof /** @type {any} */ (stdin).on === "function") {
      /** @type {any} */ (stdin).on("data", onData);
      /** @type {any} */ (stdin).on("end", onEnd);
      if (typeof stdin.resume === "function") stdin.resume();
    } else {
      resolve("");
    }
  });
  return /^y(es)?$/i.test(String(line).trim());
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
        const raw = await readFile(filePath);
        if (context.stdout === process.stdout) {
          process.stdout.write(raw);
        } else {
          context.stdout.write(raw.toString("utf8"));
        }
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
    const host = requireRemoteHost(config, name);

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

    const driver = await selectRemoteHostDriver(context, name, host);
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

      let remoteDir;
      if (agent === "opencode") {
        const dirRes = await io.exec(["node", "-e", OPENCODE_REMOTE_DIR_SCRIPT]);
        const resolved = dirRes.stdout.trim();
        if (dirRes.code !== 0 || resolved.length === 0) {
          const detail = dirRes.stderr.trim() || `exit ${dirRes.code}`;
          throw new LaneError("error", `Failed to resolve opencode directory on '${name}': ${detail}`);
        }
        remoteDir = resolved;
      } else {
        const homeRes = await io.exec(["node", "-e", HOMEDIR_SCRIPT]);
        const remoteHome = homeRes.stdout.trim();
        if (homeRes.code !== 0 || remoteHome.length === 0) {
          const detail = homeRes.stderr.trim() || `exit ${homeRes.code}`;
          throw new LaneError("error", `Failed to resolve home directory on '${name}': ${detail}`);
        }
        remoteDir = joinHostPath(remoteHome, spec.remoteRelDir, io.os);
      }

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

      if (agent === "gemini" && presentFiles.includes("oauth_creds.json")) {
        const settingsPath = joinHostPath(remoteDir, "settings.json", io.os);
        const setRes = await io.exec(["node", "-e", GEMINI_AUTH_SETTINGS_SCRIPT, "--", settingsPath]);
        if (setRes.code !== 0) {
          const detail = setRes.stderr.trim() || setRes.stdout.trim() || `exit ${setRes.code}`;
          throw new LaneError(
            "error",
            `Failed to update '${settingsPath}' on '${name}': ${detail}`,
          );
        }
        if (setRes.stdout.trim()) {
          try {
            const parsed = JSON.parse(setRes.stdout.trim());
            if (parsed.status === "warn" && typeof parsed.note === "string") {
              context.stderr.write(`lane: ${parsed.note}\n`);
            }
          } catch {}
        }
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

/**
 * @param {string} project
 * @param {string} qualifier
 * @returns {boolean}
 */
function projectMatchesQualifier(project, qualifier) {
  if (project === qualifier) return true;
  const slash = project.lastIndexOf("/");
  return slash !== -1 && project.slice(slash + 1) === qualifier;
}

/**
 * @param {Lane} lane
 * @param {string} selector
 * @param {string} currentProject
 * @returns {boolean}
 */
function matchesPullSelector(lane, selector, currentProject) {
  if (lane.host === "local" || lane.project !== currentProject) return false;
  if (lane.handle === selector || lane.branch === selector) return true;
  const colon = selector.lastIndexOf(":");
  if (colon > 0) {
    const projectPart = selector.slice(0, colon);
    const namePart = selector.slice(colon + 1);
    return (
      projectMatchesQualifier(lane.project, projectPart) &&
      (lane.handle === namePart || lane.branch === namePart)
    );
  }
  return false;
}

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

    const mainRoot = await mainWorktreeRoot(context.local, context.cwd);
    const currentProject = await projectOf(context.local, mainRoot);

    /** @type {Lane | null} */
    let remoteLane = null;
    let foundLocal = false;

    try {
      const candidate = await findLane(context, handle);
      if (candidate.project !== currentProject) {
        throw new LaneError("notFound", `No remote lane '${handle}' in this repository`);
      }
      if (candidate.host !== "local") {
        remoteLane = candidate;
      } else {
        foundLocal = true;
      }
    } catch (err) {
      if (!(err instanceof LaneError && (err.kind === "notFound" || err.kind === "ambiguous"))) {
        throw err;
      }
    }

    if (!remoteLane) {
      const { lanes } = await allLanes(context, { project: currentProject, pulled: true });
      const matchingRemote = lanes.filter((l) => matchesPullSelector(l, handle, currentProject));
      if (matchingRemote.length > 1) {
        throw new LaneError("ambiguous", `Ambiguous remote lane '${handle}' in this repository`);
      }
      if (matchingRemote.length === 1) {
        remoteLane = matchingRemote[0];
      } else if (foundLocal) {
        throw new LaneError("error", `'${handle}' is already a local lane`);
      } else {
        throw new LaneError("notFound", `No remote lane '${handle}' in this repository`);
      }
    }

    const config = await context.config();

    const { worktree } = await comeHome(context, remoteLane, {
      kind: "pull",
      hooks: !noHooks,
      async land(localWorktree) {
        const candidateWorkingDir = config.location?.relDir
          ? join(localWorktree, config.location.relDir)
          : localWorktree;
        const workingDir =
          candidateWorkingDir !== localWorktree && (await dirExists(candidateWorkingDir))
            ? candidateWorkingDir
            : localWorktree;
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

        /** @type {import("../types.mjs").LaneDriver | null} */
        let localDriver = null;
        /** @type {string | null} */
        let epoch = null;
        /** @type {string | null} */
        let session = null;
        /** @type {Lane["launch"]} */
        let launch = null;
        try {
          localDriver = await selectDriver(context, { host: "local" });
          epoch = await localDriver.epoch(null);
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
          session = null;
          launch = null;
        }

        /** @type {Lane} */
        const localLane = {
          handle: remoteLane.handle,
          project: remoteLane.project,
          host: "local",
          mux: localDriver?.id ?? remoteLane.mux,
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

        try {
          await writeLane(context.local, localLane);
          await writePointer(context, localLane);
        } catch (err) {
          if (localDriver && session) {
            try {
              await localDriver.close(session);
            } catch {}
          }
          throw err;
        }
        return "landed";
      },
    });

    const landedLocal = await readLane(context.local, worktree);
    if (landedLocal && landedLocal.host === "local") {
      await writePointer(context, landedLocal);
    }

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

    const expectedHead = updatedRemote.homecoming?.head;
    if (expectedHead && (await hostPathExists(hostIo, remoteLane.worktree))) {
      const [statusRes, headRes] = await Promise.all([
        hostIo.exec([
          "git",
          "-C",
          remoteLane.worktree,
          "status",
          "--porcelain",
          "--untracked-files=all",
        ]),
        hostIo.exec(["git", "-C", remoteLane.worktree, "rev-parse", "HEAD"]),
      ]);
      const statusFailed = statusRes.code !== 0;
      const headFailed = headRes.code !== 0;
      const dirty = statusRes.code === 0 && statusRes.stdout.trim().length > 0;
      const moved = headRes.code === 0 && headRes.stdout.trim() !== expectedHead;
      if (statusFailed || headFailed || dirty || moved) {
        if (updatedRemote.homecoming?.stage !== "pulled") {
          await writeLane(hostIo, {
            ...updatedRemote,
            homecoming: {
              ...(updatedRemote.homecoming ?? {
                head: expectedHead,
                createdBranch: false,
                createdOnOrigin: false,
              }),
              stage: "pulled",
              local: worktree,
            },
          });
        }
        await removePointer(context, {
          project: remoteLane.project,
          handle: remoteLane.handle,
          host: remoteLane.host,
        });
        const shortHead = expectedHead.slice(0, 7);
        context.stderr.write(
          `lane: remote worktree '${remoteLane.handle}' on '${remoteLane.host}' changed after export. The local worktree has the work exported at ${shortHead}; the remote lane was kept at '${remoteLane.worktree}' (inspect it on '${remoteLane.host}' and remove it with \`git worktree remove --force ${remoteLane.worktree}\` once done)\n`,
        );
        return 0;
      }
    }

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
    const driver = await selectRemoteHostDriver(context, name, host);
    const io = await context.ioFor(name, driver.id);

    const plan = await planGc(context, name, host, io, { force });
    if (plan.orphans.length === 0 && plan.staleForgottenPointers.length === 0) {
      context.stdout.write(`Nothing to clean up on '${name}'.\n`);
      return 0;
    }

    context.stdout.write(`Unused on '${name}':\n`);
    for (const item of plan.orphans) {
      if (item.action === "keep") {
        context.stdout.write(
          `  lane '${item.lane.handle}' (${item.worktree}) (kept without --force: ${item.reasons.join("; ")})\n`,
        );
      } else {
        context.stdout.write(`  lane '${item.lane.handle}' (${item.worktree})\n`);
      }
    }
    for (const entry of plan.staleForgottenPointers) {
      context.stdout.write(
        `  forgotten pointer '${entry.pointer.handle}' (${entry.pointer.worktree})\n`,
      );
    }

    if (dryRun) {
      return 0;
    }

    if (!force) {
      const confirmed = await confirmGcRemoval(context);
      if (!confirmed) {
        context.stdout.write("Nothing removed.\n");
        return 0;
      }
    }

    let removed = 0;
    /** @type {string[]} */
    const errors = [];

    for (const item of plan.orphans) {
      if (item.action === "keep") {
        continue;
      }
      let branchToRemove = item.targetBranch;
      if (!force) {
        const fresh = await evaluateOrphanSafety(io, item.cloneDir, item.worktree, item.lane.branch);
        if (fresh.action === "keep") {
          context.stdout.write(
            `  lane '${item.lane.handle}' (${item.worktree}) (kept without --force: ${fresh.reasons.join("; ")})\n`,
          );
          continue;
        }
        branchToRemove = fresh.targetBranch;
      }
      const hasExtraWindows =
        Array.isArray(item.lane.extraWindows) && item.lane.extraWindows.length > 0;
      const laneForRemove =
        item.lane.session === null && !hasExtraWindows
          ? { ...item.lane, mux: driver.id }
          : item.lane;
      try {
        await removeLane(
          context,
          {
            lane: laneForRemove,
            worktree: item.worktree,
            branch: branchToRemove,
            host: name,
          },
          { hooks: false, keepBranch: false, checked: force },
        );
        if (item.unrelatedForgottenPointer) {
          await forgetPointer(context, item.unrelatedForgottenPointer);
        }
        if (item.forgottenPointer) {
          await removePointer(context, item.forgottenPointer);
        }
        removed += 1;
      } catch (err) {
        if (item.unrelatedForgottenPointer) {
          try {
            await forgetPointer(context, item.unrelatedForgottenPointer);
          } catch {}
        }
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(msg);
        context.stderr.write(`✗ ${item.lane.handle}: ${msg}\n`);
      }
    }

    for (const entry of plan.staleForgottenPointers) {
      try {
        await removePointer(context, entry.pointer);
        removed += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(msg);
        context.stderr.write(`✗ ${entry.pointer.handle}: ${msg}\n`);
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
