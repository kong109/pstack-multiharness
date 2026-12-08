import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultContext, shellArgvFor } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { LaneError } from "../plugins/pstack/skills/lane/scripts/lib/errors.mjs";
import {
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
  });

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
  });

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
  });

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
  });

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
  });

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
  });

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
  });
});

describe("comeHome", () => {
  test("merge records hydrating before worktree creation, writes merged, drops new origin branch, keeps remote worktree, and stays silent", async () => {
    const f = await setupFixture();
    /** @type {string[]} */
    const timeline = [];
    const origExec = f.localIo.exec;
    const origPut = f.hostIo.put;

    f.hostIo.put = async (localPath, hostPath) => {
      if (hostPath.endsWith("/lane.json")) {
        const parsed = JSON.parse(await readFile(localPath, "utf8"));
        timeline.push(`lane:${parsed.homecoming?.stage ?? "null"}`);
      }
      return origPut(localPath, hostPath);
    };
    f.localIo.exec = async (argv, opts) => {
      if (argv[0] === "git" && argv.includes("worktree") && argv.includes("add")) {
        timeline.push("git:worktree-add");
      }
      return origExec(argv, opts);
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
    expect(timeline.indexOf("lane:hydrating")).toBeLessThan(timeline.indexOf("git:worktree-add"));
    expect(timeline[timeline.length - 1]).toBe("lane:merged");

    const finalHostLane = await readLane(f.hostIo, f.remoteWorktree);
    expect(finalHostLane?.homecoming).toEqual({
      stage: "merged",
      head: f.headSha,
      local: expectedPath,
      createdBranch: true,
      createdOnOrigin: true,
    });
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
    expect(existsSync(f.remoteWorktree)).toBe(true);
    expect(f.stdoutChunks).toEqual([]);
    expect(f.stderrChunks).toEqual([]);
  });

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
  });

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
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
  });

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
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
  });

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
  });

  test("rerun on merged+merge and pulled+pull returns landed without calling land or ioFor and idempotently drops origin branch", async () => {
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
    expect(f.ioForCalls).toEqual([]);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);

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
    expect(f.ioForCalls).toEqual([]);
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);

    await git(f.hostIo, f.remoteWorktree, ["push", "origin", `refs/heads/${f.lane.branch}:refs/heads/${f.lane.branch}`]);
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
    expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(true);
  });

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
  });

  test("conflicted copy manually deleted without git worktree prune restarts cleanly for merge and pull", async () => {
    for (const kind of /** @type {const} */ (["merge", "pull"])) {
      const f = await setupFixture({ handle: `del-${kind}`, branch: `feat/del-${kind}` });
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
        kind,
        hooks: false,
        land: async (wt) => {
          expect(existsSync(join(wt, "feature.txt"))).toBe(true);
          return "landed";
        },
      });
      expect(second).toEqual({ worktree: first.worktree, outcome: "landed" });
      const finalLane = await readLane(f.hostIo, f.remoteWorktree);
      expect(finalLane?.homecoming?.stage).toBe(kind === "merge" ? "merged" : "pulled");
      expect(await originBranchExists(f.localIo, f.bare, f.lane.branch)).toBe(false);
    }
  });

  test("hydrating crash recovery discards partial copy and respects createdBranch flag before restarting", async () => {
    const f1 = await setupFixture({ handle: "crash-new", branch: "feat/crash-new" });
    const copy1 = worktreePath(f1.localRepo, f1.lane.handle);
    await git(f1.localIo, f1.localRepo, ["branch", f1.lane.branch, f1.baseSha]);
    await worktreeAdd(f1.localIo, f1.localRepo, {
      path: copy1,
      branch: f1.lane.branch,
      createBranch: false,
    });
    const crashedLane1 = {
      ...f1.lane,
      homecoming: {
        stage: /** @type {const} */ ("hydrating"),
        head: f1.baseSha,
        local: copy1,
        createdBranch: true,
        createdOnOrigin: false,
      },
    };
    await writeLane(f1.hostIo, crashedLane1);

    const res1 = await comeHome(f1.context, crashedLane1, {
      kind: "merge",
      hooks: false,
      land: async (wt) => {
        expect(await readFile(join(wt, "feature.txt"), "utf8")).toBe("from remote\n");
        return "landed";
      },
    });
    expect(res1).toEqual({ worktree: copy1, outcome: "landed" });
    expect((await readLane(f1.hostIo, f1.remoteWorktree))?.homecoming?.stage).toBe("merged");

    const f2 = await setupFixture({
      handle: "crash-existing",
      branch: "feat/crash-existing",
      createLocalBranchAtBase: true,
    });
    const copy2 = worktreePath(f2.localRepo, f2.lane.handle);
    await worktreeAdd(f2.localIo, f2.localRepo, {
      path: copy2,
      branch: f2.lane.branch,
      createBranch: false,
    });
    const crashedLane2 = {
      ...f2.lane,
      homecoming: {
        stage: /** @type {const} */ ("hydrating"),
        head: f2.baseSha,
        local: copy2,
        createdBranch: false,
        createdOnOrigin: false,
      },
    };
    await writeLane(f2.hostIo, crashedLane2);

    const res2 = await comeHome(f2.context, crashedLane2, {
      kind: "pull",
      hooks: false,
      land: async (wt) => {
        expect(await readFile(join(wt, "feature.txt"), "utf8")).toBe("from remote\n");
        return "landed";
      },
    });
    expect(res2).toEqual({ worktree: copy2, outcome: "landed" });
    const final2 = await readLane(f2.hostIo, f2.remoteWorktree);
    expect(final2?.homecoming?.stage).toBe("pulled");
    expect(final2?.homecoming?.createdBranch).toBe(false);

    const f3 = await setupFixture({
      handle: "crash-origin",
      branch: "feat/crash-origin",
      pushBranchToOrigin: true,
    });
    const copy3 = worktreePath(f3.localRepo, f3.lane.handle);
    const crashedLane3 = {
      ...f3.lane,
      homecoming: {
        stage: /** @type {const} */ ("hydrating"),
        head: f3.headSha,
        local: copy3,
        createdBranch: false,
        createdOnOrigin: true,
      },
    };
    await writeLane(f3.hostIo, crashedLane3);

    const res3 = await comeHome(f3.context, crashedLane3, {
      kind: "merge",
      hooks: false,
      land: async () => "landed",
    });
    expect(res3).toEqual({ worktree: copy3, outcome: "landed" });
    expect(await originBranchExists(f3.localIo, f3.bare, f3.lane.branch)).toBe(false);
    const final3 = await readLane(f3.hostIo, f3.remoteWorktree);
    expect(final3?.homecoming?.stage).toBe("merged");
    expect(final3?.homecoming?.createdOnOrigin).toBe(true);
  });

  test("hydrating crash recovery falls back to rm -rf when stale copy has unregistered .git", async () => {
    const f = await setupFixture({ handle: "crash-unreg", branch: "feat/crash-unreg" });
    const copyPath = worktreePath(f.localRepo, f.lane.handle);
    await mkdir(join(copyPath, ".git"), { recursive: true });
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
  });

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
  });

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
  });

  test("failure writing hydrating stage before worktreeAdd rolls back created local and origin branches", async () => {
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
  });

  test("non-conflict error or invalid outcome from land on a fresh run rolls back copy, created branches, and host homecoming", async () => {
    const f1 = await setupFixture({ handle: "fail-throw", branch: "feat/fail-throw" });
    const err1 = await expectLaneError(() =>
      comeHome(f1.context, f1.lane, {
        kind: "merge",
        hooks: false,
        land: async () => {
          throw new LaneError("error", "merge strategy failed");
        },
      }),
    );
    expect(err1.message).toBe("merge strategy failed");
    expect(existsSync(worktreePath(f1.localRepo, f1.lane.handle))).toBe(false);
    expect(await localBranchExists(f1.localIo, f1.localRepo, f1.lane.branch)).toBe(false);
    expect(await originBranchExists(f1.localIo, f1.bare, f1.lane.branch)).toBe(false);
    expect((await readLane(f1.hostIo, f1.remoteWorktree))?.homecoming).toBeNull();

    const f2 = await setupFixture({ handle: "fail-outcome", branch: "feat/fail-outcome" });
    const err2 = await expectLaneError(() =>
      comeHome(f2.context, f2.lane, {
        kind: "pull",
        hooks: false,
        land: /** @type {any} */ (async () => "bogus"),
      }),
    );
    expect(err2.message).toContain("Invalid landing outcome");
    expect(existsSync(worktreePath(f2.localRepo, f2.lane.handle))).toBe(false);
    expect(await localBranchExists(f2.localIo, f2.localRepo, f2.lane.branch)).toBe(false);
    expect(await originBranchExists(f2.localIo, f2.bare, f2.lane.branch)).toBe(false);
    expect((await readLane(f2.hostIo, f2.remoteWorktree))?.homecoming).toBeNull();
  });

  test("refuses dirty host worktree via bringHome and leaves local copy absent", async () => {
    const f = await setupFixture();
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
    expect((await readLane(f.hostIo, f.remoteWorktree))?.homecoming).toBeNull();
  });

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
  });
});
