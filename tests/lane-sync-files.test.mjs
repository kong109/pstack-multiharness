import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { main } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";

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

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "lane-sync-files-"));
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

async function addWorktree(repoDir, wtDir, branch) {
  git(repoDir, ["worktree", "add", "-b", branch, wtDir]);
  return realpath(wtDir);
}

async function runLane(argv, { cwd, rootDir }) {
  const configDir = join(rootDir, ".xdg-config", "lane");
  const stateDir = join(rootDir, ".xdg-state", "lane");
  await mkdir(configDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });

  let stdout = "";
  let stderr = "";
  const driver = createTestDriver();
  const ctx = defaultContext({
    cwd,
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
  });

  const code = await main(argv, ctx);
  return { code, stdout, stderr, driver };
}

test("sync-files in a linked worktree copies files, creates relative symlinks, and links CLAUDE.local.md", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"), {
      ".gitignore": ".env.local\nshared.txt\nCLAUDE.local.md\n",
      ".lane.yaml": "files:\n  copy:\n    - .env.local\n  symlink:\n    - shared.txt\n",
    });
    const wt = await addWorktree(repo, join(tmp, "wt-alpha"), "feat-alpha");

    await writeRelFile(repo, ".env.local", "SECRET=1\n");
    await writeRelFile(repo, "shared.txt", "shared-data\n");
    await writeRelFile(repo, "CLAUDE.local.md", "# local notes\n");

    const res = await runLane(["sync-files"], { cwd: wt, rootDir: tmp });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toBe("✓ Synced files to 'wt-alpha'\n");

    const copiedPath = join(wt, ".env.local");
    expect((await lstat(copiedPath)).isFile()).toBe(true);
    expect(await readFile(copiedPath, "utf8")).toBe("SECRET=1\n");

    const linkPath = join(wt, "shared.txt");
    expect((await lstat(linkPath)).isSymbolicLink()).toBe(true);
    const linkTarget = await readlink(linkPath);
    expect(isAbsolute(linkTarget)).toBe(false);
    expect(await realpath(resolve(dirname(linkPath), linkTarget))).toBe(await realpath(join(repo, "shared.txt")));

    const claudePath = join(wt, "CLAUDE.local.md");
    expect((await lstat(claudePath)).isSymbolicLink()).toBe(true);
    const claudeTarget = await readlink(claudePath);
    expect(isAbsolute(claudeTarget)).toBe(false);
    expect(await realpath(resolve(dirname(claudePath), claudeTarget))).toBe(
      await realpath(join(repo, "CLAUDE.local.md")),
    );
  });
});

test("sync-files from inside a subdirectory of a linked worktree syncs to the worktree root", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"), {
      ".gitignore": ".env.local\n",
      ".lane.yaml": "files:\n  copy:\n    - .env.local\n",
      "src/app.txt": "app\n",
    });
    const wt = await addWorktree(repo, join(tmp, "wt-sub"), "feat-sub");
    await writeRelFile(repo, ".env.local", "FROM_ROOT=yes\n");

    const res = await runLane(["sync-files"], { cwd: join(wt, "src"), rootDir: tmp });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("✓ Synced files to 'wt-sub'\n");
    expect(await readFile(join(wt, ".env.local"), "utf8")).toBe("FROM_ROOT=yes\n");
  });
});

test("main worktree config wins over an outdated .lane.yaml in the linked worktree", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"), {
      ".gitignore": "old.txt\nnew.txt\n",
      ".lane.yaml": "files:\n  copy:\n    - old.txt\n",
    });
    const wt = await addWorktree(repo, join(tmp, "wt-outdated"), "feat-outdated");

    await writeRelFile(repo, ".lane.yaml", "files:\n  copy:\n    - new.txt\n");
    await writeRelFile(repo, "old.txt", "old\n");
    await writeRelFile(repo, "new.txt", "new\n");

    const res = await runLane(["sync-files"], { cwd: wt, rootDir: tmp });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("✓ Synced files to 'wt-outdated'\n");
    expect(await readFile(join(wt, "new.txt"), "utf8")).toBe("new\n");
    await expect(lstat(join(wt, "old.txt"))).rejects.toThrow();
  });
});

test("monorepo subdirectory config syncs relative to backend/ and links root CLAUDE.local.md", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"), {
      ".gitignore": "CLAUDE.local.md\nbackend/.env\nbackend/shared.conf\n",
      "backend/.lane.yaml": "files:\n  copy:\n    - .env\n  symlink:\n    - shared.conf\n",
      "backend/index.txt": "ok\n",
    });
    const wt = await addWorktree(repo, join(tmp, "wt-mono"), "feat-mono");

    await writeRelFile(repo, "backend/.env", "PORT=3000\n");
    await writeRelFile(repo, "backend/shared.conf", "mode=dev\n");
    await writeRelFile(repo, "CLAUDE.local.md", "# root claude\n");

    const res = await runLane(["sync-files"], { cwd: join(wt, "backend"), rootDir: tmp });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("✓ Synced files to 'backend'\n");

    expect(await readFile(join(wt, "backend", ".env"), "utf8")).toBe("PORT=3000\n");
    expect((await lstat(join(wt, "backend", "shared.conf"))).isSymbolicLink()).toBe(true);
    expect(await realpath(join(wt, "backend", "shared.conf"))).toBe(
      await realpath(join(repo, "backend", "shared.conf")),
    );

    const claudeLink = join(wt, "backend", "CLAUDE.local.md");
    expect((await lstat(claudeLink)).isSymbolicLink()).toBe(true);
    expect(await realpath(claudeLink)).toBe(await realpath(join(repo, "CLAUDE.local.md")));
  });
});

test("--all from main worktree syncs every linked worktree and skips main", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"), {
      ".gitignore": "secret.txt\n",
      ".lane.yaml": "files:\n  copy:\n    - secret.txt\n",
    });
    const wt1 = await addWorktree(repo, join(tmp, "wt-one"), "feat-one");
    const wt2 = await addWorktree(repo, join(tmp, "wt-two"), "feat-two");
    await writeRelFile(repo, "secret.txt", "top-secret\n");

    const res = await runLane(["sync-files", "--all"], { cwd: repo, rootDir: tmp });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");

    const lines = res.stdout.trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines).toContain("✓ Synced files to 'wt-one'");
    expect(lines).toContain("✓ Synced files to 'wt-two'");
    expect(res.stdout).not.toContain("main-repo");

    expect(await readFile(join(wt1, "secret.txt"), "utf8")).toBe("top-secret\n");
    expect(await readFile(join(wt2, "secret.txt"), "utf8")).toBe("top-secret\n");
  });
});

test("--all with monorepo subdirectory config targets <wt>/<relDir> for every linked worktree", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"), {
      ".gitignore": "backend/.env\n",
      "backend/.lane.yaml": "files:\n  copy:\n    - .env\n",
      "backend/service.txt": "svc\n",
    });
    const wt1 = await addWorktree(repo, join(tmp, "wt-a"), "feat-a");
    const wt2 = await addWorktree(repo, join(tmp, "wt-b"), "feat-b");
    await writeRelFile(repo, "backend/.env", "API_KEY=xyz\n");

    const res = await runLane(["sync-files", "--all"], { cwd: join(repo, "backend"), rootDir: tmp });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("✓ Synced files to 'backend'\n✓ Synced files to 'backend'\n");
    expect(await readFile(join(wt1, "backend", ".env"), "utf8")).toBe("API_KEY=xyz\n");
    expect(await readFile(join(wt2, "backend", ".env"), "utf8")).toBe("API_KEY=xyz\n");
  });
});

test("refuses to run without --all in the main worktree (exit 1)", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));
    const res = await runLane(["sync-files"], { cwd: repo, rootDir: tmp });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("main worktree");
    expect(res.stdout).toBe("");
  });
});

test("refuses --all when no linked worktrees exist (exit 1)", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));
    const res = await runLane(["sync-files", "--all"], { cwd: repo, rootDir: tmp });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("No worktrees found");
    expect(res.stdout).toBe("");
  });
});

test("refuses when run outside a git repository (exit 1)", async () => {
  await withTempDir(async (tmp) => {
    const plainDir = join(tmp, "not-a-repo");
    await mkdir(plainDir, { recursive: true });
    const res = await runLane(["sync-files"], { cwd: plainDir, rootDir: tmp });
    expect(res.code).toBe(1);
    expect(res.stderr.length).toBeGreaterThan(0);
    expect(res.stdout).toBe("");
  });
});

test("returns usage error (exit 2) for unknown flag or unexpected positional", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"));

    const badFlag = await runLane(["sync-files", "--bogus"], { cwd: repo, rootDir: tmp });
    expect(badFlag.code).toBe(2);
    expect(badFlag.stderr).toContain("unknown flag");

    const badPos = await runLane(["sync-files", "extra-arg"], { cwd: repo, rootDir: tmp });
    expect(badPos.code).toBe(2);
    expect(badPos.stderr).toContain("unexpected argument");
  });
});

test("empty files config still succeeds and prints synced line", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"), {
      ".lane.yaml": "files:\n  copy: []\n  symlink: []\n",
    });
    const wt = await addWorktree(repo, join(tmp, "wt-empty"), "feat-empty");

    const res = await runLane(["sync-files"], { cwd: wt, rootDir: tmp });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toBe("✓ Synced files to 'wt-empty'\n");
  });
});

test("monorepo root CLAUDE.local.md wins when both root and subdir CLAUDE.local.md exist", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"), {
      ".gitignore": "CLAUDE.local.md\nbackend/CLAUDE.local.md\nbackend/.env\n",
      "backend/.lane.yaml": "files:\n  copy:\n    - .env\n",
      "backend/index.txt": "ok\n",
    });
    const wt = await addWorktree(repo, join(tmp, "wt-both-claude"), "feat-both-claude");

    await writeRelFile(repo, "backend/.env", "PORT=4000\n");
    await writeRelFile(repo, "CLAUDE.local.md", "ROOT\n");
    await writeRelFile(repo, "backend/CLAUDE.local.md", "BACKEND\n");

    const res = await runLane(["sync-files"], { cwd: join(wt, "backend"), rootDir: tmp });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("✓ Synced files to 'backend'\n");
    expect(res.driver.calls.open).toHaveLength(0);

    const claudeLink = join(wt, "backend", "CLAUDE.local.md");
    expect((await lstat(claudeLink)).isSymbolicLink()).toBe(true);
    expect(await realpath(claudeLink)).toBe(await realpath(join(repo, "CLAUDE.local.md")));
    expect(await readFile(claudeLink, "utf8")).toBe("ROOT\n");
  });
});

test("uses only global config when worktree subdir does not exist in main", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"), {
      ".gitignore": "root.env\nglobal.env\n",
      ".lane.yaml": "files:\n  copy:\n    - root.env\n",
    });
    const wt = await addWorktree(repo, join(tmp, "wt-newdir"), "feat-newdir");

    await writeRelFile(
      tmp,
      ".xdg-config/lane/config.yaml",
      "files:\n  copy:\n    - global.env\n",
    );
    await writeRelFile(wt, "new-pkg/.lane.yaml", "files:\n  copy:\n    - pkg.env\n");
    await writeRelFile(repo, "root.env", "ROOT=1\n");
    await writeRelFile(repo, "global.env", "GLOBAL=1\n");

    const res = await runLane(["sync-files"], { cwd: join(wt, "new-pkg"), rootDir: tmp });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("✓ Synced files to 'wt-newdir'\n");
    expect(await readFile(join(wt, "global.env"), "utf8")).toBe("GLOBAL=1\n");
    expect(existsSync(join(wt, "root.env"))).toBe(false);
  });
});

test("per-target sync error includes the failing target path", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "main-repo"), {
      ".gitignore": "conflict.txt\n",
      ".lane.yaml": "files:\n  copy:\n    - conflict.txt\n",
    });
    const wt = await addWorktree(repo, join(tmp, "wt-fail"), "feat-fail");

    await writeRelFile(repo, "conflict.txt", "file-bytes\n");
    await mkdir(join(wt, "conflict.txt"), { recursive: true });

    const res = await runLane(["sync-files", "--all"], { cwd: repo, rootDir: tmp });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(`Failed to sync files to ${wt}`);
  });
});
