import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import {
  projectOf,
  readLane,
  worktreePath,
  writeLane,
  writePointer,
} from "../plugins/pstack/skills/lane/scripts/lib/lanes.mjs";

const LANE_BIN = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../plugins/pstack/skills/lane/scripts/lane.mjs",
);

const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Lane Test",
  GIT_AUTHOR_EMAIL: "lane-test@example.com",
  GIT_COMMITTER_NAME: "Lane Test",
  GIT_COMMITTER_EMAIL: "lane-test@example.com",
};

function git(cwd, args, extraEnv = {}) {
  const res = spawnSync("git", args, {
    cwd,
    env: { ...GIT_ENV, ...extraEnv },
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

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "lane-merge-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function makeEditorScript(dir, message = "automated commit message") {
  const scriptPath = join(dir, "fake-editor.sh");
  await writeFile(scriptPath, `#!/bin/sh\nprintf '%s\\n' ${JSON.stringify(message)} > "$1"\n`, "utf8");
  await chmod(scriptPath, 0o755);
  return scriptPath;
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

async function addWorktree(repoDir, wtDir, branch, startPoint = undefined) {
  const args = ["worktree", "add", "-b", branch, wtDir];
  if (startPoint) args.push(startPoint);
  git(repoDir, args);
  return realpath(wtDir);
}

async function commitFile(repoDir, relPath, content, message) {
  await writeRelFile(repoDir, relPath, content);
  git(repoDir, ["add", relPath]);
  git(repoDir, ["commit", "-m", message]);
}

async function createCtx({ cwd, rootDir, env = {}, driver = createTestDriver(), ioFor = undefined }) {
  const configDir = join(rootDir, ".xdg-config", "lane");
  const stateDir = join(rootDir, ".xdg-state", "lane");
  await mkdir(configDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });

  let stdout = "";
  let stderr = "";
  const ctx = defaultContext({
    cwd,
    env: { ...GIT_ENV, ...env },
    dirs: { config: configDir, state: stateDir },
    driverFor: async () => driver,
    ...(ioFor ? { ioFor } : {}),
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

  return {
    ctx,
    driver,
    readOut: () => ({ stdout, stderr }),
  };
}

async function runLane(argv, opts) {
  const { ctx, driver, readOut } = await createCtx(opts);
  const code = await main(argv, ctx);
  const { stdout, stderr } = readOut();
  return { code, stdout, stderr, driver, ctx };
}

function makeLane(overrides) {
  return {
    handle: "feat",
    project: "test-project",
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
    createdAt: "2026-12-09T00:00:00.000Z",
    ...overrides,
  };
}

function branchesOf(repoDir) {
  const out = git(repoDir, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]);
  return out ? out.split("\n").filter(Boolean) : [];
}

test("default merge merges branch into main, removes worktree and branch", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "repo"));
    const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "feat-a"), "feat-a");
    await commitFile(wt, "feature.txt", "alpha\n", "add feature");

    const { ctx } = await createCtx({ cwd: repo, rootDir: tmp });
    await writeLane(ctx.local, makeLane({ handle: "feat-a", worktree: wt, branch: "feat-a" }));

    const res = await runLane(["merge", "feat-a"], { cwd: repo, rootDir: tmp });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toContain("Merging 'feat-a' into 'main'...");
    expect(res.stdout).toContain("✓ Merged 'feat-a'");
    expect(res.stdout).toContain("✓ Successfully merged and cleaned up 'feat-a'");

    expect(await readFile(join(repo, "feature.txt"), "utf8")).toBe("alpha\n");
    expect(existsSync(wt)).toBe(false);
    expect(branchesOf(repo)).not.toContain("feat-a");
  });
});

test("record-less git worktree (without lane.json) merges and cleans up", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "repo"));
    const wt = await addWorktree(repo, join(tmp, "wt-plain"), "plain-branch");
    await commitFile(wt, "plain.txt", "ok\n", "plain commit");

    const res = await runLane(["merge", "plain-branch"], { cwd: repo, rootDir: tmp });
    expect(res.code).toBe(0);
    expect(await readFile(join(repo, "plain.txt"), "utf8")).toBe("ok\n");
    expect(existsSync(wt)).toBe(false);
    expect(branchesOf(repo)).not.toContain("plain-branch");
  });
});

test("--into merges into a specified branch (both non-checked-out and linked worktree)", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "repo"));
    git(repo, ["branch", "release"]);
    const wt = await addWorktree(repo, join(tmp, "wt-into"), "feat-into", "release");
    await commitFile(wt, "rel.txt", "v1\n", "release change");

    const res = await runLane(["merge", "--into", "release", "feat-into"], { cwd: repo, rootDir: tmp });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("Merging 'feat-into' into 'release'...");
    expect(git(repo, ["branch", "--show-current"])).toBe("release");
    expect(await readFile(join(repo, "rel.txt"), "utf8")).toBe("v1\n");

    git(repo, ["switch", "main"]);
    const targetWt = await addWorktree(repo, join(tmp, "wt-develop"), "develop");
    const srcWt = await addWorktree(repo, join(tmp, "wt-dev-feat"), "dev-feat", "develop");
    await commitFile(srcWt, "dev.txt", "from-dev\n", "dev commit");

    const res2 = await runLane(["merge", "--into", "develop", "dev-feat"], { cwd: repo, rootDir: tmp });
    expect(res2.code).toBe(0);
    expect(res2.stdout).toContain("Merging 'dev-feat' into 'develop'...");
    expect(await readFile(join(targetWt, "dev.txt"), "utf8")).toBe("from-dev\n");
    expect(git(repo, ["branch", "--show-current"])).toBe("main");
    expect(existsSync(srcWt)).toBe(false);
  });
});

test("Lane.base is used when local branch exists and falls back to default branch when missing", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "repo"));
    git(repo, ["branch", "dev-base"]);

    const wt1 = await addWorktree(repo, join(tmp, "wt-base-ok"), "feat-base-ok", "dev-base");
    await commitFile(wt1, "base1.txt", "1\n", "base1");
    const { ctx } = await createCtx({ cwd: repo, rootDir: tmp });
    await writeLane(ctx.local, makeLane({ handle: "feat-base-ok", worktree: wt1, branch: "feat-base-ok", base: "dev-base" }));

    const res1 = await runLane(["merge", "feat-base-ok"], { cwd: repo, rootDir: tmp });
    expect(res1.code).toBe(0);
    expect(res1.stdout).toContain("Merging 'feat-base-ok' into 'dev-base'...");

    git(repo, ["switch", "main"]);
    const wt2 = await addWorktree(repo, join(tmp, "wt-base-gone"), "feat-base-gone");
    await commitFile(wt2, "base2.txt", "2\n", "base2");
    await writeLane(ctx.local, makeLane({ handle: "feat-base-gone", worktree: wt2, branch: "feat-base-gone", base: "deleted-base" }));

    const res2 = await runLane(["merge", "feat-base-gone"], { cwd: repo, rootDir: tmp });
    expect(res2.code).toBe(0);
    expect(res2.stdout).toContain("Merging 'feat-base-gone' into 'main'...");
    expect(await readFile(join(repo, "base2.txt"), "utf8")).toBe("2\n");
  });
});

test("unstaged/untracked changes in source are refused unless --ignore-uncommitted or --keep", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "repo"));
    const wt = await addWorktree(repo, join(tmp, "wt-dirty"), "feat-dirty");
    await commitFile(wt, "committed.txt", "yes\n", "committed");
    await writeRelFile(wt, "untracked.txt", "temp\n");

    const refused = await runLane(["merge", "feat-dirty"], { cwd: repo, rootDir: tmp });
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("unstaged or untracked");
    expect(existsSync(wt)).toBe(true);

    const kept = await runLane(["merge", "--keep", "feat-dirty"], { cwd: repo, rootDir: tmp });
    expect(kept.code).toBe(0);
    expect(kept.stdout).toContain("Worktree, window, and branch kept");
    expect(await readFile(join(repo, "committed.txt"), "utf8")).toBe("yes\n");
    expect(existsSync(wt)).toBe(true);
    expect(branchesOf(repo)).toContain("feat-dirty");

    const wt2 = await addWorktree(repo, join(tmp, "wt-ignore"), "feat-ignore");
    await commitFile(wt2, "ig.txt", "ok\n", "ig");
    await writeRelFile(wt2, "staged.txt", "not committed\n");
    git(wt2, ["add", "staged.txt"]);
    await writeRelFile(wt2, "scratch.txt", "untracked\n");

    const ignored = await runLane(["merge", "--ignore-uncommitted", "feat-ignore"], { cwd: repo, rootDir: tmp });
    expect(ignored.code).toBe(0);
    expect(ignored.stdout).not.toContain("Committed staged changes");
    expect(await readFile(join(repo, "ig.txt"), "utf8")).toBe("ok\n");
    expect(existsSync(join(repo, "staged.txt"))).toBe(false);
  });
});

test("staged changes in source worktree are committed before merge", async () => {
  await withTempDir(async (tmp) => {
    const editor = await makeEditorScript(tmp, "auto staged commit");
    const repo = await initRepo(join(tmp, "repo"));
    const wt = await addWorktree(repo, join(tmp, "wt-staged"), "feat-staged");
    await writeRelFile(wt, "staged.txt", "staged-body\n");
    git(wt, ["add", "staged.txt"]);

    const res = await runLane(["merge", "feat-staged"], {
      cwd: repo,
      rootDir: tmp,
      env: { GIT_EDITOR: editor },
    });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("✓ Committed staged changes");
    expect(await readFile(join(repo, "staged.txt"), "utf8")).toBe("staged-body\n");
  });
});

test("--rebase and config merge_strategy: rebase produce linear history", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "repo"));
    const wt = await addWorktree(repo, join(tmp, "wt-reb"), "feat-reb");
    await commitFile(repo, "main-only.txt", "m\n", "main advance");
    await commitFile(wt, "feat-only.txt", "f\n", "feat commit");

    const res = await runLane(["merge", "--rebase", "feat-reb"], { cwd: repo, rootDir: tmp });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("Rebasing 'feat-reb' onto 'main'...");
    const parents = git(repo, ["rev-list", "--parents", "-n", "1", "HEAD"]).split(" ");
    expect(parents.length).toBe(2);
    expect(await readFile(join(repo, "feat-only.txt"), "utf8")).toBe("f\n");

    await writeRelFile(tmp, ".xdg-config/lane/config.yaml", "merge_strategy: rebase\n");
    const wt2 = await addWorktree(repo, join(tmp, "wt-reb-cfg"), "feat-reb-cfg");
    await commitFile(repo, "main-only2.txt", "m2\n", "main advance 2");
    await commitFile(wt2, "feat-only2.txt", "f2\n", "feat commit 2");

    const res2 = await runLane(["merge", "feat-reb-cfg"], { cwd: repo, rootDir: tmp });
    expect(res2.code).toBe(0);
    expect(res2.stdout).toContain("Rebasing 'feat-reb-cfg' onto 'main'...");
    const parents2 = git(repo, ["rev-list", "--parents", "-n", "1", "HEAD"]).split(" ");
    expect(parents2.length).toBe(2);
  });
});

test("--squash and config merge_strategy: squash create a single commit on target", async () => {
  await withTempDir(async (tmp) => {
    const editor = await makeEditorScript(tmp, "squashed feature");
    const repo = await initRepo(join(tmp, "repo"));
    const wt = await addWorktree(repo, join(tmp, "wt-sq"), "feat-sq");
    await commitFile(wt, "a.txt", "a\n", "commit a");
    await commitFile(wt, "b.txt", "b\n", "commit b");
    const beforeCount = Number(git(repo, ["rev-list", "--count", "HEAD"]));

    const res = await runLane(["merge", "--squash", "feat-sq"], {
      cwd: repo,
      rootDir: tmp,
      env: { GIT_EDITOR: editor },
    });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("Staged squashed changes. Please provide a commit message in your editor.");
    const afterCount = Number(git(repo, ["rev-list", "--count", "HEAD"]));
    expect(afterCount).toBe(beforeCount + 1);
    expect(git(repo, ["log", "-1", "--pretty=%s"])).toBe("squashed feature");
    expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("a\n");
    expect(await readFile(join(repo, "b.txt"), "utf8")).toBe("b\n");

    await writeRelFile(tmp, ".xdg-config/lane/config.yaml", "merge_strategy: squash\n");
    const wt2 = await addWorktree(repo, join(tmp, "wt-sq-cfg"), "feat-sq-cfg");
    await commitFile(wt2, "c.txt", "c\n", "commit c");
    await commitFile(wt2, "d.txt", "d\n", "commit d");

    const res2 = await runLane(["merge", "feat-sq-cfg"], {
      cwd: repo,
      rootDir: tmp,
      env: { GIT_EDITOR: editor },
    });
    expect(res2.code).toBe(0);
    expect(Number(git(repo, ["rev-list", "--count", "HEAD"]))).toBe(afterCount + 1);
  });
});

test("-k/--keep and --cleanup overriding merge_keep: true", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "repo"));
    await writeRelFile(tmp, ".xdg-config/lane/config.yaml", "merge_keep: true\n");

    const wt1 = await addWorktree(repo, join(tmp, "wt-k1"), "feat-k1");
    await commitFile(wt1, "k1.txt", "1\n", "k1");
    const res1 = await runLane(["merge", "feat-k1"], { cwd: repo, rootDir: tmp });
    expect(res1.code).toBe(0);
    expect(res1.stdout).toContain("Worktree, window, and branch kept");
    expect(existsSync(wt1)).toBe(true);

    const wt2 = await addWorktree(repo, join(tmp, "wt-k2"), "feat-k2");
    await commitFile(wt2, "k2.txt", "2\n", "k2");
    const res2 = await runLane(["merge", "--cleanup", "feat-k2"], { cwd: repo, rootDir: tmp });
    expect(res2.code).toBe(0);
    expect(res2.stdout).toContain("✓ Successfully merged and cleaned up 'feat-k2'");
    expect(existsSync(wt2)).toBe(false);
    expect(branchesOf(repo)).not.toContain("feat-k2");

    await writeRelFile(tmp, ".xdg-config/lane/config.yaml", "merge_keep: false\n");
    const wt3 = await addWorktree(repo, join(tmp, "wt-k3"), "feat-k3");
    await commitFile(wt3, "k3.txt", "3\n", "k3");
    const res3 = await runLane(["merge", "-k", "feat-k3"], { cwd: repo, rootDir: tmp });
    expect(res3.code).toBe(0);
    expect(existsSync(wt3)).toBe(true);
  });
});

test("pre_merge and pre_remove hooks respect -n/--no-verify and --no-hooks", async () => {
  await withTempDir(async (tmp) => {
    const hookLog = join(tmp, "hooks.log");
    const repo = await initRepo(join(tmp, "repo"), {
      ".lane.yaml": [
        "pre_merge:",
        `  - 'printf "pre_merge:%s:%s:%s\\n" "$LANE_HANDLE" "$LANE_BRANCH_NAME" "$LANE_TARGET_BRANCH" >> ${JSON.stringify(hookLog)}'`,
        "pre_remove:",
        `  - 'printf "pre_remove:%s\\n" "$LANE_HANDLE" >> ${JSON.stringify(hookLog)}'`,
        "",
      ].join("\n"),
    });

    const wt1 = await addWorktree(repo, join(tmp, "wt-h1"), "feat-h1");
    await commitFile(wt1, "h1.txt", "1\n", "h1");
    const res1 = await runLane(["merge", "feat-h1"], { cwd: repo, rootDir: tmp });
    expect(res1.code).toBe(0);
    expect(res1.stdout).toContain("Running pre-merge commands...");
    expect(res1.stdout).toContain("Running pre-remove commands...");
    const log1 = await readFile(hookLog, "utf8");
    expect(log1).toContain("pre_merge:wt-h1:feat-h1:main");
    expect(log1).toContain("pre_remove:wt-h1");

    await writeFile(hookLog, "", "utf8");
    const wt2 = await addWorktree(repo, join(tmp, "wt-h2"), "feat-h2");
    await commitFile(wt2, "h2.txt", "2\n", "h2");
    const res2 = await runLane(["merge", "-n", "feat-h2"], { cwd: repo, rootDir: tmp });
    expect(res2.code).toBe(0);
    expect(res2.stdout).not.toContain("Running pre-merge commands...");
    expect(res2.stdout).toContain("Running pre-remove commands...");
    const log2 = await readFile(hookLog, "utf8");
    expect(log2).not.toContain("pre_merge:");
    expect(log2).toContain("pre_remove:wt-h2");

    await writeFile(hookLog, "", "utf8");
    const wt3 = await addWorktree(repo, join(tmp, "wt-h3"), "feat-h3");
    await commitFile(wt3, "h3.txt", "3\n", "h3");
    const res3 = await runLane(["merge", "--no-hooks", "feat-h3"], { cwd: repo, rootDir: tmp });
    expect(res3.code).toBe(0);
    expect(res3.stdout).not.toContain("Running pre-merge commands...");
    expect(res3.stdout).not.toContain("Running pre-remove commands...");
    expect(await readFile(hookLog, "utf8")).toBe("");
  });
});

test("--notification succeeds best-effort even when notification binary fails", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "repo"));
    const wt = await addWorktree(repo, join(tmp, "wt-notif"), "feat-notif");
    await commitFile(wt, "n.txt", "ok\n", "notif");

    const res = await runLane(["merge", "--notification", "feat-notif"], {
      cwd: repo,
      rootDir: tmp,
    });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("✓ Merged 'feat-notif'");
  });
});

test("conflicting flags return exit code 2", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "repo"));

    const r1 = await runLane(["merge", "--keep", "--cleanup"], { cwd: repo, rootDir: tmp });
    expect(r1.code).toBe(2);
    expect(r1.stderr).toContain("--keep");

    const r2 = await runLane(["merge", "--rebase", "--squash"], { cwd: repo, rootDir: tmp });
    expect(r2.code).toBe(2);
    expect(r2.stderr).toContain("--rebase");
  });
});

test("merge, rebase, and squash conflicts exit 1 with expected git states", async () => {
  await withTempDir(async (tmp) => {
    const repo1 = await initRepo(join(tmp, "repo1"), { "conflict.txt": "base\n" });
    const wt1 = await addWorktree(repo1, join(tmp, "wt-c1"), "feat-c1");
    await commitFile(repo1, "conflict.txt", "main-change\n", "main edit");
    await commitFile(wt1, "conflict.txt", "feat-change\n", "feat edit");

    const r1 = await runLane(["merge", "feat-c1"], { cwd: repo1, rootDir: tmp });
    expect(r1.code).toBe(1);
    expect(r1.stderr).toContain("Merge failed due to conflicts. Target worktree kept clean.");
    expect(r1.stderr).toContain("git rebase main  (recommended)");
    expect(r1.stderr).toContain("After resolving conflicts, retry: lane merge wt-c1");
    expect(git(repo1, ["status", "--porcelain"])).toBe("");
    expect(existsSync(join(repo1, ".git", "MERGE_HEAD"))).toBe(false);

    const r2 = await runLane(["merge", "--squash", "feat-c1"], { cwd: repo1, rootDir: tmp });
    expect(r2.code).toBe(1);
    expect(r2.stderr).toContain("Merge failed due to conflicts. Target worktree kept clean.");
    expect(r2.stderr).toContain("After resolving conflicts, retry: lane merge wt-c1 --squash");
    expect(git(repo1, ["status", "--porcelain"])).toBe("");

    const r3 = await runLane(["merge", "--rebase", "feat-c1"], { cwd: repo1, rootDir: tmp });
    expect(r3.code).toBe(1);
    expect(r3.stderr).toContain("rebase");
    const wt1GitDir = git(wt1, ["rev-parse", "--git-dir"]);
    const resolvedWt1GitDir = wt1GitDir.startsWith("/") ? wt1GitDir : join(wt1, wt1GitDir);
    const inRebase =
      existsSync(join(resolvedWt1GitDir, "rebase-merge")) ||
      existsSync(join(resolvedWt1GitDir, "rebase-apply"));
    expect(inRebase).toBe(true);
  });
});

test("refusals: target dirty, main worktree, detached HEAD, self-merge, nonexistent", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "repo"));
    const wt = await addWorktree(repo, join(tmp, "wt-ok"), "feat-ok");
    await commitFile(wt, "ok.txt", "ok\n", "ok");

    const missing = await runLane(["merge", "does-not-exist"], { cwd: repo, rootDir: tmp });
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("Worktree 'does-not-exist' not found. Use 'lane list' to see available worktrees.");

    const mainRefuse = await runLane(["merge"], { cwd: repo, rootDir: tmp });
    expect(mainRefuse.code).toBe(1);
    expect(mainRefuse.stderr).toContain("main worktree");

    const selfRefuse = await runLane(["merge", "--into", "feat-ok", "feat-ok"], { cwd: repo, rootDir: tmp });
    expect(selfRefuse.code).toBe(1);
    expect(selfRefuse.stderr).toContain("into itself");

    const wtDetached = join(tmp, "wt-detached");
    git(repo, ["worktree", "add", "--detach", wtDetached, "HEAD"]);
    const detachedRefuse = await runLane(["merge"], { cwd: wtDetached, rootDir: tmp });
    expect(detachedRefuse.code).toBe(1);
    expect(detachedRefuse.stderr).toContain("detached HEAD");

    await writeRelFile(repo, "README.md", "dirty-tracked\n");
    const dirtyTarget = await runLane(["merge", "feat-ok"], { cwd: repo, rootDir: tmp });
    expect(dirtyTarget.code).toBe(1);
    expect(dirtyTarget.stderr).toContain("uncommitted changes");

    git(repo, ["checkout", "--", "README.md"]);
    await writeRelFile(repo, "untracked-in-target.txt", "fine\n");
    const okWithUntracked = await runLane(["merge", "feat-ok"], { cwd: repo, rootDir: tmp });
    expect(okWithUntracked.code).toBe(0);
  });
});

test("focuses target window via driver.find + driver.focus before removeLane closes lane session", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "repo"), {
      ".lane.yaml": "window_prefix: 'wm-'\n",
    });
    const wt = await addWorktree(repo, join(tmp, "wt-focus"), "feat-focus");
    await commitFile(wt, "f.txt", "1\n", "f");

    const order = [];
    const baseDriver = createTestDriver();
    const targetSession = await baseDriver.open(null, {
      name: "wm-main",
      cwd: repo,
      windows: [{ panes: [{ run: "shell" }] }],
      mode: "window",
      focus: false,
    });
    const laneSession = await baseDriver.open(null, {
      name: "wm-feat-focus",
      cwd: wt,
      windows: [{ panes: [{ run: "agent", agent: true }] }],
      mode: "window",
      focus: true,
    });

    const driver = {
      ...baseDriver,
      async find(host, name) {
        order.push(`find:${name}`);
        return baseDriver.find(host, name);
      },
      async focus(session) {
        order.push(`focus:${session}`);
        return baseDriver.focus(session);
      },
      async close(session) {
        order.push(`close:${session}`);
        return baseDriver.close(session);
      },
    };

    const { ctx } = await createCtx({ cwd: repo, rootDir: tmp, driver });
    await writeLane(
      ctx.local,
      makeLane({
        handle: "feat-focus",
        worktree: wt,
        branch: "feat-focus",
        headless: false,
        session: laneSession,
      }),
    );

    const res = await runLane(["merge", "feat-focus"], { cwd: repo, rootDir: tmp, driver });
    expect(res.code).toBe(0);
    const findIdx = order.indexOf("find:wm-main");
    const focusIdx = order.indexOf(`focus:${targetSession}`);
    const closeIdx = order.indexOf(`close:${laneSession}`);
    expect(findIdx).toBeGreaterThanOrEqual(0);
    expect(focusIdx).toBeGreaterThan(findIdx);
    expect(closeIdx).toBeGreaterThan(focusIdx);
  });
});

async function setupRemoteFixture(tmp, handle, branch) {
  const originBare = join(tmp, "origin.git");
  await mkdir(originBare, { recursive: true });
  git(originBare, ["init", "--bare", "-b", "main"]);

  const seed = await initRepo(join(tmp, "seed"), { "shared.txt": "base\n" });
  git(seed, ["remote", "add", "origin", originBare]);
  git(seed, ["push", "-u", "origin", "main"]);

  const localRepo = join(tmp, "local", "origin");
  await mkdir(join(tmp, "local"), { recursive: true });
  git(tmp, ["clone", originBare, localRepo]);
  const realLocalRepo = await realpath(localRepo);

  const remoteProjects = join(tmp, "remote-projects");
  const remoteRepo = join(remoteProjects, "origin");
  await mkdir(remoteProjects, { recursive: true });
  git(tmp, ["clone", originBare, remoteRepo]);
  const realRemoteRepo = await realpath(remoteRepo);

  const remoteWt = await addWorktree(
    realRemoteRepo,
    join(remoteProjects, "origin__worktrees", handle),
    branch,
  );

  await writeRelFile(
    tmp,
    ".xdg-config/lane/config.yaml",
    [
      "hosts:",
      "  box:",
      "    os: linux",
      `    projects: ${remoteProjects}`,
      "    rex: box-rex",
      "",
    ].join("\n"),
  );

  const driver = createTestDriver();
  const { ctx } = await createCtx({ cwd: realLocalRepo, rootDir: tmp, driver });
  const lane = makeLane({
    handle,
    project: "origin",
    host: "box",
    mux: "rex",
    worktree: remoteWt,
    branch,
    base: "main",
    headless: true,
  });
  await writeLane(ctx.local, lane);
  await writePointer(ctx, lane);

  return { originBare, localRepo: realLocalRepo, remoteRepo: realRemoteRepo, remoteWt, driver, lane };
}

test(
  "remote merge via comeHome: landed cleans up local copy and remote lane",
  async () => {
    await withTempDir(async (tmp) => {
      const { localRepo, remoteRepo, remoteWt, driver } = await setupRemoteFixture(
        tmp,
        "rem-ok",
        "rem-ok",
      );
      await commitFile(remoteWt, "remote.txt", "from-box\n", "remote work");
      git(remoteWt, ["push", "origin", "HEAD:main"]);

      const res = await runLane(["merge", "rem-ok"], { cwd: localRepo, rootDir: tmp, driver });
      expect(res.code).toBe(0);
      expect(res.stdout).toContain("Merging 'rem-ok' into 'main'...");
      expect(res.stdout).toContain("✓ Merged 'rem-ok'");
      expect(res.stdout).toContain("✓ Successfully merged and cleaned up 'rem-ok'");

      expect(await readFile(join(localRepo, "remote.txt"), "utf8")).toBe("from-box\n");
      expect(existsSync(remoteWt)).toBe(false);
      expect(branchesOf(remoteRepo)).not.toContain("rem-ok");
      expect(branchesOf(localRepo)).not.toContain("rem-ok");
    });
  },
  30_000,
);

test(
  "remote merge via comeHome: conflicted leaves remote untouched and resumes after resolution",
  async () => {
    await withTempDir(async (tmp) => {
      const { localRepo, remoteWt, driver } = await setupRemoteFixture(
        tmp,
        "rem-conf",
        "rem-conf",
      );
      await commitFile(localRepo, "shared.txt", "local-version\n", "local edit");
      await commitFile(remoteWt, "shared.txt", "remote-version\n", "remote edit");

      const first = await runLane(["merge", "rem-conf"], { cwd: localRepo, rootDir: tmp, driver });
      expect(first.code).toBe(1);
      expect(first.stderr).toContain("'rem-conf' on 'box' is untouched");
      expect(existsSync(remoteWt)).toBe(true);

      const { ctx } = await createCtx({ cwd: localRepo, rootDir: tmp, driver });
      const hostLane = await readLane(ctx.local, remoteWt);
      expect(hostLane?.homecoming?.stage).toBe("conflicted");
      const copyPath = hostLane?.homecoming?.local;
      expect(typeof copyPath).toBe("string");
      expect(existsSync(copyPath)).toBe(true);

      await writeRelFile(copyPath, "shared.txt", "resolved-version\n");
      git(copyPath, ["add", "shared.txt"]);
      git(copyPath, ["commit", "-m", "resolve"]);
      git(copyPath, ["merge", "-s", "ours", "-m", "sync main", "main"]);

      const second = await runLane(["merge", "rem-conf"], { cwd: localRepo, rootDir: tmp, driver });
      expect(second.code).toBe(0);
      expect(await readFile(join(localRepo, "shared.txt"), "utf8")).toBe("resolved-version\n");
      expect(existsSync(copyPath)).toBe(false);
      expect(existsSync(remoteWt)).toBe(true);
    });
  },
  30_000,
);

test(
  "remote merge with --keep clears homecoming, allows subsequent rebase and follow-up merge",
  async () => {
    await withTempDir(async (tmp) => {
      const { localRepo, remoteRepo, remoteWt, driver } = await setupRemoteFixture(
        tmp,
        "rem-keep",
        "rem-keep",
      );
      await commitFile(remoteWt, "kept.txt", "stay\n", "remote kept work");

      const res = await runLane(["merge", "--keep", "rem-keep"], {
        cwd: localRepo,
        rootDir: tmp,
        driver,
      });
      expect(res.code).toBe(0);
      expect(res.stdout).toContain("Remote workspace, agent and branch kept");
      expect(await readFile(join(localRepo, "kept.txt"), "utf8")).toBe("stay\n");
      expect(existsSync(remoteWt)).toBe(true);
      expect(branchesOf(remoteRepo)).toContain("rem-keep");
      expect(branchesOf(localRepo)).not.toContain("rem-keep");

      const { ctx } = await createCtx({ cwd: localRepo, rootDir: tmp, driver });
      const hostIo = await ctx.ioFor("box", "rex");
      const afterKeep = await readLane(hostIo, remoteWt);
      expect(afterKeep?.homecoming).toBeNull();

      git(localRepo, ["push", "origin", "main"]);
      const rebaseRes = await runLane(["rebase", "rem-keep"], {
        cwd: localRepo,
        rootDir: tmp,
        driver,
      });
      expect(rebaseRes.code).toBe(0);

      await commitFile(remoteWt, "kept-2.txt", "second-wave\n", "remote follow-up work");
      const secondMerge = await runLane(["merge", "rem-keep"], {
        cwd: localRepo,
        rootDir: tmp,
        driver,
      });
      expect(secondMerge.code).toBe(0);
      expect(secondMerge.stdout).toContain("Remote workspace, agent and branch kept");
      expect(await readFile(join(localRepo, "kept-2.txt"), "utf8")).toBe("second-wave\n");
      expect(existsSync(remoteWt)).toBe(true);
    });
  },
  30_000,
);

test(
  "interactive git commit inherits TTY for --squash and staged changes",
  async () => {
    const hasScript =
      process.platform === "linux" &&
      spawnSync("script", ["--version"], { encoding: "utf8" }).status === 0;
    if (!hasScript) return;

    await withTempDir(async (tmp) => {
      const ttyEditor = join(tmp, "tty-editor.sh");
      await writeFile(
        ttyEditor,
        [
          "#!/bin/sh",
          'if [ ! -t 0 ] || [ ! -t 1 ]; then',
          '  echo "NO_TTY" >&2',
          "  exit 1",
          "fi",
          'printf "tty commit message\\n" > "$1"',
          "",
        ].join("\n"),
        "utf8",
      );
      await chmod(ttyEditor, 0o755);

      const configHome = join(tmp, ".xdg-config");
      const stateHome = join(tmp, ".xdg-state");
      await mkdir(configHome, { recursive: true });
      await mkdir(stateHome, { recursive: true });

      const repo = await initRepo(join(tmp, "repo"));

      const wtSquash = await addWorktree(repo, join(tmp, "wt-pty-sq"), "feat-pty-sq");
      await commitFile(wtSquash, "sq1.txt", "1\n", "sq1");
      await commitFile(wtSquash, "sq2.txt", "2\n", "sq2");

      const shellQuote = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;
      const squashCmd = `${shellQuote(process.execPath)} ${shellQuote(LANE_BIN)} merge --squash feat-pty-sq`;
      const squashRun = spawnSync("script", ["-qefc", squashCmd, "/dev/null"], {
        cwd: repo,
        env: {
          ...GIT_ENV,
          XDG_CONFIG_HOME: configHome,
          XDG_STATE_HOME: stateHome,
          GIT_EDITOR: ttyEditor,
        },
        encoding: "utf8",
      });
      expect(squashRun.status).toBe(0);
      expect(git(repo, ["log", "-1", "--pretty=%s"])).toBe("tty commit message");
      expect(await readFile(join(repo, "sq2.txt"), "utf8")).toBe("2\n");

      const wtStaged = await addWorktree(repo, join(tmp, "wt-pty-st"), "feat-pty-st");
      await writeRelFile(wtStaged, "staged-pty.txt", "staged\n");
      git(wtStaged, ["add", "staged-pty.txt"]);

      const stagedCmd = `${shellQuote(process.execPath)} ${shellQuote(LANE_BIN)} merge feat-pty-st`;
      const stagedRun = spawnSync("script", ["-qefc", stagedCmd, "/dev/null"], {
        cwd: repo,
        env: {
          ...GIT_ENV,
          XDG_CONFIG_HOME: configHome,
          XDG_STATE_HOME: stateHome,
          GIT_EDITOR: ttyEditor,
        },
        encoding: "utf8",
      });
      expect(stagedRun.status).toBe(0);
      expect(await readFile(join(repo, "staged-pty.txt"), "utf8")).toBe("staged\n");
    });
  },
  30_000,
);

test(
  "resuming a conflicted remote merge refuses unstaged/untracked changes in the local copy",
  async () => {
    await withTempDir(async (tmp) => {
      const { localRepo, remoteWt, driver } = await setupRemoteFixture(
        tmp,
        "rem-dirty-resume",
        "rem-dirty-resume",
      );
      await commitFile(localRepo, "shared.txt", "local-v\n", "local edit");
      await commitFile(remoteWt, "shared.txt", "remote-v\n", "remote edit");

      const first = await runLane(["merge", "rem-dirty-resume"], {
        cwd: localRepo,
        rootDir: tmp,
        driver,
      });
      expect(first.code).toBe(1);

      const { ctx } = await createCtx({ cwd: localRepo, rootDir: tmp, driver });
      const hostLane = await readLane(ctx.local, remoteWt);
      const copyPath = hostLane?.homecoming?.local;
      expect(typeof copyPath).toBe("string");

      await writeRelFile(copyPath, "shared.txt", "resolved-v\n");
      git(copyPath, ["add", "shared.txt"]);
      git(copyPath, ["commit", "-m", "resolve"]);
      git(copyPath, ["merge", "-s", "ours", "-m", "sync main", "main"]);
      await writeRelFile(copyPath, "notes.txt", "do not discard\n");

      const retry = await runLane(["merge", "rem-dirty-resume"], {
        cwd: localRepo,
        rootDir: tmp,
        driver,
      });
      expect(retry.code).toBe(1);
      expect(retry.stderr).toContain("unstaged or untracked");
      expect(await readFile(join(copyPath, "notes.txt"), "utf8")).toBe("do not discard\n");
      expect(existsSync(remoteWt)).toBe(true);
    });
  },
  30_000,
);

test(
  "remote merge retry preserves remote workspace when remote host changed after export",
  async () => {
    await withTempDir(async (tmp) => {
      const { localRepo, remoteWt, driver } = await setupRemoteFixture(
        tmp,
        "rem-changed",
        "rem-changed",
      );
      await commitFile(localRepo, "shared.txt", "local-change\n", "local edit");
      await commitFile(remoteWt, "shared.txt", "remote-change\n", "remote edit");

      const first = await runLane(["merge", "rem-changed"], {
        cwd: localRepo,
        rootDir: tmp,
        driver,
      });
      expect(first.code).toBe(1);

      const { ctx } = await createCtx({ cwd: localRepo, rootDir: tmp, driver });
      const hostLaneBefore = await readLane(ctx.local, remoteWt);
      const copyPath = hostLaneBefore?.homecoming?.local;
      expect(typeof copyPath).toBe("string");

      await commitFile(remoteWt, "new-remote.txt", "keep-me\n", "commit during conflict resolution");

      await writeRelFile(copyPath, "shared.txt", "resolved\n");
      git(copyPath, ["add", "shared.txt"]);
      git(copyPath, ["commit", "-m", "resolve"]);
      git(copyPath, ["merge", "-s", "ours", "-m", "sync main", "main"]);

      const retry = await runLane(["merge", "rem-changed"], {
        cwd: localRepo,
        rootDir: tmp,
        driver,
      });
      expect(retry.code).toBe(0);
      expect(retry.stderr).toContain("changed after export");
      expect(await readFile(join(localRepo, "shared.txt"), "utf8")).toBe("resolved\n");
      expect(existsSync(copyPath)).toBe(false);
      expect(existsSync(remoteWt)).toBe(true);
      expect(await readFile(join(remoteWt, "new-remote.txt"), "utf8")).toBe("keep-me\n");

      const hostLaneAfter = await readLane(ctx.local, remoteWt);
      expect(hostLaneAfter?.homecoming).toBeNull();
    });
  },
  30_000,
);

test(
  "lane merge with no argument inside a conflicted remote local copy resumes and cleans up",
  async () => {
    await withTempDir(async (tmp) => {
      const { localRepo, remoteWt, driver } = await setupRemoteFixture(
        tmp,
        "rem-noarg",
        "rem-noarg",
      );
      await commitFile(localRepo, "shared.txt", "local-a\n", "local edit");
      await commitFile(remoteWt, "shared.txt", "remote-a\n", "remote edit");

      const first = await runLane(["merge", "rem-noarg"], {
        cwd: localRepo,
        rootDir: tmp,
        driver,
      });
      expect(first.code).toBe(1);

      const { ctx } = await createCtx({ cwd: localRepo, rootDir: tmp, driver });
      const hostLane = await readLane(ctx.local, remoteWt);
      const copyPath = hostLane?.homecoming?.local;
      expect(typeof copyPath).toBe("string");

      await writeRelFile(copyPath, "shared.txt", "resolved-noarg\n");
      git(copyPath, ["add", "shared.txt"]);
      git(copyPath, ["commit", "-m", "resolve"]);
      git(copyPath, ["merge", "-s", "ours", "-m", "sync main", "main"]);

      const second = await runLane(["merge"], { cwd: copyPath, rootDir: tmp, driver });
      expect(second.code).toBe(0);
      expect(await readFile(join(localRepo, "shared.txt"), "utf8")).toBe("resolved-noarg\n");
      expect(existsSync(copyPath)).toBe(false);
      expect(existsSync(remoteWt)).toBe(true);
    });
  },
  30_000,
);

test(
  "lane merge on a hydrating remote lane with existing local copy discards, re-hydrates, and merges",
  async () => {
    await withTempDir(async (tmp) => {
      const { localRepo, remoteWt, driver, lane } = await setupRemoteFixture(
        tmp,
        "rem-hyd",
        "rem-hyd",
      );
      await commitFile(remoteWt, "hyd.txt", "hydrated\n", "remote commit");

      const staleCopy = await addWorktree(
        localRepo,
        join(tmp, "local", "origin__worktrees", "rem-hyd"),
        "rem-hyd",
      );
      const headSha = git(remoteWt, ["rev-parse", "HEAD"]);
      const { ctx } = await createCtx({ cwd: localRepo, rootDir: tmp, driver });
      await writeLane(ctx.local, {
        ...lane,
        homecoming: {
          stage: "hydrating",
          head: headSha,
          local: staleCopy,
          createdBranch: true,
          createdOnOrigin: false,
        },
      });

      const res = await runLane(["merge", "rem-hyd"], { cwd: localRepo, rootDir: tmp, driver });
      expect(res.code).toBe(0);
      expect(await readFile(join(localRepo, "hyd.txt"), "utf8")).toBe("hydrated\n");
      expect(existsSync(staleCopy)).toBe(false);
      expect(existsSync(remoteWt)).toBe(true);
    });
  },
  30_000,
);

test(
  "lane merge on a pulled remote lane whose local copy is absent reports pulled refusal message",
  async () => {
    await withTempDir(async (tmp) => {
      const { localRepo, remoteWt, driver, lane } = await setupRemoteFixture(
        tmp,
        "rem-pulled",
        "rem-pulled",
      );
      const missingCopy = join(tmp, "local", "origin__worktrees", "rem-pulled");
      const headSha = git(remoteWt, ["rev-parse", "HEAD"]);
      const { ctx } = await createCtx({ cwd: localRepo, rootDir: tmp, driver });
      await writeLane(ctx.local, {
        ...lane,
        homecoming: {
          stage: "pulled",
          head: headSha,
          local: missingCopy,
          createdBranch: true,
          createdOnOrigin: false,
        },
      });

      const res = await runLane(["merge", "rem-pulled"], { cwd: localRepo, rootDir: tmp, driver });
      expect(res.code).toBe(1);
      expect(res.stderr).toContain(`was pulled to ${missingCopy}; merge that worktree instead`);
    });
  },
  30_000,
);

test(
  "remote merge preserves a pre-existing local branch with the same name",
  async () => {
    await withTempDir(async (tmp) => {
      const { localRepo, remoteRepo, remoteWt, driver } = await setupRemoteFixture(
        tmp,
        "rem-prebranch",
        "rem-prebranch",
      );
      git(localRepo, ["branch", "rem-prebranch"]);
      await commitFile(remoteWt, "prebranch.txt", "ok\n", "remote work");

      const res = await runLane(["merge", "rem-prebranch"], {
        cwd: localRepo,
        rootDir: tmp,
        driver,
      });
      expect(res.code).toBe(0);
      expect(await readFile(join(localRepo, "prebranch.txt"), "utf8")).toBe("ok\n");
      expect(existsSync(remoteWt)).toBe(true);
      expect(branchesOf(remoteRepo)).toContain("rem-prebranch");
      expect(branchesOf(localRepo)).toContain("rem-prebranch");
    });
  },
  30_000,
);

test(
  "resuming a conflicted remote merge with --keep refuses dirty local copy without suggesting --keep",
  async () => {
    await withTempDir(async (tmp) => {
      const { localRepo, remoteWt, driver } = await setupRemoteFixture(
        tmp,
        "rem-keep-dirty",
        "rem-keep-dirty",
      );
      await commitFile(localRepo, "shared.txt", "local-v\n", "local edit");
      await commitFile(remoteWt, "shared.txt", "remote-v\n", "remote edit");

      const first = await runLane(["merge", "rem-keep-dirty"], {
        cwd: localRepo,
        rootDir: tmp,
        driver,
      });
      expect(first.code).toBe(1);

      const { ctx } = await createCtx({ cwd: localRepo, rootDir: tmp, driver });
      const hostLane = await readLane(ctx.local, remoteWt);
      const copyPath = hostLane?.homecoming?.local;
      expect(typeof copyPath).toBe("string");

      await writeRelFile(copyPath, "shared.txt", "resolved-v\n");
      git(copyPath, ["add", "shared.txt"]);
      git(copyPath, ["commit", "-m", "resolve"]);
      git(copyPath, ["merge", "-s", "ours", "-m", "sync main", "main"]);
      await writeRelFile(copyPath, "scratch.txt", "keep-untracked\n");

      const retry = await runLane(["merge", "--keep", "rem-keep-dirty"], {
        cwd: localRepo,
        rootDir: tmp,
        driver,
      });
      expect(retry.code).toBe(1);
      expect(retry.stderr).toContain("unstaged or untracked");
      expect(retry.stderr).not.toContain("--keep");
      expect(await readFile(join(copyPath, "scratch.txt"), "utf8")).toBe("keep-untracked\n");
      expect(existsSync(remoteWt)).toBe(true);
    });
  },
  30_000,
);

test(
  "conflicted remote lane with branch !== handle prints handle + flags in guidance and resumes by branch name",
  async () => {
    await withTempDir(async (tmp) => {
      const { localRepo, remoteWt, driver } = await setupRemoteFixture(
        tmp,
        "feat-slash",
        "feat/slash",
      );
      await commitFile(localRepo, "shared.txt", "local-slash\n", "local edit");
      await commitFile(remoteWt, "shared.txt", "remote-slash\n", "remote edit");

      const first = await runLane(["merge", "--into", "main", "--keep", "feat-slash"], {
        cwd: localRepo,
        rootDir: tmp,
        driver,
      });
      expect(first.code).toBe(1);
      expect(first.stderr).toContain(
        "After resolving conflicts, retry: lane merge feat-slash --into main --keep",
      );
      expect(first.stderr).not.toContain("retry: lane merge feat/slash");

      const { ctx } = await createCtx({ cwd: localRepo, rootDir: tmp, driver });
      const hostLane = await readLane(ctx.local, remoteWt);
      const copyPath = hostLane?.homecoming?.local;
      expect(typeof copyPath).toBe("string");

      await writeRelFile(copyPath, "shared.txt", "resolved-slash\n");
      git(copyPath, ["add", "shared.txt"]);
      git(copyPath, ["commit", "-m", "resolve"]);
      git(copyPath, ["merge", "-s", "ours", "-m", "sync main", "main"]);

      const retry = await runLane(["merge", "feat/slash"], {
        cwd: localRepo,
        rootDir: tmp,
        driver,
      });
      expect(retry.code).toBe(0);
      expect(await readFile(join(localRepo, "shared.txt"), "utf8")).toBe("resolved-slash\n");
      expect(existsSync(copyPath)).toBe(false);
      expect(existsSync(remoteWt)).toBe(true);
    });
  },
  30_000,
);

test(
  "conflicted remote lane with deleted local copy re-hydrates with files.copy untracked file and succeeds",
  async () => {
    await withTempDir(async (tmp) => {
      const { localRepo, remoteWt, driver, lane } = await setupRemoteFixture(
        tmp,
        "rem-del-copy",
        "rem-del-copy",
      );
      const markerFile = join(tmp, "copied-marker.txt");
      await commitFile(
        localRepo,
        ".lane.yaml",
        [
          "files:",
          "  copy:",
          "    - copied.txt",
          "pre_merge:",
          `  - 'test -f copied.txt && printf "present" > ${JSON.stringify(markerFile)}'`,
          "",
        ].join("\n"),
        "add lane config",
      );
      await writeRelFile(localRepo, "copied.txt", "untracked-local-file\n");
      await commitFile(remoteWt, "remote-only.txt", "ok\n", "remote work");

      const missingCopy = join(tmp, "local", "origin__worktrees", "rem-del-copy");
      const headSha = git(remoteWt, ["rev-parse", "HEAD"]);
      const { ctx } = await createCtx({ cwd: localRepo, rootDir: tmp, driver });
      await writeLane(ctx.local, {
        ...lane,
        homecoming: {
          stage: "conflicted",
          head: headSha,
          local: missingCopy,
          createdBranch: true,
          createdOnOrigin: false,
        },
      });

      const res = await runLane(["merge", "rem-del-copy"], {
        cwd: localRepo,
        rootDir: tmp,
        driver,
      });
      expect(res.code).toBe(0);
      expect(await readFile(join(localRepo, "remote-only.txt"), "utf8")).toBe("ok\n");
      expect(await readFile(markerFile, "utf8")).toBe("present");
      expect(existsSync(remoteWt)).toBe(true);
    });
  },
  30_000,
);

test(
  "pulled remote lane with absent local copy matches qualified project:handle and reports ambiguity for duplicates",
  async () => {
    await withTempDir(async (tmp) => {
      const { originBare, localRepo, remoteWt, driver, lane } = await setupRemoteFixture(
        tmp,
        "feat-pulled",
        "feat-pulled",
      );
      const missingCopy1 = join(tmp, "local", "origin__worktrees", "feat-pulled");
      const headSha1 = git(remoteWt, ["rev-parse", "HEAD"]);
      const { ctx } = await createCtx({ cwd: localRepo, rootDir: tmp, driver });
      await writeLane(ctx.local, {
        ...lane,
        homecoming: {
          stage: "pulled",
          head: headSha1,
          local: missingCopy1,
          createdBranch: true,
          createdOnOrigin: false,
        },
      });

      const qualified = await runLane(["merge", "origin:feat-pulled"], {
        cwd: localRepo,
        rootDir: tmp,
        driver,
      });
      expect(qualified.code).toBe(1);
      expect(qualified.stderr).toContain(
        `was pulled to ${missingCopy1}; merge that worktree instead`,
      );

      const remoteProjects = join(tmp, "remote-projects");
      const otherRemoteRepo = join(remoteProjects, "other");
      git(tmp, ["clone", originBare, otherRemoteRepo]);
      const realOtherRepo = await realpath(otherRemoteRepo);
      const otherRemoteWt = await addWorktree(
        realOtherRepo,
        join(remoteProjects, "other__worktrees", "feat-pulled"),
        "feat-pulled",
      );
      const missingCopy2 = join(tmp, "local", "other__worktrees", "feat-pulled");
      const headSha2 = git(otherRemoteWt, ["rev-parse", "HEAD"]);
      const otherLane = makeLane({
        handle: "feat-pulled",
        project: "other",
        host: "box",
        mux: "rex",
        worktree: otherRemoteWt,
        branch: "feat-pulled",
        base: "main",
        headless: true,
        homecoming: {
          stage: "pulled",
          head: headSha2,
          local: missingCopy2,
          createdBranch: true,
          createdOnOrigin: false,
        },
      });
      await writeLane(ctx.local, otherLane);
      await writePointer(ctx, otherLane);

      const scoped = await runLane(["merge", "feat-pulled"], {
        cwd: localRepo,
        rootDir: tmp,
        driver,
      });
      expect(scoped.code).toBe(1);
      expect(scoped.stderr).toContain(
        `was pulled to ${missingCopy1}; merge that worktree instead`,
      );

      const plainDir = join(tmp, "outside-repo");
      await mkdir(plainDir, { recursive: true });
      const ambiguous = await runLane(["merge", "feat-pulled"], {
        cwd: plainDir,
        rootDir: tmp,
        driver,
      });
      expect(ambiguous.code).toBe(4);
      expect(ambiguous.stderr).toContain("Ambiguous target 'feat-pulled'");
    });
  },
  30_000,
);

test("non-conflict git merge failure preserves git error and target untracked file", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "repo"));
    const wt = await addWorktree(repo, join(tmp, "wt-conflict-name"), "feat-conflict-name");
    await commitFile(wt, "conflict-file.txt", "branch-content\n", "add conflict-named file");

    await writeRelFile(repo, "conflict-file.txt", "local-untracked-content\n");

    const res = await runLane(["merge", "feat-conflict-name"], { cwd: repo, rootDir: tmp });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("untracked working tree files would be overwritten");
    expect(res.stderr).not.toContain("Merge failed due to conflicts");
    expect(await readFile(join(repo, "conflict-file.txt"), "utf8")).toBe(
      "local-untracked-content\n",
    );
    expect(existsSync(wt)).toBe(true);
  });
});

test("rerere.enabled=true and non-English locale classify merge and squash conflicts from git state", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "repo"));
    git(repo, ["config", "rerere.enabled", "true"]);
    const wt = await addWorktree(repo, join(tmp, "wt-rerere"), "feat-rerere");
    await commitFile(wt, "shared.txt", "branch-line\n", "branch edit");
    await commitFile(repo, "shared.txt", "main-line\n", "main edit");

    const sqRes = await runLane(["merge", "--squash", "feat-rerere"], {
      cwd: repo,
      rootDir: tmp,
      env: { LC_ALL: "fr_FR.UTF-8", LANG: "fr_FR.UTF-8", LANGUAGE: "fr" },
    });
    expect(sqRes.code).toBe(1);
    expect(sqRes.stderr).toContain("Merge failed due to conflicts. Target worktree kept clean.");
    expect(git(repo, ["ls-files", "-u"])).toBe("");
    expect(git(repo, ["status", "--porcelain"])).toBe("");
    expect(existsSync(wt)).toBe(true);

    const mergeRes = await runLane(["merge", "feat-rerere"], {
      cwd: repo,
      rootDir: tmp,
      env: { LC_ALL: "es_ES.UTF-8", LANG: "es_ES.UTF-8", LANGUAGE: "es" },
    });
    expect(mergeRes.code).toBe(1);
    expect(mergeRes.stderr).toContain("Merge failed due to conflicts. Target worktree kept clean.");
    expect(git(repo, ["ls-files", "-u"])).toBe("");
    expect(git(repo, ["status", "--porcelain"])).toBe("");
    expect(existsSync(wt)).toBe(true);
  });
});

test(
  "remote merge conflict with rerere.enabled=true enters conflicted stage and keeps local copy",
  async () => {
    await withTempDir(async (tmp) => {
      const { localRepo, remoteWt, driver } = await setupRemoteFixture(
        tmp,
        "rem-rerere",
        "rem-rerere",
      );
      git(localRepo, ["config", "rerere.enabled", "true"]);
      await commitFile(remoteWt, "shared.txt", "remote-line\n", "remote edit");
      await commitFile(localRepo, "shared.txt", "local-line\n", "local edit");

      const first = await runLane(["merge", "rem-rerere"], {
        cwd: localRepo,
        rootDir: tmp,
        driver,
        env: { LC_ALL: "de_DE.UTF-8", LANG: "de_DE.UTF-8", LANGUAGE: "de" },
      });
      expect(first.code).toBe(1);
      expect(first.stderr).toContain("is untouched; after resolving the conflict");
      expect(first.stderr).toContain("Merge failed due to conflicts");

      const { ctx } = await createCtx({ cwd: localRepo, rootDir: tmp, driver });
      const afterConflict = await readLane(ctx.local, remoteWt);
      expect(afterConflict?.homecoming?.stage).toBe("conflicted");
      expect(afterConflict?.homecoming?.local).toBeTruthy();
      expect(existsSync(/** @type {string} */ (afterConflict?.homecoming?.local))).toBe(true);
      expect(git(localRepo, ["ls-files", "-u"])).toBe("");
    });
  },
  30_000,
);

test(
  "unreachable remote pointer in another project does not block local merge with same handle",
  async () => {
    await withTempDir(async (tmp) => {
      const repoA = await initRepo(join(tmp, "project-a"));
      const wtA = await addWorktree(repoA, worktreePath(repoA, "fix-tests"), "fix-tests");
      await commitFile(wtA, "a.txt", "from project a\n", "work in project a");

      const { ctx } = await createCtx({ cwd: repoA, rootDir: tmp });
      await writePointer(
        ctx,
        makeLane({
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
        makeLane({
          handle: "fix-tests",
          project: "project-b",
          host: "offline-box",
          mux: "rex",
          worktree: "/remote/projects/project-b__worktrees/fix-tests",
          branch: "fix-tests",
        }),
      );

      const res = await runLane(["merge"], {
        cwd: wtA,
        rootDir: tmp,
        ioFor: async (host) => {
          throw new Error(`host '${host}' is unreachable`);
        },
      });
      expect(res.code).toBe(0);
      expect(await readFile(join(repoA, "a.txt"), "utf8")).toBe("from project a\n");
      expect(existsSync(wtA)).toBe(false);
    });
  },
  30_000,
);

test(
  "untracked local copy owned by remote lane on unreachable host refuses local merge",
  async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const copyPath = worktreePath(repo, "rem-down");
      const wt = await addWorktree(repo, copyPath, "rem-down");
      await commitFile(wt, "down.txt", "local-copy-commit\n", "work");

      const { ctx } = await createCtx({ cwd: repo, rootDir: tmp });
      await writePointer(
        ctx,
        makeLane({
          handle: "rem-down",
          project: "repo",
          host: "downbox",
          mux: "rex",
          worktree: "/remote/projects/repo__worktrees/rem-down",
          branch: "rem-down",
        }),
      );

      const res = await runLane(["merge"], {
        cwd: wt,
        rootDir: tmp,
        ioFor: async (host) => {
          throw new Error(`host '${host}' is unreachable`);
        },
      });
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("unreachable host 'downbox'");
      expect(res.stderr).toContain("owns this local copy");
      expect(existsSync(join(repo, "down.txt"))).toBe(false);
      expect(existsSync(wt)).toBe(true);
    });
  },
  30_000,
);

test(
  "merge --squash with rerere.enabled=true and rerere.autoupdate=true resets clean and enters conflicted stage for remote",
  async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"), { "shared.txt": "base\n" });
      git(repo, ["config", "rerere.enabled", "true"]);
      git(repo, ["config", "rerere.autoupdate", "true"]);
      const wt = await addWorktree(repo, join(tmp, "wt-autoupdate"), "feat-autoupdate");
      await commitFile(wt, "shared.txt", "branch-side\n", "branch edit");
      await commitFile(repo, "shared.txt", "main-side\n", "main edit");

      // Record a rerere resolution for this exact conflict
      spawnSync("git", ["merge", "feat-autoupdate"], { cwd: repo, env: GIT_ENV });
      await writeRelFile(repo, "shared.txt", "resolved\n");
      git(repo, ["add", "shared.txt"]);
      git(repo, ["commit", "-m", "record rerere"]);
      git(repo, ["reset", "--hard", "HEAD~1"]);

      const sqRes = await runLane(["merge", "--squash", "feat-autoupdate"], {
        cwd: repo,
        rootDir: tmp,
      });
      expect(sqRes.code).toBe(1);
      expect(sqRes.stderr).toContain("Merge failed due to conflicts. Target worktree kept clean.");
      expect(git(repo, ["status", "--porcelain"])).toBe("");
      expect(existsSync(join(repo, ".git", "SQUASH_MSG"))).toBe(false);
      expect(existsSync(wt)).toBe(true);
    });
  },
  30_000,
);

test("tag sharing a branch name does not shadow the branch during merge, and normal non-ff merge preserves subject", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "repo"));
    const wt = await addWorktree(repo, join(tmp, "wt-topic"), "topic");
    git(repo, ["tag", "topic", "HEAD"]);
    await commitFile(wt, "topic.txt", "real-topic-work\n", "topic commit");

    const res = await runLane(["merge", "topic"], { cwd: repo, rootDir: tmp });
    expect(res.code).toBe(0);
    expect(await readFile(join(repo, "topic.txt"), "utf8")).toBe("real-topic-work\n");
    expect(existsSync(wt)).toBe(false);

    const wtNormal = await addWorktree(repo, join(tmp, "wt-normal"), "normal-topic");
    await commitFile(wtNormal, "normal.txt", "normal work\n", "normal commit");
    await commitFile(repo, "main-only.txt", "main work\n", "main commit");

    const normalRes = await runLane(["merge", "normal-topic"], { cwd: repo, rootDir: tmp });
    expect(normalRes.code).toBe(0);
    expect(git(repo, ["log", "-1", "--format=%s"])).toBe("Merge branch 'normal-topic'");
  });
});

test(
  "cross-project qualified remote merge from another repo refuses clearly",
  async () => {
    await withTempDir(async (tmp) => {
      const { remoteWt, driver, lane } = await setupRemoteFixture(
        tmp,
        "rem-other-proj",
        "rem-other-proj",
      );
      await commitFile(remoteWt, "rem.txt", "remote work\n", "remote work");
      const otherLocalRepo = await initRepo(join(tmp, "other-local"));

      const res = await runLane(["merge", `${lane.project}:rem-other-proj`], {
        cwd: otherLocalRepo,
        rootDir: tmp,
        driver,
      });
      expect(res.code).toBe(1);
      expect(res.stderr).toContain(`for project '${lane.project}'`);
      expect(res.stderr).toContain(`run from a checkout of '${lane.project}'`);
      expect(existsSync(remoteWt)).toBe(true);
    });
  },
  30_000,
);
