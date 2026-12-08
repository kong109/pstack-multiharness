import { spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, delimiter as PATH_DELIMITER, dirname, isAbsolute, join, resolve, sep } from "node:path";

import {
  ALLOWED_STUB_AGENTS,
  ParityRefusalError,
  assertPrintableAsciiBuffer,
  classifyInvocation,
  validateAgentConfigs,
  validatePromptFrontmatter,
} from "./policy.mjs";
import { assertProjectConfigsSafe } from "./project-config.mjs";

export const TOOL_ENV_ALLOWLIST = new Set([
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
  "REX_SERVER",
  "REX_SESSION",
  "REX_BLOCK",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "GROK_HOME",
  "PI_CODING_AGENT_DIR",
]);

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

export function readSourceEnv(rawEnv = process.env) {
  return {
    HOME: rawEnv.HOME,
    USER: rawEnv.USER,
    LOGNAME: rawEnv.LOGNAME,
    SHELL: rawEnv.SHELL,
    TERM: rawEnv.TERM,
    LANG: rawEnv.LANG,
    LC_ALL: rawEnv.LC_ALL,
    PATH: rawEnv.PATH,
    SSH_AUTH_SOCK: rawEnv.SSH_AUTH_SOCK,
    GH_CONFIG_DIR: rawEnv.GH_CONFIG_DIR,
    GH_TOKEN: rawEnv.GH_TOKEN,
    GITHUB_TOKEN: rawEnv.GITHUB_TOKEN,
    GIT_CONFIG_GLOBAL: rawEnv.GIT_CONFIG_GLOBAL,
    REX_SERVER: rawEnv.REX_SERVER,
    REX_SESSION: rawEnv.REX_SESSION,
    REX_BLOCK: rawEnv.REX_BLOCK,
    XDG_CONFIG_HOME: rawEnv.XDG_CONFIG_HOME,
    WORKREX_NODE_ROOT: rawEnv.WORKREX_NODE_ROOT,
  };
}

function canonicalPath(filePath) {
  const abs = resolve(filePath);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

export function canonicalPathWithParent(filePath) {
  const abs = resolve(filePath);
  try {
    return realpathSync(abs);
  } catch {
    try {
      return join(realpathSync(dirname(abs)), basename(abs));
    } catch {
      return abs;
    }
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
    delimiter = PATH_DELIMITER,
  } = opts;

  if (!rawPath) return "";

  const normalizedRoots = normalizeRoots(nodeRoots);

  const kept = [];
  for (const entry of rawPath.split(delimiter)) {
    if (!entry) continue;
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
    return found;
  }

  const unwrapped = extractBinaryFromWrapper(found);
  if (!unwrapped || !isExecutableFile(unwrapped) || isWrapperScript(unwrapped)) {
    throw new ParityRefusalError(
      "workrex-wrapper-refused",
      `workrex on PATH is a wrapper script and could not be unwrapped to a real binary: ${found}`,
    );
  }
  return resolve(unwrapped);
}

export function resolveLaneEntry(repoRoot) {
  const path = join(resolve(repoRoot), "plugins", "pstack", "skills", "lane", "scripts", "lane.mjs");
  return { path, exists: existsSync(path) };
}

function serializeYamlConfig({ worktreeDir, agents }) {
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
  return `${lines.join("\n")}\n`;
}

export function resolveRealOptionPath(startPath) {
  let current = resolve(startPath);
  for (let hop = 0; hop < 16; hop += 1) {
    const parentCanon = canonicalPathNearestAncestor(current);
    let st;
    try {
      st = lstatSync(current);
    } catch {
      return parentCanon;
    }
    if (!st.isSymbolicLink()) {
      return canonicalPath(current);
    }
    const realParent = canonicalPath(dirname(current));
    const linkTarget = readlinkSync(current);
    current = resolve(realParent, linkTarget);
  }
  throw new ParityRefusalError("unsafe-option-path", `symlink loop resolving "${startPath}"`);
}

export function canonicalPathNearestAncestor(filePath) {
  let current = resolve(filePath);
  const tail = [];
  while (true) {
    try {
      const real = realpathSync(current);
      return tail.length > 0 ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        return tail.length > 0 ? join(current, ...tail.reverse()) : current;
      }
      tail.push(basename(current));
      current = parent;
    }
  }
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

export function buildRunGitConfig({ sourceEnv = {}, destPath } = {}) {
  if (typeof destPath !== "string" || destPath.length === 0) {
    throw new ParityRefusalError("invalid-git-config", "destPath is required for buildRunGitConfig");
  }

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

export function buildToolConfigs({ xdgConfigHome, stubPath, nodePath, worktreeDir, sourceEnv = {} }) {
  const agents = {
    claude: {
      type: "claude",
      command: "exec",
      args: ["env", "CLAUDE_CONFIG_DIR=.lane-parity-agent/claude", nodePath, stubPath, "--agent", "claude", "--"],
      env: {},
    },
    codex: {
      type: "codex",
      command: "exec",
      args: [
        "env",
        "CODEX_HOME=.lane-parity-agent/codex",
        nodePath,
        stubPath,
        "--agent",
        "codex",
        "--no-daemon",
        "--",
      ],
      env: {},
    },
    grok: {
      type: "grok",
      command: "exec",
      args: ["env", "GROK_HOME=.lane-parity-agent/grok", nodePath, stubPath, "--agent", "grok", "--"],
      env: {},
    },
    muse: {
      type: "muse",
      command: "exec",
      args: ["env", "XDG_CONFIG_HOME=.lane-parity-agent/muse", nodePath, stubPath, "--agent", "muse", "--"],
      env: {},
    },
    stub: {
      type: "claude",
      command: "exec",
      args: ["env", "CLAUDE_CONFIG_DIR=.lane-parity-agent/stub", nodePath, stubPath, "--agent", "stub", "--"],
      env: {},
    },
  };

  validateAgentConfigs(agents, { stubPath, nodePath });

  const yamlText = serializeYamlConfig({ worktreeDir, agents });
  const workrexDir = join(xdgConfigHome, "workrex");
  const laneDir = join(xdgConfigHome, "lane");
  mkdirSync(workrexDir, { recursive: true });
  mkdirSync(laneDir, { recursive: true });

  const workrexConfig = join(workrexDir, "config.yaml");
  const laneConfig = join(laneDir, "config.yaml");
  const gitConfig = join(xdgConfigHome, "gitconfig");
  writeFileSync(workrexConfig, yamlText, "utf8");
  writeFileSync(laneConfig, yamlText, "utf8");
  buildRunGitConfig({ sourceEnv, destPath: gitConfig });

  return { workrexConfig, laneConfig, gitConfig, agents };
}

export function buildRexServerEnv({ serverDirs, rexServer, sourceEnv = {} }) {
  const required = ["home", "config", "state", "cache", "claude", "codex", "grok", "pi", "tmp"];
  for (const key of required) {
    if (!serverDirs || typeof serverDirs[key] !== "string" || !isAbsolute(serverDirs[key])) {
      throw new ParityRefusalError(
        "invalid-server-dir",
        `Rex server directory "${key}" must be an absolute path created by this run`,
      );
    }
  }
  if (typeof rexServer !== "string" || !rexServer.startsWith("unix://")) {
    throw new ParityRefusalError(
      "invalid-rex-server",
      `Rex server address must be a unix:// socket path, got "${rexServer ?? ""}"`,
    );
  }

  const systemPathDirs = SYSTEM_PATH_DIRS.filter(
    (dir) => existsSync(dir) && !dirContainsInstalledTools(dir),
  );
  const shell =
    typeof sourceEnv.SHELL === "string" && ALLOWED_SYSTEM_SHELLS.has(sourceEnv.SHELL)
      ? sourceEnv.SHELL
      : "/bin/sh";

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
    PATH: systemPathDirs.join(PATH_DELIMITER),
    SHELL: shell,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(serverDirs.config, "gitconfig"),
  };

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
  rexServer,
  rexSession,
  rexBlock,
  nodeRoots = [],
  rexBinDir = null,
  rexBin = null,
}) {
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
  env.SHELL =
    typeof sourceEnv.SHELL === "string" && ALLOWED_SYSTEM_SHELLS.has(sourceEnv.SHELL)
      ? sourceEnv.SHELL
      : "/bin/sh";

  let pathEntries = scrubPath(sourceEnv.PATH ?? "", {
    nodeRoots: allRoots,
    excludeInstalledTools: true,
  })
    .split(PATH_DELIMITER)
    .filter(Boolean);

  const effectiveRexBin = rexBin ? resolve(rexBin) : rexBinDir ? join(resolve(rexBinDir), "rex") : null;
  const effectiveRexBinDir = rexBinDir ? resolve(rexBinDir) : effectiveRexBin ? dirname(effectiveRexBin) : null;

  if (effectiveRexBinDir) {
    const canonRexDir = canonicalPath(effectiveRexBinDir);
    const alreadyOnPath = pathEntries.some((entry) => {
      const r = resolve(entry);
      const c = canonicalPath(entry);
      return r === effectiveRexBinDir || c === canonRexDir;
    });
    if (!alreadyOnPath) {
      const forbiddenNode = isWorkrexNodePathEntry(effectiveRexBinDir, canonRexDir, normalizedRoots);
      const hasTools =
        dirContainsInstalledTools(effectiveRexBinDir) || dirContainsInstalledTools(canonRexDir);
      if (!forbiddenNode && !hasTools) {
        pathEntries.push(effectiveRexBinDir);
      } else if (runDirs?.rexBin && effectiveRexBin && existsSync(effectiveRexBin)) {
        mkdirSync(runDirs.rexBin, { recursive: true });
        const linkPath = join(runDirs.rexBin, "rex");
        rmSync(linkPath, { force: true });
        symlinkSync(effectiveRexBin, linkPath);
        pathEntries.push(runDirs.rexBin);
      }
    }
  }

  env.PATH = pathEntries.join(PATH_DELIMITER);
  if (ghConfigDir) env.GH_CONFIG_DIR = ghConfigDir;
  if (rexServer) env.REX_SERVER = rexServer;
  if (rexSession) env.REX_SESSION = rexSession;
  if (rexBlock) env.REX_BLOCK = rexBlock;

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
  }

  if (!cwd || !runCtx?.repoDir || canonicalPath(cwd) !== canonicalPath(runCtx.repoDir)) {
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

  for (const key of Object.keys(env ?? {})) {
    if (key.startsWith("WORKREX_")) {
      throw new ParityRefusalError(
        "forbidden-env-key",
        `WORKREX_* variable "${key}" is forbidden in tool environment`,
      );
    }
    if (!TOOL_ENV_ALLOWLIST.has(key)) {
      throw new ParityRefusalError(
        "unallowlisted-env-key",
        `environment variable "${key}" is outside TOOL_ENV_ALLOWLIST`,
      );
    }
  }

  if (typeof env?.SHELL !== "string" || !ALLOWED_SYSTEM_SHELLS.has(env.SHELL)) {
    throw new ParityRefusalError(
      "unsafe-shell",
      `SHELL (${env?.SHELL ?? ""}) must be a POSIX system shell (${[...ALLOWED_SYSTEM_SHELLS].join(", ")})`,
    );
  }

  const rexServer = env?.REX_SERVER;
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
  const canonSocketPath = canonicalPathWithParent(socketPath);
  const canonSocketRoot = canonicalPath(allowedSocketRoot);
  if (
    canonSocketPath === canonSocketRoot ||
    !isInsideOrEqual(canonSocketPath, canonSocketRoot)
  ) {
    throw new ParityRefusalError(
      "invalid-rex-server",
      `REX_SERVER socket "${socketPath}" is outside the run's socket directory "${allowedSocketRoot}"`,
    );
  }

  if (typeof runCtx.isRexServerRunning !== "function" || !runCtx.isRexServerRunning()) {
    throw new ParityRefusalError(
      "rex-server-not-running",
      "refused to start tool because the run's isolated Rex server is not running",
    );
  }

  const normalizedRoots = normalizeRoots(runCtx.nodeRoots ?? []);
  for (const entry of (env.PATH ?? "").split(PATH_DELIMITER).filter(Boolean)) {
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

  const repoCanon = canonicalPath(runCtx.repoDir);

  for (const pathOpt of classification.pathOptions ?? []) {
    const rawVal = pathOpt.value;
    if (
      typeof rawVal !== "string" ||
      rawVal.length === 0 ||
      rawVal[0] === " " ||
      rawVal[rawVal.length - 1] === " " ||
      rawVal.startsWith("~") ||
      rawVal.includes("\0")
    ) {
      throw new ParityRefusalError(
        "unsafe-option-path",
        `option "${pathOpt.flag}" path "${rawVal ?? ""}" leaves the run's directories`,
      );
    }
    const allowedRaw = pathOpt.scope === "repo" ? runCtx.repoDir : runCtx.runRoot;
    const allowedCanon = pathOpt.scope === "repo" ? repoCanon : rootCanon;
    const resolvedTarget = resolve(runCtx.repoDir, rawVal);
    if (!isInsideOrEqual(resolvedTarget, resolve(allowedRaw))) {
      throw new ParityRefusalError(
        "unsafe-option-path",
        `option "${pathOpt.flag}" path "${rawVal}" escapes allowed run directory`,
      );
    }
    const realTarget = resolveRealOptionPath(resolvedTarget);
    if (!isInsideOrEqual(realTarget, allowedCanon)) {
      throw new ParityRefusalError(
        "unsafe-option-path",
        `option "${pathOpt.flag}" path "${rawVal}" resolves outside allowed run directory`,
      );
    }
    if (pathOpt.kind === "prompt-file" || pathOpt.kind === "send-file") {
      let isRegularFile = false;
      try {
        isRegularFile = statSync(realTarget).isFile();
      } catch {
        isRegularFile = false;
      }
      if (isRegularFile) {
        const rawBuf = readFileSync(realTarget);
        assertPrintableAsciiBuffer(rawBuf, rawVal, { allowNewline: true });
        if (pathOpt.kind === "prompt-file") {
          validatePromptFrontmatter(rawBuf.toString("utf8"), {
            allowedAgents: runCtx.allowedAgents ?? ALLOWED_STUB_AGENTS,
            filePath: rawVal,
          });
        }
      }
    }
  }

  assertProjectConfigsSafe({
    repoDir: runCtx.repoDir,
    worktreeDir: runCtx.worktreeDir,
    worktreePaths: runCtx.worktreePaths ?? [],
    configPaths: classification.configPaths ?? [],
    layoutNames: classification.layoutNames ?? [],
    allowedAgents: runCtx.allowedAgents ?? ALLOWED_STUB_AGENTS,
    nodePath: runCtx.nodePath ?? null,
    stubPath: runCtx.stubPath ?? null,
  });
}
