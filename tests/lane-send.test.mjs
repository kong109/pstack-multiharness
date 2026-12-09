import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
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
import { fenceAdmits } from "../plugins/pstack/skills/lane/scripts/lib/status.mjs";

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

    await writeRelFile(env.repo, "short.txt", "short flag prompt\n");
    const codeShort = await main(["send", "-f", "short.txt", "alpha"], env.ctx);
    expect(codeShort).toBe(0);
    const matchShort = /^Read and follow the instructions in (\.lane\/brief-[^.]+\.md)\.$/.exec(
      env.driver.calls.send[1].text,
    );
    expect(matchShort).not.toBeNull();
    expect(await readFile(join(env.wt, matchShort[1]), "utf8")).toBe("short flag prompt");

    /** @type {any} */ (env.ctx).stdin = Readable.from(["piped from stdin\n"]);
    const codeStdin = await main(["send", "alpha"], env.ctx);
    expect(codeStdin).toBe(0);
    const matchStdin = /^Read and follow the instructions in (\.lane\/brief-[^.]+\.md)\.$/.exec(
      env.driver.calls.send[2].text,
    );
    expect(matchStdin).not.toBeNull();
    expect(await readFile(join(env.wt, matchStdin[1]), "utf8")).toBe("piped from stdin");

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

    env.resetOutput();
    expect(await main(["send", "alpha", "\n\r\n"], env.ctx)).toBe(1);
    expect(env.getStderr()).toContain("No content to send");

    env.resetOutput();
    /** @type {any} */ (env.ctx).stdin = { isTTY: true };
    expect(await main(["send", "alpha"], env.ctx)).toBe(1);
    expect(env.getStderr()).toContain("No content to send");

    env.resetOutput();
    /** @type {any} */ (env.ctx).stdin = Readable.from(["\n"]);
    expect(await main(["send", "alpha"], env.ctx)).toBe(1);
    expect(env.getStderr()).toContain("No content to send");

    env.resetOutput();
    expect(await main(["send", "--file", "does-not-exist.txt", "alpha"], env.ctx)).toBe(1);
    expect(env.getStderr()).toContain("Failed to read file");

    expect(env.driver.calls.send).toHaveLength(0);
  });
});

test("exit 5 agent_not_found for unknown lane, headless lane, closed session, and null status", async () => {
  await withTempDir(async (tmp) => {
    const env = await setupLane(tmp);

    env.resetOutput();
    expect(await main(["send", "no-such-lane", "hi"], env.ctx)).toBe(5);
    expect(env.getStderr()).toContain("agent_not_found");

    const headlessEnv = await setupLane(tmp, { repoName: "repo-hl", handle: "hl", headless: true });
    expect(await main(["send", "hl", "hi"], headlessEnv.ctx)).toBe(5);
    expect(headlessEnv.getStderr()).toContain("agent_not_found");

    env.driver.setStatus(env.session, null);
    env.resetOutput();
    expect(await main(["send", "alpha", "hi"], env.ctx)).toBe(5);
    expect(env.getStderr()).toContain("agent_not_found");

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

    env.driver.setStatus(env.session, { state: "blocked" });
    expect(await main(["send", "alpha", "hi"], env.ctx)).toBe(3);
    expect(env.getStderr()).toContain("agent_waiting");

    env.driver.setStatus(env.session, { state: "unknown", changedAt: null });
    env.resetOutput();
    expect(await main(["send", "--wait", "alpha", "hi"], env.ctx)).toBe(8);
    expect(env.getStderr()).toContain("agent_status_unknown");
    expect(env.driver.calls.send).toHaveLength(0);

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
    const stallEnv = await setupLane(tmp, { repoName: "repo-stall", handle: "st" });
    let pollCount = 0;
    const origStatus = stallEnv.driver.status.bind(stallEnv.driver);
    stallEnv.driver.status = async (session) => {
      pollCount++;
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

test("preserves timestamped idle baseline in sent.json so older done is not admitted", async () => {
  await withTempDir(async (tmp) => {
    const env = await setupLane(tmp, { repoName: "repo-idle-ts", handle: "id" });
    const changedAt = new Date(env.now().getTime() - 10_000).toISOString();
    env.driver.setStatus(env.session, {
      state: "idle",
      changedAt,
      now: env.now().toISOString(),
    });

    const code = await main(["send", "id", "next turn"], env.ctx);
    expect(code).toBe(0);
    const sent = await readSent(env.ctx.local, env.wt);
    expect(sent).not.toBeNull();
    expect(sent.state).toBe("idle");
    expect(sent.changedAt).toBe(changedAt);
    expect(
      fenceAdmits(sent, {
        state: "done",
        changedAt: new Date(env.now().getTime() - 20_000).toISOString(),
        activeAt: env.now().toISOString(),
        now: env.now().toISOString(),
      }),
    ).toBe(false);
  });
});

test("re-checks status after placeBrief so a transition to blocked aborts delivery", async () => {
  await withTempDir(async (tmp) => {
    const env = await setupLane(tmp, { repoName: "repo-recheck", handle: "rc" });
    const origIoFor = env.ctx.ioFor.bind(env.ctx);
    env.ctx.ioFor = async (host, mux) => {
      const io = await origIoFor(host, mux);
      const origPut = io.put.bind(io);
      return {
        ...io,
        async put(localPath, hostPath) {
          await origPut(localPath, hostPath);
          if (hostPath.replace(/\\/g, "/").includes(".lane/brief-")) {
            env.driver.setStatus(env.session, {
              state: "blocked",
              changedAt: env.now().toISOString(),
              now: env.now().toISOString(),
            });
          }
        },
      };
    };

    const code = await main(["send", "rc", "line one\nline two"], env.ctx);
    expect(code).toBe(3);
    expect(env.getStderr()).toContain("agent_waiting");
    expect(env.driver.calls.send.length).toBe(0);
  });
});

test("places brief under project config subdirectory when cfg.location.relDir is set", async () => {
  await withTempDir(async (tmp) => {
    const env = await setupLane(tmp, { repoName: "repo-subdir", handle: "sub" });
    const appDir = join(env.wt, "app");
    await mkdir(appDir, { recursive: true });
    const origConfig = env.ctx.config.bind(env.ctx);
    env.ctx.config = async (opts) => {
      const cfg = await origConfig(opts);
      return {
        ...cfg,
        location: { file: join(appDir, ".lane.yaml"), dir: appDir, relDir: "app" },
      };
    };
    const promptPath = join(tmp, "subdir-prompt.txt");
    await writeFile(promptPath, "subdir brief body\n", "utf8");

    const code = await main(["send", "--file", promptPath, "sub"], env.ctx);
    expect(code).toBe(0);
    expect(env.driver.calls.send.length).toBe(1);
    const sentText = env.driver.calls.send[0].text;
    const match = sentText.match(/(\.lane\/brief-[^.\s]+\.md)/);
    expect(match).not.toBeNull();
    const placed = await readFile(join(appDir, match[1]), "utf8");
    expect(placed).toBe("subdir brief body");
  });
});

test("warns and still succeeds when writeSent fails after delivery", async () => {
  await withTempDir(async (tmp) => {
    const env = await setupLane(tmp, { repoName: "repo-sent-err", handle: "se" });
    const origIoFor = env.ctx.ioFor.bind(env.ctx);
    env.ctx.ioFor = async (host, mux) => {
      const io = await origIoFor(host, mux);
      const origPut = io.put.bind(io);
      return {
        ...io,
        async put(localPath, hostPath) {
          if (hostPath.endsWith("sent.json")) {
            throw new Error("EACCES: read-only git dir");
          }
          return origPut(localPath, hostPath);
        },
      };
    };

    const code = await main(["send", "se", "do not double send"], env.ctx);
    expect(code).toBe(0);
    expect(env.driver.calls.send.length).toBe(1);
    expect(env.getStderr()).toContain("Warning: failed to record the sent turn:");
  });
});

test("rejects invalid UTF-8 bytes from --file and stdin with exit 1", async () => {
  await withTempDir(async (tmp) => {
    const env = await setupLane(tmp, { repoName: "repo-bad-utf8", handle: "bu" });
    const badFile = join(tmp, "bad.bin");
    await writeFile(badFile, Buffer.from([0x68, 0x69, 0xff, 0x0a]));

    const fileCode = await main(["send", "--file", badFile, "bu"], env.ctx);
    expect(fileCode).toBe(1);
    expect(env.getStderr()).toContain("UTF-8");
    expect(env.driver.calls.send.length).toBe(0);

    env.resetOutput();
    env.ctx.stdin = Readable.from([Buffer.from([0x68, 0x69, 0xff])]);
    const stdinCode = await main(["send", "bu"], env.ctx);
    expect(stdinCode).toBe(1);
    expect(env.getStderr()).toContain("UTF-8");
    expect(env.driver.calls.send.length).toBe(0);
  });
});

test("rejects whitespace-padded --until values with exit 2 before lane lookup", async () => {
  await withTempDir(async (tmp) => {
    const env = await setupLane(tmp, { repoName: "repo-until-ws", handle: "uw" });
    const code = await main(
      ["send", "--wait", "--until", " done ", "nonexistent-lane", "hi"],
      env.ctx,
    );
    expect(code).toBe(2);
    expect(env.getStderr()).toContain("invalid --until status");
  });
});

test("same-second timestamped idle retries and omits baseline after 3 retries", async () => {
  await withTempDir(async (tmp) => {
    const env = await setupLane(tmp, { repoName: "repo-idle-ss", handle: "iss" });
    const sameSecIso = env.now().toISOString();
    env.driver.setStatus(env.session, {
      state: "idle",
      changedAt: sameSecIso,
      now: sameSecIso,
    });

    let sleeps = 0;
    const code = await sendToLane(
      env.ctx,
      { name: "iss", text: "go", wait: false, until: ["done", "waiting"], timeoutSecs: null },
      {
        sleepToNextSecond: async () => {
          sleeps++;
          env.advanceNow(1_000);
          env.driver.setStatus(env.session, {
            state: "idle",
            changedAt: sameSecIso,
            now: env.now().toISOString(),
          });
        },
      },
    );
    expect(code).toBe(0);
    expect(sleeps).toBe(1);
    const sent = await readSent(env.ctx.local, env.wt);
    expect(sent.state).toBe("idle");
    expect(sent.changedAt).toBe(sameSecIso);

    const envRetry = await setupLane(tmp, { repoName: "repo-idle-ss-max", handle: "ism" });
    const stuckIso = envRetry.now().toISOString();
    envRetry.driver.setStatus(envRetry.session, {
      state: "idle",
      changedAt: stuckIso,
      now: stuckIso,
    });
    let maxSleeps = 0;
    const codeMax = await sendToLane(
      envRetry.ctx,
      { name: "ism", text: "go", wait: false, until: ["done", "waiting"], timeoutSecs: null },
      {
        sleepToNextSecond: async () => {
          maxSleeps++;
        },
      },
    );
    expect(codeMax).toBe(0);
    expect(maxSleeps).toBe(3);
    const sentNull = await readSent(envRetry.ctx.local, envRetry.wt);
    expect(sentNull.state).toBeNull();
    expect(sentNull.changedAt).toBeNull();
  });
});

test("resolveWorkingDir falls back on missing subdir, ignores cross-project relDir, and keeps POSIX backslash", async () => {
  await withTempDir(async (tmp) => {
    const envMissing = await setupLane(tmp, { repoName: "repo-miss-sub", handle: "ms" });
    const origCfgMiss = envMissing.ctx.config.bind(envMissing.ctx);
    envMissing.ctx.config = async (opts) => {
      const cfg = await origCfgMiss(opts);
      return {
        ...cfg,
        location: { file: join(envMissing.repo, "missing-app/.lane.yaml"), dir: envMissing.repo, relDir: "missing-app" },
      };
    };
    const missCode = await main(["send", "ms", "line1\nline2"], envMissing.ctx);
    expect(missCode).toBe(0);
    expect(existsSync(join(envMissing.wt, "missing-app"))).toBe(false);
    const missMatch = envMissing.driver.calls.send[0].text.match(/(\.lane\/brief-[^.\s]+\.md)/);
    expect(missMatch).not.toBeNull();
    expect(await readFile(join(envMissing.wt, missMatch[1]), "utf8")).toBe("line1\nline2");

    const envOther = await setupLane(tmp, { repoName: "repo-other", handle: "ot" });
    const otherApp = join(envOther.wt, "app");
    await mkdir(otherApp, { recursive: true });
    const callerRepo = join(tmp, "repo-caller");
    await mkdir(join(callerRepo, "app"), { recursive: true });
    git(callerRepo, ["init", "-b", "main"]);
    await writeFile(join(callerRepo, "README.md"), "caller\n", "utf8");
    git(callerRepo, ["add", "."]);
    git(callerRepo, ["commit", "-m", "init"]);

    const origCfgOther = envOther.ctx.config.bind(envOther.ctx);
    envOther.ctx.config = async (opts) => {
      const cfg = await origCfgOther(opts);
      return {
        ...cfg,
        location: { file: join(callerRepo, "app/.lane.yaml"), dir: join(callerRepo, "app"), relDir: "app" },
      };
    };
    const crossCode = await main(["send", "ot", "cross1\ncross2"], envOther.ctx);
    expect(crossCode).toBe(0);
    const crossMatch = envOther.driver.calls.send[0].text.match(/(\.lane\/brief-[^.\s]+\.md)/);
    expect(crossMatch).not.toBeNull();
    expect(existsSync(join(otherApp, crossMatch[1]))).toBe(false);
    expect(await readFile(join(envOther.wt, crossMatch[1]), "utf8")).toBe("cross1\ncross2");

    if (process.platform !== "win32") {
      const envBs = await setupLane(tmp, { repoName: "repo-bs", handle: "bs" });
      const bsDir = join(envBs.wt, "pkg\\api");
      await mkdir(bsDir, { recursive: true });
      const origCfgBs = envBs.ctx.config.bind(envBs.ctx);
      envBs.ctx.config = async (opts) => {
        const cfg = await origCfgBs(opts);
        return {
          ...cfg,
          location: { file: join(bsDir, ".lane.yaml"), dir: bsDir, relDir: "pkg\\api" },
        };
      };
      const bsCode = await main(["send", "bs", "bs1\nbs2"], envBs.ctx);
      expect(bsCode).toBe(0);
      const bsMatch = envBs.driver.calls.send[0].text.match(/(\.lane\/brief-[^.\s]+\.md)/);
      expect(bsMatch).not.toBeNull();
      expect(await readFile(join(bsDir, bsMatch[1]), "utf8")).toBe("bs1\nbs2");
    }
  });
});

test("warns and succeeds when context.ioFor fails after inline delivery", async () => {
  await withTempDir(async (tmp) => {
    const env = await setupLane(tmp, { repoName: "repo-iofor-err", handle: "ioe" });
    env.ctx.ioFor = async () => {
      throw new Error("ioFor unavailable");
    };
    const code = await main(["send", "ioe", "inline message"], env.ctx);
    expect(code).toBe(0);
    expect(env.driver.calls.send.length).toBe(1);
    expect(env.getStderr()).toContain("Warning: failed to record the sent turn: ioFor unavailable");
  });
});

test("preserves leading UTF-8 BOM from --file and stdin including BOM-only input", async () => {
  await withTempDir(async (tmp) => {
    const env = await setupLane(tmp, { repoName: "repo-bom", handle: "bm" });
    const bomFile = join(tmp, "bom.txt");
    await writeFile(bomFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("hello\n")]));

    const fileCode = await main(["send", "--file", bomFile, "bm"], env.ctx);
    expect(fileCode).toBe(0);
    const fileMatch = env.driver.calls.send[0].text.match(/(\.lane\/brief-[^.\s]+\.md)/);
    expect(fileMatch).not.toBeNull();
    expect(await readFile(join(env.wt, fileMatch[1]), "utf8")).toBe("\uFEFFhello");

    env.ctx.stdin = Readable.from([Buffer.from([0xef, 0xbb, 0xbf])]);
    const bomOnlyCode = await main(["send", "bm"], env.ctx);
    expect(bomOnlyCode).toBe(0);
    const bomMatch = env.driver.calls.send[1].text.match(/(\.lane\/brief-[^.\s]+\.md)/);
    expect(bomMatch).not.toBeNull();
    expect(await readFile(join(env.wt, bomMatch[1]), "utf8")).toBe("\uFEFF");
  });
});
