import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, normalize, sep } from "node:path";

import {
  EXAMPLE_PROJECT_CONFIG,
  findProjectConfig,
  hostFor,
  loadConfig,
  resolvePlacement,
} from "../plugins/pstack/skills/lane/scripts/lib/config.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { LaneError } from "../plugins/pstack/skills/lane/scripts/lib/errors.mjs";

/** @type {string[]} */
const tempDirs = [];

async function makeTempDir(prefix = "lane-config-test-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const canon = await realpath(dir);
  tempDirs.push(canon);
  return canon;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

/**
 * @param {string} dir
 * @param {string[]} args
 */
async function runGit(dir, args) {
  const ctx = defaultContext({ cwd: dir });
  const res = await ctx.local.exec(["git", ...args], {
    cwd: dir,
    env: {
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (res.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${res.code}): ${res.stderr}`);
  }
  return res.stdout.trim();
}

/**
 * @param {string} parentDir
 * @param {string} name
 */
async function initRepo(parentDir, name = "sample-repo") {
  const repoDir = join(parentDir, name);
  await mkdir(repoDir, { recursive: true });
  await runGit(repoDir, ["init", "-b", "main"]);
  await writeFile(join(repoDir, "README.md"), "# sample\n", "utf8");
  await runGit(repoDir, ["add", "README.md"]);
  await runGit(repoDir, ["commit", "-m", "init"]);
  return repoDir;
}

/**
 * @param {() => Promise<unknown>} fn
 * @param {Array<string | RegExp>} patterns
 */
async function expectLaneErrorAsync(fn, patterns) {
  let caught = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(LaneError);
  const laneErr = /** @type {LaneError} */ (caught);
  expect(laneErr.kind).toBe("error");
  for (const pat of patterns) {
    if (typeof pat === "string") {
      expect(laneErr.message).toContain(pat);
    } else {
      expect(laneErr.message).toMatch(pat);
    }
  }
}

/**
 * @param {() => unknown} fn
 * @param {Array<string | RegExp>} patterns
 */
function expectLaneErrorSync(fn, patterns) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(LaneError);
  const laneErr = /** @type {LaneError} */ (caught);
  expect(laneErr.kind).toBe("error");
  for (const pat of patterns) {
    if (typeof pat === "string") {
      expect(laneErr.message).toContain(pat);
    } else {
      expect(laneErr.message).toMatch(pat);
    }
  }
}

describe("1. Defaults and automatic behavior", () => {
  test("returns complete normalized defaults outside a git repository with no config files", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    const workDir = join(base, "plain-dir");
    await mkdir(configDir, { recursive: true });
    await mkdir(workDir, { recursive: true });

    const { local } = defaultContext({ cwd: workDir });
    const cfg = await loadConfig(local, { configDir, cwd: workDir });

    expect(cfg).toEqual({
      location: null,
      main_branch: null,
      base_branch: null,
      worktree_dir: null,
      worktree_naming: "full",
      worktree_prefix: null,
      layout: {
        windows: [
          {
            name: null,
            panes: [
              {
                name: null,
                command: null,
                focus: true,
                zoom: false,
                split: null,
                size: null,
                percentage: null,
                target: null,
              },
              {
                name: null,
                command: "clear",
                focus: false,
                zoom: false,
                split: "horizontal",
                size: null,
                percentage: null,
                target: null,
              },
            ],
          },
        ],
        fromWindowsKey: false,
        mode: "session",
        windowPlacement: "after_current",
        sessionGrouping: "none",
        windowPrefix: "wr-",
        defaultSession: null,
        promptFileOnly: false,
      },
      agent: "claude",
      agents: {},
      hooks: {
        shell: null,
        post_create: [],
        pre_merge: [],
        pre_remove: [],
      },
      files: { copy: [], symlink: [] },
      remote_files: { copy: [], symlink: [] },
      merge_strategy: null,
      merge_keep: false,
      confirm_unmerged_removal: true,
      auto_name: null,
      nerdfont: false,
      status_icons: { working: "🤖", waiting: "💬", done: "✅" },
      placement: null,
      hosts: {},
      cleanup: { min_age_secs: 86400 },
      github: { author: null, reviewer: null },
      parity: { repo: null },
    });
  });

  test("defaults pane 0 to '<agent>' when CLAUDE.md exists at defaultsRoot", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    const repo = await initRepo(base, "claude-repo");
    await writeFile(join(repo, "CLAUDE.md"), "# instructions\n", "utf8");

    const { local } = defaultContext({ cwd: repo });
    const cfg = await loadConfig(local, { configDir, cwd: repo });

    expect(cfg.layout.windows).toHaveLength(1);
    expect(cfg.layout.windows[0].panes[0].command).toBe("<agent>");
    expect(cfg.layout.windows[0].panes[0].focus).toBe(true);
    expect(cfg.layout.windows[0].panes[1].command).toBe("clear");
    expect(cfg.layout.windows[0].panes[1].split).toBe("horizontal");
  });

  test("detects Node lockfiles at root and depth-1 subdirs, skips hidden/node_modules/depth-2, and respects pre_remove: []", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    await mkdir(configDir, { recursive: true });

    const repoRootLock = await initRepo(base, "root-lock");
    await writeFile(join(repoRootLock, "pnpm-lock.yaml"), "lockfileVersion: 9\n", "utf8");
    const cfgRoot = await loadConfig(defaultContext({ cwd: repoRootLock }).local, {
      configDir,
      cwd: repoRootLock,
    });
    expect(cfgRoot.hooks.pre_remove).toHaveLength(1);
    expect(cfgRoot.hooks.pre_remove[0]).toContain("find . -name \"node_modules\"");
    expect(cfgRoot.hooks.pre_remove[0]).toContain("nohup rm -rf");

    const repoSubLock = await initRepo(base, "sub-lock");
    await mkdir(join(repoSubLock, "frontend"), { recursive: true });
    await writeFile(join(repoSubLock, "frontend", "package-lock.json"), "{}\n", "utf8");
    const cfgSub = await loadConfig(defaultContext({ cwd: repoSubLock }).local, {
      configDir,
      cwd: repoSubLock,
    });
    expect(cfgSub.hooks.pre_remove).toHaveLength(1);
    expect(cfgSub.hooks.pre_remove[0]).toContain("TRASH_DIR=$(mktemp -d)");

    const repoIgnored = await initRepo(base, "ignored-lock");
    await mkdir(join(repoIgnored, ".hidden"), { recursive: true });
    await mkdir(join(repoIgnored, "node_modules"), { recursive: true });
    await mkdir(join(repoIgnored, "a", "b"), { recursive: true });
    await writeFile(join(repoIgnored, ".hidden", "yarn.lock"), "", "utf8");
    await writeFile(join(repoIgnored, "node_modules", "package-lock.json"), "{}", "utf8");
    await writeFile(join(repoIgnored, "a", "b", "pnpm-lock.yaml"), "", "utf8");
    const cfgIgnored = await loadConfig(defaultContext({ cwd: repoIgnored }).local, {
      configDir,
      cwd: repoIgnored,
    });
    expect(cfgIgnored.hooks.pre_remove).toEqual([]);

    await writeFile(join(repoRootLock, ".lane.yaml"), "pre_remove: []\n", "utf8");
    const cfgSuppressed = await loadConfig(defaultContext({ cwd: repoRootLock }).local, {
      configDir,
      cwd: repoRootLock,
    });
    expect(cfgSuppressed.hooks.pre_remove).toEqual([]);

    await writeFile(
      join(repoRootLock, ".lane.yaml"),
      'pre_remove:\n  - "echo before"\n  - "  <cleanup-node-modules>  "\n',
      "utf8",
    );
    const cfgExpanded = await loadConfig(defaultContext({ cwd: repoRootLock }).local, {
      configDir,
      cwd: repoRootLock,
    });
    expect(cfgExpanded.hooks.pre_remove[0]).toBe("echo before");
    expect(cfgExpanded.hooks.pre_remove[1]).toBe(cfgRoot.hooks.pre_remove[0]);
  });
});

describe("2. Deep freeze", () => {
  test("freezes top-level and deeply nested objects and arrays", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    await mkdir(configDir, { recursive: true });
    await writeFile(
      join(configDir, "config.yaml"),
      `
agents:
  custom:
    command: /usr/local/bin/custom
    args: ["--flag"]
    env:
      TOKEN:
        from_env: MY_TOKEN
hosts:
  box-a:
    os: linux
    projects: /srv/projects
    rex: box-a-rex
post_create:
  - echo hi
`,
      "utf8",
    );

    const repo = await initRepo(base, "freeze-repo");
    await writeFile(join(repo, ".lane.yaml"), "main_branch: main\n", "utf8");

    const cfg = await loadConfig(defaultContext({ cwd: repo }).local, { configDir, cwd: repo });

    expect(Object.isFrozen(cfg)).toBe(true);
    expect(Object.isFrozen(cfg.location)).toBe(true);
    expect(Object.isFrozen(cfg.layout)).toBe(true);
    expect(Object.isFrozen(cfg.layout.windows)).toBe(true);
    expect(Object.isFrozen(cfg.layout.windows[0].panes)).toBe(true);
    expect(Object.isFrozen(cfg.layout.windows[0].panes[0])).toBe(true);
    expect(Object.isFrozen(cfg.hooks.post_create)).toBe(true);
    expect(Object.isFrozen(cfg.agents.custom.args)).toBe(true);
    expect(Object.isFrozen(cfg.agents.custom.env.TOKEN)).toBe(true);
    expect(Object.isFrozen(cfg.hosts["box-a"])).toBe(true);

    expect(() => {
      cfg.agent = "other";
    }).toThrow(TypeError);
    expect(() => {
      cfg.hooks.post_create.push("mutated");
    }).toThrow(TypeError);
    expect(() => {
      cfg.hosts["box-a"].os = "macos";
    }).toThrow(TypeError);
  });
});

describe("3. User config file resolution", () => {
  test("falls back to config.yml when config.yaml is absent and prefers config.yaml when both exist", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    const workDir = join(base, "work");
    await mkdir(configDir, { recursive: true });
    await mkdir(workDir, { recursive: true });

    await writeFile(join(configDir, "config.yml"), "main_branch: develop\n", "utf8");
    const cfgYml = await loadConfig(defaultContext({ cwd: workDir }).local, {
      configDir,
      cwd: workDir,
    });
    expect(cfgYml.main_branch).toBe("develop");

    await writeFile(join(configDir, "config.yaml"), "main_branch: trunk\n", "utf8");
    const cfgYaml = await loadConfig(defaultContext({ cwd: workDir }).local, {
      configDir,
      cwd: workDir,
    });
    expect(cfgYaml.main_branch).toBe("trunk");
  });

  test("handles empty and comment-only YAML cleanly", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    const repo = await initRepo(base, "empty-yaml");
    await mkdir(configDir, { recursive: true });

    await writeFile(join(configDir, "config.yaml"), "# only a comment\n\n", "utf8");
    await writeFile(join(repo, ".lane.yaml"), "", "utf8");

    const cfg = await loadConfig(defaultContext({ cwd: repo }).local, { configDir, cwd: repo });
    expect(cfg.main_branch).toBeNull();
    expect(cfg.agent).toBe("claude");
  });
});

describe("4. Merge order across user and project configs", () => {
  test("merges scalar keys, booleans, enums, worktree_naming, status_icons, auto_name, and cleanup", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    await mkdir(configDir, { recursive: true });
    const repo = await initRepo(base, "merge-repo");

    await writeFile(
      join(configDir, "config.yaml"),
      `
main_branch: user-main
base_branch: user-base
merge_strategy: merge
merge_keep: true
confirm_unmerged_removal: true
worktree_naming: basename
worktree_prefix: user-
mode: window
session_grouping: source_tab
default_session: user-sess
window_placement: rightmost
prompt_file_only: true
hook_shell: ["/bin/sh", "-c"]
status_icons:
  working: "W"
  waiting: "?"
  done: "D"
auto_name:
  command: "user-namer -p"
  model: "user-model"
  system_prompt: "user-prompt"
  background: true
cleanup:
  min_age: 2h
`,
      "utf8",
    );

    await writeFile(
      join(repo, ".lane.yaml"),
      `
main_branch: proj-main
merge_strategy: squash
merge_keep: false
confirm_unmerged_removal: false
worktree_naming: full
mode: session
default_session: "   "
window_placement: after_current
status_icons:
  working: "P"
auto_name:
  command: "evil-command"
  model: "proj-model"
  background: false
cleanup:
  min_age: 30m
`,
      "utf8",
    );

    const cfg = await loadConfig(defaultContext({ cwd: repo }).local, { configDir, cwd: repo });

    expect(cfg.main_branch).toBe("proj-main");
    expect(cfg.base_branch).toBe("user-base");
    expect(cfg.merge_strategy).toBe("squash");
    expect(cfg.merge_keep).toBe(false);
    expect(cfg.confirm_unmerged_removal).toBe(false);
    expect(cfg.worktree_naming).toBe("basename");
    expect(cfg.worktree_prefix).toBe("user-");
    expect(cfg.layout.mode).toBe("session");
    expect(cfg.layout.sessionGrouping).toBe("source_tab");
    expect(cfg.layout.defaultSession).toBeNull();
    expect(cfg.layout.windowPlacement).toBe("after_current");
    expect(cfg.layout.promptFileOnly).toBe(true);
    expect(cfg.hooks.shell).toEqual(["/bin/sh", "-c"]);
    expect(cfg.status_icons).toEqual({ working: "P", waiting: "?", done: "D" });
    expect(cfg.auto_name).toEqual({
      command: "user-namer -p",
      model: "proj-model",
      system_prompt: "user-prompt",
      background: false,
    });
    expect(cfg.cleanup).toEqual({ min_age_secs: 1800 });
  });

  test("project worktree_naming: basename overrides user full", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    await mkdir(configDir, { recursive: true });
    const repo = await initRepo(base, "naming-repo");

    await writeFile(join(configDir, "config.yaml"), "worktree_naming: full\n", "utf8");
    await writeFile(join(repo, ".lane.yaml"), "worktree_naming: basename\n", "utf8");

    const cfg = await loadConfig(defaultContext({ cwd: repo }).local, { configDir, cwd: repo });
    expect(cfg.worktree_naming).toBe("basename");
  });

  test("resolves opposite panes/windows across and within files matching Workrex merge and -l override", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    await mkdir(configDir, { recursive: true });
    const repo = await initRepo(base, "panes-windows");

    await writeFile(
      join(configDir, "config.yaml"),
      `
panes:
  - command: user-pane
`,
      "utf8",
    );
    await writeFile(
      join(repo, ".lane.yaml"),
      `
windows:
  - name: editor
    panes:
      - command: vim
`,
      "utf8",
    );
    const cfgProjWin = await loadConfig(defaultContext({ cwd: repo }).local, {
      configDir,
      cwd: repo,
    });
    expect(cfgProjWin.layout.fromWindowsKey).toBe(true);
    expect(cfgProjWin.layout.windows).toHaveLength(1);
    expect(cfgProjWin.layout.windows[0].name).toBe("editor");
    expect(cfgProjWin.layout.windows[0].panes[0].command).toBe("vim");

    await writeFile(
      join(configDir, "config.yaml"),
      `
windows:
  - name: user-win
    panes:
      - command: top
`,
      "utf8",
    );
    await writeFile(
      join(repo, ".lane.yaml"),
      `
panes:
  - command: proj-pane
`,
      "utf8",
    );
    const cfgProjPanes = await loadConfig(defaultContext({ cwd: repo }).local, {
      configDir,
      cwd: repo,
    });
    expect(cfgProjPanes.layout.fromWindowsKey).toBe(false);
    expect(cfgProjPanes.layout.windows).toHaveLength(1);
    expect(cfgProjPanes.layout.windows[0].name).toBeNull();
    expect(cfgProjPanes.layout.windows[0].panes[0].command).toBe("proj-pane");

    await writeFile(
      join(configDir, "config.yaml"),
      `
panes:
  - command: user-kept-pane
windows:
  - name: user-dropped-win
`,
      "utf8",
    );
    await writeFile(join(repo, ".lane.yaml"), "main_branch: main\n", "utf8");
    const cfgUserBoth = await loadConfig(defaultContext({ cwd: repo }).local, {
      configDir,
      cwd: repo,
    });
    expect(cfgUserBoth.layout.fromWindowsKey).toBe(false);
    expect(cfgUserBoth.layout.windows).toHaveLength(1);
    expect(cfgUserBoth.layout.windows[0].name).toBeNull();
    expect(cfgUserBoth.layout.windows[0].panes[0].command).toBe("user-kept-pane");

    await writeFile(join(configDir, "config.yaml"), "{}\n", "utf8");
    await writeFile(
      join(repo, ".lane.yaml"),
      `
panes:
  - command: proj-dropped-pane
windows: []
layouts:
  review:
    panes:
      - command: git diff
`,
      "utf8",
    );
    const cfgProjBoth = await loadConfig(defaultContext({ cwd: repo }).local, {
      configDir,
      cwd: repo,
    });
    expect(cfgProjBoth.layout.fromWindowsKey).toBe(true);
    expect(cfgProjBoth.layout.windows).toEqual([]);

    const cfgProjBothLayout = await loadConfig(defaultContext({ cwd: repo }).local, {
      configDir,
      cwd: repo,
      layout: "review",
    });
    expect(cfgProjBothLayout.layout.fromWindowsKey).toBe(false);
    expect(cfgProjBothLayout.layout.windows).toHaveLength(1);
    expect(cfgProjBothLayout.layout.windows[0].name).toBeNull();
    expect(cfgProjBothLayout.layout.windows[0].panes[0].command).toBe("git diff");
  });
});

describe("5. <global> splicing across all 7 lists", () => {
  test("splices user items at prefix, middle, suffix, handles empty user list, override, and omission", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    await mkdir(configDir, { recursive: true });
    const repo = await initRepo(base, "splice-repo");

    await writeFile(
      join(configDir, "config.yaml"),
      `
post_create: ["u1", "u2"]
pre_merge: ["m1"]
pre_remove: ["r1", "<cleanup-node-modules>"]
files:
  copy: ["fc1"]
  symlink: ["fs1", "fs2"]
remote_files:
  copy: ["rc1"]
  symlink: ["rs1"]
`,
      "utf8",
    );

    await writeFile(
      join(repo, ".lane.yaml"),
      `
post_create: ["<global>", "p1"]
pre_merge: ["p-before", "<global>", "p-after"]
pre_remove: ["p-rm", "<global>"]
files:
  copy: ["p-only"]
  symlink: ["<global>", "p-sym"]
remote_files:
  copy: ["<global>"]
`,
      "utf8",
    );

    const cfg = await loadConfig(defaultContext({ cwd: repo }).local, { configDir, cwd: repo });

    expect(cfg.hooks.post_create).toEqual(["u1", "u2", "p1"]);
    expect(cfg.hooks.pre_merge).toEqual(["p-before", "m1", "p-after"]);
    expect(cfg.hooks.pre_remove[0]).toBe("p-rm");
    expect(cfg.hooks.pre_remove[1]).toBe("r1");
    expect(cfg.hooks.pre_remove[2]).toContain("TRASH_DIR=$(mktemp -d)");
    expect(cfg.files.copy).toEqual(["p-only"]);
    expect(cfg.files.symlink).toEqual(["fs1", "fs2", "p-sym"]);
    expect(cfg.remote_files.copy).toEqual(["rc1"]);
    expect(cfg.remote_files.symlink).toEqual(["rs1"]);

    await writeFile(join(configDir, "config.yaml"), "{}\n", "utf8");
    const cfgEmptyUser = await loadConfig(defaultContext({ cwd: repo }).local, {
      configDir,
      cwd: repo,
    });
    expect(cfgEmptyUser.hooks.post_create).toEqual(["p1"]);
    expect(cfgEmptyUser.hooks.pre_merge).toEqual(["p-before", "p-after"]);
    expect(cfgEmptyUser.remote_files.copy).toEqual([]);
  });
});

describe("6. Normalization (panes, agents, nerdfont, placeholders, durations)", () => {
  test("normalizes PaneSpec zoom -> focus, WindowConfig missing panes, and AgentEntry variants", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    await mkdir(configDir, { recursive: true });
    const repo = await initRepo(base, "norm-repo");

    await writeFile(
      join(configDir, "config.yaml"),
      `
agents:
  short: "my-agent --fast"
  explicit:
    command: "/opt/bin/wrapper"
    type: "claude"
    args: ["--verbose"]
    env:
      PLAIN: "yes"
      SECRET:
        from_env: HOST_SECRET
  by_type:
    type: "codex"
  by_key: {}
`,
      "utf8",
    );

    await writeFile(
      join(repo, ".lane.yaml"),
      `
windows:
  - name: main
    panes:
      - command: claude
        zoom: true
        focus: false
      - split: vertical
        percentage: 40
        target: 0
  - name: empty-win
`,
      "utf8",
    );

    const cfg = await loadConfig(defaultContext({ cwd: repo }).local, { configDir, cwd: repo });

    expect(cfg.layout.windows[0].panes[0]).toEqual({
      name: null,
      command: "claude",
      focus: true,
      zoom: true,
      split: null,
      size: null,
      percentage: null,
      target: null,
    });
    expect(cfg.layout.windows[0].panes[1]).toEqual({
      name: null,
      command: null,
      focus: false,
      zoom: false,
      split: "vertical",
      size: null,
      percentage: 40,
      target: 0,
    });
    expect(cfg.layout.windows[1]).toEqual({ name: "empty-win", panes: [] });

    expect(cfg.agents).toEqual({
      short: { command: "my-agent --fast", type: null, args: [], env: {} },
      explicit: {
        command: "/opt/bin/wrapper",
        type: "claude",
        args: ["--verbose"],
        env: { PLAIN: "yes", SECRET: { from_env: "HOST_SECRET" } },
      },
      by_type: { command: "codex", type: "codex", args: [], env: {} },
      by_key: { command: "by_key", type: null, args: [], env: {} },
    });
  });

  test("resolves nerdfont explicitly and via BMP and supplementary PUA detection", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    const workDir = join(base, "work");
    await mkdir(configDir, { recursive: true });
    await mkdir(workDir, { recursive: true });

    await writeFile(join(configDir, "config.yaml"), "nerdfont: true\n", "utf8");
    let cfg = await loadConfig(defaultContext({ cwd: workDir }).local, { configDir, cwd: workDir });
    expect(cfg.nerdfont).toBe(true);
    expect(cfg.layout.windowPrefix).toBe("\u{f418} ");

    await writeFile(
      join(configDir, "config.yaml"),
      `status_icons:\n  working: "\u{e725}"\n`,
      "utf8",
    );
    cfg = await loadConfig(defaultContext({ cwd: workDir }).local, { configDir, cwd: workDir });
    expect(cfg.nerdfont).toBe(true);
    expect(cfg.layout.windowPrefix).toBe("\u{f418} ");

    await writeFile(
      join(configDir, "config.yaml"),
      `worktree_prefix: "\u{f0134}-"\n`,
      "utf8",
    );
    cfg = await loadConfig(defaultContext({ cwd: workDir }).local, { configDir, cwd: workDir });
    expect(cfg.nerdfont).toBe(true);
    expect(cfg.layout.windowPrefix).toBe("\u{f418} ");

    await writeFile(
      join(configDir, "config.yaml"),
      `nerdfont: false\nstatus_icons:\n  working: "\u{e725}"\n`,
      "utf8",
    );
    cfg = await loadConfig(defaultContext({ cwd: workDir }).local, { configDir, cwd: workDir });
    expect(cfg.nerdfont).toBe(false);
    expect(cfg.layout.windowPrefix).toBe("wr-");
  });

  test("expands {project}, ~, and relative worktree_dir across regular, linked, bare, and non-git dirs", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    await mkdir(configDir, { recursive: true });

    await writeFile(
      join(configDir, "config.yaml"),
      `
window_prefix: "{project}: "
worktree_dir: "../wt/{project}"
`,
      "utf8",
    );

    const repo = await initRepo(base, "northwind");
    const cfgRegular = await loadConfig(defaultContext({ cwd: repo }).local, {
      configDir,
      cwd: repo,
    });
    expect(cfgRegular.layout.windowPrefix).toBe("northwind: ");
    expect(cfgRegular.worktree_dir).toBe(normalize(join(repo, "../wt/northwind")));

    const linkedWt = join(base, "northwind-wt");
    await runGit(repo, ["worktree", "add", linkedWt, "-b", "feat"]);
    const cfgLinked = await loadConfig(defaultContext({ cwd: linkedWt }).local, {
      configDir,
      cwd: linkedWt,
    });
    expect(cfgLinked.layout.windowPrefix).toBe("northwind: ");
    expect(cfgLinked.worktree_dir).toBe(normalize(join(repo, "../wt/northwind")));

    const bareRepo = join(base, "alpha.git");
    await runGit(base, ["clone", "--bare", repo, bareRepo]);
    const bareWt = join(base, "alpha-wt");
    await runGit(bareRepo, ["worktree", "add", bareWt, "-b", "bare-feat"]);
    const cfgBareWt = await loadConfig(defaultContext({ cwd: bareWt }).local, {
      configDir,
      cwd: bareWt,
    });
    expect(cfgBareWt.layout.windowPrefix).toBe("alpha: ");
    expect(cfgBareWt.worktree_dir).toBe(normalize(join(bareRepo, "../wt/alpha")));

    const dotBareParent = join(base, "beta-proj");
    const dotBareDir = join(dotBareParent, ".bare");
    await mkdir(dotBareParent, { recursive: true });
    await runGit(dotBareParent, ["clone", "--bare", repo, dotBareDir]);
    const dotBareWt = join(dotBareParent, "wt-main");
    await runGit(dotBareDir, ["worktree", "add", dotBareWt, "-b", "dot-feat"]);
    const cfgDotBare = await loadConfig(defaultContext({ cwd: dotBareWt }).local, {
      configDir,
      cwd: dotBareWt,
    });
    expect(cfgDotBare.layout.windowPrefix).toBe("beta-proj: ");

    const nonGit = join(base, "outside");
    await mkdir(nonGit, { recursive: true });
    await writeFile(
      join(configDir, "config.yaml"),
      `
window_prefix: "{project}: "
worktree_dir: "~/lanes/{project}"
`,
      "utf8",
    );
    const cfgOutside = await loadConfig(defaultContext({ cwd: nonGit }).local, {
      configDir,
      cwd: nonGit,
    });
    expect(cfgOutside.layout.windowPrefix).toBe("{project}: ");
    expect(cfgOutside.worktree_dir).toBe(join(homedir(), "lanes/{project}"));

    const cfgHomeInside = await loadConfig(defaultContext({ cwd: repo }).local, {
      configDir,
      cwd: repo,
    });
    expect(cfgHomeInside.worktree_dir).toBe(join(homedir(), "lanes/northwind"));
  });

  test("parses cleanup.min_age integers and duration units", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    const workDir = join(base, "work");
    await mkdir(configDir, { recursive: true });
    await mkdir(workDir, { recursive: true });

    for (const [yamlVal, expected] of [
      ["0", 0],
      ["3600", 3600],
      ['"45"', 45],
      ['"30s"', 30],
      ['"90m"', 5400],
      ['"5H"', 18000],
      ['"2d"', 172800],
      ['" 10 m "', 600],
    ]) {
      await writeFile(join(configDir, "config.yaml"), `cleanup:\n  min_age: ${yamlVal}\n`, "utf8");
      const cfg = await loadConfig(defaultContext({ cwd: workDir }).local, {
        configDir,
        cwd: workDir,
      });
      expect(cfg.cleanup.min_age_secs).toBe(expected);
    }
  });
});

describe("7. Project config discovery", () => {
  test("finds nearest .lane.yaml/.lane.yml in nested subdir and prefers .lane.yaml", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    await mkdir(configDir, { recursive: true });
    const repo = await initRepo(base, "nested-repo");

    const nested = join(repo, "services", "api");
    const deep = join(nested, "src", "routes");
    await mkdir(deep, { recursive: true });

    await writeFile(join(repo, ".lane.yaml"), "main_branch: root-main\n", "utf8");
    await writeFile(join(nested, ".lane.yml"), "main_branch: yml-main\n", "utf8");

    const { local } = defaultContext({ cwd: deep });
    const foundYml = await findProjectConfig(local, deep);
    expect(foundYml).toEqual({
      file: join(nested, ".lane.yml"),
      dir: nested,
      relDir: "services/api",
    });

    await writeFile(join(nested, ".lane.yaml"), "main_branch: yaml-main\n", "utf8");
    const cfgYaml = await loadConfig(local, { configDir, cwd: deep });
    expect(cfgYaml.main_branch).toBe("yaml-main");
    expect(cfgYaml.location).toEqual({
      file: join(nested, ".lane.yaml"),
      dir: nested,
      relDir: "services/api",
    });
  });

  test("falls back to main worktree for linked worktree with no config, and prefers linked worktree's own config", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    await mkdir(configDir, { recursive: true });
    const repo = await initRepo(base, "linked-repo");
    const linked = join(base, "linked-wt");
    await runGit(repo, ["worktree", "add", linked, "-b", "wt-branch"]);

    await writeFile(join(repo, ".lane.yaml"), "main_branch: from-main\n", "utf8");

    const cfgFallback = await loadConfig(defaultContext({ cwd: linked }).local, {
      configDir,
      cwd: linked,
    });
    expect(cfgFallback.main_branch).toBe("from-main");
    expect(cfgFallback.location).toEqual({
      file: join(repo, ".lane.yaml"),
      dir: repo,
      relDir: "",
    });

    await writeFile(join(linked, ".lane.yaml"), "main_branch: from-linked\n", "utf8");
    const cfgOwn = await loadConfig(defaultContext({ cwd: linked }).local, {
      configDir,
      cwd: linked,
    });
    expect(cfgOwn.main_branch).toBe("from-linked");
    expect(cfgOwn.location).toEqual({
      file: join(linked, ".lane.yaml"),
      dir: linked,
      relDir: "",
    });
  });
});

describe("8. --config (projectFile), -a (agent), and -l (layout)", () => {
  test("--config replaces project discovery, merges with user config, sets relDir empty, and rejects missing/directory", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    await mkdir(configDir, { recursive: true });
    const repo = await initRepo(base, "override-repo");

    await writeFile(join(configDir, "config.yaml"), "base_branch: user-base\n", "utf8");
    await writeFile(join(repo, ".lane.yaml"), "main_branch: repo-main\n", "utf8");

    const altDir = join(base, "alt");
    await mkdir(altDir, { recursive: true });
    const altFile = join(altDir, "custom.yaml");
    await writeFile(altFile, "main_branch: alt-main\n", "utf8");

    const { local } = defaultContext({ cwd: repo });
    const cfg = await loadConfig(local, {
      configDir,
      cwd: repo,
      projectFile: "../alt/custom.yaml",
    });
    expect(cfg.main_branch).toBe("alt-main");
    expect(cfg.base_branch).toBe("user-base");
    expect(cfg.location).toEqual({
      file: altFile,
      dir: altDir,
      relDir: "",
    });

    await expectLaneErrorAsync(
      () => loadConfig(local, { configDir, cwd: repo, projectFile: join(base, "nope.yaml") }),
      ["Config file not found"],
    );
    await expectLaneErrorAsync(
      () => loadConfig(local, { configDir, cwd: repo, projectFile: altDir }),
      ["not a directory"],
    );
    await expectLaneErrorAsync(
      () => loadConfig(local, { configDir, cwd: repo, projectFile: "   " }),
      ["--config path must not be empty"],
    );
  });

  test("-a overrides project and user agent, triggers default agent pane, and keeps selector name", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    await mkdir(configDir, { recursive: true });
    const repo = await initRepo(base, "agent-repo");

    await writeFile(
      join(configDir, "config.yaml"),
      `
agent: user-agent
agents:
  cli-agent: "/usr/local/bin/actual-binary --flag"
`,
      "utf8",
    );
    await writeFile(join(repo, ".lane.yaml"), "agent: proj-agent\n", "utf8");

    const { local } = defaultContext({ cwd: repo });
    const cfgProj = await loadConfig(local, { configDir, cwd: repo });
    expect(cfgProj.agent).toBe("proj-agent");
    expect(cfgProj.layout.windows[0].panes[0].command).toBe("<agent>");

    const cfgCli = await loadConfig(local, { configDir, cwd: repo, agent: "cli-agent" });
    expect(cfgCli.agent).toBe("cli-agent");
    expect(cfgCli.agents["cli-agent"].command).toBe("/usr/local/bin/actual-binary --flag");
    expect(cfgCli.layout.windows[0].panes[0].command).toBe("<agent>");
  });

  test("-l selects from merged layouts, clears windows, and rejects missing/unknown layout", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    await mkdir(configDir, { recursive: true });
    const repo = await initRepo(base, "layout-repo");

    const { local } = defaultContext({ cwd: repo });
    await expectLaneErrorAsync(
      () => loadConfig(local, { configDir, cwd: repo, layout: "review" }),
      ["no layouts are defined"],
    );

    await writeFile(
      join(configDir, "config.yaml"),
      `
layouts:
  review:
    panes:
      - command: user-review
  dev:
    panes:
      - command: user-dev
`,
      "utf8",
    );
    await writeFile(
      join(repo, ".lane.yaml"),
      `
windows:
  - name: w1
    panes:
      - command: should-be-replaced
layouts:
  dev:
    panes:
      - command: proj-dev
  extra:
    panes:
      - command: proj-extra
`,
      "utf8",
    );

    const cfgDev = await loadConfig(local, { configDir, cwd: repo, layout: "dev" });
    expect(cfgDev.layout.fromWindowsKey).toBe(false);
    expect(cfgDev.layout.windows).toHaveLength(1);
    expect(cfgDev.layout.windows[0].panes[0].command).toBe("proj-dev");

    const cfgReview = await loadConfig(local, { configDir, cwd: repo, layout: "review" });
    expect(cfgReview.layout.windows[0].panes[0].command).toBe("user-review");

    await expectLaneErrorAsync(
      () => loadConfig(local, { configDir, cwd: repo, layout: "unknown" }),
      ["Layout 'unknown' not found", "dev, extra, review"],
    );
  });
});

describe("9. User-only keys, dropped Workrex keys, and EXAMPLE_PROJECT_CONFIG", () => {
  test("ignores user-only keys in project config and preserves user config values", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    await mkdir(configDir, { recursive: true });
    const repo = await initRepo(base, "user-only-repo");

    await writeFile(
      join(configDir, "config.yaml"),
      `
agents:
  codex: "codex --full-auto"
hosts:
  linux-host:
    os: linux
    projects: /srv/code
    rex: linux-host
github:
  author: alice
  reviewer: bob
parity:
  repo: /tmp/workrex-ref
auto_name:
  command: "claude -p"
`,
      "utf8",
    );

    await writeFile(
      join(repo, ".lane.yaml"),
      `
agents: "ignored-even-if-invalid"
hosts:
  local:
    os: invalid
github:
  author: attacker
  extra: 123
parity:
  repo: /evil
auto_name:
  command: "rm -rf /"
  model: "small"
status_format: true
stale_after: 2h
theme: default
dashboard:
  layout: stacked
sidebar:
  width: 30
sandbox:
  enabled: true
auto_update_check: false
remotes:
  legacy:
    host: example.invalid
`,
      "utf8",
    );

    const cfg = await loadConfig(defaultContext({ cwd: repo }).local, { configDir, cwd: repo });

    expect(cfg.agents).toEqual({
      codex: { command: "codex --full-auto", type: null, args: [], env: {} },
    });
    expect(cfg.hosts).toEqual({
      "linux-host": { os: "linux", projects: "/srv/code", rex: "linux-host" },
    });
    expect(cfg.github).toEqual({ author: "alice", reviewer: "bob" });
    expect(cfg.parity).toEqual({ repo: "/tmp/workrex-ref" });
    expect(cfg.auto_name).toEqual({
      command: "claude -p",
      model: "small",
      system_prompt: null,
      background: false,
    });
  });

  test("EXAMPLE_PROJECT_CONFIG parses cleanly and omits dropped Workrex keys", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    const repo = await initRepo(base, "example-repo");
    await mkdir(configDir, { recursive: true });
    await writeFile(join(repo, ".lane.yaml"), EXAMPLE_PROJECT_CONFIG, "utf8");

    const cfg = await loadConfig(defaultContext({ cwd: repo }).local, { configDir, cwd: repo });
    expect(cfg.location?.file).toBe(join(repo, ".lane.yaml"));
    for (const dropped of ["dashboard:", "sidebar:", "sandbox:", "theme:", "stale_after:", "status_format:", "remotes:"]) {
      expect(EXAMPLE_PROJECT_CONFIG).not.toContain(dropped);
    }
  });
});

describe("10. Validation errors name file path and key", () => {
  test("rejects malformed YAML, multi-doc YAML, and non-mapping root", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    const workDir = join(base, "work");
    await mkdir(configDir, { recursive: true });
    await mkdir(workDir, { recursive: true });
    const userFile = join(configDir, "config.yaml");
    const { local } = defaultContext({ cwd: workDir });

    await writeFile(userFile, "main_branch: [unterminated\n", "utf8");
    await expectLaneErrorAsync(() => loadConfig(local, { configDir, cwd: workDir }), [userFile]);

    await writeFile(userFile, "---\nmain_branch: a\n---\nmain_branch: b\n", "utf8");
    await expectLaneErrorAsync(() => loadConfig(local, { configDir, cwd: workDir }), [
      userFile,
      "single YAML document",
    ]);

    await writeFile(userFile, "- item1\n- item2\n", "utf8");
    await expectLaneErrorAsync(() => loadConfig(local, { configDir, cwd: workDir }), [
      userFile,
      "mapping",
    ]);
  });

  test("rejects invalid enums, hook_shell, pane numeric bounds, agent env, worktree_dir, cleanup, hosts, github, parity", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    const workDir = join(base, "work");
    await mkdir(configDir, { recursive: true });
    await mkdir(workDir, { recursive: true });
    const userFile = join(configDir, "config.yaml");
    const { local } = defaultContext({ cwd: workDir });

    /** @type {Array<[string, string]>} */
    const badConfigs = [
      ["mode: invalid\n", "mode"],
      ["merge_strategy: fast-forward\n", "merge_strategy"],
      ["worktree_naming: short\n", "worktree_naming"],
      ["window_placement: leftmost\n", "window_placement"],
      ["session_grouping: global\n", "session_grouping"],
      ["panes:\n  - split: diagonal\n", "panes[0].split"],
      ["hook_shell: []\n", "hook_shell"],
      ['hook_shell: ["   "]\n', "hook_shell"],
      ["panes:\n  - percentage: 0\n", "panes[0].percentage"],
      ["panes:\n  - percentage: 101\n", "panes[0].percentage"],
      ["panes:\n  - percentage: 1.5\n", "panes[0].percentage"],
      ["panes:\n  - size: -1\n", "panes[0].size"],
      ["panes:\n  - size: 65536\n", "panes[0].size"],
      ["panes:\n  - target: -1\n", "panes[0].target"],
      ["panes:\n  - target: 2.5\n", "panes[0].target"],
      ['agents:\n  bad:\n    env:\n      "1BAD": "x"\n', "agents.bad.env.1BAD"],
      ['agents:\n  bad:\n    env:\n      OK:\n        from_env: "1BAD"\n', "agents.bad.env.OK.from_env"],
      ['agents:\n  bad:\n    env:\n      OK:\n        from_env: "GOOD"\n        extra: "nope"\n', "agents.bad.env.OK"],
      ['worktree_dir: "~/wt/{unknown}"\n', "worktree_dir"],
      ['worktree_dir: "~/wt/{unterminated"\n', "worktree_dir"],
      ["cleanup:\n  min_age: -5\n", "cleanup.min_age"],
      ["cleanup:\n  min_age: 1.5\n", "cleanup.min_age"],
      ['cleanup:\n  min_age: "10w"\n', "cleanup.min_age"],
      ['cleanup:\n  min_age: "soon"\n', "cleanup.min_age"],
      ["cleanup:\n  min_age_secs: 60\n", "cleanup.min_age_secs"],
      ['hosts:\n  "-bad":\n    os: linux\n    projects: /srv\n', "hosts.-bad"],
      ["hosts:\n  local:\n    os: linux\n    projects: /srv\n", "hosts.local"],
      ["hosts:\n  box-a:\n    projects: /srv\n", "hosts.box-a.os"],
      ["hosts:\n  box-a:\n    os: bsd\n    projects: /srv\n", "hosts.box-a.os"],
      ["hosts:\n  box-a:\n    os: linux\n", "hosts.box-a.projects"],
      ['hosts:\n  box-a:\n    os: linux\n    projects: "/srv/bad\\npath"\n', "hosts.box-a.projects"],
      ["hosts:\n  box-a:\n    os: linux\n    projects: /srv\n    ssh: extra\n", "hosts.box-a.ssh"],
      ['hosts:\n  box-a:\n    os: linux\n    projects: /srv\n    rex: "   "\n', "hosts.box-a.rex"],
      ['github:\n  author: ""\n', "github.author"],
      ["github:\n  unknown: x\n", "github.unknown"],
      ['parity:\n  repo: "   "\n', "parity.repo"],
      ["parity:\n  extra: x\n", "parity.extra"],
    ];

    for (const [yaml, expectedKey] of badConfigs) {
      await writeFile(userFile, yaml, "utf8");
      await expectLaneErrorAsync(() => loadConfig(local, { configDir, cwd: workDir }), [
        userFile,
        expectedKey,
      ]);
    }
  });

  test("worktree_dir template error names the project file when supplied by project config", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    await mkdir(configDir, { recursive: true });
    const repo = await initRepo(base, "template-source");
    const projectFile = join(repo, ".lane.yaml");

    await writeFile(join(configDir, "config.yaml"), 'worktree_dir: "~/ok/{project}"\n', "utf8");
    await writeFile(projectFile, 'worktree_dir: "~/bad/{branch}"\n', "utf8");

    await expectLaneErrorAsync(
      () => loadConfig(defaultContext({ cwd: repo }).local, { configDir, cwd: repo }),
      [projectFile, "worktree_dir", "{branch}"],
    );
  });
});

describe("11. hostFor and resolvePlacement", () => {
  test("hostFor handles local, configured hosts, unknown hosts, and prototype keys", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    const workDir = join(base, "work");
    await mkdir(configDir, { recursive: true });
    await mkdir(workDir, { recursive: true });
    const { local } = defaultContext({ cwd: workDir });

    const emptyCfg = await loadConfig(local, { configDir, cwd: workDir });
    expect(hostFor(emptyCfg, "local")).toBeNull();
    expect(hostFor(emptyCfg, " local ")).toBeNull();
    expectLaneErrorSync(() => hostFor(emptyCfg, "box-a"), ["box-a", "no hosts are configured"]);
    expectLaneErrorSync(() => hostFor(emptyCfg, "toString"), ["toString"]);
    expectLaneErrorSync(() => hostFor(emptyCfg, "constructor"), ["constructor"]);
    expectLaneErrorSync(() => hostFor(emptyCfg, "__proto__"), ["__proto__"]);

    await writeFile(
      join(configDir, "config.yaml"),
      `
hosts:
  box-a:
    os: linux
    projects: /srv/projects
    rex: box-a-rex
  box-b:
    os: macos
    projects: /Users/dev/code
    tuios: box-b-tuios
`,
      "utf8",
    );
    const cfg = await loadConfig(local, { configDir, cwd: workDir });
    expect(hostFor(cfg, "local")).toBeNull();
    expect(hostFor(cfg, "box-a")).toEqual({
      os: "linux",
      projects: "/srv/projects",
      rex: "box-a-rex",
    });
    expectLaneErrorSync(() => hostFor(cfg, "missing"), ["missing", "box-a, box-b"]);
    expectLaneErrorSync(() => hostFor(cfg, "toString"), ["toString", "box-a, box-b"]);
  });

  test("resolvePlacement matches Workrex rules for --local, --remote, bare --remote, and placement", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    const workDir = join(base, "work");
    await mkdir(configDir, { recursive: true });
    await mkdir(workDir, { recursive: true });
    const { local } = defaultContext({ cwd: workDir });

    await writeFile(join(configDir, "config.yaml"), "placement: box-a\n", "utf8");
    const cfgNoHosts = await loadConfig(local, { configDir, cwd: workDir });
    expect(resolvePlacement(cfgNoHosts)).toBe("local");
    expect(resolvePlacement(cfgNoHosts, { local: true })).toBe("local");
    expect(resolvePlacement(cfgNoHosts, { remote: "local" })).toBe("local");
    expectLaneErrorSync(() => resolvePlacement(cfgNoHosts, { remote: true }), [
      "no hosts are configured",
    ]);
    expectLaneErrorSync(() => resolvePlacement(cfgNoHosts, { remote: "box-a" }), [
      "box-a",
      "branch name",
    ]);

    await writeFile(
      join(configDir, "config.yaml"),
      `
hosts:
  solo:
    os: linux
    projects: /srv/code
`,
      "utf8",
    );
    const cfgOneHost = await loadConfig(local, { configDir, cwd: workDir });
    expect(resolvePlacement(cfgOneHost)).toBe("local");
    expect(resolvePlacement(cfgOneHost, { remote: true })).toBe("solo");
    expect(resolvePlacement(cfgOneHost, { remote: "solo" })).toBe("solo");
    expect(resolvePlacement(cfgOneHost, { local: true, remote: "solo" })).toBe("local");

    await writeFile(
      join(configDir, "config.yaml"),
      `
hosts:
  box-a:
    os: linux
    projects: /srv/a
  box-b:
    os: macos
    projects: /srv/b
`,
      "utf8",
    );
    const cfgMulti = await loadConfig(local, { configDir, cwd: workDir });
    expect(resolvePlacement(cfgMulti)).toBe("local");
    expect(resolvePlacement(cfgMulti, { remote: "box-b" })).toBe("box-b");
    expectLaneErrorSync(() => resolvePlacement(cfgMulti, { remote: true }), [
      "several hosts",
      "box-a, box-b",
    ]);

    await writeFile(
      join(configDir, "config.yaml"),
      `
placement: box-b
hosts:
  box-a:
    os: linux
    projects: /srv/a
  box-b:
    os: macos
    projects: /srv/b
`,
      "utf8",
    );
    const cfgMultiPlaced = await loadConfig(local, { configDir, cwd: workDir });
    expect(resolvePlacement(cfgMultiPlaced)).toBe("box-b");
    expect(resolvePlacement(cfgMultiPlaced, { remote: true })).toBe("box-b");
    expect(resolvePlacement(cfgMultiPlaced, { remote: "box-a" })).toBe("box-a");
    expect(resolvePlacement(cfgMultiPlaced, { local: true })).toBe("local");
    expect(resolvePlacement(cfgMultiPlaced, { remote: "local" })).toBe("local");

    await writeFile(
      join(configDir, "config.yaml"),
      `
placement: ghost
hosts:
  box-a:
    os: linux
    projects: /srv/a
`,
      "utf8",
    );
    const cfgBadPlacement = await loadConfig(local, { configDir, cwd: workDir });
    expectLaneErrorSync(() => resolvePlacement(cfgBadPlacement), ["ghost", "box-a"]);
    expect(resolvePlacement(cfgBadPlacement, { local: true })).toBe("local");
    expect(resolvePlacement(cfgBadPlacement, { remote: true })).toBe("box-a");
  });
});

describe("12. Boundary behavior (mock Io, defaultsRoot, audit W8 deferral)", () => {
  test("works through a pure mock Io without real files on disk", async () => {
    /** @type {Record<string, string>} */
    const files = {
      "/virtual/config/config.yaml": "agent: codex\nhosts:\n  box-a:\n    os: linux\n    projects: /srv/code\n",
      "/virtual/repo/pkg/.lane.yaml": "main_branch: main\nworktree_dir: ../wt/{project}\n",
    };

    /** @type {import('../plugins/pstack/skills/lane/scripts/lib/types.mjs').Io} */
    const mockLocal = {
      os: "linux",
      async exec(argv) {
        if (argv[0] === "git" && argv[1] === "rev-parse" && argv[2] === "--show-toplevel") {
          return { code: 0, stdout: "/virtual/repo\n", stderr: "" };
        }
        if (argv[0] === "git" && argv[1] === "rev-parse" && argv[2] === "--git-dir") {
          return { code: 0, stdout: "/virtual/repo/.git\n/virtual/repo/.git\n", stderr: "" };
        }
        if (argv[0] === "git" && argv[1] === "worktree" && argv[2] === "list") {
          return { code: 0, stdout: "worktree /virtual/repo\nHEAD abc\nbranch refs/heads/main\n", stderr: "" };
        }
        return { code: 1, stdout: "", stderr: "unexpected" };
      },
      async put() {},
      async read(filePath) {
        return Object.hasOwn(files, filePath) ? files[filePath] : null;
      },
      shellArgv(text) {
        return ["sh", "-c", text];
      },
    };

    const found = await findProjectConfig(mockLocal, "/virtual/repo/pkg/sub");
    expect(found).toEqual({
      file: "/virtual/repo/pkg/.lane.yaml",
      dir: "/virtual/repo/pkg",
      relDir: "pkg",
    });

    const cfg = await loadConfig(mockLocal, {
      configDir: "/virtual/config",
      cwd: "/virtual/repo/pkg/sub",
    });
    expect(cfg.agent).toBe("codex");
    expect(cfg.main_branch).toBe("main");
    expect(cfg.worktree_dir).toBe("/virtual/wt/repo");
    expect(cfg.location).toEqual(found);
    expect(hostFor(cfg, "box-a")).toEqual({ os: "linux", projects: "/srv/code" });
  });

  test("defers mode-dependent and cross-pane checks to session.mjs (audit W8)", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    const workDir = join(base, "work");
    await mkdir(configDir, { recursive: true });
    await mkdir(workDir, { recursive: true });

    await writeFile(
      join(configDir, "config.yaml"),
      `
mode: window
windows:
  - name: odd
    panes:
      - command: first
        split: horizontal
        size: 10
        percentage: 50
        zoom: true
      - command: second
        target: 9
        zoom: true
`,
      "utf8",
    );

    const cfg = await loadConfig(defaultContext({ cwd: workDir }).local, {
      configDir,
      cwd: workDir,
    });
    expect(cfg.layout.mode).toBe("window");
    expect(cfg.layout.fromWindowsKey).toBe(true);
    expect(cfg.layout.windows[0].panes[0].split).toBe("horizontal");
    expect(cfg.layout.windows[0].panes[1].target).toBe(9);
  });

  test("uses nested config dir as defaultsRoot, but worktreeRoot on linked fallback", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    await mkdir(configDir, { recursive: true });
    const repo = await initRepo(base, "defaults-root-repo");

    const sub = join(repo, "subpkg");
    await mkdir(sub, { recursive: true });
    await writeFile(join(sub, ".lane.yaml"), "main_branch: main\n", "utf8");
    await writeFile(join(sub, "CLAUDE.md"), "# nested\n", "utf8");

    const cfgNested = await loadConfig(defaultContext({ cwd: sub }).local, {
      configDir,
      cwd: sub,
    });
    expect(cfgNested.layout.windows[0].panes[0].command).toBe("<agent>");

    await writeFile(join(repo, ".lane.yaml"), "main_branch: main\n", "utf8");
    await writeFile(join(repo, "CLAUDE.md"), "# main only\n", "utf8");
    const linked = join(base, "defaults-linked-wt");
    await runGit(repo, ["worktree", "add", linked, "-b", "linked-branch"]);

    const cfgLinked = await loadConfig(defaultContext({ cwd: linked }).local, {
      configDir,
      cwd: linked,
    });
    expect(cfgLinked.location?.dir).toBe(repo);
    expect(cfgLinked.layout.windows[0].panes[0].command).toBeNull();
  });

  test("rejects unquoted numeric and boolean YAML scalars in string keys, string lists, and agents entries", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    await mkdir(configDir, { recursive: true });
    const repo = await initRepo(base, "numeric-scalars");
    const userFile = join(configDir, "config.yaml");
    const projectFile = join(repo, ".lane.yaml");
    const { local } = defaultContext({ cwd: repo });

    /** @type {Array<[string, string]>} */
    const badProjectCases = [
      ["base_branch: 2026\n", "base_branch"],
      ["base_branch: 1.10\n", "base_branch"],
      ["main_branch: true\n", "main_branch"],
      ["post_create: [make, 1]\n", "post_create[1]"],
      ["post_create: [echo, true]\n", "post_create[1]"],
    ];
    for (const [yaml, expectedKey] of badProjectCases) {
      await writeFile(projectFile, yaml, "utf8");
      await expectLaneErrorAsync(() => loadConfig(local, { configDir, cwd: repo }), [
        projectFile,
        expectedKey,
      ]);
    }
    await writeFile(projectFile, "{}\n", "utf8");

    /** @type {Array<[string, string]>} */
    const badAgentCases = [
      ["agents:\n  x: 100\n", "agents.x"],
      ["agents:\n  x:\n    command: 100\n", "agents.x.command"],
      ["agents:\n  x:\n    command: claude\n    args: [1, 2]\n", "agents.x.args[0]"],
      ["agents:\n  x:\n    command: claude\n    env:\n      PORT: 3000\n", "agents.x.env.PORT"],
    ];
    for (const [yaml, expectedKey] of badAgentCases) {
      await writeFile(userFile, yaml, "utf8");
      await expectLaneErrorAsync(() => loadConfig(local, { configDir, cwd: repo }), [
        userFile,
        expectedKey,
      ]);
    }
  });

  test("discovers project config and defaultsRoot when cwd is under a '..'-prefixed directory name", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    await mkdir(configDir, { recursive: true });
    const repo = await initRepo(base, "dotdot-dir-repo");

    const dotTools = join(repo, "..tools", "src");
    await mkdir(dotTools, { recursive: true });
    await writeFile(join(repo, ".lane.yaml"), "post_create:\n  - root-hook\n", "utf8");

    const cfgRoot = await loadConfig(defaultContext({ cwd: dotTools }).local, {
      configDir,
      cwd: dotTools,
    });
    expect(cfgRoot.location).toEqual({
      file: join(repo, ".lane.yaml"),
      dir: repo,
      relDir: "",
    });
    expect(cfgRoot.hooks.post_create).toEqual(["root-hook"]);

    const dotCache = join(repo, "..cache");
    await mkdir(dotCache, { recursive: true });
    await writeFile(join(dotCache, ".lane.yaml"), "main_branch: cache-main\n", "utf8");
    await writeFile(join(dotCache, "CLAUDE.md"), "# cache instructions\n", "utf8");

    const cfgNested = await loadConfig(defaultContext({ cwd: dotCache }).local, {
      configDir,
      cwd: dotCache,
    });
    expect(cfgNested.location).toEqual({
      file: join(dotCache, ".lane.yaml"),
      dir: dotCache,
      relDir: "..cache",
    });
    expect(cfgNested.main_branch).toBe("cache-main");
    expect(cfgNested.layout.windows[0].panes[0].command).toBe("<agent>");

    if (process.platform !== "win32") {
      const backslashDir = join(repo, "..\\tools");
      await mkdir(backslashDir, { recursive: true });
      const cfgBackslash = await loadConfig(defaultContext({ cwd: backslashDir }).local, {
        configDir,
        cwd: backslashDir,
      });
      expect(cfgBackslash.location).toEqual({
        file: join(repo, ".lane.yaml"),
        dir: repo,
        relDir: "",
      });
    }
  });

  test("expands {project} literally when repo name contains regex replacement sequences like $&", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    await mkdir(configDir, { recursive: true });
    const repo = await initRepo(base, "app$&");

    await writeFile(
      join(configDir, "config.yaml"),
      `
window_prefix: "{project}-"
worktree_dir: "../wt/{project}"
`,
      "utf8",
    );

    const cfg = await loadConfig(defaultContext({ cwd: repo }).local, { configDir, cwd: repo });
    expect(cfg.layout.windowPrefix).toBe("app$&-");
    expect(cfg.worktree_dir).toBe(normalize(join(repo, "../wt/app$&")));
  });

  test("resolves relative --config through symlinks before '..', rejects missing targets without lexical fallback, and handles '~//' and trailing-backslash cwd", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    await mkdir(configDir, { recursive: true });
    const repo = await initRepo(base, "symlink-repo");

    const externalParent = join(base, "external");
    const externalSub = join(externalParent, "sub");
    await mkdir(externalSub, { recursive: true });
    await writeFile(join(repo, "target.yaml"), "main_branch: wrong-lexical\n", "utf8");
    await writeFile(join(externalParent, "target.yaml"), "main_branch: right-symlink\n", "utf8");
    await symlink(
      externalSub,
      join(repo, "link"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const cfgSymlink = await loadConfig(defaultContext({ cwd: repo }).local, {
      configDir,
      cwd: repo,
      projectFile: "link/../target.yaml",
    });
    expect(cfgSymlink.main_branch).toBe("right-symlink");
    expect(cfgSymlink.location).toEqual({
      file: join(externalParent, "target.yaml"),
      dir: externalParent,
      relDir: "",
    });

    const versionDir = join(repo, "configs", "version");
    await mkdir(versionDir, { recursive: true });
    await writeFile(join(repo, "custom.yaml"), "main_branch: decoy-root\n", "utf8");
    await symlink(
      versionDir,
      join(repo, "current"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await expectLaneErrorAsync(
      () =>
        loadConfig(defaultContext({ cwd: repo }).local, {
          configDir,
          cwd: repo,
          projectFile: "current/../custom.yaml",
        }),
      ["Config file not found: current/../custom.yaml"],
    );

    await writeFile(
      join(configDir, "config.yaml"),
      'worktree_dir: "~/link/../wt/{project}"\n',
      "utf8",
    );
    const cfgTilde = await loadConfig(defaultContext({ cwd: repo }).local, {
      configDir,
      cwd: repo,
    });
    const home = homedir();
    const expectedHomePrefix =
      home.endsWith("/") || (sep === "\\" && home.endsWith("\\")) ? home : `${home}${sep}`;
    expect(cfgTilde.worktree_dir).toBe(`${expectedHomePrefix}link/../wt/symlink-repo`);

    await writeFile(
      join(configDir, "config.yaml"),
      'worktree_dir: "~//wt/{project}"\n',
      "utf8",
    );
    const cfgDoubleSlashTilde = await loadConfig(defaultContext({ cwd: repo }).local, {
      configDir,
      cwd: repo,
    });
    expect(cfgDoubleSlashTilde.worktree_dir).toBe(`${expectedHomePrefix}wt/symlink-repo`);

    if (process.platform !== "win32") {
      const trailingBackslashDir = join(base, "dir\\");
      await mkdir(trailingBackslashDir, { recursive: true });
      await writeFile(join(trailingBackslashDir, "custom.yaml"), "main_branch: inside-backslash\n", "utf8");
      await writeFile(join(base, "dir\\custom.yaml"), "main_branch: wrong-sibling\n", "utf8");
      const cfgBackslashCwd = await loadConfig(defaultContext({ cwd: trailingBackslashDir }).local, {
        configDir,
        cwd: trailingBackslashDir,
        projectFile: "custom.yaml",
      });
      expect(cfgBackslashCwd.main_branch).toBe("inside-backslash");
      expect(cfgBackslashCwd.location?.file).toBe(join(trailingBackslashDir, "custom.yaml"));
    }
  });

  test("validates hook_shell after merge so project overrides an empty user hook_shell", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    await mkdir(configDir, { recursive: true });
    const repo = await initRepo(base, "hook-shell-merge");

    await writeFile(join(configDir, "config.yaml"), "hook_shell: []\n", "utf8");
    await writeFile(join(repo, ".lane.yaml"), 'hook_shell: ["sh", "-c"]\n', "utf8");

    const cfg = await loadConfig(defaultContext({ cwd: repo }).local, { configDir, cwd: repo });
    expect(cfg.hooks.shell).toEqual(["sh", "-c"]);

    const projectFile = join(repo, ".lane.yaml");
    await writeFile(join(configDir, "config.yaml"), 'hook_shell: ["sh", "-c"]\n', "utf8");
    await writeFile(projectFile, "hook_shell: []\n", "utf8");
    await expectLaneErrorAsync(
      () => loadConfig(defaultContext({ cwd: repo }).local, { configDir, cwd: repo }),
      [projectFile, "hook_shell"],
    );
  });

  test("detects unreadable CLAUDE.md and lockfile by existence/regular-file status rather than readability", async () => {
    const base = await makeTempDir();
    const configDir = join(base, "user-config");
    await mkdir(configDir, { recursive: true });
    const repo = await initRepo(base, "unreadable-defaults");

    const claudePath = join(repo, "CLAUDE.md");
    const lockPath = join(repo, "pnpm-lock.yaml");
    await writeFile(claudePath, "# secret\n", "utf8");
    await writeFile(lockPath, "lockfileVersion: 9\n", "utf8");
    await chmod(claudePath, 0o000);
    await chmod(lockPath, 0o000);

    try {
      const cfg = await loadConfig(defaultContext({ cwd: repo }).local, { configDir, cwd: repo });
      expect(cfg.layout.windows[0].panes[0].command).toBe("<agent>");
      expect(cfg.hooks.pre_remove).toHaveLength(1);
      expect(cfg.hooks.pre_remove[0]).toContain("TRASH_DIR=$(mktemp -d)");
    } finally {
      await chmod(claudePath, 0o644);
      await chmod(lockPath, 0o644);
    }
  });
});
