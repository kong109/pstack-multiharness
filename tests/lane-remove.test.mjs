import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { main } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import {
  listPointers,
  projectOf,
  writeLane,
  writePointer,
} from "../plugins/pstack/skills/lane/scripts/lib/lanes.mjs";
import { buildDeferredTeardownArgv } from "../plugins/pstack/skills/lane/scripts/lib/teardown.mjs";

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

function branchExistsLocal(repo, branch) {
  const res = spawnSync("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
    cwd: repo,
    env: GIT_ENV,
  });
  return res.status === 0;
}

async function writeRelFile(root, relPath, content) {
  const full = join(root, relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, "utf8");
  return full;
}

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "lane-remove-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function initRepo(repoDir, files = {}) {
  await mkdir(repoDir, { recursive: true });
  git(repoDir, ["init", "-b", "main"]);
  await writeRelFile(repoDir, "README.md", "hello\n");
  for (const [relPath, content] of Object.entries(files)) {
    await writeRelFile(repoDir, relPath, content);
  }
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "init"]);
  return realpath(repoDir);
}

async function addWorktree(repoDir, wtDir, branch, startPoint = "main") {
  git(repoDir, ["worktree", "add", "-b", branch, wtDir, startPoint]);
  return realpath(wtDir);
}

async function commitFile(wtDir, relPath, content, message) {
  await writeRelFile(wtDir, relPath, content);
  git(wtDir, ["add", relPath]);
  git(wtDir, ["commit", "-m", message]);
}

function makeLaneRecord(overrides) {
  return {
    handle: "feat-alpha",
    project: "main-repo",
    host: "local",
    mux: "rex",
    worktree: "/tmp/wt",
    branch: "feat-alpha",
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
    createdAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

async function makeContext({
  cwd,
  rootDir,
  driver = createTestDriver(),
  stdin = undefined,
  self = undefined,
}) {
  const configDir = join(rootDir, ".xdg-config", "lane");
  const stateDir = join(rootDir, ".xdg-state", "lane");
  await mkdir(configDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });

  let stdout = "";
  let stderr = "";
  const ctx = defaultContext({
    cwd,
    home: rootDir,
    dirs: { config: configDir, state: stateDir },
    driverFor: async () => driver,
    ...(self ? { self } : {}),
    stdout: {
      write(chunk) {
        stdout += String(chunk);
        return true;
      },
    },
    stderr: {
      write(chunk) {
        stderr += String(chunk);
        return true;
      },
    },
  });
  if (stdin !== undefined) {
    /** @type {Record<string, unknown>} */ (ctx).stdin = stdin;
  }

  return {
    ctx,
    driver,
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

async function runLane(argv, opts) {
  const env = await makeContext(opts);
  const code = await main(argv, env.ctx);
  return {
    code,
    stdout: env.getStdout(),
    stderr: env.getStderr(),
    driver: env.driver,
    ctx: env.ctx,
  };
}

async function setupRemoteFixtures(tmp, { hostName = "box", handle = "remote-feat", branch = "remote-feat", base = "main" } = {}) {
  const bareOrigin = join(tmp, "origin.git");
  await mkdir(bareOrigin, { recursive: true });
  git(bareOrigin, ["init", "--bare", "-b", "main"]);
  const originReal = await realpath(bareOrigin);

  const localRepo = await initRepo(join(tmp, "proj-local"), {
    ".gitignore": "*.ignored\n",
  });
  git(localRepo, ["remote", "add", "origin", originReal]);
  git(localRepo, ["push", "-u", "origin", "main"]);

  const hostProjects = join(tmp, "host-projects");
  await mkdir(hostProjects, { recursive: true });
  const hostRepo = join(hostProjects, "proj-local");
  git(hostProjects, ["clone", originReal, "proj-local"]);
  const hostRepoReal = await realpath(hostRepo);

  const hostWorktree = await addWorktree(
    hostRepoReal,
    join(hostProjects, "proj-local__worktrees", handle),
    branch,
    base,
  );

  await writeRelFile(
    tmp,
    ".xdg-config/lane/config.yaml",
    [
      "hosts:",
      `  ${hostName}:`,
      "    os: linux",
      `    projects: ${await realpath(hostProjects)}`,
      `    rex: ${hostName}-rex`,
      "",
    ].join("\n"),
  );

  const driver = createTestDriver();
  const session = await driver.open(`${hostName}-rex`, {
    name: `lane-${handle}`,
    cwd: hostWorktree,
    windows: [{ panes: [{ run: "echo remote" }] }],
    mode: "window",
    focus: false,
  });

  const env = await makeContext({ cwd: localRepo, rootDir: tmp, driver });
  const project = await projectOf(env.ctx.local, localRepo);
  const lane = makeLaneRecord({
    handle,
    project,
    host: hostName,
    mux: "rex",
    worktree: hostWorktree,
    branch,
    base,
    session,
    headless: false,
  });

  const hostIo = await env.ctx.ioFor(hostName, "rex");
  await writeLane(hostIo, lane);
  await writePointer(env.ctx, lane);

  return {
    originReal,
    localRepo,
    hostRepo: hostRepoReal,
    hostWorktree,
    driver,
    lane,
    project,
    session,
  };
}

test("flag conflicts and unknown flags exit 2", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));

    const allGone = await runLane(["remove", "--all", "--gone"], { cwd: repo, rootDir: tmp });
    expect(allGone.code).toBe(2);
    expect(allGone.stderr).toContain("--gone");

    const goneName = await runLane(["remove", "--gone", "feat-a"], { cwd: repo, rootDir: tmp });
    expect(goneName.code).toBe(2);

    const allName = await runLane(["remove", "--all", "feat-a"], { cwd: repo, rootDir: tmp });
    expect(allName.code).toBe(2);

    const bogus = await runLane(["remove", "--unknown-flag"], { cwd: repo, rootDir: tmp });
    expect(bogus.code).toBe(2);
  });
});

test("rm alias removes a single clean local lane, closes session, deletes branch and pointer", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));
    const wt = await addWorktree(repo, join(tmp, "main-repo__worktrees", "feat-a"), "feat-a");
    const driver = createTestDriver();
    const session = await driver.open(null, {
      name: "wt-feat-a",
      cwd: wt,
      windows: [{ panes: [{ run: "echo a" }] }],
      mode: "window",
      focus: false,
    });
    const extra = await driver.open(null, {
      name: "wt-feat-a-2",
      cwd: wt,
      windows: [{ panes: [{ run: "echo b" }] }],
      mode: "window",
      focus: false,
    });

    const setup = await makeContext({ cwd: repo, rootDir: tmp, driver });
    const lane = makeLaneRecord({
      handle: "feat-a",
      project: await projectOf(setup.ctx.local, repo),
      worktree: wt,
      branch: "feat-a",
      session,
      extraWindows: [extra],
      headless: false,
    });
    await writeLane(setup.ctx.local, lane);
    await writePointer(setup.ctx, lane);

    const res = await runLane(["rm", "feat-a"], { cwd: repo, rootDir: tmp, driver });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toBe("✓ Removed worktree 'feat-a' and branch 'feat-a'\n");
    expect(existsSync(wt)).toBe(false);
    expect(branchExistsLocal(repo, "feat-a")).toBe(false);
    expect(await driver.alive(session)).toBe(false);
    expect(await driver.alive(extra)).toBe(false);
    expect(await listPointers(res.ctx)).toHaveLength(0);
  });
});

test("removes multiple specified local targets and supports omitted name from inside worktree", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));
    const wt1 = await addWorktree(repo, join(tmp, "main-repo__worktrees", "wt-one"), "wt-one");
    const wt2 = await addWorktree(repo, join(tmp, "main-repo__worktrees", "wt-two"), "wt-two");
    const wt3 = await addWorktree(repo, join(tmp, "main-repo__worktrees", "wt-three"), "wt-three");

    const multi = await runLane(["remove", "wt-one", "wt-two"], { cwd: repo, rootDir: tmp });
    expect(multi.code).toBe(0);
    expect(multi.stdout).toBe(
      "✓ Removed worktree 'wt-one' and branch 'wt-one'\n✓ Removed worktree 'wt-two' and branch 'wt-two'\n",
    );
    expect(existsSync(wt1)).toBe(false);
    expect(existsSync(wt2)).toBe(false);
    expect(branchExistsLocal(repo, "wt-one")).toBe(false);
    expect(branchExistsLocal(repo, "wt-two")).toBe(false);

    const here = await runLane(["remove"], { cwd: wt3, rootDir: tmp });
    expect(here.code).toBe(0);
    expect(here.stdout).toBe("✓ Removed worktree 'wt-three' and branch 'wt-three'\n");
    expect(existsSync(wt3)).toBe(false);
    expect(branchExistsLocal(repo, "wt-three")).toBe(false);
  });
});

test("removes untracked worktree (no lane.json) and runs pre_remove hooks", async () => {
  await withTempDir(async (tmp) => {
    const marker = join(tmp, "pre-remove-ran.txt");
    const repo = await initRepo(join(tmp, "main-repo"), {
      ".lane.yaml": `pre_remove:\n  - printf '%s' "$LANE_HANDLE" > "${marker}"\n`,
    });
    const wt = await addWorktree(repo, join(tmp, "hand-made-wt"), "hand-made");

    const res = await runLane(["remove", "hand-made-wt"], { cwd: repo, rootDir: tmp });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe(
      "Running pre-remove commands...\n✓ Removed worktree 'hand-made-wt' and branch 'hand-made'\n",
    );
    expect(await readFile(marker, "utf8")).toBe("hand-made-wt");
    expect(existsSync(wt)).toBe(false);
    expect(branchExistsLocal(repo, "hand-made")).toBe(false);
  });
});

test("failing pre_remove hook aborts removal and preserves worktree and branch", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"), {
      ".lane.yaml": "pre_remove:\n  - exit 42\n",
    });
    const wt = await addWorktree(repo, join(tmp, "wt-hook-fail"), "hook-fail");

    const res = await runLane(["remove", "wt-hook-fail"], { cwd: repo, rootDir: tmp });
    expect(res.code).toBe(1);
    expect(existsSync(wt)).toBe(true);
    expect(branchExistsLocal(repo, "hook-fail")).toBe(true);
  });
});

test("refuses nonexistent worktree, main worktree, and linked worktree checking out main branch", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));

    const missing = await runLane(["remove", "does-not-exist"], { cwd: repo, rootDir: tmp });
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("Worktree 'does-not-exist' not found.");

    const mainSelf = await runLane(["remove"], { cwd: repo, rootDir: tmp });
    expect(mainSelf.code).toBe(1);
    expect(mainSelf.stderr).toContain("because it is checked out in the main worktree");

    // Check out another branch in main worktree so a linked worktree can check out `main`
    git(repo, ["checkout", "-b", "other"]);
    const mainLinked = await addWorktree(repo, join(tmp, "wt-on-main"), "temp-main", "main");
    git(mainLinked, ["checkout", "main"]);
    git(repo, ["branch", "-D", "temp-main"]);

    const mainBranchRefuse = await runLane(["remove", "wt-on-main"], { cwd: repo, rootDir: tmp });
    expect(mainBranchRefuse.code).toBe(1);
    expect(mainBranchRefuse.stderr).toContain("Cannot delete the main branch ('main')");
    expect(existsSync(mainLinked)).toBe(true);
  });
});

test("maps ambiguous target to exit 1", async () => {
  await withTempDir(async (tmp) => {
    const repoA = await initRepo(join(tmp, "repo-a"));
    const repoB = await initRepo(join(tmp, "repo-b"));
    const wtA = await addWorktree(repoA, join(tmp, "repo-a__worktrees", "shared"), "shared");
    const wtB = await addWorktree(repoB, join(tmp, "repo-b__worktrees", "shared"), "shared");

    const outside = join(tmp, "outside");
    await mkdir(outside, { recursive: true });
    const setup = await makeContext({ cwd: outside, rootDir: tmp });
    for (const [repo, wt] of [
      [repoA, wtA],
      [repoB, wtB],
    ]) {
      const lane = makeLaneRecord({
        handle: "shared",
        project: await projectOf(setup.ctx.local, repo),
        worktree: wt,
        branch: "shared",
      });
      await writeLane(setup.ctx.local, lane);
      await writePointer(setup.ctx, lane);
    }

    const res = await runLane(["remove", "shared"], { cwd: outside, rootDir: tmp });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("Ambiguous target 'shared'");
  });
});

test("refuses uncommitted changes unless --force is passed", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));
    const wt = await addWorktree(repo, join(tmp, "main-repo__worktrees", "dirty-wt"), "dirty-wt");
    await writeRelFile(wt, "untracked.txt", "dirty\n");

    const refused = await runLane(["remove", "dirty-wt"], { cwd: repo, rootDir: tmp });
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("The following worktrees have uncommitted changes:");
    expect(refused.stderr).toContain("  - dirty-wt");
    expect(refused.stderr).toContain("Cannot remove worktrees with uncommitted changes. Use --force to override.");
    expect(existsSync(wt)).toBe(true);

    const forced = await runLane(["remove", "-f", "dirty-wt"], { cwd: repo, rootDir: tmp });
    expect(forced.code).toBe(0);
    expect(forced.stdout).toBe("✓ Removed worktree 'dirty-wt' and branch 'dirty-wt'\n");
    expect(existsSync(wt)).toBe(false);
    expect(branchExistsLocal(repo, "dirty-wt")).toBe(false);
  });
});

test("base-aware unmerged prompt (W6): checks Lane.base, respects decline/EOF/confirm, confirm_unmerged_removal, and --keep-branch", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));
    git(repo, ["checkout", "-b", "release"]);
    await commitFile(repo, "rel.txt", "release commit\n", "release work");
    git(repo, ["checkout", "main"]);

    const wtMergedIntoBase = await addWorktree(
      repo,
      join(tmp, "main-repo__worktrees", "merged-rel"),
      "merged-rel",
      "release",
    );
    const setup = await makeContext({ cwd: repo, rootDir: tmp });
    const project = await projectOf(setup.ctx.local, repo);
    await writeLane(
      setup.ctx.local,
      makeLaneRecord({
        handle: "merged-rel",
        project,
        worktree: wtMergedIntoBase,
        branch: "merged-rel",
        base: "release",
      }),
    );

    const noPrompt = await runLane(["remove", "merged-rel"], { cwd: repo, rootDir: tmp });
    expect(noPrompt.code).toBe(0);
    expect(noPrompt.stdout).toBe("✓ Removed worktree 'merged-rel' and branch 'merged-rel'\n");
    expect(existsSync(wtMergedIntoBase)).toBe(false);

    const wtUnmerged = await addWorktree(
      repo,
      join(tmp, "main-repo__worktrees", "unmerged-rel"),
      "unmerged-rel",
      "release",
    );
    await commitFile(wtUnmerged, "wip.txt", "wip\n", "wip commit");
    await writeLane(
      setup.ctx.local,
      makeLaneRecord({
        handle: "unmerged-rel",
        project,
        worktree: wtUnmerged,
        branch: "unmerged-rel",
        base: "release",
      }),
    );

    const eofRes = await runLane(["remove", "unmerged-rel"], { cwd: repo, rootDir: tmp });
    expect(eofRes.code).toBe(0);
    expect(eofRes.stdout).toContain("  - unmerged-rel (base: release)\n");
    expect(eofRes.stdout).toContain("Aborted.\n");
    expect(existsSync(wtUnmerged)).toBe(true);

    const declineRes = await runLane(["remove", "unmerged-rel"], {
      cwd: repo,
      rootDir: tmp,
      stdin: Readable.from(["n\n"]),
    });
    expect(declineRes.code).toBe(0);
    expect(declineRes.stdout).toContain("Aborted.\n");
    expect(existsSync(wtUnmerged)).toBe(true);

    const confirmRes = await runLane(["remove", "unmerged-rel"], {
      cwd: repo,
      rootDir: tmp,
      stdin: async () => " Y ",
    });
    expect(confirmRes.code).toBe(0);
    expect(confirmRes.stdout).toContain("✓ Removed worktree 'unmerged-rel' and branch 'unmerged-rel'\n");
    expect(existsSync(wtUnmerged)).toBe(false);
    expect(branchExistsLocal(repo, "unmerged-rel")).toBe(false);

    const wtKeep = await addWorktree(repo, join(tmp, "main-repo__worktrees", "keep-me"), "keep-me");
    await commitFile(wtKeep, "k.txt", "keep\n", "unmerged keep");
    const keepRes = await runLane(["remove", "-k", "keep-me"], { cwd: repo, rootDir: tmp });
    expect(keepRes.code).toBe(0);
    expect(keepRes.stdout).toBe("✓ Removed worktree 'keep-me' (branch 'keep-me' kept)\n");
    expect(existsSync(wtKeep)).toBe(false);
    expect(branchExistsLocal(repo, "keep-me")).toBe(true);

    await writeRelFile(repo, ".lane.yaml", "confirm_unmerged_removal: false\n");
    const wtNoConfirm = await addWorktree(
      repo,
      join(tmp, "main-repo__worktrees", "no-confirm"),
      "no-confirm",
    );
    await commitFile(wtNoConfirm, "nc.txt", "nc\n", "unmerged nc");
    const noConfirmRes = await runLane(["remove", "no-confirm"], { cwd: repo, rootDir: tmp });
    expect(noConfirmRes.code).toBe(0);
    expect(noConfirmRes.stdout).toBe("✓ Removed worktree 'no-confirm' and branch 'no-confirm'\n");
    expect(existsSync(wtNoConfirm)).toBe(false);
  });
}, 15_000);

test("detached HEAD removes without --keep-branch; broken Git metadata refuses even with --force and succeeds with --keep-branch", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));

    const detachedWt = join(tmp, "main-repo__worktrees", "detached-wt");
    git(repo, ["worktree", "add", "--detach", detachedWt, "main"]);
    const detachedRes = await runLane(["remove", "detached-wt"], { cwd: repo, rootDir: tmp });
    expect(detachedRes.code).toBe(0);
    expect(detachedRes.stdout).toBe("✓ Removed worktree 'detached-wt'\n");
    expect(existsSync(detachedWt)).toBe(false);

    const brokenWt = await addWorktree(
      repo,
      join(tmp, "main-repo__worktrees", "broken-wt"),
      "broken-wt",
    );
    const setup = await makeContext({ cwd: repo, rootDir: tmp });
    const brokenLane = makeLaneRecord({
      handle: "broken-wt",
      project: await projectOf(setup.ctx.local, repo),
      worktree: brokenWt,
      branch: "broken-wt",
    });
    await writeLane(setup.ctx.local, brokenLane);
    await writePointer(setup.ctx, brokenLane);

    const dotGit = (await readFile(join(brokenWt, ".git"), "utf8")).trim();
    const adminDir = dotGit.replace(/^gitdir:\s*/, "");
    await rm(adminDir, { recursive: true, force: true });

    const refusedForce = await runLane(["remove", "--force", "broken-wt"], {
      cwd: repo,
      rootDir: tmp,
    });
    expect(refusedForce.code).toBe(1);
    expect(refusedForce.stderr).toContain("--keep-branch");
    expect(existsSync(brokenWt)).toBe(true);

    const okKeep = await runLane(["remove", "--keep-branch", "broken-wt"], {
      cwd: repo,
      rootDir: tmp,
    });
    expect(okKeep.code).toBe(0);
    expect(okKeep.stdout).toBe("✓ Removed worktree 'broken-wt'\n");
    expect(existsSync(brokenWt)).toBe(false);
    expect(branchExistsLocal(repo, "broken-wt")).toBe(true);
    expect(await listPointers(okKeep.ctx)).toHaveLength(0);
  });
}, 15_000);

test("already-gone local prunable worktree and vanished pointers converge cleanly (exit 0)", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));

    const prunableWt = await addWorktree(
      repo,
      join(tmp, "main-repo__worktrees", "gone-local"),
      "gone-local",
    );
    const setup = await makeContext({ cwd: repo, rootDir: tmp });
    const project = await projectOf(setup.ctx.local, repo);
    const prunableLane = makeLaneRecord({
      handle: "gone-local",
      project,
      worktree: prunableWt,
      branch: "gone-local",
    });
    await writeLane(setup.ctx.local, prunableLane);
    await writePointer(setup.ctx, prunableLane);
    await rm(prunableWt, { recursive: true, force: true });

    const resPrunable = await runLane(["remove", "gone-local"], { cwd: repo, rootDir: tmp });
    expect(resPrunable.code).toBe(0);
    expect(resPrunable.stdout).toBe("✓ Removed worktree 'gone-local' and branch 'gone-local'\n");
    expect(branchExistsLocal(repo, "gone-local")).toBe(false);
    expect(await listPointers(resPrunable.ctx)).toHaveLength(0);

    const vanishedWt = await addWorktree(
      repo,
      join(tmp, "main-repo__worktrees", "vanished-local"),
      "vanished-local",
    );
    const vanishedLane = makeLaneRecord({
      handle: "vanished-local",
      project,
      worktree: vanishedWt,
      branch: "vanished-local",
    });
    await writeLane(setup.ctx.local, vanishedLane);
    await writePointer(setup.ctx, vanishedLane);
    await rm(vanishedWt, { recursive: true, force: true });
    git(repo, ["worktree", "prune"]);

    const resVanished = await runLane(["remove", "vanished-local"], { cwd: repo, rootDir: tmp });
    expect(resVanished.code).toBe(0);
    expect(resVanished.stdout).toBe(
      "✓ Removed worktree 'vanished-local' and branch 'vanished-local'\n",
    );
    expect(branchExistsLocal(repo, "vanished-local")).toBe(false);
    expect(await listPointers(resVanished.ctx)).toHaveLength(0);

    const remote = await setupRemoteFixtures(tmp, { handle: "vanished-rem", branch: "vanished-rem" });
    await rm(remote.hostWorktree, { recursive: true, force: true });
    const resVanishedRem = await runLane(["remove", "vanished-rem"], {
      cwd: remote.localRepo,
      rootDir: tmp,
      driver: remote.driver,
    });
    expect(resVanishedRem.code).toBe(0);
    expect(resVanishedRem.stdout).toBe("✓ Removed remote workspace 'vanished-rem' from 'box'\n");
    expect(branchExistsLocal(remote.hostRepo, "vanished-rem")).toBe(false);
  });
}, 15_000);

test("focuses main branch window for managed local lane and skips focus for headless lane", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"), {
      ".lane.yaml": "window_prefix: 'pfx-'\n",
    });
    const driver = createTestDriver();
    const mainWin = await driver.open(null, {
      name: "pfx-main",
      cwd: repo,
      windows: [{ panes: [{ run: "echo main" }] }],
      mode: "window",
      focus: false,
    });

    const wtWindowed = await addWorktree(
      repo,
      join(tmp, "main-repo__worktrees", "win-lane"),
      "win-lane",
    );
    const laneSession = await driver.open(null, {
      name: "pfx-win-lane",
      cwd: wtWindowed,
      windows: [{ panes: [{ run: "echo lane" }] }],
      mode: "window",
      focus: true,
    });
    const setup = await makeContext({ cwd: repo, rootDir: tmp, driver });
    const project = await projectOf(setup.ctx.local, repo);
    await writeLane(
      setup.ctx.local,
      makeLaneRecord({
        handle: "win-lane",
        project,
        worktree: wtWindowed,
        branch: "win-lane",
        session: laneSession,
        headless: false,
      }),
    );

    const winRes = await runLane(["remove", "win-lane"], { cwd: repo, rootDir: tmp, driver });
    expect(winRes.code).toBe(0);
    expect(driver.calls.focus.map((c) => c.session)).toEqual([mainWin]);

    const wtHeadless = await addWorktree(
      repo,
      join(tmp, "main-repo__worktrees", "hl-lane"),
      "hl-lane",
    );
    await writeLane(
      setup.ctx.local,
      makeLaneRecord({
        handle: "hl-lane",
        project,
        worktree: wtHeadless,
        branch: "hl-lane",
        session: null,
        headless: true,
      }),
    );

    const focusCountBefore = driver.calls.focus.length;
    const hlRes = await runLane(["remove", "hl-lane"], { cwd: repo, rootDir: tmp, driver });
    expect(hlRes.code).toBe(0);
    expect(driver.calls.focus.length).toBe(focusCountBefore);
  });
});

test("deferred _teardown prints scheduled output and focuses main window when running inside lane window", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));
    const wt = await addWorktree(repo, join(tmp, "main-repo__worktrees", "self-wt"), "self-wt");
    const wtKeep = await addWorktree(
      repo,
      join(tmp, "main-repo__worktrees", "self-keep"),
      "self-keep",
    );

    const recordFile = join(tmp, "teardown-argv.json");
    const recorder = join(tmp, "record-teardown.mjs");
    await writeFile(
      recorder,
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify(process.argv.slice(2)));\n`,
      "utf8",
    );

    const driver = createTestDriver();
    const mainWin = await driver.open(null, {
      name: "wr-main",
      cwd: repo,
      windows: [{ panes: [{ run: "echo main" }] }],
      mode: "window",
      focus: false,
    });
    const selfSession = await driver.open(null, {
      name: "self-wt",
      cwd: wt,
      windows: [{ panes: [{ run: "echo self" }] }],
      mode: "window",
      focus: true,
    });
    const keepSession = await driver.open(null, {
      name: "self-keep",
      cwd: wtKeep,
      windows: [{ panes: [{ run: "echo keep" }] }],
      mode: "window",
      focus: true,
    });

    const setup = await makeContext({ cwd: repo, rootDir: tmp, driver });
    const project = await projectOf(setup.ctx.local, repo);
    await writeLane(
      setup.ctx.local,
      makeLaneRecord({
        handle: "self-wt",
        project,
        worktree: wt,
        branch: "self-wt",
        session: selfSession,
        headless: false,
      }),
    );
    await writeLane(
      setup.ctx.local,
      makeLaneRecord({
        handle: "self-keep",
        project,
        worktree: wtKeep,
        branch: "self-keep",
        session: keepSession,
        headless: false,
      }),
    );

    driver.setCurrent(selfSession);
    const schedRes = await runLane(["remove", "self-wt"], {
      cwd: wt,
      rootDir: tmp,
      driver,
      self: [process.execPath, recorder],
    });
    expect(schedRes.code).toBe(0);
    expect(schedRes.stdout).toBe("✓ Scheduled removal of worktree 'self-wt' and branch 'self-wt'\n");
    expect(driver.calls.focus.map((c) => c.session)).toContain(mainWin);
    for (let i = 0; i < 40 && !existsSync(recordFile); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const firstArgv = JSON.parse(await readFile(recordFile, "utf8"));
    expect(firstArgv[0]).toBe("_teardown");
    expect(firstArgv).toContain(`--session=${selfSession}`);
    expect(firstArgv).not.toContain("--keep-branch");

    await rm(recordFile, { force: true });
    driver.setCurrent(keepSession);
    const schedKeepRes = await runLane(["remove", "-k", "self-keep"], {
      cwd: wtKeep,
      rootDir: tmp,
      driver,
      self: [process.execPath, recorder],
    });
    expect(schedKeepRes.code).toBe(0);
    expect(schedKeepRes.stdout).toBe(
      "✓ Scheduled removal of worktree 'self-keep' (branch 'self-keep' will be kept)\n",
    );
    for (let i = 0; i < 40 && !existsSync(recordFile); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const secondArgv = JSON.parse(await readFile(recordFile, "utf8"));
    expect(secondArgv[0]).toBe("_teardown");
    expect(secondArgv).toContain("--keep-branch");
  });
});

test("--all handles empty scan, all-skipped, mixed skip+confirm, and --force", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));

    const empty = await runLane(["remove", "--all"], { cwd: repo, rootDir: tmp });
    expect(empty.code).toBe(0);
    expect(empty.stdout).toBe("No worktrees to remove.\n");

    const wtDirty = await addWorktree(repo, join(tmp, "main-repo__worktrees", "dirty-all"), "dirty-all");
    await writeRelFile(wtDirty, "dirt.txt", "x\n");
    const wtUnmerged = await addWorktree(
      repo,
      join(tmp, "main-repo__worktrees", "unmerged-all"),
      "unmerged-all",
    );
    await commitFile(wtUnmerged, "u.txt", "u\n", "unmerged");

    const allSkipped = await runLane(["remove", "--all"], { cwd: repo, rootDir: tmp });
    expect(allSkipped.code).toBe(0);
    expect(allSkipped.stdout).toContain("No removable worktrees found.\n");
    expect(allSkipped.stdout).toContain("Skipped 1 worktree(s) with uncommitted changes:\n  - dirty-all\n");
    expect(allSkipped.stdout).toContain("Skipped 1 worktree(s) with unmerged commits:\n  - unmerged-all\n");
    expect(allSkipped.stdout).toContain("Use --force to remove these anyway.\n");

    const wtClean = await addWorktree(repo, join(tmp, "main-repo__worktrees", "clean-all"), "clean-all");

    const declined = await runLane(["remove", "--all"], {
      cwd: repo,
      rootDir: tmp,
      stdin: async () => "n",
    });
    expect(declined.code).toBe(0);
    expect(declined.stdout).toContain("The following worktrees will be removed:\n  - clean-all\n");
    expect(declined.stdout).toContain("Skipping 1 worktree(s) with uncommitted changes:\n  - dirty-all\n");
    expect(declined.stdout).toContain("Skipping 1 worktree(s) with unmerged commits:\n  - unmerged-all\n");
    expect(declined.stdout).toContain("Are you sure you want to remove ALL 1 worktree(s)? [y/N] ");
    expect(declined.stdout).toContain("Aborted.\n");
    expect(existsSync(wtClean)).toBe(true);

    const confirmed = await runLane(["remove", "--all"], {
      cwd: repo,
      rootDir: tmp,
      stdin: async () => "y",
    });
    expect(confirmed.code).toBe(0);
    expect(confirmed.stdout).toContain("✓ Successfully removed 1 worktree(s)\n");
    expect(existsSync(wtClean)).toBe(false);
    expect(existsSync(wtDirty)).toBe(true);
    expect(existsSync(wtUnmerged)).toBe(true);

    const forced = await runLane(["remove", "--all", "--force"], { cwd: repo, rootDir: tmp });
    expect(forced.code).toBe(0);
    expect(forced.stdout).toContain("✓ Successfully removed 2 worktree(s)\n");
    expect(existsSync(wtDirty)).toBe(false);
    expect(existsSync(wtUnmerged)).toBe(false);
  });
}, 15_000);

test("--gone skips fetch with no remote, removes squash-merged gone upstream without unmerged skip, and skips dirty gone worktree", async () => {
  await withTempDir(async (tmp) => {
    const soloRepo = await initRepo(join(tmp, "solo-repo"));
    const noRemote = await runLane(["remove", "--gone"], { cwd: soloRepo, rootDir: tmp });
    expect(noRemote.code).toBe(0);
    expect(noRemote.stdout).toBe("No worktrees with gone upstreams found.\n");

    const bare = join(tmp, "origin.git");
    await mkdir(bare, { recursive: true });
    git(bare, ["init", "--bare", "-b", "main"]);
    const bareReal = await realpath(bare);

    const repo = await initRepo(join(tmp, "main-repo"));
    git(repo, ["remote", "add", "origin", bareReal]);
    git(repo, ["push", "-u", "origin", "main"]);

    const wtSquash = await addWorktree(
      repo,
      join(tmp, "main-repo__worktrees", "gone-squash"),
      "gone-squash",
    );
    await commitFile(wtSquash, "sq.txt", "squash feature\n", "squash commit");
    git(wtSquash, ["push", "-u", "origin", "gone-squash"]);

    const wtGoneDirty = await addWorktree(
      repo,
      join(tmp, "main-repo__worktrees", "gone-dirty"),
      "gone-dirty",
    );
    git(wtGoneDirty, ["push", "-u", "origin", "gone-dirty"]);
    await writeRelFile(wtGoneDirty, "uncommitted.txt", "wait\n");

    const wtActive = await addWorktree(
      repo,
      join(tmp, "main-repo__worktrees", "still-active"),
      "still-active",
    );
    git(wtActive, ["push", "-u", "origin", "still-active"]);

    git(bareReal, ["branch", "-D", "gone-squash"]);
    git(bareReal, ["branch", "-D", "gone-dirty"]);

    const res = await runLane(["remove", "--gone"], {
      cwd: repo,
      rootDir: tmp,
      stdin: async () => "y",
    });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("The following worktrees have gone upstreams and will be removed:\n  - gone-squash\n");
    expect(res.stdout).toContain("Skipping 1 worktree(s) with uncommitted changes:\n  - gone-dirty\n");
    expect(res.stdout).toContain("Are you sure you want to remove 1 worktree(s)? [y/N] ");
    expect(res.stdout).toContain("✓ Successfully removed 1 worktree(s)\n");

    expect(existsSync(wtSquash)).toBe(false);
    expect(branchExistsLocal(repo, "gone-squash")).toBe(false);
    expect(existsSync(wtGoneDirty)).toBe(true);
    expect(existsSync(wtActive)).toBe(true);
  });
}, 15_000);

test("remote lane: clean remove ignores locally-gitignored untracked files", async () => {
  await withTempDir(async (tmp) => {
    const remote = await setupRemoteFixtures(tmp, { handle: "rem-clean", branch: "rem-clean" });

    await writeRelFile(remote.hostWorktree, "debug.ignored", "ignored locally\n");
    const ignoredOk = await runLane(["remove", "rem-clean"], {
      cwd: remote.localRepo,
      rootDir: tmp,
      driver: remote.driver,
    });
    expect(ignoredOk.code).toBe(0);
    expect(ignoredOk.stdout).toBe("✓ Removed remote workspace 'rem-clean' from 'box'\n");
    expect(existsSync(remote.hostWorktree)).toBe(false);
    expect(branchExistsLocal(remote.hostRepo, "rem-clean")).toBe(false);
    expect(await remote.driver.alive(remote.session)).toBe(false);
  });
}, 15_000);

test("remote lane: dirty refusal lists uncommitted files and --force overrides", async () => {
  await withTempDir(async (tmp) => {
    const remote = await setupRemoteFixtures(tmp, { handle: "rem-dirty", branch: "rem-dirty" });
    await writeRelFile(remote.hostWorktree, "real-change.txt", "dirty\n");

    const refused = await runLane(["remove", "rem-dirty"], {
      cwd: remote.localRepo,
      rootDir: tmp,
      driver: remote.driver,
    });
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("Remote workspace 'rem-dirty' on 'box' has uncommitted changes:");
    expect(refused.stderr).toContain("  - real-change.txt");
    expect(refused.stderr).toContain("Cannot remove it; use --force to override.");
    expect(existsSync(remote.hostWorktree)).toBe(true);

    const forced = await runLane(["remove", "--force", "rem-dirty"], {
      cwd: remote.localRepo,
      rootDir: tmp,
      driver: remote.driver,
    });
    expect(forced.code).toBe(0);
    expect(forced.stdout).toBe("✓ Removed remote workspace 'rem-dirty' from 'box'\n");
    expect(existsSync(remote.hostWorktree)).toBe(false);
  });
}, 15_000);

test("remote lane: unmerged prompt aborts on decline and removes on confirm", async () => {
  await withTempDir(async (tmp) => {
    const remote = await setupRemoteFixtures(tmp, { handle: "rem-unmerged", branch: "rem-unmerged" });
    await commitFile(remote.hostWorktree, "work.txt", "remote work\n", "remote commit");

    const declined = await runLane(["remove", "rem-unmerged"], {
      cwd: remote.localRepo,
      rootDir: tmp,
      driver: remote.driver,
      stdin: async () => "n",
    });
    expect(declined.code).toBe(0);
    expect(declined.stdout).toContain("  - rem-unmerged (base: main)\n");
    expect(declined.stdout).toContain("This will delete the remote worktree on 'box', its agent and branch.\n");
    expect(declined.stdout).toContain("Aborted.\n");
    expect(existsSync(remote.hostWorktree)).toBe(true);

    const confirmed = await runLane(["remove", "rem-unmerged"], {
      cwd: remote.localRepo,
      rootDir: tmp,
      driver: remote.driver,
      stdin: async () => "y",
    });
    expect(confirmed.code).toBe(0);
    expect(confirmed.stdout).toContain("✓ Removed remote workspace 'rem-unmerged' from 'box'\n");
    expect(existsSync(remote.hostWorktree)).toBe(false);
  });
}, 15_000);

test("remote lane --keep-branch brings branch home locally and cleans up remote workspace", async () => {
  await withTempDir(async (tmp) => {
    const remote = await setupRemoteFixtures(tmp, { handle: "rem-keep", branch: "rem-keep" });
    await commitFile(remote.hostWorktree, "saved.txt", "brought home\n", "remote commit to keep");

    const res = await runLane(["remove", "-k", "rem-keep"], {
      cwd: remote.localRepo,
      rootDir: tmp,
      driver: remote.driver,
      stdin: async () => "y",
    });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("Are you sure you want to continue?");
    expect(res.stdout).toContain(
      "✓ Kept branch 'rem-keep' locally\n✓ Removed remote workspace 'rem-keep' from 'box'\n",
    );
    expect(existsSync(remote.hostWorktree)).toBe(false);
    expect(branchExistsLocal(remote.hostRepo, "rem-keep")).toBe(false);
    expect(branchExistsLocal(remote.localRepo, "rem-keep")).toBe(true);
    expect(git(remote.localRepo, ["show", "rem-keep:saved.txt"])).toBe("brought home");
  });
}, 15_000);

test("remote lane homecoming stages: hydrating/conflicted refuse without --force, merged/pulled cleanup directly", async () => {
  await withTempDir(async (tmp) => {
    const remote = await setupRemoteFixtures(tmp, { handle: "rem-hc", branch: "rem-hc" });
    const localCopy = await addWorktree(
      remote.localRepo,
      join(tmp, "proj-local__worktrees", "hc-copy"),
      "hc-copy",
    );

    const env = await makeContext({ cwd: remote.localRepo, rootDir: tmp, driver: remote.driver });
    const hostIo = await env.ctx.ioFor("box", "rex");

    await writeLane(hostIo, {
      ...remote.lane,
      homecoming: {
        stage: "hydrating",
        head: "abc",
        local: localCopy,
        createdBranch: true,
        createdOnOrigin: false,
      },
    });
    const hydRefused = await runLane(["remove", "rem-hc"], {
      cwd: remote.localRepo,
      rootDir: tmp,
      driver: remote.driver,
    });
    expect(hydRefused.code).toBe(1);
    expect(hydRefused.stderr).toContain(`A merge of 'rem-hc' is in progress in ${localCopy}`);

    await writeLane(hostIo, {
      ...remote.lane,
      homecoming: {
        stage: "conflicted",
        head: "abc",
        local: localCopy,
        createdBranch: true,
        createdOnOrigin: false,
      },
    });
    const confRefused = await runLane(["remove", "rem-hc"], {
      cwd: remote.localRepo,
      rootDir: tmp,
      driver: remote.driver,
    });
    expect(confRefused.code).toBe(1);
    expect(confRefused.stderr).toContain(`A merge of 'rem-hc' is in progress in ${localCopy}`);

    const confForced = await runLane(["remove", "--force", "rem-hc"], {
      cwd: remote.localRepo,
      rootDir: tmp,
      driver: remote.driver,
    });
    expect(confForced.code).toBe(0);
    expect(confForced.stdout).toContain(
      `The local copy at ${localCopy} stays a local worktree (\`lane remove rem-hc\` removes it)\n`,
    );
    expect(confForced.stdout).toContain("✓ Removed remote workspace 'rem-hc' from 'box'\n");
    expect(existsSync(remote.hostWorktree)).toBe(false);
    expect(existsSync(localCopy)).toBe(true);
  });

  for (const stage of ["merged", "pulled"]) {
    await withTempDir(async (tmp) => {
      const remote = await setupRemoteFixtures(tmp, {
        handle: `rem-${stage}`,
        branch: `rem-${stage}`,
      });
      await writeRelFile(remote.hostWorktree, "dirty.txt", "leftover\n");
      const env = await makeContext({ cwd: remote.localRepo, rootDir: tmp, driver: remote.driver });
      const hostIo = await env.ctx.ioFor("box", "rex");
      await writeLane(hostIo, {
        ...remote.lane,
        homecoming: {
          stage,
          head: "abc",
          local: join(tmp, "already-gone-local"),
          createdBranch: false,
          createdOnOrigin: false,
        },
      });

      const res = await runLane(["remove", `rem-${stage}`], {
        cwd: remote.localRepo,
        rootDir: tmp,
        driver: remote.driver,
      });
      expect(res.code).toBe(0);
      expect(res.stdout).toBe(`✓ Removed remote workspace 'rem-${stage}' from 'box'\n`);
      expect(existsSync(remote.hostWorktree)).toBe(false);
    });
  }
}, 15_000);

test("unreachable remote host refuses without --force, forgets locally with warning under --force, and batch continues to local targets", async () => {
  await withTempDir(async (tmp) => {
    const remote = await setupRemoteFixtures(tmp, { handle: "rem-off", branch: "rem-off" });
    const localWt = await addWorktree(
      remote.localRepo,
      join(tmp, "proj-local__worktrees", "local-ok"),
      "local-ok",
    );
    remote.driver.setUnreachable("box-rex", true);

    const refused = await runLane(["remove", "rem-off"], {
      cwd: remote.localRepo,
      rootDir: tmp,
      driver: remote.driver,
    });
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(
      "Cannot reach 'box' to remove 'rem-off'; nothing was removed (pass --force to forget it locally)",
    );

    const batch = await runLane(["remove", "rem-off", "local-ok"], {
      cwd: remote.localRepo,
      rootDir: tmp,
      driver: remote.driver,
    });
    expect(batch.code).toBe(1);
    expect(batch.stderr).toContain("✗ Cannot reach 'box' to remove 'rem-off'");
    expect(batch.stderr).toContain("1 remote workspace(s) could not be removed");
    expect(batch.stdout).toContain("✓ Removed worktree 'local-ok' and branch 'local-ok'\n");
    expect(existsSync(localWt)).toBe(false);

    const forgotten = await runLane(["remove", "--force", "rem-off"], {
      cwd: remote.localRepo,
      rootDir: tmp,
      driver: remote.driver,
    });
    expect(forgotten.code).toBe(0);
    expect(forgotten.stdout).toBe("");
    expect(forgotten.stderr).toContain(
      "lane: forgot remote workspace 'rem-off' without contacting 'box'",
    );
    expect(forgotten.stderr).toContain("`lane remote gc box`");

    const pointers = await listPointers(forgotten.ctx);
    expect(pointers).toHaveLength(1);
    expect(pointers[0].forgotten).toBe(true);
  });
});

test("unconfigured remote host refuses without --force and forgets with --force", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));
    const setup = await makeContext({ cwd: repo, rootDir: tmp });
    const lane = makeLaneRecord({
      handle: "ghost-rem",
      project: await projectOf(setup.ctx.local, repo),
      host: "missing-host",
      mux: "rex",
      worktree: "/srv/projects/main-repo__worktrees/ghost-rem",
      branch: "ghost-rem",
    });
    await writePointer(setup.ctx, lane);

    const refused = await runLane(["remove", "ghost-rem"], { cwd: repo, rootDir: tmp });
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("Cannot remove 'ghost-rem'; pass --force to forget it locally");

    const forgotten = await runLane(["remove", "--force", "ghost-rem"], { cwd: repo, rootDir: tmp });
    expect(forgotten.code).toBe(0);
    expect(forgotten.stdout).toBe("");
    expect(forgotten.stderr).toContain("forgot remote workspace 'ghost-rem' without contacting 'missing-host'");
    const pointers = await listPointers(forgotten.ctx);
    expect(pointers).toHaveLength(1);
    expect(pointers[0].forgotten).toBe(true);
  });
});

test("cross-repo local remove resolves target repo for unmerged checks and main-branch guard", async () => {
  await withTempDir(async (tmp) => {
    const repoA = await initRepo(join(tmp, "repo-a"));

    const repoB = join(tmp, "repo-b");
    await mkdir(repoB, { recursive: true });
    git(repoB, ["init", "-b", "master"]);
    await writeRelFile(repoB, "README.md", "repo b\n");
    git(repoB, ["add", "."]);
    git(repoB, ["commit", "-m", "init b"]);
    const repoBReal = await realpath(repoB);

    const featB = await addWorktree(
      repoBReal,
      join(tmp, "repo-b__worktrees", "feat-b"),
      "feat-b",
      "master",
    );
    await commitFile(featB, "b.txt", "unmerged b\n", "unmerged work on b");

    git(repoBReal, ["checkout", "-b", "side"]);
    const masterWt = await addWorktree(
      repoBReal,
      join(tmp, "repo-b__worktrees", "master-wt"),
      "temp-master",
      "master",
    );
    git(masterWt, ["checkout", "master"]);
    git(repoBReal, ["branch", "-D", "temp-master"]);

    const setup = await makeContext({ cwd: repoBReal, rootDir: tmp });
    const projB = await projectOf(setup.ctx.local, repoBReal);
    const laneFeat = makeLaneRecord({
      handle: "feat-b",
      project: projB,
      worktree: featB,
      branch: "feat-b",
      base: "master",
    });
    const laneMaster = makeLaneRecord({
      handle: "master-wt",
      project: projB,
      worktree: masterWt,
      branch: "master",
      base: "master",
    });
    await writeLane(setup.ctx.local, laneFeat);
    await writePointer(setup.ctx, laneFeat);
    await writeLane(setup.ctx.local, laneMaster);
    await writePointer(setup.ctx, laneMaster);

    const unmergedPrompt = await runLane(["remove", "repo-b:feat-b"], {
      cwd: repoA,
      rootDir: tmp,
    });
    expect(unmergedPrompt.code).toBe(0);
    expect(unmergedPrompt.stdout).toContain("  - feat-b (base: master)\n");
    expect(unmergedPrompt.stdout).toContain("Aborted.\n");
    expect(existsSync(featB)).toBe(true);
    expect(branchExistsLocal(repoBReal, "feat-b")).toBe(true);

    const masterGuard = await runLane(["remove", "repo-b:master-wt"], {
      cwd: repoA,
      rootDir: tmp,
    });
    expect(masterGuard.code).toBe(1);
    expect(masterGuard.stderr).toContain("Cannot delete the main branch ('master')");
    expect(existsSync(masterWt)).toBe(true);
    expect(branchExistsLocal(repoBReal, "master")).toBe(true);
  });
}, 15_000);

test("managed lane switched to detached HEAD removes worktree and preserves former branch", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));
    const wt = await addWorktree(repo, join(tmp, "main-repo__worktrees", "feature"), "feature");
    const setup = await makeContext({ cwd: repo, rootDir: tmp });
    const lane = makeLaneRecord({
      handle: "feature",
      project: await projectOf(setup.ctx.local, repo),
      worktree: wt,
      branch: "feature",
    });
    await writeLane(setup.ctx.local, lane);
    await writePointer(setup.ctx, lane);

    git(wt, ["switch", "--detach"]);

    const res = await runLane(["remove", "feature"], { cwd: repo, rootDir: tmp });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("✓ Removed worktree 'feature'\n");
    expect(existsSync(wt)).toBe(false);
    expect(branchExistsLocal(repo, "feature")).toBe(true);
  });
}, 15_000);

test("cross-project remote remove does not apply caller repo .gitignore to remote untracked files", async () => {
  await withTempDir(async (tmp) => {
    const remote = await setupRemoteFixtures(tmp, { handle: "rem-a", branch: "rem-a" });
    const unrelatedRepo = await initRepo(join(tmp, "repo-b"), {
      ".gitignore": "notes.txt\n",
    });
    await writeRelFile(remote.hostWorktree, "notes.txt", "important remote draft\n");

    const res = await runLane(["remove", `${remote.project}:rem-a`], {
      cwd: unrelatedRepo,
      rootDir: tmp,
      driver: remote.driver,
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("Remote workspace 'rem-a' on 'box' has uncommitted changes:");
    expect(res.stderr).toContain("  - notes.txt");
    expect(existsSync(remote.hostWorktree)).toBe(true);
  });
}, 15_000);

test("removing two already-gone local lanes in one batch cleans up both branches", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));
    const wt1 = await addWorktree(repo, join(tmp, "main-repo__worktrees", "feature"), "feature");
    const wt2 = await addWorktree(repo, join(tmp, "main-repo__worktrees", "second"), "second");
    const setup = await makeContext({ cwd: repo, rootDir: tmp });
    const project = await projectOf(setup.ctx.local, repo);

    for (const [handle, wt] of [
      ["feature", wt1],
      ["second", wt2],
    ]) {
      const lane = makeLaneRecord({ handle, project, worktree: wt, branch: handle });
      await writeLane(setup.ctx.local, lane);
      await writePointer(setup.ctx, lane);
      await rm(wt, { recursive: true, force: true });
    }
    git(repo, ["worktree", "prune"]);

    const res = await runLane(["remove", "feature", "second"], { cwd: repo, rootDir: tmp });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("✓ Removed worktree 'feature' and branch 'feature'\n");
    expect(res.stdout).toContain("✓ Removed worktree 'second' and branch 'second'\n");
    expect(branchExistsLocal(repo, "feature")).toBe(false);
    expect(branchExistsLocal(repo, "second")).toBe(false);
    expect(await listPointers(res.ctx)).toHaveLength(0);
  });
}, 15_000);

test("mixed batches remove valid targets alongside protected or broken-metadata targets", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));

    const wtFeat = await addWorktree(repo, join(tmp, "main-repo__worktrees", "feature"), "feature");
    const forceMainFirst = await runLane(["remove", "--force", "main", "feature"], {
      cwd: repo,
      rootDir: tmp,
    });
    expect(forceMainFirst.code).toBe(1);
    expect(forceMainFirst.stdout).toContain("✓ Removed worktree 'feature' and branch 'feature'\n");
    expect(forceMainFirst.stderr).toContain("Failed to remove 1 worktree(s):");
    expect(existsSync(wtFeat)).toBe(false);
    expect(branchExistsLocal(repo, "feature")).toBe(false);

    const wtPa = await addWorktree(repo, join(tmp, "main-repo__worktrees", "p-a"), "p-a");
    const forceMainSecond = await runLane(["remove", "--force", "p-a", "main"], {
      cwd: repo,
      rootDir: tmp,
    });
    expect(forceMainSecond.code).toBe(1);
    expect(forceMainSecond.stdout).toContain("✓ Removed worktree 'p-a' and branch 'p-a'\n");
    expect(forceMainSecond.stderr).toContain("Failed to remove 1 worktree(s):");
    expect(existsSync(wtPa)).toBe(false);

    const wtPb = await addWorktree(repo, join(tmp, "main-repo__worktrees", "p-b"), "p-b");
    const nonForceMainSecond = await runLane(["remove", "p-b", "main"], {
      cwd: repo,
      rootDir: tmp,
    });
    expect(nonForceMainSecond.code).toBe(1);
    expect(nonForceMainSecond.stdout).toContain("✓ Removed worktree 'p-b' and branch 'p-b'\n");
    expect(nonForceMainSecond.stderr).toContain("because it is checked out in the main worktree");
    expect(existsSync(wtPb)).toBe(false);

    const wtGood = await addWorktree(repo, join(tmp, "main-repo__worktrees", "p-good"), "p-good");
    const wtBroken = await addWorktree(
      repo,
      join(tmp, "main-repo__worktrees", "p-broken"),
      "p-broken",
    );
    const dotGit = (await readFile(join(wtBroken, ".git"), "utf8")).trim();
    await rm(dotGit.replace(/^gitdir:\s*/, ""), { recursive: true, force: true });

    const forceGoodBroken = await runLane(["remove", "--force", "p-good", "p-broken"], {
      cwd: repo,
      rootDir: tmp,
    });
    expect(forceGoodBroken.code).toBe(1);
    expect(forceGoodBroken.stdout).toContain("✓ Removed worktree 'p-good' and branch 'p-good'\n");
    expect(forceGoodBroken.stderr).toContain("Failed to remove 1 worktree(s):");
    expect(forceGoodBroken.stderr).toContain("p-broken");
    expect(existsSync(wtGood)).toBe(false);
    expect(existsSync(wtBroken)).toBe(true);
  });
}, 15_000);

test("--gone fetches the tracked non-origin remote and also removes local gone upstreams with no remotes", async () => {
  await withTempDir(async (tmp) => {
    const bareOrigin = join(tmp, "origin.git");
    const bareFork = join(tmp, "fork.git");
    await mkdir(bareOrigin, { recursive: true });
    await mkdir(bareFork, { recursive: true });
    git(bareOrigin, ["init", "--bare", "-b", "main"]);
    git(bareFork, ["init", "--bare", "-b", "main"]);

    const repo = await initRepo(join(tmp, "fork-repo"));
    git(repo, ["remote", "add", "origin", bareOrigin]);
    git(repo, ["remote", "add", "fork", bareFork]);
    git(repo, ["push", "-u", "origin", "main"]);
    git(repo, ["push", "-u", "fork", "main"]);

    const wtFork = await addWorktree(repo, join(tmp, "fork-repo__worktrees", "fork-feat"), "fork-feat");
    await commitFile(wtFork, "f.txt", "fork work\n", "fork feat");
    git(wtFork, ["push", "-u", "fork", "fork-feat"]);
    git(bareFork, ["branch", "-D", "fork-feat"]);

    const resFork = await runLane(["remove", "--gone", "--force"], { cwd: repo, rootDir: tmp });
    expect(resFork.code).toBe(0);
    expect(resFork.stdout).toContain("✓ Removed worktree 'fork-feat' and branch 'fork-feat'\n");
    expect(existsSync(wtFork)).toBe(false);
    expect(branchExistsLocal(repo, "fork-feat")).toBe(false);

    const localOnly = await initRepo(join(tmp, "local-only"));
    git(localOnly, ["branch", "upstream-local"]);
    const wtLocalGone = await addWorktree(
      localOnly,
      join(tmp, "local-only__worktrees", "local-gone"),
      "local-gone",
      "upstream-local",
    );
    git(wtLocalGone, ["branch", "--set-upstream-to=upstream-local"]);
    git(localOnly, ["branch", "-D", "upstream-local"]);

    const resLocal = await runLane(["remove", "--gone", "--force"], {
      cwd: localOnly,
      rootDir: tmp,
    });
    expect(resLocal.code).toBe(0);
    expect(resLocal.stdout).toContain("✓ Removed worktree 'local-gone' and branch 'local-gone'\n");
    expect(existsSync(wtLocalGone)).toBe(false);
    expect(branchExistsLocal(localOnly, "local-gone")).toBe(false);
  });
}, 15_000);

test("explicit empty string target refuses not-found and leaves current worktree untouched", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));
    const wt = await addWorktree(repo, join(tmp, "main-repo__worktrees", "current-wt"), "current-wt");

    const res = await runLane(["remove", ""], { cwd: wt, rootDir: tmp });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("Worktree '' not found. Use 'lane list' to see available worktrees.");
    expect(existsSync(wt)).toBe(true);
    expect(branchExistsLocal(repo, "current-wt")).toBe(true);
  });
});

test("bulk --all --force reports per-worktree pre_remove hook failure and exits 0 matching Workrex", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"), {
      ".lane.yaml": 'pre_remove:\n  - \'[ "$LANE_HANDLE" != "hook-fail" ]\'\n',
    });
    const wtFail = await addWorktree(repo, join(tmp, "main-repo__worktrees", "hook-fail"), "hook-fail");
    const wtOk = await addWorktree(repo, join(tmp, "main-repo__worktrees", "hook-ok"), "hook-ok");

    const res = await runLane(["remove", "--all", "--force"], { cwd: repo, rootDir: tmp });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("✓ Successfully removed 1 worktree(s)\n");
    expect(res.stderr).toContain("Failed to remove 1 worktree(s):");
    expect(res.stderr).toContain("  - hook-fail:");
    expect(existsSync(wtFail)).toBe(true);
    expect(existsSync(wtOk)).toBe(false);
  });
}, 15_000);

test("cross-repo removal of a managed detached-HEAD lane preserves its former branch", async () => {
  await withTempDir(async (tmp) => {
    const repoA = await initRepo(join(tmp, "repo-a"));
    const repoB = await initRepo(join(tmp, "repo-b"));
    const wtB = await addWorktree(repoB, join(tmp, "repo-b__worktrees", "feature"), "feature");
    const setup = await makeContext({ cwd: repoB, rootDir: tmp });
    const lane = makeLaneRecord({
      handle: "feature",
      project: await projectOf(setup.ctx.local, repoB),
      worktree: wtB,
      branch: "feature",
    });
    await writeLane(setup.ctx.local, lane);
    await writePointer(setup.ctx, lane);

    git(wtB, ["switch", "--detach"]);

    const res = await runLane(["remove", "repo-b:feature"], { cwd: repoA, rootDir: tmp });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("✓ Removed worktree 'feature'\n");
    expect(existsSync(wtB)).toBe(false);
    expect(branchExistsLocal(repoB, "feature")).toBe(true);
    expect(await listPointers(res.ctx)).toHaveLength(0);
  });
}, 15_000);

test("cross-repo removal of vanished lanes deletes their branches in the target repository", async () => {
  await withTempDir(async (tmp) => {
    const repoA = await initRepo(join(tmp, "repo-a"));
    const repoB = await initRepo(join(tmp, "repo-b"));
    const wtOne = await addWorktree(repoB, join(tmp, "repo-b__worktrees", "one"), "one");
    const wtTwo = await addWorktree(repoB, join(tmp, "repo-b__worktrees", "two"), "two");
    const setup = await makeContext({ cwd: repoB, rootDir: tmp });
    const projB = await projectOf(setup.ctx.local, repoB);

    for (const [handle, wt] of [
      ["one", wtOne],
      ["two", wtTwo],
    ]) {
      const lane = makeLaneRecord({ handle, project: projB, worktree: wt, branch: handle });
      await writeLane(setup.ctx.local, lane);
      await writePointer(setup.ctx, lane);
      await rm(wt, { recursive: true, force: true });
    }
    git(repoB, ["worktree", "prune"]);

    const res = await runLane(["remove", "repo-b:one", "repo-b:two"], {
      cwd: repoA,
      rootDir: tmp,
    });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("✓ Removed worktree 'one' and branch 'one'\n");
    expect(res.stdout).toContain("✓ Removed worktree 'two' and branch 'two'\n");
    expect(branchExistsLocal(repoB, "one")).toBe(false);
    expect(branchExistsLocal(repoB, "two")).toBe(false);
    expect(await listPointers(res.ctx)).toHaveLength(0);
  });
}, 15_000);

test("cross-repo config loads from target worktree for bare repos and branch-local .lane.yaml", async () => {
  await withTempDir(async (tmp) => {
    const repoA = await initRepo(join(tmp, "repo-a"));

    const seed = join(tmp, "seed-bare");
    await mkdir(seed, { recursive: true });
    git(seed, ["init", "-b", "trunk"]);
    const hookMarkerBare = join(tmp, "bare-hook.txt");
    await writeRelFile(
      seed,
      ".lane.yaml",
      `main_branch: trunk\npre_remove:\n  - 'printf "%s" "$LANE_HANDLE" > "${hookMarkerBare}"'\n`,
    );
    git(seed, ["add", "."]);
    git(seed, ["commit", "-m", "init trunk"]);

    const bareRepo = join(tmp, "repo-bare.git");
    git(tmp, ["clone", "--bare", seed, bareRepo]);
    const bareReal = await realpath(bareRepo);

    const bareTrunkWt = join(tmp, "repo-bare__worktrees", "trunk-wt");
    git(bareReal, ["worktree", "add", bareTrunkWt, "trunk"]);
    const bareTrunkReal = await realpath(bareTrunkWt);

    const bareFeatWt = join(tmp, "repo-bare__worktrees", "feat-bare");
    git(bareReal, ["worktree", "add", "-b", "feat-bare", bareFeatWt, "trunk"]);
    const bareFeatReal = await realpath(bareFeatWt);

    const setupBare = await makeContext({ cwd: bareTrunkReal, rootDir: tmp });
    const projBare = await projectOf(setupBare.ctx.local, bareReal);
    for (const [handle, wt, branch] of [
      ["trunk-wt", bareTrunkReal, "trunk"],
      ["feat-bare", bareFeatReal, "feat-bare"],
    ]) {
      const lane = makeLaneRecord({ handle, project: projBare, worktree: wt, branch, base: "trunk" });
      await writeLane(setupBare.ctx.local, lane);
      await writePointer(setupBare.ctx, lane);
    }

    const refuseTrunk = await runLane(["remove", `${projBare}:trunk-wt`], {
      cwd: repoA,
      rootDir: tmp,
    });
    expect(refuseTrunk.code).toBe(1);
    expect(refuseTrunk.stderr).toContain("Cannot delete the main branch ('trunk')");
    expect(existsSync(bareTrunkReal)).toBe(true);

    const removeBareFeat = await runLane(["remove", `${projBare}:feat-bare`], {
      cwd: repoA,
      rootDir: tmp,
    });
    expect(removeBareFeat.code).toBe(0);
    expect(removeBareFeat.stdout).toContain("Running pre-remove commands...\n");
    expect(existsSync(bareFeatReal)).toBe(false);
    expect(await readFile(hookMarkerBare, "utf8")).toBe("feat-bare");

    const repoBranch = await initRepo(join(tmp, "repo-branch"));
    const wtBranch = await addWorktree(
      repoBranch,
      join(tmp, "repo-branch__worktrees", "branch-cfg"),
      "branch-cfg",
    );
    const hookMarkerBranch = join(tmp, "branch-hook.txt");
    await commitFile(
      wtBranch,
      ".lane.yaml",
      `pre_remove:\n  - 'printf "%s" "$LANE_HANDLE" > "${hookMarkerBranch}"'\n`,
      "branch-local config",
    );
    const setupBranch = await makeContext({ cwd: repoBranch, rootDir: tmp });
    const laneBranch = makeLaneRecord({
      handle: "branch-cfg",
      project: await projectOf(setupBranch.ctx.local, repoBranch),
      worktree: wtBranch,
      branch: "branch-cfg",
    });
    await writeLane(setupBranch.ctx.local, laneBranch);
    await writePointer(setupBranch.ctx, laneBranch);

    const resBranch = await runLane(["remove", "--force", "repo-branch:branch-cfg"], {
      cwd: repoA,
      rootDir: tmp,
    });
    expect(resBranch.code).toBe(0);
    expect(resBranch.stdout).toContain("Running pre-remove commands...\n");
    expect(existsSync(wtBranch)).toBe(false);
    expect(await readFile(hookMarkerBranch, "utf8")).toBe("branch-cfg");
  });
}, 15_000);

test("cross-repo vanished lane with null targetMainRoot does not leak caller repo main_branch", async () => {
  await withTempDir(async (tmp) => {
    const repoA = await initRepo(join(tmp, "repo-a"), {
      ".lane.yaml": "main_branch: develop\n",
    });
    const setup = await makeContext({ cwd: repoA, rootDir: tmp });
    const customMissingWt = join(tmp, "custom-dir", "develop");
    const ptrLane = makeLaneRecord({
      handle: "develop",
      project: "other-org/repo-b",
      worktree: customMissingWt,
      branch: "develop",
    });
    await writePointer(setup.ctx, ptrLane);

    const res = await runLane(["remove", "other-org/repo-b:develop"], {
      cwd: repoA,
      rootDir: tmp,
    });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toBe("✓ Removed worktree 'develop' and branch 'develop'\n");
    expect(await listPointers(res.ctx)).toHaveLength(0);
  });
}, 15_000);

test("--force batch with invalid cross-repo .lane.yaml removes both valid sibling and bad target", async () => {
  await withTempDir(async (tmp) => {
    const repoA = await initRepo(join(tmp, "repo-a"));
    const goodWt = await addWorktree(repoA, join(tmp, "repo-a__worktrees", "good"), "good");

    const repoB = await initRepo(join(tmp, "repo-b"));
    const badWt = await addWorktree(repoB, join(tmp, "repo-b__worktrees", "bad"), "bad");
    await writeRelFile(badWt, ".lane.yaml", "main_branch: [broken\n");
    const setupB = await makeContext({ cwd: repoB, rootDir: tmp });
    const badLane = makeLaneRecord({
      handle: "bad",
      project: await projectOf(setupB.ctx.local, repoB),
      worktree: badWt,
      branch: "bad",
    });
    await writeLane(setupB.ctx.local, badLane);
    await writePointer(setupB.ctx, badLane);

    const res = await runLane(["remove", "--force", "good", "repo-b:bad"], {
      cwd: repoA,
      rootDir: tmp,
    });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("✓ Removed worktree 'good' and branch 'good'\n");
    expect(res.stdout).toContain("✓ Removed worktree 'bad' and branch 'bad'\n");
    expect(res.stderr).toBe("");
    expect(existsSync(goodWt)).toBe(false);
    expect(branchExistsLocal(repoA, "good")).toBe(false);
    expect(existsSync(badWt)).toBe(false);
    expect(branchExistsLocal(repoB, "bad")).toBe(false);
  });
}, 15_000);

const TARGET_CONTEXT_ROWS = [
  {
    name: "main-wt -> same-repo branch-local pre_remove runs caller hook, not target branch hook (no --force)",
    caller: "main-wt",
    target: "same-repo-branch-hook",
    force: false,
  },
  {
    name: "main-wt -> same-repo branch-local pre_remove runs caller hook, not target branch hook (--force)",
    caller: "main-wt",
    target: "same-repo-branch-hook",
    force: true,
  },
  {
    name: "subdir-cfg -> same-repo unmerged respects subdir confirm_unmerged_removal and pre_remove (no --force)",
    caller: "subdir-cfg",
    target: "same-repo-unmerged",
    force: false,
  },
  {
    name: "subdir-cfg -> same-repo subdir main_branch is protected (--force)",
    caller: "subdir-cfg",
    target: "same-repo-subdir-main",
    force: true,
  },
  {
    name: "subdir-cfg inside lane -> omitted target respects subdir pre_remove and confirm_unmerged_removal (no --force)",
    caller: "lane-subdir-cfg",
    target: "self-unmerged",
    force: false,
  },
  {
    name: "lane-wt -> same-repo sibling removes cleanly (no --force)",
    caller: "lane-wt",
    target: "same-repo-clean",
    force: false,
  },
  {
    name: "main-wt -> same-repo detached HEAD preserves former branch (no --force)",
    caller: "main-wt",
    target: "same-repo-detached",
    force: false,
  },
  {
    name: "lane-wt -> same-repo detached HEAD preserves former branch (--force)",
    caller: "lane-wt",
    target: "same-repo-detached",
    force: true,
  },
  {
    name: "main-wt -> same-repo already-gone lane deletes branch and pointer (no --force)",
    caller: "main-wt",
    target: "same-repo-gone",
    force: false,
  },
  {
    name: "main-wt -> same-repo invalid branch-local .lane.yaml removes cleanly (no --force)",
    caller: "main-wt",
    target: "same-repo-invalid-cfg",
    force: false,
  },
  {
    name: "main-wt -> same-repo invalid branch-local .lane.yaml removes cleanly (--force)",
    caller: "main-wt",
    target: "same-repo-invalid-cfg",
    force: true,
  },
  {
    name: "lane-wt with invalid .lane.yaml -> self refuses without --force",
    caller: "lane-wt-invalid-cfg",
    target: "self-invalid-cfg",
    force: false,
  },
  {
    name: "lane-wt with invalid .lane.yaml -> self still removes with --force",
    caller: "lane-wt-invalid-cfg",
    target: "self-invalid-cfg",
    force: true,
  },
  {
    name: "other-repo -> target-repo unmerged uses target repo base/config and aborts on EOF (no --force)",
    caller: "other-repo",
    target: "other-repo-unmerged",
    force: false,
  },
  {
    name: "other-repo -> target-repo custom main_branch is protected (--force)",
    caller: "other-repo",
    target: "other-repo-main-branch",
    force: true,
  },
  {
    name: "other-repo -> target-repo detached HEAD preserves former branch (no --force)",
    caller: "other-repo",
    target: "other-repo-detached",
    force: false,
  },
  {
    name: "other-repo -> target-repo already-gone lane deletes branch in target repo (--force)",
    caller: "other-repo",
    target: "other-repo-gone",
    force: true,
  },
  {
    name: "other-repo -> target-repo invalid .lane.yaml refuses without --force",
    caller: "other-repo",
    target: "other-repo-invalid-cfg",
    force: false,
  },
  {
    name: "other-repo -> target-repo invalid .lane.yaml still removes with --force",
    caller: "other-repo",
    target: "other-repo-invalid-cfg",
    force: true,
  },
  {
    name: "caller-invalid-cfg -> other-repo valid target removes cleanly without --force",
    caller: "caller-invalid-cfg",
    target: "other-repo-valid-from-invalid-caller",
    force: false,
  },
];

for (const row of TARGET_CONTEXT_ROWS) {
  test(`target-context matrix: ${row.name}`, async () => {
    await withTempDir(async (tmp) => {
      const callerHookLog = join(tmp, "caller-hook.txt");
      const targetHookLog = join(tmp, "target-hook.txt");
      const subdirHookLog = join(tmp, "subdir-hook.txt");

      const repoA = await initRepo(join(tmp, "repo-a"), {
        ".lane.yaml": [
          "confirm_unmerged_removal: true",
          "pre_remove:",
          `  - 'printf "caller:%s" "$LANE_HANDLE" > "${callerHookLog}"'`,
          "",
        ].join("\n"),
        "packages/app/.lane.yaml": [
          "main_branch: develop",
          "confirm_unmerged_removal: false",
          "pre_remove:",
          `  - 'printf "subdir:%s" "$LANE_HANDLE" > "${subdirHookLog}"'`,
          "",
        ].join("\n"),
      });
      git(repoA, ["branch", "develop"]);

      const repoB = await initRepo(join(tmp, "repo-b"), {
        ".lane.yaml": [
          "main_branch: trunk",
          "confirm_unmerged_removal: true",
          "pre_remove:",
          `  - 'printf "target:%s" "$LANE_HANDLE" > "${targetHookLog}"'`,
          "",
        ].join("\n"),
      });
      git(repoB, ["branch", "-M", "main", "trunk"]);

      const setupA = await makeContext({ cwd: repoA, rootDir: tmp });
      const projA = await projectOf(setupA.ctx.local, repoA);
      const setupB = await makeContext({ cwd: repoB, rootDir: tmp });
      const projB = await projectOf(setupB.ctx.local, repoB);

      const registerLocal = async (repoPath, project, handle, wt, branch, base = "main") => {
        const setup = await makeContext({ cwd: repoPath, rootDir: tmp });
        const lane = makeLaneRecord({ handle, project, worktree: wt, branch, base });
        await writeLane(setup.ctx.local, lane);
        await writePointer(setup.ctx, lane);
        return lane;
      };

      const callerLaneWt = await addWorktree(
        repoA,
        join(tmp, "repo-a__worktrees", "caller-lane"),
        "caller-lane",
      );
      await registerLocal(repoA, projA, "caller-lane", callerLaneWt, "caller-lane");

      const forceArgs = row.force ? ["--force"] : [];

      if (row.target === "same-repo-branch-hook") {
        const wt = await addWorktree(repoA, join(tmp, "repo-a__worktrees", "hooky"), "hooky");
        await commitFile(
          wt,
          ".lane.yaml",
          `pre_remove:\n  - 'printf "target:%s" "$LANE_HANDLE" > "${targetHookLog}"'\n`,
          "branch-local hook",
        );
        await registerLocal(repoA, projA, "hooky", wt, "hooky");

        const res = await runLane(["remove", ...forceArgs, "hooky"], {
          cwd: repoA,
          rootDir: tmp,
          stdin: async () => "y",
        });
        expect(res.code).toBe(0);
        expect(existsSync(wt)).toBe(false);
        expect(branchExistsLocal(repoA, "hooky")).toBe(false);
        expect(await readFile(callerHookLog, "utf8")).toBe("caller:hooky");
        expect(existsSync(targetHookLog)).toBe(false);
      } else if (row.target === "same-repo-unmerged") {
        const wt = await addWorktree(repoA, join(tmp, "repo-a__worktrees", "unm"), "unm");
        await commitFile(wt, "unm.txt", "ahead\n", "unmerged commit");
        await registerLocal(repoA, projA, "unm", wt, "unm", "develop");

        const res = await runLane(["remove", ...forceArgs, "unm"], {
          cwd: join(repoA, "packages", "app"),
          rootDir: tmp,
        });
        expect(res.code).toBe(0);
        expect(res.stdout).not.toContain("Are you sure you want to continue?");
        expect(existsSync(wt)).toBe(false);
        expect(branchExistsLocal(repoA, "unm")).toBe(false);
        expect(await readFile(subdirHookLog, "utf8")).toBe("subdir:unm");
        expect(existsSync(callerHookLog)).toBe(false);
      } else if (row.target === "same-repo-subdir-main") {
        const wt = join(tmp, "repo-a__worktrees", "develop");
        git(repoA, ["worktree", "add", wt, "develop"]);
        const wtReal = await realpath(wt);
        await registerLocal(repoA, projA, "develop", wtReal, "develop", "develop");

        const res = await runLane(["remove", ...forceArgs, "develop"], {
          cwd: join(repoA, "packages", "app"),
          rootDir: tmp,
        });
        expect(res.code).toBe(1);
        expect(res.stderr).toContain("Cannot delete the main branch ('develop')");
        expect(existsSync(wtReal)).toBe(true);
        expect(branchExistsLocal(repoA, "develop")).toBe(true);
      } else if (row.target === "self-unmerged") {
        const wt = await addWorktree(repoA, join(tmp, "repo-a__worktrees", "self-sub"), "self-sub");
        await commitFile(wt, "work.txt", "ahead\n", "unmerged commit");
        await registerLocal(repoA, projA, "self-sub", wt, "self-sub", "develop");

        const res = await runLane(["remove", ...forceArgs], {
          cwd: join(wt, "packages", "app"),
          rootDir: tmp,
        });
        expect(res.code).toBe(0);
        expect(res.stdout).not.toContain("Are you sure you want to continue?");
        expect(existsSync(wt)).toBe(false);
        expect(branchExistsLocal(repoA, "self-sub")).toBe(false);
        expect(await readFile(subdirHookLog, "utf8")).toBe("subdir:self-sub");
      } else if (row.target === "same-repo-clean") {
        const wt = await addWorktree(repoA, join(tmp, "repo-a__worktrees", "sib"), "sib");
        await registerLocal(repoA, projA, "sib", wt, "sib");

        const res = await runLane(["remove", ...forceArgs, "sib"], {
          cwd: callerLaneWt,
          rootDir: tmp,
        });
        expect(res.code).toBe(0);
        expect(existsSync(wt)).toBe(false);
        expect(branchExistsLocal(repoA, "sib")).toBe(false);
        expect(await readFile(callerHookLog, "utf8")).toBe("caller:sib");
      } else if (row.target === "same-repo-detached") {
        const wt = await addWorktree(repoA, join(tmp, "repo-a__worktrees", "det"), "det");
        await registerLocal(repoA, projA, "det", wt, "det");
        git(wt, ["checkout", "--detach"]);

        const cwd = row.caller === "lane-wt" ? callerLaneWt : repoA;
        const res = await runLane(["remove", ...forceArgs, "det"], { cwd, rootDir: tmp });
        expect(res.code).toBe(0);
        expect(res.stdout).toContain("✓ Removed worktree 'det'\n");
        expect(existsSync(wt)).toBe(false);
        expect(branchExistsLocal(repoA, "det")).toBe(true);
      } else if (row.target === "same-repo-gone") {
        const wt = await addWorktree(repoA, join(tmp, "repo-a__worktrees", "gone-a"), "gone-a");
        await registerLocal(repoA, projA, "gone-a", wt, "gone-a");
        await rm(wt, { recursive: true, force: true });

        const res = await runLane(["remove", ...forceArgs, "gone-a"], { cwd: repoA, rootDir: tmp });
        expect(res.code).toBe(0);
        expect(branchExistsLocal(repoA, "gone-a")).toBe(false);
      } else if (row.target === "same-repo-invalid-cfg") {
        const wt = await addWorktree(repoA, join(tmp, "repo-a__worktrees", "bad-cfg"), "bad-cfg");
        await commitFile(wt, ".lane.yaml", "main_branch: [broken\n", "broken branch config");
        if (!row.force) {
          git(repoA, ["merge", "--ff-only", "bad-cfg"]);
          git(repoA, ["checkout", "HEAD~1", "--", ".lane.yaml"]);
          git(repoA, ["commit", "-m", "restore valid main .lane.yaml"]);
        }
        await registerLocal(repoA, projA, "bad-cfg", wt, "bad-cfg");

        const res = await runLane(["remove", ...forceArgs, "bad-cfg"], {
          cwd: repoA,
          rootDir: tmp,
        });
        expect(res.code).toBe(0);
        expect(existsSync(wt)).toBe(false);
        expect(branchExistsLocal(repoA, "bad-cfg")).toBe(false);
      } else if (row.target === "self-invalid-cfg") {
        const wt = await addWorktree(repoA, join(tmp, "repo-a__worktrees", "bad-self"), "bad-self");
        await writeRelFile(wt, ".lane.yaml", "main_branch: [broken\n");
        await registerLocal(repoA, projA, "bad-self", wt, "bad-self");

        const res = await runLane(["remove", ...forceArgs], { cwd: wt, rootDir: tmp });
        if (row.force) {
          expect(res.code).toBe(0);
          expect(existsSync(wt)).toBe(false);
          expect(branchExistsLocal(repoA, "bad-self")).toBe(false);
        } else {
          expect(res.code).toBe(1);
          expect(existsSync(wt)).toBe(true);
          expect(branchExistsLocal(repoA, "bad-self")).toBe(true);
        }
      } else if (row.target === "other-repo-unmerged") {
        const wtB = await addWorktree(
          repoB,
          join(tmp, "repo-b__worktrees", "feat-b"),
          "feat-b",
          "trunk",
        );
        await commitFile(wtB, "b.txt", "ahead\n", "unmerged b");
        await registerLocal(repoB, projB, "feat-b", wtB, "feat-b", "trunk");

        const res = await runLane(["remove", ...forceArgs, `${projB}:feat-b`], {
          cwd: join(repoA, "packages", "app"),
          rootDir: tmp,
        });
        expect(res.code).toBe(0);
        expect(res.stdout).toContain("feat-b (base: trunk)");
        expect(res.stdout).toContain("Aborted.\n");
        expect(existsSync(wtB)).toBe(true);
        expect(branchExistsLocal(repoB, "feat-b")).toBe(true);
      } else if (row.target === "other-repo-main-branch") {
        git(repoB, ["checkout", "-b", "other"]);
        const wtTrunk = join(tmp, "repo-b__worktrees", "trunk-wt");
        git(repoB, ["worktree", "add", wtTrunk, "trunk"]);
        const wtTrunkReal = await realpath(wtTrunk);
        await registerLocal(repoB, projB, "trunk-wt", wtTrunkReal, "trunk", "trunk");

        const res = await runLane(["remove", ...forceArgs, `${projB}:trunk-wt`], {
          cwd: repoA,
          rootDir: tmp,
        });
        expect(res.code).toBe(1);
        expect(res.stderr).toContain("Cannot delete the main branch ('trunk')");
        expect(existsSync(wtTrunkReal)).toBe(true);
        expect(branchExistsLocal(repoB, "trunk")).toBe(true);
      } else if (row.target === "other-repo-detached") {
        const wtB = await addWorktree(
          repoB,
          join(tmp, "repo-b__worktrees", "det-b"),
          "det-b",
          "trunk",
        );
        await registerLocal(repoB, projB, "det-b", wtB, "det-b", "trunk");
        git(wtB, ["checkout", "--detach"]);

        const res = await runLane(["remove", ...forceArgs, `${projB}:det-b`], {
          cwd: repoA,
          rootDir: tmp,
        });
        expect(res.code).toBe(0);
        expect(res.stdout).toContain("✓ Removed worktree 'det-b'\n");
        expect(existsSync(wtB)).toBe(false);
        expect(branchExistsLocal(repoB, "det-b")).toBe(true);
      } else if (row.target === "other-repo-gone") {
        const wtB = await addWorktree(
          repoB,
          join(tmp, "repo-b__worktrees", "gone-b"),
          "gone-b",
          "trunk",
        );
        await registerLocal(repoB, projB, "gone-b", wtB, "gone-b", "trunk");
        await rm(wtB, { recursive: true, force: true });

        const res = await runLane(["remove", ...forceArgs, `${projB}:gone-b`], {
          cwd: repoA,
          rootDir: tmp,
        });
        expect(res.code).toBe(0);
        expect(branchExistsLocal(repoB, "gone-b")).toBe(false);
      } else if (row.target === "other-repo-invalid-cfg") {
        const wtB = await addWorktree(
          repoB,
          join(tmp, "repo-b__worktrees", "bad-b"),
          "bad-b",
          "trunk",
        );
        await writeRelFile(wtB, ".lane.yaml", "main_branch: [broken\n");
        await registerLocal(repoB, projB, "bad-b", wtB, "bad-b", "trunk");

        const res = await runLane(["remove", ...forceArgs, `${projB}:bad-b`], {
          cwd: repoA,
          rootDir: tmp,
        });
        if (row.force) {
          expect(res.code).toBe(0);
          expect(existsSync(wtB)).toBe(false);
          expect(branchExistsLocal(repoB, "bad-b")).toBe(false);
        } else {
          expect(res.code).toBe(1);
          expect(existsSync(wtB)).toBe(true);
          expect(branchExistsLocal(repoB, "bad-b")).toBe(true);
        }
      } else if (row.target === "other-repo-valid-from-invalid-caller") {
        await writeRelFile(repoA, ".lane.yaml", "main_branch: [broken\n");
        const wtB = await addWorktree(
          repoB,
          join(tmp, "repo-b__worktrees", "valid-b"),
          "valid-b",
          "trunk",
        );
        await registerLocal(repoB, projB, "valid-b", wtB, "valid-b", "trunk");

        const res = await runLane(["remove", `${projB}:valid-b`], {
          cwd: repoA,
          rootDir: tmp,
        });
        expect(res.code).toBe(0);
        expect(existsSync(wtB)).toBe(false);
        expect(branchExistsLocal(repoB, "valid-b")).toBe(false);
      }
    });
  }, 15_000);
}

test("cross-repo reachable remote remove attaches pointer for target config, ignores, and --keep-branch", async () => {
  await withTempDir(async (tmp) => {
    const remote = await setupRemoteFixtures(tmp, { handle: "rem-cross", branch: "rem-cross" });
    await writeRelFile(remote.localRepo, ".lane.yaml", "confirm_unmerged_removal: false\n");
    await writeRelFile(remote.localRepo, ".git/info/exclude", "excluded.tmp\n");
    await commitFile(remote.hostWorktree, "feat.txt", "remote work\n", "remote unmerged commit");
    await writeRelFile(remote.hostWorktree, "excluded.tmp", "ignored in repoA\n");

    const repoB = await initRepo(join(tmp, "repo-b"), {
      ".lane.yaml": "confirm_unmerged_removal: true\n",
    });

    const resUnm = await runLane(["remove", `${remote.project}:rem-cross`], {
      cwd: repoB,
      rootDir: tmp,
      driver: remote.driver,
    });
    expect(resUnm.code).toBe(0);
    expect(resUnm.stdout).toContain("Are you sure you want to continue?");
    expect(resUnm.stdout).toContain("Aborted.");
    expect(existsSync(remote.hostWorktree)).toBe(true);
  });

  await withTempDir(async (tmp) => {
    const remoteKeep = await setupRemoteFixtures(tmp, {
      handle: "rem-keep",
      branch: "rem-keep",
    });
    await commitFile(remoteKeep.hostWorktree, "keep.txt", "keep work\n", "keep commit");
    const repoB = await initRepo(join(tmp, "repo-b"));

    const resKeep = await runLane(["remove", "--keep-branch", `${remoteKeep.project}:rem-keep`], {
      cwd: repoB,
      rootDir: tmp,
      driver: remoteKeep.driver,
      stdin: async () => "y",
    });
    expect(resKeep.code).toBe(0);
    expect(resKeep.stdout).toContain("✓ Kept branch 'rem-keep' locally\n");
    expect(resKeep.stdout).toContain("✓ Removed remote workspace 'rem-keep' from 'box'\n");
    expect(existsSync(remoteKeep.hostWorktree)).toBe(false);
    expect(branchExistsLocal(remoteKeep.localRepo, "rem-keep")).toBe(true);
    expect(branchExistsLocal(repoB, "rem-keep")).toBe(false);
  });
}, 15_000);

test("cross-repo reachable remote --keep-branch refuses cleanly when repoRoot is null instead of leaking caller cwd", async () => {
  await withTempDir(async (tmp) => {
    const remote = await setupRemoteFixtures(tmp, { handle: "rem-noroot", branch: "rem-noroot" });
    const env = await makeContext({ cwd: remote.localRepo, rootDir: tmp, driver: remote.driver });
    const ptrs = await listPointers(env.ctx);
    const ptr = ptrs.find((p) => p.handle === "rem-noroot");
    expect(ptr).toBeTruthy();
    const ptrDir = join(tmp, ".xdg-state/lane/pointers");
    const { readdir, writeFile } = await import("node:fs/promises");
    for (const file of await readdir(ptrDir)) {
      const full = join(ptrDir, file);
      const data = JSON.parse(await readFile(full, "utf8"));
      if (data.handle === "rem-noroot") {
        delete data.controllerRoot;
        await writeFile(full, JSON.stringify(data));
      }
    }

    const repoB = await initRepo(join(tmp, "repo-b"));
    git(repoB, ["remote", "add", "origin", remote.originReal]);

    const res = await runLane(["remove", "--keep-branch", `${remote.project}:rem-noroot`], {
      cwd: repoB,
      rootDir: tmp,
      driver: remote.driver,
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(
      "Cannot keep branch for remote workspace 'rem-noroot': run from inside the project's local repository",
    );
    expect(branchExistsLocal(repoB, "rem-noroot")).toBe(false);
    expect(existsSync(remote.hostWorktree)).toBe(true);
  });
}, 15_000);

test("cross-repo reachable remote remove from caller with invalid .lane.yaml succeeds without --force", async () => {
  await withTempDir(async (tmp) => {
    const remote = await setupRemoteFixtures(tmp, {
      handle: "rem-cross-badcaller",
      branch: "rem-cross-badcaller",
    });
    const repoB = await initRepo(join(tmp, "repo-b"), {
      ".lane.yaml": "main_branch: [broken\n",
    });

    await writeRelFile(remote.hostWorktree, "dirty.txt", "uncommitted\n");
    const dirtyRefused = await runLane(["remove", `${remote.project}:rem-cross-badcaller`], {
      cwd: repoB,
      rootDir: tmp,
      driver: remote.driver,
    });
    expect(dirtyRefused.code).toBe(1);
    expect(dirtyRefused.stderr).toContain("has uncommitted changes:");
    expect(existsSync(remote.hostWorktree)).toBe(true);

    await rm(join(remote.hostWorktree, "dirty.txt"));
    const res = await runLane(["remove", `${remote.project}:rem-cross-badcaller`], {
      cwd: repoB,
      rootDir: tmp,
      driver: remote.driver,
    });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toBe("✓ Removed remote workspace 'rem-cross-badcaller' from 'box'\n");
    expect(existsSync(remote.hostWorktree)).toBe(false);
    expect(branchExistsLocal(remote.hostRepo, "rem-cross-badcaller")).toBe(false);
  });
}, 15_000);

test("same-repo and cross-repo reachable remote --force from invalid .lane.yaml contacts host and removes worktree", async () => {
  await withTempDir(async (tmp) => {
    const remote = await setupRemoteFixtures(tmp, {
      handle: "rem-same-force",
      branch: "rem-same-force",
    });
    await writeRelFile(remote.localRepo, ".lane.yaml", "main_branch: [broken\n");

    const resSame = await runLane(["remove", "--force", "rem-same-force"], {
      cwd: remote.localRepo,
      rootDir: tmp,
      driver: remote.driver,
    });
    expect(resSame.code).toBe(0);
    expect(resSame.stderr).not.toContain("forgot");
    expect(resSame.stdout).toBe("✓ Removed remote workspace 'rem-same-force' from 'box'\n");
    expect(existsSync(remote.hostWorktree)).toBe(false);
    expect(branchExistsLocal(remote.hostRepo, "rem-same-force")).toBe(false);
  });

  await withTempDir(async (tmp) => {
    const remote = await setupRemoteFixtures(tmp, {
      handle: "rem-cross-force",
      branch: "rem-cross-force",
    });
    const repoB = await initRepo(join(tmp, "repo-b"), {
      ".lane.yaml": "main_branch: [broken\n",
    });

    const resCross = await runLane(["remove", "--force", `${remote.project}:rem-cross-force`], {
      cwd: repoB,
      rootDir: tmp,
      driver: remote.driver,
    });
    expect(resCross.code).toBe(0);
    expect(resCross.stderr).not.toContain("forgot");
    expect(resCross.stdout).toBe("✓ Removed remote workspace 'rem-cross-force' from 'box'\n");
    expect(existsSync(remote.hostWorktree)).toBe(false);
    expect(branchExistsLocal(remote.hostRepo, "rem-cross-force")).toBe(false);
  });
}, 15_000);

test("unmerged branch in main worktree refuses exit 1 without prompting; confirmed unmerged runs after safe targets", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));
    const wtGood = await addWorktree(repo, join(tmp, "main-repo__worktrees", "good"), "good");

    git(repo, ["checkout", "-b", "side"]);
    await commitFile(repo, "side.txt", "ahead of main\n", "unmerged main worktree commit");

    const res = await runLane(["remove", "good", "side"], { cwd: repo, rootDir: tmp });
    expect(res.code).toBe(1);
    expect(res.stdout).not.toContain("Are you sure you want to continue?");
    expect(res.stdout).toContain("✓ Removed worktree 'good' and branch 'good'\n");
    expect(res.stderr).toContain("because it is checked out in the main worktree");
    expect(existsSync(wtGood)).toBe(false);
    expect(branchExistsLocal(repo, "good")).toBe(false);
    expect(existsSync(repo)).toBe(true);

    git(repo, ["checkout", "main"]);
    const wtUnmerged = await addWorktree(
      repo,
      join(tmp, "main-repo__worktrees", "unmerged-x"),
      "unmerged-x",
    );
    await commitFile(wtUnmerged, "x.txt", "wip\n", "unmerged x");

    const resOrder = await runLane(["remove", "unmerged-x", "main"], {
      cwd: repo,
      rootDir: tmp,
      stdin: async () => "y",
    });
    expect(resOrder.code).toBe(1);
    expect(resOrder.stderr).toContain("because it is checked out in the main worktree");
    expect(existsSync(wtUnmerged)).toBe(true);
    expect(branchExistsLocal(repo, "unmerged-x")).toBe(true);
  });
}, 15_000);

test("remote remove compares against refs/remotes/origin/<base> after fetch, not stale local base", async () => {
  await withTempDir(async (tmp) => {
    const remote = await setupRemoteFixtures(tmp, {
      handle: "rem-origin-clean",
      branch: "rem-origin-clean",
    });

    await commitFile(remote.localRepo, "upstream.txt", "ahead of host clone\n", "advance origin main");
    git(remote.localRepo, ["push", "origin", "main"]);

    git(remote.hostRepo, ["fetch", "origin", "refs/heads/main:refs/remotes/origin/main"]);
    git(remote.hostWorktree, ["reset", "--hard", "refs/remotes/origin/main"]);

    const resClean = await runLane(["remove", "rem-origin-clean"], {
      cwd: remote.localRepo,
      rootDir: tmp,
      driver: remote.driver,
      stdin: async () => "",
    });
    expect(resClean.code).toBe(0);
    expect(resClean.stdout).not.toContain("Are you sure you want to continue?");
    expect(resClean.stdout).toContain("✓ Removed remote workspace 'rem-origin-clean' from 'box'\n");
    expect(existsSync(remote.hostWorktree)).toBe(false);
    expect(branchExistsLocal(remote.hostRepo, "rem-origin-clean")).toBe(false);

    const aheadWorktree = await addWorktree(
      remote.hostRepo,
      join(tmp, "host-projects", "proj-local__worktrees", "rem-origin-ahead"),
      "rem-origin-ahead",
      "refs/remotes/origin/main",
    );
    await commitFile(aheadWorktree, "local-work.txt", "unmerged work\n", "lane commit");
    const aheadSession = await remote.driver.open("box-rex", {
      name: "lane-rem-origin-ahead",
      cwd: aheadWorktree,
      windows: [{ panes: [{ run: "echo ahead" }] }],
      mode: "window",
      focus: false,
    });
    const env = await makeContext({ cwd: remote.localRepo, rootDir: tmp, driver: remote.driver });
    const aheadLane = makeLaneRecord({
      handle: "rem-origin-ahead",
      project: remote.project,
      host: "box",
      mux: "rex",
      worktree: aheadWorktree,
      branch: "rem-origin-ahead",
      base: "main",
      session: aheadSession,
      mode: "window",
    });
    await writeLane(env.ctx.local, aheadLane);
    await writePointer(env.ctx, aheadLane);

    const resAhead = await runLane(["remove", "rem-origin-ahead"], {
      cwd: remote.localRepo,
      rootDir: tmp,
      driver: remote.driver,
      stdin: async () => "",
    });
    expect(resAhead.code).toBe(0);
    expect(resAhead.stdout).toContain("Are you sure you want to continue?");
    expect(resAhead.stdout).toContain("Aborted.");
    expect(existsSync(aheadWorktree)).toBe(true);
    expect(branchExistsLocal(remote.hostRepo, "rem-origin-ahead")).toBe(true);

    const aheadSha = git(aheadWorktree, ["rev-parse", "HEAD"]);
    git(remote.localRepo, ["fetch", remote.hostRepo, "rem-origin-ahead"]);
    git(remote.localRepo, ["merge", "--ff-only", aheadSha]);
    git(remote.localRepo, ["push", "origin", "main"]);

    const resMergedAfterFetch = await runLane(["remove", "rem-origin-ahead"], {
      cwd: remote.localRepo,
      rootDir: tmp,
      driver: remote.driver,
      stdin: async () => "",
    });
    expect(resMergedAfterFetch.code).toBe(0);
    expect(resMergedAfterFetch.stdout).not.toContain("Are you sure you want to continue?");
    expect(resMergedAfterFetch.stdout).toContain(
      "✓ Removed remote workspace 'rem-origin-ahead' from 'box'\n",
    );
    expect(existsSync(aheadWorktree)).toBe(false);
    expect(branchExistsLocal(remote.hostRepo, "rem-origin-ahead")).toBe(false);
  });
}, 15_000);

test("remote remove fails safe on force-pushed base rewind and unreachable origin, and resolves origin/<branch> base", async () => {
  await withTempDir(async (tmp) => {
    const remote = await setupRemoteFixtures(tmp, {
      handle: "rem-rewind",
      branch: "rem-rewind",
    });

    await commitFile(remote.localRepo, "rewound.txt", "will be rewound\n", "commit to rewind");
    git(remote.localRepo, ["push", "origin", "main"]);
    git(remote.hostRepo, ["fetch", "origin", "refs/heads/main:refs/remotes/origin/main"]);
    git(remote.hostWorktree, ["reset", "--hard", "refs/remotes/origin/main"]);

    git(remote.localRepo, ["reset", "--hard", "HEAD~1"]);
    git(remote.localRepo, ["push", "--force", "origin", "main"]);

    const resRewound = await runLane(["remove", "rem-rewind"], {
      cwd: remote.localRepo,
      rootDir: tmp,
      driver: remote.driver,
      stdin: async () => "",
    });
    expect(resRewound.code).toBe(0);
    expect(resRewound.stdout).toContain("Are you sure you want to continue?");
    expect(resRewound.stdout).toContain("Aborted.");
    expect(existsSync(remote.hostWorktree)).toBe(true);
    expect(branchExistsLocal(remote.hostRepo, "rem-rewind")).toBe(true);

    // A revision based on an explicit tracking ref must see a subsequent rewind too.
    const env = await makeContext({ cwd: remote.localRepo, rootDir: tmp, driver: remote.driver });
    await writeLane(env.ctx.local, { ...remote.lane, base: "origin/main~0" });
    const tip = git(remote.hostWorktree, ["rev-parse", "HEAD"]);
    git(remote.hostRepo, ["update-ref", "refs/remotes/origin/main", tip]);
    const revision = await runLane(["remove", remote.lane.handle], {
      cwd: remote.localRepo, rootDir: tmp, driver: remote.driver, stdin: async () => "",
    });
    expect(revision.stdout).toContain("Aborted.");
    expect(git(remote.hostWorktree, ["rev-parse", "HEAD"])).toBe(tip);
    await writeLane(env.ctx.local, remote.lane);

    git(remote.hostRepo, ["remote", "set-url", "origin", join(tmp, "missing-origin.git")]);
    git(remote.hostRepo, ["update-ref", "refs/remotes/origin/main", git(remote.hostWorktree, ["rev-parse", "HEAD"])]);

    const resOffline = await runLane(["remove", "rem-rewind"], {
      cwd: remote.localRepo,
      rootDir: tmp,
      driver: remote.driver,
      stdin: async () => "",
    });
    expect(resOffline.code).toBe(0);
    expect(resOffline.stdout).toContain("Are you sure you want to continue?");
    expect(resOffline.stdout).toContain("Aborted.");
    expect(existsSync(remote.hostWorktree)).toBe(true);
    expect(branchExistsLocal(remote.hostRepo, "rem-rewind")).toBe(true);
  });

  await withTempDir(async (tmp) => {
    const remote = await setupRemoteFixtures(tmp, {
      handle: "rem-origin-prefix",
      branch: "rem-origin-prefix",
      base: "main",
    });

    git(remote.localRepo, ["checkout", "-b", "release"]);
    await commitFile(remote.localRepo, "rel.txt", "release commit\n", "release commit");
    git(remote.localRepo, ["push", "-u", "origin", "release"]);
    git(remote.localRepo, ["checkout", "main"]);

    git(remote.hostRepo, ["fetch", "origin", "refs/heads/release:refs/remotes/origin/release"]);
    git(remote.hostWorktree, ["reset", "--hard", "refs/remotes/origin/release"]);
    const env = await makeContext({ cwd: remote.localRepo, rootDir: tmp, driver: remote.driver });
    await writeLane(env.ctx.local, { ...remote.lane, base: "origin/release" });

    const resOriginPrefix = await runLane(["remove", "rem-origin-prefix"], {
      cwd: remote.localRepo,
      rootDir: tmp,
      driver: remote.driver,
      stdin: async () => "",
    });
    expect(resOriginPrefix.code).toBe(0);
    expect(resOriginPrefix.stdout).not.toContain("Are you sure you want to continue?");
    expect(resOriginPrefix.stdout).toContain(
      "✓ Removed remote workspace 'rem-origin-prefix' from 'box'\n",
    );
    expect(existsSync(remote.hostWorktree)).toBe(false);
    expect(branchExistsLocal(remote.hostRepo, "rem-origin-prefix")).toBe(false);
  });
}, 15_000);

for (const refresh of ["online", "offline"]) {
  test(`remote remove preserves a same-name lane with ${refresh} origin`, async () => {
    await withTempDir(async (tmp) => {
      const remote = await setupRemoteFixtures(tmp, { branch: "release" });
      git(remote.localRepo, ["push", "origin", "HEAD:refs/heads/release"]);
      git(remote.hostRepo, ["fetch", "origin"]);
      git(remote.hostWorktree, ["branch", "--set-upstream-to=origin/release"]);
      const env = await makeContext({ cwd: remote.localRepo, rootDir: tmp, driver: remote.driver });
      await writeLane(env.ctx.local, { ...remote.lane, base: "origin/release" });

      await commitFile(remote.hostWorktree, "work.txt", "unpublished\n", "lane work");
      const tip = git(remote.hostWorktree, ["rev-parse", "HEAD"]);
      if (refresh === "offline") {
        // A stale tracking ref would allow removal if the failed fetch were ignored.
        git(remote.hostRepo, ["update-ref", "refs/remotes/origin/release", tip]);
        git(remote.hostRepo, ["remote", "set-url", "origin", join(tmp, "missing-origin.git")]);
      }

      const result = await runLane(["remove", remote.lane.handle], {
        cwd: remote.localRepo,
        rootDir: tmp,
        driver: remote.driver,
        stdin: async () => "",
      });

      expect(result.code).toBe(0);
      expect(result.stdout).toContain("Are you sure you want to continue?");
      expect(result.stdout).toContain("Aborted.");
      expect(existsSync(remote.hostWorktree)).toBe(true);
      expect(git(remote.hostRepo, ["rev-parse", "refs/heads/release"])).toBe(tip);
      expect(git(remote.hostWorktree, ["rev-parse", "HEAD"])).toBe(tip);
    });
  });
}

for (const lookup of ["missing URL", "timeout"]) {
  test(`remote remove preserves the lane after an origin lookup with ${lookup}`, async () => {
    await withTempDir(async (tmp) => {
      const remote = await setupRemoteFixtures(tmp);
      await commitFile(remote.hostWorktree, "change.txt", "work\n", "lane change");
      const tip = git(remote.hostWorktree, ["rev-parse", "HEAD"]);
      git(remote.hostRepo, ["update-ref", "refs/remotes/origin/main", tip]);
      if (lookup === "missing URL") {
        git(remote.hostRepo, ["config", "--unset", "remote.origin.url"]);
      } else {
        const exec = remote.driver.exec.bind(remote.driver);
        remote.driver.exec = (host, argv, opts) => argv.includes("remote.origin.url")
          ? Promise.resolve({ code: 1, stdout: "", stderr: "command timed out" })
          : exec(host, argv, opts);
      }

      const result = await runLane(["remove", remote.lane.handle], {
        cwd: remote.localRepo, rootDir: tmp, driver: remote.driver, stdin: async () => "",
      });
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("Are you sure you want to continue?");
      expect(result.stdout).toContain("Aborted.");
      expect(await remote.driver.alive(remote.session)).toBe(true);
      expect(git(remote.hostWorktree, ["rev-parse", "HEAD"])).toBe(tip);
      expect(git(remote.hostRepo, ["rev-parse", remote.lane.branch])).toBe(tip);
    });
  });
}

for (const base of ["HEAD", "origin/HEAD", "main~0"]) {
  test(`remote remove uses the fetched default for ${base}`, async () => {
    await withTempDir(async (tmp) => {
      const remote = await setupRemoteFixtures(tmp, { base });
      const published = base !== "main~0";
      if (published) {
        await commitFile(remote.localRepo, "upstream.txt", "upstream base\n", "advance upstream main");
        git(remote.localRepo, ["push", "origin", "main"]);
        git(remote.hostWorktree, ["fetch", remote.localRepo, "main"]);
        git(remote.hostWorktree, ["reset", "--hard", "FETCH_HEAD"]);
      } else {
        await commitFile(remote.hostRepo, "local.txt", "local base\n", "advance local main");
        git(remote.hostWorktree, ["reset", "--hard", "main"]);
      }
      const result = await runLane(["remove", remote.lane.handle], {
        cwd: remote.localRepo, rootDir: tmp, driver: remote.driver, stdin: async () => "",
      });
      expect(result.code).toBe(0);
      expect(result.stdout).toContain(published ? "Removed remote workspace" : "Aborted.");
      expect(existsSync(remote.hostWorktree)).toBe(!published);
      expect(branchExistsLocal(remote.hostRepo, remote.lane.branch)).toBe(!published);
    });
  });
}

test("remote remove uses the default for a fully qualified origin release base", async () => {
  await withTempDir(async (tmp) => {
    const remote = await setupRemoteFixtures(tmp);
    git(remote.localRepo, ["push", "origin", "HEAD:refs/heads/release"]);
    await commitFile(remote.localRepo, "main.txt", "main only\n", "main change");
    git(remote.localRepo, ["push", "origin", "main"]);
    git(remote.hostRepo, ["fetch", "origin"]);
    git(remote.hostWorktree, ["reset", "--hard", "origin/main"]);
    const env = await makeContext({ cwd: remote.localRepo, rootDir: tmp, driver: remote.driver });
    await writeLane(env.ctx.local, { ...remote.lane, base: "refs/remotes/origin/release" });
    const result = await runLane(["remove", remote.lane.handle], {
      cwd: remote.localRepo, rootDir: tmp, driver: remote.driver, stdin: async () => "",
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Removed remote workspace");
    expect(existsSync(remote.hostWorktree)).toBe(false);
    expect(branchExistsLocal(remote.hostRepo, remote.lane.branch)).toBe(false);
  });
});

test("remote remove base spelling and origin state matrix", async () => {
  const mismatches = [];
  for (const state of ["behind", "rewound", "fetch fails", "no origin"]) {
    await withTempDir(async (tmp) => {
      const remote = await setupRemoteFixtures(tmp);
      const { localRepo, hostRepo, originReal, driver } = remote;
      const root = git(hostRepo, ["rev-parse", "main"]);
      const tips = {};
      for (const name of ["main", "release", "origin/topic", "topic"]) {
        git(localRepo, ["checkout", "-B", name, root]);
        git(localRepo, ["commit", "--allow-empty", "-m", name]);
        tips[name] = git(localRepo, ["rev-parse", "HEAD"]);
        git(localRepo, ["push", "origin", `HEAD:refs/heads/${name}`]);
      }
      git(hostRepo, ["fetch", "origin"]);
      git(hostRepo, ["branch", "release", root]);
      if (state === "rewound") {
        for (const name of Object.keys(tips)) git(originReal, ["update-ref", `refs/heads/${name}`, root]);
      } else if (state === "fetch fails") {
        git(hostRepo, ["remote", "set-url", "origin", join(tmp, "missing.git")]);
      } else if (state === "no origin") {
        git(hostRepo, ["config", "--remove-section", "remote.origin"]);
      }

      // The default records main. A SHA from release contributes no branch candidate.
      // topic and origin/topic diverge so stripping the literal prefix would lose the match.
      const rows = [
        ["default", "main", "main", true],
        ["branch", "release", "release", true],
        ["qualified", "origin/release", "release", true],
        ["origin", "origin", "main", true],
        ["HEAD", "HEAD", "main", true],
        ["origin/HEAD", "origin/HEAD", "main", true],
        ["revision", "main~0", "main", true],
        ["upstream", "main@{upstream}", "main", true],
        ["commit", tips.release, "release", false],
        ["literal", "origin/topic", "origin/topic", true],
      ];
      for (const [label, base, source, contained] of rows) {
        for (const unpublished of [false, true]) {
          // Each invocation starts with the same tracking refs, even after a previous fetch.
          for (const [name, tip] of Object.entries(tips)) {
            git(hostRepo, ["update-ref", `refs/remotes/origin/${name}`, tip]);
          }
          const handle = `matrix-${rows.findIndex(row => row[0] === label)}-${Number(unpublished)}`;
          const worktree = await addWorktree(hostRepo, join(dirname(remote.hostWorktree), handle), handle, tips[source]);
          if (unpublished) git(worktree, ["commit", "--allow-empty", "-m", "lane work"]);
          const lane = { ...remote.lane, handle, branch: handle, base, worktree, session: null, headless: true };
          const env = await makeContext({ cwd: localRepo, rootDir: tmp, driver, stdin: async () => "" });
          await writeLane(await env.ctx.ioFor(lane.host, "rex"), lane);
          await writePointer(env.ctx, lane);
          const code = await main(["remove", handle], env.ctx);
          const remove = state === "behind" && contained && !unpublished;
          const stdout = env.getStdout();
          if (code !== 0 || stdout.includes("Are you sure") !== !remove ||
              stdout.includes("Aborted.") !== !remove || existsSync(worktree) !== !remove ||
              branchExistsLocal(hostRepo, handle) !== !remove) {
            mismatches.push({ state, base: label, unpublished, expected: remove ? "remove" : "prompt", code, stdout, stderr: env.getStderr() });
          }
        }
      }
    });
  }
  expect(mismatches).toEqual([]);
}, 180_000);

test("remote remove prompts before deleting an unpublished detached worktree tip", async () => {
  await withTempDir(async (tmp) => {
    const remote = await setupRemoteFixtures(tmp);
    git(remote.hostWorktree, ["checkout", "--detach"]);
    git(remote.hostWorktree, ["commit", "--allow-empty", "-m", "unpublished detached work"]);
    const tip = git(remote.hostWorktree, ["rev-parse", "HEAD"]);

    const result = await runLane(["remove", remote.lane.handle], {
      cwd: remote.localRepo, rootDir: tmp, driver: remote.driver, stdin: async () => "",
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Are you sure");
    expect(result.stdout).toContain("Aborted.");
    expect(await remote.driver.alive(remote.session)).toBe(true);
    expect(git(remote.hostWorktree, ["rev-parse", "HEAD"])).toBe(tip);
    expect(branchExistsLocal(remote.hostRepo, remote.lane.branch)).toBe(true);
  });
});

test("--force closes a remote lane session before a failing pre_remove hook", async () => {
  await withTempDir(async (tmp) => {
    const { localRepo, hostRepo, hostWorktree, lane, session, driver } = await setupRemoteFixtures(tmp);
    await writeRelFile(localRepo, ".lane.yaml", "pre_remove:\n  - exit 42\n");
    expect(await driver.alive(session)).toBe(true);

    const result = await runLane(["remove", "--force", lane.handle], {
      cwd: localRepo, rootDir: tmp, driver,
    });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("exit code 42");
    expect(existsSync(hostWorktree)).toBe(true);
    expect(branchExistsLocal(hostRepo, lane.branch)).toBe(true);
    expect(await listPointers(result.ctx)).toHaveLength(1);
    expect(await driver.alive(session)).toBe(false);
  });
});

for (const checkout of ["published", "gone", "unpublished"]) {
  test(`remote remove after branch deletion with ${checkout} worktree`, async () => {
    await withTempDir(async (tmp) => {
      const { localRepo, hostRepo, hostWorktree, lane, session, driver } = await setupRemoteFixtures(tmp);
      git(hostWorktree, ["checkout", "--detach"]);
      git(hostRepo, ["branch", "-d", lane.branch]);
      if (checkout === "gone") {
        git(hostRepo, ["worktree", "remove", hostWorktree]);
      } else {
        git(hostWorktree, ["commit", "--allow-empty", "-m", "detached work"]);
        if (checkout === "published") {
          git(hostWorktree, ["push", "origin", "HEAD:main"]);
          git(hostRepo, ["update-ref", "refs/remotes/origin/main", "main"]);
        }
      }

      const result = await runLane(["remove", lane.handle], {
        cwd: localRepo, rootDir: tmp, driver, stdin: async () => "",
      });
      expect(result.code).toBe(0);
      if (checkout === "unpublished") {
        expect(result.stdout).toContain("Are you sure");
        expect(result.stdout).toContain("Aborted.");
        expect(existsSync(hostWorktree)).toBe(true);
        expect(await driver.alive(session)).toBe(true);
      } else {
        expect(result.stdout).not.toContain("Are you sure");
        expect(result.stdout).toContain("Removed remote workspace");
        expect(existsSync(hostWorktree)).toBe(false);
        expect(await listPointers(result.ctx)).toHaveLength(0);
      }
    });
  });
}

for (const lookup of ["exit 1", "exit 124", "timeout", "empty", "prefix only", "teardown exit 1"]) {
  test(`remote remove host branch lookup: ${lookup}`, async () => {
    await withTempDir(async (tmp) => {
      const { localRepo, hostRepo, hostWorktree, lane, session, driver } = await setupRemoteFixtures(tmp);
      git(hostWorktree, ["checkout", "--detach"]);
      const ref = `refs/heads/${lane.branch}`;
      const missing = lookup === "empty" || lookup === "prefix only";
      if (missing) {
        git(hostRepo, ["branch", "-d", lane.branch]);
        if (lookup === "prefix only") git(hostRepo, ["branch", `${lane.branch}/child`]);
      }
      const exec = driver.exec.bind(driver);
      let reads = 0;
      driver.exec = async (host, argv, opts) => {
        if (argv.includes(ref) && (argv.includes("for-each-ref") || argv.includes("rev-parse"))) {
          reads++;
          if (lookup === "empty") return { code: 0, stdout: "", stderr: "" };
          if (lookup === "timeout") throw new Error("host command timed out");
          if (lookup === "exit 1" || lookup === "exit 124" || (lookup === "teardown exit 1" && reads > 1)) {
            return { code: lookup === "exit 124" ? 124 : 1, stdout: "", stderr: "" };
          }
        }
        return exec(host, argv, opts);
      };

      const result = await runLane(["remove", lane.handle], {
        cwd: localRepo, rootDir: tmp, driver, stdin: async () => "",
      });
      if (lookup === "teardown exit 1") {
        expect(result.stderr).toContain("Keeping");
      } else {
        expect(result.code).toBe(0);
        expect(result.stdout.includes("Are you sure")).toBe(!missing);
        expect(result.stdout).toContain(missing ? "Removed remote workspace" : "Aborted.");
      }
      expect(existsSync(hostWorktree)).toBe(!missing);
      expect(await driver.alive(session)).toBe(!missing);
      expect(await listPointers(result.ctx)).toHaveLength(missing ? 0 : 1);
      expect(branchExistsLocal(hostRepo, lane.branch)).toBe(!missing);
      if (lookup === "prefix only") expect(branchExistsLocal(hostRepo, `${lane.branch}/child`)).toBe(true);
    });
  });
}

test("deferred host teardown keeps every session when the branch lookup fails", async () => {
  await withTempDir(async (tmp) => {
    const { localRepo, hostRepo, hostWorktree, lane, session, driver } = await setupRemoteFixtures(tmp);
    const extra = await driver.open("box-rex", {
      name: "extra", cwd: hostWorktree, windows: [{ panes: [{ run: "echo extra" }] }], mode: "window",
    });
    driver.setCurrent(extra);
    const record = join(tmp, "deferred.json");
    const opts = { cwd: localRepo, rootDir: tmp, driver, stdin: async () => "" };
    const { ctx } = await makeContext(opts);
    await writeLane(await ctx.ioFor(lane.host, lane.mux), { ...lane, extraWindows: [extra] });
    const scheduled = await runLane(["remove", lane.handle], {
      ...opts,
      self: [process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(record)}, JSON.stringify(process.argv.slice(1)))`],
    });
    expect(scheduled.code).toBe(0);
    for (let i = 0; i < 80 && !existsSync(record); i++) await new Promise(resolve => setTimeout(resolve, 25));
    const argv = JSON.parse(await readFile(record, "utf8"));
    const exec = driver.exec.bind(driver);
    driver.exec = (host, args, options) => args.includes(`refs/heads/${lane.branch}`) &&
      (args.includes("for-each-ref") || args.includes("rev-parse"))
      ? Promise.resolve({ code: 1, stdout: "", stderr: "" }) : exec(host, args, options);

    const refused = await runLane(argv, opts);
    expect(refused.stderr).toContain("Keeping");
    expect(await driver.alive(session)).toBe(true);
    expect(await driver.alive(extra)).toBe(true);
    expect(existsSync(hostWorktree)).toBe(true);
    expect(branchExistsLocal(hostRepo, lane.branch)).toBe(true);
    expect(await listPointers(refused.ctx)).toHaveLength(1);

    driver.exec = exec;
    expect((await runLane(argv, opts)).code).toBe(0);
    expect(await driver.alive(session)).toBe(false);
    expect(await driver.alive(extra)).toBe(false);
  });
});

describe("remote teardown commit IDs", () => {
  test.each(["branch", "detached HEAD"])("keeps the lane when %s moves during session close", async (refName) => {
    await withTempDir(async (tmp) => {
      const { localRepo, hostRepo, hostWorktree, lane, session, driver } = await setupRemoteFixtures(tmp);
      const detached = refName === "detached HEAD";
      if (detached) git(hostWorktree, ["checkout", "--detach"]);
      const originalTip = git(hostWorktree, ["rev-parse", "HEAD"]);
      let landedTip = originalTip;
      const close = driver.close.bind(driver);
      driver.close = async (ref) => {
        if (ref === session && await driver.alive(ref)) {
          git(hostWorktree, ["commit", "--allow-empty", "-m", "commit during session close"]);
          landedTip = git(hostWorktree, ["rev-parse", "HEAD"]);
        }
        return close(ref);
      };

      const argv = detached
        ? buildDeferredTeardownArgv(["lane"], { ...lane, repo: hostRepo, checked: true }).slice(1)
        : ["remove", lane.handle];
      const result = await runLane(argv, { cwd: localRepo, rootDir: tmp, driver, stdin: async () => "" });

      expect(result.code).toBe(1);
      expect(result.stdout).not.toContain("Are you sure");
      expect(result.stderr).toMatch(/moved during the check.*sessions are already closed/);
      expect(await driver.alive(session)).toBe(false);
      expect(existsSync(hostWorktree)).toBe(true);
      expect(landedTip).not.toBe(originalTip);
      expect(git(hostWorktree, ["rev-parse", "HEAD"])).toBe(landedTip);
      expect(git(hostRepo, ["rev-parse", `refs/heads/${lane.branch}`])).toBe(detached ? originalTip : landedTip);
      expect(await listPointers(result.ctx)).toHaveLength(1);
    });
  });

  test("keeps the branch and pointer when the tip moves just before deletion", async () => {
    await withTempDir(async (tmp) => {
      const { localRepo, hostRepo, hostWorktree, lane, session, driver } = await setupRemoteFixtures(tmp);
      const ref = `refs/heads/${lane.branch}`;
      const judgedTip = git(hostRepo, ["rev-parse", ref]);
      const lateTip = git(hostRepo, ["commit-tree", `${judgedTip}^{tree}`, "-p", judgedTip, "-m", "late branch commit"]);
      const exec = driver.exec.bind(driver);
      let expectedOldTip;
      let deleteCode;
      driver.exec = async (host, args, opts) => {
        const update = args.indexOf("update-ref");
        const guardedDelete = update !== -1 && args[update + 1] === "-d" && args[update + 2] === ref;
        const legacyDelete = args.at(-3) === "branch" && args.at(-2) === "-D" && args.at(-1) === lane.branch;
        if (!guardedDelete && !legacyDelete) return exec(host, args, opts);

        expectedOldTip = guardedDelete ? args[update + 3] : undefined;
        git(hostRepo, ["update-ref", ref, lateTip, judgedTip]);
        const result = await exec(host, args, opts);
        deleteCode = result.code;
        return result;
      };

      const result = await runLane(["remove", lane.handle], {
        cwd: localRepo, rootDir: tmp, driver, stdin: async () => "",
      });

      expect(result.code).toBe(1);
      expect(result.stdout).not.toContain("Are you sure");
      expect(expectedOldTip).toBe(judgedTip);
      expect(deleteCode).not.toBe(0);
      expect(await driver.alive(session)).toBe(false);
      expect(existsSync(hostWorktree)).toBe(false);
      expect(git(hostRepo, ["rev-parse", ref])).toBe(lateTip);
      expect(await listPointers(result.ctx)).toHaveLength(1);
    });
  });

  test("keeps the branch and pointer when another worktree has the branch checked out", async () => {
    await withTempDir(async (tmp) => {
      const { localRepo, hostRepo, hostWorktree, lane, driver } = await setupRemoteFixtures(tmp);
      const tip = git(hostWorktree, ["rev-parse", "HEAD"]);
      git(hostWorktree, ["checkout", "--detach"]);
      const otherWorktree = join(dirname(hostRepo), "other-worktree");
      git(hostRepo, ["worktree", "add", otherWorktree, lane.branch]);

      const result = await runLane(["remove", lane.handle], {
        cwd: localRepo, rootDir: tmp, driver, stdin: async () => "",
      });

      expect(result.code).toBe(1);
      expect(result.stderr).toContain(`'${lane.branch}'`);
      expect(result.stderr).toContain(otherWorktree);
      expect(existsSync(hostWorktree)).toBe(false);
      expect(git(otherWorktree, ["rev-parse", "HEAD"])).toBe(tip);
      expect(git(hostRepo, ["rev-parse", `refs/heads/${lane.branch}`])).toBe(tip);
      expect(await listPointers(result.ctx)).toHaveLength(1);
    });
  });

  test("accepts an exact branch lookup with trace output on stderr", async () => {
    await withTempDir(async (tmp) => {
      const { localRepo, hostRepo, hostWorktree, lane, session, driver } = await setupRemoteFixtures(tmp);
      const ref = `refs/heads/${lane.branch}`;
      const exec = driver.exec.bind(driver);
      let lookup;
      driver.exec = async (host, args, opts) => {
        if (!args.includes("for-each-ref") || !args.includes(ref)) return exec(host, args, opts);
        lookup = await exec(host, args, { ...opts, env: { ...opts?.env, GIT_TRACE: "1" } });
        return lookup;
      };

      const result = await runLane(["remove", lane.handle], {
        cwd: localRepo, rootDir: tmp, driver, stdin: async () => "",
      });

      expect(lookup?.code).toBe(0);
      expect(lookup?.stdout).toContain(`${ref}\t`);
      expect(lookup?.stderr).toContain("trace:");
      expect(result.code).toBe(0);
      expect(result.stdout).not.toContain("Are you sure");
      expect(result.stdout).toContain("Removed remote workspace");
      expect(existsSync(hostWorktree)).toBe(false);
      expect(branchExistsLocal(hostRepo, lane.branch)).toBe(false);
      expect(await driver.alive(session)).toBe(false);
      expect(await listPointers(result.ctx)).toHaveLength(0);
    });
  });

  test("removes a quiet merged lane by the judged commit ID without prompting", async () => {
    await withTempDir(async (tmp) => {
      const { localRepo, hostRepo, hostWorktree, lane, session, driver } = await setupRemoteFixtures(tmp);
      const ref = `refs/heads/${lane.branch}`;
      const tip = git(hostRepo, ["rev-parse", ref]);
      const configKey = `branch.${lane.branch}.description`;
      git(hostRepo, ["config", "--local", configKey, "lane description"]);
      const exec = driver.exec.bind(driver);
      const deletes = [];
      driver.exec = (host, args, opts) => {
        const update = args.indexOf("update-ref");
        if (update !== -1 && args[update + 1] === "-d") deletes.push(args.slice(update));
        return exec(host, args, opts);
      };

      const result = await runLane(["remove", lane.handle], {
        cwd: localRepo, rootDir: tmp, driver, stdin: async () => "",
      });

      expect(result.code).toBe(0);
      expect(result.stdout).not.toContain("Are you sure");
      expect(result.stdout).toContain("Removed remote workspace");
      expect(existsSync(hostWorktree)).toBe(false);
      expect(branchExistsLocal(hostRepo, lane.branch)).toBe(false);
      expect(git(hostRepo, ["config", "--local", "--list"])).not.toContain(`${configKey}=`);
      expect(await driver.alive(session)).toBe(false);
      expect(await listPointers(result.ctx)).toHaveLength(0);
      expect(deletes).toEqual([["update-ref", "-d", ref, tip]]);
    });
  });
});
