import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { main } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import {
  localBranchExists,
  normalizeGitPath,
  worktreeAdd,
} from "../plugins/pstack/skills/lane/scripts/lib/git.mjs";
import {
  listPointers,
  projectOf,
  readLane,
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
    now: () => new Date("2026-06-02T10:00:00.000Z"),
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

describe("lane rename", () => {
  test("renames worktree in place without changing branch, updates lane.json and pointer", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");
    const setup = makeContext(root, repoDir);

    const oldLane = await addTrackedLane(setup.ctx, repoDir, "old-name", "feat/old-name");

    const run = makeContext(root, repoDir);
    const code = await main(["rename", "old-name", "new-name"], run.ctx);
    expect(code).toBe(0);
    expect(run.readStdout()).toBe("✓ Renamed worktree 'old-name' -> 'new-name'\n");
    expect(run.readStderr()).toBe("");

    const expectedPath = normalizeGitPath(join(dirname(oldLane.worktree), "new-name"));
    expect(existsSync(oldLane.worktree)).toBe(false);
    expect(existsSync(expectedPath)).toBe(true);

    expect(await localBranchExists(run.ctx.local, repoDir, "feat/old-name")).toBe(true);
    expect(await localBranchExists(run.ctx.local, repoDir, "new-name")).toBe(false);

    const updated = await readLane(run.ctx.local, expectedPath);
    expect(updated).not.toBeNull();
    expect(updated?.handle).toBe("new-name");
    expect(updated?.worktree).toBe(expectedPath);
    expect(updated?.branch).toBe("feat/old-name");
    expect(updated?.createdAt).toBe(oldLane.createdAt);

    const pointers = await listPointers(run.ctx);
    expect(pointers).toHaveLength(1);
    expect(pointers[0].handle).toBe("new-name");
    expect(pointers[0].worktree).toBe(expectedPath);
  });

  test("renames worktree and branch with --branch / -b", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");
    const setup = makeContext(root, repoDir);

    const oldLane = await addTrackedLane(setup.ctx, repoDir, "alpha", "feat/alpha");

    const run = makeContext(root, repoDir);
    const code = await main(["rename", "--branch", "alpha", "beta"], run.ctx);
    expect(code).toBe(0);
    expect(run.readStdout()).toBe(
      "✓ Renamed worktree 'alpha' -> 'beta'\n✓ Renamed branch 'feat/alpha' -> 'beta'\n",
    );
    expect(run.readStderr()).toBe("");

    const newPath = normalizeGitPath(join(dirname(oldLane.worktree), "beta"));
    expect(existsSync(newPath)).toBe(true);
    expect(await localBranchExists(run.ctx.local, repoDir, "feat/alpha")).toBe(false);
    expect(await localBranchExists(run.ctx.local, repoDir, "beta")).toBe(true);

    const updated = await readLane(run.ctx.local, newPath);
    expect(updated?.handle).toBe("beta");
    expect(updated?.branch).toBe("beta");

    const runShort = makeContext(root, repoDir);
    const code2 = await main(["rename", "-b", "beta", "gamma"], runShort.ctx);
    expect(code2).toBe(0);
    expect(runShort.readStdout()).toBe(
      "✓ Renamed worktree 'beta' -> 'gamma'\n✓ Renamed branch 'beta' -> 'gamma'\n",
    );
    expect(await localBranchExists(runShort.ctx.local, repoDir, "gamma")).toBe(true);
  });

  test("renames only branch when new handle matches current handle with -b", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");
    const setup = makeContext(root, repoDir);

    const lane = await addTrackedLane(setup.ctx, repoDir, "same", "feat/original");

    const run = makeContext(root, lane.worktree);
    const code = await main(["rename", "-b", "same"], run.ctx);
    expect(code).toBe(0);
    expect(run.readStdout()).toBe("✓ Renamed branch 'feat/original' -> 'same'\n");
    expect(run.readStderr()).toBe("");

    expect(existsSync(lane.worktree)).toBe(true);
    expect(await localBranchExists(run.ctx.local, repoDir, "feat/original")).toBe(false);
    expect(await localBranchExists(run.ctx.local, repoDir, "same")).toBe(true);

    const updated = await readLane(run.ctx.local, lane.worktree);
    expect(updated?.handle).toBe("same");
    expect(updated?.branch).toBe("same");
  });

  test("1-arg form renames current worktree and emits stale-cwd note on stderr", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");
    const setup = makeContext(root, repoDir);

    const lane = await addTrackedLane(setup.ctx, repoDir, "cur-wt");
    const nested = join(lane.worktree, "sub", "dir");
    await mkdir(nested, { recursive: true });

    const run = makeContext(root, nested);
    const code = await main(["rename", "moved-wt"], run.ctx);
    expect(code).toBe(0);

    const newPath = normalizeGitPath(join(dirname(lane.worktree), "moved-wt"));
    expect(run.readStdout()).toBe("✓ Renamed worktree 'cur-wt' -> 'moved-wt'\n");
    expect(run.readStderr()).toBe(
      `\nNote: your shell's working directory is stale. Run 'cd ${newPath}' (or 'cd .') to refresh.\n`,
    );
    expect(existsSync(newPath)).toBe(true);
  });

  test("bypasses worktree_prefix and worktree_naming and slugifies newName", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");
    await writeFile(
      join(repoDir, ".lane.yaml"),
      "worktree_prefix: pfx-\nworktree_naming: basename\n",
      "utf8",
    );

    const setup = makeContext(root, repoDir);
    const lane = await addTrackedLane(setup.ctx, repoDir, "start");

    const run = makeContext(root, repoDir);
    const code = await main(["rename", "start", "Feature/My_Cool Name!"], run.ctx);
    expect(code).toBe(0);
    expect(run.readStdout()).toBe("✓ Renamed worktree 'start' -> 'feature-my-cool-name'\n");

    const expectedPath = normalizeGitPath(join(dirname(lane.worktree), "feature-my-cool-name"));
    expect(existsSync(expectedPath)).toBe(true);
  });

  test("renames live primary session and live extraWindows with windowPrefix", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");
    await writeFile(join(repoDir, ".lane.yaml"), "window_prefix: wx-\n", "utf8");

    const driver = createTestDriver();
    const setup = makeContext(root, repoDir, { driverFor: async () => driver });

    const primary = await driver.open(null, {
      name: "wx-live",
      cwd: repoDir,
      windows: [{ panes: [{ run: "agent" }] }],
      mode: "window",
      focus: false,
    });
    const extra1 = await driver.open(null, {
      name: "wx-live-2",
      cwd: repoDir,
      windows: [{ panes: [{ run: "shell" }] }],
      mode: "window",
      focus: false,
    });
    const deadExtra = await driver.open(null, {
      name: "wx-live-3",
      cwd: repoDir,
      windows: [{ panes: [{ run: "shell" }] }],
      mode: "window",
      focus: false,
    });
    await driver.close(deadExtra);

    await addTrackedLane(setup.ctx, repoDir, "live", "live", {
      headless: false,
      session: primary,
      extraWindows: [extra1, deadExtra],
    });

    const run = makeContext(root, repoDir, {
      driverFor: async () => driver,
      local: { ...setup.ctx.local, os: "macos" },
    });
    const code = await main(["rename", "live", "renamed-live"], run.ctx);
    expect(code).toBe(0);
    expect(run.readStdout()).toBe(
      "✓ Renamed worktree 'live' -> 'renamed-live'\n✓ Renamed 2 Rex targets\n",
    );
    expect(driver.calls.rename).toEqual([
      { session: primary, name: "wx-renamed-live" },
      { session: extra1, name: "wx-renamed-live-2" },
    ]);
  });

  test("prints singular 'target' when only primary session is renamed", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");

    const driver = createTestDriver();
    const primary = await driver.open(null, {
      name: "solo",
      cwd: repoDir,
      windows: [{ panes: [{ run: "agent" }] }],
      mode: "window",
      focus: false,
    });

    const setup = makeContext(root, repoDir, { driverFor: async () => driver });
    await addTrackedLane(setup.ctx, repoDir, "solo", "solo", {
      headless: false,
      session: primary,
    });

    const run = makeContext(root, repoDir, {
      driverFor: async () => driver,
      local: { ...setup.ctx.local, os: "macos" },
    });
    expect(await main(["rename", "solo", "solo-next"], run.ctx)).toBe(0);
    expect(run.readStdout()).toBe(
      "✓ Renamed worktree 'solo' -> 'solo-next'\n✓ Renamed 1 Rex target\n",
    );
  });

  test("works on untracked worktrees and detached HEAD worktrees without -b, creating lane.json and pointer", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");
    const setup = makeContext(root, repoDir);

    const untracked = normalizeGitPath(join(`${repoDir}__worktrees`, "raw-wt"));
    await worktreeAdd(setup.ctx.local, repoDir, {
      path: untracked,
      branch: "raw-branch",
      base: "main",
      createBranch: true,
    });

    const run1 = makeContext(root, repoDir);
    expect(await main(["rename", "raw-wt", "tracked-now"], run1.ctx)).toBe(0);
    const moved1 = normalizeGitPath(join(`${repoDir}__worktrees`, "tracked-now"));
    const lane1 = await readLane(run1.ctx.local, moved1);
    expect(lane1).not.toBeNull();
    expect(lane1?.handle).toBe("tracked-now");
    expect(lane1?.branch).toBe("raw-branch");
    expect(lane1?.worktree).toBe(moved1);

    const detachedPath = normalizeGitPath(join(`${repoDir}__worktrees`, "det-wt"));
    await worktreeAdd(setup.ctx.local, repoDir, {
      path: detachedPath,
      branch: null,
      base: "HEAD",
      createBranch: false,
    });

    const run2 = makeContext(root, repoDir);
    expect(await main(["rename", "det-wt", "det-renamed"], run2.ctx)).toBe(0);
    const moved2 = normalizeGitPath(join(`${repoDir}__worktrees`, "det-renamed"));
    const lane2 = await readLane(run2.ctx.local, moved2);
    expect(lane2).not.toBeNull();
    expect(lane2?.handle).toBe("det-renamed");
    expect(lane2?.branch).toBe("");
    expect(lane2?.worktree).toBe(moved2);

    const pointers = await listPointers(run2.ctx);
    expect(pointers.map((p) => p.handle).sort()).toEqual(["det-renamed", "tracked-now"]);
  });

  test("refuses main worktree, same handle without -b, and detached HEAD with -b before any mutation", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");
    const setup = makeContext(root, repoDir);

    const lane = await addTrackedLane(setup.ctx, repoDir, "steady");

    const detachedPath = normalizeGitPath(join(`${repoDir}__worktrees`, "det-wt"));
    await worktreeAdd(setup.ctx.local, repoDir, {
      path: detachedPath,
      branch: null,
      base: "HEAD",
      createBranch: false,
    });

    const mainRefuse = makeContext(root, repoDir);
    expect(await main(["rename", "main", "other"], mainRefuse.ctx)).toBe(1);
    expect(mainRefuse.readStderr()).toBe("Error: Cannot rename the main worktree\n");

    const sameRefuse = makeContext(root, repoDir);
    expect(await main(["rename", "steady", "steady"], sameRefuse.ctx)).toBe(1);
    expect(sameRefuse.readStderr()).toBe(
      "Error: Nothing to rename: new name 'steady' matches current handle\n",
    );
    expect(existsSync(lane.worktree)).toBe(true);

    const detRefuse = makeContext(root, repoDir);
    expect(await main(["rename", "-b", "det-wt", "det-new"], detRefuse.ctx)).toBe(1);
    expect(detRefuse.readStderr()).toBe(
      "Error: Cannot rename the branch of a detached HEAD worktree. Omit --branch to rename only the worktree and session.\n",
    );
    expect(existsSync(detachedPath)).toBe(true);
  });

  test("refuses not found (exit 1) and ambiguous (exit 1)", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const repoA = await createRepo(root, "alpha-repo");
    const repoB = await createRepo(root, "beta-repo");
    const outsideDir = join(root, "outside");
    await mkdir(outsideDir, { recursive: true });

    await addTrackedLane(makeContext(root, repoA).ctx, repoA, "dup");
    await addTrackedLane(makeContext(root, repoB).ctx, repoB, "dup");

    const notFound = makeContext(root, repoA);
    expect(await main(["rename", "ghost", "dest"], notFound.ctx)).toBe(1);
    expect(notFound.readStderr()).toBe(
      "Error: Worktree 'ghost' not found. Use 'lane list' to see available worktrees.\n",
    );

    const ambiguous = makeContext(root, outsideDir);
    expect(await main(["rename", "dup", "dest"], ambiguous.ctx)).toBe(1);
    expect(ambiguous.readStderr()).toContain("Error: Ambiguous target 'dup'");
  });

  test("refuses remote source (requireLocal and requireLocalRef) and remote handle/branch collision", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const localRepo = await createRepo(root, "app");
    const remoteRepo = await createRepo(root, "remote-app", "https://github.com/acme/app.git");

    const driver = createTestDriver();
    const setup = makeContext(root, localRepo);
    const localLane = await addTrackedLane(setup.ctx, localRepo, "local-one");

    const remoteWt = normalizeGitPath(join(`${remoteRepo}__worktrees`, "rem-one"));
    await worktreeAdd(setup.ctx.local, remoteRepo, {
      path: remoteWt,
      branch: "rem-branch",
      base: "main",
      createBranch: true,
    });
    const remoteLane = makeLane({
      handle: "rem-one",
      project: "acme/app",
      host: "box-1",
      worktree: remoteWt,
      branch: "rem-branch",
      headless: false,
      session: "rem-pane-1",
      extraWindows: ["rem-pane-2"],
    });
    await writeLane(setup.ctx.local, remoteLane);
    await writePointer(setup.ctx, remoteLane);

    const overrides = {
      driverFor: async () => driver,
      ioFor: async () => setup.ctx.local,
    };

    const byHandle = makeContext(root, localRepo, overrides);
    expect(await main(["rename", "rem-one", "rem-two"], byHandle.ctx)).toBe(1);
    expect(byHandle.readStderr()).toBe(
      "Error: 'rem-one' is a remote workspace on 'box-1'; `lane rename` does not support remote workspaces yet\n",
    );

    const byRef = makeContext(root, localRepo, overrides);
    expect(await main(["rename", "rem-pane-1", "rem-two"], byRef.ctx)).toBe(1);
    expect(byRef.readStderr()).toBe(
      "Error: 'rem-pane-1' is the pane of a remote agent; `lane rename` takes a local worktree or session reference\n",
    );

    const byExtra = makeContext(root, localRepo, overrides);
    expect(await main(["rename", "rem-pane-2", "rem-two"], byExtra.ctx)).toBe(1);
    expect(byExtra.readStderr()).toBe(
      "Error: 'rem-pane-2' is the pane of a remote agent; `lane rename` takes a local worktree or session reference\n",
    );

    const handleCollision = makeContext(root, localRepo, overrides);
    expect(await main(["rename", "local-one", "rem-one"], handleCollision.ctx)).toBe(1);
    expect(handleCollision.readStderr()).toBe(
      "Error: 'rem-one' is a remote workspace on 'box-1'; `lane rename` does not support remote workspaces yet\n",
    );
    expect(existsSync(localLane.worktree)).toBe(true);

    const branchCollision = makeContext(root, localRepo, overrides);
    expect(await main(["rename", "-b", "local-one", "rem-branch"], branchCollision.ctx)).toBe(1);
    expect(branchCollision.readStderr()).toBe(
      "Error: 'rem-one' is a remote workspace on 'box-1'; `lane rename` does not support remote workspaces yet\n",
    );
    expect(existsSync(localLane.worktree)).toBe(true);

    const newBySessionRef = makeContext(root, localRepo, overrides);
    expect(await main(["rename", "local-one", "rem-pane-1"], newBySessionRef.ctx)).toBe(1);
    expect(newBySessionRef.readStderr()).toBe(
      "Error: 'rem-pane-1' is the pane of a remote agent; `lane rename` takes a local worktree or session reference\n",
    );
    expect(existsSync(localLane.worktree)).toBe(true);

    const newByExtraRef = makeContext(root, localRepo, overrides);
    expect(await main(["rename", "local-one", "rem-pane-2"], newByExtraRef.ctx)).toBe(1);
    expect(newByExtraRef.readStderr()).toBe(
      "Error: 'rem-pane-2' is the pane of a remote agent; `lane rename` takes a local worktree or session reference\n",
    );
    expect(existsSync(localLane.worktree)).toBe(true);
  });

  test("preflight refuses existing path, untracked worktree, local branch, and mux session without mutating", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");

    const driver = createTestDriver();
    const setup = makeContext(root, repoDir, { driverFor: async () => driver });
    const cfg = await setup.ctx.config();
    const takenFull = `${cfg.layout.windowPrefix}taken-session`;
    const primary = await driver.open(null, {
      name: `${cfg.layout.windowPrefix}src`,
      cwd: repoDir,
      windows: [{ panes: [{ run: "agent" }] }],
      mode: "window",
      focus: false,
    });
    await driver.open(null, {
      name: takenFull,
      cwd: repoDir,
      windows: [{ panes: [{ run: "agent" }] }],
      mode: "window",
      focus: false,
    });

    const srcLane = await addTrackedLane(setup.ctx, repoDir, "src", "src", {
      headless: false,
      session: primary,
    });

    const blockedPath = join(dirname(srcLane.worktree), "occupied-dir");
    await mkdir(blockedPath, { recursive: true });
    const runPath = makeContext(root, repoDir, { driverFor: async () => driver });
    expect(await main(["rename", "src", "occupied-dir"], runPath.ctx)).toBe(1);
    expect(runPath.readStderr()).toContain("already exists");
    expect(existsSync(srcLane.worktree)).toBe(true);

    const altParent = join(root, "elsewhere");
    await mkdir(altParent, { recursive: true });
    await worktreeAdd(setup.ctx.local, repoDir, {
      path: normalizeGitPath(join(altParent, "other-wt")),
      branch: "other-wt-branch",
      base: "main",
      createBranch: true,
    });
    const runUntracked = makeContext(root, repoDir, { driverFor: async () => driver });
    expect(await main(["rename", "src", "other-wt"], runUntracked.ctx)).toBe(1);
    expect(runUntracked.readStderr()).toBe("Error: Worktree 'other-wt' already exists\n");
    expect(existsSync(srcLane.worktree)).toBe(true);

    gitSync(repoDir, ["branch", "taken-branch"]);
    const runBranch = makeContext(root, repoDir, { driverFor: async () => driver });
    expect(await main(["rename", "-b", "src", "taken-branch"], runBranch.ctx)).toBe(1);
    expect(runBranch.readStderr()).toBe("Error: Branch 'taken-branch' already exists\n");
    expect(existsSync(srcLane.worktree)).toBe(true);
    expect(await localBranchExists(runBranch.ctx.local, repoDir, "src")).toBe(true);

    const runSession = makeContext(root, repoDir, {
      driverFor: async () => driver,
      local: { ...setup.ctx.local, os: "macos" },
    });
    expect(await main(["rename", "src", "taken-session"], runSession.ctx)).toBe(1);
    expect(runSession.readStderr()).toBe(`Error: Session '${takenFull}' already exists\n`);
    expect(existsSync(srcLane.worktree)).toBe(true);
    expect(driver.calls.rename).toHaveLength(0);
  });

  test("proceeds when driver is unavailable and warns on best-effort mux rename error", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");

    const unavailDriver = createTestDriver({ available: false });
    const setup1 = makeContext(root, repoDir, { driverFor: async () => unavailDriver });
    const lane1 = await addTrackedLane(setup1.ctx, repoDir, "off-mux", "off-mux", {
      headless: false,
      session: "ghost-pane",
    });

    const run1 = makeContext(root, repoDir, { driverFor: async () => unavailDriver });
    expect(await main(["rename", "off-mux", "off-mux-new"], run1.ctx)).toBe(0);
    expect(run1.readStdout()).toBe("✓ Renamed worktree 'off-mux' -> 'off-mux-new'\n");
    expect(existsSync(normalizeGitPath(join(dirname(lane1.worktree), "off-mux-new")))).toBe(true);

    const baseDriver = createTestDriver();
    const primary = await baseDriver.open(null, {
      name: "flaky",
      cwd: repoDir,
      windows: [{ panes: [{ run: "agent" }] }],
      mode: "window",
      focus: false,
    });
    const flakyDriver = {
      ...baseDriver,
      async rename() {
        throw new Error("mux boom");
      },
    };
    const setup2 = makeContext(root, repoDir, { driverFor: async () => flakyDriver });
    const lane2 = await addTrackedLane(setup2.ctx, repoDir, "flaky", "flaky", {
      headless: false,
      session: primary,
    });

    const run2 = makeContext(root, repoDir, {
      driverFor: async () => flakyDriver,
      local: { ...setup2.ctx.local, os: "macos" },
    });
    expect(await main(["rename", "flaky", "flaky-new"], run2.ctx)).toBe(0);
    expect(run2.readStdout()).toBe("✓ Renamed worktree 'flaky' -> 'flaky-new'\n");
    expect(run2.readStderr()).toContain("Warning: failed to rename target");
    const moved2 = normalizeGitPath(join(dirname(lane2.worktree), "flaky-new"));
    expect((await readLane(run2.ctx.local, moved2))?.handle).toBe("flaky-new");
  });

  test("returns exit 2 for usage errors and exit 0 for --help", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");

    expect(await main(["rename"], makeContext(root, repoDir).ctx)).toBe(2);
    expect(await main(["rename", "a", "b", "c"], makeContext(root, repoDir).ctx)).toBe(2);
    expect(await main(["rename", "--bogus", "a"], makeContext(root, repoDir).ctx)).toBe(2);

    const help = makeContext(root, repoDir);
    expect(await main(["rename", "--help"], help.ctx)).toBe(0);
    expect(help.readStdout()).toContain("--branch");
  });

  test("rejects empty string '' as old name in 2-arg form without falling back to cwd", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");
    const setup = makeContext(root, repoDir);
    const lane = await addTrackedLane(setup.ctx, repoDir, "alpha");

    const run = makeContext(root, lane.worktree);
    expect(await main(["rename", "", "beta"], run.ctx)).toBe(1);
    expect(run.readStdout()).toBe("");
    expect(run.readStderr()).toBe(
      "Error: Worktree '' not found. Use 'lane list' to see available worktrees.\n",
    );
    expect(existsSync(lane.worktree)).toBe(true);
  });

  test("refuses offline remote pointer for old name and new name instead of Cannot reach", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const localRepo = await createRepo(root, "app");
    const setup = makeContext(root, localRepo);
    const localLane = await addTrackedLane(setup.ctx, localRepo, "local-one");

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

    for (const oldQuery of ["off-feat", "feat/off-branch", "acme/app:off-feat"]) {
      const runOld = makeContext(root, localRepo, offlineOverrides);
      expect(await main(["rename", oldQuery, "new-name"], runOld.ctx)).toBe(1);
      expect(runOld.readStderr()).toBe(
        "Error: 'off-feat' is a remote workspace on 'box-down'; `lane rename` does not support remote workspaces yet\n",
      );
    }

    const runNewHandle = makeContext(root, localRepo, offlineOverrides);
    expect(await main(["rename", "local-one", "off-feat"], runNewHandle.ctx)).toBe(1);
    expect(runNewHandle.readStderr()).toBe(
      "Error: 'off-feat' is a remote workspace on 'box-down'; `lane rename` does not support remote workspaces yet\n",
    );
    expect(existsSync(localLane.worktree)).toBe(true);

    const runNewBranch = makeContext(root, localRepo, offlineOverrides);
    expect(await main(["rename", "-b", "local-one", "feat/off-branch"], runNewBranch.ctx)).toBe(1);
    expect(runNewBranch.readStderr()).toBe(
      "Error: 'off-feat' is a remote workspace on 'box-down'; `lane rename` does not support remote workspaces yet\n",
    );
    expect(existsSync(localLane.worktree)).toBe(true);
  });

  test("cross-project rename -b uses live checked-out branch after git switch -c", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");
    const outsideDir = join(root, "outside");
    await mkdir(outsideDir, { recursive: true });

    const setup = makeContext(root, repoDir);
    const lane = await addTrackedLane(setup.ctx, repoDir, "alpha", "stale-branch");
    gitSync(lane.worktree, ["switch", "-c", "live-switched"]);

    const run = makeContext(root, outsideDir);
    const code = await main(["rename", "-b", "alpha", "beta"], run.ctx);
    expect(code).toBe(0);
    expect(run.readStdout()).toBe(
      "✓ Renamed worktree 'alpha' -> 'beta'\n✓ Renamed branch 'live-switched' -> 'beta'\n",
    );
    expect(await localBranchExists(run.ctx.local, repoDir, "live-switched")).toBe(false);
    expect(await localBranchExists(run.ctx.local, repoDir, "beta")).toBe(true);
    expect(await localBranchExists(run.ctx.local, repoDir, "stale-branch")).toBe(true);

    const newPath = normalizeGitPath(join(dirname(lane.worktree), "beta"));
    const updated = await readLane(run.ctx.local, newPath);
    expect(updated?.branch).toBe("beta");
  });

  test("refuses no-op rename -b <h> <h> when branch already matches handle", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");
    const setup = makeContext(root, repoDir);
    const lane = await addTrackedLane(setup.ctx, repoDir, "steady", "steady");

    const run = makeContext(root, repoDir);
    expect(await main(["rename", "-b", "steady", "steady"], run.ctx)).toBe(1);
    expect(run.readStdout()).toBe("");
    expect(run.readStderr()).toBe(
      "Error: Nothing to rename: new name 'steady' matches current handle\n",
    );
    expect(existsSync(lane.worktree)).toBe(true);
  });

  test("refuses rename when another untracked worktree has branch equal to newHandle", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");
    const setup = makeContext(root, repoDir);
    const srcLane = await addTrackedLane(setup.ctx, repoDir, "src", "src");

    const altParent = join(root, "elsewhere");
    await mkdir(altParent, { recursive: true });
    await worktreeAdd(setup.ctx.local, repoDir, {
      path: normalizeGitPath(join(altParent, "unrelated-dir")),
      branch: "shadowed-name",
      base: "main",
      createBranch: true,
    });

    const run = makeContext(root, repoDir);
    expect(await main(["rename", "src", "shadowed-name"], run.ctx)).toBe(1);
    expect(run.readStderr()).toBe("Error: Worktree 'shadowed-name' already exists\n");
    expect(existsSync(srcLane.worktree)).toBe(true);
  });

  test("preflights D/F branch ref conflict and tag collision, and rolls back worktree move if branchRename fails", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");
    const setup = makeContext(root, repoDir);
    const srcLane = await addTrackedLane(setup.ctx, repoDir, "src", "src");

    gitSync(repoDir, ["branch", "parent/child"]);
    const runDf = makeContext(root, repoDir);
    expect(await main(["rename", "-b", "src", "parent"], runDf.ctx)).toBe(1);
    expect(runDf.readStderr()).toBe(
      "Error: Branch 'parent' conflicts with existing branch 'parent/child'\n",
    );
    expect(existsSync(srcLane.worktree)).toBe(true);
    expect(await localBranchExists(runDf.ctx.local, repoDir, "src")).toBe(true);

    gitSync(repoDir, ["tag", "v1-tag"]);
    const runTag = makeContext(root, repoDir);
    expect(await main(["rename", "-b", "src", "v1-tag"], runTag.ctx)).toBe(1);
    expect(runTag.readStderr()).toBe("Error: Tag 'v1-tag' already exists\n");
    expect(existsSync(srcLane.worktree)).toBe(true);

    const baseCtx = makeContext(root, repoDir);
    const failingLocal = {
      ...baseCtx.ctx.local,
      async exec(argv, opts) {
        if (argv[0] === "git" && argv.includes("branch") && argv.includes("-m")) {
          return { code: 1, stdout: "", stderr: "simulated branch rename failure" };
        }
        return baseCtx.ctx.local.exec(argv, opts);
      },
    };
    const runRollback = makeContext(root, repoDir, { local: failingLocal });
    expect(await main(["rename", "-b", "src", "rolled-back"], runRollback.ctx)).toBe(1);
    expect(runRollback.readStderr()).toContain("simulated branch rename failure");
    expect(existsSync(srcLane.worktree)).toBe(true);
    expect(existsSync(normalizeGitPath(join(dirname(srcLane.worktree), "rolled-back")))).toBe(
      false,
    );
    expect((await readLane(baseCtx.ctx.local, srcLane.worktree))?.handle).toBe("src");
  });

  test("renames live extraWindows when session is null and preflights numbered -2 collision", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");

    const driver = createTestDriver();
    const setup = makeContext(root, repoDir, { driverFor: async () => driver });
    const cfg = await setup.ctx.config();
    const extraWin = await driver.open(null, {
      name: `${cfg.layout.windowPrefix}extra-only-2`,
      cwd: repoDir,
      windows: [{ panes: [{ run: "shell" }] }],
      mode: "window",
      focus: false,
    });
    const takenExtra = `${cfg.layout.windowPrefix}taken-dest-2`;
    await driver.open(null, {
      name: takenExtra,
      cwd: repoDir,
      windows: [{ panes: [{ run: "shell" }] }],
      mode: "window",
      focus: false,
    });

    const lane = await addTrackedLane(setup.ctx, repoDir, "extra-only", "extra-only", {
      headless: false,
      session: null,
      extraWindows: [extraWin],
      mux: "tmux",
    });

    const runCollide = makeContext(root, repoDir, {
      driverFor: async () => driver,
      local: { ...setup.ctx.local, os: "macos" },
    });
    expect(await main(["rename", "extra-only", "taken-dest"], runCollide.ctx)).toBe(1);
    expect(runCollide.readStderr()).toBe(`Error: Session '${takenExtra}' already exists\n`);
    expect(existsSync(lane.worktree)).toBe(true);
    expect(driver.calls.rename).toHaveLength(0);

    const runOk = makeContext(root, repoDir, {
      driverFor: async () => driver,
      local: { ...setup.ctx.local, os: "macos" },
    });
    expect(await main(["rename", "extra-only", "extra-renamed"], runOk.ctx)).toBe(0);
    expect(runOk.readStdout()).toBe(
      "✓ Renamed worktree 'extra-only' -> 'extra-renamed'\n✓ Renamed 1 tmux target\n",
    );
    expect(driver.calls.rename).toEqual([
      { session: extraWin, name: `${cfg.layout.windowPrefix}extra-renamed-2` },
    ]);
  });

  test("loads target repo .lane.yaml windowPrefix when renaming cross-project", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const targetRepo = await createRepo(root, "target-app");
    const otherRepo = await createRepo(root, "other-app");
    await writeFile(join(targetRepo, ".lane.yaml"), "window_prefix: tgt-\n", "utf8");
    await writeFile(join(otherRepo, ".lane.yaml"), "window_prefix: wrong-\n", "utf8");

    const driver = createTestDriver();
    const primary = await driver.open(null, {
      name: "tgt-cross",
      cwd: targetRepo,
      windows: [{ panes: [{ run: "agent" }] }],
      mode: "window",
      focus: false,
    });

    const setup = makeContext(root, targetRepo, { driverFor: async () => driver });
    await addTrackedLane(setup.ctx, targetRepo, "cross", "cross", {
      headless: false,
      session: primary,
    });

    const run = makeContext(root, otherRepo, {
      driverFor: async () => driver,
      local: { ...setup.ctx.local, os: "macos" },
    });
    expect(await main(["rename", "target-app:cross", "cross-new"], run.ctx)).toBe(0);
    expect(run.readStdout()).toBe(
      "✓ Renamed worktree 'cross' -> 'cross-new'\n✓ Renamed 1 Rex target\n",
    );
    expect(driver.calls.rename).toEqual([{ session: primary, name: "tgt-cross-new" }]);
  });

  test("pulled remote record does not block local rename or branch rename", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const localRepo = await createRepo(root, "app");
    const remoteRepo = await createRepo(root, "remote-app");
    const setup = makeContext(root, localRepo);

    const localLane = await addTrackedLane(setup.ctx, localRepo, "feat-x", "feat/x");
    const remoteWt = normalizeGitPath(join(`${remoteRepo}__worktrees`, "feat-x"));
    await worktreeAdd(setup.ctx.local, remoteRepo, {
      path: remoteWt,
      branch: "feat/x",
      base: "main",
      createBranch: true,
    });
    const pulledRemote = makeLane({
      handle: "feat-x",
      project: "acme/app",
      host: "box-1",
      worktree: remoteWt,
      branch: "feat/x",
      homecoming: {
        stage: "pulled",
        head: "deadbeef",
        local: localLane.worktree,
        createdBranch: false,
        createdOnOrigin: false,
      },
    });
    await writeLane(setup.ctx.local, pulledRemote);
    await writePointer(setup.ctx, pulledRemote);

    const run = makeContext(root, localRepo, {
      ioFor: async () => setup.ctx.local,
    });
    expect(await main(["rename", "-b", "feat-x", "feat-x"], run.ctx)).toBe(0);
    expect(run.readStdout()).toBe("✓ Renamed branch 'feat/x' -> 'feat-x'\n");
  });

  test("refuses rename <h> <h>-2 when <h>-2 collides with the lane's own extraWindow", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");
    const driver = createTestDriver({ id: "tmux" });
    const setup = makeContext(root, repoDir, { driverFor: async () => driver });
    const cfg = await setup.ctx.config();

    const primary = await driver.open(null, {
      name: `${cfg.layout.windowPrefix}alpha`,
      cwd: repoDir,
      windows: [{ panes: [{ run: "agent" }] }],
      mode: "session",
      focus: false,
    });
    const extra = await driver.open(null, {
      name: `${cfg.layout.windowPrefix}alpha-2`,
      cwd: repoDir,
      windows: [{ panes: [{ run: "shell" }] }],
      mode: "session",
      focus: false,
    });

    const lane = await addTrackedLane(setup.ctx, repoDir, "alpha", "alpha", {
      mux: "tmux",
      headless: false,
      session: primary,
      extraWindows: [extra],
    });

    const run = makeContext(root, repoDir, {
      driverFor: async () => driver,
      local: { ...setup.ctx.local, os: "macos" },
    });
    expect(await main(["rename", "alpha", "alpha-2"], run.ctx)).toBe(1);
    expect(run.readStderr()).toBe(
      `Error: Session '${cfg.layout.windowPrefix}alpha-2' already exists\n`,
    );
    expect(existsSync(lane.worktree)).toBe(true);
    expect(driver.calls.rename).toHaveLength(0);
  });

  test("cross-project branch-only rename -b app:src src succeeds after git switch without self-colliding in assertFree", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const appRepo = await createRepo(root, "app");
    const otherRepo = await createRepo(root, "other");
    const setup = makeContext(root, appRepo);
    const lane = await addTrackedLane(setup.ctx, appRepo, "src", "src");

    gitSync(lane.worktree, ["switch", "-c", "temp-branch"]);
    gitSync(appRepo, ["branch", "-D", "src"]);

    const run = makeContext(root, otherRepo);
    expect(await main(["rename", "-b", "app:src", "src"], run.ctx)).toBe(0);
    expect(run.readStdout()).toBe("✓ Renamed branch 'temp-branch' -> 'src'\n");
    const updated = await readLane(run.ctx.local, lane.worktree);
    expect(updated?.branch).toBe("src");
  });

  test("refuseRemoteNewName refuses remote workspace destination by branch and project:handle", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const localRepo = await createRepo(root, "app");
    const remoteRepo = await createRepo(root, "remote-app");
    const setup = makeContext(root, localRepo);
    const localLane = await addTrackedLane(setup.ctx, localRepo, "local-one", "local-one");

    const remoteWt = normalizeGitPath(join(`${remoteRepo}__worktrees`, "rem-only"));
    await worktreeAdd(setup.ctx.local, remoteRepo, {
      path: remoteWt,
      branch: "on-host",
      base: "main",
      createBranch: true,
    });
    const remoteLane = makeLane({
      handle: "rem-only",
      project: "acme/app",
      host: "box-1",
      worktree: remoteWt,
      branch: "on-host",
    });
    await writeLane(setup.ctx.local, remoteLane);
    await writePointer(setup.ctx, remoteLane);

    for (const badNew of ["on-host", "app:rem-only", "acme/app:on-host"]) {
      const run = makeContext(root, localRepo, { ioFor: async () => setup.ctx.local });
      expect(await main(["rename", "local-one", badNew], run.ctx)).toBe(1);
      expect(run.readStderr()).toBe(
        "Error: 'rem-only' is a remote workspace on 'box-1'; `lane rename` does not support remote workspaces yet\n",
      );
      expect(existsSync(localLane.worktree)).toBe(true);
    }
  });

  test("rolls back both branch ref and worktree when git branch -m fails mid-operation with config.lock", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");
    const setup = makeContext(root, repoDir);
    const lane = await addTrackedLane(setup.ctx, repoDir, "orig-h", "orig-b");

    const configLock = join(repoDir, ".git", "config.lock");
    await writeFile(configLock, "", "utf8");
    const run = makeContext(root, repoDir, {
      local: {
        ...setup.ctx.local,
        async exec(argv, opts) {
          if (argv[0] === "git" && argv[1] === "branch" && argv[2] === "-m" && argv[3] === "orig-b") {
            await setup.ctx.local.exec(["git", "update-ref", "refs/heads/dest-h", "refs/heads/orig-b"], {
              cwd: repoDir,
            });
            await setup.ctx.local.exec(["git", "symbolic-ref", "HEAD", "refs/heads/dest-h"], {
              cwd: normalizeGitPath(join(`${repoDir}__worktrees`, "dest-h")),
            });
            await setup.ctx.local.exec(["git", "update-ref", "-d", "refs/heads/orig-b"], {
              cwd: repoDir,
            });
            return { code: 128, stdout: "", stderr: "fatal: could not lock config file" };
          }
          return setup.ctx.local.exec(argv, opts);
        },
      },
    });

    expect(await main(["rename", "-b", "orig-h", "dest-h"], run.ctx)).toBe(1);
    expect(existsSync(lane.worktree)).toBe(true);
    expect(existsSync(join(`${repoDir}__worktrees`, "dest-h"))).toBe(false);
    const curBranch = await setup.ctx.local.exec(["git", "rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: lane.worktree,
    });
    expect(curBranch.stdout.trim()).toBe("orig-b");
  });

  test("D/F preflight strips refs/heads/ prefix even when a tag shares a branch name", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");
    gitSync(repoDir, ["branch", "topic/child"]);
    gitSync(repoDir, ["tag", "topic/child"]);
    const setup = makeContext(root, repoDir);
    const lane = await addTrackedLane(setup.ctx, repoDir, "src-df", "src-df");

    const run = makeContext(root, repoDir);
    expect(await main(["rename", "-b", "src-df", "topic"], run.ctx)).toBe(1);
    expect(run.readStderr()).toBe(
      "Error: Branch 'topic' conflicts with existing branch 'topic/child'\n",
    );
    expect(existsSync(lane.worktree)).toBe(true);
  });

  test("refuses rename on Windows when primary session is alive without mutating anything", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");

    const driver = createTestDriver();
    const primary = await driver.open(null, {
      name: "win-live",
      cwd: repoDir,
      windows: [{ panes: [{ run: "agent" }] }],
      mode: "window",
      focus: false,
    });

    const setup = makeContext(root, repoDir, { driverFor: async () => driver });
    const lane = await addTrackedLane(setup.ctx, repoDir, "win-live", "feat/win-live", {
      headless: false,
      session: primary,
    });

    let worktreeMoveCalled = false;
    const run = makeContext(root, repoDir, {
      driverFor: async () => driver,
      local: {
        ...setup.ctx.local,
        os: "windows",
        exec(argv, opts) {
          if (argv[0] === "git" && argv.includes("worktree") && argv.includes("move")) {
            worktreeMoveCalled = true;
          }
          return setup.ctx.local.exec(argv, opts);
        },
      },
    });

    const code = await main(["rename", "-b", "win-live", "win-renamed"], run.ctx);
    expect(code).toBe(1);
    expect(run.readStdout()).toBe("");
    expect(run.readStderr()).toContain("Windows");
    expect(run.readStderr()).toContain("lane close win-live");
    expect(worktreeMoveCalled).toBe(false);

    const newPath = normalizeGitPath(join(dirname(lane.worktree), "win-renamed"));
    expect(existsSync(lane.worktree)).toBe(true);
    expect(existsSync(newPath)).toBe(false);
    expect(await localBranchExists(setup.ctx.local, repoDir, "feat/win-live")).toBe(true);
    expect(await localBranchExists(setup.ctx.local, repoDir, "win-renamed")).toBe(false);

    const stored = await readLane(setup.ctx.local, lane.worktree);
    expect(stored?.handle).toBe("win-live");
    expect(stored?.worktree).toBe(lane.worktree);
    expect(stored?.branch).toBe("feat/win-live");
    expect(stored?.session).toBe(primary);

    const pointers = await listPointers(run.ctx);
    expect(pointers).toHaveLength(1);
    expect(pointers[0].handle).toBe("win-live");
    expect(pointers[0].worktree).toBe(lane.worktree);

    expect(driver.calls.rename).toEqual([]);
    expect(await driver.alive(primary)).toBe(true);
    expect(await driver.find(null, "win-live")).toBe(primary);
  });

  test("refuses rename on Windows when an extra window is alive without mutating anything", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");

    const driver = createTestDriver();
    const closedPrimary = await driver.open(null, {
      name: "win-extra",
      cwd: repoDir,
      windows: [{ panes: [{ run: "agent" }] }],
      mode: "window",
      focus: false,
    });
    await driver.close(closedPrimary);
    const liveExtra = await driver.open(null, {
      name: "win-extra-2",
      cwd: repoDir,
      windows: [{ panes: [{ run: "shell" }] }],
      mode: "window",
      focus: false,
    });

    const setup = makeContext(root, repoDir, { driverFor: async () => driver });
    const lane = await addTrackedLane(setup.ctx, repoDir, "win-extra", "feat/win-extra", {
      headless: false,
      session: closedPrimary,
      extraWindows: [liveExtra],
    });

    let worktreeMoveCalled = false;
    const run = makeContext(root, repoDir, {
      driverFor: async () => driver,
      local: {
        ...setup.ctx.local,
        os: "windows",
        exec(argv, opts) {
          if (argv[0] === "git" && argv.includes("worktree") && argv.includes("move")) {
            worktreeMoveCalled = true;
          }
          return setup.ctx.local.exec(argv, opts);
        },
      },
    });

    const code = await main(["rename", "-b", "win-extra", "win-extra-renamed"], run.ctx);
    expect(code).toBe(1);
    expect(run.readStdout()).toBe("");
    expect(run.readStderr()).toContain("Windows");
    expect(run.readStderr()).toContain("extra window");
    expect(run.readStderr()).toContain("'lane close'");
    expect(worktreeMoveCalled).toBe(false);

    const newPath = normalizeGitPath(join(dirname(lane.worktree), "win-extra-renamed"));
    expect(existsSync(lane.worktree)).toBe(true);
    expect(existsSync(newPath)).toBe(false);
    expect(await localBranchExists(setup.ctx.local, repoDir, "feat/win-extra")).toBe(true);
    expect(await localBranchExists(setup.ctx.local, repoDir, "win-extra-renamed")).toBe(false);

    const stored = await readLane(setup.ctx.local, lane.worktree);
    expect(stored?.handle).toBe("win-extra");
    expect(stored?.worktree).toBe(lane.worktree);
    expect(stored?.branch).toBe("feat/win-extra");
    expect(stored?.extraWindows).toEqual([liveExtra]);

    expect(driver.calls.rename).toEqual([]);
    expect(await driver.alive(liveExtra)).toBe(true);
    expect(await driver.find(null, "win-extra-2")).toBe(liveExtra);

    const closeInsideExtra = makeContext(root, lane.worktree, {
      driverFor: async () => ({
        ...driver,
        async isCurrent(ref) {
          return ref === liveExtra;
        },
      }),
      local: { ...setup.ctx.local, os: "windows" },
    });
    expect(await main(["close"], closeInsideExtra.ctx)).toBe(0);
    expect(await driver.alive(liveExtra)).toBe(false);

    const retry = makeContext(root, repoDir, {
      driverFor: async () => driver,
      local: { ...setup.ctx.local, os: "windows" },
    });
    expect(await main(["rename", "-b", "win-extra", "win-extra-renamed"], retry.ctx)).toBe(0);
    expect(existsSync(newPath)).toBe(true);
  });

  test("refuses rename on Windows when both primary session and extra window are alive, and following both close instructions unblocks rename", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");

    const driver = createTestDriver();
    const primary = await driver.open(null, {
      name: "win-both",
      cwd: repoDir,
      windows: [{ panes: [{ run: "agent" }] }],
      mode: "window",
      focus: false,
    });
    const extra = await driver.open(null, {
      name: "win-both-2",
      cwd: repoDir,
      windows: [{ panes: [{ run: "shell" }] }],
      mode: "window",
      focus: false,
    });

    const setup = makeContext(root, repoDir, { driverFor: async () => driver });
    const lane = await addTrackedLane(setup.ctx, repoDir, "win-both", "feat/win-both", {
      headless: false,
      session: primary,
      extraWindows: [extra],
    });

    const run = makeContext(root, repoDir, {
      driverFor: async () => driver,
      local: { ...setup.ctx.local, os: "windows" },
    });
    expect(await main(["rename", "win-both", "win-both-next"], run.ctx)).toBe(1);
    expect(run.readStderr()).toContain("lane close win-both");
    expect(run.readStderr()).toContain("extra window");
    expect(run.readStderr()).toContain("'lane close'");

    const closePrimary = makeContext(root, repoDir, {
      driverFor: async () => driver,
      local: { ...setup.ctx.local, os: "windows" },
    });
    expect(await main(["close", "win-both"], closePrimary.ctx)).toBe(0);
    expect(await driver.alive(primary)).toBe(false);
    expect(await driver.alive(extra)).toBe(true);

    const closeExtra = makeContext(root, lane.worktree, {
      driverFor: async () => ({
        ...driver,
        async isCurrent(ref) {
          return ref === extra;
        },
      }),
      local: { ...setup.ctx.local, os: "windows" },
    });
    expect(await main(["close"], closeExtra.ctx)).toBe(0);
    expect(await driver.alive(extra)).toBe(false);

    const retry = makeContext(root, repoDir, {
      driverFor: async () => driver,
      local: { ...setup.ctx.local, os: "windows" },
    });
    expect(await main(["rename", "win-both", "win-both-next"], retry.ctx)).toBe(0);
    expect(existsSync(normalizeGitPath(join(dirname(lane.worktree), "win-both-next")))).toBe(true);
  });

  test("preserves cross-project qualifier in Windows live-session refusal so lane close closes the right project", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const appRepo = await createRepo(root, "app");
    const otherRepo = await createRepo(root, "other");

    const driver = createTestDriver();
    const appSession = await driver.open(null, {
      name: "app-task",
      cwd: appRepo,
      windows: [{ panes: [{ run: "agent" }] }],
      mode: "window",
      focus: false,
    });
    const otherSession = await driver.open(null, {
      name: "other-task",
      cwd: otherRepo,
      windows: [{ panes: [{ run: "agent" }] }],
      mode: "window",
      focus: false,
    });

    const appSetup = makeContext(root, appRepo, { driverFor: async () => driver });
    const appLane = await addTrackedLane(appSetup.ctx, appRepo, "task", "feat/app-task", {
      headless: false,
      session: appSession,
    });
    const otherSetup = makeContext(root, otherRepo, { driverFor: async () => driver });
    await addTrackedLane(otherSetup.ctx, otherRepo, "task", "feat/other-task", {
      headless: false,
      session: otherSession,
    });

    const run = makeContext(root, otherRepo, {
      driverFor: async () => driver,
      local: { ...otherSetup.ctx.local, os: "windows" },
    });
    expect(await main(["rename", "app:task", "next"], run.ctx)).toBe(1);
    expect(run.readStderr()).toContain("lane close app:task");
    expect(run.readStderr()).not.toContain("'lane close task'");

    const closeQualified = makeContext(root, otherRepo, {
      driverFor: async () => driver,
      local: { ...otherSetup.ctx.local, os: "windows" },
    });
    expect(await main(["close", "app:task"], closeQualified.ctx)).toBe(0);
    expect(await driver.alive(appSession)).toBe(false);
    expect(await driver.alive(otherSession)).toBe(true);

    const retry = makeContext(root, otherRepo, {
      driverFor: async () => driver,
      local: { ...otherSetup.ctx.local, os: "windows" },
    });
    expect(await main(["rename", "app:task", "next"], retry.ctx)).toBe(0);
    expect(existsSync(normalizeGitPath(join(dirname(appLane.worktree), "next")))).toBe(true);
  });

  test("renames normally on Windows when session and extra windows are closed", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-rename-")));
    tempDirs.push(root);
    const repoDir = await createRepo(root, "app");

    const driver = createTestDriver();
    const closedPrimary = await driver.open(null, {
      name: "win-closed",
      cwd: repoDir,
      windows: [{ panes: [{ run: "agent" }] }],
      mode: "window",
      focus: false,
    });
    const closedExtra = await driver.open(null, {
      name: "win-closed-2",
      cwd: repoDir,
      windows: [{ panes: [{ run: "shell" }] }],
      mode: "window",
      focus: false,
    });
    await driver.close(closedPrimary);
    await driver.close(closedExtra);

    const setup = makeContext(root, repoDir, { driverFor: async () => driver });
    const lane = await addTrackedLane(setup.ctx, repoDir, "win-closed", "feat/win-closed", {
      headless: false,
      session: closedPrimary,
      extraWindows: [closedExtra],
    });

    const run = makeContext(root, repoDir, {
      driverFor: async () => driver,
      local: {
        ...setup.ctx.local,
        os: "windows",
      },
    });

    const code = await main(["rename", "-b", "win-closed", "win-moved"], run.ctx);
    expect(code).toBe(0);
    expect(run.readStdout()).toBe(
      "✓ Renamed worktree 'win-closed' -> 'win-moved'\n✓ Renamed branch 'feat/win-closed' -> 'win-moved'\n",
    );
    expect(run.readStderr()).toBe("");

    const newPath = normalizeGitPath(join(dirname(lane.worktree), "win-moved"));
    expect(existsSync(lane.worktree)).toBe(false);
    expect(existsSync(newPath)).toBe(true);
    expect(await localBranchExists(setup.ctx.local, repoDir, "feat/win-closed")).toBe(false);
    expect(await localBranchExists(setup.ctx.local, repoDir, "win-moved")).toBe(true);
    expect(driver.calls.rename).toEqual([]);

    const stored = await readLane(setup.ctx.local, newPath);
    expect(stored?.handle).toBe("win-moved");
    expect(stored?.worktree).toBe(newPath);
    expect(stored?.branch).toBe("win-moved");
  });

  test("renames with a live session on macOS and Linux as before", async () => {
    for (const os of /** @type {const} */ (["macos", "linux"])) {
      const root = await realpath(await mkdtemp(join(tmpdir(), `lane-rename-${os}-`)));
      tempDirs.push(root);
      const repoDir = await createRepo(root, "app");

      const driver = createTestDriver();
      const primary = await driver.open(null, {
        name: `${os}-live`,
        cwd: repoDir,
        windows: [{ panes: [{ run: "agent" }] }],
        mode: "window",
        focus: false,
      });

      const setup = makeContext(root, repoDir, { driverFor: async () => driver });
      const lane = await addTrackedLane(setup.ctx, repoDir, `${os}-live`, `feat/${os}-live`, {
        headless: false,
        session: primary,
      });

      const run = makeContext(root, repoDir, {
        driverFor: async () => driver,
        local: {
          ...setup.ctx.local,
          os,
        },
      });

      const code = await main(["rename", "-b", `${os}-live`, `${os}-moved`], run.ctx);
      expect(code).toBe(0);
      expect(run.readStdout()).toBe(
        `✓ Renamed worktree '${os}-live' -> '${os}-moved'\n✓ Renamed branch 'feat/${os}-live' -> '${os}-moved'\n✓ Renamed 1 Rex target\n`,
      );
      expect(run.readStderr()).toBe("");

      const newPath = normalizeGitPath(join(dirname(lane.worktree), `${os}-moved`));
      expect(existsSync(lane.worktree)).toBe(false);
      expect(existsSync(newPath)).toBe(true);
      expect(driver.calls.rename).toEqual([{ session: primary, name: `wr-${os}-moved` }]);
    }
  });
});
