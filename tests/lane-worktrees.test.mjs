import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { LaneError } from "../plugins/pstack/skills/lane/scripts/lib/errors.mjs";
import { branchList, gitDir, worktreeList } from "../plugins/pstack/skills/lane/scripts/lib/git.mjs";
import {
  forgetPointer,
  listPointers,
  writeLane,
  writePointer,
} from "../plugins/pstack/skills/lane/scripts/lib/lanes.mjs";

const FIXED_NOW = new Date("2026-06-01T12:00:00Z");
const OLD_COMMIT_DATE = "2026-05-30T10:00:00Z";
const NEW_COMMIT_DATE = "2026-06-01T11:30:00Z";

/** @type {string[]} */
const tempDirs = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function makeTempDir(prefix = "lane-worktrees-") {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function git(cwd, args, envExtra = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_TERMINAL_PROMPT: "0",
      ...envExtra,
    },
  }).trim();
}

async function initRepo(dir, { remoteUrl = "https://github.com/demo/app.git" } = {}) {
  await mkdir(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.name", "Test Author"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  if (remoteUrl) {
    git(dir, ["remote", "add", "origin", remoteUrl]);
    git(dir, ["config", `url.${dir}/missing-origin/.insteadOf`, "https://github.com/"]);
  }
  await writeFile(join(dir, "README.md"), "# demo app\n", "utf8");
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "-q", "-m", "initial commit"], {
    GIT_AUTHOR_DATE: OLD_COMMIT_DATE,
    GIT_COMMITTER_DATE: OLD_COMMIT_DATE,
  });
}

async function addWorktreeWithCommit(
  repoDir,
  wtPath,
  branch,
  { filename = `${branch.replace(/\//g, "-")}.txt`, content = "change\n", date = OLD_COMMIT_DATE } = {},
) {
  git(repoDir, ["worktree", "add", "-q", "-b", branch, wtPath, "main"]);
  await writeFile(join(wtPath, filename), content, "utf8");
  git(wtPath, ["add", filename]);
  git(wtPath, ["commit", "-q", "-m", `commit on ${branch}`], {
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
  });
  return git(wtPath, ["rev-parse", "HEAD"]);
}

function mergeBranchIntoMain(repoDir, branch, { date = OLD_COMMIT_DATE } = {}) {
  git(repoDir, ["merge", "--no-ff", "-q", branch, "-m", `merge ${branch}`], {
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
  });
}

/**
 * @param {Partial<import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Pr> & { number: number, state: "open" | "merged" | "closed", branch: string, head: string }} overrides
 */
function makePr(overrides) {
  /** @type {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Pr} */
  const pr = {
    number: overrides.number,
    state: overrides.state,
    branch: overrides.branch,
    head: overrides.head,
    mergeCommit: overrides.mergeCommit ?? (overrides.state === "merged" ? "deadbeef".repeat(5) : null),
    fork: overrides.fork ?? false,
    base: overrides.base ?? "main",
    draft: overrides.draft ?? false,
    headOwner: overrides.headOwner ?? "demo",
    title: overrides.title ?? `PR #${overrides.number}`,
    author: overrides.author ?? "contributor",
  };
  return pr;
}

/**
 * @param {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Pr[]} prs
 */
function toGhPayload(prs) {
  return JSON.stringify(
    prs.map((pr) => ({
      number: pr.number,
      state: pr.state.toUpperCase(),
      headRefName: pr.branch,
      headRefOid: pr.head,
      mergeCommit: pr.mergeCommit ? { oid: pr.mergeCommit } : null,
      isCrossRepository: pr.fork,
      baseRefName: pr.base,
      isDraft: pr.draft,
      headRepositoryOwner: pr.headOwner ? { login: pr.headOwner } : null,
      title: pr.title,
      author: pr.author ? { login: pr.author } : null,
    })),
  );
}

/**
 * @param {Partial<import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Lane> & { handle: string, worktree: string, branch: string }} overrides
 */
function makeLane(overrides) {
  /** @type {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Lane} */
  return {
    handle: overrides.handle,
    project: overrides.project ?? "demo/app",
    host: overrides.host ?? "local",
    mux: overrides.mux ?? "rex",
    worktree: overrides.worktree,
    branch: overrides.branch,
    base: overrides.base ?? "main",
    agent: overrides.agent ?? "claude",
    session: overrides.session ?? null,
    launch: overrides.launch ?? null,
    epoch: overrides.epoch ?? null,
    extraWindows: overrides.extraWindows ?? [],
    mode: overrides.mode ?? "window",
    target: overrides.target ?? null,
    parentSession: overrides.parentSession ?? null,
    headless: overrides.headless ?? true,
    homecoming: overrides.homecoming ?? null,
    createdAt: overrides.createdAt ?? OLD_COMMIT_DATE,
  };
}

async function makeHarness({
  cwd,
  configDir,
  stateDir,
  driver = createTestDriver({ id: "rex", now: () => FIXED_NOW }),
  prs = [],
  ghShouldFail = false,
  env = {},
  now = () => FIXED_NOW,
  onExec = null,
}) {
  let stdout = "";
  let stderr = "";
  let ghCallCount = 0;

  const baseCtx = defaultContext({
    cwd,
    env: {
      ...process.env,
      REX_BLOCK: "test-block",
      ...env,
    },
    dirs: { config: configDir, state: stateDir },
    now,
    stdout: { write(chunk) { stdout += chunk; } },
    stderr: { write(chunk) { stderr += chunk; } },
    driverFor: async () => driver,
  });

  const baseExec = baseCtx.local.exec;
  const wrappedLocal = {
    ...baseCtx.local,
    async exec(argv, opts = {}) {
      if (argv[0] === "gh") {
        ghCallCount++;
        if (ghShouldFail) {
          return { code: 1, stdout: "", stderr: "gh: not a gitHub repository" };
        }
        return { code: 0, stdout: toGhPayload(prs), stderr: "" };
      }
      if (onExec) {
        const custom = await onExec(argv, opts, baseExec);
        if (custom !== undefined) return custom;
      }
      return baseExec(argv, opts);
    },
  };

  const context = defaultContext({
    cwd,
    env: {
      ...process.env,
      REX_BLOCK: "test-block",
      ...env,
    },
    dirs: { config: configDir, state: stateDir },
    now,
    stdout: { write(chunk) { stdout += chunk; } },
    stderr: { write(chunk) { stderr += chunk; } },
    local: wrappedLocal,
    driverFor: async () => driver,
  });

  return {
    context,
    driver,
    async run(argv) {
      stdout = "";
      stderr = "";
      const code = await main(argv, context);
      return { code, stdout, stderr, ghCallCount };
    },
    get ghCallCount() {
      return ghCallCount;
    },
  };
}

describe("lane worktrees", () => {
  test("report mode lists worktrees with branch, merged, clean, age, record status and removes nothing", async () => {
    const tmp = await makeTempDir();
    const repoDir = join(tmp, "app");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");
    await initRepo(repoDir);

    const wtMerged = join(tmp, "wt-merged");
    await addWorktreeWithCommit(repoDir, wtMerged, "feat/merged");
    mergeBranchIntoMain(repoDir, "feat/merged");

    const wtDirty = join(tmp, "wt-dirty");
    await addWorktreeWithCommit(repoDir, wtDirty, "feat/dirty");
    await writeFile(join(wtDirty, "README.md"), "modified\n", "utf8");

    const harness = await makeHarness({ cwd: repoDir, configDir, stateDir });
    const lane = makeLane({ handle: "merged-lane", worktree: wtMerged, branch: "feat/merged" });
    await writeLane(harness.context.local, lane);
    await writePointer(harness.context, lane);

    const res = await harness.run(["worktrees"]);

    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toContain("HOST");
    expect(res.stdout).toContain("BRANCH");
    expect(res.stdout).toContain("MERGED");
    expect(res.stdout).toContain("CLEAN");
    expect(res.stdout).toContain("AGE");
    expect(res.stdout).toContain("RECORD");
    expect(res.stdout).toContain("feat/merged");
    expect(res.stdout).toContain("lane:merged-lane");
    expect(res.stdout).toContain("feat/dirty");
    expect(res.stdout).toContain("dirty");
    expect(res.stdout).toContain("no record");

    expect(existsSync(wtMerged)).toBe(true);
    expect(existsSync(wtDirty)).toBe(true);
    const branches = await branchList(harness.context.local, repoDir);
    expect(branches).toContain("feat/merged");
    expect(branches).toContain("feat/dirty");
  });

  test("prune removes merged, clean, idle, old-enough worktrees (with and without Lane record), runs pre_remove hooks, removes pointer, deletes branch, and logs branch+commit", async () => {
    const tmp = await makeTempDir();
    const repoDir = join(tmp, "app");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");
    const hookLog = join(tmp, "hook.log");
    await initRepo(repoDir);
    await writeFile(
      join(repoDir, ".lane.yaml"),
      `pre_remove:\n  - 'node -e "require(\\"node:fs\\").appendFileSync(process.env.HOOK_LOG, process.env.LANE_HANDLE + \\"\\\\n\\")"'\n`,
      "utf8",
    );
    git(repoDir, ["add", ".lane.yaml"]);
    git(repoDir, ["commit", "-q", "-m", "add pre_remove hook"], {
      GIT_AUTHOR_DATE: OLD_COMMIT_DATE,
      GIT_COMMITTER_DATE: OLD_COMMIT_DATE,
    });

    const wtWithLane = join(tmp, "wt-with-lane");
    const headWithLane = await addWorktreeWithCommit(repoDir, wtWithLane, "feat/with-lane");
    mergeBranchIntoMain(repoDir, "feat/with-lane");

    const wtNoLane = join(tmp, "wt-no-lane");
    const headNoLane = await addWorktreeWithCommit(repoDir, wtNoLane, "feat/no-lane");
    mergeBranchIntoMain(repoDir, "feat/no-lane");

    const harness = await makeHarness({
      cwd: repoDir,
      configDir,
      stateDir,
      env: { HOOK_LOG: hookLog },
      ghShouldFail: true,
    });

    const lane = makeLane({ handle: "done-lane", worktree: wtWithLane, branch: "feat/with-lane" });
    await writeLane(harness.context.local, lane);
    await writePointer(harness.context, lane);

    const res = await harness.run(["worktrees", "--prune"]);

    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(existsSync(wtWithLane)).toBe(false);
    expect(existsSync(wtNoLane)).toBe(false);
    expect(existsSync(repoDir)).toBe(true);

    const branches = await branchList(harness.context.local, repoDir);
    expect(branches).not.toContain("feat/with-lane");
    expect(branches).not.toContain("feat/no-lane");
    expect(branches).toContain("main");

    const pointers = await listPointers(harness.context);
    expect(pointers).toHaveLength(0);

    const hookContents = await readFile(hookLog, "utf8");
    expect(hookContents).toContain("done-lane");
    expect(hookContents).toContain("wt-no-lane");

    expect(res.stdout).toContain(`branch=feat/with-lane commit=${headWithLane}`);
    expect(res.stdout).toContain(`branch=feat/no-lane commit=${headNoLane}`);
  });

  test("squash-merged branch: listPrs called once; matching PR head is pruned with -D, diverged head is kept", async () => {
    const tmp = await makeTempDir();
    const repoDir = join(tmp, "app");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");
    await initRepo(repoDir);

    const wtMatched = join(tmp, "wt-squash-ok");
    const matchedHead = await addWorktreeWithCommit(repoDir, wtMatched, "feat/squash-ok");

    const wtDiverged = join(tmp, "wt-squash-new-commit");
    const oldHead = await addWorktreeWithCommit(repoDir, wtDiverged, "feat/squash-diverged");
    await writeFile(join(wtDiverged, "extra.txt"), "after merge\n", "utf8");
    git(wtDiverged, ["add", "extra.txt"]);
    git(wtDiverged, ["commit", "-q", "-m", "post-merge local commit"], {
      GIT_AUTHOR_DATE: OLD_COMMIT_DATE,
      GIT_COMMITTER_DATE: OLD_COMMIT_DATE,
    });

    const prs = [
      makePr({ number: 101, state: "merged", branch: "feat/squash-ok", head: matchedHead }),
      makePr({ number: 102, state: "merged", branch: "feat/squash-diverged", head: oldHead }),
    ];

    const harness = await makeHarness({ cwd: repoDir, configDir, stateDir, prs });
    const res = await harness.run(["worktrees", "--prune"]);

    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(harness.ghCallCount).toBe(1);
    expect(existsSync(wtMatched)).toBe(false);
    expect(existsSync(wtDiverged)).toBe(true);

    const branches = await branchList(harness.context.local, repoDir);
    expect(branches).not.toContain("feat/squash-ok");
    expect(branches).toContain("feat/squash-diverged");
    expect(res.stdout).toContain(`branch=feat/squash-ok commit=${matchedHead}`);
  });

  test("safety checks: unmerged, modified (staged/unstaged), untracked, and too-young worktrees are NOT removed", async () => {
    const tmp = await makeTempDir();
    const repoDir = join(tmp, "app");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");
    await initRepo(repoDir);

    const wtUnmerged = join(tmp, "wt-unmerged");
    await addWorktreeWithCommit(repoDir, wtUnmerged, "feat/unmerged");

    const wtStaged = join(tmp, "wt-staged");
    await addWorktreeWithCommit(repoDir, wtStaged, "feat/staged");
    mergeBranchIntoMain(repoDir, "feat/staged");
    await writeFile(join(wtStaged, "README.md"), "staged edit\n", "utf8");
    git(wtStaged, ["add", "README.md"]);

    const wtUnstaged = join(tmp, "wt-unstaged");
    await addWorktreeWithCommit(repoDir, wtUnstaged, "feat/unstaged");
    mergeBranchIntoMain(repoDir, "feat/unstaged");
    await writeFile(join(wtUnstaged, "README.md"), "unstaged edit\n", "utf8");

    const wtUntracked = join(tmp, "wt-untracked");
    await addWorktreeWithCommit(repoDir, wtUntracked, "feat/untracked");
    mergeBranchIntoMain(repoDir, "feat/untracked");
    await writeFile(join(wtUntracked, "scratch.tmp"), "untracked\n", "utf8");

    const wtYoung = join(tmp, "wt-young");
    await addWorktreeWithCommit(repoDir, wtYoung, "feat/young", { date: NEW_COMMIT_DATE });
    mergeBranchIntoMain(repoDir, "feat/young", { date: NEW_COMMIT_DATE });

    const harness = await makeHarness({ cwd: repoDir, configDir, stateDir });
    const res = await harness.run(["worktrees", "--prune"]);

    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toBe("");
    expect(existsSync(wtUnmerged)).toBe(true);
    expect(existsSync(wtStaged)).toBe(true);
    expect(existsSync(wtUnstaged)).toBe(true);
    expect(existsSync(wtUntracked)).toBe(true);
    expect(existsSync(wtYoung)).toBe(true);

    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, "config.yaml"), "cleanup:\n  min_age: 10m\n", "utf8");
    const res2 = await harness.run(["worktrees", "--prune"]);
    expect(res2.code).toBe(0);
    expect(existsSync(wtYoung)).toBe(false);
    expect(existsSync(wtUnmerged)).toBe(true);
    expect(existsSync(wtStaged)).toBe(true);
    expect(existsSync(wtUnstaged)).toBe(true);
    expect(existsSync(wtUntracked)).toBe(true);
  });

  test("--keep and --no-keep work by handle and by path, write/remove lane-keep in git dir, and control pruning", async () => {
    const tmp = await makeTempDir();
    const repoDir = join(tmp, "app");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");
    await initRepo(repoDir);

    const wtByHandle = join(tmp, "wt-handle");
    await addWorktreeWithCommit(repoDir, wtByHandle, "feat/keep-handle");
    mergeBranchIntoMain(repoDir, "feat/keep-handle");

    const wtByPath = join(tmp, "wt-path");
    await addWorktreeWithCommit(repoDir, wtByPath, "feat/keep-path");
    mergeBranchIntoMain(repoDir, "feat/keep-path");

    const harness = await makeHarness({ cwd: repoDir, configDir, stateDir });
    const lane = makeLane({ handle: "keeper", worktree: wtByHandle, branch: "feat/keep-handle" });
    await writeLane(harness.context.local, lane);
    await writePointer(harness.context, lane);

    const keep1 = await harness.run(["worktrees", "--keep", "keeper"]);
    expect(keep1.code).toBe(0);
    const dir1 = await gitDir(harness.context.local, wtByHandle);
    expect(existsSync(join(dir1, "lane-keep"))).toBe(true);

    const keep2 = await harness.run(["worktrees", "--keep", wtByPath]);
    expect(keep2.code).toBe(0);
    const dir2 = await gitDir(harness.context.local, wtByPath);
    expect(existsSync(join(dir2, "lane-keep"))).toBe(true);

    const pruneWhileKept = await harness.run(["worktrees", "--prune"]);
    expect(pruneWhileKept.code).toBe(0);
    expect(existsSync(wtByHandle)).toBe(true);
    expect(existsSync(wtByPath)).toBe(true);

    const unkeep1 = await harness.run(["worktrees", "--no-keep", "keeper"]);
    expect(unkeep1.code).toBe(0);
    expect(existsSync(join(dir1, "lane-keep"))).toBe(false);

    const unkeep1Again = await harness.run(["worktrees", "--no-keep", "keeper"]);
    expect(unkeep1Again.code).toBe(0);

    const unkeep2 = await harness.run(["worktrees", "--no-keep", wtByPath]);
    expect(unkeep2.code).toBe(0);
    expect(existsSync(join(dir2, "lane-keep"))).toBe(false);

    const pruneAfterUnkeep = await harness.run(["worktrees", "--prune"]);
    expect(pruneAfterUnkeep.code).toBe(0);
    expect(existsSync(wtByHandle)).toBe(false);
    expect(existsSync(wtByPath)).toBe(false);
  });

  test("--lanes narrows report and --prune to worktrees with a Lane record", async () => {
    const tmp = await makeTempDir();
    const repoDir = join(tmp, "app");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");
    await initRepo(repoDir);

    const wtLane = join(tmp, "wt-lane");
    await addWorktreeWithCommit(repoDir, wtLane, "feat/has-lane");
    mergeBranchIntoMain(repoDir, "feat/has-lane");

    const wtManual = join(tmp, "wt-manual");
    await addWorktreeWithCommit(repoDir, wtManual, "feat/manual");
    mergeBranchIntoMain(repoDir, "feat/manual");

    const harness = await makeHarness({ cwd: repoDir, configDir, stateDir });
    const lane = makeLane({ handle: "tracked", worktree: wtLane, branch: "feat/has-lane" });
    await writeLane(harness.context.local, lane);
    await writePointer(harness.context, lane);

    const report = await harness.run(["worktrees", "--lanes"]);
    expect(report.code).toBe(0);
    expect(report.stdout).toContain("lane:tracked");
    expect(report.stdout).not.toContain("feat/manual");

    const prune = await harness.run(["worktrees", "--prune", "--lanes"]);
    expect(prune.code).toBe(0);
    expect(existsSync(wtLane)).toBe(false);
    expect(existsSync(wtManual)).toBe(true);
  });

  test("running agent prevents removal; exited agent allows removal", async () => {
    const tmp = await makeTempDir();
    const repoDir = join(tmp, "app");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");
    await initRepo(repoDir);

    const wtActive = join(tmp, "wt-active");
    await addWorktreeWithCommit(repoDir, wtActive, "feat/active");
    mergeBranchIntoMain(repoDir, "feat/active");

    const wtExited = join(tmp, "wt-exited");
    await addWorktreeWithCommit(repoDir, wtExited, "feat/exited");
    mergeBranchIntoMain(repoDir, "feat/exited");

    const driver = createTestDriver({ id: "rex", now: () => FIXED_NOW });
    const activeSession = await driver.open(null, {
      name: "active",
      cwd: wtActive,
      windows: [{ panes: [{ run: "agent", agent: true }] }],
      mode: "window",
      focus: false,
    });
    driver.setStatus(activeSession, { state: "working" });

    const exitedSession = await driver.open(null, {
      name: "exited",
      cwd: wtExited,
      windows: [{ panes: [{ run: "agent", agent: true }] }],
      mode: "window",
      focus: false,
    });
    driver.exitProgram(exitedSession);

    const harness = await makeHarness({ cwd: repoDir, configDir, stateDir, driver });

    const activeLane = makeLane({
      handle: "active-lane",
      worktree: wtActive,
      branch: "feat/active",
      session: activeSession,
      headless: false,
    });
    const exitedLane = makeLane({
      handle: "exited-lane",
      worktree: wtExited,
      branch: "feat/exited",
      session: exitedSession,
      headless: false,
    });
    await writeLane(harness.context.local, activeLane);
    await writePointer(harness.context, activeLane);
    await writeLane(harness.context.local, exitedLane);
    await writePointer(harness.context, exitedLane);

    const res = await harness.run(["worktrees", "--prune"]);
    expect(res.code).toBe(0);
    expect(existsSync(wtActive)).toBe(true);
    expect(existsSync(wtExited)).toBe(false);
  });

  test("pointer reconciliation: creates missing pointer, preserves existing, ignores foreign and forgotten", async () => {
    const tmp = await makeTempDir();
    const repoDir = join(tmp, "app");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");
    await initRepo(repoDir);

    const wtMissingPtr = join(tmp, "wt-missing-ptr");
    await addWorktreeWithCommit(repoDir, wtMissingPtr, "feat/missing-ptr");

    const wtExistingPtr = join(tmp, "wt-existing-ptr");
    await addWorktreeWithCommit(repoDir, wtExistingPtr, "feat/existing-ptr");

    const wtForeign = join(tmp, "wt-foreign");
    await addWorktreeWithCommit(repoDir, wtForeign, "feat/foreign");
    mergeBranchIntoMain(repoDir, "feat/foreign");

    const wtForgotten = join(tmp, "wt-forgotten");
    await addWorktreeWithCommit(repoDir, wtForgotten, "feat/forgotten");
    mergeBranchIntoMain(repoDir, "feat/forgotten");

    const harness = await makeHarness({ cwd: repoDir, configDir, stateDir });

    const missingPtrLane = makeLane({
      handle: "missing-ptr",
      worktree: wtMissingPtr,
      branch: "feat/missing-ptr",
    });
    const existingPtrLane = makeLane({
      handle: "existing-ptr",
      worktree: wtExistingPtr,
      branch: "feat/existing-ptr",
    });
    const foreignLane = makeLane({
      handle: "foreign-lane",
      host: "other-controller",
      worktree: wtForeign,
      branch: "feat/foreign",
    });
    const forgottenLane = makeLane({
      handle: "forgotten-lane",
      worktree: wtForgotten,
      branch: "feat/forgotten",
    });

    await writeLane(harness.context.local, missingPtrLane);
    await writeLane(harness.context.local, existingPtrLane);
    await writeLane(harness.context.local, foreignLane);
    await writeLane(harness.context.local, forgottenLane);

    await writePointer(harness.context, existingPtrLane);
    await writePointer(harness.context, forgottenLane);
    await forgetPointer(harness.context, forgottenLane);

    const pointersBefore = await listPointers(harness.context);
    const existingBefore = pointersBefore.find((p) => p.handle === "existing-ptr");
    expect(existingBefore).toBeDefined();

    const report = await harness.run(["worktrees"]);
    expect(report.code).toBe(0);
    expect(report.stdout).toContain("lane:missing-ptr");
    expect(report.stdout).toContain("lane:existing-ptr");
    expect(report.stdout).toContain("managed elsewhere");
    expect(report.stdout).toContain("forgotten");

    const pointersAfter = await listPointers(harness.context);
    expect(pointersAfter.some((p) => p.handle === "missing-ptr" && !p.forgotten)).toBe(true);
    expect(pointersAfter.some((p) => p.handle === "foreign-lane")).toBe(false);
    const forgottenAfter = pointersAfter.find((p) => p.handle === "forgotten-lane");
    expect(forgottenAfter?.forgotten).toBe(true);
    expect(pointersAfter.filter((p) => p.handle === "forgotten-lane")).toHaveLength(1);
    expect(pointersAfter.find((p) => p.handle === "existing-ptr")).toEqual(existingBefore);

    const prune = await harness.run(["worktrees", "--prune"]);
    expect(prune.code).toBe(0);
    expect(existsSync(wtForeign)).toBe(true);
    expect(existsSync(wtForgotten)).toBe(true);
  });

  test("unreachable remote host (selectDriver unavailable or driver.status throw) is skipped and reported while local worktrees still process", async () => {
    const tmp = await makeTempDir();
    const repoDir = join(tmp, "app");
    const remoteProjects = join(tmp, "remote-projects");
    const remoteRepo = join(remoteProjects, "app");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");

    await initRepo(repoDir);
    await initRepo(remoteRepo);
    await mkdir(configDir, { recursive: true });
    await writeFile(
      join(configDir, "config.yaml"),
      `hosts:\n  remote-a:\n    os: linux\n    projects: ${remoteProjects}\n    rex: remote-a-rex\n`,
      "utf8",
    );

    const wtLocal = join(tmp, "wt-local");
    await addWorktreeWithCommit(repoDir, wtLocal, "feat/local-done");
    mergeBranchIntoMain(repoDir, "feat/local-done");

    const wtRemote = join(tmp, "wt-remote");
    await addWorktreeWithCommit(remoteRepo, wtRemote, "feat/remote-done");
    mergeBranchIntoMain(remoteRepo, "feat/remote-done");

    const driver1 = createTestDriver({
      id: "rex",
      now: () => FIXED_NOW,
      unreachableHosts: ["remote-a-rex"],
    });
    const harness1 = await makeHarness({ cwd: repoDir, configDir, stateDir, driver: driver1 });
    const res1 = await harness1.run(["worktrees", "--prune"]);
    expect(res1.code).toBe(0);
    expect(res1.stderr).toContain("remote-a");
    expect(res1.stderr).toContain("unreachable");
    expect(existsSync(wtLocal)).toBe(false);
    expect(existsSync(wtRemote)).toBe(true);

    const driver2 = createTestDriver({ id: "rex", now: () => FIXED_NOW });
    const remoteSession = await driver2.open("remote-a-rex", {
      name: "remote-lane",
      cwd: wtRemote,
      windows: [{ panes: [{ run: "agent", agent: true }] }],
      mode: "window",
      focus: false,
    });
    const remoteLane = makeLane({
      handle: "remote-lane",
      host: "remote-a",
      worktree: wtRemote,
      branch: "feat/remote-done",
      session: remoteSession,
      headless: false,
    });
    const harness2 = await makeHarness({ cwd: repoDir, configDir, stateDir, driver: driver2 });
    await writeLane(harness2.context.local, remoteLane);

    const origStatus = driver2.status;
    driver2.status = async (session) => {
      if (session === remoteSession) {
        throw new LaneError("error", 'host "remote-a-rex" is unreachable');
      }
      return origStatus(session);
    };

    const res2 = await harness2.run(["worktrees", "--prune"]);
    expect(res2.code).toBe(0);
    expect(res2.stderr).toContain("remote-a");
    expect(res2.stderr).toContain("unreachable");
    expect(existsSync(wtRemote)).toBe(true);
  });

  test("concurrent pass race: worktree vanishing during removeLane counts as done with exit 0", async () => {
    const tmp = await makeTempDir();
    const repoDir = join(tmp, "app");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");
    await initRepo(repoDir);

    const wtRace = join(tmp, "wt-race");
    await addWorktreeWithCommit(repoDir, wtRace, "feat/race");
    mergeBranchIntoMain(repoDir, "feat/race");

    let raced = false;
    const harness = await makeHarness({
      cwd: repoDir,
      configDir,
      stateDir,
      async onExec(argv, opts, baseExec) {
        if (!raced && argv[0] === "git" && argv.includes("worktree") && argv.includes("remove")) {
          raced = true;
          await rm(wtRace, { recursive: true, force: true });
          git(repoDir, ["worktree", "prune"]);
          git(repoDir, ["branch", "-d", "feat/race"]);
          return { code: 128, stdout: "", stderr: "fatal: worktree already removed" };
        }
        return undefined;
      },
    });

    const lane = makeLane({ handle: "race-lane", worktree: wtRace, branch: "feat/race" });
    await writeLane(harness.context.local, lane);
    await writePointer(harness.context, lane);

    const res = await harness.run(["worktrees", "--prune"]);
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toContain("already removed");
    expect(existsSync(wtRace)).toBe(false);
    expect(await listPointers(harness.context)).toHaveLength(0);
  });

  test("main worktree is never removed even when clean, merged, and old", async () => {
    const tmp = await makeTempDir();
    const repoDir = join(tmp, "app");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");
    await initRepo(repoDir);

    const harness = await makeHarness({ cwd: repoDir, configDir, stateDir });
    const res = await harness.run(["worktrees", "--prune"]);

    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toBe("");
    expect(existsSync(repoDir)).toBe(true);
    const list = await worktreeList(harness.context.local, repoDir);
    expect(list).toHaveLength(1);
    expect(list[0].isMain).toBe(true);
  });

  test("conflicting flags exit 2 via CLI", async () => {
    const tmp = await makeTempDir();
    const repoDir = join(tmp, "app");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");
    await initRepo(repoDir);

    const harness = await makeHarness({ cwd: repoDir, configDir, stateDir });

    const conflict1 = await harness.run(["worktrees", "--keep", "a", "--no-keep", "a"]);
    expect(conflict1.code).toBe(2);
    expect(conflict1.stderr).toContain("cannot be used together");

    const conflict2 = await harness.run(["worktrees", "--keep", "a", "--prune"]);
    expect(conflict2.code).toBe(2);
    expect(conflict2.stderr).toContain("--prune");

    const conflict3 = await harness.run(["worktrees", "--no-keep", "a", "--lanes"]);
    expect(conflict3.code).toBe(2);
    expect(conflict3.stderr).toContain("--lanes");
  });

  test("reachable remote host scans clonePath, reconciles missing pointer, and prunes finished remote lane", async () => {
    const tmp = await makeTempDir();
    const repoDir = join(tmp, "app");
    const remoteProjects = join(tmp, "remote-projects");
    const remoteRepo = join(remoteProjects, "app");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");

    await initRepo(repoDir);
    await initRepo(remoteRepo);
    await mkdir(configDir, { recursive: true });
    await writeFile(
      join(configDir, "config.yaml"),
      `hosts:\n  remote-a:\n    os: linux\n    projects: ${remoteProjects}\n    rex: remote-a-rex\n`,
      "utf8",
    );

    const wtRemote = join(tmp, "wt-remote-clean");
    const remoteHead = await addWorktreeWithCommit(remoteRepo, wtRemote, "feat/remote-clean");
    mergeBranchIntoMain(remoteRepo, "feat/remote-clean");
    const published = join(tmp, "origin.git");
    git(tmp, ["clone", "--bare", remoteRepo, published]);
    git(remoteRepo, ["config", `url.${published}.insteadOf`, git(remoteRepo, ["config", "remote.origin.url"])]);

    const driver = createTestDriver({ id: "rex", now: () => FIXED_NOW });
    const harness = await makeHarness({ cwd: repoDir, configDir, stateDir, driver });
    const remoteLane = makeLane({
      handle: "remote-clean",
      host: "remote-a",
      worktree: wtRemote,
      branch: "feat/remote-clean",
    });
    await writeLane(harness.context.local, remoteLane);

    const report = await harness.run(["worktrees"]);
    expect(report.code).toBe(0);
    expect(report.stderr).toBe("");
    expect(report.stdout).toContain("remote-a");
    expect(report.stdout).toContain("lane:remote-clean");
    const ptrsAfterReport = await listPointers(harness.context);
    expect(ptrsAfterReport.some((p) => p.handle === "remote-clean" && p.host === "remote-a")).toBe(
      true,
    );

    const prune = await harness.run(["worktrees", "--prune", "--lanes"]);
    expect(prune.code).toBe(0);
    expect(prune.stderr).toBe("");
    expect(prune.stdout).toContain(`branch=feat/remote-clean commit=${remoteHead}`);
    expect(existsSync(wtRemote)).toBe(false);
    const ptrsAfterPrune = await listPointers(harness.context);
    expect(ptrsAfterPrune.some((p) => p.handle === "remote-clean")).toBe(false);
  });

  test("prunable missing worktree does not abort local host scan or block pruning sibling worktrees", async () => {
    const tmp = await makeTempDir();
    const repoDir = join(tmp, "app");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");
    await initRepo(repoDir);

    const wtGone = join(tmp, "wt-gone");
    await addWorktreeWithCommit(repoDir, wtGone, "feat/gone");
    await rm(wtGone, { recursive: true, force: true });

    const wtReady = join(tmp, "wt-ready");
    await addWorktreeWithCommit(repoDir, wtReady, "feat/ready");
    mergeBranchIntoMain(repoDir, "feat/ready");

    const harness = await makeHarness({ cwd: repoDir, configDir, stateDir });
    const res = await harness.run(["worktrees", "--prune"]);

    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(existsSync(wtReady)).toBe(false);
  });

  test("linked worktree on default branch is never pruned even when main checkout is on another branch", async () => {
    const tmp = await makeTempDir();
    const repoDir = join(tmp, "app");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");
    await initRepo(repoDir);

    git(repoDir, ["checkout", "-q", "-b", "other-branch"]);
    const wtMain = join(tmp, "wt-main-branch");
    git(repoDir, ["worktree", "add", "-q", wtMain, "main"]);

    const harness = await makeHarness({ cwd: repoDir, configDir, stateDir });
    const res = await harness.run(["worktrees", "--prune"]);

    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(existsSync(wtMain)).toBe(true);
    const branches = await branchList(harness.context.local, repoDir);
    expect(branches).toContain("main");
  });

  test("remote clonePath belonging to a different project with the same basename is skipped", async () => {
    const tmp = await makeTempDir();
    const repoDir = join(tmp, "app");
    const remoteProjects = join(tmp, "remote-projects");
    const remoteRepo = join(remoteProjects, "app");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");

    await initRepo(repoDir, { remoteUrl: "https://github.com/demo/app.git" });
    await initRepo(remoteRepo, { remoteUrl: "https://github.com/other/app.git" });
    await mkdir(configDir, { recursive: true });
    await writeFile(
      join(configDir, "config.yaml"),
      `hosts:\n  remote-a:\n    os: linux\n    projects: ${remoteProjects}\n    rex: remote-a-rex\n`,
      "utf8",
    );

    const wtOther = join(tmp, "wt-other-project");
    await addWorktreeWithCommit(remoteRepo, wtOther, "feat/other");
    mergeBranchIntoMain(remoteRepo, "feat/other");

    const driver = createTestDriver({ id: "rex", now: () => FIXED_NOW });
    const harness = await makeHarness({ cwd: repoDir, configDir, stateDir, driver });
    const foreignProjectLane = makeLane({
      handle: "other-lane",
      project: "other/app",
      host: "remote-a",
      worktree: wtOther,
      branch: "feat/other",
    });
    await writeLane(harness.context.local, foreignProjectLane);

    const report = await harness.run(["worktrees"]);
    expect(report.code).toBe(0);
    expect(report.stdout).not.toContain("remote-a");
    expect(report.stdout).not.toContain("feat/other");
    expect(await listPointers(harness.context)).toHaveLength(0);

    const prune = await harness.run(["worktrees", "--prune"]);
    expect(prune.code).toBe(0);
    expect(existsSync(wtOther)).toBe(true);
  });

  test("branch delete failure after worktree removal reports error on stderr and exits 1", async () => {
    const tmp = await makeTempDir();
    const repoDir = join(tmp, "app");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");
    await initRepo(repoDir);

    const wtFailBranch = join(tmp, "wt-branch-fail");
    await addWorktreeWithCommit(repoDir, wtFailBranch, "feat/branch-fail");
    mergeBranchIntoMain(repoDir, "feat/branch-fail");

    const harness = await makeHarness({
      cwd: repoDir,
      configDir,
      stateDir,
      async onExec(argv) {
        if (argv[0] === "git" && argv.includes("branch") && argv.includes("-d")) {
          return { code: 1, stdout: "", stderr: "error: the branch 'feat/branch-fail' is not fully merged" };
        }
        return undefined;
      },
    });

    const res = await harness.run(["worktrees", "--prune"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("Error removing");
    expect(res.stdout).not.toContain("already removed");
    const branches = await branchList(harness.context.local, repoDir);
    expect(branches).toContain("feat/branch-fail");
  });

  test("--keep and --no-keep work for remote worktree paths including untracked remote worktrees", async () => {
    const tmp = await makeTempDir();
    const repoDir = join(tmp, "app");
    const remoteProjects = join(tmp, "remote-projects");
    const remoteRepo = join(remoteProjects, "app");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");

    await initRepo(repoDir);
    await initRepo(remoteRepo);
    await mkdir(configDir, { recursive: true });
    await writeFile(
      join(configDir, "config.yaml"),
      `hosts:\n  remote-a:\n    os: linux\n    projects: ${remoteProjects}\n    rex: remote-a-rex\n`,
      "utf8",
    );

    const wtRemoteUntracked = join(tmp, "wt-remote-untracked");
    await addWorktreeWithCommit(remoteRepo, wtRemoteUntracked, "feat/remote-untracked");
    mergeBranchIntoMain(remoteRepo, "feat/remote-untracked");
    const published = join(tmp, "origin.git");
    git(tmp, ["clone", "--bare", remoteRepo, published]);
    git(remoteRepo, ["config", `url.${published}.insteadOf`, git(remoteRepo, ["config", "remote.origin.url"])]);

    const driver = createTestDriver({ id: "rex", now: () => FIXED_NOW });
    const harness = await makeHarness({ cwd: repoDir, configDir, stateDir, driver });

    const keepRes = await harness.run(["worktrees", "--keep", wtRemoteUntracked]);
    expect(keepRes.code).toBe(0);
    expect(keepRes.stdout).toContain("remote-a");
    const wtDir = await gitDir(harness.context.local, wtRemoteUntracked);
    expect(existsSync(join(wtDir, "lane-keep"))).toBe(true);

    const pruneKept = await harness.run(["worktrees", "--prune"]);
    expect(pruneKept.code).toBe(0);
    expect(existsSync(wtRemoteUntracked)).toBe(true);

    const unkeepRes = await harness.run(["worktrees", "--no-keep", wtRemoteUntracked]);
    expect(unkeepRes.code).toBe(0);
    expect(existsSync(join(wtDir, "lane-keep"))).toBe(false);

    const pruneUnkept = await harness.run(["worktrees", "--prune"]);
    expect(pruneUnkept.code).toBe(0);
    expect(existsSync(wtRemoteUntracked)).toBe(false);
  });

  test("forgotten lane with unavailable mux and one corrupt worktree do not abort the host scan", async () => {
    const tmp = await makeTempDir();
    const repoDir = join(tmp, "app");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");
    await initRepo(repoDir);

    const wtForgotten = join(tmp, "wt-forgotten-mux");
    await addWorktreeWithCommit(repoDir, wtForgotten, "feat/forgotten-mux");
    mergeBranchIntoMain(repoDir, "feat/forgotten-mux");

    const wtCorrupt = join(tmp, "wt-corrupt");
    await addWorktreeWithCommit(repoDir, wtCorrupt, "feat/corrupt");
    mergeBranchIntoMain(repoDir, "feat/corrupt");

    const wtGood = join(tmp, "wt-good");
    await addWorktreeWithCommit(repoDir, wtGood, "feat/good");
    mergeBranchIntoMain(repoDir, "feat/good");

    const driver = createTestDriver({ id: "rex", now: () => FIXED_NOW });
    const harness = await makeHarness({
      cwd: repoDir,
      configDir,
      stateDir,
      driver,
      async onExec(argv) {
        if (argv[0] === "git" && argv.includes(wtCorrupt) && argv.includes("status")) {
          return { code: 128, stdout: "", stderr: "fatal: index file corrupt" };
        }
        return undefined;
      },
    });

    const origDriverFor = harness.context.driverFor;
    harness.context.driverFor = async (mux) => {
      if (mux === "herdr") {
        throw new LaneError("error", "herdr server unavailable");
      }
      return origDriverFor(mux);
    };

    const forgottenLane = makeLane({
      handle: "forgotten-herdr",
      mux: "herdr",
      session: "herdr-session-1",
      headless: false,
      worktree: wtForgotten,
      branch: "feat/forgotten-mux",
    });
    await writeLane(harness.context.local, forgottenLane);
    await writePointer(harness.context, forgottenLane);
    await forgetPointer(harness.context, forgottenLane);

    const res = await harness.run(["worktrees", "--prune"]);
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(existsSync(wtForgotten)).toBe(true);
    expect(existsSync(wtCorrupt)).toBe(true);
    expect(existsSync(wtGood)).toBe(false);
  });

  test("unborn local repository lists worktree without unreachable-host warning and prunes nothing", async () => {
    const tmp = await makeTempDir();
    const repoDir = join(tmp, "unborn");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");
    await mkdir(repoDir, { recursive: true });
    git(repoDir, ["init", "-q", "-b", "main"]);

    const harness = await makeHarness({ cwd: repoDir, configDir, stateDir, ghShouldFail: true });

    const report = await harness.run(["worktrees"]);
    expect(report.code).toBe(0);
    expect(report.stderr).toBe("");
    expect(report.stdout).toContain("local");
    expect(report.stdout).toContain("unmerged");

    const prune = await harness.run(["worktrees", "--prune"]);
    expect(prune.code).toBe(0);
    expect(prune.stderr).toBe("");
    expect(existsSync(repoDir)).toBe(true);
  });

  test("reconciling a moved remote lane writes pointer with actual wt.path", async () => {
    const tmp = await makeTempDir();
    const repoDir = join(tmp, "app");
    const remoteProjects = join(tmp, "remote-projects");
    const remoteRepo = join(remoteProjects, "app");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");

    await initRepo(repoDir);
    await initRepo(remoteRepo);
    await mkdir(configDir, { recursive: true });
    await writeFile(
      join(configDir, "config.yaml"),
      `hosts:\n  remote-a:\n    os: linux\n    projects: ${remoteProjects}\n    rex: remote-a-rex\n`,
      "utf8",
    );

    const wtMoved = join(tmp, "wt-moved-actual");
    await addWorktreeWithCommit(remoteRepo, wtMoved, "feat/moved");

    const driver = createTestDriver({ id: "rex", now: () => FIXED_NOW });
    const harness = await makeHarness({ cwd: repoDir, configDir, stateDir, driver });
    const staleLane = makeLane({
      handle: "moved-lane",
      host: "remote-a",
      worktree: join(tmp, "wt-old-stale-path"),
      branch: "feat/moved",
    });
    const dir = await gitDir(harness.context.local, wtMoved);
    await writeFile(join(dir, "lane.json"), `${JSON.stringify(staleLane, null, 2)}\n`, "utf8");

    const report = await harness.run(["worktrees"]);
    expect(report.code).toBe(0);
    const pointers = await listPointers(harness.context);
    const ptr = pointers.find((p) => p.handle === "moved-lane" && p.host === "remote-a");
    expect(ptr?.worktree).toBe(wtMoved);
  });

  test("main_branch set to origin/main or refs/heads/main still protects linked worktree on main from pruning", async () => {
    const tmp = await makeTempDir();
    const repoDir = join(tmp, "app");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");
    await initRepo(repoDir);

    const head = git(repoDir, ["rev-parse", "HEAD"]);
    git(repoDir, ["update-ref", "refs/remotes/origin/main", head]);
    git(repoDir, ["checkout", "-q", "-b", "other-branch"]);
    const wtMain = join(tmp, "wt-main-ref");
    git(repoDir, ["worktree", "add", "-q", wtMain, "main"]);

    await mkdir(configDir, { recursive: true });
    for (const mainBranch of ["origin/main", "refs/heads/main"]) {
      await writeFile(join(configDir, "config.yaml"), `main_branch: ${mainBranch}\n`, "utf8");
      const harness = await makeHarness({ cwd: repoDir, configDir, stateDir });
      const res = await harness.run(["worktrees", "--prune"]);
      expect(res.code).toBe(0);
      expect(existsSync(wtMain)).toBe(true);
      const branches = await branchList(harness.context.local, repoDir);
      expect(branches).toContain("main");
    }
  });

  test("lane marked forgotten during scan is not pruned and its forgotten pointer is preserved", async () => {
    const tmp = await makeTempDir();
    const repoDir = join(tmp, "app");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");
    await initRepo(repoDir);

    const wtMidForgot = join(tmp, "wt-mid-forgot");
    await addWorktreeWithCommit(repoDir, wtMidForgot, "feat/mid-forgot");
    mergeBranchIntoMain(repoDir, "feat/mid-forgot");

    const midLane = makeLane({
      handle: "mid-forgot",
      worktree: wtMidForgot,
      branch: "feat/mid-forgot",
    });

    let forgotInjected = false;
    /** @type {Awaited<ReturnType<typeof makeHarness>>} */
    let harness;
    harness = await makeHarness({
      cwd: repoDir,
      configDir,
      stateDir,
      async onExec(argv) {
        if (!forgotInjected && argv[0] === "git" && argv.includes(wtMidForgot) && argv.includes("status")) {
          forgotInjected = true;
          await forgetPointer(harness.context, midLane);
        }
        return undefined;
      },
    });
    await writeLane(harness.context.local, midLane);

    const res = await harness.run(["worktrees", "--prune"]);
    expect(res.code).toBe(0);
    expect(forgotInjected).toBe(true);
    expect(existsSync(wtMidForgot)).toBe(true);
    const pointers = await listPointers(harness.context);
    const ptr = pointers.find((p) => p.handle === "mid-forgot");
    expect(ptr?.forgotten).toBe(true);
  });

  test("--keep and --no-keep throw ambiguous when two reachable remote hosts share the same worktree path", async () => {
    const tmp = await makeTempDir();
    const repoDir = join(tmp, "app");
    const remoteProjects = join(tmp, "remote-projects");
    const remoteRepo = join(remoteProjects, "app");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");

    await initRepo(repoDir);
    await initRepo(remoteRepo);
    await mkdir(configDir, { recursive: true });
    await writeFile(
      join(configDir, "config.yaml"),
      [
        "hosts:",
        "  remote-a:",
        "    os: linux",
        `    projects: ${remoteProjects}`,
        "    rex: remote-a-rex",
        "  remote-b:",
        "    os: linux",
        `    projects: ${remoteProjects}`,
        "    rex: remote-b-rex",
        "",
      ].join("\n"),
      "utf8",
    );

    const sharedWt = join(tmp, "wt-shared-path");
    await addWorktreeWithCommit(remoteRepo, sharedWt, "feat/shared");

    const driver = createTestDriver({ id: "rex", now: () => FIXED_NOW });
    const harness = await makeHarness({ cwd: repoDir, configDir, stateDir, driver });

    const keepRes = await harness.run(["worktrees", "--keep", sharedWt]);
    expect(keepRes.code).toBe(4);
    expect(keepRes.stderr).toContain("ambiguous_target");
    expect(keepRes.stderr).toContain("remote-a");
    expect(keepRes.stderr).toContain("remote-b");
    const wtDir = await gitDir(harness.context.local, sharedWt);
    expect(existsSync(join(wtDir, "lane-keep"))).toBe(false);

    const unkeepRes = await harness.run(["worktrees", "--no-keep", sharedWt]);
    expect(unkeepRes.code).toBe(4);
    expect(unkeepRes.stderr).toContain("ambiguous_target");
  });

  test("--keep with an invalid --mux propagates unknown multiplexer error instead of agent_not_found", async () => {
    const tmp = await makeTempDir();
    const repoDir = join(tmp, "app");
    const remoteProjects = join(tmp, "remote-projects");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");

    await initRepo(repoDir);
    await mkdir(configDir, { recursive: true });
    await writeFile(
      join(configDir, "config.yaml"),
      `hosts:\n  remote-a:\n    os: linux\n    projects: ${remoteProjects}\n    rex: remote-a-rex\n`,
      "utf8",
    );

    const driver = createTestDriver({ id: "rex", now: () => FIXED_NOW });
    const harness = await makeHarness({ cwd: repoDir, configDir, stateDir, driver });

    const res = await harness.run(["worktrees", "--keep", "/remote/missing-wt", "--mux", "bogus"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('unknown multiplexer "bogus"');
    expect(res.stderr).not.toContain("agent_not_found");
  });

  test("case-insensitive remote projectOf matching works and bad main_branch surfaces warning instead of hiding worktrees", async () => {
    const tmp = await makeTempDir();
    const repoDir = join(tmp, "app");
    const remoteProjects = join(tmp, "remote-projects");
    const remoteRepo = join(remoteProjects, "app");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");

    await initRepo(repoDir, { remoteUrl: "https://github.com/demo/app.git" });
    await initRepo(remoteRepo, { remoteUrl: "https://github.com/Demo/app.git" });
    await mkdir(configDir, { recursive: true });
    await writeFile(
      join(configDir, "config.yaml"),
      `hosts:\n  remote-a:\n    os: linux\n    projects: ${remoteProjects}\n    rex: remote-a-rex\n`,
      "utf8",
    );

    const wtRemote = join(tmp, "wt-case");
    await addWorktreeWithCommit(remoteRepo, wtRemote, "feat/case");
    mergeBranchIntoMain(remoteRepo, "feat/case");

    const driver = createTestDriver({ id: "rex", now: () => FIXED_NOW });
    const harness = await makeHarness({ cwd: repoDir, configDir, stateDir, driver });

    const report = await harness.run(["worktrees"]);
    expect(report.code).toBe(0);
    expect(report.stdout).toContain("remote-a");
    expect(report.stdout).toContain("feat/case");

    await writeFile(
      join(configDir, "config.yaml"),
      "main_branch: nonexistent-default-branch\n",
      "utf8",
    );
    const wtLocal = join(tmp, "wt-typo");
    await addWorktreeWithCommit(repoDir, wtLocal, "feat/typo");
    const badBaseReport = await harness.run(["worktrees"]);
    expect(badBaseReport.code).toBe(0);
    expect(badBaseReport.stderr).toContain("nonexistent-default-branch");
  });

  test("--keep and --no-keep resolve symlinked remote worktree paths on single and ambiguous hosts", async () => {
    const tmp = await makeTempDir("lane-worktrees-symlink-");
    const repoDir = join(tmp, "app");
    const realRoot = join(tmp, "real-root");
    const linkRoot = join(tmp, "link-root");
    const remoteProjects = join(realRoot, "remote-projects");
    const remoteRepo = join(remoteProjects, "app");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");

    await initRepo(repoDir);
    await initRepo(remoteRepo);
    await symlink(realRoot, linkRoot, process.platform === "win32" ? "junction" : "dir");
    await mkdir(configDir, { recursive: true });
    await writeFile(
      join(configDir, "config.yaml"),
      `hosts:\n  remote-a:\n    os: linux\n    projects: ${remoteProjects}\n    rex: remote-a-rex\n`,
      "utf8",
    );

    const wtReal = join(realRoot, "wt-symlinked");
    const wtViaLink = join(linkRoot, "wt-symlinked");
    await addWorktreeWithCommit(remoteRepo, wtReal, "feat/symlinked");

    const driver = createTestDriver({ id: "rex", now: () => FIXED_NOW });
    const harness = await makeHarness({ cwd: repoDir, configDir, stateDir, driver });

    const keepRes = await harness.run(["worktrees", "--keep", wtViaLink]);
    expect(keepRes.code).toBe(0);
    const wtDir = await gitDir(harness.context.local, wtReal);
    expect(existsSync(join(wtDir, "lane-keep"))).toBe(true);

    const unkeepRes = await harness.run(["worktrees", "--no-keep", wtViaLink]);
    expect(unkeepRes.code).toBe(0);
    expect(existsSync(join(wtDir, "lane-keep"))).toBe(false);

    await writeFile(
      join(configDir, "config.yaml"),
      [
        "hosts:",
        "  remote-a:",
        "    os: linux",
        `    projects: ${remoteProjects}`,
        "    rex: remote-a-rex",
        "  remote-b:",
        "    os: linux",
        `    projects: ${remoteProjects}`,
        "    rex: remote-b-rex",
        "",
      ].join("\n"),
      "utf8",
    );

    const ambigRes = await harness.run(["worktrees", "--keep", wtViaLink]);
    expect(ambigRes.code).toBe(4);
    expect(ambigRes.stderr).toContain("ambiguous_target");
  });

  test("--keep rejects bare names and relative paths on remote hosts instead of resolving against remote cwd", async () => {
    const tmp = await makeTempDir("lane-worktrees-rel-");
    const repoDir = join(tmp, "app");
    const remoteProjects = join(tmp, "remote-projects");
    const remoteRepo = join(remoteProjects, "app");
    const hostHome = join(tmp, "host-home");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");

    await initRepo(repoDir);
    await initRepo(remoteRepo);
    await mkdir(hostHome, { recursive: true });
    await mkdir(configDir, { recursive: true });
    await writeFile(
      join(configDir, "config.yaml"),
      `hosts:\n  remote-a:\n    os: linux\n    projects: ${remoteProjects}\n    rex: remote-a-rex\n`,
      "utf8",
    );

    const remoteScratch = join(hostHome, "scratch");
    await addWorktreeWithCommit(remoteRepo, remoteScratch, "feat/scratch");

    const driver = createTestDriver({ id: "rex", now: () => FIXED_NOW });
    const harness = await makeHarness({ cwd: repoDir, configDir, stateDir, driver });
    const baseIoFor = harness.context.ioFor;
    harness.context.ioFor = async (host, mux) => {
      const io = await baseIoFor(host, mux);
      if (host !== "remote-a") return io;
      return {
        ...io,
        exec(argv, opts) {
          return io.exec(argv, { ...opts, cwd: opts?.cwd ?? hostHome });
        },
      };
    };

    const bareRes = await harness.run(["worktrees", "--keep", "scratch"]);
    expect(bareRes.code).toBe(5);
    const relRes = await harness.run(["worktrees", "--keep", "./scratch"]);
    expect(relRes.code).toBe(5);
    const wtDir = await gitDir(harness.context.local, remoteScratch);
    expect(existsSync(join(wtDir, "lane-keep"))).toBe(false);
  });

  test("--keep and --no-keep resolve link/../wt physically on remote hosts without mutating sibling worktree", async () => {
    const tmp = await makeTempDir("lane-worktrees-dotdot-");
    const repoDir = join(tmp, "app");
    const remoteProjects = join(tmp, "remote-projects");
    const remoteRepo = join(remoteProjects, "app");
    const realChild = join(tmp, "real", "child");
    const linkToChild = join(tmp, "link");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");

    await initRepo(repoDir);
    await initRepo(remoteRepo);
    await mkdir(realChild, { recursive: true });
    await symlink(realChild, linkToChild, process.platform === "win32" ? "junction" : "dir");
    await mkdir(configDir, { recursive: true });
    await writeFile(
      join(configDir, "config.yaml"),
      `hosts:\n  remote-a:\n    os: linux\n    projects: ${remoteProjects}\n    rex: remote-a-rex\n`,
      "utf8",
    );

    const wtReal = join(tmp, "real", "wt-target");
    const wtWrong = join(tmp, "wt-target");
    await addWorktreeWithCommit(remoteRepo, wtReal, "feat/real-target");
    await addWorktreeWithCommit(remoteRepo, wtWrong, "feat/wrong-target");

    const driver = createTestDriver({ id: "rex", now: () => FIXED_NOW });
    const harness = await makeHarness({ cwd: repoDir, configDir, stateDir, driver });

    const wtWrongDir = await gitDir(harness.context.local, wtWrong);
    const wtRealDir = await gitDir(harness.context.local, wtReal);
    await writeFile(join(wtWrongDir, "lane-keep"), "keep\n", "utf8");

    const dotdotPath = `${tmp}/link/../wt-target`;
    const keepRes = await harness.run(["worktrees", "--keep", dotdotPath]);
    expect(keepRes.code).toBe(0);
    expect(existsSync(join(wtRealDir, "lane-keep"))).toBe(true);
    expect(existsSync(join(wtWrongDir, "lane-keep"))).toBe(true);

    const unkeepRes = await harness.run(["worktrees", "--no-keep", dotdotPath]);
    expect(unkeepRes.code).toBe(0);
    expect(existsSync(join(wtRealDir, "lane-keep"))).toBe(false);
    expect(existsSync(join(wtWrongDir, "lane-keep"))).toBe(true);
  });

  test("--keep and --no-keep match canonical CLI path against symlinked remote wt.path", async () => {
    const tmp = await makeTempDir("lane-worktrees-moved-parent-");
    const repoDir = join(tmp, "app");
    const remoteProjects = join(tmp, "remote-projects");
    const remoteRepo = join(remoteProjects, "app");
    const oldParent = join(tmp, "old-parent");
    const newParent = join(tmp, "new-parent");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");

    await initRepo(repoDir);
    await initRepo(remoteRepo);
    await mkdir(oldParent, { recursive: true });
    await mkdir(configDir, { recursive: true });
    await writeFile(
      join(configDir, "config.yaml"),
      `hosts:\n  remote-a:\n    os: linux\n    projects: ${remoteProjects}\n    rex: remote-a-rex\n`,
      "utf8",
    );

    const wtOld = join(oldParent, "wt-moved-parent");
    await addWorktreeWithCommit(remoteRepo, wtOld, "feat/moved-parent");
    await rename(oldParent, newParent);
    await symlink(newParent, oldParent, process.platform === "win32" ? "junction" : "dir");

    const wtNew = join(newParent, "wt-moved-parent");
    const driver = createTestDriver({ id: "rex", now: () => FIXED_NOW });
    const harness = await makeHarness({ cwd: repoDir, configDir, stateDir, driver });

    const keepRes = await harness.run(["worktrees", "--keep", wtNew]);
    expect(keepRes.code).toBe(0);
    const wtDir = await gitDir(harness.context.local, wtNew);
    expect(existsSync(join(wtDir, "lane-keep"))).toBe(true);

    const unkeepRes = await harness.run(["worktrees", "--no-keep", wtNew]);
    expect(unkeepRes.code).toBe(0);
    expect(existsSync(join(wtDir, "lane-keep"))).toBe(false);
  });

  describe("prune with squash-merged pull requests", () => {
    async function setup({ ghShouldFail = false } = {}) {
      const tmp = await makeTempDir();
      const repoDir = join(tmp, "app");
      const remoteProjects = join(tmp, "remote-projects");
      const remoteRepo = join(remoteProjects, "app");
      const configDir = join(tmp, "config");
      const origin = join(tmp, "origin.git");

      await initRepo(repoDir);
      await initRepo(remoteRepo);
      git(tmp, ["clone", "--bare", "-q", repoDir, origin]);
      git(remoteRepo, ["config", `url.${origin}.insteadOf`, git(remoteRepo, ["config", "remote.origin.url"])]);
      await mkdir(configDir);
      await writeFile(join(configDir, "config.yaml"),
        `hosts:\n  linux-host:\n    os: linux\n    projects: ${remoteProjects}\n    rex: test-linux-host\n`,
        "utf8",
      );

      const prs = [];
      const harnessOpts = { cwd: repoDir, configDir, stateDir: join(tmp, "state"), prs };
      const harness = await makeHarness({ ...harnessOpts, ghShouldFail });

      async function addLane(handle, host = "linux-host") {
        const repo = host === "local" ? repoDir : remoteRepo;
        const branch = `feat/${handle}`;
        const worktree = join(tmp, handle);
        const base = "deleted-base";
        const head = await addWorktreeWithCommit(repo, worktree, branch);
        const lane = makeLane({ handle, worktree, branch, host, base });
        await writeLane(harness.context.local, lane);
        prs.push(makePr({ number: prs.length + 1, state: "merged", branch, head, base }));
        return { lane, repo, head };
      }

      return { harness, harnessOpts, addLane, prs };
    }

    test("prunes a host worktree at its own merged PR head", async () => {
      const { harness, addLane } = await setup();
      const { lane, repo, head } = await addLane("squashed");

      const result = await harness.run(["worktrees", "--prune"]);

      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(existsSync(lane.worktree)).toBe(false);
      expect(await branchList(harness.context.local, repo)).not.toContain(lane.branch);
      expect(await listPointers(harness.context)).toHaveLength(0);
      expect(result.stdout).toContain(`branch=${lane.branch} commit=${head}`);
      expect(result.ghCallCount).toBe(1);
    });

    test("keeps a host worktree one commit beyond its merged PR head", async () => {
      const { harness, addLane, prs } = await setup();
      const { lane, repo } = await addLane("ahead");
      const { lane: matched } = await addLane("matched");
      git(lane.worktree, ["commit", "-q", "--allow-empty", "-m", "commit after merge"], {
        GIT_AUTHOR_DATE: OLD_COMMIT_DATE,
        GIT_COMMITTER_DATE: OLD_COMMIT_DATE,
      });
      const head = git(lane.worktree, ["rev-parse", "HEAD"]);
      prs.push(
        makePr({ number: 3, state: "open", branch: lane.branch, head }),
        makePr({ number: 4, state: "merged", branch: "feat/other", head }),
      );

      const result = await harness.run(["worktrees", "--prune", "--lanes"]);

      expect(result.code).toBe(0);
      expect(existsSync(lane.worktree)).toBe(true);
      expect(git(repo, ["rev-parse", `refs/heads/${lane.branch}`])).toBe(head);
      expect((await listPointers(harness.context)).map((pointer) => pointer.handle)).toContain(lane.handle);
      expect(existsSync(matched.worktree)).toBe(false);
    });

    test("keeps a host worktree when the PR list fails and prunes it on a successful retry", async () => {
      const { harness, harnessOpts, addLane } = await setup({ ghShouldFail: true });
      const { lane, repo, head } = await addLane("retry");
      const argv = ["worktrees", "--prune"];

      const failedLookup = await harness.run(argv);

      expect(failedLookup.code).toBe(0);
      expect(failedLookup.ghCallCount).toBe(1);
      expect(existsSync(lane.worktree)).toBe(true);
      expect(git(repo, ["rev-parse", `refs/heads/${lane.branch}`])).toBe(head);
      expect(await listPointers(harness.context)).toHaveLength(1);

      const retry = await makeHarness(harnessOpts);
      expect((await retry.run(argv)).code).toBe(0);
      expect(existsSync(lane.worktree)).toBe(false);
    });

    test("keeps a host worktree whose PR head moves during session close", async () => {
      const { harness, addLane } = await setup();
      const { lane, repo, head } = await addLane("moving");
      const { driver } = harness;
      const window = await driver.open("test-linux-host", {
        name: "shell", cwd: lane.worktree, windows: [{ panes: [{ run: "echo shell" }] }], mode: "window",
      });
      await writeLane(harness.context.local, { ...lane, headless: false, extraWindows: [window] });
      const close = driver.close.bind(driver);
      driver.close = async (ref) => {
        if (ref === window) git(lane.worktree, ["commit", "-q", "--allow-empty", "-m", "commit during close"]);
        await close(ref);
      };

      const result = await harness.run(["worktrees", "--prune", "--lanes"]);

      expect(existsSync(lane.worktree)).toBe(true);
      expect(await driver.alive(window)).toBe(false);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("moved during the check");
      expect(await listPointers(harness.context)).toHaveLength(1);
      expect(git(repo, ["rev-parse", `refs/heads/${lane.branch}^`])).toBe(head);
    });

    test("preserves local squash-merge pruning in a run with a matching host lane", async () => {
      const { harness, addLane } = await setup();
      const { lane: local, repo } = await addLane("local-squashed", "local");
      const { lane: remote } = await addLane("host-squashed");

      const result = await harness.run(["worktrees", "--prune", "--lanes"]);

      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(existsSync(local.worktree)).toBe(false);
      expect(await branchList(harness.context.local, repo)).not.toContain(local.branch);
      expect(existsSync(remote.worktree)).toBe(false);
    });
  });

  test("remote worktrees --prune compares against refs/remotes/origin/<base> after fetch, not stale local base", async () => {
    const tmp = await makeTempDir("lane-worktrees-remote-origin-base-");
    const bareOrigin = join(tmp, "origin.git");
    const repoDir = join(tmp, "app");
    const remoteProjects = join(tmp, "remote-projects");
    const remoteRepo = join(remoteProjects, "app");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");

    await mkdir(bareOrigin, { recursive: true });
    git(bareOrigin, ["init", "--bare", "-b", "main"]);
    await initRepo(repoDir);
    git(repoDir, ["remote", "set-url", "origin", bareOrigin]);
    git(repoDir, ["push", "-u", "origin", "main"]);

    await mkdir(remoteProjects, { recursive: true });
    git(remoteProjects, ["clone", bareOrigin, "app"]);

    await writeFile(join(repoDir, "upstream.txt"), "advance origin\n", "utf8");
    git(repoDir, ["add", "upstream.txt"]);
    git(repoDir, ["commit", "-m", "advance origin main"], {
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
    });
    git(repoDir, ["push", "origin", "main"]);

    git(remoteRepo, ["fetch", "origin", "refs/heads/main:refs/remotes/origin/main"]);

    const wtClean = join(remoteProjects, "app__worktrees", "from-origin-clean");
    git(remoteRepo, ["worktree", "add", "-q", "--no-track", "-b", "feat/from-origin-clean", wtClean, "refs/remotes/origin/main"]);

    const wtAhead = join(remoteProjects, "app__worktrees", "from-origin-ahead");
    git(remoteRepo, ["worktree", "add", "-q", "--no-track", "-b", "feat/from-origin-ahead", wtAhead, "refs/remotes/origin/main"]);
    await writeFile(join(wtAhead, "ahead.txt"), "unmerged\n", "utf8");
    git(wtAhead, ["add", "ahead.txt"]);
    git(wtAhead, ["commit", "-m", "unmerged commit"], {
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
    });

    await mkdir(configDir, { recursive: true });
    await writeFile(
      join(configDir, "config.yaml"),
      `hosts:\n  remote-a:\n    os: linux\n    projects: ${remoteProjects}\n    rex: remote-a-rex\n`,
      "utf8",
    );

    const driver = createTestDriver({ id: "rex", now: () => FIXED_NOW });
    const harness = await makeHarness({ cwd: repoDir, configDir, stateDir, driver });

    const pruneRes = await harness.run(["worktrees", "--prune"]);
    expect(pruneRes.stderr).toBe("");
    expect(pruneRes.code).toBe(0);
    expect(existsSync(wtClean)).toBe(false);
    expect(existsSync(wtAhead)).toBe(true);
  });

  test("remote worktrees --prune honors custom main_branch on teardown and fails safe on rewound or unreachable origin", async () => {
    const tmp = await makeTempDir("lane-worktrees-remote-r2-");
    const bareOrigin = join(tmp, "origin.git");
    const repoDir = join(tmp, "app");
    const remoteProjects = join(tmp, "remote-projects");
    const remoteRepo = join(remoteProjects, "app");
    const configDir = join(tmp, "config");
    const stateDir = join(tmp, "state");

    await mkdir(bareOrigin, { recursive: true });
    git(bareOrigin, ["init", "--bare", "-b", "main"]);
    await initRepo(repoDir);
    git(repoDir, ["remote", "set-url", "origin", bareOrigin]);
    git(repoDir, ["push", "-u", "origin", "main"]);

    git(repoDir, ["checkout", "-b", "develop"]);
    await writeFile(join(repoDir, "dev.txt"), "develop\n", "utf8");
    git(repoDir, ["add", "dev.txt"]);
    git(repoDir, ["commit", "-m", "develop commit"], {
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
    });
    git(repoDir, ["push", "-u", "origin", "develop"]);
    git(repoDir, ["checkout", "main"]);

    await mkdir(remoteProjects, { recursive: true });
    git(remoteProjects, ["clone", bareOrigin, "app"]);
    git(remoteRepo, ["fetch", "origin", "+refs/heads/develop:refs/remotes/origin/develop"]);

    const wtDev = join(remoteProjects, "app__worktrees", "from-develop");
    git(remoteRepo, [
      "worktree",
      "add",
      "-q",
      "--no-track",
      "-b",
      "feat/from-develop",
      wtDev,
      "refs/remotes/origin/develop",
    ]);

    await mkdir(configDir, { recursive: true });
    await writeFile(
      join(configDir, "config.yaml"),
      `main_branch: develop\nhosts:\n  remote-a:\n    os: linux\n    projects: ${remoteProjects}\n    rex: remote-a-rex\n`,
      "utf8",
    );

    const driver = createTestDriver({ id: "rex", now: () => FIXED_NOW });
    const harness = await makeHarness({ cwd: repoDir, configDir, stateDir, driver });

    // Listing and pruning classify the same host tip even when its tracking ref is stale.
    const cachedTip = git(remoteRepo, ["rev-parse", "main"]);
    git(remoteRepo, ["update-ref", "refs/remotes/origin/develop", cachedTip]);
    const listing = await harness.run(["worktrees"]);
    expect(listing.code).toBe(0);
    expect(git(remoteRepo, ["rev-parse", "origin/develop"])).toBe(git(wtDev, ["rev-parse", "HEAD"]));

    const pruneDev = await harness.run(["worktrees", "--prune"]);
    expect(pruneDev.stderr).toBe("");
    expect(pruneDev.code).toBe(0);
    expect(existsSync(wtDev)).toBe(false);
    expect(await branchList(harness.context.local, remoteRepo)).not.toContain("feat/from-develop");

    const wtRewind = join(remoteProjects, "app__worktrees", "rewound-dev");
    git(remoteRepo, [
      "worktree",
      "add",
      "-q",
      "--no-track",
      "-b",
      "feat/rewound-dev",
      wtRewind,
      "refs/remotes/origin/develop",
    ]);
    git(repoDir, ["checkout", "develop"]);
    git(repoDir, ["reset", "--hard", "HEAD~1"]);
    git(repoDir, ["push", "--force", "origin", "develop"]);
    git(repoDir, ["checkout", "main"]);

    const pruneRewound = await harness.run(["worktrees", "--prune"]);
    expect(pruneRewound.code).toBe(0);
    expect(existsSync(wtRewind)).toBe(true);

    git(remoteRepo, ["remote", "set-url", "origin", join(tmp, "missing-origin.git")]);
    git(remoteRepo, [
      "update-ref",
      "refs/remotes/origin/develop",
      git(wtRewind, ["rev-parse", "HEAD"]),
    ]);
    const pruneOffline = await harness.run(["worktrees", "--prune"]);
    expect(pruneOffline.code).toBe(0);
    expect(existsSync(wtRewind)).toBe(true);

    const tip = git(wtRewind, ["rev-parse", "HEAD"]);
    const exec = driver.exec.bind(driver);
    driver.exec = async (host, argv, opts) => argv.includes("remote.origin.url") && argv.includes("--get")
      ? { code: 1, stdout: "", stderr: "command timed out" }
      : exec(host, argv, opts);
    const pruneAfterTimeout = await harness.run(["worktrees", "--prune"]);
    expect(pruneAfterTimeout.code).toBe(0);
    expect(existsSync(wtRewind)).toBe(true);
    expect(git(remoteRepo, ["rev-parse", "refs/heads/feat/rewound-dev"])).toBe(tip);
  });
});
