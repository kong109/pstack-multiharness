import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { main } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createDriver as createRexDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/rex.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { listPointers, readLane } from "../plugins/pstack/skills/lane/scripts/lib/lanes.mjs";

const tempDirs = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "lane-add-test-") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function git(cwd, args) {
  const res = spawnSync("git", args, {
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
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function initRepo(dir, branch = "main") {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-b", branch]);
  git(dir, ["config", "user.name", "Test User"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  writeFileSync(join(dir, "README.md"), "# demo\n", "utf8");
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "-m", "initial"]);
  return dir;
}

function initRepoWithOrigin(root, name = "demo") {
  const bareDir = join(root, `${name}.git`);
  mkdirSync(bareDir, { recursive: true });
  git(bareDir, ["init", "--bare", "-b", "main"]);

  const repoDir = initRepo(join(root, name), "main");
  git(repoDir, ["remote", "add", "origin", bareDir]);
  git(repoDir, ["push", "-u", "origin", "main"]);
  return { bareDir, repoDir };
}

function writeUserConfig(configDir, yamlText) {
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "config.yaml"), yamlText, "utf8");
}

function makeHarness(opts = {}) {
  const root = opts.root ?? makeTempDir();
  const repoDir = opts.repoDir ?? initRepo(join(root, opts.repoName ?? "demo"));
  const home = join(root, "home");
  const configDir = join(root, "xdg-config", "lane");
  const stateDir = join(root, "xdg-state", "lane");
  const claudeDir = join(root, "claude-config");
  const stubBin = join(root, "stub-bin");
  mkdirSync(home, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(stubBin, { recursive: true });
  for (const agentName of ["claude", "codex"]) {
    const stubPath = join(stubBin, agentName);
    if (!existsSync(stubPath)) {
      writeExecutableScript(stubPath, "#!/bin/sh\nexit 0\n");
    }
  }

  const basePath = opts.env?.PATH ?? process.env.PATH ?? "";
  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(root, "xdg-config"),
    XDG_STATE_HOME: join(root, "xdg-state"),
    CLAUDE_CONFIG_DIR: claudeDir,
    REX_BLOCK: "block:test-caller",
    LANE_POLL_MS: "5",
    ...(opts.env ?? {}),
    PATH: basePath ? `${basePath}${delimiter}${stubBin}` : stubBin,
  };

  const driver = createTestDriver({
    id: opts.muxId ?? "rex",
    env,
    epoch: opts.epoch ?? "epoch-42",
    ...(opts.driverOpts ?? {}),
  });

  const drivers = { [driver.id]: driver, ...(opts.extraDrivers ?? {}) };

  let stdout = "";
  let stderr = "";
  const fixedNow = opts.now ?? (() => new Date("2026-12-09T01:02:03.000Z"));

  const ctx = defaultContext({
    cwd: opts.cwd ?? repoDir,
    home,
    env,
    dirs: { config: configDir, state: stateDir },
    stdout: {
      write(chunk) {
        stdout += chunk;
      },
    },
    stderr: {
      write(chunk) {
        stderr += chunk;
      },
    },
    now: fixedNow,
    driverFor: async (mux) => {
      if (drivers[mux]) return drivers[mux];
      throw new Error(`no test driver for ${mux}`);
    },
  });

  if (opts.stdin !== undefined) {
    /** @type {any} */ (ctx).stdin = opts.stdin;
  }

  return {
    root,
    repoDir,
    home,
    configDir,
    stateDir,
    claudeDir,
    env,
    driver,
    ctx,
    getStdout: () => stdout,
    getStderr: () => stderr,
    resetOutput: () => {
      stdout = "";
      stderr = "";
    },
    run: (argv) => main(argv, ctx),
  };
}

function writeExecutableScript(filePath, body) {
  writeFileSync(filePath, body, "utf8");
  chmodSync(filePath, 0o755);
  return filePath;
}

describe("lane add", () => {
  test("creates a basic local lane with worktree, branch, lane.json, pointer, and stdout", async () => {
    const h = makeHarness();
    const code = await h.run(["add", "feat/login"]);
    expect(code).toBe(0);
    expect(h.getStderr()).toBe("");
    expect(h.getStdout()).toContain("Successfully created worktree and rex session for 'feat/login'");
    expect(h.getStdout()).toContain("Base: main");

    const wtPath = join(h.root, "demo__worktrees", "feat-login");
    expect(existsSync(wtPath)).toBe(true);
    expect(git(wtPath, ["branch", "--show-current"])).toBe("feat/login");

    const lane = await readLane(h.ctx.local, wtPath);
    expect(lane).not.toBeNull();
    expect(lane).toMatchObject({
      handle: "feat-login",
      project: "demo",
      host: "local",
      mux: "rex",
      worktree: wtPath,
      branch: "feat/login",
      base: "main",
      agent: "claude",
      epoch: "epoch-42",
      extraWindows: [],
      mode: "session",
      target: null,
      parentSession: null,
      headless: false,
      homecoming: null,
      createdAt: "2026-12-09T01:02:03.000Z",
    });
    expect(lane.session).toBe(h.driver.calls.open[0].session);
    expect(lane.launch).toEqual({ at: "2026-12-09T01:02:03.000Z", prompted: false });

    const pointers = await listPointers(h.ctx);
    expect(pointers).toHaveLength(1);
    expect(pointers[0]).toMatchObject({
      handle: "feat-login",
      project: "demo",
      host: "local",
      mux: "rex",
      worktree: wtPath,
    });
  });

  test("supports --base, --name, --target-name, --parent-session, --mode, -s, -b, -C, -H, -F, --config, -l, --mux", async () => {
    const h = makeHarness({
      extraDrivers: {
        tmux: createTestDriver({ id: "tmux", epoch: "tmux-ep" }),
      },
    });
    git(h.repoDir, ["checkout", "-b", "release"]);
    writeFileSync(join(h.repoDir, "release.txt"), "v1\n", "utf8");
    git(h.repoDir, ["add", "release.txt"]);
    git(h.repoDir, ["commit", "-m", "release commit"]);
    git(h.repoDir, ["checkout", "main"]);

    writeFileSync(join(h.repoDir, "copy-me.txt"), "copied\n", "utf8");
    writeFileSync(
      join(h.repoDir, "alt-config.yaml"),
      [
        "files:",
        "  copy:",
        "    - copy-me.txt",
        "post_create:",
        "  - touch hook-ran.txt",
        "layouts:",
        "  review:",
        "    panes:",
        "      - command: <agent>",
        "        focus: true",
        "      - split: vertical",
      ].join("\n") + "\n",
      "utf8",
    );

    const code = await h.run([
      "add",
      "--base",
      "release",
      "--name",
      "custom-handle",
      "--target-name",
      "custom-target",
      "--parent-session",
      "main-sess",
      "--mode",
      "window",
      "-b",
      "-C",
      "-H",
      "-F",
      "--config",
      join(h.repoDir, "alt-config.yaml"),
      "-l",
      "review",
      "--mux",
      "tmux",
      "feat/override",
    ]);
    expect(code).toBe(0);

    const wtPath = join(h.root, "demo__worktrees", "custom-handle");
    expect(existsSync(join(wtPath, "release.txt"))).toBe(true);
    expect(existsSync(join(wtPath, "copy-me.txt"))).toBe(false);
    expect(existsSync(join(wtPath, "hook-ran.txt"))).toBe(false);

    const lane = await readLane(h.ctx.local, wtPath);
    expect(lane).toMatchObject({
      handle: "custom-handle",
      mux: "tmux",
      base: "release",
      mode: "window",
      target: "custom-target",
      parentSession: "main-sess",
      epoch: "tmux-ep",
      launch: null,
    });
    const tmuxDriver = await h.ctx.driverFor("tmux");
    expect(tmuxDriver.calls.open.at(-1).opts.parentSession).toBe("main-sess");

    const code2 = await h.run(["add", "-s", "feat/sess-flag"]);
    expect(code2).toBe(0);
    const lane2 = await readLane(h.ctx.local, join(h.root, "demo__worktrees", "feat-sess-flag"));
    expect(lane2.mode).toBe("session");

    h.resetOutput();
    const badParent = await h.run(["add", "-s", "--parent-session", "p", "feat/bad-parent"]);
    expect(badParent).toBe(1);
    expect(h.getStderr()).toContain("--parent-session");
  });

  test("preserves session_grouping: source_tab only when local, no --mode/-s, no --parent-session, and no windows key", async () => {
    const h = makeHarness();
    writeFileSync(
      join(h.repoDir, ".lane.yaml"),
      "mode: window\nsession_grouping: source_tab\n",
      "utf8",
    );

    expect(await h.run(["add", "grp-keep"])).toBe(0);
    expect(h.driver.calls.open[0].opts.group).toEqual({ project: "demo" });

    expect(await h.run(["add", "--mode", "window", "grp-mode"])).toBe(0);
    expect(h.driver.calls.open[1].opts.group).toBeUndefined();

    expect(await h.run(["add", "--parent-session", "caller", "grp-parent"])).toBe(0);
    expect(h.driver.calls.open[2].opts.group).toBeUndefined();

    writeFileSync(
      join(h.repoDir, ".lane.yaml"),
      [
        "mode: session",
        "session_grouping: source_tab",
        "windows:",
        "  - name: code",
        "    panes:",
        "      - command: <agent>",
      ].join("\n") + "\n",
      "utf8",
    );
    expect(await h.run(["add", "grp-windows"])).toBe(0);
    expect(h.driver.calls.open[3].opts.group).toBeUndefined();
  });

  test("suffixes handle with project slug and warns on stderr on cross-repo target collision", async () => {
    const h = makeHarness({
      repoName: "my-app",
      driverOpts: {
        find: {
          "wr-fix-bug": "other-repo-session",
        },
      },
    });

    const code = await h.run(["add", "fix-bug"]);
    expect(code).toBe(0);
    expect(h.getStderr()).toContain("exists in another repository, using 'wr-fix-bug-my-app'");

    const wtPath = join(h.root, "my-app__worktrees", "fix-bug-my-app");
    expect(existsSync(wtPath)).toBe(true);
    const lane = await readLane(h.ctx.local, wtPath);
    expect(lane.handle).toBe("fix-bug-my-app");
    expect(h.driver.calls.open[0].opts.name).toBe("wr-fix-bug-my-app");
  });

  test("handles --headless and --headless --json and refuses disallowed flags", async () => {
    const h = makeHarness();
    writeFileSync(
      join(h.repoDir, ".lane.yaml"),
      "post_create:\n  - echo hook-1\n",
      "utf8",
    );

    const code = await h.run(["add", "--headless", "hl-one"]);
    expect(code).toBe(0);
    expect(h.getStdout()).toContain("Successfully provisioned headless worktree for 'hl-one'");
    expect(h.driver.calls.open).toHaveLength(0);

    const wt1 = join(h.root, "demo__worktrees", "hl-one");
    const lane1 = await readLane(h.ctx.local, wt1);
    expect(lane1).toMatchObject({
      handle: "hl-one",
      headless: true,
      session: null,
      launch: null,
      epoch: null,
    });

    h.resetOutput();
    const codeJson = await h.run(["add", "--headless", "--json", "hl-two"]);
    expect(codeJson).toBe(0);
    const receipt = JSON.parse(h.getStdout().trim());
    expect(receipt).toEqual({
      schema_version: 1,
      handle: "hl-two",
      branch: "hl-two",
      worktree_path: join(h.root, "demo__worktrees", "hl-two"),
      working_directory: join(h.root, "demo__worktrees", "hl-two"),
      base_branch: "main",
      post_create_hooks_run: 1,
    });

    for (const badArgs of [
      ["add", "--headless", "--dry-run", "hl-bad"],
      ["add", "--headless", "-b", "hl-bad"],
      ["add", "--headless", "--wait", "hl-bad"],
      ["add", "--headless", "--target-name", "t", "hl-bad"],
      ["add", "--headless", "-p", "hi", "hl-bad"],
    ]) {
      expect(await h.run(badArgs)).toBe(1);
    }

    expect(await h.run(["add", "--json", "hl-bad"])).toBe(2);
  });

  test("--dry-run prints planned worktree, files, and hooks without mutating disk or multiplexer", async () => {
    const h = makeHarness();
    writeFileSync(join(h.repoDir, "sample.env"), "A=1\n", "utf8");
    writeFileSync(
      join(h.repoDir, ".lane.yaml"),
      "files:\n  copy:\n    - sample.env\npost_create:\n  - npm test\n",
      "utf8",
    );

    const code = await h.run(["add", "--dry-run", "dry-feat"]);
    expect(code).toBe(0);
    const out = h.getStdout();
    expect(out).toContain("Worktree:");
    expect(out).toContain("Branch:   dry-feat");
    expect(out).toContain("Base:     main");
    expect(out).toContain("Target:   wr-dry-feat (session)");
    expect(out).toContain("sample.env");
    expect(out).toContain("npm test");

    expect(existsSync(join(h.root, "demo__worktrees", "dry-feat"))).toBe(false);
    expect(h.driver.calls.open).toHaveLength(0);
  });

  test("handles brief flags (-p, -P, --prompt-file-only) and frontmatter foreach template rendering", async () => {
    const h = makeHarness();
    expect(await h.run(["add", "-p", "Implement feature X", "brief-inline"])).toBe(0);
    const wt1 = join(h.root, "demo__worktrees", "brief-inline");
    const lane1 = await readLane(h.ctx.local, wt1);
    expect(lane1.launch.prompted).toBe(true);
    const briefFiles1 = readdirSync(join(wt1, ".lane"));
    expect(briefFiles1.length).toBe(1);
    expect(readFileSync(join(wt1, ".lane", briefFiles1[0]), "utf8")).toBe("Implement feature X");

    expect(await h.run(["add", "-p", "File only brief", "--prompt-file-only", "brief-only"])).toBe(0);
    const wt2 = join(h.root, "demo__worktrees", "brief-only");
    const lane2 = await readLane(h.ctx.local, wt2);
    expect(lane2.launch.prompted).toBe(false);
    expect(readdirSync(join(wt2, ".lane")).length).toBe(1);

    const promptPath = join(h.root, "task.md");
    writeFileSync(
      promptPath,
      [
        "---",
        "foreach:",
        "  env:",
        "    - dev",
        "    - prod",
        "---",
        "Deploy to {{ env }} (#{{ index }})",
      ].join("\n"),
      "utf8",
    );
    expect(await h.run(["add", "-P", promptPath, "deploy"])).toBe(0);
    const wtDev = join(h.root, "demo__worktrees", "deploy-dev");
    const wtProd = join(h.root, "demo__worktrees", "deploy-prod");
    expect(existsSync(wtDev)).toBe(true);
    expect(existsSync(wtProd)).toBe(true);
    const devBrief = readFileSync(join(wtDev, ".lane", readdirSync(join(wtDev, ".lane"))[0]), "utf8");
    const prodBrief = readFileSync(join(wtProd, ".lane", readdirSync(join(wtProd, ".lane"))[0]), "utf8");
    expect(devBrief).toBe("Deploy to dev (#1)");
    expect(prodBrief).toBe("Deploy to prod (#2)");
  });

  test("supports multi-lane creation: -a, -n/--count, --foreach, --branch-template, stdin rows, --max-concurrent, --wait", async () => {
    const h = makeHarness();

    expect(await h.run(["add", "-a", "claude", "-a", "codex", "multi-agent"])).toBe(0);
    expect(existsSync(join(h.root, "demo__worktrees", "multi-agent-claude"))).toBe(true);
    expect(existsSync(join(h.root, "demo__worktrees", "multi-agent-codex"))).toBe(true);
    const lClaude = await readLane(h.ctx.local, join(h.root, "demo__worktrees", "multi-agent-claude"));
    const lCodex = await readLane(h.ctx.local, join(h.root, "demo__worktrees", "multi-agent-codex"));
    expect(lClaude.agent).toBe("claude");
    expect(lCodex.agent).toBe("codex");

    expect(await h.run(["add", "-n", "2", "--branch-template", "{{ base_name }}-v{{ num }}", "exp"])).toBe(0);
    expect(existsSync(join(h.root, "demo__worktrees", "exp-v1"))).toBe(true);
    expect(existsSync(join(h.root, "demo__worktrees", "exp-v2"))).toBe(true);

    expect(await h.run(["add", "--foreach", "db:pg,sqlite;mode:fast,safe", "bench"])).toBe(0);
    expect(existsSync(join(h.root, "demo__worktrees", "bench-pg-fast"))).toBe(true);
    expect(existsSync(join(h.root, "demo__worktrees", "bench-sqlite-safe"))).toBe(true);

    const hStdin = makeHarness({
      stdin: 'alpha\n{"input":"beta","tier":"gold"}\n',
    });
    expect(
      await hStdin.run(["add", "-p", "Item {{ input }}", "pipe"]),
    ).toBe(0);
    expect(existsSync(join(hStdin.root, "demo__worktrees", "pipe-alpha"))).toBe(true);
    expect(existsSync(join(hStdin.root, "demo__worktrees", "pipe-beta-gold"))).toBe(true);

    const hConc = makeHarness();
    const origOpen = hConc.driver.open;
    let maxSeenAlive = 0;
    hConc.driver.open = async (host, opts) => {
      const ref = await origOpen(host, opts);
      let aliveCount = 0;
      for (const call of hConc.driver.calls.open) {
        if (await hConc.driver.alive(call.session)) aliveCount++;
      }
      if (aliveCount > maxSeenAlive) maxSeenAlive = aliveCount;
      setTimeout(() => {
        hConc.driver.close(ref);
      }, 15);
      return ref;
    };

    expect(await hConc.run(["add", "-n", "3", "--max-concurrent", "1", "--wait", "conc"])).toBe(0);
    expect(maxSeenAlive).toBe(1);
    for (const call of hConc.driver.calls.open) {
      expect(await hConc.driver.alive(call.session)).toBe(false);
    }
  }, 30000);

  test("handles --auto-name with retry, failure after 2 bad outputs, background: true, and multi-mode deferral", async () => {
    const h = makeHarness();
    const counterFile = join(h.root, "attempts.txt");
    writeFileSync(counterFile, "0", "utf8");

    const retryScript = writeExecutableScript(
      join(h.root, "auto-name-retry.mjs"),
      [
        `#!${process.execPath}`,
        'import { readFileSync, writeFileSync } from "node:fs";',
        `const n = Number(readFileSync(${JSON.stringify(counterFile)}, "utf8")) + 1;`,
        `writeFileSync(${JSON.stringify(counterFile)}, String(n), "utf8");`,
        'if (n === 1) { process.stdout.write("Sure! Here is a great branch name for you\\n"); }',
        'else { process.stdout.write("\\x1b[32m`fix-auth-flow`\\x1b[0m\\n"); }',
      ].join("\n"),
    );

    writeUserConfig(
      h.configDir,
      `auto_name:\n  command: "${retryScript}"\n  background: true\n`,
    );

    expect(await h.run(["add", "-A", "-p", "Fix auth flow"])).toBe(0);
    expect(h.getStdout()).toContain("  Branch: fix-auth-flow\n");
    expect(existsSync(join(h.root, "demo__worktrees", "fix-auth-flow"))).toBe(true);
    expect(h.driver.calls.open[0].opts.focus).toBe(false);

    const badScript = writeExecutableScript(
      join(h.root, "auto-name-bad.mjs"),
      `#!${process.execPath}\nprocess.stdout.write("not a valid branch name at all!\\n");\n`,
    );
    writeUserConfig(h.configDir, `auto_name:\n  command: "${badScript}"\n`);
    expect(await h.run(["add", "-A", "-p", "Broken"])).toBe(1);

    let seq = 0;
    const seqFile = join(h.root, "seq.txt");
    writeFileSync(seqFile, "0", "utf8");
    const multiScript = writeExecutableScript(
      join(h.root, "auto-name-multi.mjs"),
      [
        `#!${process.execPath}`,
        'import { readFileSync, writeFileSync } from "node:fs";',
        `const n = Number(readFileSync(${JSON.stringify(seqFile)}, "utf8")) + 1;`,
        `writeFileSync(${JSON.stringify(seqFile)}, String(n), "utf8");`,
        'process.stdout.write(`gen-branch-${n}\\n`);',
      ].join("\n"),
    );
    writeUserConfig(h.configDir, `auto_name:\n  command: "${multiScript}"\n`);
    expect(await h.run(["add", "-A", "--foreach", "k:a,b", "-p", "Do {{ k }}"])).toBe(0);
    expect(readFileSync(seqFile, "utf8")).toBe("1");
    expect(existsSync(join(h.root, "demo__worktrees", "gen-branch-1-a"))).toBe(true);
    expect(existsSync(join(h.root, "demo__worktrees", "gen-branch-1-b"))).toBe(true);
    expect(seq).toBe(0);
  });

  test("checks out a pull request with --pr and sets Lane.base to pr.base", async () => {
    const root = makeTempDir("lane-add-pr-");
    const { bareDir, repoDir } = initRepoWithOrigin(root, "pr-demo");

    git(repoDir, ["checkout", "-b", "temp-pr-src"]);
    writeFileSync(join(repoDir, "pr-feature.txt"), "from pr 42\n", "utf8");
    git(repoDir, ["add", "pr-feature.txt"]);
    git(repoDir, ["commit", "-m", "pr 42 commit"]);
    const prHeadOid = git(repoDir, ["rev-parse", "HEAD"]);
    git(repoDir, ["push", "origin", "HEAD:refs/pull/42/head"]);
    git(repoDir, ["checkout", "main"]);
    git(repoDir, ["branch", "-D", "temp-pr-src"]);

    const binDir = join(root, "bin");
    mkdirSync(binDir, { recursive: true });
    writeExecutableScript(
      join(binDir, "gh"),
      [
        `#!${process.execPath}`,
        `process.stdout.write(JSON.stringify({`,
        `  number: 42,`,
        `  state: "OPEN",`,
        `  headRefName: "pr-branch-42",`,
        `  headRefOid: ${JSON.stringify(prHeadOid)},`,
        `  mergeCommit: null,`,
        `  isCrossRepository: false,`,
        `  baseRefName: "main",`,
        `  isDraft: false,`,
        `  headRepositoryOwner: { login: "octocat" },`,
        `  title: "Add feature 42",`,
        `  author: { login: "octocat" },`,
        `}));`,
      ].join("\n"),
    );

    const h = makeHarness({
      root,
      repoDir,
      env: { PATH: `${binDir}:${process.env.PATH ?? ""}` },
    });

    const code = await h.run(["add", "--pr", "42"]);
    expect(code).toBe(0);
    const wtPath = join(root, "pr-demo__worktrees", "pr-branch-42");
    expect(existsSync(join(wtPath, "pr-feature.txt"))).toBe(true);
    const lane = await readLane(h.ctx.local, wtPath);
    expect(lane.base).toBe("main");
    expect(lane.branch).toBe("pr-branch-42");
    expect(bareDir).toBeTruthy();
  });

  test("handles --continue and --fork / --fork=<id> (refusal and success)", async () => {
    const h = makeHarness();

    expect(await h.run(["add", "--continue", "cont-lane"])).toBe(0);
    expect(h.driver.calls.open[0].opts.windows[0].panes[0].run).toContain("--continue");

    expect(await h.run(["add", "--fork", "fork-fail"])).toBe(1);
    expect(existsSync(join(h.root, "demo__worktrees", "fork-fail"))).toBe(false);

    const encodedRepo = h.repoDir.replace(/[^a-zA-Z0-9]/g, "-");
    const projDir = join(h.claudeDir, "projects", encodedRepo);
    mkdirSync(projDir, { recursive: true });
    writeFileSync(
      join(projDir, "abc12345-session.jsonl"),
      `${JSON.stringify({ type: "user", cwd: h.repoDir, message: "hello" })}\n`,
      "utf8",
    );

    expect(await h.run(["add", "--fork=abc12345", "fork-ok"])).toBe(0);
    const lastOpen = h.driver.calls.open[h.driver.calls.open.length - 1];
    expect(lastOpen.opts.windows[0].panes[0].run).toContain("--resume");
  });

  test("--open-if-exists reuses existing worktree and live session without rerunning hooks or file ops", async () => {
    const h = makeHarness();
    const hookMarker = join(h.root, "hook-count.txt");
    writeFileSync(hookMarker, "", "utf8");
    writeFileSync(join(h.repoDir, "cfg.txt"), "v1\n", "utf8");
    writeFileSync(
      join(h.repoDir, ".lane.yaml"),
      `files:\n  copy:\n    - cfg.txt\npost_create:\n  - printf x >> ${hookMarker}\n`,
      "utf8",
    );

    expect(await h.run(["add", "reuse-me"])).toBe(0);
    expect(readFileSync(hookMarker, "utf8")).toBe("x");
    const firstSession = h.driver.calls.open[0].session;

    writeFileSync(join(h.repoDir, "cfg.txt"), "v2\n", "utf8");
    expect(await h.run(["add", "--open-if-exists", "reuse-me"])).toBe(0);
    expect(readFileSync(hookMarker, "utf8")).toBe("x");
    expect(readFileSync(join(h.root, "demo__worktrees", "reuse-me", "cfg.txt"), "utf8")).toBe("v1\n");
    expect(h.driver.calls.focus.some((c) => c.session === firstSession)).toBe(true);
  });

  test("--with-changes and -u move changes, enforce refusals, and roll back on failure", async () => {
    const h = makeHarness();

    expect(await h.run(["add", "--with-changes", "wc-clean"])).toBe(1);

    expect(await h.run(["add", "--with-changes", "--base", "main", "wc-base"])).toBe(1);
    expect(await h.run(["add", "--with-changes", "--pr", "1", "wc-pr"])).toBe(1);
    expect(await h.run(["add", "--with-changes", "--patch", "-u", "wc-patch-u"])).toBe(2);

    writeFileSync(join(h.repoDir, "README.md"), "# modified\n", "utf8");
    writeFileSync(join(h.repoDir, "new-file.txt"), "untracked\n", "utf8");

    h.resetOutput();
    expect(await h.run(["add", "-w", "-u", "wc-moved"])).toBe(0);
    expect(h.getStderr()).toContain("Transfer backup kept in git stash:");
    expect(h.getStdout()).toContain("Moved uncommitted changes from");
    expect(h.getStdout()).toContain("Original worktree is now clean");

    const wtPath = join(h.root, "demo__worktrees", "wc-moved");
    expect(readFileSync(join(wtPath, "README.md"), "utf8")).toBe("# modified\n");
    expect(readFileSync(join(wtPath, "new-file.txt"), "utf8")).toBe("untracked\n");
    expect(readFileSync(join(h.repoDir, "README.md"), "utf8")).toBe("# demo\n");
    expect(existsSync(join(h.repoDir, "new-file.txt"))).toBe(false);

    git(h.repoDir, ["checkout", "--detach", "HEAD"]);
    writeFileSync(join(h.repoDir, "README.md"), "# detached edit\n", "utf8");
    expect(await h.run(["add", "-w", "wc-detached"])).toBe(1);
    git(h.repoDir, ["checkout", "--", "README.md"]);
    git(h.repoDir, ["checkout", "main"]);
  });

  test("creates remote lanes with --remote, sends remote_files, runs remote hooks, and refuses leftover trees and unsupported options", async () => {
    const root = makeTempDir("lane-add-remote-");
    const { repoDir } = initRepoWithOrigin(root, "rem-proj");
    const remoteProjectsDir = join(root, "remote-projects");
    mkdirSync(remoteProjectsDir, { recursive: true });

    writeFileSync(join(repoDir, "remote-secret.txt"), "top-secret\n", "utf8");
    writeFileSync(
      join(repoDir, ".lane.yaml"),
      [
        "remote_files:",
        "  copy:",
        "    - remote-secret.txt",
        "post_create:",
        "  - touch remote-hook-ok.txt",
      ].join("\n") + "\n",
      "utf8",
    );

    const h = makeHarness({ root, repoDir });
    writeUserConfig(
      h.configDir,
      [
        "placement: box1",
        "hosts:",
        "  box1:",
        "    os: linux",
        `    projects: "${remoteProjectsDir}"`,
        "    rex: rex-box1",
      ].join("\n") + "\n",
    );

    expect(await h.run(["add", "--remote", "box1", "--dry-run", "rem-dry"])).toBe(1);
    expect(await h.run(["add", "--remote", "box1", "--fork", "rem-fork"])).toBe(1);
    expect(await h.run(["add", "--remote", "box1", "--open-if-exists", "rem-oie"])).toBe(1);

    expect(await h.run(["add", "--local", "local-override"])).toBe(0);
    expect(existsSync(join(root, "rem-proj__worktrees", "local-override"))).toBe(true);

    h.resetOutput();
    expect(await h.run(["add", "--remote=box1", "rem-feat"])).toBe(0);
    expect(h.getStdout()).toContain("Successfully created remote workspace and rex session for 'rem-feat' on 'box1'");

    const remoteWt = join(remoteProjectsDir, "rem-proj__worktrees", "rem-feat");
    expect(existsSync(join(remoteWt, "remote-secret.txt"))).toBe(true);
    expect(existsSync(join(remoteWt, "remote-hook-ok.txt"))).toBe(true);

    const remoteLane = await readLane(h.ctx.local, remoteWt);
    expect(remoteLane).toMatchObject({
      handle: "rem-feat",
      host: "box1",
      mux: "rex",
      branch: "rem-feat",
      base: "main",
    });
  }, 30000);

  test("refuses leftover remote trees naming lane remote gc and refuses unpushed commits on remote", async () => {
    const root = makeTempDir("lane-add-remote-refuse-");
    const { repoDir } = initRepoWithOrigin(root, "rem-proj");
    const remoteProjectsDir = join(root, "remote-projects");
    mkdirSync(remoteProjectsDir, { recursive: true });

    const h = makeHarness({ root, repoDir });
    writeUserConfig(
      h.configDir,
      [
        "hosts:",
        "  box1:",
        "    os: linux",
        `    projects: "${remoteProjectsDir}"`,
        "    rex: rex-box1",
      ].join("\n") + "\n",
    );

    const leftoverWt = join(remoteProjectsDir, "rem-proj__worktrees", "leftover-tree");
    mkdirSync(leftoverWt, { recursive: true });
    writeFileSync(join(leftoverWt, "keep.txt"), "do not delete\n", "utf8");
    h.resetOutput();
    expect(await h.run(["add", "--remote", "box1", "leftover-tree"])).toBe(1);
    expect(h.getStderr()).toContain("lane remote gc");
    expect(existsSync(join(leftoverWt, "keep.txt"))).toBe(true);

    writeFileSync(join(repoDir, "unpushed.txt"), "local only\n", "utf8");
    git(repoDir, ["add", "unpushed.txt"]);
    git(repoDir, ["commit", "-m", "unpushed"]);
    h.resetOutput();
    expect(await h.run(["add", "--remote", "box1", "rem-unpushed"])).toBe(1);
    expect(h.getStderr()).toContain("push");
  }, 30000);

  test("rolls back newly created worktree and branch when hook or startSession fails", async () => {
    const h = makeHarness();
    writeFileSync(
      join(h.repoDir, ".lane.yaml"),
      "post_create:\n  - exit 1\n",
      "utf8",
    );

    expect(await h.run(["add", "rollback-hook"])).toBe(1);
    expect(existsSync(join(h.root, "demo__worktrees", "rollback-hook"))).toBe(false);
    expect(git(h.repoDir, ["branch", "--list", "rollback-hook"])).toBe("");

    git(h.repoDir, ["branch", "pre-existing-br"]);
    expect(await h.run(["add", "pre-existing-br"])).toBe(1);
    expect(existsSync(join(h.root, "demo__worktrees", "pre-existing-br"))).toBe(false);
    expect(git(h.repoDir, ["branch", "--list", "pre-existing-br"])).toContain("pre-existing-br");

    writeFileSync(join(h.repoDir, ".lane.yaml"), "post_create: []\n", "utf8");
    h.driver.open = async () => {
      throw new Error("simulated mux failure");
    };
    expect(await h.run(["add", "rollback-session"])).toBe(1);
    expect(existsSync(join(h.root, "demo__worktrees", "rollback-session"))).toBe(false);
    expect(git(h.repoDir, ["branch", "--list", "rollback-session"])).toBe("");
  });

  test("removes orphan non-.git directory on local host and refuses directory with .git", async () => {
    const h = makeHarness();
    const orphanDir = join(h.root, "demo__worktrees", "orphan-dir");
    mkdirSync(orphanDir, { recursive: true });
    writeFileSync(join(orphanDir, "stale.o"), "build artifact\n", "utf8");

    expect(await h.run(["add", "orphan-dir"])).toBe(0);
    expect(existsSync(join(orphanDir, "README.md"))).toBe(true);
    expect(existsSync(join(orphanDir, "stale.o"))).toBe(false);

    const gitOccupied = join(h.root, "demo__worktrees", "git-occupied");
    mkdirSync(join(gitOccupied, ".git"), { recursive: true });
    expect(await h.run(["add", "git-occupied"])).toBe(1);
    expect(lstatSync(join(gitOccupied, ".git")).isDirectory()).toBe(true);
  });

  test("remote rollback preserves pre-existing host branch and remote worktree ignores controller worktree_dir", async () => {
    const root = makeTempDir("lane-add-rem-r2-");
    const { repoDir } = initRepoWithOrigin(root, "demo");
    const projects = join(root, "remote-projects");
    const controllerWtDir = join(root, "custom-local-wts");
    mkdirSync(projects, { recursive: true });
    mkdirSync(controllerWtDir, { recursive: true });

    const h = makeHarness({ root, repoDir, stdin: "" });
    writeUserConfig(
      h.configDir,
      [
        `worktree_dir: "${controllerWtDir}"`,
        "hosts:",
        "  box:",
        "    os: linux",
        `    projects: "${projects}"`,
        "    rex: test-box",
      ].join("\n") + "\n",
    );

    expect(await h.run(["add", "--remote", "box", "first"])).toBe(0);
    const remoteWtFirst = join(projects, "demo__worktrees", "first");
    expect(existsSync(remoteWtFirst)).toBe(true);
    expect(existsSync(join(controllerWtDir, "first"))).toBe(false);

    const remoteClone = join(projects, "demo");
    git(remoteClone, ["branch", "existing-on-host"]);
    writeFileSync(join(repoDir, ".lane.yaml"), "post_create:\n  - exit 1\n", "utf8");

    expect(await h.run(["add", "--remote", "box", "existing-on-host"])).toBe(1);
    expect(git(remoteClone, ["branch", "--list", "existing-on-host"])).toContain("existing-on-host");
    expect(git(repoDir, ["branch", "--list", "existing-on-host"])).toBe("");
    expect(existsSync(join(projects, "demo__worktrees", "existing-on-host"))).toBe(false);
  }, 30000);

  test("checks out origin/<branch> from the remote ref with upstream tracking", async () => {
    const root = makeTempDir("lane-add-remote-ref-");
    const { repoDir } = initRepoWithOrigin(root, "demo");
    const h = makeHarness({ root, repoDir, stdin: "" });

    git(repoDir, ["switch", "-c", "topic"]);
    writeFileSync(join(repoDir, "topic-only.txt"), "topic\n", "utf8");
    git(repoDir, ["add", "topic-only.txt"]);
    git(repoDir, ["commit", "-m", "remote topic"]);
    git(repoDir, ["push", "-u", "origin", "topic"]);
    const remoteSha = git(repoDir, ["rev-parse", "origin/topic"]);
    git(repoDir, ["switch", "main"]);
    git(repoDir, ["branch", "-D", "topic"]);

    expect(await h.run(["add", "origin/topic"])).toBe(0);
    const wtPath = join(root, "demo__worktrees", "topic");
    expect(git(wtPath, ["rev-parse", "HEAD"])).toBe(remoteSha);
    expect(existsSync(join(wtPath, "topic-only.txt"))).toBe(true);
    expect(git(repoDir, ["for-each-ref", "--format=%(upstream:short)", "refs/heads/topic"])).toBe("origin/topic");
  });

  test("--with-changes ignores config.base_branch and preflights run before dry-run, orphan deletion, and hooks", async () => {
    const h = makeHarness({ stdin: "" });
    git(h.repoDir, ["switch", "-c", "working"]);
    writeFileSync(join(h.repoDir, "working-only.txt"), "feature API\n", "utf8");
    git(h.repoDir, ["add", "working-only.txt"]);
    git(h.repoDir, ["commit", "-m", "feature API"]);
    writeFileSync(join(h.repoDir, ".lane.yaml"), "base_branch: main\n", "utf8");

    // Clean tree fails even on --dry-run
    expect(await h.run(["add", "--dry-run", "-w", "clean-dry"])).toBe(1);
    expect(h.getStderr()).toContain("No uncommitted changes");

    // Dirty tree with -w bases on current branch 'working', not config.base_branch 'main'
    writeFileSync(join(h.repoDir, "README.md"), "dependent edits\n", "utf8");
    h.resetOutput();
    expect(await h.run(["add", "-w", "rescue"])).toBe(0);
    const rescueWt = join(h.root, "demo__worktrees", "rescue");
    expect((await readLane(h.ctx.local, rescueWt))?.base).toBe("working");
    expect(existsSync(join(rescueWt, "working-only.txt"))).toBe(true);
    expect(readFileSync(join(rescueWt, "README.md"), "utf8").trim()).toBe("dependent edits");

    // -C with brief without --prompt-file-only fails before orphan deletion and hooks
    const orphanDir = join(h.root, "demo__worktrees", "keep-orphan");
    mkdirSync(orphanDir, { recursive: true });
    writeFileSync(join(orphanDir, "marker.txt"), "stay\n", "utf8");
    const hookMarker = join(h.root, "hook-ran.marker");
    writeFileSync(
      join(h.repoDir, ".lane.yaml"),
      `post_create:\n  - touch "${hookMarker}"\n`,
      "utf8",
    );
    expect(await h.run(["add", "-C", "-p", "ignored prompt", "keep-orphan"])).toBe(1);
    expect(existsSync(join(orphanDir, "marker.txt"))).toBe(true);
    expect(existsSync(hookMarker)).toBe(false);

    // windows: in --mode window fails before dry-run returns
    writeFileSync(
      join(h.repoDir, ".lane.yaml"),
      "mode: session\nwindows:\n  - name: code\n    panes:\n      - command: <agent>\n",
      "utf8",
    );
    expect(await h.run(["add", "--dry-run", "--mode", "window", "win-bad"])).toBe(1);
  });

  test("--open-if-exists refuses branch mismatch, repairs pointer on live retry, runs prepareFork, and preserves saved mode", async () => {
    const h = makeHarness({ stdin: "" });

    // Branch mismatch refusal
    expect(await h.run(["add", "feature-a", "--name", "slot"])).toBe(0);
    h.resetOutput();
    expect(await h.run(["add", "--open-if-exists", "feature-b", "--name", "slot"])).toBe(1);
    expect(git(join(h.root, "demo__worktrees", "slot"), ["branch", "--show-current"])).toBe("feature-a");
    expect(git(h.repoDir, ["branch", "--list", "feature-b"])).toBe("");

    // Reopen headless with -o --fork runs prepareFork (fails on empty store)
    expect(await h.run(["add", "--headless", "fresh-hl"])).toBe(0);
    const openCountBeforeFork = h.driver.calls.open.length;
    expect(await h.run(["add", "-o", "--fork", "fresh-hl"])).toBe(1);
    expect(h.driver.calls.open.length).toBe(openCountBeforeFork);

    // Preserves saved mode (window) when reopening closed lane without --mode
    expect(await h.run(["add", "--mode", "window", "widget"])).toBe(0);
    const widgetSession = h.driver.calls.open.at(-1).session;
    await h.driver.close(widgetSession);
    expect(await h.run(["add", "-o", "widget"])).toBe(0);
    expect(h.driver.calls.open.at(-1).opts.mode).toBe("window");
    expect((await readLane(h.ctx.local, join(h.root, "demo__worktrees", "widget")))?.mode).toBe("window");

    // Closes newly opened session on writePointer failure and repairs on retry
    const hRetry = makeHarness({ stdin: "" });
    const reusedWt = join(hRetry.root, "demo__worktrees", "reused");
    git(hRetry.repoDir, ["worktree", "add", "-b", "reused", reusedWt, "HEAD"]);
    writeFileSync(join(hRetry.stateDir, "pointers"), "obstruction", "utf8");
    expect(await hRetry.run(["add", "-o", "reused"])).toBe(1);
    expect(await hRetry.driver.alive(hRetry.driver.calls.open[0].session)).toBe(false);
    rmSync(join(hRetry.stateDir, "pointers"));
    expect(await hRetry.run(["add", "-o", "reused"])).toBe(0);
    expect((await listPointers(hRetry.ctx)).map((p) => p.handle)).toEqual(["reused"]);
  });

  test("multi-lane retry converges, -A -n 2 templates once, -n with multiple -a fails, and -n 1 --name succeeds", async () => {
    const h = makeHarness({ stdin: "" });

    // -n with multiple -a fails
    expect(await h.run(["add", "-n", "2", "-a", "claude", "-a", "codex", "bad-combo"])).toBe(1);
    expect(await listPointers(h.ctx)).toHaveLength(0);

    // -n 1 --name succeeds
    expect(await h.run(["add", "-n", "1", "--name", "one-handle", "build"])).toBe(0);
    expect((await listPointers(h.ctx)).map((p) => p.handle)).toEqual(["one-handle"]);

    // Batch retry convergence
    writeFileSync(
      join(h.repoDir, ".lane.yaml"),
      'post_create:\n  - test "$LANE_HANDLE" != batch-2\n',
      "utf8",
    );
    expect(await h.run(["add", "-n", "2", "batch"])).toBe(1);
    expect((await listPointers(h.ctx)).map((p) => p.handle).sort()).toEqual(["batch-1", "one-handle"]);
    writeFileSync(join(h.repoDir, ".lane.yaml"), "post_create: []\n", "utf8");
    expect(await h.run(["add", "-n", "2", "batch"])).toBe(0);
    expect((await listPointers(h.ctx)).map((p) => p.handle).sort()).toEqual([
      "batch-1",
      "batch-2",
      "one-handle",
    ]);

    // -A -n 2 generates base name once and renders --branch-template
    const callCountFile = join(h.root, "auto-calls.txt");
    writeFileSync(callCountFile, "0", "utf8");
    const autoScript = writeExecutableScript(
      join(h.root, "auto-once.mjs"),
      [
        `#!${process.execPath}`,
        'import { readFileSync, writeFileSync } from "node:fs";',
        `const n = Number(readFileSync(${JSON.stringify(callCountFile)}, "utf8")) + 1;`,
        `writeFileSync(${JSON.stringify(callCountFile)}, String(n), "utf8");`,
        'process.stdout.write("smart-base\\n");',
      ].join("\n"),
    );
    writeUserConfig(h.configDir, `auto_name:\n  command: "${autoScript}"\n`);
    expect(await h.run(["add", "-A", "-n", "2", "-p", "Build thing"])).toBe(0);
    expect(readFileSync(callCountFile, "utf8")).toBe("1");
    expect(existsSync(join(h.root, "demo__worktrees", "smart-base-1"))).toBe(true);
    expect(existsSync(join(h.root, "demo__worktrees", "smart-base-2"))).toBe(true);
  }, 30000);

  test("--pr handles fork naming, refs/heads fallback, existing local branch refusal, upstream tracking, and exit 2 with --base", async () => {
    const root = makeTempDir("lane-add-pr-r2-");
    const { repoDir } = initRepoWithOrigin(root, "pr-demo");

    git(repoDir, ["switch", "-c", "pr-source"]);
    writeFileSync(join(repoDir, "pr-only.txt"), "feature\n", "utf8");
    git(repoDir, ["add", "pr-only.txt"]);
    git(repoDir, ["commit", "-m", "PR head"]);
    const headSha = git(repoDir, ["rev-parse", "HEAD"]);
    git(repoDir, ["push", "origin", "HEAD:refs/heads/published"]);
    git(repoDir, ["switch", "main"]);

    const binDir = join(root, "bin");
    mkdirSync(binDir, { recursive: true });
    const ghDataPath = join(root, "gh-pr.json");
    writeExecutableScript(
      join(binDir, "gh"),
      `#!/bin/sh\ncat "${ghDataPath}"\n`,
    );

    const h = makeHarness({
      root,
      repoDir,
      env: { PATH: `${binDir}${delimiter}${process.env.PATH}` },
      stdin: "",
    });

    // --pr with --base exits 2 (UsageError)
    expect(await h.run(["add", "--pr", "42", "--base", "main"])).toBe(2);

    // Fallback to refs/heads/published when refs/pull/42/head is absent + sets upstream
    writeFileSync(
      ghDataPath,
      JSON.stringify({
        number: 42,
        state: "OPEN",
        headRefName: "published",
        headRefOid: headSha,
        mergeCommit: null,
        isCrossRepository: false,
        baseRefName: "main",
        isDraft: false,
        headRepositoryOwner: { login: "fixture" },
        title: "review",
        author: { login: "fixture" },
      }),
      "utf8",
    );
    expect(await h.run(["add", "--pr", "42"])).toBe(0);
    expect(git(repoDir, ["for-each-ref", "--format=%(upstream:short)", "refs/heads/published"])).toBe(
      "origin/published",
    );

    // Existing local branch refusal
    expect(await h.run(["add", "--pr", "42", "published"])).toBe(1);

    // Cross-repo fork PR derives <headOwner>-<headBranch> when no positional branch is given
    git(repoDir, ["push", "origin", `${headSha}:refs/pull/43/head`]);
    writeFileSync(
      ghDataPath,
      JSON.stringify({
        number: 43,
        state: "OPEN",
        headRefName: "main",
        headRefOid: headSha,
        mergeCommit: null,
        isCrossRepository: true,
        baseRefName: "main",
        isDraft: false,
        headRepositoryOwner: { login: "contributor" },
        title: "fork review",
        author: { login: "contributor" },
      }),
      "utf8",
    );
    expect(await h.run(["add", "--pr", "43"])).toBe(0);
    expect(existsSync(join(root, "pr-demo__worktrees", "contributor-main"))).toBe(true);
  });

  test("reads socket-backed piped stdin for --foreach when spawned via child_process", async () => {
    const h = makeHarness();
    const cli = join(import.meta.dir, "..", "plugins", "pstack", "skills", "lane", "scripts", "lane.mjs");
    const child = spawn("node", [cli, "add", "--dry-run", "pipe"], {
      cwd: h.repoDir,
      env: h.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk.toString("utf8");
    });
    child.stdin.on("error", () => {});
    child.stdin.end("alpha\nbeta\n");
    const code = await new Promise((resolve) => child.on("close", resolve));
    expect(code).toBe(0);
    const branches = out
      .split("\n")
      .filter((line) => line.startsWith("Branch:"))
      .map((line) => line.slice(7).trim());
    expect(branches).toEqual(["pipe-alpha", "pipe-beta"]);
  });

  test("falls back to worktree root when subproject config dir is missing on older --base", async () => {
    const h = makeHarness({ stdin: "" });
    git(h.repoDir, ["branch", "before-subproject"]);
    mkdirSync(join(h.repoDir, "package"), { recursive: true });
    writeFileSync(join(h.repoDir, "package", ".lane.yaml"), "post_create:\n  - pwd > hook-dir\n", "utf8");
    git(h.repoDir, ["add", "package"]);
    git(h.repoDir, ["commit", "-m", "add subproject"]);

    const sub = makeHarness({
      root: h.root,
      repoDir: h.repoDir,
      cwd: join(h.repoDir, "package"),
      stdin: "",
    });
    expect(await sub.run(["add", "--base", "before-subproject", "from-old-base"])).toBe(0);
    expect(existsSync(join(h.root, "demo__worktrees", "from-old-base", "hook-dir"))).toBe(true);
  });

  test("source_tab persists window mode, auto_name.background is scoped to -A, headless refusals/json hooks, agent exe check, and dry-run formatting", async () => {
    const root = makeTempDir("lane-add-misc-r2-");
    const { repoDir } = initRepoWithOrigin(root, "demo");
    const h = makeHarness({ root, repoDir, stdin: "" });

    // source_tab with mode: session persists mode: window and prints window
    writeFileSync(join(repoDir, ".lane.yaml"), "mode: session\nsession_grouping: source_tab\n", "utf8");
    expect(await h.run(["add", "grouped"])).toBe(0);
    expect(h.driver.calls.open[0].opts.mode).toBe("window");
    expect((await readLane(h.ctx.local, join(root, "demo__worktrees", "grouped")))?.mode).toBe("window");
    expect(h.getStdout()).toContain("rex window for 'grouped'");

    // auto_name.background: true does NOT affect manual lanes
    writeFileSync(join(repoDir, ".lane.yaml"), "mode: session\n", "utf8");
    writeUserConfig(h.configDir, "auto_name:\n  background: true\n");
    expect(await h.run(["add", "manual-focus"])).toBe(0);
    expect(h.driver.calls.open.at(-1).opts.focus).toBe(true);

    // Explicit missing agent executable fails before creating records
    expect(await h.run(["add", "-a", "nonexistent-agent-exe-99999", "missing-exe"])).toBe(1);
    expect(existsSync(join(root, "demo__worktrees", "missing-exe"))).toBe(false);

    // --headless refuses -a and origin/<branch>
    expect(await h.run(["add", "--headless", "-a", "claude", "hl-agent"])).toBe(1);
    expect(await h.run(["add", "--headless", "origin/other"])).toBe(1);

    // --headless --json forwards hook output to stderr while keeping stdout pure JSON
    writeFileSync(join(repoDir, ".lane.yaml"), "post_create:\n  - echo hook-message\n", "utf8");
    h.resetOutput();
    expect(await h.run(["add", "--headless", "--json", "hl-hook-json"])).toBe(0);
    expect(JSON.parse(h.getStdout()).post_create_hooks_run).toBe(1);
    expect(h.getStderr()).toContain("hook-message");

    // --dry-run omits Handle when handle === branch and omits Base when branch already exists
    git(repoDir, ["branch", "existing-dry"]);
    h.resetOutput();
    expect(await h.run(["add", "--dry-run", "existing-dry"])).toBe(0);
    expect(h.getStdout()).not.toContain("Handle:");
    expect(h.getStdout()).not.toContain("Base:");
  });

  test("fork PR refuses fallback to origin/refs/heads when refs/pull/<N>/head is missing", async () => {
    const root = makeTempDir("lane-add-r3-fork-");
    const { repoDir } = initRepoWithOrigin(root, "demo");
    git(repoDir, ["switch", "-c", "publish"]);
    writeFileSync(join(repoDir, "fork-only.txt"), "fork\n", "utf8");
    git(repoDir, ["add", "fork-only.txt"]);
    git(repoDir, ["commit", "-m", "fork commit"]);
    const sha = git(repoDir, ["rev-parse", "publish"]);
    git(repoDir, ["switch", "main"]);

    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    const meta = {
      number: 42,
      state: "OPEN",
      headRefName: "main",
      headRefOid: sha,
      isCrossRepository: true,
      baseRefName: "main",
      headRepositoryOwner: { login: "contributor" },
      title: "fork",
    };
    writeExecutableScript(join(bin, "gh"), `#!/bin/sh\necho '${JSON.stringify(meta)}'\n`);

    const h = makeHarness({ root, repoDir, env: { PATH: `${bin}:${process.env.PATH}` }, stdin: "" });
    expect(await h.run(["add", "--pr", "42"])).toBe(1);
    expect(existsSync(join(root, "demo__worktrees", "contributor-main"))).toBe(false);
  });

  test("origin/<branch> checks local mismatch, remote host, detached HEAD, and refuses --with-changes", async () => {
    const root = makeTempDir("lane-add-r3-ref-");
    const { repoDir } = initRepoWithOrigin(root, "demo");
    git(repoDir, ["switch", "-c", "publish"]);
    writeFileSync(join(repoDir, "topic-only.txt"), "topic\n", "utf8");
    git(repoDir, ["add", "topic-only.txt"]);
    git(repoDir, ["commit", "-m", "topic"]);
    git(repoDir, ["push", "origin", "HEAD:refs/heads/topic"]);
    const topicSha = git(repoDir, ["rev-parse", "origin/topic"]);
    git(repoDir, ["switch", "main"]);

    const h = makeHarness({ root, repoDir, stdin: "" });

    // Refuses --with-changes with origin/<branch> before moving edits
    writeFileSync(join(repoDir, "README.md"), "uncommitted edit\n", "utf8");
    expect(await h.run(["add", "-w", "origin/topic"])).toBe(1);
    expect(h.getStderr()).toContain("--with-changes cannot be used with a remote branch reference");
    expect(existsSync(join(root, "demo__worktrees", "topic"))).toBe(false);
    expect(readFileSync(join(repoDir, "README.md"), "utf8").trim()).toBe("uncommitted edit");
    git(repoDir, ["checkout", "--", "README.md"]);

    // Refuses when local branch points to a different commit
    git(repoDir, ["branch", "topic", "main"]);
    h.resetOutput();
    expect(await h.run(["add", "origin/topic"])).toBe(1);
    expect(h.getStderr()).toContain("points to a different commit");
    expect(existsSync(join(root, "demo__worktrees", "topic"))).toBe(false);
    git(repoDir, ["branch", "-D", "topic"]);

    // Works on remote host with upstream tracking
    const projects = join(root, "projects");
    mkdirSync(projects, { recursive: true });
    writeUserConfig(
      h.configDir,
      `hosts:\n  box:\n    os: linux\n    projects: "${projects}"\n    rex: test-box\n`,
    );
    h.resetOutput();
    expect(await h.run(["add", "--remote", "box", "origin/topic"])).toBe(0);
    const remoteWt = join(projects, "demo__worktrees", "topic");
    expect(git(remoteWt, ["rev-parse", "HEAD"])).toBe(topicSha);
    expect(git(remoteWt, ["for-each-ref", "--format=%(upstream:short)", "refs/heads/topic"])).toBe(
      "origin/topic",
    );

    // Works locally from detached HEAD without --base
    const root2 = makeTempDir("lane-add-r3-detached-");
    const { repoDir: repo2 } = initRepoWithOrigin(root2, "demo");
    git(repo2, ["switch", "-c", "publish"]);
    writeFileSync(join(repo2, "topic-only.txt"), "topic\n", "utf8");
    git(repo2, ["add", "topic-only.txt"]);
    git(repo2, ["commit", "-m", "topic"]);
    git(repo2, ["push", "origin", "HEAD:refs/heads/topic"]);
    git(repo2, ["switch", "--detach", "main"]);
    const h2 = makeHarness({ root: root2, repoDir: repo2, stdin: "" });
    expect(await h2.run(["add", "origin/topic"])).toBe(0);
    expect(existsSync(join(root2, "demo__worktrees", "topic"))).toBe(true);
  }, 30000);

  test("waits for EOF on slow socket-backed piped stdin", async () => {
    const h = makeHarness();
    const cli = join(import.meta.dir, "..", "plugins", "pstack", "skills", "lane", "scripts", "lane.mjs");
    const child = spawn("node", [cli, "add", "--dry-run", "pipe"], {
      cwd: h.repoDir,
      env: h.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk.toString("utf8");
    });
    child.stdin.on("error", () => {});
    child.stdin.write("alpha\n");
    let finishedBeforeEof = true;
    const timer = setTimeout(() => {
      finishedBeforeEof = false;
      child.stdin.end("beta\n");
    }, 300);
    const code = await new Promise((resolve) => child.on("close", resolve));
    clearTimeout(timer);
    expect(finishedBeforeEof).toBe(false);
    expect(code).toBe(0);
    const branches = out
      .split("\n")
      .filter((line) => line.startsWith("Branch:"))
      .map((line) => line.slice(7).trim());
    expect(branches).toEqual(["pipe-alpha", "pipe-beta"]);
  }, 15000);

  test("-A with --foreach and --branch-template generates base_name once and expands all rows", async () => {
    const h = makeHarness({ stdin: "" });
    const callsFile = join(h.root, "calls");
    const script = writeExecutableScript(
      join(h.root, "name-gen"),
      `#!/bin/sh\necho call >> "${callsFile}"\necho generated\n`,
    );
    writeUserConfig(h.configDir, `auto_name:\n  command: "${script}"\n`);

    expect(
      await h.run([
        "add",
        "-A",
        "--foreach",
        "env:dev,prod",
        "--branch-template",
        "{{ base_name }}-{{ env }}",
        "-p",
        "work on {{ env }}",
      ]),
    ).toBe(0);
    expect(readFileSync(callsFile, "utf8").trim().split("\n")).toHaveLength(1);
    const handles = (await listPointers(h.ctx)).map((p) => p.handle).sort();
    expect(handles).toEqual(["generated-dev", "generated-prod"]);
  });

  test("multi-lane batch convergence requires agent match, reopens closed local sessions, and retries remote batches", async () => {
    // 1. Agent mismatch refused
    const h1 = makeHarness({ stdin: "" });
    expect(await h1.run(["add", "-a", "sh", "batch-1"])).toBe(0);
    expect(
      await h1.run([
        "add",
        "-n",
        "2",
        "--branch-template",
        "{{ base_name }}-{{ num }}",
        "-a",
        "bash",
        "batch",
      ]),
    ).toBe(1);
    expect((await listPointers(h1.ctx)).map((p) => p.handle)).toEqual(["batch-1"]);
    expect((await readLane(h1.ctx.local, join(h1.root, "demo__worktrees", "batch-1")))?.agent).toBe("sh");

    // 2. Closed local session reopened on batch retry
    const h2 = makeHarness({ stdin: "" });
    writeFileSync(
      join(h2.repoDir, ".lane.yaml"),
      'post_create:\n  - test "$LANE_HANDLE" != batch-2\n',
      "utf8",
    );
    expect(await h2.run(["add", "-n", "2", "batch"])).toBe(1);
    await h2.driver.close(h2.driver.calls.open[0].session);
    writeFileSync(join(h2.repoDir, ".lane.yaml"), "post_create: []\n", "utf8");
    expect(await h2.run(["add", "-n", "2", "batch"])).toBe(0);
    expect((await listPointers(h2.ctx)).map((p) => p.handle).sort()).toEqual(["batch-1", "batch-2"]);

    // 3. Remote batch retry converges
    const root3 = makeTempDir("lane-add-r3-rem-batch-");
    const { repoDir: repo3 } = initRepoWithOrigin(root3, "demo");
    const projects = join(root3, "projects");
    mkdirSync(projects, { recursive: true });
    const h3 = makeHarness({ root: root3, repoDir: repo3, stdin: "" });
    writeUserConfig(
      h3.configDir,
      `hosts:\n  box:\n    os: linux\n    projects: "${projects}"\n    rex: test-box\n`,
    );
    writeFileSync(
      join(repo3, ".lane.yaml"),
      'post_create:\n  - test "$LANE_HANDLE" != batch-2\n',
      "utf8",
    );
    expect(await h3.run(["add", "--remote", "box", "-n", "2", "batch"])).toBe(1);
    writeFileSync(join(repo3, ".lane.yaml"), "post_create: []\n", "utf8");
    expect(await h3.run(["add", "--remote", "box", "-n", "2", "batch"])).toBe(0);
    expect((await listPointers(h3.ctx)).map((p) => p.handle).sort()).toEqual(["batch-1", "batch-2"]);
  }, 30000);

  test("--open-if-exists handles writeLane rollback, saved window/session modes, and dry-run preflight", async () => {
    const h = makeHarness({ stdin: "" });

    // --dry-run -o -C -p fails preflight before returning
    expect(await h.run(["add", "--dry-run", "-o", "-C", "-p", "brief", "task"])).toBe(1);
    expect(h.getStderr()).toContain("--no-pane-cmds");

    // Saved window mode allows --parent-session even when config has mode: session
    writeFileSync(join(h.repoDir, ".lane.yaml"), "mode: session\n", "utf8");
    expect(await h.run(["add", "--mode", "window", "widget"])).toBe(0);
    await h.driver.close(h.driver.calls.open.at(-1).session);
    expect(await h.run(["add", "-o", "--parent-session", "chosen", "widget"])).toBe(0);
    expect(h.driver.calls.open.at(-1).opts.parentSession).toBe("chosen");
    const widgetLane = await readLane(h.ctx.local, join(h.root, "demo__worktrees", "widget"));
    expect(widgetLane?.mode).toBe("window");
    expect(widgetLane?.parentSession).toBe("chosen");

    await h.driver.close(h.driver.calls.open.at(-1).session);
    expect(await h.run(["add", "-o", "widget"])).toBe(0);
    expect(h.driver.calls.open.at(-1).opts.parentSession).toBe("chosen");

    await h.driver.close(h.driver.calls.open.at(-1).session);
    expect(await h.run(["add", "-o", "--mode", "session", "widget"])).toBe(0);
    expect(h.driver.calls.open.at(-1).opts.parentSession).toBeUndefined();
    const widgetSessionLane = await readLane(h.ctx.local, join(h.root, "demo__worktrees", "widget"));
    expect(widgetSessionLane?.mode).toBe("session");
    expect(widgetSessionLane?.parentSession).toBeNull();

    // Saved session mode stays session even when config has session_grouping: source_tab
    writeFileSync(join(h.repoDir, ".lane.yaml"), "mode: session\n", "utf8");
    expect(await h.run(["add", "--mode", "session", "sess-lane"])).toBe(0);
    await h.driver.close(h.driver.calls.open.at(-1).session);
    writeFileSync(
      join(h.repoDir, ".lane.yaml"),
      "mode: session\nsession_grouping: source_tab\n",
      "utf8",
    );
    expect(await h.run(["add", "-o", "sess-lane"])).toBe(0);
    expect(h.driver.calls.open.at(-1).opts.mode).toBe("session");
    expect((await readLane(h.ctx.local, join(h.root, "demo__worktrees", "sess-lane")))?.mode).toBe(
      "session",
    );

    // Failed writeLane during reopen closes newly opened session so retry leaves only one live session
    writeFileSync(join(h.repoDir, ".lane.yaml"), "mode: window\n", "utf8");
    const reusedWt = join(h.root, "demo__worktrees", "reused");
    git(h.repoDir, ["worktree", "add", "-b", "reused", reusedWt, "HEAD"]);
    const adminDir = git(reusedWt, ["rev-parse", "--absolute-git-dir"]);
    const opensBefore = h.driver.calls.open.length;
    chmodSync(adminDir, 0o555);
    try {
      expect(await h.run(["add", "-o", "reused"])).toBe(1);
    } finally {
      chmodSync(adminDir, 0o755);
    }
    expect(await h.run(["add", "-o", "reused"])).toBe(0);
    const liveReused = [];
    for (const call of h.driver.calls.open.slice(opensBefore)) {
      if (await h.driver.alive(call.session)) liveReused.push(call.session);
    }
    const recorded = await readLane(h.ctx.local, reusedWt);
    expect(liveReused).toEqual([recorded?.session]);
  });

  test("agent executable validation honors profile env.PATH and checks relative paths", async () => {
    const h = makeHarness({ stdin: "" });

    // Missing relative executable is refused
    expect(await h.run(["add", "-a", "./missing-agent", "rel-task"])).toBe(1);
    expect(existsSync(join(h.root, "demo__worktrees", "rel-task"))).toBe(false);
    expect(h.driver.calls.open).toHaveLength(0);

    // Profile with custom env.PATH succeeds
    const bin = join(h.root, "custom-bin");
    mkdirSync(bin, { recursive: true });
    writeExecutableScript(join(bin, "only-on-agent-path"), "#!/bin/sh\necho ready\n");
    writeUserConfig(
      h.configDir,
      `agents:\n  reviewer:\n    command: only-on-agent-path\n    env:\n      PATH: "${bin}:${process.env.PATH}"\n`,
    );
    expect(await h.run(["add", "-a", "reviewer", "review"])).toBe(0);
    expect(h.driver.calls.open).toHaveLength(1);
  });

  test("lane add --mux rex --remote keeps Rex round trips bounded (regression #337)", async () => {
    const root = makeTempDir("lane-add-rex-budget-");
    const { repoDir } = initRepoWithOrigin(root, "budget-proj");
    const remoteProjectsDir = join(root, "remote-projects");
    const remoteHome = join(root, "remote-home");
    mkdirSync(remoteProjectsDir, { recursive: true });
    mkdirSync(remoteHome, { recursive: true });

    const configDir = join(root, "config");
    const stateDir = join(root, "state");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeUserConfig(
      configDir,
      [
        "mode: window",
        "hosts:",
        "  box:",
        "    rex: box-rex",
        "    os: linux",
        `    projects: "${remoteProjectsDir}"`,
      ].join("\n"),
    );

    const runInstrumentedRemoteAdd = async (branchName, { cleanState = false } = {}) => {
      const runStateDir = cleanState ? makeTempDir("lane-add-rex-state-") : stateDir;
      /** @type {Array<{ kind: string, args: string[] }>} */
      const rexCalls = [];
      /** @type {Map<string, string>} */
      const blockOutputs = new Map();
      let blockSeq = 0;
      let winSeq = 0;

      const transport = {
        async run(args) {
          let i = 0;
          if (args[i] === "--autostart=false") i += 1;
          if (args[i] === "-S") i += 2;
          const sub = args.slice(i);
          const kind =
            sub[0] === "api" && sub[1] === "call"
              ? `api call ${sub[sub[2] === "-s" ? 4 : 2]}`
              : sub[0] === "block" || sub[0] === "session" || sub[0] === "window"
                ? `${sub[0]} ${sub[1] ?? ""}`.trim()
                : (sub[0] ?? "unknown");
          rexCalls.push({ kind, args: [...args] });

          if (sub[0] === "whoami") {
            return {
              code: 0,
              stdout: JSON.stringify({ api_revision: 31, instance_id: "inst-budget" }),
              stderr: "",
            };
          }
          if (sub[0] === "ls") {
            return {
              code: 0,
              stdout: JSON.stringify({
                sessions: [{ session_id: "session:s1", label: "work" }],
              }),
              stderr: "",
            };
          }
          if (sub[0] === "session" && sub[1] === "inspect") {
            return {
              code: 0,
              stdout: JSON.stringify({
                session_id: sub[2],
                label: "work",
                windows: [],
              }),
              stderr: "",
            };
          }
          if (sub[0] === "api" && sub[1] === "call") {
            const methodIdx = sub[2] === "-s" ? 4 : 2;
            const method = sub[methodIdx];
            const payload = JSON.parse(sub[methodIdx + 1] ?? "{}");
            if (method === "session.new_block") {
              const bid = `block:b${++blockSeq}`;
              const cmd = payload.options?.command ?? [];
              const res = spawnSync(cmd[0], cmd.slice(1), {
                encoding: "utf8",
                stdio: ["ignore", "pipe", "pipe"],
                env: { ...process.env, HOME: remoteHome },
              });
              blockOutputs.set(bid, res.stdout ?? "");
              return { code: 0, stdout: JSON.stringify({ block_id: bid }), stderr: "" };
            }
            if (method === "session.create") {
              const sid = `session:sc${++winSeq}`;
              const wid = `window:w${winSeq}`;
              const bid = `block:w${winSeq}`;
              return {
                code: 0,
                stdout: JSON.stringify({
                  session_id: sid,
                  initial_windows: [{ window_id: wid, block_ids: [bid, `${bid}-2`] }],
                }),
                stderr: "",
              };
            }
            if (method === "session.new_window") {
              const wid = `window:w${++winSeq}`;
              const bid = `block:w${winSeq}`;
              return {
                code: 0,
                stdout: JSON.stringify({ window_id: wid, block_ids: [bid, `${bid}-2`] }),
                stderr: "",
              };
            }
          }
          if (sub[0] === "wait") {
            return { code: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "" };
          }
          if (sub[0] === "capture") {
            const bIdx = sub.indexOf("-b");
            const bid = bIdx >= 0 ? sub[bIdx + 1] : "";
            return { code: 0, stdout: blockOutputs.get(bid) ?? "", stderr: "" };
          }
          if (sub[0] === "block" && sub[1] === "close") {
            return { code: 0, stdout: "", stderr: "" };
          }
          if (sub[0] === "cp") {
            const localPath = sub[sub.length - 2];
            const remoteSpec = sub[sub.length - 1];
            const hostPath = remoteSpec.startsWith(":") ? remoteSpec.slice(1) : remoteSpec;
            const data = readFileSync(localPath);
            writeFileSync(hostPath, data);
            return { code: 0, stdout: "", stderr: "" };
          }
          throw new Error(`unexpected rex call in budget test: ${args.join(" ")}`);
        },
        spawnStream() {
          throw new Error("spawnStream not expected in add");
        },
      };

      const rexDriver = createRexDriver({
        transport,
        env: { ...process.env, HOME: remoteHome, REX_BLOCK: "" },
        execNodeBin: process.execPath,
      });

      const stdoutChunks = [];
      const stderrChunks = [];
      const ctx = defaultContext({
        cwd: repoDir,
        home: root,
        dirs: { config: configDir, state: runStateDir },
        env: {
          ...process.env,
          HOME: root,
          XDG_CONFIG_HOME: configDir,
          XDG_STATE_HOME: runStateDir,
          REX_BLOCK: "",
        },
        stdout: { write: (s) => stdoutChunks.push(s) },
        stderr: { write: (s) => stderrChunks.push(s) },
        driverFor: async (mux) => {
          if (mux !== "rex") throw new Error(`unexpected mux ${mux}`);
          return rexDriver;
        },
        stdin: "",
      });

      const exitCode = await main(
        ["add", "--mux", "rex", "--remote", "box", "--background", "-C", branchName],
        ctx,
      );
      return {
        exitCode,
        stdout: stdoutChunks.join(""),
        stderr: stderrChunks.join(""),
        rexCalls,
      };
    };

    // 1. Fresh clone + first trust write
    const fresh = await runInstrumentedRemoteAdd("rem-fresh");
    expect(fresh.stderr).toBe("");
    expect(fresh.exitCode).toBe(0);
    expect(fresh.stdout).toContain("Successfully created remote workspace and rex window for 'rem-fresh' on 'box'");
    const freshWt = join(remoteProjectsDir, "budget-proj__worktrees", "rem-fresh");
    expect(existsSync(freshWt)).toBe(true);
    expect((await readLane(defaultContext().local, freshWt))?.handle).toBe("rem-fresh");
    expect(
      spawnSync("git", ["-C", join(remoteProjectsDir, "budget-proj"), "config", "--get", "branch.rem-fresh.remote"], {
        encoding: "utf8",
      }).status,
    ).not.toBe(0);
    expect(fresh.rexCalls.filter((c) => c.kind === "ls").length).toBeLessThanOrEqual(1);
    expect(fresh.rexCalls.length).toBeLessThanOrEqual(36);

    // 2. Existing clone + already-trusted store (steady state, clean pointer dir)
    const steady = await runInstrumentedRemoteAdd("rem-steady", { cleanState: true });
    expect(steady.stderr).toBe("");
    expect(steady.exitCode).toBe(0);
    expect(steady.stdout).toContain("Successfully created remote workspace and rex window for 'rem-steady' on 'box'");
    const steadyWt = join(remoteProjectsDir, "budget-proj__worktrees", "rem-steady");
    expect(existsSync(steadyWt)).toBe(true);
    expect((await readLane(defaultContext().local, steadyWt))?.handle).toBe("rem-steady");
    expect(steady.rexCalls.filter((c) => c.kind === "ls").length).toBeLessThanOrEqual(1);
    expect(steady.rexCalls.filter((c) => c.kind === "api call session.new_block").length).toBeLessThanOrEqual(5);
    expect(steady.rexCalls.length).toBeLessThanOrEqual(28);
  }, 20_000);

  test("lane add --remote handles >1 MiB git fetch stderr in REMOTE_PREPARE_SCRIPT without ENOBUFS", async () => {
    const root = makeTempDir("lane-add-remote-big-fetch-");
    const { repoDir } = initRepoWithOrigin(root, "big-fetch-proj");
    const remoteProjectsDir = join(root, "remote-projects");
    mkdirSync(remoteProjectsDir, { recursive: true });

    const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
    const noisyBin = join(root, "noisy-bin");
    mkdirSync(noisyBin, { recursive: true });
    writeExecutableScript(
      join(noisyBin, "git"),
      [
        "#!/bin/sh",
        'case " $* " in *" fetch "*)',
        `  "${process.execPath}" -e 'process.stderr.write("r".repeat(1200 * 1024) + "\\n")'`,
        "  ;;",
        "esac",
        `exec "${realGit}" "$@"`,
      ].join("\n"),
    );

    const h = makeHarness({ root, repoDir, stdin: "" });
    writeUserConfig(
      h.configDir,
      [
        "hosts:",
        "  box:",
        "    rex: box-rex",
        "    os: linux",
        `    projects: "${remoteProjectsDir}"`,
      ].join("\n"),
    );
    const origIoFor = h.ctx.ioFor;
    h.ctx.ioFor = async (host, mux) => {
      const io = await origIoFor(host, mux);
      if (host === "local") return io;
      return {
        ...io,
        exec(argv, opts) {
          return io.exec(argv, {
            ...opts,
            env: { ...(opts?.env ?? {}), PATH: `${noisyBin}:${process.env.PATH}` },
          });
        },
      };
    };

    expect(await h.run(["add", "--remote", "box", "--background", "-C", "big-fetch"])).toBe(0);
    expect(existsSync(join(remoteProjectsDir, "big-fetch-proj__worktrees", "big-fetch"))).toBe(true);
  }, 20_000);
});
