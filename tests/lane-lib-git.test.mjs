import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultContext, shellArgvFor } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { LaneError } from "../plugins/pstack/skills/lane/scripts/lib/errors.mjs";
import {
  abortMerge,
  branchDelete,
  branchExists,
  branchList,
  branchRename,
  bringHome,
  cloneIfMissing,
  currentBranch,
  defaultBranch,
  dropRemoteBranch,
  ensureForkRemote,
  ensurePushed,
  fetchRemote,
  gitCommonDir,
  gitDir,
  goneBranches,
  isClean,
  isHostLaneMerged,
  isMerged,
  isPathIgnored,
  isValidBranchName,
  listRemotes,
  localBranchExists,
  mainWorktreeRoot,
  mergeInWorktree,
  normalizeGitPath,
  parseForkBranchSpec,
  parseRemoteBranchSpec,
  parseRemoteProject,
  pruneWorktrees,
  rebaseOnto,
  remoteUrl,
  repoRoot,
  resetHard,
  resolveBase,
  resolveForkRemoteName,
  stashApply,
  stashPush,
  switchBranch,
  worktreeAdd,
  worktreeList,
  worktreeMove,
  worktreeRemove,
} from "../plugins/pstack/skills/lane/scripts/lib/git.mjs";
import {
  allLanes,
  assertFree,
  branchName,
  clonePath,
  deriveHandle,
  findLane,
  findTarget,
  forgetPointer,
  knownHandles,
  listLanes,
  listPointers,
  owningWorktree,
  PROJECT_PLACEHOLDER,
  projectOf,
  readLane,
  readSent,
  removePointer,
  requireLocal,
  requireLocalRef,
  resolveNameFromPath,
  sessionName,
  validateHandle,
  validateParentSession,
  worktreePath,
  writeLane,
  writePointer,
  writeSent,
} from "../plugins/pstack/skills/lane/scripts/lib/lanes.mjs";

const REMOTE_READ_SCRIPT =
  'const fs=require("node:fs");try{process.stdout.write(fs.readFileSync(process.argv[1],"utf8"))}catch(e){if(e&&e.code==="ENOENT")process.exit(44);process.stderr.write(String(e&&e.message||e));process.exit(1)}';

/** @type {string[]} */
const tempDirs = [];

async function makeTempDir(prefix = "lane-lib-git-") {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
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
 * @param {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io} io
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
 * @param {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io} io
 * @param {string} dir
 * @param {{ branch?: string, commit?: boolean }} [opts]
 */
async function initRepo(io, dir, opts = {}) {
  const branch = opts.branch ?? "main";
  const doCommit = opts.commit ?? true;
  await mkdir(dir, { recursive: true });
  await git(io, dir, ["init", "-b", branch]);
  await git(io, dir, ["config", "user.name", "Test Dev"]);
  await git(io, dir, ["config", "user.email", "dev@example.com"]);
  if (doCommit) {
    await writeFile(join(dir, "README.md"), "# demo\n", "utf8");
    await git(io, dir, ["add", "README.md"]);
    await git(io, dir, ["commit", "-m", "initial commit"]);
  }
  return normalizeGitPath(realpathSync(dir));
}

/**
 * @param {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io} io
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
 * @param {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io} io
 */
async function setupBareAndTwoClones(io) {
  const root = await makeTempDir("lane-bare-");
  const bareDir = join(root, "origin.git");
  const localDir = join(root, "local-repo");
  const hostDir = join(root, "host-repo");

  await mkdir(bareDir, { recursive: true });
  await git(io, bareDir, ["init", "--bare", "-b", "main"]);

  await git(io, null, ["clone", bareDir, localDir]);
  await git(io, localDir, ["config", "user.name", "Test Dev"]);
  await git(io, localDir, ["config", "user.email", "dev@example.com"]);
  await commitFile(io, localDir, "README.md", "v1\n", "initial commit");
  await git(io, localDir, ["push", "-u", "origin", "main"]);

  await git(io, null, ["clone", bareDir, hostDir]);
  await git(io, hostDir, ["config", "user.name", "Test Dev"]);
  await git(io, hostDir, ["config", "user.email", "dev@example.com"]);

  return {
    root: normalizeGitPath(realpathSync(root)),
    bare: normalizeGitPath(realpathSync(bareDir)),
    localRepo: normalizeGitPath(realpathSync(localDir)),
    hostRepo: normalizeGitPath(realpathSync(hostDir)),
  };
}

/**
 * @param {ReturnType<typeof createTestDriver>} driver
 * @param {string | null} host
 * @param {"macos" | "linux" | "windows"} [os]
 * @returns {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io}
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
 * @param {Partial<import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Lane> & { handle: string, project: string, worktree: string, branch: string }} overrides
 * @returns {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Lane}
 */
function makeLane(overrides) {
  return {
    host: "local",
    mux: "rex",
    base: "main",
    agent: "claude",
    session: null,
    launch: null,
    epoch: null,
    extraWindows: [],
    mode: "session",
    target: null,
    parentSession: null,
    headless: false,
    homecoming: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

/**
 * @param {() => Promise<unknown>} fn
 * @param {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").ErrorKind} kind
 * @param {string | RegExp} [msg]
 */
async function expectLaneError(fn, kind, msg) {
  let caught = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(LaneError);
  expect(/** @type {LaneError} */ (caught).kind).toBe(kind);
  if (typeof msg === "string") {
    expect(/** @type {LaneError} */ (caught).message).toBe(msg);
  } else if (msg instanceof RegExp) {
    expect(/** @type {LaneError} */ (caught).message).toMatch(msg);
  }
  return /** @type {LaneError} */ (caught);
}

/**
 * @param {() => unknown} fn
 * @param {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").ErrorKind} kind
 * @param {string | RegExp} [msg]
 */
function expectLaneErrorSync(fn, kind, msg) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(LaneError);
  expect(/** @type {LaneError} */ (caught).kind).toBe(kind);
  if (typeof msg === "string") {
    expect(/** @type {LaneError} */ (caught).message).toBe(msg);
  } else if (msg instanceof RegExp) {
    expect(/** @type {LaneError} */ (caught).message).toMatch(msg);
  }
  return /** @type {LaneError} */ (caught);
}

describe("git.mjs", () => {
  test("normalizeGitPath converts backslashes and strips trailing slashes while keeping roots", () => {
    expect(normalizeGitPath("C:\\work\\repo\\")).toBe("C:/work/repo");
    expect(normalizeGitPath("C:\\")).toBe("C:/");
    expect(normalizeGitPath("C:/")).toBe("C:/");
    expect(normalizeGitPath("/")).toBe("/");
    expect(normalizeGitPath("/a/b/c///")).toBe("/a/b/c");
    expect(normalizeGitPath("")).toBe("");
  });

  test("repoRoot, mainWorktreeRoot, gitDir, and gitCommonDir work from main, subdir, and linked worktree", async () => {
    const tmp = await makeTempDir();
    const io = defaultContext({ cwd: tmp }).local;
    const repo = await initRepo(io, join(tmp, "demo"));
    const sub = join(repo, "src", "nested");
    await mkdir(sub, { recursive: true });

    expect(await repoRoot(io, sub)).toBe(repo);
    expect(await mainWorktreeRoot(io, sub)).toBe(repo);
    expect(await gitDir(io, repo)).toBe(`${repo}/.git`);
    expect(await gitCommonDir(io, repo)).toBe(`${repo}/.git`);

    const wtDir = normalizeGitPath(join(tmp, "demo__worktrees", "feat-1"));
    await worktreeAdd(io, repo, { path: wtDir, branch: "feat-1", base: "main" });

    expect(await repoRoot(io, wtDir)).toBe(normalizeGitPath(realpathSync(wtDir)));
    expect(await mainWorktreeRoot(io, wtDir)).toBe(repo);
    expect(await gitDir(io, wtDir)).toContain(`${repo}/.git/worktrees/`);
    expect(await gitCommonDir(io, wtDir)).toBe(`${repo}/.git`);
  });

  test("defaultBranch handles origin/HEAD, main, master, no commits, and unknown default branch", async () => {
    const tmp = await makeTempDir();
    const io = defaultContext({ cwd: tmp }).local;

    const repoMain = await initRepo(io, join(tmp, "r-main"), { branch: "main" });
    expect(await defaultBranch(io, repoMain)).toBe("main");

    const repoMaster = await initRepo(io, join(tmp, "r-master"), { branch: "master" });
    expect(await defaultBranch(io, repoMaster)).toBe("master");

    const bareTrunk = join(tmp, "trunk.git");
    await mkdir(bareTrunk, { recursive: true });
    await git(io, bareTrunk, ["init", "--bare", "-b", "trunk"]);
    const cloneTrunk = join(tmp, "r-trunk");
    await git(io, null, ["clone", bareTrunk, cloneTrunk]);
    await git(io, cloneTrunk, ["config", "user.name", "Test Dev"]);
    await git(io, cloneTrunk, ["config", "user.email", "dev@example.com"]);
    await commitFile(io, cloneTrunk, "a.txt", "1\n", "init");
    await git(io, cloneTrunk, ["push", "-u", "origin", "trunk"]);
    await git(io, cloneTrunk, ["remote", "set-head", "origin", "trunk"]);
    expect(await defaultBranch(io, cloneTrunk)).toBe("trunk");

    const emptyRepo = await initRepo(io, join(tmp, "r-empty"), { branch: "dev", commit: false });
    await expectLaneError(
      () => defaultBranch(io, emptyRepo),
      "error",
      "The repository has no commits yet. Make an initial commit first, or set 'main_branch' in .lane.yaml.",
    );

    const customRepo = await initRepo(io, join(tmp, "r-custom"), { branch: "custom-only" });
    await expectLaneError(
      () => defaultBranch(io, customRepo),
      "error",
      "Could not determine the default branch (e.g., 'main' or 'master'). Set 'main_branch' in .lane.yaml.",
    );
  });

  test("resolveBase follows prBase > base > configBase > currentBranch, resolves auto, and refuses detached HEAD", async () => {
    const tmp = await makeTempDir();
    const io = defaultContext({ cwd: tmp }).local;
    const repo = await initRepo(io, join(tmp, "repo"), { branch: "main" });
    await git(io, repo, ["checkout", "-b", "topic"]);

    expect(await resolveBase(io, repo, { prBase: "release", base: "cli", configBase: "cfg" })).toBe("release");
    expect(await resolveBase(io, repo, { base: "cli", configBase: "cfg" })).toBe("cli");
    expect(await resolveBase(io, repo, { configBase: "cfg" })).toBe("cfg");
    expect(await resolveBase(io, repo, { base: "auto", mainBranch: "trunk" })).toBe("trunk");
    expect(await resolveBase(io, repo, { configBase: "auto" })).toBe("main");
    expect(await resolveBase(io, repo, { base: "   ", configBase: "  " })).toBe("topic");
    expect(await resolveBase(io, repo, {})).toBe("topic");

    const headSha = await git(io, repo, ["rev-parse", "HEAD"]);
    await git(io, repo, ["checkout", "--detach", headSha]);
    expect(await currentBranch(io, repo)).toBeNull();
    await expectLaneError(
      () => resolveBase(io, repo, {}),
      "error",
      "Cannot determine current branch (detached HEAD). Use --base to explicitly specify the starting point.",
    );
  });

  const legacyWorktreeList = Bun.spawnSync(["git", "worktree", "list", "--porcelain", "-z"]).exitCode === 129;
  test.skipIf(process.platform === "win32" || legacyWorktreeList)("worktreeList preserves newlines in paths", async () => {
    const tmp = await makeTempDir();
    const io = defaultContext().local;
    const repo = await initRepo(io, join(tmp, "repo"));
    const path = join(tmp, "linked\nworktree");
    await worktreeAdd(io, repo, { path, branch: "linked", base: "main" });
    const list = await worktreeList(io, repo);
    expect(list.find((wt) => wt.branch === "linked")?.path).toBe(normalizeGitPath(realpathSync(path)));
  });

  test("worktreeList reads legacy porcelain when Git rejects -z", async () => {
    const tmp = await makeTempDir();
    const local = defaultContext().local;
    const repo = await initRepo(local, join(tmp, "repo"));
    const path = join(tmp, "linked worktree");
    await worktreeAdd(local, repo, { path, branch: "topic", base: "main" });
    const legacy = {
      ...local,
      exec(argv, opts) {
        if (argv.includes("-z")) return Promise.resolve({ code: 129, stdout: "", stderr: "error: unknown switch 'z'" });
        return local.exec(argv, opts);
      },
    };
    const [main, linked] = await worktreeList(legacy, repo);
    expect(main).toMatchObject({ path: repo, branch: "main", isMain: true });
    expect(linked).toMatchObject({ path: normalizeGitPath(realpathSync(path)), branch: "topic", isMain: false });
  });

  test("worktreePath resolves relative directories within the UNC share", () => {
    for (const root of [String.raw`\\server\share\repo`, "//server/share/repo"]) {
      expect(worktreePath(root, "topic", { worktreeDir: "../lanes" })).toBe("//server/share/lanes/topic");
      expect(worktreePath(root, "topic", { worktreeDir: "../../lanes" })).toBe("//server/share/lanes/topic");
    }
  });

  test("worktreeList parses main, linked, detached, locked, and bare worktrees", async () => {
    const tmp = await makeTempDir();
    const io = defaultContext({ cwd: tmp }).local;
    const repo = await initRepo(io, join(tmp, "repo"), { branch: "main" });

    const wtLinked = normalizeGitPath(join(tmp, "wt-linked"));
    const wtDetached = normalizeGitPath(join(tmp, "wt-detached"));
    await worktreeAdd(io, repo, { path: wtLinked, branch: "feat-linked", base: "main" });
    await worktreeAdd(io, repo, { path: wtDetached, base: "main", createBranch: false });
    await git(io, repo, ["worktree", "lock", wtLinked]);

    const list = await worktreeList(io, repo);
    expect(list.length).toBe(3);
    expect(list[0].isMain).toBe(true);
    expect(list[0].branch).toBe("main");
    expect(list[0].bare).toBe(false);

    const linked = list.find((w) => w.branch === "feat-linked");
    expect(linked?.isMain).toBe(false);
    expect(linked?.locked).toBe(true);

    const detached = list.find((w) => w.detached);
    expect(detached?.branch).toBeNull();
    expect(detached?.isMain).toBe(false);

    const bareDir = join(tmp, "bare.git");
    await mkdir(bareDir, { recursive: true });
    await git(io, bareDir, ["init", "--bare", "-b", "main"]);
    const bareList = await worktreeList(io, bareDir);
    expect(bareList.length).toBe(1);
    expect(bareList[0].bare).toBe(true);
    expect(bareList[0].isMain).toBe(true);
  });

  test("worktreeAdd creates new or existing branch and unsets auto-upstream unless trackUpstream is true", async () => {
    const io = defaultContext().local;
    const { localRepo, root } = await setupBareAndTwoClones(io);

    await git(io, localRepo, ["checkout", "-b", "upstream-src"]);
    await commitFile(io, localRepo, "u.txt", "1\n", "upstream commit");
    await git(io, localRepo, ["push", "origin", "upstream-src"]);
    await git(io, localRepo, ["checkout", "main"]);
    await git(io, localRepo, ["branch", "-D", "upstream-src"]);
    await fetchRemote(io, localRepo, "origin");

    const wtNoTrack = join(root, "wt-no-track");
    await worktreeAdd(io, localRepo, {
      path: wtNoTrack,
      branch: "no-track-branch",
      base: "origin/upstream-src",
      createBranch: true,
    });
    const mergeCfg = await io.exec(
      ["git", "-C", localRepo, "config", "--get", "branch.no-track-branch.merge"],
      { env: { GIT_TERMINAL_PROMPT: "0" } },
    );
    expect(mergeCfg.code).not.toBe(0);

    const wtTrack = join(root, "wt-track");
    await worktreeAdd(io, localRepo, {
      path: wtTrack,
      branch: "tracked-branch",
      base: "origin/upstream-src",
      createBranch: true,
      trackUpstream: true,
    });
    const trackedCfg = await git(io, localRepo, ["config", "--get", "branch.tracked-branch.merge"]);
    expect(trackedCfg).toBe("refs/heads/upstream-src");

    await git(io, localRepo, ["branch", "pre-existing", "main"]);
    const wtExisting = join(root, "wt-existing");
    await worktreeAdd(io, localRepo, { path: wtExisting, branch: "pre-existing" });
    expect(await currentBranch(io, wtExisting)).toBe("pre-existing");

    const branches = await branchList(io, localRepo);
    expect(branches).toContain("no-track-branch");
    expect(branches).toContain("tracked-branch");
    expect(branches).toContain("pre-existing");
  });

  test("worktreeRemove refuses dirty without force and removes with force", async () => {
    const tmp = await makeTempDir();
    const io = defaultContext({ cwd: tmp }).local;
    const repo = await initRepo(io, join(tmp, "repo"));
    const wt = join(tmp, "wt-dirty");
    await worktreeAdd(io, repo, { path: wt, branch: "dirty-wt", base: "main" });
    await writeFile(join(wt, "untracked.txt"), "hi\n", "utf8");

    await expectLaneError(() => worktreeRemove(io, repo, { path: wt, force: false }), "error");
    expect(existsSync(wt)).toBe(true);

    await worktreeRemove(io, repo, { path: wt, force: true });
    expect(existsSync(wt)).toBe(false);
  });

  test("branchDelete refuses unmerged without force and deletes with force", async () => {
    const tmp = await makeTempDir();
    const io = defaultContext({ cwd: tmp }).local;
    const repo = await initRepo(io, join(tmp, "repo"));
    await git(io, repo, ["checkout", "-b", "unmerged"]);
    await commitFile(io, repo, "feat.txt", "work\n", "unmerged work");
    await git(io, repo, ["checkout", "main"]);

    await expectLaneError(() => branchDelete(io, repo, { branch: "unmerged", force: false }), "error");
    expect(await localBranchExists(io, repo, "unmerged")).toBe(true);

    await branchDelete(io, repo, { branch: "unmerged", force: true });
    expect(await localBranchExists(io, repo, "unmerged")).toBe(false);
  });

  test("isMerged checks local branches and falls back to origin/<into>", async () => {
    const io = defaultContext().local;
    const { localRepo } = await setupBareAndTwoClones(io);

    await git(io, localRepo, ["checkout", "-b", "merged-br"]);
    await commitFile(io, localRepo, "m.txt", "1\n", "merged commit");
    await git(io, localRepo, ["checkout", "main"]);
    await mergeInWorktree(io, localRepo, "merged-br");
    await git(io, localRepo, ["push", "origin", "main"]);

    await git(io, localRepo, ["checkout", "-b", "unmerged-br"]);
    await commitFile(io, localRepo, "u.txt", "2\n", "unmerged commit");

    expect(await isMerged(io, localRepo, { branch: "merged-br", into: "main" })).toBe(true);
    expect(await isMerged(io, localRepo, { branch: "unmerged-br", into: "main" })).toBe(false);

    await git(io, localRepo, ["branch", "-D", "main"]);
    expect(await localBranchExists(io, localRepo, "main")).toBe(false);
    expect(await isMerged(io, localRepo, { branch: "merged-br", into: "main" })).toBe(true);
    expect(await isMerged(io, localRepo, { branch: "unmerged-br", into: "main" })).toBe(false);
  });

  test("isHostLaneMerged compares against refs/remotes/origin/<into> over stale local branch", async () => {
    const io = defaultContext().local;
    const tmp = await makeTempDir("lane-git-ismerged-origin-");
    const bare = join(tmp, "origin.git");
    const up = join(tmp, "up");
    const clone = join(tmp, "clone");
    await mkdir(bare, { recursive: true });
    await git(io, bare, ["init", "--bare", "-b", "main"]);
    await initRepo(io, up);
    await git(io, up, ["remote", "add", "origin", bare]);
    await git(io, up, ["push", "-u", "origin", "main"]);

    await git(io, tmp, ["clone", bare, "clone"]);
    await writeFile(join(up, "ahead.txt"), "ahead\n", "utf8");
    await git(io, up, ["add", "ahead.txt"]);
    await git(io, up, ["commit", "-m", "advance origin main"]);
    await git(io, up, ["push", "origin", "main"]);

    await git(io, clone, ["fetch", "origin", "refs/heads/main:refs/remotes/origin/main"]);
    await git(io, clone, ["branch", "from-origin", "refs/remotes/origin/main"]);

    expect(await isMerged(io, clone, { branch: "from-origin", into: "main" })).toBe(false);
    expect(
      await isHostLaneMerged(io, clone, { tip: "refs/heads/from-origin", base: "main" }),
    ).toBe(true);

    await git(io, up, ["branch", "literal", "main"]);
    await git(io, up, ["push", "origin", "literal"]);
    await git(io, up, ["checkout", "-b", "origin/literal"]);
    await writeFile(join(up, "lit.txt"), "literal\n", "utf8");
    await git(io, up, ["add", "lit.txt"]);
    await git(io, up, ["commit", "-m", "literal origin/ branch"]);
    await git(io, up, ["push", "origin", "origin/literal"]);
    await git(io, clone, ["fetch", "origin", "+refs/heads/literal:refs/remotes/origin/literal"]);
    await git(io, clone, ["fetch", "origin", "+refs/heads/origin/literal:refs/remotes/origin/origin/literal"]);
    await git(io, clone, ["branch", "on-literal", "refs/remotes/origin/origin/literal"]);

    expect(
      await isHostLaneMerged(io, clone, { tip: "refs/heads/on-literal", base: "origin/literal" }),
    ).toBe(true);
  });

  test("isClean detects clean, staged, unstaged, untracked, mixed, and skips rename source starting with '?? '", async () => {
    const tmp = await makeTempDir();
    const io = defaultContext({ cwd: tmp }).local;
    const repo = await initRepo(io, join(tmp, "repo"));

    expect(await isClean(io, repo)).toEqual({ staged: [], unstaged: [], untracked: [] });

    const trickySource = "?? tricky.txt";
    await commitFile(io, repo, trickySource, "same content for rename detection\n", "add tricky file");
    await git(io, repo, ["mv", trickySource, "renamed.txt"]);

    await writeFile(join(repo, "README.md"), "# modified\n", "utf8");
    await writeFile(join(repo, "fresh.txt"), "new\n", "utf8");

    const status = await isClean(io, repo);
    expect(status.staged).toEqual(["renamed.txt"]);
    expect(status.unstaged).toEqual(["README.md"]);
    expect(status.untracked).toEqual(["fresh.txt"]);
    expect(status.untracked).not.toContain(trickySource);
  });

  test("ensurePushed validates origin presence, remote branch existence, local ahead, and origin/<branch>", async () => {
    const tmp = await makeTempDir();
    const io = defaultContext({ cwd: tmp }).local;

    const noOrigin = await initRepo(io, join(tmp, "no-origin"));
    await expectLaneError(() => ensurePushed(io, noOrigin, "main"), "error", /main/);

    const { localRepo } = await setupBareAndTwoClones(io);

    await ensurePushed(io, localRepo, "main");
    await ensurePushed(io, localRepo, "origin/main");

    await git(io, localRepo, ["checkout", "-b", "local-only"]);
    await commitFile(io, localRepo, "x.txt", "1\n", "local only");
    await expectLaneError(() => ensurePushed(io, localRepo, "local-only"), "error", /local-only/);

    await git(io, localRepo, ["push", "origin", "local-only"]);
    await ensurePushed(io, localRepo, "local-only");

    await commitFile(io, localRepo, "y.txt", "2\n", "ahead");
    await expectLaneError(() => ensurePushed(io, localRepo, "local-only"), "error", /local-only/);
  });

  test("cloneIfMissing clones missing repo, is idempotent, and refuses foreign repos or non-empty dirs", async () => {
    const io = defaultContext().local;
    const { bare, root } = await setupBareAndTwoClones(io);

    const target = join(root, "nested", "clones", "demo-repo");
    await cloneIfMissing(io, { path: target, project: "example-org/demo-repo", url: bare });
    expect(await currentBranch(io, target)).toBe("main");

    await cloneIfMissing(io, { path: target, project: "example-org/demo-repo", url: bare });

    const githubMatchDir = await initRepo(io, join(root, "gh-match"));
    await git(io, githubMatchDir, ["remote", "add", "origin", "https://github.com/example-org/demo-repo.git"]);
    await cloneIfMissing(io, { path: githubMatchDir, project: "example-org/demo-repo" });
    await expectLaneError(
      () => cloneIfMissing(io, { path: githubMatchDir, project: "example-org/wrong-repo" }),
      "error",
      /different repository/,
    );

    const otherBare = join(root, "other.git");
    await mkdir(otherBare, { recursive: true });
    await git(io, otherBare, ["init", "--bare", "-b", "main"]);
    await expectLaneError(
      () => cloneIfMissing(io, { path: target, project: "example-org/other-repo", url: otherBare }),
      "error",
      /different repository/,
    );

    const nonEmpty = join(root, "non-empty");
    await mkdir(nonEmpty, { recursive: true });
    await writeFile(join(nonEmpty, "notes.txt"), "hello\n", "utf8");
    await expectLaneError(
      () => cloneIfMissing(io, { path: nonEmpty, project: "example-org/demo-repo", url: bare }),
      "error",
      /not a git repository/,
    );

    await expectLaneError(
      () => cloneIfMissing(io, { path: join(root, "bad-proj"), project: "local-only-name" }),
      "error",
      /owner\/name/,
    );

    const filePath = join(root, "regular-file");
    await writeFile(filePath, "data\n", "utf8");
    await expectLaneError(
      () => cloneIfMissing(io, { path: filePath, project: "example-org/demo-repo", url: bare }),
      "error",
      /not a directory/,
    );
  });

  test("bringHome handles missing branch, fast-forward, diverged, checked-out, dirty, in-progress merge, and rerun convergence", async () => {
    const local = defaultContext().local;
    const driver = createTestDriver();
    const hostIo = ioFromTestDriver(driver, "linux-host");

    const { localRepo, hostRepo, root } = await setupBareAndTwoClones(local);

    const hostWt = join(root, "host-wt-feat");
    await worktreeAdd(hostIo, hostRepo, { path: hostWt, branch: "feat/home", base: "main" });
    const c1 = await commitFile(hostIo, hostWt, "work.txt", "step 1\n", "host commit 1");

    await writeFile(join(hostWt, "untracked-a.txt"), "dirty\n", "utf8");
    await writeFile(join(hostWt, "work.txt"), "edited\n", "utf8");
    await expectLaneError(
      () =>
        bringHome(hostIo, local, {
          hostWorktree: hostWt,
          localRepo,
          branch: "feat/home",
          handle: "feat-home",
          host: "linux-host",
        }),
      "error",
      /work\.txt[\s\S]*untracked-a\.txt|untracked-a\.txt[\s\S]*work\.txt/,
    );
    await rm(join(hostWt, "untracked-a.txt"));
    await resetHard(hostIo, hostWt, "HEAD");

    await git(hostIo, hostRepo, ["branch", "empty-merge-src", "main"]);
    const mergeEmptyWt = join(root, "host-wt-empty-src");
    await worktreeAdd(hostIo, hostRepo, { path: mergeEmptyWt, branch: "empty-merge-src" });
    await git(hostIo, mergeEmptyWt, ["commit", "--allow-empty", "-m", "empty side commit"]);
    await git(hostIo, hostWt, ["merge", "--no-commit", "--no-ff", "empty-merge-src"]);
    await expectLaneError(
      () =>
        bringHome(hostIo, local, {
          hostWorktree: hostWt,
          localRepo,
          branch: "feat/home",
          handle: "feat-home",
          host: "linux-host",
        }),
      "error",
      /in-progress merge/,
    );
    await abortMerge(hostIo, hostWt);
    await worktreeRemove(hostIo, hostRepo, { path: mergeEmptyWt, force: false });

    const r1 = await bringHome(hostIo, local, {
      hostWorktree: hostWt,
      localRepo,
      branch: "feat/home",
      handle: "feat-home",
      host: "linux-host",
    });
    expect(r1).toEqual({ created: true, head: c1, createdLocal: true });
    expect(await git(local, localRepo, ["rev-parse", "refs/heads/feat/home"])).toBe(c1);

    const r1Again = await bringHome(hostIo, local, {
      hostWorktree: hostWt,
      localRepo,
      branch: "feat/home",
      handle: "feat-home",
      host: "linux-host",
    });
    expect(r1Again).toEqual({ created: false, head: c1, createdLocal: false });

    const c2 = await commitFile(hostIo, hostWt, "work.txt", "step 2\n", "host commit 2");
    const r2 = await bringHome(hostIo, local, {
      hostWorktree: hostWt,
      localRepo,
      branch: "feat/home",
      handle: "feat-home",
      host: "linux-host",
    });
    expect(r2).toEqual({ created: false, head: c2, createdLocal: false });
    expect(await git(local, localRepo, ["rev-parse", "refs/heads/feat/home"])).toBe(c2);

    const localCheckedOutWt = join(root, "local-wt-home");
    await worktreeAdd(local, localRepo, { path: localCheckedOutWt, branch: "feat/home" });

    await expectLaneError(
      () =>
        bringHome(hostIo, local, {
          hostWorktree: hostWt,
          localRepo,
          branch: "feat/home",
          mode: "hydrate",
          handle: "feat-home",
          host: "linux-host",
        }),
      "error",
      "Branch 'feat/home' is checked out in a local worktree; remove that worktree first",
    );

    const keepSame = await bringHome(hostIo, local, {
      hostWorktree: hostWt,
      localRepo,
      branch: "feat/home",
      mode: "keepBranch",
      handle: "feat-home",
      host: "linux-host",
    });
    expect(keepSame).toEqual({ created: false, head: c2, createdLocal: false });

    await commitFile(hostIo, hostWt, "work.txt", "step 3\n", "host commit 3");
    await expectLaneError(
      () =>
        bringHome(hostIo, local, {
          hostWorktree: hostWt,
          localRepo,
          branch: "feat/home",
          mode: "hydrate",
          handle: "feat-home",
          host: "linux-host",
        }),
      "error",
      "Branch 'feat/home' is checked out in a local worktree; remove that worktree first",
    );
    await expectLaneError(
      () =>
        bringHome(hostIo, local, {
          hostWorktree: hostWt,
          localRepo,
          branch: "feat/home",
          mode: "keepBranch",
          handle: "feat-home",
          host: "linux-host",
        }),
      "error",
      "Branch 'feat/home' is checked out locally and behind 'feat-home' on 'linux-host'; nothing was removed",
    );

    await commitFile(local, localCheckedOutWt, "local-diverge.txt", "diverge\n", "local diverge");
    await worktreeRemove(local, localRepo, { path: localCheckedOutWt, force: false });

    await expectLaneError(
      () =>
        bringHome(hostIo, local, {
          hostWorktree: hostWt,
          localRepo,
          branch: "feat/home",
          mode: "hydrate",
          handle: "feat-home",
          host: "linux-host",
        }),
      "error",
      "Local branch 'feat/home' has commits that 'feat-home' on 'linux-host' lacks; rename or delete it, then try again",
    );
    await expectLaneError(
      () =>
        bringHome(hostIo, local, {
          hostWorktree: hostWt,
          localRepo,
          branch: "feat/home",
          mode: "keepBranch",
          handle: "feat-home",
          host: "linux-host",
        }),
      "error",
      "Local branch 'feat/home' has diverged from 'feat-home' on 'linux-host'; nothing was removed. Rename it, or pass --force to keep only the remote branch",
    );

    await dropRemoteBranch(local, localRepo, "feat/home");
    const lsAfter = await git(local, localRepo, ["ls-remote", "--heads", "origin", "refs/heads/feat/home"]);
    expect(lsAfter).toBe("");
    await dropRemoteBranch(local, localRepo, "feat/home");
  });

  test("helper git operations: move, rename, prune, valid names, spec parsers, remotes, gone, ignore, merge, rebase, stash", async () => {
    const io = defaultContext().local;
    const { localRepo, root } = await setupBareAndTwoClones(io);

    expect(parseForkBranchSpec("alice:feat-1")).toEqual({ owner: "alice", branch: "feat-1" });
    expect(parseForkBranchSpec("https://github.com/a/b")).toBeNull();
    expect(parseForkBranchSpec("git@github.com:a/b")).toBeNull();
    expect(parseRemoteBranchSpec("origin/feat/sub")).toEqual({ remote: "origin", branch: "feat/sub" });
    expect(parseRemoteBranchSpec("plain")).toBeNull();
    expect(parseRemoteProject("https://github.com/example-org/demo-repo.git")).toEqual({
      owner: "example-org",
      name: "demo-repo",
    });
    expect(parseRemoteProject("git@github.com:example-org/demo-repo.git")).toEqual({
      owner: "example-org",
      name: "demo-repo",
    });
    expect(parseRemoteProject("ssh://git@github.com/example-org/demo-repo")).toEqual({
      owner: "example-org",
      name: "demo-repo",
    });
    expect(parseRemoteProject("/tmp/local-bare.git")).toBeNull();
    expect(parseRemoteProject("file:///tmp/local-bare.git")).toBeNull();

    expect(await isValidBranchName(io, "feat/valid-1")).toBe(true);
    expect(await isValidBranchName(io, localRepo, "bad..name")).toBe(false);
    expect(await isValidBranchName(io, "-leading-dash")).toBe(false);

    const wt1 = join(root, "wt-a");
    const wt2 = join(root, "wt-b");
    await worktreeAdd(io, localRepo, { path: wt1, branch: "old-br", base: "main" });
    await worktreeMove(io, localRepo, wt1, wt2);
    expect(existsSync(wt2)).toBe(true);
    await branchRename(io, localRepo, "old-br", "new-br");
    expect(await currentBranch(io, wt2)).toBe("new-br");
    await rm(wt2, { recursive: true, force: true });
    await pruneWorktrees(io, localRepo);
    expect((await worktreeList(io, localRepo)).length).toBe(1);

    await git(io, localRepo, ["checkout", "-b", "ephemeral"]);
    await commitFile(io, localRepo, "e.txt", "1\n", "eph");
    await git(io, localRepo, ["push", "-u", "origin", "ephemeral"]);
    await git(io, localRepo, ["checkout", "main"]);
    await dropRemoteBranch(io, localRepo, "ephemeral");
    await fetchRemote(io, localRepo, "origin", { prune: true });
    expect(await goneBranches(io, localRepo)).toContain("ephemeral");

    await writeFile(join(localRepo, ".gitignore"), "*.log\n", "utf8");
    expect(await isPathIgnored(io, localRepo, "debug.log")).toBe(true);
    expect(await isPathIgnored(io, localRepo, "README.md")).toBe(false);
    await rm(join(localRepo, ".gitignore"));

    expect(await stashPush(io, localRepo)).toBeNull();
    await writeFile(join(localRepo, "README.md"), "stashed edit\n", "utf8");
    const stashSha = await stashPush(io, localRepo, { message: "wip" });
    expect(stashSha).toBeTruthy();
    expect((await isClean(io, localRepo)).unstaged).toEqual([]);
    await stashApply(io, localRepo, /** @type {string} */ (stashSha));
    expect((await isClean(io, localRepo)).unstaged).toEqual(["README.md"]);
    await resetHard(io, localRepo, "HEAD");

    await git(io, localRepo, ["checkout", "-b", "branch-a"]);
    await commitFile(io, localRepo, "conflict.txt", "from-a\n", "commit a");
    await switchBranch(io, localRepo, "main");
    await commitFile(io, localRepo, "conflict.txt", "from-main\n", "commit main");
    await expectLaneError(() => mergeInWorktree(io, localRepo, "branch-a"), "error");
    await abortMerge(io, localRepo);
    expect((await isClean(io, localRepo)).unstaged).toEqual([]);

    await git(io, localRepo, ["checkout", "-b", "rebase-me", "HEAD~1"]);
    await commitFile(io, localRepo, "other.txt", "ok\n", "other file");
    await rebaseOnto(io, localRepo, "main");
    expect(await branchExists(io, localRepo, "rebase-me")).toBe(true);

    const forkRepo = await initRepo(io, join(root, "fork-test"));
    await git(io, forkRepo, ["remote", "add", "origin", "https://github.com/example-org/demo-repo.git"]);
    expect(await listRemotes(io, forkRepo)).toEqual(["origin"]);
    expect(await resolveForkRemoteName(io, forkRepo, "example-org")).toBe("origin");
    expect(await resolveForkRemoteName(io, forkRepo, "contrib")).toBe("fork-contrib");
    expect(await ensureForkRemote(io, forkRepo, "contrib")).toBe("fork-contrib");
    expect(await remoteUrl(io, forkRepo, "fork-contrib")).toBe("https://github.com/contrib/demo-repo.git");
  });
});

describe("lanes.mjs", () => {
  test("readLane/writeLane and readSent/writeSent store separate files atomically and propagate transport errors", async () => {
    const tmp = await makeTempDir();
    const io = defaultContext({ cwd: tmp }).local;
    const repo = await initRepo(io, join(tmp, "repo"));
    const wt = join(tmp, "repo__worktrees", "feat-a");
    await worktreeAdd(io, repo, { path: wt, branch: "feat-a", base: "main" });
    const normWt = normalizeGitPath(realpathSync(wt));

    expect(await readLane(io, normWt)).toBeNull();
    expect(await readSent(io, normWt)).toBeNull();

    const lane = makeLane({
      handle: "feat-a",
      project: "example-org/demo-repo",
      worktree: normWt,
      branch: "feat-a",
      session: "sess-1",
    });
    await writeLane(io, lane);
    const sent = { at: "2026-01-01T00:01:00.000Z", state: /** @type {const} */ ("working"), changedAt: "2026-01-01T00:00:50.000Z" };
    await writeSent(io, normWt, sent);

    expect(await readLane(io, normWt)).toEqual(lane);
    expect(await readSent(io, normWt)).toEqual(sent);

    const sent2 = { at: "2026-01-01T00:02:00.000Z", state: /** @type {const} */ ("done"), changedAt: "2026-01-01T00:01:55.000Z" };
    await writeSent(io, normWt, sent2);
    expect(await readLane(io, normWt)).toEqual(lane);
    expect(await readSent(io, normWt)).toEqual(sent2);

    expect(await readLane(io, join(tmp, "does-not-exist"))).toBeNull();

    const driver = createTestDriver({ unreachableHosts: ["linux-host"] });
    const unreachableIo = ioFromTestDriver(driver, "linux-host");
    await expectLaneError(() => readLane(unreachableIo, normWt), "error", /unreachable/);
    await expectLaneError(() => readSent(unreachableIo, normWt), "error", /unreachable/);
  });

  test("listLanes returns records, record-less worktrees, and accurate foreign flags", async () => {
    const tmp = await makeTempDir();
    const io = defaultContext({ cwd: tmp }).local;
    const repo = await initRepo(io, join(tmp, "repo"));

    const wtOwn = join(tmp, "wt-own");
    const wtForeign = join(tmp, "wt-foreign");
    const wtBare = join(tmp, "wt-plain");
    await worktreeAdd(io, repo, { path: wtOwn, branch: "own-br", base: "main" });
    await worktreeAdd(io, repo, { path: wtForeign, branch: "foreign-br", base: "main" });
    await worktreeAdd(io, repo, { path: wtBare, branch: "plain-br", base: "main" });

    await writeLane(
      io,
      makeLane({
        handle: "own",
        project: "example-org/demo-repo",
        host: "local",
        worktree: normalizeGitPath(realpathSync(wtOwn)),
        branch: "own-br",
      }),
    );
    await writeLane(
      io,
      makeLane({
        handle: "other-machine",
        project: "example-org/demo-repo",
        host: "mac-host",
        worktree: normalizeGitPath(realpathSync(wtForeign)),
        branch: "foreign-br",
      }),
    );

    const localView = await listLanes(io, repo, { host: "local" });
    expect(localView.length).toBe(4);
    expect(localView.find((r) => r.branch === "own-br")?.foreign).toBe(false);
    expect(localView.find((r) => r.branch === "foreign-br")?.foreign).toBe(true);
    expect(localView.find((r) => r.branch === "plain-br")?.lane).toBeNull();
    expect(localView.find((r) => r.branch === "plain-br")?.foreign).toBe(false);

    const remoteView = await listLanes(io, repo, { host: "mac-host" });
    expect(remoteView.find((r) => r.branch === "foreign-br")?.foreign).toBe(false);
    expect(remoteView.find((r) => r.branch === "own-br")?.foreign).toBe(true);
  });

  test("pointer CRUD supports coexisting forgotten and live pointers across hosts and replacement on same host", async () => {
    const tmp = await makeTempDir();
    const stateDir = join(tmp, "state");
    const ctx = defaultContext({ cwd: tmp, dirs: { config: join(tmp, "cfg"), state: stateDir } });

    const laneHostA = makeLane({
      handle: "shared",
      project: "example-org/demo-repo",
      host: "linux-host",
      worktree: "/srv/projects/demo-repo__worktrees/shared",
      branch: "shared",
    });
    const laneHostB = makeLane({
      handle: "shared",
      project: "example-org/demo-repo",
      host: "mac-host",
      worktree: "/Users/dev/projects/demo-repo__worktrees/shared",
      branch: "shared",
    });

    await writePointer(ctx, laneHostA);
    await forgetPointer(ctx, laneHostA);
    await writePointer(ctx, laneHostB);

    const all = await listPointers(ctx);
    expect(all.length).toBe(2);
    const pA = all.find((p) => p.host === "linux-host");
    const pB = all.find((p) => p.host === "mac-host");
    expect(pA?.forgotten).toBe(true);
    expect(pB?.forgotten).toBeUndefined();

    await writePointer(ctx, laneHostA);
    const afterWrite = await listPointers(ctx);
    expect(afterWrite.find((p) => p.host === "linux-host")?.forgotten).toBeUndefined();
    expect(afterWrite.find((p) => p.host === "mac-host")).toBeDefined();

    await removePointer(ctx, laneHostB);
    const afterRemove = await listPointers(ctx);
    expect(afterRemove.length).toBe(1);
    expect(afterRemove[0].host).toBe("linux-host");
  });

  test("findLane resolves local, remote, session, branch, handle-over-branch, project:handle, cwd, stale/unreachable pointers, pulled/foreign/forgotten", async () => {
    const tmp = await makeTempDir();
    const stateDir = join(tmp, "state");
    const localIo = defaultContext({ cwd: tmp }).local;

    const repo = await initRepo(localIo, join(tmp, "custom-checkout"));
    await git(localIo, repo, ["remote", "add", "origin", "https://github.com/example-org/demo-repo.git"]);

    const wtAlpha = join(tmp, "custom-checkout__worktrees", "alpha");
    await worktreeAdd(localIo, repo, { path: wtAlpha, branch: "beta", base: "main" });
    const normWtAlpha = normalizeGitPath(realpathSync(wtAlpha));
    const laneAlpha = makeLane({
      handle: "alpha",
      project: "example-org/demo-repo",
      host: "local",
      worktree: normWtAlpha,
      branch: "beta",
      session: "sess-alpha",
      extraWindows: ["extra-win-1"],
    });
    await writeLane(localIo, laneAlpha);

    const wtPulled = join(tmp, "custom-checkout__worktrees", "pulled-one");
    await worktreeAdd(localIo, repo, { path: wtPulled, branch: "pulled-br", base: "main" });
    await writeLane(
      localIo,
      makeLane({
        handle: "pulled-one",
        project: "example-org/demo-repo",
        host: "local",
        worktree: normalizeGitPath(realpathSync(wtPulled)),
        branch: "pulled-br",
        homecoming: {
          stage: "pulled",
          head: "abc",
          local: "/tmp/local",
          createdBranch: false,
          createdOnOrigin: false,
        },
      }),
    );

    const wtForeign = join(tmp, "custom-checkout__worktrees", "foreign-one");
    await worktreeAdd(localIo, repo, { path: wtForeign, branch: "foreign-br", base: "main" });
    await writeLane(
      localIo,
      makeLane({
        handle: "foreign-one",
        project: "example-org/demo-repo",
        host: "mac-host",
        worktree: normalizeGitPath(realpathSync(wtForeign)),
        branch: "foreign-br",
      }),
    );

    const driver = createTestDriver();
    const remoteIo = ioFromTestDriver(driver, "linux-host");
    const remoteRepo = await initRepo(remoteIo, join(tmp, "remote-demo"));
    const wtBeta = join(tmp, "remote-demo__worktrees", "beta");
    await worktreeAdd(remoteIo, remoteRepo, { path: wtBeta, branch: "feat/beta-real", base: "main" });
    const normWtBeta = normalizeGitPath(realpathSync(wtBeta));
    const laneBeta = makeLane({
      handle: "beta",
      project: "example-org/demo-repo",
      host: "linux-host",
      worktree: normWtBeta,
      branch: "feat/beta-real",
      session: "linux-host:pane-42",
    });
    await writeLane(remoteIo, laneBeta);

    const otherRepo1 = await initRepo(remoteIo, join(tmp, "other-one"));
    const wtDup1 = join(tmp, "other-one__worktrees", "dup");
    await worktreeAdd(remoteIo, otherRepo1, { path: wtDup1, branch: "dup", base: "main" });
    const laneDup1 = makeLane({
      handle: "dup",
      project: "example-org/proj-one",
      host: "linux-host",
      worktree: normalizeGitPath(realpathSync(wtDup1)),
      branch: "dup",
    });
    await writeLane(remoteIo, laneDup1);

    const otherRepo2 = await initRepo(remoteIo, join(tmp, "other-two"));
    const wtDup2 = join(tmp, "other-two__worktrees", "dup");
    await worktreeAdd(remoteIo, otherRepo2, { path: wtDup2, branch: "dup", base: "main" });
    const laneDup2 = makeLane({
      handle: "dup",
      project: "example-org/proj-two",
      host: "linux-host",
      worktree: normalizeGitPath(realpathSync(wtDup2)),
      branch: "dup",
    });
    await writeLane(remoteIo, laneDup2);

    const ctx = defaultContext({
      cwd: repo,
      dirs: { config: join(tmp, "cfg"), state: stateDir },
      ioFor: async (host) => {
        if (host === "local") return ctx.local;
        return ioFromTestDriver(driver, host);
      },
    });

    await writePointer(ctx, laneAlpha);
    await writePointer(ctx, laneBeta);
    await writePointer(ctx, laneDup1);
    await writePointer(ctx, laneDup2);

    const forgottenLane = makeLane({
      handle: "ghost",
      project: "example-org/demo-repo",
      host: "linux-host",
      worktree: normWtBeta,
      branch: "ghost",
    });
    await writePointer(ctx, forgottenLane);
    await forgetPointer(ctx, forgottenLane);

    const stalePointerLane = makeLane({
      handle: "stale-one",
      project: "example-org/demo-repo",
      host: "linux-host",
      worktree: join(tmp, "gone-worktree"),
      branch: "stale-br",
    });
    await writePointer(ctx, stalePointerLane);

    let remoteCalls = 0;
    const countedCtx = defaultContext({
      cwd: repo,
      dirs: { config: join(tmp, "cfg"), state: stateDir },
      ioFor: async (host, mux) => {
        if (host !== "local") remoteCalls++;
        return ctx.ioFor(host, mux);
      },
    });
    expect((await findLane(countedCtx, "alpha")).handle).toBe("alpha");
    expect(remoteCalls).toBe(0);

    expect((await findLane(ctx, "beta")).handle).toBe("beta");
    expect((await findLane(ctx, "beta")).host).toBe("linux-host");

    expect((await findLane(ctx, "feat/beta-real")).handle).toBe("beta");

    expect((await findLane(ctx, "sess-alpha")).handle).toBe("alpha");
    expect((await findLane(ctx, "extra-win-1")).handle).toBe("alpha");
    expect((await findLane(ctx, "linux-host:pane-42")).handle).toBe("beta");

    expect((await findLane(ctx, "example-org/demo-repo:alpha")).handle).toBe("alpha");
    expect((await findLane(ctx, "demo-repo:alpha")).handle).toBe("alpha");
    expect((await findLane(ctx, "custom-checkout:alpha")).handle).toBe("alpha");

    await expectLaneError(() => findLane(ctx, "dup"), "ambiguous");
    expect((await findLane(ctx, "example-org/proj-one:dup")).project).toBe("example-org/proj-one");
    expect((await findLane(ctx, "proj-two:dup")).project).toBe("example-org/proj-two");

    const remainingPointers = await listPointers(ctx);
    expect(remainingPointers.some((p) => p.handle === "stale-one")).toBe(false);

    const offlineLane = makeLane({
      handle: "offline-keep",
      project: "example-org/demo-repo",
      host: "mac-host",
      worktree: join(tmp, "offline-wt"),
      branch: "offline-keep",
    });
    await writePointer(ctx, offlineLane);
    driver.setUnreachable("mac-host", true);
    await expectLaneError(() => findLane(ctx, "offline-keep"), "error", /mac-host/);
    await expectLaneError(() => findTarget(ctx, "offline-keep"), "error", /mac-host/);
    expect((await listPointers(ctx)).some((p) => p.handle === "offline-keep")).toBe(true);
    driver.setUnreachable("mac-host", false);
    await removePointer(ctx, offlineLane);

    await expectLaneError(() => findLane(ctx, "pulled-one"), "notFound");
    await expectLaneError(() => findLane(ctx, "foreign-one"), "notFound");
    await expectLaneError(() => findLane(ctx, "ghost"), "notFound");
    await expectLaneError(() => findLane(ctx, "no-such-lane"), "notFound");

    const subInAlpha = join(normWtAlpha, "nested", "dir");
    await mkdir(subInAlpha, { recursive: true });
    const subCtx = defaultContext({
      cwd: subInAlpha,
      dirs: { config: join(tmp, "cfg"), state: stateDir },
      ioFor: ctx.ioFor,
    });
    expect((await findLane(subCtx, null)).handle).toBe("alpha");
  }, 15000);

  test("findTarget resolves record-less worktrees, prefers linked over main on handle tie, and falls back to path name", async () => {
    const tmp = await makeTempDir();
    const stateDir = join(tmp, "state");
    const localIo = defaultContext({ cwd: tmp }).local;

    const repo = await initRepo(localIo, join(tmp, "demo"));
    const linkedTie = join(tmp, "demo__worktrees", "demo");
    await worktreeAdd(localIo, repo, { path: linkedTie, branch: "feat-tie", base: "main" });
    const normLinkedTie = normalizeGitPath(realpathSync(linkedTie));

    const ctx = defaultContext({
      cwd: repo,
      dirs: { config: join(tmp, "cfg"), state: stateDir },
    });

    const tied = await findTarget(ctx, "demo");
    expect(tied.lane).toBeNull();
    expect(tied.worktree).toBe(normLinkedTie);
    expect(tied.branch).toBe("feat-tie");

    const byMainBranch = await findTarget(ctx, "main");
    expect(byMainBranch.worktree).toBe(repo);
    expect(byMainBranch.lane).toBeNull();

    const byCwd = await findTarget(ctx, null);
    expect(byCwd.worktree).toBe(repo);
    expect(byCwd.lane).toBeNull();

    const laneTarget = makeLane({
      handle: "remote-fall",
      project: "example-org/demo",
      host: "local",
      worktree: normLinkedTie,
      branch: "feat-tie",
    });
    await writeLane(localIo, laneTarget);
    await writePointer(ctx, laneTarget);

    const unregisteredSub = join(tmp, "elsewhere__worktrees", "remote-fall", "deep");
    await mkdir(unregisteredSub, { recursive: true });
    const fallbackCtx = defaultContext({
      cwd: unregisteredSub,
      dirs: { config: join(tmp, "cfg"), state: stateDir },
    });
    const fallbackTarget = await findTarget(fallbackCtx, null);
    expect(fallbackTarget.lane?.handle).toBe("remote-fall");
  });

  test("allLanes, knownHandles, and assertFree handle multi-host, unreachable hosts, pulled, and forgotten pointers", async () => {
    const tmp = await makeTempDir();
    const stateDir = join(tmp, "state");
    const driver = createTestDriver();
    const localIo = defaultContext({ cwd: tmp }).local;
    const remoteIo = ioFromTestDriver(driver, "linux-host");

    const repo = await initRepo(localIo, join(tmp, "repo"));
    await git(localIo, repo, ["remote", "add", "origin", "https://github.com/example-org/demo-repo.git"]);

    const wtLocal = join(tmp, "repo__worktrees", "loc-1");
    await worktreeAdd(localIo, repo, { path: wtLocal, branch: "loc-br", base: "main" });
    const laneLocal = makeLane({
      handle: "loc-1",
      project: "example-org/demo-repo",
      host: "local",
      worktree: normalizeGitPath(realpathSync(wtLocal)),
      branch: "loc-br",
    });
    await writeLane(localIo, laneLocal);

    const remoteRepo = await initRepo(remoteIo, join(tmp, "remote-repo"));
    const wtRemote = join(tmp, "remote-repo__worktrees", "rem-1");
    await worktreeAdd(remoteIo, remoteRepo, { path: wtRemote, branch: "rem-br", base: "main" });
    const laneRemote = makeLane({
      handle: "rem-1",
      project: "example-org/demo-repo",
      host: "linux-host",
      worktree: normalizeGitPath(realpathSync(wtRemote)),
      branch: "rem-br",
    });
    await writeLane(remoteIo, laneRemote);

    const wtPulled = join(tmp, "remote-repo__worktrees", "pulled-rem");
    await worktreeAdd(remoteIo, remoteRepo, { path: wtPulled, branch: "pulled-rem-br", base: "main" });
    const lanePulled = makeLane({
      handle: "pulled-rem",
      project: "example-org/demo-repo",
      host: "linux-host",
      worktree: normalizeGitPath(realpathSync(wtPulled)),
      branch: "pulled-rem-br",
      homecoming: {
        stage: "pulled",
        head: "abc",
        local: "/tmp/x",
        createdBranch: false,
        createdOnOrigin: false,
      },
    });
    await writeLane(remoteIo, lanePulled);

    const wtUnreach = join(tmp, "unreach-wt");
    const laneUnreach = makeLane({
      handle: "offline-h",
      project: "example-org/demo-repo",
      host: "mac-host",
      worktree: wtUnreach,
      branch: "offline-br",
    });

    const laneForgotten = makeLane({
      handle: "old-free",
      project: "example-org/demo-repo",
      host: "mac-host",
      worktree: join(tmp, "forgotten-wt"),
      branch: "old-free-br",
    });

    driver.setUnreachable("mac-host", true);

    const ctx = defaultContext({
      cwd: repo,
      dirs: { config: join(tmp, "cfg"), state: stateDir },
      ioFor: async (host) => {
        if (host === "local") return ctx.local;
        return ioFromTestDriver(driver, host);
      },
    });

    await writePointer(ctx, laneRemote);
    await writePointer(ctx, lanePulled);
    await writePointer(ctx, laneUnreach);
    await writePointer(ctx, laneForgotten);
    await forgetPointer(ctx, laneForgotten);

    const listed = await allLanes(ctx, { project: "example-org/demo-repo" });
    expect(listed.lanes.map((l) => l.handle).sort()).toEqual(["loc-1", "rem-1"]);
    expect(listed.unreachable).toEqual(["mac-host"]);
    expect((await listPointers(ctx)).some((p) => p.handle === "offline-h")).toBe(true);

    const withPulled = await allLanes(ctx, { project: "example-org/demo-repo", pulled: true });
    expect(withPulled.lanes.map((l) => l.handle).sort()).toEqual(["loc-1", "pulled-rem", "rem-1"]);

    const emptyProj = await allLanes(ctx, { project: "example-org/other" });
    expect(emptyProj.lanes).toEqual([]);

    const spyCtx = defaultContext({
      cwd: repo,
      dirs: { config: join(tmp, "cfg"), state: stateDir },
      ioFor: async () => {
        throw new Error("ioFor must not be called by knownHandles");
      },
    });
    const handles = await knownHandles(spyCtx);
    expect(handles).toEqual(["loc-1", "offline-h", "pulled-rem", "rem-1"]);
    expect(handles).not.toContain("old-free");

    await expectLaneError(
      () => assertFree(ctx, { project: "example-org/demo-repo", handle: "rem-1" }),
      "error",
      /rem-1/,
    );
    await expectLaneError(
      () => assertFree(ctx, { project: "example-org/demo-repo", handle: "fresh", branch: "rem-br" }),
      "error",
      /rem-br/,
    );
    await expectLaneError(
      () => assertFree(ctx, { project: "example-org/demo-repo", handle: "offline-h" }),
      "error",
      /offline-h/,
    );

    await assertFree(ctx, { project: "example-org/demo-repo", handle: "brand-new" });
    await assertFree(ctx, { project: "example-org/demo-repo", handle: "pulled-rem", branch: "pulled-rem-br" });
    await assertFree(ctx, { project: "example-org/demo-repo", handle: "old-free", branch: "old-free-br" });
  });

  test("requireLocal and requireLocalRef throw exact refusal messages", () => {
    const localLane = makeLane({
      handle: "feat",
      project: "example-org/demo-repo",
      host: "local",
      worktree: "/tmp/wt",
      branch: "feat",
    });
    expect(() => requireLocal(localLane, "rename")).not.toThrow();

    const remoteLane = { ...localLane, host: "linux-host" };
    expectLaneErrorSync(
      () => requireLocal(remoteLane, "rename"),
      "error",
      "'feat' is a remote workspace on 'linux-host'; `lane rename` does not support remote workspaces yet",
    );

    expectLaneErrorSync(
      () => requireLocalRef("linux-host:pane-1", "path"),
      "error",
      "'linux-host:pane-1' is the pane of a remote agent; `lane path` takes a local worktree or session reference",
    );
  });

  test("projectOf resolves HTTPS origin, SSH origin, local fallback, bare .git, and hidden .bare", async () => {
    const tmp = await makeTempDir();
    const io = defaultContext({ cwd: tmp }).local;

    const rHttps = await initRepo(io, join(tmp, "checkout-a"));
    await git(io, rHttps, ["remote", "add", "origin", "https://github.com/example-org/demo-repo.git"]);
    expect(await projectOf(io, rHttps)).toBe("example-org/demo-repo");

    const rSsh = await initRepo(io, join(tmp, "checkout-b"));
    await git(io, rSsh, ["remote", "add", "origin", "git@github.com:example-org/ssh-repo.git"]);
    expect(await projectOf(io, rSsh)).toBe("example-org/ssh-repo");

    const rLocal = await initRepo(io, join(tmp, "plain-local-repo"));
    expect(await projectOf(io, rLocal)).toBe("plain-local-repo");

    const bareNamed = join(tmp, "bare-app.git");
    await mkdir(bareNamed, { recursive: true });
    await git(io, bareNamed, ["init", "--bare", "-b", "main"]);
    expect(await projectOf(io, bareNamed)).toBe("bare-app");

    const hiddenBare = join(tmp, "hidden-app", ".bare");
    await mkdir(hiddenBare, { recursive: true });
    await git(io, hiddenBare, ["init", "--bare", "-b", "main"]);
    expect(await projectOf(io, hiddenBare)).toBe("hidden-app");
  });

  test("pure naming rules: clonePath, deriveHandle, validateHandle, validateParentSession, branchName, worktreePath, sessionName, owningWorktree, resolveNameFromPath", () => {
    expect(PROJECT_PLACEHOLDER).toBe("{project}");

    expect(clonePath({ os: "linux", projects: "/srv/projects/" }, "example-org/demo-repo")).toBe(
      "/srv/projects/demo-repo",
    );
    expect(clonePath({ os: "windows", projects: "C:\\work\\repos\\" }, "standalone")).toBe(
      "C:/work/repos/standalone",
    );

    expect(deriveHandle("feat/User_Auth")).toBe("feat-user-auth");
    expect(deriveHandle("feat/User_Auth/", { naming: "basename" })).toBe("user-auth");
    expect(deriveHandle("feat/login", { naming: "basename", prefix: "WIP_" })).toBe("wip-login");
    expect(
      deriveHandle("feat/login", { name: "Custom Name!", naming: "basename", prefix: "ignored-" }),
    ).toBe("custom-name");
    expect(deriveHandle("Café/Über_Straße")).toBe("cafe-uber-strasse");
    expectLaneErrorSync(() => deriveHandle("---"), "error", "Handle cannot be empty");
    expectLaneErrorSync(() => deriveHandle("", { name: "   " }), "error", "Handle cannot be empty");

    expectLaneErrorSync(() => validateHandle(""), "error", "Handle cannot be empty");
    expectLaneErrorSync(() => validateHandle("../bad"), "error", "Handle cannot contain path traversal");
    expectLaneErrorSync(() => validateHandle("/abs"), "error", "Handle cannot contain path traversal");
    expectLaneErrorSync(() => validateHandle("a b"), "error", "Handle cannot contain whitespace");

    expect(validateParentSession("my-session:1")).toBe("my-session:1");
    expectLaneErrorSync(() => validateParentSession("   "), "error", "Parent session cannot be empty");
    expectLaneErrorSync(
      () => validateParentSession("bad\nsess"),
      "error",
      "Parent session cannot contain control characters",
    );

    expect(branchName("feat/Keep_Case")).toBe("feat/Keep_Case");
    expectLaneErrorSync(() => branchName("   "), "error", "Branch name cannot be empty");
    expect(branchName("alice:fix/bug")).toBe("alice-fix/bug");
    expect(branchName("origin/feat/remote", { remotes: ["origin"] })).toBe("feat/remote");
    expect(branchName("feat/not-a-remote", { remotes: ["origin"] })).toBe("feat/not-a-remote");
    expect(branchName("feat/x", { agent: "Claude Code", foreachValue: "Item 1", num: 2 })).toBe(
      "feat/x-claude-code-item-1-2",
    );

    expect(worktreePath("/repos/demo", "feat-a")).toBe("/repos/demo__worktrees/feat-a");
    expect(
      worktreePath("/repos/demo", "feat-a", {
        worktreeDir: "~/wt/{project}",
        home: "/home/dev",
      }),
    ).toBe("/home/dev/wt/demo/feat-a");
    expect(
      worktreePath("/repos/demo", "feat-a", {
        worktreeDir: "../shared-wt/{project}/./sub",
      }),
    ).toBe("/repos/shared-wt/demo/sub/feat-a");
    expect(
      worktreePath("/repos/demo", "feat-a", {
        worktreeDir: "~other/wt",
        home: "/home/dev",
      }),
    ).toBe("/repos/demo/~other/wt/feat-a");

    expectLaneErrorSync(
      () => worktreePath("/repos/demo", "feat-a", { worktreeDir: "/tmp/{project" }),
      "error",
      "worktree_dir: unterminated '{' in template '/tmp/{project'",
    );
    expectLaneErrorSync(
      () => worktreePath("/repos/demo", "feat-a", { worktreeDir: "/tmp/{branch}" }),
      "error",
      "worktree_dir: unknown placeholder '{branch}' in '/tmp/{branch}' (only '{project}' is supported)",
    );
    expectLaneErrorSync(
      () => worktreePath("/repos/demo", "../escape"),
      "error",
      "Handle cannot contain path traversal",
    );

    expect(sessionName("lane:", "feat-a")).toBe("lane:feat-a");
    expect(sessionName("", "feat-a")).toBe("feat-a");

    const wts = [{ path: "/repos/demo" }, { path: "/repos/demo/nested-wt" }];
    expect(owningWorktree("/repos/demo/nested-wt/src", wts)?.path).toBe("/repos/demo/nested-wt");
    expect(owningWorktree("/repos/demo-other/src", wts)).toBeNull();

    expect(resolveNameFromPath("/work/demo__worktrees/feat-x/src/lib")).toBe("feat-x");
    expect(resolveNameFromPath("/work/plain-dir")).toBe("plain-dir");
  });

  test("ensurePushed accepts unfetched origin-ahead base and commit-ish bases, and refuses refs/tags when only a branch exists", async () => {
    const io = defaultContext().local;
    const { localRepo, hostRepo } = await setupBareAndTwoClones(io);

    await commitFile(io, hostRepo, "teammate.txt", "remote ahead\n", "teammate commit");
    await git(io, hostRepo, ["push", "origin", "main"]);

    await ensurePushed(io, localRepo, "main");

    await git(io, localRepo, ["fetch", "origin"]);
    await git(io, localRepo, ["merge", "--ff-only", "origin/main"]);
    const prevSha = await git(io, localRepo, ["rev-parse", "HEAD~1"]);
    await ensurePushed(io, localRepo, prevSha);
    await ensurePushed(io, localRepo, "HEAD~1");

    await git(io, localRepo, ["branch", "release"]);
    await git(io, localRepo, ["push", "origin", "refs/heads/release"]);
    await git(io, localRepo, ["tag", "release"]);
    await expectLaneError(() => ensurePushed(io, localRepo, "refs/tags/release"), "error", /refs\/tags\/release/);
  });

  test("ensurePushed checks the tag behind a relative base on origin", async () => {
    const io = defaultContext().local;
    const { localRepo } = await setupBareAndTwoClones(io);
    await commitFile(io, localRepo, "release.txt", "release\n", "release");
    await git(io, localRepo, ["tag", "-am", "release", "v1.0"]);
    await git(io, localRepo, ["push", "origin", "main", "refs/tags/v1.0"]);
    await git(io, localRepo, ["remote", "set-head", "origin", "--auto"]);
    for (const ref of ["v1.0", "v1.0~1", "main~1", "refs/tags/v1.0^", "origin/main~1", "origin/HEAD", "origin~1", "origin/HEAD~1"]) {
      await ensurePushed(io, localRepo, ref);
    }
    await git(io, localRepo, ["tag", "local-tag"]);
    await expectLaneError(() => ensurePushed(io, localRepo, "local-tag~1"), "error", /local-tag~1/);
    await git(io, localRepo, ["branch", "local-tag"]);
    await expectLaneError(() => ensurePushed(io, localRepo, "local-tag"), "error", /local-tag/);
    const unpushed = await commitFile(io, localRepo, "next.txt", "next\n", "next");
    await expectLaneError(() => ensurePushed(io, localRepo, unpushed), "error", /not pushed/);
    await expectLaneError(() => ensurePushed(io, localRepo, "v1.0~9"), "error", /v1\.0~9/);
    await git(io, localRepo, ["tag", "-f", "v1.0"]);
    await expectLaneError(() => ensurePushed(io, localRepo, "v1.0~1"), "error", /v1\.0~1/);
  });

  test("ensurePushed follows the tag when a branch and tag share a base name", async () => {
    const io = defaultContext().local;
    const { localRepo } = await setupBareAndTwoClones(io);
    await git(io, localRepo, ["branch", "release"]);
    await git(io, localRepo, ["push", "origin", "refs/heads/release"]);
    await commitFile(io, localRepo, "release.txt", "one\n", "first release");
    await git(io, localRepo, ["tag", "release"]);
    await ensurePushed(io, localRepo, "release@{0}");
    await expectLaneError(() => ensurePushed(io, localRepo, "release~1"), "error", /release~1/);

    await commitFile(io, localRepo, "release.txt", "two\n", "second release");
    await git(io, localRepo, ["tag", "-f", "release"]);
    await git(io, localRepo, ["push", "origin", "refs/tags/release"]);
    await ensurePushed(io, localRepo, "release~1");
  });

  test("ensurePushed checks the tracking remote behind reflog selectors", async () => {
    const io = defaultContext().local;
    const { localRepo, bare } = await setupBareAndTwoClones(io);
    await commitFile(io, localRepo, "next.txt", "next\n", "next");
    await git(io, localRepo, ["push", "origin", "main"]);
    await git(io, localRepo, ["remote", "add", "upstream", bare]);
    await git(io, localRepo, ["fetch", "upstream"]);
    await git(io, localRepo, ["branch", "--track", "tracks-up", "upstream/main"]);

    for (const ref of ["main@{u}", "main@{upstream}", "main@{push}", "origin/main@{0}~1"]) {
      await ensurePushed(io, localRepo, ref);
    }
    for (const ref of ["upstream/main@{0}", "remotes/upstream/main@{0}", "upstream/main@{0}~1", "tracks-up@{u}"]) {
      await expectLaneError(() => ensurePushed(io, localRepo, ref), "error", /tracks another remote/);
    }
    await git(io, localRepo, ["tag", "upstream/main"]);
    await expectLaneError(() => ensurePushed(io, localRepo, "upstream/main@{0}"), "error", /tracks another remote/);
  });

  test("ensurePushed checks the previous checkout and its configured upstream", async () => {
    const io = defaultContext().local;
    const { localRepo, bare } = await setupBareAndTwoClones(io);
    await git(io, localRepo, ["remote", "add", "upstream", bare]);
    await git(io, localRepo, ["fetch", "upstream"]);
    await git(io, localRepo, ["switch", "-c", "local-only", "--track", "upstream/main"]);
    await git(io, localRepo, ["switch", "main"]);

    for (const ref of ["@{-1}@{u}", "@{-1}@{upstream}"]) {
      await expectLaneError(() => ensurePushed(io, localRepo, ref), "error", /tracks another remote/);
    }
    await expectLaneError(() => ensurePushed(io, localRepo, "@{-1}"), "error", /not pushed/);
  });

  test("ensurePushed rejects another remote's tracking refs at a pushed commit", async () => {
    const io = defaultContext().local;
    const { localRepo, bare } = await setupBareAndTwoClones(io);
    await git(io, localRepo, ["remote", "add", "upstream", bare]);
    await git(io, localRepo, ["fetch", "upstream"]);
    for (const ref of ["upstream/main", "refs/remotes/upstream/main", "upstream/main^0"]) {
      await expectLaneError(() => ensurePushed(io, localRepo, ref), "error", /upstream\/main/);
    }
  });

  test("isMerged does not let a same-named tag shadow an unmerged local branch", async () => {
    const tmp = await makeTempDir();
    const io = defaultContext({ cwd: tmp }).local;
    const repo = await initRepo(io, join(tmp, "repo"));
    await git(io, repo, ["tag", "topic"]);
    await git(io, repo, ["checkout", "-b", "topic"]);
    await commitFile(io, repo, "topic.txt", "unmerged\n", "unmerged topic");

    expect(await isMerged(io, repo, { branch: "topic", into: "main" })).toBe(false);
  });

  test("cloneIfMissing accepts GitHub HTTPS, SCP, SSH alias, ssh.github.com:443, and www.github.com origins, and refuses different owner/name", async () => {
    const tmp = await makeTempDir();
    const io = defaultContext({ cwd: tmp }).local;
    const target = await initRepo(io, join(tmp, "demo-repo"));
    await git(io, target, ["remote", "add", "origin", "https://github.com/example-org/demo-repo.git"]);

    for (const originUrl of [
      "https://github.com/example-org/demo-repo.git",
      "git@github.com:example-org/demo-repo.git",
      "git@github-work:example-org/demo-repo.git",
      "ssh://git@ssh.github.com:443/example-org/demo-repo.git",
      "https://www.github.com/example-org/demo-repo.git",
    ]) {
      await git(io, target, ["remote", "set-url", "origin", originUrl]);
      await cloneIfMissing(io, { path: target, project: "example-org/demo-repo" });
    }

    await git(io, target, ["remote", "set-url", "origin", "https://github.com/other-org/demo-repo.git"]);
    await expectLaneError(
      () => cloneIfMissing(io, { path: target, project: "example-org/demo-repo" }),
      "error",
      /different repository/,
    );
  });

  test("bringHome retains origin branch ownership on retry after a rejected rollback", async () => {
    const local = defaultContext().local;
    const { bare, localRepo, hostRepo, root } = await setupBareAndTwoClones(local);
    await git(local, hostRepo, ["switch", "-c", "topic"]);
    const head = await commitFile(local, hostRepo, "topic.txt", "work\n", "topic");
    const opts = { hostWorktree: hostRepo, localRepo, branch: "topic" };
    await git(local, bare, ["config", "receive.denyDeletes", "true"]);
    await git(local, localRepo, ["remote", "set-url", "origin", join(root, "missing.git")]);

    await expectLaneError(() => bringHome(local, local, opts), "error", /rollback/i);
    expect(await git(local, bare, ["rev-parse", "refs/heads/topic"])).toBe(head);
    const otherOrigin = join(root, "other.git");
    await git(local, root, ["clone", "--bare", bare, otherOrigin]);
    await git(local, hostRepo, ["remote", "set-url", "origin", otherOrigin]);
    await git(local, localRepo, ["remote", "set-url", "origin", otherOrigin]);
    expect(await bringHome(local, local, opts)).toEqual({ created: false, head, createdLocal: true });
    await git(local, hostRepo, ["remote", "set-url", "origin", bare]);
    await git(local, localRepo, ["remote", "set-url", "origin", bare]);
    expect(await bringHome(local, local, opts)).toEqual({ created: true, head, createdLocal: false });
    expect(await bringHome(local, local, opts)).toEqual({ created: false, head, createdLocal: false });
  });

  test.each(["unchanged", "intermediate", "host tip"])("bringHome retry checks ownership when origin is %s at push", async (originTip) => {
    const local = defaultContext().local;
    const { bare, localRepo, hostRepo, root } = await setupBareAndTwoClones(local);
    await git(local, hostRepo, ["switch", "-c", "topic"]);
    const opts = { hostWorktree: hostRepo, localRepo, branch: "topic" };
    await git(local, bare, ["config", "receive.denyDeletes", "true"]);
    await git(local, localRepo, ["remote", "set-url", "origin", join(root, "missing.git")]);
    await expectLaneError(() => bringHome(local, local, opts), "error", /rollback/i);
    await git(local, localRepo, ["remote", "set-url", "origin", bare]);

    const intermediate = await commitFile(local, hostRepo, "topic.txt", "intermediate\n", "intermediate");
    const head = await commitFile(local, hostRepo, "topic.txt", "tip\n", "tip");
    await git(local, hostRepo, ["config", "core.abbrev", "8"]);
    await git(local, localRepo, ["fetch", hostRepo, "topic"]);
    const racingHost = {
      ...local,
      async exec(argv, execOpts) {
        if (argv.includes("core.abbrev=no")) {
          return { code: 128, stdout: "", stderr: "fatal: bad numeric config value 'no' for 'core.abbrev': invalid unit" };
        }
        if (argv.includes("push") && originTip !== "unchanged") {
          const otherTip = originTip === "intermediate" ? intermediate : head;
          await git(local, localRepo, ["push", "origin", `${otherTip}:refs/heads/topic`]);
        }
        return local.exec(argv, execOpts);
      },
    };
    expect(await bringHome(racingHost, local, opts)).toEqual({ created: originTip === "unchanged", head, createdLocal: true });
    expect(await git(local, bare, ["rev-parse", "topic"])).toBe(head);
    expect(await git(local, localRepo, ["rev-parse", "topic"])).toBe(head);
  });

  test("bringHome rolls back a new branch and reports a rejected tag from the same push", async () => {
    const local = defaultContext().local;
    const { bare, localRepo, hostRepo } = await setupBareAndTwoClones(local);
    await git(local, hostRepo, ["switch", "-c", "topic"]);
    const head = await commitFile(local, hostRepo, "topic.txt", "tip\n", "tip");
    await git(local, hostRepo, ["tag", "-am", "release", "release", "main"]);
    await git(local, hostRepo, ["config", "push.followTags", "true"]);
    const hook = join(bare, "hooks", "update");
    await writeFile(hook, '#!/bin/sh\ntest "$1" != refs/tags/release\n');
    await chmod(hook, 0o755);

    const opts = { hostWorktree: hostRepo, localRepo, branch: "topic" };
    const failure = await expectLaneError(() => bringHome(local, local, opts), "error", /git push/);
    expect(await git(local, bare, ["branch", "--list", "topic"])).toBe("");
    expect(failure.message).toMatch(/refs\/tags\/release.*\[remote rejected\].*hook declined/);
    expect(failure.message).not.toMatch(/rollback failed/i);
    expect(await git(local, hostRepo, ["for-each-ref", "--format=%(refname)", "refs/worktree/lane-bring-home/"])).toBe("");

    await git(local, localRepo, ["fetch", hostRepo, "topic"]);
    await git(local, localRepo, ["push", "origin", `${head}:refs/heads/topic`]);
    expect(await bringHome(local, local, opts)).toEqual({ created: false, head, createdLocal: true });
  });

  test("bringHome pushes the inspected commit when the host branch advances before push", async () => {
    const local = defaultContext().local;
    const { bare, localRepo, hostRepo } = await setupBareAndTwoClones(local);
    await git(local, hostRepo, ["switch", "-c", "topic"]);
    const head = await commitFile(local, hostRepo, "topic.txt", "one\n", "first");
    const advancingHost = {
      ...local,
      async exec(argv, opts) {
        if (argv.includes("push")) {
          await commitFile(local, hostRepo, "topic.txt", "two\n", "second");
        }
        return local.exec(argv, opts);
      },
    };
    const result = await bringHome(advancingHost, local, { hostWorktree: hostRepo, localRepo, branch: "topic" });
    expect(result).toEqual({ created: true, head, createdLocal: true });
    expect(await git(local, bare, ["rev-parse", "refs/heads/topic"])).toBe(head);
    expect(await git(local, hostRepo, ["rev-parse", "HEAD"])).not.toBe(head);
  });

  test("overlapping bringHome calls hand off origin ownership only once", async () => {
    const local = defaultContext().local;
    const { localRepo, hostRepo } = await setupBareAndTwoClones(local);
    await git(local, hostRepo, ["switch", "-c", "topic"]);
    const opts = { hostWorktree: hostRepo, localRepo, branch: "topic" };
    let overlapping;
    const interleaved = {
      ...local,
      async exec(argv, execOpts) {
        if (argv.includes("fetch")) overlapping = await bringHome(local, local, opts);
        return local.exec(argv, execOpts);
      },
    };
    expect((await bringHome(local, interleaved, opts)).created).toBe(true);
    expect(overlapping?.created).toBe(false);
  });

  test("bringHome refuses wrong checked-out branch, refuses before pushing on local conflict, rolls back on fetch failure, protects paused rebase, and avoids FETCH_HEAD races", async () => {
    const local = defaultContext().local;
    const driver = createTestDriver();
    const hostIo = ioFromTestDriver(driver, "linux-host");

    const { bare, localRepo, hostRepo, root } = await setupBareAndTwoClones(local);
    const hostWt = join(root, "host-topic");
    await worktreeAdd(hostIo, hostRepo, { path: hostWt, branch: "topic", base: "main" });
    const topicHead = await commitFile(hostIo, hostWt, "topic.txt", "topic\n", "topic commit");

    await git(hostIo, hostWt, ["checkout", "-b", "scratch", "main"]);
    await commitFile(hostIo, hostWt, "scratch.txt", "scratch\n", "scratch commit");
    await expectLaneError(
      () => bringHome(hostIo, local, { hostWorktree: hostWt, localRepo, branch: "topic" }),
      "error",
      /scratch/,
    );
    expect(await git(local, bare, ["branch", "--list", "topic"])).toBe("");
    await git(hostIo, hostWt, ["checkout", "topic"]);

    await git(local, localRepo, ["branch", "topic", "main"]);
    const divWt = join(root, "local-div");
    await worktreeAdd(local, localRepo, { path: divWt, branch: "topic" });
    await commitFile(local, divWt, "div.txt", "div\n", "local diverge");
    await worktreeRemove(local, localRepo, { path: divWt, force: false });

    await expectLaneError(
      () => bringHome(hostIo, local, { hostWorktree: hostWt, localRepo, branch: "topic", mode: "keepBranch", handle: "topic", host: "linux-host" }),
      "error",
      /has diverged/,
    );
    expect(await git(local, bare, ["branch", "--list", "topic"])).toBe("");
    await git(local, localRepo, ["branch", "-D", "topic"]);

    await git(local, localRepo, ["remote", "set-url", "origin", join(root, "missing-origin.git")]);
    await expectLaneError(
      () => bringHome(hostIo, local, { hostWorktree: hostWt, localRepo, branch: "topic" }),
      "error",
    );
    expect(await git(local, bare, ["branch", "--list", "topic"])).toBe("");
    await git(local, localRepo, ["remote", "set-url", "origin", bare]);

    const retried = await bringHome(hostIo, local, { hostWorktree: hostWt, localRepo, branch: "topic" });
    expect(retried).toEqual({ created: true, head: topicHead, createdLocal: true });
    await dropRemoteBranch(local, localRepo, "topic");

    const rebWt = join(root, "local-rebase");
    await worktreeAdd(local, localRepo, { path: rebWt, branch: "topic" });
    await commitFile(hostIo, hostWt, "README.md", "host conflict\n", "host edit");
    await commitFile(hostIo, hostWt, "more.txt", "more\n", "host more");
    await commitFile(local, localRepo, "README.md", "main conflict\n", "main edit");
    await commitFile(local, rebWt, "README.md", "local conflict\n", "local conflict edit");
    const pausedRebase = await local.exec(["git", "-C", rebWt, "rebase", "main"], { env: { GIT_TERMINAL_PROMPT: "0" } });
    expect(pausedRebase.code).not.toBe(0);
    await expectLaneError(
      () => bringHome(hostIo, local, { hostWorktree: hostWt, localRepo, branch: "topic", mode: "hydrate" }),
      "error",
      /checked out in a local worktree/,
    );
    await local.exec(["git", "-C", rebWt, "rebase", "--abort"], { env: { GIT_TERMINAL_PROMPT: "0" } });
    await worktreeRemove(local, localRepo, { path: rebWt, force: true });
    await git(local, localRepo, ["branch", "-D", "topic"]);

    const hostWt2 = join(root, "host-second");
    await worktreeAdd(hostIo, hostRepo, { path: hostWt2, branch: "second", base: "main" });
    const secondHead = await commitFile(hostIo, hostWt2, "second.txt", "second\n", "second commit");
    const hostTopicLatest = await git(hostIo, hostWt, ["rev-parse", "refs/heads/topic"]);
    const interleavedLocal = {
      ...local,
      async exec(argv, execOpts) {
        const res = await local.exec(argv, execOpts);
        if (argv.includes("fetch") && argv.some((a) => a.includes("refs/heads/topic")) && res.code === 0) {
          const other = await bringHome(hostIo, local, { hostWorktree: hostWt2, localRepo, branch: "second" });
          expect(other.head).toBe(secondHead);
        }
        return res;
      },
    };
    const firstRes = await bringHome(hostIo, interleavedLocal, { hostWorktree: hostWt, localRepo, branch: "topic" });
    expect(firstRes.head).toBe(hostTopicLatest);
    expect(await git(local, localRepo, ["rev-parse", "refs/heads/topic"])).toBe(hostTopicLatest);
    expect(await git(local, localRepo, ["rev-parse", "refs/heads/second"])).toBe(secondHead);
  }, 15000);

  test("assertFree refuses claimed branch on unreachable host, findLane resolves directory-name:handle globally and rejects stale project pointers, allLanes isolates driver failures, transient git error keeps pointer, and forgetPointer propagates write failure", async () => {
    const tmp = await makeTempDir();
    const stateDir = join(tmp, "state");
    const driverRex = createTestDriver({ id: "rex" });
    const driverTuios = createTestDriver({ id: "tuios" });
    const localIo = defaultContext({ cwd: tmp }).local;
    const rexIo = ioFromTestDriver(driverRex, "linux-host");
    const tuiosIo = ioFromTestDriver(driverTuios, "linux-host");

    const checkoutRepo = await initRepo(localIo, join(tmp, "renamed-checkout"));
    await git(localIo, checkoutRepo, ["remote", "add", "origin", "https://github.com/example-org/orig-repo.git"]);
    const wtLocal = join(tmp, "standalone-wt");
    await worktreeAdd(localIo, checkoutRepo, { path: wtLocal, branch: "local-br", base: "main" });
    const normWtLocal = normalizeGitPath(realpathSync(wtLocal));
    const localLane = makeLane({
      handle: "alias-lane",
      project: "example-org/orig-repo",
      host: "local",
      worktree: normWtLocal,
      branch: "local-br",
    });
    await writeLane(localIo, localLane);

    const hostRepo = await initRepo(rexIo, join(tmp, "host-repo"));
    const wtAlpha = join(tmp, "host-wt-alpha");
    const wtBeta = join(tmp, "host-wt-beta");
    await worktreeAdd(rexIo, hostRepo, { path: wtAlpha, branch: "offline-branch", base: "main" });
    await worktreeAdd(tuiosIo, hostRepo, { path: wtBeta, branch: "online-branch", base: "main" });
    const normWtAlpha = normalizeGitPath(realpathSync(wtAlpha));
    const normWtBeta = normalizeGitPath(realpathSync(wtBeta));

    const alphaLane = makeLane({
      handle: "alpha-rem",
      project: "example-org/orig-repo",
      host: "linux-host",
      mux: "rex",
      worktree: normWtAlpha,
      branch: "offline-branch",
    });
    const betaLane = makeLane({
      handle: "beta-rem",
      project: "example-org/orig-repo",
      host: "linux-host",
      mux: "tuios",
      worktree: normWtBeta,
      branch: "online-branch",
    });
    await writeLane(rexIo, alphaLane);
    await writeLane(tuiosIo, betaLane);

    const ctxOutside = defaultContext({
      cwd: tmp,
      dirs: { config: join(tmp, "cfg"), state: stateDir },
      ioFor: async (host, mux) => {
        if (host === "local") return localIo;
        return mux === "tuios" ? tuiosIo : rexIo;
      },
    });
    await writePointer(ctxOutside, localLane);
    await writePointer(ctxOutside, alphaLane);
    await writePointer(ctxOutside, betaLane);

    expect((await findLane(ctxOutside, "renamed-checkout:alias-lane")).handle).toBe("alias-lane");

    const staleOldProject = { ...betaLane, project: "former-org/old-repo" };
    await writePointer(ctxOutside, staleOldProject);
    await expectLaneError(() => findLane(ctxOutside, "former-org/old-repo:beta-rem"), "notFound");
    await removePointer(ctxOutside, staleOldProject);

    driverRex.setUnreachable("linux-host", true);
    const mixed = await allLanes(ctxOutside, { project: "example-org/orig-repo" });
    expect(mixed.lanes.map((l) => l.handle)).toContain("beta-rem");
    expect(mixed.unreachable).toContain("linux-host");

    await expectLaneError(
      () => assertFree(ctxOutside, { project: "example-org/orig-repo", handle: "other-handle", branch: "offline-branch" }),
      "error",
      /offline-branch/,
    );
    driverRex.setUnreachable("linux-host", false);

    const adminDir = await gitDir(tuiosIo, normWtBeta);
    const asideDir = join(tmp, "admin-aside");
    await rename(adminDir, asideDir);
    try {
      await allLanes(ctxOutside, { project: "example-org/orig-repo" });
      expect((await listPointers(ctxOutside)).some((p) => p.handle === "beta-rem")).toBe(true);
    } finally {
      await rename(asideDir, adminDir);
    }
    expect((await findLane(ctxOutside, "beta-rem")).handle).toBe("beta-rem");

    const pointersDirPath = join(stateDir, "pointers");
    await chmod(pointersDirPath, 0o500);
    try {
      const canWrite = await writeFile(join(pointersDirPath, "probe"), "x").then(
        () => true,
        () => false,
      );
      if (!canWrite) {
        await expectLaneError(
          () => forgetPointer(ctxOutside, { project: alphaLane.project, handle: alphaLane.handle, host: alphaLane.host }),
          "error",
        );
      }
    } finally {
      await chmod(pointersDirPath, 0o700);
    }
  }, 15000);

  test("ensurePushed rejects unpushed local branch or tag even when its commit is on origin/main", async () => {
    const io = defaultContext().local;
    const { localRepo } = await setupBareAndTwoClones(io);

    await git(io, localRepo, ["branch", "unpushed-at-main", "main"]);
    await expectLaneError(
      () => ensurePushed(io, localRepo, "unpushed-at-main"),
      "error",
      /Ref 'unpushed-at-main' is not pushed to origin; push 'unpushed-at-main' first/,
    );

    await git(io, localRepo, ["tag", "v-local-only", "main"]);
    await expectLaneError(
      () => ensurePushed(io, localRepo, "v-local-only"),
      "error",
      /Ref 'v-local-only' is not pushed to origin; push 'v-local-only' first/,
    );

    const headSha = await git(io, localRepo, ["rev-parse", "main"]);
    await ensurePushed(io, localRepo, headSha);
  });

  test("lookup misses return notFound when an unrelated host is offline, and current-project offline branch blocks cross-project fallback", async () => {
    const tmp = await makeTempDir();
    const stateDir = join(tmp, "state");
    const driver = createTestDriver();
    const localIo = defaultContext({ cwd: tmp }).local;
    const onlineIo = ioFromTestDriver(driver, "online-host");
    const offlineIo = ioFromTestDriver(driver, "offline-host");

    const repoA = await initRepo(localIo, join(tmp, "proj-a"));
    await git(localIo, repoA, ["remote", "add", "origin", "https://github.com/example-org/proj-a.git"]);

    const remoteA = await initRepo(offlineIo, join(tmp, "remote-proj-a"));
    const wtOffline = join(tmp, "remote-proj-a__worktrees", "off-lane");
    await worktreeAdd(offlineIo, remoteA, { path: wtOffline, branch: "shared-branch", base: "main" });
    const offlineLane = makeLane({
      handle: "off-lane",
      project: "example-org/proj-a",
      host: "offline-host",
      worktree: normalizeGitPath(realpathSync(wtOffline)),
      branch: "shared-branch",
    });
    await writeLane(offlineIo, offlineLane);

    const remoteB = await initRepo(onlineIo, join(tmp, "remote-proj-b"));
    const wtOnlineB = join(tmp, "remote-proj-b__worktrees", "other-lane");
    await worktreeAdd(onlineIo, remoteB, { path: wtOnlineB, branch: "shared-branch", base: "main" });
    const onlineLaneB = makeLane({
      handle: "other-lane",
      project: "example-org/proj-b",
      host: "online-host",
      worktree: normalizeGitPath(realpathSync(wtOnlineB)),
      branch: "shared-branch",
    });
    await writeLane(onlineIo, onlineLaneB);

    const ctxInA = defaultContext({
      cwd: repoA,
      dirs: { config: join(tmp, "cfg"), state: stateDir },
      ioFor: async (host) => (host === "local" ? localIo : ioFromTestDriver(driver, host)),
    });
    await writePointer(ctxInA, offlineLane);
    await writePointer(ctxInA, onlineLaneB);

    driver.setUnreachable("offline-host", true);

    await expectLaneError(() => findLane(ctxInA, "does-not-exist"), "notFound");
    await expectLaneError(() => findTarget(ctxInA, "does-not-exist"), "notFound");
    await expectLaneError(() => findLane(ctxInA, "other-proj:missing"), "notFound");
    await expectLaneError(() => findLane(ctxInA, "proj-a:missing"), "notFound");

    await expectLaneError(() => findLane(ctxInA, "shared-branch"), "error", /offline-host/);
    await expectLaneError(() => findLane(ctxInA, "proj-a:shared-branch"), "error", /offline-host/);
    await expectLaneError(() => findLane(ctxInA, "off-lane"), "error", /offline-host/);

    expect((await findLane(ctxInA, "other-lane")).project).toBe("example-org/proj-b");
  }, 15000);

  test("qualified lookups refuse an offline handle before a reachable branch", async () => {
    const tmp = await makeTempDir();
    const io = defaultContext().local;
    const checkout = await initRepo(io, join(tmp, "checkout"), { branch: "topic" });
    const project = "example-org/sample";
    await git(io, checkout, ["remote", "add", "origin", `https://github.com/${project}.git`]);
    const localLane = makeLane({ handle: "main", branch: "topic", project, worktree: checkout });
    await writeLane(io, localLane);
    const driver = createTestDriver();
    const host = "linux-host";
    const hostIo = ioFromTestDriver(driver, host);
    const remote = makeLane({
      handle: "topic", branch: "main", project, host,
      worktree: await initRepo(hostIo, join(tmp, "remote")), session: "pane-reference",
    });
    await writeLane(hostIo, remote);
    const ctx = defaultContext({
      cwd: checkout, dirs: { state: join(tmp, "state"), config: join(tmp, "cfg") },
      ioFor: async (name) => name === "local" ? io : hostIo,
    });
    await writePointer(ctx, localLane);
    await writePointer(ctx, remote);
    expect((await findLane(ctx, remote.session)).handle).toBe("topic");
    driver.setUnreachable(host, true);
    await expectLaneError(() => findLane(ctx, remote.session), "notFound");
    await expectLaneError(() => findTarget(ctx, remote.session), "notFound");
    for (const cwd of [checkout, tmp]) {
      expect((await findLane({ ...ctx, cwd }, `${project}:main`)).worktree).toBe(checkout);
      expect((await findTarget({ ...ctx, cwd }, "sample:main")).worktree).toBe(checkout);
      for (const selector of [`${project}:topic`, "sample:topic"]) {
        for (const lookup of [findLane, findTarget]) {
          await expectLaneError(() => lookup({ ...ctx, cwd }, selector), "error", /Cannot reach.*linux-host/);
        }
      }
    }
  }, 15000);

  test("a host outage cannot resolve an ambiguous handle or branch across projects", async () => {
    const tmp = await makeTempDir();
    const io = defaultContext().local;
    const driver = createTestDriver();
    const hostIo = ioFromTestDriver(driver, "linux-host");
    const ctx = defaultContext({
      cwd: tmp, dirs: { state: join(tmp, "state"), config: join(tmp, "cfg") },
      ioFor: async (host) => host === "local" ? io : hostIo,
    });
    for (const [host, project, boundIo] of [["local", "first", io], ["linux-host", "second", hostIo]]) {
      const worktree = await initRepo(boundIo, join(tmp, project), { branch: "shared-branch" });
      const lane = makeLane({ handle: "shared-handle", branch: "shared-branch", project, host, worktree });
      await writeLane(boundIo, lane);
      await writePointer(ctx, lane);
    }
    for (const selector of ["shared-handle", "shared-branch"]) {
      await expectLaneError(() => findLane(ctx, selector), "ambiguous");
    }
    driver.setUnreachable("linux-host", true);
    for (const selector of ["shared-handle", "shared-branch"]) {
      for (const lookup of [findLane, findTarget]) {
        await expectLaneError(() => lookup(ctx, selector), "error", /Cannot reach.*linux-host/);
      }
    }
  }, 15000);

  test("a symlink to a worktree keeps its pointer through a transient git failure", async () => {
    const tmp = await makeTempDir();
    const ctx = defaultContext({ cwd: tmp, dirs: { state: join(tmp, "state"), config: join(tmp, "cfg") } });
    const repo = await initRepo(ctx.local, join(tmp, "repo"));
    const worktree = join(tmp, "linked-dir");
    await symlink(repo, worktree, "junction");
    const lane = makeLane({ handle: "topic", branch: "main", project: "repo", worktree });
    await writeLane(ctx.local, lane);
    await writePointer(ctx, lane);
    await rename(join(repo, ".git"), join(tmp, "admin"));
    await allLanes(ctx);
    expect((await listPointers(ctx)).map((p) => p.handle)).toContain("topic");
    await rename(join(tmp, "admin"), join(repo, ".git"));
    expect((await findLane(ctx, "topic")).worktree).toBe(worktree);
  });

  test("a pulled lane keeps its local handle and branch when the old host goes offline", async () => {
    const tmp = await makeTempDir();
    const driver = createTestDriver();
    const localIo = defaultContext().local;
    const ctx = defaultContext({
      cwd: tmp, dirs: { state: join(tmp, "state"), config: join(tmp, "cfg") },
      ioFor: async (host) => host === "local" ? localIo : ioFromTestDriver(driver, host),
    });
    const project = "example-org/sample";
    const branch = "feat/foo";
    const checkout = await initRepo(ctx.local, join(tmp, "checkout"), { branch });
    const second = await initRepo(ctx.local, join(tmp, "second"));
    for (const repo of [checkout, second]) {
      await git(ctx.local, repo, ["remote", "add", "origin", `https://github.com/${project}.git`]);
    }
    const local = makeLane({ project, handle: "feat-foo", branch, worktree: checkout });
    const hostIo = ioFromTestDriver(driver, "linux-host");
    const pulled = {
      ...local, host: "linux-host", worktree: await initRepo(hostIo, join(tmp, "host-checkout"), { branch }),
      homecoming: { stage: "pulled", head: "abc", local: checkout, createdBranch: true, createdOnOrigin: false },
    };
    await writeLane(ctx.local, local);
    await writeLane(hostIo, pulled);
    await writePointer(ctx, local);
    await writePointer(ctx, pulled);
    driver.setUnreachable(pulled.host, true);
    const selectors = [local.handle, branch].flatMap((name) => [name, `sample:${name}`, `${project}:${name}`]);
    for (const cwd of [checkout, tmp, second]) {
      for (const name of selectors) {
        for (const lookup of [findLane, findTarget]) {
          expect((await lookup({ ...ctx, cwd }, name)).worktree).toBe(checkout);
        }
      }
    }
  });

  test("a looping worktree link drops only its stale pointer", async () => {
    const tmp = await makeTempDir();
    const ctx = defaultContext({ cwd: tmp, dirs: { state: join(tmp, "state"), config: join(tmp, "cfg") } });
    for (const project of ["alpha", "beta"]) {
      const worktree = await initRepo(ctx.local, join(tmp, project));
      const lane = makeLane({ project, worktree, handle: project, branch: "main" });
      await writeLane(ctx.local, lane);
      await writePointer(ctx, lane);
    }
    const loop = join(tmp, "alpha");
    await rename(loop, join(tmp, "moved"));
    await symlink(loop, loop, "junction");
    const { lanes, unreachable } = await allLanes(ctx);
    expect(unreachable).toEqual([]);
    expect(lanes.map((lane) => lane.handle)).toEqual(["beta"]);
    expect((await listPointers(ctx)).map((p) => p.handle)).toEqual(["beta"]);
  });

  test.each(["shared-branch", "untracked"])("current-project lookup refuses offline peers for %s", async (selector) => {
    const tmp = await makeTempDir();
    const driver = createTestDriver();
    const local = defaultContext().local;
    const checkout = await initRepo(local, join(tmp, "project"));
    const ctx = defaultContext({
      cwd: checkout, dirs: { state: join(tmp, "state"), config: join(tmp, "cfg") },
      ioFor: async (host) => host === "local" ? local : ioFromTestDriver(driver, host),
    });
    const hosts = selector === "untracked" ? ["linux-host"] : ["macos-host", "linux-host"];
    if (selector === "untracked") {
      await worktreeAdd(local, checkout, { path: join(tmp, selector), branch: "local-branch", base: "main" });
    }
    for (const host of hosts) {
      const io = ioFromTestDriver(driver, host);
      const worktree = await initRepo(io, join(tmp, host), { branch: "shared-branch" });
      const lane = makeLane({
        project: "project", branch: "shared-branch", host, worktree,
        handle: selector === "untracked" ? selector : `lane-${host}`,
      });
      await writeLane(io, lane);
      await writePointer(ctx, lane);
    }
    const lookups = selector === "untracked" ? [findTarget] : [findLane, findTarget];
    for (const lookup of lookups) await expectLaneError(() => lookup(ctx, selector), "ambiguous");
    driver.setUnreachable("linux-host", true);
    for (const lookup of lookups) await expectLaneError(() => lookup(ctx, selector), "error", /Cannot reach.*linux-host/);
  });

  test("an outside pointer stays unbound while one of two recorded checkouts has a Git failure", async () => {
    const tmp = await makeTempDir();
    const ctx = defaultContext({ cwd: tmp, dirs: { state: join(tmp, "state"), config: join(tmp, "cfg") } });
    const project = "example-org/sample";
    const lane = (handle) => makeLane({
      handle, project, branch: handle, host: "linux-host", worktree: join(tmp, "remote", handle),
    });
    for (const name of ["alpha", "beta"]) {
      const cwd = await initRepo(ctx.local, join(tmp, name));
      await git(ctx.local, cwd, ["remote", "add", "origin", `https://github.com/${project}.git`]);
      await writePointer({ ...ctx, cwd }, lane(name));
    }
    await rename(join(tmp, "beta", ".git"), join(tmp, "saved-git"));
    await writePointer(ctx, lane("third"));
    const pointer = (await listPointers(ctx)).find((p) => p.handle === "third");
    expect(pointer).toBeDefined();
    expect(pointer.repoDir).toBeUndefined();
    expect(pointer.controllerRoot).toBeUndefined();
  });

  test.each(["standalone", "nested"])("a transient controller Git failure preserves the %s checkout alias across outside updates", async (layout) => {
    const tmp = await makeTempDir();
    const driver = createTestDriver();
    const local = defaultContext().local;
    const hostIo = ioFromTestDriver(driver, "linux-host");
    const ctx = defaultContext({
      cwd: tmp, dirs: { state: join(tmp, "state"), config: join(tmp, "cfg") },
      ioFor: async (host) => host === "local" ? local : hostIo,
    });
    const parent = join(tmp, "first");
    if (layout === "nested") await initRepo(local, parent);
    const first = await initRepo(local, join(parent, "checkout"));
    await git(local, first, ["remote", "add", "origin", "https://github.com/example-org/first.git"]);
    const remoteLane = makeLane({
      project: "example-org/first", host: "linux-host", handle: "topic", branch: "main",
      worktree: await initRepo(hostIo, join(tmp, "remote")),
    });
    await writeLane(hostIo, remoteLane);
    await writePointer({ ...ctx, cwd: first }, remoteLane);
    const second = await initRepo(local, join(tmp, "second", "checkout"));
    const localLane = makeLane({ project: "example-org/second", handle: "topic", branch: "main", worktree: second });
    await writeLane(local, localLane);
    await writePointer(ctx, localLane);
    await expectLaneError(() => findLane(ctx, "checkout:topic"), "ambiguous");
    await rename(join(first, ".git"), join(tmp, "admin"));
    await expectLaneError(() => findLane(ctx, "checkout:topic"), "ambiguous");
    await writePointer(ctx, remoteLane);
    await rename(join(tmp, "admin"), join(first, ".git"));
    await expectLaneError(() => findLane(ctx, "checkout:topic"), "ambiguous");
    await rename(first, join(tmp, "moved"));
    expect((await findLane(ctx, "checkout:topic")).worktree).toBe(second);
  });

  test.each(["online", "offline"])("a moved checkout gives up its old directory alias with the host %s", async (state) => {
    const tmp = await makeTempDir();
    const io = defaultContext().local;
    const driver = createTestDriver();
    const hostIo = ioFromTestDriver(driver, "linux-host");
    const ctx = defaultContext({
      cwd: tmp, dirs: { state: join(tmp, "state"), config: join(tmp, "cfg") },
      ioFor: async (host) => host === "local" ? io : hostIo,
    });
    const original = await initRepo(io, join(tmp, "checkout"));
    await git(io, original, ["remote", "add", "origin", "https://github.com/example-org/first.git"]);
    const worktree = join(tmp, "linked");
    await worktreeAdd(io, original, { path: worktree, branch: "topic", base: "main" });
    const lane = makeLane({ handle: "topic", branch: "topic", project: "example-org/first", worktree });
    await writeLane(io, lane);
    await writePointer(ctx, lane);
    const clone = await initRepo(hostIo, join(tmp, "remote", "checkout"));
    const hostWorktree = join(tmp, "remote", "checkout__worktrees", "away");
    await worktreeAdd(hostIo, clone, { path: hostWorktree, branch: "away", base: "main" });
    const remote = makeLane({
      project: lane.project, handle: "away", branch: "away", host: "linux-host", worktree: hostWorktree,
    });
    await writeLane(hostIo, remote);
    await writePointer({ ...ctx, cwd: original }, remote);
    expect((await findLane(ctx, "checkout:away")).host).toBe(remote.host);

    const moved = join(tmp, "moved");
    await rename(original, moved);
    await git(io, moved, ["worktree", "repair", worktree]);
    const replacement = await initRepo(io, original);
    const newLane = makeLane({ handle: "topic", branch: "main", project: "example-org/second", worktree: replacement });
    await writeLane(io, newLane);
    await writePointer(ctx, newLane);
    await git(io, replacement, ["remote", "add", "origin", "https://github.com/example-org/second.git"]);
    const linked = join(tmp, "replacement-lane");
    await worktreeAdd(io, replacement, { path: linked, branch: "away", base: "main" });
    const replacementLane = makeLane({ handle: "away", branch: "away", project: newLane.project, worktree: linked });
    await writeLane(io, replacementLane);
    await writePointer(ctx, replacementLane);
    driver.setUnreachable("linux-host", state === "offline");
    expect((await findLane(ctx, "checkout:away")).project).toBe(newLane.project);
    expect((await findLane(ctx, "moved:topic")).project).toBe(lane.project);
    expect((await findLane(ctx, "checkout:topic")).project).toBe(newLane.project);
  });

  test("directory-name:handle works for remote lanes with distinct controller checkout name and across sibling local checkouts of the same owner/name", async () => {
    const tmp = await makeTempDir();
    const stateDir = join(tmp, "state");
    const driver = createTestDriver();
    const localIo = defaultContext({ cwd: tmp }).local;
    const remoteIo = ioFromTestDriver(driver, "linux-host");

    const firstCheckout = await initRepo(localIo, join(tmp, "b-first"));
    await git(localIo, firstCheckout, ["remote", "add", "origin", "https://github.com/example-org/b-repo.git"]);
    const wtOne = join(tmp, "b-first__worktrees", "one");
    await worktreeAdd(localIo, firstCheckout, { path: wtOne, branch: "one", base: "main" });
    const laneOne = makeLane({
      handle: "one",
      project: "example-org/b-repo",
      host: "local",
      worktree: normalizeGitPath(realpathSync(wtOne)),
      branch: "one",
    });
    await writeLane(localIo, laneOne);

    const secondCheckout = await initRepo(localIo, join(tmp, "b-second"));
    await git(localIo, secondCheckout, ["remote", "add", "origin", "https://github.com/example-org/b-repo.git"]);
    const wtTwo = join(tmp, "b-second__worktrees", "two");
    await worktreeAdd(localIo, secondCheckout, { path: wtTwo, branch: "two", base: "main" });
    const laneTwo = makeLane({
      handle: "two",
      project: "example-org/b-repo",
      host: "local",
      worktree: normalizeGitPath(realpathSync(wtTwo)),
      branch: "two",
    });
    await writeLane(localIo, laneTwo);

    const hostClone = await initRepo(remoteIo, join(tmp, "b-repo"));
    const wtRem = join(tmp, "b-repo__worktrees", "rem-one");
    await worktreeAdd(remoteIo, hostClone, { path: wtRem, branch: "rem-one", base: "main" });
    const laneRem = makeLane({
      handle: "rem-one",
      project: "example-org/b-repo",
      host: "linux-host",
      worktree: normalizeGitPath(realpathSync(wtRem)),
      branch: "rem-one",
    });
    await writeLane(remoteIo, laneRem);

    const ioFor = async (host) => (host === "local" ? localIo : ioFromTestDriver(driver, host));
    const ctxFirst = defaultContext({ cwd: firstCheckout, dirs: { config: join(tmp, "cfg"), state: stateDir }, ioFor });
    const ctxSecond = defaultContext({ cwd: secondCheckout, dirs: { config: join(tmp, "cfg"), state: stateDir }, ioFor });
    const ctxOutside = defaultContext({ cwd: tmp, dirs: { config: join(tmp, "cfg"), state: stateDir }, ioFor });

    await writePointer(ctxFirst, laneOne);
    await writePointer(ctxOutside, laneRem);
    expect((await findLane(ctxOutside, "b-first:rem-one")).handle).toBe("rem-one");
    await writePointer(ctxSecond, laneTwo);
    await writePointer(ctxFirst, laneRem);

    expect((await findLane(ctxFirst, "b-first:rem-one")).handle).toBe("rem-one");
    expect((await findLane(ctxOutside, "b-first:rem-one")).handle).toBe("rem-one");
    expect((await findLane(ctxOutside, "b-repo:rem-one")).handle).toBe("rem-one");

    await writePointer(ctxOutside, laneRem);
    expect((await findLane(ctxOutside, "b-first:rem-one")).handle).toBe("rem-one");

    expect((await findLane(ctxFirst, "b-second:two")).handle).toBe("two");
    expect((await findLane(ctxOutside, "b-second:two")).handle).toBe("two");
    expect((await findLane(ctxSecond, "b-first:one")).handle).toBe("one");
    await expectLaneError(() => findLane(ctxFirst, "b-first:two"), "notFound");

    await removePointer(ctxFirst, laneOne);
    await writePointer(ctxOutside, laneRem);
    expect((await findLane(ctxOutside, "b-first:rem-one")).handle).toBe("rem-one");

    await removePointer(ctxSecond, laneTwo);
    const renamed = { ...laneRem, handle: "renamed" };
    await writeLane(remoteIo, renamed);
    await writePointer(ctxOutside, renamed);
    await removePointer(ctxOutside, laneRem);
    expect((await findLane(ctxOutside, "b-first:renamed")).handle).toBe("renamed");
  }, 15000);

  test("bringHome rollback preserves newer origin commits via lease, assertFree skips reachable driver pointers, and resolvePointer drops file-replaced worktree pointers", async () => {
    const tmp = await makeTempDir();
    const stateDir = join(tmp, "state");
    const local = defaultContext({ cwd: tmp }).local;
    const { bare, localRepo, hostRepo, root } = await setupBareAndTwoClones(local);
    const driver = createTestDriver();
    const hostIo = ioFromTestDriver(driver, "linux-host");

    const hostWt = join(root, "host-lease");
    await worktreeAdd(hostIo, hostRepo, { path: hostWt, branch: "lease-br", base: "main" });
    await commitFile(hostIo, hostWt, "a.txt", "a\n", "host commit");

    const otherClone = join(root, "other-clone");
    await git(local, root, ["clone", bare, otherClone]);
    await git(local, otherClone, ["config", "user.email", "test@example.com"]);
    await git(local, otherClone, ["config", "user.name", "Test User"]);

    let raced = false;
    const racingLocal = {
      ...local,
      async exec(argv, execOpts) {
        if (!raced && argv.includes("fetch") && argv.some((a) => a.includes("refs/heads/lease-br"))) {
          raced = true;
          await git(local, otherClone, ["fetch", "origin", "lease-br:lease-br"]);
          await git(local, otherClone, ["checkout", "lease-br"]);
          await commitFile(local, otherClone, "teammate.txt", "teammate\n", "teammate race commit");
          await git(local, otherClone, ["push", "origin", "lease-br"]);
        }
        return local.exec(argv, execOpts);
      },
    };
    await expectLaneError(
      () => bringHome(hostIo, racingLocal, { hostWorktree: hostWt, localRepo, branch: "lease-br" }),
      "error",
      /does not match host HEAD/,
    );
    const teammateSha = await git(local, otherClone, ["rev-parse", "refs/heads/lease-br"]);
    const bareSha = await git(local, bare, ["rev-parse", "refs/heads/lease-br"]);
    expect(bareSha).toBe(teammateSha);
    await git(hostIo, hostWt, ["pull", "--ff-only", "origin", "lease-br"]);
    expect(await bringHome(hostIo, local, { hostWorktree: hostWt, localRepo, branch: "lease-br" }))
      .toEqual({ created: false, head: teammateSha, createdLocal: true });

    const driverRex = createTestDriver({ id: "rex" });
    const driverTuios = createTestDriver({ id: "tuios" });
    const rexIo = ioFromTestDriver(driverRex, "linux-host");
    const tuiosIo = ioFromTestDriver(driverTuios, "linux-host");
    const mixedRepo = await initRepo(tuiosIo, join(tmp, "mixed-repo"));
    const wtTuios = join(tmp, "mixed-repo__worktrees", "pulled-tuios");
    await worktreeAdd(tuiosIo, mixedRepo, { path: wtTuios, branch: "pulled-br", base: "main" });
    const pulledTuiosLane = makeLane({
      handle: "pulled-tuios",
      project: "example-org/mixed",
      host: "linux-host",
      mux: "tuios",
      worktree: normalizeGitPath(realpathSync(wtTuios)),
      branch: "pulled-br",
      homecoming: { stage: "pulled", head: "abc", local: "/tmp/x", createdBranch: false, createdOnOrigin: false },
    });
    await writeLane(tuiosIo, pulledTuiosLane);

    const offlineRexLane = makeLane({
      handle: "off-rex",
      project: "example-org/mixed",
      host: "linux-host",
      mux: "rex",
      worktree: join(tmp, "rex-wt"),
      branch: "off-rex-br",
    });

    const replacedFile = join(tmp, "replaced-wt");
    await writeFile(replacedFile, "not a directory\n", "utf8");
    const fileReplacedLane = makeLane({
      handle: "file-gone",
      project: "example-org/mixed",
      host: "linux-host",
      mux: "tuios",
      worktree: normalizeGitPath(realpathSync(replacedFile)),
      branch: "file-gone-br",
    });

    const mixedCtx = defaultContext({
      cwd: tmp,
      dirs: { config: join(tmp, "cfg"), state: stateDir },
      ioFor: async (host, mux) => (host === "local" ? local : mux === "tuios" ? tuiosIo : rexIo),
    });
    await writePointer(mixedCtx, pulledTuiosLane);
    await writePointer(mixedCtx, offlineRexLane);
    await writePointer(mixedCtx, fileReplacedLane);
    driverRex.setUnreachable("linux-host", true);

    await assertFree(mixedCtx, { project: "example-org/mixed", handle: "pulled-tuios", branch: "pulled-br" });
    expect((await listPointers(mixedCtx)).some((p) => p.handle === "file-gone")).toBe(false);
  }, 15000);

  test("worktreeAdd clears pre-existing stale branch upstream config, cloneIfMissing handles >100 KiB clone output and propagates missing git ENOENT", async () => {
    const local = defaultContext().local;
    const { bare, localRepo: repo, root: tmp } = await setupBareAndTwoClones(local);

    // Finding #5: pre-existing stale branch.<name>.remote/.merge config is cleared when trackUpstream is false
    await git(local, repo, ["config", "--local", "branch.reused-stale.remote", "origin"]);
    await git(local, repo, ["config", "--local", "branch.reused-stale.merge", "refs/heads/main"]);
    const wtStale = join(tmp, "wt-reused-stale");
    await worktreeAdd(local, repo, {
      path: wtStale,
      branch: "reused-stale",
      base: "main",
      createBranch: true,
      trackUpstream: false,
    });
    const staleRemote = await local.exec(["git", "-C", repo, "config", "--local", "--get", "branch.reused-stale.remote"]);
    const staleMerge = await local.exec(["git", "-C", repo, "config", "--local", "--get", "branch.reused-stale.merge"]);
    expect(staleRemote.code).not.toBe(0);
    expect(staleMerge.code).not.toBe(0);

    // Finding #2: cloneIfMissing handles large (>100 KiB) clone output without pipe truncation or ENOBUFS
    const noisyBin = join(tmp, "noisy-bin");
    await mkdir(noisyBin, { recursive: true });
    const realGit = (await local.exec(["which", "git"])).stdout.trim();
    const noisyGit = join(noisyBin, "git");
    await writeFile(
      noisyGit,
      [
        "#!/bin/sh",
        'if [ "$1" = "clone" ]; then',
        `  "${process.execPath}" -e 'process.stderr.write("x".repeat(120 * 1024) + "\\n")'`,
        "fi",
        `exec "${realGit}" "$@"`,
      ].join("\n"),
      { mode: 0o755 },
    );
    const noisyIo = defaultContext({
      cwd: tmp,
      env: { ...process.env, PATH: `${noisyBin}:${process.env.PATH}` },
    }).local;
    const noisyTarget = join(tmp, "noisy-clone");
    await cloneIfMissing(noisyIo, { path: noisyTarget, project: "example-org/noisy", url: bare });
    expect(existsSync(join(noisyTarget, ".git"))).toBe(true);

    // Finding #6: cloneIfMissing propagates spawnSync ENOENT as failed to run "git"
    const emptyBin = join(tmp, "empty-bin");
    await mkdir(emptyBin, { recursive: true });
    const noGitIo = {
      ...local,
      exec(argv, opts) {
        const resolvedBin = argv[0] === "node" ? process.execPath : argv[0];
        return local.exec([resolvedBin, ...argv.slice(1)], {
          ...opts,
          env: { ...(opts?.env ?? {}), PATH: emptyBin },
        });
      },
    };
    await expectLaneError(
      () => cloneIfMissing(noGitIo, { path: join(tmp, "no-git-clone"), project: "example-org/nogit", url: bare }),
      "error",
      /failed to run "git":.*(ENOENT|not found)/i,
    );
  });

  test("cloneIfMissing picks GitHub clone URL form from host gh git_protocol, keeps other forges and existing clones, and reports protocol on failure", async () => {
    const local = defaultContext().local;
    const { bare, root: tmp } = await setupBareAndTwoClones(local);
    const realGit = (await local.exec(["which", "git"])).stdout.trim();
    const realNode = process.execPath;

    /**
     * @param {{ ghOutput?: string | null, failClone?: boolean }} opts
     */
    async function makeHostIo(opts) {
      const binDir = join(tmp, `bin-${Math.random().toString(36).slice(2, 10)}`);
      const logFile = join(binDir, "clone-urls.log");
      await mkdir(binDir, { recursive: true });
      await symlink(realNode, join(binDir, "node"));

      const gitShim = join(binDir, "git");
      await writeFile(
        gitShim,
        [
          "#!/bin/sh",
          'if [ "$1" = "clone" ]; then',
          `  printf '%s\\n' "$2" >> "${logFile}"`,
          opts.failClone
            ? '  printf "remote: simulated clone failure\\n" >&2; exit 128'
            : `  shift 2; exec "${realGit}" clone "${bare}" "$@"`,
          "fi",
          `exec "${realGit}" "$@"`,
        ].join("\n"),
        { mode: 0o755 },
      );

      if (opts.ghOutput !== null && opts.ghOutput !== undefined) {
        const ghShim = join(binDir, "gh");
        await writeFile(
          ghShim,
          [
            "#!/bin/sh",
            'if [ "$1" = "config" ] && [ "$2" = "get" ] && [ "$3" = "git_protocol" ] && [ "$4" = "-h" ] && [ "$5" = "github.com" ]; then',
            `  printf '%s\\n' "${opts.ghOutput}"`,
            "  exit 0",
            "fi",
            "exit 1",
          ].join("\n"),
          { mode: 0o755 },
        );
      }

      const driver = createTestDriver({ id: "rex" });
      const baseIo = ioFromTestDriver(driver, "remote-host");
      const envPath = `${binDir}:/usr/bin:/bin`;
      const isolatedPath = opts.ghOutput === null ? binDir : envPath;
      return {
        logFile,
        io: {
          ...baseIo,
          exec(argv, execOpts = {}) {
            const resolved = argv[0] === "node" ? realNode : argv[0];
            return baseIo.exec([resolved, ...argv.slice(1)], {
              ...execOpts,
              env: { ...(execOpts.env ?? {}), PATH: isolatedPath },
            });
          },
        },
      };
    }

    const readLoggedUrls = async (logFile) => {
      if (!existsSync(logFile)) return [];
      const text = await Bun.file(logFile).text();
      return text.trim().split("\n").filter(Boolean);
    };

    const httpsHost = await makeHostIo({ ghOutput: "https" });
    await cloneIfMissing(httpsHost.io, {
      path: join(tmp, "clone-ssh-to-https"),
      project: "example-org/demo-repo",
      url: "git@github.com:example-org/demo-repo.git",
    });
    expect(await readLoggedUrls(httpsHost.logFile)).toEqual([
      "https://github.com/example-org/demo-repo.git",
    ]);

    const sshHost = await makeHostIo({ ghOutput: "ssh" });
    await cloneIfMissing(sshHost.io, {
      path: join(tmp, "clone-https-to-ssh"),
      project: "example-org/demo-repo",
      url: "https://github.com/example-org/demo-repo.git",
    });
    expect(await readLoggedUrls(sshHost.logFile)).toEqual([
      "git@github.com:example-org/demo-repo.git",
    ]);

    const noGhHost = await makeHostIo({ ghOutput: null });
    await cloneIfMissing(noGhHost.io, {
      path: join(tmp, "clone-no-gh"),
      project: "example-org/demo-repo",
      url: "git@github.com:example-org/demo-repo.git",
    });
    expect(await readLoggedUrls(noGhHost.logFile)).toEqual([
      "https://github.com/example-org/demo-repo.git",
    ]);

    const otherForgeHost = await makeHostIo({ ghOutput: "https" });
    await cloneIfMissing(otherForgeHost.io, {
      path: join(tmp, "clone-gitlab"),
      project: "example-org/demo-repo",
      url: "git@gitlab.com:example-org/demo-repo.git",
    });
    expect(await readLoggedUrls(otherForgeHost.logFile)).toEqual([
      "git@gitlab.com:example-org/demo-repo.git",
    ]);

    const existingHttps = await initRepo(local, join(tmp, "existing-https"));
    await git(local, existingHttps, ["remote", "add", "origin", "https://github.com/example-org/demo-repo.git"]);
    const reuseOnSshHost = await makeHostIo({ ghOutput: "ssh" });
    await cloneIfMissing(reuseOnSshHost.io, {
      path: existingHttps,
      project: "example-org/demo-repo",
      url: "git@github.com:example-org/demo-repo.git",
    });
    expect(await readLoggedUrls(reuseOnSshHost.logFile)).toEqual([]);
    expect(await remoteUrl(local, existingHttps, "origin")).toBe("https://github.com/example-org/demo-repo.git");

    const existingSsh = await initRepo(local, join(tmp, "existing-ssh"));
    await git(local, existingSsh, ["remote", "add", "origin", "git@github.com:example-org/demo-repo.git"]);
    const reuseOnHttpsHost = await makeHostIo({ ghOutput: "https" });
    await cloneIfMissing(reuseOnHttpsHost.io, {
      path: existingSsh,
      project: "example-org/demo-repo",
      url: "https://github.com/example-org/demo-repo.git",
    });
    expect(await readLoggedUrls(reuseOnHttpsHost.logFile)).toEqual([]);
    expect(await remoteUrl(local, existingSsh, "origin")).toBe("git@github.com:example-org/demo-repo.git");

    const failingHttpsHost = await makeHostIo({ ghOutput: "https", failClone: true });
    await expectLaneError(
      () =>
        cloneIfMissing(failingHttpsHost.io, {
          path: join(tmp, "fail-https"),
          project: "example-org/demo-repo",
          url: "git@github.com:example-org/demo-repo.git",
        }),
      "error",
      /https:\/\/github\.com\/example-org\/demo-repo\.git.*https/i,
    );

    const failingSshHost = await makeHostIo({ ghOutput: "ssh", failClone: true });
    await expectLaneError(
      () =>
        cloneIfMissing(failingSshHost.io, {
          path: join(tmp, "fail-ssh"),
          project: "example-org/demo-repo",
          url: "https://github.com/example-org/demo-repo.git",
        }),
      "error",
      /git@github\.com:example-org\/demo-repo\.git.*ssh/i,
    );

    const failingNoGhHost = await makeHostIo({ ghOutput: null, failClone: true });
    await expectLaneError(
      () =>
        cloneIfMissing(failingNoGhHost.io, {
          path: join(tmp, "fail-no-gh"),
          project: "example-org/demo-repo",
          url: "git@github.com:example-org/demo-repo.git",
        }),
      "error",
      /https:\/\/github\.com\/example-org\/demo-repo\.git.*(?:no gh|gh not found|unavailable|unset)/i,
    );

    /** @type {string[][]} */
    const recordedArgvs = [];
    const argvCheckHost = await makeHostIo({ ghOutput: "https" });
    const argvCheckIo = {
      ...argvCheckHost.io,
      exec(argv, execOpts) {
        recordedArgvs.push([...argv]);
        return argvCheckHost.io.exec(argv, execOpts);
      },
    };
    await cloneIfMissing(argvCheckIo, {
      path: join(tmp, "lane work", "clone no empty argv"),
      project: "example-org/demo-repo",
      url: "git@github.com:example-org/demo-repo.git",
    });
    expect(recordedArgvs.length).toBeGreaterThan(0);
    for (const argv of recordedArgvs) {
      expect(argv.every((arg) => arg !== "")).toBe(true);
      const payloadArg = argv[argv.length - 1];
      expect(payloadArg).toMatch(/^[A-Za-z0-9+/]+=*$/);
      expect(/[\s"']/.test(payloadArg)).toBe(false);
    }

    const gitPlusSshHost = await makeHostIo({ ghOutput: "https" });
    await cloneIfMissing(gitPlusSshHost.io, {
      path: join(tmp, "clone-git-plus-ssh"),
      project: "example-org/demo-repo",
      url: "git+ssh://git@github.com/example-org/demo-repo.git",
    });
    await cloneIfMissing(gitPlusSshHost.io, {
      path: join(tmp, "clone-ssh-plus-git"),
      project: "example-org/demo-repo",
      url: "ssh+git://git@github.com/example-org/demo-repo.git",
    });
    expect(await readLoggedUrls(gitPlusSshHost.logFile)).toEqual([
      "https://github.com/example-org/demo-repo.git",
      "https://github.com/example-org/demo-repo.git",
    ]);

    const upperSshHost = await makeHostIo({ ghOutput: "SSH" });
    await cloneIfMissing(upperSshHost.io, {
      path: join(tmp, "clone-upper-ssh"),
      project: "example-org/demo-repo",
      url: "git@github.com:example-org/demo-repo.git",
    });
    expect(await readLoggedUrls(upperSshHost.logFile)).toEqual([
      "https://github.com/example-org/demo-repo.git",
    ]);

    const missingGitBin = join(tmp, "missing-git-with-gh");
    await mkdir(missingGitBin, { recursive: true });
    await symlink(realNode, join(missingGitBin, "node"));
    await writeFile(
      join(missingGitBin, "gh"),
      [
        "#!/bin/sh",
        'if [ "$1" = "config" ] && [ "$2" = "get" ] && [ "$3" = "git_protocol" ] && [ "$4" = "-h" ] && [ "$5" = "github.com" ]; then',
        '  printf "https\\n"',
        "  exit 0",
        "fi",
        "exit 1",
      ].join("\n"),
      { mode: 0o755 },
    );
    const missingGitIo = {
      ...local,
      exec(argv, execOpts = {}) {
        const resolved = argv[0] === "node" ? realNode : argv[0];
        return local.exec([resolved, ...argv.slice(1)], {
          ...execOpts,
          env: { ...(execOpts.env ?? {}), PATH: missingGitBin },
        });
      },
    };
    await expectLaneError(
      () =>
        cloneIfMissing(missingGitIo, {
          path: join(tmp, "clone-missing-git-github"),
          project: "example-org/demo-repo",
          url: "git@github.com:example-org/demo-repo.git",
        }),
      "error",
      /failed to run "git":.*https:\/\/github\.com\/example-org\/demo-repo\.git.*host git_protocol: https/i,
    );
  });
});
