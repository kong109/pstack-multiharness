import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { basename, delimiter as PATH_DELIMITER, isAbsolute, join, resolve } from "node:path";

import { loadConfig } from "../../plugins/pstack/skills/lane/scripts/lib/config.mjs";
import { defaultContext, resolveDirs } from "../../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { parseYaml } from "../../plugins/pstack/skills/lane/scripts/lib/yaml.mjs";
import { scrubPath } from "./env.mjs";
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

export function resolveScratchRepoUrl(parityRepo) {
  const trimmed = String(parityRepo ?? "").trim();
  if (GITHUB_SLUG_RE.test(trimmed) && !existsSync(trimmed)) {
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

function buildRemoteGitEnv(sourceEnv, gitConfigPath, nodeRoots = []) {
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

export function buildHostLaneTable(operatorHosts, runPrefix, slotId) {
  const out = {};
  for (const [name, entry] of Object.entries(operatorHosts ?? {})) {
    if (!entry || typeof entry !== "object") continue;
    const next = {
      os: entry.os,
      projects: `${stripTrailingSlash(entry.projects)}/${runPrefix}/${slotId}`,
    };
    for (const muxKey of ["rex", "tuios", "herdr"]) {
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
}) {
  const probeScript =
    'const os=require("node:os");process.stdout.write(JSON.stringify({home:os.homedir(),nodePath:process.execPath,platform:process.platform}));';
  const probe = await execRemoteNodeJson(driver, muxHost, probeScript, [], "host environment probe");

  const hostHome = probe.home;
  const hostNodePath = probe.nodePath;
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
      '    process.stderr.write("shim path is neither a regular file nor a symlink");process.exit(1);',
      "  }",
      "}catch(e){",
      '  if(e&&e.code==="ENOENT"){',
      "    process.stdout.write(JSON.stringify({exists:false,shimPath}));",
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

    hostWorkrexRunRoot = `${stripTrailingSlash(hostHome)}/.workrex-parity-${runPrefix}`;
  }

  const hostProjectsBase = stripTrailingSlash(
    expandLeadingTilde(hostPlan.hostEntry.projects, hostHome),
  );
  const hostProjectsRunDir = `${hostProjectsBase}/${runPrefix}`;
  const hostStubDir = `${hostProjectsRunDir}/_stub/lane-parity`;
  const hostPluginPath = `${hostProjectsRunDir}/_stub/plugin.mjs`;
  const hostStubPath = `${hostStubDir}/stub-agent.mjs`;

  const mkdirDirs = [hostStubDir];
  if (hostWorkrexRunRoot) mkdirDirs.push(hostWorkrexRunRoot);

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

  return {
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
}

export async function prepareHostWorkrexSlot({ driver, muxHost, hostSession, slotId }) {
  const slotNodeRoot = `${hostSession.hostWorkrexRunRoot}/${slotId}`;
  const copyScript = [
    'const fs=require("node:fs"),path=require("node:path");',
    "const srcBin=path.join(process.argv[1],\"bin\");",
    "const dstRoot=process.argv[2];",
    'const dstBin=path.join(dstRoot,"bin");',
    "fs.mkdirSync(dstRoot,{recursive:true});",
    "fs.rmSync(dstBin,{recursive:true,force:true});",
    "fs.cpSync(srcBin,dstBin,{recursive:true,preserveTimestamps:true,verbatimSymlinks:true});",
    "function syncModes(src,dst){",
    "  for(const ent of fs.readdirSync(src,{withFileTypes:true})){",
    "    const s=path.join(src,ent.name),d=path.join(dst,ent.name);",
    "    if(ent.isSymbolicLink()) continue;",
    "    const st=fs.lstatSync(s);",
    "    if(ent.isDirectory()){ syncModes(s,d); try{fs.chmodSync(d,st.mode&0o7777);}catch{} }",
    "    else if(ent.isFile()){ try{fs.chmodSync(d,st.mode&0o7777);}catch{} }",
    "  }",
    "}",
    "syncModes(srcBin,dstBin);",
  ].join("");
  const res = await driver.exec(
    muxHost,
    ["node", "-e", copyScript, "--", hostSession.operatorNodeRoot, slotNodeRoot],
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
  if (r.error || r.status !== 0) return "";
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
    const base = path.basename(wt.path.replace(/[\\\\/]+$/, ""));
    return base.startsWith(runPrefix) || (typeof wt.branch === "string" && wt.branch.startsWith(runPrefix));
  })
  .sort((a, b) => a.path.localeCompare(b.path));

const refsOut = git(["for-each-ref", "--format=%(refname:short)\\t%(tree)", "refs/heads"]);
const branches = [];
for (const rawLine of refsOut.split(/\\r?\\n/)) {
  const line = rawLine.trim();
  if (!line) continue;
  const [name, tree = ""] = line.split("\\t");
  if (!name || !name.startsWith(runPrefix)) continue;
  const countStr = git(["rev-list", "--count", "refs/heads/" + name]).trim();
  branches.push({ name, commits: Number(countStr || "0"), tree });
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

async function collectHostRexSessions(driver, muxHost, runPrefix) {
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
      const windowCount = Array.isArray(full.windows)
        ? full.windows.length
        : (full.window_count ?? full.windowCount ?? 0);
      descriptors.push({
        kind: "session",
        label: sLabel,
        windowCount,
        blockCount: countRexSessionBlocks(full),
      });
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

  descriptors.sort((a, b) => a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label));
  return descriptors;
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
      out.session = await collectHostRexSessions(driver, muxHost, runPrefix);
    } else {
      const descriptors = [];
      if (typeof driver.find === "function") {
        const names = new Set();
        for (const wt of out.worktrees) {
          const base = basename(String(wt.path ?? "").replace(/[\\/]+$/, ""));
          if (base.includes(runPrefix)) names.add(base);
          if (typeof wt.branch === "string" && wt.branch.includes(runPrefix)) names.add(wt.branch);
        }
        for (const br of out.branches) {
          if (typeof br.name === "string" && br.name.includes(runPrefix)) names.add(br.name);
        }
        for (const name of names) {
          try {
            const ref = await driver.find(muxHost, name);
            if (ref) {
              descriptors.push({ kind: "session", label: name, windowCount: 1, blockCount: 1 });
            }
          } catch {
          }
        }
      }
      descriptors.sort((a, b) => a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label));
      out.session = descriptors;
    }
  }
  return out;
}

async function closePrefixedHostSessions(driver, muxHost, runPrefix, mux) {
  if (mux === "rex") {
    const listRes = await driver.exec(
      muxHost,
      ["rex", "--autostart=false", "api", "call", "session.list", "{}"],
      {},
    );
    if (!listRes || listRes.code !== 0 || !listRes.stdout.trim()) return;
    let parsed;
    try {
      parsed = JSON.parse(listRes.stdout);
    } catch {
      return;
    }
    const sessions = extractRexSessions(parsed);
    for (const s of sessions) {
      const sId = s.id ?? s.session_id ?? s.sessionId;
      const sLabel = typeof s.label === "string" ? s.label : s.name ?? "";
      if (sId && sLabel.includes(runPrefix)) {
        await driver.exec(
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
        continue;
      }
      let windows = Array.isArray(s.windows) ? s.windows : null;
      if (!windows && sId) {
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
        if (viewRes && viewRes.code === 0 && viewRes.stdout.trim()) {
          try {
            const detail = JSON.parse(viewRes.stdout);
            if (Array.isArray(detail?.windows)) windows = detail.windows;
          } catch {
          }
        }
      }
      if (Array.isArray(windows) && windows.length > 0) {
        const matching = windows.filter((w) => {
          const wLabel = typeof w.label === "string" ? w.label : w.name ?? "";
          return wLabel.includes(runPrefix);
        });
        if (matching.length === 0) continue;
        if (sId && matching.length === windows.length) {
          await driver.exec(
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
          continue;
        }
        for (const w of matching) {
          const wId = w.id ?? w.window_id ?? w.windowId;
          if (wId && sId) {
            await driver.exec(
              muxHost,
              ["rex", "--autostart=false", "window", "close", "-s", sId, wId],
              {},
            );
          }
        }
      }
    }
  }
}

export async function cleanupHostSlot({
  driver,
  muxHost,
  hostSession,
  slotId,
  runPrefix,
  mux = "rex",
}) {
  await closePrefixedHostSessions(driver, muxHost, runPrefix, mux);

  const dirsToRemove = [];
  if (hostSession.hostProjectsRunDir && hostSession.hostProjectsRunDir.includes(runPrefix)) {
    dirsToRemove.push(`${hostSession.hostProjectsRunDir}/${slotId}`);
  }
  if (hostSession.hostWorkrexRunRoot && hostSession.hostWorkrexRunRoot.includes(runPrefix)) {
    dirsToRemove.push(`${hostSession.hostWorkrexRunRoot}/${slotId}`);
  }
  if (dirsToRemove.length === 0) return;

  await driver.exec(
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
}

const KILL_MATCHING_PROCS_SCRIPT = `
const { spawnSync } = require("node:child_process");
const needles = process.argv.slice(1).filter(Boolean);
if (needles.length === 0 || process.platform === "win32") process.exit(0);
const r = spawnSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8" });
if (r.error || r.status !== 0 || !r.stdout) process.exit(0);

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

for (const row of rows) {
  if (protectedPids.has(row.pid)) continue;
  if (!needles.some((n) => row.args.includes(n))) continue;
  try { process.kill(row.pid, "SIGTERM"); } catch {}
  try { process.kill(row.pid, "SIGKILL"); } catch {}
}
`;

function killLocalMatchingProcesses(needles, execCommand) {
  const filtered = needles.filter((n) => typeof n === "string" && n.length > 0);
  if (filtered.length === 0 || process.platform === "win32") return;
  try {
    const res = execCommand("ps", ["-eo", "pid=,ppid=,args="], { timeoutMs: 5_000 });
    if (!res || res.code !== 0 || !res.stdout) return;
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
    for (const row of rows) {
      if (protectedPids.has(row.pid)) continue;
      if (!filtered.some((n) => row.args.includes(n))) continue;
      try {
        process.kill(row.pid, "SIGTERM");
      } catch {
      }
      try {
        process.kill(row.pid, "SIGKILL");
      } catch {
      }
    }
  } catch {
  }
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
  onCleanupStep = null,
}) {
  const errors = [];
  const step = (name) => {
    if (typeof onCleanupStep === "function") onCleanupStep(name);
  };

  step("restore-shim");
  if (hostSession?.shimSnapshot) {
    try {
      const snap = hostSession.shimSnapshot;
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
        "  fs.rmSync(shimPath,{force:true});",
        "  let stillExists=false;",
        "  try{fs.lstatSync(shimPath);stillExists=true;}catch(e){if(e&&e.code!==\"ENOENT\")throw e;}",
        '  if(stillExists) throw new Error("shim survived removal");',
        "}",
      ].join("");
      const res = await driver.exec(
        muxHost,
        ["node", "-e", restoreScript, "--", JSON.stringify(snap)],
        {},
      );
      if (!res || res.code !== 0) {
        throw new Error(
          `restore-shim failed (exit ${res?.code ?? "?"}): ${(res?.stderr || res?.stdout || "").trim()}`,
        );
      }
    } catch (err) {
      errors.push(err instanceof Error ? err : new Error(String(err)));
    }
  }

  step("kill-background");
  try {
    killLocalMatchingProcesses([runRoot, runPrefix], execCommand);
  } catch {
  }
  try {
    const remoteNeedles = [hostSession?.hostWorkrexRunRoot, runPrefix].filter(Boolean);
    if (remoteNeedles.length > 0) {
      await driver.exec(
        muxHost,
        ["node", "-e", KILL_MATCHING_PROCS_SCRIPT, "--", ...remoteNeedles],
        {},
      );
    }
  } catch {
  }

  step("close-host-sessions");
  try {
    await closePrefixedHostSessions(driver, muxHost, runPrefix, mux);
  } catch (err) {
    errors.push(
      new Error(`close-host-sessions failed: ${err instanceof Error ? err.message : String(err)}`),
    );
  }

  step("remove-host-dirs");
  try {
    const dirsToRemove = [];
    if (hostSession?.hostWorkrexRunRoot) {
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
    } catch (err) {
      errors.push(err instanceof Error ? err : new Error(String(err)));
    }
  }

  step("verify-workrex-version");
  if (hostSession?.shimSnapshot?.exists === true) {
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
