import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { normalizeGitPath, worktreeAdd } from "../plugins/pstack/skills/lane/scripts/lib/git.mjs";
import {
  listPointers,
  projectOf,
  writeLane,
  writePointer,
} from "../plugins/pstack/skills/lane/scripts/lib/lanes.mjs";

/** @typedef {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Lane} Lane */
/** @typedef {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Context} Context */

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

/**
 * @param {string} cwd
 * @param {string[]} args
 */
function gitSync(cwd, args) {
  execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_TERMINAL_PROMPT: "0",
    },
    stdio: "pipe",
  });
}

/**
 * @param {string} root
 * @param {string} name
 * @param {string} [remoteUrl]
 */
async function createRepo(root, name, remoteUrl = `https://github.com/acme/${name}.git`) {
  const repoDir = join(root, name);
  await mkdir(repoDir, { recursive: true });
  gitSync(repoDir, ["init", "-b", "main"]);
  await writeFile(join(repoDir, "README.md"), "# test\n", "utf8");
  gitSync(repoDir, ["add", "README.md"]);
  gitSync(repoDir, ["commit", "-m", "initial"]);
  if (remoteUrl) {
    gitSync(repoDir, ["remote", "add", "origin", remoteUrl]);
  }
  return normalizeGitPath(await realpath(repoDir));
}

/**
 * @param {string} root
 * @param {string} cwd
 * @param {Partial<Context>} [overrides]
 */
function makeContext(root, cwd, overrides = {}) {
  let stdoutText = "";
  let stderrText = "";
  const ctx = defaultContext({
    cwd,
    home: join(root, "home"),
    dirs: {
      config: join(root, "config"),
      state: join(root, "state"),
    },
    stdout: {
      write(chunk) {
        stdoutText += chunk;
      },
    },
    stderr: {
      write(chunk) {
        stderrText += chunk;
      },
    },
    ...overrides,
  });
  return {
    ctx,
    readStdout: () => stdoutText,
    readStderr: () => stderrText,
  };
}

/**
 * @param {Partial<Lane> & { handle: string, project: string, worktree: string, branch: string }} fields
 * @returns {Lane}
 */
function makeLane(fields) {
  return {
    host: "local",
    mux: "rex",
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
    createdAt: "2026-06-01T12:00:00.000Z",
    ...fields,
  };
}

/**
 * @param {Context} ctx
 * @param {string} repoDir
 * @param {string} handle
 * @param {string} [branch]
 * @param {Partial<Lane>} [extra]
 */
async function addTrackedLane(ctx, repoDir, handle, branch = handle, extra = {}) {
  const wtDir = normalizeGitPath(join(`${repoDir}__worktrees`, handle));
  await worktreeAdd(ctx.local, repoDir, { path: wtDir, branch, base: "main", createBranch: true });
  const project = await projectOf(ctx.local, repoDir);
  const lane = makeLane({
    handle,
    project,
    worktree: wtDir,
    branch,
    ...extra,
  });
  await writeLane(ctx.local, lane);
  await writePointer(ctx, lane);
  return lane;
}

describe("lane path", () => {
  test("prints path by handle, branch, project:handle, and session ref (read-only)", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-path-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");
    const setup = makeContext(root, repoDir);

    const lane = await addTrackedLane(setup.ctx, repoDir, "my-handle", "feat/custom-branch", {
      headless: false,
      session: "rex-pane-1",
      extraWindows: ["rex-pane-2"],
    });

    const pointersBefore = await listPointers(setup.ctx);

    for (const query of [
      "my-handle",
      "feat/custom-branch",
      "acme/app:my-handle",
      "app:my-handle",
      "rex-pane-1",
      "rex-pane-2",
    ]) {
      const run = makeContext(root, repoDir);
      const code = await main(["path", query], run.ctx);
      expect(code).toBe(0);
      expect(run.readStdout()).toBe(`${lane.worktree}\n`);
      expect(run.readStderr()).toBe("");
    }

    const pointersAfter = await listPointers(setup.ctx);
    expect(pointersAfter).toEqual(pointersBefore);
  });

  test("resolves handle before branch name when another lane uses that branch", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-path-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");
    const setup = makeContext(root, repoDir);

    await addTrackedLane(setup.ctx, repoDir, "first-handle", "shared-name");
    const byHandle = await addTrackedLane(setup.ctx, repoDir, "shared-name", "other-branch");

    const run = makeContext(root, repoDir);
    const code = await main(["path", "shared-name"], run.ctx);
    expect(code).toBe(0);
    expect(run.readStdout()).toBe(`${byHandle.worktree}\n`);
  });

  test("resolves main worktree and untracked worktrees without lane.json", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-path-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");
    const setup = makeContext(root, repoDir);

    const untrackedPath = normalizeGitPath(join(`${repoDir}__worktrees`, "untracked-wt"));
    await worktreeAdd(setup.ctx.local, repoDir, {
      path: untrackedPath,
      branch: "feat/untracked",
      base: "main",
      createBranch: true,
    });

    const mainByBranch = makeContext(root, repoDir);
    expect(await main(["path", "main"], mainByBranch.ctx)).toBe(0);
    expect(mainByBranch.readStdout()).toBe(`${repoDir}\n`);

    const mainByName = makeContext(root, repoDir);
    expect(await main(["path", "app"], mainByName.ctx)).toBe(0);
    expect(mainByName.readStdout()).toBe(`${repoDir}\n`);

    const wtByName = makeContext(root, repoDir);
    expect(await main(["path", "untracked-wt"], wtByName.ctx)).toBe(0);
    expect(wtByName.readStdout()).toBe(`${untrackedPath}\n`);

    const wtByBranch = makeContext(root, repoDir);
    expect(await main(["path", "feat/untracked"], wtByBranch.ctx)).toBe(0);
    expect(wtByBranch.readStdout()).toBe(`${untrackedPath}\n`);
  });

  test("resolves local pointer from outside any git repository", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-path-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");
    const outsideDir = join(root, "outside");
    await mkdir(outsideDir, { recursive: true });

    const setup = makeContext(root, repoDir);
    const lane = await addTrackedLane(setup.ctx, repoDir, "alpha");

    const run = makeContext(root, outsideDir);
    const code = await main(["path", "alpha"], run.ctx);
    expect(code).toBe(0);
    expect(run.readStdout()).toBe(`${lane.worktree}\n`);
  });

  test("exits 1 (not 5) with Workrex message when worktree is not found", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-path-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");

    const run = makeContext(root, repoDir);
    const code = await main(["path", "does-not-exist"], run.ctx);
    expect(code).toBe(1);
    expect(run.readStdout()).toBe("");
    expect(run.readStderr()).toBe(
      "Error: Worktree 'does-not-exist' not found. Use 'lane list' to see available worktrees.\n",
    );
  });

  test("exits 1 (not 4) when target is ambiguous across projects", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-path-")));
    tempDirs.push(root);
    const repoA = await createRepo(root, "alpha-repo");
    const repoB = await createRepo(root, "beta-repo");
    const outsideDir = join(root, "outside");
    await mkdir(outsideDir, { recursive: true });

    await addTrackedLane(makeContext(root, repoA).ctx, repoA, "dup");
    await addTrackedLane(makeContext(root, repoB).ctx, repoB, "dup");

    const run = makeContext(root, outsideDir);
    const code = await main(["path", "dup"], run.ctx);
    expect(code).toBe(1);
    expect(run.readStdout()).toBe("");
    expect(run.readStderr()).toContain("Error: Ambiguous target 'dup'");
  });

  test("refuses remote workspace by handle and remote pane by session or extraWindows ref", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-path-")));
    tempDirs.push(root);
    const localRepo = await createRepo(root, "app");
    const remoteRepo = await createRepo(root, "remote-app", "https://github.com/acme/app.git");

    const driver = createTestDriver();
    const remoteWt = normalizeGitPath(join(`${remoteRepo}__worktrees`, "rem-feat"));
    const baseSetup = makeContext(root, localRepo);
    await worktreeAdd(baseSetup.ctx.local, remoteRepo, {
      path: remoteWt,
      branch: "rem-feat",
      base: "main",
      createBranch: true,
    });

    const remoteLane = makeLane({
      handle: "rem-feat",
      project: "acme/app",
      host: "box-1",
      worktree: remoteWt,
      branch: "rem-feat",
      headless: false,
      session: "remote-pane-1",
      extraWindows: ["remote-pane-2"],
    });
    await writeLane(baseSetup.ctx.local, remoteLane);
    await writePointer(baseSetup.ctx, remoteLane);

    const overrides = {
      driverFor: async () => driver,
      ioFor: async (host) => {
        if (host === "box-1") return baseSetup.ctx.local;
        return baseSetup.ctx.local;
      },
    };

    const byHandle = makeContext(root, localRepo, overrides);
    expect(await main(["path", "rem-feat"], byHandle.ctx)).toBe(1);
    expect(byHandle.readStdout()).toBe("");
    expect(byHandle.readStderr()).toBe(
      "Error: 'rem-feat' is a remote workspace on 'box-1'; `lane path` does not support remote workspaces yet\n",
    );

    const bySession = makeContext(root, localRepo, overrides);
    expect(await main(["path", "remote-pane-1"], bySession.ctx)).toBe(1);
    expect(bySession.readStdout()).toBe("");
    expect(bySession.readStderr()).toBe(
      "Error: 'remote-pane-1' is the pane of a remote agent; `lane path` takes a local worktree or session reference\n",
    );

    const byExtra = makeContext(root, localRepo, overrides);
    expect(await main(["path", "remote-pane-2"], byExtra.ctx)).toBe(1);
    expect(byExtra.readStdout()).toBe("");
    expect(byExtra.readStderr()).toBe(
      "Error: 'remote-pane-2' is the pane of a remote agent; `lane path` takes a local worktree or session reference\n",
    );
  });

  test("returns exit 2 for usage errors and exit 0 for --help", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-path-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");

    const missing = makeContext(root, repoDir);
    expect(await main(["path"], missing.ctx)).toBe(2);

    const extra = makeContext(root, repoDir);
    expect(await main(["path", "a", "b"], extra.ctx)).toBe(2);

    const unknown = makeContext(root, repoDir);
    expect(await main(["path", "--nope", "a"], unknown.ctx)).toBe(2);

    const help = makeContext(root, repoDir);
    expect(await main(["path", "--help"], help.ctx)).toBe(0);
    expect(help.readStdout()).toContain("Usage: lane path <name>");
  });

  test("rejects empty string '' without falling back to cwd", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-path-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");
    const setup = makeContext(root, repoDir);
    const lane = await addTrackedLane(setup.ctx, repoDir, "alpha");

    const run = makeContext(root, lane.worktree);
    expect(await main(["path", ""], run.ctx)).toBe(1);
    expect(run.readStdout()).toBe("");
    expect(run.readStderr()).toBe(
      "Error: Worktree '' not found. Use 'lane list' to see available worktrees.\n",
    );
  });

  test("refuses offline remote pointer by handle, branch, and project:handle instead of Cannot reach", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-path-")));
    tempDirs.push(root);
    const localRepo = await createRepo(root, "app");
    const setup = makeContext(root, localRepo);

    const offlineLane = makeLane({
      handle: "off-feat",
      project: "acme/app",
      host: "box-down",
      worktree: "/remote/app__worktrees/off-feat",
      branch: "feat/off-branch",
    });
    await writePointer(setup.ctx, offlineLane);

    const offlineOverrides = {
      ioFor: async (host) => {
        if (host === "box-down") {
          throw new Error("ssh: connect to host box-down: Connection refused");
        }
        return setup.ctx.local;
      },
    };

    for (const query of ["off-feat", "feat/off-branch", "acme/app:off-feat", "app:off-feat"]) {
      const run = makeContext(root, localRepo, offlineOverrides);
      expect(await main(["path", query], run.ctx)).toBe(1);
      expect(run.readStdout()).toBe("");
      expect(run.readStderr()).toBe(
        "Error: 'off-feat' is a remote workspace on 'box-down'; `lane path` does not support remote workspaces yet\n",
      );
    }
  });

  test("offline remote pointer lookup prefers current project branch match over other project handle match", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-path-")));
    tempDirs.push(root);
    const localRepo = await createRepo(root, "app");
    const setup = makeContext(root, localRepo);

    await writePointer(
      setup.ctx,
      makeLane({
        handle: "shared-tok",
        project: "acme/other",
        host: "box-other",
        worktree: "/remote/other__worktrees/shared-tok",
        branch: "shared-tok",
      }),
    );
    await writePointer(
      setup.ctx,
      makeLane({
        handle: "curr-handle",
        project: "acme/app",
        host: "box-curr",
        worktree: "/remote/app__worktrees/curr-handle",
        branch: "shared-tok",
      }),
    );

    const run = makeContext(root, localRepo, {
      ioFor: async (host) => {
        throw new Error(`ssh: connect to host ${host}: Connection refused`);
      },
    });
    expect(await main(["path", "shared-tok"], run.ctx)).toBe(1);
    expect(run.readStderr()).toBe(
      "Error: 'curr-handle' is a remote workspace on 'box-curr'; `lane path` does not support remote workspaces yet\n",
    );
  });
});
