import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { main } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import { sendToLane } from "../plugins/pstack/skills/lane/scripts/lib/commands/send.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { gitCommonDir, gitDir } from "../plugins/pstack/skills/lane/scripts/lib/git.mjs";
import {
  projectOf,
  readSent,
  writeLane,
  writePointer,
} from "../plugins/pstack/skills/lane/scripts/lib/lanes.mjs";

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
  const dir = await mkdtemp(join(tmpdir(), "lane-send-"));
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

/**
 * Create a test context + driver + repo + lane with an open agent session.
 */
async function setupLane(tmp, opts = {}) {
  const repoName = opts.repoName ?? "main-repo";
  const repo = await initRepo(join(tmp, repoName), opts.repoFiles ?? {});
  const handle = opts.handle ?? "alpha";
  const branch = opts.branch ?? `feat-${handle}`;
  const wt = await addWorktree(repo, join(tmp, `${repoName}__worktrees`, handle), branch);

  const configDir = join(tmp, ".xdg-config", "lane");
  const stateDir = join(tmp, ".xdg-state", "lane");
  await mkdir(configDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });

  let nowMs = opts.startMs ?? Date.parse("2026-06-01T12:00:10.000Z");
  const now = opts.now ?? (() => new Date(nowMs));
  const setNow = (ms) => {
    nowMs = ms;
  };
  const advanceNow = (deltaMs) => {
    nowMs += deltaMs;
  };

  let stdout = "";
  let stderr = "";
  const driver = createTestDriver({ now });

  let session = null;
  if (opts.headless !== true) {
    session = await driver.open(opts.host && opts.host !== "local" ? opts.host : null, {
      name: handle,
      cwd: wt,
      windows: [{ panes: [{ run: opts.agent ?? "claude", agent: true }] }],
      mode: "window",
      focus: false,
    });
    if (opts.initialStatus !== undefined) {
      driver.setStatus(session, opts.initialStatus);
    } else {
      driver.setStatus(session, {
        state: "done",
        changedAt: new Date(nowMs - 5_000).toISOString(),
        now: new Date(nowMs).toISOString(),
      });
    }
  }

  const ctx = defaultContext({
    cwd: opts.cwd ?? repo,
    dirs: { config: configDir, state: stateDir },
    now,
    driverFor: async () => driver,
    ioFor: opts.ioFor ?? (async () => ctx.local),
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
  if (opts.stdin !== undefined) {
    /** @type {any} */ (ctx).stdin = opts.stdin;
  }

  const project = opts.project ?? (await projectOf(ctx.local, repo));
  /** @type {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Lane} */
  const lane = {
    handle,
    project,
    host: opts.host ?? "local",
    mux: "rex",
    worktree: wt,
    branch,
    base: "main",
    agent: opts.agent === undefined ? "claude" : opts.agent,
    session,
    launch:
      opts.launch !== undefined
        ? opts.launch
        : { at: new Date(nowMs - 60_000).toISOString(), prompted: false },
    epoch: "test-epoch-1",
    extraWindows: [],
    mode: "window",
    target: null,
    parentSession: null,
    headless: opts.headless === true,
    homecoming: null,
    createdAt: new Date(nowMs - 60_000).toISOString(),
  };

  await writeLane(ctx.local, lane);
  await writePointer(ctx, lane);

  return {
    repo,
    wt,
    lane,
    session,
    driver,
    ctx,
    now,
    setNow,
    advanceNow,
    getStdout: () => stdout,
    getStderr: () => stderr,
    resetOutput: () => {
      stdout = "";
      stderr = "";
    },
  };
}

test("sends single-line inline text directly, writes sent.json, leaves lane.json untouched", async () => {
  await withTempDir(async (tmp) => {
    const env = await setupLane(tmp);
    const laneJsonPath = join(await gitDir(env.ctx.local, env.wt), "lane.json");
    const laneBefore = await readFile(laneJsonPath, "utf8");

    const code = await main(["send", "alpha", "fix the tests\n"], env.ctx);
    expect(code).toBe(0);
    expect(env.getStdout()).toBe("");
    expect(env.getStderr()).toBe("");

    expect(env.driver.calls.send).toHaveLength(1);
    expect(env.driver.calls.send[0]).toEqual({
      session: env.session,
      text: "fix the tests",
      opts: { submit: true, paste: false },
    });

    const sent = await readSent(env.ctx.local, env.wt);
    expect(sent).toEqual({
      at: env.now().toISOString(),
      state: "done",
      changedAt: new Date(env.now().getTime() - 5_000).toISOString(),
    });

    const laneAfter = await readFile(laneJsonPath, "utf8");
    expect(laneAfter).toBe(laneBefore);
  });
});

test("delivers single-line inline text with paste: true for codex and bangDelay split for claude", async () => {
  await withTempDir(async (tmp) => {
    const codexEnv = await setupLane(tmp, { repoName: "repo-codex", handle: "cx", agent: "codex" });
    const code1 = await main(["send", "cx", "hello codex"], codexEnv.ctx);
    expect(code1).toBe(0);
    expect(codexEnv.driver.calls.send).toEqual([
      {
        session: codexEnv.session,
        text: "hello codex",
        opts: { submit: true, paste: true },
      },
    ]);

    const claudeEnv = await setupLane(tmp, { repoName: "repo-claude", handle: "cl", agent: "claude" });
    const code2 = await main(["send", "cl", "!git status"], claudeEnv.ctx);
    expect(code2).toBe(0);
    expect(claudeEnv.driver.calls.send).toEqual([
      {
        session: claudeEnv.session,
        text: "!",
        opts: { submit: false, paste: false },
      },
      {
        session: claudeEnv.session,
        text: "git status",
        opts: { submit: true, paste: false },
      },
    ]);
  });
});

test("delivers --file, -f, stdin, and multiline inline text via .lane/brief-*.md and excludes .lane/", async () => {
  await withTempDir(async (tmp) => {
    const env = await setupLane(tmp);
    await writeRelFile(env.repo, "prompt.txt", "line one\nline two\n\n");

    const codeFile = await main(["send", "--file", "prompt.txt", "alpha"], env.ctx);
    expect(codeFile).toBe(0);
    expect(env.driver.calls.send).toHaveLength(1);
    const sentSentence1 = env.driver.calls.send[0].text;
    const match1 = /^Read and follow the instructions in (\.lane\/brief-[^.]+\.md)\.$/.exec(
      sentSentence1,
    );
    expect(match1).not.toBeNull();
    expect(await readFile(join(env.wt, match1[1]), "utf8")).toBe("line one\nline two");

    const commonDir = await gitCommonDir(env.ctx.local, env.wt);
    const excludeContent = await readFile(join(commonDir, "info/exclude"), "utf8");
    expect(excludeContent).toContain(".lane/");

    // Short flag -f
    await writeRelFile(env.repo, "short.txt", "short flag prompt\n");
    const codeShort = await main(["send", "-f", "short.txt", "alpha"], env.ctx);
    expect(codeShort).toBe(0);
    const matchShort = /^Read and follow the instructions in (\.lane\/brief-[^.]+\.md)\.$/.exec(
      env.driver.calls.send[1].text,
    );
    expect(matchShort).not.toBeNull();
    expect(await readFile(join(env.wt, matchShort[1]), "utf8")).toBe("short flag prompt");

    // Piped stdin
    /** @type {any} */ (env.ctx).stdin = Readable.from(["piped from stdin\n"]);
    const codeStdin = await main(["send", "alpha"], env.ctx);
    expect(codeStdin).toBe(0);
    const matchStdin = /^Read and follow the instructions in (\.lane\/brief-[^.]+\.md)\.$/.exec(
      env.driver.calls.send[2].text,
    );
    expect(matchStdin).not.toBeNull();
    expect(await readFile(join(env.wt, matchStdin[1]), "utf8")).toBe("piped from stdin");

    // Multiline inline text
    const codeMulti = await main(["send", "alpha", "first line\nsecond line"], env.ctx);
    expect(codeMulti).toBe(0);
    const matchMulti = /^Read and follow the instructions in (\.lane\/brief-[^.]+\.md)\.$/.exec(
      env.driver.calls.send[3].text,
    );
    expect(matchMulti).not.toBeNull();
    expect(await readFile(join(env.wt, matchMulti[1]), "utf8")).toBe("first line\nsecond line");
  });
});

test("exit 2 usage errors for invalid flag combinations and values", async () => {
  await withTempDir(async (tmp) => {
    const env = await setupLane(tmp);

    const cases = [
      ["send"],
      ["send", "--bogus", "alpha", "hi"],
      ["send", "--file", "a.txt", "alpha", "inline"],
      ["send", "--until", "done", "alpha", "hi"],
      ["send", "--timeout", "5", "alpha", "hi"],
      ["send", "--wait", "--until", "bogus", "alpha", "hi"],
      ["send", "--wait", "--until", "done,", "alpha", "hi"],
      ["send", "--wait", "--timeout", "abc", "alpha", "hi"],
      ["send", "--wait", "--timeout", "-5", "alpha", "hi"],
      ["send", "--wait", "--timeout", "1.5", "alpha", "hi"],
    ];

    for (const argv of cases) {
      env.resetOutput();
      const code = await main(argv, env.ctx);
      expect(code).toBe(2);
      expect(env.getStderr()).toContain("Error:");
    }
    expect(env.driver.calls.send).toHaveLength(0);
  });
});

test("exit 1 plain errors for empty input, TTY stdin, empty stdin, and unreadable --file", async () => {
  await withTempDir(async (tmp) => {
    const env = await setupLane(tmp);

    // Empty inline text (only newlines)
    env.resetOutput();
    expect(await main(["send", "alpha", "\n\r\n"], env.ctx)).toBe(1);
    expect(env.getStderr()).toContain("No content to send");

    // TTY stdin
    env.resetOutput();
    /** @type {any} */ (env.ctx).stdin = { isTTY: true };
    expect(await main(["send", "alpha"], env.ctx)).toBe(1);
    expect(env.getStderr()).toContain("No content to send");

    // Empty piped stdin
    env.resetOutput();
    /** @type {any} */ (env.ctx).stdin = Readable.from(["\n"]);
    expect(await main(["send", "alpha"], env.ctx)).toBe(1);
    expect(env.getStderr()).toContain("No content to send");

    // Unreadable --file
    env.resetOutput();
    expect(await main(["send", "--file", "does-not-exist.txt", "alpha"], env.ctx)).toBe(1);
    expect(env.getStderr()).toContain("Failed to read file");

    expect(env.driver.calls.send).toHaveLength(0);
  });
});

test("exit 5 agent_not_found for unknown lane, headless lane, closed session, and null status", async () => {
  await withTempDir(async (tmp) => {
    const env = await setupLane(tmp);

    // Unknown lane
    env.resetOutput();
    expect(await main(["send", "no-such-lane", "hi"], env.ctx)).toBe(5);
    expect(env.getStderr()).toContain("agent_not_found");

    // Headless lane (session: null)
    const headlessEnv = await setupLane(tmp, { repoName: "repo-hl", handle: "hl", headless: true });
    expect(await main(["send", "hl", "hi"], headlessEnv.ctx)).toBe(5);
    expect(headlessEnv.getStderr()).toContain("agent_not_found");

    // Agent at shell (status returns null)
    env.driver.setStatus(env.session, null);
    env.resetOutput();
    expect(await main(["send", "alpha", "hi"], env.ctx)).toBe(5);
    expect(env.getStderr()).toContain("agent_not_found");

    // Closed session
    await env.driver.close(env.session);
    env.resetOutput();
    expect(await main(["send", "alpha", "hi"], env.ctx)).toBe(5);
    expect(env.getStderr()).toContain("agent_not_found");

    expect(env.driver.calls.send).toHaveLength(0);
  });
});

test("exit 3 agent_waiting and exit 8 agent_status_unknown", async () => {
  await withTempDir(async (tmp) => {
    const env = await setupLane(tmp);

    // Waiting (blocked) -> exit 3
    env.driver.setStatus(env.session, { state: "blocked" });
    expect(await main(["send", "alpha", "hi"], env.ctx)).toBe(3);
    expect(env.getStderr()).toContain("agent_waiting");

    // Unknown status with --wait -> exit 8
    env.driver.setStatus(env.session, { state: "unknown", changedAt: null });
    env.resetOutput();
    expect(await main(["send", "--wait", "alpha", "hi"], env.ctx)).toBe(8);
    expect(env.getStderr()).toContain("agent_status_unknown");
    expect(env.driver.calls.send).toHaveLength(0);

    // Unknown status WITHOUT --wait -> allowed (exit 0) and null baseline in sent.json
    env.resetOutput();
    expect(await main(["send", "alpha", "hi"], env.ctx)).toBe(0);
    expect(env.driver.calls.send).toHaveLength(1);
    const sent = await readSent(env.ctx.local, env.wt);
    expect(sent).toEqual({
      at: env.now().toISOString(),
      state: null,
      changedAt: null,
    });
  });
});

test("exit 4 ambiguous_target when two lanes share a handle across projects", async () => {
  await withTempDir(async (tmp) => {
    const env1 = await setupLane(tmp, { repoName: "repo-one", handle: "dup", project: "org/one" });
    const repo2 = await initRepo(join(tmp, "repo-two"));
    const wt2 = await addWorktree(repo2, join(tmp, "repo-two__worktrees", "dup"), "feat-dup");
    /** @type {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Lane} */
    const lane2 = {
      ...env1.lane,
      project: "org/two",
      worktree: wt2,
    };
    await writeLane(env1.ctx.local, lane2);
    await writePointer(env1.ctx, lane2);

    // Run outside both repos so neither is preferred as current repo
    const outsideDir = join(tmp, "outside");
    await mkdir(outsideDir, { recursive: true });
    const ctxOutside = defaultContext({
      cwd: outsideDir,
      dirs: env1.ctx.dirs,
      driverFor: async () => env1.driver,
      stdout: env1.ctx.stdout,
      stderr: env1.ctx.stderr,
    });

    env1.resetOutput();
    const code = await main(["send", "dup", "hi"], ctxOutside);
    expect(code).toBe(4);
    expect(env1.getStderr()).toContain("ambiguous_target");
    expect(env1.driver.calls.send).toHaveLength(0);
  });
});

test("pre-input check fails before reading stdin; post-input check catches state change during stdin read", async () => {
  await withTempDir(async (tmp) => {
    // 1. Pre-input check: agent already waiting -> fails without reading stdin
    const envPre = await setupLane(tmp, { repoName: "repo-pre", handle: "pre" });
    envPre.driver.setStatus(envPre.session, { state: "blocked" });
    let stdinTouched = false;
    /** @type {any} */ (envPre.ctx).stdin = {
      isTTY: false,
      async *[Symbol.asyncIterator]() {
        stdinTouched = true;
        yield "never read";
      },
    };
    expect(await main(["send", "pre"], envPre.ctx)).toBe(3);
    expect(stdinTouched).toBe(false);
    expect(envPre.driver.calls.send).toHaveLength(0);

    // 2. Post-input check: agent becomes waiting while stdin is streaming
    const envPost = await setupLane(tmp, { repoName: "repo-post", handle: "post" });
    const stream = new PassThrough();
    /** @type {any} */ (envPost.ctx).stdin = stream;

    const pending = main(["send", "post"], envPost.ctx);
    await new Promise((r) => setTimeout(r, 10));
    envPost.driver.setStatus(envPost.session, { state: "blocked" });
    stream.end("prompt arriving late\n");

    expect(await pending).toBe(3);
    expect(envPost.getStderr()).toContain("agent_waiting");
    expect(envPost.driver.calls.send).toHaveLength(0);

    // 3. Post-input check: agent exits while stdin is streaming
    const envExit = await setupLane(tmp, { repoName: "repo-exit", handle: "ex" });
    const stream2 = new PassThrough();
    /** @type {any} */ (envExit.ctx).stdin = stream2;

    const pending2 = main(["send", "ex"], envExit.ctx);
    await new Promise((r) => setTimeout(r, 10));
    envExit.driver.exitProgram(envExit.session);
    stream2.end("prompt after exit\n");

    expect(await pending2).toBe(5);
    expect(envExit.getStderr()).toContain("agent_not_found");
    expect(envExit.driver.calls.send).toHaveLength(0);
  });
});

test("same-second rule sleeps to next second, and falls back to null baseline after 3 retries", async () => {
  await withTempDir(async (tmp) => {
    // Case A: clears on first retry when clock advances
    const env1 = await setupLane(tmp, { repoName: "repo-ss1", handle: "ss1" });
    const t0 = env1.now().toISOString();
    env1.driver.setStatus(env1.session, { state: "done", changedAt: t0, now: t0 });

    let sleepCalls = 0;
    const code1 = await sendToLane(
      env1.ctx,
      { name: "ss1", text: "go", wait: false, until: ["done", "waiting"], timeoutSecs: null },
      {
        sleepToNextSecond: async () => {
          sleepCalls++;
          env1.advanceNow(1000);
        },
      },
    );
    expect(code1).toBe(0);
    expect(sleepCalls).toBe(1);
    const sent1 = await readSent(env1.ctx.local, env1.wt);
    expect(sent1).toEqual({
      at: env1.now().toISOString(),
      state: "done",
      changedAt: t0,
    });

    // Case B: still same-second after 3 retries -> null baseline in sent.json
    const env2 = await setupLane(tmp, { repoName: "repo-ss2", handle: "ss2" });
    const t2 = env2.now().toISOString();
    env2.driver.setStatus(env2.session, { state: "done", changedAt: t2, now: t2 });

    let sleepCalls2 = 0;
    const code2 = await sendToLane(
      env2.ctx,
      { name: "ss2", text: "go", wait: false, until: ["done", "waiting"], timeoutSecs: null },
      {
        sleepToNextSecond: async () => {
          sleepCalls2++;
          // Clock does not advance -> still same second
        },
      },
    );
    expect(code2).toBe(0);
    expect(sleepCalls2).toBe(3);
    const sent2 = await readSent(env2.ctx.local, env2.wt);
    expect(sent2).toEqual({
      at: env2.now().toISOString(),
      state: null,
      changedAt: null,
    });
  });
});

test("remote startup wait sleeps remaining ms up to 5s for remote lane without state; local lane does not wait", async () => {
  await withTempDir(async (tmp) => {
    const startMs = Date.parse("2026-06-01T12:00:10.000Z");

    // Remote lane launched 2s ago with unknown state -> sleeps 3000ms
    const remoteEnv = await setupLane(tmp, {
      repoName: "repo-remote",
      handle: "rem",
      host: "box",
      startMs,
      launch: { at: new Date(startMs - 2_000).toISOString(), prompted: false },
      initialStatus: { state: "unknown", changedAt: null, now: new Date(startMs).toISOString() },
    });

    /** @type {number[]} */
    const sleptRemote = [];
    const codeRemote = await sendToLane(
      remoteEnv.ctx,
      { name: "rem", text: "hello remote", wait: false, until: ["done", "waiting"], timeoutSecs: null },
      {
        sleep: async (ms) => {
          sleptRemote.push(ms);
          remoteEnv.advanceNow(ms);
        },
      },
    );
    expect(codeRemote).toBe(0);
    expect(sleptRemote).toEqual([3000]);
    expect(remoteEnv.driver.calls.send).toHaveLength(1);

    // Local lane launched 2s ago with unknown state -> does NOT sleep
    const localEnv = await setupLane(tmp, {
      repoName: "repo-local",
      handle: "loc",
      host: "local",
      startMs,
      launch: { at: new Date(startMs - 2_000).toISOString(), prompted: false },
      initialStatus: { state: "unknown", changedAt: null, now: new Date(startMs).toISOString() },
    });

    /** @type {number[]} */
    const sleptLocal = [];
    const codeLocal = await sendToLane(
      localEnv.ctx,
      { name: "loc", text: "hello local", wait: false, until: ["done", "waiting"], timeoutSecs: null },
      {
        sleep: async (ms) => {
          sleptLocal.push(ms);
        },
      },
    );
    expect(codeLocal).toBe(0);
    expect(sleptLocal).toEqual([]);
  });
});

test("--wait prints '<name>: <status> (<elapsed>)' to stderr on reaching --until (default, single, comma, repeated)", async () => {
  await withTempDir(async (tmp) => {
    const startMs = Date.parse("2026-06-01T12:00:10.000Z");
    const env = await setupLane(tmp, { startMs });

    // Default --until (done,waiting): transitions working -> done after 65s
    const origSend = env.driver.send.bind(env.driver);
    env.driver.send = async (session, text, opts) => {
      await origSend(session, text, opts);
      setTimeout(() => {
        env.advanceNow(65_000);
        const nowIso = env.now().toISOString();
        env.driver.setStatus(session, { state: "done", changedAt: nowIso, now: nowIso });
      }, 15);
    };

    const code = await main(["send", "--wait", "alpha", "do work"], env.ctx);
    expect(code).toBe(0);
    expect(env.getStdout()).toBe("");
    expect(env.getStderr()).toBe("alpha: done (1m 05s)\n");

    // Repeated & comma-separated --until: reaches waiting (blocked)
    env.resetOutput();
    const tBase = env.now().getTime();
    env.driver.setStatus(env.session, {
      state: "done",
      changedAt: new Date(tBase - 5_000).toISOString(),
      now: new Date(tBase).toISOString(),
    });
    env.driver.send = async (session, text, opts) => {
      await origSend(session, text, opts);
      setTimeout(() => {
        env.advanceNow(3_000);
        const nowIso = env.now().toISOString();
        env.driver.setStatus(session, { state: "blocked", changedAt: nowIso, now: nowIso });
      }, 15);
    };

    const code2 = await main(
      ["send", "--wait", "--until", "done,working", "--until", "waiting", "alpha", "ask"],
      env.ctx,
    );
    expect(code2).toBe(0);
    expect(env.getStderr()).toBe("alpha: waiting (3s)\n");
  });
});

test("--wait exit 6 send_stalled, exit 7 agent_gone, and exit 124 timeout", async () => {
  await withTempDir(async (tmp) => {
    // Exit 6: send_stalled (baseline done, clock advances >= 5s with no new state)
    const stallEnv = await setupLane(tmp, { repoName: "repo-stall", handle: "st" });
    let pollCount = 0;
    const origStatus = stallEnv.driver.status.bind(stallEnv.driver);
    stallEnv.driver.status = async (session) => {
      pollCount++;
      // Calls 1 & 2 are pre/post-input checks; call 3 is first waitFor observation; call 4 advances 5s
      if (pollCount >= 4) {
        stallEnv.advanceNow(5_500);
      }
      return origStatus(session);
    };
    let stallErr = null;
    try {
      await sendToLane(
        stallEnv.ctx,
        { name: "st", text: "wake up", wait: true, until: ["done", "waiting"], timeoutSecs: null },
        { pollIntervalMs: 10 },
      );
    } catch (err) {
      stallErr = err;
    }
    expect(stallErr).not.toBeNull();
    expect(stallErr.kind).toBe("stalled");
    expect(stallErr.message).toContain("showed no activity within 5s");

    // Exit 6 through CLI main() (real 250ms send poll interval, clock jumps 5.5s on second waitFor poll)
    let stallCliPolls = 0;
    const origStatusCli = stallEnv.driver.status.bind(stallEnv.driver);
    stallEnv.driver.status = async (session) => {
      stallCliPolls++;
      if (stallCliPolls >= 4) {
        stallEnv.advanceNow(5_500);
      }
      return origStatusCli(session);
    };
    stallEnv.resetOutput();
    const stallCode = await main(["send", "--wait", "st", "wake up again"], stallEnv.ctx);
    expect(stallCode).toBe(6);
    expect(stallEnv.getStderr()).toContain("send_stalled");

    // Exit 7: agent_gone (agent exits while waiting)
    const goneEnv = await setupLane(tmp, { repoName: "repo-gone", handle: "gn" });
    const origSendGone = goneEnv.driver.send.bind(goneEnv.driver);
    goneEnv.driver.send = async (session, text, opts) => {
      await origSendGone(session, text, opts);
      setTimeout(() => {
        goneEnv.driver.exitProgram(session);
      }, 15);
    };
    const goneCode = await main(["send", "--wait", "gn", "crash"], goneEnv.ctx);
    expect(goneCode).toBe(7);
    expect(goneEnv.getStderr()).toContain("agent_gone");

    // Exit 124: timeout (baseline working so it does not stall, --timeout 0 expires immediately)
    const toEnv = await setupLane(tmp, { repoName: "repo-to", handle: "to" });
    const nowIso = toEnv.now().toISOString();
    toEnv.driver.setStatus(toEnv.session, {
      state: "working",
      changedAt: new Date(toEnv.now().getTime() - 5_000).toISOString(),
      now: nowIso,
    });
    const toCode = await main(
      ["send", "--wait", "--until", "done", "--timeout", "0", "to", "slow task"],
      toEnv.ctx,
    );
    expect(toCode).toBe(124);
    expect(toEnv.getStderr()).toContain("timeout");
  });
});
