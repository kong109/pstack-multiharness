import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { delimiter as PATH_DELIMITER, isAbsolute, join, resolve } from "node:path";

import { loadConfig } from "../../plugins/pstack/skills/lane/scripts/lib/config.mjs";
import { defaultContext, resolveDirs } from "../../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { parseYaml } from "../../plugins/pstack/skills/lane/scripts/lib/yaml.mjs";
import { scrubPath } from "./env.mjs";
import { extractPrefixedSessionCandidates } from "./mux.mjs";
import { WORKREX_NODE_SESSION_TOKEN } from "./normalize.mjs";
import { ParityRefusalError } from "./policy.mjs";

const SYSTEM_PATH_DIRS = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const GITHUB_SLUG_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function stripTrailingSlash(p) {
  return String(p ?? "").replace(/[\\/]+$/, "");
}

function expandLeadingTilde(rawPath, homeDir) {
  if (typeof rawPath !== "string") return rawPath;
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return `${stripTrailingSlash(homeDir)}/${rawPath.slice(2).replace(/\\/g, "/")}`;
  }
  return rawPath;
}

function isExplicitLocalRepoPath(value) {
  return (
    value.startsWith("/") ||
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.startsWith(".\\") ||
    value.startsWith("..\\") ||
    value === "~" ||
    value.startsWith("~/") ||
    value.startsWith("~\\") ||
    value.startsWith("file://") ||
    /^[A-Za-z]:[\\/]/.test(value)
  );
}

export function resolveScratchRepoUrl(parityRepo) {
  const trimmed = String(parityRepo ?? "").trim();
  if (isExplicitLocalRepoPath(trimmed)) {
    return trimmed;
  }
  if (GITHUB_SLUG_RE.test(trimmed)) {
    return `https://github.com/${trimmed}.git`;
  }
  return trimmed;
}

export function deriveRepoName(parityRepo) {
  const trimmed = String(parityRepo ?? "").trim().replace(/[\\/]+$/, "");
  const lastSlash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  let name = lastSlash === -1 ? trimmed : trimmed.slice(lastSlash + 1);
  if (name.endsWith(".git") && name.length > 4) {
    name = name.slice(0, -4);
  }
  return name || "repo";
}

export function buildRemoteGitEnv(sourceEnv, gitConfigPath, nodeRoots = []) {
  const cleanPath =
    scrubPath(sourceEnv.PATH ?? "", { nodeRoots, excludeInstalledTools: true }) ||
    SYSTEM_PATH_DIRS.filter((d) => existsSync(d)).join(PATH_DELIMITER);

  const xdgConfigFromSource =
    typeof sourceEnv.XDG_CONFIG_HOME === "string" && isAbsolute(sourceEnv.XDG_CONFIG_HOME)
      ? sourceEnv.XDG_CONFIG_HOME
      : undefined;
  const ghConfigDir =
    sourceEnv.GH_CONFIG_DIR ||
    (xdgConfigFromSource ? join(xdgConfigFromSource, "gh") : undefined) ||
    (sourceEnv.HOME ? join(sourceEnv.HOME, ".config", "gh") : undefined);

  const env = {
    PATH: cleanPath,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: gitConfigPath,
    GIT_TERMINAL_PROMPT: "0",
  };
  for (const key of ["HOME", "USER", "TMPDIR", "SSH_AUTH_SOCK", "GH_TOKEN", "GITHUB_TOKEN"]) {
    if (typeof sourceEnv[key] === "string" && sourceEnv[key].length > 0) {
      env[key] = sourceEnv[key];
    }
  }
  if (ghConfigDir) env.GH_CONFIG_DIR = ghConfigDir;
  return env;
}

function resolveOperatorWorkrexConfigPath(sourceEnv, explicitPath) {
  if (typeof explicitPath === "string" && explicitPath.length > 0) {
    return existsSync(explicitPath) ? explicitPath : null;
  }
  const configRoot =
    typeof sourceEnv.XDG_CONFIG_HOME === "string" && isAbsolute(sourceEnv.XDG_CONFIG_HOME)
      ? sourceEnv.XDG_CONFIG_HOME
      : typeof sourceEnv.HOME === "string" && sourceEnv.HOME.length > 0
        ? join(sourceEnv.HOME, ".config")
        : null;
  if (!configRoot) return null;
  for (const name of ["config.yaml", "config.yml"]) {
    const candidate = join(configRoot, "workrex", name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export async function loadHostTarget({
  hostName,
  mux,
  sourceEnv = {},
  repoRoot,
  needsWorkrex = false,
  operatorConfigDir = null,
  operatorWorkrexConfigPath = null,
  laneConfig = null,
}) {
  if (typeof hostName !== "string" || hostName.trim().length === 0 || hostName.trim() === "local") {
    throw new ParityRefusalError(
      "unknown-host",
      `--host must name a configured remote host, got "${hostName ?? ""}"`,
    );
  }
  const cleanHostName = hostName.trim();

  let config = laneConfig;
  if (!config) {
    const home = sourceEnv.HOME ?? "";
    const dirs = resolveDirs(sourceEnv, home);
    const configDir = operatorConfigDir ?? dirs.config;
    const ctx = defaultContext({ cwd: repoRoot, env: sourceEnv, home });
    try {
      config = await loadConfig(ctx.local, { configDir, cwd: repoRoot });
    } catch (err) {
      throw new ParityRefusalError(
        "invalid-lane-config",
        `failed to load operator lane config: ${err?.message ?? String(err)}`,
      );
    }
  }

  const parityRepo =
    typeof config?.parity?.repo === "string" ? config.parity.repo.trim() : "";
  if (!parityRepo) {
    throw new ParityRefusalError(
      "missing-parity-repo",
      'host mode requires "parity.repo" to be set in user lane config',
    );
  }

  const hosts = config?.hosts;
  if (!hosts || typeof hosts !== "object" || !Object.hasOwn(hosts, cleanHostName)) {
    throw new ParityRefusalError(
      "unknown-host",
      `host "${cleanHostName}" is not configured in user lane config`,
    );
  }

  const hostEntry = hosts[cleanHostName];
  const rawMuxHost = hostEntry?.[mux];
  if (typeof rawMuxHost !== "string" || rawMuxHost.trim().length === 0) {
    throw new ParityRefusalError(
      "missing-host-mux",
      `host "${cleanHostName}" has no "${mux}" mapping configured in user lane config`,
    );
  }

  let operatorNodeRootRaw = null;
  let binaryOverride = null;
  let workrexRemoteBase = null;

  if (needsWorkrex) {
    const wxPath = resolveOperatorWorkrexConfigPath(sourceEnv, operatorWorkrexConfigPath);
    if (!wxPath) {
      throw new ParityRefusalError(
        "missing-workrex-remote",
        `operator Workrex config not found; cannot resolve remote "${cleanHostName}"`,
      );
    }
    let parsed;
    try {
      parsed = parseYaml(readFileSync(wxPath, "utf8"));
    } catch (err) {
      throw new ParityRefusalError(
        "missing-workrex-remote",
        `failed to parse operator Workrex config "${wxPath}": ${err?.message ?? String(err)}`,
      );
    }
    const remotes = parsed?.remotes;
    if (
      !isPlainObject(remotes) ||
      !Object.hasOwn(remotes, cleanHostName) ||
      !isPlainObject(remotes[cleanHostName])
    ) {
      throw new ParityRefusalError(
        "missing-workrex-remote",
        `operator Workrex config has no remote "${cleanHostName}"`,
      );
    }
    const remote = remotes[cleanHostName];
    operatorNodeRootRaw =
      typeof remote.path === "string" && remote.path.trim().length > 0
        ? remote.path.trim()
        : "~/.workrex-node";
    binaryOverride =
      typeof remote.binary === "string" && remote.binary.trim().length > 0
        ? remote.binary.trim()
        : null;
    workrexRemoteBase = {};
    for (const [k, v] of Object.entries(remote)) {
      if (k === "isolation" || k === "path") continue;
      workrexRemoteBase[k] = v;
    }
  }

  return {
    hostName: cleanHostName,
    mux,
    muxHost: rawMuxHost.trim(),
    hostEntry,
    operatorHosts: hosts,
    parityRepo,
    operatorNodeRootRaw,
    binaryOverride,
    workrexRemoteBase,
  };
}

export function resolveWorkrexPinName({
  workrexBinary,
  binaryOverride = null,
  sourceEnv = {},
  execCommand,
}) {
  if (typeof binaryOverride === "string" && binaryOverride.trim().length > 0) {
    const raw = binaryOverride.trim();
    let targetPath = raw;
    if (raw === "~" || raw.startsWith("~/") || raw.startsWith("~\\")) {
      if (!sourceEnv.HOME) {
        throw new ParityRefusalError(
          "missing-workrex-binary",
          `cannot expand "~" in remote binary override "${raw}" without HOME`,
        );
      }
      targetPath = expandLeadingTilde(raw, sourceEnv.HOME);
    }
    let buf;
    try {
      buf = readFileSync(resolve(targetPath));
    } catch (err) {
      throw new ParityRefusalError(
        "missing-workrex-binary",
        `failed to read remote binary override "${targetPath}": ${err?.message ?? String(err)}`,
      );
    }
    const hash12 = createHash("sha256").update(buf).digest("hex").slice(0, 12);
    return `workrex-dev-${hash12}`;
  }

  if (typeof workrexBinary !== "string" || workrexBinary.length === 0) {
    throw new ParityRefusalError(
      "workrex-version-failed",
      "workrex binary path is required to determine host binary pin name",
    );
  }
  const res = execCommand(workrexBinary, ["--version"], {
    env: sourceEnv,
    timeoutMs: 10_000,
  });
  if (!res || res.code !== 0) {
    throw new ParityRefusalError(
      "workrex-version-failed",
      `failed to read workrex version (exit ${res?.code ?? "?"}): ${(res?.stderr ?? "").trim()}`,
    );
  }
  const text = `${res.stdout ?? ""} ${res.stderr ?? ""}`.trim();
  const namedMatch = text.match(/\bworkrex\s+v?([A-Za-z0-9][A-Za-z0-9._+-]*)/i);
  const verMatch = namedMatch ?? text.match(/\bv?(\d+\.\d+\.\d+(?:-[A-Za-z0-9._+-]+)?)\b/);
  if (!verMatch) {
    throw new ParityRefusalError(
      "workrex-version-failed",
      `could not parse version from workrex --version output: "${text}"`,
    );
  }
  return `workrex-${verMatch[1]}`;
}

export function cloneScratchRepo({
  parityRepo,
  destDir,
  gitConfigPath,
  sourceEnv = {},
  nodeRoots = [],
  execCommand,
}) {
  const url = resolveScratchRepoUrl(parityRepo);
  const gitEnv = buildRemoteGitEnv(sourceEnv, gitConfigPath, nodeRoots);

  const cloneRes = execCommand("git", ["clone", url, destDir], {
    env: gitEnv,
    timeoutMs: 60_000,
  });
  if (!cloneRes || cloneRes.code !== 0) {
    throw new Error(
      `failed to clone parity.repo "${parityRepo}" from "${url}" (exit ${cloneRes?.code ?? "?"}): ${(cloneRes?.stderr || cloneRes?.stdout || "").trim()}`,
    );
  }

  appendFileSync(
    join(destDir, ".git", "config"),
    "\n[user]\n\tname = Parity Test\n\temail = parity@example.test\n[core]\n\teditor = true\n[commit]\n\tgpgsign = false\n",
    "utf8",
  );

  let defaultBranch = "main";
  const headRes = execCommand("git", ["-C", destDir, "symbolic-ref", "--short", "HEAD"], {
    env: gitEnv,
    timeoutMs: 10_000,
  });
  if (headRes && headRes.code === 0 && headRes.stdout.trim().length > 0) {
    defaultBranch = headRes.stdout.trim();
  }

  return {
    url,
    destDir,
    defaultBranch,
    repoName: deriveRepoName(parityRepo),
  };
}

export function assertWorkrexHostNodeRoot({
  workrexConfigPath,
  hostName,
  expectedNodeRoot,
  operatorNodeRoot,
  runPrefix,
}) {
  let parsed;
  try {
    parsed = parseYaml(readFileSync(workrexConfigPath, "utf8"));
  } catch (err) {
    throw new ParityRefusalError(
      "invalid-workrex-node-root",
      `failed to parse run Workrex config "${workrexConfigPath}": ${err?.message ?? String(err)}`,
    );
  }

  const remotes = parsed?.remotes;
  if (
    !isPlainObject(remotes) ||
    !Object.hasOwn(remotes, hostName) ||
    !isPlainObject(remotes[hostName])
  ) {
    throw new ParityRefusalError(
      "invalid-workrex-node-root",
      `run Workrex config is missing remotes.${hostName}`,
    );
  }

  const remote = remotes[hostName];
  if (remote.isolation !== undefined) {
    throw new ParityRefusalError(
      "invalid-workrex-node-root",
      `run Workrex config remotes.${hostName} must omit "isolation"`,
    );
  }

  const remotePath = remote.path;
  if (typeof remotePath !== "string" || remotePath.trim().length === 0) {
    throw new ParityRefusalError(
      "invalid-workrex-node-root",
      `run Workrex config remotes.${hostName}.path must be a non-empty string`,
    );
  }

  const normRemote = stripTrailingSlash(remotePath.trim()).replace(/\\/g, "/");
  const normExpected = expectedNodeRoot
    ? stripTrailingSlash(expectedNodeRoot).replace(/\\/g, "/")
    : null;
  const normOperator = operatorNodeRoot
    ? stripTrailingSlash(operatorNodeRoot).replace(/\\/g, "/")
    : null;

  if (normRemote.startsWith("~") || normRemote.endsWith("/.workrex-node")) {
    throw new ParityRefusalError(
      "invalid-workrex-node-root",
      `refused default or tilde Workrex node root "${remotePath}"`,
    );
  }
  if (normOperator && normRemote === normOperator) {
    throw new ParityRefusalError(
      "invalid-workrex-node-root",
      `refused operator Workrex node root "${remotePath}"`,
    );
  }
  if (!runPrefix || !normRemote.includes(runPrefix)) {
    throw new ParityRefusalError(
      "invalid-workrex-node-root",
      `Workrex node root "${remotePath}" does not carry run prefix "${runPrefix ?? ""}"`,
    );
  }
  if (normExpected && normRemote !== normExpected) {
    throw new ParityRefusalError(
      "invalid-workrex-node-root",
      `Workrex node root "${remotePath}" does not match expected slot root "${expectedNodeRoot}"`,
    );
  }
}

const REMOTE_MUX_KEYS = ["rex", "tuios", "herdr"];
const SAFE_SLOT_ID_RE = /^[A-Za-z0-9._-]+$/;

export function buildHostLaneTable(
  operatorHosts,
  runPrefix,
  slotId,
  { targetHostName = null, targetHostHome = null, mux = null } = {},
) {
  let muxKeys = REMOTE_MUX_KEYS;
  if (typeof mux === "string" && mux.length > 0) {
    if (!REMOTE_MUX_KEYS.includes(mux)) {
      throw new ParityRefusalError(
        "invalid-mux",
        `unsupported host mux "${mux}" (expected one of ${REMOTE_MUX_KEYS.join(", ")})`,
      );
    }
    muxKeys = [mux];
  }
  const out = {};
  for (const [name, entry] of Object.entries(operatorHosts ?? {})) {
    if (!entry || typeof entry !== "object") continue;
    let rawProjects = entry.projects;
    if (
      targetHostName &&
      name === targetHostName &&
      typeof targetHostHome === "string" &&
      targetHostHome.length > 0
    ) {
      rawProjects = expandLeadingTilde(rawProjects, targetHostHome);
    }
    const baseProjects = stripTrailingSlash(rawProjects).replace(/\\/g, "/");
    const next = {
      os: entry.os,
      projects: `${baseProjects}/${runPrefix}/${slotId}`,
    };
    for (const muxKey of muxKeys) {
      if (typeof entry[muxKey] === "string" && entry[muxKey].length > 0) {
        next[muxKey] = entry[muxKey];
      }
    }
    out[name] = next;
  }
  return out;
}

async function execRemoteNodeJson(driver, muxHost, script, args = [], label = "remote node helper") {
  const res = await driver.exec(muxHost, ["node", "-e", script, "--", ...args], {});
  if (!res || res.code !== 0) {
    throw new Error(
      `${label} failed on "${muxHost}" (exit ${res?.code ?? "?"}): ${(res?.stderr || res?.stdout || "").trim()}`,
    );
  }
  try {
    return JSON.parse(res.stdout.trim());
  } catch (err) {
    throw new Error(`${label} returned invalid JSON on "${muxHost}": ${err?.message ?? String(err)}`);
  }
}

export async function prepareHostRun({
  driver,
  muxHost,
  hostPlan,
  runPrefix,
  workrexPinName = null,
  needsWorkrex = false,
  localStubPath,
  localPluginPath,
  onPartialSession = null,
}) {
  const probeScript =
    'const os=require("node:os");process.stdout.write(JSON.stringify({home:os.homedir(),nodePath:process.execPath,platform:process.platform}));';
  const probe = await execRemoteNodeJson(driver, muxHost, probeScript, [], "host environment probe");

  const hostHome = String(probe.home ?? "").replace(/\\/g, "/");
  const hostNodePath = String(probe.nodePath ?? "").replace(/\\/g, "/");
  const hostPlatform = probe.platform;

  let operatorNodeRoot = null;
  let shimSnapshot = null;
  let hostWorkrexRunRoot = null;

  if (needsWorkrex) {
    const binCheckScript = [
      'const fs=require("node:fs"),os=require("node:os"),path=require("node:path");',
      "const raw=process.argv[1], pin=process.argv[2];",
      "const home=os.homedir();",
      "let root=raw;",
      'if(raw==="~") root=home;',
      'else if(raw.startsWith("~/")||raw.startsWith("~\\\\")) root=path.join(home,raw.slice(2));',
      "else root=path.resolve(raw);",
      'const binPath=path.join(root,"bin",pin);',
      "let binExists=false;",
      "try{binExists=fs.statSync(binPath).isFile();}catch{}",
      "process.stdout.write(JSON.stringify({operatorNodeRoot:root,binPath,binExists}));",
    ].join("");
    const binInfo = await execRemoteNodeJson(
      driver,
      muxHost,
      binCheckScript,
      [hostPlan.operatorNodeRootRaw ?? "~/.workrex-node", workrexPinName ?? ""],
      "operator Workrex host binary check",
    );
    if (!binInfo.binExists) {
      throw new ParityRefusalError(
        "missing-workrex-host-binary",
        `operator host binary "${workrexPinName}" not found at "${binInfo.binPath}" on host "${hostPlan.hostName}"`,
      );
    }
    operatorNodeRoot = binInfo.operatorNodeRoot;

    const snapScript = [
      'const fs=require("node:fs"),os=require("node:os"),path=require("node:path");',
      'const shimPath=path.join(os.homedir(),".local","bin","workrex");',
      "try{",
      "  const st=fs.lstatSync(shimPath);",
      "  if(st.isSymbolicLink()){",
      "    process.stdout.write(JSON.stringify({exists:true,isSymlink:true,linkTarget:fs.readlinkSync(shimPath),shimPath}));",
      "  }else if(st.isFile()){",
      "    const buf=fs.readFileSync(shimPath);",
      '    process.stdout.write(JSON.stringify({exists:true,isSymlink:false,contentBase64:buf.toString("base64"),mode:st.mode&0o7777,shimPath}));',
      "  }else{",
      "    process.stdout.write(JSON.stringify({exists:true,untouched:true,shimPath}));",
      "  }",
      "}catch(e){",
      '  if(e&&e.code==="ENOENT"){',
      "    const binDir=path.dirname(shimPath);",
      "    const localDir=path.dirname(binDir);",
      "    process.stdout.write(JSON.stringify({exists:false,shimPath,binDirExisted:fs.existsSync(binDir),localDirExisted:fs.existsSync(localDir)}));",
      "  }else{",
      "    process.stderr.write(String(e&&e.message||e));process.exit(1);",
      "  }",
      "}",
    ].join("");
    const snapRes = await driver.exec(muxHost, ["node", "-e", snapScript], {});
    if (!snapRes || snapRes.code !== 0) {
      throw new ParityRefusalError(
        "shim-snapshot-failed",
        `failed to snapshot ~/.local/bin/workrex on host "${hostPlan.hostName}": ${(snapRes?.stderr || snapRes?.stdout || `exit ${snapRes?.code ?? "?"}`).trim()}`,
      );
    }
    try {
      shimSnapshot = JSON.parse(snapRes.stdout.trim());
    } catch (err) {
      throw new ParityRefusalError(
        "shim-snapshot-failed",
        `invalid shim snapshot JSON on host "${hostPlan.hostName}": ${err?.message ?? String(err)}`,
      );
    }
    shimSnapshot.runPrefix = runPrefix;

    if (shimSnapshot.exists && shimSnapshot.untouched !== true) {
      const shimText = shimSnapshot.isSymlink
        ? String(shimSnapshot.linkTarget ?? "")
        : Buffer.from(String(shimSnapshot.contentBase64 ?? ""), "base64").toString("utf8");
      if (shimText.includes(".workrex-parity-")) {
        throw new ParityRefusalError(
          "shim-points-to-parity-root",
          `refused host run on "${hostPlan.hostName}" because ~/.local/bin/workrex already points into a parity root (.workrex-parity-); another parity run may be active`,
        );
      }
    }

    hostWorkrexRunRoot = `${stripTrailingSlash(hostHome)}/.workrex-parity-${runPrefix}`;
  }

  const hostProjectsBase = stripTrailingSlash(
    expandLeadingTilde(hostPlan.hostEntry.projects, hostHome),
  ).replace(/\\/g, "/");
  const hostProjectsRunDir = `${hostProjectsBase}/${runPrefix}`;
  const hostStubDir = `${hostProjectsRunDir}/_stub/lane-parity`;
  const hostPluginPath = `${hostProjectsRunDir}/_stub/plugin.mjs`;
  const hostStubPath = `${hostStubDir}/stub-agent.mjs`;

  const session = {
    hostName: hostPlan.hostName,
    mux: hostPlan.mux,
    muxHost,
    hostHome,
    hostNodePath,
    hostPlatform,
    hostProjectsBase,
    hostProjectsRunDir,
    hostStubPath,
    hostPluginPath,
    operatorNodeRoot,
    hostWorkrexRunRoot,
    shimSnapshot,
    workrexPinName,
    workrexRemoteBase: hostPlan.workrexRemoteBase,
  };

  if (typeof onPartialSession === "function") {
    onPartialSession(session);
  }

  const mkdirDirs = [hostStubDir];
  if (hostWorkrexRunRoot) mkdirDirs.push(hostWorkrexRunRoot);

  try {
    const mkdirRes = await driver.exec(
      muxHost,
      [
        "node",
        "-e",
        'const fs=require("node:fs");for(const d of process.argv.slice(1))fs.mkdirSync(d,{recursive:true});',
        "--",
        ...mkdirDirs,
      ],
      {},
    );
    if (!mkdirRes || mkdirRes.code !== 0) {
      throw new Error(
        `failed to create parity host directories on "${muxHost}": ${(mkdirRes?.stderr || mkdirRes?.stdout || "").trim()}`,
      );
    }

    await driver.put(muxHost, localPluginPath, hostPluginPath);
    await driver.put(muxHost, localStubPath, hostStubPath);
  } catch (err) {
    if (typeof onPartialSession !== "function") {
      const rollbackDirs = [hostProjectsRunDir, hostWorkrexRunRoot].filter(
        (d) => typeof d === "string" && d.includes(runPrefix),
      );
      if (rollbackDirs.length > 0) {
        let rollbackError = null;
        try {
          const rmRes = await driver.exec(
            muxHost,
            [
              "node",
              "-e",
              'const fs=require("node:fs");for(const d of process.argv.slice(1))fs.rmSync(d,{recursive:true,force:true});',
              "--",
              ...rollbackDirs,
            ],
            {},
          );
          if (!rmRes || rmRes.code !== 0) {
            rollbackError = new Error(
              `rollback remove dirs failed (exit ${rmRes?.code ?? "?"}): ${(rmRes?.stderr || rmRes?.stdout || "").trim()}`,
            );
          }
        } catch (rbErr) {
          rollbackError = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
        }
        if (rollbackError) {
          const origMsg = err instanceof Error ? err.message : String(err);
          throw new Error(`${origMsg}; partial host rollback also failed: ${rollbackError.message}`, {
            cause: err,
          });
        }
      }
    }
    throw err;
  }

  return session;
}

export async function prepareHostProjectsSlot({
  driver,
  muxHost,
  hostSession,
  slotId,
  runPrefix,
}) {
  if (
    typeof runPrefix !== "string" ||
    runPrefix.trim().length === 0 ||
    runPrefix.includes("/") ||
    runPrefix.includes("\\") ||
    runPrefix === "." ||
    runPrefix === ".."
  ) {
    throw new ParityRefusalError(
      "invalid-host-projects-slot",
      `refused unsafe runPrefix "${runPrefix ?? ""}" for host projects dir`,
    );
  }
  if (
    typeof slotId !== "string" ||
    !SAFE_SLOT_ID_RE.test(slotId) ||
    slotId === "." ||
    slotId === ".."
  ) {
    throw new ParityRefusalError(
      "invalid-host-projects-slot",
      `refused unsafe slotId "${slotId ?? ""}" for host projects dir`,
    );
  }
  const rawBase = hostSession?.hostProjectsBase;
  if (typeof rawBase !== "string" || rawBase.trim().length === 0) {
    throw new ParityRefusalError(
      "invalid-host-projects-slot",
      "hostProjectsBase is required to prepare host projects slot",
    );
  }
  const rawRunDir = hostSession?.hostProjectsRunDir;
  if (typeof rawRunDir !== "string" || rawRunDir.trim().length === 0) {
    throw new ParityRefusalError(
      "invalid-host-projects-slot",
      "hostProjectsRunDir is required to prepare host projects slot",
    );
  }
  const normBase = stripTrailingSlash(rawBase).replace(/\\/g, "/");
  const normRunDir = stripTrailingSlash(rawRunDir).replace(/\\/g, "/");
  if (
    normBase.startsWith("~") ||
    normRunDir.startsWith("~") ||
    normRunDir.split("/").includes("..") ||
    normRunDir !== `${normBase}/${runPrefix}`
  ) {
    throw new ParityRefusalError(
      "invalid-host-projects-slot",
      `refused unsafe host projects run dir "${rawRunDir}" (expected direct child "${normBase}/${runPrefix}")`,
    );
  }
  const slotProjectsDir = `${normRunDir}/${slotId}`;
  const mkdirContainmentScript = [
    'const fs=require("node:fs"),path=require("node:path");',
    "const [baseDir,runDir,slotDir]=process.argv.slice(1);",
    "function isInside(parent,child){",
    "  const rel=path.relative(parent,child);",
    '  return rel.length>0&&rel!==".."&&!rel.startsWith(".."+path.sep)&&!rel.startsWith("../")&&!path.isAbsolute(rel);',
    "}",
    "let baseReal;",
    "try{",
    '  if(!fs.statSync(baseDir).isDirectory()){process.stderr.write("hostProjectsBase is not a directory: "+baseDir);process.exit(2);}',
    "  baseReal=fs.realpathSync(baseDir);",
    '}catch(e){process.stderr.write("hostProjectsBase unreadable: "+(e&&e.message||e));process.exit(2);}',
    "let runLstat=null;",
    'try{runLstat=fs.lstatSync(runDir);}catch(e){if(!e||e.code!=="ENOENT"){process.stderr.write(String(e&&e.message||e));process.exit(1);}}',
    "if(runLstat){",
    "  if(runLstat.isSymbolicLink()){",
    "    let runReal;",
    '    try{runReal=fs.realpathSync(runDir);}catch(e){process.stderr.write("hostProjectsRunDir dangling symlink: "+runDir);process.exit(2);}',
    '    if(!isInside(baseReal,runReal)){process.stderr.write("hostProjectsRunDir escapes hostProjectsBase via symlink: "+runDir+" -> "+runReal);process.exit(2);}',
    '  }else if(!runLstat.isDirectory()){process.stderr.write("hostProjectsRunDir is not a directory: "+runDir);process.exit(2);}',
    "}",
    "let slotLstat=null;",
    'try{slotLstat=fs.lstatSync(slotDir);}catch(e){if(!e||e.code!=="ENOENT"){process.stderr.write(String(e&&e.message||e));process.exit(1);}}',
    'if(slotLstat&&slotLstat.isSymbolicLink()){process.stderr.write("slotProjectsDir is a symlink: "+slotDir);process.exit(2);}',
    "fs.mkdirSync(slotDir,{recursive:true});",
    "const slotReal=fs.realpathSync(slotDir);",
    'if(!isInside(baseReal,slotReal)){process.stderr.write("slotProjectsDir escapes hostProjectsBase: "+slotDir+" -> "+slotReal);process.exit(2);}',
  ].join("");
  const res = await driver.exec(
    muxHost,
    ["node", "-e", mkdirContainmentScript, "--", normBase, normRunDir, slotProjectsDir],
    {},
  );
  if (!res || res.code !== 0) {
    const detail = (res?.stderr || res?.stdout || "").trim();
    if (res?.code === 2) {
      throw new ParityRefusalError(
        "invalid-host-projects-slot",
        `refused host projects slot "${slotProjectsDir}" on "${muxHost}": ${detail}`,
      );
    }
    throw new Error(
      `failed to create host projects slot "${slotProjectsDir}" on "${muxHost}": ${detail}`,
    );
  }
  return slotProjectsDir;
}

export async function prepareHostWorkrexSlot({ driver, muxHost, hostSession, slotId }) {
  const slotNodeRoot = `${hostSession.hostWorkrexRunRoot}/${slotId}`;
  const copyScript = [
    'const fs=require("node:fs"),path=require("node:path");',
    'const srcBin=path.join(process.argv[1],"bin");',
    "const dstRoot=process.argv[2];",
    "const pinName=process.argv[3];",
    'const dstBin=path.join(dstRoot,"bin");',
    "fs.mkdirSync(dstRoot,{recursive:true});",
    "fs.rmSync(dstBin,{recursive:true,force:true});",
    "const pinSrc=pinName?path.join(srcBin,pinName):null;",
    "const seen=new Set();",
    "function copyDereferenced(src,dst){",
    "  let st; try{st=fs.statSync(src);}catch(e){if(src===pinSrc)throw e;return;}",
    "  if(st.isDirectory()){",
    "    const real=fs.realpathSync(src);",
    "    if(seen.has(real))return;",
    "    seen.add(real);",
    "    fs.mkdirSync(dst,{recursive:true});",
    "    for(const name of fs.readdirSync(src)){copyDereferenced(path.join(src,name),path.join(dst,name));}",
    "    try{fs.chmodSync(dst,st.mode&0o7777);}catch{}",
    "    try{fs.utimesSync(dst,st.atime,st.mtime);}catch{}",
    "    seen.delete(real);",
    "    return;",
    "  }",
    "  if(st.isFile()){",
    "    fs.copyFileSync(fs.realpathSync(src),dst);",
    "    try{fs.chmodSync(dst,st.mode&0o7777);}catch{}",
    "    try{fs.utimesSync(dst,st.atime,st.mtime);}catch{}",
    "  }",
    "}",
    "copyDereferenced(srcBin,dstBin);",
    'if(!pinName){process.stderr.write("missing workrex pin name");process.exit(1);}',
    "const dstPin=path.join(dstBin,pinName);",
    'let pinSt; try{pinSt=fs.lstatSync(dstPin);}catch(e){process.stderr.write("pinned workrex binary missing after copy: "+dstPin);process.exit(1);}',
    'if(!pinSt.isFile()){process.stderr.write("pinned workrex binary is not a regular file after copy: "+dstPin);process.exit(1);}',
    'if(process.platform!=="win32"){try{fs.accessSync(dstPin,fs.constants.X_OK);}catch(e){process.stderr.write("pinned workrex binary is not executable after copy: "+dstPin);process.exit(1);}}',
  ].join("");
  const res = await driver.exec(
    muxHost,
    [
      "node",
      "-e",
      copyScript,
      "--",
      hostSession.operatorNodeRoot,
      slotNodeRoot,
      hostSession.workrexPinName ?? "",
    ],
    {},
  );
  if (!res || res.code !== 0) {
    throw new Error(
      `failed to prepare host Workrex slot "${slotId}" on "${muxHost}": ${(res?.stderr || res?.stdout || "").trim()}`,
    );
  }
  return slotNodeRoot;
}

const COLLECT_HOST_FACTS_SCRIPT = `
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const req = JSON.parse(process.argv[1]);
const { tool, searchRoot, preferredRepoDir, runPrefix, wantsFiles } = req;

function isGitRepoDir(dir) {
  try {
    fs.lstatSync(path.join(dir, ".git"));
    return true;
  } catch {
    return false;
  }
}

function isPrimaryGitRepoDir(dir) {
  try {
    return fs.lstatSync(path.join(dir, ".git")).isDirectory();
  } catch {
    return false;
  }
}

function findGitRepo(root, maxDepth) {
  if (!root || !fs.existsSync(root)) return null;
  let fallback = null;
  const queue = [{ dir: root, depth: 0 }];
  while (queue.length > 0) {
    const { dir, depth } = queue.shift();
    if (isPrimaryGitRepoDir(dir)) return dir;
    if (!fallback && isGitRepoDir(dir)) fallback = dir;
    if (depth >= maxDepth) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name === ".git" || ent.name === "bin") continue;
      queue.push({ dir: path.join(dir, ent.name), depth: depth + 1 });
    }
  }
  return fallback;
}

let hostRepo = null;
if (tool === "lane" && preferredRepoDir && isGitRepoDir(preferredRepoDir)) {
  hostRepo = preferredRepoDir;
} else if (tool === "workrex") {
  hostRepo =
    findGitRepo(path.join(searchRoot, "repos"), 3) ||
    findGitRepo(path.join(searchRoot, "workspaces"), 3) ||
    findGitRepo(searchRoot, 4);
} else {
  hostRepo = findGitRepo(searchRoot, 4);
}

if (!hostRepo) {
  process.stdout.write(JSON.stringify({ hostRepo: null, worktrees: [], branches: [], files: wantsFiles ? {} : null }));
  process.exit(0);
}

const gitEnv = Object.assign({}, process.env, { GIT_CONFIG_NOSYSTEM: "1" });
function git(args) {
  const r = spawnSync("git", ["-C", hostRepo, ...args], { env: gitEnv, encoding: "utf8" });
  if (r.error || r.status !== 0) {
    const detail = r.error
      ? (r.error.message || String(r.error))
      : ((r.stderr || r.stdout || "").trim() || ("exit " + r.status));
    process.stderr.write("git " + args.join(" ") + " failed: " + detail + "\\n");
    process.exit(1);
  }
  return r.stdout || "";
}

const wtOut = git(["worktree", "list", "--porcelain"]);
const allWorktrees = [];
let cur = null;
for (const rawLine of wtOut.split(/\\r?\\n/)) {
  const line = rawLine.trim();
  if (!line) {
    if (cur) { allWorktrees.push(cur); cur = null; }
    continue;
  }
  if (line.startsWith("worktree ")) {
    if (cur) allWorktrees.push(cur);
    cur = { path: line.slice("worktree ".length), branch: null, bare: false, detached: false };
  } else if (cur) {
    if (line.startsWith("branch ")) cur.branch = line.slice("branch ".length).replace(/^refs\\/heads\\//, "");
    else if (line === "bare") cur.bare = true;
    else if (line === "detached") cur.detached = true;
  }
}
if (cur) allWorktrees.push(cur);

const worktrees = allWorktrees
  .filter((wt) => {
    const base = String(wt.path || "").replace(/[\\\\/]+$/, "").split(/[\\\\/]/).pop() || "";
    return base.startsWith(runPrefix) || (typeof wt.branch === "string" && wt.branch.startsWith(runPrefix));
  })
  .sort((a, b) => a.path.localeCompare(b.path));

function normalizeBranchTree(tree) {
  if (!tree || !runPrefix) return tree;
  const g = spawnSync("git", ["-C", hostRepo, "grep", "-l", "-F", "-z", "--", runPrefix, tree], { env: gitEnv, encoding: "utf8" });
  if (g.error || g.status !== 0 || !g.stdout) return tree;
  const matched = new Set(
    g.stdout.split("\\0").filter(Boolean).map((e) => (e.startsWith(tree + ":") ? e.slice(tree.length + 1) : e)),
  );
  if (matched.size === 0) return tree;
  const lsOut = git(["ls-tree", "-r", "-z", tree]);
  const hasher = createHash("sha256");
  for (const rawEntry of lsOut.split("\\0")) {
    if (!rawEntry) continue;
    const tabIdx = rawEntry.indexOf("\\t");
    if (tabIdx === -1) continue;
    const header = rawEntry.slice(0, tabIdx);
    const filePath = rawEntry.slice(tabIdx + 1);
    const normPath = filePath.split(runPrefix).join("<PREFIX>");
    const parts = header.split(" ");
    const mode = parts[0] || "";
    const type = parts[1] || "";
    const objSha = parts[2] || "";
    if (type === "blob" && matched.has(filePath)) {
      const blobContent = git(["cat-file", "blob", objSha]);
      const normBlob = blobContent.split(runPrefix).join("<PREFIX>");
      const blobHash = createHash("sha256").update(normBlob, "utf8").digest("hex");
      hasher.update(mode + " " + type + " norm:" + blobHash + "\\t" + normPath + "\\0", "utf8");
    } else {
      hasher.update(mode + " " + type + " " + objSha + "\\t" + normPath + "\\0", "utf8");
    }
  }
  return "norm:" + hasher.digest("hex");
}

const refsOut = git(["for-each-ref", "--format=%(refname:short)\\t%(tree)", "refs/heads"]);
const branches = [];
for (const rawLine of refsOut.split(/\\r?\\n/)) {
  const line = rawLine.trim();
  if (!line) continue;
  const [name, rawTree = ""] = line.split("\\t");
  if (!name || !name.startsWith(runPrefix)) continue;
  const countStr = git(["rev-list", "--count", "refs/heads/" + name]).trim();
  branches.push({ name, commits: Number(countStr || "0"), tree: normalizeBranchTree(rawTree) });
}
branches.sort((a, b) => a.name.localeCompare(b.name));

let files = null;
if (wantsFiles) {
  files = {};
  const skipNames = new Set([".git", ".lane", ".workrex", ".lane-parity-agent"]);
  for (const wt of worktrees) {
    if (!fs.existsSync(wt.path)) continue;
    const prefixLabel = wt.path.replace(/\\\\/g, "/").replace(/\\/+$/, "");
    const walk = (dir) => {
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        return;
      }
      for (const ent of entries) {
        if (skipNames.has(ent.name)) continue;
        const full = path.join(dir, ent.name);
        const rel = path.relative(wt.path, full).split(path.sep).join("/");
        if (ent.isSymbolicLink()) {
          files[prefixLabel + "/" + rel] = { symlink: fs.readlinkSync(full) };
        } else if (ent.isDirectory()) {
          walk(full);
        } else if (ent.isFile()) {
          const buf = fs.readFileSync(full);
          const isBin = buf.length > 65536 || buf.includes(0);
          files[prefixLabel + "/" + rel] = isBin
            ? "sha256:" + createHash("sha256").update(buf).digest("hex")
            : buf.toString("utf8");
        }
      }
    };
    walk(wt.path);
  }
}

process.stdout.write(JSON.stringify({ hostRepo, worktrees, branches, files }));
`;

function extractRexSessions(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed?.sessions)) return parsed.sessions;
  return [];
}

function countRexWindowBlocks(win) {
  if (Array.isArray(win?.layers)) {
    return win.layers.reduce(
      (sum, layer) => sum + (Array.isArray(layer?.blocks) ? layer.blocks.length : 0),
      0,
    );
  }
  if (Array.isArray(win?.blocks)) return win.blocks.length;
  if (Array.isArray(win?.block_ids)) return win.block_ids.length;
  if (typeof win?.block_count === "number") return win.block_count;
  if (typeof win?.blockCount === "number") return win.blockCount;
  return 0;
}

function countRexSessionBlocks(session) {
  if (Array.isArray(session?.windows)) {
    return session.windows.reduce((sum, w) => sum + countRexWindowBlocks(w), 0);
  }
  if (typeof session?.block_count === "number") return session.block_count;
  if (typeof session?.blockCount === "number") return session.blockCount;
  return 0;
}

async function collectHostRexSessions(driver, muxHost, runPrefix, tool = "workrex") {
  const listRes = await driver.exec(
    muxHost,
    ["rex", "--autostart=false", "api", "call", "session.list", "{}"],
    {},
  );
  if (!listRes || listRes.code !== 0 || !listRes.stdout.trim()) return [];
  let parsed;
  try {
    parsed = JSON.parse(listRes.stdout);
  } catch {
    return [];
  }
  const sessions = extractRexSessions(parsed);
  const descriptors = [];

  for (const s of sessions) {
    const sId = s.id ?? s.session_id ?? s.sessionId;
    const sLabel = typeof s.label === "string" ? s.label : s.name ?? "";

    let detail = s;
    const ensureDetail = async () => {
      if (Array.isArray(detail.windows) || !sId) return detail;
      const viewRes = await driver.exec(
        muxHost,
        ["rex", "--autostart=false", "api", "call", "session.view", JSON.stringify({ session_id: sId })],
        {},
      );
      if (viewRes && viewRes.code === 0 && viewRes.stdout.trim()) {
        try {
          detail = JSON.parse(viewRes.stdout);
        } catch {
        }
      }
      return detail;
    };

    if (sLabel.includes(runPrefix)) {
      const full = await ensureDetail();
      const windows = Array.isArray(full.windows) ? full.windows : [];
      const rawFirst =
        windows.length > 0
          ? typeof windows[0]?.label === "string"
            ? windows[0].label
            : windows[0]?.name ?? ""
          : "";
      const firstWindowLabel = rawFirst.length > 0 ? rawFirst : null;
      const windowCount = Array.isArray(full.windows)
        ? full.windows.length
        : (full.window_count ?? full.windowCount ?? 0);
      descriptors.push({
        kind: "session",
        label: sLabel,
        firstWindowLabel,
        windowCount,
        blockCount: countRexSessionBlocks(full),
      });
    } else if (tool === "workrex" && isWorkrexHashedSessionLabel(sLabel)) {
      const full = await ensureDetail();
      const windows = Array.isArray(full.windows) ? full.windows : [];
      const hasRunWindow = windows.some((w) => {
        const wLabel = typeof w.label === "string" ? w.label : w.name ?? "";
        return wLabel.includes(runPrefix);
      });
      if (hasRunWindow) {
        const rawFirst =
          windows.length > 0
            ? typeof windows[0]?.label === "string"
              ? windows[0].label
              : windows[0]?.name ?? ""
            : "";
        const firstWindowLabel = rawFirst.length > 0 ? rawFirst : null;
        descriptors.push({
          kind: "session",
          label: WORKREX_NODE_SESSION_TOKEN,
          firstWindowLabel,
          windowCount: windows.length,
          blockCount: countRexSessionBlocks(full),
        });
      }
    } else {
      const full = await ensureDetail();
      if (Array.isArray(full.windows)) {
        for (const w of full.windows) {
          const wLabel = typeof w.label === "string" ? w.label : w.name ?? "";
          if (!wLabel.includes(runPrefix)) continue;
          descriptors.push({
            kind: "window",
            label: wLabel,
            windowCount: 1,
            blockCount: countRexWindowBlocks(w),
          });
        }
      }
    }
  }

  descriptors.sort(
    (a, b) =>
      a.kind.localeCompare(b.kind) ||
      a.label.localeCompare(b.label) ||
      String(a.firstWindowLabel ?? "").localeCompare(String(b.firstWindowLabel ?? "")),
  );
  return descriptors;
}

async function inspectNonRexHostSnapshot(driver, muxHost, mux, runPrefix) {
  const labels = new Set();
  const cleanupLabels = new Set();
  const nestedOnlyTabLabels = new Set();
  const statsByLabel = new Map();
  if (typeof driver?.exec !== "function") {
    return { labels, cleanupLabels, nestedOnlyTabLabels, statsByLabel };
  }

  if (mux === "herdr") {
    const probes = [
      ["herdr", "api", "snapshot"],
      ["herdr", "api", "snapshot", "--json"],
      ["herdr", "workspace", "list", "--json"],
    ];
    for (const argv of probes) {
      let res;
      try {
        res = await driver.exec(muxHost, argv, {});
      } catch {
        continue;
      }
      if (!res || res.code !== 0 || !String(res.stdout ?? "").trim()) continue;
      let parsed;
      try {
        parsed = JSON.parse(res.stdout);
      } catch {
        continue;
      }
      const snapshot = parsed?.result?.snapshot ?? parsed?.snapshot ?? parsed;
      const workspaces = Array.isArray(snapshot?.workspaces)
        ? snapshot.workspaces
        : Array.isArray(parsed)
          ? parsed
          : [];
      const tabs = Array.isArray(snapshot?.tabs) ? snapshot.tabs : [];
      const panes = Array.isArray(snapshot?.panes) ? snapshot.panes : [];
      const prefixedWorkspaceIds = new Set();
      const nestedTabLabels = new Set();

      for (const ws of workspaces) {
        const wsLabel = typeof ws?.label === "string" ? ws.label : ws?.name ?? "";
        if (!wsLabel || !wsLabel.includes(runPrefix)) continue;
        labels.add(wsLabel);
        cleanupLabels.add(wsLabel);
        const wsId = ws.workspace_id ?? ws.id;
        if (wsId) prefixedWorkspaceIds.add(wsId);
        const wsTabs = wsId ? tabs.filter((t) => (t?.workspace_id ?? t?.workspaceId) === wsId) : [];
        const wsTabIds = new Set(wsTabs.map((t) => t?.tab_id ?? t?.id).filter(Boolean));
        const wsPanes = panes.filter(
          (p) =>
            (wsId && (p?.workspace_id ?? p?.workspaceId) === wsId) ||
            wsTabIds.has(p?.tab_id ?? p?.tabId),
        );
        const windowCount =
          wsTabs.length > 0
            ? wsTabs.length
            : typeof ws.window_count === "number"
              ? ws.window_count
              : typeof ws.tab_count === "number"
                ? ws.tab_count
                : 1;
        const blockCount =
          wsPanes.length > 0
            ? wsPanes.length
            : typeof ws.pane_count === "number"
              ? ws.pane_count
              : typeof ws.block_count === "number"
                ? ws.block_count
                : windowCount;
        statsByLabel.set(wsLabel, { kind: "session", windowCount, blockCount });
      }

      for (const tab of tabs) {
        const tabLabel = typeof tab?.label === "string" ? tab.label : tab?.name ?? "";
        if (!tabLabel || !tabLabel.includes(runPrefix)) continue;
        cleanupLabels.add(tabLabel);
        const tabWsId = tab?.workspace_id ?? tab?.workspaceId;
        if (tabWsId && prefixedWorkspaceIds.has(tabWsId)) {
          nestedTabLabels.add(tabLabel);
          continue;
        }
        labels.add(tabLabel);
        if (!statsByLabel.has(tabLabel)) {
          const tabId = tab.tab_id ?? tab.id;
          const tabPanes = tabId ? panes.filter((p) => (p?.tab_id ?? p?.tabId) === tabId) : [];
          const blockCount =
            tabPanes.length > 0
              ? tabPanes.length
              : typeof tab.pane_count === "number"
                ? tab.pane_count
                : typeof tab.block_count === "number"
                  ? tab.block_count
                  : 1;
          statsByLabel.set(tabLabel, { kind: "window", windowCount: 1, blockCount });
        }
      }
      for (const nestedLbl of nestedTabLabels) {
        if (!labels.has(nestedLbl)) {
          nestedOnlyTabLabels.add(nestedLbl);
        }
      }
      break;
    }
  } else if (mux === "tuios") {
    try {
      const res = await driver.exec(muxHost, ["tuios", "list-sessions", "--json"], {});
      if (res && res.code === 0 && String(res.stdout ?? "").trim()) {
        const parsed = JSON.parse(res.stdout);
        const sessions = Array.isArray(parsed)
          ? parsed
          : Array.isArray(parsed?.sessions)
            ? parsed.sessions
            : [];
        for (const s of sessions) {
          const label = typeof s?.label === "string" ? s.label : s?.name ?? "";
          if (!label || !label.includes(runPrefix)) continue;
          labels.add(label);
          cleanupLabels.add(label);
          const windowCount = Array.isArray(s.windows)
            ? s.windows.length
            : typeof s.window_count === "number"
              ? s.window_count
              : typeof s.windowCount === "number"
                ? s.windowCount
                : 1;
          const blockCount = Array.isArray(s.panes)
            ? s.panes.length
            : Array.isArray(s.blocks)
              ? s.blocks.length
              : typeof s.pane_count === "number"
                ? s.pane_count
                : typeof s.block_count === "number"
                  ? s.block_count
                  : typeof s.blockCount === "number"
                    ? s.blockCount
                    : Array.isArray(s.windows)
                      ? s.windows.reduce(
                          (sum, w) =>
                            sum +
                            (Array.isArray(w?.panes)
                              ? w.panes.length
                              : Array.isArray(w?.blocks)
                                ? w.blocks.length
                                : 1),
                          0,
                        )
                      : 1;
          statsByLabel.set(label, { kind: "session", windowCount, blockCount });
        }
      }
    } catch {
    }
  }

  return { labels, cleanupLabels, nestedOnlyTabLabels, statsByLabel };
}

export async function collectHostFacts({
  driver,
  muxHost,
  hostSession,
  slotId,
  tool,
  repoName,
  runPrefix,
  compare = [],
  mux = "rex",
  expandedCase = null,
}) {
  const wantsFiles = compare.includes("files");
  const wantsSession = compare.includes("session");
  const searchRoot =
    tool === "workrex"
      ? `${hostSession.hostWorkrexRunRoot}/${slotId}`
      : `${hostSession.hostProjectsRunDir}/${slotId}`;
  const preferredRepoDir =
    tool === "lane" && repoName ? `${hostSession.hostProjectsRunDir}/${slotId}/${repoName}` : null;

  const collected = await execRemoteNodeJson(
    driver,
    muxHost,
    COLLECT_HOST_FACTS_SCRIPT,
    [JSON.stringify({ tool, searchRoot, preferredRepoDir, runPrefix, wantsFiles })],
    "collect host facts",
  );

  const out = {
    worktrees: Array.isArray(collected.worktrees) ? collected.worktrees : [],
    branches: Array.isArray(collected.branches) ? collected.branches : [],
  };
  if (wantsFiles) {
    out.files = collected.files && typeof collected.files === "object" ? collected.files : {};
  }
  if (wantsSession) {
    if (mux === "rex") {
      out.session = await collectHostRexSessions(driver, muxHost, runPrefix, tool);
    } else {
      const descriptors = [];
      const seenRefs = new Set();
      const snapshotInfo = await inspectNonRexHostSnapshot(driver, muxHost, mux, runPrefix);
      const names = new Set(
        extractPrefixedSessionCandidates({
          expandedCase,
          worktrees: out.worktrees,
          branches: out.branches,
          runPrefix,
        }),
      );
      for (const lbl of snapshotInfo.labels) {
        names.add(lbl);
      }
      for (const nestedLbl of snapshotInfo.nestedOnlyTabLabels) {
        names.delete(nestedLbl);
      }

      if (typeof driver.find === "function") {
        for (const name of names) {
          let ref = null;
          try {
            ref = await driver.find(muxHost, name);
          } catch {
            ref = null;
          }
          if (!ref || seenRefs.has(ref)) continue;
          if (typeof driver.alive === "function") {
            let alive = true;
            try {
              alive = Boolean(await driver.alive(ref));
            } catch {
              alive = false;
            }
            if (!alive) continue;
          }
          seenRefs.add(ref);

          let kind = "session";
          let windowCount = 1;
          let blockCount = 1;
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
          } else if (snapshotInfo.statsByLabel.has(name)) {
            const snapStats = snapshotInfo.statsByLabel.get(name);
            kind = snapStats.kind;
            windowCount = snapStats.windowCount;
            blockCount = snapStats.blockCount;
          }
          descriptors.push({ kind, label: name, windowCount, blockCount });
        }
      }
      descriptors.sort((a, b) => a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label));
      out.session = descriptors;
    }
  }
  return out;
}

const WORKREX_HASHED_SESSION_RE = /^wr[0-9a-f]{8}\.x[0-9a-f]+-\d+$/i;
const MAX_NON_REX_HOST_CLOSE_PASSES = 16;

function isPrefixedRexSessionLabel(label, runPrefix) {
  if (typeof label !== "string" || typeof runPrefix !== "string" || runPrefix.length === 0) {
    return false;
  }
  return label.startsWith(runPrefix) || label.startsWith(`wr-${runPrefix}`);
}

function isWorkrexHashedSessionLabel(label) {
  return typeof label === "string" && WORKREX_HASHED_SESSION_RE.test(label);
}

async function discoverExclusivePrefixedRexSessionIds(driver, muxHost, runPrefix, mux) {
  const ids = new Set();
  if (mux !== "rex" || !runPrefix || typeof driver?.exec !== "function") return ids;
  try {
    const listRes = await driver.exec(
      muxHost,
      ["rex", "--autostart=false", "api", "call", "session.list", "{}"],
      {},
    );
    if (!listRes || listRes.code !== 0 || !String(listRes.stdout ?? "").trim()) return ids;
    const sessions = extractRexSessions(JSON.parse(listRes.stdout));
    for (const s of sessions) {
      const sId = s.id ?? s.session_id ?? s.sessionId;
      const sLabel = typeof s.label === "string" ? s.label : s.name ?? "";
      if (!sId) continue;
      if (isPrefixedRexSessionLabel(sLabel, runPrefix)) {
        ids.add(sId);
        continue;
      }
      if (!isWorkrexHashedSessionLabel(sLabel)) continue;
      let windows = Array.isArray(s.windows) ? s.windows : null;
      if (!windows) {
        const viewRes = await driver.exec(
          muxHost,
          [
            "rex",
            "--autostart=false",
            "api",
            "call",
            "session.view",
            JSON.stringify({ session_id: sId }),
          ],
          {},
        );
        if (viewRes && viewRes.code === 0 && String(viewRes.stdout ?? "").trim()) {
          const detail = JSON.parse(viewRes.stdout);
          windows = Array.isArray(detail?.windows) ? detail.windows : [];
        }
      }
      if (
        Array.isArray(windows) &&
        windows.length > 0 &&
        windows.every((w) => {
          const wLabel = typeof w.label === "string" ? w.label : w.name ?? "";
          return wLabel.includes(runPrefix);
        })
      ) {
        ids.add(sId);
      }
    }
  } catch {
  }
  return ids;
}

export async function closePrefixedHostSessions(
  driver,
  muxHost,
  runPrefix,
  mux,
  candidateNames = [],
  { exclusiveSessionIds = null } = {},
) {
  const exclusiveIds = exclusiveSessionIds instanceof Set ? exclusiveSessionIds : new Set();
  if (mux === "rex") {
    const isLaneTempRexSessionLabel = (label) =>
      typeof label === "string" && /^lane-tmp-[0-9a-f]{8}$/.test(label);

    const isRunCreatedRexSession = (sId, sLabel) =>
      isPrefixedRexSessionLabel(sLabel, runPrefix) ||
      isLaneTempRexSessionLabel(sLabel) ||
      (Boolean(sId) && exclusiveIds.has(sId));

    const isRexSessionGone = (res) => {
      if (!res || res.code === 0) return false;
      const msg = `${res.stderr ?? ""}\n${res.stdout ?? ""}`;
      if (/connection refused|timed out|dial |broken pipe|\beof\b/i.test(msg)) return false;
      return (
        res.code === 3 ||
        /not[ _-]?found|session_not_found|no such session|unknown session|does not exist/i.test(msg)
      );
    };

    const listRexSessions = async (phase) => {
      const listRes = await driver.exec(
        muxHost,
        ["rex", "--autostart=false", "api", "call", "session.list", "{}"],
        {},
      );
      if (!listRes || listRes.code !== 0 || !String(listRes.stdout ?? "").trim()) {
        throw new Error(
          `rex session.list failed during ${phase} (exit ${listRes?.code ?? "?"}): ${(listRes?.stderr || listRes?.stdout || "").trim()}`,
        );
      }
      let parsed;
      try {
        parsed = JSON.parse(listRes.stdout);
      } catch (err) {
        throw new Error(
          `rex session.list returned invalid JSON during ${phase}: ${err?.message ?? String(err)}`,
        );
      }
      return extractRexSessions(parsed);
    };

    const isThrownTargetSessionGone = (msg, targetSessionId) => {
      if (!targetSessionId || !isRexSessionGone({ code: 1, stderr: msg, stdout: "" })) return false;
      if (!msg.includes(targetSessionId)) return false;
      const mentioned = msg.match(/\bsession:[A-Za-z0-9_-]+\b/g) ?? [];
      return mentioned.every((id) => id === targetSessionId);
    };

    const viewRexSession = async (sId, phase, { allowGone = false } = {}) => {
      let viewRes;
      try {
        viewRes = await driver.exec(
          muxHost,
          [
            "rex",
            "--autostart=false",
            "api",
            "call",
            "session.view",
            JSON.stringify({ session_id: sId }),
          ],
          {},
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (allowGone && isThrownTargetSessionGone(msg, sId)) {
          return null;
        }
        throw err;
      }
      if (!viewRes || viewRes.code !== 0 || !String(viewRes.stdout ?? "").trim()) {
        if (allowGone && isRexSessionGone(viewRes)) {
          return null;
        }
        throw new Error(
          `rex session.view(${sId}) failed during ${phase} (exit ${viewRes?.code ?? "?"}): ${(viewRes?.stderr || viewRes?.stdout || "").trim()}`,
        );
      }
      try {
        return JSON.parse(viewRes.stdout);
      } catch (err) {
        throw new Error(
          `rex session.view(${sId}) returned invalid JSON during ${phase}: ${err?.message ?? String(err)}`,
        );
      }
    };

    const destroyRexSession = async (sId, sLabel) => {
      try {
        const destroyRes = await driver.exec(
          muxHost,
          [
            "rex",
            "--autostart=false",
            "api",
            "call",
            "session.destroy",
            JSON.stringify({ session_id: sId }),
          ],
          {},
        );
        if ((!destroyRes || destroyRes.code !== 0) && !isRexSessionGone(destroyRes)) {
          failures.push(
            `session.destroy(${sLabel || sId}) failed (exit ${destroyRes?.code ?? "?"}): ${(destroyRes?.stderr || destroyRes?.stdout || "").trim()}`,
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!isRexSessionGone({ code: 1, stderr: msg, stdout: "" })) {
          failures.push(`session.destroy(${sLabel || sId}) failed: ${msg}`);
        }
      }
    };

    const failures = [];
    const sessions = await listRexSessions("cleanup");

    for (const s of sessions) {
      const sId = s.id ?? s.session_id ?? s.sessionId;
      const sLabel = typeof s.label === "string" ? s.label : s.name ?? "";
      if (sId && isPrefixedRexSessionLabel(sLabel, runPrefix)) {
        await destroyRexSession(sId, sLabel);
        continue;
      }

      let windows = Array.isArray(s.windows) ? s.windows : null;
      if (!windows && sId) {
        try {
          const detail = await viewRexSession(sId, "cleanup", {
            allowGone: isRunCreatedRexSession(sId, sLabel),
          });
          if (detail === null) {
            continue;
          }
          windows = Array.isArray(detail?.windows) ? detail.windows : [];
        } catch (err) {
          failures.push(err instanceof Error ? err.message : String(err));
          continue;
        }
      }

      const allWindows = Array.isArray(windows) ? windows : [];
      const matching = allWindows.filter((w) => {
        const wLabel = typeof w.label === "string" ? w.label : w.name ?? "";
        return wLabel.includes(runPrefix);
      });
      const nonMatchingCount = allWindows.length - matching.length;

      const ownedSession =
        isRunCreatedRexSession(sId, sLabel) ||
        (isWorkrexHashedSessionLabel(sLabel) && nonMatchingCount === 0 && matching.length > 0);

      for (const w of matching) {
        const wId = w.id ?? w.window_id ?? w.windowId;
        const wLabel = typeof w.label === "string" ? w.label : w.name ?? "";
        if (wId && sId) {
          try {
            const closeRes = await driver.exec(
              muxHost,
              ["rex", "--autostart=false", "window", "close", "-s", sId, wId],
              {},
            );
            if ((!closeRes || closeRes.code !== 0) && !(ownedSession && isRexSessionGone(closeRes))) {
              failures.push(
                `window close(${wLabel || wId}) failed (exit ${closeRes?.code ?? "?"}): ${(closeRes?.stderr || closeRes?.stdout || "").trim()}`,
              );
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (!(ownedSession && isRexSessionGone({ code: 1, stderr: msg, stdout: "" }))) {
              failures.push(`window close(${wLabel || wId}) failed: ${msg}`);
            }
          }
        }
      }

      if (
        sId &&
        isWorkrexHashedSessionLabel(sLabel) &&
        nonMatchingCount === 0 &&
        (matching.length > 0 || exclusiveIds.has(sId))
      ) {
        let shouldDestroyEmpty = allWindows.length === 0;
        if (!shouldDestroyEmpty) {
          try {
            const afterView = await viewRexSession(sId, "post-window-close", { allowGone: true });
            const remaining = Array.isArray(afterView?.windows) ? afterView.windows : [];
            shouldDestroyEmpty = afterView !== null && remaining.length === 0;
          } catch {
            shouldDestroyEmpty = false;
          }
        }
        if (shouldDestroyEmpty) {
          await destroyRexSession(sId, sLabel);
        }
      }
    }

    const survivors = [];
    let verifySessions = [];
    try {
      verifySessions = await listRexSessions("verification");
    } catch (err) {
      failures.push(err instanceof Error ? err.message : String(err));
    }

    for (const s of verifySessions) {
      const sId = s.id ?? s.session_id ?? s.sessionId;
      const sLabel = typeof s.label === "string" ? s.label : s.name ?? "";
      if (isPrefixedRexSessionLabel(sLabel, runPrefix)) {
        survivors.push(`session:${sLabel || sId}`);
        continue;
      }
      if (isLaneTempRexSessionLabel(sLabel)) {
        if (!sId) {
          survivors.push(`session:${sLabel}`);
          continue;
        }
        try {
          const detail = await viewRexSession(sId, "verification", { allowGone: true });
          if (detail !== null) {
            survivors.push(`session:${sLabel || sId}`);
          }
        } catch (err) {
          failures.push(err instanceof Error ? err.message : String(err));
        }
        continue;
      }
      let windows = Array.isArray(s.windows) ? s.windows : null;
      if (!windows && sId) {
        try {
          const detail = await viewRexSession(sId, "verification", {
            allowGone: isRunCreatedRexSession(sId, sLabel),
          });
          if (detail === null) {
            continue;
          }
          windows = Array.isArray(detail?.windows) ? detail.windows : [];
        } catch (err) {
          failures.push(err instanceof Error ? err.message : String(err));
          continue;
        }
      }
      const remainingWindows = Array.isArray(windows) ? windows : [];
      if (
        sId &&
        isWorkrexHashedSessionLabel(sLabel) &&
        exclusiveIds.has(sId) &&
        remainingWindows.length === 0
      ) {
        survivors.push(`session:${sLabel || sId}`);
        continue;
      }
      for (const w of remainingWindows) {
        const wLabel = typeof w.label === "string" ? w.label : w.name ?? "";
        if (wLabel.includes(runPrefix)) {
          survivors.push(`window:${wLabel}`);
        }
      }
    }

    if (failures.length > 0 || survivors.length > 0) {
      const parts = [];
      if (failures.length > 0) parts.push(failures.join("; "));
      if (survivors.length > 0) {
        parts.push(`surviving prefixed host sessions/windows: ${survivors.join(", ")}`);
      }
      throw new Error(parts.join("; "));
    }
    return;
  }

  const namesToCheck = new Set();
  if (typeof runPrefix === "string" && runPrefix.length > 0) {
    namesToCheck.add(runPrefix);
    namesToCheck.add(`wr-${runPrefix}`);
  }
  for (const name of candidateNames ?? []) {
    if (typeof name === "string" && name.length > 0 && (!runPrefix || name.includes(runPrefix))) {
      namesToCheck.add(name);
    }
  }

  const snapshotInfo = await inspectNonRexHostSnapshot(driver, muxHost, mux, runPrefix);
  for (const lbl of snapshotInfo.cleanupLabels) {
    namesToCheck.add(lbl);
  }

  const errors = [];
  if (typeof driver?.find === "function") {
    for (const name of namesToCheck) {
      const attemptedRefs = new Set();
      for (let pass = 0; pass < MAX_NON_REX_HOST_CLOSE_PASSES; pass += 1) {
        let ref = null;
        try {
          ref = await driver.find(muxHost, name);
        } catch (err) {
          errors.push(`find(${name}) failed: ${err?.message ?? String(err)}`);
          break;
        }
        if (!ref) break;
        if (typeof driver.alive === "function") {
          let alive = true;
          try {
            alive = Boolean(await driver.alive(ref));
          } catch (err) {
            errors.push(`alive(${name}, ${ref}) failed: ${err?.message ?? String(err)}`);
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
            errors.push(`close(${name}, ${ref}) failed: ${msg}`);
            break;
          }
        }
      }
    }
  }

  const survivors = [];
  if (typeof driver?.find === "function") {
    for (const name of namesToCheck) {
      let ref = null;
      try {
        ref = await driver.find(muxHost, name);
      } catch (err) {
        errors.push(`verify find(${name}) failed: ${err?.message ?? String(err)}`);
        continue;
      }
      if (!ref) continue;
      let alive = true;
      if (typeof driver.alive === "function") {
        try {
          alive = Boolean(await driver.alive(ref));
        } catch (err) {
          errors.push(`verify alive(${name}, ${ref}) failed: ${err?.message ?? String(err)}`);
          continue;
        }
      }
      if (alive) {
        survivors.push(`${name} (${ref})`);
      }
    }
  }

  if (errors.length > 0 || survivors.length > 0) {
    const parts = [];
    if (errors.length > 0) parts.push(errors.join("; "));
    if (survivors.length > 0) {
      parts.push(`surviving prefixed host sessions (${mux}): ${survivors.join(", ")}`);
    }
    throw new Error(parts.join("; "));
  }
}

export async function restoreHostShim({ driver, muxHost, shimSnapshot }) {
  if (!shimSnapshot || shimSnapshot.untouched === true) return;

  const restoreScript = [
    'const fs=require("node:fs"),path=require("node:path");',
    "const snap=JSON.parse(process.argv[1]);",
    "const shimPath=snap.shimPath;",
    "if(snap.exists){",
    "  fs.mkdirSync(path.dirname(shimPath),{recursive:true});",
    '  const tmp=shimPath+".lp-restore-"+process.pid+"-"+Date.now();',
    "  if(snap.isSymlink){",
    "    try{fs.unlinkSync(tmp);}catch{}",
    "    fs.symlinkSync(snap.linkTarget,tmp);",
    "    fs.renameSync(tmp,shimPath);",
    "    const st=fs.lstatSync(shimPath);",
    '    if(!st.isSymbolicLink()||fs.readlinkSync(shimPath)!==snap.linkTarget) throw new Error("symlink verification failed");',
    "  }else{",
    '    const buf=Buffer.from(snap.contentBase64,"base64");',
    "    fs.writeFileSync(tmp,buf);",
    "    fs.chmodSync(tmp,snap.mode);",
    "    fs.renameSync(tmp,shimPath);",
    "    const st=fs.lstatSync(shimPath);",
    "    const actual=fs.readFileSync(shimPath);",
    '    if(!st.isFile()||!actual.equals(buf)) throw new Error("shim bytes verification failed");',
    '    if(process.platform!=="win32"&&(st.mode&0o7777)!==snap.mode) throw new Error("shim mode verification failed");',
    "  }",
    "}else{",
    "  let st=null;",
    '  try{st=fs.lstatSync(shimPath);}catch(e){if(!e||e.code!=="ENOENT")throw e;}',
    "  let shouldRemove=true;",
    "  if(st&&snap.runPrefix){",
    "    if(st.isSymbolicLink()){",
    "      shouldRemove=fs.readlinkSync(shimPath).includes(snap.runPrefix);",
    "    }else if(st.isFile()){",
    '      shouldRemove=fs.readFileSync(shimPath,"utf8").includes(snap.runPrefix);',
    "    }else{",
    "      shouldRemove=false;",
    "    }",
    "  }",
    "  if(st&&shouldRemove){",
    "    fs.rmSync(shimPath,{force:true});",
    "    let stillExists=false;",
    '    try{fs.lstatSync(shimPath);stillExists=true;}catch(e){if(e&&e.code!=="ENOENT")throw e;}',
    '    if(stillExists) throw new Error("shim survived removal");',
    "  }",
    "  if(!st||shouldRemove){",
    "    const binDir=path.dirname(shimPath);",
    "    const localDir=path.dirname(binDir);",
    "    if(snap.binDirExisted===false){try{fs.rmdirSync(binDir);}catch{}}",
    "    if(snap.localDirExisted===false){try{fs.rmdirSync(localDir);}catch{}}",
    "  }",
    "}",
  ].join("");

  const res = await driver.exec(
    muxHost,
    ["node", "-e", restoreScript, "--", JSON.stringify(shimSnapshot)],
    {},
  );
  if (!res || res.code !== 0) {
    throw new Error(
      `restore-shim failed (exit ${res?.code ?? "?"}): ${(res?.stderr || res?.stdout || "").trim()}`,
    );
  }
}

const KILL_MATCHING_PROCS_SCRIPT = `
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const payload = JSON.parse(process.argv[1] || "{}");
const needles = (payload.needles || []).filter(Boolean);
const rawRoots = (payload.roots || []).filter(Boolean);
if ((needles.length === 0 && rawRoots.length === 0) || process.platform === "win32") process.exit(0);

const rootSet = new Set();
for (const root of rawRoots) {
  const norm = String(root).replace(/[\\\\/]+$/, "");
  if (norm) rootSet.add(norm);
  try {
    const real = fs.realpathSync(root).replace(/[\\\\/]+$/, "");
    if (real) rootSet.add(real);
  } catch {}
}
const roots = [...rootSet];

function pathMatchesRoots(candidate) {
  if (!candidate) return false;
  const norm = String(candidate).replace(/[\\\\/]+$/, "");
  for (const r of roots) {
    if (norm === r || norm.startsWith(r + "/")) return true;
  }
  return false;
}

function observerOwnedByRun(pid) {
  if (roots.length === 0 && needles.length === 0) return false;
  if (process.platform === "linux") {
    try {
      const cwd = fs.readlinkSync("/proc/" + pid + "/cwd");
      if (pathMatchesRoots(cwd)) return true;
    } catch {}
    try {
      const envBuf = fs.readFileSync("/proc/" + pid + "/environ", "utf8");
      for (const entry of envBuf.split("\\0")) {
        const eq = entry.indexOf("=");
        if (eq === -1) continue;
        const k = entry.slice(0, eq);
        const v = entry.slice(eq + 1);
        if (k === "XDG_STATE_HOME" || k === "XDG_CONFIG_HOME" || k === "XDG_CACHE_HOME" || k === "TMPDIR") {
          if (pathMatchesRoots(v) || needles.some((n) => v.includes(n))) return true;
        }
      }
    } catch {}
    try {
      for (const fd of fs.readdirSync("/proc/" + pid + "/fd")) {
        try {
          const target = fs.readlinkSync(path.join("/proc", String(pid), "fd", fd));
          if (pathMatchesRoots(target) || needles.some((n) => target.includes(n))) return true;
        } catch {}
      }
    } catch {}
    return false;
  }

  const lsof = spawnSync("lsof", ["-a", "-p", String(pid), "-Fn"], { encoding: "utf8", timeout: 5000 });
  if (!lsof.error && lsof.status === 0 && lsof.stdout) {
    for (const line of lsof.stdout.split(/\\r?\\n/)) {
      if (!line.startsWith("n")) continue;
      const p = line.slice(1);
      if (pathMatchesRoots(p) || needles.some((n) => p.includes(n))) return true;
    }
  }
  const psEnv = spawnSync("ps", ["eww", "-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 5000 });
  if (!psEnv.error && psEnv.status === 0 && psEnv.stdout) {
    const text = psEnv.stdout;
    for (const key of ["XDG_STATE_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "TMPDIR"]) {
      const re = new RegExp("(?:^|\\\\s)" + key + "=([^\\\\s]+)", "g");
      let m;
      while ((m = re.exec(text)) !== null) {
        if (pathMatchesRoots(m[1]) || needles.some((n) => m[1].includes(n))) return true;
      }
      for (const root of roots) {
        if (
          text.includes(key + "=" + root + "/") ||
          text.includes(key + "=" + root + " ") ||
          text.trimEnd().endsWith(key + "=" + root)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

const r = spawnSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8" });
if (r.error || r.status !== 0) {
  process.stderr.write("ps failed while stopping host background processes: " + (r.error ? r.error.message : (r.stderr || "exit " + r.status)));
  process.exit(1);
}
if (!r.stdout) process.exit(0);

const ppidByPid = new Map();
const rows = [];
for (const line of r.stdout.split(/\\r?\\n/)) {
  const m = line.trim().match(/^(\\d+)\\s+(\\d+)\\s+(.*)$/);
  if (!m) continue;
  const pid = Number(m[1]), ppid = Number(m[2]), args = m[3];
  ppidByPid.set(pid, ppid);
  rows.push({ pid, ppid, args });
}

const protectedPids = new Set();
let cur = process.pid;
while (cur && !protectedPids.has(cur)) {
  protectedPids.add(cur);
  cur = ppidByPid.get(cur);
}

const targetPids = [];
for (const row of rows) {
  if (protectedPids.has(row.pid)) continue;
  const directMatch = needles.some((n) => row.args.includes(n));
  const observerMatch = !directMatch && row.args.includes("_remote-observer") && observerOwnedByRun(row.pid);
  if (!directMatch && !observerMatch) continue;
  targetPids.push(row.pid);
  try { process.kill(row.pid, "SIGTERM"); } catch {}
}

if (targetPids.length > 0) {
  const waitUntil = Date.now() + 200;
  const sab = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < waitUntil) {
    const anyAlive = targetPids.some((pid) => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    });
    if (!anyAlive) break;
    Atomics.wait(sab, 0, 0, 25);
  }
  for (const pid of targetPids) {
    try { process.kill(pid, 0); process.kill(pid, "SIGKILL"); } catch {}
  }
}
`;

function collectRootVariants(runRoot) {
  const out = new Set();
  if (typeof runRoot !== "string" || runRoot.length === 0) return [];
  const norm = stripTrailingSlash(runRoot);
  if (norm) out.add(norm);
  try {
    const real = stripTrailingSlash(realpathSync(runRoot));
    if (real) out.add(real);
  } catch {
  }
  return [...out];
}

function pathMatchesAnyRoot(candidate, roots) {
  if (typeof candidate !== "string" || candidate.length === 0 || roots.length === 0) return false;
  const norm = stripTrailingSlash(candidate);
  for (const root of roots) {
    if (norm === root || norm.startsWith(`${root}/`)) return true;
  }
  return false;
}

const OBSERVER_ENV_KEYS = ["XDG_STATE_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "TMPDIR"];

function defaultInspectLocalProcessOwnership(pid, roots, execCommand) {
  if (roots.length === 0) return false;

  if (process.platform === "linux") {
    try {
      const cwd = readlinkSync(`/proc/${pid}/cwd`);
      if (pathMatchesAnyRoot(cwd, roots)) return true;
    } catch {
    }
    try {
      const envText = readFileSync(`/proc/${pid}/environ`, "utf8");
      for (const entry of envText.split("\0")) {
        const eqIdx = entry.indexOf("=");
        if (eqIdx === -1) continue;
        const key = entry.slice(0, eqIdx);
        const val = entry.slice(eqIdx + 1);
        if (OBSERVER_ENV_KEYS.includes(key) && pathMatchesAnyRoot(val, roots)) {
          return true;
        }
      }
    } catch {
    }
    try {
      const fdDir = `/proc/${pid}/fd`;
      for (const fd of readdirSync(fdDir)) {
        try {
          const target = readlinkSync(join(fdDir, fd));
          if (pathMatchesAnyRoot(target, roots)) return true;
        } catch {
        }
      }
    } catch {
    }
    return false;
  }

  if (typeof execCommand === "function") {
    try {
      const lsofRes = execCommand("lsof", ["-a", "-p", String(pid), "-Fn"], { timeoutMs: 5_000 });
      if (lsofRes && lsofRes.code === 0 && lsofRes.stdout) {
        for (const line of lsofRes.stdout.split(/\r?\n/)) {
          if (!line.startsWith("n")) continue;
          if (pathMatchesAnyRoot(line.slice(1), roots)) return true;
        }
      }
    } catch {
    }
    try {
      const psEnvRes = execCommand("ps", ["eww", "-o", "command=", "-p", String(pid)], {
        timeoutMs: 5_000,
      });
      if (psEnvRes && psEnvRes.code === 0 && psEnvRes.stdout) {
        const text = psEnvRes.stdout;
        for (const key of OBSERVER_ENV_KEYS) {
          const re = new RegExp(`(?:^|\\s)${key}=([^\\s]+)`, "g");
          let match;
          while ((match = re.exec(text)) !== null) {
            if (pathMatchesAnyRoot(match[1], roots)) return true;
          }
          for (const root of roots) {
            if (
              text.includes(`${key}=${root}/`) ||
              text.includes(`${key}=${root} `) ||
              text.trimEnd().endsWith(`${key}=${root}`)
            ) {
              return true;
            }
          }
        }
      }
    } catch {
    }
  }

  return false;
}

function sleepMs(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

export async function killLocalMatchingProcesses(
  needles,
  execCommand,
  { runRoot = null, inspectProcessOwnership = null, killProcess = null } = {},
) {
  const filtered = (needles ?? []).filter((n) => typeof n === "string" && n.length > 0);
  const roots = collectRootVariants(runRoot);
  if ((filtered.length === 0 && roots.length === 0) || process.platform === "win32") return [];
  if (typeof execCommand !== "function") return [];

  const killedPids = [];
  const sendSignal = (pid, sig) => {
    if (typeof killProcess === "function") return killProcess(pid, sig);
    return process.kill(pid, sig);
  };

  const res = execCommand("ps", ["-eo", "pid=,ppid=,args="], { timeoutMs: 5_000 });
  if (!res || res.code !== 0) {
    throw new Error(
      `local ps failed while stopping matching processes (exit ${res?.code ?? "?"}): ${(res?.stderr || res?.stdout || "").trim()}`,
    );
  }
  if (!res.stdout) return [];
  const ppidByPid = new Map();
  const rows = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    ppidByPid.set(pid, ppid);
    rows.push({ pid, ppid, args: m[3] });
  }
  const protectedPids = new Set();
  let cur = process.pid;
  while (cur && !protectedPids.has(cur)) {
    protectedPids.add(cur);
    cur = ppidByPid.get(cur);
  }

  const targets = [];
  for (const row of rows) {
    if (protectedPids.has(row.pid)) continue;
    const directMatch = filtered.some((n) => row.args.includes(n));
    let observerMatch = false;
    if (!directMatch && row.args.includes("_remote-observer") && roots.length > 0) {
      observerMatch =
        typeof inspectProcessOwnership === "function"
          ? Boolean(await inspectProcessOwnership(row.pid, row.args, roots))
          : defaultInspectLocalProcessOwnership(row.pid, roots, execCommand);
    }
    if (!directMatch && !observerMatch) continue;
    targets.push(row.pid);
  }

  for (const pid of targets) {
    killedPids.push(pid);
    try {
      sendSignal(pid, "SIGTERM");
    } catch {
    }
  }

  if (targets.length > 0) {
    const deadline = Date.now() + 250;
    while (Date.now() < deadline) {
      const anyAlive = targets.some((pid) => {
        try {
          sendSignal(pid, 0);
          return true;
        } catch {
          return false;
        }
      });
      if (!anyAlive) break;
      await sleepMs(25);
    }
    for (const pid of targets) {
      try {
        sendSignal(pid, 0);
        sendSignal(pid, "SIGKILL");
      } catch {
      }
    }
  }
  return killedPids;
}

export async function stopHostBackgroundProcesses({
  driver,
  muxHost,
  hostSession,
  runRoot = null,
  runPrefix = "",
  execCommand = null,
  inspectProcessOwnership = null,
  killProcess = null,
}) {
  const errors = [];
  try {
    await killLocalMatchingProcesses([runRoot, runPrefix], execCommand, {
      runRoot,
      inspectProcessOwnership,
      killProcess,
    });
  } catch (err) {
    errors.push(
      `local process stop failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const remoteNeedles = [hostSession?.hostWorkrexRunRoot, runPrefix].filter(Boolean);
  const remoteRoots = [
    hostSession?.hostWorkrexRunRoot,
    hostSession?.hostProjectsRunDir,
  ].filter(Boolean);
  if ((remoteNeedles.length > 0 || remoteRoots.length > 0) && typeof driver?.exec === "function") {
    try {
      const res = await driver.exec(
        muxHost,
        [
          "node",
          "-e",
          KILL_MATCHING_PROCS_SCRIPT,
          "--",
          JSON.stringify({ needles: remoteNeedles, roots: remoteRoots }),
        ],
        {},
      );
      if (!res || res.code !== 0) {
        errors.push(
          `remote process stop failed (exit ${res?.code ?? "?"}): ${(res?.stderr || res?.stdout || "").trim()}`,
        );
      }
    } catch (err) {
      errors.push(
        `remote process stop failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (errors.length > 0) {
    throw new Error(`stopHostBackgroundProcesses failed: ${errors.join("; ")}`);
  }
}

export async function cleanupHostSlot({
  driver,
  muxHost,
  hostSession,
  slotId,
  runPrefix,
  mux = "rex",
  tool = undefined,
  runRoot = null,
  execCommand = null,
  candidateNames = [],
  onCleanupStep = null,
  inspectProcessOwnership = null,
  killProcess = null,
}) {
  const errors = [];
  const step = (name) => {
    if (typeof onCleanupStep === "function") onCleanupStep(name);
  };
  const isWorkrexSlot =
    tool === "workrex" || (tool === undefined && Boolean(hostSession?.hostWorkrexRunRoot));

  let exclusiveSessionIds = new Set();
  let shimRestoreFailed = false;
  let stopBackgroundFailed = false;
  if (isWorkrexSlot) {
    step("restore-shim");
    if (hostSession?.shimSnapshot) {
      try {
        await restoreHostShim({ driver, muxHost, shimSnapshot: hostSession.shimSnapshot });
      } catch (err) {
        shimRestoreFailed = true;
        errors.push(err instanceof Error ? err : new Error(String(err)));
      }
    }

    exclusiveSessionIds = await discoverExclusivePrefixedRexSessionIds(
      driver,
      muxHost,
      runPrefix,
      mux,
    );

    step("kill-background");
    try {
      await stopHostBackgroundProcesses({
        driver,
        muxHost,
        hostSession,
        runRoot,
        runPrefix,
        execCommand,
        inspectProcessOwnership,
        killProcess,
      });
    } catch (err) {
      stopBackgroundFailed = true;
      errors.push(err instanceof Error ? err : new Error(String(err)));
    }
  }

  step("close-host-sessions");
  try {
    await closePrefixedHostSessions(driver, muxHost, runPrefix, mux, candidateNames, {
      exclusiveSessionIds,
    });
  } catch (err) {
    errors.push(
      new Error(`close-host-sessions failed: ${err instanceof Error ? err.message : String(err)}`),
    );
  }

  step("remove-host-dirs");
  const dirsToRemove = [];
  if (hostSession?.hostProjectsRunDir && hostSession.hostProjectsRunDir.includes(runPrefix)) {
    dirsToRemove.push(`${hostSession.hostProjectsRunDir}/${slotId}`);
  }
  if (
    !shimRestoreFailed &&
    !stopBackgroundFailed &&
    hostSession?.hostWorkrexRunRoot &&
    hostSession.hostWorkrexRunRoot.includes(runPrefix)
  ) {
    dirsToRemove.push(`${hostSession.hostWorkrexRunRoot}/${slotId}`);
  }
  if (dirsToRemove.length > 0) {
    try {
      const res = await driver.exec(
        muxHost,
        [
          "node",
          "-e",
          'const fs=require("node:fs");for(const d of process.argv.slice(1))fs.rmSync(d,{recursive:true,force:true});',
          "--",
          ...dirsToRemove,
        ],
        {},
      );
      if (!res || res.code !== 0) {
        throw new Error(
          `remove-host-slot-dirs failed (exit ${res?.code ?? "?"}): ${(res?.stderr || res?.stdout || "").trim()}`,
        );
      }
    } catch (err) {
      errors.push(err instanceof Error ? err : new Error(String(err)));
    }
  }

  if (errors.length > 0) {
    throw new Error(`host slot cleanup failed: ${errors.map((e) => e.message).join("; ")}`);
  }
}

export function deletePrefixedRemoteBranches({
  templateRepoDir,
  runPrefix,
  gitConfigPath,
  sourceEnv = {},
  nodeRoots = [],
  execCommand,
}) {
  if (!templateRepoDir || !existsSync(templateRepoDir)) return [];
  const gitEnv = buildRemoteGitEnv(sourceEnv, gitConfigPath, nodeRoots);
  const listRemoteBranches = () => {
    const res = execCommand("git", ["-C", templateRepoDir, "ls-remote", "--heads", "origin"], {
      env: gitEnv,
      timeoutMs: 30_000,
    });
    if (!res || res.code !== 0) {
      throw new Error(
        `git ls-remote failed (exit ${res?.code ?? "?"}): ${(res?.stderr || res?.stdout || "").trim()}`,
      );
    }
    const matched = [];
    for (const rawLine of res.stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split(/\s+/);
      const ref = parts[1] ?? "";
      if (!ref.startsWith("refs/heads/")) continue;
      const shortName = ref.slice("refs/heads/".length);
      if (shortName.startsWith(runPrefix)) {
        matched.push(shortName);
      }
    }
    return matched;
  };

  const toDelete = listRemoteBranches();
  if (toDelete.length > 0) {
    const delRes = execCommand(
      "git",
      ["-C", templateRepoDir, "push", "origin", "--delete", ...toDelete],
      { env: gitEnv, timeoutMs: 30_000 },
    );
    if (!delRes || delRes.code !== 0) {
      throw new Error(
        `failed to delete remote branches [${toDelete.join(", ")}] (exit ${delRes?.code ?? "?"}): ${(delRes?.stderr || delRes?.stdout || "").trim()}`,
      );
    }
  }

  const surviving = listRemoteBranches();
  if (surviving.length > 0) {
    throw new Error(`prefixed remote branches survived cleanup: ${surviving.join(", ")}`);
  }
  return toDelete;
}

export async function cleanupHostRun({
  driver,
  muxHost,
  hostSession,
  runPrefix,
  templateRepoDir,
  gitConfigPath,
  sourceEnv = {},
  nodeRoots = [],
  execCommand,
  runRoot,
  mux = "rex",
  candidateNames = [],
  onCleanupStep = null,
  inspectProcessOwnership = null,
  killProcess = null,
}) {
  const errors = [];
  const step = (name) => {
    if (typeof onCleanupStep === "function") onCleanupStep(name);
  };

  let shimRestoreFailed = false;
  let stopBackgroundFailed = false;

  step("restore-shim");
  if (hostSession?.shimSnapshot) {
    try {
      await restoreHostShim({ driver, muxHost, shimSnapshot: hostSession.shimSnapshot });
    } catch (err) {
      shimRestoreFailed = true;
      errors.push(err instanceof Error ? err : new Error(String(err)));
    }
  }

  const exclusiveSessionIds = await discoverExclusivePrefixedRexSessionIds(
    driver,
    muxHost,
    runPrefix,
    mux,
  );

  step("kill-background");
  try {
    await stopHostBackgroundProcesses({
      driver,
      muxHost,
      hostSession,
      runRoot,
      runPrefix,
      execCommand,
      inspectProcessOwnership,
      killProcess,
    });
  } catch (err) {
    stopBackgroundFailed = true;
    errors.push(err instanceof Error ? err : new Error(String(err)));
  }

  step("close-host-sessions");
  try {
    await closePrefixedHostSessions(driver, muxHost, runPrefix, mux, candidateNames, {
      exclusiveSessionIds,
    });
  } catch (err) {
    errors.push(
      new Error(`close-host-sessions failed: ${err instanceof Error ? err.message : String(err)}`),
    );
  }

  step("remove-host-dirs");
  try {
    const dirsToRemove = [];
    if (hostSession?.hostWorkrexRunRoot && !shimRestoreFailed && !stopBackgroundFailed) {
      const wr = stripTrailingSlash(hostSession.hostWorkrexRunRoot);
      const op = stripTrailingSlash(hostSession.operatorNodeRoot ?? "");
      if (!wr.includes(runPrefix) || (op && wr === op)) {
        throw new Error(`refused unsafe host Workrex dir removal: "${wr}"`);
      }
      dirsToRemove.push(wr);
    }
    if (hostSession?.hostProjectsRunDir) {
      const pr = stripTrailingSlash(hostSession.hostProjectsRunDir);
      const base = stripTrailingSlash(hostSession.hostProjectsBase ?? "");
      if (
        !(pr.endsWith(`/${runPrefix}`) || pr.endsWith(`\\${runPrefix}`)) ||
        (base && pr === base)
      ) {
        throw new Error(`refused unsafe host projects dir removal: "${pr}"`);
      }
      dirsToRemove.push(pr);
    }
    if (dirsToRemove.length > 0) {
      const rmScript = [
        'const fs=require("node:fs");',
        "const survivors=[];",
        "for(const d of process.argv.slice(1)){",
        "  fs.rmSync(d,{recursive:true,force:true});",
        "  if(fs.existsSync(d)) survivors.push(d);",
        "}",
        'if(survivors.length>0){process.stderr.write("surviving host dirs: "+survivors.join(", "));process.exit(1);}',
      ].join("");
      const res = await driver.exec(muxHost, ["node", "-e", rmScript, "--", ...dirsToRemove], {});
      if (!res || res.code !== 0) {
        throw new Error(
          `remove-host-dirs failed (exit ${res?.code ?? "?"}): ${(res?.stderr || res?.stdout || "").trim()}`,
        );
      }
    }
  } catch (err) {
    errors.push(err instanceof Error ? err : new Error(String(err)));
  }

  step("delete-remote-branches");
  if (templateRepoDir && existsSync(templateRepoDir)) {
    try {
      deletePrefixedRemoteBranches({
        templateRepoDir,
        runPrefix,
        gitConfigPath,
        sourceEnv,
        nodeRoots,
        execCommand,
      });
    } catch (err) {
      errors.push(err instanceof Error ? err : new Error(String(err)));
    }
  }

  step("verify-workrex-version");
  if (hostSession?.shimSnapshot?.exists === true && hostSession?.shimSnapshot?.untouched !== true) {
    try {
      const res = await driver.exec(
        muxHost,
        [hostSession.shimSnapshot.shimPath, "--version"],
        {},
      );
      if (!res || res.code !== 0) {
        throw new Error(
          `restored workrex --version check failed (exit ${res?.code ?? "?"}): ${(res?.stderr || res?.stdout || "").trim()}`,
        );
      }
    } catch (err) {
      errors.push(err instanceof Error ? err : new Error(String(err)));
    }
  }

  if (errors.length > 0) {
    throw new Error(`host parity cleanup failed: ${errors.map((e) => e.message).join("; ")}`);
  }
}
