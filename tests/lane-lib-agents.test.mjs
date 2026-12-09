import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import {
  DEFAULT_PROFILE,
  KNOWN_AGENT_KINDS,
  PROFILES,
  isKnownAgent,
  prepareFork,
  resolveAgent,
  resolveProfileKind,
} from "../plugins/pstack/skills/lane/scripts/lib/agents.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { LaneError } from "../plugins/pstack/skills/lane/scripts/lib/errors.mjs";
import { forgetTrust, preapprove } from "../plugins/pstack/skills/lane/scripts/lib/trust.mjs";

/** @type {string[]} */
const tempDirs = [];

async function makeTempDir(prefix = "lane-agents-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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
 * @param {string} home
 * @param {Record<string, string>} [extraEnv]
 */
function createTrackedLocalIo(home, extraEnv = {}) {
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    ...extraEnv,
  };
  const ctx = defaultContext({ cwd: home, env, home });
  let putCount = 0;
  /** @type {string[]} */
  const putTargets = [];

  /** @type {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io} */
  const io = {
    os: ctx.local.os,
    exec: (argv, opts) => ctx.local.exec(argv, opts),
    read: (hostPath) => ctx.local.read(hostPath),
    shellArgv: (text) => ctx.local.shellArgv(text),
    async put(localPath, hostPath) {
      putCount++;
      putTargets.push(hostPath);
      return ctx.local.put(localPath, hostPath);
    },
  };

  return {
    io,
    env,
    getPutCount: () => putCount,
    getPutTargets: () => [...putTargets],
    resetPuts: () => {
      putCount = 0;
      putTargets.length = 0;
    },
  };
}

function disjointStoreIo(io, controller, remote) {
  const toRemote = (value) => value.replaceAll(basename(controller), basename(remote));
  return {
    ...io,
    async exec(argv, opts) {
      const res = await io.exec(argv.map(toRemote), opts);
      return { ...res, stdout: res.stdout.replaceAll(basename(remote), basename(controller)) };
    },
    read: (path) => io.read(toRemote(path)),
    put: (source, path) => io.put(source, toRemote(path)),
  };
}

/**
 * @param {Map<string, string>} [initialFiles]
 */
function createFakeWindowsIo(initialFiles = new Map()) {
  /** @type {Map<string, string>} */
  const files = new Map(initialFiles);
  let putCount = 0;

  /** @type {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io} */
  const io = {
    os: "windows",
    async exec() {
      return { code: 1, stdout: "", stderr: "not supported on fake io" };
    },
    async read(hostPath) {
      return files.has(hostPath) ? files.get(hostPath) ?? null : null;
    },
    async put(localPath, hostPath) {
      putCount++;
      const text = await readFile(localPath, "utf8");
      files.set(hostPath, text);
    },
    shellArgv(text) {
      return ["powershell.exe", "-NoProfile", "-Command", text];
    },
  };

  return {
    io,
    files,
    getPutCount: () => putCount,
    resetPuts: () => {
      putCount = 0;
    },
  };
}

describe("resolveAgent and built-in profiles", () => {
  test("exports all 12 built-in profiles with exact launch metadata", () => {
    expect(Object.isFrozen(PROFILES)).toBe(true);
    expect(Object.isFrozen(DEFAULT_PROFILE)).toBe(true);
    expect(KNOWN_AGENT_KINDS).toEqual([
      "claude",
      "gemini",
      "copilot",
      "agy",
      "opencode",
      "codex",
      "kiro-cli",
      "vibe",
      "grok",
      "muse",
      "pi",
      "omp",
    ]);

    /** @type {Record<string, { argv: string[], resumeArgv: string[], prompt: string[], input: "type" | "paste", bangDelay: boolean, nameCommand: string[] | null }>} */
    const expected = {
      claude: {
        argv: ["claude"],
        resumeArgv: ["claude", "--continue"],
        prompt: ["--", "{prompt}"],
        input: "type",
        bangDelay: true,
        nameCommand: ["claude", "--model", "haiku", "--no-session-persistence", "-p"],
      },
      gemini: {
        argv: ["gemini"],
        resumeArgv: ["gemini", "--resume"],
        prompt: ["-i", "{prompt}"],
        input: "type",
        bangDelay: false,
        nameCommand: ["gemini", "-m", "gemini-2.5-flash-lite", "-p"],
      },
      copilot: {
        argv: ["copilot"],
        resumeArgv: ["copilot", "--continue"],
        prompt: ["--interactive={prompt}"],
        input: "type",
        bangDelay: false,
        nameCommand: null,
      },
      agy: {
        argv: ["agy"],
        resumeArgv: ["agy", "--continue"],
        prompt: ["-i", "{prompt}"],
        input: "type",
        bangDelay: false,
        nameCommand: ["sh", "-c", 'agy -p "$(cat)"'],
      },
      opencode: {
        argv: ["opencode"],
        resumeArgv: ["opencode", "--continue"],
        prompt: ["--prompt", "{prompt}"],
        input: "type",
        bangDelay: false,
        nameCommand: ["opencode", "run"],
      },
      codex: {
        argv: ["codex", "--no-daemon"],
        resumeArgv: ["codex", "--no-daemon", "resume", "--last"],
        prompt: ["--", "{prompt}"],
        input: "paste",
        bangDelay: false,
        nameCommand: [
          "codex",
          "exec",
          "--ephemeral",
          "--config",
          "model_reasoning_effort=low",
          "-m",
          "gpt-6-luna",
        ],
      },
      "kiro-cli": {
        argv: ["kiro-cli", "chat"],
        resumeArgv: ["kiro-cli", "chat", "--resume"],
        prompt: ["{prompt}"],
        input: "type",
        bangDelay: false,
        nameCommand: ["kiro-cli", "chat", "--no-interactive"],
      },
      vibe: {
        argv: ["vibe"],
        resumeArgv: ["vibe", "--continue"],
        prompt: ["{prompt}"],
        input: "type",
        bangDelay: false,
        nameCommand: null,
      },
      grok: {
        argv: ["grok"],
        resumeArgv: ["grok", "--continue"],
        prompt: ["{prompt}"],
        input: "type",
        bangDelay: false,
        nameCommand: null,
      },
      muse: {
        argv: ["muse"],
        resumeArgv: ["muse"],
        prompt: ["{prompt}"],
        input: "type",
        bangDelay: false,
        nameCommand: null,
      },
      pi: {
        argv: ["pi"],
        resumeArgv: ["pi", "--continue"],
        prompt: ["{prompt}"],
        input: "type",
        bangDelay: false,
        nameCommand: ["pi", "--no-session", "-p"],
      },
      omp: {
        argv: ["omp"],
        resumeArgv: ["omp", "--continue"],
        prompt: ["{prompt}"],
        input: "type",
        bangDelay: false,
        nameCommand: ["omp", "--no-session", "-p"],
      },
    };

    for (const [kind, spec] of Object.entries(expected)) {
      const launch = resolveAgent({}, kind);
      expect(launch).toEqual({
        agent: kind,
        kind,
        argv: spec.argv,
        env: {},
        prompt: spec.prompt,
        input: spec.input,
        bangDelay: spec.bangDelay,
        nameCommand: spec.nameCommand,
      });

      const resumed = resolveAgent({}, kind, { resume: true });
      expect(resumed.argv).toEqual(spec.resumeArgv);
    }
  });

  test("returns fresh cloned arrays so caller mutations do not affect frozen profiles", () => {
    const first = resolveAgent({}, "claude");
    first.prompt?.push("mutated");
    first.nameCommand?.push("mutated");
    first.argv.push("mutated");

    const second = resolveAgent({}, "claude");
    expect(second.prompt).toEqual(["--", "{prompt}"]);
    expect(second.nameCommand).toEqual([
      "claude",
      "--model",
      "haiku",
      "--no-session-persistence",
      "-p",
    ]);
    expect(second.argv).toEqual(["claude"]);
  });

  test("handles unknown raw commands and ignores Object.prototype keys", () => {
    const raw = resolveAgent({}, 'my-cli --flag "hello world"');
    expect(raw).toEqual({
      agent: 'my-cli --flag "hello world"',
      kind: null,
      argv: ["my-cli", "--flag", "hello world"],
      env: {},
      prompt: ["--", "{prompt}"],
      input: "type",
      bangDelay: false,
      nameCommand: null,
    });

    const resumed = resolveAgent({}, "my-cli --flag", { resume: true });
    expect(resumed.argv).toEqual(["my-cli", "--flag"]);

    const protoKey = resolveAgent({}, "toString");
    expect(protoKey.kind).toBeNull();
    expect(protoKey.argv).toEqual(["toString"]);
  });

  test("merges inline env, env wrappers, literal entry.env, and { from_env } overrides", () => {
    const agents = {
      fast: {
        command: 'INLINE_A=1 INLINE_B=2 /usr/local/bin/claude --model "sonnet 4"',
        type: null,
        args: ["--verbose"],
        env: {
          INLINE_A: "override",
          INLINE_B: { from_env: "MISSING_VAR" },
          TOKEN: { from_env: "API_TOKEN" },
          LITERAL: "yes",
        },
      },
    };

    const launch = resolveAgent(agents, "fast", {
      env: { API_TOKEN: "secret-123" },
    });

    expect(launch.kind).toBe("claude");
    expect(launch.argv).toEqual([
      "/usr/local/bin/claude",
      "--model",
      "sonnet 4",
      "--verbose",
    ]);
    expect(launch.env).toEqual({
      INLINE_A: "override",
      TOKEN: "secret-123",
      LITERAL: "yes",
    });
    expect("INLINE_B" in launch.env).toBe(false);
  });

  test("hoists plain `env VAR=val` assignments and keeps `env -u`/`-i` flags in argv", () => {
    const plainEnv = resolveAgent({}, "env FOO=bar BAZ=qux claude --print");
    expect(plainEnv.kind).toBe("claude");
    expect(plainEnv.argv).toEqual(["claude", "--print"]);
    expect(plainEnv.env).toEqual({ FOO: "bar", BAZ: "qux" });

    const unsetEnv = resolveAgent({}, "env -u SECRET codex --model o3");
    expect(unsetEnv.kind).toBe("codex");
    expect(unsetEnv.argv).toEqual(["env", "-u", "SECRET", "codex", "--no-daemon", "--model", "o3"]);
    expect(unsetEnv.env).toEqual({});

    const ignoreEnv = resolveAgent({}, "env -i PATH=/usr/bin FOO=1 claude");
    expect(ignoreEnv.kind).toBe("claude");
    expect(ignoreEnv.argv).toEqual(["env", "-i", "PATH=/usr/bin", "FOO=1", "claude"]);
    expect(ignoreEnv.env).toEqual({ PATH: "/usr/bin", FOO: "1" });

    const envFlagWithAssign = resolveAgent(
      {
        cx: {
          command: "env -u UNRELATED CODEX_HOME=/tmp/inline-home codex",
          type: null,
          args: [],
          env: {},
        },
      },
      "cx",
    );
    expect(envFlagWithAssign.kind).toBe("codex");
    expect(envFlagWithAssign.env).toEqual({ CODEX_HOME: "/tmp/inline-home" });
    expect(envFlagWithAssign.argv).toEqual(["env", "-u", "UNRELATED", "codex", "--no-daemon"]);

    const envFlagEntryOverride = resolveAgent(
      {
        cx: {
          command: "env -u UNRELATED CODEX_HOME=/tmp/inline-home codex",
          type: null,
          args: [],
          env: { CODEX_HOME: "/tmp/entry-home" },
        },
      },
      "cx",
    );
    expect(envFlagEntryOverride.env).toEqual({ CODEX_HOME: "/tmp/entry-home" });
    expect(envFlagEntryOverride.argv).toEqual(["env", "-u", "UNRELATED", "codex", "--no-daemon"]);

    const envIgnoreEntry = resolveAgent(
      {
        cx: {
          command: "env -i codex",
          type: null,
          args: [],
          env: { CODEX_HOME: "/tmp/entry-home" },
        },
      },
      "cx",
    );
    expect(envIgnoreEntry.env).toEqual({ CODEX_HOME: "/tmp/entry-home" });
    expect(envIgnoreEntry.argv).toEqual([
      "env",
      "-i",
      "CODEX_HOME=/tmp/entry-home",
      "codex",
      "--no-daemon",
    ]);

    const envDoubleDash = resolveAgent({}, "env -- CODEX_HOME=/tmp/after-dd codex");
    expect(envDoubleDash.kind).toBe("codex");
    expect(envDoubleDash.env).toEqual({ CODEX_HOME: "/tmp/after-dd" });
    expect(envDoubleDash.argv).toEqual(["codex", "--no-daemon"]);

    const longUnset = resolveAgent({}, "/usr/bin/env --unset=FOO -P /opt/bin gemini --yolo");
    expect(longUnset.kind).toBe("gemini");
    expect(longUnset.argv).toEqual([
      "/usr/bin/env",
      "--unset=FOO",
      "-P",
      "/opt/bin",
      "gemini",
      "--yolo",
    ]);

    const gnuIgnoreAbbrev = resolveAgent({}, "env --ignore-env CODEX_HOME=/tmp/x codex");
    expect(gnuIgnoreAbbrev.kind).toBe("codex");
    expect(gnuIgnoreAbbrev.env).toEqual({ CODEX_HOME: "/tmp/x" });
    expect(gnuIgnoreAbbrev.argv).toEqual([
      "env",
      "--ignore-env",
      "CODEX_HOME=/tmp/x",
      "codex",
      "--no-daemon",
    ]);

    const assignBeforeDoubleDash = resolveAgent({}, "env FOO=1 -- codex");
    expect(assignBeforeDoubleDash.kind).toBeNull();
    expect(assignBeforeDoubleDash.env).toEqual({ FOO: "1" });
    expect(assignBeforeDoubleDash.argv).toEqual(["--", "codex"]);
  });

  test("executable stem wins over entry.type; entry.type applies to unknown wrappers", () => {
    const agents = {
      stemWins: {
        command: "C:\\tools\\codex.exe --model o3",
        type: "claude",
        args: [],
        env: {},
      },
      wrapper: {
        command: "/opt/wrappers/company-agent.sh --team core",
        type: "claude",
        args: ["--extra"],
        env: {},
      },
    };

    const stemLaunch = resolveAgent(agents, "stemWins");
    expect(stemLaunch.kind).toBe("codex");
    expect(stemLaunch.input).toBe("paste");
    expect(stemLaunch.argv).toEqual(["C:\\tools\\codex.exe", "--no-daemon", "--model", "o3"]);

    const wrapperLaunch = resolveAgent(agents, "wrapper");
    expect(wrapperLaunch.kind).toBe("claude");
    expect(wrapperLaunch.bangDelay).toBe(true);
    expect(wrapperLaunch.argv).toEqual([
      "/opt/wrappers/company-agent.sh",
      "--team",
      "core",
      "--extra",
    ]);
  });

  test("kiro-cli inserts default chat subcommand only when missing or starting with flag", () => {
    expect(resolveAgent({}, "kiro-cli").argv).toEqual(["kiro-cli", "chat"]);
    expect(resolveAgent({}, "kiro-cli --model fast").argv).toEqual([
      "kiro-cli",
      "chat",
      "--model",
      "fast",
    ]);
    expect(resolveAgent({}, "kiro-cli --model fast", { resume: true }).argv).toEqual([
      "kiro-cli",
      "chat",
      "--model",
      "fast",
      "--resume",
    ]);
    expect(resolveAgent({}, "kiro-cli login --sso").argv).toEqual([
      "kiro-cli",
      "login",
      "--sso",
    ]);
  });

  test("codex deduplicates --no-daemon only before -- terminator", () => {
    expect(resolveAgent({}, "codex --no-daemon --model o3").argv).toEqual([
      "codex",
      "--no-daemon",
      "--model",
      "o3",
    ]);
    expect(resolveAgent({}, "codex -- --no-daemon").argv).toEqual([
      "codex",
      "--no-daemon",
      "--",
      "--no-daemon",
    ]);
    expect(resolveAgent({}, "codex --model o3", { resume: true }).argv).toEqual([
      "codex",
      "--no-daemon",
      "--model",
      "o3",
      "resume",
      "--last",
    ]);
  });

  test("applies fork arguments per profile and ignores fork for unsupported kinds", () => {
    expect(
      resolveAgent({}, "claude --model opus", { fork: { session: "sess-1" } }).argv,
    ).toEqual(["claude", "--model", "opus", "--resume", "sess-1"]);

    expect(
      resolveAgent({}, "pi", { fork: { session: "/tmp/pi-session.jsonl" } }).argv,
    ).toEqual(["pi", "--fork", "/tmp/pi-session.jsonl"]);

    expect(
      resolveAgent({}, "codex --model o3", {
        fork: { session: "uuid-1", worktree: "/work/tree" },
      }).argv,
    ).toEqual(["codex", "--no-daemon", "--model", "o3", "fork", "-C", "/work/tree", "uuid-1"]);

    expect(
      resolveAgent({}, "codex", {
        fork: { session: "uuid-1", worktree: "/work/tree", cwd: "/work/tree/pkg" },
      }).argv,
    ).toEqual(["codex", "--no-daemon", "fork", "-C", "/work/tree/pkg", "uuid-1"]);

    let codexNoDirErr = null;
    try {
      resolveAgent({}, "codex", { fork: { session: "uuid-1" } });
    } catch (err) {
      codexNoDirErr = err;
    }
    expect(codexNoDirErr).toBeInstanceOf(LaneError);
    expect(codexNoDirErr?.kind).toBe("error");

    expect(
      resolveAgent({}, "gemini", { fork: { session: "sess-1" } }).argv,
    ).toEqual(["gemini"]);
  });

  test("rejects invalid commands and conflicting resume/fork options with LaneError", () => {
    for (const bad of [
      () => resolveAgent({}, ""),
      () => resolveAgent({}, "   "),
      () => resolveAgent({}, 'claude "unclosed'),
      () => resolveAgent({}, "claude 'unclosed"),
      () => resolveAgent({}, "claude trailing\\"),
      () => resolveAgent({}, "FOO=1"),
      () => resolveAgent({}, "env -u"),
      () => resolveAgent({}, "claude", { resume: true, fork: { session: "abc" } }),
      () => resolveAgent({}, "claude", { fork: { session: "" } }),
      () => resolveAgent({}, "claude", { fork: { session: "   " } }),
    ]) {
      let caught = null;
      try {
        bad();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(LaneError);
      expect(caught?.kind).toBe("error");
    }
  });

  test("isKnownAgent and resolveProfileKind handle paths, wrappers, and invalid input", () => {
    expect(isKnownAgent("claude")).toBe(true);
    expect(isKnownAgent("/usr/local/bin/codex --model o3")).toBe(true);
    expect(isKnownAgent("C:\\bin\\kiro-cli.cmd")).toBe(true);
    expect(isKnownAgent("FOO=1 env -u BAR pi")).toBe(true);
    expect(isKnownAgent("custom-cli")).toBe(false);
    expect(isKnownAgent("Codex --yolo")).toBe(false);
    expect(isKnownAgent("")).toBe(false);
    expect(isKnownAgent('claude "unclosed')).toBe(false);

    expect(resolveProfileKind("/opt/wrapper", "gemini")).toBe("gemini");
    expect(resolveProfileKind("/opt/wrapper", "Codex")).toBeNull();
    expect(resolveProfileKind("Claude", null)).toBeNull();
    expect(resolveProfileKind("claude", "gemini")).toBe("claude");
    expect(resolveProfileKind("/opt/wrapper", "unknown")).toBeNull();
    expect(resolveProfileKind("", "claude")).toBe("claude");
  });
});

describe("prepareFork", () => {
  test("refuses unsupported kinds with LaneError", async () => {
    const home = await makeTempDir("lane-fork-unsupported-");
    const { io } = createTrackedLocalIo(home);

    for (const kind of ["gemini", "unknown", ""]) {
      let caught = null;
      try {
        await prepareFork(io, {
          kind,
          sourceRepo: "/repos/app",
          worktree: "/work/tree",
          session: null,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(LaneError);
      expect(caught?.kind).toBe("error");
      expect(caught?.message).toContain(`Agent '${kind}' does not support conversation forking`);
    }
  });

  test("claude: selects latest or prefix, encodes paths, and copies .jsonl and session subdir", async () => {
    const home = await makeTempDir("lane-fork-claude-");
    const claudeDir = join(home, "custom-claude");
    const sourceRepo = join(home, "repos", "my_app.v1");
    const worktree = join(home, "work", "feat_branch");
    await mkdir(sourceRepo, { recursive: true });
    await mkdir(worktree, { recursive: true });

    const encode = (p) => p.replace(/[^\p{L}\p{N}-]/gu, "-");
    const srcProj = join(claudeDir, "projects", encode(sourceRepo));
    await mkdir(join(srcProj, "aaa11111-older", "sub"), { recursive: true });
    await mkdir(join(srcProj, "bbb22222-newer", "attachments"), { recursive: true });

    const olderFile = join(srcProj, "aaa11111-older.jsonl");
    const newerFile = join(srcProj, "bbb22222-newer.jsonl");
    await writeFile(olderFile, '{"msg":"older"}\n', "utf8");
    await writeFile(join(srcProj, "aaa11111-older", "sub", "note.txt"), "old note", "utf8");
    await writeFile(newerFile, '{"msg":"newer"}\n', "utf8");
    await writeFile(join(srcProj, "bbb22222-newer", "attachments", "a.txt"), "new attach", "utf8");

    const tOld = new Date("2025-01-01T00:00:00Z");
    const tNew = new Date("2025-01-02T00:00:00Z");
    await utimes(olderFile, tOld, tOld);
    await utimes(newerFile, tNew, tNew);

    const { io } = createTrackedLocalIo(home, { CLAUDE_CONFIG_DIR: claudeDir });

    const latest = await prepareFork(io, {
      kind: "/usr/local/bin/claude",
      sourceRepo,
      worktree,
      session: null,
    });
    expect(latest).toEqual({ session: "bbb22222-newer" });

    const targetProj = join(claudeDir, "projects", encode(worktree));
    expect(await readFile(join(targetProj, "bbb22222-newer.jsonl"), "utf8")).toBe(
      '{"msg":"newer"}\n',
    );
    expect(
      await readFile(join(targetProj, "bbb22222-newer", "attachments", "a.txt"), "utf8"),
    ).toBe("new attach");

    const byPrefix = await prepareFork(io, {
      kind: "claude",
      sourceRepo,
      worktree,
      session: "aaa111",
    });
    expect(byPrefix).toEqual({ session: "aaa11111-older" });
    expect(await readFile(join(targetProj, "aaa11111-older.jsonl"), "utf8")).toBe(
      '{"msg":"older"}\n',
    );
    expect(await readFile(join(targetProj, "aaa11111-older", "sub", "note.txt"), "utf8")).toBe(
      "old note",
    );
  });

  test("codex: filters interactive rollouts by cwd, respects CODEX_THREAD_ID, checks ambiguity, writes nothing", async () => {
    const home = await makeTempDir("lane-fork-codex-");
    const codexHome = join(home, "codex-home");
    const sessionsDir = join(codexHome, "sessions", "2026", "05");
    const sourceRepo = join(home, "repos", "app");
    const repoLink = join(home, "repos", "app-link");
    const otherRepo = join(home, "repos", "other");
    const worktree = join(home, "work", "wt-1");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(sourceRepo, { recursive: true });
    await mkdir(otherRepo, { recursive: true });
    await mkdir(worktree, { recursive: true });
    await symlink(sourceRepo, repoLink);

    const id1 = "11111111-aaaa-4000-8000-000000000001";
    const id2 = "11111111-bbbb-4000-8000-000000000002";
    const idExec = "22222222-cccc-4000-8000-000000000003";
    const idSub = "33333333-dddd-4000-8000-000000000004";
    const idNullSrc = "33333333-eeee-4000-8000-000000000099";
    const idOther = "44444444-eeee-4000-8000-000000000005";

    const f1 = join(sessionsDir, `rollout-2026-05-01T10-00-00-${id1}.jsonl`);
    const f2 = join(sessionsDir, `rollout-2026-05-02T10-00-00-${id2}.jsonl`);
    const fExec = join(sessionsDir, `rollout-2026-05-03T10-00-00-${idExec}.jsonl`);
    const fSub = join(sessionsDir, `rollout-2026-05-04T10-00-00-${idSub}.jsonl`);
    const fNullSrc = join(sessionsDir, `rollout-2026-05-04T12-00-00-${idNullSrc}.jsonl`);
    const fOther = join(sessionsDir, `rollout-2026-05-05T10-00-00-${idOther}.jsonl`);

    await writeFile(
      f1,
      JSON.stringify({ type: "session_meta", payload: { id: id1, cwd: sourceRepo, source: "cli" } }) + "\n",
      "utf8",
    );
    await writeFile(
      f2,
      JSON.stringify({ type: "session_meta", payload: { session_id: id2, cwd: sourceRepo, source: "vscode" } }) + "\n",
      "utf8",
    );
    await writeFile(
      fExec,
      JSON.stringify({ type: "session_meta", payload: { id: idExec, cwd: sourceRepo, source: "exec" } }) + "\n",
      "utf8",
    );
    await writeFile(
      fSub,
      JSON.stringify({
        type: "session_meta",
        payload: { id: idSub, cwd: sourceRepo, source: { subagent: "review" } },
      }) + "\n",
      "utf8",
    );
    await writeFile(
      fNullSrc,
      JSON.stringify({
        type: "session_meta",
        payload: { id: idNullSrc, cwd: sourceRepo, source: null },
      }) + "\n",
      "utf8",
    );
    await writeFile(
      fOther,
      JSON.stringify({ type: "session_meta", payload: { id: idOther, cwd: otherRepo } }) + "\n",
      "utf8",
    );

    const t1 = new Date("2026-05-01T10:00:00Z");
    const t2 = new Date("2026-05-02T10:00:00Z");
    const t3 = new Date("2026-05-03T10:00:00Z");
    await utimes(f1, t1, t1);
    await utimes(f2, t2, t2);
    await utimes(fExec, t3, t3);
    await utimes(fSub, t3, t3);
    await utimes(fNullSrc, t3, t3);
    await utimes(fOther, t3, t3);

    const { io } = createTrackedLocalIo(home, { CODEX_HOME: codexHome });

    const latest = await prepareFork(io, {
      kind: "codex",
      sourceRepo: repoLink,
      worktree,
      session: null,
    });
    expect(latest).toEqual({ session: id2, worktree });

    const launch = resolveAgent({}, "codex --model o3", { fork: latest });
    expect(launch.argv).toEqual([
      "codex",
      "--no-daemon",
      "--model",
      "o3",
      "fork",
      "-C",
      worktree,
      id2,
    ]);

    const idSubdir = "55555555-ffff-4000-8000-000000000006";
    const fSubdir = join(sessionsDir, `rollout-2026-05-01T08-00-00-${idSubdir}.jsonl`);
    await writeFile(
      fSubdir,
      JSON.stringify({
        type: "session_meta",
        payload: { id: idSubdir, cwd: join(sourceRepo, "packages", "sub"), source: "cli" },
      }) + "\n",
      "utf8",
    );
    await utimes(fSubdir, t1, t1);
    const preferred = await prepareFork(io, {
      kind: "codex",
      sourceRepo,
      worktree,
      session: null,
      env: { CODEX_HOME: codexHome, CODEX_THREAD_ID: idSubdir },
    });
    expect(preferred).toEqual({ session: idSubdir, worktree });

    const unique = await prepareFork(io, {
      kind: "codex",
      sourceRepo,
      worktree,
      session: "11111111-aaaa",
    });
    expect(unique).toEqual({ session: id1, worktree });

    const exact = await prepareFork(io, {
      kind: "codex",
      sourceRepo,
      worktree,
      session: id1,
    });
    expect(exact).toEqual({ session: id1, worktree });

    let ambiguousErr = null;
    try {
      await prepareFork(io, {
        kind: "codex",
        sourceRepo,
        worktree,
        session: "11111111",
      });
    } catch (err) {
      ambiguousErr = err;
    }
    expect(ambiguousErr).toBeInstanceOf(LaneError);
    expect(ambiguousErr?.message).toContain("ambiguous");

    expect(await readFile(f2, "utf8")).toContain(id2);
  });

  test("pi: filters headers, supports custom session dir + tilde + symlink, checks ambiguity, returns canonical path", async () => {
    const home = await makeTempDir("lane-fork-pi-");
    const customDir = join(home, "pi-sessions");
    const sourceRepo = join(home, "repos", "app");
    const repoLink = join(home, "repos", "app-symlink");
    const worktree = join(home, "work", "wt-pi");
    await mkdir(customDir, { recursive: true });
    await mkdir(sourceRepo, { recursive: true });
    await mkdir(worktree, { recursive: true });
    await symlink(sourceRepo, repoLink);

    const p1 = join(customDir, "first.jsonl");
    const p2 = join(customDir, "second.jsonl");
    const pBad = join(customDir, "ignored.jsonl");
    await writeFile(
      p1,
      JSON.stringify({ type: "session", id: "sess-abc-1", cwd: sourceRepo }) + "\n",
      "utf8",
    );
    await writeFile(
      p2,
      JSON.stringify({ type: "session", id: "sess-abc-2", cwd: sourceRepo }) + "\n",
      "utf8",
    );
    await writeFile(
      pBad,
      JSON.stringify({ type: "other", id: "sess-abc-3", cwd: sourceRepo }) + "\n",
      "utf8",
    );

    const t1 = new Date("2026-01-01T00:00:00Z");
    const t2 = new Date("2026-01-02T00:00:00Z");
    await utimes(p1, t1, t1);
    await utimes(p2, t2, t2);

    const { io } = createTrackedLocalIo(home, {
      PI_CODING_AGENT_SESSION_DIR: "~/pi-sessions",
    });

    const latest = await prepareFork(io, {
      kind: "pi",
      sourceRepo: repoLink,
      worktree,
      session: null,
    });
    expect(latest).toEqual({ session: realpathSync(p2) });

    let ambig = null;
    try {
      await prepareFork(io, {
        kind: "pi",
        sourceRepo,
        worktree,
        session: "sess-abc-",
      });
    } catch (err) {
      ambig = err;
    }
    expect(ambig).toBeInstanceOf(LaneError);
    expect(ambig?.message).toContain("ambiguous");

    const exact = await prepareFork(io, {
      kind: "pi",
      sourceRepo,
      worktree,
      session: "sess-abc-1",
    });
    expect(exact).toEqual({ session: realpathSync(p1) });

    const agentDir = join(home, "custom-pi-agent");
    const subA = join(agentDir, "sessions", "proj-a");
    const subB = join(agentDir, "sessions", "proj-b");
    await mkdir(subA, { recursive: true });
    await mkdir(subB, { recursive: true });

    const pExact = join(subA, "short.jsonl");
    const pLonger = join(subB, "longer.jsonl");
    await writeFile(
      pExact,
      JSON.stringify({ type: "session", id: "sess-1", cwd: sourceRepo }) + "\n",
      "utf8",
    );
    await writeFile(
      pLonger,
      JSON.stringify({ type: "session", id: "sess-100", cwd: sourceRepo }) + "\n",
      "utf8",
    );

    const { io: ioAgentDir } = createTrackedLocalIo(home, {
      PI_CODING_AGENT_DIR: "~/custom-pi-agent",
    });
    const exactOverPrefix = await prepareFork(ioAgentDir, {
      kind: "pi",
      sourceRepo,
      worktree,
      session: "sess-1",
    });
    expect(exactOverPrefix).toEqual({ session: realpathSync(pExact) });
  });
});

describe("preapprove and forgetTrust", () => {
  test("claude: creates store, preserves other keys, is idempotent on second run", async () => {
    const home = await makeTempDir("lane-trust-claude-'’-");
    const repo = join(home, "repos", "app");
    const worktree = join(home, "work", "feat");
    await mkdir(repo, { recursive: true });
    await mkdir(worktree, { recursive: true });

    const storePath = join(home, ".claude.json");
    await writeFile(
      storePath,
      JSON.stringify({ theme: "dark", projects: { "/repos/other": { hasTrustDialogAccepted: true } } }, null, 2) + "\n",
      "utf8",
    );

    const tracked = createTrackedLocalIo(home);
    const w1 = await preapprove(tracked.io, {
      kind: "claude",
      repo,
      worktree,
      workingDir: worktree,
      env: tracked.env,
    });
    expect(w1).toEqual([]);
    expect(tracked.getPutCount()).toBe(1);
    expect((await readdir(home)).sort()).toEqual([".claude.json", "repos", "work"]);

    const parsed = JSON.parse(await readFile(storePath, "utf8"));
    expect(parsed.theme).toBe("dark");
    expect(parsed.projects["/repos/other"]).toEqual({ hasTrustDialogAccepted: true });
    expect(parsed.projects[repo]).toEqual({ hasTrustDialogAccepted: true });

    tracked.resetPuts();
    const w2 = await preapprove(tracked.io, {
      kind: "claude",
      repo,
      worktree,
      workingDir: worktree,
      env: tracked.env,
    });
    expect(w2).toEqual([]);
    expect(tracked.getPutCount()).toBe(0);
  });

  test("codex: preserves comments and explicit untrusted decision, handles existing section and inline tables", async () => {
    const home = await makeTempDir("lane-trust-codex-");
    const repo = "/repos/app";
    const untrustedRepo = "/repos/untrusted";
    const existingSectionRepo = "/repos/existing-sec";

    const codexDir = join(home, ".codex");
    await mkdir(codexDir, { recursive: true });
    const configPath = join(codexDir, "config.toml");

    const initial = [
      "# Top comment",
      'model = "gpt-5"',
      "",
      `[projects."${untrustedRepo}"]`,
      'trust_level = "untrusted" # keep explicit decision',
      "",
      `[projects."${existingSectionRepo}"]`,
      'sandbox = "read-only"',
      "",
    ].join("\n");
    await writeFile(configPath, initial, "utf8");

    const tracked = createTrackedLocalIo(home);

    const wUntrusted = await preapprove(tracked.io, {
      kind: "codex",
      repo: untrustedRepo,
      worktree: "/work/wt",
      workingDir: "/work/wt",
      env: tracked.env,
    });
    expect(wUntrusted).toEqual([]);
    expect(tracked.getPutCount()).toBe(0);
    expect(await readFile(configPath, "utf8")).toBe(initial);

    const wSec = await preapprove(tracked.io, {
      kind: "codex",
      repo: existingSectionRepo,
      worktree: "/work/wt",
      workingDir: "/work/wt",
      env: tracked.env,
    });
    expect(wSec).toEqual([]);
    expect(tracked.getPutCount()).toBe(1);

    const wNew = await preapprove(tracked.io, {
      kind: "codex",
      repo,
      worktree: "/work/wt",
      workingDir: "/work/wt",
      env: tracked.env,
    });
    expect(wNew).toEqual([]);
    expect(tracked.getPutCount()).toBe(2);

    const updated = await readFile(configPath, "utf8");
    expect(updated).toContain("# Top comment");
    expect(updated).toContain('model = "gpt-5"');
    expect(updated).toContain('trust_level = "untrusted" # keep explicit decision');
    expect(updated).toContain(`[projects."${existingSectionRepo}"]\nsandbox = "read-only"\ntrust_level = "trusted"`);
    expect(updated).toContain(`[projects."${repo}"]\ntrust_level = "trusted"`);

    tracked.resetPuts();
    const wAgain = await preapprove(tracked.io, {
      kind: "codex",
      repo,
      worktree: "/work/wt",
      workingDir: "/work/wt",
      env: tracked.env,
    });
    expect(wAgain).toEqual([]);
    expect(tracked.getPutCount()).toBe(0);

    const inlineHome = await makeTempDir("lane-trust-codex-inline-");
    const inlineDir = join(inlineHome, ".codex");
    await mkdir(inlineDir, { recursive: true });
    const inlinePath = join(inlineDir, "config.toml");
    await writeFile(inlinePath, 'projects = { "/repos/inline" = {} }\n', "utf8");

    const inlineTracked = createTrackedLocalIo(inlineHome);
    const wInline1 = await preapprove(inlineTracked.io, {
      kind: "codex",
      repo: "/repos/inline",
      worktree: "/work/wt",
      workingDir: "/work/wt",
      env: inlineTracked.env,
    });
    expect(wInline1).toEqual([]);
    expect(await readFile(inlinePath, "utf8")).toBe(
      'projects = { "/repos/inline" = { trust_level = "trusted" } }\n',
    );

    const wInline2 = await preapprove(inlineTracked.io, {
      kind: "codex",
      repo: "/repos/another",
      worktree: "/work/wt",
      workingDir: "/work/wt",
      env: inlineTracked.env,
    });
    expect(wInline2).toEqual([]);
    expect(await readFile(inlinePath, "utf8")).toBe(
      'projects = { "/repos/inline" = { trust_level = "trusted" }, "/repos/another" = { trust_level = "trusted" } }\n',
    );

    inlineTracked.resetPuts();
    expect(
      await preapprove(inlineTracked.io, {
        kind: "codex",
        repo: "/repos/another",
        worktree: "/work/wt",
        workingDir: "/work/wt",
        env: inlineTracked.env,
      }),
    ).toEqual([]);
    expect(inlineTracked.getPutCount()).toBe(0);
  });

  test("grok: writes trusted + decided_at and preserves explicit trusted = false", async () => {
    const home = await makeTempDir("lane-trust-grok-");
    const grokHome = join(home, "custom-grok");
    await mkdir(grokHome, { recursive: true });
    const trustPath = join(grokHome, "trusted_folders.toml");
    await writeFile(
      trustPath,
      ['[folders."/repos/denied"]', "trusted = false", "decided_at = 100", ""].join("\n"),
      "utf8",
    );

    const tracked = createTrackedLocalIo(home, { GROK_HOME: grokHome });

    expect(
      await preapprove(tracked.io, {
        kind: "grok",
        repo: "/repos/denied",
        worktree: "/work/wt",
        workingDir: "/work/wt",
        env: tracked.env,
      }),
    ).toEqual([]);
    expect(tracked.getPutCount()).toBe(0);

    expect(
      await preapprove(tracked.io, {
        kind: "grok",
        repo: "/repos/app",
        worktree: "/work/wt",
        workingDir: "/work/wt",
        env: tracked.env,
      }),
    ).toEqual([]);
    expect(tracked.getPutCount()).toBe(1);

    const content = await readFile(trustPath, "utf8");
    expect(content).toContain('[folders."/repos/denied"]\ntrusted = false\ndecided_at = 100');
    expect(content).toMatch(/\[folders\."\/repos\/app"\]\ntrusted = true\ndecided_at = \d+/);

    tracked.resetPuts();
    expect(
      await preapprove(tracked.io, {
        kind: "grok",
        repo: "/repos/app",
        worktree: "/work/wt",
        workingDir: "/work/wt",
        env: tracked.env,
      }),
    ).toEqual([]);
    expect(tracked.getPutCount()).toBe(0);
  });

  test("muse and agy record both worktree and workingDir, preserve muse untrusted, and forgetTrust clears cleanly", async () => {
    const home = await makeTempDir("lane-trust-worktree-");
    const repo = "/repos/app";
    const wtFeature = "/repos/app/worktrees/feature";
    const wtSub = "/repos/app/worktrees/feature/packages/web";
    const wtSibling = "/repos/app/worktrees/feature-2";

    const tracked = createTrackedLocalIo(home);

    for (const kind of ["claude", "codex", "grok", "muse", "agy"]) {
      expect(
        await preapprove(tracked.io, {
          kind,
          repo,
          worktree: wtFeature,
          workingDir: wtSub,
          env: tracked.env,
        }),
      ).toEqual([]);
    }
    for (const kind of ["muse", "agy"]) {
      expect(
        await preapprove(tracked.io, {
          kind,
          repo,
          worktree: wtSibling,
          workingDir: wtSibling,
          env: tracked.env,
        }),
      ).toEqual([]);
    }

    const musePath = join(home, ".config", "muse", "trust.json");
    const agyPath = join(home, ".gemini", "antigravity-cli", "settings.json");
    const claudePath = join(home, ".claude.json");
    const codexPath = join(home, ".codex", "config.toml");
    const grokPath = join(home, ".grok", "trusted_folders.toml");

    const museBefore = JSON.parse(await readFile(musePath, "utf8"));
    expect(museBefore.schema_version).toBe(1);
    expect(museBefore.projects[wtFeature]).toEqual({ decision: "trusted" });
    expect(museBefore.projects[wtSub]).toEqual({ decision: "trusted" });
    expect(museBefore.projects[wtSibling]).toEqual({ decision: "trusted" });

    museBefore.projects["/work/denied"] = { decision: "untrusted" };
    await writeFile(musePath, JSON.stringify(museBefore, null, 2) + "\n", "utf8");
    tracked.resetPuts();
    expect(
      await preapprove(tracked.io, {
        kind: "muse",
        repo,
        worktree: "/work/denied",
        workingDir: "/work/denied",
        env: tracked.env,
      }),
    ).toEqual([]);
    expect(tracked.getPutCount()).toBe(0);
    expect(JSON.parse(await readFile(musePath, "utf8")).projects["/work/denied"]).toEqual({
      decision: "untrusted",
    });

    const agyBefore = JSON.parse(await readFile(agyPath, "utf8"));
    expect(agyBefore.trustedWorkspaces).toEqual([wtFeature, wtSub, wtSibling]);

    const claudeBefore = await readFile(claudePath, "utf8");
    const codexBefore = await readFile(codexPath, "utf8");
    const grokBefore = await readFile(grokPath, "utf8");

    await forgetTrust(tracked.io, { worktree: wtFeature, env: tracked.env });

    const museAfter = JSON.parse(await readFile(musePath, "utf8"));
    expect(museAfter.projects[wtFeature]).toBeUndefined();
    expect(museAfter.projects[wtSub]).toBeUndefined();
    expect(museAfter.projects[wtSibling]).toEqual({ decision: "trusted" });

    const agyAfter = JSON.parse(await readFile(agyPath, "utf8"));
    expect(agyAfter.trustedWorkspaces).toEqual([wtSibling]);

    expect(await readFile(claudePath, "utf8")).toBe(claudeBefore);
    expect(await readFile(codexPath, "utf8")).toBe(codexBefore);
    expect(await readFile(grokPath, "utf8")).toBe(grokBefore);
  });

  test("forgetTrust skips JSONC files that do not mention worktree and survives malformed sibling store", async () => {
    const home = await makeTempDir("lane-trust-forget-resilience-");
    const musePath = join(home, ".config", "muse", "trust.json");
    const agyPath = join(home, ".gemini", "antigravity-cli", "settings.json");
    await mkdir(join(home, ".config", "muse"), { recursive: true });
    await mkdir(join(home, ".gemini", "antigravity-cli"), { recursive: true });

    const jsonc = '// user comment\n{\n  "trustedWorkspaces": ["/repos/other"]\n}\n';
    await writeFile(agyPath, jsonc, "utf8");

    const tracked = createTrackedLocalIo(home);
    await forgetTrust(tracked.io, { worktree: "/repos/feature", env: tracked.env });
    expect(tracked.getPutCount()).toBe(0);
    expect(await readFile(agyPath, "utf8")).toBe(jsonc);

    const malformedMuse = '{ "projects": { "/repos/feature": broken ';
    await writeFile(musePath, malformedMuse, "utf8");
    await writeFile(
      agyPath,
      JSON.stringify({ trustedWorkspaces: ["/repos/feature", "/repos/keep"] }, null, 2) + "\n",
      "utf8",
    );

    await forgetTrust(tracked.io, { worktree: "/repos/feature", env: tracked.env });
    expect(await readFile(musePath, "utf8")).toBe(malformedMuse);
    expect(JSON.parse(await readFile(agyPath, "utf8")).trustedWorkspaces).toEqual(["/repos/keep"]);
  });

  test("handles empty files, malformed JSON/TOML, wrong shapes, broken symlinks, and bad env overrides with warnings", async () => {
    const home = await makeTempDir("lane-trust-errors-");
    const tracked = createTrackedLocalIo(home);

    const claudePath = join(home, ".claude.json");
    await writeFile(claudePath, "   \n", "utf8");
    const wEmptyJson = await preapprove(tracked.io, {
      kind: "claude",
      repo: "/repos/app",
      worktree: "/work/wt",
      workingDir: "/work/wt",
      env: tracked.env,
    });
    expect(wEmptyJson.length).toBe(1);
    expect(wEmptyJson[0]).toContain("empty");
    expect(await readFile(claudePath, "utf8")).toBe("   \n");

    await writeFile(claudePath, "{bad json", "utf8");
    expect(
      (
        await preapprove(tracked.io, {
          kind: "claude",
          repo: "/repos/app",
          worktree: "/work/wt",
          workingDir: "/work/wt",
          env: tracked.env,
        })
      ).length,
    ).toBe(1);
    expect(await readFile(claudePath, "utf8")).toBe("{bad json");

    await writeFile(claudePath, JSON.stringify({ projects: [] }), "utf8");
    expect(
      (
        await preapprove(tracked.io, {
          kind: "claude",
          repo: "/repos/app",
          worktree: "/work/wt",
          workingDir: "/work/wt",
          env: tracked.env,
        })
      ).length,
    ).toBe(1);
    expect(await readFile(claudePath, "utf8")).toBe(JSON.stringify({ projects: [] }));

    const agyPath = join(home, ".gemini", "antigravity-cli", "settings.json");
    await mkdir(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    await writeFile(agyPath, JSON.stringify({ trustedWorkspaces: {} }), "utf8");
    expect(
      (
        await preapprove(tracked.io, {
          kind: "agy",
          repo: "/repos/app",
          worktree: "/work/wt",
          workingDir: "/work/wt",
          env: tracked.env,
        })
      ).length,
    ).toBe(1);
    expect(await readFile(agyPath, "utf8")).toBe(JSON.stringify({ trustedWorkspaces: {} }));

    const codexDir = join(home, ".codex");
    const codexPath = join(codexDir, "config.toml");
    await mkdir(codexDir, { recursive: true });

    for (const badToml of [
      "  \n",
      "[unclosed\n",
      "projects = 3\n",
      '[projects]\n"/repos/app" = "yes"\n',
    ]) {
      await writeFile(codexPath, badToml, "utf8");
      tracked.resetPuts();
      const warnings = await preapprove(tracked.io, {
        kind: "codex",
        repo: "/repos/app",
        worktree: "/work/wt",
        workingDir: "/work/wt",
        env: tracked.env,
      });
      expect(warnings.length).toBe(1);
      expect(tracked.getPutCount()).toBe(0);
      expect(await readFile(codexPath, "utf8")).toBe(badToml);
    }

    const brokenDir = join(home, "broken-claude");
    await mkdir(brokenDir, { recursive: true });
    await symlink(join(home, "does-not-exist.json"), join(brokenDir, ".claude.json"));
    tracked.resetPuts();
    const wBroken = await preapprove(tracked.io, {
      kind: "claude",
      repo: "/repos/app",
      worktree: "/work/wt",
      workingDir: "/work/wt",
      env: { ...tracked.env, CLAUDE_CONFIG_DIR: brokenDir },
    });
    expect(wBroken.length).toBe(1);
    expect(wBroken[0]).toContain("broken symlink");
    expect(tracked.getPutCount()).toBe(0);

    for (const badOverride of ["$HOME/cfg", "~other/cfg", "`pwd`/cfg"]) {
      tracked.resetPuts();
      const wEnv = await preapprove(tracked.io, {
        kind: "claude",
        repo: "/repos/app",
        worktree: "/work/wt",
        workingDir: "/work/wt",
        env: { ...tracked.env, CLAUDE_CONFIG_DIR: badOverride },
      });
      expect(wEnv.length).toBe(1);
      expect(tracked.getPutCount()).toBe(0);
    }
  });

  test("updates symlinked dotfile through its target and resolves quoted, tilde, and relative overrides", async () => {
    const home = await makeTempDir("lane-trust-symlink-");
    const dotfiles = join(home, "dotfiles");
    const workingDir = join(home, "work", "sub");
    await mkdir(dotfiles, { recursive: true });
    await mkdir(workingDir, { recursive: true });

    const realTarget = join(dotfiles, "claude.json");
    const symlinkPath = join(home, ".claude.json");
    await writeFile(realTarget, JSON.stringify({ keep: 1 }) + "\n", "utf8");
    await symlink(realTarget, symlinkPath);

    const tracked = createTrackedLocalIo(home);
    expect(
      await preapprove(tracked.io, {
        kind: "claude",
        repo: "/repos/app",
        worktree: "/work/wt",
        workingDir,
        env: tracked.env,
      }),
    ).toEqual([]);

    expect(lstatSync(symlinkPath).isSymbolicLink()).toBe(true);
    const updatedTarget = JSON.parse(readFileSync(realTarget, "utf8"));
    expect(updatedTarget.keep).toBe(1);
    expect(updatedTarget.projects["/repos/app"]).toEqual({ hasTrustDialogAccepted: true });

    expect(
      await preapprove(tracked.io, {
        kind: "codex",
        repo: "/repos/app",
        worktree: "/work/wt",
        workingDir,
        env: { ...tracked.env, CODEX_HOME: '"~/alt-codex"' },
      }),
    ).toEqual([]);
    expect(await readFile(join(home, "alt-codex", "config.toml"), "utf8")).toContain(
      '[projects."/repos/app"]\ntrust_level = "trusted"',
    );

    expect(
      await preapprove(tracked.io, {
        kind: "muse",
        repo: "/repos/app",
        worktree: "/work/wt",
        workingDir,
        env: { ...tracked.env, XDG_CONFIG_HOME: "'rel-xdg'" },
      }),
    ).toEqual([]);
    const relMuse = JSON.parse(
      await readFile(join(workingDir, "rel-xdg", "muse", "trust.json"), "utf8"),
    );
    expect(relMuse.projects["/work/wt"]).toEqual({ decision: "trusted" });
    expect(relMuse.projects[workingDir]).toEqual({ decision: "trusted" });

    await forgetTrust(tracked.io, {
      worktree: workingDir,
      env: { ...tracked.env, XDG_CONFIG_HOME: "'rel-xdg'" },
    });
    const relMuseAfter = JSON.parse(
      await readFile(join(workingDir, "rel-xdg", "muse", "trust.json"), "utf8"),
    );
    expect(relMuseAfter.projects[workingDir]).toBeUndefined();
    expect(relMuseAfter.projects["/work/wt"]).toEqual({ decision: "trusted" });
  });

  test("known no-store agents return [] silently; unknown agents return a note without writing", async () => {
    const home = await makeTempDir("lane-trust-nostore-");
    const tracked = createTrackedLocalIo(home);

    for (const kind of ["gemini", "copilot", "opencode", "kiro-cli", "vibe", "pi", "omp"]) {
      const warnings = await preapprove(tracked.io, {
        kind,
        repo: "/repos/app",
        worktree: "/work/wt",
        workingDir: "/work/wt",
        env: tracked.env,
      });
      expect(warnings).toEqual([]);
    }
    expect(tracked.getPutCount()).toBe(0);

    for (const unknownKind of ["custom-cli", "", null]) {
      const notes = await preapprove(tracked.io, {
        kind: unknownKind,
        repo: "/repos/app",
        worktree: "/work/wt",
        workingDir: "/work/wt",
        env: tracked.env,
      });
      expect(notes.length).toBe(1);
    }
    expect(tracked.getPutCount()).toBe(0);
  });

  test("handles Windows backslash paths in TOML and JSON via fake Windows Io", async () => {
    const fake = createFakeWindowsIo();
    const env = { USERPROFILE: "C:\\Users\\dev" };

    expect(
      await preapprove(fake.io, {
        kind: "codex",
        repo: "C:\\repos\\app",
        worktree: "C:\\work\\feature",
        workingDir: "C:\\work\\feature",
        env,
      }),
    ).toEqual([]);

    const codexPath = "C:\\Users\\dev\\.codex\\config.toml";
    expect(fake.files.get(codexPath)).toBe(
      '[projects."C:\\\\repos\\\\app"]\ntrust_level = "trusted"\n',
    );

    fake.resetPuts();
    expect(
      await preapprove(fake.io, {
        kind: "codex",
        repo: "C:\\repos\\app",
        worktree: "C:\\work\\feature",
        workingDir: "C:\\work\\feature",
        env,
      }),
    ).toEqual([]);
    expect(fake.getPutCount()).toBe(0);

    const envDrive = { HOMEDRIVE: "C:", HOMEPATH: "\\Users\\dev" };
    const worktrees = ["C:\\work\\feature", "C:\\work\\feature-2"];
    expect(await Promise.all(worktrees.map((worktree, index) => preapprove(fake.io, {
      kind: "agy", repo: "C:\\repos\\app", worktree,
      workingDir: index === 0 ? worktree + "\\sub" : worktree, env: envDrive,
    })))).toEqual([[], []]);

    const agyPath = "C:\\Users\\dev\\.gemini\\antigravity-cli\\settings.json";
    expect(JSON.parse(fake.files.get(agyPath) ?? "{}").trustedWorkspaces.sort()).toEqual([
      "C:\\work\\feature",
      "C:\\work\\feature-2",
      "C:\\work\\feature\\sub",
    ]);

    await forgetTrust(fake.io, { worktree: "c:\\work\\feature", env: envDrive });
    expect(JSON.parse(fake.files.get(agyPath) ?? "{}").trustedWorkspaces).toEqual([
      "C:\\work\\feature-2",
    ]);
  });

  test("records both symlink and canonical repo paths and turns io.put failures into warnings", async () => {
    const home = await makeTempDir("lane-trust-canon-");
    const realRepo = join(home, "real-repo");
    const linkRepo = join(home, "link-repo");
    await mkdir(realRepo, { recursive: true });
    await symlink(realRepo, linkRepo);

    const tracked = createTrackedLocalIo(home);
    expect(
      await preapprove(tracked.io, {
        kind: "codex",
        repo: linkRepo,
        worktree: "/work/wt",
        workingDir: "/work/wt",
        env: tracked.env,
      }),
    ).toEqual([]);

    const codexText = await readFile(join(home, ".codex", "config.toml"), "utf8");
    expect(codexText).toContain(`[projects."${linkRepo}"]`);
    expect(codexText).toContain(`[projects."${realpathSync(realRepo)}"]`);

    const original = '{"projects":{}}\n';
    const storePath = join(home, ".claude.json");
    await writeFile(storePath, original);
    const failingIo = {
      ...tracked.io,
      async put(source, destination) {
        await tracked.io.put(source, destination);
        throw new Error("upload interrupted");
      },
    };
    const warnings = await preapprove(failingIo, {
      kind: "claude",
      repo: "/repos/new",
      worktree: "/work/wt",
      workingDir: "/work/wt",
      env: tracked.env,
    });
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("upload interrupted");
    expect(await readFile(storePath, "utf8")).toBe(original);
  });

  test("concurrent preapprove processes serialize so no worktree entry is lost", async () => {
    const trustUrl = new URL(
      "../plugins/pstack/skills/lane/scripts/lib/trust.mjs",
      import.meta.url,
    ).href;
    const contextUrl = new URL(
      "../plugins/pstack/skills/lane/scripts/lib/context.mjs",
      import.meta.url,
    ).href;
    const childCode = `
      import { defaultContext } from ${JSON.stringify(contextUrl)};
      import { preapprove } from ${JSON.stringify(trustUrl)};
      const [home, repo, wt] = process.argv.slice(1);
      const env = { HOME: home, PATH: process.env.PATH ?? "" };
      const ctx = defaultContext({ cwd: home, env, home });
      const warnings = await preapprove(ctx.local, { kind: "agy", repo, worktree: wt, workingDir: wt, env });
      if (warnings.length > 0) {
        console.error(JSON.stringify(warnings));
        process.exit(2);
      }
    `;

    for (let round = 0; round < 6; round++) {
      const home = await makeTempDir(`lane-trust-race-${round}-`);
      const repo = join(home, "repo");
      const worktrees = [0, 1, 2, 3].map((idx) => join(home, `wt${idx}`));
      await mkdir(repo, { recursive: true });
      for (const wt of worktrees) {
        await mkdir(wt, { recursive: true });
      }

      const runChild = (wt) =>
        new Promise((resolve, reject) => {
          const proc = spawn(
            process.execPath,
            ["--input-type=module", "-e", childCode, "--", home, repo, wt],
            { stdio: ["ignore", "pipe", "pipe"] },
          );
          let stderr = "";
          proc.stderr.on("data", (d) => (stderr += d.toString()));
          proc.on("error", reject);
          proc.on("close", (code) => resolve({ code, stderr }));
        });

      const results = await Promise.all(worktrees.map((wt) => runChild(wt)));
      for (const res of results) {
        expect(res.code).toBe(0);
      }

      const settingsPath = join(home, ".gemini", "antigravity-cli", "settings.json");
      const parsed = JSON.parse(await readFile(settingsPath, "utf8"));
      for (const wt of worktrees) {
        expect(parsed.trustedWorkspaces).toContain(wt);
      }
    }
  }, 20000);

  test("invalid UTF-8 skips approval and teardown without retrying or rewriting the store", async () => {
    const home = await makeTempDir();
    const tracked = createTrackedLocalIo(home);
    const files = [
      [join(home, ".codex"), "config.toml", "# caf", "\n"],
      [join(home, ".gemini", "antigravity-cli"), "settings.json",
        '{"trustedWorkspaces":["/work"],"label":"caf', '"}'],
    ];
    for (const [dir, file, start, end] of files) {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, file), Buffer.concat([Buffer.from(start), Buffer.from([0xe9]), Buffer.from(end)]));
    }
    const paths = files.map(([dir, file]) => join(dir, file));
    const original = await Promise.all(paths.map(file => readFile(file)));
    const options = { kind: "codex", repo: "/repo", worktree: "/work", env: tracked.env };
    const io = {
      ...tracked.io,
      async put(source, target) {
        if (tracked.getPutCount() > 1) throw new Error("repeated upload");
        await tracked.io.put(source, target);
      },
    };
    const warnings = await preapprove(io, options);
    await forgetTrust(io, options);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("invalid UTF-8");
    expect(tracked.getPutCount()).toBe(0);
    expect(await Promise.all(paths.map(file => readFile(file)))).toEqual(original);
    await writeFile(paths[0], "# genuine replacement character: \uFFFD\n");
    expect(await preapprove(io, options)).toEqual([]);
    expect(await readFile(paths[0], "utf8")).toContain("\uFFFD");
  });

  test.each(["broken shim", "cached node disappears"])("%s keeps trust edits staged", async (failure) => {
    const home = await makeTempDir();
    const tracked = createTrackedLocalIo(home);
    let nodeAvailable = failure === "cached node disappears";
    const io = {
      ...tracked.io,
      exec(argv, opts) {
        if (argv[0] === "node") {
          if (nodeAvailable) return tracked.io.exec([process.execPath, ...argv.slice(1)], opts);
          return Promise.resolve({ code: failure === "broken shim" ? 1 : 127, stdout: "", stderr: failure });
        }
        return tracked.io.exec(argv, opts);
      },
    };
    const opts = { kind: "claude", repo: "/first", env: tracked.env };
    if (nodeAvailable) {
      expect(await preapprove(io, opts)).toEqual([]);
      nodeAvailable = false;
      tracked.resetPuts();
    }
    const store = join(home, ".claude.json");
    expect(await preapprove(io, { ...opts, repo: "/second" })).toEqual([]);
    expect(tracked.getPutTargets()).not.toContain(store);
    expect(JSON.parse(await readFile(store, "utf8")).projects["/second"].hasTrustDialogAccepted).toBe(true);
  });

  test.each([
    ["ENOEXEC", "code"], ["EACCES", "code"],
    ["ENOEXEC", "message"], ["EACCES", "message"],
  ])("%s in the spawn error %s preserves invalid bytes and stages valid edits", async (code, field) => {
    const error = field === "code"
      ? Object.assign(new Error("failed to run node"), { code })
      : new LaneError("error", `failed to run "node": spawn ${code}`);
    const home = await makeTempDir();
    const tracked = createTrackedLocalIo(home);
    const io = {
      ...tracked.io,
      async exec(argv, opts) {
        if (argv[0] === "node") throw error;
        return tracked.io.exec(argv, opts);
      },
    };
    const opts = { kind: "codex", repo: "/repo", env: tracked.env };
    const dir = join(home, ".codex");
    const store = join(dir, "config.toml");
    await mkdir(dir);
    const original = Buffer.from("# caf\xe9\n", "latin1");
    await writeFile(store, original);
    const warnings = await preapprove(io, opts);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("invalid UTF-8");
    expect(await readFile(store)).toEqual(original);
    expect(tracked.getPutCount()).toBe(0);

    await writeFile(store, "# valid\n");
    expect(await preapprove(io, opts)).toEqual([]);
    expect(tracked.getPutCount()).toBe(1);
    expect(tracked.getPutTargets()).not.toContain(store);
    expect(await readFile(store, "utf8")).toContain('trust_level = "trusted"');
  });

  test("Windows publisher selects typed guard enums and plain PowerShell errors", async () => {
    const home = await makeTempDir();
    const { io, env } = createTrackedLocalIo(home);
    const captured = join(home, "powershell-args.json");
    const transport = {
      ...io,
      exec(argv, opts) {
        if (!argv[2].includes("createDecipheriv")) return io.exec(argv, opts);
        const capture = `
          Object.defineProperty(process, "platform", {value:"win32"});
          require("node:child_process").spawnSync = (cmd, args) => {
            require("node:fs").writeFileSync(${JSON.stringify(captured)}, JSON.stringify(args));
            return { status: 1, stderr: "access denied" };
          };
        `;
        return io.exec([argv[0], argv[1], capture + argv[2], ...argv.slice(3)], opts);
      },
    };
    const warnings = await preapprove(transport, { kind: "claude", repo: "/repo", env });
    expect(warnings[0]).toEndWith("access denied");
    const args = JSON.parse(await readFile(captured, "utf8"));
    expect(args[args.indexOf("-OutputFormat") + 1]).toBe("Text");
    const script = Buffer.from(args[args.indexOf("-EncodedCommand") + 1], "base64").toString("utf16le");
    expect(script.split("ConvertFrom-Json")[0]).toMatch(/^\s*\$ProgressPreference\s*=\s*'SilentlyContinue'\s*$/m);
    expect(script).toContain("[IO.FileMode]::CreateNew, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None");
  });

  test.skipIf(process.platform === "win32")("SIGHUP during rename leaves only the published store", async () => {
    const home = await makeTempDir();
    const modules = await makeTempDir();
    await writeFile(join(modules, "Hangup.pm"), `package Hangup;
      BEGIN { *CORE::GLOBAL::rename = sub { kill 'HUP', $$; CORE::rename($_[0], $_[1]) } }
      1;`);
    const { io, env } = createTrackedLocalIo(home, { PERL5LIB: modules, PERL5OPT: "-MHangup" });
    const warnings = await preapprove(io, { kind: "claude", repo: "/repo", env });
    expect(await readdir(home)).toEqual([".claude.json"]);
    expect(warnings).toEqual([]);
    expect(JSON.parse(await readFile(join(home, ".claude.json"), "utf8")).projects["/repo"])
      .toEqual({ hasTrustDialogAccepted: true });
  });

  test.each(["timeout", "signal", "exit 127"])("publisher %s preserves the error and runs only once", async (failure) => {
    const home = await makeTempDir();
    const { io, env } = createTrackedLocalIo(home);
    let attempts = 0;
    const message = "publication failed: " + failure;
    const transport = {
      ...io,
      async exec(argv, opts) {
        if (!argv[2].includes("createDecipheriv")) return io.exec(argv, opts);
        attempts++;
        const result = await io.exec(argv, opts);
        if (attempts > 1) return result;
        if (failure === "timeout") throw new LaneError("timeout", message);
        return { code: failure === "exit 127" ? 127 : 143, stdout: "", stderr: message };
      },
    };
    const warnings = await preapprove(transport, { kind: "claude", repo: "/repo", env });
    expect(warnings[0]).toEndWith(message);
    expect(attempts).toBe(1);
  });

  test("a command outage on an established store host leaves the live store untouched", async () => {
    const home = await makeTempDir("lane-trust-outage-");
    const tracked = createTrackedLocalIo(home);
    let online = true;
    const io = {
      ...tracked.io,
      exec: (argv, opts) => online
        ? tracked.io.exec(argv, opts)
        : Promise.resolve({ code: 1, stdout: "", stderr: "transport unavailable" }),
    };
    const options = { kind: "claude", repo: "/repo/first", env: tracked.env };
    expect(await preapprove(io, options)).toEqual([]);
    const storePath = join(home, ".claude.json");
    const original = await readFile(storePath, "utf8");
    tracked.resetPuts();
    online = false;
    expect(await preapprove(io, { ...options, repo: "/repo/second" })).toHaveLength(1);
    expect(tracked.getPutCount()).toBe(0);
    expect(await readFile(storePath, "utf8")).toBe(original);
  });

  test("disjoint remote stores accept concurrent writes and forget worktrees at the remote path", async () => {
    const controller = await makeTempDir("lane-trust-local-");
    const remote = await makeTempDir("lane-trust-remote-");
    const { io, env } = createTrackedLocalIo(controller);
    const options = { kind: "claude", repo: "/repo/old", worktree: "/work", workingDir: "/work", env };
    expect(await preapprove(io, options)).toEqual([]);
    const localFiles = await readdir(controller);
    const localStore = await readFile(join(controller, ".claude.json"), "utf8");
    const transport = disjointStoreIo(io, controller, remote);
    const storeDir = join(remote, ".gemini", "antigravity-cli");
    const remoteStore = join(storeDir, "settings.json");
    await mkdir(storeDir, { recursive: true });
    await writeFile(remoteStore, JSON.stringify({ trustedWorkspaces: [] }));
    let externalWrite = false;
    const concurrentIo = {
      ...transport,
      async put(source, destination) {
        await transport.put(source, destination);
        if (!externalWrite) {
          externalWrite = true;
          await writeFile(remoteStore, JSON.stringify({ trustedWorkspaces: ["/work/external"] }));
        }
      },
    };
    const trees = ["/work/one", "/work/two", "/work/three", "/work/four"];
    expect(await preapprove(concurrentIo, {
      ...options, kind: "agy", worktree: trees[0], workingDir: trees[0],
    })).toEqual([]);
    const updates = await Promise.all(trees.slice(1).map((worktree) => preapprove(transport, {
      ...options, kind: "agy", worktree, workingDir: worktree,
    })));
    expect(updates).toEqual([[], [], []]);
    const trusted = async () => JSON.parse(await readFile(remoteStore, "utf8")).trustedWorkspaces.sort();
    expect(await trusted()).toEqual([...trees, "/work/external"].sort());
    await forgetTrust(transport, { worktree: trees[0], env });
    expect(await trusted()).toEqual([...trees.slice(1), "/work/external"].sort());
    expect(await readdir(controller)).toEqual(localFiles);
    expect(await readFile(join(controller, ".claude.json"), "utf8")).toBe(localStore);
  });

  test("preapprove preserves the host's signal listeners throughout a store update", async () => {
    const home = await makeTempDir("lane-trust-signals-");
    const { io, env } = createTrackedLocalIo(home);
    const onInterrupt = () => {};
    process.once("SIGINT", onInterrupt);
    try {
      const listeners = () => ["SIGINT", "SIGTERM"].map((signal) => process.rawListeners(signal));
      const before = listeners();
      const observed = [];
      const warnings = await preapprove({
        ...io,
        async read(path) {
          observed.push(listeners());
          return io.read(path);
        },
      }, { kind: "claude", repo: home, worktree: home, workingDir: home, env });
      expect(warnings).toEqual([]);
      expect(observed).toEqual([before]);
      expect(listeners()).toEqual(before);
    } finally {
      process.removeListener("SIGINT", onInterrupt);
    }
  });

  test.skipIf(process.platform === "win32")("interrupting a busy remote writer leaves the store home clean", async () => {
    const controller = await makeTempDir("lane-trust-local-");
    const remote = await makeTempDir("lane-trust-remote-");
    const scratch = await makeTempDir("lane-trust-scratch-");
    const original = '{"projects":{}}\n';
    await writeFile(join(remote, ".claude.json"), original);
    const lib = new URL("../plugins/pstack/skills/lane/scripts/lib/", import.meta.url);
    const writerCode = `
      import { basename } from "node:path";
      import { defaultContext } from ${JSON.stringify(new URL("context.mjs", lib).href)};
      import { preapprove } from ${JSON.stringify(new URL("trust.mjs", lib).href)};
      const [controller, remote, scratch, pauseAtUpload] = process.argv.slice(1);
      const env = { HOME: controller, TMPDIR: scratch, PATH: process.env.PATH };
      const real = defaultContext({ cwd: controller, home: controller, env }).local;
      const transport = (${disjointStoreIo.toString()})(real, controller, remote);
      let stage;
      const io = {
        ...transport,
        async put(source, destination) {
          await transport.put(source, destination);
          stage = destination;
          if (pauseAtUpload) {
            process.send("uploaded");
            await new Promise(r => process.once("message", r));
          }
        },
        exec(argv, opts) {
          const pending = transport.exec(argv, opts);
          if (stage && argv.includes(stage)) process.send("commit submitted");
          return pending;
        },
      };
      const warnings = await preapprove(io, { kind: "claude", repo: "/repo/interrupted", env });
      if (warnings.length) console.error(warnings);
    `;
    const locker = spawn("perl", ["-e", `
      open(my $dir, "<", $ARGV[0]) or die $!;
      flock($dir, 2) or die $!;
      syswrite(STDOUT, "locked");
      sysread(STDIN, my $release, 1);
    `, remote], { stdio: ["pipe", "pipe", "inherit"] });
    const lockerClosed = once(locker, "close");
    try {
      await Promise.race([
        once(locker.stdout, "data"),
        lockerClosed.then(() => { throw new Error("could not lock store directory"); }),
      ]);
      for (const signal of ["SIGINT", "SIGKILL"]) {
        const pauseAtUpload = signal === "SIGKILL" ? "yes" : "";
        const writer = spawn(process.execPath, [
          "--input-type=module", "-e", writerCode, "--", controller, remote, scratch, pauseAtUpload,
        ], { detached: true, env: { ...process.env, TMPDIR: scratch }, stdio: ["ignore", "ignore", "inherit", "ipc"] });
        const closed = once(writer, "close");
        try {
          const [message] = await Promise.race([
            once(writer, "message"),
            closed.then(() => { throw new Error("writer exited before reaching the store"); }),
          ]);
          expect(message).toBe(pauseAtUpload ? "uploaded" : "commit submitted");
          if (signal === "SIGINT" && process.platform === "linux") {
            const inode = statSync(remote).ino;
            const deadline = Date.now() + 3000;
            const queued = async () => (await readFile("/proc/locks", "utf8")).split("\n")
              .some((line) => line.includes(" -> FLOCK ") && line.includes(`:${inode} 0 EOF`));
            while (!(await queued()) && Date.now() < deadline) await Bun.sleep(10);
            expect(await queued()).toBe(true);
          }
          if (pauseAtUpload) writer.kill(signal);
          else process.kill(-writer.pid, signal);
          await closed;
        } finally {
          if (writer.exitCode === null && writer.signalCode === null) {
            process.kill(-writer.pid, "SIGKILL");
            await closed;
          }
        }
        expect(await readdir(remote)).toEqual([".claude.json"]);
        expect(await readFile(join(remote, ".claude.json"), "utf8")).toBe(original);
      }
    } finally {
      locker.stdin.end();
      await lockerClosed;
    }
    const { io, env } = createTrackedLocalIo(controller, { TMPDIR: scratch });
    const started = Date.now();
    expect(await preapprove(disjointStoreIo(io, controller, remote), {
      kind: "claude", repo: "/repo/next", env,
    })).toEqual([]);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(JSON.parse(await readFile(join(remote, ".claude.json"), "utf8")).projects["/repo/next"])
      .toEqual({ hasTrustDialogAccepted: true });
  }, 20000);

  test("forgetTrust clears both stores despite abandoned legacy locks", async () => {
    const forgetHome = await makeTempDir("lane-trust-forget-dead-lock-");
    const wt = join(forgetHome, "wt-gone");
    await mkdir(wt, { recursive: true });
    const trackedForget = createTrackedLocalIo(forgetHome);
    for (const kind of ["muse", "agy"]) {
      expect(
        await preapprove(trackedForget.io, {
          kind,
          repo: wt,
          worktree: wt,
          workingDir: wt,
          env: trackedForget.env,
        }),
      ).toEqual([]);
    }
    const deadChild = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
    const deadPid = deadChild.pid ?? 999999;
    await new Promise((resolve) => deadChild.on("close", resolve));

    const deadLock = JSON.stringify({
      token: `${deadPid}-deadbeef`,
      pid: deadPid,
      at: Date.now() - 1000,
    });
    await writeFile(join(forgetHome, ".config", "muse", ".lane-trust.lock"), deadLock, "utf8");
    await writeFile(
      join(forgetHome, ".gemini", "antigravity-cli", ".lane-trust.lock"),
      deadLock,
      "utf8",
    );

    const tForget = Date.now();
    await forgetTrust(trackedForget.io, { worktree: wt, env: trackedForget.env });
    expect(Date.now() - tForget).toBeLessThan(3000);
    expect(
      Object.keys(
        JSON.parse(await readFile(join(forgetHome, ".config", "muse", "trust.json"), "utf8"))
          .projects,
      ),
    ).toEqual([]);
    expect(
      JSON.parse(
        await readFile(join(forgetHome, ".gemini", "antigravity-cli", "settings.json"), "utf8"),
      ).trustedWorkspaces,
    ).toEqual([]);
  }, 20000);

  test("concurrent writers keep every remote entry with a leftover lock and eviction file", async () => {
    const trustUrl = new URL(
      "../plugins/pstack/skills/lane/scripts/lib/trust.mjs",
      import.meta.url,
    ).href;
    const contextUrl = new URL(
      "../plugins/pstack/skills/lane/scripts/lib/context.mjs",
      import.meta.url,
    ).href;
    const writerCode = `
      import { basename } from "node:path";
      import { defaultContext } from ${JSON.stringify(contextUrl)};
      import { preapprove } from ${JSON.stringify(trustUrl)};
      const [home, remote, wt, startAtStr] = process.argv.slice(1);
      const env = { HOME: home, PATH: process.env.PATH ?? "" };
      const local = defaultContext({ cwd: wt, env, home }).local;
      const real = (${disjointStoreIo.toString()})(local, home, remote);
      const io = {
        ...real,
        async read(p) {
          const data = await real.read(p);
          await new Promise((r) => setTimeout(r, 30));
          return data;
        },
      };
      const startAt = Number(startAtStr);
      while (Date.now() < startAt) await new Promise((r) => setTimeout(r, 2));
      const warnings = await preapprove(io, { kind: "agy", repo: wt, worktree: wt, workingDir: wt, env });
      if (warnings.length > 0) {
        console.error(JSON.stringify(warnings));
        process.exit(2);
      }
    `;

    for (let round = 0; round < 5; round++) {
      const home = await makeTempDir(`lane-trust-stale-race-${round}-`);
      const remote = await makeTempDir("lane-trust-race-remote-");
      const agyDir = join(remote, ".gemini", "antigravity-cli");
      await mkdir(agyDir, { recursive: true });
      await writeFile(
        join(agyDir, ".lane-trust.lock"),
        JSON.stringify({ token: "stale-token", pid: process.pid, at: Date.now() - (round % 2) * 60000 }),
        "utf8",
      );
      await writeFile(
        join(agyDir, ".lane-trust.evict"),
        JSON.stringify({ token: "stale-eviction", pid: 1, at: Date.now() - 60000 }),
        "utf8",
      );
      const worktrees = [0, 1, 2, 3, 4, 5].map((idx) => join(home, `wt${idx}`));
      for (const wt of worktrees) {
        await mkdir(wt, { recursive: true });
      }
      const startAt = String(Date.now() + 200);
      const runChild = (wt) =>
        new Promise((resolve, reject) => {
          const proc = spawn(
            process.execPath,
            ["--input-type=module", "-e", writerCode, "--", home, remote, wt, startAt],
            { stdio: ["ignore", "pipe", "pipe"] },
          );
          let stderr = "";
          proc.stderr.on("data", (d) => (stderr += d.toString()));
          proc.on("error", reject);
          proc.on("close", (code) => resolve({ code, stderr }));
        });

      const results = await Promise.all(worktrees.map((wt) => runChild(wt)));
      for (const res of results) {
        expect(res.code, res.stderr).toBe(0);
      }
      const parsed = JSON.parse(await readFile(join(agyDir, "settings.json"), "utf8"));
      for (const wt of worktrees) {
        expect(parsed.trustedWorkspaces).toContain(wt);
      }
    }
  }, 20000);

  test("serializes concurrent preapprove calls even when PATH omits node", async () => {
    const trustUrl = new URL(
      "../plugins/pstack/skills/lane/scripts/lib/trust.mjs",
      import.meta.url,
    ).href;
    const contextUrl = new URL(
      "../plugins/pstack/skills/lane/scripts/lib/context.mjs",
      import.meta.url,
    ).href;
    const minimalPathChild = `
      import { defaultContext } from ${JSON.stringify(contextUrl)};
      import { preapprove } from ${JSON.stringify(trustUrl)};
      const [home, wt, startAtStr] = process.argv.slice(1);
      const env = { HOME: home, PATH: "/usr/bin:/bin" };
      const ctx = defaultContext({ cwd: wt, env, home });
      const startAt = Number(startAtStr);
      while (Date.now() < startAt) await new Promise((r) => setTimeout(r, 2));
      const warnings = await preapprove(ctx.local, { kind: "agy", repo: wt, worktree: wt, workingDir: wt, env });
      if (warnings.length > 0) {
        console.error(JSON.stringify(warnings));
        process.exit(2);
      }
    `;

    for (let round = 0; round < 4; round++) {
      const home = await makeTempDir(`lane-trust-minpath-${round}-`);
      const worktrees = [0, 1, 2, 3].map((idx) => join(home, `wt${idx}`));
      for (const wt of worktrees) {
        await mkdir(wt, { recursive: true });
      }
      const startAt = String(Date.now() + 200);
      const runChild = (wt) =>
        new Promise((resolve, reject) => {
          const proc = spawn(
            process.execPath,
            ["--input-type=module", "-e", minimalPathChild, "--", home, wt, startAt],
            { stdio: ["ignore", "pipe", "pipe"] },
          );
          let stderr = "";
          proc.stderr.on("data", (d) => (stderr += d.toString()));
          proc.on("error", reject);
          proc.on("close", (code) => resolve({ code, stderr }));
        });
      const results = await Promise.all(worktrees.map((wt) => runChild(wt)));
      for (const res of results) {
        expect(res.code).toBe(0);
      }
      const parsed = JSON.parse(
        await readFile(join(home, ".gemini", "antigravity-cli", "settings.json"), "utf8"),
      );
      for (const wt of worktrees) {
        expect(parsed.trustedWorkspaces).toContain(wt);
      }
    }
  });

  test("forgetTrust handles trailing slashes on POSIX and forward/backslash mismatches on Windows", async () => {
    const home = await makeTempDir("lane-trust-forget-norm-");
    const wt = join(home, "removed-wt");
    await mkdir(wt, { recursive: true });
    const tracked = createTrackedLocalIo(home);

    for (const kind of ["muse", "agy"]) {
      expect(
        await preapprove(tracked.io, {
          kind,
          repo: "/repos/app",
          worktree: wt,
          workingDir: wt,
          env: tracked.env,
        }),
      ).toEqual([]);
    }

    await forgetTrust(tracked.io, { worktree: `${wt}/`, env: tracked.env });

    const museAfter = JSON.parse(await readFile(join(home, ".config", "muse", "trust.json"), "utf8"));
    const agyAfter = JSON.parse(
      await readFile(join(home, ".gemini", "antigravity-cli", "settings.json"), "utf8"),
    );
    expect(Object.keys(museAfter.projects)).toEqual([]);
    expect(agyAfter.trustedWorkspaces).toEqual([]);

    const goneWt = join(home, "already-deleted-wt");
    for (const kind of ["muse", "agy"]) {
      expect(
        await preapprove(tracked.io, {
          kind,
          repo: "/repos/app",
          worktree: goneWt,
          workingDir: goneWt,
          env: tracked.env,
        }),
      ).toEqual([]);
    }
    await forgetTrust(tracked.io, { worktree: `${goneWt}/`, env: tracked.env });
    expect(
      Object.keys(JSON.parse(await readFile(join(home, ".config", "muse", "trust.json"), "utf8")).projects),
    ).toEqual([]);
    expect(
      JSON.parse(await readFile(join(home, ".gemini", "antigravity-cli", "settings.json"), "utf8"))
        .trustedWorkspaces,
    ).toEqual([]);

    const winHome = "C:\\Users\\dev";
    const winMusePath = "C:\\Users\\dev\\.config\\muse\\trust.json";
    const winAgyPath = "C:\\Users\\dev\\.gemini\\antigravity-cli\\settings.json";
    const fake = createFakeWindowsIo(
      new Map([
        [
          winMusePath,
          JSON.stringify(
            {
              schema_version: 1,
              projects: {
                "C:/Users/dev/wt/feat": { decision: "trusted" },
                "C:/Users/dev\\wt/feat/sub": { decision: "trusted" },
                "C:/Users/dev/wt/feat-2": { decision: "trusted" },
              },
            },
            null,
            2,
          ) + "\n",
        ],
        [
          winAgyPath,
          JSON.stringify(
            {
              trustedWorkspaces: [
                "C:/Users/dev/wt/feat",
                "C:/Users/dev\\wt/feat/sub",
                "C:/Users/dev/wt/feat-2",
              ],
            },
            null,
            2,
          ) + "\n",
        ],
      ]),
    );

    await forgetTrust(fake.io, {
      worktree: "C:\\Users\\dev\\wt\\feat",
      env: { USERPROFILE: winHome },
    });
    expect(Object.keys(JSON.parse(fake.files.get(winMusePath) ?? "{}").projects)).toEqual([
      "C:/Users/dev/wt/feat-2",
    ]);
    expect(JSON.parse(fake.files.get(winAgyPath) ?? "{}").trustedWorkspaces).toEqual([
      "C:/Users/dev/wt/feat-2",
    ]);

    const fakeMixedOnly = createFakeWindowsIo(
      new Map([
        [
          winMusePath,
          JSON.stringify(
            {
              schema_version: 1,
              projects: {
                "C:/Users/dev\\wt/mixed": { decision: "trusted" },
                "C:/Users/dev/wt/keep": { decision: "trusted" },
              },
            },
            null,
            2,
          ) + "\n",
        ],
        [
          winAgyPath,
          JSON.stringify(
            { trustedWorkspaces: ["C:/Users/dev\\wt/mixed", "C:/Users/dev/wt/keep"] },
            null,
            2,
          ) + "\n",
        ],
      ]),
    );
    await forgetTrust(fakeMixedOnly.io, {
      worktree: "C:\\Users\\dev\\wt\\mixed",
      env: { USERPROFILE: winHome },
    });
    expect(Object.keys(JSON.parse(fakeMixedOnly.files.get(winMusePath) ?? "{}").projects)).toEqual([
      "C:/Users/dev/wt/keep",
    ]);
    expect(JSON.parse(fakeMixedOnly.files.get(winAgyPath) ?? "{}").trustedWorkspaces).toEqual([
      "C:/Users/dev/wt/keep",
    ]);
  }, 20000);

  test("preapprove supports TOML 1.1, UTF-8 BOM, dotted inline keys, rejects invalid dates, and preserves file mode", async () => {
    const home = await makeTempDir("lane-trust-toml11-");
    const repo = "/repos/app";
    const tracked = createTrackedLocalIo(home);

    const codexDir = join(home, ".codex");
    const codexPath = join(codexDir, "config.toml");
    await mkdir(codexDir, { recursive: true });

    const validCases = [
      '\uFEFFmodel = "gpt-5"\n',
      'model = "gpt-5"\n\n[mcp_servers.docs]\nenv = {\n  API_KEY = "x",\n  REGION = "eu",\n}\n',
      '[shell_environment_policy]\nset = { PATH = "/usr/bin", }\n',
      "[schedule]\nat = 07:32\n",
      'prompt = "\\e[1m\\x41"\n',
      `projects = { "${repo}".other = 1 }\n`,
    ];

    for (const content of validCases) {
      await writeFile(codexPath, content, "utf8");
      chmodSync(codexPath, 0o644);
      const warnings = await preapprove(tracked.io, {
        kind: "codex",
        repo,
        worktree: "/work/wt",
        workingDir: "/work/wt",
        env: tracked.env,
      });
      expect(warnings).toEqual([]);
      expect(await readFile(codexPath, "utf8")).toContain('trust_level = "trusted"');
      expect(statSync(codexPath).mode & 0o777).toBe(0o644);
    }

    const badDate = "date = 2026-13-01\n";
    await writeFile(codexPath, badDate, "utf8");
    const dateWarnings = await preapprove(tracked.io, {
      kind: "codex",
      repo,
      worktree: "/work/wt",
      workingDir: "/work/wt",
      env: tracked.env,
    });
    expect(dateWarnings.length).toBe(1);
    expect(await readFile(codexPath, "utf8")).toBe(badDate);

    const agyDir = join(home, ".gemini", "antigravity-cli");
    const agyPath = join(agyDir, "settings.json");
    await mkdir(agyDir, { recursive: true });
    await writeFile(agyPath, '{"theme":"dark"}\n', "utf8");
    chmodSync(agyPath, 0o644);
    expect(
      await preapprove(tracked.io, {
        kind: "agy",
        repo,
        worktree: "/work/wt",
        workingDir: "/work/wt",
        env: tracked.env,
      }),
    ).toEqual([]);
    expect(statSync(agyPath).mode & 0o777).toBe(0o644);
  });

  test("preapprove remote probe readError preserves io.read host error message format", async () => {
    const home = await makeTempDir("lane-trust-remote-readerr-");
    const repo = join(home, "repo");
    await mkdir(repo, { recursive: true });
    // Create a directory at ~/.claude.json so fs.readFileSync fails with EISDIR in PREAPPROVE_PROBE_SCRIPT
    await mkdir(join(home, ".claude.json"), { recursive: true });
    const ctx = defaultContext({ cwd: home, env: { ...process.env, HOME: home } });
    /** @type {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io} */
    const remoteIo = {
      ...ctx.local,
      async read(hostPath) {
        throw new Error(`failed to read "${hostPath}" on "remote-box": EISDIR: illegal operation on a directory`);
      },
    };
    const warnings = await preapprove(remoteIo, {
      kind: "claude",
      repo,
      worktree: repo,
      workingDir: repo,
      env: {},
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`failed to read "${join(home, ".claude.json")}" on "remote-box":`);
  });
});
