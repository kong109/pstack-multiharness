import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { main } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import {
  cleanupRun,
  createRun,
  generateRunId,
  readResult,
  readSpec,
  validateRunId,
} from "../plugins/pstack/skills/lane/scripts/lib/commands/_exec.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { writeLane, writePointer } from "../plugins/pstack/skills/lane/scripts/lib/lanes.mjs";

const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Lane Test",
  GIT_AUTHOR_EMAIL: "lane-test@example.com",
  GIT_COMMITTER_NAME: "Lane Test",
  GIT_COMMITTER_EMAIL: "lane-test@example.com",
};

function git(cwd, args) {
  const res = spawnSync("git", args, {
    cwd,
    env: GIT_ENV,
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "lane-run-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function initRepo(repoDir) {
  await mkdir(repoDir, { recursive: true });
  git(repoDir, ["init", "-b", "main"]);
  await writeFile(join(repoDir, "README.md"), "hello\n", "utf8");
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "init"]);
  return realpath(repoDir);
}

async function addWorktree(repoDir, wtDir, branch) {
  await mkdir(dirname(wtDir), { recursive: true });
  git(repoDir, ["worktree", "add", "-b", branch, wtDir]);
  return realpath(wtDir);
}

function makeBuffers() {
  let stdout = "";
  let stderr = "";
  return {
    stdoutWriter: {
      write(chunk) {
        stdout += String(chunk);
        return true;
      },
    },
    stderrWriter: {
      write(chunk) {
        stderr += String(chunk);
        return true;
      },
    },
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

async function setupHarness(tmp, { autoExec = true } = {}) {
  const repo = await initRepo(join(tmp, "demo"));
  const wt = await addWorktree(repo, join(tmp, "demo__worktrees", "alpha"), "feat-alpha");
  const configDir = join(tmp, ".xdg-config", "lane");
  const stateDir = join(tmp, ".xdg-state", "lane");
  await mkdir(configDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });

  const driver = createTestDriver();
  const pendingExecs = [];
  const execOutputs = [];

  const origSplit = driver.split.bind(driver);
  driver.split = async (sessionRef, paneSpec) => {
    const ref = await origSplit(sessionRef, paneSpec);
    if (autoExec && Array.isArray(paneSpec.argv)) {
      const execIdx = paneSpec.argv.indexOf("_exec");
      if (execIdx !== -1) {
        const subArgv = paneSpec.argv.slice(execIdx);
        const execBuf = makeBuffers();
        const execCtx = defaultContext({
          cwd: paneSpec.cwd,
          dirs: { config: configDir, state: stateDir },
          driverFor: async () => driver,
          stdout: execBuf.stdoutWriter,
          stderr: execBuf.stderrWriter,
        });
        const p = main(subArgv, execCtx).then((code) => {
          execOutputs.push({ code, stdout: execBuf.stdout, stderr: execBuf.stderr });
          return code;
        });
        pendingExecs.push(p);
      }
    }
    return ref;
  };

  const session = await driver.open(null, {
    name: "alpha",
    cwd: wt,
    mode: "window",
    focus: false,
    windows: [{ panes: [{ agent: true, run: "stub-agent" }] }],
  });
  driver.setStatus(session, { state: "idle" });

  const baseCtx = defaultContext({
    cwd: repo,
    dirs: { config: configDir, state: stateDir },
    driverFor: async () => driver,
  });

  const lane = {
    handle: "alpha",
    project: "demo",
    host: "local",
    mux: "rex",
    worktree: wt,
    branch: "feat-alpha",
    base: "main",
    agent: "claude",
    session,
    launch: null,
    epoch: "test-epoch-1",
    extraWindows: [],
    mode: "window",
    target: null,
    parentSession: null,
    headless: false,
    homecoming: null,
    createdAt: new Date().toISOString(),
  };
  await writeLane(baseCtx.local, lane);
  await writePointer(baseCtx, lane);

  async function runCli(argv, opts = {}) {
    const buf = makeBuffers();
    const ctx = defaultContext({
      cwd: opts.cwd ?? repo,
      dirs: { config: configDir, state: stateDir },
      driverFor: async () => driver,
      ioFor: opts.ioFor,
      stdout: buf.stdoutWriter,
      stderr: buf.stderrWriter,
    });
    const code = await main(argv, ctx);
    await Promise.allSettled(pendingExecs);
    return {
      code,
      stdout: buf.stdout,
      stderr: buf.stderr,
      ctx,
    };
  }

  return { repo, wt, configDir, stateDir, driver, session, lane, baseCtx, runCli, execOutputs };
}

test("run foreground streams stdout and stderr, runs in worktree cwd, and cleans up artifacts", async () => {
  await withTempDir(async (tmp) => {
    const { wt, driver, session, runCli } = await setupHarness(tmp);
    const res = await runCli([
      "run",
      "alpha",
      "--",
      process.execPath,
      "-e",
      "console.log('out:' + process.cwd()); console.error('err:hello world');",
    ]);

    expect(res.code).toBe(0);
    expect(res.stdout).toBe(`out:${wt}\n`);
    expect(res.stderr).toBe("err:hello world\n");

    expect(driver.calls.split.length).toBe(1);
    const splitCall = driver.calls.split[0];
    expect(splitCall.session).toBe(session);
    expect(splitCall.pane.cwd).toBe(wt);
    expect(splitCall.pane.split).toBe("vertical");
    expect(splitCall.pane.percentage).toBe(30);
    expect(splitCall.pane.argv.slice(0, res.ctx.self.length)).toEqual(res.ctx.self);
    expect(splitCall.pane.argv[res.ctx.self.length]).toBe("_exec");
    expect(splitCall.pane.argv[res.ctx.self.length + 1]).toBe("--run-dir");
    const runDir = splitCall.pane.argv[res.ctx.self.length + 2];
    expect(isAbsolute(runDir)).toBe(true);
    expect(existsSync(runDir)).toBe(false);
  });
});

test("run foreground propagates non-zero exit codes", async () => {
  await withTempDir(async (tmp) => {
    const { runCli } = await setupHarness(tmp);
    const res = await runCli([
      "run",
      "alpha",
      "--",
      process.execPath,
      "-e",
      "process.stdout.write('before-fail\\n'); process.exit(7);",
    ]);

    expect(res.code).toBe(7);
    expect(res.stdout).toBe("before-fail\n");
  });
});

test("run --keep preserves runDir artifacts and reports location", async () => {
  await withTempDir(async (tmp) => {
    const { wt, driver, runCli } = await setupHarness(tmp);
    const res = await runCli([
      "run",
      "--keep",
      "alpha",
      "--",
      process.execPath,
      "-e",
      "process.stdout.write('kept-out\\n'); process.stderr.write('kept-err\\n');",
    ]);

    expect(res.code).toBe(0);
    expect(res.stdout).toBe("kept-out\n");

    const runDir = driver.calls.split[0].pane.argv.at(-1);
    expect(res.stderr).toContain("kept-err\n");
    expect(res.stderr).toContain(`Artifacts kept at: ${runDir}\n`);
    expect(existsSync(runDir)).toBe(true);

    const spec = await readSpec(runDir);
    expect(spec.worktreePath).toBe(wt);
    expect(await readFile(join(runDir, "stdout"), "utf8")).toBe("kept-out\n");
    expect(await readFile(join(runDir, "stderr"), "utf8")).toBe("kept-err\n");
    const result = await readResult(runDir);
    expect(result).toEqual({ exitCode: 0, signal: null });
  });
});

test("run -b / --background returns immediately, prints metadata to stderr, and leaves artifacts", async () => {
  await withTempDir(async (tmp) => {
    const { driver, runCli } = await setupHarness(tmp, { autoExec: false });
    const res = await runCli(["run", "-b", "alpha", "--", "echo", "hello world"]);

    expect(res.code).toBe(0);
    expect(res.stdout).toBe("");
    const splitCall = driver.calls.split[0];
    const runDir = splitCall.pane.argv.at(-1);
    expect(res.stderr).toContain("Started: echo 'hello world' (run_id: ");
    expect(res.stderr).toContain(`Pane: ${splitCall.ref}\n`);
    expect(res.stderr).toContain(`Artifacts: ${runDir}\n`);
    expect(existsSync(runDir)).toBe(true);
    expect(existsSync(join(runDir, "spec.json"))).toBe(true);
  });
});

test("run --timeout exits 124 and cleans up unless --keep is passed", async () => {
  await withTempDir(async (tmp) => {
    const { driver, runCli } = await setupHarness(tmp, { autoExec: false });

    const resClean = await runCli(["run", "--timeout", "0", "alpha", "--", "echo", "slow"]);
    expect(resClean.code).toBe(124);
    expect(resClean.stderr).toContain("\nTimeout after 0s\n");
    const runDir1 = driver.calls.split[0].pane.argv.at(-1);
    expect(existsSync(runDir1)).toBe(false);

    const resKeep = await runCli(["run", "--timeout", "0", "--keep", "alpha", "--", "echo", "slow"]);
    expect(resKeep.code).toBe(124);
    expect(resKeep.stderr).toContain("\nTimeout after 0s\n");
    const runDir2 = driver.calls.split[1].pane.argv.at(-1);
    expect(resKeep.stderr).toContain(`Artifacts kept at: ${runDir2}\n`);
    expect(existsSync(runDir2)).toBe(true);
  });
});

test("run refuses remote lanes with exit 1", async () => {
  await withTempDir(async (tmp) => {
    const { repo, baseCtx, runCli } = await setupHarness(tmp);
    const remoteWt = await addWorktree(repo, join(tmp, "demo__worktrees", "remote-wt"), "feat-remote");

    const remoteLane = {
      handle: "remote-wt",
      project: "demo",
      host: "builder-box",
      mux: "rex",
      worktree: remoteWt,
      branch: "feat-remote",
      base: "main",
      agent: "claude",
      session: "remote-pane-1",
      launch: null,
      epoch: null,
      extraWindows: [],
      mode: "window",
      target: null,
      parentSession: null,
      headless: false,
      homecoming: null,
      createdAt: new Date().toISOString(),
    };
    await writeLane(baseCtx.local, remoteLane);
    await writePointer(baseCtx, remoteLane);

    const res = await runCli(["run", "remote-wt", "--", "echo", "hi"], {
      ioFor: async () => baseCtx.local,
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("remote workspace");
  });
});

test("run returns exit 5 when lane is missing, headless, or agent session is dead", async () => {
  await withTempDir(async (tmp) => {
    const { repo, driver, session, baseCtx, runCli } = await setupHarness(tmp);

    const missing = await runCli(["run", "does-not-exist", "--", "echo", "hi"]);
    expect(missing.code).toBe(5);
    expect(missing.stderr).toContain("agent_not_found");

    const headlessWt = await addWorktree(repo, join(tmp, "demo__worktrees", "hl"), "feat-hl");
    const headlessLane = {
      handle: "hl",
      project: "demo",
      host: "local",
      mux: "rex",
      worktree: headlessWt,
      branch: "feat-hl",
      base: "main",
      agent: null,
      session: null,
      launch: null,
      epoch: null,
      extraWindows: [],
      mode: "window",
      target: null,
      parentSession: null,
      headless: true,
      homecoming: null,
      createdAt: new Date().toISOString(),
    };
    await writeLane(baseCtx.local, headlessLane);
    await writePointer(baseCtx, headlessLane);

    const headlessRes = await runCli(["run", "hl", "--", "echo", "hi"]);
    expect(headlessRes.code).toBe(5);
    expect(headlessRes.stderr).toContain("agent_not_found");

    driver.setStatus(session, null);
    const deadRes = await runCli(["run", "alpha", "--", "echo", "hi"]);
    expect(deadRes.code).toBe(5);
    expect(deadRes.stderr).toContain("agent_not_found");
  });
});

test("run and _exec reject invalid CLI usage with exit 2", async () => {
  await withTempDir(async (tmp) => {
    const { runCli } = await setupHarness(tmp);

    const noDash = await runCli(["run", "alpha", "echo", "hi"]);
    expect(noDash.code).toBe(2);

    const tokenBeforeDash = await runCli(["run", "alpha", "echo", "--", "hi"]);
    expect(tokenBeforeDash.code).toBe(2);

    const emptyAfterDash = await runCli(["run", "alpha", "--"]);
    expect(emptyAfterDash.code).toBe(2);

    const missingName = await runCli(["run"]);
    expect(missingName.code).toBe(2);

    const badTimeout = await runCli(["run", "--timeout", "abc", "alpha", "--", "echo", "hi"]);
    expect(badTimeout.code).toBe(2);

    const negTimeout = await runCli(["run", "--timeout=-5", "alpha", "--", "echo", "hi"]);
    expect(negTimeout.code).toBe(2);

    const execMissingFlag = await runCli(["_exec"]);
    expect(execMissingFlag.code).toBe(2);
  });
});

test("_exec is hidden from top-level --help, writes failure result on bad spec, and validates runId", async () => {
  await withTempDir(async (tmp) => {
    const { stateDir, runCli } = await setupHarness(tmp);

    const help = await runCli(["--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("run");
    expect(help.stdout).not.toContain("_exec");

    const badDir = join(stateDir, "runs", "bad-spec");
    await mkdir(badDir, { recursive: true });
    await writeFile(join(badDir, "spec.json"), "{not-json", "utf8");

    const execRes = await runCli(["_exec", "--run-dir", badDir]);
    expect(execRes.code).toBe(1);
    expect(execRes.stderr).toContain("Execution failed:");
    const failureResult = await readResult(badDir);
    expect(failureResult).toEqual({ exitCode: 1, signal: null });

    expect(() => validateRunId("")).toThrow();
    expect(() => validateRunId("../escape")).toThrow();
    expect(() => validateRunId("foo/bar")).toThrow();
    expect(() => validateRunId("bad id")).toThrow();
    await expect(createRun(stateDir, "../escape", { command: "echo hi", worktreePath: tmp })).rejects.toThrow();

    const validId = generateRunId();
    expect(validId).toMatch(/^[A-Za-z0-9-]+$/);
    const createdDir = await createRun(stateDir, validId, {
      command: "echo ok",
      argv: ["echo", "ok"],
      worktreePath: tmp,
    });
    expect(existsSync(createdDir)).toBe(true);
    await cleanupRun(createdDir);
    expect(existsSync(createdDir)).toBe(false);
  });
});

test("_exec handles unwritable output stream cleanly and writes failure result", async () => {
  await withTempDir(async (tmp) => {
    const { stateDir, runCli } = await setupHarness(tmp);
    const brokenDir = await createRun(stateDir, "unwritable-stdout", {
      command: "echo should-not-hang",
      argv: ["echo", "should-not-hang"],
      worktreePath: tmp,
    });
    await rm(join(brokenDir, "stdout"));
    await mkdir(join(brokenDir, "stdout"));

    const res = await runCli(["_exec", "--run-dir", brokenDir]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("Execution failed:");
    expect(await readResult(brokenDir)).toEqual({ exitCode: 1, signal: null });
  });
});

test("_exec preserves multibyte UTF-8 split across pipe chunk boundaries", async () => {
  await withTempDir(async (tmp) => {
    const { stateDir, runCli } = await setupHarness(tmp);
    const script = [
      "process.stdout.write(Buffer.from([0xe2, 0x82]));",
      "setTimeout(() => { process.stdout.write(Buffer.from([0xac, 0x0a])); }, 25);",
    ].join(" ");
    const cmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
    const runDir = await createRun(stateDir, "utf8-split", {
      command: cmd,
      argv: [process.execPath, "-e", script],
      worktreePath: tmp,
    });

    const res = await runCli(["_exec", "--run-dir", runDir]);
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("€\n");
    expect(res.stdout).not.toContain("\uFFFD");
    expect(await readFile(join(runDir, "stdout"), "utf8")).toBe("€\n");
  });
});

test("run executes Unix commands through bash -c", async () => {
  if (process.platform === "win32") return;
  await withTempDir(async (tmp) => {
    const { runCli } = await setupHarness(tmp);
    const res = await runCli(["run", "alpha", "--", "echo", "-e", "one\\ntwo"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("one\ntwo\n");
  });
});

test("_exec catches EFBIG write errors cleanly across repeated runs and writes failure result", async () => {
  if (process.platform === "win32") return;
  await withTempDir(async (tmp) => {
    const { stateDir } = await setupHarness(tmp);
    const laneScript = join(import.meta.dir, "../plugins/pstack/skills/lane/scripts/lane.mjs");
    for (let i = 0; i < 5; i++) {
      const runDir = await createRun(stateDir, `efbig-${i}`, {
        command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('x'.repeat(8192))"`,
        worktreePath: tmp,
      });
      const res = spawnSync(
        "bash",
        [
          "-c",
          `ulimit -f 2 && exec ${JSON.stringify(process.execPath)} ${JSON.stringify(laneScript)} _exec --run-dir ${JSON.stringify(runDir)}`,
        ],
        { cwd: tmp, encoding: "utf8" },
      );
      expect(res.status).toBe(1);
      expect(res.stderr).toContain("Execution failed:");
      expect(res.stderr).not.toContain("Unhandled 'error' event");
      expect(await readResult(runDir)).toEqual({ exitCode: 1, signal: null });
    }
  });
});
