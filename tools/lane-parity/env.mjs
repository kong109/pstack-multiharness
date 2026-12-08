import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { delimiter as PATH_DELIMITER, isAbsolute, join, resolve, sep } from "node:path";

import {
  ALLOWED_STUB_AGENTS,
  ParityRefusalError,
  classifyInvocation,
  validateAgentConfigs,
} from "./policy.mjs";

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
]);

const OWNED_ENV_DIRS = [
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "CLAUDE_CONFIG_DIR",
  "TMPDIR",
];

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

export function scrubPath(rawPath, opts = {}) {
  const {
    nodeRoots = [],
    delimiter = PATH_DELIMITER,
  } = opts;

  if (!rawPath) return "";

  const normalizedRoots = [];
  for (const root of nodeRoots) {
    if (!root) continue;
    normalizedRoots.push(resolve(root));
    const canon = canonicalPath(root);
    if (canon !== resolve(root)) normalizedRoots.push(canon);
  }

  const kept = [];
  for (const entry of rawPath.split(delimiter)) {
    if (!entry) continue;
    const resolvedEntry = resolve(entry);
    const canonEntry = canonicalPath(entry);
    const posixEntry = resolvedEntry.replace(/\\/g, "/");

    if (
      normalizedRoots.some(
        (root) => isInsideOrEqual(resolvedEntry, root) || isInsideOrEqual(canonEntry, root),
      )
    ) {
      continue;
    }
    if (
      posixEntry.includes("/.workrex/") ||
      posixEntry.endsWith("/.workrex") ||
      posixEntry.includes("/workrex/node") ||
      posixEntry.includes("/.workrex-node/") ||
      posixEntry.endsWith("/.workrex-node")
    ) {
      continue;
    }
    kept.push(entry);
  }

  return kept.join(delimiter);
}

export function resolveWorkrexBinary({ explicitPath, rawPath = "" } = {}) {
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

  const entries = rawPath.split(PATH_DELIMITER).filter(Boolean);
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
    `worktree_dir: ${JSON.stringify(worktreeDir)}`,
    `agent: "claude"`,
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
    lines.push("    env:");
    for (const [k, v] of Object.entries(entry.env)) {
      lines.push(`      ${k}: ${JSON.stringify(v)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function buildToolConfigs({ xdgConfigHome, stubPath, nodePath, worktreeDir }) {
  const agents = {
    claude: {
      type: "claude",
      command: nodePath,
      args: [stubPath, "--agent", "claude"],
      env: { CLAUDE_CONFIG_DIR: ".lane-parity-agent/claude" },
    },
    codex: {
      type: "codex",
      command: nodePath,
      args: [stubPath, "--agent", "codex"],
      env: { CODEX_HOME: ".lane-parity-agent/codex" },
    },
    grok: {
      type: "grok",
      command: nodePath,
      args: [stubPath, "--agent", "grok"],
      env: { GROK_HOME: ".lane-parity-agent/grok" },
    },
    muse: {
      type: "muse",
      command: nodePath,
      args: [stubPath, "--agent", "muse"],
      env: { XDG_CONFIG_HOME: ".lane-parity-agent/muse" },
    },
    stub: {
      type: "claude",
      command: nodePath,
      args: [stubPath, "--agent", "stub"],
      env: { CLAUDE_CONFIG_DIR: ".lane-parity-agent/stub" },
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
  writeFileSync(gitConfig, "", "utf8");

  return { workrexConfig, laneConfig, gitConfig, agents };
}

export function buildToolEnv({
  runDirs,
  sourceEnv = {},
  rexServer,
  rexSession,
  rexBlock,
  nodeRoots = [],
}) {
  const allRoots = [
    ...nodeRoots,
    ...(sourceEnv.WORKREX_NODE_ROOT ? [sourceEnv.WORKREX_NODE_ROOT] : []),
  ];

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
    "SHELL",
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

  env.PATH = scrubPath(sourceEnv.PATH ?? "", { nodeRoots: allRoots });
  if (ghConfigDir) env.GH_CONFIG_DIR = ghConfigDir;
  if (rexServer) env.REX_SERVER = rexServer;
  if (rexSession) env.REX_SESSION = rexSession;
  if (rexBlock) env.REX_BLOCK = rexBlock;

  env.XDG_CONFIG_HOME = runDirs.config;
  env.XDG_STATE_HOME = runDirs.state;
  env.XDG_CACHE_HOME = runDirs.cache;
  env.CLAUDE_CONFIG_DIR = runDirs.claude;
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
  });
  if (classification.kind === "refuse") {
    throw new ParityRefusalError(classification.code, classification.reason);
  }
  if (tool === "workrex" && classification.kind === "lane-only") {
    throw new ParityRefusalError("workrex-lane-only-refused", classification.reason);
  }
}
