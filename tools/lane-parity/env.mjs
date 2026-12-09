import { spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, delimiter as PATH_DELIMITER, dirname, isAbsolute, join, resolve, sep } from "node:path";

import { assertWorkrexHostNodeRoot } from "./hosts.mjs";
import { MUX_ENV_ALLOWLIST } from "./mux.mjs";
import { assertSocketInsideDir, joinCheckedCasePath } from "./path-guard.mjs";
import {
  ALLOWED_STUB_AGENTS,
  ParityRefusalError,
  assertPrintableAsciiBuffer,
  assertSafeSendContent,
  classifyInvocation,
  formatWindowsDirectCommand,
  validateAgentConfigs,
  validatePromptFrontmatter,
} from "./policy.mjs";
import { assertProjectConfigsSafe } from "./project-config.mjs";

export const BASE_TOOL_ENV_ALLOWLIST = new Set([
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "LC_ALL",
  "PATH",
  "TMPDIR",
  "SSH_AUTH_SOCK",
  "GH_CONFIG_DIR",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_GLOBAL",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "GROK_HOME",
  "PI_CODING_AGENT_DIR",
]);

export const TOOL_ENV_ALLOWLIST = new Set([
  ...BASE_TOOL_ENV_ALLOWLIST,
  "REX_SERVER",
  "REX_SESSION",
  "REX_BLOCK",
]);

export const WINDOWS_PATHEXT = ".COM;.EXE;.BAT;.CMD";

const WINDOWS_ONLY_ENV_KEYS = Object.freeze([
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "TEMP",
  "TMP",
]);

export const WINDOWS_BASE_TOOL_ENV_ALLOWLIST = new Set([
  ...BASE_TOOL_ENV_ALLOWLIST,
  ...WINDOWS_ONLY_ENV_KEYS,
]);

export const WINDOWS_TOOL_ENV_ALLOWLIST = new Set([
  ...TOOL_ENV_ALLOWLIST,
  ...WINDOWS_ONLY_ENV_KEYS,
]);

export function allowedEnvKeysForMux(mux = "rex", { platform = process.platform } = {}) {
  if (mux === "rex") {
    return platform === "win32" ? WINDOWS_TOOL_ENV_ALLOWLIST : TOOL_ENV_ALLOWLIST;
  }
  const base = platform === "win32" ? WINDOWS_BASE_TOOL_ENV_ALLOWLIST : BASE_TOOL_ENV_ALLOWLIST;
  return new Set([...base, ...(MUX_ENV_ALLOWLIST[mux] ?? [])]);
}

export const REX_SERVER_ENV_ALLOWLIST = new Set([
  "HOME",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "GROK_HOME",
  "PI_CODING_AGENT_DIR",
  "TMPDIR",
  "REX_SERVER",
  "PATH",
  "SHELL",
  "TERM",
  "LANG",
  "LC_ALL",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_GLOBAL",
]);

export const WINDOWS_REX_SERVER_ENV_ALLOWLIST = new Set([
  ...REX_SERVER_ENV_ALLOWLIST,
  ...WINDOWS_ONLY_ENV_KEYS,
]);

const OWNED_ENV_DIRS = [
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "GROK_HOME",
  "PI_CODING_AGENT_DIR",
  "TMPDIR",
];

const INSTALLED_TOOL_BIN_NAMES = [
  "workrex",
  "workrex.exe",
  "workrex.cmd",
  "workrex.bat",
  "workrex.ps1",
  "lane",
  "lane.exe",
  "lane.cmd",
  "lane.bat",
  "lane.ps1",
];

export const ALLOWED_SYSTEM_SHELLS = new Set(["/bin/zsh", "/bin/bash", "/bin/sh"]);
const SYSTEM_PATH_DIRS = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const WINDOWS_ABS_DRIVE_RE = /^[A-Za-z]:\\/;

function defaultDirExists(dirPath) {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function normalizeWindowsDriveRoot(rawValue) {
  if (typeof rawValue !== "string" || rawValue.length === 0) return null;
  if (!WINDOWS_ABS_DRIVE_RE.test(rawValue)) return null;
  if (rawValue.includes("/") || rawValue.includes(";")) return null;
  const rest = rawValue.slice(3).replace(/\\+$/, "");
  if (rest.length === 0) return rawValue.slice(0, 3);
  const segments = rest.split("\\");
  if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) return null;
  return `${rawValue.slice(0, 3)}${rest}`;
}

function getCaseInsensitiveKey(obj, targetKey) {
  if (!obj || typeof obj !== "object") return undefined;
  if (Object.prototype.hasOwnProperty.call(obj, targetKey)) return obj[targetKey];
  const lower = targetKey.toLowerCase();
  for (const [key, val] of Object.entries(obj)) {
    if (key.toLowerCase() === lower) return val;
  }
  return undefined;
}

export function resolveWindowsSystemRoot(sourceEnv = {}, { dirExists = defaultDirExists } = {}) {
  const raw = getCaseInsensitiveKey(sourceEnv, "SYSTEMROOT");
  const normalized = normalizeWindowsDriveRoot(raw);
  if (!normalized) {
    throw new ParityRefusalError(
      "invalid-system-root",
      `Windows SYSTEMROOT must be an absolute drive path, got "${raw ?? ""}"`,
    );
  }
  if (!dirExists(normalized)) {
    throw new ParityRefusalError(
      "invalid-system-root",
      `Windows SYSTEMROOT directory does not exist: "${normalized}"`,
    );
  }
  return normalized;
}

export function getWindowsSystemShells(systemRoot) {
  const root = normalizeWindowsDriveRoot(systemRoot);
  if (!root) {
    throw new ParityRefusalError(
      "invalid-system-root",
      `Windows SYSTEMROOT must be an absolute drive path, got "${systemRoot ?? ""}"`,
    );
  }
  const base = root.endsWith("\\") ? root.slice(0, -1) : root;
  return [
    `${base}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    `${base}\\System32\\cmd.exe`,
  ];
}

export function getWindowsComspec(systemRoot) {
  return getWindowsSystemShells(systemRoot)[1];
}

export function getWindowsSystemPathDirs(systemRoot) {
  const root = normalizeWindowsDriveRoot(systemRoot);
  if (!root) {
    throw new ParityRefusalError(
      "invalid-system-root",
      `Windows SYSTEMROOT must be an absolute drive path, got "${systemRoot ?? ""}"`,
    );
  }
  const base = root.endsWith("\\") ? root.slice(0, -1) : root;
  return [
    `${base}\\System32`,
    root,
    `${base}\\System32\\Wbem`,
    `${base}\\System32\\WindowsPowerShell\\v1.0`,
  ];
}

function matchWindowsSystemShell(shell, systemRoot) {
  if (typeof shell !== "string" || shell.length === 0) return null;
  const allowed = getWindowsSystemShells(systemRoot);
  const lower = shell.toLowerCase();
  for (const candidate of allowed) {
    if (lower === candidate.toLowerCase()) return candidate;
  }
  return null;
}

export function resolveAllowedShell({ shell, platform = process.platform, systemRoot } = {}) {
  if (platform === "win32") {
    return matchWindowsSystemShell(shell, systemRoot) ?? getWindowsSystemShells(systemRoot)[0];
  }
  return typeof shell === "string" && ALLOWED_SYSTEM_SHELLS.has(shell) ? shell : "/bin/sh";
}

export function assertAllowedShell(shell, { platform = process.platform, systemRoot } = {}) {
  if (platform === "win32") {
    const matched = matchWindowsSystemShell(shell, systemRoot);
    if (!matched) {
      throw new ParityRefusalError(
        "unsafe-shell",
        `SHELL (${shell ?? ""}) must be an allowed Windows system shell (${getWindowsSystemShells(systemRoot).join(", ")})`,
      );
    }
    return matched;
  }
  if (typeof shell !== "string" || !ALLOWED_SYSTEM_SHELLS.has(shell)) {
    throw new ParityRefusalError(
      "unsafe-shell",
      `SHELL (${shell ?? ""}) must be a POSIX system shell (${[...ALLOWED_SYSTEM_SHELLS].join(", ")})`,
    );
  }
  return shell;
}

function isAbsoluteForPlatform(entry, platform = process.platform) {
  if (typeof entry !== "string" || entry.length === 0) return false;
  if (platform === "win32") {
    return WINDOWS_ABS_DRIVE_RE.test(entry) && !entry.includes("/");
  }
  return entry.startsWith("/");
}

const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46];
const MACHO_32_BE = [0xfe, 0xed, 0xfa, 0xce];
const MACHO_32_LE = [0xce, 0xfa, 0xed, 0xfe];
const MACHO_64_BE = [0xfe, 0xed, 0xfa, 0xcf];
const MACHO_64_LE = [0xcf, 0xfa, 0xed, 0xfe];
const MACHO_FAT_BE = [0xca, 0xfe, 0xba, 0xbe];
const MACHO_FAT_LE = [0xbe, 0xba, 0xfe, 0xca];
const MACHO_FAT64_BE = [0xca, 0xfe, 0xba, 0xbf];
const MACHO_FAT64_LE = [0xbf, 0xba, 0xfe, 0xca];
const PE_MZ_MAGIC = [0x4d, 0x5a];

const NATIVE_MAGICS = [
  ELF_MAGIC,
  MACHO_32_BE,
  MACHO_32_LE,
  MACHO_64_BE,
  MACHO_64_LE,
  MACHO_FAT_BE,
  MACHO_FAT_LE,
  MACHO_FAT64_BE,
  MACHO_FAT64_LE,
  PE_MZ_MAGIC,
];

export function readSourceEnv(rawEnv = process.env, { platform = process.platform } = {}) {
  const isWin = platform === "win32";
  const env = {
    HOME: rawEnv.HOME,
    USER: rawEnv.USER,
    LOGNAME: rawEnv.LOGNAME,
    SHELL: rawEnv.SHELL,
    TERM: rawEnv.TERM,
    LANG: rawEnv.LANG,
    LC_ALL: rawEnv.LC_ALL,
    PATH: isWin ? (rawEnv.PATH ?? rawEnv.Path) : rawEnv.PATH,
    SSH_AUTH_SOCK: rawEnv.SSH_AUTH_SOCK,
    GH_CONFIG_DIR: rawEnv.GH_CONFIG_DIR,
    GH_TOKEN: rawEnv.GH_TOKEN,
    GITHUB_TOKEN: rawEnv.GITHUB_TOKEN,
    GIT_CONFIG_GLOBAL: rawEnv.GIT_CONFIG_GLOBAL,
    REX_SERVER: rawEnv.REX_SERVER,
    REX_SESSION: rawEnv.REX_SESSION,
    REX_BLOCK: rawEnv.REX_BLOCK,
    XDG_CONFIG_HOME: rawEnv.XDG_CONFIG_HOME,
    XDG_RUNTIME_DIR: rawEnv.XDG_RUNTIME_DIR,
    WORKREX_NODE_ROOT: rawEnv.WORKREX_NODE_ROOT,
    HERDR_SOCKET_PATH: rawEnv.HERDR_SOCKET_PATH,
    HERDR_CONFIG_PATH: rawEnv.HERDR_CONFIG_PATH,
    HERDR_SESSION: rawEnv.HERDR_SESSION,
    HERDR_ENV: rawEnv.HERDR_ENV,
    HERDR_WORKSPACE_ID: rawEnv.HERDR_WORKSPACE_ID,
    HERDR_TAB_ID: rawEnv.HERDR_TAB_ID,
    HERDR_PANE_ID: rawEnv.HERDR_PANE_ID,
    TUIOS_SERVER: rawEnv.TUIOS_SERVER,
    TUIOS_SOCKET: rawEnv.TUIOS_SOCKET,
    TUIOS_ENV: rawEnv.TUIOS_ENV,
    TUIOS_SESSION: rawEnv.TUIOS_SESSION,
    TUIOS_PANE_ID: rawEnv.TUIOS_PANE_ID,
    TUIOS_WINDOW_ID: rawEnv.TUIOS_WINDOW_ID,
    TMUX: rawEnv.TMUX,
    TMUX_PANE: rawEnv.TMUX_PANE,
  };
  if (isWin) {
    env.SYSTEMROOT = getCaseInsensitiveKey(rawEnv, "SYSTEMROOT");
  }
  return env;
}

function canonicalPath(filePath) {
  const abs = resolve(filePath);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function isExecutableFile(filePath) {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function dirContainsInstalledTools(dir) {
  if (!dir) return false;
  for (const name of INSTALLED_TOOL_BIN_NAMES) {
    if (isExecutableFile(join(dir, name))) return true;
  }
  return false;
}

export function isWrapperScript(filePath) {
  const buf = Buffer.alloc(512);
  let bytesRead = 0;
  const fd = openSync(filePath, "r");
  try {
    bytesRead = readSync(fd, buf, 0, 512, 0);
  } finally {
    closeSync(fd);
  }

  if (bytesRead < 2) return true;
  if (buf[0] === 0x23 && buf[1] === 0x21) return true;

  for (const magic of NATIVE_MAGICS) {
    if (bytesRead >= magic.length && magic.every((b, idx) => buf[idx] === b)) {
      return false;
    }
  }
  return true;
}

export function extractBinaryFromWrapper(wrapperPath, maxHops = 5) {
  const visited = new Set();
  let current = resolve(wrapperPath);

  for (let hop = 0; hop < maxHops; hop += 1) {
    const canon = canonicalPath(current);
    if (visited.has(canon)) return null;
    visited.add(canon);

    if (!existsSync(current)) return null;
    if (!isWrapperScript(current)) return current;

    let text;
    try {
      text = readFileSync(current, "utf8");
    } catch {
      return null;
    }

    const vars = new Map();
    for (const line of text.split(/\r?\n/)) {
      const assign = line.match(
        /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(?:"(\/[^"]+)"|'(\/[^']+)'|(\/[^\s;#]+))/,
      );
      if (assign) vars.set(assign[1], assign[2] ?? assign[3] ?? assign[4]);
    }

    let nextTarget = null;
    for (const line of text.split(/\r?\n/)) {
      const execMatch = line.match(
        /^\s*exec\s+(?:-[a-zA-Z]+\s+)*(?:--\s+)?(?:"([^"]+)"|'([^']+)'|([^\s;#]+))/,
      );
      if (!execMatch) continue;
      const raw = execMatch[1] ?? execMatch[2] ?? execMatch[3];
      const varMatch = raw.match(/^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/);
      const resolved = varMatch ? vars.get(varMatch[1]) : raw;
      if (resolved && isAbsolute(resolved)) {
        nextTarget = resolved;
      }
    }

    if (!nextTarget) return null;
    current = resolve(nextTarget);
  }

  if (existsSync(current) && !isWrapperScript(current)) return current;
  return null;
}

function isInsideOrEqual(child, parent) {
  return child === parent || child.startsWith(`${parent}${sep}`);
}

function normalizeRoots(nodeRoots) {
  const normalized = [];
  for (const root of nodeRoots ?? []) {
    if (!root) continue;
    const abs = resolve(root);
    normalized.push(abs);
    const canon = canonicalPath(root);
    if (canon !== abs) normalized.push(canon);
  }
  return normalized;
}

function isWorkrexNodePathEntry(resolvedEntry, canonEntry, normalizedRoots) {
  if (
    normalizedRoots.some(
      (root) => isInsideOrEqual(resolvedEntry, root) || isInsideOrEqual(canonEntry, root),
    )
  ) {
    return true;
  }
  const posixEntry = resolvedEntry.replace(/\\/g, "/");
  return (
    posixEntry.includes("/.workrex/") ||
    posixEntry.endsWith("/.workrex") ||
    posixEntry.includes("/workrex/node") ||
    posixEntry.includes("/.workrex-node/") ||
    posixEntry.endsWith("/.workrex-node")
  );
}

export function scrubPath(rawPath, opts = {}) {
  const {
    nodeRoots = [],
    excludeInstalledTools = true,
    platform = process.platform,
    delimiter = platform === "win32" ? ";" : ":",
  } = opts;

  if (!rawPath) return "";

  const normalizedRoots = normalizeRoots(nodeRoots);

  const kept = [];
  for (const entry of rawPath.split(delimiter)) {
    if (!entry || !isAbsoluteForPlatform(entry, platform)) continue;
    const resolvedEntry = resolve(entry);
    const canonEntry = canonicalPath(entry);

    if (isWorkrexNodePathEntry(resolvedEntry, canonEntry, normalizedRoots)) {
      continue;
    }
    if (
      excludeInstalledTools &&
      (dirContainsInstalledTools(resolvedEntry) || dirContainsInstalledTools(canonEntry))
    ) {
      continue;
    }
    kept.push(entry);
  }

  return kept.join(delimiter);
}

export function isWorkrexBinaryName(filePath) {
  if (typeof filePath !== "string" || filePath.length === 0) return false;
  const rawName = basename(filePath).toLowerCase();
  const canonName = basename(canonicalPath(filePath)).toLowerCase();
  return rawName.startsWith("workrex") && canonName.startsWith("workrex");
}

export function resolveWorkrexBinary({ explicitPath, rawPath = "", nodeRoots = [] } = {}) {
  if (explicitPath) {
    const resolved = resolve(explicitPath);
    if (!isExecutableFile(resolved)) {
      throw new ParityRefusalError(
        "workrex-not-found",
        `--workrex path does not exist or is not executable: ${resolved}`,
      );
    }
    if (isWrapperScript(resolved)) {
      throw new ParityRefusalError(
        "workrex-wrapper-refused",
        `refused --workrex wrapper script; pass the real binary: ${resolved}`,
      );
    }
    if (!isWorkrexBinaryName(resolved)) {
      throw new ParityRefusalError(
        "invalid-workrex-binary",
        `refused --workrex binary whose filename does not start with "workrex": ${resolved}`,
      );
    }
    return resolved;
  }

  const searchablePath = scrubPath(rawPath, { nodeRoots, excludeInstalledTools: false });
  const entries = searchablePath.split(PATH_DELIMITER).filter(Boolean);
  let found = null;
  for (const dir of entries) {
    const candidate = join(dir, "workrex");
    if (isExecutableFile(candidate)) {
      found = resolve(candidate);
      break;
    }
  }

  if (!found) {
    throw new ParityRefusalError("workrex-not-found", "workrex binary not found on PATH");
  }

  if (!isWrapperScript(found)) {
    if (!isWorkrexBinaryName(found)) {
      throw new ParityRefusalError(
        "invalid-workrex-binary",
        `refused workrex binary whose target filename does not start with "workrex": ${found}`,
      );
    }
    return found;
  }

  const unwrapped = extractBinaryFromWrapper(found);
  if (!unwrapped || !isExecutableFile(unwrapped) || isWrapperScript(unwrapped)) {
    throw new ParityRefusalError(
      "workrex-wrapper-refused",
      `workrex on PATH is a wrapper script and could not be unwrapped to a real binary: ${found}`,
    );
  }
  const resolvedUnwrapped = resolve(unwrapped);
  if (!isWorkrexBinaryName(resolvedUnwrapped)) {
    throw new ParityRefusalError(
      "invalid-workrex-binary",
      `refused unwrapped workrex binary whose filename does not start with "workrex": ${resolvedUnwrapped}`,
    );
  }
  return resolvedUnwrapped;
}

export function resolveLaneEntry(repoRoot) {
  const path = join(resolve(repoRoot), "plugins", "pstack", "skills", "lane", "scripts", "lane.mjs");
  return { path, exists: existsSync(path) };
}

export function resolveMuxBinary({ mux = "rex", muxBin = null, sourceEnv = {} } = {}) {
  const binName = typeof mux === "string" && mux.length > 0 ? mux : "rex";
  const pathEntries = (sourceEnv.PATH ?? "").split(PATH_DELIMITER).filter(Boolean);

  if (typeof muxBin === "string" && muxBin.length > 0) {
    if (isAbsolute(muxBin) || muxBin.includes("/") || muxBin.includes("\\")) {
      const resolved = resolve(muxBin);
      return isExecutableFile(resolved) ? resolved : null;
    }
    for (const dir of pathEntries) {
      const candidate = join(dir, muxBin);
      if (isExecutableFile(candidate)) return resolve(candidate);
    }
    return null;
  }

  const binNames = process.platform === "win32" ? [`${binName}.exe`, binName] : [binName];
  for (const dir of pathEntries) {
    for (const name of binNames) {
      const candidate = join(dir, name);
      if (isExecutableFile(candidate)) return resolve(candidate);
    }
  }

  if (binName === "rex" && typeof sourceEnv.HOME === "string" && sourceEnv.HOME.length > 0) {
    const macBundle = join(
      sourceEnv.HOME,
      "Library",
      "Application Support",
      "com.superlogical.rex",
      "RexServer",
      "Versions",
      "Current",
      "Rex Server.app",
      "Contents",
      "MacOS",
      "rex",
    );
    if (isExecutableFile(macBundle)) return macBundle;
  }

  return null;
}

function formatYamlKey(key) {
  return /^[A-Za-z0-9._-]+$/.test(key) ? key : JSON.stringify(key);
}

function appendYamlValue(lines, key, value, indent) {
  const pad = " ".repeat(indent);
  const k = formatYamlKey(key);
  if (value === null || value === undefined) {
    lines.push(`${pad}${k}: null`);
    return;
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    lines.push(`${pad}${k}: ${JSON.stringify(value)}`);
    return;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      lines.push(`${pad}${k}: []`);
      return;
    }
    lines.push(`${pad}${k}:`);
    for (const item of value) {
      lines.push(`${pad}  - ${JSON.stringify(item)}`);
    }
    return;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    if (entries.length === 0) {
      lines.push(`${pad}${k}: {}`);
      return;
    }
    lines.push(`${pad}${k}:`);
    for (const [childKey, childVal] of entries) {
      appendYamlValue(lines, childKey, childVal, indent + 2);
    }
  }
}

function serializeYamlConfig({ worktreeDir, agents, hosts = null, remotes = null }) {
  const lines = [
    "auto_update_check: false",
    `worktree_dir: ${JSON.stringify(worktreeDir)}`,
    `agent: "claude"`,
    "pre_remove: []",
    "panes:",
    `  - command: "<agent>"`,
    "    focus: true",
    "agents:",
  ];
  for (const [name, entry] of Object.entries(agents)) {
    lines.push(`  ${name}:`);
    lines.push(`    type: ${JSON.stringify(entry.type)}`);
    lines.push(`    command: ${JSON.stringify(entry.command)}`);
    lines.push("    args:");
    for (const arg of entry.args) {
      lines.push(`      - ${JSON.stringify(arg)}`);
    }
    const envEntries = Object.entries(entry.env ?? {});
    if (envEntries.length > 0) {
      lines.push("    env:");
      for (const [k, v] of envEntries) {
        lines.push(`      ${k}: ${JSON.stringify(v)}`);
      }
    }
  }
  if (hosts && typeof hosts === "object" && Object.keys(hosts).length > 0) {
    appendYamlValue(lines, "hosts", hosts, 0);
  }
  if (remotes && typeof remotes === "object" && Object.keys(remotes).length > 0) {
    appendYamlValue(lines, "remotes", remotes, 0);
  }
  return `${lines.join("\n")}\n`;
}

function escapeGitConfigString(value) {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

const RUN_GIT_IDENTITY_HEADER = [
  "[user]",
  "\tname = Parity Test",
  "\temail = parity@example.test",
  "[commit]",
  "\tgpgsign = false",
  "[core]",
  "\teditor = true",
].join("\n") + "\n";

export function buildServerGitConfig({ destPath } = {}) {
  if (typeof destPath !== "string" || destPath.length === 0) {
    throw new ParityRefusalError("invalid-git-config", "destPath is required for buildServerGitConfig");
  }
  mkdirSync(dirname(destPath), { recursive: true });
  writeFileSync(destPath, RUN_GIT_IDENTITY_HEADER, "utf8");
  return RUN_GIT_IDENTITY_HEADER;
}

export function buildRunGitConfig({ sourceEnv = {}, destPath, cwd } = {}) {
  if (typeof destPath !== "string" || destPath.length === 0) {
    throw new ParityRefusalError("invalid-git-config", "destPath is required for buildRunGitConfig");
  }

  const configDir = dirname(destPath);
  mkdirSync(configDir, { recursive: true });
  const gitCwd = typeof cwd === "string" && cwd.length > 0 ? cwd : configDir;

  let credentialBlocks = "";
  const hasGlobalSource = Boolean(
    sourceEnv.HOME || sourceEnv.XDG_CONFIG_HOME || sourceEnv.GIT_CONFIG_GLOBAL,
  );

  if (hasGlobalSource) {
    const cleanPath =
      scrubPath(sourceEnv.PATH ?? "", { excludeInstalledTools: true }) ||
      SYSTEM_PATH_DIRS.filter((d) => existsSync(d)).join(PATH_DELIMITER);

    const gitEnv = {
      PATH: cleanPath,
      GIT_CONFIG_NOSYSTEM: "1",
    };
    if (sourceEnv.HOME) gitEnv.HOME = sourceEnv.HOME;
    if (sourceEnv.XDG_CONFIG_HOME) gitEnv.XDG_CONFIG_HOME = sourceEnv.XDG_CONFIG_HOME;
    if (sourceEnv.GIT_CONFIG_GLOBAL) gitEnv.GIT_CONFIG_GLOBAL = sourceEnv.GIT_CONFIG_GLOBAL;

    const res = spawnSync(
      "git",
      ["config", "--global", "--null", "--get-regexp", "^credential(\\..+)?\\.helper$"],
      {
        cwd: gitCwd,
        env: gitEnv,
        encoding: "utf8",
        timeout: 5_000,
        killSignal: "SIGKILL",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    if (!res.error && res.status === 0 && typeof res.stdout === "string" && res.stdout.length > 0) {
      const blocks = [];
      for (const record of res.stdout.split("\0")) {
        if (!record) continue;
        const nlIdx = record.indexOf("\n");
        const key = nlIdx === -1 ? record : record.slice(0, nlIdx);
        const val = nlIdx === -1 ? "" : record.slice(nlIdx + 1);
        const match = key.match(/^credential(?:\.(.+))?\.helper$/);
        if (!match) continue;
        const scope = match[1];
        if (/[\r\n\0]/.test(val) || (scope && /[\r\n\0]/.test(scope))) continue;

        const header = scope
          ? `[credential "${escapeGitConfigString(scope)}"]`
          : "[credential]";
        const line =
          val.length === 0
            ? "\thelper ="
            : `\thelper = "${escapeGitConfigString(val)}"`;
        blocks.push(`${header}\n${line}\n`);
      }
      credentialBlocks = blocks.join("");
    }
  }

  const output = `${RUN_GIT_IDENTITY_HEADER}${credentialBlocks}`;
  mkdirSync(dirname(destPath), { recursive: true });
  writeFileSync(destPath, output, "utf8");
  return output;
}

const STUB_AGENT_SPECS = Object.freeze([
  { name: "claude", type: "claude", dirEnvKey: "CLAUDE_CONFIG_DIR", dirVal: ".lane-parity-agent/claude", extraArgs: [] },
  { name: "codex", type: "codex", dirEnvKey: "CODEX_HOME", dirVal: ".lane-parity-agent/codex", extraArgs: ["--no-daemon"] },
  { name: "grok", type: "grok", dirEnvKey: "GROK_HOME", dirVal: ".lane-parity-agent/grok", extraArgs: [] },
  { name: "muse", type: "muse", dirEnvKey: "XDG_CONFIG_HOME", dirVal: ".lane-parity-agent/muse", extraArgs: [] },
  { name: "stub", type: "claude", dirEnvKey: "CLAUDE_CONFIG_DIR", dirVal: ".lane-parity-agent/stub", extraArgs: [] },
]);

function buildStubAgents({ nodePath, stubPath, target }) {
  const agents = {};
  for (const spec of STUB_AGENT_SPECS) {
    if (target === "windows") {
      agents[spec.name] = {
        type: spec.type,
        command: formatWindowsDirectCommand(nodePath),
        args: [stubPath, "--agent", spec.name, ...spec.extraArgs, "--"],
        env: { [spec.dirEnvKey]: spec.dirVal },
      };
    } else {
      agents[spec.name] = {
        type: spec.type,
        command: "exec",
        args: [
          "env",
          `${spec.dirEnvKey}=${spec.dirVal}`,
          nodePath,
          stubPath,
          "--agent",
          spec.name,
          ...spec.extraArgs,
          "--",
        ],
        env: {},
      };
    }
  }
  return agents;
}

export function buildToolConfigs({
  xdgConfigHome,
  stubPath,
  nodePath,
  worktreeDir,
  sourceEnv = {},
  laneHosts = null,
  workrexRemotes = null,
  laneTarget = "posix",
}) {
  const workrexAgents = buildStubAgents({ nodePath, stubPath, target: "posix" });
  validateAgentConfigs(workrexAgents, { stubPath, nodePath, target: "posix" });

  const laneAgents =
    laneTarget === "windows"
      ? buildStubAgents({ nodePath, stubPath, target: "windows" })
      : workrexAgents;
  if (laneTarget !== "posix") {
    validateAgentConfigs(laneAgents, { stubPath, nodePath, target: laneTarget });
  }

  const workrexYamlText = serializeYamlConfig({
    worktreeDir,
    agents: workrexAgents,
    remotes: workrexRemotes,
  });
  const laneYamlText = serializeYamlConfig({
    worktreeDir,
    agents: laneAgents,
    hosts: laneHosts,
  });
  const workrexDir = join(xdgConfigHome, "workrex");
  const laneDir = join(xdgConfigHome, "lane");
  mkdirSync(workrexDir, { recursive: true });
  mkdirSync(laneDir, { recursive: true });

  const workrexConfig = join(workrexDir, "config.yaml");
  const laneConfig = join(laneDir, "config.yaml");
  const gitConfig = join(xdgConfigHome, "gitconfig");
  writeFileSync(workrexConfig, workrexYamlText, "utf8");
  writeFileSync(laneConfig, laneYamlText, "utf8");
  buildRunGitConfig({ sourceEnv, destPath: gitConfig, cwd: xdgConfigHome });

  return { workrexConfig, laneConfig, gitConfig, agents: workrexAgents, laneAgents };
}

export const WINDOWS_REX_PIPE_URL_PREFIX = "npipe:////./pipe/";
export const WINDOWS_REX_PIPE_NAME_PREFIX = "lane-parity-";
const WINDOWS_REX_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function buildWindowsRexPipeAddress(runId) {
  if (typeof runId !== "string" || !WINDOWS_REX_RUN_ID_RE.test(runId)) {
    throw new ParityRefusalError(
      "invalid-rex-server",
      `Windows Rex run id must match ${WINDOWS_REX_RUN_ID_RE}, got "${runId ?? ""}"`,
    );
  }
  return `${WINDOWS_REX_PIPE_URL_PREFIX}${WINDOWS_REX_PIPE_NAME_PREFIX}${runId}`;
}

export function assertWindowsRexPipeAddress(server, runId) {
  const expected = buildWindowsRexPipeAddress(runId);
  if (typeof server !== "string" || server.length === 0) {
    throw new ParityRefusalError(
      "invalid-rex-server",
      `Windows Rex server address must be a run-owned ${WINDOWS_REX_PIPE_URL_PREFIX} named pipe, got ""`,
    );
  }
  if (!server.startsWith(WINDOWS_REX_PIPE_URL_PREFIX)) {
    throw new ParityRefusalError(
      "invalid-rex-server",
      `Windows Rex server address must start with ${WINDOWS_REX_PIPE_URL_PREFIX}, got "${server}"`,
    );
  }
  const pipeName = server.slice(WINDOWS_REX_PIPE_URL_PREFIX.length);
  if (pipeName.toLowerCase().startsWith("rex-")) {
    throw new ParityRefusalError(
      "invalid-rex-server",
      `Windows Rex server pipe name must not start with "rex-": "${pipeName}"`,
    );
  }
  if (server !== expected) {
    throw new ParityRefusalError(
      "invalid-rex-server",
      `Windows Rex server address must be "${expected}", got "${server}"`,
    );
  }
  return server;
}

export function buildRexServerEnv({
  serverDirs,
  rexServer,
  sourceEnv = {},
  platform = process.platform,
  runId,
  dirExists = defaultDirExists,
}) {
  const required = ["home", "config", "state", "cache", "claude", "codex", "grok", "pi", "tmp"];
  for (const key of required) {
    if (!serverDirs || typeof serverDirs[key] !== "string" || !isAbsolute(serverDirs[key])) {
      throw new ParityRefusalError(
        "invalid-server-dir",
        `Rex server directory "${key}" must be an absolute path created by this run`,
      );
    }
  }
  const isWin = platform === "win32";
  let systemRoot = null;
  if (isWin) {
    assertWindowsRexPipeAddress(rexServer, runId);
    systemRoot = resolveWindowsSystemRoot(sourceEnv, { dirExists });
  } else if (typeof rexServer !== "string" || !rexServer.startsWith("unix://")) {
    throw new ParityRefusalError(
      "invalid-rex-server",
      `Rex server address must be a unix:// socket path, got "${rexServer ?? ""}"`,
    );
  }

  const pathDelimiter = isWin ? ";" : ":";
  const systemPathDirs = (isWin ? getWindowsSystemPathDirs(systemRoot) : SYSTEM_PATH_DIRS).filter(
    (dir) => (isWin ? dirExists(dir) : existsSync(dir)) && !dirContainsInstalledTools(dir),
  );
  const shell = resolveAllowedShell({
    shell: sourceEnv.SHELL,
    platform,
    systemRoot,
  });

  const env = {
    HOME: serverDirs.home,
    XDG_CONFIG_HOME: serverDirs.config,
    XDG_STATE_HOME: serverDirs.state,
    XDG_CACHE_HOME: serverDirs.cache,
    CLAUDE_CONFIG_DIR: serverDirs.claude,
    CODEX_HOME: serverDirs.codex,
    GROK_HOME: serverDirs.grok,
    PI_CODING_AGENT_DIR: serverDirs.pi,
    TMPDIR: serverDirs.tmp,
    REX_SERVER: rexServer,
    PATH: systemPathDirs.join(pathDelimiter),
    SHELL: shell,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(serverDirs.config, "gitconfig"),
  };

  if (isWin) {
    env.SYSTEMROOT = systemRoot;
    env.WINDIR = systemRoot;
    env.COMSPEC = getWindowsComspec(systemRoot);
    env.PATHEXT = WINDOWS_PATHEXT;
    env.TEMP = serverDirs.tmp;
    env.TMP = serverDirs.tmp;
  }

  for (const key of ["TERM", "LANG", "LC_ALL"]) {
    if (typeof sourceEnv[key] === "string" && sourceEnv[key].length > 0) {
      env[key] = sourceEnv[key];
    }
  }

  return env;
}

export function buildToolEnv({
  runDirs,
  sourceEnv = {},
  mux = "rex",
  muxEnv = {},
  rexServer,
  rexSession,
  rexBlock,
  nodeRoots = [],
  rexBinDir = null,
  rexBin = null,
  muxBin = null,
  platform = process.platform,
  dirExists = defaultDirExists,
}) {
  const isWin = platform === "win32";
  const systemRoot = isWin ? resolveWindowsSystemRoot(sourceEnv, { dirExists }) : null;
  const pathDelimiter = isWin ? ";" : ":";

  const allRoots = [
    ...nodeRoots,
    ...(sourceEnv.WORKREX_NODE_ROOT ? [sourceEnv.WORKREX_NODE_ROOT] : []),
  ];
  const normalizedRoots = normalizeRoots(allRoots);

  const xdgConfigFromSource =
    typeof sourceEnv.XDG_CONFIG_HOME === "string" && isAbsolute(sourceEnv.XDG_CONFIG_HOME)
      ? sourceEnv.XDG_CONFIG_HOME
      : undefined;
  const ghConfigDir =
    sourceEnv.GH_CONFIG_DIR ||
    (xdgConfigFromSource ? join(xdgConfigFromSource, "gh") : undefined) ||
    (sourceEnv.HOME ? join(sourceEnv.HOME, ".config", "gh") : undefined);

  const env = {};
  const passthroughKeys = [
    "HOME",
    "USER",
    "LOGNAME",
    "TERM",
    "LANG",
    "LC_ALL",
    "SSH_AUTH_SOCK",
    "GH_TOKEN",
    "GITHUB_TOKEN",
  ];
  for (const key of passthroughKeys) {
    if (sourceEnv[key] !== undefined && sourceEnv[key] !== "") {
      env[key] = sourceEnv[key];
    }
  }
  env.SHELL = resolveAllowedShell({
    shell: sourceEnv.SHELL,
    platform,
    systemRoot,
  });

  let pathEntries = scrubPath(sourceEnv.PATH ?? "", {
    nodeRoots: allRoots,
    excludeInstalledTools: true,
    platform,
    delimiter: pathDelimiter,
  })
    .split(pathDelimiter)
    .filter(Boolean);

  let effectiveMuxBin = null;
  let effectiveMuxBinDir = null;
  if (mux === "rex") {
    const explicitBin = muxBin ?? rexBin;
    effectiveMuxBin = explicitBin
      ? resolve(explicitBin)
      : rexBinDir
        ? join(resolve(rexBinDir), "rex")
        : null;
    effectiveMuxBinDir = rexBinDir && !explicitBin
      ? resolve(rexBinDir)
      : effectiveMuxBin
        ? dirname(effectiveMuxBin)
        : null;
  } else {
    const resolvedBin = muxBin
      ? resolve(muxBin)
      : resolveMuxBinary({ mux, sourceEnv });
    effectiveMuxBin = resolvedBin;
    effectiveMuxBinDir = effectiveMuxBin ? dirname(effectiveMuxBin) : null;
  }

  const runBinDir =
    mux === "rex"
      ? (runDirs?.rexBin ?? runDirs?.muxBin ?? null)
      : (runDirs?.muxBin ?? runDirs?.rexBin ?? null);

  if (runBinDir) {
    mkdirSync(runBinDir, { recursive: true });
    const execShimPath = join(runBinDir, "exec");
    writeFileSync(execShimPath, '#!/bin/sh\nexec "$@"\n', "utf8");
    chmodSync(execShimPath, 0o755);
  }

  const explicitBinOverride = Boolean(muxBin || (mux === "rex" && rexBin));
  if (effectiveMuxBinDir) {
    const canonMuxDir = canonicalPath(effectiveMuxBinDir);
    const existingIdx = pathEntries.findIndex((entry) => {
      const r = resolve(entry);
      const c = canonicalPath(entry);
      return r === effectiveMuxBinDir || c === canonMuxDir;
    });
    const linkName =
      process.platform === "win32" && effectiveMuxBin?.toLowerCase().endsWith(".exe")
        ? `${mux}.exe`
        : mux;
    const isSameBinSlot = (linkPath, targetPath) =>
      resolve(linkPath) === resolve(targetPath) ||
      (canonicalPath(dirname(linkPath)) === canonicalPath(dirname(targetPath)) &&
        basename(linkPath) === basename(targetPath));
    const linkMuxBinary = () => {
      if (!runBinDir || !effectiveMuxBin || !existsSync(effectiveMuxBin)) return false;
      mkdirSync(runBinDir, { recursive: true });
      const linkPath = join(runBinDir, linkName);
      if (isSameBinSlot(linkPath, effectiveMuxBin)) return true;
      rmSync(linkPath, { force: true });
      symlinkSync(effectiveMuxBin, linkPath);
      return true;
    };

    if (existingIdx !== -1) {
      const shadowNames =
        process.platform === "win32"
          ? [...new Set([`${mux}.exe`, mux, linkName])]
          : [linkName];
      const shadowedEarlier =
        existingIdx > 0 &&
        pathEntries
          .slice(0, existingIdx)
          .some((entry) => shadowNames.some((name) => isExecutableFile(join(entry, name))));
      if (explicitBinOverride && (shadowedEarlier || basename(effectiveMuxBin ?? "") !== linkName)) {
        linkMuxBinary();
      } else if (runBinDir) {
        const linkPath = join(runBinDir, linkName);
        if (!effectiveMuxBin || !isSameBinSlot(linkPath, effectiveMuxBin)) {
          rmSync(linkPath, { force: true });
        }
      }
    } else {
      const forbiddenNode = isWorkrexNodePathEntry(effectiveMuxBinDir, canonMuxDir, normalizedRoots);
      const hasTools =
        dirContainsInstalledTools(effectiveMuxBinDir) || dirContainsInstalledTools(canonMuxDir);

      if (!linkMuxBinary() && !runBinDir && !forbiddenNode && !hasTools) {
        pathEntries.push(effectiveMuxBinDir);
      }
    }
  }

  if (runBinDir) {
    const resolvedRunBin = resolve(runBinDir);
    const canonRunBin = canonicalPath(runBinDir);
    pathEntries = pathEntries.filter((entry) => {
      const r = resolve(entry);
      const c = canonicalPath(entry);
      return r !== resolvedRunBin && c !== canonRunBin;
    });
    pathEntries.unshift(runBinDir);
  }

  env.PATH = pathEntries.join(pathDelimiter);
  if (ghConfigDir) env.GH_CONFIG_DIR = ghConfigDir;

  if (mux === "rex") {
    if (rexServer) env.REX_SERVER = rexServer;
    if (rexSession) env.REX_SESSION = rexSession;
    if (rexBlock) env.REX_BLOCK = rexBlock;
  } else {
    const muxKeys = new Set(MUX_ENV_ALLOWLIST[mux] ?? []);
    for (const [k, v] of Object.entries(muxEnv ?? {})) {
      if (muxKeys.has(k) && typeof v === "string" && v.length > 0) {
        env[k] = v;
      }
    }
  }

  env.XDG_CONFIG_HOME = runDirs.config;
  env.XDG_STATE_HOME = runDirs.state;
  env.XDG_CACHE_HOME = runDirs.cache;
  env.CLAUDE_CONFIG_DIR = runDirs.claude;
  env.CODEX_HOME = runDirs.codex;
  env.GROK_HOME = runDirs.grok;
  env.PI_CODING_AGENT_DIR = runDirs.pi;
  env.TMPDIR = runDirs.tmp;
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = join(runDirs.config, "gitconfig");

  if (isWin) {
    env.SYSTEMROOT = systemRoot;
    env.WINDIR = systemRoot;
    env.COMSPEC = getWindowsComspec(systemRoot);
    env.PATHEXT = WINDOWS_PATHEXT;
    env.TEMP = runDirs.tmp;
    env.TMP = runDirs.tmp;
  }

  return env;
}

export function assertLaunchGuard({
  tool,
  binaryPath,
  argv,
  cwd,
  env,
  runCtx,
  skipBinaryCheck = false,
}) {
  const mux = runCtx?.mux ?? "rex";
  if (tool === "workrex" && mux !== "rex") {
    throw new ParityRefusalError(
      "workrex-requires-rex",
      `refused to start workrex under mux "${mux}" (workrex runs only under rex)`,
    );
  }

  if (typeof binaryPath !== "string" || !isAbsolute(binaryPath)) {
    throw new ParityRefusalError(
      "non-absolute-binary",
      `tool "${tool}" must be started by an absolute path, got "${binaryPath ?? ""}"`,
    );
  }
  if (tool === "workrex" && !skipBinaryCheck) {
    if (!existsSync(binaryPath) || isWrapperScript(binaryPath)) {
      throw new ParityRefusalError(
        "workrex-wrapper-refused",
        `refused to start workrex from non-binary or wrapper path: ${binaryPath}`,
      );
    }
    if (!isWorkrexBinaryName(binaryPath)) {
      throw new ParityRefusalError(
        "invalid-workrex-binary",
        `refused to start workrex from binary whose filename does not start with "workrex": ${binaryPath}`,
      );
    }
  }

  const repoReal = runCtx?.repoDirReal ?? (runCtx?.repoDir ? canonicalPath(runCtx.repoDir) : null);
  if (!cwd || !repoReal || canonicalPath(cwd) !== repoReal) {
    throw new ParityRefusalError(
      "invalid-cwd",
      `tool "${tool}" cwd must be the run's temp repository`,
    );
  }

  const rootCanon = canonicalPath(runCtx.runRoot);
  const ownedCanon = new Set((runCtx.ownedDirs ?? []).map((d) => canonicalPath(d)));

  for (const dirKey of OWNED_ENV_DIRS) {
    const val = env?.[dirKey];
    if (typeof val !== "string" || !isAbsolute(val)) {
      throw new ParityRefusalError(
        "unowned-dir",
        `${dirKey} must be an absolute directory created by this run`,
      );
    }
    const canonVal = canonicalPath(val);
    if (!ownedCanon.has(canonVal) || !isInsideOrEqual(canonVal, rootCanon)) {
      throw new ParityRefusalError(
        "unowned-dir",
        `${dirKey} (${val}) is not a directory owned by this parity run`,
      );
    }
  }

  const expectedConfig = join(env.XDG_CONFIG_HOME, tool, "config.yaml");
  let configIsFile = false;
  try {
    configIsFile = statSync(expectedConfig).isFile();
  } catch {
    configIsFile = false;
  }
  if (!configIsFile) {
    throw new ParityRefusalError(
      "missing-tool-config",
      `run config file missing for "${tool}": ${expectedConfig}`,
    );
  }

  if (env.GIT_CONFIG_NOSYSTEM !== "1") {
    throw new ParityRefusalError(
      "invalid-git-config",
      "GIT_CONFIG_NOSYSTEM must be \"1\" in tool environment",
    );
  }
  const gitGlobalPath = env.GIT_CONFIG_GLOBAL;
  if (typeof gitGlobalPath !== "string" || !isAbsolute(gitGlobalPath)) {
    throw new ParityRefusalError(
      "invalid-git-config",
      "GIT_CONFIG_GLOBAL must be an absolute file owned by this parity run",
    );
  }
  const canonGitGlobal = canonicalPath(gitGlobalPath);
  let gitGlobalIsFile = false;
  try {
    gitGlobalIsFile = statSync(gitGlobalPath).isFile();
  } catch {
    gitGlobalIsFile = false;
  }
  if (!gitGlobalIsFile || !isInsideOrEqual(canonGitGlobal, rootCanon)) {
    throw new ParityRefusalError(
      "invalid-git-config",
      `GIT_CONFIG_GLOBAL (${gitGlobalPath}) must be a file owned by this parity run`,
    );
  }

  const platform = runCtx?.platform ?? process.platform;
  const isWin = platform === "win32";
  const allowedEnvKeys = allowedEnvKeysForMux(mux, { platform });
  for (const key of Object.keys(env ?? {})) {
    if (key.startsWith("WORKREX_")) {
      throw new ParityRefusalError(
        "forbidden-env-key",
        `WORKREX_* variable "${key}" is forbidden in tool environment`,
      );
    }
    if (mux !== "rex" && key.startsWith("REX_")) {
      throw new ParityRefusalError(
        "forbidden-env-key",
        `REX_* variable "${key}" is forbidden when running under mux "${mux}"`,
      );
    }
    if (!allowedEnvKeys.has(key)) {
      throw new ParityRefusalError(
        "unallowlisted-env-key",
        `environment variable "${key}" is outside ${mux === "rex" ? "TOOL_ENV_ALLOWLIST" : `allowed env keys for mux "${mux}"`}`,
      );
    }
  }

  if (isWin) {
    const systemRoot = resolveWindowsSystemRoot(env, {
      dirExists: runCtx?.dirExists ?? defaultDirExists,
    });
    assertAllowedShell(env?.SHELL, { platform: "win32", systemRoot });
    if (typeof env?.WINDIR !== "string" || env.WINDIR.toLowerCase() !== systemRoot.toLowerCase()) {
      throw new ParityRefusalError(
        "invalid-win-env",
        `WINDIR (${env?.WINDIR ?? ""}) must match SYSTEMROOT (${systemRoot})`,
      );
    }
    const expectedComspec = getWindowsComspec(systemRoot);
    if (
      typeof env?.COMSPEC !== "string" ||
      env.COMSPEC.toLowerCase() !== expectedComspec.toLowerCase()
    ) {
      throw new ParityRefusalError(
        "invalid-win-env",
        `COMSPEC (${env?.COMSPEC ?? ""}) must be ${expectedComspec}`,
      );
    }
    if (env?.PATHEXT !== WINDOWS_PATHEXT) {
      throw new ParityRefusalError(
        "invalid-win-env",
        `PATHEXT (${env?.PATHEXT ?? ""}) must be ${WINDOWS_PATHEXT}`,
      );
    }
    for (const dirKey of ["TEMP", "TMP"]) {
      const val = env?.[dirKey];
      if (typeof val !== "string" || !isAbsolute(val)) {
        throw new ParityRefusalError(
          "unowned-dir",
          `${dirKey} must be an absolute directory created by this run`,
        );
      }
      const canonVal = canonicalPath(val);
      if (!ownedCanon.has(canonVal) || !isInsideOrEqual(canonVal, rootCanon)) {
        throw new ParityRefusalError(
          "unowned-dir",
          `${dirKey} (${val}) is not a directory owned by this parity run`,
        );
      }
    }
  } else {
    assertAllowedShell(env?.SHELL, { platform });
  }

  if (mux === "rex") {
    const rexServer = env?.REX_SERVER;
    if (isWin) {
      assertWindowsRexPipeAddress(rexServer, runCtx.rexRunId ?? runCtx.runPrefix);
      if (runCtx.rexServer && rexServer !== runCtx.rexServer) {
        throw new ParityRefusalError(
          "invalid-rex-server",
          `REX_SERVER (${rexServer}) does not match the run's isolated Rex server (${runCtx.rexServer})`,
        );
      }
    } else {
      if (typeof rexServer !== "string" || !rexServer.startsWith("unix://")) {
        throw new ParityRefusalError(
          "invalid-rex-server",
          `REX_SERVER must be a run-owned unix:// socket address, got "${rexServer ?? ""}"`,
        );
      }
      if (runCtx.rexServer && rexServer !== runCtx.rexServer) {
        throw new ParityRefusalError(
          "invalid-rex-server",
          `REX_SERVER (${rexServer}) does not match the run's isolated Rex server (${runCtx.rexServer})`,
        );
      }
      const socketPath = rexServer.slice("unix://".length);
      if (!isAbsolute(socketPath)) {
        throw new ParityRefusalError(
          "invalid-rex-server",
          `REX_SERVER socket path must be absolute: "${socketPath}"`,
        );
      }
      const allowedSocketRoot = runCtx.socketDir ?? runCtx.runRoot;
      assertSocketInsideDir(socketPath, allowedSocketRoot, "invalid-rex-server");
    }

    if (typeof runCtx.isRexServerRunning !== "function" || !runCtx.isRexServerRunning()) {
      throw new ParityRefusalError(
        "rex-server-not-running",
        "refused to start tool because the run's isolated Rex server is not running",
      );
    }
  } else {
    if (typeof runCtx.isDriverSessionActive !== "function" || !runCtx.isDriverSessionActive()) {
      throw new ParityRefusalError(
        "driver-session-not-active",
        `refused to start tool because the run's "${mux}" session is not active`,
      );
    }
  }

  const normalizedRoots = normalizeRoots(runCtx.nodeRoots ?? []);
  const rawEnvPath = env.PATH;
  if (typeof rawEnvPath !== "string" || rawEnvPath.length === 0) {
    throw new ParityRefusalError(
      "forbidden-path-entry",
      "PATH must be a non-empty list of absolute directories",
    );
  }
  const pathDelimiter = isWin ? ";" : ":";
  for (const entry of rawEnvPath.split(pathDelimiter)) {
    if (entry.length === 0 || !isAbsoluteForPlatform(entry, platform)) {
      throw new ParityRefusalError(
        "forbidden-path-entry",
        `PATH entry "${entry}" must be a non-empty absolute directory`,
      );
    }
    const resolvedEntry = resolve(entry);
    const canonEntry = canonicalPath(entry);
    if (isWorkrexNodePathEntry(resolvedEntry, canonEntry, normalizedRoots)) {
      throw new ParityRefusalError(
        "forbidden-path-entry",
        `PATH entry "${entry}" is inside a Workrex node root`,
      );
    }
    if (dirContainsInstalledTools(resolvedEntry) || dirContainsInstalledTools(canonEntry)) {
      throw new ParityRefusalError(
        "forbidden-path-entry",
        `PATH entry "${entry}" contains an installed workrex or lane executable`,
      );
    }
  }

  if (mux === "rex") {
    if (!env.REX_SESSION || !env.REX_BLOCK) {
      throw new ParityRefusalError(
        "missing-rex-identity",
        "REX_SESSION and REX_BLOCK must point to the run's dedicated pane",
      );
    }
    if (runCtx.callerRexSession && env.REX_SESSION === runCtx.callerRexSession) {
      throw new ParityRefusalError(
        "caller-rex-leak",
        "refused to pass caller's REX_SESSION to tool",
      );
    }
    if (runCtx.callerRexBlock && env.REX_BLOCK === runCtx.callerRexBlock) {
      throw new ParityRefusalError(
        "caller-rex-leak",
        "refused to pass caller's REX_BLOCK to tool",
      );
    }
    if (runCtx.activeRexSession && env.REX_SESSION !== runCtx.activeRexSession) {
      throw new ParityRefusalError(
        "wrong-rex-identity",
        "REX_SESSION does not match the run's dedicated session",
      );
    }
    if (runCtx.activeRexBlock && env.REX_BLOCK !== runCtx.activeRexBlock) {
      throw new ParityRefusalError(
        "wrong-rex-identity",
        "REX_BLOCK does not match the case's dedicated pane",
      );
    }
  } else if (mux === "herdr") {
    if (runCtx.callerHerdrPane && env.HERDR_PANE_ID === runCtx.callerHerdrPane) {
      throw new ParityRefusalError(
        "caller-mux-leak",
        "refused to pass caller's HERDR_PANE_ID to tool",
      );
    }
    if (runCtx.callerHerdrWorkspace && env.HERDR_WORKSPACE_ID === runCtx.callerHerdrWorkspace) {
      throw new ParityRefusalError(
        "caller-mux-leak",
        "refused to pass caller's HERDR_WORKSPACE_ID to tool",
      );
    }
    if (runCtx.callerHerdrTab && env.HERDR_TAB_ID === runCtx.callerHerdrTab) {
      throw new ParityRefusalError(
        "caller-mux-leak",
        "refused to pass caller's HERDR_TAB_ID to tool",
      );
    }
  } else if (mux === "tuios") {
    if (runCtx.callerTuiosPane && env.TUIOS_PANE_ID === runCtx.callerTuiosPane) {
      throw new ParityRefusalError(
        "caller-mux-leak",
        "refused to pass caller's TUIOS_PANE_ID to tool",
      );
    }
    if (runCtx.callerTuiosSession && env.TUIOS_SESSION === runCtx.callerTuiosSession) {
      throw new ParityRefusalError(
        "caller-mux-leak",
        "refused to pass caller's TUIOS_SESSION to tool",
      );
    }
    if (runCtx.callerTuiosWindow && env.TUIOS_WINDOW_ID === runCtx.callerTuiosWindow) {
      throw new ParityRefusalError(
        "caller-mux-leak",
        "refused to pass caller's TUIOS_WINDOW_ID to tool",
      );
    }
  } else if (mux === "tmux") {
    if (runCtx.callerTmuxPane && env.TMUX_PANE === runCtx.callerTmuxPane) {
      throw new ParityRefusalError(
        "caller-mux-leak",
        "refused to pass caller's TMUX_PANE to tool",
      );
    }
  }

  if (tool === "workrex" && runCtx.hostMode) {
    assertWorkrexHostNodeRoot({
      workrexConfigPath: expectedConfig,
      hostName: runCtx.hostName,
      expectedNodeRoot: runCtx.expectedWorkrexNodeRoot,
      operatorNodeRoot: runCtx.operatorNodeRoot,
      runPrefix: runCtx.runPrefix,
    });
    if (Buffer.byteLength(env.XDG_STATE_HOME, "utf8") > 64) {
      throw new ParityRefusalError(
        "state-path-too-long",
        `XDG_STATE_HOME (${Buffer.byteLength(env.XDG_STATE_HOME, "utf8")} bytes) exceeds 64-byte SSH ControlPath safety limit`,
      );
    }
  }

  const classification = classifyInvocation(argv, {
    allowedAgents: runCtx.allowedAgents ?? ALLOWED_STUB_AGENTS,
    nodePath: runCtx.nodePath,
    stubPath: runCtx.stubPath,
    programHooks: runCtx.programHooks,
  });
  if (classification.kind === "refuse") {
    throw new ParityRefusalError(classification.code, classification.reason);
  }
  if (tool === "workrex" && classification.kind === "lane-only") {
    throw new ParityRefusalError("workrex-lane-only-refused", classification.reason);
  }

  for (const pathOpt of classification.pathOptions ?? []) {
    const rawVal = pathOpt.value;
    const checkedTarget = joinCheckedCasePath(repoReal, rawVal, {
      errorCode: "unsafe-option-path",
      allowDotConfig: pathOpt.scope === "repo",
    });
    if (pathOpt.kind === "prompt-file" || pathOpt.kind === "send-file") {
      let isRegularFile = false;
      try {
        const st = lstatSync(checkedTarget);
        isRegularFile = !st.isSymbolicLink() && st.isFile();
      } catch {
        isRegularFile = false;
      }
      if (isRegularFile) {
        const rawBuf = readFileSync(checkedTarget);
        assertPrintableAsciiBuffer(rawBuf, rawVal, { allowNewline: true });
        if (pathOpt.kind === "prompt-file") {
          validatePromptFrontmatter(rawBuf.toString("utf8"), {
            allowedAgents: runCtx.allowedAgents ?? ALLOWED_STUB_AGENTS,
            filePath: rawVal,
          });
        } else if (pathOpt.kind === "send-file") {
          assertSafeSendContent(rawBuf.toString("utf8"), rawVal, { allowNewline: true });
        }
      }
    }
  }

  assertProjectConfigsSafe({
    repoDir: runCtx.repoDir,
    repoDirReal: repoReal,
    worktreeDir: runCtx.worktreeDir,
    worktreePaths: runCtx.worktreePaths ?? [],
    configPaths: classification.configPaths ?? [],
    layoutNames: classification.layoutNames ?? [],
    allowedAgents: runCtx.allowedAgents ?? ALLOWED_STUB_AGENTS,
    nodePath: runCtx.nodePath ?? null,
    stubPath: runCtx.stubPath ?? null,
  });
}
