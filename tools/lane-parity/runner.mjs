import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { expandCase, loadCases } from "./cases.mjs";
import { compareFacts, detectLeakage, formatCaseLine } from "./compare.mjs";
import {
  assertLaunchGuard,
  buildToolConfigs,
  buildToolEnv,
  readSourceEnv,
  resolveLaneEntry,
  resolveWorkrexBinary,
  scrubPath,
} from "./env.mjs";
import { normalizeValue } from "./normalize.mjs";
import {
  ALLOWED_STUB_AGENTS,
  ParityRefusalError,
  validateCase,
  validateSetupStep,
} from "./policy.mjs";
import { createRexAdapter, discoverRexServer } from "./rex.mjs";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(MODULE_DIR, "../..");
const STUB_AGENT_PATH = join(MODULE_DIR, "stub-agent.mjs");

function defaultExecCommand(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: opts.env,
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

function defaultExecTool({ tool, binaryPath, nodePath, argv, cwd, env }) {
  const execCmd = tool === "lane" ? nodePath : binaryPath;
  const execArgs = tool === "lane" ? [binaryPath, ...argv] : argv;
  const res = spawnSync(execCmd, execArgs, {
    cwd,
    env,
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

function buildCleanHelperEnv(sourceEnv, tmpDir, nodeRoots) {
  const env = {
    PATH: scrubPath(sourceEnv.PATH ?? "", { nodeRoots }),
    TMPDIR: tmpDir,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  if (sourceEnv.HOME) env.HOME = sourceEnv.HOME;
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

function initTempGitRepo(repoDir, helperEnv, execCommand) {
  runHelperCommand(execCommand, "git", ["init", "-b", "main"], { cwd: repoDir, env: helperEnv });
  appendFileSync(
    join(repoDir, ".git", "config"),
    "\n[user]\n\tname = Parity Test\n\temail = parity@example.test\n[commit]\n\tgpgsign = false\n",
    "utf8",
  );
  writeFileSync(join(repoDir, "README.md"), "# parity\n", "utf8");
  runHelperCommand(execCommand, "git", ["add", "README.md"], { cwd: repoDir, env: helperEnv });
  runHelperCommand(execCommand, "git", ["commit", "-m", "initial"], {
    cwd: repoDir,
    env: helperEnv,
  });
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
      if (entry.name === ".git") continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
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
      if (!entry.isDirectory()) continue;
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

function readBaselineFile(filePath) {
  const raw = readFileSync(resolve(filePath), "utf8");
  const parsed = JSON.parse(raw);
  if (!parsed || parsed.version !== 1 || !parsed.cases || typeof parsed.cases !== "object") {
    throw new ParityRefusalError(
      "invalid-baseline",
      `baseline file must be JSON with { version: 1, cases: { ... } }: ${filePath}`,
    );
  }
  return parsed;
}

function normalizeInputCases(rawCases) {
  const loaded = [];
  const seenNames = new Set();
  for (const item of rawCases) {
    const meta = validateCase(item);
    if (seenNames.has(item.name)) {
      throw new ParityRefusalError("duplicate-case-name", `duplicate parity case name "${item.name}"`);
    }
    seenNames.add(item.name);
    loaded.push({
      ...item,
      mode: meta.mode,
      hasHost: meta.hasHost,
      laneOnlyReason: meta.reason,
    });
  }
  return loaded;
}

export async function runParity(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const only = options.only ?? null;
  const writeBaseline = options.writeBaseline ?? null;
  const baselinePath = options.baseline ?? null;
  const strict = Boolean(options.strict);
  const filter = options.filter ?? null;
  const nodePath = options.nodePath ?? process.execPath;
  const execCommand = options.execCommand ?? defaultExecCommand;
  const execTool = options.execTool ?? defaultExecTool;
  const skipBinaryCheck = Boolean(options.skipBinaryCheck);

  if (only && only !== "workrex") {
    throw new ParityRefusalError("invalid-only", `unsupported --only value "${only}" (expected "workrex")`);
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
  const laneInfo = options.laneEntry ?? resolveLaneEntry(repoRoot);

  const hasRunnableBothCase = cases.some((c) => !c.hasHost && c.mode === "both");
  const hasRunnableLaneOnlyCase = cases.some((c) => !c.hasHost && c.mode === "lane-only");

  const needsWorkrex =
    !baselinePath &&
    hasRunnableBothCase &&
    (only === "workrex" || Boolean(writeBaseline) || laneInfo.exists);

  const needsLane =
    only !== "workrex" &&
    laneInfo.exists &&
    (hasRunnableBothCase || hasRunnableLaneOnlyCase);

  let workrexBinary = null;
  if (options.workrexPath) {
    workrexBinary = resolveWorkrexBinary({
      explicitPath: options.workrexPath,
      rawPath: srcEnv.PATH ?? "",
    });
  } else if (needsWorkrex) {
    workrexBinary = resolveWorkrexBinary({
      rawPath: srcEnv.PATH ?? "",
    });
  }

  const rand = randomBytes(4).toString("hex");
  const runPrefix = options.prefix ? `${options.prefix}-${rand}` : `lp-${rand}`;

  const needsAnyToolExecution = needsWorkrex || needsLane;
  const runRoot = needsAnyToolExecution ? mkdtempSync(join(tmpdir(), "lp-")) : null;

  let rexAdapter = null;
  let rexServer = options.rexServer ?? null;
  let session = null;
  let templateRepoDir = null;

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

  try {
    if (needsAnyToolExecution) {
      if (options.rex) {
        rexAdapter = options.rex;
        rexServer = rexServer ?? srcEnv.REX_SERVER ?? "local";
      } else {
        rexServer = rexServer ?? discoverRexServer({ sourceEnv: srcEnv });
        rexAdapter = createRexAdapter({ server: rexServer, sourceEnv: srcEnv });
      }
      session = rexAdapter.createSession(runPrefix, runRoot);

      templateRepoDir = join(runRoot, "_tpl");
      const tplTmp = join(runRoot, "_tmp");
      mkdirSync(templateRepoDir, { recursive: true });
      mkdirSync(tplTmp, { recursive: true });
      initTempGitRepo(templateRepoDir, buildCleanHelperEnv(srcEnv, tplTmp, nodeRoots), execCommand);
    }

    const runSingleTool = (tool, parityCase, caseIdx) => {
      const binaryPath = tool === "workrex" ? workrexBinary : laneInfo.path;
      const expanded = expandCase(parityCase, { prefix: runPrefix });

      const slotRoot = join(runRoot, `${caseIdx}${tool[0]}`);
      const runDirs = {
        config: join(slotRoot, "c"),
        state: join(slotRoot, "s"),
        cache: join(slotRoot, "k"),
        claude: join(slotRoot, "cl"),
        tmp: join(slotRoot, "t"),
      };
      const repoDir = join(slotRoot, "r");
      const worktreeDir = join(slotRoot, "w");

      for (const dir of [...Object.values(runDirs), worktreeDir]) {
        mkdirSync(dir, { recursive: true });
      }
      cpSync(templateRepoDir, repoDir, { recursive: true });

      const helperEnv = buildCleanHelperEnv(srcEnv, runDirs.tmp, nodeRoots);

      buildToolConfigs({
        xdgConfigHome: runDirs.config,
        stubPath: STUB_AGENT_PATH,
        nodePath,
        worktreeDir,
      });

      const pane = rexAdapter.createCasePane(session.sessionId, `case-${caseIdx}-${tool}`, repoDir);
      const toolEnv = buildToolEnv({
        runDirs,
        sourceEnv: srcEnv,
        rexServer,
        rexSession: pane.sessionId,
        rexBlock: pane.blockId,
        nodeRoots,
      });

      const runCtx = {
        runRoot,
        repoDir,
        worktreeDir,
        ownedDirs: [...Object.values(runDirs), repoDir, worktreeDir],
        callerRexSession: srcEnv.REX_SESSION,
        callerRexBlock: srcEnv.REX_BLOCK,
        activeRexSession: pane.sessionId,
        activeRexBlock: pane.blockId,
        allowedAgents: ALLOWED_STUB_AGENTS,
      };

      for (const step of expanded.setup) {
        if (step[0] === "{tool}") {
          const stepArgv = step.slice(1);
          assertLaunchGuard({
            tool,
            binaryPath,
            argv: stepArgv,
            cwd: repoDir,
            env: toolEnv,
            runCtx,
            skipBinaryCheck,
          });
          const res = execTool({
            tool,
            binaryPath,
            nodePath,
            argv: stepArgv,
            cwd: repoDir,
            env: toolEnv,
            stdin: "ignore",
          });
          if (tool === "lane" && res.code === 70) {
            return { missing: true, reason: "not implemented (exit 70 in setup)" };
          }
          if (res.code !== 0) {
            throw new Error(
              `setup {tool} ${stepArgv.join(" ")} failed for ${tool} (exit ${res.code}): ${res.stderr.trim()}`,
            );
          }
        } else {
          validateSetupStep(step);
          const res = execCommand(step[0], step.slice(1), {
            cwd: repoDir,
            env: helperEnv,
          });
          if (res.code !== 0) {
            throw new Error(
              `setup step "${step.join(" ")}" failed (exit ${res.code}): ${res.stderr.trim()}`,
            );
          }
        }
      }

      assertLaunchGuard({
        tool,
        binaryPath,
        argv: expanded.argv,
        cwd: repoDir,
        env: toolEnv,
        runCtx,
        skipBinaryCheck,
      });

      const mainRes = execTool({
        tool,
        binaryPath,
        nodePath,
        argv: expanded.argv,
        cwd: repoDir,
        env: toolEnv,
        stdin: "ignore",
      });

      if (tool === "lane" && mainRes.code === 70) {
        return { missing: true, reason: "not implemented (exit 70)" };
      }

      const worktreeStdout = runHelperCommand(
        execCommand,
        "git",
        ["-C", repoDir, "worktree", "list", "--porcelain"],
        { cwd: repoDir, env: helperEnv },
      );
      const worktrees = parseWorktreePorcelain(worktreeStdout);

      const branchesStdout = runHelperCommand(
        execCommand,
        "git",
        ["-C", repoDir, "for-each-ref", "--format=%(refname:short)", "refs/heads"],
        { cwd: repoDir, env: helperEnv },
      );
      const branches = branchesStdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .sort((a, b) => a.localeCompare(b));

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

      const rawFacts = {
        exit: mainRes.code,
        stdout: mainRes.stdout,
        json: jsonValue,
        worktrees,
        branches,
      };

      if (parityCase.compare.includes("files")) {
        rawFacts.files = collectFilesSnapshot(repoDir, worktreeDir, worktrees);
      }
      if (parityCase.compare.includes("session")) {
        rawFacts.session = rexAdapter.collectSessions(session.sessionId, runPrefix);
      }

      detectLeakage(rawFacts, { prefix: runPrefix, repoDir, worktreeDir });

      const normalizedFacts = normalizeValue(rawFacts, {
        repoDir,
        worktreeDir,
        runRoot,
        home: srcEnv.HOME,
        prefix: runPrefix,
      });

      return { missing: false, facts: normalizedFacts };
    };

    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[i];

      if (c.hasHost) {
        emitResult({
          name: c.name,
          status: "skip",
          reason: "remote {host} case; requires --host",
        });
        continue;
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
        const laneRes = runSingleTool("lane", c, i);
        if (laneRes.missing) {
          emitResult({ name: c.name, status: "missing", reason: laneRes.reason });
        } else {
          emitResult({
            name: c.name,
            status: "lane-only",
            note: c.laneOnlyReason ?? "lane only",
            facts: laneRes.facts,
          });
        }
        continue;
      }

      if (only === "workrex") {
        const wxRes = runSingleTool("workrex", c, i);
        baselineCases[c.name] = wxRes.facts;
        emitResult({ name: c.name, status: "workrex", facts: wxRes.facts });
        continue;
      }

      if (baselineData) {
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
        if (!laneInfo.exists) {
          emitResult({ name: c.name, status: "missing", reason: "lane.mjs not found" });
          continue;
        }
        const laneRes = runSingleTool("lane", c, i);
        if (laneRes.missing) {
          emitResult({ name: c.name, status: "missing", reason: laneRes.reason });
        } else {
          emitResult({ name: c.name, ...compareFacts(c, expectedFacts, laneRes.facts) });
        }
        continue;
      }

      if (writeBaseline) {
        const wxRes = runSingleTool("workrex", c, i);
        baselineCases[c.name] = wxRes.facts;
        if (!laneInfo.exists) {
          emitResult({ name: c.name, status: "missing", reason: "lane.mjs not found" });
          continue;
        }
        const laneRes = runSingleTool("lane", c, i);
        if (laneRes.missing) {
          emitResult({ name: c.name, status: "missing", reason: laneRes.reason });
        } else {
          emitResult({ name: c.name, ...compareFacts(c, wxRes.facts, laneRes.facts) });
        }
        continue;
      }

      if (!laneInfo.exists) {
        emitResult({ name: c.name, status: "missing", reason: "lane.mjs not found" });
        continue;
      }

      const laneRes = runSingleTool("lane", c, i);
      if (laneRes.missing) {
        emitResult({ name: c.name, status: "missing", reason: laneRes.reason });
        continue;
      }
      const wxRes = runSingleTool("workrex", c, i);
      emitResult({ name: c.name, ...compareFacts(c, wxRes.facts, laneRes.facts) });
    }

    if (writeBaseline) {
      const outPath = resolve(writeBaseline);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${JSON.stringify({ version: 1, cases: baselineCases }, null, 2)}\n`, "utf8");
    }
  } catch (err) {
    primaryError = err;
  } finally {
    if (session && rexAdapter) {
      try {
        rexAdapter.cleanup(session.sessionId, runPrefix);
      } catch (err) {
        cleanupError = err;
      }
    }
    if (runRoot) {
      rmSync(runRoot, { recursive: true, force: true });
      if (existsSync(runRoot) && !cleanupError) {
        cleanupError = new Error(`parity temp directory survived cleanup: ${runRoot}`);
      }
    }
  }

  if (primaryError) throw primaryError;
  if (cleanupError) throw cleanupError;

  const hasDiff = results.some((r) => r.status === "differs");
  const hasStrictMissing = strict && results.some((r) => r.status === "missing");
  const exitCode = hasDiff || hasStrictMissing ? 1 : 0;

  return { exitCode, runPrefix, results, lines };
}
