import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { loadDriver } from "../../plugins/pstack/skills/lane/scripts/lib/drivers/index.mjs";
import { LOADED_CASE_META, expandCase, loadCases } from "./cases.mjs";
import { compareFacts, detectLeakage, formatCaseLine } from "./compare.mjs";
import {
  assertLaunchGuard,
  buildRunGitConfig,
  buildToolConfigs,
  buildToolEnv,
  buildWindowsRexPipeAddress,
  readSourceEnv,
  resolveLaneEntry,
  resolveMuxBinary,
  resolveWorkrexBinary,
  scrubPath,
} from "./env.mjs";
import {
  buildHostLaneTable,
  buildRemoteGitEnv,
  cleanupHostRun,
  cleanupHostSlot,
  cloneScratchRepo,
  collectHostFacts,
  deletePrefixedRemoteBranches,
  loadHostTarget,
  prepareHostProjectsSlot,
  prepareHostRun,
  prepareHostWorkrexSlot,
  resolveWorkrexPinName,
} from "./hosts.mjs";
import {
  VALID_MUXES,
  caseNeedsAgentState,
  createDriverSessionAdapter,
  extractPrefixedSessionCandidates,
  injectMuxFlag,
  resolveCaseAgentKind,
  resolveMuxServerEnv,
} from "./mux.mjs";
import { normalizeValue } from "./normalize.mjs";
import { ensureRealDir, joinCheckedCasePath } from "./path-guard.mjs";
import {
  ALLOWED_STUB_AGENTS,
  ParityRefusalError,
  validateCase,
  validateSetupStep,
} from "./policy.mjs";
import {
  assertPaneIsolationReport,
  createRexAdapter,
  createShortSocketDir,
  resolveRexBinary,
  startRexServer,
  verifyRexPaneIsolation,
} from "./rex.mjs";

export const DEFAULT_TOOL_TIMEOUT_MS = 30_000;
export const DEFAULT_HOST_TOOL_TIMEOUT_MS = 90_000;
export const DEFAULT_HOST_HERDR_TOOL_TIMEOUT_MS = 120_000;
export const MAX_TOOL_TIMEOUT_MS = 600_000;

export function resolveToolTimeoutMs({ host = null, mux = "rex", toolTimeoutMs } = {}) {
  if (toolTimeoutMs === undefined || toolTimeoutMs === null) {
    if (!host) return DEFAULT_TOOL_TIMEOUT_MS;
    return mux === "herdr" ? DEFAULT_HOST_HERDR_TOOL_TIMEOUT_MS : DEFAULT_HOST_TOOL_TIMEOUT_MS;
  }
  if (
    typeof toolTimeoutMs !== "number" ||
    !Number.isSafeInteger(toolTimeoutMs) ||
    toolTimeoutMs <= 0 ||
    toolTimeoutMs > MAX_TOOL_TIMEOUT_MS
  ) {
    throw new ParityRefusalError(
      "invalid-timeout",
      `toolTimeoutMs must be a positive integer between 1 and ${MAX_TOOL_TIMEOUT_MS}, got "${toolTimeoutMs}"`,
    );
  }
  return toolTimeoutMs;
}

export class ParityTimeoutError extends Error {
  constructor(tool, argv, timeoutMs) {
    const cmdText = Array.isArray(argv) ? argv.join(" ") : String(argv ?? "");
    super(`parity tool "${tool}" timed out after ${timeoutMs}ms: ${cmdText}`);
    this.name = "ParityTimeoutError";
    this.tool = tool;
    this.argv = argv;
    this.timeoutMs = timeoutMs;
  }
}

class ParityInterruptedError extends Error {
  constructor(signal) {
    super(`parity run interrupted by ${signal}`);
    this.name = "ParityInterruptedError";
    this.signal = signal;
  }
}

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(MODULE_DIR, "../..");
const STUB_AGENT_PATH = join(MODULE_DIR, "stub-agent.mjs");
const PLUGIN_PATH = join(DEFAULT_REPO_ROOT, "tools", "plugin.mjs");
const PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DEFAULT_STUB_AGENT_TYPES = Object.freeze({
  claude: { type: "claude" },
  codex: { type: "codex" },
  grok: { type: "grok" },
  muse: { type: "muse" },
  stub: { type: "claude" },
});
const TERMINATION_SIGNALS =
  process.platform === "win32" ? ["SIGINT", "SIGTERM"] : ["SIGINT", "SIGTERM", "SIGHUP"];
const SIGNAL_NUMBERS = Object.freeze({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 });

function assertRunCreatedSocketDir(candidateDir, { ownedSocketDir, runRoot }) {
  if (typeof candidateDir !== "string" || candidateDir.length === 0 || !isAbsolute(candidateDir)) {
    throw new ParityRefusalError(
      "invalid-rex-server",
      `socket directory must be an absolute path created by this run, got "${candidateDir ?? ""}"`,
    );
  }
  if (typeof ownedSocketDir !== "string" || ownedSocketDir.length === 0) {
    throw new ParityRefusalError("invalid-rex-server", "this run did not create a socket directory");
  }
  let st;
  try {
    st = lstatSync(candidateDir);
  } catch (err) {
    throw new ParityRefusalError(
      "invalid-rex-server",
      `socket directory "${candidateDir}" is unavailable: ${err?.message ?? String(err)}`,
    );
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new ParityRefusalError(
      "invalid-rex-server",
      `socket directory "${candidateDir}" must be a real directory created by this run`,
    );
  }
  const realCandidate = realpathSync(candidateDir);
  if (realCandidate !== ownedSocketDir) {
    throw new ParityRefusalError(
      "invalid-rex-server",
      `refused socket directory "${candidateDir}" that was not created by this run`,
    );
  }
  const insideRunRoot = Boolean(runRoot) && realCandidate === join(runRoot, "_sock");
  const shortBaseReal = realpathSync(process.platform === "win32" ? tmpdir() : "/tmp");
  const isShortSocketDir =
    dirname(realCandidate) === shortBaseReal && basename(realCandidate).startsWith("rx");
  if (!insideRunRoot && !isShortSocketDir) {
    throw new ParityRefusalError(
      "invalid-rex-server",
      `refused socket directory "${candidateDir}" outside allowed run socket locations`,
    );
  }
  return realCandidate;
}

const SAFE_REMOTE_GIT_FLAGS = Object.freeze([
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.editor=true",
  "-c",
  "sequence.editor=true",
  "-c",
  "core.pager=cat",
  "-c",
  "commit.gpgSign=false",
  "-c",
  "tag.gpgSign=false",
  "-c",
  "gpg.program=false",
  "-c",
  "diff.external=",
]);

const SAFE_GIT_FLAGS = Object.freeze([
  ...SAFE_REMOTE_GIT_FLAGS,
  "-c",
  "core.sshCommand=false",
  "-c",
  "credential.helper=",
  "-c",
  "protocol.allow=never",
]);

function defaultExecCommand(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: opts.env,
    timeout: opts.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS,
    killSignal: "SIGKILL",
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.error) throw res.error;
  return {
    code: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function defaultExecTool({
  tool,
  binaryPath,
  nodePath,
  argv,
  cwd,
  env,
  timeoutMs = DEFAULT_TOOL_TIMEOUT_MS,
  onSpawn,
  getInterruptedSignal,
}) {
  const execCmd = tool === "lane" ? nodePath : binaryPath;
  const execArgs = tool === "lane" ? [binaryPath, ...argv] : argv;
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(execCmd, execArgs, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (typeof onSpawn === "function") onSpawn(child);

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let childExited = false;
    let settled = false;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) rejectPromise(err);
      else resolvePromise(value);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
      }
      if (childExited) {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(new ParityTimeoutError(tool, argv, timeoutMs));
      }
    }, timeoutMs);

    child.once("error", (err) => {
      finish(err);
    });

    child.once("exit", () => {
      childExited = true;
      const sig = typeof getInterruptedSignal === "function" ? getInterruptedSignal() : null;
      if (sig) {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(new ParityInterruptedError(sig));
        return;
      }
      if (timedOut) {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(new ParityTimeoutError(tool, argv, timeoutMs));
      }
    });

    child.once("close", (code) => {
      const sig = typeof getInterruptedSignal === "function" ? getInterruptedSignal() : null;
      if (sig) {
        finish(new ParityInterruptedError(sig));
      } else if (timedOut) {
        finish(new ParityTimeoutError(tool, argv, timeoutMs));
      } else {
        finish(null, { code: code ?? 1, stdout, stderr });
      }
    });
  });
}

function buildCleanHelperEnv(sourceEnv, runDirs, nodeRoots) {
  const env = {
    PATH: scrubPath(sourceEnv.PATH ?? "", { nodeRoots, excludeInstalledTools: true }),
    HOME: runDirs.helperHome,
    TMPDIR: runDirs.tmp,
    XDG_CONFIG_HOME: runDirs.config,
    XDG_STATE_HOME: runDirs.state,
    XDG_CACHE_HOME: runDirs.cache,
    CLAUDE_CONFIG_DIR: runDirs.claude,
    CODEX_HOME: runDirs.codex,
    GROK_HOME: runDirs.grok,
    PI_CODING_AGENT_DIR: runDirs.pi,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  if (sourceEnv.USER) env.USER = sourceEnv.USER;
  return env;
}

function buildTemplateGitEnv(sourceEnv, tmpDir, homeDir, nodeRoots) {
  const env = {
    PATH: scrubPath(sourceEnv.PATH ?? "", { nodeRoots, excludeInstalledTools: true }),
    HOME: homeDir,
    TMPDIR: tmpDir,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  if (sourceEnv.USER) env.USER = sourceEnv.USER;
  return env;
}

function runHelperCommand(execCommand, cmd, args, opts) {
  const res = execCommand(cmd, args, opts);
  if (res.code !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed (exit ${res.code}): ${res.stderr.trim()}`);
  }
  return res.stdout;
}

function runSafeGit(execCommand, repoDir, args, helperEnv) {
  return runHelperCommand(execCommand, "git", [...SAFE_GIT_FLAGS, ...args], {
    cwd: repoDir,
    env: helperEnv,
  });
}

function runSafeRemoteGit(execCommand, repoDir, args, pushEnv) {
  return runHelperCommand(execCommand, "git", [...SAFE_REMOTE_GIT_FLAGS, ...args], {
    cwd: repoDir,
    env: pushEnv,
  });
}

const PARITY_AGENT_DIR_NAME = ".lane-parity-agent";
const PARITY_GIT_EXCLUDE_LINE = `${PARITY_AGENT_DIR_NAME}/`;
const PARITY_TREE_SKIP_NAMES = Object.freeze(new Set([".git", PARITY_AGENT_DIR_NAME]));
const ENSURE_REMOTE_GIT_EXCLUDE_SCRIPT = [
  'const fs=require("node:fs"),path=require("node:path");',
  "const searchRoot=process.argv[1],entry=process.argv[2];",
  "if(!searchRoot||!fs.existsSync(searchRoot))process.exit(0);",
  "function addExclude(gitDir){",
  '  const excludePath=path.join(gitDir,"info","exclude");',
  "  fs.mkdirSync(path.dirname(excludePath),{recursive:true});",
  '  const existing=fs.existsSync(excludePath)?fs.readFileSync(excludePath,"utf8"):"";',
  '  const lines=existing.split(/\\r?\\n/).map((l)=>l.trim());',
  "  if(lines.includes(entry))return;",
  '  const prefix=existing.length>0&&!existing.endsWith("\\n")?"\\n":"";',
  '  fs.appendFileSync(excludePath,prefix+entry+"\\n","utf8");',
  "}",
  "const queue=[{dir:searchRoot,depth:0}];",
  "while(queue.length>0){",
  "  const {dir,depth}=queue.shift();",
  '  const gitDir=path.join(dir,".git");',
  "  try{if(fs.lstatSync(gitDir).isDirectory()){addExclude(gitDir);continue;}}catch{}",
  "  if(depth>=4)continue;",
  "  let entries=[];",
  '  try{entries=fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name));}catch{continue;}',
  "  for(const ent of entries){",
  '    if(!ent.isDirectory()||ent.name===".git"||ent.name==="bin")continue;',
  "    queue.push({dir:path.join(dir,ent.name),depth:depth+1});",
  "  }",
  "}",
].join("");

function ensureParityGitExclude(repoDir) {
  const excludePath = join(repoDir, ".git", "info", "exclude");
  mkdirSync(dirname(excludePath), { recursive: true });
  const existing = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
  const lines = existing.split(/\r?\n/).map((line) => line.trim());
  if (lines.includes(PARITY_GIT_EXCLUDE_LINE)) return;
  const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  appendFileSync(excludePath, `${prefix}${PARITY_GIT_EXCLUDE_LINE}\n`, "utf8");
}

async function ensureRemoteParityGitExclude({ driver, muxHost, searchRoot }) {
  const res = await driver.exec(
    muxHost,
    ["node", "-e", ENSURE_REMOTE_GIT_EXCLUDE_SCRIPT, "--", searchRoot, PARITY_GIT_EXCLUDE_LINE],
    {},
  );
  if (!res || res.code !== 0) {
    throw new Error(
      `failed to update remote git exclude under "${searchRoot}" on "${muxHost}" (exit ${res?.code ?? "?"}): ${(res?.stderr || res?.stdout || "").trim()}`,
    );
  }
}

function initTempGitRepo(repoDir, helperEnv, execCommand) {
  runSafeGit(execCommand, repoDir, ["init", "-b", "main"], helperEnv);
  appendFileSync(
    join(repoDir, ".git", "config"),
    "\n[user]\n\tname = Parity Test\n\temail = parity@example.test\n[core]\n\teditor = true\n[commit]\n\tgpgsign = false\n",
    "utf8",
  );
  writeFileSync(join(repoDir, "README.md"), "# parity\n", "utf8");
  runSafeGit(execCommand, repoDir, ["add", "README.md"], helperEnv);
  runSafeGit(execCommand, repoDir, ["commit", "-m", "initial"], helperEnv);
}

function writeSetupFile(repoDir, relPath, content) {
  const target = joinCheckedCasePath(repoDir, relPath, {
    errorCode: "disallowed-write-path",
    allowDotConfig: true,
  });
  mkdirSync(dirname(target), { recursive: true });
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink() || st.isDirectory()) {
      throw new ParityRefusalError(
        "disallowed-write-path",
        `refused to overwrite symlink or directory at "${relPath}"`,
      );
    }
  } catch (err) {
    if (err instanceof ParityRefusalError) throw err;
  }
  writeFileSync(target, content, "utf8");
}

function listCurrentWorktreePaths(execCommand, repoDir, helperEnv) {
  try {
    const out = runSafeGit(execCommand, repoDir, ["-C", repoDir, "worktree", "list", "--porcelain"], helperEnv);
    return parseWorktreePorcelain(out).map((wt) => wt.path);
  } catch {
    return [];
  }
}

function parseWorktreePorcelain(stdout) {
  const items = [];
  let current = null;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (current) {
        items.push(current);
        current = null;
      }
      continue;
    }
    if (line.startsWith("worktree ")) {
      if (current) items.push(current);
      current = { path: line.slice("worktree ".length), branch: null, bare: false, detached: false };
    } else if (current) {
      if (line.startsWith("branch ")) {
        current.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
      } else if (line === "bare") {
        current.bare = true;
      } else if (line === "detached") {
        current.detached = true;
      }
    }
  }
  if (current) items.push(current);
  items.sort((a, b) => a.path.localeCompare(b.path));
  return items;
}

function collectFilesInTree(rootDir, labelPrefix, out) {
  if (!existsSync(rootDir)) return;
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (PARITY_TREE_SKIP_NAMES.has(entry.name)) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        const rel = relative(rootDir, fullPath).split(sep).join("/");
        out[`${labelPrefix}/${rel}`] = { symlink: readlinkSync(fullPath) };
      } else if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const rel = relative(rootDir, fullPath).split(sep).join("/");
        const buf = readFileSync(fullPath);
        const isBinary = buf.length > 65536 || buf.includes(0);
        out[`${labelPrefix}/${rel}`] = isBinary
          ? `sha256:${createHash("sha256").update(buf).digest("hex")}`
          : buf.toString("utf8");
      }
    }
  };
  walk(rootDir);
}

function canonDir(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function collectFilesSnapshot(repoDir, worktreeDir, worktrees) {
  const out = {};
  const seen = new Set();
  const repoCanon = canonDir(repoDir);
  seen.add(repoCanon);
  collectFilesInTree(repoDir, repoDir, out);
  for (const wt of worktrees) {
    const wtCanon = canonDir(wt.path);
    if (seen.has(wtCanon)) continue;
    seen.add(wtCanon);
    collectFilesInTree(wt.path, wt.path, out);
  }
  if (existsSync(worktreeDir)) {
    const topEntries = readdirSync(worktreeDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of topEntries) {
      if (!entry.isDirectory() || PARITY_TREE_SKIP_NAMES.has(entry.name)) continue;
      const candidate = join(worktreeDir, entry.name);
      const candCanon = canonDir(candidate);
      if (!seen.has(candCanon)) {
        seen.add(candCanon);
        collectFilesInTree(candidate, candidate, out);
      }
    }
  }
  return out;
}

function normalizeBranchTree(execCommand, repoDir, tree, runPrefix, helperEnv) {
  if (!tree || typeof runPrefix !== "string" || runPrefix.length === 0) return tree;
  const grepRes = execCommand(
    "git",
    [...SAFE_GIT_FLAGS, "-C", repoDir, "grep", "-l", "-F", "-z", "--", runPrefix, tree],
    { cwd: repoDir, env: helperEnv },
  );
  if (!grepRes || grepRes.code !== 0 || !grepRes.stdout) return tree;
  const matched = new Set(
    grepRes.stdout
      .split("\0")
      .filter(Boolean)
      .map((entry) => (entry.startsWith(`${tree}:`) ? entry.slice(tree.length + 1) : entry)),
  );
  if (matched.size === 0) return tree;

  const lsOut = runSafeGit(
    execCommand,
    repoDir,
    ["-C", repoDir, "ls-tree", "-r", "-z", tree],
    helperEnv,
  );
  const hasher = createHash("sha256");
  for (const rawEntry of lsOut.split("\0")) {
    if (!rawEntry) continue;
    const tabIdx = rawEntry.indexOf("\t");
    if (tabIdx === -1) continue;
    const header = rawEntry.slice(0, tabIdx);
    const filePath = rawEntry.slice(tabIdx + 1);
    const normPath = filePath.split(runPrefix).join("<PREFIX>");
    const [mode = "", type = "", objSha = ""] = header.split(" ");
    if (type === "blob" && matched.has(filePath)) {
      const blobContent = runSafeGit(
        execCommand,
        repoDir,
        ["-C", repoDir, "cat-file", "blob", objSha],
        helperEnv,
      );
      const normBlob = blobContent.split(runPrefix).join("<PREFIX>");
      const blobHash = createHash("sha256").update(normBlob, "utf8").digest("hex");
      hasher.update(`${mode} ${type} norm:${blobHash}\t${normPath}\0`, "utf8");
    } else {
      hasher.update(`${mode} ${type} ${objSha}\t${normPath}\0`, "utf8");
    }
  }
  return `norm:${hasher.digest("hex")}`;
}

function collectBranches(execCommand, repoDir, helperEnv, runPrefix = "") {
  const refsOut = runSafeGit(
    execCommand,
    repoDir,
    ["-C", repoDir, "for-each-ref", "--format=%(refname:short)\t%(tree)", "refs/heads"],
    helperEnv,
  );
  const rows = refsOut
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [name, rawTree = ""] = line.split("\t");
      const countOut = runSafeGit(
        execCommand,
        repoDir,
        ["-C", repoDir, "rev-list", "--count", `refs/heads/${name}`],
        helperEnv,
      );
      const tree = normalizeBranchTree(execCommand, repoDir, rawTree, runPrefix, helperEnv);
      return { name, commits: Number(countOut.trim()), tree };
    });
  rows.sort((a, b) => a.name.localeCompare(b.name));
  return rows;
}

function formatSetupStepSummary(setupFact) {
  const stepIdx = setupFact?.step ?? "?";
  const exitCode = setupFact?.exit ?? "?";
  return `step ${stepIdx} exit ${exitCode}`;
}

function compareToolResults(parityCase, leftRes, rightRes, compareContext = {}) {
  const leftSetup = leftRes?.setupFailed ? leftRes.facts.setup : null;
  const rightSetup = rightRes?.setupFailed ? rightRes.facts.setup : null;
  if (leftSetup && rightSetup) {
    return {
      status: "setup-failed",
      reason: `both sides failed setup (expected: ${formatSetupStepSummary(leftSetup)}; actual: ${formatSetupStepSummary(rightSetup)})`,
      setup: { expected: leftSetup, actual: rightSetup },
    };
  }
  if (leftSetup || rightSetup) {
    return compareFacts(
      { ...parityCase, expectedDifference: undefined, compare: ["setup"] },
      { setup: leftSetup },
      { setup: rightSetup },
      compareContext,
    );
  }
  return compareFacts(parityCase, leftRes.facts, rightRes.facts, compareContext);
}
function readBaselineFile(filePath) {
  const raw = readFileSync(resolve(filePath), "utf8");
  const parsed = JSON.parse(raw);
  if (!parsed || parsed.version !== 1 || !parsed.cases || typeof parsed.cases !== "object") {
    throw new ParityRefusalError(
      "invalid-baseline",
      `baseline file must be JSON with { version: 1, cases: { ... } }: ${filePath}`,
    );
  }
  if (parsed.tool !== undefined && parsed.tool !== "lane" && parsed.tool !== "workrex") {
    throw new ParityRefusalError(
      "invalid-baseline",
      `baseline file has unsupported tool "${parsed.tool}" (expected "lane" or "workrex"): ${filePath}`,
    );
  }
  if (parsed.mux !== undefined && !VALID_MUXES.includes(parsed.mux)) {
    throw new ParityRefusalError(
      "invalid-baseline",
      `baseline file has unsupported mux "${parsed.mux}" (expected one of ${VALID_MUXES.join(", ")}): ${filePath}`,
    );
  }
  return parsed;
}

function stripLoadedCaseMeta(item) {
  if (!item || typeof item !== "object" || Array.isArray(item) || !item[LOADED_CASE_META]) {
    return { rawItem: item, source: undefined };
  }
  const { mode: _mode, hasHost: _hasHost, laneOnlyReason: _reason, source, ...rawItem } = item;
  return { rawItem, source };
}

function normalizeInputCases(rawCases) {
  const loaded = [];
  const seenNames = new Set();
  for (const item of rawCases) {
    const { rawItem, source } = stripLoadedCaseMeta(item);
    const meta = validateCase(rawItem);
    if (seenNames.has(rawItem.name)) {
      throw new ParityRefusalError("duplicate-case-name", `duplicate parity case name "${rawItem.name}"`);
    }
    seenNames.add(rawItem.name);
    const normalized = {
      ...rawItem,
      mode: meta.mode,
      hasHost: meta.hasHost,
      laneOnlyReason: meta.reason,
    };
    if (source !== undefined) normalized.source = source;
    loaded.push(normalized);
  }
  return loaded;
}

export async function runParity(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const only = options.only ?? null;
  const host = options.host ?? null;
  const rawMux = options.mux ?? null;
  const mux = rawMux ?? "rex";
  const writeBaseline = options.writeBaseline ?? null;
  const baselinePath = options.baseline ?? null;
  const strict = Boolean(options.strict);
  const filter = options.filter ?? null;
  const nodePath = options.nodePath ?? process.execPath;
  const execCommand = options.execCommand ?? defaultExecCommand;
  const execTool = options.execTool ?? defaultExecTool;
  const skipBinaryCheck = Boolean(options.skipBinaryCheck);
  const toolTimeoutMs = resolveToolTimeoutMs({ host, mux, toolTimeoutMs: options.toolTimeoutMs });

  if (only && only !== "workrex" && only !== "lane") {
    throw new ParityRefusalError(
      "invalid-only",
      `unsupported --only value "${only}" (expected "workrex" or "lane")`,
    );
  }
  if (!VALID_MUXES.includes(mux)) {
    throw new ParityRefusalError(
      "invalid-mux",
      `unsupported --mux value "${mux}" (expected one of ${VALID_MUXES.join(", ")})`,
    );
  }
  if (baselinePath && only === "workrex") {
    throw new ParityRefusalError(
      "conflicting-options",
      "--baseline cannot be combined with --only workrex",
    );
  }
  if (baselinePath && writeBaseline) {
    throw new ParityRefusalError(
      "conflicting-options",
      "--baseline cannot be combined with --write-baseline",
    );
  }
  if (mux !== "rex" && only === "workrex") {
    throw new ParityRefusalError(
      "conflicting-options",
      `--mux ${mux} cannot be combined with --only workrex (workrex runs only under rex)`,
    );
  }
  if (mux !== "rex" && !baselinePath && only !== "lane") {
    throw new ParityRefusalError(
      "conflicting-options",
      `--mux ${mux} requires --baseline <file> or --only lane (workrex runs only under rex)`,
    );
  }

  const srcEnv = options.sourceEnv ? readSourceEnv(options.sourceEnv) : readSourceEnv(process.env);
  const nodeRoots = [
    ...(options.nodeRoots ?? []),
    ...(srcEnv.WORKREX_NODE_ROOT ? [srcEnv.WORKREX_NODE_ROOT] : []),
  ];

  const allCases = options.cases
    ? normalizeInputCases(options.cases)
    : await loadCases(options.casesPath ?? join(repoRoot, "tools", "lane-parity", "cases"));

  const cases = filter
    ? allCases.filter((c) => c.name.includes(filter) || c.command.includes(filter))
    : allCases;

  const baselineData = baselinePath ? readBaselineFile(baselinePath) : null;
  if (baselineData && mux !== "rex" && (!baselineData.mux || !baselineData.tool)) {
    throw new ParityRefusalError(
      "missing-baseline-driver",
      `baseline file "${baselinePath}" has no recorded driver (tool/mux), which is required for a cross-driver (--mux ${mux}) run. Write a new baseline with: tools/lane-parity.mjs --only lane --mux rex --write-baseline <file>`,
    );
  }
  const laneInfo = options.laneEntry ?? resolveLaneEntry(repoRoot);

  const isCaseSelected = (c) => (host ? Boolean(c.hasHost) : !c.hasHost);
  const selectedCases = cases.filter(isCaseSelected);
  const hasRunnableBothCase = selectedCases.some((c) => c.mode === "both");
  const hasRunnableLaneOnlyCase = selectedCases.some((c) => c.mode === "lane-only");

  const needsWorkrex =
    mux === "rex" &&
    !baselinePath &&
    only !== "lane" &&
    hasRunnableBothCase &&
    (only === "workrex" || Boolean(writeBaseline) || laneInfo.exists);

  const needsLane =
    only !== "workrex" &&
    laneInfo.exists &&
    (hasRunnableBothCase || hasRunnableLaneOnlyCase);

  let hostPlan = null;
  if (host) {
    hostPlan = await loadHostTarget({
      hostName: host,
      mux,
      sourceEnv: srcEnv,
      repoRoot,
      needsWorkrex,
      operatorConfigDir: options.operatorConfigDir,
      operatorWorkrexConfigPath: options.operatorWorkrexConfigPath,
      laneConfig: options.laneConfig,
      execCommand,
    });
  }

  let workrexBinary = null;
  if (options.workrexPath) {
    workrexBinary = resolveWorkrexBinary({
      explicitPath: options.workrexPath,
      rawPath: srcEnv.PATH ?? "",
      nodeRoots,
    });
  } else if (needsWorkrex) {
    workrexBinary = resolveWorkrexBinary({
      rawPath: srcEnv.PATH ?? "",
      nodeRoots,
    });
  }

  if (options.prefix !== undefined) {
    if (typeof options.prefix !== "string" || !PREFIX_RE.test(options.prefix)) {
      throw new ParityRefusalError(
        "invalid-prefix",
        `--prefix must start with a letter or digit and match ${PREFIX_RE}, got "${options.prefix}"`,
      );
    }
  }

  const rand = randomBytes(4).toString("hex");
  const runPrefix = options.prefix
    ? options.prefix.endsWith("-")
      ? `${options.prefix}${rand}`
      : `${options.prefix}-${rand}`
    : `lp-${rand}`;
  const rexRunId = runPrefix.replace(/[^A-Za-z0-9_-]/g, "-");

  const needsAnyToolExecution = needsWorkrex || needsLane;
  const runRootBase = host ? (process.platform === "win32" ? tmpdir() : "/tmp") : tmpdir();
  const runRootPrefix = host ? "lp" : "lp-";
  const runRoot = needsAnyToolExecution
    ? realpathSync(mkdtempSync(join(runRootBase, runRootPrefix)))
    : null;

  let rexAdapter = null;
  let rexServer = options.rexServer ?? null;
  let rexSocketDir = null;
  let ownedSocketDir = null;
  let rexServerHandle = null;
  let resolvedRexBin = null;
  let resolvedMuxBin = null;
  let templateRepoDir = null;
  let activeDriver = null;
  let driverSessionAdapter = null;
  let muxServerEnv = {};
  let hostSession = null;
  let hostGitConfigPath = null;
  let hostRepoName = null;
  let defaultBranch = "main";
  const runLocalCandidateNames = new Set();
  const runHostCandidateNames = new Set();

  const results = [];
  const lines = [];
  const baselineCases = {};

  const emitResult = (entry) => {
    results.push(entry);
    const line = formatCaseLine(entry);
    lines.push(line);
    if (typeof options.onLine === "function") {
      options.onLine(line);
    }
  };

  let primaryError = null;
  let cleanupError = null;
  let activeToolChild = null;
  let interruptedSignal = null;
  let cleanupPromise = null;
  let handlersAttached = false;

  const removeTempDirsSync = () => {
    if (ownedSocketDir && existsSync(ownedSocketDir)) {
      const verifiedSocketDir = assertRunCreatedSocketDir(ownedSocketDir, { ownedSocketDir, runRoot });
      rmSync(verifiedSocketDir, { recursive: true, force: true });
      if (existsSync(verifiedSocketDir) && !cleanupError) {
        cleanupError = new Error(`parity Rex socket directory survived cleanup: ${verifiedSocketDir}`);
      }
    }
    if (runRoot && existsSync(runRoot)) {
      rmSync(runRoot, { recursive: true, force: true });
      if (existsSync(runRoot) && !cleanupError) {
        cleanupError = new Error(`parity temp directory survived cleanup: ${runRoot}`);
      }
    }
  };

  const cleanupResources = () => {
    if (!cleanupPromise) {
      cleanupPromise = (async () => {
        if (activeToolChild) {
          try {
            activeToolChild.kill("SIGKILL");
          } catch {
          }
          try {
            activeToolChild.stdout?.destroy();
            activeToolChild.stderr?.destroy();
          } catch {
          }
          activeToolChild = null;
        }
        if (hostSession && activeDriver && hostPlan) {
          try {
            await cleanupHostRun({
              driver: activeDriver,
              muxHost: hostPlan.muxHost,
              hostSession,
              runPrefix,
              templateRepoDir,
              gitConfigPath: hostGitConfigPath,
              sourceEnv: srcEnv,
              nodeRoots,
              execCommand,
              runRoot,
              mux,
              candidateNames: [...runHostCandidateNames],
              onCleanupStep: options.onCleanupStep,
              inspectProcessOwnership: options.inspectProcessOwnership,
            });
          } catch (err) {
            if (!cleanupError) cleanupError = err;
          }
        }
        if (driverSessionAdapter) {
          try {
            await driverSessionAdapter.resetSessions([...runLocalCandidateNames]);
          } catch (err) {
            if (!cleanupError) cleanupError = err;
          }
        }
        if (rexServerHandle) {
          try {
            await rexServerHandle.stop();
          } catch (err) {
            if (!cleanupError) cleanupError = err;
          }
        }
        try {
          removeTempDirsSync();
        } catch (err) {
          if (!cleanupError) cleanupError = err;
        }
      })();
    }
    return cleanupPromise;
  };

  const onExit = () => {
    if (activeToolChild && Number.isInteger(activeToolChild.pid) && activeToolChild.pid > 0) {
      try {
        process.kill(activeToolChild.pid, "SIGKILL");
      } catch {
      }
    }
    if (rexServerHandle && !rexServerHandle._stopped) {
      const pid = rexServerHandle.pid;
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
        }
        if (process.platform !== "win32") {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
          }
        }
      }
    }
    try {
      removeTempDirsSync();
    } catch {
    }
  };

  const detachProcessHandlers = () => {
    if (!handlersAttached) return;
    handlersAttached = false;
    for (const sig of TERMINATION_SIGNALS) {
      process.off(sig, onSignal);
    }
    process.off("exit", onExit);
  };

  const onSignal = (sig) => {
    if (interruptedSignal) return;
    interruptedSignal = sig;
    void cleanupResources().finally(() => {
      detachProcessHandlers();
      try {
        process.kill(process.pid, sig);
      } catch {
        process.exit(128 + (SIGNAL_NUMBERS[sig] ?? 1));
      }
    });
  };

  if (needsAnyToolExecution) {
    for (const sig of TERMINATION_SIGNALS) {
      process.on(sig, onSignal);
    }
    process.on("exit", onExit);
    handlersAttached = true;
  }

  const assertNotInterrupted = () => {
    if (interruptedSignal) {
      throw new ParityInterruptedError(interruptedSignal);
    }
  };

  try {
    if (needsAnyToolExecution) {
      if (options.driver) {
        activeDriver = options.driver;
      } else if (host || mux !== "rex" || needsLane) {
        const driverLoader = options.loadDriver ?? loadDriver;
        activeDriver = await driverLoader(mux);
      }

      if (mux === "rex") {
        const recordHandle = (handle) => {
          rexServerHandle = handle;
        };
        if (options.rex) {
          rexAdapter = options.rex;
          if (typeof options.startRexServer === "function") {
            const ownedSocketInfo = createShortSocketDir({ runId: rexRunId });
            ownedSocketDir = ownedSocketInfo.socketDir;
            const serverDirs = {
              home: join(runRoot, "_rex", "h"),
              config: join(runRoot, "_rex", "c"),
              state: join(runRoot, "_rex", "s"),
              cache: join(runRoot, "_rex", "k"),
              claude: join(runRoot, "_rex", "cl"),
              codex: join(runRoot, "_rex", "cx"),
              grok: join(runRoot, "_rex", "gr"),
              pi: join(runRoot, "_rex", "pi"),
              tmp: join(runRoot, "_rex", "t"),
            };
            rexServerHandle = await options.startRexServer({
              rexBin: options.rexBin,
              serverDirs,
              sourceEnv: srcEnv,
              readyTimeoutMs: options.rexReadyTimeoutMs,
              socketInfo: ownedSocketInfo,
              runId: rexRunId,
              onHandle: recordHandle,
            });
            rexSocketDir = assertRunCreatedSocketDir(rexServerHandle?.socketDir, {
              ownedSocketDir,
              runRoot,
            });
            rexServer = rexServer ?? rexServerHandle.address;
          } else {
            ownedSocketDir = ensureRealDir(join(runRoot, "_sock"));
            rexSocketDir = ownedSocketDir;
            const defaultSocketAddr =
              process.platform === "win32"
                ? buildWindowsRexPipeAddress(rexRunId)
                : `unix://${join(rexSocketDir, "s.sock")}`;
            rexServer = rexServer ?? defaultSocketAddr;
            let fakeStopped = false;
            rexServerHandle = {
              address: rexServer,
              socketDir: rexSocketDir,
              isAlive: () => !fakeStopped,
              async stop() {
                fakeStopped = true;
              },
            };
          }
        } else {
          resolvedRexBin = resolveRexBinary({ rexBin: options.rexBin, sourceEnv: srcEnv });
          const ownedSocketInfo = createShortSocketDir({ runId: rexRunId });
          ownedSocketDir = ownedSocketInfo.socketDir;
          const serverDirs = {
            home: join(runRoot, "_rex", "h"),
            config: join(runRoot, "_rex", "c"),
            state: join(runRoot, "_rex", "s"),
            cache: join(runRoot, "_rex", "k"),
            claude: join(runRoot, "_rex", "cl"),
            codex: join(runRoot, "_rex", "cx"),
            grok: join(runRoot, "_rex", "gr"),
            pi: join(runRoot, "_rex", "pi"),
            tmp: join(runRoot, "_rex", "t"),
          };
          const starter = options.startRexServer ?? startRexServer;
          rexServerHandle = await starter({
            rexBin: resolvedRexBin ?? options.rexBin,
            serverDirs,
            sourceEnv: srcEnv,
            readyTimeoutMs: options.rexReadyTimeoutMs,
            socketInfo: ownedSocketInfo,
            runId: rexRunId,
            onHandle: recordHandle,
          });
          assertNotInterrupted();
          rexSocketDir = assertRunCreatedSocketDir(rexServerHandle?.socketDir, {
            ownedSocketDir,
            runRoot,
          });
          rexServer = rexServer ?? rexServerHandle.address;
          rexAdapter = createRexAdapter({
            rexBin: resolvedRexBin ?? options.rexBin ?? "rex",
            server: rexServer,
            socketDir: rexSocketDir,
            serverEnv: rexServerHandle.env ?? {},
            runId: rexRunId,
          });
        }

        const probeDir = join(runRoot, "_probe");
        if (typeof options.verifyPaneIsolation === "function") {
          const probeReport = await options.verifyPaneIsolation({
            rexAdapter,
            serverEnv: rexServerHandle?.env ?? {},
            probeDir,
            prefix: runPrefix,
          });
          if (probeReport !== undefined) {
            assertPaneIsolationReport(probeReport, rexServerHandle?.env ?? {});
          }
        } else if (!options.rex) {
          await verifyRexPaneIsolation({
            rexAdapter,
            serverEnv: rexServerHandle?.env ?? {},
            probeDir,
            prefix: runPrefix,
          });
        }
        assertNotInterrupted();
      } else {
        resolvedMuxBin = resolveMuxBinary({ mux, muxBin: options.muxBin, sourceEnv: srcEnv });
        muxServerEnv = resolveMuxServerEnv(mux, srcEnv, execCommand);
        driverSessionAdapter = createDriverSessionAdapter({
          mux,
          driver: activeDriver,
          runPrefix,
          muxServerEnv,
          sourceEnv: srcEnv,
        });
      }

      templateRepoDir = join(runRoot, "_tpl");
      if (hostPlan) {
        hostGitConfigPath = join(runRoot, "_git", "gitconfig");
        buildRunGitConfig({ sourceEnv: srcEnv, destPath: hostGitConfigPath, cwd: runRoot });
        const workrexPinName = needsWorkrex
          ? resolveWorkrexPinName({
              workrexBinary,
              binaryOverride: hostPlan.binaryOverride,
              sourceEnv: srcEnv,
              execCommand,
            })
          : null;
        hostSession = await prepareHostRun({
          driver: activeDriver,
          muxHost: hostPlan.muxHost,
          hostPlan,
          runPrefix,
          workrexPinName,
          needsWorkrex,
          localStubPath: STUB_AGENT_PATH,
          localPluginPath: PLUGIN_PATH,
          onPartialSession: (partial) => {
            hostSession = partial;
          },
        });
        assertNotInterrupted();
        const cloned = cloneScratchRepo({
          parityRepo: hostPlan.parityRepo,
          destDir: templateRepoDir,
          gitConfigPath: hostGitConfigPath,
          sourceEnv: srcEnv,
          nodeRoots,
          execCommand,
        });
        defaultBranch = cloned.defaultBranch;
        hostRepoName = cloned.repoName;
      } else {
        const tplTmp = join(runRoot, "_tmp");
        const tplHome = join(runRoot, "_home");
        mkdirSync(templateRepoDir, { recursive: true });
        mkdirSync(tplTmp, { recursive: true });
        mkdirSync(tplHome, { recursive: true });
        initTempGitRepo(
          templateRepoDir,
          buildTemplateGitEnv(srcEnv, tplTmp, tplHome, nodeRoots),
          execCommand,
        );
      }
      ensureParityGitExclude(templateRepoDir);
    }

    const runSingleTool = async (tool, parityCase, caseIdx) => {
      assertNotInterrupted();
      const binaryPath = tool === "workrex" ? workrexBinary : laneInfo.path;
      const slotId = `${caseIdx}${tool[0]}`;
      const agentNodePath = hostSession ? hostSession.hostNodePath : nodePath;
      const agentStubPath = hostSession ? hostSession.hostStubPath : STUB_AGENT_PATH;
      const expanded = expandCase(parityCase, {
        prefix: runPrefix,
        host: host ?? undefined,
        nodePath: agentNodePath,
        stubPath: agentStubPath,
      });

      const slotRoot = join(runRoot, slotId);
      const runDirs = {
        config: join(slotRoot, "c"),
        state: join(slotRoot, "s"),
        cache: join(slotRoot, "k"),
        claude: join(slotRoot, "cl"),
        codex: join(slotRoot, "cx"),
        grok: join(slotRoot, "gr"),
        pi: join(slotRoot, "pi"),
        tmp: join(slotRoot, "t"),
        helperHome: join(slotRoot, "h"),
        rexBin: join(slotRoot, "rb"),
        muxBin: join(slotRoot, "mb"),
      };
      const rawRepoDir = join(slotRoot, "r");
      const rawWorktreeDir = join(slotRoot, "w");

      for (const dir of [...Object.values(runDirs), rawWorktreeDir]) {
        mkdirSync(dir, { recursive: true });
      }
      cpSync(templateRepoDir, rawRepoDir, { recursive: true });
      const repoDir = realpathSync(rawRepoDir);
      const worktreeDir = realpathSync(rawWorktreeDir);

      const helperEnv = buildCleanHelperEnv(srcEnv, runDirs, nodeRoots);

      let slotWorkrexNodeRoot = null;
      let laneHosts = null;
      let workrexRemotes = null;
      if (hostSession && hostPlan) {
        laneHosts = buildHostLaneTable(hostPlan.operatorHosts, runPrefix, slotId, {
          targetHostName: host,
          targetHostHome: hostSession.hostHome,
          mux,
        });
        if (tool === "lane") {
          await prepareHostProjectsSlot({
            driver: activeDriver,
            muxHost: hostPlan.muxHost,
            hostSession,
            slotId,
            runPrefix,
          });
        } else if (tool === "workrex") {
          slotWorkrexNodeRoot = await prepareHostWorkrexSlot({
            driver: activeDriver,
            muxHost: hostPlan.muxHost,
            hostSession,
            slotId,
          });
          workrexRemotes = {
            [host]: {
              ...(hostSession.workrexRemoteBase ?? {}),
              path: slotWorkrexNodeRoot,
            },
          };
        }
      }

      const laneTarget =
        hostSession?.hostPlatform === "win32" ||
        hostPlan?.hostEntry?.os === "windows" ||
        (!hostSession && process.platform === "win32")
          ? "windows"
          : "posix";

      buildToolConfigs({
        xdgConfigHome: runDirs.config,
        stubPath: agentStubPath,
        nodePath: agentNodePath,
        worktreeDir,
        sourceEnv: srcEnv,
        laneHosts,
        workrexRemotes,
        laneTarget,
      });

      const normCtx = {
        repoDir,
        worktreeDir,
        slotRoot,
        runRoot,
        home: srcEnv.HOME,
        prefix: runPrefix,
        ...(hostSession
          ? {
              hostProjectsDir: `${hostSession.hostProjectsRunDir}/${slotId}`,
              hostWorkrexNodeRoot: slotWorkrexNodeRoot ?? hostSession.hostWorkrexRunRoot,
              hostHome: hostSession.hostHome,
              hostName: host,
            }
          : {}),
      };

      const slotSession =
        mux === "rex"
          ? rexAdapter.createSession(runPrefix, slotRoot)
          : await driverSessionAdapter.createSession(runPrefix, slotRoot);
      let slotError = null;
      let slotCleanupError = null;
      let slotResult = null;
      let slotLocalWorktrees = [];
      let slotLocalBranches = [];
      let slotHostWorktrees = [];
      let slotHostBranches = [];
      for (const name of extractPrefixedSessionCandidates({ expandedCase: expanded, runPrefix })) {
        runLocalCandidateNames.add(name);
        if (hostSession) runHostCandidateNames.add(name);
      }

      try {
        let toolEnv;
        let runCtx;
        if (mux === "rex") {
          const pane = rexAdapter.createCasePane(
            slotSession.sessionId,
            `case-${caseIdx}-${tool}`,
            repoDir,
          );
          toolEnv = buildToolEnv({
            runDirs,
            sourceEnv: srcEnv,
            mux: "rex",
            rexServer,
            rexSession: pane.sessionId,
            rexBlock: pane.blockId,
            nodeRoots,
            rexBin: resolvedRexBin,
          });
          runCtx = {
            mux: "rex",
            runRoot,
            repoDir,
            repoDirReal: repoDir,
            worktreeDir,
            ownedDirs: [...Object.values(runDirs), repoDir, worktreeDir],
            rexServer,
            rexRunId,
            socketDir: rexSocketDir,
            isRexServerRunning: () => Boolean(rexServerHandle?.isAlive()),
            nodeRoots,
            callerRexSession: srcEnv.REX_SESSION,
            callerRexBlock: srcEnv.REX_BLOCK,
            activeRexSession: pane.sessionId,
            activeRexBlock: pane.blockId,
            allowedAgents: ALLOWED_STUB_AGENTS,
            nodePath: agentNodePath,
            stubPath: agentStubPath,
            hostMode: Boolean(hostSession),
            hostName: host,
            runPrefix,
            expectedWorkrexNodeRoot: slotWorkrexNodeRoot,
            operatorNodeRoot: hostSession?.operatorNodeRoot ?? null,
          };
        } else {
          toolEnv = buildToolEnv({
            runDirs,
            sourceEnv: srcEnv,
            mux,
            muxEnv: slotSession.env,
            nodeRoots,
            muxBin: resolvedMuxBin,
          });
          runCtx = {
            mux,
            runRoot,
            repoDir,
            repoDirReal: repoDir,
            worktreeDir,
            ownedDirs: [...Object.values(runDirs), repoDir, worktreeDir],
            isDriverSessionActive: () => driverSessionAdapter.isActive(),
            nodeRoots,
            callerHerdrPane: srcEnv.HERDR_PANE_ID,
            callerHerdrWorkspace: srcEnv.HERDR_WORKSPACE_ID,
            callerHerdrTab: srcEnv.HERDR_TAB_ID,
            callerTuiosPane: srcEnv.TUIOS_PANE_ID,
            callerTuiosSession: srcEnv.TUIOS_SESSION,
            callerTuiosWindow: srcEnv.TUIOS_WINDOW_ID,
            callerTmuxPane: srcEnv.TMUX_PANE,
            allowedAgents: ALLOWED_STUB_AGENTS,
            nodePath: agentNodePath,
            stubPath: agentStubPath,
            hostMode: Boolean(hostSession),
            hostName: host,
            runPrefix,
            expectedWorkrexNodeRoot: slotWorkrexNodeRoot,
            operatorNodeRoot: hostSession?.operatorNodeRoot ?? null,
          };
        }

        for (let stepIdx = 0; stepIdx < expanded.setup.length; stepIdx += 1) {
          const step = expanded.setup[stepIdx];
          if (step[0] === "{tool}") {
            const stepArgv = step.slice(1);
            runCtx.worktreePaths = listCurrentWorktreePaths(execCommand, repoDir, helperEnv);
            assertLaunchGuard({
              tool,
              binaryPath,
              argv: stepArgv,
              cwd: repoDir,
              env: toolEnv,
              runCtx,
              skipBinaryCheck,
            });
            const execStepArgv = tool === "lane" && rawMux ? injectMuxFlag(stepArgv, mux) : stepArgv;
            let res;
            try {
              res = await execTool({
                tool,
                binaryPath,
                nodePath,
                argv: execStepArgv,
                cwd: repoDir,
                env: toolEnv,
                stdin: "ignore",
                timeoutMs: toolTimeoutMs,
                onSpawn: (child) => {
                  activeToolChild = child;
                },
                getInterruptedSignal: () => interruptedSignal,
              });
            } finally {
              activeToolChild = null;
            }
            assertNotInterrupted();
            if (tool === "lane" && res.code === 70) {
              slotResult = {
                missing: true,
                setupFailed: true,
                reason: "not implemented (exit 70 in setup)",
                facts: {
                  setup: {
                    step: stepIdx,
                    argv: normalizeValue(stepArgv, normCtx),
                    exit: res.code,
                  },
                },
              };
              return slotResult;
            }
            if (res.code !== 0) {
              slotResult = {
                missing: false,
                setupFailed: true,
                facts: {
                  setup: {
                    step: stepIdx,
                    argv: normalizeValue(stepArgv, normCtx),
                    exit: res.code,
                  },
                },
              };
              return slotResult;
            }
            if (hostSession && hostPlan && tool === "lane") {
              await ensureRemoteParityGitExclude({
                driver: activeDriver,
                muxHost: hostPlan.muxHost,
                searchRoot: `${hostSession.hostProjectsRunDir}/${slotId}`,
              });
            }
          } else {
            validateSetupStep(step, { nodePath: agentNodePath, stubPath: agentStubPath, runPrefix });
            if (step[0] === "write") {
              writeSetupFile(repoDir, step[1], step[2]);
            } else if (step[0] === "commit") {
              runSafeGit(execCommand, repoDir, ["add", "-A"], helperEnv);
              runSafeGit(execCommand, repoDir, ["commit", "--allow-empty", "-m", step[1]], helperEnv);
            } else if (step[0] === "branch") {
              const args = ["branch", "--", step[1]];
              if (step[2]) args.push(step[2]);
              runSafeGit(execCommand, repoDir, args, helperEnv);
            } else if (step[0] === "checkout") {
              runSafeGit(execCommand, repoDir, ["switch", "--", step[1]], helperEnv);
            } else if (step[0] === "push") {
              const pushEnv = hostGitConfigPath
                ? buildRemoteGitEnv(srcEnv, hostGitConfigPath, nodeRoots)
                : helperEnv;
              runSafeRemoteGit(
                execCommand,
                repoDir,
                ["push", "--", "origin", `refs/heads/${step[2]}:refs/heads/${step[2]}`],
                pushEnv,
              );
            }
          }
        }

        runCtx.worktreePaths = listCurrentWorktreePaths(execCommand, repoDir, helperEnv);
        assertLaunchGuard({
          tool,
          binaryPath,
          argv: expanded.argv,
          cwd: repoDir,
          env: toolEnv,
          runCtx,
          skipBinaryCheck,
        });
        const execMainArgv =
          tool === "lane" && rawMux ? injectMuxFlag(expanded.argv, mux) : expanded.argv;

        let mainRes;
        try {
          mainRes = await execTool({
            tool,
            binaryPath,
            nodePath,
            argv: execMainArgv,
            cwd: repoDir,
            env: toolEnv,
            stdin: "ignore",
            timeoutMs: toolTimeoutMs,
            onSpawn: (child) => {
              activeToolChild = child;
            },
            getInterruptedSignal: () => interruptedSignal,
          });
        } finally {
          activeToolChild = null;
        }
        assertNotInterrupted();

        if (tool === "lane" && mainRes.code === 70) {
          slotResult = { missing: true, reason: "not implemented (exit 70)" };
          return slotResult;
        }
        if (hostSession && hostPlan && tool === "lane" && mainRes.code === 0) {
          await ensureRemoteParityGitExclude({
            driver: activeDriver,
            muxHost: hostPlan.muxHost,
            searchRoot: `${hostSession.hostProjectsRunDir}/${slotId}`,
          });
        }

        const worktreeStdout = runSafeGit(
          execCommand,
          repoDir,
          ["-C", repoDir, "worktree", "list", "--porcelain"],
          helperEnv,
        );
        let worktrees = parseWorktreePorcelain(worktreeStdout);
        let branches = collectBranches(execCommand, repoDir, helperEnv, runPrefix);
        slotLocalWorktrees = worktrees;
        slotLocalBranches = branches;

        let jsonValue = undefined;
        const trimmedOut = mainRes.stdout.trim();
        const wantsJson = parityCase.compare.includes("json");
        if (wantsJson || trimmedOut.startsWith("{") || trimmedOut.startsWith("[")) {
          try {
            jsonValue = JSON.parse(trimmedOut);
          } catch {
            if (wantsJson) {
              jsonValue = { _invalidJson: mainRes.stdout };
            }
          }
        }

        let filesSnapshot = parityCase.compare.includes("files")
          ? collectFilesSnapshot(repoDir, worktreeDir, worktrees)
          : undefined;

        let sessionSnapshot = undefined;
        if (parityCase.compare.includes("session")) {
          if (mux === "rex") {
            sessionSnapshot = rexAdapter.collectSessions(slotSession.sessionId, runPrefix);
          } else {
            const candidates = extractPrefixedSessionCandidates({
              expandedCase: expanded,
              worktrees,
              branches,
              runPrefix,
            });
            sessionSnapshot = await driverSessionAdapter.collectSessions(
              slotSession,
              runPrefix,
              candidates,
            );
          }
        }

        if (hostSession && hostPlan) {
          const hostFacts = await collectHostFacts({
            driver: activeDriver,
            muxHost: hostPlan.muxHost,
            hostSession,
            slotId,
            tool,
            repoName: hostRepoName,
            runPrefix,
            compare: parityCase.compare,
            mux,
            expandedCase: expanded,
          });
          slotHostWorktrees = hostFacts.worktrees;
          slotHostBranches = hostFacts.branches;
          if (hostFacts.worktrees.length > 0) {
            worktrees = [...worktrees, ...hostFacts.worktrees].sort((a, b) =>
              a.path.localeCompare(b.path),
            );
          }
          const taggedLocalBranches = branches.map((b) => ({ ...b, location: "local" }));
          const taggedHostBranches = hostFacts.branches.map((b) => ({ ...b, location: "host" }));
          branches = [...taggedLocalBranches, ...taggedHostBranches].sort(
            (a, b) => a.location.localeCompare(b.location) || a.name.localeCompare(b.name),
          );
          if (parityCase.compare.includes("files") && hostFacts.files) {
            filesSnapshot = { ...(filesSnapshot ?? {}), ...hostFacts.files };
          }
          if (parityCase.compare.includes("session") && Array.isArray(hostFacts.session)) {
            sessionSnapshot = [...(sessionSnapshot ?? []), ...hostFacts.session].sort(
              (a, b) => a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label),
            );
          }
        }

        const rawFacts = {
          exit: mainRes.code,
          stdout: mainRes.stdout,
          json: jsonValue,
          worktrees,
          branches,
        };
        if (filesSnapshot !== undefined) rawFacts.files = filesSnapshot;
        if (sessionSnapshot !== undefined) rawFacts.session = sessionSnapshot;

        const allowedRemoteRoots = hostSession
          ? [
              `${hostSession.hostProjectsRunDir}/${slotId}`,
              ...(slotWorkrexNodeRoot ? [slotWorkrexNodeRoot] : []),
            ]
          : [];

        detectLeakage(rawFacts, {
          prefix: runPrefix,
          repoDir,
          worktreeDir,
          slotRoot,
          command: parityCase.command,
          allowedRemoteRoots,
          defaultBranch,
        });

        const normalizedWorktrees = normalizeValue(rawFacts.worktrees, normCtx);
        if (Array.isArray(normalizedWorktrees)) {
          normalizedWorktrees.sort(
            (a, b) =>
              String(a?.path ?? "").localeCompare(String(b?.path ?? "")) ||
              String(a?.branch ?? "").localeCompare(String(b?.branch ?? "")),
          );
        }

        const normalizedBranches = Array.isArray(rawFacts.branches)
          ? rawFacts.branches.map((branch) => {
              if (branch && typeof branch === "object" && typeof branch.location === "string") {
                const { location, ...rest } = branch;
                return { ...normalizeValue(rest, normCtx), location };
              }
              return normalizeValue(branch, normCtx);
            })
          : normalizeValue(rawFacts.branches, normCtx);

        const normalizedFacts = {
          exit: rawFacts.exit,
          stdout: normalizeValue(rawFacts.stdout, normCtx),
          json: normalizeValue(rawFacts.json, normCtx),
          worktrees: normalizedWorktrees,
          branches: normalizedBranches,
        };
        if (rawFacts.files !== undefined) {
          normalizedFacts.files = normalizeValue(rawFacts.files, {
            ...normCtx,
            normalizeBareUuids: false,
          });
        }
        if (rawFacts.session !== undefined) {
          normalizedFacts.session = normalizeValue(rawFacts.session, normCtx);
        }

        slotResult = { missing: false, setupFailed: false, facts: normalizedFacts };
        return slotResult;
      } catch (err) {
        slotError = err;
        return null;
      } finally {
        if (!interruptedSignal) {
          let finalLocalWorktrees = slotLocalWorktrees;
          let finalLocalBranches = slotLocalBranches;
          if (finalLocalWorktrees.length === 0) {
            try {
              const wtOut = runSafeGit(
                execCommand,
                repoDir,
                ["-C", repoDir, "worktree", "list", "--porcelain"],
                helperEnv,
              );
              finalLocalWorktrees = parseWorktreePorcelain(wtOut);
            } catch {
            }
          }
          if (finalLocalBranches.length === 0) {
            try {
              finalLocalBranches = collectBranches(execCommand, repoDir, helperEnv, runPrefix);
            } catch {
            }
          }

          const localCandidateNames = extractPrefixedSessionCandidates({
            expandedCase: expanded,
            worktrees: finalLocalWorktrees,
            branches: finalLocalBranches,
            runPrefix,
          });
          for (const name of localCandidateNames) runLocalCandidateNames.add(name);

          const hostCandidateNames = extractPrefixedSessionCandidates({
            expandedCase: expanded,
            worktrees: [...finalLocalWorktrees, ...slotHostWorktrees],
            branches: [...finalLocalBranches, ...slotHostBranches],
            runPrefix,
          });
          if (hostSession) {
            for (const name of hostCandidateNames) runHostCandidateNames.add(name);
          }

          try {
            if (mux === "rex") {
              if (typeof rexAdapter.resetSessions === "function") {
                rexAdapter.resetSessions();
              } else if (typeof rexAdapter.cleanup === "function") {
                rexAdapter.cleanup(slotSession.sessionId, runPrefix);
              }
            } else if (driverSessionAdapter) {
              await driverSessionAdapter.resetSessions(localCandidateNames);
            }
          } catch (err) {
            slotCleanupError = err;
          }
          if (hostSession && hostPlan) {
            try {
              await cleanupHostSlot({
                driver: activeDriver,
                muxHost: hostPlan.muxHost,
                hostSession,
                slotId,
                runPrefix,
                mux,
                tool,
                runRoot,
                execCommand,
                candidateNames: hostCandidateNames,
                onCleanupStep: options.onSlotCleanupStep,
                inspectProcessOwnership: options.inspectProcessOwnership,
              });
            } catch (err) {
              if (!slotCleanupError) slotCleanupError = err;
            }
            if (templateRepoDir) {
              try {
                deletePrefixedRemoteBranches({
                  templateRepoDir,
                  runPrefix,
                  gitConfigPath: hostGitConfigPath,
                  sourceEnv: srcEnv,
                  nodeRoots,
                  execCommand,
                });
              } catch (err) {
                if (!slotCleanupError) slotCleanupError = err;
              }
            }
          }
        }
        if (slotCleanupError && slotError && !(slotError instanceof ParityTimeoutError)) {
          const errMsg = slotError instanceof Error ? slotError.message : String(slotError);
          const cleanMsg =
            slotCleanupError instanceof Error ? slotCleanupError.message : String(slotCleanupError);
          throw new Error(`${errMsg}; slot cleanup also failed: ${cleanMsg}`, { cause: slotError });
        }
        if (slotCleanupError && (!slotError || slotError instanceof ParityTimeoutError)) {
          throw slotCleanupError;
        }
        if (slotError) throw slotError;
      }
    };

    const targetPlatform = hostSession?.hostPlatform ?? options.platform ?? process.platform;
    const baselineCompareContext = baselineData
      ? {
          leftTool: baselineData.tool ?? null,
          leftMux: baselineData.mux ?? null,
          rightTool: "lane",
          rightMux: mux,
          platform: targetPlatform,
        }
      : null;
    const liveCompareContext = {
      leftTool: "workrex",
      leftMux: "rex",
      rightTool: "lane",
      rightMux: mux,
      platform: targetPlatform,
    };

    for (let i = 0; i < cases.length; i += 1) {
      if (interruptedSignal) break;
      const c = cases[i];

      try {
        if (host && !c.hasHost) {
          emitResult({
            name: c.name,
            status: "skip",
            reason: "local case; skipped under --host",
          });
          continue;
        }
        if (!host && c.hasHost) {
          emitResult({
            name: c.name,
            status: "skip",
            reason: "remote {host} case; requires --host",
          });
          continue;
        }

        if (activeDriver && only !== "workrex" && caseNeedsAgentState(c)) {
          const agentKind = resolveCaseAgentKind(c, DEFAULT_STUB_AGENT_TYPES);
          if (typeof activeDriver.reportsState === "function" && !activeDriver.reportsState(agentKind)) {
            emitResult({
              name: c.name,
              status: "not-possible",
              reason: `driver "${mux}" does not report state for stub agent "${agentKind}"`,
            });
            continue;
          }
        }

        if (c.mode === "lane-only") {
          if (only === "workrex") {
            emitResult({
              name: c.name,
              status: "skip",
              reason: "lane-only case skipped under --only workrex",
            });
            continue;
          }
          if (!laneInfo.exists) {
            emitResult({ name: c.name, status: "missing", reason: "lane.mjs not found" });
            continue;
          }
          const laneRes = await runSingleTool("lane", c, i);
          if (baselineData && baselineData.cases[c.name]) {
            const expectedFacts = baselineData.cases[c.name];
            const expectedRes = { setupFailed: Boolean(expectedFacts?.setup), facts: expectedFacts };
            if (laneRes.missing && !(expectedRes.setupFailed && laneRes.setupFailed)) {
              emitResult({ name: c.name, status: "missing", reason: laneRes.reason });
            } else {
              emitResult({
                name: c.name,
                ...compareToolResults(c, expectedRes, laneRes, baselineCompareContext),
              });
            }
          } else if (laneRes.missing) {
            emitResult({ name: c.name, status: "missing", reason: laneRes.reason });
          } else {
            if (only === "lane" && writeBaseline) {
              baselineCases[c.name] = laneRes.facts;
            }
            if (laneRes.setupFailed) {
              emitResult({
                name: c.name,
                status: "setup-failed",
                reason: `lane failed setup (${formatSetupStepSummary(laneRes.facts.setup)})`,
                facts: laneRes.facts,
              });
            } else {
              emitResult({
                name: c.name,
                status: "lane-only",
                note: c.laneOnlyReason ?? "lane only",
                facts: laneRes.facts,
              });
            }
          }
          continue;
        }

        if (only === "lane" && !baselineData) {
          if (!laneInfo.exists) {
            emitResult({ name: c.name, status: "missing", reason: "lane.mjs not found" });
            continue;
          }
          const laneRes = await runSingleTool("lane", c, i);
          if (laneRes.missing) {
            emitResult({ name: c.name, status: "missing", reason: laneRes.reason });
          } else {
            if (writeBaseline) {
              baselineCases[c.name] = laneRes.facts;
            }
            emitResult({
              name: c.name,
              status: "lane",
              setupFailed: Boolean(laneRes.setupFailed),
              facts: laneRes.facts,
            });
          }
          continue;
        }

        if (only === "workrex") {
          const wxRes = await runSingleTool("workrex", c, i);
          baselineCases[c.name] = wxRes.facts;
          emitResult({
            name: c.name,
            status: "workrex",
            setupFailed: Boolean(wxRes.setupFailed),
            facts: wxRes.facts,
          });
          continue;
        }

        if (baselineData) {
          if (!laneInfo.exists) {
            emitResult({ name: c.name, status: "missing", reason: "lane.mjs not found" });
            continue;
          }
          const expectedFacts = baselineData.cases[c.name];
          if (!expectedFacts) {
            emitResult({
              name: c.name,
              status: "differs",
              firstDiff: {
                fact: "baseline",
                expected: "present",
                actual: "missing",
                summary: `case "${c.name}" not found in baseline`,
              },
            });
            continue;
          }
          const laneRes = await runSingleTool("lane", c, i);
          const expectedRes = { setupFailed: Boolean(expectedFacts?.setup), facts: expectedFacts };
          if (laneRes.missing && !(expectedRes.setupFailed && laneRes.setupFailed)) {
            emitResult({ name: c.name, status: "missing", reason: laneRes.reason });
          } else {
            emitResult({
              name: c.name,
              ...compareToolResults(c, expectedRes, laneRes, baselineCompareContext),
            });
          }
          continue;
        }

        if (writeBaseline) {
          const wxRes = await runSingleTool("workrex", c, i);
          baselineCases[c.name] = wxRes.facts;
          if (!laneInfo.exists) {
            emitResult({ name: c.name, status: "missing", reason: "lane.mjs not found" });
            continue;
          }
          const laneRes = await runSingleTool("lane", c, i);
          if (laneRes.missing && !(wxRes.setupFailed && laneRes.setupFailed)) {
            emitResult({ name: c.name, status: "missing", reason: laneRes.reason });
          } else {
            emitResult({
              name: c.name,
              ...compareToolResults(c, wxRes, laneRes, liveCompareContext),
            });
          }
          continue;
        }

        if (!laneInfo.exists) {
          emitResult({ name: c.name, status: "missing", reason: "lane.mjs not found" });
          continue;
        }

        const laneRes = await runSingleTool("lane", c, i);
        if (laneRes.missing) {
          emitResult({ name: c.name, status: "missing", reason: laneRes.reason });
          continue;
        }
        const wxRes = await runSingleTool("workrex", c, i);
        emitResult({
          name: c.name,
          ...compareToolResults(c, wxRes, laneRes, liveCompareContext),
        });
      } catch (err) {
        if (err instanceof ParityTimeoutError) {
          emitResult({
            name: c.name,
            status: "timeout",
            tool: err.tool,
            timeoutMs: err.timeoutMs,
            reason: err.message,
          });
          continue;
        }
        throw err;
      }
    }

    if (writeBaseline && !interruptedSignal) {
      const outPath = resolve(writeBaseline);
      const baselineTool = only === "lane" ? "lane" : "workrex";
      const baselineMux = baselineTool === "lane" ? mux : "rex";
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(
        outPath,
        `${JSON.stringify({ version: 1, tool: baselineTool, mux: baselineMux, cases: baselineCases }, null, 2)}\n`,
        "utf8",
      );
    }
  } catch (err) {
    primaryError = err;
  } finally {
    await cleanupResources();
    if (interruptedSignal) {
      await new Promise(() => {});
    }
    detachProcessHandlers();
  }

  if (primaryError && cleanupError) {
    const primaryMsg = primaryError instanceof Error ? primaryError.message : String(primaryError);
    const cleanupMsg = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
    throw new Error(`${primaryMsg}; cleanup also failed: ${cleanupMsg}`, { cause: primaryError });
  }
  if (primaryError) throw primaryError;
  if (cleanupError) throw cleanupError;

  const hasDiff = results.some((r) => r.status === "differs");
  const hasSetupFailed = results.some((r) => r.status === "setup-failed");
  const hasTimeout = results.some((r) => r.status === "timeout");
  const hasStrictMissing = strict && results.some((r) => r.status === "missing");
  const exitCode = hasDiff || hasSetupFailed || hasTimeout || hasStrictMissing ? 1 : 0;

  return { exitCode, runPrefix, results, lines };
}
