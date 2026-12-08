import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { main } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import { loadConfig } from "../plugins/pstack/skills/lane/scripts/lib/config.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { EXIT } from "../plugins/pstack/skills/lane/scripts/lib/errors.mjs";
import { normalizeGitPath } from "../plugins/pstack/skills/lane/scripts/lib/git.mjs";
import { listPointers, readLane, removePointer } from "../plugins/pstack/skills/lane/scripts/lib/lanes.mjs";
import { parseYaml } from "../plugins/pstack/skills/lane/scripts/lib/yaml.mjs";

const FIXED_NOW = new Date("2026-06-15T12:00:00.000Z");

/** @type {string[]} */
const tempDirs = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

/**
 * @param {string} [prefix]
 * @returns {string}
 */
function makeTempDir(prefix = "lane-migrate-test-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * @param {string} cwd
 * @param {string[]} args
 */
function git(cwd, args) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

/**
 * @param {string} rootParent
 * @param {string} [name]
 * @param {{ origin?: string | null }} [opts]
 * @returns {string}
 */
function initRepo(rootParent, name = "demo-repo", opts = {}) {
  const repoDir = join(rootParent, name);
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.name", "Test Author"]);
  git(repoDir, ["config", "user.email", "test@example.com"]);
  writeFileSync(join(repoDir, "README.md"), "# Demo\n", "utf8");
  git(repoDir, ["add", "README.md"]);
  git(repoDir, ["commit", "-m", "initial commit"]);
  if (opts.origin !== null) {
    git(repoDir, ["remote", "add", "origin", opts.origin ?? "https://github.com/example/demo-repo.git"]);
  }
  return repoDir;
}

/**
 * @param {string} repoDir
 * @param {string} wtPath
 * @param {string} branch
 * @param {string} [base]
 * @returns {string}
 */
function addWorktree(repoDir, wtPath, branch, base = "main") {
  mkdirSync(join(wtPath, ".."), { recursive: true });
  git(repoDir, ["worktree", "add", "-b", branch, wtPath, base]);
  return normalizeGitPath(git(wtPath, ["rev-parse", "--show-toplevel"]));
}

/**
 * @param {{
 *   cwd: string,
 *   home: string,
 *   xdgConfig?: string,
 *   xdgState?: string,
 *   dirs?: { config: string, state: string },
 *   driver?: ReturnType<typeof createTestDriver>,
 *   driverFor?: (mux: import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Lane["mux"]) => Promise<import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").LaneDriver>,
 *   onIoFor?: (host: string, mux: string) => void,
 *   now?: () => Date,
 *   env?: Record<string, string>,
 * }} opts
 */
function makeTestContext(opts) {
  let stdoutText = "";
  let stderrText = "";
  const xdgConfig = opts.xdgConfig ?? join(opts.home, ".config");
  const xdgState = opts.xdgState ?? join(opts.home, ".local", "state");
  const dirs = opts.dirs ?? {
    config: join(xdgConfig, "lane"),
    state: join(xdgState, "lane"),
  };
  const env = {
    ...process.env,
    HOME: opts.home,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_STATE_HOME: xdgState,
    ...(opts.env ?? {}),
  };
  const driver = opts.driver ?? createTestDriver({ id: "rex", epoch: "rex-epoch-42" });

  const base = defaultContext({
    cwd: opts.cwd,
    home: opts.home,
    env,
    dirs,
    stdout: {
      write(text) {
        stdoutText += String(text);
      },
    },
    stderr: {
      write(text) {
        stderrText += String(text);
      },
    },
    now: opts.now ?? (() => new Date(FIXED_NOW.getTime())),
    driverFor:
      opts.driverFor ??
      (async (mux) => {
        if (mux === "rex") return driver;
        throw new Error(`unexpected driver request: ${mux}`);
      }),
  });

  const wrapped = {
    ...base,
    async ioFor(host, mux) {
      opts.onIoFor?.(host, mux);
      return base.ioFor(host, mux);
    },
  };

  return {
    context: wrapped,
    driver,
    out: () => stdoutText,
    err: () => stderrText,
    workrexConfigDir: join(xdgConfig, "workrex"),
    laneConfigDir: dirs.config,
    laneStateDir: dirs.state,
  };
}

/**
 * @param {ReturnType<typeof createTestDriver>} driver
 * @param {string} name
 * @returns {Promise<string>}
 */
async function createSimulatedPane(driver, name) {
  return driver.open(null, {
    name,
    cwd: "/tmp",
    windows: [{ panes: [{ run: "agent", agent: true }] }],
    mode: "window",
    focus: false,
  });
}

describe("lane migrate", () => {
  test("converts user config, drops obsolete keys, renames hook vars, omits remotes, and loads cleanly via loadConfig", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const repo = initRepo(root);
    const workrexConfigDir = join(home, ".config", "workrex");
    mkdirSync(workrexConfigDir, { recursive: true });

    writeFileSync(
      join(workrexConfigDir, "config.yaml"),
      [
        "agent: claude",
        "mode: window",
        "window_prefix: '{project} '",
        "worktree_dir: ~/worktrees/{project}",
        "status_format: '{icon} {name}'",
        "stale_after: 2h",
        "theme: dark",
        "dashboard:",
        "  refresh_ms: 500",
        "sidebar:",
        "  width: 30",
        "sandbox:",
        "  enabled: true",
        "auto_update_check: false",
        "remotes:",
        "  box-a:",
        "    ssh: box-a.internal",
        "  box-b:",
        "    ssh: box-b.internal",
        "panes:",
        "  - command: <agent>",
        "    focus: true",
        "  - command: echo $WORKREX_HANDLE && workrex status",
        "    split: horizontal",
        "post_create:",
        '  - echo "$WORKREX_HANDLE:$WORKREX_WORKTREE_PATH:$WORKREX_PROJECT_ROOT:$WORKREX_CONFIG_DIR"',
        "pre_merge:",
        '  - echo "$WORKREX_BRANCH_NAME -> $WORKREX_TARGET_BRANCH"',
        "pre_remove:",
        '  - echo "removing $WORKREX_HANDLE ($MY_WORKREX_CUSTOM)"',
        "agents:",
        "  fast:",
        "    command: claude",
        "    args:",
        "      - --model",
        "      - haiku",
        "    env:",
        "      API_TOKEN:",
        "        from_env: MY_API_TOKEN",
        "",
      ].join("\n"),
      "utf8",
    );

    const { context, out, err, laneConfigDir } = makeTestContext({ cwd: repo, home });
    const code = await main(["migrate"], context);

    expect(code).toBe(0);
    expect(err()).toBe("");

    const output = out();
    for (const dropped of [
      "status_format",
      "stale_after",
      "theme",
      "dashboard",
      "sidebar",
      "sandbox",
      "auto_update_check",
    ]) {
      expect(output).toContain(dropped);
    }
    expect(output).toContain("remotes");
    expect(output).toContain("WORKREX_HANDLE -> LANE_HANDLE");
    expect(output).toContain("WORKREX_CONFIG_DIR -> LANE_CONFIG_DIR");
    expect(output).toContain("WORKREX_BRANCH_NAME -> LANE_BRANCH_NAME");
    expect(output).toContain("WORKREX_TARGET_BRANCH -> LANE_TARGET_BRANCH");
    expect(output).toContain("box-a");
    expect(output).toContain("box-b");
    expect(output).toContain("os");
    expect(output).toContain("projects");
    expect(output).toContain("rex");
    expect(output).toContain("tuios");
    expect(output).toContain("herdr");

    const targetPath = join(laneConfigDir, "config.yaml");
    expect(existsSync(targetPath)).toBe(true);
    const parsed = /** @type {Record<string, unknown>} */ (parseYaml(readFileSync(targetPath, "utf8")));

    expect(parsed.status_format).toBeUndefined();
    expect(parsed.stale_after).toBeUndefined();
    expect(parsed.theme).toBeUndefined();
    expect(parsed.dashboard).toBeUndefined();
    expect(parsed.sidebar).toBeUndefined();
    expect(parsed.sandbox).toBeUndefined();
    expect(parsed.auto_update_check).toBeUndefined();
    expect(parsed.remotes).toBeUndefined();
    expect(parsed.hosts).toBeUndefined();

    expect(parsed.post_create).toEqual([
      'echo "$LANE_HANDLE:$LANE_WORKTREE_PATH:$LANE_PROJECT_ROOT:$LANE_CONFIG_DIR"',
    ]);
    expect(parsed.pre_merge).toEqual(['echo "$LANE_BRANCH_NAME -> $LANE_TARGET_BRANCH"']);
    expect(parsed.pre_remove).toEqual(['echo "removing $LANE_HANDLE ($MY_WORKREX_CUSTOM)"']);
    expect(parsed.panes).toEqual([
      { command: "<agent>", focus: true },
      { command: "echo $WORKREX_HANDLE && workrex status", split: "horizontal" },
    ]);
    expect(output).toContain(`${targetPath}:`);
    expect(output).toContain("workrex status");

    const loaded = await loadConfig(context.local, { configDir: laneConfigDir, cwd: repo });
    expect(loaded.agent).toBe("claude");
    expect(loaded.layout.mode).toBe("window");
    expect(loaded.layout.windowPrefix).toBe("demo-repo ");
    expect(loaded.hooks.post_create).toEqual([
      'echo "$LANE_HANDLE:$LANE_WORKTREE_PATH:$LANE_PROJECT_ROOT:$LANE_CONFIG_DIR"',
    ]);
    expect(loaded.agents.fast.command).toBe("claude");
    expect(loaded.agents.fast.args).toEqual(["--model", "haiku"]);
    expect(loaded.agents.fast.env).toEqual({ API_TOKEN: { from_env: "MY_API_TOKEN" } });
    expect(loaded.hosts).toEqual({});
  });

  test("omits already-mapped remotes when lane user config already defines hosts", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const repo = initRepo(root);
    const workrexConfigDir = join(home, ".config", "workrex");
    const laneConfigDir = join(home, ".config", "lane");
    mkdirSync(workrexConfigDir, { recursive: true });
    mkdirSync(laneConfigDir, { recursive: true });

    writeFileSync(
      join(workrexConfigDir, "config.yaml"),
      ["remotes:", "  box-a:", "    ssh: a", "  box-b:", "    ssh: b", ""].join("\n"),
      "utf8",
    );
    const existingLaneConfig = [
      "hosts:",
      "  box-a:",
      "    os: linux",
      "    projects: /srv/projects",
      "    rex: box-a",
      "",
    ].join("\n");
    writeFileSync(join(laneConfigDir, "config.yaml"), existingLaneConfig, "utf8");

    const { context, out, err } = makeTestContext({ cwd: repo, home });
    const code = await main(["migrate"], context);

    expect(code).toBe(0);
    expect(err()).toBe("");
    expect(readFileSync(join(laneConfigDir, "config.yaml"), "utf8")).toBe(existingLaneConfig);
    expect(out()).not.toContain("- box-a:");
    expect(out()).toContain("- box-b:");
  });

  test("converts nested .workrex.yaml and .workrex.yml project configs with multiline hooks and special YAML values", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const repo = initRepo(root);
    const subA = join(repo, "packages", "web");
    const subB = join(repo, "services", "api");
    mkdirSync(subA, { recursive: true });
    mkdirSync(subB, { recursive: true });

    const multilineTrailing = "#!/bin/bash\nset -euo pipefail\necho \"$WORKREX_WORKTREE_PATH\"\n";
    const multilineNoTrailing = "echo \"$WORKREX_CONFIG_DIR\"\necho \"done\"";
    const indentedMultiline = "  leading-space\nsecond-line";

    writeFileSync(
      join(repo, ".workrex.yaml"),
      [
        "main_branch: main",
        "base_branch: auto",
        "worktree_dir: ~/{project}",
        "worktree_prefix: 'wt:'",
        "merge_strategy: squash",
        "merge_keep: true",
        "nerdfont: false",
        "stale_after: 45m",
        "theme: solarized",
        "panes:",
        '  - command: "<agent>"',
        "    focus: true",
        '  - command: "<agent:fast> --flag"',
        "    split: vertical",
        "    percentage: 40",
        "post_create:",
        '  - "<global>"',
        "  - |",
        ...multilineTrailing.slice(0, -1).split("\n").map((l) => `    ${l}`),
        "  - |-",
        ...multilineNoTrailing.split("\n").map((l) => `    ${l}`),
        `  - ${JSON.stringify(indentedMultiline)}`,
        "pre_remove: []",
        "files:",
        "  copy:",
        "    - .env.local",
        '    - "true"',
        '    - "123"',
        '    - "null"',
        '    - "2026-01-01"',
        "  symlink:",
        '    - "<global>"',
        "",
      ].join("\n"),
      "utf8",
    );

    writeFileSync(
      join(subA, ".workrex.yml"),
      [
        "agent: codex",
        "sandbox:",
        "  runtime: docker",
        "post_create:",
        '  - "cd $WORKREX_CONFIG_DIR && npm ci"',
        "",
      ].join("\n"),
      "utf8",
    );

    writeFileSync(join(subB, ".workrex.yaml"), "agent: gemini\n", "utf8");
    writeFileSync(join(subB, ".lane.yaml"), "agent: custom-kept\n", "utf8");

    const { context, out, err, laneConfigDir } = makeTestContext({ cwd: repo, home });
    const code = await main(["migrate"], context);

    expect(code).toBe(0);
    expect(err()).toBe("");
    expect(out()).toContain(join(repo, ".lane.yaml"));
    expect(out()).toContain(join(subA, ".lane.yml"));
    expect(out()).toContain("kept existing");

    const rootParsed = /** @type {Record<string, unknown>} */ (
      parseYaml(readFileSync(join(repo, ".lane.yaml"), "utf8"))
    );
    expect(rootParsed.stale_after).toBeUndefined();
    expect(rootParsed.theme).toBeUndefined();
    expect(rootParsed.post_create).toEqual([
      "<global>",
      "#!/bin/bash\nset -euo pipefail\necho \"$LANE_WORKTREE_PATH\"\n",
      "echo \"$LANE_CONFIG_DIR\"\necho \"done\"",
      indentedMultiline,
    ]);
    expect(rootParsed.pre_remove).toEqual([]);
    expect(rootParsed.files).toEqual({
      copy: [".env.local", "true", "123", "null", "2026-01-01"],
      symlink: ["<global>"],
    });

    const loadedRoot = await loadConfig(context.local, { configDir: laneConfigDir, cwd: repo });
    expect(loadedRoot.main_branch).toBe("main");
    expect(loadedRoot.base_branch).toBe("auto");
    expect(loadedRoot.merge_strategy).toBe("squash");
    expect(loadedRoot.merge_keep).toBe(true);
    expect(loadedRoot.worktree_prefix).toBe("wt:");
    expect(loadedRoot.files.copy).toEqual([".env.local", "true", "123", "null", "2026-01-01"]);

    const loadedSubA = await loadConfig(context.local, { configDir: laneConfigDir, cwd: subA });
    expect(loadedSubA.agent).toBe("codex");
    expect(loadedSubA.hooks.post_create).toEqual(["cd $LANE_CONFIG_DIR && npm ci"]);

    expect(readFileSync(join(subB, ".lane.yaml"), "utf8")).toBe("agent: custom-kept\n");
  });

  test("adopts local Workrex worktrees with full field fidelity while ignoring hand-made worktrees and workrex.worktree.*.base", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const repo = initRepo(root);
    const wtRoot = join(root, "demo-repo__worktrees");

    git(repo, ["branch", "release-v1", "main"]);

    const wtWindow = addWorktree(repo, join(wtRoot, "feat-win"), "feat/win", "release-v1");
    const wtSession = addWorktree(repo, join(wtRoot, "feat.sess"), "feat/sess", "main");
    const wtHeadless = addWorktree(repo, join(wtRoot, "bg-task"), "bg/task", "main");
    const wtGone = addWorktree(repo, join(wtRoot, "old-win"), "old/win", "main");
    const wtHandmade = addWorktree(repo, join(wtRoot, "handmade"), "handmade-branch", "main");

    git(repo, ["config", "--local", "workrex.worktree.feat-win.mode", "window"]);
    git(repo, ["config", "--local", "workrex.worktree.feat-win.attachment", "multiplexer"]);
    git(repo, ["config", "--local", "workrex.worktree.feat-win.target-window", "custom-win"]);
    git(repo, ["config", "--local", "workrex.worktree.feat-win.window-session", "dev-session"]);
    git(repo, ["config", "--local", "workrex.worktree.feat-win.window-token", "tok-win"]);
    git(repo, ["config", "--local", "workrex.worktree.feat-win.agent", "claude"]);
    git(repo, ["config", "--local", "workrex.worktree.feat-win.base", "WRONG-BASE-IGNORED"]);
    git(repo, ["config", "--local", "branch.feat/win.workrex-base", "release-v1"]);

    git(repo, ["config", "--local", "workrex.worktree.feat.sess.mode", "session"]);
    git(repo, ["config", "--local", "workrex.worktree.feat.sess.target-session", "sess-target"]);
    git(repo, ["config", "--local", "workrex.worktree.feat.sess.base", "ALSO-IGNORED"]);
    git(repo, ["config", "--local", "workrex.worktree.feat.sess.agent", "codex"]);

    git(repo, ["config", "--local", "workrex.worktree.bg-task.attachment", "headless"]);
    git(repo, ["config", "--local", "workrex.worktree.bg-task.window-token", "tok-should-not-adopt"]);

    git(repo, ["config", "--local", "workrex.worktree.old-win.window-token", "tok-gone"]);

    const driver = createTestDriver({ id: "rex", epoch: "boot-99" });
    const winRef = await createSimulatedPane(driver, "wr-custom-win");
    const sessRef = await createSimulatedPane(driver, "wr-sess-target");
    driver.setStatus(winRef, { state: "done" });
    driver.setStatus(sessRef, { state: "error" });
    driver.setAdopt({
      "tok-win": winRef,
      "tok-should-not-adopt": "should-never-be-used",
    });
    driver.setFind({
      "sess-target": sessRef,
    });

    const { context, err } = makeTestContext({ cwd: repo, home, driver });
    const code = await main(["migrate"], context);

    expect(code).toBe(0);
    expect(err()).toBe("");

    expect(await readLane(context.local, repo)).toBeNull();
    expect(await readLane(context.local, wtHandmade)).toBeNull();

    const laneWin = await readLane(context.local, wtWindow);
    expect(laneWin).toEqual({
      handle: "feat-win",
      project: "example/demo-repo",
      host: "local",
      mux: "rex",
      worktree: wtWindow,
      branch: "feat/win",
      base: "release-v1",
      agent: "claude",
      session: winRef,
      launch: null,
      epoch: "boot-99",
      extraWindows: [],
      mode: "window",
      target: "custom-win",
      parentSession: "dev-session",
      headless: false,
      homecoming: null,
      createdAt: FIXED_NOW.toISOString(),
    });

    const laneSess = await readLane(context.local, wtSession);
    expect(laneSess).toEqual({
      handle: "feat.sess",
      project: "example/demo-repo",
      host: "local",
      mux: "rex",
      worktree: wtSession,
      branch: "feat/sess",
      base: "main",
      agent: "codex",
      session: sessRef,
      launch: null,
      epoch: "boot-99",
      extraWindows: [],
      mode: "session",
      target: "sess-target",
      parentSession: null,
      headless: false,
      homecoming: null,
      createdAt: FIXED_NOW.toISOString(),
    });

    const laneHeadless = await readLane(context.local, wtHeadless);
    expect(laneHeadless).toEqual({
      handle: "bg-task",
      project: "example/demo-repo",
      host: "local",
      mux: "rex",
      worktree: wtHeadless,
      branch: "bg/task",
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
      createdAt: FIXED_NOW.toISOString(),
    });

    const laneGone = await readLane(context.local, wtGone);
    expect(laneGone?.session).toBeNull();
    expect(laneGone?.epoch).toBeNull();
    expect(laneGone?.launch).toBeNull();
    expect(laneGone?.headless).toBe(false);

    const pointers = await listPointers(context);
    expect(pointers.map((p) => p.handle).sort()).toEqual(["bg-task", "feat-win", "feat.sess", "old-win"]);
  });

  test("adopts live sessions in done, error, idle, unknown, and null (at shell) states, and handles unavailable driver", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const repo = initRepo(root);
    const wtRoot = join(root, "demo-repo__worktrees");

    const states = [
      { handle: "st-done", state: /** @type {const} */ ("done") },
      { handle: "st-error", state: /** @type {const} */ ("error") },
      { handle: "st-idle", state: /** @type {const} */ ("idle") },
      { handle: "st-unknown", state: /** @type {const} */ ("unknown") },
      { handle: "st-shell", state: null },
    ];

    const driver = createTestDriver({ id: "rex", epoch: "epoch-states" });
    /** @type {Record<string, string>} */
    const adoptMap = {};
    /** @type {Map<string, string>} */
    const wtPaths = new Map();

    for (const item of states) {
      const wtPath = addWorktree(repo, join(wtRoot, item.handle), `branch-${item.handle}`);
      wtPaths.set(item.handle, wtPath);
      git(repo, ["config", "--local", `workrex.worktree.${item.handle}.window-token`, `tok-${item.handle}`]);
      const ref = await createSimulatedPane(driver, item.handle);
      if (item.state === null) {
        driver.setStatus(ref, null);
      } else {
        driver.setStatus(ref, { state: item.state });
      }
      adoptMap[`tok-${item.handle}`] = ref;
    }
    driver.setAdopt(adoptMap);

    const { context, err } = makeTestContext({ cwd: repo, home, driver });
    const code = await main(["migrate"], context);
    expect(code).toBe(0);
    expect(err()).toBe("");

    for (const item of states) {
      const lane = await readLane(context.local, /** @type {string} */ (wtPaths.get(item.handle)));
      expect(lane?.session).toBe(adoptMap[`tok-${item.handle}`]);
      expect(lane?.epoch).toBe("epoch-states");
      expect(lane?.launch).toBeNull();
    }

    const wtUnavail = addWorktree(repo, join(wtRoot, "st-unavail"), "branch-unavail");
    git(repo, ["config", "--local", "workrex.worktree.st-unavail.window-token", "tok-unavail"]);
    const unavailDriver = createTestDriver({ id: "rex", available: false, epoch: "unused" });
    const ctx2 = makeTestContext({ cwd: repo, home, driver: unavailDriver });
    expect(await main(["migrate"], ctx2.context)).toBe(EXIT.error);
    expect(ctx2.out()).toContain("st-unavail: refused (Rex driver unavailable");
    expect(ctx2.err()).toContain("st-unavail");
    expect(ctx2.err()).toContain("Rex driver unavailable");
    expect(await readLane(ctx2.context.local, wtUnavail)).toBeNull();
    expect((await listPointers(ctx2.context)).some((p) => p.handle === "st-unavail")).toBe(false);
  });

  test("does not instantiate rex driver when only headless worktrees exist", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const repo = initRepo(root);
    const wtPath = addWorktree(repo, join(root, "demo-repo__worktrees", "hl-only"), "hl-only");
    git(repo, ["config", "--local", "workrex.worktree.hl-only.attachment", "headless"]);

    let driverCalls = 0;
    const { context } = makeTestContext({
      cwd: repo,
      home,
      driverFor: async () => {
        driverCalls++;
        throw new Error("driverFor should not be called");
      },
    });

    const code = await main(["migrate"], context);
    expect(code).toBe(0);
    expect(driverCalls).toBe(0);
    expect((await readLane(context.local, wtPath))?.headless).toBe(true);
  });

  test("refuses working and waiting (blocked) lanes with exit 1 while adopting ready lanes, then adopts refused lanes once done", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const repo = initRepo(root);
    const wtRoot = join(root, "demo-repo__worktrees");

    const wtWorking = addWorktree(repo, join(wtRoot, "lane-work"), "branch-work");
    const wtBlocked = addWorktree(repo, join(wtRoot, "lane-wait"), "branch-wait");
    const wtReady = addWorktree(repo, join(wtRoot, "lane-ready"), "branch-ready");

    git(repo, ["config", "--local", "workrex.worktree.lane-work.window-token", "tok-work"]);
    git(repo, ["config", "--local", "workrex.worktree.lane-wait.window-token", "tok-wait"]);
    git(repo, ["config", "--local", "workrex.worktree.lane-ready.window-token", "tok-ready"]);

    const driver = createTestDriver({ id: "rex", epoch: "ep-1" });
    const refWork = await createSimulatedPane(driver, "lane-work");
    const refWait = await createSimulatedPane(driver, "lane-wait");
    const refReady = await createSimulatedPane(driver, "lane-ready");
    driver.setStatus(refWork, { state: "working" });
    driver.setStatus(refWait, { state: "blocked" });
    driver.setStatus(refReady, { state: "done" });
    driver.setAdopt({
      "tok-work": refWork,
      "tok-wait": refWait,
      "tok-ready": refReady,
    });

    const run1 = makeTestContext({ cwd: repo, home, driver });
    const code1 = await main(["migrate"], run1.context);

    expect(code1).toBe(EXIT.error);
    expect(run1.out()).toContain("lane-work: refused (working");
    expect(run1.out()).toContain("lane-wait: refused (waiting");
    expect(run1.out()).toContain("lane-ready: adopted");
    expect(run1.err()).toContain("lane-work (working)");
    expect(run1.err()).toContain("lane-wait (waiting)");

    expect(await readLane(run1.context.local, wtWorking)).toBeNull();
    expect(await readLane(run1.context.local, wtBlocked)).toBeNull();
    expect((await readLane(run1.context.local, wtReady))?.session).toBe(refReady);
    expect((await listPointers(run1.context)).map((p) => p.handle)).toEqual(["lane-ready"]);

    driver.setStatus(refWork, { state: "done" });
    driver.setStatus(refWait, { state: "done" });

    const run2 = makeTestContext({ cwd: repo, home, driver });
    const code2 = await main(["migrate"], run2.context);

    expect(code2).toBe(0);
    expect(run2.err()).toBe("");
    expect(run2.out()).toContain("lane-ready: already migrated");
    expect(run2.out()).toContain("lane-work: adopted");
    expect(run2.out()).toContain("lane-wait: adopted");

    expect((await readLane(run2.context.local, wtWorking))?.session).toBe(refWork);
    expect((await readLane(run2.context.local, wtBlocked))?.session).toBe(refWait);
    expect((await listPointers(run2.context)).map((p) => p.handle).sort()).toEqual([
      "lane-ready",
      "lane-wait",
      "lane-work",
    ]);
  });

  test("--dry-run prints all planned changes and remaining refs without writing anything to disk", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const repo = initRepo(root);
    const workrexConfigDir = join(home, ".config", "workrex");
    mkdirSync(workrexConfigDir, { recursive: true });

    writeFileSync(
      join(workrexConfigDir, "config.yaml"),
      [
        "theme: dark",
        "remotes:",
        "  remote-x:",
        "    ssh: remote-x",
        "panes:",
        "  - command: workrex list",
        "post_create:",
        '  - echo "$WORKREX_HANDLE"',
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(repo, ".workrex.yaml"),
      ["stale_after: 1h", "post_create:", '  - echo "$WORKREX_CONFIG_DIR"', ""].join("\n"),
      "utf8",
    );

    const wtOk = addWorktree(repo, join(root, "demo-repo__worktrees", "dry-ok"), "dry-ok");
    const wtBusy = addWorktree(repo, join(root, "demo-repo__worktrees", "dry-busy"), "dry-busy");
    git(repo, ["config", "--local", "workrex.worktree.dry-ok.window-token", "tok-ok"]);
    git(repo, ["config", "--local", "workrex.worktree.dry-busy.window-token", "tok-busy"]);

    const driver = createTestDriver({ id: "rex", epoch: "dry-ep" });
    const refOk = await createSimulatedPane(driver, "dry-ok");
    const refBusy = await createSimulatedPane(driver, "dry-busy");
    driver.setStatus(refOk, { state: "done" });
    driver.setStatus(refBusy, { state: "working" });
    driver.setAdopt({ "tok-ok": refOk, "tok-busy": refBusy });

    const { context, out, err, laneConfigDir, laneStateDir } = makeTestContext({
      cwd: repo,
      home,
      driver,
    });
    const code = await main(["migrate", "--dry-run"], context);

    expect(code).toBe(EXIT.error);
    expect(err()).toContain("dry-busy (working)");

    const output = out();
    expect(output).toContain("Dry run: no files will be written.");
    expect(output).toContain("would convert");
    expect(output).toContain("theme");
    expect(output).toContain("stale_after");
    expect(output).toContain("WORKREX_HANDLE -> LANE_HANDLE");
    expect(output).toContain("WORKREX_CONFIG_DIR -> LANE_CONFIG_DIR");
    expect(output).toContain("remote-x");
    expect(output).toContain("Worktree dry-ok: would adopt");
    expect(output).toContain("Worktree dry-busy: refused (working");
    expect(output).toContain("workrex list");

    expect(existsSync(join(laneConfigDir, "config.yaml"))).toBe(false);
    expect(existsSync(join(repo, ".lane.yaml"))).toBe(false);
    expect(await readLane(context.local, wtOk)).toBeNull();
    expect(await readLane(context.local, wtBusy)).toBeNull();
    expect(existsSync(join(laneStateDir, "pointers"))).toBe(false);
  });

  test("is idempotent on repeat runs and recovers missing pointers without rewriting lane.json", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const repo = initRepo(root);
    const workrexConfigDir = join(home, ".config", "workrex");
    mkdirSync(workrexConfigDir, { recursive: true });

    writeFileSync(join(workrexConfigDir, "config.yaml"), "agent: claude\n", "utf8");
    writeFileSync(join(repo, ".workrex.yaml"), "main_branch: main\n", "utf8");
    const wt = addWorktree(repo, join(root, "demo-repo__worktrees", "idem-1"), "idem-1");
    git(repo, ["config", "--local", "workrex.worktree.idem-1.attachment", "headless"]);

    const run1 = makeTestContext({ cwd: repo, home });
    expect(await main(["migrate"], run1.context)).toBe(0);

    const userCfgPath = join(run1.laneConfigDir, "config.yaml");
    const projCfgPath = join(repo, ".lane.yaml");
    const wtGitDir = git(wt, ["rev-parse", "--git-dir"]);
    const laneJsonPath = join(wtGitDir, "lane.json");

    const past = new Date("2025-01-01T00:00:00.000Z");
    utimesSync(userCfgPath, past, past);
    utimesSync(projCfgPath, past, past);
    utimesSync(laneJsonPath, past, past);

    const beforeUser = readFileSync(userCfgPath, "utf8");
    const beforeProj = readFileSync(projCfgPath, "utf8");
    const beforeLane = readFileSync(laneJsonPath, "utf8");
    const beforePointers = await listPointers(run1.context);

    const run2 = makeTestContext({ cwd: repo, home });
    expect(await main(["migrate"], run2.context)).toBe(0);
    expect(run2.out()).toContain("kept existing");
    expect(run2.out()).toContain("Worktree idem-1: already migrated");

    expect(readFileSync(userCfgPath, "utf8")).toBe(beforeUser);
    expect(readFileSync(projCfgPath, "utf8")).toBe(beforeProj);
    expect(readFileSync(laneJsonPath, "utf8")).toBe(beforeLane);
    expect(statSync(userCfgPath).mtimeMs).toBe(past.getTime());
    expect(statSync(projCfgPath).mtimeMs).toBe(past.getTime());
    expect(statSync(laneJsonPath).mtimeMs).toBe(past.getTime());
    expect(await listPointers(run2.context)).toEqual(beforePointers);

    const lane = /** @type {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Lane} */ (
      await readLane(run2.context.local, wt)
    );
    await removePointer(run2.context, lane);
    expect(await listPointers(run2.context)).toEqual([]);

    const run3 = makeTestContext({ cwd: repo, home });
    expect(await main(["migrate"], run3.context)).toBe(0);
    expect(run3.out()).toContain("Worktree idem-1: wrote missing pointer");
    expect(statSync(laneJsonPath).mtimeMs).toBe(past.getTime());
    const recoveredPointers = await listPointers(run3.context);
    expect(recoveredPointers).toHaveLength(1);
    expect(recoveredPointers[0].handle).toBe("idem-1");
  });

  test("works outside a git repository", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const plainDir = join(root, "not-a-repo");
    const workrexConfigDir = join(home, ".config", "workrex");
    mkdirSync(plainDir, { recursive: true });
    mkdirSync(workrexConfigDir, { recursive: true });

    writeFileSync(
      join(workrexConfigDir, "config.yml"),
      ["agent: gemini", "auto_update_check: true", "remotes:", "  worker-1:", "    ssh: worker-1", ""].join("\n"),
      "utf8",
    );

    const { context, out, err, laneConfigDir } = makeTestContext({ cwd: plainDir, home });
    const code = await main(["migrate"], context);

    expect(code).toBe(0);
    expect(err()).toBe("");
    expect(out()).toContain("worker-1");
    expect(out()).not.toContain("Local worktrees:");
    const converted = /** @type {Record<string, unknown>} */ (
      parseYaml(readFileSync(join(laneConfigDir, "config.yaml"), "utf8"))
    );
    expect(converted).toEqual({ agent: "gemini" });
  });

  test("never touches remote hosts even when Workrex remotes and remote state files exist", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const repo = initRepo(root);
    const workrexConfigDir = join(home, ".config", "workrex");
    const workrexStateDir = join(home, ".local", "state", "workrex", "remote");
    mkdirSync(workrexConfigDir, { recursive: true });
    mkdirSync(workrexStateDir, { recursive: true });

    writeFileSync(
      join(workrexConfigDir, "config.yaml"),
      ["remotes:", "  box-remote:", "    ssh: box-remote", ""].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(workrexStateDir, "box-remote.json"),
      JSON.stringify({ handle: "remote-lane", remote: "box-remote" }),
      "utf8",
    );

    const wtLocal = addWorktree(repo, join(root, "demo-repo__worktrees", "local-one"), "local-one");
    git(repo, ["config", "--local", "workrex.worktree.local-one.attachment", "headless"]);

    /** @type {Array<{ host: string, mux: string }>} */
    const ioCalls = [];
    const { context, err } = makeTestContext({
      cwd: repo,
      home,
      onIoFor(host, mux) {
        ioCalls.push({ host, mux });
      },
    });

    const code = await main(["migrate"], context);
    expect(code).toBe(0);
    expect(err()).toBe("");
    expect(ioCalls.every((c) => c.host === "local")).toBe(true);
    expect(await readLane(context.local, wtLocal)).not.toBeNull();
  });

  test("reports remaining workrex references, skips binary files, and reports clean when none remain", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const repo = initRepo(root);

    writeFileSync(join(repo, ".workrex.yaml"), "agent: claude\n", "utf8");
    writeFileSync(join(repo, "helper.sh"), "#!/bin/sh\necho ok\nworkrex list\n", "utf8");
    writeFileSync(join(repo, "blob.bin"), Buffer.from([0x00, 0x01, ...Buffer.from("workrex")]));

    const run1 = makeTestContext({ cwd: repo, home });
    expect(await main(["migrate"], run1.context)).toBe(0);
    const out1 = run1.out();
    expect(out1).toContain(`${join(repo, ".workrex.yaml")} (legacy file)`);
    expect(out1).toContain(`${join(repo, "helper.sh")}:3: workrex list`);
    expect(out1).not.toContain("blob.bin");

    rmSync(join(repo, ".workrex.yaml"));
    writeFileSync(join(repo, "helper.sh"), "#!/bin/sh\necho ok\nlane list\n", "utf8");

    const run2 = makeTestContext({ cwd: repo, home });
    expect(await main(["migrate"], run2.context)).toBe(0);
    expect(run2.out()).toContain('Remaining "workrex" references: none');
  });

  test("returns exit 1 on invalid YAML or non-mapping config root", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const repo = initRepo(root);
    const workrexConfigDir = join(home, ".config", "workrex");
    mkdirSync(workrexConfigDir, { recursive: true });

    writeFileSync(join(workrexConfigDir, "config.yaml"), "- just\n- a\n- list\n", "utf8");
    const run1 = makeTestContext({ cwd: repo, home });
    expect(await main(["migrate"], run1.context)).toBe(EXIT.error);
    expect(run1.err()).toContain("Error:");
    expect(run1.err()).toContain("mapping");

    writeFileSync(join(workrexConfigDir, "config.yaml"), "agent: [unterminated\n", "utf8");
    const run2 = makeTestContext({ cwd: repo, home });
    expect(await main(["migrate"], run2.context)).toBe(EXIT.error);
    expect(run2.err()).toContain("Error:");
  });

  test("serves --help, rejects unknown flags, runs from a linked worktree, skips node_modules, and round-trips windows/layouts and empty configs", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const repo = initRepo(root);

    const helpRun = makeTestContext({ cwd: repo, home });
    expect(await main(["migrate", "--help"], helpRun.context)).toBe(0);
    expect(helpRun.out()).toContain("--dry-run");

    const badFlagRun = makeTestContext({ cwd: repo, home });
    expect(await main(["migrate", "--bogus"], badFlagRun.context)).toBe(2);

    writeFileSync(
      join(repo, ".workrex.yaml"),
      [
        "mode: session",
        "windows:",
        "  - name: editor",
        "    panes:",
        '      - command: "<agent>"',
        "        focus: true",
        "      - split: horizontal",
        "        percentage: 30",
        "  - name: tests",
        "    panes:",
        "      - command: npm test",
        "layouts:",
        "  review:",
        "    panes:",
        '      - command: "<agent>"',
        "        zoom: true",
        "",
      ].join("\n"),
      "utf8",
    );
    mkdirSync(join(repo, "empty-pkg"), { recursive: true });
    writeFileSync(join(repo, "empty-pkg", ".workrex.yaml"), "# comment only\n", "utf8");
    mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "dep", ".workrex.yaml"), "agent: ignored\n", "utf8");

    const wtRoot = join(root, "demo-repo__worktrees");
    const wtLinked = addWorktree(repo, join(wtRoot, "win-fallback"), "win-fallback");
    const wtDetachedPath = join(wtRoot, "detached-wt");
    git(repo, ["worktree", "add", "--detach", wtDetachedPath, "main"]);
    const wtDetached = normalizeGitPath(git(wtDetachedPath, ["rev-parse", "--show-toplevel"]));

    git(repo, ["config", "--local", "workrex.worktree.win-fallback.target-window", "fb-win"]);
    git(repo, ["config", "--local", "workrex.worktree.detached-wt.attachment", "headless"]);

    const driver = createTestDriver({ id: "rex", epoch: "ep-fb" });
    const fbRef = await createSimulatedPane(driver, "fb-win");
    driver.setStatus(fbRef, { state: "done" });

    const run = makeTestContext({ cwd: wtLinked, home, driver });
    expect(await main(["migrate"], run.context)).toBe(0);
    expect(run.err()).toBe("");

    const loaded = await loadConfig(run.context.local, { configDir: run.laneConfigDir, cwd: repo });
    expect(loaded.layout.fromWindowsKey).toBe(true);
    expect(loaded.layout.windows).toHaveLength(2);
    expect(loaded.layout.windows[0].name).toBe("editor");
    expect(loaded.layout.windows[1].name).toBe("tests");

    const loadedReview = await loadConfig(run.context.local, {
      configDir: run.laneConfigDir,
      cwd: repo,
      layout: "review",
    });
    expect(loadedReview.layout.windows[0].panes[0].zoom).toBe(true);

    expect(parseYaml(readFileSync(join(repo, "empty-pkg", ".lane.yaml"), "utf8"))).toEqual({});
    expect(existsSync(join(repo, "node_modules", "dep", ".lane.yaml"))).toBe(false);

    const laneFb = await readLane(run.context.local, wtLinked);
    expect(laneFb?.session).toBe(fbRef);
    expect(laneFb?.epoch).toBe("ep-fb");
    expect(laneFb?.target).toBe("fb-win");

    const laneDetached = await readLane(run.context.local, wtDetached);
    expect(laneDetached?.branch).toBe("");
    expect(laneDetached?.base).toBe("main");
    expect(laneDetached?.headless).toBe(true);
  });

  test("resolves window-token via rex-windows/ (preferring primary, XDG fallback, direct fallback) and uses driver.find when no token", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const customState = join(root, "custom-state");
    const repo = initRepo(root);
    const wtRoot = join(root, "demo-repo__worktrees");

    const wtPrimary = addWorktree(repo, join(wtRoot, "wt-primary"), "branch-primary");
    const wtFallbackHome = addWorktree(repo, join(wtRoot, "wt-home-fb"), "branch-home-fb");
    const wtDirect = addWorktree(repo, join(wtRoot, "wt-direct"), "branch-direct");
    const wtByFind = addWorktree(repo, join(wtRoot, "wt-by-find"), "branch-by-find");

    git(repo, ["config", "--local", "workrex.worktree.wt-primary.window-token", "tok-shared"]);
    git(repo, ["config", "--local", "workrex.worktree.wt-home-fb.window-token", "tok-home-only"]);
    git(repo, ["config", "--local", "workrex.worktree.wt-direct.window-token", "native-direct-id"]);
    git(repo, ["config", "--local", "workrex.worktree.wt-by-find.mode", "window"]);
    git(repo, ["config", "--local", "workrex.worktree.wt-by-find.target-window", "named-win"]);

    const customRexWindows = join(customState, "workrex", "rex-windows");
    const homeRexWindows = join(home, ".local", "state", "workrex", "rex-windows");
    mkdirSync(customRexWindows, { recursive: true });
    mkdirSync(homeRexWindows, { recursive: true });

    writeFileSync(
      join(customRexWindows, "01-secondary.json"),
      JSON.stringify({ token: "tok-shared", primary: false, session_id: "s1", window_id: "win-secondary" }),
      "utf8",
    );
    writeFileSync(
      join(customRexWindows, "02-primary.json"),
      JSON.stringify({ token: "tok-shared", primary: true, session_id: "s1", window_id: "win-primary" }),
      "utf8",
    );
    writeFileSync(join(customRexWindows, "03-broken.json"), "{not-valid-json", "utf8");
    writeFileSync(join(customRexWindows, "04-empty.json"), JSON.stringify({ token: "", window_id: "" }), "utf8");

    writeFileSync(
      join(homeRexWindows, "home-rec.json"),
      JSON.stringify({ token: "tok-home-only", session_id: "s2", window_id: "win-from-home" }),
      "utf8",
    );

    const driver = createTestDriver({ id: "rex", epoch: "ep-rex-win" });
    const refPrimary = await createSimulatedPane(driver, "pane-primary");
    const refHome = await createSimulatedPane(driver, "pane-home");
    const refDirect = await createSimulatedPane(driver, "pane-direct");
    const refFound = await createSimulatedPane(driver, "named-win");
    for (const ref of [refPrimary, refHome, refDirect, refFound]) {
      driver.setStatus(ref, { state: "done" });
    }

    /** @type {string[]} */
    const adoptedIds = [];
    driver.setAdopt((_host, nativeId) => {
      adoptedIds.push(nativeId);
      if (nativeId === "win-primary") return refPrimary;
      if (nativeId === "win-from-home") return refHome;
      if (nativeId === "native-direct-id") return refDirect;
      if (nativeId === "named-win") {
        throw new Error("target-window must never be passed to driver.adopt");
      }
      return null;
    });

    const { context, err } = makeTestContext({
      cwd: repo,
      home,
      xdgState: customState,
      driver,
    });
    const code = await main(["migrate"], context);
    expect(code).toBe(0);
    expect(err()).toBe("");

    expect([...adoptedIds].sort()).toEqual(["native-direct-id", "win-from-home", "win-primary"]);
    expect((await readLane(context.local, wtPrimary))?.session).toBe(refPrimary);
    expect((await readLane(context.local, wtFallbackHome))?.session).toBe(refHome);
    expect((await readLane(context.local, wtDirect))?.session).toBe(refDirect);
    expect((await readLane(context.local, wtByFind))?.session).toBe(refFound);
  });

  test("prevents hand-made worktree basename collisions and matches custom worktree_dir without duplicating handles", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const repo = initRepo(root);
    const wtRoot = join(root, "demo-repo__worktrees");
    const scratchDir = join(root, "scratch");

    const wtWorkrexReview = addWorktree(repo, join(wtRoot, "review"), "branch-wr-review");
    const wtScratchReview = addWorktree(repo, join(scratchDir, "review"), "branch-scratch-review");
    git(repo, ["config", "--local", "workrex.worktree.review.attachment", "headless"]);

    const wtScratchStale = addWorktree(repo, join(scratchDir, "stale"), "branch-scratch-stale");
    git(repo, ["config", "--local", "workrex.worktree.stale.attachment", "headless"]);

    const workrexConfigDir = join(home, ".config", "workrex");
    mkdirSync(workrexConfigDir, { recursive: true });
    writeFileSync(join(workrexConfigDir, "config.yaml"), "worktree_dir: ~/custom-wts/{project}\n", "utf8");
    const wtCustom = addWorktree(
      repo,
      join(home, "custom-wts", "demo-repo", "custom-one"),
      "branch-custom-one",
    );
    const wtDefaultDup = addWorktree(repo, join(wtRoot, "custom-one"), "branch-default-dup");
    git(repo, ["config", "--local", "workrex.worktree.custom-one.attachment", "headless"]);

    const { context, err } = makeTestContext({ cwd: repo, home });
    const code = await main(["migrate"], context);
    expect(code).toBe(0);
    expect(err()).toBe("");

    expect((await readLane(context.local, wtWorkrexReview))?.handle).toBe("review");
    expect(await readLane(context.local, wtScratchReview)).toBeNull();
    expect(await readLane(context.local, wtScratchStale)).toBeNull();

    expect((await readLane(context.local, wtCustom))?.handle).toBe("custom-one");
    expect(await readLane(context.local, wtDefaultDup)).toBeNull();

    const pointers = await listPointers(context);
    expect(pointers.map((p) => p.handle).sort()).toEqual(["custom-one", "review"]);
  });

  test("refuses non-headless lane when driver.status throws while adopting other ready lanes", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const repo = initRepo(root);
    const wtRoot = join(root, "demo-repo__worktrees");

    const wtBroken = addWorktree(repo, join(wtRoot, "lane-throw"), "branch-throw");
    const wtHeadless = addWorktree(repo, join(wtRoot, "lane-hl"), "branch-hl");
    git(repo, ["config", "--local", "workrex.worktree.lane-throw.window-token", "tok-throw"]);
    git(repo, ["config", "--local", "workrex.worktree.lane-hl.attachment", "headless"]);

    const baseDriver = createTestDriver({ id: "rex", epoch: "ep-throw" });
    const refThrow = await createSimulatedPane(baseDriver, "lane-throw");
    baseDriver.setAdopt({ "tok-throw": refThrow });
    const throwingDriver = {
      ...baseDriver,
      async status(ref) {
        if (ref === refThrow) {
          throw new Error("rex ipc connection reset");
        }
        return baseDriver.status(ref);
      },
    };

    const { context, out, err } = makeTestContext({
      cwd: repo,
      home,
      driverFor: async () => throwingDriver,
    });
    const code = await main(["migrate"], context);

    expect(code).toBe(EXIT.error);
    expect(out()).toContain("lane-throw: refused (rex ipc connection reset");
    expect(err()).toContain("lane-throw (rex ipc connection reset)");
    expect(await readLane(context.local, wtBroken)).toBeNull();
    expect((await readLane(context.local, wtHeadless))?.headless).toBe(true);
    expect((await listPointers(context)).map((p) => p.handle)).toEqual(["lane-hl"]);
  });

  test("clears session when window vanishes between adopt and status (alive=false) while keeping live shell pane (alive=true)", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const repo = initRepo(root);
    const wtRoot = join(root, "demo-repo__worktrees");

    const wtVanished = addWorktree(repo, join(wtRoot, "lane-vanished"), "branch-vanished");
    const wtLiveShell = addWorktree(repo, join(wtRoot, "lane-shell"), "branch-shell");
    git(repo, ["config", "--local", "workrex.worktree.lane-vanished.window-token", "tok-vanished"]);
    git(repo, ["config", "--local", "workrex.worktree.lane-shell.window-token", "tok-shell"]);

    const driver = createTestDriver({ id: "rex", epoch: "ep-alive" });
    const refVanished = await createSimulatedPane(driver, "lane-vanished");
    const refShell = await createSimulatedPane(driver, "lane-shell");
    await driver.close(refVanished);
    driver.setStatus(refShell, null);
    driver.setAdopt({
      "tok-vanished": refVanished,
      "tok-shell": refShell,
    });

    const dryRun = makeTestContext({ cwd: repo, home, driver });
    expect(await main(["migrate", "--dry-run"], dryRun.context)).toBe(0);
    expect(dryRun.err()).toBe("");
    expect(dryRun.out()).toMatch(/Worktree lane-vanished: would adopt .*session=none\)/);
    expect(dryRun.out()).toContain(`session=${refShell})`);

    const { context, err } = makeTestContext({ cwd: repo, home, driver });
    const code = await main(["migrate"], context);
    expect(code).toBe(0);
    expect(err()).toBe("");

    const laneVanished = await readLane(context.local, wtVanished);
    expect(laneVanished?.session).toBeNull();
    expect(laneVanished?.epoch).toBeNull();

    const laneShell = await readLane(context.local, wtLiveShell);
    expect(laneShell?.session).toBe(refShell);
    expect(laneShell?.epoch).toBe("ep-alive");
  });

  test("enforces strict mode-to-target isolation with no cross-mode fallback", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const repo = initRepo(root);
    const wtRoot = join(root, "demo-repo__worktrees");

    const wtSessionOnlyWinTarget = addWorktree(repo, join(wtRoot, "sess-mismatch"), "branch-sess-mm");
    const wtWindowOnlySessTarget = addWorktree(repo, join(wtRoot, "win-mismatch"), "branch-win-mm");

    git(repo, ["config", "--local", "workrex.worktree.sess-mismatch.mode", "session"]);
    git(repo, ["config", "--local", "workrex.worktree.sess-mismatch.target-window", "wrong-win-target"]);

    git(repo, ["config", "--local", "workrex.worktree.win-mismatch.mode", "window"]);
    git(repo, ["config", "--local", "workrex.worktree.win-mismatch.target-session", "wrong-sess-target"]);

    let driverCalls = 0;
    const { context, err } = makeTestContext({
      cwd: repo,
      home,
      driverFor: async () => {
        driverCalls++;
        throw new Error("driver should not be called when active-mode target and token are absent");
      },
    });
    const code = await main(["migrate"], context);
    expect(code).toBe(0);
    expect(err()).toBe("");
    expect(driverCalls).toBe(0);

    const laneSess = await readLane(context.local, wtSessionOnlyWinTarget);
    expect(laneSess?.mode).toBe("session");
    expect(laneSess?.target).toBeNull();
    expect(laneSess?.session).toBeNull();

    const laneWin = await readLane(context.local, wtWindowOnlySessTarget);
    expect(laneWin?.mode).toBe("window");
    expect(laneWin?.target).toBeNull();
    expect(laneWin?.session).toBeNull();
  });

  test("merges missing top-level keys into pre-existing lane/config.yaml while preserving existing keys and remaining idempotent", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const repo = initRepo(root);
    const workrexConfigDir = join(home, ".config", "workrex");
    const laneConfigDir = join(home, ".config", "lane");
    mkdirSync(workrexConfigDir, { recursive: true });
    mkdirSync(laneConfigDir, { recursive: true });

    writeFileSync(
      join(workrexConfigDir, "config.yaml"),
      [
        "agent: claude",
        "worktree_dir: ~/wt/{project}",
        "theme: dark",
        "post_create:",
        '  - echo "$WORKREX_HANDLE"',
        "agents:",
        "  fast:",
        "    command: claude",
        "    args: [--model, haiku]",
        "remotes:",
        "  box-a:",
        "    ssh: box-a",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(laneConfigDir, "config.yaml"),
      [
        "agent: custom-edited",
        "hosts:",
        "  box-a:",
        "    os: linux",
        "    projects: /srv/projects",
        "    rex: box-a",
        "",
      ].join("\n"),
      "utf8",
    );

    const run1 = makeTestContext({ cwd: repo, home });
    expect(await main(["migrate"], run1.context)).toBe(0);
    expect(run1.err()).toBe("");
    expect(run1.out()).toContain("User config: merged");
    expect(run1.out()).toContain("Added keys: worktree_dir, post_create, agents");
    expect(run1.out()).not.toContain("- box-a:");

    const laneCfgPath = join(laneConfigDir, "config.yaml");
    const merged = /** @type {Record<string, unknown>} */ (parseYaml(readFileSync(laneCfgPath, "utf8")));
    expect(merged.agent).toBe("custom-edited");
    expect(merged.hosts).toEqual({
      "box-a": { os: "linux", projects: "/srv/projects", rex: "box-a" },
    });
    expect(merged.worktree_dir).toBe("~/wt/{project}");
    expect(merged.post_create).toEqual(['echo "$LANE_HANDLE"']);
    expect(merged.agents).toEqual({ fast: { command: "claude", args: ["--model", "haiku"] } });
    expect(merged.theme).toBeUndefined();
    expect(merged.remotes).toBeUndefined();

    const loaded = await loadConfig(run1.context.local, { configDir: laneConfigDir, cwd: repo });
    expect(loaded.agent).toBe("custom-edited");
    expect(loaded.hosts["box-a"].os).toBe("linux");
    expect(loaded.hooks.post_create).toEqual(['echo "$LANE_HANDLE"']);
    expect(loaded.agents.fast.args).toEqual(["--model", "haiku"]);

    const past = new Date("2025-02-02T00:00:00.000Z");
    utimesSync(laneCfgPath, past, past);
    const beforeSecond = readFileSync(laneCfgPath, "utf8");

    const run2 = makeTestContext({ cwd: repo, home });
    expect(await main(["migrate"], run2.context)).toBe(0);
    expect(run2.out()).toContain("kept existing");
    expect(readFileSync(laneCfgPath, "utf8")).toBe(beforeSecond);
    expect(statSync(laneCfgPath).mtimeMs).toBe(past.getTime());
  });

  test("skips nested .git repos, follows file symlinks (not dir symlinks), converts active linked worktree configs, and handles bare repos", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const repo = initRepo(root);

    const nestedRepo = initRepo(repo, "nested-subrepo", { origin: null });
    writeFileSync(join(nestedRepo, ".workrex.yaml"), "agent: nested-ignored\n", "utf8");
    writeFileSync(join(nestedRepo, "notes.txt"), "workrex nested mention\n", "utf8");

    const nestedWtDir = join(repo, "nested-wt");
    mkdirSync(nestedWtDir, { recursive: true });
    writeFileSync(join(nestedWtDir, ".git"), "gitdir: ../.git/worktrees/nested-wt\n", "utf8");
    writeFileSync(join(nestedWtDir, ".workrex.yaml"), "agent: nested-wt-ignored\n", "utf8");

    const externalDir = join(root, "external");
    mkdirSync(externalDir, { recursive: true });
    const sharedCfg = join(externalDir, "shared-workrex.yaml");
    writeFileSync(sharedCfg, "agent: codex\n", "utf8");
    const linkedPkg = join(repo, "packages", "sym-file");
    mkdirSync(linkedPkg, { recursive: true });
    symlinkSync(sharedCfg, join(linkedPkg, ".workrex.yaml"));

    const extSubDir = join(externalDir, "linked-dir-target");
    mkdirSync(extSubDir, { recursive: true });
    writeFileSync(join(extSubDir, ".workrex.yaml"), "agent: dir-sym-ignored\n", "utf8");
    symlinkSync(extSubDir, join(repo, "symlinked-dir"));

    const wtBranchOnly = addWorktree(
      repo,
      join(root, "demo-repo__worktrees", "branch-cfg"),
      "branch-cfg",
    );
    writeFileSync(join(wtBranchOnly, ".workrex.yaml"), "agent: gemini\n", "utf8");

    const run1 = makeTestContext({ cwd: wtBranchOnly, home });
    expect(await main(["migrate"], run1.context)).toBe(0);
    expect(run1.err()).toBe("");

    expect(existsSync(join(nestedRepo, ".lane.yaml"))).toBe(false);
    expect(existsSync(join(nestedWtDir, ".lane.yaml"))).toBe(false);
    expect(existsSync(join(extSubDir, ".lane.yaml"))).toBe(false);
    expect(run1.out()).not.toContain("workrex nested mention");

    expect(existsSync(join(linkedPkg, ".lane.yaml"))).toBe(true);
    expect(parseYaml(readFileSync(join(linkedPkg, ".lane.yaml"), "utf8"))).toEqual({ agent: "codex" });
    expect(run1.out()).toContain(`${join(linkedPkg, ".workrex.yaml")} (legacy file)`);

    expect(existsSync(join(wtBranchOnly, ".lane.yaml"))).toBe(true);
    expect(parseYaml(readFileSync(join(wtBranchOnly, ".lane.yaml"), "utf8"))).toEqual({
      agent: "gemini",
    });

    const bareRoot = makeTempDir("lane-migrate-bare-");
    const bareRepo = join(bareRoot, "bare-proj.git");
    git(bareRoot, ["clone", "--bare", repo, bareRepo]);
    const bareWtPath = join(bareRoot, "bare-proj__worktrees", "bare-feat");
    mkdirSync(join(bareWtPath, ".."), { recursive: true });
    git(bareRepo, ["worktree", "add", "-b", "bare-feat", bareWtPath, "main"]);
    const bareWt = normalizeGitPath(git(bareWtPath, ["rev-parse", "--show-toplevel"]));
    writeFileSync(join(bareWt, ".workrex.yaml"), "agent: claude\n", "utf8");
    git(bareRepo, ["config", "--local", "workrex.worktree.bare-feat.attachment", "headless"]);
    mkdirSync(join(bareRepo, "hooks"), { recursive: true });
    writeFileSync(join(bareRepo, "hooks", "workrex-decoy"), "workrex decoy hook\n", "utf8");

    const bareRun = makeTestContext({ cwd: bareWt, home });
    expect(await main(["migrate"], bareRun.context)).toBe(0);
    expect(bareRun.err()).toBe("");
    expect(existsSync(join(bareWt, ".lane.yaml"))).toBe(true);
    expect(existsSync(join(bareRepo, ".lane.yaml"))).toBe(false);
    expect((await readLane(bareRun.context.local, bareWt))?.handle).toBe("bare-feat");
    expect(bareRun.out()).not.toContain("workrex-decoy");
    expect(bareRun.out()).not.toContain("workrex decoy hook");
  });

  test("scans <gitCommonDir>/config and <gitCommonDir>/info/exclude for residual workrex references in normal and bare repos", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const repo = initRepo(root);

    git(repo, ["config", "--local", "workrex.worktree.old.attachment", "headless"]);
    const commonDir = git(repo, ["rev-parse", "--git-common-dir"]);
    const excludePath = join(repo, commonDir, "info", "exclude");
    mkdirSync(join(repo, commonDir, "info"), { recursive: true });
    writeFileSync(excludePath, ".workrex.yaml\n", "utf8");

    const runNormal = makeTestContext({ cwd: repo, home });
    expect(await main(["migrate"], runNormal.context)).toBe(0);
    expect(runNormal.out()).toContain(`${join(repo, ".git", "config")}:`);
    expect(runNormal.out()).toContain("workrex");
    expect(runNormal.out()).toContain(`${join(repo, ".git", "info", "exclude")}:1: .workrex.yaml`);

    const bareRoot = makeTempDir("lane-migrate-bare-scan-");
    const bareRepo = join(bareRoot, "proj.git");
    git(bareRoot, ["clone", "--bare", repo, bareRepo]);
    git(bareRepo, ["config", "--local", "workrex.worktree.stale.mode", "window"]);
    mkdirSync(join(bareRepo, "info"), { recursive: true });
    writeFileSync(join(bareRepo, "info", "exclude"), "# ignore workrex temp\n", "utf8");
    mkdirSync(join(bareRepo, "refs", "workrex-internal"), { recursive: true });
    writeFileSync(join(bareRepo, "refs", "workrex-internal", "should-not-walk"), "workrex\n", "utf8");

    const runBare = makeTestContext({ cwd: bareRepo, home });
    expect(await main(["migrate"], runBare.context)).toBe(0);
    expect(runBare.out()).toContain("config:");
    expect(runBare.out()).toContain("info/exclude");
    expect(runBare.out()).toContain("# ignore workrex temp");
    expect(runBare.out()).not.toContain("should-not-walk");
  });

  test("falls back to <home>/.config/workrex/config.yaml when custom XDG_CONFIG_HOME has no workrex config", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const customXdgConfig = join(root, "custom-xdg-config");
    const repo = initRepo(root);

    const homeWorkrexDir = join(home, ".config", "workrex");
    mkdirSync(homeWorkrexDir, { recursive: true });
    writeFileSync(join(homeWorkrexDir, "config.yaml"), "agent: codex\ntheme: dark\n", "utf8");

    const { context, out, err, laneConfigDir } = makeTestContext({
      cwd: repo,
      home,
      xdgConfig: customXdgConfig,
    });
    const code = await main(["migrate"], context);
    expect(code).toBe(0);
    expect(err()).toBe("");

    const targetPath = join(laneConfigDir, "config.yaml");
    expect(targetPath).toBe(join(customXdgConfig, "lane", "config.yaml"));
    expect(existsSync(targetPath)).toBe(true);
    expect(parseYaml(readFileSync(targetPath, "utf8"))).toEqual({ agent: "codex" });
    expect(out()).toContain(`${join(homeWorkrexDir, "config.yaml")} (legacy file)`);
  });

  test("preserves exact text for numeric-looking, boolean-looking, and date-looking string scalars and loads cleanly via loadConfig", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const repo = initRepo(root);
    const workrexConfigDir = join(home, ".config", "workrex");
    mkdirSync(workrexConfigDir, { recursive: true });

    writeFileSync(
      join(workrexConfigDir, "config.yaml"),
      [
        "main_branch: 007",
        "base_branch: 1.10",
        "window_prefix: true",
        "worktree_prefix: 2026-06-15",
        "merge_keep: true",
        "post_create:",
        "  - 1.10",
        "  - true",
        "  - 2026-01-01",
        "agents:",
        "  fast:",
        "    command: claude",
        "    args:",
        "      - 007",
        "      - 1.10",
        "    env:",
        "      PORT: 8080",
        "      FLAG: true",
        "",
      ].join("\n"),
      "utf8",
    );

    const { context, err, laneConfigDir } = makeTestContext({ cwd: repo, home });
    const code = await main(["migrate"], context);
    expect(code).toBe(0);
    expect(err()).toBe("");

    const rawYaml = readFileSync(join(laneConfigDir, "config.yaml"), "utf8");
    expect(rawYaml).toContain('main_branch: "007"');
    expect(rawYaml).toContain('base_branch: "1.10"');
    expect(rawYaml).toContain('window_prefix: "true"');
    expect(rawYaml).toContain('worktree_prefix: "2026-06-15"');
    expect(rawYaml).toContain("merge_keep: true");

    const loaded = await loadConfig(context.local, { configDir: laneConfigDir, cwd: repo });
    expect(loaded.main_branch).toBe("007");
    expect(loaded.base_branch).toBe("1.10");
    expect(loaded.layout.windowPrefix).toBe("true");
    expect(loaded.worktree_prefix).toBe("2026-06-15");
    expect(loaded.merge_keep).toBe(true);
    expect(loaded.hooks.post_create).toEqual(["1.10", "true", "2026-01-01"]);
    expect(loaded.agents.fast.args).toEqual(["007", "1.10"]);
    expect(loaded.agents.fast.env).toEqual({ PORT: "8080", FLAG: "true" });
  });

  test("re-checks driver.status right before writeLane and refuses lane that transitions from done to working", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const repo = initRepo(root);
    const wtRoot = join(root, "demo-repo__worktrees");

    const wtRace = addWorktree(repo, join(wtRoot, "lane-race"), "branch-race");
    git(repo, ["config", "--local", "workrex.worktree.lane-race.window-token", "tok-race"]);

    const driver = createTestDriver({ id: "rex", epoch: "ep-race" });
    const refRace = await createSimulatedPane(driver, "lane-race");
    driver.enqueueStatus(refRace, [{ state: "done" }, { state: "working" }]);
    driver.setAdopt({ "tok-race": refRace });

    const { context, out, err } = makeTestContext({ cwd: repo, home, driver });
    const code = await main(["migrate"], context);

    expect(code).toBe(EXIT.error);
    expect(out()).toContain("lane-race: refused (working; mid-run");
    expect(err()).toContain("lane-race (working)");
    expect(await readLane(context.local, wtRace)).toBeNull();
    expect(await listPointers(context)).toEqual([]);
  });

  test("preserves restrictive 0600 file permissions when creating or merging migrated user config.yaml", async () => {
    if (process.platform === "win32") return;

    const root = makeTempDir();
    const home = join(root, "home");
    const repo = initRepo(root);
    const workrexConfigDir = join(home, ".config", "workrex");
    mkdirSync(workrexConfigDir, { recursive: true });

    const sourcePath = join(workrexConfigDir, "config.yaml");
    writeFileSync(sourcePath, "agent: claude\nworktree_dir: ~/wt/{project}\n", "utf8");
    chmodSync(sourcePath, 0o600);

    const run1 = makeTestContext({ cwd: repo, home });
    expect(await main(["migrate"], run1.context)).toBe(0);
    const targetPath = join(run1.laneConfigDir, "config.yaml");
    expect(statSync(targetPath).mode & 0o777).toBe(0o600);

    writeFileSync(targetPath, "hosts:\n  box:\n    os: linux\n    projects: /srv\n", "utf8");
    chmodSync(targetPath, 0o644);
    const run2 = makeTestContext({ cwd: repo, home });
    expect(await main(["migrate"], run2.context)).toBe(0);
    expect(statSync(targetPath).mode & 0o777).toBe(0o600);
  });
});
