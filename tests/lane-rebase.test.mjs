import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { main } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import { resolveCommandTarget } from "../plugins/pstack/skills/lane/scripts/lib/commands/rebase.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { gitDir } from "../plugins/pstack/skills/lane/scripts/lib/git.mjs";
import {
  projectOf,
  worktreePath,
  writeLane,
  writePointer,
} from "../plugins/pstack/skills/lane/scripts/lib/lanes.mjs";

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

async function writeRelFile(root, relPath, content) {
  const full = join(root, relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, "utf8");
  return full;
}

async function commitFile(repoDir, relPath, content, message) {
  await writeRelFile(repoDir, relPath, content);
  git(repoDir, ["add", relPath]);
  git(repoDir, ["commit", "-m", message]);
  return git(repoDir, ["rev-parse", "HEAD"]);
}

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "lane-rebase-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function initRepo(repoDir, files = {}, branch = "main") {
  await mkdir(repoDir, { recursive: true });
  git(repoDir, ["init", "-b", branch]);
  await writeRelFile(repoDir, "README.md", "hello\n");
  for (const [relPath, content] of Object.entries(files)) {
    await writeRelFile(repoDir, relPath, content);
  }
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "init"]);
  return realpath(repoDir);
}

async function addWorktree(repoDir, wtDir, branch, startPoint = null) {
  const args = ["worktree", "add", "-b", branch, wtDir];
  if (startPoint) args.push(startPoint);
  git(repoDir, args);
  return realpath(wtDir);
}

function makeLaneRecord(overrides) {
  return {
    handle: "feat",
    project: "owner/repo",
    host: "local",
    mux: "rex",
    worktree: "/tmp/wt",
    branch: "feat",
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
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

async function createContext(cwd, rootDir, overrides = {}) {
  const configDir = join(rootDir, ".xdg-config", "lane");
  const stateDir = join(rootDir, ".xdg-state", "lane");
  await mkdir(configDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });

  let stdout = "";
  let stderr = "";
  const driver = overrides.driver ?? createTestDriver({ env: GIT_ENV });
  const ctx = defaultContext({
    cwd,
    env: GIT_ENV,
    dirs: { config: configDir, state: stateDir },
    driverFor: async () => driver,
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
    ...overrides,
  });

  return {
    ctx,
    driver,
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

async function runLane(argv, { cwd, rootDir, env = {}, ioFor = undefined, overrides = {} }) {
  const mergedOverrides = {
    ...overrides,
    ...(Object.keys(env).length > 0 ? { env: { ...GIT_ENV, ...env, ...(overrides.env ?? {}) } } : {}),
    ...(ioFor ? { ioFor } : {}),
  };
  const { ctx, driver, getStdout, getStderr } = await createContext(cwd, rootDir, mergedOverrides);
  const code = await main(argv, ctx);
  return { code, stdout: getStdout(), stderr: getStderr(), driver, ctx };
}

async function setupRemoteFixture(tmp, { handle = "remote-feat", branch = "feat/remote", base = "main", homecoming = null } = {}) {
  const bareOrigin = join(tmp, "origin.git");
  await mkdir(bareOrigin, { recursive: true });
  git(bareOrigin, ["init", "--bare", "-b", "main"]);

  const localRepo = await initRepo(join(tmp, "local-repo"));
  git(localRepo, ["remote", "add", "origin", bareOrigin]);
  git(localRepo, ["push", "-u", "origin", "main"]);

  const hostProjects = join(tmp, "host-projects");
  const hostClone = join(hostProjects, "local-repo");
  await mkdir(hostProjects, { recursive: true });
  git(hostProjects, ["clone", bareOrigin, hostClone]);

  const hostWorktree = join(tmp, "host-worktrees", handle);
  await mkdir(dirname(hostWorktree), { recursive: true });
  git(hostClone, ["worktree", "add", "-b", branch, hostWorktree, "origin/main"]);
  const realHostWorktree = await realpath(hostWorktree);

  const hostConfigDir = join(tmp, ".xdg-config", "lane");
  await mkdir(hostConfigDir, { recursive: true });
  await writeRelFile(
    hostConfigDir,
    "config.yaml",
    `hosts:\n  buildbox:\n    os: linux\n    projects: ${hostProjects}\n    rex: buildbox\n`,
  );

  const { ctx } = await createContext(localRepo, tmp);
  const project = await projectOf(ctx.local, localRepo);
  const lane = makeLaneRecord({
    handle,
    project,
    host: "buildbox",
    mux: "rex",
    worktree: realHostWorktree,
    branch,
    base,
    homecoming,
  });

  await writeLane(ctx.local, lane);
  await writePointer(ctx, lane);

  return { bareOrigin, localRepo, hostClone, hostWorktree: realHostWorktree, lane, project };
}

test("local rebase by explicit handle replays commits onto updated main", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));
    const wt = await addWorktree(repo, join(tmp, "main-repo__worktrees", "alpha"), "feat/alpha");
    await commitFile(wt, "feature.txt", "feat\n", "add feature");
    const mainHead = await commitFile(repo, "base.txt", "base\n", "advance main");

    const { ctx } = await createContext(repo, tmp);
    const project = await projectOf(ctx.local, repo);
    await writeLane(
      ctx.local,
      makeLaneRecord({ handle: "alpha", project, worktree: wt, branch: "feat/alpha", base: "main" }),
    );

    const res = await runLane(["rebase", "alpha"], { cwd: repo, rootDir: tmp });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toBe(
      "Rebasing 'feat/alpha' onto 'main'...\n✓ Rebased 'feat/alpha' onto 'main'\n",
    );
    expect(git(wt, ["merge-base", "main", "HEAD"])).toBe(mainHead);
    expect(await readFile(join(wt, "base.txt"), "utf8")).toBe("base\n");
    expect(await readFile(join(wt, "feature.txt"), "utf8")).toBe("feat\n");
    expect(res.driver.calls.open).toHaveLength(0);
  });
});

test("local rebase by branch name works when handle differs from branch", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));
    const wt = await addWorktree(repo, join(tmp, "main-repo__worktrees", "custom-handle"), "topic/beta");
    await commitFile(wt, "beta.txt", "beta\n", "add beta");
    const mainHead = await commitFile(repo, "main-update.txt", "up\n", "update main");

    const { ctx } = await createContext(repo, tmp);
    const project = await projectOf(ctx.local, repo);
    await writeLane(
      ctx.local,
      makeLaneRecord({ handle: "custom-handle", project, worktree: wt, branch: "topic/beta", base: "main" }),
    );

    const res = await runLane(["rebase", "topic/beta"], { cwd: repo, rootDir: tmp });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe(
      "Rebasing 'topic/beta' onto 'main'...\n✓ Rebased 'topic/beta' onto 'main'\n",
    );
    expect(git(wt, ["merge-base", "main", "HEAD"])).toBe(mainHead);
  });
});

test("local rebase by cwd with no argument rebases the current worktree", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));
    const wt = await addWorktree(repo, join(tmp, "main-repo__worktrees", "cwd-lane"), "feat-cwd");
    await commitFile(wt, "cwd.txt", "cwd\n", "add cwd file");
    const mainHead = await commitFile(repo, "main.txt", "m\n", "main change");

    const res = await runLane(["rebase"], { cwd: wt, rootDir: tmp });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toBe(
      "Rebasing 'feat-cwd' onto 'main'...\n✓ Rebased 'feat-cwd' onto 'main'\n",
    );
    expect(git(wt, ["merge-base", "main", "HEAD"])).toBe(mainHead);
  });
});

test("record-less worktree without lane.json can be rebased by worktree name or branch", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));
    const wt = await addWorktree(repo, join(tmp, "main-repo__worktrees", "untracked-wt"), "feat-untracked");
    await commitFile(wt, "u.txt", "u\n", "untracked commit");
    const mainHead = await commitFile(repo, "m.txt", "m\n", "main commit");

    const res = await runLane(["rebase", "untracked-wt"], { cwd: repo, rootDir: tmp });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe(
      "Rebasing 'feat-untracked' onto 'main'...\n✓ Rebased 'feat-untracked' onto 'main'\n",
    );
    expect(git(wt, ["merge-base", "main", "HEAD"])).toBe(mainHead);
  });
});

test("Lane.base is used when it exists locally, and falls back to config.main_branch or defaultBranch when missing or remote-only", async () => {
  await withTempDir(async (tmp) => {
    const bareOrigin = join(tmp, "origin.git");
    await mkdir(bareOrigin, { recursive: true });
    git(bareOrigin, ["init", "--bare", "-b", "main"]);

    const repo = await initRepo(join(tmp, "main-repo"), {
      ".lane.yaml": "main_branch: develop\n",
    });
    git(repo, ["remote", "add", "origin", bareOrigin]);
    git(repo, ["push", "-u", "origin", "main"]);

    git(repo, ["checkout", "-b", "develop"]);
    const developHead = await commitFile(repo, "dev.txt", "dev\n", "develop commit");

    git(repo, ["checkout", "-b", "release-1", "main"]);
    const wtLocalBase = await addWorktree(repo, join(tmp, "wt-local-base"), "feat-on-release", "release-1");
    await commitFile(wtLocalBase, "rel-feat.txt", "rf\n", "feat on release");
    const releaseHead = await commitFile(repo, "release.txt", "r1\n", "advance release-1");

    const wtMissingBase = await addWorktree(repo, join(tmp, "wt-missing-base"), "feat-missing-base", "main");
    await commitFile(wtMissingBase, "mb.txt", "mb\n", "feat missing base");

    const wtRemoteOnlyBase = await addWorktree(repo, join(tmp, "wt-remote-base"), "feat-remote-base", "main");
    await commitFile(wtRemoteOnlyBase, "rb.txt", "rb\n", "feat remote base");

    const { ctx } = await createContext(repo, tmp);
    const project = await projectOf(ctx.local, repo);

    await writeLane(
      ctx.local,
      makeLaneRecord({ handle: "on-release", project, worktree: wtLocalBase, branch: "feat-on-release", base: "release-1" }),
    );
    await writeLane(
      ctx.local,
      makeLaneRecord({ handle: "missing-base", project, worktree: wtMissingBase, branch: "feat-missing-base", base: "deleted-branch" }),
    );
    await writeLane(
      ctx.local,
      makeLaneRecord({ handle: "remote-base", project, worktree: wtRemoteOnlyBase, branch: "feat-remote-base", base: "origin/main" }),
    );

    const res1 = await runLane(["rebase", "on-release"], { cwd: repo, rootDir: tmp });
    expect(res1.code).toBe(0);
    expect(res1.stdout).toBe(
      "Rebasing 'feat-on-release' onto 'release-1'...\n✓ Rebased 'feat-on-release' onto 'release-1'\n",
    );
    expect(git(wtLocalBase, ["merge-base", "release-1", "HEAD"])).toBe(releaseHead);

    const res2 = await runLane(["rebase", "missing-base"], { cwd: repo, rootDir: tmp });
    expect(res2.code).toBe(0);
    expect(res2.stdout).toBe(
      "Rebasing 'feat-missing-base' onto 'develop'...\n✓ Rebased 'feat-missing-base' onto 'develop'\n",
    );
    expect(git(wtMissingBase, ["merge-base", "develop", "HEAD"])).toBe(developHead);

    const res3 = await runLane(["rebase", "remote-base"], { cwd: repo, rootDir: tmp });
    expect(res3.code).toBe(0);
    expect(res3.stdout).toBe(
      "Rebasing 'feat-remote-base' onto 'develop'...\n✓ Rebased 'feat-remote-base' onto 'develop'\n",
    );
    expect(git(wtRemoteOnlyBase, ["merge-base", "develop", "HEAD"])).toBe(developHead);
  });
});

test("falls back to defaultBranch when config.main_branch is unset and Lane.base is missing", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));
    const wt = await addWorktree(repo, join(tmp, "wt-fallback"), "feat-fallback");
    await commitFile(wt, "f.txt", "f\n", "feat commit");
    const mainHead = await commitFile(repo, "m.txt", "m\n", "main commit");

    const { ctx } = await createContext(repo, tmp);
    const project = await projectOf(ctx.local, repo);
    await writeLane(
      ctx.local,
      makeLaneRecord({ handle: "fallback-lane", project, worktree: wt, branch: "feat-fallback", base: "gone-base" }),
    );

    const res = await runLane(["rebase", "fallback-lane"], { cwd: repo, rootDir: tmp });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe(
      "Rebasing 'feat-fallback' onto 'main'...\n✓ Rebased 'feat-fallback' onto 'main'\n",
    );
    expect(git(wt, ["merge-base", "main", "HEAD"])).toBe(mainHead);
  });
});

test("ambiguous target propagates exit 4", async () => {
  await withTempDir(async (tmp) => {
    const repoA = await initRepo(join(tmp, "repo-a"));
    const repoB = await initRepo(join(tmp, "repo-b"));
    const wtA = await addWorktree(repoA, join(tmp, "repo-a__worktrees", "shared"), "feat-a");
    const wtB = await addWorktree(repoB, join(tmp, "repo-b__worktrees", "shared"), "feat-b");

    const plainDir = join(tmp, "outside");
    await mkdir(plainDir, { recursive: true });
    const { ctx } = await createContext(plainDir, tmp);

    const laneA = makeLaneRecord({
      handle: "shared",
      project: await projectOf(ctx.local, repoA),
      worktree: wtA,
      branch: "feat-a",
    });
    const laneB = makeLaneRecord({
      handle: "shared",
      project: await projectOf(ctx.local, repoB),
      worktree: wtB,
      branch: "feat-b",
    });
    await writeLane(ctx.local, laneA);
    await writeLane(ctx.local, laneB);
    await writePointer(ctx, laneA);
    await writePointer(ctx, laneB);

    const res = await runLane(["rebase", "shared"], { cwd: plainDir, rootDir: tmp });
    expect(res.code).toBe(4);
    expect(res.stderr).toContain("ambiguous_target");
  });
});

test("refuses self-rebase on main worktree with exit 1", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));
    const res = await runLane(["rebase"], { cwd: repo, rootDir: tmp });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("Cannot rebase branch 'main' onto itself.");
  });
});

test("refuses when configured main_branch does not exist locally", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"), {
      ".lane.yaml": "main_branch: nonexistent-base\n",
    });
    const wt = await addWorktree(repo, join(tmp, "wt-nobase"), "feat-nobase");
    const res = await runLane(["rebase", "feat-nobase"], { cwd: repo, rootDir: tmp });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("Base branch 'nonexistent-base' does not exist");
  });
});

test("refuses nonexistent worktree with exit 1 (matching Workrex)", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));
    const res = await runLane(["rebase", "does-not-exist"], { cwd: repo, rootDir: tmp });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe(
      "Error: Worktree 'does-not-exist' not found. Use 'lane list' to see available worktrees.\n",
    );
  });
});

test("refuses detached HEAD worktree with exit 1", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));
    const wt = join(tmp, "wt-detached");
    git(repo, ["worktree", "add", "--detach", wt, "HEAD"]);
    const realWt = await realpath(wt);

    const res = await runLane(["rebase"], { cwd: realWt, rootDir: tmp });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("detached HEAD");
  });
});

test("local rebase conflict exits 1 with guidance and leaves rebase state in progress", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));
    const wt = await addWorktree(repo, join(tmp, "wt-conflict"), "feat-conflict");
    await commitFile(wt, "README.md", "feature side\n", "feature edit");
    await commitFile(repo, "README.md", "main side\n", "main edit");

    const res = await runLane(["rebase", "feat-conflict"], { cwd: repo, rootDir: tmp });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("Rebasing 'feat-conflict' onto 'main'...\n");
    expect(res.stderr).toContain("Rebase failed, likely due to conflicts.");
    expect(res.stderr).toContain(`Please resolve them manually inside the worktree at '${wt}'.`);
    expect(res.stderr).toContain(
      "Then, run 'git rebase --continue' to proceed or 'git rebase --abort' to cancel.",
    );

    const wtGitDir = await gitDir(res.ctx.local, wt);
    expect(existsSync(join(wtGitDir, "rebase-merge")) || existsSync(join(wtGitDir, "rebase-apply"))).toBe(
      true,
    );
  });
});

test("returns usage error (exit 2) for unknown flag or extra positional", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));

    const badFlag = await runLane(["rebase", "--bogus"], { cwd: repo, rootDir: tmp });
    expect(badFlag.code).toBe(2);
    expect(badFlag.stderr).toContain("unknown flag");

    const badPos = await runLane(["rebase", "one", "two"], { cwd: repo, rootDir: tmp });
    expect(badPos.code).toBe(2);
    expect(badPos.stderr).toContain("unexpected argument");
  });
});

test("remote rebase refuses homecoming.stage === 'merged' with exact message", async () => {
  await withTempDir(async (tmp) => {
    const { localRepo } = await setupRemoteFixture(tmp, {
      handle: "merged-lane",
      branch: "feat/merged",
      homecoming: {
        stage: "merged",
        head: "deadbeef",
        local: "/tmp/local",
        createdBranch: false,
        createdOnOrigin: false,
      },
    });

    const res = await runLane(["rebase", "merged-lane"], { cwd: localRepo, rootDir: tmp });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe(
      "Error: 'merged-lane' is already merged; `lane merge merged-lane` finishes removing its remote workspace\n",
    );
  });
});

test("remote rebase refuses non-null homecoming stages (hydrating, conflicted, pulled)", async () => {
  for (const stage of ["hydrating", "conflicted", "pulled"]) {
    await withTempDir(async (tmp) => {
      const { localRepo } = await setupRemoteFixture(tmp, {
        handle: `hc-${stage}`,
        branch: `feat/${stage}`,
        homecoming: {
          stage,
          head: "deadbeef",
          local: "/tmp/local",
          createdBranch: false,
          createdOnOrigin: false,
        },
      });

      const res = await runLane(["rebase", `hc-${stage}`], { cwd: localRepo, rootDir: tmp });
      expect(res.code).toBe(1);
      expect(res.stdout).toBe("");
      expect(res.stderr).toBe(
        `Error: 'hc-${stage}' is being merged or pulled; \`lane merge hc-${stage}\` or \`lane remote pull hc-${stage}\` finishes that first\n`,
      );
    });
  }
});

test("remote rebase by handle on conflicted lane with existing local copy refuses with homecoming message (not exit 4)", async () => {
  await withTempDir(async (tmp) => {
    const { localRepo, lane } = await setupRemoteFixture(tmp, {
      handle: "conflicted-copy",
      branch: "feat/conflicted-copy",
    });

    const localCopy = await addWorktree(
      localRepo,
      join(tmp, "local-repo__worktrees", "conflicted-copy"),
      "feat/conflicted-copy",
    );

    const { ctx } = await createContext(localRepo, tmp);
    await writeLane(ctx.local, {
      ...lane,
      homecoming: {
        stage: "conflicted",
        head: "deadbeef",
        local: localCopy,
        createdBranch: true,
        createdOnOrigin: false,
      },
    });

    const res = await runLane(["rebase", "conflicted-copy"], { cwd: localRepo, rootDir: tmp });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe(
      "Error: 'conflicted-copy' is being merged or pulled; `lane merge conflicted-copy` or `lane remote pull conflicted-copy` finishes that first\n",
    );
  });
});

test("remote rebase with no arg from inside conflicted lane's local copy refuses with homecoming message", async () => {
  await withTempDir(async (tmp) => {
    const { localRepo, lane } = await setupRemoteFixture(tmp, {
      handle: "conflicted-cwd",
      branch: "feat/conflicted-cwd",
    });

    const localCopy = await addWorktree(
      localRepo,
      join(tmp, "local-repo__worktrees", "conflicted-cwd"),
      "feat/conflicted-cwd",
    );

    const { ctx } = await createContext(localRepo, tmp);
    await writeLane(ctx.local, {
      ...lane,
      homecoming: {
        stage: "conflicted",
        head: "deadbeef",
        local: localCopy,
        createdBranch: true,
        createdOnOrigin: false,
      },
    });

    const res = await runLane(["rebase"], { cwd: localCopy, rootDir: tmp });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe(
      "Error: 'conflicted-cwd' is being merged or pulled; `lane merge conflicted-cwd` or `lane remote pull conflicted-cwd` finishes that first\n",
    );
  });
});

test("remote rebase by handle on pulled lane with absent local copy refuses with homecoming message (not notFound)", async () => {
  await withTempDir(async (tmp) => {
    const { localRepo } = await setupRemoteFixture(tmp, {
      handle: "pulled-absent",
      branch: "feat/pulled-absent",
      homecoming: {
        stage: "pulled",
        head: "deadbeef",
        local: join(tmp, "nonexistent-local-copy"),
        createdBranch: true,
        createdOnOrigin: false,
      },
    });

    const res = await runLane(["rebase", "pulled-absent"], { cwd: localRepo, rootDir: tmp });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe(
      "Error: 'pulled-absent' is being merged or pulled; `lane merge pulled-absent` or `lane remote pull pulled-absent` finishes that first\n",
    );
  });
});

test("remote rebase refuses when base branch has unpushed local commits (ensurePushed)", async () => {
  await withTempDir(async (tmp) => {
    const { localRepo } = await setupRemoteFixture(tmp, {
      handle: "unpushed-base",
      branch: "feat/unpushed",
    });

    await commitFile(localRepo, "unpushed.txt", "not pushed\n", "local-only main commit");

    const res = await runLane(["rebase", "unpushed-base"], { cwd: localRepo, rootDir: tmp });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("not pushed to origin");
  });
});

test("remote rebase fetches pushed base from origin and rebases host worktree onto origin/<base>", async () => {
  await withTempDir(async (tmp) => {
    const { localRepo, hostWorktree } = await setupRemoteFixture(tmp, {
      handle: "remote-ok",
      branch: "feat/remote-ok",
    });

    await commitFile(hostWorktree, "remote-only.txt", "from remote\n", "remote feature commit");
    const newMainHead = await commitFile(localRepo, "upstream.txt", "from main\n", "advance main");
    git(localRepo, ["push", "origin", "main"]);

    const res = await runLane(["rebase", "remote-ok"], { cwd: localRepo, rootDir: tmp });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toBe(
      "Rebasing 'feat/remote-ok' onto 'main' on 'buildbox'...\n✓ Rebased 'feat/remote-ok' onto 'main'\n",
    );
    expect(git(hostWorktree, ["merge-base", "origin/main", "HEAD"])).toBe(newMainHead);
    expect(await readFile(join(hostWorktree, "upstream.txt"), "utf8")).toBe("from main\n");
    expect(await readFile(join(hostWorktree, "remote-only.txt"), "utf8")).toBe("from remote\n");
  });
});

test("remote rebase conflict exits 1 with guidance and leaves rebase state in progress on host", async () => {
  await withTempDir(async (tmp) => {
    const { localRepo, hostWorktree } = await setupRemoteFixture(tmp, {
      handle: "remote-conflict",
      branch: "feat/remote-conflict",
    });

    await commitFile(hostWorktree, "README.md", "remote change\n", "remote edit");
    await commitFile(localRepo, "README.md", "main change\n", "main edit");
    git(localRepo, ["push", "origin", "main"]);

    const res = await runLane(["rebase", "remote-conflict"], { cwd: localRepo, rootDir: tmp });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("Rebasing 'feat/remote-conflict' onto 'main' on 'buildbox'...\n");
    expect(res.stderr).toContain("Rebase failed, likely due to conflicts.");
    expect(res.stderr).toContain(`Please resolve them manually inside the worktree at '${hostWorktree}'.`);
    expect(res.stderr).toContain(
      "Then, run 'git rebase --continue' to proceed or 'git rebase --abort' to cancel.",
    );

    const wtGitDir = await gitDir(res.ctx.local, hostWorktree);
    expect(existsSync(join(wtGitDir, "rebase-merge")) || existsSync(join(wtGitDir, "rebase-apply"))).toBe(
      true,
    );
  });
});

test("remote rebase refuses when remote worktree is checked out on a different branch", async () => {
  await withTempDir(async (tmp) => {
    const { localRepo, hostWorktree } = await setupRemoteFixture(tmp, {
      handle: "topic",
      branch: "topic",
    });

    const topicSha = await commitFile(hostWorktree, "topic.txt", "topic\n", "topic commit");
    git(hostWorktree, ["checkout", "-b", "other"]);
    const otherSha = await commitFile(hostWorktree, "other.txt", "other\n", "other commit");

    await commitFile(localRepo, "upstream.txt", "from main\n", "advance main");
    git(localRepo, ["push", "origin", "main"]);

    const res = await runLane(["rebase", "topic"], { cwd: localRepo, rootDir: tmp });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("other");
    expect(res.stderr).toContain("topic");
    expect(res.stderr).toBe(
      `Error: Remote worktree '${hostWorktree}' on 'buildbox' is on branch 'other', expected 'topic'.\n`,
    );
    expect(git(hostWorktree, ["rev-parse", "other"])).toBe(otherSha);
    expect(git(hostWorktree, ["rev-parse", "topic"])).toBe(topicSha);
  });
});

test("remote rebase refuses when remote worktree is in detached HEAD state", async () => {
  await withTempDir(async (tmp) => {
    const { localRepo, hostWorktree } = await setupRemoteFixture(tmp, {
      handle: "topic",
      branch: "topic",
    });

    const topicSha = await commitFile(hostWorktree, "topic.txt", "topic\n", "topic commit");
    git(hostWorktree, ["checkout", "--detach", "HEAD"]);

    await commitFile(localRepo, "upstream.txt", "from main\n", "advance main");
    git(localRepo, ["push", "origin", "main"]);

    const res = await runLane(["rebase", "topic"], { cwd: localRepo, rootDir: tmp });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe(
      `Error: Remote worktree '${hostWorktree}' on 'buildbox' is in detached HEAD state, expected branch 'topic'.\n`,
    );
    expect(git(hostWorktree, ["rev-parse", "HEAD"])).toBe(topicSha);
    expect(git(hostWorktree, ["rev-parse", "topic"])).toBe(topicSha);
  });
});

test("remote rebase by branch name (branch !== handle) on conflicted lane with local copy refuses with homecoming message", async () => {
  await withTempDir(async (tmp) => {
    const { localRepo, lane } = await setupRemoteFixture(tmp, {
      handle: "feat-slash",
      branch: "feat/slash",
    });

    const localCopy = await addWorktree(
      localRepo,
      join(tmp, "local-repo__worktrees", "feat-slash"),
      "feat/slash",
    );
    const localHead = await commitFile(localCopy, "local.txt", "local\n", "local commit");
    await commitFile(localRepo, "main-adv.txt", "main\n", "advance main");

    const { ctx } = await createContext(localRepo, tmp);
    await writeLane(ctx.local, {
      ...lane,
      homecoming: {
        stage: "conflicted",
        head: "deadbeef",
        local: localCopy,
        createdBranch: true,
        createdOnOrigin: false,
      },
    });

    const res = await runLane(["rebase", "feat/slash"], { cwd: localRepo, rootDir: tmp });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe(
      "Error: 'feat-slash' is being merged or pulled; `lane merge feat-slash` or `lane remote pull feat-slash` finishes that first\n",
    );
    expect(git(localCopy, ["rev-parse", "HEAD"])).toBe(localHead);
  });
});

test("rebase refuses local copy owned by remote lane on unreachable host", async () => {
  await withTempDir(async (tmp) => {
    const { localRepo, lane } = await setupRemoteFixture(tmp, {
      handle: "offline-copy",
      branch: "feat/offline-copy",
    });

    const localCopy = await addWorktree(
      localRepo,
      join(tmp, "local-repo__worktrees", "offline-copy"),
      "feat/offline-copy",
    );
    const localHead = await commitFile(localCopy, "local.txt", "local\n", "local commit");
    await commitFile(localRepo, "main-adv.txt", "main\n", "advance main");

    const { ctx } = await createContext(localRepo, tmp);
    await writeLane(ctx.local, {
      ...lane,
      homecoming: {
        stage: "conflicted",
        head: "deadbeef",
        local: localCopy,
        createdBranch: true,
        createdOnOrigin: false,
      },
    });

    const res = await runLane(["rebase"], {
      cwd: localCopy,
      rootDir: tmp,
      overrides: {
        ioFor: async (host) => {
          if (host === "buildbox") throw new Error("host unreachable");
          return ctx.local;
        },
      },
    });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe(
      `Error: Cannot rebase '${localCopy}' locally: remote lane 'offline-copy' on unreachable host 'buildbox' owns this local copy.\n`,
    );
    expect(git(localCopy, ["rev-parse", "HEAD"])).toBe(localHead);
  });
});

test("cross-project ambiguity between tracked local lane and remote homecoming lane exits 4", async () => {
  await withTempDir(async (tmp) => {
    const repoA = await initRepo(join(tmp, "proj-a"));
    const wtA = await addWorktree(repoA, join(tmp, "proj-a__worktrees", "shared-handle"), "feat-a");

    const { localRepo: repoB, lane: remoteLane } = await setupRemoteFixture(tmp, {
      handle: "shared-handle",
      branch: "feat/shared",
      homecoming: {
        stage: "conflicted",
        head: "deadbeef",
        local: join(tmp, "nonexistent-local-copy"),
        createdBranch: true,
        createdOnOrigin: false,
      },
    });

    const plainDir = join(tmp, "outside");
    await mkdir(plainDir, { recursive: true });
    const { ctx } = await createContext(plainDir, tmp);

    const laneA = makeLaneRecord({
      handle: "shared-handle",
      project: await projectOf(ctx.local, repoA),
      worktree: wtA,
      branch: "feat-a",
    });
    await writeLane(ctx.local, laneA);
    await writePointer(ctx, laneA);

    expect(remoteLane.project).not.toBe(laneA.project);
    expect(repoB).not.toBe(repoA);

    const res = await runLane(["rebase", "shared-handle"], { cwd: plainDir, rootDir: tmp });
    expect(res.code).toBe(4);
    expect(res.stderr).toContain("ambiguous_target");
  });
});

test("qualified selector on pulled remote lane with absent local copy refuses with homecoming message", async () => {
  await withTempDir(async (tmp) => {
    const { localRepo, lane, project } = await setupRemoteFixture(tmp, {
      handle: "feat-pulled",
      branch: "feat/pulled",
      homecoming: {
        stage: "pulled",
        head: "deadbeef",
        local: join(tmp, "nonexistent-local-copy"),
        createdBranch: true,
        createdOnOrigin: false,
      },
    });

    const resExact = await runLane(["rebase", `${project}:feat-pulled`], {
      cwd: localRepo,
      rootDir: tmp,
    });
    expect(resExact.code).toBe(1);
    expect(resExact.stdout).toBe("");
    expect(resExact.stderr).toBe(
      "Error: 'feat-pulled' is being merged or pulled; `lane merge feat-pulled` or `lane remote pull feat-pulled` finishes that first\n",
    );

    const { ctx } = await createContext(localRepo, tmp);
    const qualifiedLane = { ...lane, project: "acme/origin" };
    await writeLane(ctx.local, qualifiedLane);
    await writePointer(ctx, qualifiedLane);

    const resShort = await runLane(["rebase", "origin:feat-pulled"], {
      cwd: localRepo,
      rootDir: tmp,
    });
    expect(resShort.code).toBe(1);
    expect(resShort.stdout).toBe("");
    expect(resShort.stderr).toBe(
      "Error: 'feat-pulled' is being merged or pulled; `lane merge feat-pulled` or `lane remote pull feat-pulled` finishes that first\n",
    );
  });
});

test("unqualified selector matching two pulled remote lanes in different projects exits 4", async () => {
  await withTempDir(async (tmp) => {
    const bareOriginA = join(tmp, "origin-a.git");
    const bareOriginB = join(tmp, "origin-b.git");
    await mkdir(bareOriginA, { recursive: true });
    await mkdir(bareOriginB, { recursive: true });
    git(bareOriginA, ["init", "--bare", "-b", "main"]);
    git(bareOriginB, ["init", "--bare", "-b", "main"]);

    const repoA = await initRepo(join(tmp, "repo-a"));
    git(repoA, ["remote", "add", "origin", bareOriginA]);
    git(repoA, ["push", "-u", "origin", "main"]);

    const repoB = await initRepo(join(tmp, "repo-b"));
    git(repoB, ["remote", "add", "origin", bareOriginB]);
    git(repoB, ["push", "-u", "origin", "main"]);

    const hostProjects = join(tmp, "host-projects");
    await mkdir(hostProjects, { recursive: true });
    const cloneA = join(hostProjects, "repo-a");
    const cloneB = join(hostProjects, "repo-b");
    git(hostProjects, ["clone", bareOriginA, cloneA]);
    git(hostProjects, ["clone", bareOriginB, cloneB]);

    const wtA = join(tmp, "host-worktrees", "a-pulled");
    const wtB = join(tmp, "host-worktrees", "b-pulled");
    await mkdir(dirname(wtA), { recursive: true });
    git(cloneA, ["worktree", "add", "-b", "feat/pulled", wtA, "origin/main"]);
    git(cloneB, ["worktree", "add", "-b", "feat/pulled", wtB, "origin/main"]);
    const realWtA = await realpath(wtA);
    const realWtB = await realpath(wtB);

    const hostConfigDir = join(tmp, ".xdg-config", "lane");
    await mkdir(hostConfigDir, { recursive: true });
    await writeRelFile(
      hostConfigDir,
      "config.yaml",
      `hosts:\n  buildbox:\n    os: linux\n    projects: ${hostProjects}\n    rex: buildbox\n`,
    );

    const plainDir = join(tmp, "outside");
    await mkdir(plainDir, { recursive: true });
    const { ctx } = await createContext(plainDir, tmp);

    const laneA = makeLaneRecord({
      handle: "feat-pulled",
      project: await projectOf(ctx.local, repoA),
      host: "buildbox",
      mux: "rex",
      worktree: realWtA,
      branch: "feat/pulled",
      homecoming: {
        stage: "pulled",
        head: "deadbeef",
        local: join(tmp, "absent-a"),
        createdBranch: true,
        createdOnOrigin: false,
      },
    });
    const laneB = makeLaneRecord({
      handle: "feat-pulled",
      project: await projectOf(ctx.local, repoB),
      host: "buildbox",
      mux: "rex",
      worktree: realWtB,
      branch: "feat/pulled",
      homecoming: {
        stage: "pulled",
        head: "deadbeef",
        local: join(tmp, "absent-b"),
        createdBranch: true,
        createdOnOrigin: false,
      },
    });
    await writeLane(ctx.local, laneA);
    await writeLane(ctx.local, laneB);
    await writePointer(ctx, laneA);
    await writePointer(ctx, laneB);

    const res = await runLane(["rebase", "feat-pulled"], { cwd: plainDir, rootDir: tmp });
    expect(res.code).toBe(4);
    expect(res.stderr).toContain("ambiguous_target");
  });
});

test("local rebase conflict with rerere.enabled=true and non-English locale is detected from git state", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "repo"));
    const wt = await addWorktree(repo, join(tmp, "wt-rerere-rebase"), "feat-rerere-rebase");
    git(wt, ["config", "rerere.enabled", "true"]);
    await commitFile(wt, "shared.txt", "branch-side\n", "branch edit");
    await commitFile(repo, "shared.txt", "main-side\n", "main edit");

    const res = await runLane(["rebase", "feat-rerere-rebase"], {
      cwd: repo,
      rootDir: tmp,
      env: { LC_ALL: "fr_FR.UTF-8", LANG: "fr_FR.UTF-8", LANGUAGE: "fr" },
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("Rebase failed, likely due to conflicts.");
    expect(git(wt, ["ls-files", "-u"])).not.toBe("");
    const wtGitDir = await gitDir((await createContext(wt, tmp)).ctx.local, wt);
    expect(
      existsSync(join(wtGitDir, "rebase-merge")) || existsSync(join(wtGitDir, "rebase-apply")),
    ).toBe(true);
  });
});

test(
  "unreachable remote pointer in another project does not block local rebase with same handle",
  async () => {
    await withTempDir(async (tmp) => {
      const repoA = await initRepo(join(tmp, "project-a"));
      const wtA = await addWorktree(repoA, worktreePath(repoA, "fix-tests"), "fix-tests");
      await commitFile(wtA, "a.txt", "from project a\n", "work in project a");
      await commitFile(repoA, "base.txt", "main advanced\n", "advance main");

      const { ctx } = await createContext(repoA, tmp);
      await writePointer(
        ctx,
        makeLaneRecord({
          handle: "other-lane-in-a",
          project: await projectOf(ctx.local, repoA),
          host: "offline-box",
          mux: "rex",
          worktree: "/remote/projects/project-a__worktrees/other-lane-in-a",
          branch: "other-lane-in-a",
        }),
      );
      await writePointer(
        ctx,
        makeLaneRecord({
          handle: "fix-tests",
          project: "project-b",
          host: "offline-box",
          mux: "rex",
          worktree: "/remote/projects/project-b__worktrees/fix-tests",
          branch: "fix-tests",
        }),
      );

      const res = await runLane(["rebase"], {
        cwd: wtA,
        rootDir: tmp,
        ioFor: async (host) => {
          throw new Error(`host '${host}' is unreachable`);
        },
      });
      expect(res.code).toBe(0);
      expect(res.stdout).toContain("Rebased 'fix-tests' onto 'main'");
      expect(await readFile(join(wtA, "base.txt"), "utf8")).toBe("main advanced\n");
    });
  },
  30_000,
);

test(
  "resolveCommandTarget table: selector forms against lane states for merge and rebase",
  async () => {
    await withTempDir(async (tmp) => {
      const bareA = join(tmp, "bare-a.git");
      const bareB = join(tmp, "bare-b.git");
      await mkdir(bareA, { recursive: true });
      await mkdir(bareB, { recursive: true });
      git(bareA, ["init", "--bare", "-b", "main"]);
      git(bareB, ["init", "--bare", "-b", "main"]);

      const repoA = await initRepo(join(tmp, "proj-a"));
      git(repoA, ["remote", "add", "origin", bareA]);
      git(repoA, ["push", "-u", "origin", "main"]);

      const repoB = await initRepo(join(tmp, "proj-b"));
      git(repoB, ["remote", "add", "origin", bareB]);
      git(repoB, ["push", "-u", "origin", "main"]);

      const hostProjects = join(tmp, "host-projects");
      await mkdir(hostProjects, { recursive: true });
      const cloneA = join(hostProjects, "proj-a");
      const cloneB = join(hostProjects, "proj-b");
      git(hostProjects, ["clone", bareA, cloneA]);
      git(hostProjects, ["clone", bareB, cloneB]);

      const hostConfigDir = join(tmp, ".xdg-config", "lane");
      await mkdir(hostConfigDir, { recursive: true });
      await writeRelFile(
        hostConfigDir,
        "config.yaml",
        `hosts:\n  buildbox:\n    os: linux\n    projects: ${hostProjects}\n    rex: buildbox\n`,
      );

      const plainDir = join(tmp, "outside");
      await mkdir(plainDir, { recursive: true });
      const { ctx: seedCtx } = await createContext(repoA, tmp);
      const projA = await projectOf(seedCtx.local, repoA);
      const projB = await projectOf(seedCtx.local, repoB);

      const localTrackedWt = await addWorktree(repoA, worktreePath(repoA, "local-tracked"), "feat/local-tracked");
      const localTrackedLane = makeLaneRecord({
        handle: "local-tracked",
        project: projA,
        host: "local",
        worktree: localTrackedWt,
        branch: "feat/local-tracked",
      });
      await writeLane(seedCtx.local, localTrackedLane);
      await writePointer(seedCtx, localTrackedLane);

      const untrackedWt = await addWorktree(repoA, worktreePath(repoA, "same-offline"), "same-offline");

      const conflictedCopyWt = await addWorktree(repoA, worktreePath(repoA, "rem-conf"), "feat/rem-conf");
      const conflictedRemoteWt = await addWorktree(cloneA, join(tmp, "host-wt", "rem-conf"), "feat/rem-conf");
      const conflictedRemoteLane = makeLaneRecord({
        handle: "rem-conf",
        project: projA,
        host: "buildbox",
        mux: "rex",
        worktree: conflictedRemoteWt,
        branch: "feat/rem-conf",
        homecoming: {
          stage: "conflicted",
          head: git(conflictedRemoteWt, ["rev-parse", "HEAD"]),
          local: conflictedCopyWt,
          createdBranch: true,
          createdOnOrigin: false,
        },
      });
      await writeLane(seedCtx.local, conflictedRemoteLane);
      await writePointer(seedCtx, conflictedRemoteLane);

      const hydratingCopyWt = await addWorktree(repoA, worktreePath(repoA, "rem-hyd"), "feat/rem-hyd");
      const hydratingRemoteWt = await addWorktree(cloneA, join(tmp, "host-wt", "rem-hyd"), "feat/rem-hyd");
      const hydratingRemoteLane = makeLaneRecord({
        handle: "rem-hyd",
        project: projA,
        host: "buildbox",
        mux: "rex",
        worktree: hydratingRemoteWt,
        branch: "feat/rem-hyd",
        homecoming: {
          stage: "hydrating",
          head: git(hydratingRemoteWt, ["rev-parse", "HEAD"]),
          local: hydratingCopyWt,
          createdBranch: true,
          createdOnOrigin: false,
        },
      });
      await writeLane(seedCtx.local, hydratingRemoteLane);
      await writePointer(seedCtx, hydratingRemoteLane);

      const pulledAWt = await addWorktree(cloneA, join(tmp, "host-wt", "pulled-both-a"), "feat/pulled-a");
      const pulledALane = makeLaneRecord({
        handle: "pulled-both",
        project: projA,
        host: "buildbox",
        mux: "rex",
        worktree: pulledAWt,
        branch: "feat/pulled-a",
        homecoming: {
          stage: "pulled",
          head: git(pulledAWt, ["rev-parse", "HEAD"]),
          local: join(tmp, "absent-copy-a"),
          createdBranch: true,
          createdOnOrigin: false,
        },
      });
      await writeLane(seedCtx.local, pulledALane);
      await writePointer(seedCtx, pulledALane);

      const pulledBWt = await addWorktree(cloneB, join(tmp, "host-wt", "pulled-both-b"), "feat/pulled-b");
      const pulledBLane = makeLaneRecord({
        handle: "pulled-both",
        project: projB,
        host: "buildbox",
        mux: "rex",
        worktree: pulledBWt,
        branch: "feat/pulled-b",
        homecoming: {
          stage: "pulled",
          head: git(pulledBWt, ["rev-parse", "HEAD"]),
          local: join(tmp, "absent-copy-b"),
          createdBranch: true,
          createdOnOrigin: false,
        },
      });
      await writeLane(seedCtx.local, pulledBLane);
      await writePointer(seedCtx, pulledBLane);

      const pulledOnlyBWt = await addWorktree(cloneB, join(tmp, "host-wt", "pulled-only-b"), "feat/pulled-only-b");
      const pulledOnlyBLane = makeLaneRecord({
        handle: "pulled-only-b",
        project: projB,
        host: "buildbox",
        mux: "rex",
        worktree: pulledOnlyBWt,
        branch: "feat/pulled-only-b",
        homecoming: {
          stage: "pulled",
          head: git(pulledOnlyBWt, ["rev-parse", "HEAD"]),
          local: join(tmp, "absent-only-b"),
          createdBranch: true,
          createdOnOrigin: false,
        },
      });
      await writeLane(seedCtx.local, pulledOnlyBLane);
      await writePointer(seedCtx, pulledOnlyBLane);

      const offlineSameProjCopyWt = await addWorktree(repoA, worktreePath(repoA, "offline-a"), "offline-a");
      await writePointer(
        seedCtx,
        makeLaneRecord({
          handle: "offline-a",
          project: projA,
          host: "downbox",
          mux: "rex",
          worktree: "/remote/projects/proj-a__worktrees/offline-a",
          branch: "offline-a",
        }),
      );
      await writePointer(
        seedCtx,
        makeLaneRecord({
          handle: "same-offline",
          project: projB,
          host: "downbox",
          mux: "rex",
          worktree: "/remote/projects/proj-b__worktrees/same-offline",
          branch: "same-offline",
        }),
      );
      await writePointer(
        seedCtx,
        makeLaneRecord({
          handle: "foreign-only-offline",
          project: projB,
          host: "foreign-offline",
          mux: "rex",
          worktree: "/remote/projects/proj-b__worktrees/foreign-only-offline",
          branch: "foreign-only-offline",
        }),
      );
      const pulledAOfflineBWt = await addWorktree(
        cloneA,
        join(tmp, "host-wt", "pulled-a-offline-b"),
        "feat/pulled-a-offline-b",
      );
      const pulledAOfflineBLane = makeLaneRecord({
        handle: "pulled-a-offline-b",
        project: projA,
        host: "buildbox",
        mux: "rex",
        worktree: pulledAOfflineBWt,
        branch: "feat/pulled-a-offline-b",
        homecoming: {
          stage: "pulled",
          head: git(pulledAOfflineBWt, ["rev-parse", "HEAD"]),
          local: join(tmp, "absent-pulled-a-offline-b"),
          createdBranch: true,
          createdOnOrigin: false,
        },
      });
      await writeLane(seedCtx.local, pulledAOfflineBLane);
      await writePointer(seedCtx, pulledAOfflineBLane);
      await writePointer(
        seedCtx,
        makeLaneRecord({
          handle: "pulled-a-offline-b",
          project: projB,
          host: "foreign-offline",
          mux: "rex",
          worktree: "/remote/projects/proj-b__worktrees/pulled-a-offline-b",
          branch: "pulled-a-offline-b",
        }),
      );

      const foreignAmbigBWt = await addWorktree(
        cloneB,
        join(tmp, "host-wt", "foreign-ambig-b"),
        "foreign-ambig",
      );
      const foreignAmbigBLane = makeLaneRecord({
        handle: "foreign-ambig",
        project: projB,
        host: "buildbox",
        mux: "rex",
        worktree: foreignAmbigBWt,
        branch: "foreign-ambig",
      });
      await writeLane(seedCtx.local, foreignAmbigBLane);
      await writePointer(seedCtx, foreignAmbigBLane);

      const repoC = await initRepo(join(tmp, "proj-c"));
      const foreignAmbigCWt = await addWorktree(
        repoC,
        worktreePath(repoC, "foreign-ambig"),
        "foreign-ambig",
      );
      const foreignAmbigCLane = makeLaneRecord({
        handle: "foreign-ambig",
        project: await projectOf(seedCtx.local, repoC),
        host: "local",
        worktree: foreignAmbigCWt,
        branch: "foreign-ambig",
      });
      await writeLane(seedCtx.local, foreignAmbigCLane);
      await writePointer(seedCtx, foreignAmbigCLane);

      const rows = [
        {
          caseName: "cwd inside tracked local lane",
          cwd: localTrackedWt,
          selector: null,
          expectHost: "local",
          expectHandle: "local-tracked",
        },
        {
          caseName: "cwd inside record-less local worktree with offline same-handle pointer in Project B",
          cwd: untrackedWt,
          selector: null,
          expectHost: "local",
          expectHandle: null,
          expectBranch: "same-offline",
        },
        {
          caseName: "cwd inside conflicted remote lane local copy promotes to remote lane",
          cwd: conflictedCopyWt,
          selector: null,
          expectHost: "buildbox",
          expectHandle: "rem-conf",
        },
        {
          caseName: "cwd inside local copy owned by unreachable host in same project refuses",
          cwd: offlineSameProjCopyWt,
          selector: null,
          expectErrorKind: "error",
          expectErrorContains: "unreachable host 'downbox'",
        },
        {
          caseName: "unqualified handle resolves tracked local lane",
          cwd: repoA,
          selector: "local-tracked",
          expectHost: "local",
          expectHandle: "local-tracked",
        },
        {
          caseName: "unqualified branch name resolves conflicted remote lane with local copy",
          cwd: repoA,
          selector: "feat/rem-conf",
          expectHost: "buildbox",
          expectHandle: "rem-conf",
        },
        {
          caseName: "unqualified handle resolves hydrating remote lane with local copy",
          cwd: repoA,
          selector: "rem-hyd",
          expectHost: "buildbox",
          expectHandle: "rem-hyd",
        },
        {
          caseName: "unqualified handle inside Project A scopes pulled lane to Project A",
          cwd: repoA,
          selector: "pulled-both",
          expectHost: "buildbox",
          expectHandle: "pulled-both",
          expectProject: projA,
        },
        {
          caseName: "unqualified handle pulled in Project A with offline pointer in Project B resolves A without contacting B host",
          cwd: repoA,
          selector: "pulled-a-offline-b",
          expectHost: "buildbox",
          expectHandle: "pulled-a-offline-b",
          expectProject: projA,
          forbidContactHost: "foreign-offline",
        },
        {
          caseName: "unqualified handle missing in Project A with offline pointer in Project B returns notFound without contacting B host",
          cwd: repoA,
          selector: "foreign-only-offline",
          expectErrorKind: "error",
          expectErrorContains: "Worktree 'foreign-only-offline' not found",
          forbidContactHost: "foreign-offline",
        },
        {
          caseName: "unqualified handle missing in Project A with active lanes in Projects B and C returns notFound",
          cwd: repoA,
          selector: "foreign-ambig",
          expectErrorKind: "error",
          expectErrorContains: "Worktree 'foreign-ambig' not found",
        },
        {
          caseName: "unqualified handle inside Project A ignores pulled lane only in Project B",
          cwd: repoA,
          selector: "pulled-only-b",
          expectErrorKind: "error",
          expectErrorContains: "Worktree 'pulled-only-b' not found",
        },
        {
          caseName: "qualified project:handle inside Project A resolves Project B pulled lane",
          cwd: repoA,
          selector: `${projB}:pulled-only-b`,
          expectHost: "buildbox",
          expectHandle: "pulled-only-b",
          expectProject: projB,
        },
        {
          caseName: "unqualified handle outside repo with pulled lanes in two projects is ambiguous",
          cwd: plainDir,
          selector: "pulled-both",
          expectErrorKind: "ambiguous",
          expectErrorContains: "Ambiguous target 'pulled-both'",
        },
        {
          caseName: "qualified project:handle outside repo resolves Project B pulled lane",
          cwd: plainDir,
          selector: `${projB}:pulled-both`,
          expectHost: "buildbox",
          expectHandle: "pulled-both",
          expectProject: projB,
        },
      ];

      for (const action of /** @type {const} */ (["merge", "rebase"])) {
        for (const row of rows) {
          /** @type {string[]} */
          const contactedHosts = [];
          const { ctx } = await createContext(row.cwd, tmp, {
            ioFor: async (host) => {
              contactedHosts.push(host);
              if (host === "downbox" || host === "foreign-offline") {
                throw new Error(`host '${host}' is unreachable`);
              }
              return seedCtx.local;
            },
          });

          if (row.expectErrorKind) {
            let caught = null;
            try {
              await resolveCommandTarget(ctx, row.selector, { action });
            } catch (err) {
              caught = err;
            }
            expect(caught, `${action} / ${row.caseName}`).toBeTruthy();
            expect(caught.kind, `${action} / ${row.caseName}`).toBe(row.expectErrorKind);
            expect(caught.message, `${action} / ${row.caseName}`).toContain(row.expectErrorContains);
          } else {
            const target = await resolveCommandTarget(ctx, row.selector, { action });
            expect(target.host, `${action} / ${row.caseName}`).toBe(row.expectHost);
            if (row.expectHandle !== undefined) {
              expect(target.lane?.handle ?? null, `${action} / ${row.caseName}`).toBe(
                row.expectHandle,
              );
            }
            if (row.expectBranch !== undefined) {
              expect(target.branch, `${action} / ${row.caseName}`).toBe(row.expectBranch);
            }
            if (row.expectProject !== undefined) {
              expect(target.lane?.project, `${action} / ${row.caseName}`).toBe(row.expectProject);
            }
          }
          if (row.forbidContactHost) {
            expect(contactedHosts, `${action} / ${row.caseName}`).not.toContain(
              row.forbidContactHost,
            );
          }
        }
      }
    });
  },
  60_000,
);

test("tag sharing the base branch name does not shadow refs/heads during rebase", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "repo"));
    const wt = await addWorktree(repo, join(tmp, "wt-tag-rebase"), "feat-tag");
    git(repo, ["tag", "main", "HEAD"]);
    await commitFile(repo, "advanced.txt", "new main\n", "advance main");
    await commitFile(wt, "feat.txt", "feat work\n", "feat commit");

    const res = await runLane(["rebase", "feat-tag"], { cwd: repo, rootDir: tmp });
    expect(res.code).toBe(0);
    expect(await readFile(join(wt, "advanced.txt"), "utf8")).toBe("new main\n");
    expect(await readFile(join(wt, "feat.txt"), "utf8")).toBe("feat work\n");
  });
});

test("cross-project qualified remote rebase from another repo refuses clearly", async () => {
  await withTempDir(async (tmp) => {
    const { hostWorktree, project } = await setupRemoteFixture(tmp, {
      handle: "rem-other-proj",
      branch: "feat/other-proj",
      base: "main",
    });
    const beforeSha = git(hostWorktree, ["rev-parse", "HEAD"]);
    const otherLocalRepo = await initRepo(join(tmp, "other-local"));

    const res = await runLane(["rebase", `${project}:rem-other-proj`], {
      cwd: otherLocalRepo,
      rootDir: tmp,
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(`for project '${project}'`);
    expect(res.stderr).toContain(`run from a checkout of '${project}'`);
    expect(git(hostWorktree, ["rev-parse", "HEAD"])).toBe(beforeSha);
  });
});

test("resolveCommandTarget preserves findTarget semantics for symlinks, session refs, pulled+local records, and switched branches", async () => {
  await withTempDir(async (tmp) => {
    const bareOrigin = join(tmp, "origin.git");
    await mkdir(bareOrigin, { recursive: true });
    git(bareOrigin, ["init", "--bare", "-b", "main"]);

    const repo = await initRepo(join(tmp, "repo"));
    git(repo, ["remote", "add", "origin", bareOrigin]);
    git(repo, ["push", "-u", "origin", "main"]);

    const hostProjects = join(tmp, "host-projects");
    await mkdir(hostProjects, { recursive: true });
    const hostClone = join(hostProjects, "repo");
    git(hostProjects, ["clone", bareOrigin, hostClone]);

    const { ctx } = await createContext(repo, tmp);
    const project = await projectOf(ctx.local, repo);

    // (a) Symlinked local worktree: pointer stores symlink path while git reports realpath
    const realWt = await addWorktree(repo, join(tmp, "wt-sym-real"), "feat-sym");
    const symWt = join(tmp, "wt-sym-link");
    await symlink(realWt, symWt);
    const symLane = makeLaneRecord({
      handle: "feat-sym",
      project,
      worktree: symWt,
      branch: "feat-sym",
    });
    await writeLane(ctx.local, { ...symLane, worktree: realWt });
    await writePointer(ctx, symLane);
    const symResolved = await resolveCommandTarget(ctx, "feat-sym", { action: "rebase" });
    expect(symResolved.host).toBe("local");
    expect(symResolved.lane?.handle).toBe("feat-sym");

    // (b) Session reference selector resolves inside the repo
    const sessWt = await addWorktree(repo, join(tmp, "wt-sess"), "feat-sess");
    const sessLane = makeLaneRecord({
      handle: "feat-sess",
      project,
      worktree: sessWt,
      branch: "feat-sess",
      session: "wm-feat-sess",
    });
    await writeLane(ctx.local, sessLane);
    await writePointer(ctx, sessLane);
    const sessResolved = await resolveCommandTarget(ctx, "wm-feat-sess", { action: "merge" });
    expect(sessResolved.lane?.handle).toBe("feat-sess");

    // (c) Pulled remote lane + local copy with its own lane.json resolves to local lane (not ambiguous)
    const pulledRemoteWt = await addWorktree(hostClone, join(tmp, "host-wt-pulled"), "feat-pulled-local");
    const localCopyWt = await addWorktree(repo, join(tmp, "wt-pulled-local"), "feat-pulled-local");
    const pulledRemoteLane = makeLaneRecord({
      handle: "feat-pulled-local",
      project,
      host: "buildbox",
      mux: "rex",
      worktree: pulledRemoteWt,
      branch: "feat-pulled-local",
      homecoming: {
        stage: "pulled",
        head: git(pulledRemoteWt, ["rev-parse", "HEAD"]),
        local: localCopyWt,
        createdBranch: true,
        createdOnOrigin: false,
      },
    });
    const localTrackedCopy = makeLaneRecord({
      handle: "feat-pulled-local",
      project,
      host: "local",
      worktree: localCopyWt,
      branch: "feat-pulled-local",
    });
    await writeLane(ctx.local, pulledRemoteLane);
    await writePointer(ctx, pulledRemoteLane);
    await writeLane(ctx.local, localTrackedCopy);
    await writePointer(ctx, localTrackedCopy);
    const { ctx: pulledCtx } = await createContext(repo, tmp, {
      ioFor: async () => ctx.local,
    });
    const pulledLocalResolved = await resolveCommandTarget(pulledCtx, "feat-pulled-local", {
      action: "merge",
    });
    expect(pulledLocalResolved.host).toBe("local");
    expect(pulledLocalResolved.lane?.handle).toBe("feat-pulled-local");

    // (d) Worktree switched to a new branch returns live checked-out branch, not stale lane.branch
    const switchedWt = await addWorktree(repo, join(tmp, "wt-switched"), "orig-branch");
    const switchedLane = makeLaneRecord({
      handle: "feat-switched",
      project,
      worktree: switchedWt,
      branch: "orig-branch",
    });
    await writeLane(ctx.local, switchedLane);
    await writePointer(ctx, switchedLane);
    git(switchedWt, ["switch", "-c", "revised"]);
    const switchedResolved = await resolveCommandTarget(ctx, "feat-switched", { action: "merge" });
    expect(switchedResolved.branch).toBe("revised");
  });
});
