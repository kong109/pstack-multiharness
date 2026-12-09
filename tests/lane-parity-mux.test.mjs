import { describe, expect, test } from "bun:test";
import { createDriverSessionAdapter, injectMuxFlag } from "../tools/lane-parity/mux.mjs";

function encodeRef(prefix, payload) {
  return `${prefix}${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}`;
}

function makeFakeDriver(refByLabel, { aliveRefs = null, statsByRef = {}, exec = null } = {}) {
  const closed = [];
  const driver = {
    closed,
    async find(_host, label) {
      return Object.hasOwn(refByLabel, label) ? refByLabel[label] : null;
    },
    async alive(ref) {
      if (aliveRefs === null) return true;
      return aliveRefs.has(ref);
    },
    async sessionStats(ref) {
      return statsByRef[ref] ?? null;
    },
    async close(ref) {
      closed.push(ref);
    },
  };
  if (typeof exec === "function") {
    driver.exec = exec;
  }
  return driver;
}

describe("createDriverSessionAdapter.collectSessions deduplication", () => {
  test("tmux: deduplicates parent session ref and child window ref sharing the same pane/epoch", async () => {
    const prefix = "lp-295";
    const parentLabel = `${prefix}-parent`;
    const childLabel = `wr-${prefix}-child`;
    const parentRef = "tmux:session:$4:%12:1234-567890";
    const childRef = "tmux:window:@9:%12:1234-567890";

    const driver = makeFakeDriver({
      [parentLabel]: parentRef,
      [childLabel]: childRef,
    });
    const adapter = createDriverSessionAdapter({
      mux: "tmux",
      driver,
      runPrefix: prefix,
    });

    const collected = await adapter.collectSessions(
      { ref: "tmux:session:$0:%0:1234-567890" },
      prefix,
      [parentLabel, childLabel],
    );

    expect(collected).toEqual([
      { kind: "session", label: parentLabel, windowCount: 1, blockCount: 1 },
    ]);
  });

  test("tmux: prefers parent session descriptor even when child window candidate is listed first", async () => {
    const prefix = "lp-295";
    const parentLabel = `${prefix}-parent`;
    const childLabel = `wr-${prefix}-child`;
    const parentRef = "tmux:session:$4:%12:1234-567890";
    const childRef = "tmux:window:@9:%12:1234-567890";

    const driver = makeFakeDriver({
      [childLabel]: childRef,
      [parentLabel]: parentRef,
    });
    const adapter = createDriverSessionAdapter({
      mux: "tmux",
      driver,
      runPrefix: prefix,
    });

    const collected = await adapter.collectSessions(
      { ref: "tmux:session:$0:%0:1234-567890" },
      prefix,
      [childLabel, parentLabel],
    );

    expect(collected).toEqual([
      { kind: "session", label: parentLabel, windowCount: 1, blockCount: 1 },
    ]);
  });

  test("tmux: preserves distinct sessions, distinct windows, and distinct panes", async () => {
    const prefix = "lp-295";
    const driver = makeFakeDriver({
      [`${prefix}-sess-a`]: "tmux:session:$1:%1:1234-567890",
      [`${prefix}-sess-b`]: "tmux:session:$2:%2:1234-567890",
      [`wr-${prefix}-win-1`]: "tmux:window:@3:%3:1234-567890",
      [`wr-${prefix}-win-2`]: "tmux:window:@4:%4:1234-567890",
    });
    const adapter = createDriverSessionAdapter({
      mux: "tmux",
      driver,
      runPrefix: prefix,
    });

    const collected = await adapter.collectSessions(
      { ref: "tmux:session:$0:%0:1234-567890" },
      prefix,
      [`${prefix}-sess-a`, `${prefix}-sess-b`, `wr-${prefix}-win-1`, `wr-${prefix}-win-2`],
    );

    expect(collected).toEqual([
      { kind: "session", label: `${prefix}-sess-a`, windowCount: 1, blockCount: 1 },
      { kind: "session", label: `${prefix}-sess-b`, windowCount: 1, blockCount: 1 },
      { kind: "session", label: `wr-${prefix}-win-1`, windowCount: 1, blockCount: 1 },
      { kind: "session", label: `wr-${prefix}-win-2`, windowCount: 1, blockCount: 1 },
    ]);
  });

  test("tmux: excludes caller session pane even when resolved as window ref, while keeping new child window", async () => {
    const prefix = "lp-295";
    const driver = makeFakeDriver({
      [`${prefix}-caller-win`]: "tmux:window:@0:%0:1234-567890",
      [`wr-${prefix}-child-win`]: "tmux:window:@5:%5:1234-567890",
    });
    const adapter = createDriverSessionAdapter({
      mux: "tmux",
      driver,
      runPrefix: prefix,
    });

    const collected = await adapter.collectSessions(
      { ref: "tmux:session:$0:%0:1234-567890" },
      prefix,
      [`${prefix}-caller-win`, `wr-${prefix}-child-win`],
    );

    expect(collected).toEqual([
      { kind: "session", label: `wr-${prefix}-child-win`, windowCount: 1, blockCount: 1 },
    ]);
  });

  test("tmux: prefers window ref over pane ref when both target the same pane", async () => {
    const prefix = "lp-295";
    const driver = makeFakeDriver({
      [`${prefix}-pane`]: "tmux:pane:%7:%7:1234-567890",
      [`wr-${prefix}-win`]: "tmux:window:@7:%7:1234-567890",
    });
    const adapter = createDriverSessionAdapter({
      mux: "tmux",
      driver,
      runPrefix: prefix,
    });

    const collected = await adapter.collectSessions(
      { ref: "tmux:session:$0:%0:1234-567890" },
      prefix,
      [`${prefix}-pane`, `wr-${prefix}-win`],
    );

    expect(collected).toEqual([
      { kind: "session", label: `wr-${prefix}-win`, windowCount: 1, blockCount: 1 },
    ]);
  });

  test("herdr: deduplicates parent workspace session and child tab window while keeping caller windows", async () => {
    const prefix = "lp-295";
    const callerRef = encodeRef("herdr:1:", {
      v: 1,
      kind: "session",
      host: null,
      workspaceId: "ws-caller",
      tabId: "tab-0",
      paneId: "pane-0",
    });
    const callerChildRef = encodeRef("herdr:1:", {
      v: 1,
      kind: "window",
      host: null,
      workspaceId: "ws-caller",
      tabId: "tab-1",
      paneId: "pane-1",
    });
    const parentRef = encodeRef("herdr:1:", {
      v: 1,
      kind: "session",
      host: null,
      workspaceId: "ws-parent",
      tabId: "tab-10",
      paneId: "pane-10",
    });
    const parentChildSamePaneRef = encodeRef("herdr:1:", {
      v: 1,
      kind: "window",
      host: null,
      workspaceId: "ws-parent",
      tabId: "tab-10",
      paneId: "pane-10",
    });
    const parentChildOtherTabRef = encodeRef("herdr:1:", {
      v: 1,
      kind: "window",
      host: null,
      workspaceId: "ws-parent",
      tabId: "tab-11",
      paneId: "pane-11",
    });

    const driver = makeFakeDriver({
      [`wr-${prefix}-child-1`]: parentChildSamePaneRef,
      [`wr-${prefix}-child-2`]: parentChildOtherTabRef,
      [`${prefix}-parent`]: parentRef,
      [`wr-${prefix}-in-caller`]: callerChildRef,
    });
    const adapter = createDriverSessionAdapter({
      mux: "herdr",
      driver,
      runPrefix: prefix,
    });

    const collected = await adapter.collectSessions(
      { ref: callerRef },
      prefix,
      [
        `wr-${prefix}-child-1`,
        `wr-${prefix}-child-2`,
        `${prefix}-parent`,
        `wr-${prefix}-in-caller`,
      ],
    );

    expect(collected).toEqual([
      { kind: "session", label: `${prefix}-parent`, windowCount: 1, blockCount: 1 },
      { kind: "session", label: `wr-${prefix}-in-caller`, windowCount: 1, blockCount: 1 },
    ]);
  });

  test("tuios: deduplicates parent session and child window while keeping caller windows", async () => {
    const prefix = "lp-295";
    const callerRef = encodeRef("tuios:1:", {
      v: 1,
      kind: "session",
      host: null,
      session: "slot-caller",
      windowId: "w-0",
      workspace: 1,
    });
    const callerChildRef = encodeRef("tuios:1:", {
      v: 1,
      kind: "window",
      host: null,
      session: "slot-caller",
      windowId: "w-1",
      workspace: 2,
    });
    const parentRef = encodeRef("tuios:1:", {
      v: 1,
      kind: "session",
      host: null,
      session: `${prefix}-parent`,
      windowId: "w-10",
      workspace: 1,
    });
    const parentChildRef = encodeRef("tuios:1:", {
      v: 1,
      kind: "window",
      host: null,
      session: `${prefix}-parent`,
      windowId: "w-10",
      workspace: 1,
    });

    const driver = makeFakeDriver({
      [`wr-${prefix}-child`]: parentChildRef,
      [`${prefix}-parent`]: parentRef,
      [`wr-${prefix}-in-caller`]: callerChildRef,
    });
    const adapter = createDriverSessionAdapter({
      mux: "tuios",
      driver,
      runPrefix: prefix,
    });

    const collected = await adapter.collectSessions(
      { ref: callerRef },
      prefix,
      [`wr-${prefix}-child`, `${prefix}-parent`, `wr-${prefix}-in-caller`],
    );

    expect(collected).toEqual([
      { kind: "session", label: `${prefix}-parent`, windowCount: 1, blockCount: 1 },
      { kind: "session", label: `wr-${prefix}-in-caller`, windowCount: 1, blockCount: 1 },
    ]);
  });

  test("preserves prefix guard and ignores candidates outside runPrefix", async () => {
    const prefix = "lp-295";
    const driver = makeFakeDriver({
      "unrelated-session": "tmux:session:$9:%99:1234-567890",
      [`${prefix}-valid`]: "tmux:session:$4:%12:1234-567890",
    });
    const adapter = createDriverSessionAdapter({
      mux: "tmux",
      driver,
      runPrefix: prefix,
    });

    const collected = await adapter.collectSessions(
      { ref: "tmux:session:$0:%0:1234-567890" },
      prefix,
      ["unrelated-session", `${prefix}-valid`],
    );

    expect(collected).toEqual([
      { kind: "session", label: `${prefix}-valid`, windowCount: 1, blockCount: 1 },
    ]);
  });

  test("preserves exact-ref deduplication for opaque refs", async () => {
    const prefix = "lp-295";
    const driver = makeFakeDriver({
      [`${prefix}-a`]: "opaque-ref-1",
      [`wr-${prefix}-a`]: "opaque-ref-1",
      [`${prefix}-b`]: "opaque-ref-2",
    });
    const adapter = createDriverSessionAdapter({
      mux: "tmux",
      driver,
      runPrefix: prefix,
    });

    const collected = await adapter.collectSessions(
      { ref: "opaque-caller" },
      prefix,
      [`${prefix}-a`, `wr-${prefix}-a`, `${prefix}-b`],
    );

    expect(collected).toEqual([
      { kind: "session", label: `${prefix}-a`, windowCount: 1, blockCount: 1 },
      { kind: "session", label: `${prefix}-b`, windowCount: 1, blockCount: 1 },
    ]);
  });

  test("queries sessionStats on the winning session-level ref after deduplication", async () => {
    const prefix = "lp-295";
    const parentRef = "tmux:session:$4:%12:1234-567890";
    const childRef = "tmux:window:@9:%12:1234-567890";
    const driver = makeFakeDriver(
      {
        [`wr-${prefix}-child`]: childRef,
        [`${prefix}-parent`]: parentRef,
      },
      {
        statsByRef: {
          [parentRef]: { kind: "session", windowCount: 2, blockCount: 3 },
          [childRef]: { kind: "window", windowCount: 1, blockCount: 1 },
        },
      },
    );
    const adapter = createDriverSessionAdapter({
      mux: "tmux",
      driver,
      runPrefix: prefix,
    });

    const collected = await adapter.collectSessions(
      { ref: "tmux:session:$0:%0:1234-567890" },
      prefix,
      [`wr-${prefix}-child`, `${prefix}-parent`],
    );

    expect(collected).toEqual([
      { kind: "session", label: `${prefix}-parent`, windowCount: 2, blockCount: 3 },
    ]);
  });

  test("tmux: deduplicates inactive and detached child windows in the same parent session via tmux topology", async () => {
    const prefix = "lp-295";
    const epoch = "1234-567890";
    const driver = makeFakeDriver(
      {
        [`${prefix}-parent`]: `tmux:session:$4:%10:${epoch}`,
        [`wr-${prefix}-child1`]: `tmux:window:@10:%10:${epoch}`,
        [`wr-${prefix}-child2`]: `tmux:window:@11:%11:${epoch}`,
        [`${prefix}-preexisting`]: `tmux:session:$5:%20:${epoch}`,
        [`wr-${prefix}-detached`]: `tmux:window:@21:%21:${epoch}`,
      },
      {
        exec: async (_host, argv) => {
          if (argv[0] === "tmux" && argv[1] === "list-panes") {
            return {
              code: 0,
              stdout: [
                `${epoch}\t$0\t@0\t%0`,
                `${epoch}\t$4\t@10\t%10`,
                `${epoch}\t$4\t@11\t%11`,
                `${epoch}\t$5\t@20\t%20`,
                `${epoch}\t$5\t@21\t%21`,
              ].join("\n"),
              stderr: "",
            };
          }
          return { code: 1, stdout: "", stderr: "" };
        },
      },
    );
    const adapter = createDriverSessionAdapter({
      mux: "tmux",
      driver,
      runPrefix: prefix,
      muxServerEnv: { TMUX: "/tmp/tmux-test.sock,1234,0" },
    });

    const collected = await adapter.collectSessions(
      { ref: `tmux:session:$0:%0:${epoch}`, label: prefix },
      prefix,
      [
        `${prefix}-parent`,
        `wr-${prefix}-child1`,
        `wr-${prefix}-child2`,
        `${prefix}-preexisting`,
        `wr-${prefix}-detached`,
      ],
    );

    expect(collected).toEqual([
      { kind: "session", label: `${prefix}-parent`, windowCount: 2, blockCount: 2 },
      { kind: "session", label: `${prefix}-preexisting`, windowCount: 2, blockCount: 2 },
    ]);
  });

  test("tmux: preserves focused new window in caller session when runPrefix is in candidateNames", async () => {
    const prefix = "lp-295";
    const epoch = "1234-567890";
    const driver = makeFakeDriver({
      [prefix]: `tmux:session:$0:%1:${epoch}`,
      [`wr-${prefix}-child`]: `tmux:window:@1:%1:${epoch}`,
    });
    const adapter = createDriverSessionAdapter({
      mux: "tmux",
      driver,
      runPrefix: prefix,
    });

    const collected = await adapter.collectSessions(
      { ref: `tmux:session:$0:%0:${epoch}`, label: prefix },
      prefix,
      [prefix, `wr-${prefix}-child`],
    );

    expect(collected).toEqual([
      { kind: "session", label: `wr-${prefix}-child`, windowCount: 1, blockCount: 1 },
    ]);
  });

  test("herdr: preserves focused new window in caller session when runPrefix is in candidateNames", async () => {
    const prefix = "lp-295";
    const callerInitialRef = encodeRef("herdr:1:", {
      v: 1,
      kind: "session",
      host: null,
      workspaceId: "ws-caller",
      tabId: "tab-0",
      paneId: "pane-0",
    });
    const callerFocusedRef = encodeRef("herdr:1:", {
      v: 1,
      kind: "session",
      host: null,
      workspaceId: "ws-caller",
      tabId: "tab-1",
      paneId: "pane-1",
    });
    const childWindowRef = encodeRef("herdr:1:", {
      v: 1,
      kind: "window",
      host: null,
      workspaceId: "ws-caller",
      tabId: "tab-1",
      paneId: "pane-1",
    });

    const driver = makeFakeDriver({
      [prefix]: callerFocusedRef,
      [`wr-${prefix}-child`]: childWindowRef,
    });
    const adapter = createDriverSessionAdapter({
      mux: "herdr",
      driver,
      runPrefix: prefix,
    });

    const collected = await adapter.collectSessions(
      { ref: callerInitialRef, label: prefix },
      prefix,
      [prefix, `wr-${prefix}-child`],
    );

    expect(collected).toEqual([
      { kind: "session", label: `wr-${prefix}-child`, windowCount: 1, blockCount: 1 },
    ]);
  });

  test("tuios: preserves focused new window in caller session when runPrefix is in candidateNames", async () => {
    const prefix = "lp-295";
    const callerInitialRef = encodeRef("tuios:1:", {
      v: 1,
      kind: "session",
      host: null,
      session: prefix,
      windowId: "w-0",
      workspace: 1,
    });
    const callerFocusedRef = encodeRef("tuios:1:", {
      v: 1,
      kind: "session",
      host: null,
      session: prefix,
      windowId: "w-1",
      workspace: 2,
    });
    const childWindowRef = encodeRef("tuios:1:", {
      v: 1,
      kind: "window",
      host: null,
      session: prefix,
      windowId: "w-1",
      workspace: 2,
    });

    const driver = makeFakeDriver({
      [prefix]: callerFocusedRef,
      [`wr-${prefix}-child`]: childWindowRef,
    });
    const adapter = createDriverSessionAdapter({
      mux: "tuios",
      driver,
      runPrefix: prefix,
    });

    const collected = await adapter.collectSessions(
      { ref: callerInitialRef, label: prefix },
      prefix,
      [prefix, `wr-${prefix}-child`],
    );

    expect(collected).toEqual([
      { kind: "session", label: `wr-${prefix}-child`, windowCount: 1, blockCount: 1 },
    ]);
  });

  test("tmux: preserves grouped sessions with distinct session IDs sharing a pane while deduplicating child window", async () => {
    const prefix = "lp-295";
    const epoch = "1234-567890";
    const driver = makeFakeDriver({
      [`${prefix}-a`]: `tmux:session:$2:%4:${epoch}`,
      [`${prefix}-b`]: `tmux:session:$3:%4:${epoch}`,
      [`wr-${prefix}-shared-win`]: `tmux:window:@4:%4:${epoch}`,
    });
    const adapter = createDriverSessionAdapter({
      mux: "tmux",
      driver,
      runPrefix: prefix,
    });

    const collected = await adapter.collectSessions(
      { ref: `tmux:session:$0:%0:${epoch}`, label: prefix },
      prefix,
      [`${prefix}-a`, `${prefix}-b`, `wr-${prefix}-shared-win`],
    );

    expect(collected).toEqual([
      { kind: "session", label: `${prefix}-a`, windowCount: 1, blockCount: 1 },
      { kind: "session", label: `${prefix}-b`, windowCount: 1, blockCount: 1 },
    ]);
  });

  test("tmux: skips tmux list-panes exec when neither muxServerEnv.TMUX nor sourceEnv.TMUX is set", async () => {
    const prefix = "lp-295";
    const epoch = "1234-567890";
    let execCalls = 0;
    const driver = makeFakeDriver(
      {
        [`${prefix}-parent`]: `tmux:session:$4:%12:${epoch}`,
        [`wr-${prefix}-child`]: `tmux:window:@9:%12:${epoch}`,
      },
      {
        exec: async () => {
          execCalls += 1;
          return { code: 0, stdout: "", stderr: "" };
        },
      },
    );
    const adapter = createDriverSessionAdapter({
      mux: "tmux",
      driver,
      runPrefix: prefix,
      muxServerEnv: {},
      sourceEnv: {},
    });

    const collected = await adapter.collectSessions(
      { ref: `tmux:session:$0:%0:${epoch}`, label: prefix },
      prefix,
      [`${prefix}-parent`, `wr-${prefix}-child`],
    );

    expect(execCalls).toBe(0);
    expect(collected).toEqual([
      { kind: "session", label: `${prefix}-parent`, windowCount: 1, blockCount: 1 },
    ]);
  });

  test("tmux: keeps distinct session reusing caller label when sessionKey differs and keeps grouped peer sharing caller pane", async () => {
    const prefix = "lp-295";
    const epoch = "1234-567890";
    const driver = makeFakeDriver({
      [prefix]: `tmux:session:$5:%5:${epoch}`,
      [`${prefix}-grouped-peer`]: `tmux:session:$6:%0:${epoch}`,
      [`wr-${prefix}-caller-init`]: `tmux:window:@0:%0:${epoch}`,
    });
    const adapter = createDriverSessionAdapter({
      mux: "tmux",
      driver,
      runPrefix: prefix,
    });

    const collected = await adapter.collectSessions(
      { ref: `tmux:session:$0:%0:${epoch}`, label: prefix },
      prefix,
      [prefix, `${prefix}-grouped-peer`, `wr-${prefix}-caller-init`],
    );

    expect(collected).toEqual([
      { kind: "session", label: prefix, windowCount: 1, blockCount: 1 },
      { kind: "session", label: `${prefix}-grouped-peer`, windowCount: 1, blockCount: 1 },
    ]);
  });
});

describe("injectMuxFlag", () => {
  test("leaves remote doctor, gc, and pull unchanged without mutating input", () => {
    const doctor = ["remote", "doctor", "host-a"];
    const gc = ["remote", "gc", "--dry-run", "host-a"];
    const pull = ["remote", "pull", "lp-1"];

    expect(injectMuxFlag(doctor, "tmux")).toEqual(["remote", "doctor", "host-a"]);
    expect(injectMuxFlag(gc, "herdr")).toEqual(["remote", "gc", "--dry-run", "host-a"]);
    expect(injectMuxFlag(pull, "tuios")).toEqual(["remote", "pull", "lp-1"]);
    expect(doctor).toEqual(["remote", "doctor", "host-a"]);
    expect(gc).toEqual(["remote", "gc", "--dry-run", "host-a"]);
    expect(pull).toEqual(["remote", "pull", "lp-1"]);
  });

  test("continues injecting --mux into add, open, and worktrees while respecting existing --mux and --", () => {
    expect(injectMuxFlag(["add", "--background", "lp-1"], "tmux")).toEqual([
      "add",
      "--mux",
      "tmux",
      "--background",
      "lp-1",
    ]);
    expect(injectMuxFlag(["open", "lp-1"], "tuios")).toEqual(["open", "--mux", "tuios", "lp-1"]);
    expect(injectMuxFlag(["worktrees", "--prune"], "herdr")).toEqual([
      "worktrees",
      "--mux",
      "herdr",
      "--prune",
    ]);
    expect(injectMuxFlag(["add", "--mux", "rex", "lp-1"], "tmux")).toEqual([
      "add",
      "--mux",
      "rex",
      "lp-1",
    ]);
    expect(injectMuxFlag(["add", "--mux=rex", "lp-1"], "tmux")).toEqual([
      "add",
      "--mux=rex",
      "lp-1",
    ]);
    expect(injectMuxFlag(["add", "lp-1", "--", "--mux", "rex"], "tmux")).toEqual([
      "add",
      "--mux",
      "tmux",
      "lp-1",
      "--",
      "--mux",
      "rex",
    ]);
  });
});
