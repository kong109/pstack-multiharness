import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadCases } from "../tools/lane-parity/cases.mjs";
import { compareFacts } from "../tools/lane-parity/compare.mjs";
import { ParityRefusalError, validateCase } from "../tools/lane-parity/policy.mjs";
import { runParity } from "../tools/lane-parity/runner.mjs";

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakeRex() {
  return {
    createSession(label) {
      return { sessionId: `session:${label}` };
    },
    createCasePane(sessionId, label) {
      return { sessionId, blockId: `block:${label}` };
    },
    collectSessions() {
      return [];
    },
    resetSessions() {},
  };
}

function createTestDriver(id) {
  return {
    id,
    reportsState: () => true,
    async open(_host, opts) {
      return `${id}:1:${opts.name}`;
    },
    async find() {
      return null;
    },
    async alive() {
      return false;
    },
    async close() {},
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("cross-driver lane-to-lane display-name masking (#396)", () => {
  const openCase = {
    name: "open-headless-worktree",
    command: "open",
    setup: [],
    argv: ["open", "{prefix}-h"],
    compare: ["exit", "stdout"],
  };
  const renameCase = {
    name: "rename-with-live-session",
    command: "rename",
    setup: [],
    argv: ["rename", "{prefix}-live", "{prefix}-live-renamed"],
    compare: ["exit", "stdout"],
  };

  test("compareFacts masks each side's own driver display name for open-headless-worktree and rename-with-live-session across tuios, herdr, and tmux", () => {
    for (const rightMux of ["tuios", "herdr", "tmux"]) {
      const openLeft = {
        exit: 0,
        stdout: "✓ Opened Rex session for '<PREFIX>-h'\n  Worktree: <WORKTREES>/<PREFIX>-h\n",
      };
      const openRight = {
        exit: 0,
        stdout: `✓ Opened ${rightMux} session for '<PREFIX>-h'\n  Worktree: <WORKTREES>/<PREFIX>-h\n`,
      };
      expect(
        compareFacts(openCase, openLeft, openRight, {
          leftTool: "lane",
          leftMux: "rex",
          rightTool: "lane",
          rightMux,
        }),
      ).toEqual({ status: "same" });

      const renameLeft = {
        exit: 0,
        stdout: "✓ Renamed worktree '<PREFIX>-live' -> '<PREFIX>-live-renamed'\n✓ Renamed 1 Rex target\n",
      };
      const renameRight = {
        exit: 0,
        stdout: `✓ Renamed worktree '<PREFIX>-live' -> '<PREFIX>-live-renamed'\n✓ Renamed 1 ${rightMux} target\n`,
      };
      expect(
        compareFacts(renameCase, renameLeft, renameRight, {
          leftTool: "lane",
          leftMux: "rex",
          rightTool: "lane",
          rightMux,
        }),
      ).toEqual({ status: "same" });
    }
  });

  test("compareFacts still reads differs when one word of the message changes or the wrong driver name or substring appears", () => {
    const openLeft = {
      exit: 0,
      stdout: "✓ Opened Rex session for '<PREFIX>-h'\n",
    };

    const changedWord = compareFacts(
      openCase,
      openLeft,
      { exit: 0, stdout: "✓ Created tuios session for '<PREFIX>-h'\n" },
      { leftTool: "lane", leftMux: "rex", rightTool: "lane", rightMux: "tuios" },
    );
    expect(changedWord.status).toBe("differs");
    expect(changedWord.firstDiff.fact).toBe("stdout");

    const wrongDriver = compareFacts(
      openCase,
      openLeft,
      { exit: 0, stdout: "✓ Opened herdr session for '<PREFIX>-h'\n" },
      { leftTool: "lane", leftMux: "rex", rightTool: "lane", rightMux: "tuios" },
    );
    expect(wrongDriver.status).toBe("differs");

    const partialWord = compareFacts(
      openCase,
      openLeft,
      { exit: 0, stdout: "✓ Opened tuios2 session for '<PREFIX>-h'\n" },
      { leftTool: "lane", leftMux: "rex", rightTool: "lane", rightMux: "tuios" },
    );
    expect(partialWord.status).toBe("differs");

    const hyphenatedWord = compareFacts(
      openCase,
      openLeft,
      { exit: 0, stdout: "✓ Opened my-tuios session for '<PREFIX>-h'\n" },
      { leftTool: "lane", leftMux: "rex", rightTool: "lane", rightMux: "tuios" },
    );
    expect(hyphenatedWord.status).toBe("differs");
  });

  test("compareFacts never masks when either side is workrex or both sides ran under the same driver", () => {
    const openLeft = { exit: 0, stdout: "✓ Opened Rex session for '<PREFIX>-h'\n" };
    const openRight = { exit: 0, stdout: "✓ Opened tuios session for '<PREFIX>-h'\n" };

    expect(
      compareFacts(openCase, openLeft, openRight, {
        leftTool: "workrex",
        leftMux: "rex",
        rightTool: "lane",
        rightMux: "tuios",
      }).status,
    ).toBe("differs");

    expect(
      compareFacts(openCase, openLeft, openRight, {
        leftTool: "lane",
        leftMux: "rex",
        rightTool: "lane",
        rightMux: "rex",
      }).status,
    ).toBe("differs");
  });

  test("runParity records tool and mux in baselines, masks cross-driver lane-to-lane runs, and refuses legacy baselines without a recorded driver", async () => {
    const dir = makeTempDir("lp-396-");
    const laneEntryPath = join(dir, "lane.mjs");
    writeFileSync(laneEntryPath, "// fake lane\n");
    const baselineFile = join(dir, "lane-rex-baseline.json");
    const legacyBaselineFile = join(dir, "legacy-baseline.json");
    const workrexBaselineFile = join(dir, "workrex-baseline.json");

    const testCases = [
      {
        name: "open-headless-worktree",
        command: "open",
        setup: [],
        argv: ["open", "{prefix}-h"],
        compare: ["exit", "stdout"],
      },
      {
        name: "rename-with-live-session",
        command: "rename",
        setup: [],
        argv: ["rename", "{prefix}-live", "{prefix}-live-renamed"],
        compare: ["exit", "stdout"],
      },
    ];

    const writeRes = await runParity({
      mux: "rex",
      only: "lane",
      writeBaseline: baselineFile,
      cases: testCases,
      laneEntry: { path: laneEntryPath, exists: true },
      rex: createFakeRex(),
      execTool: async ({ argv }) => {
        if (argv[0] === "open") {
          return { code: 0, stdout: "✓ Opened Rex session for 'h'\n", stderr: "" };
        }
        return { code: 0, stdout: "✓ Renamed 1 Rex target\n", stderr: "" };
      },
    });
    expect(writeRes.exitCode).toBe(0);

    const saved = JSON.parse(readFileSync(baselineFile, "utf8"));
    expect(saved.tool).toBe("lane");
    expect(saved.mux).toBe("rex");

    const tuiosRes = await runParity({
      mux: "tuios",
      baseline: baselineFile,
      cases: testCases,
      driver: createTestDriver("tuios"),
      laneEntry: { path: laneEntryPath, exists: true },
      sourceEnv: { PATH: "/usr/bin:/bin", HOME: dir },
      execTool: async ({ argv }) => {
        if (argv[0] === "open") {
          return { code: 0, stdout: "✓ Opened tuios session for 'h'\n", stderr: "" };
        }
        return { code: 0, stdout: "✓ Renamed 1 tuios target\n", stderr: "" };
      },
    });
    expect(tuiosRes.exitCode).toBe(0);
    expect(tuiosRes.results.map((r) => r.status)).toEqual(["same", "same"]);

    writeFileSync(
      legacyBaselineFile,
      JSON.stringify({ version: 1, cases: saved.cases }),
      "utf8",
    );
    await expect(
      runParity({
        mux: "tuios",
        baseline: legacyBaselineFile,
        cases: testCases,
        driver: createTestDriver("tuios"),
        laneEntry: { path: laneEntryPath, exists: true },
        sourceEnv: { PATH: "/usr/bin:/bin", HOME: dir },
        execTool: async () => ({ code: 0, stdout: "", stderr: "" }),
      }),
    ).rejects.toThrow(/--write-baseline/);

    writeFileSync(
      workrexBaselineFile,
      JSON.stringify({ version: 1, tool: "workrex", mux: "rex", cases: saved.cases }),
      "utf8",
    );
    const wxCompared = await runParity({
      mux: "tuios",
      baseline: workrexBaselineFile,
      cases: testCases,
      driver: createTestDriver("tuios"),
      laneEntry: { path: laneEntryPath, exists: true },
      sourceEnv: { PATH: "/usr/bin:/bin", HOME: dir },
      execTool: async ({ argv }) => {
        if (argv[0] === "open") {
          return { code: 0, stdout: "✓ Opened tuios session for 'h'\n", stderr: "" };
        }
        return { code: 0, stdout: "✓ Renamed 1 tuios target\n", stderr: "" };
      },
    });
    expect(wxCompared.exitCode).toBe(1);
    expect(wxCompared.results.map((r) => r.status)).toEqual(["differs", "differs"]);
  });
});

describe("OS-scoped expectedDifference (#396)", () => {
  const winReason =
    "On a Windows host, `lane rename` refuses with exit code 1 before changing anything when the lane's session or any of its extra windows is alive";

  test("validateCase accepts OS-scoped expectedDifference and rejects malformed shapes", () => {
    expect(() =>
      validateCase({
        name: "os-scoped-valid",
        command: "rename",
        setup: [],
        argv: ["rename", "{prefix}-a", "{prefix}-b"],
        compare: ["exit"],
        expectedDifference: { os: "win32", reason: winReason },
      }),
    ).not.toThrow();

    expect(() =>
      validateCase({
        name: "os-scoped-bad-os",
        command: "rename",
        setup: [],
        argv: ["rename", "{prefix}-a", "{prefix}-b"],
        compare: ["exit"],
        expectedDifference: { os: "solaris", reason: winReason },
      }),
    ).toThrow(ParityRefusalError);

    expect(() =>
      validateCase({
        name: "os-scoped-empty-reason",
        command: "rename",
        setup: [],
        argv: ["rename", "{prefix}-a", "{prefix}-b"],
        compare: ["exit"],
        expectedDifference: { os: "win32", reason: "   " },
      }),
    ).toThrow(ParityRefusalError);

    expect(() =>
      validateCase({
        name: "os-scoped-extra-key",
        command: "rename",
        setup: [],
        argv: ["rename", "{prefix}-a", "{prefix}-b"],
        compare: ["exit"],
        expectedDifference: { os: "win32", reason: winReason, extra: true },
      }),
    ).toThrow(ParityRefusalError);
  });

  test("Windows-only expectedDifference marks rename-with-live-session as expected-difference on win32 and differs on linux/darwin", () => {
    const parityCase = {
      name: "rename-with-live-session",
      command: "rename",
      setup: [],
      argv: ["rename", "{prefix}-live", "{prefix}-live-renamed"],
      compare: ["exit", "stdout"],
      expectedDifference: { os: "win32", reason: winReason },
    };
    const left = { exit: 0, stdout: "✓ Renamed 1 Rex target\n" };
    const right = { exit: 1, stdout: "" };

    const winRes = compareFacts(parityCase, left, right, { platform: "win32" });
    expect(winRes.status).toBe("expected-difference");
    expect(winRes.reason).toBe(winReason);

    expect(compareFacts(parityCase, left, right, { platform: "linux" }).status).toBe("differs");
    expect(compareFacts(parityCase, left, right, { platform: "darwin" }).status).toBe("differs");
  });

  test("runParity exits 0 with expected-difference on win32 and exits 1 with differs on linux for Windows-only expectedDifference", async () => {
    const dir = makeTempDir("lp-396-win-");
    const laneEntryPath = join(dir, "lane.mjs");
    writeFileSync(laneEntryPath, "// fake lane\n");
    const baselineFile = join(dir, "wx-baseline.json");
    writeFileSync(
      baselineFile,
      JSON.stringify({
        version: 1,
        tool: "workrex",
        mux: "rex",
        cases: {
          "rename-with-live-session": { exit: 0, stdout: "✓ Renamed 1 Rex target\n" },
        },
      }),
      "utf8",
    );
    const renameWinCase = [
      {
        name: "rename-with-live-session",
        command: "rename",
        setup: [],
        argv: ["rename", "{prefix}-live", "{prefix}-live-renamed"],
        compare: ["exit", "stdout"],
        expectedDifference: { os: "win32", reason: winReason },
      },
    ];

    const winRun = await runParity({
      mux: "rex",
      baseline: baselineFile,
      platform: "win32",
      cases: renameWinCase,
      laneEntry: { path: laneEntryPath, exists: true },
      rex: createFakeRex(),
      execTool: async () => ({ code: 1, stdout: "", stderr: "cannot rename while session is alive" }),
    });
    expect(winRun.exitCode).toBe(0);
    expect(winRun.results[0].status).toBe("expected-difference");
    expect(winRun.results[0].reason).toBe(winReason);

    const linuxRun = await runParity({
      mux: "rex",
      baseline: baselineFile,
      platform: "linux",
      cases: renameWinCase,
      laneEntry: { path: laneEntryPath, exists: true },
      rex: createFakeRex(),
      execTool: async () => ({ code: 1, stdout: "", stderr: "cannot rename while session is alive" }),
    });
    expect(linuxRun.exitCode).toBe(1);
    expect(linuxRun.results[0].status).toBe("differs");
  });

  test("only rename-with-live-session declares an OS-scoped expectedDifference across all loaded parity cases", async () => {
    const allCases = await loadCases(join(import.meta.dir, "..", "tools", "lane-parity", "cases"));
    const osScoped = allCases.filter(
      (c) => c.expectedDifference && typeof c.expectedDifference === "object",
    );
    expect(osScoped.map((c) => c.name)).toEqual(["rename-with-live-session"]);
    expect(osScoped[0].expectedDifference).toEqual({
      os: "win32",
      reason: winReason,
    });
  });
});
