import { afterEach, describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { LaneError } from "../plugins/pstack/skills/lane/scripts/lib/errors.mjs";
import {
  listPrs,
  parsePrRef,
  prByNumber,
  prForBranch,
  prHeadRef,
} from "../plugins/pstack/skills/lane/scripts/lib/github.mjs";

const EXPECTED_JSON_FIELDS =
  "number,state,headRefName,headRefOid,mergeCommit,isCrossRepository,baseRefName,isDraft,headRepositoryOwner,title,author";

/** @type {string[]} */
const tempDirs = [];

async function makeTempDir(prefix = "lane-lib-github-") {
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
 * @param {{
 *   stdout?: string,
 *   stderr?: string,
 *   code?: number,
 *   cwd?: string,
 * }} spec
 */
async function createFakeGhEnv(spec) {
  const root = await makeTempDir();
  const binDir = join(root, "bin");
  const repoDir = spec.cwd ?? join(root, "repo");
  await mkdir(binDir, { recursive: true });
  await mkdir(repoDir, { recursive: true });

  const responsePath = join(root, "response.json");
  const logPath = join(root, "calls.jsonl");
  await writeFile(
    responsePath,
    JSON.stringify({
      stdout: spec.stdout ?? "",
      stderr: spec.stderr ?? "",
      code: spec.code ?? 0,
    }),
    "utf8",
  );

  const ghPath = join(binDir, "gh");
  const script = [
    `#!${process.execPath}`,
    'const fs = require("node:fs");',
    `const response = JSON.parse(fs.readFileSync(${JSON.stringify(responsePath)}, "utf8"));`,
    `fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2) }) + "\\n");`,
    "if (response.stdout) process.stdout.write(response.stdout);",
    "if (response.stderr) process.stderr.write(response.stderr);",
    "process.exit(response.code);",
    "",
  ].join("\n");
  await writeFile(ghPath, script, "utf8");
  await chmod(ghPath, 0o755);

  const ctx = defaultContext({
    cwd: repoDir,
    env: { ...process.env, PATH: binDir },
  });

  async function readCalls() {
    try {
      const content = await readFile(logPath, "utf8");
      return content
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  }

  return {
    io: ctx.local,
    cwd: repoDir,
    readCalls,
  };
}

/**
 * @param {(argv: string[], opts?: { cwd?: string, env?: Record<string, string>, timeoutMs?: number }) => Promise<{ code: number, stdout: string, stderr: string }>} handler
 * @param {"macos" | "linux" | "windows"} [os]
 */
function customIo(handler, os = "linux") {
  return {
    os,
    exec: handler,
    async put() {
      throw new Error("put should not be called by github.mjs");
    },
    async read() {
      throw new Error("read should not be called by github.mjs");
    },
    shellArgv(text) {
      return ["sh", "-c", text];
    },
  };
}

/**
 * @param {Promise<unknown>} promise
 * @returns {Promise<LaneError>}
 */
async function expectLaneError(promise) {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(LaneError);
    return /** @type {LaneError} */ (err);
  }
  throw new Error("expected promise to reject with LaneError, but it resolved");
}

function makeRawPr(overrides = {}) {
  return {
    number: 42,
    state: "OPEN",
    headRefName: "feat/search",
    headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    mergeCommit: null,
    isCrossRepository: false,
    baseRefName: "main",
    isDraft: false,
    headRepositoryOwner: { login: "alice" },
    title: "Add search endpoint",
    author: { login: "alice" },
    ...overrides,
  };
}

describe("prForBranch, prByNumber, and listPrs with fake gh on PATH", () => {
  test("returns normalized open and draft PRs without extra dropped fields", async () => {
    const rawOpen = makeRawPr({
      number: 17,
      state: "OPEN",
      headRefName: "feat/open",
      isDraft: false,
      title: "Open feature",
      url: "https://github.com/octo/repo/pull/17",
      statusCheckRollup: [],
    });
    const envOpen = await createFakeGhEnv({ stdout: JSON.stringify([rawOpen]) });
    const openPr = await prForBranch(envOpen.io, { cwd: envOpen.cwd, branch: "feat/open" });

    expect(openPr).toEqual({
      number: 17,
      state: "open",
      branch: "feat/open",
      head: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      mergeCommit: null,
      fork: false,
      base: "main",
      draft: false,
      headOwner: "alice",
      title: "Open feature",
      author: "alice",
    });
    expect(Object.keys(/** @type {object} */ (openPr)).sort()).toEqual([
      "author",
      "base",
      "branch",
      "draft",
      "fork",
      "head",
      "headOwner",
      "mergeCommit",
      "number",
      "state",
      "title",
    ]);

    const rawDraft = makeRawPr({
      number: 18,
      state: "OPEN",
      headRefName: "feat/draft",
      isDraft: true,
      title: "WIP draft",
    });
    const envDraft = await createFakeGhEnv({ stdout: JSON.stringify(rawDraft) });
    const draftPr = await prByNumber(envDraft.io, { cwd: envDraft.cwd, number: 18 });

    expect(draftPr).toEqual({
      number: 18,
      state: "open",
      branch: "feat/draft",
      head: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      mergeCommit: null,
      fork: false,
      base: "main",
      draft: true,
      headOwner: "alice",
      title: "WIP draft",
      author: "alice",
    });
  });

  test("returns merged PR with mergeCommit and head SHA, and closed PR with null mergeCommit", async () => {
    const rawMerged = makeRawPr({
      number: 25,
      state: "MERGED",
      headRefName: "feat/done",
      headRefOid: "1111111111111111111111111111111111111111",
      mergeCommit: { oid: "9999999999999999999999999999999999999999" },
      title: "Merged change",
    });
    const envMerged = await createFakeGhEnv({ stdout: JSON.stringify(rawMerged) });
    const merged = await prByNumber(envMerged.io, { cwd: envMerged.cwd, number: 25 });

    expect(merged?.state).toBe("merged");
    expect(merged?.head).toBe("1111111111111111111111111111111111111111");
    expect(merged?.mergeCommit).toBe("9999999999999999999999999999999999999999");

    const rawClosed = makeRawPr({
      number: 26,
      state: "CLOSED",
      headRefName: "feat/abandoned",
      mergeCommit: null,
      title: "Closed change",
    });
    const envClosed = await createFakeGhEnv({ stdout: JSON.stringify([rawClosed]) });
    const closed = await prForBranch(envClosed.io, { cwd: envClosed.cwd, branch: "feat/abandoned" });

    expect(closed?.state).toBe("closed");
    expect(closed?.mergeCommit).toBeNull();
  });

  test("returns null or empty array when no matching PR exists", async () => {
    const envBranch = await createFakeGhEnv({ stdout: "[]" });
    expect(await prForBranch(envBranch.io, { cwd: envBranch.cwd, branch: "feat/none" })).toBeNull();

    const envView = await createFakeGhEnv({
      code: 1,
      stderr: "GraphQL: Could not resolve to a PullRequest with the number of 999. (repository.pullRequest)\n",
    });
    expect(await prByNumber(envView.io, { cwd: envView.cwd, number: 999 })).toBeNull();

    const envViewNoPr = await createFakeGhEnv({
      code: 1,
      stderr: "no pull requests found\n",
    });
    expect(await prByNumber(envViewNoPr.io, { cwd: envViewNoPr.cwd, number: 998 })).toBeNull();

    const envList = await createFakeGhEnv({ stdout: "[]" });
    expect(await listPrs(envList.io, { cwd: envList.cwd })).toEqual([]);
  });

  test("handles fork PRs, keeps owner-less prForBranch on same-repo PRs in newest-first order, and filters by owner case-insensitively", async () => {
    const forkPr = makeRawPr({
      number: 31,
      state: "OPEN",
      headRefName: "fix/cache",
      isCrossRepository: true,
      headRepositoryOwner: { login: "Bob" },
      author: { login: "Bob" },
      baseRefName: "release",
      title: "Fork cache fix",
    });
    const sameRepoPr = makeRawPr({
      number: 30,
      state: "MERGED",
      headRefName: "fix/cache",
      mergeCommit: { oid: "3030303030303030303030303030303030303030" },
      isCrossRepository: false,
      headRepositoryOwner: { login: "Alice" },
      author: { login: "Alice" },
    });
    const otherBranchPr = makeRawPr({
      number: 32,
      headRefName: "fix/other",
      headRepositoryOwner: { login: "Carol" },
    });

    const env = await createFakeGhEnv({ stdout: JSON.stringify([otherBranchPr, forkPr, sameRepoPr]) });

    const ownerlessSameRepo = await prForBranch(env.io, {
      cwd: env.cwd,
      branch: "fix/cache",
    });
    expect(ownerlessSameRepo?.number).toBe(30);
    expect(ownerlessSameRepo?.state).toBe("merged");
    expect(ownerlessSameRepo?.fork).toBe(false);

    const matchedFork = await prForBranch(env.io, {
      cwd: env.cwd,
      branch: "fix/cache",
      owner: "bOb",
    });
    expect(matchedFork).toEqual({
      number: 31,
      state: "open",
      branch: "fix/cache",
      head: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      mergeCommit: null,
      fork: true,
      base: "release",
      draft: false,
      headOwner: "Bob",
      title: "Fork cache fix",
      author: "Bob",
    });

    const matchedSameRepo = await prForBranch(env.io, {
      cwd: env.cwd,
      branch: "fix/cache",
      owner: "alice",
    });
    expect(matchedSameRepo?.number).toBe(30);
    expect(matchedSameRepo?.fork).toBe(false);

    const unmatchedOwner = await prForBranch(env.io, {
      cwd: env.cwd,
      branch: "fix/cache",
      owner: "carol",
    });
    expect(unmatchedOwner).toBeNull();

    const forkOnlyEnv = await createFakeGhEnv({ stdout: JSON.stringify([forkPr]) });
    expect(
      await prForBranch(forkOnlyEnv.io, { cwd: forkOnlyEnv.cwd, branch: "fix/cache" }),
    ).toBeNull();
    expect(
      (await prForBranch(forkOnlyEnv.io, { cwd: forkOnlyEnv.cwd, branch: "fix/cache", owner: "bob" }))
        ?.number,
    ).toBe(31);
  });

  test("listPrs fetches multiple PRs in one single gh pr list invocation", async () => {
    const rawList = [
      makeRawPr({ number: 1, state: "OPEN", headRefName: "feat/a", isDraft: false }),
      makeRawPr({ number: 2, state: "OPEN", headRefName: "feat/b", isDraft: true }),
      makeRawPr({
        number: 3,
        state: "MERGED",
        headRefName: "feat/c",
        mergeCommit: { oid: "cccccccccccccccccccccccccccccccccccccccc" },
      }),
      makeRawPr({ number: 4, state: "CLOSED", headRefName: "feat/d" }),
      makeRawPr({
        number: 5,
        state: "OPEN",
        headRefName: "feat/e",
        isCrossRepository: true,
        headRepositoryOwner: { login: "bob" },
        author: { login: "bob" },
      }),
    ];
    const env = await createFakeGhEnv({ stdout: JSON.stringify(rawList) });

    const prs = await listPrs(env.io, { cwd: env.cwd });
    const calls = await env.readCalls();

    expect(calls).toHaveLength(1);
    expect(calls[0].cwd).toBe(realpathSync(env.cwd));
    expect(calls[0].argv).toEqual([
      "pr",
      "list",
      "--state",
      "all",
      "--limit",
      "200",
      "--json",
      EXPECTED_JSON_FIELDS,
    ]);
    expect(prs.map((pr) => [pr.number, pr.state, pr.draft, pr.fork])).toEqual([
      [1, "open", false, false],
      [2, "open", true, false],
      [3, "merged", false, false],
      [4, "closed", false, false],
      [5, "open", false, true],
    ]);
  });

  test("forwards exact cwd and argv list to bound local and remote Io", async () => {
    const env = await createFakeGhEnv({ stdout: JSON.stringify([makeRawPr({ headRefName: "feat/x" })]) });
    await prForBranch(env.io, { cwd: env.cwd, branch: "feat/x" });
    const calls = await env.readCalls();

    expect(calls).toHaveLength(1);
    expect(calls[0].cwd).toBe(realpathSync(env.cwd));
    expect(calls[0].argv).toEqual([
      "pr",
      "list",
      "--head",
      "feat/x",
      "--state",
      "all",
      "--limit",
      "50",
      "--json",
      EXPECTED_JSON_FIELDS,
    ]);

    /** @type {Array<{ argv: string[], opts: unknown }>} */
    const remoteCalls = [];
    const remote = customIo(async (argv, opts) => {
      remoteCalls.push({ argv, opts });
      return { code: 0, stdout: JSON.stringify(makeRawPr({ number: 77 })), stderr: "" };
    });

    const pr = await prByNumber(remote, { cwd: "/remote/projects/repo", number: 77 });
    expect(pr?.number).toBe(77);
    expect(remoteCalls).toEqual([
      {
        argv: ["gh", "pr", "view", "77", "--json", EXPECTED_JSON_FIELDS],
        opts: { cwd: "/remote/projects/repo" },
      },
    ]);
  });
});

describe("missing gh and unauthenticated gh error handling", () => {
  test("throws clear LaneError when gh is missing from PATH on real local Io", async () => {
    const emptyPathDir = await makeTempDir("lane-empty-path-");
    const repoDir = await makeTempDir("lane-repo-");
    const ctx = defaultContext({
      cwd: repoDir,
      env: { ...process.env, PATH: emptyPathDir },
    });

    for (const run of [
      () => prForBranch(ctx.local, { cwd: repoDir, branch: "feat/a" }),
      () => prByNumber(ctx.local, { cwd: repoDir, number: 12 }),
      () => listPrs(ctx.local, { cwd: repoDir }),
    ]) {
      const err = await expectLaneError(run());
      expect(err.kind).toBe("error");
      expect(err.message).toContain("gh");
      expect(err.message).toContain("https://cli.github.com/");
    }
  });

  test("throws clear LaneError when remote Io reports missing gh (exit 127, 9009, or ENOENT)", async () => {
    const posixMissing = customIo(async () => ({
      code: 127,
      stdout: "",
      stderr: "sh: gh: not found\n",
    }));
    const errPosix = await expectLaneError(listPrs(posixMissing, { cwd: "/remote/repo" }));
    expect(errPosix.kind).toBe("error");
    expect(errPosix.message).toContain("https://cli.github.com/");

    const winMissing = customIo(
      async () => ({
        code: 9009,
        stdout: "",
        stderr: "'gh' is not recognized as an internal or external command",
      }),
      "windows",
    );
    const errWin = await expectLaneError(prByNumber(winMissing, { cwd: "C:\\repo", number: 5 }));
    expect(errWin.kind).toBe("error");
    expect(errWin.message).toContain("https://cli.github.com/");

    const pwshMissing = customIo(
      async () => ({
        code: 1,
        stdout: "",
        stderr: "gh : The term 'gh' is not recognized as the name of a cmdlet, function, script file, or operable program.",
      }),
      "windows",
    );
    const errPwsh = await expectLaneError(listPrs(pwshMissing, { cwd: "C:\\repo" }));
    expect(errPwsh.kind).toBe("error");
    expect(errPwsh.message).toContain("https://cli.github.com/");

    const enoentIo = customIo(async () => {
      const err = Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" });
      throw err;
    });
    const errEnoent = await expectLaneError(prForBranch(enoentIo, { cwd: "/repo", branch: "main" }));
    expect(errEnoent.kind).toBe("error");
    expect(errEnoent.message).toContain("https://cli.github.com/");
  });

  test("throws clear LaneError on logged-out gh (exit 4 and exit 1 auth stderr) that callers can catch", async () => {
    const envExit4 = await createFakeGhEnv({
      code: 4,
      stderr: "To get started with GitHub CLI, please run:  gh auth login\n",
    });

    for (const run of [
      () => prForBranch(envExit4.io, { cwd: envExit4.cwd, branch: "feat/a" }),
      () => prByNumber(envExit4.io, { cwd: envExit4.cwd, number: 42 }),
      () => listPrs(envExit4.io, { cwd: envExit4.cwd }),
    ]) {
      const err = await expectLaneError(run());
      expect(err.kind).toBe("error");
      expect(err.message).toContain("gh auth login");
      expect(err.message).toContain("GH_TOKEN");
    }

    const envExit1Auth = await createFakeGhEnv({
      code: 1,
      stderr: "You are not logged into any GitHub hosts. To log in, run: gh auth login\n",
    });
    const errExit1 = await expectLaneError(listPrs(envExit1Auth.io, { cwd: envExit1Auth.cwd }));
    expect(errExit1.kind).toBe("error");
    expect(errExit1.message).toContain("gh auth login");
    expect(errExit1.message).toContain("GH_TOKEN");

    const envHttp401 = await createFakeGhEnv({
      code: 1,
      stderr: "HTTP 401: Unauthorized\n",
    });
    const err401 = await expectLaneError(listPrs(envHttp401.io, { cwd: envHttp401.cwd }));
    expect(err401.kind).toBe("error");
    expect(err401.message).toContain("gh auth login");
    expect(err401.message).toContain("GH_TOKEN");

    let decorated = [];
    try {
      decorated = await listPrs(envExit4.io, { cwd: envExit4.cwd });
    } catch (err) {
      if (err instanceof LaneError && err.kind === "error") {
        decorated = [];
      } else {
        throw err;
      }
    }
    expect(decorated).toEqual([]);
  });

  test("reports missing working directory separately from missing gh", async () => {
    const env = await createFakeGhEnv({ stdout: "[]" });
    const missingCwd = join(env.cwd, "does-not-exist");

    const errLocal = await expectLaneError(listPrs(env.io, { cwd: missingCwd }));
    expect(errLocal.kind).toBe("error");
    expect(errLocal.message).toContain("working directory does not exist");
    expect(errLocal.message).toContain(missingCwd);
    expect(errLocal.message).not.toContain("https://cli.github.com/");

    const remoteMissingCwdIo = customIo(async (argv, opts) => {
      if (argv[1] === "--version" && opts?.cwd === "/") {
        return { code: 0, stdout: "gh version 2.60.0\n", stderr: "" };
      }
      throw new LaneError("error", 'failed to run "gh": spawn gh ENOENT');
    });
    const errRemote = await expectLaneError(
      prByNumber(remoteMissingCwdIo, { cwd: "/remote/missing-dir", number: 12 }),
    );
    expect(errRemote.kind).toBe("error");
    expect(errRemote.message).toContain("working directory does not exist");
    expect(errRemote.message).toContain("/remote/missing-dir");
    expect(errRemote.message).not.toContain("https://cli.github.com/");
  });

  test("does not misclassify non-GitHub git remote error as unauthenticated gh", async () => {
    const envNonGh = await createFakeGhEnv({
      code: 1,
      stderr:
        "none of the git remotes configured for this repository point to a known GitHub host. To tell gh about a new GitHub host, please use `gh auth login`\n",
    });

    const err = await expectLaneError(listPrs(envNonGh.io, { cwd: envNonGh.cwd }));
    expect(err.kind).toBe("error");
    expect(err.message).toContain("gh pr list failed:");
    expect(err.message).toContain("known GitHub host");
    expect(err.message).not.toContain("not authenticated");
  });
});

describe("malformed payloads, failures, timeouts, and input validation", () => {
  test("preserves subcommand and trimmed stderr on generic gh failures", async () => {
    const env = await createFakeGhEnv({
      code: 1,
      stderr: "  failed to connect to api.github.com  \n",
    });
    const errList = await expectLaneError(listPrs(env.io, { cwd: env.cwd }));
    expect(errList.kind).toBe("error");
    expect(errList.message).toContain("pr list");
    expect(errList.message).toContain("failed to connect to api.github.com");

    const errView = await expectLaneError(prByNumber(env.io, { cwd: env.cwd, number: 5 }));
    expect(errView.kind).toBe("error");
    expect(errView.message).toContain("pr view");
    expect(errView.message).toContain("failed to connect to api.github.com");
  });

  test("propagates timeout LaneError unchanged", async () => {
    const timeoutIo = customIo(async () => {
      throw new LaneError("timeout", "command timed out after 5000ms: gh");
    });

    const err = await expectLaneError(listPrs(timeoutIo, { cwd: "/repo" }));
    expect(err.kind).toBe("timeout");
    expect(err.message).toBe("command timed out after 5000ms: gh");
  });

  test("rejects malformed JSON, empty output, null object, and unexpected PR states", async () => {
    const badJsonEnv = await createFakeGhEnv({ stdout: "{not valid json" });
    const errJson = await expectLaneError(listPrs(badJsonEnv.io, { cwd: badJsonEnv.cwd }));
    expect(errJson.kind).toBe("error");
    expect(errJson.message).toContain("invalid JSON");

    const emptyEnv = await createFakeGhEnv({ stdout: "   \n" });
    const errEmpty = await expectLaneError(prByNumber(emptyEnv.io, { cwd: emptyEnv.cwd, number: 1 }));
    expect(errEmpty.kind).toBe("error");

    const nullViewEnv = await createFakeGhEnv({ stdout: "null" });
    const errNull = await expectLaneError(prByNumber(nullViewEnv.io, { cwd: nullViewEnv.cwd, number: 1 }));
    expect(errNull.kind).toBe("error");

    const badStateEnv = await createFakeGhEnv({
      stdout: JSON.stringify(makeRawPr({ state: "UNKNOWN" })),
    });
    const errState = await expectLaneError(prByNumber(badStateEnv.io, { cwd: badStateEnv.cwd, number: 1 }));
    expect(errState.kind).toBe("error");
    expect(errState.message).toContain("UNKNOWN");

    const missingBranchEnv = await createFakeGhEnv({
      stdout: JSON.stringify([makeRawPr({ headRefName: "" })]),
    });
    const errBranch = await expectLaneError(listPrs(missingBranchEnv.io, { cwd: missingBranchEnv.cwd }));
    expect(errBranch.kind).toBe("error");
  });

  test("normalizes absent optional fields cleanly", async () => {
    const minimalRaw = {
      number: 9,
      state: "OPEN",
      headRefName: "feat/minimal",
    };
    const env = await createFakeGhEnv({ stdout: JSON.stringify(minimalRaw) });
    const pr = await prByNumber(env.io, { cwd: env.cwd, number: 9 });

    expect(pr).toEqual({
      number: 9,
      state: "open",
      branch: "feat/minimal",
      head: "",
      mergeCommit: null,
      fork: false,
      base: "",
      draft: false,
      headOwner: null,
      title: "",
      author: null,
    });
  });

  test("rejects invalid arguments before running gh", async () => {
    let called = false;
    const io = customIo(async () => {
      called = true;
      return { code: 0, stdout: "[]", stderr: "" };
    });

    await expectLaneError(prByNumber(io, { cwd: "/repo", number: 0 }));
    await expectLaneError(prByNumber(io, { cwd: "/repo", number: -3 }));
    await expectLaneError(prByNumber(io, { cwd: "/repo", number: 1.5 }));
    await expectLaneError(prForBranch(io, { cwd: "/repo", branch: "" }));
    await expectLaneError(prForBranch(io, { cwd: "/repo", branch: "   " }));
    await expectLaneError(prForBranch(io, { cwd: "/repo", branch: "feat/a", owner: "" }));
    await expectLaneError(prForBranch(io, { cwd: "", branch: "feat/a" }));
    await expectLaneError(listPrs(io, { cwd: "" }));

    expect(called).toBe(false);
  });
});

describe("prHeadRef and parsePrRef", () => {
  test("prHeadRef formats positive integers and rejects invalid numbers", () => {
    expect(prHeadRef(1)).toBe("refs/pull/1/head");
    expect(prHeadRef(420)).toBe("refs/pull/420/head");

    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "42"]) {
      expect(() => prHeadRef(/** @type {number} */ (bad))).toThrow(LaneError);
    }
  });

  test("parsePrRef accepts positive numbers, decimal strings, and GitHub HTTPS URLs", () => {
    expect(parsePrRef(42)).toEqual({ number: 42, ref: "refs/pull/42/head" });
    expect(parsePrRef("42")).toEqual({ number: 42, ref: "refs/pull/42/head" });
    expect(parsePrRef("+124")).toEqual({ number: 124, ref: "refs/pull/124/head" });
    expect(parsePrRef(" 108 ")).toEqual({ number: 108, ref: "refs/pull/108/head" });
    expect(parsePrRef("https://github.com/alice/repo/pull/42")).toEqual({
      number: 42,
      ref: "refs/pull/42/head",
    });
    expect(parsePrRef("https://github.com/alice/repo/pull/+124")).toEqual({
      number: 124,
      ref: "refs/pull/124/head",
    });
    expect(parsePrRef("https://github.com/alice/repo/pull/42/")).toEqual({
      number: 42,
      ref: "refs/pull/42/head",
    });
    expect(parsePrRef("https://ghe.example.com/alice/repo/pull/99")).toEqual({
      number: 99,
      ref: "refs/pull/99/head",
    });
    expect(parsePrRef("https://ghe.example.com:8443/alice/repo/pull/99/")).toEqual({
      number: 99,
      ref: "refs/pull/99/head",
    });
  });

  test("parsePrRef rejects GitLab merge request URLs with GitHub-only error", () => {
    for (const url of [
      "https://gitlab.com/alice/repo/-/merge_requests/42",
      "https://git.example.com/group/sub/repo/-/merge_requests/7",
      "http://gitlab.com/alice/repo/-/merge_requests/42",
    ]) {
      try {
        parsePrRef(url);
        throw new Error(`expected GitLab URL to fail: ${url}`);
      } catch (err) {
        expect(err).toBeInstanceOf(LaneError);
        expect(/** @type {LaneError} */ (err).kind).toBe("error");
        expect(/** @type {LaneError} */ (err).message).toContain("GitHub");
      }
    }
  });

  test("parsePrRef rejects zero, negative, http://, /issues/, extra segments, queries, and malformed inputs", () => {
    const invalidInputs = [
      0,
      -5,
      1.5,
      Number.NaN,
      "0",
      "+0",
      "+",
      "++124",
      "-5",
      "",
      "   ",
      "abc",
      "#42",
      "99999999999999999999",
      "http://github.com/alice/repo/pull/42",
      "https://github.com/alice/repo/issues/42",
      "https://github.com/alice/repo/pull/42/files",
      "https://github.com/alice/repo/pull/42/commits",
      "https://github.com/alice/repo/pull/42?w=1",
      "https://github.com/alice/repo/pull/42?",
      "https://github.com/alice/repo/pull/42#discussion",
      "https://github.com/alice/repo/pull/0",
      "https://github.com/alice/repo/pull/abc",
      "https://github.com//repo/pull/42",
      "https://github.com/alice//pull/42",
      "https://github.com/alice/repo/pull/42//",
      "https://github.com/alice/pull/42",
      "https://user:pass@github.com/alice/repo/pull/42",
      "https://github.com/alice/other/../repo/pull/42",
      null,
      undefined,
    ];

    for (const input of invalidInputs) {
      expect(() => parsePrRef(/** @type {string} */ (input))).toThrow(LaneError);
    }
  });
});
