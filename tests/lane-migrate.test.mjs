import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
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
import {
  listPointers,
  readLane,
  removePointer,
  writeLane,
  writePointer,
} from "../plugins/pstack/skills/lane/scripts/lib/lanes.mjs";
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

    const driver = createTestDriver({ id: "rex", epoch: "ep-isolation" });
    const wrongWinRef = await createSimulatedPane(driver, "wrong-win-target");
    const wrongSessRef = await createSimulatedPane(driver, "wrong-sess-target");
    driver.setStatus(wrongWinRef, { state: "done" });
    driver.setStatus(wrongSessRef, { state: "done" });

    /** @type {string[]} */
    const findQueries = [];
    driver.setFind((_host, name) => {
      findQueries.push(name);
      return undefined;
    });

    const { context, err } = makeTestContext({ cwd: repo, home, driver });
    const code = await main(["migrate"], context);
    expect(code).toBe(0);
    expect(err()).toBe("");

    expect(findQueries).not.toContain("wrong-win-target");
    expect(findQueries).not.toContain("wr-wrong-win-target");
    expect(findQueries).not.toContain("wrong-sess-target");
    expect(findQueries).not.toContain("wr-wrong-sess-target");
    expect(findQueries).toContain("wr-sess-mismatch");
    expect(findQueries).toContain("sess-mismatch");
    expect(findQueries).toContain("wr-win-mismatch");
    expect(findQueries).toContain("win-mismatch");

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

  test("matches bare project.git and demo/.git worktrees, prioritizes Workrex worktree_dir over Lane, and adopts renamed worktrees with workrex-base", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const seedRepo = initRepo(root, "seed");

    const bareDotGit = join(root, "project.git");
    git(root, ["clone", "--bare", seedRepo, bareDotGit]);
    const wtBareDotGit = addWorktree(
      bareDotGit,
      join(root, "project.git__worktrees", "bare-dotgit"),
      "bare-dotgit",
    );
    git(bareDotGit, ["config", "--local", "workrex.worktree.bare-dotgit.attachment", "headless"]);

    const bareDotGitRun = makeTestContext({ cwd: wtBareDotGit, home });
    expect(await main(["migrate"], bareDotGitRun.context)).toBe(0);
    expect(bareDotGitRun.err()).toBe("");
    expect((await readLane(bareDotGitRun.context.local, wtBareDotGit))?.handle).toBe("bare-dotgit");

    const demoContainer = join(root, "demo");
    const demoBareGit = join(demoContainer, ".git");
    mkdirSync(demoContainer, { recursive: true });
    git(root, ["clone", "--bare", seedRepo, demoBareGit]);
    const wtDemoDefault = addWorktree(
      demoBareGit,
      join(root, "demo__worktrees", "bare-default"),
      "bare-default",
    );
    const wtDemoRel = addWorktree(
      demoBareGit,
      join(demoContainer, "rel-wts", "bare-rel"),
      "bare-rel",
    );
    writeFileSync(join(wtDemoDefault, ".workrex.yaml"), "worktree_dir: rel-wts\n", "utf8");
    git(demoBareGit, ["config", "--local", "workrex.worktree.bare-default.attachment", "headless"]);
    git(demoBareGit, ["config", "--local", "workrex.worktree.bare-rel.attachment", "headless"]);

    const demoBareRun = makeTestContext({ cwd: wtDemoDefault, home });
    expect(await main(["migrate"], demoBareRun.context)).toBe(0);
    expect(demoBareRun.err()).toBe("");
    expect((await readLane(demoBareRun.context.local, wtDemoDefault))?.handle).toBe("bare-default");
    expect((await readLane(demoBareRun.context.local, wtDemoRel))?.handle).toBe("bare-rel");

    const prioRepo = initRepo(root, "prio-repo");
    writeFileSync(join(prioRepo, ".workrex.yaml"), "worktree_dir: ~/wr-wts/{project}\n", "utf8");
    writeFileSync(join(prioRepo, ".lane.yaml"), "worktree_dir: ~/lane-wts/{project}\n", "utf8");
    const wtFromWorkrex = addWorktree(
      prioRepo,
      join(home, "wr-wts", "prio-repo", "shared-handle"),
      "branch-wr-prio",
    );
    const wtFromLane = addWorktree(
      prioRepo,
      join(home, "lane-wts", "prio-repo", "shared-handle"),
      "branch-lane-prio",
    );
    git(prioRepo, ["config", "--local", "workrex.worktree.shared-handle.attachment", "headless"]);

    const wtRenamed = addWorktree(
      prioRepo,
      join(root, "elsewhere", "renamed-wt"),
      "feat/renamed",
    );
    git(prioRepo, ["config", "--local", "workrex.worktree.renamed-wt.attachment", "headless"]);
    git(prioRepo, ["config", "--local", "branch.feat/renamed.workrex-base", "main"]);

    const wtHandmade = addWorktree(
      prioRepo,
      join(root, "scratch", "unmanaged-wt"),
      "feat/unmanaged",
    );
    git(prioRepo, ["config", "--local", "workrex.worktree.unmanaged-wt.attachment", "headless"]);

    const prioRun = makeTestContext({ cwd: prioRepo, home });
    expect(await main(["migrate"], prioRun.context)).toBe(0);
    expect(prioRun.err()).toBe("");
    expect((await readLane(prioRun.context.local, wtFromWorkrex))?.handle).toBe("shared-handle");
    expect(await readLane(prioRun.context.local, wtFromLane)).toBeNull();
    expect((await readLane(prioRun.context.local, wtRenamed))?.handle).toBe("renamed-wt");
    expect(await readLane(prioRun.context.local, wtHandmade)).toBeNull();
  });

  test("skips adopting or overwriting when a live local pointer for the handle already points to another worktree", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const repo = initRepo(root);
    const wtRoot = join(root, "demo-repo__worktrees");

    const wtExisting = addWorktree(repo, join(root, "existing-lanes", "dup-handle"), "branch-existing");
    const wtWorkrex = addWorktree(repo, join(wtRoot, "dup-handle"), "branch-workrex");
    git(repo, ["config", "--local", "workrex.worktree.dup-handle.attachment", "headless"]);

    const setup = makeTestContext({ cwd: repo, home });
    /** @type {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Lane} */
    const existingLane = {
      handle: "dup-handle",
      project: "example/demo-repo",
      host: "local",
      mux: "rex",
      worktree: wtExisting,
      branch: "branch-existing",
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
    };
    await writeLane(setup.context.local, existingLane);
    await writePointer(setup.context, existingLane);

    const run1 = makeTestContext({ cwd: repo, home });
    expect(await main(["migrate"], run1.context)).toBe(0);
    expect(run1.err()).toBe("");
    expect(run1.out()).toContain(
      `Worktree dup-handle: skipped (pointer conflict: handle already points to ${wtExisting})`,
    );
    expect(await readLane(run1.context.local, wtWorkrex)).toBeNull();

    const pointersAfter = await listPointers(run1.context);
    expect(pointersAfter).toHaveLength(1);
    expect(pointersAfter[0].worktree).toBe(wtExisting);
  });

  test("checks driver.available and resolves default wr-<handle> / <handle> when non-headless lane lacks window-token and target", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const repo = initRepo(root);
    const wtRoot = join(root, "demo-repo__worktrees");

    const wtDefault = addWorktree(repo, join(wtRoot, "no-meta"), "branch-no-meta");
    git(repo, ["config", "--local", "workrex.worktree.no-meta.mode", "window"]);

    const unavailDriver = createTestDriver({ id: "rex", available: false, epoch: "ep-unused" });
    const runUnavail = makeTestContext({ cwd: repo, home, driver: unavailDriver });
    expect(await main(["migrate"], runUnavail.context)).toBe(EXIT.error);
    expect(runUnavail.out()).toContain("no-meta: refused (Rex driver unavailable");
    expect(await readLane(runUnavail.context.local, wtDefault)).toBeNull();
    expect(await listPointers(runUnavail.context)).toEqual([]);

    const driver = createTestDriver({ id: "rex", epoch: "ep-default-find" });
    const refDefault = await createSimulatedPane(driver, "wr-no-meta");
    driver.setStatus(refDefault, { state: "working" });

    const runWorking = makeTestContext({ cwd: repo, home, driver });
    expect(await main(["migrate"], runWorking.context)).toBe(EXIT.error);
    expect(runWorking.out()).toContain("no-meta: refused (working; mid-run");
    expect(await readLane(runWorking.context.local, wtDefault)).toBeNull();

    driver.setStatus(refDefault, { state: "done" });
    const wtBareHandle = addWorktree(repo, join(wtRoot, "bare-handle"), "branch-bare-handle");
    git(repo, ["config", "--local", "workrex.worktree.bare-handle.mode", "session"]);
    const refBare = await createSimulatedPane(driver, "bare-handle");
    driver.setStatus(refBare, { state: "done" });

    const runDone = makeTestContext({ cwd: repo, home, driver });
    expect(await main(["migrate"], runDone.context)).toBe(0);
    expect(runDone.err()).toBe("");
    expect((await readLane(runDone.context.local, wtDefault))?.session).toBe(refDefault);
    expect((await readLane(runDone.context.local, wtDefault))?.epoch).toBe("ep-default-find");
    expect((await readLane(runDone.context.local, wtBareHandle))?.session).toBe(refBare);
  });

  test("prefers primary: true in home rex-windows over primary: false in XDG state dir while keeping XDG first on ties", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const customState = join(root, "custom-state");
    const repo = initRepo(root);
    const wtRoot = join(root, "demo-repo__worktrees");

    const wtCross = addWorktree(repo, join(wtRoot, "wt-cross"), "branch-cross");
    const wtTie = addWorktree(repo, join(wtRoot, "wt-tie"), "branch-tie");
    git(repo, ["config", "--local", "workrex.worktree.wt-cross.window-token", "tok-cross"]);
    git(repo, ["config", "--local", "workrex.worktree.wt-tie.window-token", "tok-tie"]);

    const xdgRexDir = join(customState, "workrex", "rex-windows");
    const homeRexDir = join(home, ".local", "state", "workrex", "rex-windows");
    mkdirSync(xdgRexDir, { recursive: true });
    mkdirSync(homeRexDir, { recursive: true });

    writeFileSync(
      join(xdgRexDir, "cross.json"),
      JSON.stringify({ token: "tok-cross", primary: false, window_id: "win-xdg-secondary" }),
      "utf8",
    );
    writeFileSync(
      join(homeRexDir, "cross.json"),
      JSON.stringify({ token: "tok-cross", primary: true, window_id: "win-home-primary" }),
      "utf8",
    );
    writeFileSync(
      join(xdgRexDir, "tie.json"),
      JSON.stringify({ token: "tok-tie", primary: true, window_id: "win-xdg-primary" }),
      "utf8",
    );
    writeFileSync(
      join(homeRexDir, "tie.json"),
      JSON.stringify({ token: "tok-tie", primary: true, window_id: "win-home-tie" }),
      "utf8",
    );

    const driver = createTestDriver({ id: "rex", epoch: "ep-cross-dir" });
    const refHomePrimary = await createSimulatedPane(driver, "p-home");
    const refXdgPrimary = await createSimulatedPane(driver, "p-xdg");
    driver.setStatus(refHomePrimary, { state: "done" });
    driver.setStatus(refXdgPrimary, { state: "done" });
    driver.setAdopt({
      "win-home-primary": refHomePrimary,
      "win-xdg-primary": refXdgPrimary,
    });

    const { context, err } = makeTestContext({ cwd: repo, home, xdgState: customState, driver });
    expect(await main(["migrate"], context)).toBe(0);
    expect(err()).toBe("");
    expect((await readLane(context.local, wtCross))?.session).toBe(refHomePrimary);
    expect((await readLane(context.local, wtTie))?.session).toBe(refXdgPrimary);
  });

  test("treats panes and windows as mutually exclusive during user config merge and stays idempotent", async () => {
    const rootA = makeTempDir();
    const homeA = join(rootA, "home");
    const repoA = initRepo(rootA);
    const wrDirA = join(homeA, ".config", "workrex");
    const laneDirA = join(homeA, ".config", "lane");
    mkdirSync(wrDirA, { recursive: true });
    mkdirSync(laneDirA, { recursive: true });

    writeFileSync(
      join(wrDirA, "config.yaml"),
      ["agent: codex", "panes:", '  - command: "<agent>"', ""].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(laneDirA, "config.yaml"),
      ["windows:", "  - name: main", "    panes:", '      - command: "<agent>"', ""].join("\n"),
      "utf8",
    );

    const runA1 = makeTestContext({ cwd: repoA, home: homeA });
    expect(await main(["migrate"], runA1.context)).toBe(0);
    const cfgPathA = join(laneDirA, "config.yaml");
    const parsedA = /** @type {Record<string, unknown>} */ (parseYaml(readFileSync(cfgPathA, "utf8")));
    expect(parsedA.agent).toBe("codex");
    expect(parsedA.windows).toBeDefined();
    expect(parsedA.panes).toBeUndefined();
    const loadedA = await loadConfig(runA1.context.local, { configDir: laneDirA, cwd: repoA });
    expect(loadedA.layout.fromWindowsKey).toBe(true);

    const pastA = new Date("2025-03-03T00:00:00.000Z");
    utimesSync(cfgPathA, pastA, pastA);
    const runA2 = makeTestContext({ cwd: repoA, home: homeA });
    expect(await main(["migrate"], runA2.context)).toBe(0);
    expect(statSync(cfgPathA).mtimeMs).toBe(pastA.getTime());

    const rootB = makeTempDir();
    const homeB = join(rootB, "home");
    const repoB = initRepo(rootB);
    const wrDirB = join(homeB, ".config", "workrex");
    const laneDirB = join(homeB, ".config", "lane");
    mkdirSync(wrDirB, { recursive: true });
    mkdirSync(laneDirB, { recursive: true });

    writeFileSync(
      join(wrDirB, "config.yaml"),
      [
        "merge_strategy: squash",
        "windows:",
        "  - name: dev",
        "    panes:",
        '      - command: "<agent>"',
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(laneDirB, "config.yaml"),
      ["panes:", '  - command: "<agent>"', ""].join("\n"),
      "utf8",
    );

    const runB1 = makeTestContext({ cwd: repoB, home: homeB });
    expect(await main(["migrate"], runB1.context)).toBe(0);
    const cfgPathB = join(laneDirB, "config.yaml");
    const parsedB = /** @type {Record<string, unknown>} */ (parseYaml(readFileSync(cfgPathB, "utf8")));
    expect(parsedB.merge_strategy).toBe("squash");
    expect(parsedB.panes).toBeDefined();
    expect(parsedB.windows).toBeUndefined();
    const loadedB = await loadConfig(runB1.context.local, { configDir: laneDirB, cwd: repoB });
    expect(loadedB.layout.fromWindowsKey).toBe(false);

    const pastB = new Date("2025-03-04T00:00:00.000Z");
    utimesSync(cfgPathB, pastB, pastB);
    const runB2 = makeTestContext({ cwd: repoB, home: homeB });
    expect(await main(["migrate"], runB2.context)).toBe(0);
    expect(statSync(cfgPathB).mtimeMs).toBe(pastB.getTime());
  });

  test("handles explicit YAML 1.2 tags without crashing and preserves numeric-looking dynamic map keys", async () => {
    const rootA = makeTempDir();
    const homeA = join(rootA, "home");
    const repoA = initRepo(rootA);
    const wrDirA = join(homeA, ".config", "workrex");
    mkdirSync(wrDirA, { recursive: true });

    writeFileSync(
      join(wrDirA, "config.yaml"),
      [
        "merge_keep: !!bool true",
        "base_branch: !!str 1.10",
        "panes:",
        '  - command: "<agent>"',
        "    percentage: !!int 40",
        "",
      ].join("\n"),
      "utf8",
    );

    const runA = makeTestContext({ cwd: repoA, home: homeA });
    expect(await main(["migrate"], runA.context)).toBe(0);
    expect(runA.err()).toBe("");
    const loadedA = await loadConfig(runA.context.local, {
      configDir: runA.laneConfigDir,
      cwd: repoA,
    });
    expect(loadedA.merge_keep).toBe(true);
    expect(loadedA.base_branch).toBe("1.10");
    expect(loadedA.layout.windows[0].panes[0].percentage).toBe(40);

    const rootB = makeTempDir();
    const homeB = join(rootB, "home");
    const repoB = initRepo(rootB);
    const wrDirB = join(homeB, ".config", "workrex");
    mkdirSync(wrDirB, { recursive: true });

    writeFileSync(
      join(wrDirB, "config.yaml"),
      [
        "agent: 1.10",
        "agents:",
        "  1.10:",
        "    command: claude",
        "    args:",
        "      - 007",
        "  007:",
        "    command: codex",
        "layouts:",
        "  1.10:",
        "    panes:",
        '      - command: "<agent>"',
        "",
      ].join("\n"),
      "utf8",
    );

    const runB = makeTestContext({ cwd: repoB, home: homeB });
    expect(await main(["migrate"], runB.context)).toBe(0);
    expect(runB.err()).toBe("");
    const rawB = readFileSync(join(runB.laneConfigDir, "config.yaml"), "utf8");
    expect(rawB).toContain('"1.10":');
    expect(rawB).toContain('"007":');

    const loadedB = await loadConfig(runB.context.local, {
      configDir: runB.laneConfigDir,
      cwd: repoB,
      layout: "1.10",
    });
    expect(loadedB.agent).toBe("1.10");
    expect(loadedB.agents["1.10"]?.command).toBe("claude");
    expect(loadedB.agents["1.10"]?.args).toEqual(["007"]);
    expect(loadedB.agents["007"]?.command).toBe("codex");
    expect(loadedB.layout.windows[0].panes[0].command).toBe("<agent>");
  });

  test("preserves symlinked lane/config.yaml and never strips owner write permission from 0444 Workrex config", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const repo = initRepo(root);
    const wrDir = join(home, ".config", "workrex");
    const laneDir = join(home, ".config", "lane");
    const dotfilesDir = join(root, "dotfiles");
    mkdirSync(wrDir, { recursive: true });
    mkdirSync(laneDir, { recursive: true });
    mkdirSync(dotfilesDir, { recursive: true });

    const dotfilesTarget = join(dotfilesDir, "lane-config.yaml");
    const laneConfigLink = join(laneDir, "config.yaml");
    writeFileSync(dotfilesTarget, "agent: custom\n", "utf8");
    symlinkSync(dotfilesTarget, laneConfigLink);

    const wrConfig = join(wrDir, "config.yaml");
    writeFileSync(wrConfig, "worktree_dir: ~/wt/{project}\n", "utf8");
    if (process.platform !== "win32") {
      chmodSync(dotfilesTarget, 0o600);
      chmodSync(wrConfig, 0o444);
    }

    const runMerge = makeTestContext({ cwd: repo, home });
    expect(await main(["migrate"], runMerge.context)).toBe(0);
    expect(runMerge.err()).toBe("");
    expect(lstatSync(laneConfigLink).isSymbolicLink()).toBe(true);
    const mergedContent = /** @type {Record<string, unknown>} */ (
      parseYaml(readFileSync(dotfilesTarget, "utf8"))
    );
    expect(mergedContent).toEqual({
      agent: "custom",
      worktree_dir: "~/wt/{project}",
    });
    if (process.platform !== "win32") {
      expect(statSync(dotfilesTarget).mode & 0o777).toBe(0o600);
    }

    const rootNew = makeTempDir();
    const homeNew = join(rootNew, "home");
    const repoNew = initRepo(rootNew);
    const wrDirNew = join(homeNew, ".config", "workrex");
    mkdirSync(wrDirNew, { recursive: true });
    const wrReadOnly = join(wrDirNew, "config.yaml");
    writeFileSync(wrReadOnly, "agent: claude\n", "utf8");
    if (process.platform !== "win32") {
      chmodSync(wrReadOnly, 0o444);
    }

    const runNew = makeTestContext({ cwd: repoNew, home: homeNew });
    expect(await main(["migrate"], runNew.context)).toBe(0);
    if (process.platform !== "win32") {
      expect(statSync(join(runNew.laneConfigDir, "config.yaml")).mode & 0o777).toBe(0o644);
    }
  });

  test("skips canonical gitCommonDir inside active working tree while still scanning its config and info/exclude", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const active = join(root, "active");
    const bareDir = join(active, ".bare");
    mkdirSync(active, { recursive: true });
    git(root, ["init", "-b", "main", `--separate-git-dir=${bareDir}`, active]);
    git(active, ["config", "user.name", "Test Author"]);
    git(active, ["config", "user.email", "test@example.com"]);
    writeFileSync(join(active, "README.md"), "# Active\n", "utf8");
    git(active, ["add", "README.md"]);
    git(active, ["commit", "-m", "initial"]);

    writeFileSync(join(active, ".workrex.yaml"), "agent: claude\n", "utf8");
    writeFileSync(join(bareDir, ".workrex.yaml"), "agent: ignored-inside-bare\n", "utf8");
    mkdirSync(join(bareDir, "objects", "extra"), { recursive: true });
    writeFileSync(join(bareDir, "objects", "extra", "workrex-obj"), "workrex object text\n", "utf8");
    mkdirSync(join(bareDir, "info"), { recursive: true });
    writeFileSync(join(bareDir, "info", "exclude"), ".workrex.yaml\n", "utf8");
    git(active, ["config", "--local", "workrex.worktree.old.mode", "window"]);

    const { context, out, err } = makeTestContext({ cwd: active, home });
    expect(await main(["migrate"], context)).toBe(0);
    expect(err()).toBe("");
    expect(existsSync(join(active, ".lane.yaml"))).toBe(true);
    expect(existsSync(join(bareDir, ".lane.yaml"))).toBe(false);

    const output = out();
    expect(output).not.toContain("workrex-obj");
    expect(output).not.toContain("workrex object text");
    expect(output).not.toContain(`${join(bareDir, ".workrex.yaml")}`);
    expect(output).toContain(`${join(bareDir, "config")}:`);
    expect(output).toContain(`${join(bareDir, "info", "exclude")}:1: .workrex.yaml`);
  });

  test("re-resolves session before writeLane when planned session was null and refuses newly appearing working window", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const repo = initRepo(root);
    const wtRoot = join(root, "demo-repo__worktrees");

    const wtRaceNull = addWorktree(repo, join(wtRoot, "race-null"), "branch-race-null");
    git(repo, ["config", "--local", "workrex.worktree.race-null.mode", "window"]);

    const driver = createTestDriver({ id: "rex", epoch: "ep-race-null" });
    const refLate = await createSimulatedPane(driver, "late-pane");
    driver.setStatus(refLate, { state: "working" });

    let wrLookupCount = 0;
    driver.setFind((_host, name) => {
      if (name === "wr-race-null") {
        wrLookupCount++;
        return wrLookupCount >= 2 ? refLate : null;
      }
      return null;
    });

    const { context, out, err } = makeTestContext({ cwd: repo, home, driver });
    const code = await main(["migrate"], context);

    expect(code).toBe(EXIT.error);
    expect(wrLookupCount).toBe(2);
    expect(out()).toContain("race-null: refused (working; mid-run");
    expect(err()).toContain("race-null (working)");
    expect(await readLane(context.local, wtRaceNull)).toBeNull();
    expect(await listPointers(context)).toEqual([]);
  });

  test("preserves header, between-key, and inline comments and untouched quoting when merging user config", async () => {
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
        "post_create:",
        '  - echo "$WORKREX_HANDLE"',
        "agents:",
        "  fast:",
        "    command: claude",
        "",
      ].join("\n"),
      "utf8",
    );

    const existingLaneConfig = [
      "# Lane user config",
      "# Managed by hand — keep these notes",
      "agent: 'custom-edited' # inline comment on quoted scalar",
      "",
      "# Host definitions for remote execution",
      "hosts:",
      "  box-a:",
      '    os: "linux" # keep double quotes',
      "    projects: /srv/projects",
      "    rex: box-a",
      "",
    ].join("\n");
    const laneCfgPath = join(laneConfigDir, "config.yaml");
    writeFileSync(laneCfgPath, existingLaneConfig, "utf8");

    const dry = makeTestContext({ cwd: repo, home });
    expect(await main(["migrate", "--dry-run"], dry.context)).toBe(0);
    expect(dry.err()).toBe("");
    expect(dry.out()).toContain("Dry run: no files will be written.");
    expect(dry.out()).toContain("User config: would merge");
    expect(dry.out()).toContain("Added keys: worktree_dir, post_create, agents");
    expect(dry.out()).toContain("Renamed hook variables: WORKREX_HANDLE -> LANE_HANDLE");
    expect(readFileSync(laneCfgPath, "utf8")).toBe(existingLaneConfig);

    const run1 = makeTestContext({ cwd: repo, home });
    expect(await main(["migrate"], run1.context)).toBe(0);
    expect(run1.err()).toBe("");
    expect(run1.out()).toContain("User config: merged");
    expect(run1.out()).toContain("Added keys: worktree_dir, post_create, agents");

    const rawMerged = readFileSync(laneCfgPath, "utf8");
    expect(rawMerged.startsWith(existingLaneConfig)).toBe(true);
    expect(rawMerged).toContain("# Lane user config\n# Managed by hand — keep these notes\n");
    expect(rawMerged).toContain("agent: 'custom-edited' # inline comment on quoted scalar\n");
    expect(rawMerged).toContain("# Host definitions for remote execution\n");
    expect(rawMerged).toContain('    os: "linux" # keep double quotes\n');

    const parsed = /** @type {Record<string, unknown>} */ (parseYaml(rawMerged));
    expect(parsed.agent).toBe("custom-edited");
    expect(parsed.hosts).toEqual({
      "box-a": { os: "linux", projects: "/srv/projects", rex: "box-a" },
    });
    expect(parsed.worktree_dir).toBe("~/wt/{project}");
    expect(parsed.post_create).toEqual(['echo "$LANE_HANDLE"']);
    expect(parsed.agents).toEqual({ fast: { command: "claude" } });

    const loaded = await loadConfig(run1.context.local, { configDir: laneConfigDir, cwd: repo });
    expect(loaded.agent).toBe("custom-edited");
    expect(loaded.hosts["box-a"].os).toBe("linux");
    expect(loaded.hooks.post_create).toEqual(['echo "$LANE_HANDLE"']);
    expect(loaded.agents.fast.command).toBe("claude");

    const past = new Date("2025-04-04T00:00:00.000Z");
    utimesSync(laneCfgPath, past, past);
    const run2 = makeTestContext({ cwd: repo, home });
    expect(await main(["migrate"], run2.context)).toBe(0);
    expect(run2.out()).toContain("kept existing");
    expect(readFileSync(laneCfgPath, "utf8")).toBe(rawMerged);
    expect(statSync(laneCfgPath).mtimeMs).toBe(past.getTime());
  });

  test("preserves comments across missing trailing newline, document-end marker, comment-only config, and flow mapping fallback", async () => {
    // 1. Missing trailing newline with inline comment
    {
      const root = makeTempDir();
      const home = join(root, "home");
      const repo = initRepo(root);
      mkdirSync(join(home, ".config", "workrex"), { recursive: true });
      mkdirSync(join(home, ".config", "lane"), { recursive: true });
      writeFileSync(join(home, ".config", "workrex", "config.yaml"), "worktree_dir: ~/wt/{project}\n", "utf8");
      writeFileSync(
        join(home, ".config", "lane", "config.yaml"),
        "# header\nagent: 'custom' # no trailing newline",
        "utf8",
      );

      const { context, err } = makeTestContext({ cwd: repo, home });
      expect(await main(["migrate"], context)).toBe(0);
      expect(err()).toBe("");
      const raw = readFileSync(join(home, ".config", "lane", "config.yaml"), "utf8");
      expect(raw).toContain("# header\nagent: 'custom' # no trailing newline\n");
      const parsed = /** @type {Record<string, unknown>} */ (parseYaml(raw));
      expect(parsed).toEqual({ agent: "custom", worktree_dir: "~/wt/{project}" });
    }

    // 2. Document-end marker `...`
    {
      const root = makeTempDir();
      const home = join(root, "home");
      const repo = initRepo(root);
      mkdirSync(join(home, ".config", "workrex"), { recursive: true });
      mkdirSync(join(home, ".config", "lane"), { recursive: true });
      writeFileSync(join(home, ".config", "workrex", "config.yaml"), "worktree_dir: ~/wt/{project}\n", "utf8");
      writeFileSync(
        join(home, ".config", "lane", "config.yaml"),
        "---\n# top comment\nagent: 'custom'\n...\n# footer comment\n",
        "utf8",
      );

      const { context, err } = makeTestContext({ cwd: repo, home });
      expect(await main(["migrate"], context)).toBe(0);
      expect(err()).toBe("");
      const raw = readFileSync(join(home, ".config", "lane", "config.yaml"), "utf8");
      expect(raw).toContain("# top comment\nagent: 'custom'\n");
      expect(raw).toContain("...\n# footer comment\n");
      const parsed = /** @type {Record<string, unknown>} */ (parseYaml(raw));
      expect(parsed).toEqual({ agent: "custom", worktree_dir: "~/wt/{project}" });
    }

    // 3. Comment-only existing config
    {
      const root = makeTempDir();
      const home = join(root, "home");
      const repo = initRepo(root);
      mkdirSync(join(home, ".config", "workrex"), { recursive: true });
      mkdirSync(join(home, ".config", "lane"), { recursive: true });
      writeFileSync(join(home, ".config", "workrex", "config.yaml"), "agent: claude\n", "utf8");
      writeFileSync(join(home, ".config", "lane", "config.yaml"), "# placeholder config\n", "utf8");

      const { context, err } = makeTestContext({ cwd: repo, home });
      expect(await main(["migrate"], context)).toBe(0);
      expect(err()).toBe("");
      const raw = readFileSync(join(home, ".config", "lane", "config.yaml"), "utf8");
      expect(raw).toStartWith("# placeholder config\n");
      const parsed = /** @type {Record<string, unknown>} */ (parseYaml(raw));
      expect(parsed).toEqual({ agent: "claude" });
    }

    // 4. Flow-style root mapping falls back cleanly to valid YAML
    {
      const root = makeTempDir();
      const home = join(root, "home");
      const repo = initRepo(root);
      mkdirSync(join(home, ".config", "workrex"), { recursive: true });
      mkdirSync(join(home, ".config", "lane"), { recursive: true });
      writeFileSync(join(home, ".config", "workrex", "config.yaml"), "worktree_dir: ~/wt/{project}\n", "utf8");
      writeFileSync(join(home, ".config", "lane", "config.yaml"), "{ agent: 'custom' }\n", "utf8");

      const { context, err } = makeTestContext({ cwd: repo, home });
      expect(await main(["migrate"], context)).toBe(0);
      expect(err()).toBe("");
      const raw = readFileSync(join(home, ".config", "lane", "config.yaml"), "utf8");
      const parsed = /** @type {Record<string, unknown>} */ (parseYaml(raw));
      expect(parsed).toEqual({ agent: "custom", worktree_dir: "~/wt/{project}" });
    }
  });
});
