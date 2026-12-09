import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

import * as cli from "../installer/lib/cli.mjs";
import { HARNESSES } from "../installer/lib/harnesses.mjs";
import {
  LAUNCHER_MARKER,
  ensureLaneLauncher,
  formatLauncherReport,
  installLaneLauncher,
  isDirOnPath,
  launcherBinDir,
} from "../installer/lib/lane-launcher.mjs";
import { execute } from "../installer/lib/steps.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const binDir = join(repoRoot, "plugins", "pstack", "skills", "lane", "bin");
const binLane = join(binDir, "lane");
const binLaneCmd = join(binDir, "lane.cmd");
const openPstackCli = join(repoRoot, "installer", "bin", "open-pstack.mjs");
const bundledPlugin = join(repoRoot, "plugins", "pstack");
const onWindows = process.platform === "win32";

const tempDirs = [];

function makeTempDir(prefix = "lane-launcher-test-") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    rmSync(dir, { recursive: true, force: true });
  }
});

function nodePath() {
  const name = onWindows ? "node.exe" : "node";
  for (const dir of (process.env.PATH ?? process.env.Path ?? "").split(delimiter)) {
    if (existsSync(join(dir, name))) return join(dir, name);
  }
  return process.execPath;
}

function fakeEnv(home, extra = {}) {
  const winSys = onWindows && process.env.SystemRoot ? [join(process.env.SystemRoot, "System32")] : [];
  const basePath = [dirname(nodePath()), ...winSys, "/usr/bin", "/bin"].join(delimiter);
  const win = onWindows
    ? {
        USERPROFILE: home,
        ComSpec: process.env.ComSpec,
        SystemRoot: process.env.SystemRoot,
        PATHEXT: process.env.PATHEXT,
      }
    : {};
  return {
    HOME: home,
    PATH: basePath,
    ...win,
    ...extra,
  };
}

function writeStubLane(entryPath, label) {
  mkdirSync(dirname(entryPath), { recursive: true });
  writeFileSync(
    entryPath,
    [
      'import { readFileSync } from "node:fs";',
      "let stdin = '';",
      "try { stdin = readFileSync(0, 'utf8'); } catch {}",
      `process.stdout.write(JSON.stringify({ label: ${JSON.stringify(label)}, entry: process.argv[1], argv: process.argv.slice(2), stdin }) + "\\n");`,
    ].join("\n") + "\n",
    "utf8",
  );
}

function createFakePlugin(pluginDir, {
  version = null,
  name = "pstack",
  manifest = ".claude-plugin/plugin.json",
  label = pluginDir,
  includeLane = true,
  rawManifest = null,
  versionFile = null,
} = {}) {
  mkdirSync(pluginDir, { recursive: true });
  if (manifest && (rawManifest !== null || version !== null || name !== null)) {
    const manifestPath = join(pluginDir, manifest);
    mkdirSync(dirname(manifestPath), { recursive: true });
    if (rawManifest !== null) {
      writeFileSync(manifestPath, rawManifest, "utf8");
    } else {
      const payload = {};
      if (name !== null) payload.name = name;
      if (version !== null) payload.version = version;
      writeFileSync(manifestPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
    }
  }
  if (versionFile !== null) {
    const vfPath = join(pluginDir, "..", "..", "VERSION");
    mkdirSync(dirname(vfPath), { recursive: true });
    writeFileSync(vfPath, versionFile + "\n", "utf8");
  }
  const entry = join(pluginDir, "skills", "lane", "scripts", "lane.mjs");
  if (includeLane) {
    writeStubLane(entry, label);
  }
  return entry;
}

const CMD_META = /([()\][%!^"`<>&|;, *?])/g;
const cmdEscape = (text) => text.replace(CMD_META, "^$1");
const programQuote = (arg) => `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
const shimArg = (arg) => cmdEscape(programQuote(arg));

function runLauncher(args = [], { env, input = "", launcher = binLane } = {}) {
  if (onWindows) {
    const cmdPath = launcher.endsWith(".cmd") ? launcher : binLaneCmd;
    return spawnSync([cmdEscape(cmdPath), ...args.map(shimArg)].join(" "), {
      env,
      encoding: "utf8",
      input,
      shell: true,
    });
  }
  return spawnSync(launcher, args, {
    env,
    encoding: "utf8",
    input,
  });
}

function runCmdJsPayload(args = [], { env, input = "", cmdFile = binLaneCmd } = {}) {
  const oneLiner =
    "const s=require('node:fs').readFileSync(process.argv[1],'utf8');new Function('require',s.slice(s.indexOf('//'+'JS')))(require)";
  return spawnSync(nodePath(), ["-e", oneLiner, "--", cmdFile, ...args], {
    env,
    encoding: "utf8",
    input,
  });
}

function extractResolver(filePath) {
  const text = readFileSync(filePath, "utf8").replace(/\r\n/g, "\n");
  const start = text.indexOf("// RESOLVER_START");
  const end = text.indexOf("// RESOLVER_END");
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return text.slice(start, end + "// RESOLVER_END".length);
}

describe("launcher parity and static invariants", () => {
  test("bin/lane and bin/lane.cmd share byte-for-byte identical resolver block and marker", () => {
    const sh = readFileSync(binLane, "utf8");
    const cmd = readFileSync(binLaneCmd, "utf8");
    expect(sh.split("\n")[1]).toBe(`# ${LAUNCHER_MARKER}`);
    expect(cmd.replace(/\r\n/g, "\n").split("\n")[1]).toBe(`rem ${LAUNCHER_MARKER}`);
    expect(extractResolver(binLane)).toBe(extractResolver(binLaneCmd));
  });

  test("bin/lane inline JS contains no single quotes and no dollar signs", () => {
    const sh = readFileSync(binLane, "utf8");
    const start = sh.indexOf("entry=$(node -e '");
    const end = sh.indexOf("' </dev/null)");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const jsBody = sh.slice(start + "entry=$(node -e '".length, end);
    expect(jsBody).not.toContain("'");
    expect(jsBody).not.toContain("$");
  });

  test.skipIf(onWindows)("bin/lane is executable on disk and in git", () => {
    const mode = statSync(binLane).mode & 0o777;
    expect(mode & 0o111).toBe(0o111);
    const gitMode = spawnSync("git", ["-C", repoRoot, "ls-files", "-s", "plugins/pstack/skills/lane/bin/lane"], {
      encoding: "utf8",
    });
    expect(gitMode.stdout.split(" ")[0]).toBe("100755");
  });
});

describe("launcher version resolution across harness roots", () => {
  test("picks highest SemVer across roots and ignores newer mtime on older versions", () => {
    const home = makeTempDir();
    const claudeOld = join(home, ".claude", "plugins", "cache", "market", "pstack", "0.9.99");
    const claudeNew = join(home, ".claude", "plugins", "cache", "market", "pstack", "0.9.100");
    const staged = join(home, ".local", "share", "open-pstack", "pstack");

    const oldEntry = createFakePlugin(claudeOld, { version: "0.9.99", label: "claude-0.9.99" });
    const newEntry = createFakePlugin(claudeNew, { version: "0.9.100", label: "claude-0.9.100" });
    createFakePlugin(staged, { version: "0.9.98", label: "staged-0.9.98" });

    const ancient = new Date("2020-01-01T00:00:00Z");
    const future = new Date("2030-01-01T00:00:00Z");
    utimesSync(newEntry, ancient, ancient);
    utimesSync(join(claudeNew, ".claude-plugin", "plugin.json"), ancient, ancient);
    utimesSync(oldEntry, future, future);
    utimesSync(join(claudeOld, ".claude-plugin", "plugin.json"), future, future);

    const res = runLauncher([], { env: fakeEnv(home) });
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout).label).toBe("claude-0.9.100");

    const cmdRes = runCmdJsPayload([], { env: fakeEnv(home) });
    expect(cmdRes.status).toBe(0);
    expect(JSON.parse(cmdRes.stdout).label).toBe("claude-0.9.100");
  });

  test("applies strict SemVer 2.0.0 ordering (minor, patch, prerelease numeric vs lexical)", () => {
    const cases = [
      { a: "0.9.180", b: "0.10.0", winner: "b" },
      { a: "1.0.0-rc.1", b: "1.0.0", winner: "b" },
      { a: "1.0.0-beta.2", b: "1.0.0-beta.10", winner: "b" },
      { a: "1.0.0-1", b: "1.0.0-alpha", winner: "b" },
      { a: "1.0.0-alpha", b: "1.0.0-alpha.1", winner: "b" },
      { a: "1.0.0-9007199254740992", b: "1.0.0-9007199254740993", winner: "b" },
      { a: "2.0.0+build..1", b: "1.0.0", winner: "b" },
      { a: "0.0.1", b: null, winner: "a" },
    ];

    for (const tc of cases) {
      const home = makeTempDir();
      createFakePlugin(join(home, ".claude", "plugins", "cache", "m", "pstack", "a"), {
        version: tc.a,
        label: "a",
      });
      createFakePlugin(join(home, ".codex", "plugins", "cache", "m", "pstack", "b"), {
        version: tc.b,
        manifest: tc.b ? ".codex-plugin/plugin.json" : null,
        label: "b",
      });

      const res = runLauncher([], { env: fakeEnv(home) });
      expect(res.status).toBe(0);
      expect(JSON.parse(res.stdout).label).toBe(tc.winner);
    }
  });

  test("discovers installs across every supported harness root and env override", () => {
    const scenarios = [
      {
        name: "open-pstack XDG_DATA_HOME",
        setup: (home, xdg) => {
          createFakePlugin(join(xdg, "open-pstack", "pstack"), { version: "2.0.1", label: "xdg-staged" });
          return { XDG_DATA_HOME: xdg };
        },
        expected: "xdg-staged",
      },
      {
        name: "CLAUDE_CODE_PLUGIN_CACHE_DIR direct and nested cache",
        setup: (home, extra) => {
          createFakePlugin(join(extra, "m1", "pstack", "1.0.0"), { version: "1.0.0", label: "cc-direct" });
          createFakePlugin(join(extra, "cache", "m2", "pstack", "1.1.0"), { version: "1.1.0", label: "cc-nested" });
          return { CLAUDE_CODE_PLUGIN_CACHE_DIR: extra };
        },
        expected: "cc-nested",
      },
      {
        name: "CLAUDE_CONFIG_DIR",
        setup: (home, extra) => {
          createFakePlugin(join(extra, "plugins", "cache", "m", "pstack", "1.2.0"), { version: "1.2.0", label: "claude-cfg" });
          return { CLAUDE_CONFIG_DIR: extra };
        },
        expected: "claude-cfg",
      },
      {
        name: "CODEX_HOME",
        setup: (home, extra) => {
          createFakePlugin(join(extra, "plugins", "cache", "m", "pstack", "1.3.0"), {
            version: "1.3.0",
            manifest: ".codex-plugin/plugin.json",
            label: "codex",
          });
          return { CODEX_HOME: extra };
        },
        expected: "codex",
      },
      {
        name: "COPILOT_HOME flat",
        setup: (home, extra) => {
          createFakePlugin(join(extra, "installed-plugins", "m", "pstack"), {
            version: "1.4.0",
            manifest: ".github/plugin/plugin.json",
            label: "copilot",
          });
          return { COPILOT_HOME: extra };
        },
        expected: "copilot",
      },
      {
        name: "Antigravity direct",
        setup: (home) => {
          createFakePlugin(join(home, ".gemini", "config", "plugins", "pstack"), {
            version: "1.5.0",
            manifest: ".antigravity-plugin/plugin.json",
            label: "agy",
          });
          return {};
        },
        expected: "agy",
      },
      {
        name: "OMP cache",
        setup: (home) => {
          createFakePlugin(join(home, ".omp", "plugins", "cache", "plugins", "m___pstack___1.6.0"), {
            version: "1.6.0",
            manifest: "package.json",
            label: "omp",
          });
          return {};
        },
        expected: "omp",
      },
      {
        name: "Muse cache hashed package",
        setup: (home, xdg) => {
          createFakePlugin(join(xdg, "muse", "plugins", "cache", "local", "pstack", "abc123", "package"), {
            version: "1.7.0",
            manifest: ".muse-plugin/plugin.json",
            label: "muse",
          });
          return { XDG_DATA_HOME: xdg };
        },
        expected: "muse",
      },
      {
        name: "MiniMax MINIMAX_DATA_DIR",
        setup: (home, extra) => {
          createFakePlugin(join(extra, "plugins", "pstack"), { version: "1.8.0", label: "minimax" });
          return { MINIMAX_DATA_DIR: extra };
        },
        expected: "minimax",
      },
      {
        name: "Vibe VIBE_HOME with leading tilde",
        setup: (home) => {
          createFakePlugin(join(home, "custom-vibe", "plugins", "pstack"), {
            version: "1.9.0",
            manifest: "plugin.json",
            label: "vibe-tilde",
          });
          return { VIBE_HOME: "~/custom-vibe" };
        },
        expected: "vibe-tilde",
      },
      {
        name: "Vibe relative VIBE_HOME falls back to ~/.vibe",
        setup: (home) => {
          createFakePlugin(join(home, ".vibe", "plugins", "pstack"), {
            version: "1.9.1",
            manifest: "plugin.json",
            label: "vibe-fallback",
          });
          return { VIBE_HOME: "relative/vibe" };
        },
        expected: "vibe-fallback",
      },
      {
        name: "Grok prefixed installed-plugins",
        setup: (home, extra) => {
          createFakePlugin(join(extra, "installed-plugins", "pstack-123"), {
            version: "1.10.0",
            manifest: ".grok-plugin/plugin.json",
            label: "grok",
          });
          return { GROK_HOME: extra };
        },
        expected: "grok",
      },
      {
        name: "Kimi managed plugin root",
        setup: (home, extra) => {
          createFakePlugin(join(extra, "plugins", "managed", "pstack", "plugins", "pstack"), {
            version: "1.11.0",
            label: "kimi-managed",
          });
          return { KIMI_CODE_HOME: extra };
        },
        expected: "kimi-managed",
      },
      {
        name: "Pi git checkout with VERSION fallback",
        setup: (home, extra) => {
          createFakePlugin(join(extra, "git", "github.com", "org", "repo", "plugins", "pstack"), {
            manifest: null,
            versionFile: "1.12.0",
            label: "pi-git",
          });
          return { PI_CODING_AGENT_DIR: extra };
        },
        expected: "pi-git",
      },
      {
        name: "OpenCode package cache under ~/.cache",
        setup: (home) => {
          createFakePlugin(
            join(
              home,
              ".cache",
              "opencode",
              "npm",
              "git-pstack-multiharness-abc123",
              "1700000000000",
              "node_modules",
              "pstack",
              "plugins",
              "pstack",
            ),
            { version: "1.12.5", label: "opencode-default" },
          );
          return {};
        },
        expected: "opencode-default",
      },
      {
        name: "OpenCode package cache under XDG_CACHE_HOME",
        setup: (home, extra) => {
          createFakePlugin(
            join(
              extra,
              "opencode",
              "npm",
              "git-pstack-multiharness-def456",
              "1700000000001",
              "node_modules",
              "pstack",
              "plugins",
              "pstack",
            ),
            { version: "1.12.6", label: "opencode-xdg" },
          );
          return { XDG_CACHE_HOME: extra };
        },
        expected: "opencode-xdg",
      },
      {
        name: "Shared ~/.agents/skills/lane symlink resolves manifest version",
        setup: (home, extra) => {
          const backing = join(extra, "backing-pstack");
          createFakePlugin(backing, { version: "1.13.0", label: "agents-linked" });
          const skillsDir = join(home, ".agents", "skills");
          mkdirSync(skillsDir, { recursive: true });
          symlinkSync(join(backing, "skills", "lane"), join(skillsDir, "lane"), onWindows ? "junction" : "dir");
          return {};
        },
        expected: "agents-linked",
      },
      {
        name: "Freehand skills fallback without manifest",
        setup: (home, extra) => {
          writeStubLane(join(extra, "skills", "lane", "scripts", "lane.mjs"), "freehand-unversioned");
          return { FREEHAND_HOME: extra };
        },
        expected: "freehand-unversioned",
      },
    ];

    for (const sc of scenarios) {
      const home = makeTempDir();
      const extra = makeTempDir();
      const envOverrides = sc.setup(home, extra);
      const res = runLauncher([], { env: fakeEnv(home, envOverrides) });
      expect({ name: sc.name, status: res.status, stderr: res.stderr }).toEqual({
        name: sc.name,
        status: 0,
        stderr: "",
      });
      expect(JSON.parse(res.stdout).label).toBe(sc.expected);
    }
  });

  test("skips higher version missing lane.mjs, foreign plugin name, and corrupt plugin.json", () => {
    const home = makeTempDir();
    createFakePlugin(join(home, ".claude", "plugins", "cache", "m", "pstack", "9.0.0"), {
      version: "9.0.0",
      includeLane: false,
      label: "missing-lane",
    });
    createFakePlugin(join(home, ".codex", "plugins", "cache", "m", "pstack", "8.0.0"), {
      version: "8.0.0",
      name: "not-pstack",
      label: "foreign-plugin",
    });
    createFakePlugin(join(home, ".codex", "plugins", "cache", "m", "pstack", "8.5.0"), {
      version: "8.5.0",
      name: "toString",
      label: "proto-name-plugin",
    });
    createFakePlugin(join(home, ".gemini", "config", "plugins", "pstack"), {
      rawManifest: "{not valid json",
      label: "corrupt-manifest",
    });
    createFakePlugin(join(home, ".minimax", "plugins", "pstack"), {
      version: "1.2.3",
      label: "valid-pstack",
    });

    const res = runLauncher([], { env: fakeEnv(home) });
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout).label).toBe("valid-pstack");
  });
});

describe("real lane --version, argument pass-through, stdin, and errors", () => {
  test("runs real lane.mjs --version and -V from the newest install copy", () => {
    const home = makeTempDir();
    const copyOld = join(home, ".claude", "plugins", "cache", "m", "pstack", "9.9.8");
    const copyNew = join(home, ".claude", "plugins", "cache", "m", "pstack", "9.9.9");

    const filter = (src) => !src.split(sep).includes("node_modules");
    cpSync(bundledPlugin, copyOld, { recursive: true, filter });
    cpSync(bundledPlugin, copyNew, { recursive: true, filter });

    const setVer = (dir, version) => {
      const manifestPath = join(dir, ".claude-plugin", "plugin.json");
      const data = JSON.parse(readFileSync(manifestPath, "utf8"));
      data.version = version;
      writeFileSync(manifestPath, JSON.stringify(data, null, 2) + "\n", "utf8");
    };
    setVer(copyOld, "9.9.8");
    setVer(copyNew, "9.9.9");

    const oldTime = new Date("2021-01-01T00:00:00Z");
    const newTime = new Date("2031-01-01T00:00:00Z");
    utimesSync(join(copyNew, "skills", "lane", "scripts", "lane.mjs"), oldTime, oldTime);
    utimesSync(join(copyOld, "skills", "lane", "scripts", "lane.mjs"), newTime, newTime);

    const expectedEntry = join(copyNew, "skills", "lane", "scripts", "lane.mjs");
    for (const flag of ["--version", "-V"]) {
      const res = runLauncher([flag], { env: fakeEnv(home) });
      expect(res.status).toBe(0);
      expect(res.stdout).toBe(`lane 9.9.9 (${expectedEntry})\n`);

      const cmdRes = runCmdJsPayload([flag], { env: fakeEnv(home) });
      expect(cmdRes.status).toBe(0);
      expect(cmdRes.stdout).toBe(`lane 9.9.9 (${expectedEntry})\n`);
    }
  });

  test("forwards arguments and piped stdin unchanged", () => {
    const home = makeTempDir();
    createFakePlugin(join(home, ".local", "share", "open-pstack", "pstack"), {
      version: "1.0.0",
      label: "passthrough",
    });

    const args = [
      "hello world",
      `single'quote`,
      `double"quote`,
      "--",
      "--version",
      "-e",
      "$HOME",
      "%PATH%",
      "",
    ];
    const stdinText = "piped line 1\npiped line 2\n";

    const res = runLauncher(args, { env: fakeEnv(home), input: stdinText });
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.argv).toEqual(args);
    expect(parsed.stdin).toBe(stdinText);

    const cmdRes = runCmdJsPayload(args, { env: fakeEnv(home), input: stdinText });
    expect(cmdRes.status).toBe(0);
    const cmdParsed = JSON.parse(cmdRes.stdout);
    expect(cmdParsed.argv).toEqual(args);
    expect(cmdParsed.stdin).toBe(stdinText);
  });

  test("exits non-zero with clear stderr when no pstack install exists", () => {
    const home = makeTempDir();
    const res = runLauncher(["--version"], { env: fakeEnv(home) });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("no pstack install with lane found");

    const cmdRes = runCmdJsPayload(["--version"], { env: fakeEnv(home) });
    expect(cmdRes.status).toBe(1);
    expect(cmdRes.stderr).toContain("no pstack install with lane found");
  });

  test("preserves non-zero exit codes from lane.mjs", () => {
    const home = makeTempDir();
    const entry = join(home, ".local", "share", "open-pstack", "pstack", "skills", "lane", "scripts", "lane.mjs");
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(entry, "process.exit(42);\n", "utf8");

    expect(runLauncher([], { env: fakeEnv(home) }).status).toBe(42);
    expect(runCmdJsPayload([], { env: fakeEnv(home) }).status).toBe(42);
  });

  test("equal SemVer versions keep the earlier deterministic root regardless of mtime", () => {
    const home = makeTempDir();
    const staged = join(home, ".local", "share", "open-pstack", "pstack");
    const claude = join(home, ".claude", "plugins", "cache", "m", "pstack", "1.0.0");

    const stagedEntry = createFakePlugin(staged, { version: "1.0.0", label: "staged" });
    const claudeEntry = createFakePlugin(claude, { version: "1.0.0", label: "claude" });

    const ancient = new Date("2020-01-01T00:00:00Z");
    const future = new Date("2030-01-01T00:00:00Z");
    utimesSync(stagedEntry, ancient, ancient);
    utimesSync(claudeEntry, future, future);

    const res = runLauncher([], { env: fakeEnv(home) });
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout).label).toBe("staged");
  });

  test.skipIf(onWindows)("exits 127 with clear stderr when node is not on PATH", () => {
    const home = makeTempDir();
    const emptyBin = makeTempDir("empty-path-");
    const res = spawnSync("/bin/sh", [binLane, "--version"], {
      env: { HOME: home, PATH: emptyBin },
      encoding: "utf8",
    });
    expect(res.status).toBe(127);
    expect(res.stderr).toContain("lane: node not found on PATH");
  });
});

describe("installer lane launcher support", () => {
  test("isDirOnPath normalizes POSIX and Windows PATH entries", () => {
    expect(isDirOnPath("/home/u/.local/bin", { env: { PATH: "/usr/bin:/home/u/.local/bin/" }, platform: "linux" })).toBe(true);
    expect(isDirOnPath("/home/u/.local/bin", { env: { PATH: "/usr/bin:/bin" }, platform: "linux" })).toBe(false);
    expect(
      isDirOnPath("C:\\Users\\u\\.local\\bin", {
        env: { Path: `C:\\Windows;"c:/users/u/.local/bin/"` },
        platform: "win32",
      }),
    ).toBe(true);
    expect(
      isDirOnPath("C:\\Users\\u\\.local\\bin", {
        env: { Path: "C:\\Windows" },
        platform: "win32",
      }),
    ).toBe(false);
  });

  test("fresh install writes executable LF launcher on POSIX and CRLF lane.cmd on win32", () => {
    const home = makeTempDir();
    const posixBin = launcherBinDir({ home });
    const posixRes = installLaneLauncher({ home, env: { PATH: posixBin }, platform: "linux" });
    expect(posixRes).toEqual({
      status: "written",
      path: join(posixBin, "lane"),
      onPath: true,
    });
    const posixContent = readFileSync(posixRes.path, "utf8");
    expect(posixContent).toContain(LAUNCHER_MARKER);
    expect(posixContent).not.toContain("\r\n");
    if (!onWindows) {
      expect(statSync(posixRes.path).mode & 0o777).toBe(0o755);
    }

    const winHome = makeTempDir();
    const winBin = launcherBinDir({ home: winHome });
    const winRes = installLaneLauncher({ home: winHome, env: { Path: "" }, platform: "win32" });
    expect(winRes).toEqual({
      status: "written",
      path: join(winBin, "lane.cmd"),
      onPath: false,
    });
    const winContent = readFileSync(winRes.path, "utf8");
    expect(winContent).toContain(LAUNCHER_MARKER);
    expect(winContent).toContain("\r\n");
    expect(winContent.replace(/\r\n/g, "")).not.toContain("\n");
  });

  test("rerun is unchanged, outdated or non-executable managed launcher updates, unmanaged files stay untouched", () => {
    const home = makeTempDir();
    const ctx = { home, env: {}, platform: "linux" };
    const first = installLaneLauncher(ctx);
    expect(first.status).toBe("written");

    const oldTime = new Date("2022-01-01T00:00:00Z");
    utimesSync(first.path, oldTime, oldTime);
    const second = installLaneLauncher(ctx);
    expect(second.status).toBe("unchanged");
    expect(statSync(first.path).mtimeMs).toBe(oldTime.getTime());

    writeFileSync(first.path, `#!/bin/sh\n# ${LAUNCHER_MARKER}\necho old\n`, "utf8");
    const updatedContent = installLaneLauncher(ctx);
    expect(updatedContent.status).toBe("updated");
    expect(readFileSync(first.path, "utf8")).not.toContain("echo old");

    if (!onWindows) {
      chmodSync(first.path, 0o644);
      const updatedMode = installLaneLauncher(ctx);
      expect(updatedMode.status).toBe("updated");
      expect(statSync(first.path).mode & 0o777).toBe(0o755);

      chmodSync(first.path, 0o655);
      const repairedOwnerBit = installLaneLauncher(ctx);
      expect(repairedOwnerBit.status).toBe("updated");
      expect(statSync(first.path).mode & 0o777).toBe(0o755);
    }

    const unmanagedHome = makeTempDir();
    const unmanagedDest = join(launcherBinDir({ home: unmanagedHome }), "lane");
    mkdirSync(dirname(unmanagedDest), { recursive: true });
    writeFileSync(unmanagedDest, "#!/bin/sh\necho custom-user-tool\n", "utf8");
    const skippedFile = installLaneLauncher({ home: unmanagedHome, env: {}, platform: "linux" });
    expect(skippedFile).toEqual({ status: "skipped", reason: "unmanaged", path: unmanagedDest, onPath: false });
    expect(readFileSync(unmanagedDest, "utf8")).toBe("#!/bin/sh\necho custom-user-tool\n");

    const strayMarkerHome = makeTempDir();
    const strayMarkerDest = join(launcherBinDir({ home: strayMarkerHome }), "lane");
    mkdirSync(dirname(strayMarkerDest), { recursive: true });
    writeFileSync(strayMarkerDest, `#!/bin/sh\necho custom\n# mentions ${LAUNCHER_MARKER} later\n`, "utf8");
    const skippedStray = installLaneLauncher({ home: strayMarkerHome, env: {}, platform: "linux" });
    expect(skippedStray).toEqual({ status: "skipped", reason: "unmanaged", path: strayMarkerDest, onPath: false });
    expect(readFileSync(strayMarkerDest, "utf8")).toContain("echo custom");

    const symlinkHome = makeTempDir();
    const symlinkDest = join(launcherBinDir({ home: symlinkHome }), "lane");
    const customTarget = join(symlinkHome, "my-lane");
    mkdirSync(dirname(symlinkDest), { recursive: true });
    writeFileSync(customTarget, "#!/bin/sh\n# pstack-lane-launcher\n", "utf8");
    symlinkSync(customTarget, symlinkDest);
    const skippedLink = installLaneLauncher({ home: symlinkHome, env: {}, platform: "linux" });
    expect(skippedLink).toEqual({ status: "skipped", reason: "unmanaged", path: symlinkDest, onPath: false });
    expect(lstatSync(symlinkDest).isSymbolicLink()).toBe(true);
    expect(readlinkSync(symlinkDest)).toBe(customTarget);
  });

  test("ensureLaneLauncher skips when ctx has no home and execute runs steps without writing the launcher", () => {
    const dir = makeTempDir();
    const src = join(dir, "src");
    const dst = join(dir, "dst");
    mkdirSync(src);
    writeFileSync(join(src, "a.txt"), "ok");

    expect(ensureLaneLauncher({})).toBeNull();
    expect(execute({ kind: "copy", from: src, to: dst }, {})).toEqual({ ok: true });

    const home = makeTempDir();
    expect(execute({ kind: "manual", lines: ["do this"] }, { home, env: {}, platform: "linux" })).toEqual({
      ok: true,
      manual: true,
    });
    expect(existsSync(join(home, ".local", "bin", "lane"))).toBe(false);
  });

  test("formatLauncherReport and ensureLaneLauncher report status, PATH guidance, and write failures without throwing", () => {
    const winOffPath = formatLauncherReport(
      { status: "written", path: "C:\\Users\\u\\.local\\bin\\lane.cmd", onPath: false },
      "win32",
    );
    expect(winOffPath).toEqual([
      "  lane launcher: written to C:\\Users\\u\\.local\\bin\\lane.cmd",
      "  note: C:\\Users\\u\\.local\\bin is not on PATH. Add C:\\Users\\u\\.local\\bin to your user PATH.",
    ]);

    const home = makeTempDir();
    const blocker = join(home, ".local", "bin");
    mkdirSync(dirname(blocker), { recursive: true });
    writeFileSync(blocker, "blocking regular file", "utf8");

    const lines = [];
    const res = ensureLaneLauncher(
      { home, env: {}, platform: "linux" },
      { log: (line) => lines.push(line) },
    );
    expect(res.status).toBe("failed");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("warning: could not install lane launcher");
  });

  test("open-pstack --only skills installs launcher, reports PATH guidance, and reruns cleanly", () => {
    const root = makeTempDir("open-pstack-lane-");
    const home = join(root, "home");
    const xdg = join(root, "xdg");
    mkdirSync(home);
    mkdirSync(xdg);

    const env = fakeEnv(home, { XDG_DATA_HOME: xdg });
    const install = spawnSync(nodePath(), [openPstackCli, "--only", "skills"], {
      env,
      encoding: "utf8",
      input: "",
    });
    expect({ status: install.status, stderr: install.stderr }).toEqual({ status: 0, stderr: "" });

    const installedDir = join(home, ".local", "bin");
    const installedLauncher = join(installedDir, onWindows ? "lane.cmd" : "lane");
    expect(existsSync(installedLauncher)).toBe(true);
    expect(install.stdout).toContain(`lane launcher: written to ${installedLauncher}`);
    expect(install.stdout).toContain(`${installedDir} is not on PATH`);

    const envWithBin = fakeEnv(home, {
      XDG_DATA_HOME: xdg,
      PATH: [installedDir, env.PATH].join(delimiter),
    });
    const rerun = spawnSync(nodePath(), [openPstackCli, "--only", "skills"], {
      env: envWithBin,
      encoding: "utf8",
      input: "",
    });
    expect({ status: rerun.status, stderr: rerun.stderr }).toEqual({ status: 0, stderr: "" });
    expect(rerun.stdout).toContain(`lane launcher: unchanged at ${installedLauncher}`);
    expect(rerun.stdout).not.toContain("is not on PATH");

    const expectedVersion = JSON.parse(
      readFileSync(join(bundledPlugin, ".claude-plugin", "plugin.json"), "utf8"),
    ).version;
    const expectedEntry = join(xdg, "open-pstack", "pstack", "skills", "lane", "scripts", "lane.mjs");

    const run = runLauncher(["--version"], { env, launcher: installedLauncher });
    expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: "" });
    expect(run.stdout).toBe(`lane ${expectedVersion} (${expectedEntry})\n`);
  }, 30000);

  test("unwritable ~/.local/bin warns without failing skills or aborting multi-step harness installs", () => {
    const root = makeTempDir("open-pstack-unwritable-");
    const home = join(root, "home");
    const xdg = join(root, "xdg");
    const stubBin = join(root, "stub-bin");
    const callLog = join(root, "calls.log");
    mkdirSync(home);
    mkdirSync(xdg);
    mkdirSync(stubBin);
    writeFileSync(callLog, "", "utf8");

    const blocker = join(home, ".local", "bin");
    mkdirSync(dirname(blocker), { recursive: true });
    writeFileSync(blocker, "not a directory", "utf8");

    const logger = join(root, "log.mjs");
    writeFileSync(
      logger,
      `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`,
      "utf8",
    );
    if (onWindows) {
      writeFileSync(join(stubBin, "claude.cmd"), `@"${nodePath()}" "${logger}" claude %*\r\n`, "utf8");
    } else {
      writeFileSync(join(stubBin, "claude"), `#!/bin/sh\nexec "${nodePath()}" "${logger}" claude "$@"\n`, {
        mode: 0o755,
      });
    }

    const baseEnv = fakeEnv(home);
    const env = { ...baseEnv, XDG_DATA_HOME: xdg, PATH: [stubBin, baseEnv.PATH].join(delimiter) };

    const skillsRes = spawnSync(nodePath(), [openPstackCli, "--only", "skills"], {
      env,
      encoding: "utf8",
      input: "",
    });
    expect({ status: skillsRes.status, stderr: skillsRes.stderr }).toEqual({ status: 0, stderr: "" });
    expect(skillsRes.stdout).toMatch(/skills\s+ok/);
    expect(skillsRes.stdout).toContain("warning: could not install lane launcher");
    expect(existsSync(join(home, ".agents", "skills", "lane"))).toBe(true);

    const claudeRes = spawnSync(nodePath(), [openPstackCli, "--only", "claude"], {
      env,
      encoding: "utf8",
      input: "",
    });
    expect({ status: claudeRes.status, stderr: claudeRes.stderr }).toEqual({ status: 0, stderr: "" });
    expect(claudeRes.stdout).toMatch(/claude\s+ok/);
    expect(claudeRes.stdout).toContain("warning: could not install lane launcher");
    const calls = readFileSync(callLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line).join(" "));
    expect(calls).toEqual([
      "claude plugin marketplace add kong109/pstack-multiharness",
      "claude plugin install pstack@pstack-multiharness",
    ]);

    if (!onWindows && process.getuid?.() !== 0) {
      const roHome = makeTempDir("open-pstack-ro-");
      const roBin = join(roHome, ".local", "bin");
      mkdirSync(roBin, { recursive: true });
      chmodSync(roBin, 0o555);
      try {
        const roEnv = fakeEnv(roHome, { XDG_DATA_HOME: xdg });
        const roSkills = spawnSync(nodePath(), [openPstackCli, "--only", "skills"], {
          env: roEnv,
          encoding: "utf8",
          input: "",
        });
        expect({ status: roSkills.status, stderr: roSkills.stderr }).toEqual({ status: 0, stderr: "" });
        expect(roSkills.stdout).toMatch(/skills\s+ok/);
        expect(roSkills.stdout).toContain("warning: could not install lane launcher");
      } finally {
        chmodSync(roBin, 0o755);
      }
    }
  }, 30000);

  test("open-pstack --only kimi (manual-only harness) installs the launcher", () => {
    const root = makeTempDir("open-pstack-kimi-");
    const home = join(root, "home");
    const stubBin = join(root, "stub-bin");
    mkdirSync(home);
    mkdirSync(stubBin);

    if (onWindows) {
      writeFileSync(join(stubBin, "kimi.cmd"), "@exit /b 0\r\n", "utf8");
    } else {
      writeFileSync(join(stubBin, "kimi"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }

    const baseEnv = fakeEnv(home);
    const env = { ...baseEnv, PATH: [stubBin, baseEnv.PATH].join(delimiter) };
    const res = spawnSync(nodePath(), [openPstackCli, "--only", "kimi"], {
      env,
      encoding: "utf8",
      input: "",
    });
    expect({ status: res.status, stderr: res.stderr }).toEqual({ status: 0, stderr: "" });
    expect(res.stdout).toMatch(/kimi\s+manual/);
    const installedLauncher = join(home, ".local", "bin", onWindows ? "lane.cmd" : "lane");
    expect(existsSync(installedLauncher)).toBe(true);
    expect(res.stdout).toContain(`lane launcher: written to ${installedLauncher}`);
  }, 30000);

  test("open-pstack --only kimi --dry-run lists the lane launcher write and writes nothing", () => {
    const root = makeTempDir("open-pstack-dry-run-");
    const home = join(root, "home");
    mkdirSync(home);

    const res = spawnSync(nodePath(), [openPstackCli, "--only", "kimi", "--dry-run"], {
      env: fakeEnv(home),
      encoding: "utf8",
      input: "",
    });
    expect({ status: res.status, stderr: res.stderr }).toEqual({ status: 0, stderr: "" });
    const expectedDest = join(home, ".local", "bin", onWindows ? "lane.cmd" : "lane");
    expect(res.stdout).toContain(`write the lane launcher: ${expectedDest}`);
    expect(existsSync(expectedDest)).toBe(false);
    expect(existsSync(join(home, ".local"))).toBe(false);
  }, 30000);

  test("formatPlan lists lane.cmd on win32 and lane on POSIX", () => {
    const kimi = HARNESSES.find((h) => h.id === "kimi");
    const home = join(tmpdir(), "plan-home");
    expect(typeof cli.formatPlan).toBe("function");

    const winLines = cli.formatPlan([kimi], { home, env: {}, platform: "win32", pluginDir: null }, { dryRun: true });
    expect(winLines[0]).toBe("\nPlanned steps (dry run, nothing will change):");
    expect(winLines.at(-1)).toBe(`\nwrite the lane launcher: ${join(launcherBinDir({ home }), "lane.cmd")}`);

    const posixLines = cli.formatPlan(
      [kimi],
      { home, env: {}, platform: "linux", pluginDir: "/staged/pstack" },
      { dryRun: false, source: "/src/pstack" },
    );
    expect(posixLines[0]).toBe("\nPlanned steps:");
    expect(posixLines[1]).toBe("\nstage the bundled plugin: /src/pstack -> /staged/pstack");
    expect(posixLines.at(-1)).toBe(`\nwrite the lane launcher: ${join(launcherBinDir({ home }), "lane")}`);
  });

  test("open-pstack --only claude prints the lane launcher report once after all harness steps and before Summary", () => {
    const root = makeTempDir("open-pstack-claude-order-");
    const home = join(root, "home");
    const stubBin = join(root, "stub-bin");
    mkdirSync(home);
    mkdirSync(stubBin);

    if (onWindows) {
      writeFileSync(join(stubBin, "claude.cmd"), "@exit /b 0\r\n", "utf8");
    } else {
      writeFileSync(join(stubBin, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }

    const baseEnv = fakeEnv(home);
    const env = { ...baseEnv, PATH: [stubBin, baseEnv.PATH].join(delimiter) };
    const res = spawnSync(nodePath(), [openPstackCli, "--only", "claude"], {
      env,
      encoding: "utf8",
      input: "",
    });
    expect({ status: res.status, stderr: res.stderr }).toEqual({ status: 0, stderr: "" });

    const installedLauncher = join(home, ".local", "bin", onWindows ? "lane.cmd" : "lane");
    expect(existsSync(installedLauncher)).toBe(true);

    const execIdx = res.stdout.indexOf("== claude ==");
    expect(execIdx).toBeGreaterThan(-1);
    const runOut = res.stdout.slice(execIdx);

    const installStepIdx = runOut.indexOf("claude plugin install pstack@pstack-multiharness");
    const launcherHeaderIdx = runOut.indexOf("== lane launcher ==");
    const launcherReport = `lane launcher: written to ${installedLauncher}`;
    const launcherReportIdx = runOut.indexOf(launcherReport);
    const summaryIdx = runOut.indexOf("\nSummary\n");

    expect(installStepIdx).toBeGreaterThan(-1);
    expect(launcherHeaderIdx).toBeGreaterThan(installStepIdx);
    expect(launcherReportIdx).toBeGreaterThan(launcherHeaderIdx);
    expect(summaryIdx).toBeGreaterThan(launcherReportIdx);
    expect(runOut.match(/lane launcher:/g)).toHaveLength(1);
  }, 30000);

  test("open-pstack does not write the lane launcher when every selected harness fails", () => {
    const root = makeTempDir("open-pstack-all-fail-");
    const home = join(root, "home");
    const stubBin = join(root, "stub-bin");
    mkdirSync(home);
    mkdirSync(stubBin);

    const failSecond = join(root, "fail-install.mjs");
    writeFileSync(
      failSecond,
      'process.exit(process.argv.slice(2).includes("install") ? 1 : 0);\n',
      "utf8",
    );
    if (onWindows) {
      writeFileSync(
        join(stubBin, "claude.cmd"),
        `@"${nodePath()}" "${failSecond}" %*\r\n@exit /b %ERRORLEVEL%\r\n`,
        "utf8",
      );
    } else {
      writeFileSync(join(stubBin, "claude"), `#!/bin/sh\nexec "${nodePath()}" "${failSecond}" "$@"\n`, {
        mode: 0o755,
      });
    }

    const baseEnv = fakeEnv(home);
    const failRes = spawnSync(nodePath(), [openPstackCli, "--only", "claude"], {
      env: { ...baseEnv, PATH: [stubBin, baseEnv.PATH].join(delimiter) },
      encoding: "utf8",
      input: "",
    });
    expect(failRes.status).toBe(1);
    expect(failRes.stdout).toMatch(/claude\s+failed/);
    const launcherPath = join(home, ".local", "bin", onWindows ? "lane.cmd" : "lane");
    expect(existsSync(launcherPath)).toBe(false);
    const failExecIdx = failRes.stdout.indexOf("== claude ==");
    expect(failExecIdx).toBeGreaterThan(-1);
    const failRunOut = failRes.stdout.slice(failExecIdx);
    expect(failRunOut).not.toContain("== lane launcher ==");
    expect(failRunOut).not.toContain("lane launcher:");

    const missingHome = join(root, "missing-home");
    const emptyBin = join(root, "empty-bin");
    mkdirSync(missingHome);
    mkdirSync(emptyBin);
    const missingRes = spawnSync(nodePath(), [openPstackCli, "--only", "claude"], {
      env: fakeEnv(missingHome, { PATH: emptyBin }),
      encoding: "utf8",
      input: "",
    });
    expect(missingRes.status).toBe(1);
    expect(missingRes.stdout).toMatch(/claude\s+failed \(claude not found on PATH\)/);
    const missingLauncher = join(missingHome, ".local", "bin", onWindows ? "lane.cmd" : "lane");
    expect(existsSync(missingLauncher)).toBe(false);
    const missingExecIdx = missingRes.stdout.indexOf("== claude ==");
    expect(missingExecIdx).toBeGreaterThan(-1);
    const missingRunOut = missingRes.stdout.slice(missingExecIdx);
    expect(missingRunOut).not.toContain("== lane launcher ==");
    expect(missingRunOut).not.toContain("lane launcher:");
  }, 30000);

  test("omits lane launcher plan and section when home is missing or empty", () => {
    const kimi = HARNESSES.find((h) => h.id === "kimi");

    expect(cli.laneLauncherDest({})).toBeNull();
    expect(cli.laneLauncherDest({ home: "", platform: "linux" })).toBeNull();
    expect(cli.laneLauncherDest(null)).toBeNull();

    for (const ctx of [
      { env: {}, platform: "linux", pluginDir: null },
      { home: "", env: {}, platform: "linux", pluginDir: null },
    ]) {
      const lines = cli.formatPlan([kimi], ctx, { dryRun: true });
      expect(lines.join("\n")).not.toContain("write the lane launcher:");
    }

    if (!onWindows) {
      const root = makeTempDir("open-pstack-empty-home-");
      const stubBin = join(root, "stub-bin");
      mkdirSync(stubBin);
      writeFileSync(join(stubBin, "kimi"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

      const env = { HOME: "", PATH: [stubBin, "/usr/bin", "/bin"].join(delimiter) };
      const dry = spawnSync(nodePath(), [openPstackCli, "--only", "kimi", "--dry-run"], {
        cwd: root,
        env,
        encoding: "utf8",
        input: "",
      });
      expect({ status: dry.status, stderr: dry.stderr }).toEqual({ status: 0, stderr: "" });
      expect(dry.stdout).not.toContain("write the lane launcher:");
      expect(existsSync(join(root, ".local"))).toBe(false);

      const real = spawnSync(nodePath(), [openPstackCli, "--only", "kimi"], {
        cwd: root,
        env,
        encoding: "utf8",
        input: "",
      });
      expect({ status: real.status, stderr: real.stderr }).toEqual({ status: 0, stderr: "" });
      expect(real.stdout).toMatch(/kimi\s+manual/);
      expect(real.stdout).not.toContain("write the lane launcher:");
      expect(real.stdout).not.toContain("== lane launcher ==");
      expect(real.stdout).not.toContain("lane launcher:");
      expect(existsSync(join(root, ".local"))).toBe(false);
    }
  }, 30000);

  test("lane.mjs launcher reports an error and exits non-zero when main never settles", () => {
    const laneEntryUrl = new URL(
      "../plugins/pstack/skills/lane/scripts/lane.mjs",
      import.meta.url,
    ).href;

    const unsettled = spawnSync(
      nodePath(),
      [
        "--input-type=module",
        "-e",
        `import { runLauncher } from ${JSON.stringify(laneEntryUrl)}; runLauncher([], {}, { run: () => new Promise(() => {}) });`,
      ],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(unsettled.status).not.toBe(0);
    expect(unsettled.status).toBe(1);
    expect(unsettled.stderr).toMatch(/did not settle/i);

    const settled = spawnSync(
      nodePath(),
      [
        "--input-type=module",
        "-e",
        `import { runLauncher } from ${JSON.stringify(laneEntryUrl)}; runLauncher([], {}, { run: async () => 0 });`,
      ],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(settled.status).toBe(0);
    expect(settled.stderr).toBe("");
  });
});
