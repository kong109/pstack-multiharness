import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { loadCases } from "../tools/lane-parity/cases.mjs";
import { ParityRefusalError } from "../tools/lane-parity/policy.mjs";
import { runParity } from "../tools/lane-parity.mjs";

const MACHO_64_LE_HEADER = [0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x00, 0x00, 0x00];
const CASES_DIR = resolve(import.meta.dir, "../tools/lane-parity/cases");
const tempDirs = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "lp-setup-fail-") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeFakeNativeBinary(filePath) {
  writeFileSync(filePath, Buffer.from(MACHO_64_LE_HEADER));
  chmodSync(filePath, 0o755);
  return filePath;
}

function createFakeRex() {
  return {
    createSession(label, cwd) {
      return {
        sessionId: "session:11111111-1111-1111-1111-111111111111",
        label,
        cwd,
        initWindowId: "window:22222222-2222-2222-2222-222222222222",
        initBlockId: "block:33333333-3333-3333-3333-333333333333",
      };
    },
    createCasePane(sessionId) {
      return {
        sessionId,
        windowId: "window:22222222-2222-2222-2222-222222222222",
        blockId: "block:44444444-4444-4444-4444-444444444444",
      };
    },
    collectSessions() {
      return [];
    },
    cleanup() {},
  };
}

describe("lane-parity setup failure and loader guards (#373)", () => {
  test("runner reports setup failed and exits non-zero when setup fails on both sides", async () => {
    const dir = makeTempDir("lp-both-setup-fail-");
    const workrexBin = writeFakeNativeBinary(join(dir, "workrex"));
    const laneEntryPath = join(dir, "lane.mjs");
    writeFileSync(laneEntryPath, "// fake lane\n", "utf8");

    const res = await runParity({
      cases: [
        {
          name: "setup-fails-both-sides",
          command: "path",
          setup: [["{tool}", "add", "--headless", "{prefix}-wt"]],
          argv: ["path", "{prefix}-wt"],
          compare: ["exit"],
        },
      ],
      workrexPath: workrexBin,
      laneEntry: { path: laneEntryPath, exists: true },
      rex: createFakeRex(),
      sourceEnv: { HOME: dir, PATH: process.env.PATH ?? "/usr/bin:/bin" },
      execTool: () => ({ code: 1, stdout: "", stderr: "setup refused\n" }),
    });

    expect(res.exitCode).toBe(1);
    expect(res.results).toHaveLength(1);
    expect(res.results[0].status).toBe("setup-failed");
    expect(res.lines[0]).toMatch(/^setup failed setup-fails-both-sides\b/);
  });

  test("runner reports setup failed and exits non-zero when setup fails on both sides even with expectedDifference or baseline", async () => {
    const dir = makeTempDir("lp-both-setup-fail-baseline-");
    const workrexBin = writeFakeNativeBinary(join(dir, "workrex"));
    const laneEntryPath = join(dir, "lane.mjs");
    writeFileSync(laneEntryPath, "// fake lane\n", "utf8");
    const baselinePath = join(dir, "baseline.json");

    const writeRes = await runParity({
      cases: [
        {
          name: "setup-fails-with-expected-diff",
          command: "merge",
          setup: [["{tool}", "add", "--headless", "{prefix}-wt"]],
          argv: ["merge", "{prefix}-wt"],
          compare: ["exit"],
          expectedDifference: "command difference only",
        },
      ],
      workrexPath: workrexBin,
      laneEntry: { path: laneEntryPath, exists: true },
      writeBaseline: baselinePath,
      rex: createFakeRex(),
      sourceEnv: { HOME: dir, PATH: process.env.PATH ?? "/usr/bin:/bin" },
      execTool: () => ({ code: 1, stdout: "", stderr: "setup refused\n" }),
    });

    expect(writeRes.exitCode).toBe(1);
    expect(writeRes.results[0].status).toBe("setup-failed");
    expect(writeRes.lines[0]).toMatch(/^setup failed setup-fails-with-expected-diff\b/);

    const replayRes = await runParity({
      cases: [
        {
          name: "setup-fails-with-expected-diff",
          command: "merge",
          setup: [["{tool}", "add", "--headless", "{prefix}-wt"]],
          argv: ["merge", "{prefix}-wt"],
          compare: ["exit"],
          expectedDifference: "command difference only",
        },
      ],
      laneEntry: { path: laneEntryPath, exists: true },
      baseline: baselinePath,
      rex: createFakeRex(),
      sourceEnv: { HOME: dir, PATH: process.env.PATH ?? "/usr/bin:/bin" },
      execTool: () => ({ code: 1, stdout: "", stderr: "setup refused\n" }),
    });

    expect(replayRes.exitCode).toBe(1);
    expect(replayRes.results[0].status).toBe("setup-failed");
    expect(replayRes.lines[0]).toMatch(/^setup failed setup-fails-with-expected-diff\b/);
  });

  test("runner reports setup failed (exit 1) when baseline setup failed and lane exits 70 in setup, but keeps missing when baseline setup succeeded", async () => {
    const dir = makeTempDir("lp-baseline-setup-exit70-");
    const laneEntryPath = join(dir, "lane.mjs");
    writeFileSync(laneEntryPath, "// fake lane\n", "utf8");

    const failedBaselinePath = join(dir, "failed-baseline.json");
    writeFileSync(
      failedBaselinePath,
      JSON.stringify({
        version: 1,
        cases: {
          "setup-exit-70-case": {
            setup: { step: 0, argv: ["add", "--headless", "<PREFIX>-x"], exit: 1 },
          },
        },
      }),
      "utf8",
    );

    const bothFailedRes = await runParity({
      cases: [
        {
          name: "setup-exit-70-case",
          command: "path",
          setup: [["{tool}", "add", "--headless", "{prefix}-x"]],
          argv: ["path", "{prefix}-x"],
          compare: ["exit"],
        },
      ],
      laneEntry: { path: laneEntryPath, exists: true },
      baseline: failedBaselinePath,
      rex: createFakeRex(),
      sourceEnv: { HOME: dir, PATH: process.env.PATH ?? "/usr/bin:/bin" },
      execTool: () => ({ code: 70, stdout: "", stderr: "not implemented\n" }),
    });

    expect(bothFailedRes.exitCode).toBe(1);
    expect(bothFailedRes.results[0].status).toBe("setup-failed");
    expect(bothFailedRes.lines[0]).toMatch(/^setup failed setup-exit-70-case\b/);

    const okBaselinePath = join(dir, "ok-baseline.json");
    writeFileSync(
      okBaselinePath,
      JSON.stringify({
        version: 1,
        cases: {
          "setup-exit-70-case": {
            exit: 0,
            stdout: "",
            worktrees: [],
            branches: [],
          },
        },
      }),
      "utf8",
    );

    const missingRes = await runParity({
      cases: [
        {
          name: "setup-exit-70-case",
          command: "path",
          setup: [["{tool}", "add", "--headless", "{prefix}-x"]],
          argv: ["path", "{prefix}-x"],
          compare: ["exit"],
        },
      ],
      laneEntry: { path: laneEntryPath, exists: true },
      baseline: okBaselinePath,
      rex: createFakeRex(),
      sourceEnv: { HOME: dir, PATH: process.env.PATH ?? "/usr/bin:/bin" },
      execTool: () => ({ code: 70, stdout: "", stderr: "not implemented\n" }),
    });

    expect(missingRes.exitCode).toBe(0);
    expect(missingRes.results[0].status).toBe("missing");
  });

  test("loadCases rejects a case whose setup combines --headless and --remote", async () => {
    const dir = makeTempDir("lp-loader-headless-remote-");
    const badCaseFile = join(dir, "bad.mjs");
    writeFileSync(
      badCaseFile,
      `export const cases = [
  {
    name: "bad-headless-remote-setup",
    command: "path",
    setup: [["{tool}", "add", "--headless", "--remote", "{host}", "{prefix}-rem"]],
    argv: ["path", "{prefix}-rem"],
    compare: ["exit"],
  },
];
`,
      "utf8",
    );

    await expect(loadCases(badCaseFile)).rejects.toThrow(ParityRefusalError);

    const badEqualsFile = join(dir, "bad-equals.mjs");
    writeFileSync(
      badEqualsFile,
      `export const cases = [
  {
    name: "bad-headless-remote-equals-setup",
    command: "path",
    setup: [["{tool}", "add", "--remote={host}", "--headless", "{prefix}-rem"]],
    argv: ["path", "{prefix}-rem"],
    compare: ["exit"],
  },
];
`,
      "utf8",
    );

    await expect(loadCases(badEqualsFile)).rejects.toThrow(ParityRefusalError);
  });

  test("no built-in parity case combines --headless and --remote in setup, and add-refuse-headless-remote tests it in argv", async () => {
    const loaded = await loadCases(CASES_DIR);
    for (const parityCase of loaded) {
      for (const step of parityCase.setup) {
        if (!Array.isArray(step) || step[0] !== "{tool}") continue;
        const tokens = step.slice(1);
        const end = tokens.indexOf("--");
        const flagTokens = end === -1 ? tokens : tokens.slice(0, end);
        const hasHeadless = flagTokens.includes("--headless");
        const hasRemote = flagTokens.some((tok) => tok === "--remote" || tok.startsWith("--remote="));
        expect(hasHeadless && hasRemote).toBe(false);
      }
    }

    const refusalCase = loaded.find((c) => c.name === "add-refuse-headless-remote");
    expect(refusalCase).toBeDefined();
    expect(refusalCase.setup).toEqual([]);
    expect(refusalCase.argv).toContain("--headless");
    expect(refusalCase.argv).toContain("--remote");
    expect(refusalCase.compare).toEqual(["exit"]);
  });
});
