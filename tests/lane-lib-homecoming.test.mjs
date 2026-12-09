import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultContext, shellArgvFor } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { LaneError } from "../plugins/pstack/skills/lane/scripts/lib/errors.mjs";
import {
  gitCommonDir,
  localBranchExists,
  normalizeGitPath,
  worktreeAdd,
  worktreeList,
} from "../plugins/pstack/skills/lane/scripts/lib/git.mjs";
import { comeHome, hydrateLane } from "../plugins/pstack/skills/lane/scripts/lib/homecoming.mjs";
import { readLane, worktreePath, writeLane } from "../plugins/pstack/skills/lane/scripts/lib/lanes.mjs";

/**
 * @typedef {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Config} Config
 * @typedef {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Context} Context
 * @typedef {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io} Io
 * @typedef {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Lane} Lane
 */

const REMOTE_READ_SCRIPT =
  'const fs=require("node:fs");try{process.stdout.write(fs.readFileSync(process.argv[1],"utf8"))}catch(e){if(e&&e.code==="ENOENT")process.exit(44);process.stderr.write(String(e&&e.message||e));process.exit(1)}';

const GIT_TEST_TIMEOUT = 15_000;

/** @type {string[]} */
const tempDirs = [];

async function makeTempDir(prefix = "lane-lib-homecoming-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

/**
 * @param {Io} io
 * @param {string | null} dir
 * @param {string[]} args
 */
async function git(io, dir, args) {
  const argv = dir ? ["git", "-C", dir, ...args] : ["git", ...args];
  const res = await io.exec(argv, {
    env: {
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Test Dev",
      GIT_AUTHOR_EMAIL: "dev@example.com",
      GIT_COMMITTER_NAME: "Test Dev",
      GIT_COMMITTER_EMAIL: "dev@example.com",
    },
  });
  if (res.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${res.code}): ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

/**
 * @param {Io} io
 * @param {string} dir
 * @param {string} relFile
 * @param {string} content
 * @param {string} message
 */
async function commitFile(io, dir, relFile, content, message) {
  const full = join(dir, relFile);
  await mkdir(join(full, ".."), { recursive: true });
  await writeFile(full, content, "utf8");
  await git(io, dir, ["add", relFile]);
  await git(io, dir, ["commit", "-m", message]);
  return git(io, dir, ["rev-parse", "HEAD"]);
}

/**
 * @param {ReturnType<typeof createTestDriver>} driver
 * @param {string | null} host
 * @param {"macos" | "linux" | "windows"} [os]
 * @returns {Io}
 */
function ioFromTestDriver(driver, host, os = "linux") {
  return {
    os,
    exec(argv, opts = {}) {
      return driver.exec(host, argv, opts);
    },
    put(localPath, hostPath) {
      return driver.put(host, localPath, hostPath);
    },
    async read(hostPath) {
      const res = await driver.exec(host, ["node", "-e", REMOTE_READ_SCRIPT, "--", hostPath], {});
      if (res.code === 44) return null;
      if (res.code === 0) return res.stdout;
      throw new LaneError("error", res.stderr.trim() || `exit ${res.code}`);
    },
    shellArgv(text) {
      return shellArgvFor(os, text);
    },
  };
}

/**
 * @param {Io} io
 * @param {string} bareDir
 * @param {string} branch
 * @returns {Promise<boolean>}
 */
async function originBranchExists(io, bareDir, branch) {
  const res = await io.exec(["git", "-C", bareDir, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
  return res.code === 0;
}

/**
 * @param {Partial<Config>} [overrides]
 * @returns {Config}
 */
function makeConfig(overrides = {}) {
  return /** @type {Config} */ ({
    location: null,
    main_branch: "main",
    base_branch: "main",
    worktree_dir: null,
    worktree_naming: "full",
    worktree_prefix: null,
    layout: {
      windows: [],
      fromWindowsKey: false,
      mode: "window",
      windowPlacement: "after_current",
      sessionGrouping: "none",
      windowPrefix: "",
      defaultSession: null,
      promptFileOnly: false,
    },
    agent: "default",
    agents: {},
    hooks: {
      shell: null,
      post_create: [],
      pre_merge: [],
      pre_remove: [],
    },
    files: { copy: [], symlink: [] },
    remote_files: { copy: [], symlink: [] },
    merge_strategy: null,
    merge_keep: false,
    confirm_unmerged_removal: true,
    auto_name: null,
    nerdfont: false,
    status_icons: { working: "*", waiting: "?", done: "+" },
    placement: null,
    hosts: {},
    cleanup: { min_age_secs: 60 },
    github: { author: null, reviewer: null },
    parity: { repo: null },
    ...overrides,
  });
}

/**
 * @param {{
 *   handle?: string,
 *   branch?: string,
 *   host?: string,
 *   config?: Partial<Config>,
 *   pushBranchToOrigin?: boolean,
 *   createLocalBranchAtBase?: boolean,
 * }} [opts]
 */
async function setupFixture(opts = {}) {
  const handle = opts.handle ?? "feat-x";
  const branch = opts.branch ?? "feat/x";
  const host = opts.host ?? "remote-box";

  const root = await makeTempDir("lane-hc-");
  const bareDir = join(root, "origin.git");
  const localDir = join(root, "demo-repo");
  const hostDir = join(root, "remote-clone");
  const homeDir = join(root, "home");

  await mkdir(bareDir, { recursive: true });
  await mkdir(homeDir, { recursive: true });

  const driver = createTestDriver({ id: "rex" });
  const localIo = ioFromTestDriver(driver, null);
  const hostIo = ioFromTestDriver(driver, host);

  await git(localIo, bareDir, ["init", "--bare", "-b", "main"]);
  await git(localIo, null, ["clone", bareDir, localDir]);
  await git(localIo, localDir, ["config", "user.name", "Test Dev"]);
  await git(localIo, localDir, ["config", "user.email", "dev@example.com"]);
  const baseSha = await commitFile(localIo, localDir, "README.md", "v1\n", "initial commit");
  await git(localIo, localDir, ["push", "-u", "origin", "main"]);

  await git(hostIo, null, ["clone", bareDir, hostDir]);
  await git(hostIo, hostDir, ["config", "user.name", "Test Dev"]);
  await git(hostIo, hostDir, ["config", "user.email", "dev@example.com"]);

  const realRoot = normalizeGitPath(realpathSync(root));
  const realBare = normalizeGitPath(realpathSync(bareDir));
  const realLocalRepo = normalizeGitPath(realpathSync(localDir));
  const realHostRepo = normalizeGitPath(realpathSync(hostDir));
  const realHome = normalizeGitPath(realpathSync(homeDir));

  const remoteWorktree = worktreePath(realHostRepo, handle);
  await worktreeAdd(hostIo, realHostRepo, {
    path: remoteWorktree,
    branch,
    base: "main",
    createBranch: true,
  });
  const headSha = await commitFile(hostIo, remoteWorktree, "feature.txt", "from remote\n", "remote work");

  if (opts.pushBranchToOrigin) {
    await git(hostIo, remoteWorktree, ["push", "origin", `refs/heads/${branch}:refs/heads/${branch}`]);
  }
  if (opts.createLocalBranchAtBase) {
    await git(localIo, realLocalRepo, ["branch", branch, baseSha]);
  }

  /** @type {Lane} */
  const lane = {
    handle,
    project: "demo/repo",
    host,
    mux: "rex",
    worktree: remoteWorktree,
    branch,
    base: "main",
    agent: "agent-a",
    session: "remote-sess-1",
    launch: null,
    epoch: "test-epoch-1",
    extraWindows: [],
    mode: "window",
    target: null,
    parentSession: null,
    headless: false,
    homecoming: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  await writeLane(hostIo, lane);

  /** @type {string[]} */
  const stdoutChunks = [];
  /** @type {string[]} */
  const stderrChunks = [];
  /** @type {Array<{ host: string, mux: string }>} */
  const ioForCalls = [];

  let currentConfig = makeConfig(opts.config);

  /** @type {Context} */
  const context = defaultContext({
    cwd: realLocalRepo,
    home: realHome,
    dirs: {
      config: join(realRoot, "xdg-config"),
      state: join(realRoot, "xdg-state"),
    },
    stdout: {
      write(text) {
        stdoutChunks.push(text);
      },
    },
    stderr: {
      write(text) {
        stderrChunks.push(text);
      },
    },
    local: localIo,
    config: async () => currentConfig,
    driverFor: async () => driver,
    ioFor: async (reqHost, reqMux) => {
      ioForCalls.push({ host: reqHost, mux: reqMux });
      if (reqHost === host) return hostIo;
      throw new LaneError("error", `unexpected host '${reqHost}'`);
    },
  });

  return {
    root: realRoot,
    bare: realBare,
    localRepo: realLocalRepo,
    hostRepo: realHostRepo,
    home: realHome,
    remoteWorktree,
    baseSha,
    headSha,
    driver,
    localIo,
    hostIo,
    lane,
    context,
    stdoutChunks,
    stderrChunks,
    ioForCalls,
    setConfig(next) {
      currentConfig = makeConfig(next);
    },
  };
}

/**
 * @param {() => Promise<unknown>} fn
 * @returns {Promise<LaneError>}
 */
async function expectLaneError(fn) {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(LaneError);
    return /** @type {LaneError} */ (err);
  }
  throw new Error("Expected LaneError to be thrown, but promise resolved");
}

describe("hydrateLane", () => {
  test("creates local worktree at default path, syncs files, runs post_create hooks with hook_shell, and opens no panes", async () => {
    const f = await setupFixture();
    await writeFile(join(f.localRepo, "seed.env"), "MODE=test\n", "utf8");
    await writeFile(join(f.localRepo, "shared.cfg"), "shared=1\n", "utf8");

    const markerFile = join(f.root, "hook-vars.txt");
    f.setConfig({
      files: { copy: ["seed.env"], symlink: ["shared.cfg"] },
      hooks: {
        shell: ["sh", "-c"],
        post_create: [
          `printf "%s|%s|%s|%s" "$LANE_HANDLE" "$LANE_WORKTREE_PATH" "$LANE_PROJECT_ROOT" "$LANE_CONFIG_DIR" > "${markerFile}"`,
        ],
        pre_merge: [],
        pre_remove: [],
      },
    });

    const result = await hydrateLane(f.context, f.lane, { hooks: true });
    const expectedPath = worktreePath(f.localRepo, f.lane.handle);

    expect(result).toEqual({ worktree: expectedPath, created: true });
    expect(existsSync(join(expectedPath, ".git"))).toBe(true);
    expect(await readFile(join(expectedPath, "feature.txt"), "utf8")).toBe("from remote\n");
    expect(await readFile(join(expectedPath, "seed.env"), "utf8")).toBe("MODE=test\n");
    expect(lstatSync(join(expectedPath, "shared.cfg")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(expectedPath, "shared.cfg"))).toContain("shared.cfg");

    const recordedVars = await readFile(markerFile, "utf8");
    expect(recordedVars).toBe(
      `${f.lane.handle}|${realpathSync(expectedPath)}|${realpathSync(f.localRepo)}|${realpathSync(expectedPath)}`,
    );
    expect(f.driver.calls.open).toEqual([]);
    expect(f.stdoutChunks).toEqual([]);
    expect(f.stderrChunks).toEqual([]);
  }, GIT_TEST_TIMEOUT);

  test("honors custom worktree_dir, config.location.relDir, hooks: false, and fast-forwards pre-existing local branch", async () => {
    const f = await setupFixture({ createLocalBranchAtBase: true });
    await commitFile(f.hostIo, f.remoteWorktree, "packages/app/index.txt", "app\n", "add subdir");
    await mkdir(join(f.localRepo, "packages/app"), { recursive: true });
    await writeFile(join(f.localRepo, "packages/app/local.txt"), "copied-subdir\n", "utf8");

    const hookSentinel = join(f.root, "should-not-run.txt");
    const customDir = join(f.root, "custom-wt-{project}");
    f.setConfig({
      worktree_dir: customDir,
      location: {
        file: join(f.localRepo, "packages/app/.lane.yaml"),
        dir: join(f.localRepo, "packages/app"),
        relDir: "packages/app",
      },
      files: { copy: ["local.txt"], symlink: [] },
      hooks: {
        shell: null,
        post_create: [`touch "${hookSentinel}"`],
        pre_merge: [],
        pre_remove: [],
      },
    });

    const result = await hydrateLane(f.context, f.lane, { hooks: false });
    const expectedPath = worktreePath(f.localRepo, f.lane.handle, {
      worktreeDir: customDir,
      home: f.home,
    });

    expect(result).toEqual({ worktree: expectedPath, created: false });
    expect(await readFile(join(expectedPath, "packages/app/local.txt"), "utf8")).toBe("copied-subdir\n");
    expect(existsSync(hookSentinel)).toBe(false);
    expect(f.driver.calls.open).toEqual([]);
  }, GIT_TEST_TIMEOUT);

  test("falls back to worktree root when config.location.relDir does not exist in hydrated copy", async () => {
    const f = await setupFixture();
    const cwdMarker = join(f.root, "hook-cwd.txt");
    f.setConfig({
      location: {
        file: join(f.localRepo, ".lane.yaml"),
        dir: f.localRepo,
        relDir: "missing/subdir",
      },
      hooks: {
        shell: null,
        post_create: [`printf "%s" "$LANE_CONFIG_DIR" > "${cwdMarker}"`],
        pre_merge: [],
        pre_remove: [],
      },
    });

    const result = await hydrateLane(f.context, f.lane, { hooks: true });
    expect(await readFile(cwdMarker, "utf8")).toBe(realpathSync(result.worktree));
  }, GIT_TEST_TIMEOUT);

  test("falls back to worktree root when an ancestor of config.location.relDir is a file", async () => {
    const f = await setupFixture({ handle: "enotdir-rel", branch: "feat/enotdir-rel" });
    const cwdMarker = join(f.root, "hook-cwd-enotdir.txt");
    f.setConfig({
      location: {
        file: join(f.localRepo, ".lane.yaml"),
        dir: f.localRepo,
        relDir: "feature.txt/sub",
      },
      hooks: {
        shell: null,
        post_create: [`printf "%s" "$LANE_CONFIG_DIR" > "${cwdMarker}"`],
        pre_merge: [],
        pre_remove: [],
      },
    });

    const result = await hydrateLane(f.context, f.lane, { hooks: true });
    expect(await readFile(cwdMarker, "utf8")).toBe(realpathSync(result.worktree));
  }, GIT_TEST_TIMEOUT);

  test("refuses before pushing to origin or creating local branch when target copy path already has a worktree", async () => {
    const f = await setupFixture();
    const copyPath = worktreePath(f.localRepo, f.lane.handle);
    await worktreeAdd(f.localIo, f.localRepo, {
      path: copyPath,
      branch: "other-branch",
      base: "main",
      createBranch: true,
    });

    const err = await expectLaneError(() => hydrateLane(f.context, f.lane, { hooks: true }));
    expect(err.kind).toBe("error");
    expect(err.message).toBe(
      `A local worktree already exists at ${copyPath}; move it away to bring '${f.lane.handle}' home`,
    );
    expect(f.ioForCalls).toEqual([]);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
    expect(await localBranchExists(f.localIo, f.localRepo, f.lane.branch)).toBe(false);
  }, GIT_TEST_TIMEOUT);

  test("refuses before contacting host when target copy path is a symlink to an existing worktree", async () => {
    const f = await setupFixture({ handle: "symlink-copy", branch: "feat/symlink-copy" });
    const copyPath = worktreePath(f.localRepo, f.lane.handle);
    const otherWorktree = join(f.root, "existing-wt");
    await worktreeAdd(f.localIo, f.localRepo, {
      path: otherWorktree,
      branch: "other-branch",
      base: "main",
      createBranch: true,
    });
    await mkdir(join(copyPath, ".."), { recursive: true });
    await symlink(otherWorktree, copyPath);

    const hydrateErr = await expectLaneError(() => hydrateLane(f.context, f.lane, { hooks: false }));
    expect(hydrateErr.kind).toBe("error");
    expect(hydrateErr.message).toBe(
      `A local worktree already exists at ${copyPath}; move it away to bring '${f.lane.handle}' home`,
    );
    expect(f.ioForCalls).toEqual([]);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
    expect(await localBranchExists(f.localIo, f.localRepo, f.lane.branch)).toBe(false);

    const comeHomeErr = await expectLaneError(() =>
      comeHome(f.context, f.lane, {
        kind: "merge",
        hooks: false,
        land: async () => "landed",
      }),
    );
    expect(comeHomeErr.kind).toBe("error");
    expect(comeHomeErr.message).toBe(
      `A local worktree already exists at ${copyPath}; move it away to bring '${f.lane.handle}' home`,
    );
    expect(f.ioForCalls).toEqual([]);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
    expect(await localBranchExists(f.localIo, f.localRepo, f.lane.branch)).toBe(false);
  }, GIT_TEST_TIMEOUT);

  test("rolls back copy, created local branch, and created origin branch when post_create fails", async () => {
    const f = await setupFixture();
    f.setConfig({
      hooks: {
        shell: null,
        post_create: ["echo boom >&2; exit 2"],
        pre_merge: [],
        pre_remove: [],
      },
    });

    const err = await expectLaneError(() => hydrateLane(f.context, f.lane, { hooks: true }));
    expect(err.kind).toBe("error");
    expect(err.message).toContain(
      "Failed to set up hydrated worktree (files and post_create; no pane commands):",
    );

    const copyPath = worktreePath(f.localRepo, f.lane.handle);
    expect(existsSync(copyPath)).toBe(false);
    expect(await localBranchExists(f.localIo, f.localRepo, f.lane.branch)).toBe(false);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
  }, GIT_TEST_TIMEOUT);

  test("preserves pre-existing local and origin branches when post_create fails", async () => {
    const f = await setupFixture({
      pushBranchToOrigin: true,
      createLocalBranchAtBase: true,
    });
    f.setConfig({
      hooks: {
        shell: null,
        post_create: ["exit 1"],
        pre_merge: [],
        pre_remove: [],
      },
    });

    await expectLaneError(() => hydrateLane(f.context, f.lane, { hooks: true }));

    const copyPath = worktreePath(f.localRepo, f.lane.handle);
    expect(existsSync(copyPath)).toBe(false);
    expect(await localBranchExists(f.localIo, f.localRepo, f.lane.branch)).toBe(true);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(true);
  }, GIT_TEST_TIMEOUT);
});

describe("comeHome", () => {
  test("merge records hydrating before push and worktree creation, writes merged, drops new origin branch, clears createdOnOrigin, keeps remote worktree, and leaves no receipt dir", async () => {
    const f = await setupFixture();
    /** @type {string[]} */
    const timeline = [];
    const origLocalExec = f.localIo.exec;
    const origHostExec = f.hostIo.exec;
    const origPut = f.hostIo.put;

    f.hostIo.put = async (localPath, hostPath) => {
      if (hostPath.endsWith("/lane.json")) {
        const parsed = JSON.parse(await readFile(localPath, "utf8"));
        timeline.push(`lane:${parsed.homecoming?.stage ?? "null"}`);
      }
      return origPut(localPath, hostPath);
    };
    f.hostIo.exec = async (argv, opts) => {
      if (argv[0] === "git" && argv.includes("push") && argv.includes("origin")) {
        timeline.push("git:push-origin");
      }
      return origHostExec(argv, opts);
    };
    f.localIo.exec = async (argv, opts) => {
      if (argv[0] === "git" && argv.includes("worktree") && argv.includes("add")) {
        timeline.push("git:worktree-add");
      }
      return origLocalExec(argv, opts);
    };

    /** @type {string | null} */
    let stageDuringLand = null;
    /** @type {string | null} */
    let landWorktree = null;

    const result = await comeHome(f.context, f.lane, {
      kind: "merge",
      hooks: false,
      land: async (wt) => {
        landWorktree = wt;
        const hostRecord = await readLane(f.hostIo, f.remoteWorktree);
        stageDuringLand = hostRecord?.homecoming?.stage ?? null;
        return "landed";
      },
    });

    const expectedPath = worktreePath(f.localRepo, f.lane.handle);
    expect(result).toEqual({ worktree: expectedPath, outcome: "landed" });
    expect(landWorktree).toBe(expectedPath);
    expect(stageDuringLand).toBe("hydrating");
    expect(timeline.indexOf("lane:hydrating")).toBeGreaterThanOrEqual(0);
    expect(timeline.indexOf("git:push-origin")).toBeGreaterThan(timeline.indexOf("lane:hydrating"));
    expect(timeline.indexOf("git:worktree-add")).toBeGreaterThan(timeline.indexOf("git:push-origin"));
    expect(timeline[timeline.length - 1]).toBe("lane:merged");

    const finalHostLane = await readLane(f.hostIo, f.remoteWorktree);
    expect(finalHostLane?.homecoming).toEqual({
      stage: "merged",
      head: f.headSha,
      local: expectedPath,
      createdBranch: true,
      createdOnOrigin: false,
    });
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
    expect(existsSync(f.remoteWorktree)).toBe(true);
    const commonDir = await gitCommonDir(f.localIo, f.localRepo);
    expect(existsSync(join(commonDir, "lane-homecoming"))).toBe(false);
    expect(f.stdoutChunks).toEqual([]);
    expect(f.stderrChunks).toEqual([]);
  }, GIT_TEST_TIMEOUT);

  test("merge preserves pre-existing origin branch when createdOnOrigin is false", async () => {
    const f = await setupFixture({ pushBranchToOrigin: true });

    const result = await comeHome(f.context, f.lane, {
      kind: "merge",
      hooks: false,
      land: async () => "landed",
    });

    expect(result.outcome).toBe("landed");
    const hostLane = await readLane(f.hostIo, f.remoteWorktree);
    expect(hostLane?.homecoming?.stage).toBe("merged");
    expect(hostLane?.homecoming?.createdOnOrigin).toBe(false);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(true);
  }, GIT_TEST_TIMEOUT);

  test("pull keeps host lane in hydrating until land writes local Lane, then writes pulled and drops new origin branch", async () => {
    const f = await setupFixture();
    /** @type {string | null} */
    let stageDuringLand = null;

    const result = await comeHome(f.context, f.lane, {
      kind: "pull",
      hooks: false,
      land: async (copyPath) => {
        const hostLane = await readLane(f.hostIo, f.remoteWorktree);
        stageDuringLand = hostLane?.homecoming?.stage ?? null;
        await writeLane(f.localIo, {
          ...f.lane,
          host: "local",
          worktree: copyPath,
          homecoming: null,
        });
        return "landed";
      },
    });

    expect(stageDuringLand).toBe("hydrating");
    expect(result.outcome).toBe("landed");

    const localLane = await readLane(f.localIo, result.worktree);
    expect(localLane?.host).toBe("local");
    expect(localLane?.worktree).toBe(result.worktree);

    const hostLane = await readLane(f.hostIo, f.remoteWorktree);
    expect(hostLane?.homecoming?.stage).toBe("pulled");
    expect(hostLane?.homecoming?.createdOnOrigin).toBe(false);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
  }, GIT_TEST_TIMEOUT);

  test("conflict preserves copy and origin branch, resumes without re-hydrating or re-running post_create, and drops origin branch once landed", async () => {
    const f = await setupFixture();
    const hookCounterFile = join(f.root, "hook-count.txt");
    f.setConfig({
      hooks: {
        shell: null,
        post_create: [`printf x >> "${hookCounterFile}"`],
        pre_merge: [],
        pre_remove: [],
      },
    });

    const first = await comeHome(f.context, f.lane, {
      kind: "merge",
      hooks: true,
      land: async () => "conflicted",
    });

    expect(first.outcome).toBe("conflicted");
    expect(existsSync(join(first.worktree, ".git"))).toBe(true);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(true);
    expect(await readFile(hookCounterFile, "utf8")).toBe("x");

    const conflictedLane = await readLane(f.hostIo, f.remoteWorktree);
    expect(conflictedLane?.homecoming?.stage).toBe("conflicted");

    const userResolutionPath = join(first.worktree, "resolved-by-user.txt");
    await writeFile(userResolutionPath, "user edits\n", "utf8");

    const second = await comeHome(f.context, /** @type {Lane} */ (conflictedLane), {
      kind: "merge",
      hooks: true,
      land: async (wt) => {
        expect(wt).toBe(first.worktree);
        expect(await readFile(userResolutionPath, "utf8")).toBe("user edits\n");
        return "landed";
      },
    });

    expect(second).toEqual({ worktree: first.worktree, outcome: "landed" });
    expect(await readFile(hookCounterFile, "utf8")).toBe("x");
    const mergedLane = await readLane(f.hostIo, f.remoteWorktree);
    expect(mergedLane?.homecoming?.stage).toBe("merged");
    expect(mergedLane?.homecoming?.createdOnOrigin).toBe(false);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
  }, GIT_TEST_TIMEOUT);

  test("non-conflict throw during resumed conflicted merge preserves user edits and conflicted stage", async () => {
    const f = await setupFixture();
    const first = await comeHome(f.context, f.lane, {
      kind: "merge",
      hooks: false,
      land: async () => "conflicted",
    });

    const userEdit = join(first.worktree, "wip.txt");
    await writeFile(userEdit, "keep me\n", "utf8");
    const conflictedLane = /** @type {Lane} */ (await readLane(f.hostIo, f.remoteWorktree));

    const err = await expectLaneError(() =>
      comeHome(f.context, conflictedLane, {
        kind: "merge",
        hooks: false,
        land: async () => {
          throw new LaneError("error", "pre_merge hook failed");
        },
      }),
    );
    expect(err.message).toBe("pre_merge hook failed");
    expect(await readFile(userEdit, "utf8")).toBe("keep me\n");
    expect(await localBranchExists(f.localIo, f.localRepo, f.lane.branch)).toBe(true);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(true);
    const stillConflicted = await readLane(f.hostIo, f.remoteWorktree);
    expect(stillConflicted?.homecoming?.stage).toBe("conflicted");
  }, GIT_TEST_TIMEOUT);

  test("rerun on merged+merge and pulled+pull drops origin and clears createdOnOrigin when true, and skips ioFor when false", async () => {
    const f = await setupFixture({ pushBranchToOrigin: true });
    const copyPath = worktreePath(f.localRepo, f.lane.handle);

    const mergedLane = {
      ...f.lane,
      homecoming: {
        stage: /** @type {const} */ ("merged"),
        head: f.headSha,
        local: copyPath,
        createdBranch: true,
        createdOnOrigin: true,
      },
    };
    let landCalled = 0;
    const mergeRes = await comeHome(f.context, mergedLane, {
      kind: "merge",
      hooks: true,
      land: async () => {
        landCalled++;
        return "landed";
      },
    });
    expect(mergeRes).toEqual({ worktree: copyPath, outcome: "landed" });
    expect(landCalled).toBe(0);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
    expect((await readLane(f.hostIo, f.remoteWorktree))?.homecoming?.createdOnOrigin).toBe(false);

    await git(f.hostIo, f.remoteWorktree, ["push", "origin", `refs/heads/${f.lane.branch}:refs/heads/${f.lane.branch}`]);
    const pulledLane = {
      ...f.lane,
      homecoming: {
        stage: /** @type {const} */ ("pulled"),
        head: f.headSha,
        local: copyPath,
        createdBranch: true,
        createdOnOrigin: true,
      },
    };
    const pullRes = await comeHome(f.context, pulledLane, {
      kind: "pull",
      hooks: true,
      land: async () => {
        landCalled++;
        return "landed";
      },
    });
    expect(pullRes).toEqual({ worktree: copyPath, outcome: "landed" });
    expect(landCalled).toBe(0);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
    expect((await readLane(f.hostIo, f.remoteWorktree))?.homecoming?.createdOnOrigin).toBe(false);

    await git(f.hostIo, f.remoteWorktree, ["push", "origin", `refs/heads/${f.lane.branch}:refs/heads/${f.lane.branch}`]);
    f.ioForCalls.length = 0;
    const pulledKeepOrigin = {
      ...f.lane,
      homecoming: {
        stage: /** @type {const} */ ("pulled"),
        head: f.headSha,
        local: copyPath,
        createdBranch: false,
        createdOnOrigin: false,
      },
    };
    const pullKeepRes = await comeHome(f.context, pulledKeepOrigin, {
      kind: "pull",
      hooks: false,
      land: async () => {
        landCalled++;
        return "landed";
      },
    });
    expect(pullKeepRes).toEqual({ worktree: copyPath, outcome: "landed" });
    expect(landCalled).toBe(0);
    expect(f.ioForCalls).toEqual([]);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(true);
  }, GIT_TEST_TIMEOUT);

  test("refuses cross-kind reruns with exact Workrex messages without contacting host", async () => {
    const f = await setupFixture();
    const copyPath = worktreePath(f.localRepo, f.lane.handle);
    let landCalled = 0;

    const mergedLane = {
      ...f.lane,
      homecoming: {
        stage: /** @type {const} */ ("merged"),
        head: f.headSha,
        local: copyPath,
        createdBranch: true,
        createdOnOrigin: false,
      },
    };
    const errMergedPull = await expectLaneError(() =>
      comeHome(f.context, mergedLane, {
        kind: "pull",
        hooks: false,
        land: async () => {
          landCalled++;
          return "landed";
        },
      }),
    );
    expect(errMergedPull.message).toBe(
      `'${f.lane.handle}' is already merged; \`lane merge ${f.lane.handle}\` finishes removing its remote workspace`,
    );

    const pulledLane = {
      ...f.lane,
      homecoming: {
        stage: /** @type {const} */ ("pulled"),
        head: f.headSha,
        local: copyPath,
        createdBranch: true,
        createdOnOrigin: false,
      },
    };
    const errPulledMerge = await expectLaneError(() =>
      comeHome(f.context, pulledLane, {
        kind: "merge",
        hooks: false,
        land: async () => {
          landCalled++;
          return "landed";
        },
      }),
    );
    expect(errPulledMerge.message).toBe(
      `'${f.lane.handle}' was pulled to ${copyPath}; merge that worktree instead`,
    );

    await worktreeAdd(f.localIo, f.localRepo, {
      path: copyPath,
      branch: "temp-conflict",
      base: "main",
      createBranch: true,
    });
    const conflictedLane = {
      ...f.lane,
      homecoming: {
        stage: /** @type {const} */ ("conflicted"),
        head: f.headSha,
        local: copyPath,
        createdBranch: true,
        createdOnOrigin: false,
      },
    };
    const errConflictedPull = await expectLaneError(() =>
      comeHome(f.context, conflictedLane, {
        kind: "pull",
        hooks: false,
        land: async () => {
          landCalled++;
          return "landed";
        },
      }),
    );
    expect(errConflictedPull.message).toBe(
      `'${f.lane.handle}' has a merge in progress in ${copyPath}; finish it with \`lane merge ${f.lane.handle}\``,
    );

    expect(landCalled).toBe(0);
    expect(f.ioForCalls).toEqual([]);
  }, GIT_TEST_TIMEOUT);

  test("conflicted copy manually deleted without git worktree prune restarts cleanly for merge", async () => {
    const f = await setupFixture({ handle: "del-merge", branch: "feat/del-merge" });
    const first = await comeHome(f.context, f.lane, {
      kind: "merge",
      hooks: false,
      land: async () => "conflicted",
    });
    const conflictedLane = /** @type {Lane} */ (await readLane(f.hostIo, f.remoteWorktree));

    await rm(first.worktree, { recursive: true, force: true });
    const prunableBefore = (await worktreeList(f.localIo, f.localRepo)).some((wt) => wt.prunable);
    expect(prunableBefore).toBe(true);

    const second = await comeHome(f.context, conflictedLane, {
      kind: "merge",
      hooks: false,
      land: async (wt) => {
        expect(existsSync(join(wt, "feature.txt"))).toBe(true);
        return "landed";
      },
    });
    expect(second).toEqual({ worktree: first.worktree, outcome: "landed" });
    const finalLane = await readLane(f.hostIo, f.remoteWorktree);
    expect(finalLane?.homecoming?.stage).toBe("merged");
    expect(finalLane?.homecoming?.createdOnOrigin).toBe(false);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
  }, GIT_TEST_TIMEOUT);

  test("conflicted copy manually deleted without git worktree prune restarts cleanly for pull", async () => {
    const f = await setupFixture({ handle: "del-pull", branch: "feat/del-pull" });
    const first = await comeHome(f.context, f.lane, {
      kind: "merge",
      hooks: false,
      land: async () => "conflicted",
    });
    const conflictedLane = /** @type {Lane} */ (await readLane(f.hostIo, f.remoteWorktree));

    await rm(first.worktree, { recursive: true, force: true });
    const prunableBefore = (await worktreeList(f.localIo, f.localRepo)).some((wt) => wt.prunable);
    expect(prunableBefore).toBe(true);

    const second = await comeHome(f.context, conflictedLane, {
      kind: "pull",
      hooks: false,
      land: async (wt) => {
        expect(existsSync(join(wt, "feature.txt"))).toBe(true);
        return "landed";
      },
    });
    expect(second).toEqual({ worktree: first.worktree, outcome: "landed" });
    const finalLane = await readLane(f.hostIo, f.remoteWorktree);
    expect(finalLane?.homecoming?.stage).toBe("pulled");
    expect(finalLane?.homecoming?.createdOnOrigin).toBe(false);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
  }, GIT_TEST_TIMEOUT);

  test("hydrating crash recovery discards partial copy and created branch when createdBranch is true", async () => {
    const f = await setupFixture({ handle: "crash-new", branch: "feat/crash-new" });
    const copy = worktreePath(f.localRepo, f.lane.handle);
    await git(f.localIo, f.localRepo, ["branch", f.lane.branch, f.baseSha]);
    await worktreeAdd(f.localIo, f.localRepo, {
      path: copy,
      branch: f.lane.branch,
      createBranch: false,
    });
    const crashedLane = {
      ...f.lane,
      homecoming: {
        stage: /** @type {const} */ ("hydrating"),
        head: f.baseSha,
        local: copy,
        createdBranch: true,
        createdOnOrigin: false,
      },
    };
    await writeLane(f.hostIo, crashedLane);

    const res = await comeHome(f.context, crashedLane, {
      kind: "merge",
      hooks: false,
      land: async (wt) => {
        expect(await readFile(join(wt, "feature.txt"), "utf8")).toBe("from remote\n");
        return "landed";
      },
    });
    expect(res).toEqual({ worktree: copy, outcome: "landed" });
    const finalLane = await readLane(f.hostIo, f.remoteWorktree);
    expect(finalLane?.homecoming?.stage).toBe("merged");
    expect(finalLane?.homecoming?.createdBranch).toBe(true);
  }, GIT_TEST_TIMEOUT);

  test("hydrating crash recovery discards partial copy and preserves pre-existing local branch when createdBranch is false", async () => {
    const f = await setupFixture({
      handle: "crash-existing",
      branch: "feat/crash-existing",
      createLocalBranchAtBase: true,
    });
    const copy = worktreePath(f.localRepo, f.lane.handle);
    await worktreeAdd(f.localIo, f.localRepo, {
      path: copy,
      branch: f.lane.branch,
      createBranch: false,
    });
    const crashedLane = {
      ...f.lane,
      homecoming: {
        stage: /** @type {const} */ ("hydrating"),
        head: f.baseSha,
        local: copy,
        createdBranch: false,
        createdOnOrigin: false,
      },
    };
    await writeLane(f.hostIo, crashedLane);

    const res = await comeHome(f.context, crashedLane, {
      kind: "pull",
      hooks: false,
      land: async (wt) => {
        expect(await readFile(join(wt, "feature.txt"), "utf8")).toBe("from remote\n");
        return "landed";
      },
    });
    expect(res).toEqual({ worktree: copy, outcome: "landed" });
    const finalLane = await readLane(f.hostIo, f.remoteWorktree);
    expect(finalLane?.homecoming?.stage).toBe("pulled");
    expect(finalLane?.homecoming?.createdBranch).toBe(false);
  }, GIT_TEST_TIMEOUT);

  test("hydrating crash recovery drops orphaned origin branch when createdOnOrigin is true", async () => {
    const f = await setupFixture({
      handle: "crash-origin",
      branch: "feat/crash-origin",
      pushBranchToOrigin: true,
    });
    const copy = worktreePath(f.localRepo, f.lane.handle);
    const crashedLane = {
      ...f.lane,
      homecoming: {
        stage: /** @type {const} */ ("hydrating"),
        head: f.headSha,
        local: copy,
        createdBranch: false,
        createdOnOrigin: true,
      },
    };
    await writeLane(f.hostIo, crashedLane);

    const res = await comeHome(f.context, crashedLane, {
      kind: "merge",
      hooks: false,
      land: async () => "landed",
    });
    expect(res).toEqual({ worktree: copy, outcome: "landed" });
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
    const finalLane = await readLane(f.hostIo, f.remoteWorktree);
    expect(finalLane?.homecoming?.stage).toBe("merged");
    expect(finalLane?.homecoming?.createdOnOrigin).toBe(false);
  }, GIT_TEST_TIMEOUT);

  test("hydrating crash recovery falls back to rm -rf when stale copy is an unregistered linked worktree of the same repository", async () => {
    const f = await setupFixture({ handle: "crash-unreg", branch: "feat/crash-unreg" });
    const copyPath = worktreePath(f.localRepo, f.lane.handle);
    const commonDir = await gitCommonDir(f.localIo, f.localRepo);
    await mkdir(copyPath, { recursive: true });
    await writeFile(
      join(copyPath, ".git"),
      `gitdir: ${join(commonDir, "worktrees", "stale-copy")}\n`,
      "utf8",
    );
    await writeFile(join(copyPath, "stale.txt"), "stale\n", "utf8");

    const crashedLane = {
      ...f.lane,
      homecoming: {
        stage: /** @type {const} */ ("hydrating"),
        head: f.baseSha,
        local: copyPath,
        createdBranch: false,
        createdOnOrigin: false,
      },
    };
    await writeLane(f.hostIo, crashedLane);

    const res = await comeHome(f.context, crashedLane, {
      kind: "merge",
      hooks: false,
      land: async (wt) => {
        expect(existsSync(join(wt, "stale.txt"))).toBe(false);
        expect(await readFile(join(wt, "feature.txt"), "utf8")).toBe("from remote\n");
        return "landed";
      },
    });
    expect(res).toEqual({ worktree: copyPath, outcome: "landed" });
  }, GIT_TEST_TIMEOUT);

  test("failure creating local worktree when target path is a regular file wraps error, preserves the file, and rolls back branches", async () => {
    const f = await setupFixture({ handle: "file-blocker", branch: "feat/file-blocker" });
    const copyPath = worktreePath(f.localRepo, f.lane.handle);
    await mkdir(join(copyPath, ".."), { recursive: true });
    await writeFile(copyPath, "important file\n", "utf8");

    const err = await expectLaneError(() =>
      comeHome(f.context, f.lane, {
        kind: "merge",
        hooks: false,
        land: async () => "landed",
      }),
    );
    expect(err.kind).toBe("error");
    expect(err.message).toContain("Failed to create the local worktree:");
    expect(await readFile(copyPath, "utf8")).toBe("important file\n");
    expect(await localBranchExists(f.localIo, f.localRepo, f.lane.branch)).toBe(false);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
    expect((await readLane(f.hostIo, f.remoteWorktree))?.homecoming).toBeNull();
  }, GIT_TEST_TIMEOUT);

  test("failure during provisioning in comeHome cleans up copy, created branches, and clears host homecoming to null", async () => {
    const f = await setupFixture();
    f.setConfig({
      hooks: {
        shell: null,
        post_create: ["echo hook-err >&2; exit 3"],
        pre_merge: [],
        pre_remove: [],
      },
    });

    const err = await expectLaneError(() =>
      comeHome(f.context, f.lane, {
        kind: "merge",
        hooks: true,
        land: async () => "landed",
      }),
    );
    expect(err.kind).toBe("error");
    expect(err.message).toContain(
      "Failed to set up hydrated worktree (files and post_create; no pane commands):",
    );

    const copyPath = worktreePath(f.localRepo, f.lane.handle);
    expect(existsSync(copyPath)).toBe(false);
    expect(await localBranchExists(f.localIo, f.localRepo, f.lane.branch)).toBe(false);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
    expect((await readLane(f.hostIo, f.remoteWorktree))?.homecoming).toBeNull();
  }, GIT_TEST_TIMEOUT);

  test("failure writing hydrating stage before bringHome aborts without mutating local or origin branches", async () => {
    const f = await setupFixture();
    f.hostIo.put = async () => {
      throw new LaneError("error", "host disk full");
    };

    const err = await expectLaneError(() =>
      comeHome(f.context, f.lane, {
        kind: "merge",
        hooks: false,
        land: async () => "landed",
      }),
    );
    expect(err.message).toBe("host disk full");
    expect(existsSync(worktreePath(f.localRepo, f.lane.handle))).toBe(false);
    expect(await localBranchExists(f.localIo, f.localRepo, f.lane.branch)).toBe(false);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
  }, GIT_TEST_TIMEOUT);

  test("non-conflict throw from land on a fresh run rolls back copy, created branches, and host homecoming", async () => {
    const f = await setupFixture({ handle: "fail-throw", branch: "feat/fail-throw" });
    const err = await expectLaneError(() =>
      comeHome(f.context, f.lane, {
        kind: "merge",
        hooks: false,
        land: async () => {
          throw new LaneError("error", "merge strategy failed");
        },
      }),
    );
    expect(err.message).toBe("merge strategy failed");
    expect(existsSync(worktreePath(f.localRepo, f.lane.handle))).toBe(false);
    expect(await localBranchExists(f.localIo, f.localRepo, f.lane.branch)).toBe(false);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
    expect((await readLane(f.hostIo, f.remoteWorktree))?.homecoming).toBeNull();
  }, GIT_TEST_TIMEOUT);

  test("invalid outcome from land on a fresh run rolls back copy, created branches, and host homecoming", async () => {
    const f = await setupFixture({ handle: "fail-outcome", branch: "feat/fail-outcome" });
    const err = await expectLaneError(() =>
      comeHome(f.context, f.lane, {
        kind: "pull",
        hooks: false,
        land: /** @type {any} */ (async () => "bogus"),
      }),
    );
    expect(err.message).toContain("Invalid landing outcome");
    expect(existsSync(worktreePath(f.localRepo, f.lane.handle))).toBe(false);
    expect(await localBranchExists(f.localIo, f.localRepo, f.lane.branch)).toBe(false);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
    expect((await readLane(f.hostIo, f.remoteWorktree))?.homecoming).toBeNull();
  }, GIT_TEST_TIMEOUT);

  test("refuses dirty host worktree via bringHome, restores homecoming to null, and preserves pre-existing branches", async () => {
    const f = await setupFixture({
      handle: "dirty-host",
      branch: "feat/dirty-host",
      pushBranchToOrigin: true,
      createLocalBranchAtBase: true,
    });
    await writeFile(join(f.remoteWorktree, "uncommitted.txt"), "dirty\n", "utf8");

    const err = await expectLaneError(() =>
      comeHome(f.context, f.lane, {
        kind: "merge",
        hooks: false,
        land: async () => "landed",
      }),
    );
    expect(err.kind).toBe("error");
    expect(err.message).toContain("uncommitted.txt");
    expect(existsSync(worktreePath(f.localRepo, f.lane.handle))).toBe(false);
    expect(await localBranchExists(f.localIo, f.localRepo, f.lane.branch)).toBe(true);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(true);
    expect((await readLane(f.hostIo, f.remoteWorktree))?.homecoming).toBeNull();
  }, GIT_TEST_TIMEOUT);

  test("follow-up commit pushed to origin during land is preserved by lease-guarded deletion", async () => {
    const f = await setupFixture({ handle: "lease-land", branch: "feat/lease-land" });
    /** @type {string | null} */
    let followUpSha = null;

    const result = await comeHome(f.context, f.lane, {
      kind: "merge",
      hooks: false,
      land: async () => {
        followUpSha = await commitFile(
          f.hostIo,
          f.remoteWorktree,
          "followup.txt",
          "new commit\n",
          "follow-up during land",
        );
        await git(f.hostIo, f.remoteWorktree, [
          "push",
          "origin",
          `refs/heads/${f.lane.branch}:refs/heads/${f.lane.branch}`,
        ]);
        return "landed";
      },
    });

    expect(result.outcome).toBe("landed");
    expect(followUpSha).not.toBeNull();
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(true);
    const originTip = await git(f.localIo, f.bare, ["rev-parse", `refs/heads/${f.lane.branch}`]);
    expect(originTip).toBe(/** @type {string} */ (followUpSha));
    const finalHost = await readLane(f.hostIo, f.remoteWorktree);
    expect(finalHost?.homecoming?.stage).toBe("merged");
    expect(finalHost?.homecoming?.createdOnOrigin).toBe(false);
  }, GIT_TEST_TIMEOUT);

  test("pulled lane re-pushed later keeps its origin branch intact on retry", async () => {
    const f = await setupFixture({ handle: "repush-pull", branch: "feat/repush-pull" });

    const pulled = await comeHome(f.context, f.lane, {
      kind: "pull",
      hooks: false,
      land: async (copyPath) => {
        await writeLane(f.localIo, {
          ...f.lane,
          host: "local",
          worktree: copyPath,
          homecoming: null,
        });
        return "landed";
      },
    });
    expect(pulled.outcome).toBe("landed");
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);

    const refreshedHost = /** @type {Lane} */ (await readLane(f.hostIo, f.remoteWorktree));
    expect(refreshedHost.homecoming?.stage).toBe("pulled");
    expect(refreshedHost.homecoming?.createdOnOrigin).toBe(false);

    await git(f.localIo, pulled.worktree, [
      "push",
      "origin",
      `refs/heads/${f.lane.branch}:refs/heads/${f.lane.branch}`,
    ]);
    f.ioForCalls.length = 0;
    const retrySame = await comeHome(f.context, refreshedHost, {
      kind: "pull",
      hooks: false,
      land: async () => "landed",
    });
    expect(retrySame).toEqual({ worktree: pulled.worktree, outcome: "landed" });
    expect(f.ioForCalls).toEqual([]);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(true);

    const newCommit = await commitFile(
      f.localIo,
      pulled.worktree,
      "after-pull.txt",
      "local work\n",
      "commit after pull",
    );
    await git(f.localIo, pulled.worktree, [
      "push",
      "origin",
      `refs/heads/${f.lane.branch}:refs/heads/${f.lane.branch}`,
    ]);
    const staleHostRecord = {
      ...refreshedHost,
      homecoming: {
        .../** @type {NonNullable<Lane["homecoming"]>} */ (refreshedHost.homecoming),
        createdOnOrigin: true,
      },
    };
    const retryMoved = await comeHome(f.context, staleHostRecord, {
      kind: "pull",
      hooks: false,
      land: async () => "landed",
    });
    expect(retryMoved).toEqual({ worktree: pulled.worktree, outcome: "landed" });
    expect(await git(f.localIo, f.bare, ["rev-parse", `refs/heads/${f.lane.branch}`])).toBe(
      newCommit,
    );
  }, GIT_TEST_TIMEOUT);

  test("origin failure during fresh land throw rollback preserves createdOnOrigin: true until recovery retry cleans it up", async () => {
    const f = await setupFixture({ handle: "origin-fail-rb", branch: "feat/origin-fail-rb" });
    const origLocalExec = f.localIo.exec;
    let blockOriginDelete = true;

    f.localIo.exec = async (argv, opts) => {
      if (
        blockOriginDelete &&
        argv[0] === "git" &&
        argv.includes("push") &&
        argv.some((arg) => arg.startsWith("--force-with-lease="))
      ) {
        return { code: 1, stdout: "", stderr: "fatal: origin temporarily unreachable" };
      }
      return origLocalExec(argv, opts);
    };

    const err = await expectLaneError(() =>
      comeHome(f.context, f.lane, {
        kind: "merge",
        hooks: false,
        land: async () => {
          throw new LaneError("error", "land crashed");
        },
      }),
    );
    expect(err.message).toBe("land crashed");

    const copyPath = worktreePath(f.localRepo, f.lane.handle);
    expect(existsSync(copyPath)).toBe(false);
    expect(await localBranchExists(f.localIo, f.localRepo, f.lane.branch)).toBe(false);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(true);

    const retainedHost = /** @type {Lane} */ (await readLane(f.hostIo, f.remoteWorktree));
    expect(retainedHost.homecoming).toEqual({
      stage: "hydrating",
      head: f.headSha,
      local: copyPath,
      createdBranch: false,
      createdOnOrigin: true,
    });

    blockOriginDelete = false;
    const retryRes = await comeHome(f.context, retainedHost, {
      kind: "merge",
      hooks: false,
      land: async () => "landed",
    });
    expect(retryRes).toEqual({ worktree: copyPath, outcome: "landed" });
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
    const finalHost = await readLane(f.hostIo, f.remoteWorktree);
    expect(finalHost?.homecoming?.stage).toBe("merged");
    expect(finalHost?.homecoming?.createdOnOrigin).toBe(false);
  }, GIT_TEST_TIMEOUT);

  test("hydrating record is already persisted on host before bringHome pushes so a crash before worktreeAdd recovers cleanly", async () => {
    const f = await setupFixture({ handle: "crash-after-bring", branch: "feat/crash-after-bring" });
    const copyPath = worktreePath(f.localRepo, f.lane.handle);
    const origHostExec = f.hostIo.exec;
    const origLocalExec = f.localIo.exec;

    /** @type {Lane["homecoming"] | undefined} */
    let hostStateBeforePush;
    /** @type {Lane["homecoming"] | undefined} */
    let hostStateBeforeWorktreeAdd;

    f.hostIo.exec = async (argv, opts) => {
      if (argv[0] === "git" && argv.includes("push") && argv.includes("origin")) {
        hostStateBeforePush = (await readLane(f.hostIo, f.remoteWorktree))?.homecoming;
      }
      return origHostExec(argv, opts);
    };

    let crashNextWorktreeAdd = true;
    f.localIo.exec = async (argv, opts) => {
      if (crashNextWorktreeAdd && argv[0] === "git" && argv.includes("worktree") && argv.includes("add")) {
        crashNextWorktreeAdd = false;
        hostStateBeforeWorktreeAdd = (await readLane(f.hostIo, f.remoteWorktree))?.homecoming;
        return { code: 1, stdout: "", stderr: "simulated crash before worktreeAdd" };
      }
      return origLocalExec(argv, opts);
    };

    const origPut = f.hostIo.put;
    let blockRollbackHostWrite = false;
    f.hostIo.put = async (localPath, hostPath) => {
      if (blockRollbackHostWrite && hostPath.endsWith("/lane.json")) {
        throw new LaneError("error", "process crashed");
      }
      const res = await origPut(localPath, hostPath);
      if (hostPath.endsWith("/lane.json")) {
        blockRollbackHostWrite = true;
      }
      return res;
    };

    await expectLaneError(() =>
      comeHome(f.context, f.lane, {
        kind: "merge",
        hooks: false,
        land: async () => "landed",
      }),
    );

    expect(hostStateBeforePush).toEqual({
      stage: "hydrating",
      head: f.headSha,
      local: copyPath,
      createdBranch: true,
      createdOnOrigin: true,
    });
    expect(hostStateBeforeWorktreeAdd).toEqual({
      stage: "hydrating",
      head: f.headSha,
      local: copyPath,
      createdBranch: true,
      createdOnOrigin: true,
    });

    await git(f.hostIo, f.remoteWorktree, [
      "push",
      "origin",
      `refs/heads/${f.lane.branch}:refs/heads/${f.lane.branch}`,
    ]);
    f.hostIo.put = origPut;
    f.hostIo.exec = origHostExec;
    f.localIo.exec = origLocalExec;

    const crashedHost = /** @type {Lane} */ (await readLane(f.hostIo, f.remoteWorktree));
    expect(crashedHost.homecoming).toEqual({
      stage: "hydrating",
      head: f.headSha,
      local: copyPath,
      createdBranch: true,
      createdOnOrigin: true,
    });

    const recovered = await comeHome(f.context, crashedHost, {
      kind: "merge",
      hooks: false,
      land: async () => "landed",
    });
    expect(recovered).toEqual({ worktree: copyPath, outcome: "landed" });
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
    expect((await readLane(f.hostIo, f.remoteWorktree))?.homecoming?.stage).toBe("merged");
  }, GIT_TEST_TIMEOUT);

  test("lost host connection on terminal merge write recovers via local receipt without double landing and refuses cross-kind pull", async () => {
    const f = await setupFixture({ handle: "receipt-merge", branch: "feat/receipt-merge" });
    const copyPath = worktreePath(f.localRepo, f.lane.handle);
    const commonDir = await gitCommonDir(f.localIo, f.localRepo);
    const receiptsDir = join(commonDir, "lane-homecoming");

    const origPut = f.hostIo.put;
    let disconnectOnMerged = true;
    f.hostIo.put = async (localPath, hostPath) => {
      if (disconnectOnMerged && hostPath.endsWith("/lane.json")) {
        const parsed = JSON.parse(await readFile(localPath, "utf8"));
        if (parsed.homecoming?.stage === "merged") {
          throw new LaneError("error", "host ssh disconnected");
        }
      }
      return origPut(localPath, hostPath);
    };

    let landCalls = 0;
    const err = await expectLaneError(() =>
      comeHome(f.context, f.lane, {
        kind: "merge",
        hooks: false,
        land: async () => {
          landCalls++;
          return "landed";
        },
      }),
    );
    expect(err.message).toBe("host ssh disconnected");
    expect(landCalls).toBe(1);
    expect((await readLane(f.hostIo, f.remoteWorktree))?.homecoming?.stage).toBe("hydrating");
    expect(existsSync(receiptsDir)).toBe(true);
    expect((await readdir(receiptsDir)).length).toBe(1);

    disconnectOnMerged = false;
    const hostStillHydrating = /** @type {Lane} */ (await readLane(f.hostIo, f.remoteWorktree));

    const crossErr = await expectLaneError(() =>
      comeHome(f.context, hostStillHydrating, {
        kind: "pull",
        hooks: false,
        land: async () => {
          landCalls++;
          return "landed";
        },
      }),
    );
    expect(crossErr.message).toBe(
      `'${f.lane.handle}' is already merged; \`lane merge ${f.lane.handle}\` finishes removing its remote workspace`,
    );
    expect(landCalls).toBe(1);

    const retryRes = await comeHome(f.context, hostStillHydrating, {
      kind: "merge",
      hooks: false,
      land: async () => {
        landCalls++;
        return "landed";
      },
    });
    expect(retryRes).toEqual({ worktree: copyPath, outcome: "landed" });
    expect(landCalls).toBe(1);
    expect(existsSync(receiptsDir)).toBe(false);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
    const finalHost = await readLane(f.hostIo, f.remoteWorktree);
    expect(finalHost?.homecoming?.stage).toBe("merged");
    expect(finalHost?.homecoming?.createdOnOrigin).toBe(false);
  }, GIT_TEST_TIMEOUT);

  test("lost host connection on terminal pull write recovers via receipt, preserves user edits, and refuses cross-kind merge", async () => {
    const f = await setupFixture({ handle: "receipt-pull", branch: "feat/receipt-pull" });
    const copyPath = worktreePath(f.localRepo, f.lane.handle);
    const commonDir = await gitCommonDir(f.localIo, f.localRepo);
    const receiptsDir = join(commonDir, "lane-homecoming");

    const origPut = f.hostIo.put;
    let disconnectOnPulled = true;
    f.hostIo.put = async (localPath, hostPath) => {
      if (disconnectOnPulled && hostPath.endsWith("/lane.json")) {
        const parsed = JSON.parse(await readFile(localPath, "utf8"));
        if (parsed.homecoming?.stage === "pulled") {
          throw new LaneError("error", "host ssh disconnected");
        }
      }
      return origPut(localPath, hostPath);
    };

    let landCalls = 0;
    const err = await expectLaneError(() =>
      comeHome(f.context, f.lane, {
        kind: "pull",
        hooks: false,
        land: async (wt) => {
          landCalls++;
          await writeLane(f.localIo, {
            ...f.lane,
            host: "local",
            worktree: wt,
            homecoming: null,
          });
          return "landed";
        },
      }),
    );
    expect(err.message).toBe("host ssh disconnected");
    expect(landCalls).toBe(1);

    const userEditPath = join(copyPath, "user-edit.txt");
    await writeFile(userEditPath, "important local work\n", "utf8");

    disconnectOnPulled = false;
    const hostStillHydrating = /** @type {Lane} */ (await readLane(f.hostIo, f.remoteWorktree));

    const crossErr = await expectLaneError(() =>
      comeHome(f.context, hostStillHydrating, {
        kind: "merge",
        hooks: false,
        land: async () => {
          landCalls++;
          return "landed";
        },
      }),
    );
    expect(crossErr.message).toBe(
      `'${f.lane.handle}' was pulled to ${copyPath}; merge that worktree instead`,
    );
    expect(await readFile(userEditPath, "utf8")).toBe("important local work\n");

    const retryRes = await comeHome(f.context, hostStillHydrating, {
      kind: "pull",
      hooks: false,
      land: async () => {
        landCalls++;
        return "landed";
      },
    });
    expect(retryRes).toEqual({ worktree: copyPath, outcome: "landed" });
    expect(landCalls).toBe(1);
    expect(await readFile(userEditPath, "utf8")).toBe("important local work\n");
    expect(existsSync(receiptsDir)).toBe(false);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
    const finalHost = await readLane(f.hostIo, f.remoteWorktree);
    expect(finalHost?.homecoming?.stage).toBe("pulled");
    expect(finalHost?.homecoming?.createdOnOrigin).toBe(false);
  }, GIT_TEST_TIMEOUT);

  test("pull recovery without a receipt detects pulled local Lane, refuses cross-kind merge, and preserves user edits", async () => {
    const f = await setupFixture({
      handle: "pull-no-receipt",
      branch: "feat/pull-no-receipt",
      pushBranchToOrigin: true,
    });
    const copyPath = worktreePath(f.localRepo, f.lane.handle);

    await git(f.localIo, f.localRepo, ["fetch", "origin", `refs/heads/${f.lane.branch}:refs/heads/${f.lane.branch}`]);
    await worktreeAdd(f.localIo, f.localRepo, {
      path: copyPath,
      branch: f.lane.branch,
      createBranch: false,
    });
    await writeLane(f.localIo, {
      ...f.lane,
      host: "local",
      worktree: copyPath,
      homecoming: null,
    });
    const userEditPath = join(copyPath, "local-changes.txt");
    await writeFile(userEditPath, "do not discard\n", "utf8");

    const hostHydrating = {
      ...f.lane,
      homecoming: {
        stage: /** @type {const} */ ("hydrating"),
        head: f.headSha,
        local: copyPath,
        createdBranch: true,
        createdOnOrigin: true,
      },
    };
    await writeLane(f.hostIo, hostHydrating);

    let landCalls = 0;
    const crossErr = await expectLaneError(() =>
      comeHome(f.context, hostHydrating, {
        kind: "merge",
        hooks: false,
        land: async () => {
          landCalls++;
          return "landed";
        },
      }),
    );
    expect(crossErr.message).toBe(
      `'${f.lane.handle}' was pulled to ${copyPath}; merge that worktree instead`,
    );
    expect(landCalls).toBe(0);
    expect(await readFile(userEditPath, "utf8")).toBe("do not discard\n");

    const retryRes = await comeHome(f.context, hostHydrating, {
      kind: "pull",
      hooks: false,
      land: async () => {
        landCalls++;
        return "landed";
      },
    });
    expect(retryRes).toEqual({ worktree: copyPath, outcome: "landed" });
    expect(landCalls).toBe(0);
    expect(await readFile(userEditPath, "utf8")).toBe("do not discard\n");
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
    const finalHost = await readLane(f.hostIo, f.remoteWorktree);
    expect(finalHost?.homecoming?.stage).toBe("pulled");
    expect(finalHost?.homecoming?.createdOnOrigin).toBe(false);
  }, GIT_TEST_TIMEOUT);

  test("lost host connection on terminal merge write after resuming a conflicted merge recovers via receipt without double landing", async () => {
    const f = await setupFixture({ handle: "receipt-conflict", branch: "feat/receipt-conflict" });
    const commonDir = await gitCommonDir(f.localIo, f.localRepo);
    const receiptsDir = join(commonDir, "lane-homecoming");

    const first = await comeHome(f.context, f.lane, {
      kind: "merge",
      hooks: false,
      land: async () => "conflicted",
    });
    expect(first.outcome).toBe("conflicted");
    const conflictedLane = /** @type {Lane} */ (await readLane(f.hostIo, f.remoteWorktree));

    const origPut = f.hostIo.put;
    f.hostIo.put = async (localPath, hostPath) => {
      if (hostPath.endsWith("/lane.json")) {
        const parsed = JSON.parse(await readFile(localPath, "utf8"));
        if (parsed.homecoming?.stage === "merged") {
          throw new LaneError("error", "host ssh disconnected");
        }
      }
      return origPut(localPath, hostPath);
    };

    let landCalls = 0;
    const err = await expectLaneError(() =>
      comeHome(f.context, conflictedLane, {
        kind: "merge",
        hooks: false,
        land: async () => {
          landCalls++;
          return "landed";
        },
      }),
    );
    expect(err.message).toBe("host ssh disconnected");
    expect(landCalls).toBe(1);
    expect(existsSync(receiptsDir)).toBe(true);

    f.hostIo.put = origPut;
    const retryRes = await comeHome(f.context, conflictedLane, {
      kind: "merge",
      hooks: false,
      land: async () => {
        landCalls++;
        return "landed";
      },
    });
    expect(retryRes).toEqual({ worktree: first.worktree, outcome: "landed" });
    expect(landCalls).toBe(1);
    expect(existsSync(receiptsDir)).toBe(false);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
    const finalHost = await readLane(f.hostIo, f.remoteWorktree);
    expect(finalHost?.homecoming?.stage).toBe("merged");
    expect(finalHost?.homecoming?.createdOnOrigin).toBe(false);
  }, GIT_TEST_TIMEOUT);

  test("hydrating recovery refuses foreign repository worktree at homecoming.local and preserves it untouched", async () => {
    const f = await setupFixture({ handle: "foreign-wt", branch: "feat/foreign-wt" });
    const copyPath = worktreePath(f.localRepo, f.lane.handle);

    const otherRepo = join(f.root, "other-repo");
    await mkdir(otherRepo, { recursive: true });
    await git(f.localIo, otherRepo, ["init", "-b", "main"]);
    await git(f.localIo, otherRepo, ["config", "user.name", "Test Dev"]);
    await git(f.localIo, otherRepo, ["config", "user.email", "dev@example.com"]);
    await commitFile(f.localIo, otherRepo, "other.txt", "foreign\n", "foreign init");
    await worktreeAdd(f.localIo, otherRepo, {
      path: copyPath,
      branch: "foreign-branch",
      base: "main",
      createBranch: true,
    });
    const foreignFile = join(copyPath, "uncommitted-foreign.txt");
    await writeFile(foreignFile, "do not delete\n", "utf8");

    const crashedLane = {
      ...f.lane,
      homecoming: {
        stage: /** @type {const} */ ("hydrating"),
        head: f.baseSha,
        local: copyPath,
        createdBranch: false,
        createdOnOrigin: false,
      },
    };
    await writeLane(f.hostIo, crashedLane);

    const err = await expectLaneError(() =>
      comeHome(f.context, crashedLane, {
        kind: "merge",
        hooks: false,
        land: async () => "landed",
      }),
    );
    expect(err.kind).toBe("error");
    expect(err.message).toBe("Worktree repository identity does not match the expected repository");
    expect(await readFile(foreignFile, "utf8")).toBe("do not delete\n");
  }, GIT_TEST_TIMEOUT);

  test("hydrating recovery refuses plain clone (.git directory) at homecoming.local and preserves it untouched", async () => {
    const f = await setupFixture({ handle: "plain-clone", branch: "feat/plain-clone" });
    const copyPath = worktreePath(f.localRepo, f.lane.handle);
    await mkdir(join(copyPath, ".."), { recursive: true });
    await git(f.localIo, null, ["clone", f.bare, copyPath]);
    const cloneFile = join(copyPath, "clone-wip.txt");
    await writeFile(cloneFile, "keep clone\n", "utf8");

    const crashedLane = {
      ...f.lane,
      homecoming: {
        stage: /** @type {const} */ ("hydrating"),
        head: f.baseSha,
        local: copyPath,
        createdBranch: false,
        createdOnOrigin: false,
      },
    };
    await writeLane(f.hostIo, crashedLane);

    const err = await expectLaneError(() =>
      comeHome(f.context, crashedLane, {
        kind: "merge",
        hooks: false,
        land: async () => "landed",
      }),
    );
    expect(err.kind).toBe("error");
    expect(err.message).toBe("Worktree repository identity does not match the expected repository");
    expect(await readFile(cloneFile, "utf8")).toBe("keep clone\n");
  }, GIT_TEST_TIMEOUT);

  test("hydrating recovery unlocks, removes, and restarts cleanly for a locked worktree belonging to mainRoot", async () => {
    const f = await setupFixture({ handle: "locked-present", branch: "feat/locked-present" });
    const copyPath = worktreePath(f.localRepo, f.lane.handle);
    await git(f.localIo, f.localRepo, ["branch", f.lane.branch, f.baseSha]);
    await worktreeAdd(f.localIo, f.localRepo, {
      path: copyPath,
      branch: f.lane.branch,
      createBranch: false,
    });
    await git(f.localIo, f.localRepo, ["worktree", "lock", copyPath]);

    const crashedLane = {
      ...f.lane,
      homecoming: {
        stage: /** @type {const} */ ("hydrating"),
        head: f.baseSha,
        local: copyPath,
        createdBranch: true,
        createdOnOrigin: false,
      },
    };
    await writeLane(f.hostIo, crashedLane);

    const res = await comeHome(f.context, crashedLane, {
      kind: "merge",
      hooks: false,
      land: async (wt) => {
        expect(await readFile(join(wt, "feature.txt"), "utf8")).toBe("from remote\n");
        return "landed";
      },
    });
    expect(res).toEqual({ worktree: copyPath, outcome: "landed" });
    expect((await readLane(f.hostIo, f.remoteWorktree))?.homecoming?.stage).toBe("merged");
  }, GIT_TEST_TIMEOUT);

  test("hydrating recovery unlocks and prunes a locked worktree whose directory was manually deleted", async () => {
    const f = await setupFixture({ handle: "locked-deleted", branch: "feat/locked-deleted" });
    const copyPath = worktreePath(f.localRepo, f.lane.handle);
    await git(f.localIo, f.localRepo, ["branch", f.lane.branch, f.baseSha]);
    await worktreeAdd(f.localIo, f.localRepo, {
      path: copyPath,
      branch: f.lane.branch,
      createBranch: false,
    });
    await git(f.localIo, f.localRepo, ["worktree", "lock", copyPath]);
    await rm(copyPath, { recursive: true, force: true });

    const lockedBefore = (await worktreeList(f.localIo, f.localRepo)).some((wt) => wt.locked);
    expect(lockedBefore).toBe(true);

    const crashedLane = {
      ...f.lane,
      homecoming: {
        stage: /** @type {const} */ ("hydrating"),
        head: f.baseSha,
        local: copyPath,
        createdBranch: true,
        createdOnOrigin: false,
      },
    };
    await writeLane(f.hostIo, crashedLane);

    const res = await comeHome(f.context, crashedLane, {
      kind: "merge",
      hooks: false,
      land: async (wt) => {
        expect(await readFile(join(wt, "feature.txt"), "utf8")).toBe("from remote\n");
        return "landed";
      },
    });
    expect(res).toEqual({ worktree: copyPath, outcome: "landed" });
    expect((await readLane(f.hostIo, f.remoteWorktree))?.homecoming?.stage).toBe("merged");
  }, GIT_TEST_TIMEOUT);

  test("hydrating recovery refuses foreign repo or plain clone at homecoming.local even with a stale worktreeList registration", async () => {
    const f = await setupFixture({ handle: "stale-reg-foreign", branch: "feat/stale-reg-foreign" });
    const first = await comeHome(f.context, f.lane, {
      kind: "merge",
      hooks: false,
      land: async () => "conflicted",
    });
    const copyPath = first.worktree;

    await rm(copyPath, { recursive: true, force: true });
    const staleRegistered = (await worktreeList(f.localIo, f.localRepo)).some(
      (wt) => !wt.isMain && normalizeGitPath(wt.path) === normalizeGitPath(copyPath),
    );
    expect(staleRegistered).toBe(true);

    const otherRepo = join(f.root, "foreign-repo");
    await mkdir(otherRepo, { recursive: true });
    await git(f.localIo, otherRepo, ["init", "-b", "main"]);
    await git(f.localIo, otherRepo, ["config", "user.name", "Test Dev"]);
    await git(f.localIo, otherRepo, ["config", "user.email", "dev@example.com"]);
    await commitFile(f.localIo, otherRepo, "foreign.txt", "foreign\n", "foreign init");
    await worktreeAdd(f.localIo, otherRepo, {
      path: copyPath,
      branch: "foreign-branch",
      base: "main",
      createBranch: true,
    });
    const foreignWip = join(copyPath, "uncommitted.txt");
    await writeFile(foreignWip, "keep foreign worktree\n", "utf8");

    const hydratingLane = {
      ...f.lane,
      homecoming: {
        stage: /** @type {const} */ ("hydrating"),
        head: f.headSha,
        local: copyPath,
        createdBranch: true,
        createdOnOrigin: true,
      },
    };
    await writeLane(f.hostIo, hydratingLane);

    const err = await expectLaneError(() =>
      comeHome(f.context, hydratingLane, {
        kind: "merge",
        hooks: false,
        land: async () => "landed",
      }),
    );
    expect(err.kind).toBe("error");
    expect(err.message).toBe("Worktree repository identity does not match the expected repository");
    expect(await readFile(foreignWip, "utf8")).toBe("keep foreign worktree\n");

    await rm(copyPath, { recursive: true, force: true });
    await git(f.localIo, null, ["clone", f.bare, copyPath]);
    const cloneWip = join(copyPath, "clone-uncommitted.txt");
    await writeFile(cloneWip, "keep plain clone\n", "utf8");

    const cloneErr = await expectLaneError(() =>
      comeHome(f.context, hydratingLane, {
        kind: "merge",
        hooks: false,
        land: async () => "landed",
      }),
    );
    expect(cloneErr.kind).toBe("error");
    expect(cloneErr.message).toBe("Worktree repository identity does not match the expected repository");
    expect(await readFile(cloneWip, "utf8")).toBe("keep plain clone\n");
  }, GIT_TEST_TIMEOUT);

  test("hydrating recovery refuses leaf symlink at homecoming.local pointing to another locked worktree of mainRoot", async () => {
    const f = await setupFixture({ handle: "symlink-locked-wt", branch: "feat/symlink-locked-wt" });
    const copyPath = worktreePath(f.localRepo, f.lane.handle);
    const otherWt = join(f.root, "other-wt");

    await worktreeAdd(f.localIo, f.localRepo, {
      path: otherWt,
      branch: "other-branch",
      base: "main",
      createBranch: true,
    });
    await git(f.localIo, f.localRepo, ["worktree", "lock", otherWt]);
    const otherWip = join(otherWt, "other-wip.txt");
    await writeFile(otherWip, "do not touch other worktree\n", "utf8");

    await mkdir(join(copyPath, ".."), { recursive: true });
    await symlink(otherWt, copyPath);

    const hydratingLane = {
      ...f.lane,
      homecoming: {
        stage: /** @type {const} */ ("hydrating"),
        head: f.headSha,
        local: copyPath,
        createdBranch: false,
        createdOnOrigin: false,
      },
    };
    await writeLane(f.hostIo, hydratingLane);

    const err = await expectLaneError(() =>
      comeHome(f.context, hydratingLane, {
        kind: "merge",
        hooks: false,
        land: async () => "landed",
      }),
    );
    expect(err.kind).toBe("error");
    expect(err.message).toBe("Worktree repository identity does not match the expected repository");
    expect(lstatSync(copyPath).isSymbolicLink()).toBe(true);
    expect(await readFile(otherWip, "utf8")).toBe("do not touch other worktree\n");
    const otherEntry = (await worktreeList(f.localIo, f.localRepo)).find(
      (wt) => normalizeGitPath(wt.path) === normalizeGitPath(realpathSync(otherWt)),
    );
    expect(otherEntry?.locked).toBe(true);
  }, GIT_TEST_TIMEOUT);

  test("pull recovery fallback refuses foreign repo local lane matching handle and branch", async () => {
    const f = await setupFixture({
      handle: "foreign-pull-fb",
      branch: "feat/foreign-pull-fb",
      pushBranchToOrigin: true,
    });
    const copyPath = worktreePath(f.localRepo, f.lane.handle);

    const foreignRepo = join(f.root, "foreign-pull-repo");
    await mkdir(foreignRepo, { recursive: true });
    await git(f.localIo, foreignRepo, ["init", "-b", "main"]);
    await git(f.localIo, foreignRepo, ["config", "user.name", "Test Dev"]);
    await git(f.localIo, foreignRepo, ["config", "user.email", "dev@example.com"]);
    await commitFile(f.localIo, foreignRepo, "README.md", "foreign\n", "init foreign");
    await worktreeAdd(f.localIo, foreignRepo, {
      path: copyPath,
      branch: f.lane.branch,
      base: "main",
      createBranch: true,
    });
    await writeLane(f.localIo, {
      ...f.lane,
      project: "foreign/repo",
      host: "local",
      worktree: copyPath,
      homecoming: null,
    });
    const foreignEdit = join(copyPath, "foreign-edit.txt");
    await writeFile(foreignEdit, "keep foreign local lane\n", "utf8");

    const hostHydrating = {
      ...f.lane,
      homecoming: {
        stage: /** @type {const} */ ("hydrating"),
        head: f.headSha,
        local: copyPath,
        createdBranch: false,
        createdOnOrigin: true,
      },
    };
    await writeLane(f.hostIo, hostHydrating);

    let landCalls = 0;
    const pullErr = await expectLaneError(() =>
      comeHome(f.context, hostHydrating, {
        kind: "pull",
        hooks: false,
        land: async () => {
          landCalls++;
          return "landed";
        },
      }),
    );
    expect(pullErr.kind).toBe("error");
    expect(pullErr.message).toBe("Worktree repository identity does not match the expected repository");

    const mergeErr = await expectLaneError(() =>
      comeHome(f.context, hostHydrating, {
        kind: "merge",
        hooks: false,
        land: async () => {
          landCalls++;
          return "landed";
        },
      }),
    );
    expect(mergeErr.kind).toBe("error");
    expect(mergeErr.message).toBe("Worktree repository identity does not match the expected repository");

    expect(landCalls).toBe(0);
    expect((await readLane(f.hostIo, f.remoteWorktree))?.homecoming?.stage).toBe("hydrating");
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(true);
    expect(await readFile(foreignEdit, "utf8")).toBe("keep foreign local lane\n");
  }, GIT_TEST_TIMEOUT);

  test("hydrating discard preserves user-committed local branch whose tip differs from homecoming.head", async () => {
    const f = await setupFixture({ handle: "tip-guard-local", branch: "feat/tip-guard-local" });
    const copyPath = worktreePath(f.localRepo, f.lane.handle);

    await git(f.localIo, f.localRepo, ["checkout", "-b", f.lane.branch, f.baseSha]);
    const userSha = await commitFile(
      f.localIo,
      f.localRepo,
      "user-local.txt",
      "user commit\n",
      "user local commit",
    );
    await git(f.localIo, f.localRepo, ["checkout", "main"]);
    expect(userSha).not.toBe(f.baseSha);

    const hydratingLane = {
      ...f.lane,
      homecoming: {
        stage: /** @type {const} */ ("hydrating"),
        head: f.baseSha,
        local: copyPath,
        createdBranch: true,
        createdOnOrigin: false,
      },
    };
    await writeLane(f.hostIo, hydratingLane);

    const err = await expectLaneError(() =>
      comeHome(f.context, hydratingLane, {
        kind: "merge",
        hooks: false,
        land: async () => "landed",
      }),
    );
    expect(err.kind).toBe("error");
    expect(err.message).toContain("has commits that");
    expect(await localBranchExists(f.localIo, f.localRepo, f.lane.branch)).toBe(true);
    expect(await git(f.localIo, f.localRepo, ["rev-parse", `refs/heads/${f.lane.branch}`])).toBe(
      userSha,
    );
    expect((await readLane(f.hostIo, f.remoteWorktree))?.homecoming).toBeNull();
  }, GIT_TEST_TIMEOUT);

  test("mid-discard origin failure persists createdBranch: false after local branch is already deleted", async () => {
    const f = await setupFixture({
      handle: "mid-discard-err",
      branch: "feat/mid-discard-err",
      pushBranchToOrigin: true,
    });
    const copyPath = worktreePath(f.localRepo, f.lane.handle);

    await git(f.localIo, f.localRepo, [
      "fetch",
      "origin",
      `refs/heads/${f.lane.branch}:refs/heads/${f.lane.branch}`,
    ]);

    const hydratingLane = {
      ...f.lane,
      homecoming: {
        stage: /** @type {const} */ ("hydrating"),
        head: f.headSha,
        local: copyPath,
        createdBranch: true,
        createdOnOrigin: true,
      },
    };
    await writeLane(f.hostIo, hydratingLane);

    const origLocalExec = f.localIo.exec;
    f.localIo.exec = async (argv, opts) => {
      if (
        argv[0] === "git" &&
        argv.includes("push") &&
        argv.some((arg) => arg.startsWith("--force-with-lease="))
      ) {
        return { code: 1, stdout: "", stderr: "fatal: origin temporarily unreachable" };
      }
      return origLocalExec(argv, opts);
    };

    const err = await expectLaneError(() =>
      comeHome(f.context, hydratingLane, {
        kind: "merge",
        hooks: false,
        land: async () => "landed",
      }),
    );
    expect(err.kind).toBe("error");
    expect(err.message).toContain("origin temporarily unreachable");
    expect(await localBranchExists(f.localIo, f.localRepo, f.lane.branch)).toBe(false);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(true);

    const updatedHost = await readLane(f.hostIo, f.remoteWorktree);
    expect(updatedHost?.homecoming).toEqual({
      stage: "hydrating",
      head: f.headSha,
      local: copyPath,
      createdBranch: false,
      createdOnOrigin: true,
    });
  }, GIT_TEST_TIMEOUT);

  test("host rev-parse probe failure aborts before bringHome without pushing or mutating host state", async () => {
    const f = await setupFixture({ handle: "probe-fail", branch: "feat/probe-fail" });
    const origHostExec = f.hostIo.exec;
    const origHostPut = f.hostIo.put;
    let hostPushCalls = 0;
    let hostPutCalls = 0;

    f.hostIo.exec = async (argv, opts) => {
      if (argv[0] === "git" && argv.includes("rev-parse") && argv.includes(`refs/heads/${f.lane.branch}`)) {
        return { code: 255, stdout: "", stderr: "ssh: connect to host timed out" };
      }
      if (argv[0] === "git" && argv.includes("push")) {
        hostPushCalls++;
      }
      return origHostExec(argv, opts);
    };
    f.hostIo.put = async (localPath, hostPath) => {
      hostPutCalls++;
      return origHostPut(localPath, hostPath);
    };

    const err = await expectLaneError(() =>
      comeHome(f.context, f.lane, {
        kind: "merge",
        hooks: false,
        land: async () => "landed",
      }),
    );
    expect(err.kind).toBe("error");
    expect(err.message).toContain("ssh: connect to host timed out");
    expect(hostPushCalls).toBe(0);
    expect(hostPutCalls).toBe(0);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
    expect(await localBranchExists(f.localIo, f.localRepo, f.lane.branch)).toBe(false);
    expect((await readLane(f.hostIo, f.remoteWorktree))?.homecoming).toBeNull();
  }, GIT_TEST_TIMEOUT);

  test("dirty remote worktree refuses with zero host writes and preserves a concurrently pushed origin branch", async () => {
    const f = await setupFixture({ handle: "dirty-no-sidefx", branch: "feat/dirty-no-sidefx" });
    await writeFile(join(f.remoteWorktree, "dirty.txt"), "uncommitted\n", "utf8");
    await git(f.hostIo, f.remoteWorktree, [
      "push",
      "origin",
      `refs/heads/${f.lane.branch}:refs/heads/${f.lane.branch}`,
    ]);

    const origHostPut = f.hostIo.put;
    let hostPutCalls = 0;
    f.hostIo.put = async (localPath, hostPath) => {
      if (hostPath.endsWith("/lane.json")) {
        hostPutCalls++;
      }
      return origHostPut(localPath, hostPath);
    };

    const err = await expectLaneError(() =>
      comeHome(f.context, f.lane, {
        kind: "merge",
        hooks: false,
        land: async () => "landed",
      }),
    );
    expect(err.kind).toBe("error");
    expect(err.message).toContain("dirty.txt");
    expect(hostPutCalls).toBe(0);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(true);
    expect(await git(f.localIo, f.bare, ["rev-parse", `refs/heads/${f.lane.branch}`])).toBe(
      f.headSha,
    );
    expect((await readLane(f.hostIo, f.remoteWorktree))?.homecoming).toBeNull();

    await rm(join(f.remoteWorktree, "dirty.txt"), { force: true });
    await git(f.localIo, f.bare, ["branch", "-D", f.lane.branch]);
    f.hostIo.put = async (localPath, hostPath) => {
      const res = await origHostPut(localPath, hostPath);
      if (hostPath.endsWith("/lane.json")) {
        const parsed = JSON.parse(await readFile(localPath, "utf8"));
        if (parsed.homecoming?.stage === "hydrating") {
          await git(f.hostIo, f.remoteWorktree, [
            "push",
            "origin",
            `refs/heads/${f.lane.branch}:refs/heads/${f.lane.branch}`,
          ]);
          await writeFile(join(f.remoteWorktree, "raced-dirty.txt"), "raced\n", "utf8");
        }
      }
      return res;
    };

    const racedErr = await expectLaneError(() =>
      comeHome(f.context, f.lane, {
        kind: "merge",
        hooks: false,
        land: async () => "landed",
      }),
    );
    expect(racedErr.kind).toBe("error");
    expect(racedErr.message).toContain("raced-dirty.txt");
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(true);
    expect(await git(f.localIo, f.bare, ["rev-parse", `refs/heads/${f.lane.branch}`])).toBe(
      f.headSha,
    );
    expect((await readLane(f.hostIo, f.remoteWorktree))?.homecoming).toBeNull();
  }, GIT_TEST_TIMEOUT);

  test("post-drop host disconnect updates receipt so retry preserves a user re-push at the exact same commit SHA", async () => {
    const f = await setupFixture({ handle: "repush-same-sha", branch: "feat/repush-same-sha" });
    const copyPath = worktreePath(f.localRepo, f.lane.handle);
    const commonDir = await gitCommonDir(f.localIo, f.localRepo);
    const receiptsDir = join(commonDir, "lane-homecoming");

    const origPut = f.hostIo.put;
    let disconnectOnPulled = true;
    f.hostIo.put = async (localPath, hostPath) => {
      if (disconnectOnPulled && hostPath.endsWith("/lane.json")) {
        const parsed = JSON.parse(await readFile(localPath, "utf8"));
        if (parsed.homecoming?.stage === "pulled") {
          throw new LaneError("error", "host ssh disconnected");
        }
      }
      return origPut(localPath, hostPath);
    };

    let landCalls = 0;
    const err = await expectLaneError(() =>
      comeHome(f.context, f.lane, {
        kind: "pull",
        hooks: false,
        land: async (wt) => {
          landCalls++;
          await writeLane(f.localIo, {
            ...f.lane,
            host: "local",
            worktree: wt,
            homecoming: null,
          });
          return "landed";
        },
      }),
    );
    expect(err.message).toBe("host ssh disconnected");
    expect(landCalls).toBe(1);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
    expect((await readLane(f.hostIo, f.remoteWorktree))?.homecoming?.stage).toBe("hydrating");
    expect(existsSync(receiptsDir)).toBe(true);

    const receiptFiles = await readdir(receiptsDir);
    expect(receiptFiles.length).toBe(1);
    const receiptBody = JSON.parse(await readFile(join(receiptsDir, receiptFiles[0]), "utf8"));
    expect(receiptBody.stage).toBe("pulled");
    expect(receiptBody.createdOnOrigin).toBe(false);

    await git(f.localIo, copyPath, [
      "push",
      "origin",
      `refs/heads/${f.lane.branch}:refs/heads/${f.lane.branch}`,
    ]);
    expect(await git(f.localIo, f.bare, ["rev-parse", `refs/heads/${f.lane.branch}`])).toBe(
      f.headSha,
    );

    disconnectOnPulled = false;
    const hostStillHydrating = /** @type {Lane} */ (await readLane(f.hostIo, f.remoteWorktree));
    const retryRes = await comeHome(f.context, hostStillHydrating, {
      kind: "pull",
      hooks: false,
      land: async () => {
        landCalls++;
        return "landed";
      },
    });
    expect(retryRes).toEqual({ worktree: copyPath, outcome: "landed" });
    expect(landCalls).toBe(1);
    expect(existsSync(receiptsDir)).toBe(false);

    const finalHost = await readLane(f.hostIo, f.remoteWorktree);
    expect(finalHost?.homecoming?.stage).toBe("pulled");
    expect(finalHost?.homecoming?.createdOnOrigin).toBe(false);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(true);
    expect(await git(f.localIo, f.bare, ["rev-parse", `refs/heads/${f.lane.branch}`])).toBe(
      f.headSha,
    );
  }, GIT_TEST_TIMEOUT);

  test("rejects invalid boundary inputs with LaneError", async () => {
    const f = await setupFixture();

    const localLane = { ...f.lane, host: "local" };
    const errLocalHydrate = await expectLaneError(() =>
      hydrateLane(f.context, localLane, { hooks: false }),
    );
    expect(errLocalHydrate.message).toBe(`'${f.lane.handle}' is already a local lane`);

    const errLocalComeHome = await expectLaneError(() =>
      comeHome(f.context, localLane, { kind: "merge", hooks: false, land: async () => "landed" }),
    );
    expect(errLocalComeHome.message).toBe(`'${f.lane.handle}' is already a local lane`);

    const errMissingField = await expectLaneError(() =>
      comeHome(f.context, { ...f.lane, branch: "" }, {
        kind: "merge",
        hooks: false,
        land: async () => "landed",
      }),
    );
    expect(errMissingField.kind).toBe("error");

    const errInvalidKind = await expectLaneError(() =>
      comeHome(f.context, f.lane, {
        kind: /** @type {any} */ ("rebase"),
        hooks: false,
        land: async () => "landed",
      }),
    );
    expect(errInvalidKind.kind).toBe("error");

    const errMissingLand = await expectLaneError(() =>
      comeHome(f.context, f.lane, {
        kind: "merge",
        hooks: false,
        land: /** @type {any} */ (null),
      }),
    );
    expect(errMissingLand.kind).toBe("error");

    const errUnknownStage = await expectLaneError(() =>
      comeHome(
        f.context,
        {
          ...f.lane,
          homecoming: {
            stage: /** @type {any} */ ("teleporting"),
            head: f.headSha,
            local: "/tmp/some-copy",
            createdBranch: false,
            createdOnOrigin: false,
          },
        },
        { kind: "merge", hooks: false, land: async () => "landed" },
      ),
    );
    expect(errUnknownStage.kind).toBe("error");
    expect(errUnknownStage.message).toContain("Unknown homecoming stage");
  }, GIT_TEST_TIMEOUT);

  test("refuses dangling and empty-directory leaf symlinks at copyPath before contacting host or pushing", async () => {
    const f = await setupFixture({ handle: "leaf-symlink", branch: "feat/leaf-symlink" });
    const copyPath = worktreePath(f.localRepo, f.lane.handle);
    await mkdir(join(copyPath, ".."), { recursive: true });
    await symlink(join(f.root, "missing-target"), copyPath);

    const danglingHydrateErr = await expectLaneError(() =>
      hydrateLane(f.context, f.lane, { hooks: false }),
    );
    expect(danglingHydrateErr.message).toBe(
      "Worktree repository identity does not match the expected repository",
    );
    expect(f.ioForCalls).toEqual([]);
    expect(lstatSync(copyPath).isSymbolicLink()).toBe(true);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
    expect(await localBranchExists(f.localIo, f.localRepo, f.lane.branch)).toBe(false);

    const danglingComeHomeErr = await expectLaneError(() =>
      comeHome(f.context, f.lane, {
        kind: "merge",
        hooks: false,
        land: async () => "landed",
      }),
    );
    expect(danglingComeHomeErr.message).toBe(
      "Worktree repository identity does not match the expected repository",
    );
    expect(f.ioForCalls).toEqual([]);
    expect((await readLane(f.hostIo, f.remoteWorktree))?.homecoming).toBeNull();
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
    expect(await localBranchExists(f.localIo, f.localRepo, f.lane.branch)).toBe(false);

    await rm(copyPath, { force: true });
    const emptyTarget = join(f.root, "empty-target");
    await mkdir(emptyTarget, { recursive: true });
    await symlink(emptyTarget, copyPath);

    const emptyDirErr = await expectLaneError(() =>
      comeHome(f.context, f.lane, {
        kind: "pull",
        hooks: false,
        land: async () => "landed",
      }),
    );
    expect(emptyDirErr.message).toBe(
      "Worktree repository identity does not match the expected repository",
    );
    expect(f.ioForCalls).toEqual([]);
    expect(lstatSync(copyPath).isSymbolicLink()).toBe(true);
    expect((await readLane(f.hostIo, f.remoteWorktree))?.homecoming).toBeNull();
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
    expect(await localBranchExists(f.localIo, f.localRepo, f.lane.branch)).toBe(false);
  }, GIT_TEST_TIMEOUT);

  test("raced leaf symlink before worktreeAdd finishes bestEffort branch rollback without masking worktreeAdd error", async () => {
    const f = await setupFixture({ handle: "raced-symlink", branch: "feat/raced-symlink" });
    const copyPath = worktreePath(f.localRepo, f.lane.handle);
    const origLocalExec = f.localIo.exec;
    let planted = false;

    f.localIo.exec = async (argv, opts) => {
      if (!planted && argv[0] === "git" && argv.includes("worktree") && argv.includes("add")) {
        planted = true;
        await mkdir(join(copyPath, ".."), { recursive: true });
        await symlink(join(f.root, "missing-raced-target"), copyPath);
      }
      return origLocalExec(argv, opts);
    };

    const err = await expectLaneError(() =>
      comeHome(f.context, f.lane, {
        kind: "merge",
        hooks: false,
        land: async () => "landed",
      }),
    );
    expect(err.message).toContain("Failed to create the local worktree:");
    expect(lstatSync(copyPath).isSymbolicLink()).toBe(true);
    expect(await localBranchExists(f.localIo, f.localRepo, f.lane.branch)).toBe(false);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
    expect((await readLane(f.hostIo, f.remoteWorktree))?.homecoming).toBeNull();
  }, GIT_TEST_TIMEOUT);

  test("conflicted merge resume refuses leaf symlink or foreign plain clone at homecoming.local without calling land", async () => {
    const f = await setupFixture({ handle: "conflict-swap", branch: "feat/conflict-swap" });
    const first = await comeHome(f.context, f.lane, {
      kind: "merge",
      hooks: false,
      land: async () => "conflicted",
    });
    const copyPath = first.worktree;
    const conflictedLane = /** @type {Lane} */ (await readLane(f.hostIo, f.remoteWorktree));

    const otherWt = join(f.root, "other-wt");
    await worktreeAdd(f.localIo, f.localRepo, {
      path: otherWt,
      branch: "other-branch",
      base: "main",
      createBranch: true,
    });
    await rm(copyPath, { recursive: true, force: true });
    await symlink(otherWt, copyPath);

    let landCalls = 0;
    f.ioForCalls.length = 0;
    const symlinkErr = await expectLaneError(() =>
      comeHome(f.context, conflictedLane, {
        kind: "merge",
        hooks: false,
        land: async () => {
          landCalls++;
          return "landed";
        },
      }),
    );
    expect(symlinkErr.message).toBe(
      "Worktree repository identity does not match the expected repository",
    );
    expect(landCalls).toBe(0);
    expect(f.ioForCalls).toEqual([]);
    expect(lstatSync(copyPath).isSymbolicLink()).toBe(true);

    await rm(copyPath, { force: true });
    await git(f.localIo, null, ["clone", f.bare, copyPath]);
    const cloneSentinel = join(copyPath, "clone-wip.txt");
    await writeFile(cloneSentinel, "foreign clone\n", "utf8");

    f.ioForCalls.length = 0;
    const cloneErr = await expectLaneError(() =>
      comeHome(f.context, conflictedLane, {
        kind: "merge",
        hooks: false,
        land: async () => {
          landCalls++;
          return "landed";
        },
      }),
    );
    expect(cloneErr.message).toBe(
      "Worktree repository identity does not match the expected repository",
    );
    expect(landCalls).toBe(0);
    expect(f.ioForCalls).toEqual([]);
    expect(await readFile(cloneSentinel, "utf8")).toBe("foreign clone\n");
  }, GIT_TEST_TIMEOUT);

  test("shallow host clone divergence drops temporary origin branch locally when host-side rollback fails", async () => {
    const f = await setupFixture({ handle: "shallow-div", branch: "feat/shallow-div" });
    await commitFile(f.localIo, f.localRepo, "base-2.txt", "second base commit\n", "second base");
    await git(f.localIo, f.localRepo, ["push", "origin", "main"]);

    await git(f.localIo, f.localRepo, ["checkout", "-b", f.lane.branch, "main"]);
    const divergedLocalSha = await commitFile(
      f.localIo,
      f.localRepo,
      "local-only.txt",
      "diverged local\n",
      "diverged local commit",
    );
    await git(f.localIo, f.localRepo, ["checkout", "main"]);

    const shallowRepo = join(f.root, "shallow-host");
    await git(f.hostIo, null, ["clone", "--depth", "1", `file://${f.bare}`, shallowRepo]);
    await git(f.hostIo, shallowRepo, ["config", "user.name", "Test Dev"]);
    await git(f.hostIo, shallowRepo, ["config", "user.email", "dev@example.com"]);
    const shallowWt = worktreePath(shallowRepo, f.lane.handle);
    await worktreeAdd(f.hostIo, shallowRepo, {
      path: shallowWt,
      branch: f.lane.branch,
      base: "main",
      createBranch: true,
    });
    await commitFile(f.hostIo, shallowWt, "remote-only.txt", "shallow work\n", "shallow work");

    const shallowLane = { ...f.lane, worktree: shallowWt };
    await writeLane(f.hostIo, shallowLane);

    const origHostExec = f.hostIo.exec;
    f.hostIo.exec = async (argv, opts) => {
      if (
        argv[0] === "git" &&
        argv.includes("push") &&
        argv.some((arg) => arg.startsWith("--force-with-lease="))
      ) {
        return { code: 1, stdout: "", stderr: "host-side rollback failed" };
      }
      return origHostExec(argv, opts);
    };

    const err = await expectLaneError(() =>
      comeHome(f.context, shallowLane, {
        kind: "merge",
        hooks: false,
        land: async () => "landed",
      }),
    );
    expect(err.message).toContain("has commits that ");
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
    expect(await git(f.localIo, f.localRepo, ["rev-parse", `refs/heads/${f.lane.branch}`])).toBe(
      divergedLocalSha,
    );
    expect((await readLane(f.hostIo, shallowWt))?.homecoming).toBeNull();
  }, GIT_TEST_TIMEOUT);

  test("lost push reply cleans up temporary origin branch instead of treating push error as pre-push", async () => {
    const f = await setupFixture({ handle: "lost-push", branch: "feat/lost-push" });
    const origHostExec = f.hostIo.exec;
    f.hostIo.exec = async (argv, opts) => {
      if (
        argv[0] === "git" &&
        argv.includes("push") &&
        argv.includes("origin") &&
        argv.some((arg) => arg.endsWith(`:refs/heads/${f.lane.branch}`) && !arg.startsWith(":"))
      ) {
        const realRes = await origHostExec(argv, opts);
        expect(realRes.code).toBe(0);
        return { code: 128, stdout: "", stderr: "ssh: connection reset after push" };
      }
      return origHostExec(argv, opts);
    };

    const err = await expectLaneError(() =>
      comeHome(f.context, f.lane, {
        kind: "merge",
        hooks: false,
        land: async () => "landed",
      }),
    );
    expect(err.message).toContain("git push origin");
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
    expect(await localBranchExists(f.localIo, f.localRepo, f.lane.branch)).toBe(false);
    expect((await readLane(f.hostIo, f.remoteWorktree))?.homecoming).toBeNull();
  }, GIT_TEST_TIMEOUT);

  test("worktree created with worktree.useRelativePaths under symlinked worktree_dir passes identity verification on conflicted resume and hydrating discard", async () => {
    const f = await setupFixture({ handle: "rel-gitdir", branch: "feat/rel-gitdir" });
    await git(f.localIo, f.localRepo, ["config", "worktree.useRelativePaths", "true"]);

    const realWtParent = join(f.root, "real-wt-parent");
    const linkWtParent = join(f.root, "nested", "dir", "link-wt-parent");
    await mkdir(realWtParent, { recursive: true });
    await mkdir(join(linkWtParent, ".."), { recursive: true });
    await symlink(realWtParent, linkWtParent);

    f.setConfig({ worktree_dir: linkWtParent });

    const first = await comeHome(f.context, f.lane, {
      kind: "merge",
      hooks: false,
      land: async () => "conflicted",
    });
    expect(first.outcome).toBe("conflicted");
    const dotGitRaw = await readFile(join(first.worktree, ".git"), "utf8");
    expect(dotGitRaw).toMatch(/^gitdir:\s*\.\.\//m);

    const conflictedLane = /** @type {Lane} */ (await readLane(f.hostIo, f.remoteWorktree));
    const resumed = await comeHome(f.context, conflictedLane, {
      kind: "merge",
      hooks: false,
      land: async (wt) => {
        expect(wt).toBe(first.worktree);
        return "landed";
      },
    });
    expect(resumed).toEqual({ worktree: first.worktree, outcome: "landed" });

    const hydratingLane = {
      ...f.lane,
      homecoming: {
        stage: /** @type {const} */ ("hydrating"),
        head: f.headSha,
        local: first.worktree,
        createdBranch: true,
        createdOnOrigin: false,
      },
    };
    await writeLane(f.hostIo, hydratingLane);
    const restarted = await comeHome(f.context, hydratingLane, {
      kind: "merge",
      hooks: false,
      land: async () => "landed",
    });
    expect(restarted).toEqual({ worktree: first.worktree, outcome: "landed" });
  }, GIT_TEST_TIMEOUT);

  test("keeps residual createdBranch: true when local branch tip probe fails with non-missing git error during rollback", async () => {
    const f = await setupFixture({ handle: "tip-probe-err", branch: "feat/tip-probe-err" });
    const copyPath = worktreePath(f.localRepo, f.lane.handle);
    const origLocalExec = f.localIo.exec;
    let failLocalTipProbe = false;

    f.localIo.exec = async (argv, opts) => {
      if (
        failLocalTipProbe &&
        argv[0] === "git" &&
        argv.includes("rev-parse") &&
        argv.includes("--verify") &&
        argv.includes("--quiet") &&
        argv.includes(`refs/heads/${f.lane.branch}`)
      ) {
        return { code: 128, stdout: "", stderr: "fatal: unable to read local refs" };
      }
      return origLocalExec(argv, opts);
    };

    const err = await expectLaneError(() =>
      comeHome(f.context, f.lane, {
        kind: "merge",
        hooks: false,
        land: async () => {
          failLocalTipProbe = true;
          throw new LaneError("error", "land exploded");
        },
      }),
    );
    expect(err.message).toBe("land exploded");
    expect(existsSync(copyPath)).toBe(false);
    expect(await localBranchExists(f.localIo, f.localRepo, f.lane.branch)).toBe(true);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);

    const retainedHost = /** @type {Lane} */ (await readLane(f.hostIo, f.remoteWorktree));
    expect(retainedHost.homecoming).toEqual({
      stage: "hydrating",
      head: f.headSha,
      local: copyPath,
      createdBranch: true,
      createdOnOrigin: false,
    });

    failLocalTipProbe = false;
    const retryRes = await comeHome(f.context, retainedHost, {
      kind: "merge",
      hooks: false,
      land: async () => "landed",
    });
    expect(retryRes).toEqual({ worktree: copyPath, outcome: "landed" });
  }, GIT_TEST_TIMEOUT);

  test("alreadyLanded retry preserves createdOnOrigin: false in receipt when host disconnects after dropping origin", async () => {
    const f = await setupFixture({
      handle: "already-landed-drop",
      branch: "feat/already-landed-drop",
      pushBranchToOrigin: true,
    });
    const copyPath = worktreePath(f.localRepo, f.lane.handle);
    const commonDir = await gitCommonDir(f.localIo, f.localRepo);
    const receiptsDir = join(commonDir, "lane-homecoming");

    const stalePulledLane = {
      ...f.lane,
      homecoming: {
        stage: /** @type {const} */ ("pulled"),
        head: f.headSha,
        local: copyPath,
        createdBranch: true,
        createdOnOrigin: true,
      },
    };
    await writeLane(f.hostIo, stalePulledLane);

    const origPut = f.hostIo.put;
    f.hostIo.put = async (localPath, hostPath) => {
      if (hostPath.endsWith("/lane.json")) {
        throw new LaneError("error", "host ssh disconnected");
      }
      return origPut(localPath, hostPath);
    };

    const firstRetry = await comeHome(f.context, stalePulledLane, {
      kind: "pull",
      hooks: false,
      land: async () => "landed",
    });
    expect(firstRetry).toEqual({ worktree: copyPath, outcome: "landed" });
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
    expect((await readLane(f.hostIo, f.remoteWorktree))?.homecoming?.createdOnOrigin).toBe(true);
    expect(existsSync(receiptsDir)).toBe(true);

    await git(f.hostIo, f.remoteWorktree, [
      "push",
      "origin",
      `refs/heads/${f.lane.branch}:refs/heads/${f.lane.branch}`,
    ]);
    expect(await git(f.localIo, f.bare, ["rev-parse", `refs/heads/${f.lane.branch}`])).toBe(
      f.headSha,
    );

    f.hostIo.put = origPut;
    const secondRetry = await comeHome(f.context, stalePulledLane, {
      kind: "pull",
      hooks: false,
      land: async () => "landed",
    });
    expect(secondRetry).toEqual({ worktree: copyPath, outcome: "landed" });
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(true);
    expect(await git(f.localIo, f.bare, ["rev-parse", `refs/heads/${f.lane.branch}`])).toBe(
      f.headSha,
    );
    expect((await readLane(f.hostIo, f.remoteWorktree))?.homecoming?.createdOnOrigin).toBe(false);
    expect(existsSync(receiptsDir)).toBe(false);
  }, GIT_TEST_TIMEOUT);

  test("checked-out local branch refuses before writing hydrating and preserves a concurrently pushed origin branch", async () => {
    const f = await setupFixture({
      handle: "checked-out-local",
      branch: "feat/checked-out-local",
      createLocalBranchAtBase: true,
    });
    const otherWt = join(f.root, "checked-out-other-wt");
    await worktreeAdd(f.localIo, f.localRepo, {
      path: otherWt,
      branch: f.lane.branch,
      createBranch: false,
    });

    const origPut = f.hostIo.put;
    let hostPutCalls = 0;
    f.hostIo.put = async (localPath, hostPath) => {
      if (hostPath.endsWith("/lane.json")) {
        hostPutCalls++;
        const parsed = JSON.parse(await readFile(localPath, "utf8"));
        if (parsed.homecoming?.stage === "hydrating") {
          await git(f.hostIo, f.remoteWorktree, [
            "push",
            "origin",
            `refs/heads/${f.lane.branch}:refs/heads/${f.lane.branch}`,
          ]);
        }
      }
      return origPut(localPath, hostPath);
    };

    const err = await expectLaneError(() =>
      comeHome(f.context, f.lane, {
        kind: "merge",
        hooks: false,
        land: async () => "landed",
      }),
    );
    expect(err.message).toBe(
      `Branch '${f.lane.branch}' is checked out in a local worktree; remove that worktree first`,
    );
    expect(hostPutCalls).toBe(0);
    expect((await readLane(f.hostIo, f.remoteWorktree))?.homecoming).toBeNull();
  }, GIT_TEST_TIMEOUT);

  test("fresh comeHome succeeds when local git emits GIT_TRACE output on stderr", async () => {
    const f = await setupFixture({ handle: "git-trace", branch: "feat/git-trace" });
    const origLocalExec = f.localIo.exec;
    f.localIo.exec = (argv, opts = {}) => {
      if (argv[0] === "git") {
        return origLocalExec(argv, {
          ...opts,
          env: { ...opts.env, GIT_TRACE: "1" },
        });
      }
      return origLocalExec(argv, opts);
    };

    const res = await comeHome(f.context, f.lane, {
      kind: "merge",
      hooks: false,
      land: async () => "landed",
    });
    expect(res).toEqual({
      worktree: worktreePath(f.localRepo, f.lane.handle),
      outcome: "landed",
    });
    const finalHost = await readLane(f.hostIo, f.remoteWorktree);
    expect(finalHost?.homecoming?.stage).toBe("merged");
    expect(finalHost?.homecoming?.createdOnOrigin).toBe(false);
  }, GIT_TEST_TIMEOUT);

  test("unborn orphan branch in a local worktree does not wedge host homecoming in hydrating with createdBranch: true during rollback", async () => {
    const f = await setupFixture({ handle: "unborn-orphan", branch: "feat/unborn-orphan" });
    const orphanWt = join(f.root, "orphan-wt");
    const origPut = f.hostIo.put;
    let createdOrphan = false;

    f.hostIo.put = async (localPath, hostPath) => {
      const res = await origPut(localPath, hostPath);
      if (!createdOrphan && hostPath.endsWith("/lane.json")) {
        const parsed = JSON.parse(await readFile(localPath, "utf8"));
        if (parsed.homecoming?.stage === "hydrating") {
          createdOrphan = true;
          await git(f.localIo, f.localRepo, [
            "worktree",
            "add",
            "--orphan",
            "-b",
            f.lane.branch,
            orphanWt,
          ]);
        }
      }
      return res;
    };

    const err = await expectLaneError(() =>
      comeHome(f.context, f.lane, {
        kind: "merge",
        hooks: false,
        land: async () => "landed",
      }),
    );
    expect(err.message).toContain("is checked out in a local worktree");
    expect(createdOrphan).toBe(true);
    expect((await readLane(f.hostIo, f.remoteWorktree))?.homecoming).toBeNull();
  }, GIT_TEST_TIMEOUT);

  test("refuses self-referential leaf symlink (ELOOP) at copyPath and on conflicted resume with repository identity error", async () => {
    const f = await setupFixture({ handle: "eloop-symlink", branch: "feat/eloop-symlink" });
    const copyPath = worktreePath(f.localRepo, f.lane.handle);
    await mkdir(join(copyPath, ".."), { recursive: true });
    await symlink(copyPath, copyPath);

    const hydrateErr = await expectLaneError(() =>
      hydrateLane(f.context, f.lane, { hooks: false }),
    );
    expect(hydrateErr.message).toBe(
      "Worktree repository identity does not match the expected repository",
    );
    expect(f.ioForCalls).toEqual([]);

    const freshErr = await expectLaneError(() =>
      comeHome(f.context, f.lane, {
        kind: "merge",
        hooks: false,
        land: async () => "landed",
      }),
    );
    expect(freshErr.message).toBe(
      "Worktree repository identity does not match the expected repository",
    );
    expect(f.ioForCalls).toEqual([]);

    const conflictedLane = {
      ...f.lane,
      homecoming: {
        stage: /** @type {const} */ ("conflicted"),
        head: f.headSha,
        local: copyPath,
        createdBranch: false,
        createdOnOrigin: false,
      },
    };
    const conflictErr = await expectLaneError(() =>
      comeHome(f.context, conflictedLane, {
        kind: "merge",
        hooks: false,
        land: async () => "landed",
      }),
    );
    expect(conflictErr.message).toBe(
      "Worktree repository identity does not match the expected repository",
    );
    expect(lstatSync(copyPath).isSymbolicLink()).toBe(true);
  }, GIT_TEST_TIMEOUT);
});
