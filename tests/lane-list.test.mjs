import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { main } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import {
  filterLocalRows,
  formatAgentStatus,
  formatCompactAge,
  formatPrStatus,
  formatRemotePlace,
  renderTable,
  visibleWidth,
} from "../plugins/pstack/skills/lane/scripts/lib/commands/list.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { LaneError } from "../plugins/pstack/skills/lane/scripts/lib/errors.mjs";
import { writeLane, writePointer } from "../plugins/pstack/skills/lane/scripts/lib/lanes.mjs";

const FIXED_NOW = new Date("2026-06-01T12:00:00.000Z");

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
 * @param {string} prefix
 * @returns {Promise<string>}
 */
async function makeTempDir(prefix) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

/**
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string}
 */
function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

/**
 * @param {string} root
 * @param {string} name
 * @returns {Promise<string>}
 */
async function createRepo(root, name) {
  const repoDir = join(root, name);
  await mkdir(repoDir, { recursive: true });
  git(repoDir, ["init", "-b", "main"]);
  await writeFile(join(repoDir, "README.md"), `# ${name}\n`, "utf8");
  git(repoDir, ["add", "README.md"]);
  git(repoDir, ["commit", "-m", "initial"]);
  return repoDir;
}

/**
 * @param {string} repoDir
 * @param {string} dirName
 * @param {string} branch
 * @param {{ commitFile?: string }} [opts]
 * @returns {Promise<string>}
 */
async function addWorktree(repoDir, dirName, branch, opts = {}) {
  const wtRoot = `${repoDir}__worktrees`;
  await mkdir(wtRoot, { recursive: true });
  const wtPath = join(wtRoot, dirName);
  git(repoDir, ["worktree", "add", "-b", branch, wtPath, "main"]);
  if (opts.commitFile) {
    await writeFile(join(wtPath, opts.commitFile), "change\n", "utf8");
    git(wtPath, ["add", opts.commitFile]);
    git(wtPath, ["commit", "-m", `add ${opts.commitFile}`]);
  }
  return wtPath;
}

/**
 * @param {{
 *   number: number,
 *   state: "open" | "merged" | "closed",
 *   branch: string,
 *   draft?: boolean,
 *   title?: string,
 * }} spec
 */
function makePrFixture(spec) {
  const stateMap = { open: "OPEN", merged: "MERGED", closed: "CLOSED" };
  /** @type {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Pr} */
  const pr = {
    number: spec.number,
    state: spec.state,
    branch: spec.branch,
    head: `abc000${spec.number}`,
    mergeCommit: spec.state === "merged" ? `def000${spec.number}` : null,
    fork: false,
    base: "main",
    draft: Boolean(spec.draft),
    headOwner: "example-org",
    title: spec.title ?? `PR ${spec.number}`,
    author: "example-dev",
  };
  const ghJson = {
    number: pr.number,
    state: stateMap[pr.state],
    headRefName: pr.branch,
    headRefOid: pr.head,
    mergeCommit: pr.mergeCommit ? { oid: pr.mergeCommit } : null,
    isCrossRepository: pr.fork,
    baseRefName: pr.base,
    isDraft: pr.draft,
    headRepositoryOwner: pr.headOwner ? { login: pr.headOwner } : null,
    title: pr.title,
    author: pr.author ? { login: pr.author } : null,
  };
  return { pr, ghJson };
}

/**
 * @param {{
 *   cwd: string,
 *   stateDir: string,
 *   configDir: string,
 *   driver?: ReturnType<typeof createTestDriver>,
 *   isTTY?: boolean,
 *   now?: () => Date,
 *   configOverrides?: Partial<import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Config>,
 *   configByCwd?: Record<string, Partial<import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Config>>,
 *   ghHandler?: (argv: string[], opts?: { cwd?: string }) => Promise<{ code: number, stdout: string, stderr: string }>,
 *   execWrapper?: (baseExec: import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io["exec"]) => import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io["exec"],
 *   remoteIos?: Record<string, import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io | (() => Promise<never>)>,
 * }} opts
 */
function createTestContext(opts) {
  let out = "";
  let err = "";
  const stdout = {
    isTTY: Boolean(opts.isTTY),
    write(chunk) {
      out += chunk;
    },
  };
  const stderr = {
    isTTY: false,
    write(chunk) {
      err += chunk;
    },
  };

  const base = defaultContext({
    cwd: opts.cwd,
    dirs: { config: opts.configDir, state: opts.stateDir },
    stdout,
    stderr,
    now: opts.now ?? (() => FIXED_NOW),
  });

  let local = opts.ghHandler
    ? {
        ...base.local,
        exec(argv, execOpts) {
          if (argv[0] === "gh") {
            return opts.ghHandler(argv, execOpts);
          }
          return base.local.exec(argv, execOpts);
        },
      }
    : base.local;

  if (opts.execWrapper) {
    const prevExec = local.exec.bind(local);
    local = {
      ...local,
      exec: opts.execWrapper(prevExec),
    };
  }

  const driver = opts.driver ?? createTestDriver({ id: "rex", now: opts.now ?? (() => FIXED_NOW) });

  const ctx = defaultContext({
    cwd: opts.cwd,
    dirs: { config: opts.configDir, state: opts.stateDir },
    stdout,
    stderr,
    now: opts.now ?? (() => FIXED_NOW),
    local,
    driverFor: async () => driver,
    config: async (cfgOpts) => {
      const loaded = await base.config(cfgOpts);
      const cwdKey = /** @type {{ cwd?: string } | undefined} */ (cfgOpts)?.cwd;
      const perCwd =
        cwdKey && opts.configByCwd && Object.hasOwn(opts.configByCwd, cwdKey)
          ? opts.configByCwd[cwdKey]
          : {};
      return { ...loaded, ...(opts.configOverrides ?? {}), ...perCwd };
    },
    ioFor: async (host, mux) => {
      if (host === "local") return local;
      if (opts.remoteIos && Object.hasOwn(opts.remoteIos, host)) {
        const entry = opts.remoteIos[host];
        if (typeof entry === "function") return await entry();
        return entry;
      }
      return base.ioFor(host, mux);
    },
  });

  return {
    ctx,
    driver,
    get stdout() {
      return out;
    },
    get stderr() {
      return err;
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
    epoch: "test-epoch-1",
    extraWindows: [],
    mode: "window",
    target: null,
    parentSession: null,
    headless: false,
    homecoming: null,
    createdAt: "2026-06-01T10:00:00.000Z",
    ...overrides,
  };
}

describe("list pure helpers", () => {
  test("formatCompactAge covers all units", () => {
    expect(formatCompactAge(-5)).toBe("<1m");
    expect(formatCompactAge(0)).toBe("<1m");
    expect(formatCompactAge(59)).toBe("<1m");
    expect(formatCompactAge(60)).toBe("1m");
    expect(formatCompactAge(3599)).toBe("59m");
    expect(formatCompactAge(3600)).toBe("1h");
    expect(formatCompactAge(86399)).toBe("23h");
    expect(formatCompactAge(86400)).toBe("1d");
    expect(formatCompactAge(6 * 86400)).toBe("6d");
    expect(formatCompactAge(7 * 86400)).toBe("1w");
    expect(formatCompactAge(29 * 86400)).toBe("4w");
    expect(formatCompactAge(30 * 86400)).toBe("1mo");
    expect(formatCompactAge(364 * 86400)).toBe("12mo");
    expect(formatCompactAge(365 * 86400)).toBe("1y");
  });

  test("formatPrStatus formats draft, open, merged, closed with fallback and nerdfont", () => {
    expect(formatPrStatus(null, false)).toBe("-");
    expect(formatPrStatus(makePrFixture({ number: 1, state: "open", draft: true, branch: "a" }).pr, false)).toBe(
      "#1 \x1b[90m○\x1b[0m",
    );
    expect(formatPrStatus(makePrFixture({ number: 2, state: "open", branch: "b" }).pr, false)).toBe(
      "#2 \x1b[32m●\x1b[0m",
    );
    expect(formatPrStatus(makePrFixture({ number: 3, state: "merged", branch: "c" }).pr, false)).toBe(
      "#3 \x1b[35m◆\x1b[0m",
    );
    expect(formatPrStatus(makePrFixture({ number: 4, state: "closed", branch: "d" }).pr, false)).toBe(
      "#4 \x1b[31m×\x1b[0m",
    );
    expect(formatPrStatus(makePrFixture({ number: 1, state: "open", draft: true, branch: "a" }).pr, true)).toBe(
      "#1 \x1b[90m\u{f177}\x1b[0m",
    );
    expect(formatPrStatus(makePrFixture({ number: 2, state: "open", branch: "b" }).pr, true)).toBe(
      "#2 \x1b[32m\u{f407}\x1b[0m",
    );
    expect(formatPrStatus(makePrFixture({ number: 3, state: "merged", branch: "c" }).pr, true)).toBe(
      "#3 \x1b[35m\u{f419}\x1b[0m",
    );
    expect(formatPrStatus(makePrFixture({ number: 4, state: "closed", branch: "d" }).pr, true)).toBe(
      "#4 \x1b[31m\u{f406}\x1b[0m",
    );
  });

  test("formatAgentStatus handles empty, TTY icons, piped words, stalled, and counts", () => {
    const cfg = { status_icons: { working: "W", waiting: "Q", done: "D" } };
    expect(formatAgentStatus([], cfg, true)).toBe("-");
    expect(formatAgentStatus(["working"], cfg, true)).toBe("W");
    expect(formatAgentStatus(["waiting"], cfg, true)).toBe("Q");
    expect(formatAgentStatus(["done"], cfg, true)).toBe("D");
    expect(formatAgentStatus(["stalled"], cfg, true)).toBe("stalled");
    expect(formatAgentStatus(["working"], cfg, false)).toBe("working");
    expect(formatAgentStatus(["working", "working"], cfg, true)).toBe("2W");
    expect(formatAgentStatus(["working", "working", "waiting"], cfg, false)).toBe("2working 1waiting");
    expect(formatAgentStatus(["done", "working"], cfg, false)).toBe("1working 1done");
    expect(formatAgentStatus(["stalled", "done", "waiting", "working"], cfg, false)).toBe(
      "1working 1waiting 1done 1stalled",
    );
  });

  test("formatRemotePlace maps homecoming stages and disconnected state", () => {
    expect(
      formatRemotePlace(
        { stage: "merged", head: "a", local: "/x", createdBranch: false, createdOnOrigin: false },
        true,
      ),
    ).toBe("merged, cleanup pending");
    expect(
      formatRemotePlace(
        { stage: "pulled", head: "a", local: "/x", createdBranch: false, createdOnOrigin: false },
        true,
      ),
    ).toBe("pulled, cleanup pending");
    expect(
      formatRemotePlace(
        { stage: "hydrating", head: "a", local: "/x", createdBranch: false, createdOnOrigin: false },
        true,
      ),
    ).toBe("merge in progress");
    expect(
      formatRemotePlace(
        { stage: "conflicted", head: "a", local: "/x", createdBranch: false, createdOnOrigin: false },
        true,
      ),
    ).toBe("merge in progress");
    expect(formatRemotePlace(null, false)).toBe("disconnected");
    expect(formatRemotePlace(null, true)).toBe("");
  });

  test("filterLocalRows applies handle-first precedence and prefers linked worktrees over is_main", () => {
    const rows = [
      { handle: "alpha", branch: "feat/one", is_main: false },
      { handle: "beta", branch: "alpha", is_main: false },
      { handle: "gamma", branch: "feat/three", is_main: false },
    ];
    expect(filterLocalRows(rows, [])).toEqual(rows);
    expect(filterLocalRows(rows, ["alpha"])).toEqual([rows[0]]);
    expect(filterLocalRows(rows, ["feat/three"])).toEqual([rows[2]]);
    expect(filterLocalRows(rows, ["alpha", "feat/three"])).toEqual([rows[0], rows[2]]);
    expect(filterLocalRows(rows, ["nonexistent"])).toEqual([]);

    const withMainCollision = [
      { handle: "repo", branch: "main", is_main: true },
      { handle: "repo", branch: "feat/repo", is_main: false },
    ];
    expect(filterLocalRows(withMainCollision, ["repo"])).toEqual([withMainCollision[1]]);
    expect(filterLocalRows([withMainCollision[0]], ["repo"])).toEqual([withMainCollision[0]]);
  });

  test("visibleWidth treats hourglass and emoji icons as width 2", () => {
    expect(visibleWidth("⏳")).toBe(2);
    expect(visibleWidth("⚠")).toBe(2);
    expect(visibleWidth("⚡")).toBe(2);
    expect(visibleWidth("✅")).toBe(2);
    expect(visibleWidth("❌")).toBe(2);
    expect(visibleWidth("🤖")).toBe(2);
    expect(visibleWidth("\x1b[32m⏳\x1b[0m")).toBe(2);
  });

  test("renderTable strips ANSI when measuring column widths", () => {
    const table = renderTable(
      [
        {
          branch: "main",
          age: "-",
          pr: "#12 \x1b[32m●\x1b[0m",
          agent: "-",
          mux: "-",
          unmerged: "-",
          path: "(here)",
        },
        {
          branch: "feat/x",
          age: "2h",
          pr: "-",
          agent: "working",
          mux: "✓",
          unmerged: "●",
          path: "../repo__worktrees/feat-x",
        },
      ],
      { showProject: false, showPr: true },
    );
    const lines = table.split("\n").slice(0, -1);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe("BRANCH  AGE  PR     AGENT    MUX  UNMERGED  PATH                      ");
    expect(lines[1]).toBe("main    -    #12 \x1b[32m●\x1b[0m  -        -    -         (here)                    ");
    expect(lines[2]).toBe("feat/x  2h   -      working  ✓    ●         ../repo__worktrees/feat-x ");
  });
});

describe("lane list command", () => {
  test("lists main, untracked, and tracked worktrees and supports ls alias", async () => {
    const root = await makeTempDir("lane-list-basic-");
    const repoDir = await createRepo(root, "alpha-repo");
    const untrackedWt = await addWorktree(repoDir, "untracked-wt", "chore/untracked");
    const trackedWt = await addWorktree(repoDir, "feat-x", "feat/x", { commitFile: "x.txt" });

    const trackedStat = await stat(trackedWt);
    const nowForTest =
      trackedStat.birthtimeMs > 0
        ? new Date(Math.floor(trackedStat.birthtimeMs / 1000) * 1000 + 2 * 3600 * 1000)
        : FIXED_NOW;

    const driver = createTestDriver({ id: "rex", now: () => nowForTest });
    const session = await driver.open(null, {
      name: "wr-feat-x",
      cwd: trackedWt,
      windows: [{ panes: [{ run: "agent", agent: true }] }],
      mode: "window",
      focus: false,
    });
    driver.setStatus(session, { state: "working", now: nowForTest.toISOString() });

    const t1 = createTestContext({
      cwd: repoDir,
      stateDir: join(root, "state"),
      configDir: join(root, "config"),
      driver,
      now: () => nowForTest,
    });
    await writeLane(
      t1.ctx.local,
      makeLane({
        handle: "feat-x",
        project: "alpha-repo",
        worktree: trackedWt,
        branch: "feat/x",
        session,
        createdAt: "2026-06-01T10:00:00.000Z",
      }),
    );

    const code = await main(["list"], t1.ctx);
    expect(code).toBe(0);
    expect(t1.stderr).toBe("");
    const lines = t1.stdout.trimEnd().split("\n");
    expect(lines[0].trimEnd()).toMatch(/^BRANCH\s+AGE\s+AGENT\s+MUX\s+UNMERGED\s+PATH$/);
    expect(lines.some((l) => l.includes("main") && l.includes("(here)"))).toBe(true);
    expect(lines.some((l) => l.includes("chore/untracked") && l.includes(basename(untrackedWt)))).toBe(true);
    expect(
      lines.some((l) => l.includes("feat/x") && l.includes("2h") && l.includes("working") && l.includes("✓") && l.includes("●")),
    ).toBe(true);

    const t2 = createTestContext({
      cwd: repoDir,
      stateDir: join(root, "state"),
      configDir: join(root, "config"),
      driver,
      now: () => nowForTest,
    });
    expect(await main(["ls"], t2.ctx)).toBe(0);
    expect(t2.stdout).toBe(t1.stdout);
  });

  test("outputs exact JsonWorktree shape with --json", async () => {
    const root = await makeTempDir("lane-list-json-");
    const repoDir = await createRepo(root, "demo-repo");
    const featWt = await addWorktree(repoDir, "feat-json", "feat/json");
    await writeFile(join(featWt, "dirty.txt"), "uncommitted\n", "utf8");

    const driver = createTestDriver({ id: "rex", now: () => FIXED_NOW });
    const session = await driver.open(null, {
      name: "wr-feat-json",
      cwd: featWt,
      windows: [{ panes: [{ run: "agent", agent: true }] }],
      mode: "session",
      focus: false,
    });
    driver.setStatus(session, { state: "done", now: FIXED_NOW.toISOString() });

    const t = createTestContext({
      cwd: repoDir,
      stateDir: join(root, "state"),
      configDir: join(root, "config"),
      driver,
    });
    await writeLane(
      t.ctx.local,
      makeLane({
        handle: "feat-json",
        project: "demo-repo",
        worktree: featWt,
        branch: "feat/json",
        mode: "session",
        session,
        createdAt: "2026-06-01T11:00:00.000Z",
      }),
    );

    expect(await main(["list", "--json"], t.ctx)).toBe(0);
    const parsed = JSON.parse(t.stdout);
    expect(parsed).toHaveLength(2);

    const mainEntry = parsed.find((e) => e.is_main);
    expect(mainEntry.created_at === null || Number.isInteger(mainEntry.created_at)).toBe(true);
    expect({ ...mainEntry, created_at: null }).toEqual({
      project: "demo-repo",
      project_path: repoDir,
      handle: "demo-repo",
      branch: "main",
      path: repoDir,
      is_main: true,
      mode: "window",
      has_uncommitted_changes: false,
      is_open: false,
      agent_statuses: [],
      created_at: null,
    });
    expect(Object.hasOwn(mainEntry, "remote")).toBe(false);

    const featStat = await stat(featWt);
    const expectedCreatedAt =
      featStat.birthtimeMs > 0
        ? Math.floor(featStat.birthtimeMs / 1000)
        : Math.floor(Date.parse("2026-06-01T11:00:00.000Z") / 1000);

    const featEntry = parsed.find((e) => e.handle === "feat-json");
    expect(featEntry).toEqual({
      project: "demo-repo",
      project_path: repoDir,
      handle: "feat-json",
      branch: "feat/json",
      path: featWt,
      is_main: false,
      mode: "session",
      has_uncommitted_changes: true,
      is_open: true,
      agent_statuses: ["done"],
      created_at: expectedCreatedAt,
    });
    expect(Object.hasOwn(featEntry, "remote")).toBe(false);
  });

  test("--pr batches a single gh call per repo, handles all PR states, nerdfont, --json skip, and gh error fallback", async () => {
    const root = await makeTempDir("lane-list-pr-");
    const repoDir = await createRepo(root, "pr-repo");
    await addWorktree(repoDir, "wt-draft", "feat/draft");
    await addWorktree(repoDir, "wt-open", "feat/open");
    await addWorktree(repoDir, "wt-merged", "feat/merged");
    await addWorktree(repoDir, "wt-closed", "feat/closed");

    const fixtures = [
      makePrFixture({ number: 10, state: "open", draft: true, branch: "feat/draft" }).ghJson,
      makePrFixture({ number: 11, state: "open", branch: "feat/open" }).ghJson,
      makePrFixture({ number: 12, state: "merged", branch: "feat/merged" }).ghJson,
      makePrFixture({ number: 13, state: "closed", branch: "feat/closed" }).ghJson,
    ];

    let ghCalls = 0;
    const ghHandler = async () => {
      ghCalls += 1;
      return { code: 0, stdout: JSON.stringify(fixtures), stderr: "" };
    };

    const tFallback = createTestContext({
      cwd: repoDir,
      stateDir: join(root, "state"),
      configDir: join(root, "config"),
      configOverrides: { nerdfont: false },
      ghHandler,
    });
    expect(await main(["list", "--pr"], tFallback.ctx)).toBe(0);
    expect(ghCalls).toBe(1);
    expect(tFallback.stdout).toContain("#10 \x1b[90m○\x1b[0m");
    expect(tFallback.stdout).toContain("#11 \x1b[32m●\x1b[0m");
    expect(tFallback.stdout).toContain("#12 \x1b[35m◆\x1b[0m");
    expect(tFallback.stdout).toContain("#13 \x1b[31m×\x1b[0m");

    const tNerd = createTestContext({
      cwd: repoDir,
      stateDir: join(root, "state"),
      configDir: join(root, "config"),
      configOverrides: { nerdfont: true },
      ghHandler,
    });
    expect(await main(["list", "--pr"], tNerd.ctx)).toBe(0);
    expect(tNerd.stdout).toContain("#10 \x1b[90m\u{f177}\x1b[0m");
    expect(tNerd.stdout).toContain("#11 \x1b[32m\u{f407}\x1b[0m");
    expect(tNerd.stdout).toContain("#12 \x1b[35m\u{f419}\x1b[0m");
    expect(tNerd.stdout).toContain("#13 \x1b[31m\u{f406}\x1b[0m");

    let jsonGhCalls = 0;
    const tJson = createTestContext({
      cwd: repoDir,
      stateDir: join(root, "state"),
      configDir: join(root, "config"),
      ghHandler: async () => {
        jsonGhCalls += 1;
        return { code: 0, stdout: "[]", stderr: "" };
      },
    });
    expect(await main(["list", "--pr", "--json"], tJson.ctx)).toBe(0);
    expect(jsonGhCalls).toBe(0);

    const tErr = createTestContext({
      cwd: repoDir,
      stateDir: join(root, "state"),
      configDir: join(root, "config"),
      ghHandler: async () => ({ code: 127, stdout: "", stderr: "gh: not found" }),
    });
    expect(await main(["list", "--pr"], tErr.ctx)).toBe(0);
    expect(tErr.stdout).toContain("PR");
    expect(tErr.stdout).not.toContain("#10");
  });

  test("--all lists worktrees across two local repos with PROJECT column", async () => {
    const root = await makeTempDir("lane-list-all-");
    const repoOne = await createRepo(root, "repo-one");
    const repoTwo = await createRepo(root, "repo-two");
    const wtOne = await addWorktree(repoOne, "one-feat", "feat/one");
    const wtTwo = await addWorktree(repoTwo, "two-feat", "feat/two");

    const stateDir = join(root, "state");
    const configDir = join(root, "config");
    const t = createTestContext({ cwd: repoOne, stateDir, configDir });

    const laneOne = makeLane({
      handle: "one-feat",
      project: "org/repo-one",
      worktree: wtOne,
      branch: "feat/one",
    });
    const laneTwo = makeLane({
      handle: "two-feat",
      project: "org/repo-two",
      worktree: wtTwo,
      branch: "feat/two",
    });
    await writeLane(t.ctx.local, laneOne);
    await writeLane(t.ctx.local, laneTwo);
    await writePointer(t.ctx, laneOne);
    await writePointer(t.ctx, laneTwo);

    expect(await main(["list", "--all"], t.ctx)).toBe(0);
    const lines = t.stdout.trimEnd().split("\n");
    expect(lines[0].trimEnd()).toMatch(/^PROJECT\s+BRANCH\s+AGE\s+AGENT\s+MUX\s+UNMERGED\s+PATH$/);
    expect(t.stdout).toContain("repo-one");
    expect(t.stdout).toContain("repo-two");
    expect(t.stdout).not.toContain("org/repo-one");
    expect(t.stdout).toContain("feat/one");
    expect(t.stdout).toContain("feat/two");
  });

  test("[FILTER] applies handle-first precedence, branch fallback, and empty output", async () => {
    const root = await makeTempDir("lane-list-filter-");
    const repoDir = await createRepo(root, "filter-repo");
    const wtA = await addWorktree(repoDir, "shared-name", "feat/other");
    const wtB = await addWorktree(repoDir, "second-wt", "shared-name");

    const stateDir = join(root, "state");
    const configDir = join(root, "config");
    const tSetup = createTestContext({ cwd: repoDir, stateDir, configDir });
    await writeLane(
      tSetup.ctx.local,
      makeLane({ handle: "shared-name", project: "filter-repo", worktree: wtA, branch: "feat/other" }),
    );
    await writeLane(
      tSetup.ctx.local,
      makeLane({ handle: "second-wt", project: "filter-repo", worktree: wtB, branch: "shared-name" }),
    );

    const tHandle = createTestContext({ cwd: repoDir, stateDir, configDir });
    expect(await main(["list", "--json", "shared-name"], tHandle.ctx)).toBe(0);
    const handleRows = JSON.parse(tHandle.stdout);
    expect(handleRows).toHaveLength(1);
    expect(handleRows[0].handle).toBe("shared-name");
    expect(handleRows[0].branch).toBe("feat/other");

    const tBranch = createTestContext({ cwd: repoDir, stateDir, configDir });
    expect(await main(["list", "--json", "feat/other"], tBranch.ctx)).toBe(0);
    const branchRows = JSON.parse(tBranch.stdout);
    expect(branchRows).toHaveLength(1);
    expect(branchRows[0].handle).toBe("shared-name");

    const tEmptyText = createTestContext({ cwd: repoDir, stateDir, configDir });
    expect(await main(["list", "does-not-exist"], tEmptyText.ctx)).toBe(0);
    expect(tEmptyText.stdout).toBe("No worktrees found\n");

    const tEmptyJson = createTestContext({ cwd: repoDir, stateDir, configDir });
    expect(await main(["list", "--json", "does-not-exist"], tEmptyJson.ctx)).toBe(0);
    expect(tEmptyJson.stdout).toBe("[]\n");
  });

  test("TTY uses status_icons while piped output uses words; extraWindows keep is_open true; statusMany batches; null status shows -", async () => {
    const root = await makeTempDir("lane-list-mux-");
    const repoDir = await createRepo(root, "mux-repo");
    const wtActive = await addWorktree(repoDir, "active-lane", "feat/active");
    const wtExtra = await addWorktree(repoDir, "extra-lane", "feat/extra");
    const wtNull = await addWorktree(repoDir, "null-lane", "feat/null");

    const nullStat = await stat(wtNull);
    const nowForMux =
      nullStat.birthtimeMs > 0
        ? new Date(Math.floor(nullStat.birthtimeMs / 1000) * 1000 + 2 * 3600 * 1000)
        : FIXED_NOW;

    const driver = createTestDriver({ id: "rex", statusMany: true, now: () => nowForMux });
    const sActive = await driver.open(null, {
      name: "wr-active",
      cwd: wtActive,
      windows: [{ panes: [{ run: "agent", agent: true }] }],
      mode: "window",
      focus: false,
    });
    driver.setStatus(sActive, { state: "blocked", now: nowForMux.toISOString() });

    const sClosed = await driver.open(null, {
      name: "wr-closed",
      cwd: wtExtra,
      windows: [{ panes: [{ run: "agent", agent: true }] }],
      mode: "window",
      focus: false,
    });
    await driver.close(sClosed);
    const sExtra = await driver.open(null, {
      name: "wr-extra-win",
      cwd: wtExtra,
      windows: [{ panes: [{ run: "agent", agent: true }] }],
      mode: "window",
      focus: false,
    });
    driver.setStatus(sExtra, { state: "working", now: nowForMux.toISOString() });

    const sNull = await driver.open(null, {
      name: "wr-null",
      cwd: wtNull,
      windows: [{ panes: [{ run: "agent", agent: true }] }],
      mode: "window",
      focus: false,
    });
    driver.setStatus(sNull, null);

    const stateDir = join(root, "state");
    const configDir = join(root, "config");
    const tTty = createTestContext({
      cwd: repoDir,
      stateDir,
      configDir,
      driver,
      now: () => nowForMux,
      isTTY: true,
      configOverrides: { status_icons: { working: "WRK", waiting: "WAT", done: "DON" } },
    });

    await writeLane(
      tTty.ctx.local,
      makeLane({ handle: "active-lane", project: "mux-repo", worktree: wtActive, branch: "feat/active", session: sActive }),
    );
    await writeLane(
      tTty.ctx.local,
      makeLane({
        handle: "extra-lane",
        project: "mux-repo",
        worktree: wtExtra,
        branch: "feat/extra",
        session: sClosed,
        extraWindows: [sExtra],
      }),
    );
    await writeLane(
      tTty.ctx.local,
      makeLane({ handle: "null-lane", project: "mux-repo", worktree: wtNull, branch: "feat/null", session: sNull }),
    );

    expect(await main(["list"], tTty.ctx)).toBe(0);
    expect(driver.calls.statusMany).toHaveLength(1);
    expect(driver.calls.status).toHaveLength(0);
    expect(tTty.stdout).toContain("WAT");
    expect(tTty.stdout).toContain("WRK");
    const nullLine = tTty.stdout.split("\n").find((l) => l.includes("feat/null"));
    expect(nullLine).toBeDefined();
    expect(nullLine).toMatch(/feat\/null\s+2h\s+-\s+✓/);

    const tPiped = createTestContext({
      cwd: repoDir,
      stateDir,
      configDir,
      driver,
      now: () => nowForMux,
      isTTY: false,
    });
    expect(await main(["list"], tPiped.ctx)).toBe(0);
    expect(tPiped.stdout).toContain("waiting");
    expect(tPiped.stdout).toContain("working");

    const tJson = createTestContext({
      cwd: repoDir,
      stateDir,
      configDir,
      driver,
      now: () => nowForMux,
    });
    expect(await main(["list", "--json"], tJson.ctx)).toBe(0);
    const jsonRows = JSON.parse(tJson.stdout);
    expect(jsonRows.find((r) => r.handle === "extra-lane").is_open).toBe(true);
    expect(jsonRows.find((r) => r.handle === "null-lane").agent_statuses).toEqual([]);
  });

  test("renders remote rows with homecoming stages and disconnected host state", async () => {
    const root = await makeTempDir("lane-list-remote-");
    const repoDir = await createRepo(root, "remote-repo");
    const remoteRepoDir = await createRepo(root, "remote-host-repo");

    const stages = [
      { handle: "rem-merged", branch: "feat/merged", stage: "merged", expected: "merged, cleanup pending" },
      { handle: "rem-pulled", branch: "feat/pulled", stage: "pulled", expected: "pulled, cleanup pending" },
      { handle: "rem-hydrating", branch: "feat/hydrating", stage: "hydrating", expected: "merge in progress" },
      { handle: "rem-conflicted", branch: "feat/conflicted", stage: "conflicted", expected: "merge in progress" },
    ];

    const driver = createTestDriver({ id: "rex", now: () => FIXED_NOW });
    const stateDir = join(root, "state");
    const configDir = join(root, "config");

    const baseCtx = defaultContext({
      cwd: repoDir,
      dirs: { config: configDir, state: stateDir },
    });

    const t = createTestContext({
      cwd: repoDir,
      stateDir,
      configDir,
      driver,
      remoteIos: {
        box1: baseCtx.local,
      },
      ghHandler: async () => ({ code: 0, stdout: "[]", stderr: "" }),
    });

    for (const s of stages) {
      const wt = await addWorktree(remoteRepoDir, s.handle, s.branch);
      const lane = makeLane({
        handle: s.handle,
        project: "remote-repo",
        host: "box1",
        worktree: wt,
        branch: s.branch,
        mode: "session",
        homecoming: {
          stage: /** @type {"merged" | "pulled" | "hydrating" | "conflicted"} */ (s.stage),
          head: "abc123",
          local: join(repoDir, s.handle),
          createdBranch: false,
          createdOnOrigin: false,
        },
      });
      await writeLane(baseCtx.local, lane);
      await writePointer(t.ctx, lane);
    }

    const discWt = await addWorktree(remoteRepoDir, "rem-disc", "feat/disc");
    const discSession = await driver.open("box1", {
      name: "wr-rem-disc",
      cwd: discWt,
      windows: [{ panes: [{ run: "agent", agent: true }] }],
      mode: "session",
      focus: false,
    });
    const discLane = makeLane({
      handle: "rem-disc",
      project: "remote-repo",
      host: "box1",
      worktree: discWt,
      branch: "feat/disc",
      mode: "session",
      session: discSession,
    });
    await writeLane(baseCtx.local, discLane);
    await writePointer(t.ctx, discLane);
    driver.setUnreachable("box1", true);

    expect(await main(["list", "--pr"], t.ctx)).toBe(0);
    for (const s of stages) {
      expect(t.stdout).toContain(`remote:box1 (${s.expected})`);
    }
    const discLine = t.stdout.split("\n").find((l) => l.includes("feat/disc"));
    expect(discLine).toBeDefined();
    expect(discLine).toContain("?");
    expect(discLine).toContain("remote:box1 (disconnected)");

    const tJson = createTestContext({
      cwd: repoDir,
      stateDir,
      configDir,
      driver,
      remoteIos: { box1: baseCtx.local },
    });
    expect(await main(["list", "--json"], tJson.ctx)).toBe(0);
    const entries = JSON.parse(tJson.stdout);
    const remDisc = entries.find((e) => e.handle === "rem-disc");
    expect(remDisc.remote).toBe("box1");
    expect(remDisc.is_main).toBe(false);
    expect(remDisc.mode).toBe("session");
    expect(remDisc.is_open).toBeNull();
    expect(remDisc.project_path).toBe(repoDir);
  });

  test("returns exit code 1 outside a git repository without --all", async () => {
    const dir = await makeTempDir("lane-list-nogit-");
    const t = createTestContext({
      cwd: dir,
      stateDir: join(dir, "state"),
      configDir: join(dir, "config"),
    });
    const code = await main(["list"], t.ctx);
    expect(code).toBe(1);
    expect(t.stderr).toContain("Error:");
  });

  test("synthesizes disconnected remote rows from pointers when ioFor(host) throws", async () => {
    const root = await makeTempDir("lane-list-unreach-");
    const repoDir = await createRepo(root, "local-repo");
    const stateDir = join(root, "state");
    const configDir = join(root, "config");

    const tSetup = createTestContext({ cwd: repoDir, stateDir, configDir });
    await writePointer(
      tSetup.ctx,
      makeLane({
        handle: "down-lane",
        project: "local-repo",
        host: "box-down",
        worktree: "/remote/local-repo__worktrees/down-lane",
        branch: "feat/down",
        mode: "session",
      }),
    );
    await writePointer(
      tSetup.ctx,
      makeLane({
        handle: "other-proj-lane",
        project: "other-repo",
        host: "box-down",
        worktree: "/remote/other-repo__worktrees/other-proj-lane",
        branch: "feat/other",
        mode: "session",
      }),
    );
    const forgottenPath = join(stateDir, "pointers", "forgotten-ptr.json");
    await writeFile(
      forgottenPath,
      JSON.stringify({
        handle: "forgotten-lane",
        project: "local-repo",
        host: "box-down",
        mux: "rex",
        worktree: "/remote/local-repo__worktrees/forgotten-lane",
        forgotten: true,
      }),
      "utf8",
    );

    const throwIo = async () => {
      throw new LaneError("error", "ssh: host box-down unreachable");
    };

    const tText = createTestContext({
      cwd: repoDir,
      stateDir,
      configDir,
      remoteIos: { "box-down": throwIo },
    });
    expect(await main(["list"], tText.ctx)).toBe(0);
    const downLine = tText.stdout.split("\n").find((l) => l.includes("feat/down"));
    expect(downLine).toBeDefined();
    expect(downLine).toContain("?");
    expect(downLine).toContain("remote:box-down (disconnected)");
    expect(tText.stdout).not.toContain("forgotten-lane");
    expect(tText.stdout).not.toContain("feat/other");

    const tJson = createTestContext({
      cwd: repoDir,
      stateDir,
      configDir,
      remoteIos: { "box-down": throwIo },
    });
    expect(await main(["list", "--json"], tJson.ctx)).toBe(0);
    const entries = JSON.parse(tJson.stdout);
    const downEntry = entries.find((e) => e.handle === "down-lane");
    expect(downEntry).toEqual({
      project: "local-repo",
      project_path: repoDir,
      handle: "down-lane",
      branch: "feat/down",
      path: "/remote/local-repo__worktrees/down-lane",
      is_main: false,
      mode: "session",
      has_uncommitted_changes: false,
      is_open: null,
      agent_statuses: [],
      created_at: null,
      remote: "box-down",
    });

    const tAll = createTestContext({
      cwd: repoDir,
      stateDir,
      configDir,
      remoteIos: { "box-down": throwIo },
    });
    expect(await main(["list", "--all", "--json"], tAll.ctx)).toBe(0);
    const allEntries = JSON.parse(tAll.stdout);
    expect(allEntries.some((e) => e.handle === "down-lane")).toBe(true);
    expect(allEntries.some((e) => e.handle === "other-proj-lane")).toBe(true);
    expect(allEntries.some((e) => e.handle === "forgotten-lane")).toBe(false);
  });

  test("marks reachable remote lanes unmerged without origin and skips dirty status during homecoming", async () => {
    const root = await makeTempDir("lane-list-rem-git-");
    const repoDir = await createRepo(root, "rem-git-repo");
    const remoteRepoDir = await createRepo(root, "remote-host-repo");

    const dirtyWt = await addWorktree(remoteRepoDir, "rem-dirty", "feat/rem-dirty", {
      commitFile: "remote-change.txt",
    });
    await writeFile(join(dirtyWt, "uncommitted.txt"), "wip\n", "utf8");

    const homecomingWt = await addWorktree(remoteRepoDir, "rem-hc", "feat/rem-hc", {
      commitFile: "hc-change.txt",
    });
    await writeFile(join(homecomingWt, "hc-wip.txt"), "wip\n", "utf8");

    const stateDir = join(root, "state");
    const configDir = join(root, "config");
    const baseCtx = defaultContext({ cwd: repoDir, dirs: { config: configDir, state: stateDir } });

    const dirtyLane = makeLane({
      handle: "rem-dirty",
      project: "rem-git-repo",
      host: "box1",
      worktree: dirtyWt,
      branch: "feat/rem-dirty",
      base: "main",
      mode: "session",
    });
    const hcLane = makeLane({
      handle: "rem-hc",
      project: "rem-git-repo",
      host: "box1",
      worktree: homecomingWt,
      branch: "feat/rem-hc",
      base: "main",
      mode: "session",
      homecoming: {
        stage: "merged",
        head: "abc123",
        local: join(repoDir, "rem-hc"),
        createdBranch: false,
        createdOnOrigin: false,
      },
    });
    await writeLane(baseCtx.local, dirtyLane);
    await writeLane(baseCtx.local, hcLane);
    await writePointer(baseCtx, dirtyLane);
    await writePointer(baseCtx, hcLane);

    const tText = createTestContext({
      cwd: repoDir,
      stateDir,
      configDir,
      remoteIos: { box1: baseCtx.local },
    });
    expect(await main(["list"], tText.ctx)).toBe(0);
    const dirtyLine = tText.stdout.split("\n").find((l) => l.includes("feat/rem-dirty"));
    expect(dirtyLine).toBeDefined();
    expect(dirtyLine).toContain("●");
    const hcLine = tText.stdout.split("\n").find((l) => l.includes("feat/rem-hc"));
    expect(hcLine).toBeDefined();
    expect(hcLine).toContain("●");

    const tJson = createTestContext({
      cwd: repoDir,
      stateDir,
      configDir,
      remoteIos: { box1: baseCtx.local },
    });
    expect(await main(["list", "--json"], tJson.ctx)).toBe(0);
    const entries = JSON.parse(tJson.stdout);
    expect(entries.find((e) => e.handle === "rem-dirty").has_uncommitted_changes).toBe(true);
    expect(entries.find((e) => e.handle === "rem-hc").has_uncommitted_changes).toBe(false);
  });

  test("list --all loads per-repo config and excludes untracked cwd", async () => {
    const root = await makeTempDir("lane-list-all-cfg-");
    const untrackedCwd = await createRepo(root, "untracked-cwd");
    const repoA = await createRepo(root, "repo-a");
    const repoB = await createRepo(root, "repo-b");
    git(repoB, ["checkout", "-b", "trunk"]);
    await writeFile(join(repoB, "trunk.txt"), "trunk\n", "utf8");
    git(repoB, ["add", "trunk.txt"]);
    git(repoB, ["commit", "-m", "trunk commit"]);

    const wtA = await addWorktree(repoA, "feat-a", "feat/a", { commitFile: "a.txt" });
    const wtBRoot = `${repoB}__worktrees`;
    await mkdir(wtBRoot, { recursive: true });
    const wtB = join(wtBRoot, "feat-b");
    git(repoB, ["worktree", "add", "-b", "feat/b", wtB, "trunk"]);

    const stateDir = join(root, "state");
    const configDir = join(root, "config");
    const tSetup = createTestContext({ cwd: untrackedCwd, stateDir, configDir });
    const laneA = makeLane({ handle: "feat-a", project: "repo-a", worktree: wtA, branch: "feat/a" });
    const laneB = makeLane({
      handle: "feat-b",
      project: "repo-b",
      worktree: wtB,
      branch: "feat/b",
      base: "trunk",
    });
    await writeLane(tSetup.ctx.local, laneA);
    await writeLane(tSetup.ctx.local, laneB);
    await writePointer(tSetup.ctx, laneA);
    await writePointer(tSetup.ctx, laneB);

    const tAll = createTestContext({
      cwd: untrackedCwd,
      stateDir,
      configDir,
      configByCwd: {
        [repoA]: { main_branch: "main" },
        [repoB]: { main_branch: "trunk" },
      },
    });
    expect(await main(["list", "--all"], tAll.ctx)).toBe(0);
    expect(tAll.stdout).not.toContain("untracked-cwd");
    expect(tAll.stdout).toContain("repo-a");
    expect(tAll.stdout).toContain("repo-b");
    const featBLine = tAll.stdout.split("\n").find((l) => l.includes("feat/b"));
    expect(featBLine).toBeDefined();
    expect(featBLine).not.toContain("●");
    const featALine = tAll.stdout.split("\n").find((l) => l.includes("feat/a"));
    expect(featALine).toBeDefined();
    expect(featALine).toContain("●");
  });

  test("applies filter precedence per repository and independently for remote rows", async () => {
    const root = await makeTempDir("lane-list-per-repo-filter-");
    const repoA = await createRepo(root, "repo-a");
    const repoB = await createRepo(root, "repo-b");
    const remoteRepo = await createRepo(root, "remote-repo");

    const wtA = await addWorktree(repoA, "shared", "feat/only-a");
    const wtB = await addWorktree(repoB, "other-b", "shared");
    const wtRem = await addWorktree(remoteRepo, "rem-other", "shared");

    const stateDir = join(root, "state");
    const configDir = join(root, "config");
    const baseCtx = defaultContext({ cwd: repoA, dirs: { config: configDir, state: stateDir } });

    const laneA = makeLane({ handle: "shared", project: "repo-a", worktree: wtA, branch: "feat/only-a" });
    const laneB = makeLane({ handle: "other-b", project: "repo-b", worktree: wtB, branch: "shared" });
    const laneRem = makeLane({
      handle: "rem-other",
      project: "remote-repo",
      host: "box1",
      worktree: wtRem,
      branch: "shared",
      mode: "session",
    });
    await writeLane(baseCtx.local, laneA);
    await writeLane(baseCtx.local, laneB);
    await writeLane(baseCtx.local, laneRem);
    await writePointer(baseCtx, laneA);
    await writePointer(baseCtx, laneB);
    await writePointer(baseCtx, laneRem);

    const t = createTestContext({
      cwd: repoA,
      stateDir,
      configDir,
      remoteIos: { box1: baseCtx.local },
    });
    expect(await main(["list", "--all", "--json", "shared"], t.ctx)).toBe(0);
    const entries = JSON.parse(t.stdout);
    const handles = entries.map((e) => e.handle).sort();
    expect(handles).toEqual(["other-b", "rem-other", "shared"]);
  });

  test("treats isClean failure conservatively as has_uncommitted_changes: true", async () => {
    const root = await makeTempDir("lane-list-clean-err-");
    const repoDir = await createRepo(root, "clean-err-repo");
    const wt = await addWorktree(repoDir, "wt-err", "feat/err");

    const t = createTestContext({
      cwd: repoDir,
      stateDir: join(root, "state"),
      configDir: join(root, "config"),
      execWrapper: (baseExec) => async (argv, opts) => {
        if (argv[0] === "git" && argv.includes("status") && argv.includes(wt)) {
          throw new LaneError("error", "git status failed");
        }
        return baseExec(argv, opts);
      },
    });
    expect(await main(["list", "--json"], t.ctx)).toBe(0);
    const entries = JSON.parse(t.stdout);
    expect(entries.find((e) => e.handle === "wt-err").has_uncommitted_changes).toBe(true);
    expect(entries.find((e) => e.is_main).has_uncommitted_changes).toBe(false);
  });

  test("marks main worktree unmerged when checked out on a non-default branch", async () => {
    const root = await makeTempDir("lane-list-main-unmerged-");
    const repoDir = await createRepo(root, "main-unmerged-repo");
    git(repoDir, ["checkout", "-b", "feat/on-main-wt"]);
    await writeFile(join(repoDir, "main-wt.txt"), "ahead\n", "utf8");
    git(repoDir, ["add", "main-wt.txt"]);
    git(repoDir, ["commit", "-m", "commit on main wt"]);

    const t = createTestContext({
      cwd: repoDir,
      stateDir: join(root, "state"),
      configDir: join(root, "config"),
      configOverrides: { main_branch: "main" },
    });
    expect(await main(["list"], t.ctx)).toBe(0);
    const line = t.stdout.split("\n").find((l) => l.includes("feat/on-main-wt"));
    expect(line).toBeDefined();
    expect(line).toContain("●");
  });

  test("indexPrsByBranch keeps the later PR entry for the same branch", async () => {
    const root = await makeTempDir("lane-list-pr-later-");
    const repoDir = await createRepo(root, "pr-later-repo");
    await addWorktree(repoDir, "wt-dup", "feat/dup");

    const fixtures = [
      makePrFixture({ number: 20, state: "open", branch: "feat/dup" }).ghJson,
      makePrFixture({ number: 21, state: "merged", branch: "feat/dup" }).ghJson,
    ];
    const t = createTestContext({
      cwd: repoDir,
      stateDir: join(root, "state"),
      configDir: join(root, "config"),
      ghHandler: async () => ({ code: 0, stdout: JSON.stringify(fixtures), stderr: "" }),
    });
    expect(await main(["list", "--pr"], t.ctx)).toBe(0);
    expect(t.stdout).toContain("#21");
    expect(t.stdout).not.toContain("#20");
  });

  test("list --all --json preserves project_path on current repo's remote row when repo has no tracked local lanes", async () => {
    const root = await makeTempDir("lane-list-all-cwd-remote-");
    const localRepo = await createRepo(root, "cwd-app");
    git(localRepo, ["remote", "add", "origin", "https://github.com/acme/cwd-app.git"]);
    const remoteRepo = await createRepo(root, "remote-cwd-app");
    const remoteWt = await addWorktree(remoteRepo, "rem-only", "feat/rem-only");

    const stateDir = join(root, "state");
    const configDir = join(root, "config");
    const base = createTestContext({ cwd: localRepo, stateDir, configDir });
    const remoteLane = makeLane({
      handle: "rem-only",
      project: "acme/cwd-app",
      host: "box-1",
      worktree: remoteWt,
      branch: "feat/rem-only",
    });
    await writeLane(base.ctx.local, remoteLane);
    await writePointer(base.ctx, remoteLane);

    const t = createTestContext({
      cwd: localRepo,
      stateDir,
      configDir,
      remoteIos: { "box-1": base.ctx.local },
    });
    expect(await main(["list", "--all", "--json"], t.ctx)).toBe(0);
    const parsed = JSON.parse(t.stdout);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].remote).toBe("box-1");
    expect(parsed[0].project).toBe("cwd-app");
    expect(parsed[0].project_path).toBe(localRepo);
  });

  test("reachable remote UNMERGED checks live remote HEAD after switching branches", async () => {
    const root = await makeTempDir("lane-list-remote-head-");
    const localRepo = await createRepo(root, "local-app");
    git(localRepo, ["remote", "add", "origin", "https://github.com/acme/local-app.git"]);
    const remoteRepo = await createRepo(root, "remote-app");
    const remoteWt = await addWorktree(remoteRepo, "rem-sw", "feat/orig");
    git(remoteWt, ["checkout", "-b", "feat/switched"]);
    await writeFile(join(remoteWt, "ahead.txt"), "new work\n", "utf8");
    git(remoteWt, ["add", "ahead.txt"]);
    git(remoteWt, ["commit", "-m", "work on switched branch"]);

    const stateDir = join(root, "state");
    const configDir = join(root, "config");
    const base = createTestContext({ cwd: localRepo, stateDir, configDir });
    const remoteLane = makeLane({
      handle: "rem-sw",
      project: "acme/local-app",
      host: "box-1",
      worktree: remoteWt,
      branch: "feat/orig",
      base: "main",
    });
    await writeLane(base.ctx.local, remoteLane);
    await writePointer(base.ctx, remoteLane);

    const t = createTestContext({
      cwd: localRepo,
      stateDir,
      configDir,
      remoteIos: { "box-1": base.ctx.local },
    });
    expect(await main(["list"], t.ctx)).toBe(0);
    const line = t.stdout.split("\n").find((l) => l.includes("remote:box-1"));
    expect(line).toBeDefined();
    expect(line).toContain("●");
  });

  test("list --all rethrows LaneError from malformed per-repo .lane.yaml and visibleWidth keeps width-1 media symbols", async () => {
    expect(visibleWidth("\u23f8")).toBe(1);
    expect(visibleWidth("\u23f9")).toBe(1);
    expect(visibleWidth("\u23fa")).toBe(1);
    expect(visibleWidth("\u23f0")).toBe(2);
    expect(visibleWidth("\u23f3")).toBe(2);

    const root = await makeTempDir("lane-list-all-bad-cfg-");
    const repoA = await createRepo(root, "bad-cfg-repo");
    const wtA = await addWorktree(repoA, "wt-bad", "feat/bad");
    const stateDir = join(root, "state");
    const configDir = join(root, "config");
    const setup = createTestContext({ cwd: repoA, stateDir, configDir });
    const laneA = makeLane({
      handle: "wt-bad",
      project: "bad-cfg-repo",
      worktree: wtA,
      branch: "feat/bad",
    });
    await writeLane(setup.ctx.local, laneA);
    await writePointer(setup.ctx, laneA);

    const outside = join(root, "outside");
    await mkdir(outside, { recursive: true });
    await writeFile(join(repoA, ".lane.yaml"), ":\n  - invalid: [yaml\n", "utf8");

    const t = createTestContext({ cwd: outside, stateDir, configDir, realConfig: true });
    expect(await main(["list", "--all"], t.ctx)).toBe(1);
    expect(t.stderr).toContain("Error:");
  });

  test("list --json reports mode window for headless worktrees while preserving session mode for non-headless lanes", async () => {
    const root = await makeTempDir("lane-list-headless-mode-");
    const repoDir = await createRepo(root, "headless-mode-repo");
    const headlessWt = await addWorktree(repoDir, "wt-headless", "feat/headless");
    const liveSessionWt = await addWorktree(repoDir, "wt-live-sess", "feat/live-sess");
    const closedSessionWt = await addWorktree(repoDir, "wt-closed-sess", "feat/closed-sess");

    const driver = createTestDriver({ id: "rex", now: () => FIXED_NOW });
    const liveSession = await driver.open(null, {
      name: "wr-live-sess",
      cwd: liveSessionWt,
      windows: [{ panes: [{ run: "agent", agent: true }] }],
      mode: "session",
      focus: false,
    });
    const closedSession = await driver.open(null, {
      name: "wr-closed-sess",
      cwd: closedSessionWt,
      windows: [{ panes: [{ run: "agent", agent: true }] }],
      mode: "session",
      focus: false,
    });
    await driver.close(closedSession);

    const stateDir = join(root, "state");
    const configDir = join(root, "config");
    const tAdd = createTestContext({ cwd: repoDir, stateDir, configDir, driver });
    expect(await main(["add", "feat/headless-cli", "--headless"], tAdd.ctx)).toBe(0);

    await writeLane(
      tAdd.ctx.local,
      makeLane({
        handle: "wt-headless",
        project: "headless-mode-repo",
        worktree: headlessWt,
        branch: "feat/headless",
        mode: "session",
        session: null,
        headless: true,
      }),
    );
    await writeLane(
      tAdd.ctx.local,
      makeLane({
        handle: "wt-live-sess",
        project: "headless-mode-repo",
        worktree: liveSessionWt,
        branch: "feat/live-sess",
        mode: "session",
        session: liveSession,
        headless: false,
      }),
    );
    await writeLane(
      tAdd.ctx.local,
      makeLane({
        handle: "wt-closed-sess",
        project: "headless-mode-repo",
        worktree: closedSessionWt,
        branch: "feat/closed-sess",
        mode: "session",
        session: closedSession,
        headless: false,
      }),
    );

    const tList = createTestContext({ cwd: repoDir, stateDir, configDir, driver });
    expect(await main(["list", "--json"], tList.ctx)).toBe(0);
    const entries = JSON.parse(tList.stdout);

    const cliHeadless = entries.find((e) => e.branch === "feat/headless-cli");
    expect(cliHeadless).toBeDefined();
    expect(cliHeadless.mode).toBe("window");
    expect(cliHeadless.is_open).toBe(false);

    const persistedHeadless = entries.find((e) => e.handle === "wt-headless");
    expect(persistedHeadless).toBeDefined();
    expect(persistedHeadless.mode).toBe("window");
    expect(persistedHeadless.is_open).toBe(false);

    const liveEntry = entries.find((e) => e.handle === "wt-live-sess");
    expect(liveEntry).toBeDefined();
    expect(liveEntry.mode).toBe("session");
    expect(liveEntry.is_open).toBe(true);

    const closedEntry = entries.find((e) => e.handle === "wt-closed-sess");
    expect(closedEntry).toBeDefined();
    expect(closedEntry.mode).toBe("session");
    expect(closedEntry.is_open).toBe(false);
  });

  test("remote list unmerged mark compares against refs/remotes/origin/<base>, not stale local base", async () => {
    const root = await makeTempDir("lane-list-rem-origin-base-");
    const bareOrigin = join(root, "origin.git");
    await mkdir(bareOrigin, { recursive: true });
    git(bareOrigin, ["init", "--bare", "-b", "main"]);

    const repoDir = await createRepo(root, "rem-origin-repo");
    git(repoDir, ["remote", "add", "origin", bareOrigin]);
    git(repoDir, ["push", "-u", "origin", "main"]);

    const remoteRepoDir = join(root, "remote-host-repo");
    git(root, ["clone", bareOrigin, "remote-host-repo"]);

    await writeFile(join(repoDir, "upstream.txt"), "advance origin\n", "utf8");
    git(repoDir, ["add", "upstream.txt"]);
    git(repoDir, ["commit", "-m", "advance origin main"]);
    git(repoDir, ["push", "origin", "main"]);

    git(remoteRepoDir, ["fetch", "origin", "refs/heads/main:refs/remotes/origin/main"]);

    const cleanWt = join(root, "remote-host-repo__worktrees", "rem-origin-clean");
    git(remoteRepoDir, ["worktree", "add", "-q", "-b", "feat/rem-origin-clean", cleanWt, "refs/remotes/origin/main"]);

    const aheadWt = join(root, "remote-host-repo__worktrees", "rem-origin-ahead");
    git(remoteRepoDir, ["worktree", "add", "-q", "-b", "feat/rem-origin-ahead", aheadWt, "refs/remotes/origin/main"]);
    await writeFile(join(aheadWt, "ahead.txt"), "ahead\n", "utf8");
    git(aheadWt, ["add", "ahead.txt"]);
    git(aheadWt, ["commit", "-m", "lane work"]);

    const stateDir = join(root, "state");
    const configDir = join(root, "config");
    const baseCtx = defaultContext({ cwd: repoDir, dirs: { config: configDir, state: stateDir } });

    const cleanLane = makeLane({
      handle: "rem-origin-clean",
      project: "rem-origin-repo",
      host: "box1",
      worktree: cleanWt,
      branch: "feat/rem-origin-clean",
      base: "main",
      mode: "session",
    });
    const aheadLane = makeLane({
      handle: "rem-origin-ahead",
      project: "rem-origin-repo",
      host: "box1",
      worktree: aheadWt,
      branch: "feat/rem-origin-ahead",
      base: "main",
      mode: "session",
    });
    await writeLane(baseCtx.local, cleanLane);
    await writeLane(baseCtx.local, aheadLane);
    await writePointer(baseCtx, cleanLane);
    await writePointer(baseCtx, aheadLane);

    const tText = createTestContext({
      cwd: repoDir,
      stateDir,
      configDir,
      remoteIos: { box1: baseCtx.local },
    });
    expect(await main(["list"], tText.ctx)).toBe(0);
    const cleanLine = tText.stdout.split("\n").find((l) => l.includes("feat/rem-origin-clean"));
    const aheadLine = tText.stdout.split("\n").find((l) => l.includes("feat/rem-origin-ahead"));
    expect(cleanLine).toBeDefined();
    expect(cleanLine).not.toContain("●");
    expect(aheadLine).toBeDefined();
    expect(aheadLine).toContain("●");
  });
});
