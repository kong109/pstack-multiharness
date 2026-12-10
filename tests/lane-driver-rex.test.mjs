import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

import { assertDriver, conformance, formatNodeRun } from "../plugins/pstack/skills/lane/scripts/lib/drivers/contract.mjs";
import { loadDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/index.mjs";
import {
  buildStatusObservation,
  buildWindowLayout,
  createDriver,
  decodeRef,
  encodeRef,
  formatRexRemotePath,
  groupedSessionLabel,
  REPORTED_AGENT_KINDS,
  rexArgs,
  selectProgramStatus,
  translateKey,
  wrapForNonPosixShell,
  wrapPosixLoginExec,
} from "../plugins/pstack/skills/lane/scripts/lib/drivers/rex.mjs";
import { LaneError } from "../plugins/pstack/skills/lane/scripts/lib/errors.mjs";

const EXEC_START = "__LANE_EXEC_START__";
const EXEC_END = "__LANE_EXEC_END__";

/**
 * @param {{ code?: number | null, stdout?: string, stderr?: string, timedOut?: boolean, spawnError?: string | null }} payload
 * @param {{ wrapWidth?: number, banner?: string }} [opts]
 * @returns {string}
 */
function frameExecOutput(payload, opts = {}) {
  const encoded = Buffer.from(
    JSON.stringify({
      code: payload.code ?? 0,
      signal: null,
      stdout: Buffer.from(payload.stdout ?? "", "utf8").toString("base64"),
      stderr: Buffer.from(payload.stderr ?? "", "utf8").toString("base64"),
      timedOut: Boolean(payload.timedOut),
      spawnError: payload.spawnError ?? null,
    }),
    "utf8",
  ).toString("base64");

  let body = encoded;
  if (opts.wrapWidth && opts.wrapWidth > 0) {
    const chunks = [];
    for (let i = 0; i < encoded.length; i += opts.wrapWidth) {
      chunks.push(encoded.slice(i, i + opts.wrapWidth));
    }
    body = chunks.join("\n");
  }
  const prefix = opts.banner ? `${opts.banner}\n` : "";
  return `${prefix}${EXEC_START}${body}${EXEC_END}\n`;
}

/**
 * @param {(args: string[], opts: any) => any} handler
 */
function createFakeTransport(handler) {
  /** @type {Array<{ args: string[], opts: any }>} */
  const calls = [];
  /** @type {Array<{ args: string[], opts: any, emitLine: (line: string) => void, emitClose: (code?: number, stderr?: string) => void, killed: boolean }>} */
  const streams = [];

  const transport = {
    async run(args, opts = {}) {
      calls.push({ args: [...args], opts });
      const res = await handler(args, opts);
      return {
        code: res?.code ?? 0,
        stdout: res?.stdout ?? "",
        stderr: res?.stderr ?? "",
        timedOut: Boolean(res?.timedOut),
        ...(res?.spawnError ? { spawnError: res.spawnError } : {}),
      };
    },
    spawnStream(args, opts = {}) {
      /** @type {Array<(line: string) => void>} */
      const lineListeners = [];
      /** @type {Array<(code: number, stderr: string) => void>} */
      const closeListeners = [];
      const record = {
        args: [...args],
        opts,
        killed: false,
        emitLine(line) {
          for (const fn of [...lineListeners]) fn(line);
        },
        emitClose(code = 0, stderr = "") {
          for (const fn of [...closeListeners]) fn(code, stderr);
        },
      };
      streams.push(record);
      return {
        onLine(fn) {
          lineListeners.push(fn);
        },
        onClose(fn) {
          closeListeners.push(fn);
        },
        kill() {
          record.killed = true;
        },
      };
    },
  };

  return { transport, calls, streams };
}

/**
 * @param {string[]} args
 */
function stripHostPrefix(args) {
  let idx = 0;
  if (args[idx] === "--autostart=false") idx += 1;
  if (args[idx] === "-S") idx += 2;
  return args.slice(idx);
}

describe("Rex driver pure helpers & contract shape", () => {
  test("createDriver() and loadDriver('rex') satisfy assertDriver", async () => {
    const direct = createDriver();
    assertDriver(direct);
    expect(direct.id).toBe("rex");

    const loaded = await loadDriver("rex");
    assertDriver(loaded);
    expect(loaded.id).toBe("rex");
  });

  test("encodeRef and decodeRef roundtrip and reject malformed refs", () => {
    const ref = {
      v: 1,
      kind: "window",
      host: "linux-box",
      sessionId: "session:aaa",
      windowId: "window:bbb",
      blockId: "block:ccc",
    };
    const encoded = encodeRef(ref);
    expect(encoded.startsWith("rex:1:")).toBe(true);
    expect(decodeRef(encoded)).toEqual(ref);

    const localRef = {
      v: 1,
      kind: "session",
      host: null,
      sessionId: "session:111",
      windowId: null,
      blockId: null,
    };
    expect(decodeRef(encodeRef(localRef))).toEqual(localRef);

    for (const blockIds of [null, "block:ccc", [""], ["block:ccc", 7]]) {
      const malformed = { ...ref, blockIds };
      expect(() => encodeRef(malformed)).toThrow(LaneError);
      const wire = `rex:1:${Buffer.from(JSON.stringify(malformed)).toString("base64url")}`;
      expect(() => decodeRef(wire)).toThrow(LaneError);
    }

    for (const bad of [
      "",
      null,
      undefined,
      123,
      "tmux:1:abc",
      "rex:1:",
      "rex:1:!!!not-base64!!!",
      `rex:1:${Buffer.from("not-json").toString("base64url")}`,
      `rex:1:${Buffer.from(JSON.stringify({ v: 2, kind: "window", host: null, sessionId: "s", windowId: null, blockId: null })).toString("base64url")}`,
      `rex:1:${Buffer.from(JSON.stringify({ v: 1, kind: "bad", host: null, sessionId: "s", windowId: null, blockId: null })).toString("base64url")}`,
      `rex:1:${Buffer.from(JSON.stringify({ v: 1, kind: "pane", host: null, sessionId: "", windowId: null, blockId: "b" })).toString("base64url")}`,
    ]) {
      expect(() => decodeRef(bad)).toThrow(LaneError);
    }
  });

  test("every session-accepting method rejects malformed session references with LaneError", async () => {
    const { transport } = createFakeTransport(() => ({ code: 0, stdout: "{}" }));
    const driver = createDriver({ transport, env: {} });
    const bad = "not-a-rex-ref";

    await expect(driver.send(bad, "hi", { submit: true, paste: false })).rejects.toThrow(LaneError);
    await expect(driver.keys(bad, ["Enter"])).rejects.toThrow(LaneError);
    await expect(driver.capture(bad, {})).rejects.toThrow(LaneError);
    await expect(driver.status(bad)).rejects.toThrow(LaneError);
    await expect(driver.watch(bad, () => {}, new AbortController().signal)).rejects.toThrow(LaneError);
    await expect(driver.alive(bad)).rejects.toThrow(LaneError);
    await expect(driver.rename(bad, "next")).rejects.toThrow(LaneError);
    await expect(driver.focus(bad)).rejects.toThrow(LaneError);
    await expect(driver.close(bad)).rejects.toThrow(LaneError);
    await expect(driver.isCurrent(bad)).rejects.toThrow(LaneError);
    await expect(driver.split(bad, { cwd: "/tmp", split: "horizontal" })).rejects.toThrow(LaneError);
  });

  test("rexArgs prepends --autostart=false and -S host for remote targets", () => {
    expect(rexArgs(null, ["whoami", "--json"])).toEqual(["--autostart=false", "whoami", "--json"]);
    expect(rexArgs("linux-box", ["whoami", "--json"])).toEqual([
      "--autostart=false",
      "-S",
      "linux-box",
      "whoami",
      "--json",
    ]);
  });

  test("translateKey converts tmux key names and stacked modifiers", () => {
    const cases = [
      ["Enter", "enter"],
      ["Escape", "escape"],
      ["Tab", "tab"],
      ["BTab", "shift+tab"],
      ["S-Tab", "shift+tab"],
      ["Space", "space"],
      ["BSpace", "backspace"],
      ["DC", "delete"],
      ["IC", "insert"],
      ["Up", "up"],
      ["Down", "down"],
      ["Left", "left"],
      ["Right", "right"],
      ["Home", "home"],
      ["End", "end"],
      ["PPage", "pageup"],
      ["NPage", "pagedown"],
      ["PageUp", "pageup"],
      ["PageDown", "pagedown"],
      ["PgUp", "pageup"],
      ["PgDn", "pagedown"],
      ["F1", "f1"],
      ["F12", "f12"],
      ["C-c", "ctrl+c"],
      ["C-d", "ctrl+d"],
      ["C-C", "ctrl+c"],
      ["M-x", "alt+x"],
      ["C-S-a", "ctrl+shift+a"],
      ["C-S-A", "ctrl+shift+a"],
      ["M-Left", "alt+left"],
      ["C-M-End", "ctrl+alt+end"],
      ["q", "q"],
    ];
    for (const [tmuxKey, rexKey] of cases) {
      expect(translateKey(tmuxKey)).toBe(rexKey);
    }
    expect(() => translateKey("")).toThrow(LaneError);
  });

  test("groupedSessionLabel implements source_tab naming and local collision suffix", () => {
    expect(
      groupedSessionLabel({ callerTabLabel: "", callerSessionLabel: "main", project: "alpha", isLocal: true }),
    ).toBe("alpha");
    expect(
      groupedSessionLabel({
        callerTabLabel: "Window 89abcdef",
        callerSessionLabel: "main",
        project: "alpha",
        isLocal: true,
      }),
    ).toBe("alpha");
    expect(
      groupedSessionLabel({
        callerTabLabel: "feature-tab",
        callerSessionLabel: "main",
        project: "alpha",
        isLocal: true,
      }),
    ).toBe("feature-tab");
    expect(
      groupedSessionLabel({
        callerTabLabel: "alpha",
        callerSessionLabel: "alpha",
        project: "alpha",
        isLocal: true,
      }),
    ).toBe("alpha (worktrees)");
    expect(
      groupedSessionLabel({
        callerTabLabel: "alpha",
        callerSessionLabel: "alpha",
        project: "alpha",
        isLocal: false,
      }),
    ).toBe("alpha");
  });

  test("wrapForNonPosixShell leaves POSIX/Windows shells untouched and wraps non-POSIX Unix shells", () => {
    const cmd = "FOO='bar' echo hi";
    for (const posix of ["sh", "bash", "zsh", "-zsh", "/bin/bash", "dash", "ksh", "pwsh", "powershell", "cmd", "login", "/usr/bin/login"]) {
      expect(wrapForNonPosixShell(cmd, posix)).toBe(cmd);
    }
    expect(wrapForNonPosixShell(cmd, null)).toBe(cmd);

    expect(wrapForNonPosixShell(cmd, "fish")).toBe("sh -c 'FOO=\\'bar\\' echo hi'");
    expect(wrapForNonPosixShell("echo a\\b 'c'", "fish")).toBe("sh -c 'echo a\\\\b \\'c\\''");
    expect(wrapForNonPosixShell(cmd, "/usr/bin/csh")).toBe("sh -c 'FOO='\\''bar'\\'' echo hi'");
    expect(wrapForNonPosixShell(cmd, "tcsh")).toBe("sh -c 'FOO='\\''bar'\\'' echo hi'");
    expect(wrapForNonPosixShell('echo "hi"', "nu")).toBe('sh -c "echo \\"hi\\""');
  });

  test("formatRexRemotePath formats POSIX, relative, and Windows drive paths", () => {
    expect(formatRexRemotePath("/var/tmp/file.txt")).toBe(":/var/tmp/file.txt");
    expect(formatRexRemotePath("rel/file.txt")).toBe(":rel/file.txt");
    expect(formatRexRemotePath("C:\\Users\\demo\\file.txt")).toBe(":/C:/Users/demo/file.txt");
    expect(formatRexRemotePath("D:/work/file.txt")).toBe(":/D:/work/file.txt");
  });

  test("selectProgramStatus enforces foreground ownership, urgency order, and tie-breaking", () => {
    const fg = { pid: 42, name: "claude" };
    const records = [
      { state: "blocked", updated_at: "2026-01-01T00:00:10Z", owner: { pid: 99, name: "subagent" } },
      { state: "done", updated_at: "2026-01-01T00:00:05Z", owner: { pid: 42, name: "claude" } },
      { state: "working", updated_at: "2026-01-01T00:00:02Z", owner: { pid: 42, name: "claude" } },
      { state: "error", updated_at: "2026-01-01T00:00:08Z", owner: { pid: 42, name: "claude" } },
    ];
    expect(selectProgramStatus(records, fg)?.state).toBe("working");

    const blockedAndWorking = [
      { state: "working", updated_at: "2026-01-01T00:00:09Z", owner: { pid: 42, name: "claude" } },
      { state: "blocked", updated_at: "2026-01-01T00:00:01Z", owner: { pid: 42, name: "claude" } },
    ];
    expect(selectProgramStatus(blockedAndWorking, fg)?.state).toBe("blocked");

    const namedOnly = blockedAndWorking.map((record) => ({ ...record, id: record.state }));
    expect(selectProgramStatus(namedOnly, fg)?.state).toBe("blocked");
    const foreignRoot = { state: "working", owner: { pid: 99, name: "claude" } };
    expect(selectProgramStatus([foreignRoot, ...namedOnly], fg)?.state).toBe("blocked");

    const tied = [
      { state: "working", updated_at: "2026-01-01T00:00:01Z", owner: { pid: 42, name: "claude" } },
      { state: "working", updated_at: "2026-01-01T00:00:07Z", owner: { pid: 42, name: "claude" } },
    ];
    expect(selectProgramStatus(tied, fg)?.updatedAt).toBe("2026-01-01T00:00:07Z");

    const wrongOwnerOnly = [
      { state: "working", updated_at: "2026-01-01T00:00:01Z", owner: { pid: 999, name: "other" } },
    ];
    expect(selectProgramStatus(wrongOwnerOnly, fg)).toBeNull();

    const jsonNullOwner = [
      { state: "working", updated_at: "2026-01-01T00:00:02Z", owner: { pid: null, name: null } },
    ];
    expect(selectProgramStatus(jsonNullOwner, fg)?.state).toBe("working");

    const winFg = { pid: 77, command: "C:\\Program Files\\nodejs\\node.exe" };
    const winRec = [
      { state: "blocked", updated_at: "2026-01-01T00:00:03Z", owner: { pid: 77, name: "node.exe" } },
    ];
    expect(selectProgramStatus(winRec, winFg)?.state).toBe("blocked");
  });

  test("buildWindowLayout builds nested splits with target, percentage, skipped panes, and API rev env rules", () => {
    const { layout, layoutOrder } = buildWindowLayout(
      [
        { name: "main", run: "echo 0" },
        { name: "right", run: "echo 1", split: "horizontal", percentage: 30 },
        { name: "skipped-no-split", run: "echo skip" },
        { name: "bottom-left", argv: ["/usr/bin/node", "-e", "1"], split: "vertical", target: 0, percentage: 25, env: { P: "1" } },
      ],
      { cwd: "/work", env: { BASE: "x" }, apiRevision: 31 },
    );

    expect(layoutOrder).toEqual([0, 3, 1]);
    expect(layout).toEqual({
      split: {
        direction: "horizontal",
        ratio: 0.7,
        before: {
          split: {
            direction: "vertical",
            ratio: 0.75,
            before: {
              block: {
                flavor: "com.superlogical.terminal.shell",
                label: "main",
                options: {
                  cwd: "/work",
                  env: { BASE: "x" },
                  exit: { on_completion: false },
                },
              },
            },
            after: {
              block: {
                flavor: "com.superlogical.terminal.shell",
                label: "bottom-left",
                options: {
                  cwd: "/work",
                  shell: "none",
                  login: false,
                  command: ["/usr/bin/node", "-e", "1"],
                  env: { BASE: "x", P: "1" },
                  exit: { on_completion: true },
                },
              },
            },
          },
        },
        after: {
          block: {
            flavor: "com.superlogical.terminal.shell",
            label: "right",
            options: {
              cwd: "/work",
              env: { BASE: "x" },
              exit: { on_completion: false },
            },
          },
        },
      },
    });

    const legacy = buildWindowLayout(
      [{ argv: ["node", "-v"], env: { FOO: "bar" } }],
      { cwd: "/work", apiRevision: 24 },
    );
    expect(legacy.layout).toEqual({
      block: {
        flavor: "com.superlogical.terminal.shell",
        options: {
          cwd: "/work",
          command: ["env", "FOO=bar", "node", "-v"],
          exit: { on_completion: true },
        },
      },
    });

    const fullPct = buildWindowLayout(
      [{}, { split: "horizontal", percentage: 100 }],
      { cwd: "/work", apiRevision: 31 },
    );
    expect(fullPct.layout.split.ratio).toBe(0.05);
  });

  test("reportsState returns true only for confirmed native OSC 7501 CLIs", () => {
    const driver = createDriver();
    for (const kind of ["claude", "agy", "codex", "pi"]) {
      expect(REPORTED_AGENT_KINDS.has(kind)).toBe(true);
      expect(driver.reportsState(kind)).toBe(true);
    }
    for (const kind of ["gemini", "grok", "muse", "opencode", "copilot", "omp", "unknown", ""]) {
      expect(driver.reportsState(kind)).toBe(false);
    }
  });
});

describe("Rex driver fake-transport unit tests (all 19 methods, local & remote)", () => {
  for (const host of [null, "linux-box"]) {
    const label = host === null ? "local (host=null)" : `remote (host=${host})`;
    const expectPrefix = (args) => {
      if (host === null) {
        expect(args[0]).toBe("--autostart=false");
        expect(args[1]).not.toBe("-S");
      } else {
        expect(args.slice(0, 3)).toEqual(["--autostart=false", "-S", host]);
      }
    };

    test(`${label}: available, epoch (whoami + fallback + unreachable)`, async () => {
      let mode = "ok";
      const { transport, calls } = createFakeTransport((args) => {
        const sub = stripHostPrefix(args);
        if (sub[0] === "whoami") {
          if (mode === "ok") {
            return { stdout: JSON.stringify({ instance_id: "inst-42", api_revision: 31 }) };
          }
          if (mode === "no-id") {
            return { stdout: JSON.stringify({ api_revision: 31 }) };
          }
          return { code: 4, stderr: "connecting to Rex server: no such host" };
        }
        if (sub[0] === "api" && sub[2] === "server.status") {
          return { stdout: JSON.stringify({ boot_id: "boot-99" }) };
        }
        return { code: 1, stderr: "unexpected" };
      });

      const driver = createDriver({ transport, env: {} });
      expect(await driver.available(host)).toBe(true);
      expect(await driver.epoch(host)).toBe("inst-42");

      mode = "no-id";
      expect(await driver.epoch(host)).toBe("boot-99");

      mode = "down";
      expect(await driver.available(host)).toBe(false);
      await expect(driver.epoch(host)).rejects.toThrow(LaneError);

      for (const call of calls) expectPrefix(call.args);
      expect(stripHostPrefix(calls[0].args)).toEqual(["whoami", "--json"]);
      expect(stripHostPrefix(calls[3].args)).toEqual(["api", "call", "server.status", "{}"]);
    });

    test(`${label}: exec separates stdout/stderr, handles timeout & spawnError, always closes block`, async () => {
      let execMode = "ok";
      let closedBlock = false;
      const { transport, calls } = createFakeTransport((args) => {
        const sub = stripHostPrefix(args);
        if (sub[0] === "ls") {
          return { stdout: JSON.stringify([{ session_id: "session:s1", label: "main" }]) };
        }
        if (sub[0] === "api" && sub[4] === "session.new_block") {
          return { stdout: JSON.stringify({ block_id: "block:exec1" }) };
        }
        if (sub[0] === "wait") {
          return { stdout: JSON.stringify({ exit_code: 0 }) };
        }
        if (sub[0] === "capture") {
          if (execMode === "ok") {
            return {
              stdout: frameExecOutput(
                { code: 7, stdout: "hello\nworld", stderr: "err-text" },
                { wrapWidth: 20, banner: "Last login: Mon Jan 1" },
              ),
            };
          }
          if (execMode === "timeout") {
            return {
              stdout: frameExecOutput({ code: null, stdout: "partial", stderr: "", timedOut: true }),
            };
          }
          return {
            stdout: frameExecOutput({ code: null, spawnError: "spawn nonexistent ENOENT" }),
          };
        }
        if (sub[0] === "block" && sub[1] === "close") {
          closedBlock = true;
          return { stdout: "" };
        }
        return { code: 1, stderr: `unexpected: ${sub.join(" ")}` };
      });

      const driver = createDriver({ transport, env: {}, execNodeBin: host === null ? "/usr/local/bin/node" : undefined });
      const res = await driver.exec(host, ["git", "status"], { cwd: "/repo", env: { A: "1" }, timeoutMs: 5000 });
      expect(res).toEqual({ code: 7, stdout: "hello\nworld", stderr: "err-text" });
      expect(closedBlock).toBe(true);

      const newBlockCall = calls.find((c) => stripHostPrefix(c.args)[4] === "session.new_block");
      expect(newBlockCall).toBeDefined();
      const createPayload = JSON.parse(stripHostPrefix(newBlockCall.args)[5]);
      expect(createPayload.flavor).toBe("com.superlogical.terminal.shell");
      expect(createPayload.options.exit).toEqual({ on_completion: false });
      if (host === null) {
        expect(createPayload.options.shell).toBe("none");
        expect(createPayload.options.login).toBe(false);
        expect(createPayload.options.command[0]).toBe("/usr/local/bin/node");
      } else {
        expect(createPayload.options.shell).toBeUndefined();
        expect(createPayload.options.command[0]).toBe("node");
      }

      execMode = "timeout";
      const timed = await driver.exec(host, ["sleep", "60"], { timeoutMs: 100 });
      expect(Number.isInteger(timed.code)).toBe(true);
      expect(timed.code).not.toBe(0);
      expect(timed.code).not.toBe(124);
      expect(timed.stdout).toBe("partial");

      execMode = "spawn-error";
      closedBlock = false;
      await expect(driver.exec(host, ["nonexistent"], {})).rejects.toThrow(LaneError);
      expect(closedBlock).toBe(true);

      await expect(driver.exec(host, [], {})).rejects.toThrow(LaneError);
      await expect(driver.exec(host, ["bad\0arg"], {})).rejects.toThrow(LaneError);
      for (const call of calls) expectPrefix(call.args);
    });

    test(`${label}: put copies via rex cp and creates missing parent directory on retry`, async () => {
      let cpAttempts = 0;
      const { transport, calls } = createFakeTransport((args) => {
        const sub = stripHostPrefix(args);
        if (sub[0] === "cp") {
          cpAttempts += 1;
          if (cpAttempts === 1) {
            return { code: 1, stderr: "open /missing/dir/file.txt: no such file or directory" };
          }
          return { code: 0, stdout: "" };
        }
        if (sub[0] === "api" && sub[4] === "session.new_block") {
          return { stdout: JSON.stringify({ block_id: "block:mk" }) };
        }
        if (sub[0] === "wait") return { stdout: JSON.stringify({ exit_code: 0 }) };
        if (sub[0] === "capture") return { stdout: frameExecOutput({ code: 0 }) };
        if (sub[0] === "block" && sub[1] === "close") return { code: 0 };
        return { code: 1, stderr: `unexpected: ${sub.join(" ")}` };
      });

      const driver = createDriver({
        transport,
        env: {},
        defaultSession: "session:s1",
        existsLocal: (p) => p === "/local/src.txt",
      });
      await driver.put(host, "/local/src.txt", host === null ? "/missing/dir/file.txt" : "C:\\missing\\dir\\file.txt");
      expect(cpAttempts).toBe(2);

      const cpCalls = calls.filter((c) => stripHostPrefix(c.args)[0] === "cp");
      expect(cpCalls.length).toBe(2);
      expect(stripHostPrefix(cpCalls[0].args)).toEqual([
        "cp",
        "-s",
        "session:s1",
        "--",
        "/local/src.txt",
        host === null ? ":/missing/dir/file.txt" : ":/C:/missing/dir/file.txt",
      ]);
      for (const call of calls) expectPrefix(call.args);
    });

    test(`${label}: send (type & paste), keys, capture (full & lines), rename, focus, alive, close`, async () => {
      const ref = encodeRef({
        v: 1,
        kind: "window",
        host,
        sessionId: "session:s1",
        windowId: "window:w1",
        blockId: "block:b1",
      });
      const sessRef = encodeRef({
        v: 1,
        kind: "session",
        host,
        sessionId: "session:s2",
        windowId: "window:w2",
        blockId: "block:b2",
      });
      const paneRef = encodeRef({
        v: 1,
        kind: "pane",
        host,
        sessionId: "session:s1",
        windowId: "window:w1",
        blockId: "block:b3",
      });

      const { transport, calls } = createFakeTransport((args) => {
        const sub = stripHostPrefix(args);
        if (sub[0] === "capture") {
          return { stdout: "line1\nline2\nline3\n" };
        }
        if (sub[0] === "block" && sub[1] === "inspect") {
          if (sub[4] === "block:b3") return { code: 3, stderr: "block target not found" };
          return { stdout: JSON.stringify({ block_id: sub[4] }) };
        }
        if (sub[0] === "do") {
          return { code: 1, stderr: "no client attached" };
        }
        return { code: 0, stdout: "{}" };
      });

      const driver = createDriver({ transport, env: {} });

      await driver.send(ref, "hello", { submit: true, paste: false });
      await driver.send(ref, "a\nb", { submit: true, paste: true });
      await driver.keys(ref, ["C-c", "BTab", "Enter"]);
      expect(await driver.capture(ref, {})).toBe("line1\nline2\nline3\n");
      expect(await driver.capture(ref, { lines: 2 })).toBe("line2\nline3");
      expect(await driver.capture(ref, { lines: 0 })).toBe("");
      expect(await driver.alive(ref)).toBe(true);
      expect(await driver.alive(paneRef)).toBe(false);
      await driver.rename(ref, "renamed-win");
      await driver.rename(sessRef, "renamed-sess");
      await driver.rename(paneRef, "-renamed-pane");
      await driver.focus(ref);
      await driver.focus(sessRef);
      await driver.close(paneRef);
      await driver.close(ref);
      await driver.close(sessRef);

      const stripped = calls.map((c) => stripHostPrefix(c.args));
      expect(stripped).toContainEqual(["send", "-s", "session:s1", "-b", "block:b1", "--", "hello"]);
      expect(stripped).toContainEqual(["send-key", "-s", "session:s1", "-b", "block:b1", "--", "enter"]);
      expect(stripped).toContainEqual([
        "api",
        "call",
        "-s",
        "session:s1",
        "block.event",
        JSON.stringify({ block_id: "block:b1", event: { type: "paste", payload: { text: "a\nb" } } }),
      ]);
      expect(stripped).toContainEqual(["send-key", "-s", "session:s1", "-b", "block:b1", "--", "ctrl+c", "shift+tab", "enter"]);
      expect(stripped).toContainEqual(["capture", "-s", "session:s1", "-b", "block:b1", "--trim", "--unwrap"]);
      expect(stripped).toContainEqual(["block", "inspect", "-s", "session:s1", "block:b1", "--json"]);
      expect(stripped).toContainEqual(["window", "rename", "-s", "session:s1", "--", "window:w1", "renamed-win"]);
      expect(stripped).toContainEqual(["session", "rename", "--", "session:s2", "renamed-sess"]);
      expect(stripped).toContainEqual(["block", "rename", "-s", "session:s1", "--", "block:b3", "-renamed-pane"]);
      expect(stripped).toContainEqual(["block", "focus", "-s", "session:s1", "block:b1"]);
      expect(stripped).toContainEqual(["do", "session.select", "--args", JSON.stringify({ session_id: "session:s1" })]);
      expect(stripped).toContainEqual(["block", "focus", "-s", "session:s2", "block:b2"]);
      expect(stripped).toContainEqual(["do", "session.select", "--args", JSON.stringify({ session_id: "session:s2" })]);
      expect(stripped).toContainEqual(["block", "close", "-s", "session:s1", "block:b3"]);
      expect(stripped).toContainEqual(["window", "close", "-s", "session:s1", "window:w1"]);
      expect(stripped).toContainEqual(["kill", "session:s2"]);
      for (const call of calls) expectPrefix(call.args);
    });

    test(`${label}: open (window + session + focus:false vs true + zoom + split + find + adopt)`, async () => {
      let currentBlock = null;
      let inspectedFocus = "block:p1";
      const { transport, calls } = createFakeTransport((args) => {
        const sub = stripHostPrefix(args);
        if (sub[0] === "whoami") {
          if (currentBlock !== null) {
            return { stdout: JSON.stringify({ session_id: "session:s1", window_id: "window:wnew", block_id: currentBlock }) };
          }
          return { stdout: JSON.stringify({ api_revision: 31, session_id: "session:caller", window_id: "window:caller" }) };
        }
        if (sub[0] === "ls") {
          return {
            stdout: JSON.stringify([
              { session_id: "session:s1", label: "main-sess" },
              { session_id: "session:s2", label: "other-sess" },
            ]),
          };
        }
        if (sub[0] === "api" && sub[4] === "session.new_window") {
          return { stdout: JSON.stringify({ window_id: "window:wnew", block_ids: ["block:p0", "block:p1"] }) };
        }
        if (sub[0] === "api" && sub[2] === "session.create") {
          return {
            stdout: JSON.stringify({
              session_id: "session:snew",
              initial_windows: [
                { window_id: "window:sw0", block_ids: ["block:sw0p0"] },
                { window_id: "window:sw1", block_ids: ["block:sw1p0"] },
              ],
            }),
          };
        }
        if (sub[0] === "api" && sub[4] === "session.new_split") {
          return { stdout: JSON.stringify({ anchor_id: "block:p1", block_ids: ["block:psplit"], split_ids: ["split:1"] }) };
        }
        if (sub[0] === "block" && sub[1] === "call" && sub[6] === "com.superlogical.terminal.process") {
          return { stdout: JSON.stringify({ foreground: { pid: 10, name: "fish" }, child: { pid: 10, name: "fish" } }) };
        }
        if (sub[0] === "session" && sub[1] === "inspect") {
          if (sub[2] === "session:s1") {
            return {
              stdout: JSON.stringify({
                session_id: "session:s1",
                label: "main-sess",
                active_window_id: "window:wnew",
                windows: [
                  {
                    window_id: "window:wnew",
                    label: "exact-win",
                    focused_block_id: inspectedFocus,
                    layers: [{ blocks: [{ block_id: "block:p0" }, { block_id: "block:p1" }] }],
                  },
                ],
              }),
            };
          }
          return { stdout: JSON.stringify({ session_id: sub[2], windows: [] }) };
        }
        if (sub[0] === "api" && sub[2] === "target.resolve") {
          const req = JSON.parse(sub[3]);
          const q = req.queries[0];
          if (req.scope.session === "session:s1" && q === "block:p1") {
            return {
              stdout: JSON.stringify({
                results: [{ status: "resolved", target: { kind: "block", block_id: "block:p1", window_id: "window:wnew" } }],
              }),
            };
          }
          if (req.scope.session === "session:s1" && q === "window:wnew") {
            return {
              stdout: JSON.stringify({
                results: [{ status: "resolved", target: { kind: "window", window_id: "window:wnew", focused_block_id: "block:p1" } }],
              }),
            };
          }
          return { stdout: JSON.stringify({ results: [{ status: "not_found" }] }) };
        }
        return { code: 0, stdout: "{}" };
      });

      const driver = createDriver({ transport, env: {}, defaultSession: "session:s1" });

      const winRef = await driver.open(host, {
        name: "exact-win",
        cwd: "/work",
        mode: "window",
        focus: false,
        windows: [
          {
            panes: [
              { run: "echo zero" },
              { run: "echo agent", agent: true, split: "horizontal", zoom: true },
            ],
          },
        ],
      });
      expect(decodeRef(winRef)).toEqual({
        v: 1,
        kind: "window",
        host,
        sessionId: "session:s1",
        windowId: "window:wnew",
        blockId: "block:p1",
        blockIds: ["block:p0", "block:p1"],
      });
      expect(await driver.find(host, "exact-win")).toBe(winRef);
      inspectedFocus = undefined;
      const adoptedWindow = await driver.adopt(host, "window:wnew");
      inspectedFocus = "block:p1";
      expect(adoptedWindow).toBe(winRef);
      if (host === null) {
        for (const block of ["block:p0", "block:p1"]) {
          currentBlock = block;
          const reader = createDriver({ transport, env: { REX_BLOCK: block } });
          expect(await reader.isCurrent(adoptedWindow)).toBe(true);
        }
        currentBlock = null;
      }
      const focusCallsAfterBgOpen = calls.filter((c) => {
        const sub = stripHostPrefix(c.args);
        return (sub[0] === "block" || sub[0] === "window") && sub[1] === "focus";
      });
      expect(focusCallsAfterBgOpen).toEqual([]);
      expect(calls.map((c) => stripHostPrefix(c.args))).toContainEqual([
        "send",
        "-s",
        "session:s1",
        "-b",
        "block:p1",
        "--",
        "sh -c 'echo agent'",
      ]);
      expect(calls.map((c) => stripHostPrefix(c.args))).toContainEqual([
        "block",
        "zoom",
        "-s",
        "session:s1",
        "-b",
        "block:p1",
        "--on",
      ]);

      const sessRef = await driver.open(host, {
        name: "multi-sess",
        cwd: "/work",
        mode: "session",
        focus: true,
        windows: [
          { name: "shell", panes: [{ argv: ["/bin/sh"] }] },
          { name: "agent", panes: [{ argv: ["/bin/sh"], agent: true, focus: true }] },
        ],
      });
      expect(decodeRef(sessRef)).toEqual({
        v: 1,
        kind: "session",
        host,
        sessionId: "session:snew",
        windowId: "window:sw1",
        blockId: "block:sw1p0",
      });
      expect(calls.map((c) => stripHostPrefix(c.args))).toContainEqual([
        "block",
        "focus",
        "-s",
        "session:snew",
        "block:sw1p0",
      ]);
      expect(calls.map((c) => stripHostPrefix(c.args))).toContainEqual([
        "do",
        "session.select",
        "--args",
        JSON.stringify({ session_id: "session:snew" }),
      ]);

      const splitRef = await driver.split(winRef, {
        cwd: "/work",
        split: "vertical",
        percentage: 40,
        argv: ["/usr/bin/node", "-v"],
      });
      expect(decodeRef(splitRef)).toEqual({
        v: 1,
        kind: "pane",
        host,
        sessionId: "session:s1",
        windowId: "window:wnew",
        blockId: "block:psplit",
      });

      if (host === null) {
        for (const block of ["block:p1", "block:p0", "block:psplit"]) {
          currentBlock = block;
          const reader = createDriver({ transport, env: { REX_BLOCK: block } });
          expect(await reader.isCurrent(winRef)).toBe(block !== "block:psplit");
        }
        currentBlock = null;
      }
      expect(await driver.find(host, "exact")).toBeNull();
      expect(await driver.find(host, "EXACT-WIN")).toBeNull();
      expect(decodeRef(await driver.find(host, "main-sess"))).toEqual({
        v: 1,
        kind: "session",
        host,
        sessionId: "session:s1",
        windowId: "window:wnew",
        blockId: "block:p1",
      });

      expect(decodeRef(await driver.adopt(host, "session:s1"))).toEqual({
        v: 1,
        kind: "session",
        host,
        sessionId: "session:s1",
        windowId: "window:wnew",
        blockId: "block:p1",
      });
      expect(decodeRef(await driver.adopt(host, "block:p1"))).toEqual({
        v: 1,
        kind: "pane",
        host,
        sessionId: "session:s1",
        windowId: "window:wnew",
        blockId: "block:p1",
      });
      expect(await driver.adopt(host, "block:missing")).toBeNull();

      for (const call of calls) expectPrefix(call.args);
    });

    test(`${label}: open honors parentSession (create, reuse, precedence, literal chars, null/empty, validation)`, async () => {
      const sessions = [
        { session_id: "session:default", label: "default-sess" },
        { session_id: "session:existing-parent", label: "existing-parent" },
        { session_id: "session:grp", label: "demo" },
      ];
      let createdCounter = 0;

      const { transport, calls } = createFakeTransport((args) => {
        const sub = stripHostPrefix(args);
        if (sub[0] === "whoami") {
          return {
            stdout: JSON.stringify({
              api_revision: 31,
              session_id: "session:caller",
              window_id: "window:caller",
              block_id: "block:caller",
            }),
          };
        }
        if (sub[0] === "ls") {
          return { stdout: JSON.stringify(sessions) };
        }
        if (sub[0] === "api" && sub[2] === "session.create") {
          createdCounter += 1;
          const sid = `session:created-${createdCounter}`;
          return {
            stdout: JSON.stringify({
              session_id: sid,
              initial_windows: [{ window_id: `window:cw-${createdCounter}`, block_ids: [`block:cb-${createdCounter}`] }],
            }),
          };
        }
        if (sub[0] === "api" && sub[4] === "session.new_window") {
          return { stdout: JSON.stringify({ window_id: "window:nw", block_ids: ["block:nb"] }) };
        }
        return { code: 0, stdout: "{}" };
      });

      const driver = createDriver({ transport, env: { REX_BLOCK: "block:caller" }, defaultSession: "session:default" });

      for (const sessionParent of ["some-parent", "  some-parent  "]) {
        await expect(
          driver.open(host, {
            name: "bad-session-mode",
            cwd: "/work",
            mode: "session",
            parentSession: sessionParent,
            focus: false,
            windows: [{ panes: [{ argv: ["/bin/sh"] }] }],
          }),
        ).rejects.toThrow(LaneError);
        expect(calls.length).toBe(0);
      }

      for (const badParent of [123, true, {}]) {
        await expect(
          driver.open(host, {
            name: "bad-type",
            cwd: "/work",
            mode: "window",
            parentSession: /** @type {any} */ (badParent),
            focus: false,
            windows: [{ panes: [{ argv: ["/bin/sh"] }] }],
          }),
        ).rejects.toThrow(LaneError);
        expect(calls.length).toBe(0);
      }

      const createdRef = await driver.open(host, {
        name: "win-create",
        cwd: "/work",
        mode: "window",
        parentSession: "fresh-parent",
        group: { project: "demo" },
        focus: false,
        windows: [{ panes: [{ argv: ["/bin/sh"] }] }],
      });
      expect(decodeRef(createdRef)).toEqual({
        v: 1,
        kind: "window",
        host,
        sessionId: "session:created-1",
        windowId: "window:cw-1",
        blockId: "block:cb-1",
        blockIds: ["block:cb-1"],
      });
      const createCall1 = calls.find((c) => stripHostPrefix(c.args)[2] === "session.create");
      expect(createCall1).toBeDefined();
      const createPayload1 = JSON.parse(stripHostPrefix(createCall1.args)[3]);
      expect(createPayload1.label).toBe("fresh-parent");
      expect(createPayload1.initial_windows[0].window_label).toBe("win-create");

      const callsBeforeReuse = calls.length;
      const reusedRef = await driver.open(host, {
        name: "win-reuse",
        cwd: "/work",
        mode: "window",
        parentSession: "existing-parent",
        group: { project: "demo" },
        focus: false,
        windows: [{ panes: [{ argv: ["/bin/sh"] }] }],
      });
      expect(decodeRef(reusedRef)).toEqual({
        v: 1,
        kind: "window",
        host,
        sessionId: "session:existing-parent",
        windowId: "window:nw",
        blockId: "block:nb",
        blockIds: ["block:nb"],
      });
      const reuseCalls = calls.slice(callsBeforeReuse).map((c) => stripHostPrefix(c.args));
      expect(reuseCalls.some((sub) => sub[2] === "session.create")).toBe(false);
      expect(reuseCalls.some((sub) => sub[3] === "session:existing-parent" && sub[4] === "session.new_window")).toBe(true);

      const literalName = "parent $(echo x) ; echo";
      const callsBeforeLiteral = calls.length;
      const literalRef = await driver.open(host, {
        name: "win-literal",
        cwd: "/work",
        mode: "window",
        parentSession: literalName,
        focus: false,
        windows: [{ panes: [{ argv: ["/bin/sh"] }] }],
      });
      expect(decodeRef(literalRef).sessionId).toBe("session:created-2");
      const literalCreate = calls.slice(callsBeforeLiteral).find((c) => stripHostPrefix(c.args)[2] === "session.create");
      expect(literalCreate).toBeDefined();
      const literalSub = stripHostPrefix(literalCreate.args);
      expect(literalSub.slice(0, 3)).toEqual(["api", "call", "session.create"]);
      expect(literalSub.length).toBe(4);
      expect(JSON.parse(literalSub[3]).label).toBe(literalName);

      const callsBeforeEmpty = calls.length;
      for (const emptyParent of [null, undefined, "", "   ", "\t\n", "\u0085"]) {
        const ref = await driver.open(host, {
          name: `win-default-${String(emptyParent)}`,
          cwd: "/work",
          mode: "window",
          ...(emptyParent !== undefined ? { parentSession: emptyParent } : {}),
          focus: false,
          windows: [{ panes: [{ argv: ["/bin/sh"] }] }],
        });
        expect(decodeRef(ref).sessionId).toBe("session:default");
      }
      expect(
        calls.slice(callsBeforeEmpty).some((c) => stripHostPrefix(c.args)[2] === "session.create"),
      ).toBe(false);

      const noDefaultDriver = createDriver({ transport, env: { REX_BLOCK: "block:caller" } });
      const callsBeforeNoDefault = calls.length;
      for (const emptyParent of [null, undefined, "", "   ", "\t\n", "\u0085"]) {
        const ref = await noDefaultDriver.open(host, {
          name: `win-caller-${String(emptyParent)}`,
          cwd: "/work",
          mode: "window",
          ...(emptyParent !== undefined ? { parentSession: emptyParent } : {}),
          focus: false,
          windows: [{ panes: [{ argv: ["/bin/sh"] }] }],
        });
        expect(decodeRef(ref).sessionId).toBe(host === null ? "session:caller" : "session:default");
      }
      expect(
        calls.slice(callsBeforeNoDefault).some((c) => stripHostPrefix(c.args)[2] === "session.create"),
      ).toBe(false);

      const callsBeforePaddedReuse = calls.length;
      for (const paddedExisting of ["  existing-parent  ", "\u0085existing-parent\u0085"]) {
        const paddedReuseRef = await driver.open(host, {
          name: "win-padded-reuse",
          cwd: "/work",
          mode: "window",
          parentSession: paddedExisting,
          focus: false,
          windows: [{ panes: [{ argv: ["/bin/sh"] }] }],
        });
        expect(decodeRef(paddedReuseRef).sessionId).toBe("session:existing-parent");
      }
      const paddedReuseCalls = calls.slice(callsBeforePaddedReuse).map((c) => stripHostPrefix(c.args));
      expect(paddedReuseCalls.some((sub) => sub[2] === "session.create")).toBe(false);
      expect(
        paddedReuseCalls.filter((sub) => sub[3] === "session:existing-parent" && sub[4] === "session.new_window").length,
      ).toBe(2);

      const callsBeforePaddedNew = calls.length;
      const paddedNewRef1 = await driver.open(host, {
        name: "win-padded-new-1",
        cwd: "/work",
        mode: "window",
        parentSession: "  padded-new  ",
        focus: false,
        windows: [{ panes: [{ argv: ["/bin/sh"] }] }],
      });
      expect(decodeRef(paddedNewRef1).sessionId).toBe("session:created-3");
      const paddedCreate = calls.slice(callsBeforePaddedNew).find((c) => stripHostPrefix(c.args)[2] === "session.create");
      expect(paddedCreate).toBeDefined();
      expect(JSON.parse(stripHostPrefix(paddedCreate.args)[3]).label).toBe("padded-new");

      sessions.push({ session_id: "session:created-3", label: "padded-new" });
      const callsBeforePaddedNew2 = calls.length;
      const paddedNewRef2 = await driver.open(host, {
        name: "win-padded-new-2",
        cwd: "/work",
        mode: "window",
        parentSession: "  padded-new  ",
        focus: false,
        windows: [{ panes: [{ argv: ["/bin/sh"] }] }],
      });
      expect(decodeRef(paddedNewRef2).sessionId).toBe("session:created-3");
      const paddedNew2Calls = calls.slice(callsBeforePaddedNew2).map((c) => stripHostPrefix(c.args));
      expect(paddedNew2Calls.some((sub) => sub[2] === "session.create")).toBe(false);
      expect(
        paddedNew2Calls.some((sub) => sub[3] === "session:created-3" && sub[4] === "session.new_window"),
      ).toBe(true);

      const callsBeforeBomCreate = calls.length;
      const bomRef1 = await driver.open(host, {
        name: "win-bom-1",
        cwd: "/work",
        mode: "window",
        parentSession: "bom-parent\ufeff",
        focus: false,
        windows: [{ panes: [{ argv: ["/bin/sh"] }] }],
      });
      expect(decodeRef(bomRef1).sessionId).toBe("session:created-4");
      const bomCreate = calls.slice(callsBeforeBomCreate).find((c) => stripHostPrefix(c.args)[2] === "session.create");
      expect(bomCreate).toBeDefined();
      expect(JSON.parse(stripHostPrefix(bomCreate.args)[3]).label).toBe("bom-parent\ufeff");

      sessions.push({ session_id: "session:created-4", label: "bom-parent\ufeff" });
      const callsBeforeBomReuse = calls.length;
      const bomRef2 = await driver.open(host, {
        name: "win-bom-2",
        cwd: "/work",
        mode: "window",
        parentSession: "bom-parent\ufeff",
        focus: false,
        windows: [{ panes: [{ argv: ["/bin/sh"] }] }],
      });
      expect(decodeRef(bomRef2).sessionId).toBe("session:created-4");
      const bomReuseCalls = calls.slice(callsBeforeBomReuse).map((c) => stripHostPrefix(c.args));
      expect(bomReuseCalls.some((sub) => sub[2] === "session.create")).toBe(false);
      expect(
        bomReuseCalls.some((sub) => sub[3] === "session:created-4" && sub[4] === "session.new_window"),
      ).toBe(true);

      const sessionNullRef = await driver.open(host, {
        name: "sess-null-parent",
        cwd: "/work",
        mode: "session",
        parentSession: null,
        focus: false,
        windows: [{ panes: [{ argv: ["/bin/sh"] }] }],
      });
      expect(decodeRef(sessionNullRef).kind).toBe("session");
      expect(decodeRef(sessionNullRef).sessionId).toBe("session:created-5");

      for (const call of calls) expectPrefix(call.args);
    });
  }

  test("open supports after:'current' and group:{project} (reuse and create)", async () => {
    let existingGroup = false;
    const { transport, calls } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "whoami") {
        return {
          stdout: JSON.stringify({
            api_revision: 31,
            session_id: "session:caller",
            window_id: "window:caller",
            block_id: "block:caller",
          }),
        };
      }
      if (sub[0] === "session" && sub[1] === "inspect") {
        return {
          stdout: JSON.stringify({
            session_id: "session:caller",
            label: "demo",
            windows: [{ window_id: "window:caller", label: "demo" }],
          }),
        };
      }
      if (sub[0] === "ls") {
        return {
          stdout: JSON.stringify(
            existingGroup
              ? [{ session_id: "session:grp", label: "demo (worktrees)" }]
              : [{ session_id: "session:caller", label: "demo" }],
          ),
        };
      }
      if (sub[0] === "api" && sub[2] === "session.create") {
        return {
          stdout: JSON.stringify({
            session_id: "session:grp-new",
            initial_windows: [{ window_id: "window:gw", block_ids: ["block:gb"] }],
          }),
        };
      }
      if (sub[0] === "api" && sub[4] === "session.new_window") {
        return { stdout: JSON.stringify({ window_id: "window:w2", block_ids: ["block:b2"] }) };
      }
      return { code: 0, stdout: "{}" };
    });

    const driver = createDriver({ transport, env: { REX_BLOCK: "block:caller" } });

    const groupedCreated = await driver.open(null, {
      name: "lane-1",
      cwd: "/work",
      mode: "window",
      focus: false,
      group: { project: "demo" },
      windows: [{ panes: [{ argv: ["/bin/sh"] }] }],
    });
    expect(decodeRef(groupedCreated).sessionId).toBe("session:grp-new");
    const createCall = calls.find((c) => stripHostPrefix(c.args)[2] === "session.create");
    expect(JSON.parse(stripHostPrefix(createCall.args)[3]).label).toBe("demo (worktrees)");

    existingGroup = true;
    const groupedReused = await driver.open(null, {
      name: "lane-2",
      cwd: "/work",
      mode: "window",
      focus: false,
      group: { project: "demo" },
      windows: [{ panes: [{ argv: ["/bin/sh"] }] }],
    });
    expect(decodeRef(groupedReused).sessionId).toBe("session:grp");

    await driver.open(null, {
      name: "lane-3",
      cwd: "/work",
      mode: "window",
      after: "current",
      focus: false,
      windows: [{ panes: [{ argv: ["/bin/sh"] }] }],
    });
    expect(calls.map((c) => stripHostPrefix(c.args))).toContainEqual([
      "window",
      "move",
      "-s",
      "session:caller",
      "window:w2",
      "--after",
      "window:caller",
    ]);
  });

  test("status derives changedAt and activeAt from a single read reply, matches fresh driver instances, truncates to whole seconds, and handles null/unreachable", async () => {
    let clockMs = Date.parse("2026-06-01T12:00:05.789Z");
    let phase = "working-1";
    const { transport } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] !== "block" || sub[1] !== "call") return { code: 0, stdout: "{}" };
      const method = sub[6];
      if (phase === "unreachable") {
        return { code: 4, stderr: "connecting to Rex server: no such host" };
      }
      if (phase === "gone") {
        return { code: 3, stderr: "block target not found" };
      }
      if (method === "com.superlogical.terminal.title") {
        return { stdout: JSON.stringify({ title: "Agent Pane" }) };
      }
      if (method === "com.superlogical.terminal.process") {
        if (phase === "shell") {
          return { stdout: JSON.stringify({ foreground: { pid: 10, name: "zsh" }, child: { pid: 10, name: "zsh" } }) };
        }
        if (phase === "exited") {
          return { stdout: JSON.stringify({ foreground: null, last_exit: { exit_code: 0 } }) };
        }
        return { stdout: JSON.stringify({ foreground: { pid: 42, name: "claude" }, child: { pid: 10, name: "zsh" } }) };
      }
      if (method === "com.superlogical.terminal.program_status") {
        if (phase === "working-1") {
          return {
            stdout: JSON.stringify({
              records: [
                { state: "working", updated_at: "2026-06-01T12:00:05.456Z", owner: { pid: 42, name: "claude" } },
                { state: "blocked", updated_at: "2026-06-01T12:00:05.900Z", owner: { pid: 99, name: "sub" } },
              ],
            }),
          };
        }
        if (phase === "working-2") {
          return {
            stdout: JSON.stringify({
              records: [{ state: "working", updated_at: "2026-06-01T12:00:12.999Z", owner: { pid: 42, name: "claude" } }],
            }),
          };
        }
        if (phase === "done") {
          return {
            stdout: JSON.stringify({
              records: [{ state: "done", updated_at: "2026-06-01T12:00:20.321Z", owner: { pid: 42, name: "claude" } }],
            }),
          };
        }
        return { stdout: JSON.stringify({ records: [] }) };
      }
      return { code: 0, stdout: "{}" };
    });

    const makeDriver = () => createDriver({ transport, env: {}, now: () => new Date(clockMs) });
    const sharedDriver = makeDriver();
    const ref = encodeRef({
      v: 1,
      kind: "window",
      host: null,
      sessionId: "session:s1",
      windowId: "window:w1",
      blockId: "block:b1",
    });

    const obs1 = await sharedDriver.status(ref);
    expect(obs1).toEqual({
      state: "working",
      changedAt: "2026-06-01T12:00:05.000Z",
      activeAt: "2026-06-01T12:00:05.000Z",
      now: "2026-06-01T12:00:05.000Z",
      title: "Agent Pane",
      app: "claude",
    });
    expect(await makeDriver().status(ref)).toEqual(obs1);

    clockMs = Date.parse("2026-06-01T12:00:09.100Z");
    const obs1Repeat = await sharedDriver.status(ref);
    expect(obs1Repeat?.changedAt).toBe("2026-06-01T12:00:05.000Z");
    expect(obs1Repeat?.activeAt).toBe("2026-06-01T12:00:05.000Z");
    expect(obs1Repeat?.now).toBe("2026-06-01T12:00:09.000Z");
    expect(await makeDriver().status(ref)).toEqual(obs1Repeat);

    phase = "working-2";
    clockMs = Date.parse("2026-06-01T12:00:15.400Z");
    const obs2 = await sharedDriver.status(ref);
    expect(obs2?.state).toBe("working");
    expect(obs2?.changedAt).toBe("2026-06-01T12:00:12.000Z");
    expect(obs2?.activeAt).toBe("2026-06-01T12:00:12.000Z");
    expect(obs2?.now).toBe("2026-06-01T12:00:15.000Z");
    expect(await makeDriver().status(ref)).toEqual(obs2);

    phase = "done";
    clockMs = Date.parse("2026-06-01T12:00:25.100Z");
    const obs3 = await sharedDriver.status(ref);
    expect(obs3?.state).toBe("done");
    expect(obs3?.changedAt).toBe("2026-06-01T12:00:20.000Z");
    expect(obs3?.activeAt).toBe("2026-06-01T12:00:20.000Z");
    expect(await makeDriver().status(ref)).toEqual(obs3);

    phase = "unreported";
    const obs4 = await sharedDriver.status(ref);
    expect(obs4).toEqual({
      state: "unknown",
      changedAt: null,
      activeAt: null,
      now: "2026-06-01T12:00:25.000Z",
      title: "Agent Pane",
      app: "claude",
    });
    expect(await makeDriver().status(ref)).toEqual(obs4);

    phase = "shell";
    expect(await sharedDriver.status(ref)).toBeNull();
    expect(await makeDriver().status(ref)).toBeNull();
    phase = "exited";
    expect(await sharedDriver.status(ref)).toBeNull();
    expect(await makeDriver().status(ref)).toBeNull();
    phase = "gone";
    expect(await sharedDriver.status(ref)).toBeNull();
    expect(await makeDriver().status(ref)).toBeNull();

    phase = "unreachable";
    await expect(sharedDriver.status(ref)).rejects.toThrow(LaneError);
    await expect(makeDriver().status(ref)).rejects.toThrow(LaneError);
  });

  test("watch streams events, emits observations, emits null once on close, and kills stream on abort", async () => {
    let state = "unknown";
    const { transport, streams } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "block" && sub[1] === "call") {
        const method = sub[6];
        if (method === "com.superlogical.terminal.process") {
          if (state === "gone") return { code: 3, stderr: "block target not found" };
          return { stdout: JSON.stringify({ foreground: { pid: 50, name: "claude" } }) };
        }
        if (method === "com.superlogical.terminal.program_status") {
          if (state === "working") {
            return {
              stdout: JSON.stringify({
                records: [{ state: "working", updated_at: "2026-06-01T12:00:01Z", owner: { pid: 50, name: "claude" } }],
              }),
            };
          }
          return { stdout: JSON.stringify({ records: [] }) };
        }
        return { stdout: JSON.stringify({ title: "" }) };
      }
      return { code: 0, stdout: "{}" };
    });

    const driver = createDriver({
      transport,
      env: {},
      timings: { watchAttachSyncMs: 0, clockProbeTimeoutMs: 5 },
    });
    const ref = encodeRef({
      v: 1,
      kind: "window",
      host: "linux-box",
      sessionId: "session:s1",
      windowId: "window:w1",
      blockId: "block:b1",
    });

    const seen = [];
    const ac = new AbortController();
    const watchPromise = driver.watch(ref, (obs) => seen.push(obs), ac.signal);

    expect(streams.length).toBe(1);
    expect(streams[0].args).toEqual(["--autostart=false", "-S", "linux-box", "events", "-s", "session:s1", "--json"]);

    streams[0].emitLine(
      JSON.stringify({
        type: "session_event",
        payload: {
          session_id: "session:s1",
          event: {
            type: "client_connected",
            payload: { connected_at: "2026-06-01T12:00:02.000Z" },
          },
        },
      }),
    );

    state = "working";
    streams[0].emitLine(
      JSON.stringify({
        type: "session_event",
        payload: {
          session_id: "session:s1",
          event: {
            type: "block_event",
            payload: { block_id: "block:b1", name: "program_status_changed", payload: {} },
          },
        },
      }),
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(seen.some((o) => o?.state === "working")).toBe(true);

    state = "gone";
    streams[0].emitLine(
      JSON.stringify({
        type: "session_event",
        payload: { session_id: "session:s1", event: { type: "block_closed", payload: { block_id: "block:b1" } } },
      }),
    );
    streams[0].emitLine(
      JSON.stringify({
        type: "session_event",
        payload: { session_id: "session:s1", event: { type: "window_closed", payload: { window_id: "window:w1" } } },
      }),
    );
    await watchPromise;
    expect(seen.at(-1)).toBeNull();
    expect(seen.filter((o) => o === null).length).toBe(1);
    expect(streams[0].killed).toBe(true);

    state = "working";
    const seen2 = [];
    const ac2 = new AbortController();
    const p2 = driver.watch(ref, (obs) => seen2.push(obs), ac2.signal);
    ac2.abort();
    await p2;
    expect(streams.at(-1).killed).toBe(true);
    expect(seen2).toEqual([]);
  });

  test("status reports the root harness while its subagent is blocked", async () => {
    const owner = { pid: 42, name: "codex" };
    const rootTime = "2026-06-01T12:00:05.000Z";
    const records = [
      { id: "subagent-1", state: "blocked", owner, updated_at: "2026-06-01T12:00:10.000Z" },
      { state: "working", owner, updated_at: rootTime },
    ];
    const { transport } = createFakeTransport((args) => {
      const method = stripHostPrefix(args)[6];
      if (method?.endsWith("program_status")) return { stdout: JSON.stringify({ records }) };
      if (method?.endsWith("process")) return { stdout: JSON.stringify({ foreground: owner }) };
      return { stdout: JSON.stringify({ title: "Codex" }) };
    });
    const driver = createDriver({ transport, env: {} });
    const ref = encodeRef({
      v: 1,
      kind: "pane",
      host: null,
      sessionId: "session:s1",
      windowId: "window:w1",
      blockId: "block:b1",
    });
    expect(await driver.status(ref)).toMatchObject({ state: "working", changedAt: rootTime, activeAt: rootTime });
  });

  test("isCurrent checks remote host, REX_BLOCK presence, and session/window/pane scope", async () => {
    const { transport, calls } = createFakeTransport(() => ({
      stdout: JSON.stringify({
        session_id: "session:me",
        window_id: "window:me",
        block_id: "block:me",
      }),
    }));

    const remoteRef = encodeRef({
      v: 1,
      kind: "window",
      host: "linux-box",
      sessionId: "session:me",
      windowId: "window:me",
      blockId: "block:me",
    });
    const localSessRef = encodeRef({
      v: 1,
      kind: "session",
      host: null,
      sessionId: "session:me",
      windowId: "window:other",
      blockId: "block:other",
    });
    const localWinRef = encodeRef({
      v: 1,
      kind: "window",
      host: null,
      sessionId: "session:me",
      windowId: "window:me",
      blockId: "block:other",
    });
    const localPrimaryWinRef = encodeRef({ ...decodeRef(localWinRef), blockId: "block:me" });
    const localOtherWinRef = encodeRef({
      v: 1,
      kind: "window",
      host: null,
      sessionId: "session:me",
      windowId: "window:other",
      blockId: "block:me",
    });
    const localPaneRef = encodeRef({
      v: 1,
      kind: "pane",
      host: null,
      sessionId: "session:me",
      windowId: "window:me",
      blockId: "block:me",
    });
    const localOtherPaneRef = encodeRef({
      v: 1,
      kind: "pane",
      host: null,
      sessionId: "session:me",
      windowId: "window:me",
      blockId: "block:other",
    });

    const outsideDriver = createDriver({ transport, env: {} });
    expect(await outsideDriver.isCurrent(remoteRef)).toBe(false);
    expect(await outsideDriver.isCurrent(localPaneRef)).toBe(false);
    expect(calls.length).toBe(0);

    const insideDriver = createDriver({ transport, env: { REX_BLOCK: "block:me" } });
    expect(await insideDriver.isCurrent(remoteRef)).toBe(false);
    expect(await insideDriver.isCurrent(localSessRef)).toBe(true);
    expect(await insideDriver.isCurrent(localWinRef)).toBe(false);
    expect(await insideDriver.isCurrent(localPrimaryWinRef)).toBe(true);
    expect(await insideDriver.isCurrent(localOtherWinRef)).toBe(false);
    const degraded = { ...decodeRef(localWinRef), blockId: null };
    expect(await insideDriver.isCurrent(encodeRef(degraded))).toBe(true);
    for (const [blockId, expected] of [["block:me", true], ["block:other", false], [null, true]]) {
      expect(await insideDriver.isCurrent(encodeRef({ ...degraded, blockIds: [], blockId }))).toBe(expected);
    }
    expect(await insideDriver.isCurrent(encodeRef({ ...degraded, windowId: "window:other" }))).toBe(false);
    expect(await insideDriver.isCurrent(encodeRef({ ...degraded, sessionId: "session:other" }))).toBe(false);
    expect(await insideDriver.isCurrent(localPaneRef)).toBe(true);
    expect(await insideDriver.isCurrent(localOtherPaneRef)).toBe(false);
  });

  test("block method calls fall back from qualified to short names and cache per host", async () => {
    const { transport, calls } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "block" && sub[1] === "call") {
        const method = sub[6];
        if (method.startsWith("com.superlogical.terminal.")) {
          return { code: 1, stderr: `Error: block b1 has no method "${method}"` };
        }
        if (method === "program_status") {
          return {
            stdout: JSON.stringify({
              records: [{ state: "working", updated_at: "2026-06-01T12:00:05Z", owner: { pid: 42, name: "claude" } }],
            }),
          };
        }
        if (method === "process") {
          return { stdout: JSON.stringify({ foreground: { pid: 42, name: "claude" } }) };
        }
        if (method === "title") {
          return { stdout: JSON.stringify({ title: "Short Method Title" }) };
        }
      }
      return { code: 0, stdout: "{}" };
    });

    const driver = createDriver({ transport, env: {} });
    const ref = encodeRef({
      v: 1,
      kind: "window",
      host: null,
      sessionId: "session:s1",
      windowId: "window:w1",
      blockId: "block:b1",
    });

    const obs1 = await driver.status(ref);
    expect(obs1?.state).toBe("working");
    expect(obs1?.title).toBe("Short Method Title");

    const countAfterFirst = calls.length;
    const obs2 = await driver.status(ref);
    expect(obs2?.state).toBe("working");
    expect(calls.length - countAfterFirst).toBe(3);
    expect(calls.slice(countAfterFirst).map((c) => stripHostPrefix(c.args)[6])).toEqual([
      "program_status",
      "process",
      "title",
    ]);
  });

  test("available returns false cleanly when REX_BIN_DIR points to a missing binary", async () => {
    const driver = createDriver({ env: { REX_BIN_DIR: "/nonexistent-rex-bin-dir-61" } });
    expect(await driver.available(null)).toBe(false);
  });

  test("find and adopt reproduce a single-pane open ref and preserve a degraded window ref", async () => {
    const sessionId = "session:main";
    const windowId = "window:lane";
    const blockId = "block:agent";
    const window = { window_id: windowId, label: "lane", block_ids: [blockId] };
    const { transport } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "ls") return { stdout: JSON.stringify([{ session_id: sessionId }]) };
      if (sub[0] === "whoami") {
        return { stdout: JSON.stringify({ api_revision: 31, session_id: sessionId, window_id: windowId, block_id: blockId }) };
      }
      if (sub[4] === "session.new_window") return { stdout: JSON.stringify(window) };
      if (sub[0] === "session" && sub[1] === "inspect") {
        return { stdout: JSON.stringify({ windows: [window] }) };
      }
      if (sub[2] === "target.resolve") {
        return { stdout: JSON.stringify({ results: [{ status: "resolved", target: { kind: "window", window_id: windowId } }] }) };
      }
      return { code: 3, stderr: "not found" };
    });
    const driver = createDriver({ transport, env: { REX_BLOCK: blockId }, defaultSession: sessionId });
    const openWindow = () => driver.open(null, {
      name: "lane",
      cwd: "/work",
      mode: "window",
      focus: false,
      windows: [{ panes: [{ argv: ["/bin/sh"] }] }],
    });
    const opened = await openWindow();
    expect(await driver.find(null, "lane")).toBe(opened);
    expect(await driver.adopt(null, windowId)).toBe(opened);

    window.block_ids = [];
    const degraded = await openWindow();
    expect(decodeRef(degraded)).toEqual({ v: 1, kind: "window", host: null, sessionId, windowId, blockId: null });
    expect(await driver.find(null, "lane")).toBe(degraded);
    expect(await driver.adopt(null, windowId)).toBe(degraded);
    expect(await driver.isCurrent(degraded)).toBe(true);
  });

  test("find and adopt resolve label-form defaultSession to canonical session IDs", async () => {
    const { transport } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "ls") {
        return { stdout: JSON.stringify([{ session_id: "session:canon", label: "my-default" }]) };
      }
      if (sub[0] === "session" && sub[1] === "inspect" && sub[2] === "session:canon") {
        return {
          stdout: JSON.stringify({
            session_id: "session:canon",
            windows: [{ window_id: "window:w1", label: "lane-win", focused_block_id: "block:b1" }],
          }),
        };
      }
      if (sub[0] === "api" && sub[2] === "target.resolve") {
        const req = JSON.parse(sub[3]);
        if (req.scope.session === "session:canon" && req.queries[0] === "block:b1") {
          return {
            stdout: JSON.stringify({
              results: [{ status: "resolved", target: { kind: "block", block_id: "block:b1", window_id: "window:w1" } }],
            }),
          };
        }
        return { stdout: JSON.stringify({ results: [{ status: "not_found" }] }) };
      }
      return { code: 3, stderr: "not found" };
    });

    const driver = createDriver({ transport, env: {}, defaultSession: "my-default" });
    const found = await driver.find(null, "lane-win");
    expect(decodeRef(found).sessionId).toBe("session:canon");
    const adopted = await driver.adopt(null, "block:b1");
    expect(decodeRef(adopted).sessionId).toBe("session:canon");
  });

  test("alive and close throw LaneError on unreachable host instead of treating connection errors as not-found", async () => {
    const { transport } = createFakeTransport(() => ({
      code: 4,
      stderr: "connecting to Rex server: no such host",
    }));
    const driver = createDriver({ transport, env: {} });
    const ref = encodeRef({
      v: 1,
      kind: "window",
      host: "linux-box",
      sessionId: "session:s1",
      windowId: "window:w1",
      blockId: "block:b1",
    });

    await expect(driver.alive(ref)).rejects.toThrow(LaneError);
    await expect(driver.close(ref)).rejects.toThrow(LaneError);
  });

  test("exec throws LaneError when rex wait fails with a server connection timeout (exit 4)", async () => {
    const { transport } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "ls") return { stdout: JSON.stringify([{ session_id: "session:s1" }]) };
      if (sub[0] === "api" && sub[4] === "session.new_block") return { stdout: JSON.stringify({ block_id: "block:b1" }) };
      if (sub[0] === "wait") {
        return { code: 4, stderr: "connecting to rex server: ssh: connect to host box: Operation timed out" };
      }
      return { code: 0, stdout: "" };
    });

    const driver = createDriver({ transport, env: {} });
    await expect(driver.exec("linux-box", ["echo", "hi"], { timeoutMs: 5000 })).rejects.toThrow(LaneError);
  });

  test("open inspects session when session.create omits block_ids inside initial_windows", async () => {
    let inspected = false;
    const { transport, calls } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "whoami") return { stdout: JSON.stringify({ api_revision: 37 }) };
      if (sub[0] === "api" && sub[2] === "session.create") {
        return {
          stdout: JSON.stringify({
            session_id: "session:new1",
            initial_windows: [{ window_id: "window:w1" }],
          }),
        };
      }
      if (sub[0] === "session" && sub[1] === "inspect" && sub[2] === "session:new1") {
        inspected = true;
        return {
          stdout: JSON.stringify({
            session_id: "session:new1",
            windows: [
              {
                window_id: "window:w1",
                layers: [{ blocks: [{ block_id: "block:b0" }, { block_id: "block:b1" }] }],
              },
            ],
          }),
        };
      }
      if (sub[0] === "block" && sub[1] === "call" && sub[6] === "com.superlogical.terminal.process") {
        return { stdout: JSON.stringify({ foreground: { pid: 10, name: "zsh" } }) };
      }
      return { code: 0, stdout: "{}" };
    });

    const driver = createDriver({ transport, env: {} });
    const ref = await driver.open(null, {
      name: "sess-no-blocks",
      cwd: "/work",
      mode: "session",
      focus: false,
      windows: [{ panes: [{ run: "echo zero" }, { run: "echo one", agent: true, split: "horizontal", focus: true }] }],
    });
    expect(inspected).toBe(true);
    expect(decodeRef(ref).blockId).toBe("block:b1");
    const stripped = calls.map((c) => stripHostPrefix(c.args));
    expect(stripped).toContainEqual(["send", "-s", "session:new1", "-b", "block:b1", "--", "echo one"]);
    expect(stripped).toContainEqual(["block", "focus", "-s", "session:new1", "block:b1"]);
    expect(stripped.some((a) => a[0] === "do" && a[1] === "session.select")).toBe(false);
  });

  test("open with group and focus:true selects the grouped session on client", async () => {
    const { transport, calls } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "whoami") {
        return { stdout: JSON.stringify({ api_revision: 37, session_id: "session:caller", window_id: "window:c" }) };
      }
      if (sub[0] === "session" && sub[1] === "inspect") {
        return { stdout: JSON.stringify({ session_id: "session:caller", label: "main", windows: [{ window_id: "window:c", label: "tab" }] }) };
      }
      if (sub[0] === "ls") return { stdout: JSON.stringify([{ session_id: "session:grp", label: "tab" }]) };
      if (sub[0] === "api" && sub[4] === "session.new_window") {
        return { stdout: JSON.stringify({ window_id: "window:gw", block_ids: ["block:gb"] }) };
      }
      return { code: 0, stdout: "{}" };
    });

    const driver = createDriver({ transport, env: { REX_BLOCK: "block:caller" } });
    await driver.open(null, {
      name: "lane-g",
      cwd: "/work",
      mode: "window",
      focus: true,
      group: { project: "demo" },
      windows: [{ panes: [{ argv: ["/bin/sh"] }] }],
    });
    expect(calls.map((c) => stripHostPrefix(c.args))).toContainEqual([
      "do",
      "session.select",
      "--args",
      JSON.stringify({ session_id: "session:grp" }),
    ]);
  });

  test("typePaneRun waits past macOS login wrapper and sends command unwrapped once shell starts", async () => {
    let processReads = 0;
    const { transport, calls } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "whoami") return { stdout: JSON.stringify({ api_revision: 37 }) };
      if (sub[0] === "api" && sub[4] === "session.new_window") {
        return { stdout: JSON.stringify({ window_id: "window:w1", block_ids: ["block:b1"] }) };
      }
      if (sub[0] === "block" && sub[1] === "call" && sub[6] === "com.superlogical.terminal.process") {
        processReads += 1;
        if (processReads <= 2) {
          return { stdout: JSON.stringify({ child: { pid: 1, name: "login" }, foreground: { pid: 1, name: "login" } }) };
        }
        return { stdout: JSON.stringify({ child: { pid: 1, name: "login" }, foreground: { pid: 2, name: "zsh" } }) };
      }
      return { code: 0, stdout: "{}" };
    });

    const driver = createDriver({
      transport,
      env: {},
      defaultSession: "session:s1",
      sleep: async () => {},
    });
    await driver.open(null, {
      name: "login-wait",
      cwd: "/work",
      mode: "window",
      focus: false,
      windows: [{ panes: [{ run: "echo ready" }] }],
    });
    expect(processReads).toBe(3);
    expect(calls.map((c) => stripHostPrefix(c.args))).toContainEqual([
      "send",
      "-s",
      "session:s1",
      "-b",
      "block:b1",
      "--",
      "echo ready",
    ]);
  });

  test("put rejects missing local file without running rex cp or remote mkdirSync", async () => {
    const { transport, calls } = createFakeTransport(() => ({ code: 0, stdout: "" }));
    const driver = createDriver({ transport, env: {}, existsLocal: () => false });
    await expect(driver.put("linux-box", "-missing.md", "/remote/dest.md")).rejects.toThrow(LaneError);
    expect(calls.length).toBe(0);
  });

  test("put on a zero-session server creates a temporary session, retries rex cp -s, and kills the temp session", async () => {
    const { transport, calls } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "cp" && sub[1] === "--") {
        return {
          code: 3,
          stderr: "Error: the server has no session to hold the copy's block; create one with rex new",
        };
      }
      if (sub[0] === "ls") {
        return { code: 0, stdout: JSON.stringify([]) };
      }
      if (sub[0] === "api" && sub[2] === "session.create") {
        return { code: 0, stdout: JSON.stringify({ session_id: "session:temp-put-1" }) };
      }
      if (sub[0] === "cp" && sub[1] === "-s" && sub[2] === "session:temp-put-1") {
        return { code: 0, stdout: "" };
      }
      if (sub[0] === "kill" && sub[1] === "session:temp-put-1") {
        return { code: 0, stdout: "" };
      }
      return { code: 1, stderr: `unexpected: ${sub.join(" ")}` };
    });

    const driver = createDriver({
      transport,
      env: {},
      existsLocal: (p) => p === "/local/src.txt",
    });

    await driver.put("win-box", "/local/src.txt", "C:\\work\\dest.txt");

    const stripped = calls.map((c) => stripHostPrefix(c.args));
    expect(stripped).toEqual([
      ["ls", "--json"],
      ["api", "call", "session.create", expect.stringMatching(/^\{"label":"lane-tmp-[0-9a-f]+"\}$/)],
      ["cp", "-s", "session:temp-put-1", "--", "/local/src.txt", ":/C:/work/dest.txt"],
      ["kill", "session:temp-put-1"],
    ]);
  });

  test("put on a zero-session server with missing parent dir creates parent dir while temp session is alive and kills temp session in finally", async () => {
    let tempAlive = false;
    let cpWithTempAttempts = 0;
    const { transport, calls } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "cp" && sub[1] === "--") {
        return {
          code: 3,
          stderr: "Error: the server has no session to hold the copy's block; create one with rex new",
        };
      }
      if (sub[0] === "ls") {
        return {
          code: 0,
          stdout: JSON.stringify(tempAlive ? [{ session_id: "session:temp-put-2", label: "temp" }] : []),
        };
      }
      if (sub[0] === "api" && sub[2] === "session.create") {
        tempAlive = true;
        return { code: 0, stdout: JSON.stringify({ session_id: "session:temp-put-2" }) };
      }
      if (sub[0] === "cp" && sub[1] === "-s" && sub[2] === "session:temp-put-2") {
        cpWithTempAttempts += 1;
        if (cpWithTempAttempts === 1) {
          return { code: 1, stderr: "open C:\\missing\\dir\\file.txt: The system cannot find the path specified." };
        }
        return { code: 0, stdout: "" };
      }
      if (sub[0] === "api" && sub[4] === "session.new_block") {
        return { code: 0, stdout: JSON.stringify({ block_id: "block:mk-temp" }) };
      }
      if (sub[0] === "wait") {
        return { code: 0, stdout: JSON.stringify({ exit_code: 0 }) };
      }
      if (sub[0] === "capture") {
        return { code: 0, stdout: frameExecOutput({ code: 0 }) };
      }
      if (sub[0] === "block" && sub[1] === "close") {
        return { code: 0, stdout: "" };
      }
      if (sub[0] === "kill" && sub[1] === "session:temp-put-2") {
        tempAlive = false;
        return { code: 0, stdout: "" };
      }
      return { code: 1, stderr: `unexpected: ${sub.join(" ")}` };
    });

    const driver = createDriver({
      transport,
      env: {},
      existsLocal: (p) => p === "/local/src.txt",
    });

    await driver.put("win-box", "/local/src.txt", "C:\\missing\\dir\\file.txt");

    expect(cpWithTempAttempts).toBe(2);
    expect(tempAlive).toBe(false);
    const stripped = calls.map((c) => stripHostPrefix(c.args));
    const cpTempIndices = stripped
      .map((sub, idx) => (sub[0] === "cp" && sub[1] === "-s" && sub[2] === "session:temp-put-2" ? idx : -1))
      .filter((idx) => idx >= 0);
    const killIdx = stripped.findIndex((sub) => sub[0] === "kill" && sub[1] === "session:temp-put-2");
    expect(cpTempIndices.length).toBe(2);
    expect(killIdx).toBeGreaterThan(cpTempIndices[1]);
    expect(stripped.filter((sub) => sub[0] === "api" && sub[2] === "session.create").length).toBe(1);
  });

  test("put still kills the temporary session in finally when retried rex cp fails with an unrecoverable error", async () => {
    const { transport, calls } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "cp" && sub[1] === "--") {
        return {
          code: 3,
          stderr: "Error: the server has no session to hold the copy's block; create one with rex new",
        };
      }
      if (sub[0] === "ls") {
        return { code: 0, stdout: JSON.stringify([]) };
      }
      if (sub[0] === "api" && sub[2] === "session.create") {
        return { code: 0, stdout: JSON.stringify({ session_id: "session:temp-put-3" }) };
      }
      if (sub[0] === "cp" && sub[1] === "-s" && sub[2] === "session:temp-put-3") {
        return { code: 1, stderr: "permission denied" };
      }
      if (sub[0] === "kill" && sub[1] === "session:temp-put-3") {
        return { code: 0, stdout: "" };
      }
      return { code: 1, stderr: `unexpected: ${sub.join(" ")}` };
    });

    const driver = createDriver({
      transport,
      env: {},
      existsLocal: (p) => p === "/local/src.txt",
    });

    await expect(driver.put("win-box", "/local/src.txt", "C:\\locked\\file.txt")).rejects.toThrow(
      /rex cp failed \(1\): permission denied/,
    );

    const stripped = calls.map((c) => stripHostPrefix(c.args));
    expect(stripped).toEqual([
      ["ls", "--json"],
      ["api", "call", "session.create", expect.stringMatching(/^\{"label":"lane-tmp-[0-9a-f]+"\}$/)],
      ["cp", "-s", "session:temp-put-3", "--", "/local/src.txt", ":/C:/locked/file.txt"],
      ["kill", "session:temp-put-3"],
    ]);
  });

  test("zero-session server handles two exec calls and a put sequentially and overlapping without cross-caller teardown", async () => {
    const createZeroSessionTransport = ({ overlap = false } = {}) => {
      let nextSession = 1;
      let nextBlock = 1;
      /** @type {Map<string, { label: string }>} */
      const sessions = new Map();
      /** @type {Map<string, { sessionId: string, output: string }>} */
      const blocks = new Map();
      let exec1EnteredWait;
      const exec1Waiting = new Promise((r) => {
        exec1EnteredWait = r;
      });
      let releaseExec1Wait;
      const exec1MayFinish = new Promise((r) => {
        releaseExec1Wait = r;
      });
      let exec1Killed;
      const exec1Done = new Promise((r) => {
        exec1Killed = r;
      });
      let waitCount = 0;
      let exec1SessionId = null;

      const { transport, calls } = createFakeTransport(async (args) => {
        const sub = stripHostPrefix(args);
        if (sub[0] === "ls") {
          const list = Array.from(sessions.entries()).map(([session_id, meta]) => ({
            session_id,
            label: meta.label,
          }));
          return { code: 0, stdout: JSON.stringify(list) };
        }
        if (sub[0] === "api" && sub[2] === "session.create") {
          const payload = JSON.parse(sub[3] ?? "{}");
          const sid = `session:temp-${nextSession++}`;
          sessions.set(sid, { label: typeof payload.label === "string" ? payload.label : "" });
          return { code: 0, stdout: JSON.stringify({ session_id: sid }) };
        }
        if (sub[0] === "api" && sub[4] === "session.new_block") {
          const sid = sub[3];
          if (!sessions.has(sid)) {
            return { code: 3, stderr: `Error: session ${sid} not found` };
          }
          const payload = JSON.parse(sub[5] ?? "{}");
          const cmd = payload?.options?.command ?? [];
          const helperArg = JSON.parse(cmd[cmd.length - 1] ?? "{}");
          const outText = Array.isArray(helperArg.argv) ? helperArg.argv.join(" ") : "ok";
          const bid = `block:b-${nextBlock++}`;
          blocks.set(bid, { sessionId: sid, output: outText });
          return { code: 0, stdout: JSON.stringify({ block_id: bid }) };
        }
        if (sub[0] === "wait") {
          const sid = sub[2];
          if (!sessions.has(sid)) {
            return { code: 3, stderr: `Error: session ${sid} not found` };
          }
          waitCount += 1;
          if (overlap && waitCount === 1) {
            exec1SessionId = sid;
            exec1EnteredWait();
            await exec1MayFinish;
          } else if (overlap && waitCount === 2) {
            releaseExec1Wait();
            await exec1Done;
          }
          if (!sessions.has(sid)) {
            return { code: 3, stderr: `Error: session ${sid} not found` };
          }
          return { code: 0, stdout: JSON.stringify({ exit_code: 0 }) };
        }
        if (sub[0] === "capture") {
          const sid = sub[2];
          const bid = sub[4];
          if (!sessions.has(sid)) {
            return { code: 3, stderr: `Error: session ${sid} not found` };
          }
          const blk = blocks.get(bid);
          return { code: 0, stdout: frameExecOutput({ code: 0, stdout: blk?.output ?? "" }) };
        }
        if (sub[0] === "block" && sub[1] === "close") {
          const sid = sub[3];
          if (!sessions.has(sid)) {
            return { code: 3, stderr: `Error: session ${sid} not found` };
          }
          blocks.delete(sub[4]);
          return { code: 0, stdout: "" };
        }
        if (sub[0] === "cp") {
          if (sub[1] === "-s") {
            const sid = sub[2];
            if (overlap && sid === exec1SessionId) {
              await exec1Done;
            }
            if (!sessions.has(sid)) {
              return { code: 3, stderr: `Error: session ${sid} not found` };
            }
            return { code: 0, stdout: "" };
          }
          if (sessions.size === 0) {
            return {
              code: 3,
              stderr: "Error: the server has no session to hold the copy's block; create one with rex new",
            };
          }
          const picked = sessions.keys().next().value;
          if (overlap && picked === exec1SessionId) {
            await exec1Done;
          }
          if (!sessions.has(picked)) {
            return { code: 3, stderr: `Error: session ${picked} not found` };
          }
          return { code: 0, stdout: "" };
        }
        if (sub[0] === "kill") {
          const sid = sub[1];
          if (!sessions.has(sid)) {
            return { code: 3, stderr: `Error: session ${sid} not found` };
          }
          sessions.delete(sid);
          if (overlap && sid === exec1SessionId) {
            exec1Killed();
          }
          return { code: 0, stdout: "" };
        }
        return { code: 1, stderr: `unexpected: ${sub.join(" ")}` };
      });

      return { transport, calls, sessions, exec1Waiting };
    };

    // Sequential: two exec calls and a put on an empty server.
    {
      const { transport, sessions } = createZeroSessionTransport({ overlap: false });
      const driver = createDriver({
        transport,
        env: {},
        existsLocal: (p) => p === "/local/f.txt",
      });

      const r1 = await driver.exec("linux-box", ["echo", "one"], {});
      expect(r1.code).toBe(0);
      expect(r1.stdout).toBe("echo one");
      expect(sessions.size).toBe(0);

      const r2 = await driver.exec("linux-box", ["echo", "two"], {});
      expect(r2.code).toBe(0);
      expect(r2.stdout).toBe("echo two");
      expect(sessions.size).toBe(0);

      await driver.put("linux-box", "/local/f.txt", "/remote/f.txt");
      expect(sessions.size).toBe(0);
    }

    // Overlapping: exec #2 and put start while exec #1's temp session is live,
    // and exec #1 kills its temp session before exec #2 captures or put finishes.
    {
      const { transport, sessions, exec1Waiting } = createZeroSessionTransport({ overlap: true });
      const driver = createDriver({
        transport,
        env: {},
        existsLocal: (p) => p === "/local/f.txt",
      });

      const pExec1 = driver.exec("linux-box", ["echo", "first"], {});
      await exec1Waiting;
      const pExec2 = driver.exec("linux-box", ["echo", "second"], {});
      const pPut = driver.put("linux-box", "/local/f.txt", "/remote/f.txt");

      const [r1, r2] = await Promise.all([pExec1, pExec2, pPut]);
      expect(r1.code).toBe(0);
      expect(r1.stdout).toBe("echo first");
      expect(r2.code).toBe(0);
      expect(r2.stdout).toBe("echo second");
      expect(sessions.size).toBe(0);
    }
  });

  test("cross-process put pins its own temporary session when another driver instance holds the only lane-tmp session", async () => {
    let nextSession = 1;
    let nextBlock = 1;
    /** @type {Map<string, { label: string }>} */
    const sessions = new Map();
    let exec1EnteredWait;
    const exec1Waiting = new Promise((r) => {
      exec1EnteredWait = r;
    });
    let releaseExec1Wait;
    const exec1MayFinish = new Promise((r) => {
      releaseExec1Wait = r;
    });
    let exec1Killed;
    const exec1Done = new Promise((r) => {
      exec1Killed = r;
    });
    let exec1SessionId = null;
    const cpInvocations = [];

    const { transport } = createFakeTransport(async (args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "ls") {
        return {
          code: 0,
          stdout: JSON.stringify(
            Array.from(sessions.entries()).map(([session_id, meta]) => ({
              session_id,
              label: meta.label,
            })),
          ),
        };
      }
      if (sub[0] === "api" && sub[2] === "session.create") {
        const payload = JSON.parse(sub[3] ?? "{}");
        const sid = `session:xproc-${nextSession++}`;
        sessions.set(sid, { label: typeof payload.label === "string" ? payload.label : "" });
        return { code: 0, stdout: JSON.stringify({ session_id: sid }) };
      }
      if (sub[0] === "api" && sub[4] === "session.new_block") {
        const sid = sub[3];
        if (!sessions.has(sid)) return { code: 3, stderr: `Error: session ${sid} not found` };
        return { code: 0, stdout: JSON.stringify({ block_id: `block:xb-${nextBlock++}` }) };
      }
      if (sub[0] === "wait") {
        exec1SessionId = sub[2];
        exec1EnteredWait();
        await exec1MayFinish;
        return { code: 0, stdout: JSON.stringify({ exit_code: 0 }) };
      }
      if (sub[0] === "capture") {
        if (!sessions.has(sub[2])) return { code: 3, stderr: `Error: session ${sub[2]} not found` };
        return { code: 0, stdout: frameExecOutput({ code: 0, stdout: "ok" }) };
      }
      if (sub[0] === "block" && sub[1] === "close") {
        return { code: 0, stdout: "" };
      }
      if (sub[0] === "cp") {
        cpInvocations.push(sub);
        if (sub[1] !== "-s") {
          const picked = sessions.keys().next().value;
          releaseExec1Wait();
          await exec1Done;
          if (!picked || !sessions.has(picked)) {
            return { code: 3, stderr: `Error: session ${picked ?? "none"} not found` };
          }
          return { code: 0, stdout: "" };
        }
        const sid = sub[2];
        releaseExec1Wait();
        await exec1Done;
        if (!sessions.has(sid)) return { code: 3, stderr: `Error: session ${sid} not found` };
        return { code: 0, stdout: "" };
      }
      if (sub[0] === "kill") {
        sessions.delete(sub[1]);
        if (sub[1] === exec1SessionId) exec1Killed();
        return { code: 0, stdout: "" };
      }
      return { code: 1, stderr: `unexpected: ${sub.join(" ")}` };
    });

    const driver1 = createDriver({ transport, env: {} });
    const driver2 = createDriver({
      transport,
      env: {},
      existsLocal: (p) => p === "/local/x.txt",
    });

    const pExec = driver1.exec("linux-box", ["echo", "ok"], {});
    await exec1Waiting;
    const pPut = driver2.put("linux-box", "/local/x.txt", "/remote/x.txt");

    const [execRes] = await Promise.all([pExec, pPut]);
    expect(execRes.code).toBe(0);
    expect(cpInvocations.length).toBe(1);
    expect(cpInvocations[0][1]).toBe("-s");
    expect(cpInvocations[0][2]).not.toBe(exec1SessionId);
    expect(sessions.size).toBe(0);
  });

  test("user session labeled lane-tmp-release is treated as a normal persistent session by open and exec", async () => {
    const { transport, calls } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "ls") {
        return {
          code: 0,
          stdout: JSON.stringify([{ session_id: "session:user-rel", label: "lane-tmp-release" }]),
        };
      }
      if (sub[0] === "api" && sub[4] === "session.new_window") {
        return { code: 0, stdout: JSON.stringify({ window_id: "win:w1" }) };
      }
      if (sub[0] === "session" && sub[1] === "inspect") {
        return {
          code: 0,
          stdout: JSON.stringify({
            session_id: "session:user-rel",
            windows: [{ window_id: "win:w1", panes: [{ block_id: "block:p1" }] }],
          }),
        };
      }
      if (sub[0] === "api" && sub[4] === "session.new_block") {
        return { code: 0, stdout: JSON.stringify({ block_id: "block:b1" }) };
      }
      if (sub[0] === "wait") {
        return { code: 0, stdout: JSON.stringify({ exit_code: 0 }) };
      }
      if (sub[0] === "capture") {
        return { code: 0, stdout: frameExecOutput({ code: 0, stdout: "hi" }) };
      }
      if (sub[0] === "block" && sub[1] === "close") {
        return { code: 0, stdout: "" };
      }
      return { code: 1, stderr: `unexpected: ${sub.join(" ")}` };
    });

    const driver = createDriver({ transport, env: {} });
    const ref = await driver.open("linux-box", {
      mode: "window",
      name: "w1",
      windows: [{ panes: [{ cwd: "/repo" }] }],
    });
    expect(decodeRef(ref).sessionId).toBe("session:user-rel");

    const execRes = await driver.exec("linux-box", ["echo", "hi"], {});
    expect(execRes.code).toBe(0);
    expect(execRes.stdout).toBe("hi");
    const stripped = calls.map((c) => stripHostPrefix(c.args));
    expect(stripped.some((sub) => sub[0] === "api" && sub[2] === "session.create")).toBe(false);
  });

  test("fresh put recovers when the last persistent session exits between discovery and copy", async () => {
    /** @type {Map<string, { label: string }>} */
    const sessions = new Map([["session:user", { label: "user-work" }]]);
    let lsCount = 0;

    const { transport, calls } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "ls") {
        lsCount += 1;
        const list = Array.from(sessions.entries()).map(([session_id, meta]) => ({
          session_id,
          label: meta.label,
        }));
        if (lsCount === 1) {
          sessions.delete("session:user");
        }
        return { code: 0, stdout: JSON.stringify(list) };
      }
      if (sub[0] === "api" && sub[2] === "session.create") {
        const payload = JSON.parse(sub[3] ?? "{}");
        const sid = "session:temp-recover-1";
        sessions.set(sid, { label: typeof payload.label === "string" ? payload.label : "" });
        return { code: 0, stdout: JSON.stringify({ session_id: sid }) };
      }
      if (sub[0] === "cp" && sub[1] === "-s") {
        const sid = sub[2];
        if (!sessions.has(sid)) {
          return { code: 3, stderr: `Error: session ${sid} not found` };
        }
        return { code: 0, stdout: "" };
      }
      if (sub[0] === "kill") {
        sessions.delete(sub[1]);
        return { code: 0, stdout: "" };
      }
      return { code: 1, stderr: `unexpected: ${sub.join(" ")}` };
    });

    const driver = createDriver({
      transport,
      env: {},
      existsLocal: (p) => p === "/local/src.txt",
    });

    await driver.put("linux-box", "/local/src.txt", "/remote/dest.txt");

    expect(sessions.size).toBe(0);
    const stripped = calls.map((c) => stripHostPrefix(c.args));
    expect(stripped).toEqual([
      ["ls", "--json"],
      ["cp", "-s", "session:user", "--", "/local/src.txt", ":/remote/dest.txt"],
      ["ls", "--json"],
      ["api", "call", "session.create", expect.stringMatching(/^\{"label":"lane-tmp-[0-9a-f]{8}"\}$/)],
      ["cp", "-s", "session:temp-recover-1", "--", "/local/src.txt", ":/remote/dest.txt"],
      ["kill", "session:temp-recover-1"],
    ]);
  });

  test("put does not create a temporary session when defaultSession is explicitly configured", async () => {
    const { transport, calls } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "cp") {
        return {
          code: 3,
          stderr: "Error: the server has no session to hold the copy's block; create one with rex new",
        };
      }
      return { code: 1, stderr: `unexpected: ${sub.join(" ")}` };
    });

    const driver = createDriver({
      transport,
      env: {},
      defaultSession: "session:explicit-1",
      existsLocal: (p) => p === "/local/src.txt",
    });

    await expect(driver.put("win-box", "/local/src.txt", "C:\\work\\dest.txt")).rejects.toThrow(
      /rex cp failed \(3\)/,
    );

    const stripped = calls.map((c) => stripHostPrefix(c.args));
    expect(stripped).toEqual([["cp", "-s", "session:explicit-1", "--", "/local/src.txt", ":/C:/work/dest.txt"]]);
  });

  test("keys passes leading-dash keys after -- terminator", async () => {
    const { transport, calls } = createFakeTransport(() => ({ code: 0, stdout: "" }));
    const driver = createDriver({ transport, env: {} });
    const ref = encodeRef({
      v: 1,
      kind: "window",
      host: null,
      sessionId: "session:s1",
      windowId: "window:w1",
      blockId: "block:b1",
    });
    await driver.keys(ref, ["-", "PageUp"]);
    expect(stripHostPrefix(calls[0].args)).toEqual(["send-key", "-s", "session:s1", "-b", "block:b1", "--", "-", "pageup"]);
  });

  test("status returns null when shell has foreground even with stale program_status record, throws on corrupt JSON, and extracts Windows app basename", async () => {
    let mode = "shell-with-record";
    const { transport } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] !== "block" || sub[1] !== "call") return { code: 0, stdout: "{}" };
      const method = sub[6];
      if (method === "com.superlogical.terminal.process") {
        if (mode === "shell-with-record") {
          return { stdout: JSON.stringify({ child: { pid: 10, name: "zsh" }, foreground: { pid: 10, name: "zsh" } }) };
        }
        if (mode === "corrupt") {
          return { stdout: "not valid json" };
        }
        return {
          stdout: JSON.stringify({
            foreground: { pid: 77, command: "C:\\Program Files\\nodejs\\node.exe" },
          }),
        };
      }
      if (method === "com.superlogical.terminal.program_status") {
        return {
          stdout: JSON.stringify({
            records: [{ state: "working", updated_at: "2026-06-01T12:00:05Z" }],
          }),
        };
      }
      return { stdout: JSON.stringify({ title: "Win" }) };
    });

    const driver = createDriver({ transport, env: {} });
    const ref = encodeRef({
      v: 1,
      kind: "window",
      host: null,
      sessionId: "session:s1",
      windowId: "window:w1",
      blockId: "block:b1",
    });

    expect(await driver.status(ref)).toBeNull();

    mode = "corrupt";
    await expect(driver.status(ref)).rejects.toThrow(LaneError);

    mode = "win-app";
    const obs = await driver.status(ref);
    expect(obs?.app).toBe("node.exe");
    expect(obs?.state).toBe("working");
  });

  test("alive treats exit code 3 as not-found even when window name contains timeout", async () => {
    const { transport } = createFakeTransport(() => ({
      code: 3,
      stderr: 'window "timeout-unreachable" not found',
    }));
    const driver = createDriver({ transport, env: {} });
    const ref = encodeRef({
      v: 1,
      kind: "window",
      host: null,
      sessionId: "session:s1",
      windowId: "window:w1",
      blockId: "block:b1",
    });
    expect(await driver.alive(ref)).toBe(false);
  });

  test("remote status measures and caches remote host clock offset for both ahead and behind clocks", async () => {
    for (const [hostName, offsetSec] of [
      ["ahead-host", 30],
      ["behind-host", -30],
    ]) {
      const localBaseMs = Date.parse("2026-06-01T12:00:00.000Z");
      const remoteAtMs = localBaseMs + offsetSec * 1000;
      const { transport, streams } = createFakeTransport((args) => {
        const sub = stripHostPrefix(args);
        if (sub[0] === "block" && sub[1] === "call") {
          const method = sub[6];
          if (method === "com.superlogical.terminal.process") {
            return { stdout: JSON.stringify({ foreground: { pid: 42, name: "claude" } }) };
          }
          if (method === "com.superlogical.terminal.program_status") {
            return {
              stdout: JSON.stringify({
                records: [
                  {
                    state: "done",
                    updated_at: new Date(remoteAtMs - 5000).toISOString(),
                    owner: { pid: 42, name: "claude" },
                  },
                ],
              }),
            };
          }
          return { stdout: JSON.stringify({ title: "" }) };
        }
        return { code: 0, stdout: "{}" };
      });

      const origSpawnStream = transport.spawnStream;
      transport.spawnStream = (args, opts) => {
        const stream = origSpawnStream(args, opts);
        queueMicrotask(() => {
          streams.at(-1).emitLine(
            JSON.stringify({
              type: "session_event",
              payload: {
                session_id: "session:s1",
                event: {
                  type: "client_connected",
                  payload: { connected_at: new Date(remoteAtMs).toISOString() },
                },
              },
            }),
          );
        });
        return stream;
      };

      const driver = createDriver({ transport, env: {}, now: () => new Date(localBaseMs) });
      const ref = encodeRef({
        v: 1,
        kind: "window",
        host: hostName,
        sessionId: "session:s1",
        windowId: "window:w1",
        blockId: "block:b1",
      });

      const obs1 = await driver.status(ref);
      expect(obs1?.now).toBe(new Date(remoteAtMs).toISOString());
      expect(streams.length).toBe(1);

      const obs2 = await driver.status(ref);
      expect(obs2?.now).toBe(new Date(remoteAtMs).toISOString());
      expect(streams.length).toBe(1);
    }
  });

  test("watch recovers state missed before attach via client_connected, avoids duplicate initial emit, aborts in-flight calls, and rejects on unexpected disconnect", async () => {
    let state = "unknown";
    /** @type {AbortSignal[]} */
    const seenSignals = [];
    const { transport, streams } = createFakeTransport((args, opts) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "block" && sub[1] === "call") {
        if (opts?.signal) seenSignals.push(opts.signal);
        const method = sub[6];
        if (method === "com.superlogical.terminal.process") {
          return { stdout: JSON.stringify({ foreground: { pid: 50, name: "claude" } }) };
        }
        if (method === "com.superlogical.terminal.program_status") {
          if (state === "working") {
            return {
              stdout: JSON.stringify({
                records: [{ state: "working", updated_at: "2026-06-01T12:00:05Z", owner: { pid: 50, name: "claude" } }],
              }),
            };
          }
          return { stdout: JSON.stringify({ records: [] }) };
        }
        return { stdout: JSON.stringify({ title: "" }) };
      }
      return { code: 0, stdout: "{}" };
    });

    const driver = createDriver({ transport, env: {}, timings: { watchAttachSyncMs: 0 } });
    const ref = encodeRef({
      v: 1,
      kind: "window",
      host: null,
      sessionId: "session:s1",
      windowId: "window:w1",
      blockId: "block:b1",
    });

    const seen = [];
    const ac = new AbortController();
    const watchP = driver.watch(ref, (obs) => seen.push(obs), ac.signal);
    await new Promise((r) => setTimeout(r, 10));
    expect(seen).toEqual([]);

    state = "working";
    streams[0].emitLine(
      JSON.stringify({
        type: "session_event",
        payload: { session_id: "session:s1", event: { type: "client_connected", payload: {} } },
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(seen.length).toBe(1);
    expect(seen[0]?.state).toBe("working");

    streams[0].emitLine(
      JSON.stringify({
        type: "session_event",
        payload: { session_id: "session:s1", event: { type: "client_connected", payload: {} } },
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(seen.length).toBe(1);

    expect(seenSignals.length).toBeGreaterThan(0);
    ac.abort();
    await watchP;
    expect(seenSignals.every((s) => s.aborted)).toBe(true);

    const acDisc = new AbortController();
    const discPromise = driver.watch(ref, () => {}, acDisc.signal);
    streams[1].emitClose(1, "ssh disconnected");
    await expect(discPromise).rejects.toThrow(LaneError);
  });

  test("exec creates and kills a temporary session when host has zero sessions", async () => {
    const { transport, calls } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "ls") return { stdout: "[]" };
      if (sub[0] === "api" && sub[2] === "session.create") return { stdout: JSON.stringify({ session_id: "session:tmp" }) };
      if (sub[0] === "api" && sub[4] === "session.new_block") return { stdout: JSON.stringify({ block_id: "block:tmp" }) };
      if (sub[0] === "wait") return { stdout: JSON.stringify({ exit_code: 0 }) };
      if (sub[0] === "capture") return { stdout: frameExecOutput({ code: 0, stdout: "ok" }) };
      return { code: 0, stdout: "" };
    });

    const driver = createDriver({ transport, env: {} });
    const res = await driver.exec(null, ["echo", "ok"], {});
    expect(res).toEqual({ code: 0, stdout: "ok", stderr: "" });
    const stripped = calls.map((c) => stripHostPrefix(c.args));
    expect(stripped).toContainEqual([
      "api",
      "call",
      "session.create",
      expect.stringMatching(/^\{"label":"lane-tmp-[0-9a-f]+"\}$/),
    ]);
    expect(stripped).toContainEqual(["block", "close", "-s", "session:tmp", "block:tmp"]);
    expect(stripped).toContainEqual(["kill", "session:tmp"]);
  });

  test("epoch and adopt throw LaneError on transport timeout while exec wait timeout still returns code 1", async () => {
    const { transport } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "whoami") return { stdout: JSON.stringify({ api_revision: 37 }) };
      if (sub[0] === "api" && sub[2] === "server.status") {
        return { code: 124, timedOut: true, stderr: "timeout" };
      }
      if (sub[0] === "api" && sub[2] === "target.resolve") {
        return { code: 124, timedOut: true, stderr: "timeout" };
      }
      if (sub[0] === "ls") return { stdout: JSON.stringify([{ session_id: "session:s1" }]) };
      if (sub[0] === "api" && sub[4] === "session.new_block") {
        return { stdout: JSON.stringify({ block_id: "block:b1" }) };
      }
      if (sub[0] === "wait") {
        return { code: 124, timedOut: true, stderr: "timeout" };
      }
      return { code: 0, stdout: "{}" };
    });

    const driver = createDriver({ transport, env: {} });
    await expect(driver.epoch("linux-box")).rejects.toThrow(LaneError);
    await expect(driver.adopt("linux-box", "block:b1")).rejects.toThrow(LaneError);

    const execRes = await driver.exec("linux-box", ["sleep", "30"], { timeoutMs: 100 });
    expect(execRes.code).toBe(1);
    expect(execRes.stderr).toMatch(/timed out/i);
  });

  test("watch runs client_connected attach sync even after fallback timer fires on slow connections", async () => {
    let phase = 0;
    const { transport, streams } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "block" && sub[1] === "call") {
        const method = sub[6];
        if (method.endsWith("process")) return { stdout: JSON.stringify({ foreground: { pid: 90, name: "claude" } }) };
        if (method.endsWith("title")) return { stdout: JSON.stringify({ title: "Claude" }) };
        if (method.endsWith("program_status")) {
          if (phase === 0) return { stdout: "[]" };
          return {
            stdout: JSON.stringify([
              { state: "working", updated_at: "2026-12-08T12:00:05.000Z", owner: { pid: 90, name: "claude" } },
            ]),
          };
        }
      }
      return { code: 0, stdout: "{}" };
    });

    const driver = createDriver({
      transport,
      env: {},
      now: () => new Date("2026-12-08T12:00:05.500Z"),
      timings: { watchAttachSyncMs: 20 },
    });
    const ref = encodeRef({ host: null, kind: "window", sessionId: "session:s1", windowId: "window:w1", blockId: "block:b1" });

    const seen = [];
    const ac = new AbortController();
    const watchPromise = driver.watch(ref, (obs) => {
      seen.push(obs);
      if (obs?.state === "working") ac.abort();
    }, ac.signal);

    await new Promise((r) => setTimeout(r, 45));
    expect(seen).toEqual([]);

    phase = 1;
    streams[0].emitLine(
      JSON.stringify({
        type: "session_event",
        payload: {
          session_id: "session:s1",
          event: { type: "client_connected", payload: { connected_at: "2026-12-08T12:00:05.500Z" } },
        },
      }),
    );

    await watchPromise;
    expect(seen.length).toBe(1);
    expect(seen[0]?.state).toBe("working");
  });

  test("remote status does not cache 0 on transient clock probe failure and floors now at activeAt under asymmetric RTT", async () => {
    let clockNowMs = Date.parse("2026-12-08T12:00:00.915Z");
    let probeAttempt = 0;

    const { transport, calls, streams } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "block" && sub[1] === "call") {
        const method = sub[6];
        if (method.endsWith("process")) return { stdout: JSON.stringify({ foreground: { pid: 77, name: "claude" } }) };
        if (method.endsWith("title")) return { stdout: JSON.stringify({ title: "Claude" }) };
        if (method.endsWith("program_status")) {
          return {
            stdout: JSON.stringify([
              { state: "working", updated_at: "2026-12-08T12:02:01.000Z", owner: { pid: 77, name: "claude" } },
            ]),
          };
        }
      }
      if (sub[0] === "ls") return { code: 1, stderr: "transient ls error" };
      return { code: 0, stdout: "{}" };
    });

    let streamSpawns = 0;
    const origSpawnStream = transport.spawnStream;
    transport.spawnStream = (args, opts) => {
      streamSpawns += 1;
      probeAttempt += 1;
      const stream = origSpawnStream(args, opts);
      const ctrl = streams[streams.length - 1];
      if (probeAttempt === 1) {
        queueMicrotask(() => ctrl.emitClose(1, "transient disconnect"));
      } else {
        queueMicrotask(() => {
          ctrl.emitLine(
            JSON.stringify({
              type: "session_event",
              payload: {
                session_id: "session:s1",
                event: { type: "client_connected", payload: { connected_at: "2026-12-08T12:02:00.915Z" } },
              },
            }),
          );
        });
      }
      return stream;
    };

    const driver = createDriver({
      transport,
      env: {},
      now: () => new Date(clockNowMs),
      timings: { clockProbeTimeoutMs: 50 },
    });
    const ref = encodeRef({ host: "linux-box", kind: "window", sessionId: "session:s1", windowId: "window:w1", blockId: "block:b1" });

    const first = await driver.status(ref);
    expect(first?.now).toBe("2026-12-08T12:02:01.000Z");
    expect(streamSpawns).toBe(1);

    const second = await driver.status(ref);
    expect(streamSpawns).toBe(2);
    expect(second?.activeAt).toBe("2026-12-08T12:02:01.000Z");
    expect(second?.now).toBe("2026-12-08T12:02:01.000Z");

    clockNowMs = Date.parse("2026-12-08T12:00:02.915Z");
    const third = await driver.status(ref);
    expect(streamSpawns).toBe(2);
    expect(third?.now).toBe("2026-12-08T12:02:02.000Z");
    expect(calls.some((c) => stripHostPrefix(c.args)[0] === "ls")).toBe(true);
  });

  test("cold remote watch reuses its own client_connected for clock offset and abort stops clock probe before spawning exec blocks", async () => {
    const { transport, calls, streams } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "block" && sub[1] === "call") {
        const method = sub[6];
        if (method.endsWith("process")) return { stdout: JSON.stringify({ foreground: { pid: 55, name: "claude" } }) };
        if (method.endsWith("title")) return { stdout: JSON.stringify({ title: "Claude" }) };
        if (method.endsWith("program_status")) {
          return {
            stdout: JSON.stringify([
              { state: "working", updated_at: "2026-12-08T12:05:00.000Z", owner: { pid: 55, name: "claude" } },
            ]),
          };
        }
      }
      return { code: 0, stdout: "{}" };
    });

    const driverWarm = createDriver({
      transport,
      env: {},
      now: () => new Date("2026-12-08T12:00:00.000Z"),
      timings: { watchAttachSyncMs: 250 },
    });
    const ref = encodeRef({ host: "linux-box", kind: "window", sessionId: "session:s1", windowId: "window:w1", blockId: "block:b1" });

    const seen = [];
    const ac1 = new AbortController();
    const watch1 = driverWarm.watch(ref, (obs) => {
      seen.push(obs);
      if (obs?.state === "working") ac1.abort();
    }, ac1.signal);

    expect(streams.length).toBe(1);
    streams[0].emitLine(
      JSON.stringify({
        type: "session_event",
        payload: {
          session_id: "session:s1",
          event: { type: "client_connected", payload: { connected_at: "2026-12-08T12:05:05.000Z" } },
        },
      }),
    );
    await watch1;
    expect(streams.length).toBe(1);
    expect(seen[0]?.now).toBe("2026-12-08T12:05:05.000Z");

    const abortCalls = [];
    const abortStreams = [];
    let resolveLs = null;
    const abortTransport = {
      run(args, opts) {
        abortCalls.push({ args, opts });
        const sub = stripHostPrefix(args);
        if (sub[0] === "block" && sub[1] === "call") {
          const method = sub[6];
          if (method.endsWith("process")) return Promise.resolve({ code: 0, stdout: JSON.stringify({ foreground: { pid: 55, name: "claude" } }), stderr: "", timedOut: false, spawnError: null });
          if (method.endsWith("title")) return Promise.resolve({ code: 0, stdout: JSON.stringify({ title: "Claude" }), stderr: "", timedOut: false, spawnError: null });
          if (method.endsWith("program_status")) return Promise.resolve({ code: 0, stdout: JSON.stringify([{ state: "working", updated_at: "2026-12-08T12:00:00.000Z", owner: { pid: 55, name: "claude" } }]), stderr: "", timedOut: false, spawnError: null });
        }
        if (sub[0] === "ls") {
          return new Promise((resolve) => {
            resolveLs = () => resolve({ code: 0, stdout: JSON.stringify([{ session_id: "session:s1" }]), stderr: "", timedOut: false, spawnError: null });
          });
        }
        return Promise.resolve({ code: 0, stdout: "{}", stderr: "", timedOut: false, spawnError: null });
      },
      spawnStream(args, opts) {
        let onCloseCb = () => {};
        const s = {
          args,
          opts,
          killed: false,
          onLine() {},
          onClose(cb) {
            onCloseCb = cb;
          },
          emitClose(code, stderr) {
            onCloseCb(code, stderr);
          },
          kill() {
            s.killed = true;
          },
        };
        abortStreams.push(s);
        return s;
      },
    };

    const driverAbort = createDriver({
      transport: abortTransport,
      env: {},
      timings: { watchAttachSyncMs: 0, clockProbeTimeoutMs: 5000 },
    });
    const ac2 = new AbortController();
    const watch2 = driverAbort.watch(ref, () => {}, ac2.signal);
    await new Promise((r) => setTimeout(r, 5));
    expect(abortStreams.length).toBe(2);
    abortStreams[1].emitClose(1, "no events");
    await new Promise((r) => setTimeout(r, 5));
    expect(resolveLs).not.toBeNull();
    ac2.abort();
    resolveLs();
    await watch2;
    const execBlockCalls = abortCalls.filter((c) => stripHostPrefix(c.args)[4] === "session.new_block");
    expect(execBlockCalls.length).toBe(0);
    expect(calls.filter((c) => stripHostPrefix(c.args)[4] === "session.new_block").length).toBe(0);
  });

  test("open calls selectSessionOnClient on focus:true for remote and empty hosts and applies Pane.focus on brand-new grouped session when focus:false", async () => {
    const { transport, calls } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "whoami") return { stdout: JSON.stringify({ api_revision: 37 }) };
      if (sub[0] === "ls") return { stdout: "[]" };
      if (sub[0] === "api" && sub[2] === "session.create") {
        return {
          stdout: JSON.stringify({
            session_id: "session:new1",
            initial_windows: [{ window_id: "window:nw1", block_ids: ["block:nb1", "block:nb2"] }],
          }),
        };
      }
      if (sub[0] === "api" && sub[4] === "session.new_window") {
        return { stdout: JSON.stringify({ window_id: "window:rw1", block_ids: ["block:rb1"] }) };
      }
      return { code: 0, stdout: "{}" };
    });

    const driver = createDriver({ transport, env: {} });

    await driver.open("linux-box", {
      name: "rem",
      mode: "window",
      focus: true,
      windows: [{ panes: [{ cwd: "/tmp", agent: true }] }],
    });
    expect(calls.map((c) => stripHostPrefix(c.args))).toContainEqual([
      "do",
      "session.select",
      "--args",
      JSON.stringify({ session_id: "session:new1" }),
    ]);

    calls.length = 0;
    await driver.open(null, {
      name: "emp",
      mode: "window",
      focus: true,
      windows: [{ panes: [{ cwd: "/tmp", agent: true }] }],
    });
    expect(calls.map((c) => stripHostPrefix(c.args))).toContainEqual([
      "do",
      "session.select",
      "--args",
      JSON.stringify({ session_id: "session:new1" }),
    ]);

    calls.length = 0;
    await driver.open(null, {
      name: "grp",
      mode: "window",
      focus: false,
      group: { project: "alpha" },
      windows: [
        {
          panes: [
            { cwd: "/tmp", agent: true },
            { cwd: "/tmp", split: "horizontal", focus: true },
          ],
        },
      ],
    });
    const grpStripped = calls.map((c) => stripHostPrefix(c.args));
    expect(grpStripped).toContainEqual(["block", "focus", "-s", "session:new1", "block:nb2"]);
    expect(grpStripped.some((a) => a[0] === "do" && a[1] === "session.select")).toBe(false);
  });

  test("isShellForeground falls through empty fg.name and selectProgramStatus treats empty owner.name as omitted", async () => {
    const picked = selectProgramStatus(
      [{ state: "working", updated_at: "2026-12-08T12:00:00Z", owner: { pid: 50, name: "" } }],
      { pid: 50, name: "claude" },
    );
    expect(picked?.state).toBe("working");

    const { transport } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "block" && sub[1] === "call") {
        const method = sub[6];
        if (method.endsWith("process")) {
          return { stdout: JSON.stringify({ foreground: { pid: 42, name: "", argv0: "-zsh" } }) };
        }
        if (method.endsWith("title")) return { stdout: JSON.stringify({ title: "zsh" }) };
        if (method.endsWith("program_status")) {
          return { stdout: JSON.stringify([{ state: "working", updated_at: "2026-12-08T12:00:00Z" }]) };
        }
      }
      return { code: 0, stdout: "{}" };
    });

    const driver = createDriver({ transport, env: {} });
    const ref = encodeRef({ host: null, kind: "window", sessionId: "session:s1", windowId: "window:w1", blockId: "block:b1" });
    expect(await driver.status(ref)).toBeNull();
  });

  test("overlapping status() reads across done -> working -> done with watch running keep changedAt from the same read in every order", async () => {
    const snapshots = {
      done1: { state: "done", updated_at: "2026-06-01T12:00:10.000Z" },
      working: { state: "working", updated_at: "2026-06-01T12:00:20.000Z" },
      done2: { state: "done", updated_at: "2026-06-01T12:00:30.000Z" },
    };

    const ref = encodeRef({
      v: 1,
      kind: "window",
      host: null,
      sessionId: "session:s1",
      windowId: "window:w1",
      blockId: "block:b1",
    });

    const cases = [
      { first: snapshots.done1, second: snapshots.working, releaseOrder: ["first", "second"] },
      { first: snapshots.done1, second: snapshots.working, releaseOrder: ["second", "first"] },
      { first: snapshots.working, second: snapshots.done2, releaseOrder: ["first", "second"] },
      { first: snapshots.working, second: snapshots.done2, releaseOrder: ["second", "first"] },
      { first: snapshots.done1, second: snapshots.done2, releaseOrder: ["first", "second"] },
      { first: snapshots.done1, second: snapshots.done2, releaseOrder: ["second", "first"] },
    ];

    for (const tc of cases) {
      let current = snapshots.done1;
      /** @type {Array<{ snapshot: { state: string, updated_at: string }, resolve: () => void, promise: Promise<void> }>} */
      const pendingGates = [];

      const queueGate = (snapshot) => {
        let resolve;
        const promise = new Promise((r) => {
          resolve = r;
        });
        const gate = { snapshot, resolve, promise };
        pendingGates.push(gate);
        return gate;
      };

      const { transport, streams } = createFakeTransport(async (args, opts) => {
        const sub = stripHostPrefix(args);
        if (sub[0] !== "block" || sub[1] !== "call") return { code: 0, stdout: "{}" };
        const method = sub[6];
        if (method.endsWith("process")) {
          return { stdout: JSON.stringify({ foreground: { pid: 42, name: "claude" } }) };
        }
        if (method.endsWith("title")) {
          return { stdout: JSON.stringify({ title: "Claude" }) };
        }
        if (method.endsWith("program_status")) {
          const isWatchRead = Boolean(opts?.signal);
          if (!isWatchRead && pendingGates.length > 0) {
            const gate = pendingGates.shift();
            await gate.promise;
            return {
              stdout: JSON.stringify({
                records: [{ ...gate.snapshot, owner: { pid: 42, name: "claude" } }],
              }),
            };
          }
          const snap = current;
          return {
            stdout: JSON.stringify({
              records: [{ ...snap, owner: { pid: 42, name: "claude" } }],
            }),
          };
        }
        return { code: 0, stdout: "{}" };
      });

      const driver = createDriver({
        transport,
        env: {},
        now: () => new Date("2026-06-01T12:00:35.000Z"),
        timings: { watchAttachSyncMs: 0 },
      });

      const watched = [];
      const ac = new AbortController();
      const watchPromise = driver.watch(ref, (obs) => watched.push(obs), ac.signal);

      const emitEvent = () => {
        streams[0].emitLine(
          JSON.stringify({
            type: "session_event",
            payload: {
              session_id: "session:s1",
              event: {
                type: "block_event",
                payload: { block_id: "block:b1", name: "program_status_changed", payload: {} },
              },
            },
          }),
        );
      };

      streams[0].emitLine(
        JSON.stringify({
          type: "session_event",
          payload: { session_id: "session:s1", event: { type: "client_connected", payload: {} } },
        }),
      );
      await new Promise((r) => setTimeout(r, 10));

      current = tc.first;
      emitEvent();
      await new Promise((r) => setTimeout(r, 10));

      const gateFirst = queueGate(tc.first);
      const pFirst = driver.status(ref);

      if (tc.first === snapshots.done1 && tc.second === snapshots.done2) {
        current = snapshots.working;
        emitEvent();
        await new Promise((r) => setTimeout(r, 10));
      }

      current = tc.second;
      emitEvent();
      await new Promise((r) => setTimeout(r, 10));

      const gateSecond = queueGate(tc.second);
      const pSecond = driver.status(ref);

      const gatesByName = { first: gateFirst, second: gateSecond };
      for (const name of tc.releaseOrder) {
        gatesByName[name].resolve();
        await new Promise((r) => setTimeout(r, 5));
      }

      const [obsFirst, obsSecond] = await Promise.all([pFirst, pSecond]);
      expect(obsFirst?.state).toBe(tc.first.state);
      expect(obsFirst?.changedAt).toBe(tc.first.updated_at);
      expect(obsFirst?.activeAt).toBe(tc.first.updated_at);

      expect(obsSecond?.state).toBe(tc.second.state);
      expect(obsSecond?.changedAt).toBe(tc.second.updated_at);
      expect(obsSecond?.activeAt).toBe(tc.second.updated_at);

      current = snapshots.done2;
      emitEvent();
      await new Promise((r) => setTimeout(r, 10));

      const obsFinal = await driver.status(ref);
      expect(obsFinal?.state).toBe("done");
      expect(obsFinal?.changedAt).toBe(snapshots.done2.updated_at);
      expect(obsFinal?.activeAt).toBe(snapshots.done2.updated_at);

      ac.abort();
      await watchPromise;

      expect(watched.length).toBeGreaterThan(0);
      for (const obs of watched) {
        expect(obs).not.toBeNull();
        expect(obs.changedAt).toBe(obs.activeAt);
      }
    }
  });

  test("buildStatusObservation maps one reply to one observation with changedAt <= activeAt <= now on every row", () => {
    const fg = { foreground: { pid: 42, name: "claude" } };
    const rows = [
      {
        name: "working record",
        input: {
          programStatus: { records: [{ state: "working", updated_at: "2026-06-01T12:00:05.900Z", owner: { pid: 42, name: "claude" } }] },
          process: fg,
          title: "Agent",
          hostNowMs: Date.parse("2026-06-01T12:00:08.200Z"),
        },
        expected: {
          state: "working",
          changedAt: "2026-06-01T12:00:05.000Z",
          activeAt: "2026-06-01T12:00:05.000Z",
          now: "2026-06-01T12:00:08.000Z",
          title: "Agent",
          app: "claude",
        },
      },
      {
        name: "host clock behind updated_at floors now at activeAt",
        input: {
          programStatus: [{ state: "done", updated_at: "2026-06-01T12:00:20.400Z", owner: { pid: 42, name: "claude" } }],
          process: fg,
          title: undefined,
          hostNowMs: Date.parse("2026-06-01T12:00:19.100Z"),
        },
        expected: {
          state: "done",
          changedAt: "2026-06-01T12:00:20.000Z",
          activeAt: "2026-06-01T12:00:20.000Z",
          now: "2026-06-01T12:00:20.000Z",
          app: "claude",
        },
      },
      {
        name: "unrecognized state normalizes to unknown",
        input: {
          programStatus: { statuses: [{ state: "bogus", updated_at: "2026-06-01T12:00:10.000Z", owner: { pid: 42, name: "claude" } }] },
          process: fg,
          title: "T",
          hostNowMs: Date.parse("2026-06-01T12:00:11.000Z"),
        },
        expected: {
          state: "unknown",
          changedAt: "2026-06-01T12:00:10.000Z",
          activeAt: "2026-06-01T12:00:10.000Z",
          now: "2026-06-01T12:00:11.000Z",
          title: "T",
          app: "claude",
        },
      },
      {
        name: "no eligible record returns unknown with null timestamps",
        input: {
          programStatus: { records: [] },
          process: fg,
          title: "T",
          hostNowMs: Date.parse("2026-06-01T12:00:11.999Z"),
        },
        expected: {
          state: "unknown",
          changedAt: null,
          activeAt: null,
          now: "2026-06-01T12:00:11.000Z",
          title: "T",
          app: "claude",
        },
      },
      {
        name: "shell foreground returns null",
        input: {
          programStatus: { records: [{ state: "working", updated_at: "2026-06-01T12:00:10.000Z" }] },
          process: { foreground: { pid: 10, name: "bash" } },
          title: "Shell",
          hostNowMs: Date.parse("2026-06-01T12:00:11.000Z"),
        },
        expected: null,
      },
      {
        name: "last_exit returns null",
        input: {
          programStatus: { records: [{ state: "done", updated_at: "2026-06-01T12:00:10.000Z" }] },
          process: { foreground: { pid: 42, name: "claude" }, last_exit: { exit_code: 0 } },
          title: "Done",
          hostNowMs: Date.parse("2026-06-01T12:00:11.000Z"),
        },
        expected: null,
      },
    ];

    for (const row of rows) {
      const obs = buildStatusObservation(row.input);
      expect(obs).toEqual(row.expected);
      if (obs && obs.changedAt !== null && obs.activeAt !== null) {
        expect(Date.parse(obs.changedAt)).toBeLessThanOrEqual(Date.parse(obs.activeAt));
        expect(Date.parse(obs.activeAt)).toBeLessThanOrEqual(Date.parse(obs.now));
      }
    }
  });

  test("status() keeps /usr/bin/login foreground as null (startup, idle non-job-control shells, nested login) while detecting exec-launched agent in its own PGID", async () => {
    const loginProc = { pid: 47720, user_id: 0, user: "root", name: "login", path: "/usr/bin/login" };
    let mode = "login-startup-or-xonsh";

    const { transport } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "block" && sub[1] === "call") {
        const method = sub[6];
        if (method.endsWith("process")) {
          if (mode === "login-startup-or-xonsh") {
            return {
              stdout: JSON.stringify({
                last_exit: null,
                child: loginProc,
                foreground: loginProc,
              }),
            };
          }
          if (mode === "nested-login") {
            return {
              stdout: JSON.stringify({
                last_exit: null,
                child: loginProc,
                foreground: { pid: 47800, name: "login", path: "/usr/bin/login" },
                ancestors: [{ pid: 47725, name: "zsh", path: "/bin/zsh" }, loginProc],
              }),
            };
          }
          if (mode === "idle-shell") {
            return {
              stdout: JSON.stringify({
                last_exit: null,
                child: loginProc,
                foreground: { pid: 47725, name: "zsh", path: "/bin/zsh", argv0: "-zsh" },
                ancestors: [loginProc],
              }),
            };
          }
          return {
            stdout: JSON.stringify({
              last_exit: null,
              child: loginProc,
              foreground: { pid: 47900, name: "node", path: "/usr/local/bin/node" },
              ancestors: [{ pid: 47725, name: "zsh", path: "/bin/zsh" }, loginProc],
            }),
          };
        }
        if (method.endsWith("program_status")) {
          if (mode === "agent-working") {
            return {
              stdout: JSON.stringify({
                records: [
                  {
                    state: "working",
                    app: "stub",
                    updated_at: "2026-06-01T12:00:05.900Z",
                    owner: { pid: 47900, name: "node" },
                  },
                ],
                server_time: "2026-06-01T12:00:08.200Z",
              }),
            };
          }
          return { stdout: JSON.stringify({ records: [], server_time: "2026-06-01T12:00:08.200Z" }) };
        }
        if (method.endsWith("title")) {
          return { stdout: JSON.stringify({ title: "" }) };
        }
      }
      return { code: 0, stdout: "{}" };
    });

    const driver = createDriver({ transport, env: {} });
    const ref = encodeRef({
      v: 1,
      kind: "session",
      host: "macos-box",
      sessionId: "session:s1",
      windowId: "window:w1",
      blockId: "block:b1",
    });

    expect(await driver.status(ref)).toBeNull();

    mode = "nested-login";
    expect(await driver.status(ref)).toBeNull();

    mode = "idle-shell";
    expect(await driver.status(ref)).toBeNull();

    mode = "agent-unknown";
    expect(await driver.status(ref)).toEqual({
      state: "unknown",
      changedAt: null,
      activeAt: null,
      now: "2026-06-01T12:00:08.000Z",
      app: "node",
    });

    mode = "agent-working";
    expect(await driver.status(ref)).toEqual({
      state: "working",
      changedAt: "2026-06-01T12:00:05.000Z",
      activeAt: "2026-06-01T12:00:05.000Z",
      now: "2026-06-01T12:00:08.000Z",
      app: "node",
    });
  });

  test("wrapPosixLoginExec and typePaneRun isolate top-level exec under macOS /usr/bin/login without altering non-exec or non-login panes", async () => {
    const execCmd = "exec env CLAUDE_CONFIG_DIR=.stub /usr/local/bin/node /tmp/stub.mjs --agent stub --";
    expect(wrapPosixLoginExec(execCmd, "zsh", "login")).toBe(`{ ( ${execCmd} ); exit $?; }`);
    expect(wrapPosixLoginExec("FOO=1 exec claude", "/bin/bash", "/usr/bin/login")).toBe(
      "{ ( FOO=1 exec claude ); exit $?; }",
    );
    expect(wrapPosixLoginExec("export A=1; exec claude", "-zsh", "login")).toBe(
      "export A=1; { ( exec claude ); exit $?; }",
    );
    expect(wrapPosixLoginExec("cd /work && exec claude", "sh", "login")).toBe(
      "cd /work && { ( exec claude ); exit $?; }",
    );
    expect(wrapPosixLoginExec("test -d /dev/null && exec node -e '1'", "zsh", "login")).toBe(
      "test -d /dev/null && { ( exec node -e '1' ); exit $?; }",
    );
    expect(wrapPosixLoginExec("if true; then exec node -e '1'; fi", "zsh", "login")).toBe(
      "if true; then { ( exec node -e '1' ); exit $?; }; fi",
    );
    expect(wrapPosixLoginExec("exec </dev/null node -e '1'", "zsh", "login")).toBe(
      "{ ( exec </dev/null node -e '1' ); exit $?; }",
    );
    expect(wrapPosixLoginExec("exec node -e '1' # lane job", "zsh", "login")).toBe(
      "{ ( exec node -e '1' ); exit $?; } # lane job",
    );
    expect(wrapPosixLoginExec("exec -a custom node -e '1'", "zsh", "login")).toBe(
      "{ ( exec -a custom node -e '1' ); exit $?; }",
    );

    expect(wrapPosixLoginExec(execCmd, "zsh", "zsh")).toBe(execCmd);
    expect(wrapPosixLoginExec(execCmd, "zsh", null)).toBe(execCmd);
    expect(wrapPosixLoginExec(execCmd, "fish", "login")).toBe(execCmd);
    expect(wrapPosixLoginExec("echo ready", "zsh", "login")).toBe("echo ready");
    expect(wrapPosixLoginExec('echo "exec foo"', "zsh", "login")).toBe('echo "exec foo"');
    expect(wrapPosixLoginExec("executable --flag", "zsh", "login")).toBe("executable --flag");
    expect(wrapPosixLoginExec("exec >/tmp/log", "zsh", "login")).toBe("exec >/tmp/log");
    expect(wrapPosixLoginExec("exec 2>&1", "zsh", "login")).toBe("exec 2>&1");
    expect(wrapPosixLoginExec('(true; exec /usr/bin/printf "1234567\\n")', "zsh", "login")).toBe(
      '(true; exec /usr/bin/printf "1234567\\n")',
    );
    expect(wrapPosixLoginExec('exec /usr/bin/printf "1234567\\n" | /bin/cat', "zsh", "login")).toBe(
      'exec /usr/bin/printf "1234567\\n" | /bin/cat',
    );
    expect(wrapPosixLoginExec("echo hi | exec /bin/cat", "zsh", "login")).toBe("echo hi | exec /bin/cat");
    expect(wrapPosixLoginExec("exec sleep 5 &", "zsh", "login")).toBe("exec sleep 5 &");

    let childProc = { pid: 1, name: "login", path: "/usr/bin/login" };
    const { transport, calls } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "whoami") return { stdout: JSON.stringify({ api_revision: 37 }) };
      if (sub[0] === "api" && sub[4] === "session.new_window") {
        return { stdout: JSON.stringify({ window_id: "window:w1", block_ids: ["block:b1"] }) };
      }
      if (sub[0] === "block" && sub[1] === "call" && sub[6] === "com.superlogical.terminal.process") {
        return { stdout: JSON.stringify({ child: childProc, foreground: { pid: 2, name: "zsh" } }) };
      }
      return { code: 0, stdout: "{}" };
    });

    const driver = createDriver({
      transport,
      env: {},
      defaultSession: "session:s1",
      sleep: async () => {},
    });

    await driver.open("macos-box", {
      name: "login-exec",
      cwd: "/work",
      mode: "window",
      focus: false,
      windows: [{ panes: [{ run: execCmd }] }],
    });
    expect(calls.map((c) => stripHostPrefix(c.args))).toContainEqual([
      "send",
      "-s",
      "session:s1",
      "-b",
      "block:b1",
      "--",
      `{ ( ${execCmd} ); exit $?; }`,
    ]);

    calls.length = 0;
    childProc = { pid: 2, name: "zsh", path: "/bin/zsh" };
    await driver.open("linux-box", {
      name: "linux-exec",
      cwd: "/work",
      mode: "window",
      focus: false,
      windows: [{ panes: [{ run: execCmd }] }],
    });
    expect(calls.map((c) => stripHostPrefix(c.args))).toContainEqual([
      "send",
      "-s",
      "session:s1",
      "-b",
      "block:b1",
      "--",
      execCmd,
    ]);
  });

  test("watch treats events strictly as wake-ups (ignores wrong event states/times) and coalesces bursts to one in-flight and one pending read", async () => {
    const ref = encodeRef({
      v: 1,
      kind: "window",
      host: null,
      sessionId: "session:s1",
      windowId: "window:w1",
      blockId: "block:b1",
    });

    const runWithPayloads = async (eventPayloads) => {
      let current = { state: "working", updated_at: "2026-06-01T12:00:10.000Z" };
      const { transport, streams } = createFakeTransport((args) => {
        const sub = stripHostPrefix(args);
        if (sub[0] !== "block" || sub[1] !== "call") return { code: 0, stdout: "{}" };
        const method = sub[6];
        if (method.endsWith("process")) return { stdout: JSON.stringify({ foreground: { pid: 42, name: "claude" } }) };
        if (method.endsWith("title")) return { stdout: JSON.stringify({ title: "Claude" }) };
        if (method.endsWith("program_status")) {
          return { stdout: JSON.stringify({ records: [{ ...current, owner: { pid: 42, name: "claude" } }] }) };
        }
        return { code: 0, stdout: "{}" };
      });

      const driver = createDriver({
        transport,
        env: {},
        now: () => new Date("2026-06-01T12:00:30.000Z"),
        timings: { watchAttachSyncMs: 0 },
      });

      const seen = [];
      const ac = new AbortController();
      const watchP = driver.watch(ref, (obs) => seen.push(obs), ac.signal);
      await new Promise((r) => setTimeout(r, 10));

      current = { state: "done", updated_at: "2026-06-01T12:00:20.000Z" };
      streams[0].emitLine(
        JSON.stringify({
          type: "session_event",
          payload: {
            session_id: "session:s1",
            event: {
              type: "block_event",
              payload: { block_id: "block:b1", name: "program_status_changed", payload: eventPayloads[0] },
            },
          },
        }),
      );
      await new Promise((r) => setTimeout(r, 10));

      current = { state: "blocked", updated_at: "2026-06-01T12:00:25.000Z" };
      streams[0].emitLine(
        JSON.stringify({
          type: "session_event",
          payload: {
            session_id: "session:s1",
            event: {
              type: "block_event",
              payload: { block_id: "block:b1", name: "program_status_changed", payload: eventPayloads[1] },
            },
          },
        }),
      );
      await new Promise((r) => setTimeout(r, 10));

      ac.abort();
      await watchP;
      return seen;
    };

    const withCorrectEvents = await runWithPayloads([
      { record: { state: "done", updated_at: "2026-06-01T12:00:20.000Z" } },
      { record: { state: "blocked", updated_at: "2026-06-01T12:00:25.000Z" } },
    ]);
    const withWrongEvents = await runWithPayloads([
      { record: { state: "error", updated_at: "1999-01-01T00:00:00.000Z" } },
      { record: { state: "idle", updated_at: "2099-01-01T00:00:00.000Z" } },
    ]);

    expect(withWrongEvents).toEqual(withCorrectEvents);
    expect(withWrongEvents.map((o) => [o.state, o.changedAt, o.activeAt])).toEqual([
      ["working", "2026-06-01T12:00:10.000Z", "2026-06-01T12:00:10.000Z"],
      ["done", "2026-06-01T12:00:20.000Z", "2026-06-01T12:00:20.000Z"],
      ["blocked", "2026-06-01T12:00:25.000Z", "2026-06-01T12:00:25.000Z"],
    ]);

    let statusReads = 0;
    let releaseFirst = null;
    const { transport: burstTransport, streams: burstStreams } = createFakeTransport(async (args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] !== "block" || sub[1] !== "call") return { code: 0, stdout: "{}" };
      const method = sub[6];
      if (method.endsWith("process")) return { stdout: JSON.stringify({ foreground: { pid: 42, name: "claude" } }) };
      if (method.endsWith("title")) return { stdout: JSON.stringify({ title: "Claude" }) };
      if (method.endsWith("program_status")) {
        statusReads += 1;
        if (statusReads === 1) {
          await new Promise((r) => {
            releaseFirst = r;
          });
        }
        return {
          stdout: JSON.stringify({
            records: [{ state: "working", updated_at: "2026-06-01T12:00:10.000Z", owner: { pid: 42, name: "claude" } }],
          }),
        };
      }
      return { code: 0, stdout: "{}" };
    });

    const burstDriver = createDriver({
      transport: burstTransport,
      env: {},
      now: () => new Date("2026-06-01T12:00:15.000Z"),
      timings: { watchAttachSyncMs: 0 },
    });
    const acBurst = new AbortController();
    const burstWatch = burstDriver.watch(ref, () => {}, acBurst.signal);
    await new Promise((r) => setTimeout(r, 10));
    expect(releaseFirst).not.toBeNull();

    for (let i = 0; i < 5; i += 1) {
      burstStreams[0].emitLine(
        JSON.stringify({
          type: "session_event",
          payload: {
            session_id: "session:s1",
            event: {
              type: "block_event",
              payload: { block_id: "block:b1", name: "program_status_changed", payload: {} },
            },
          },
        }),
      );
    }

    releaseFirst();
    await new Promise((r) => setTimeout(r, 20));
    acBurst.abort();
    await burstWatch;
    expect(statusReads).toBe(2);
  });

  test("exec caches the working session ID per host and revalidates once when stale", async () => {
    let lsCalls = 0;
    let activeSession = "session:s1";
    const { transport } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "ls") {
        lsCalls += 1;
        return { stdout: JSON.stringify([{ session_id: activeSession, label: "main" }]) };
      }
      if (sub[0] === "api" && sub[4] === "session.new_block") {
        const sid = sub[3];
        if (sid !== activeSession) {
          return { code: 3, stderr: "session not found" };
        }
        return { stdout: JSON.stringify({ block_id: "block:exec-cached" }) };
      }
      if (sub[0] === "wait") return { stdout: JSON.stringify({ exit_code: 0 }) };
      if (sub[0] === "capture") return { stdout: frameExecOutput({ code: 0, stdout: "ok" }) };
      if (sub[0] === "block" && sub[1] === "close") return { code: 0 };
      return { code: 1, stderr: `unexpected: ${sub.join(" ")}` };
    });

    const driver = createDriver({ transport, env: {} });
    const r1 = await driver.exec("win-host", ["git", "--version"], {});
    const r2 = await driver.exec("win-host", ["git", "--version"], {});
    expect(r1).toEqual({ code: 0, stdout: "ok", stderr: "" });
    expect(r2).toEqual({ code: 0, stdout: "ok", stderr: "" });
    expect(lsCalls).toBe(1);

    activeSession = "session:s2";
    const r3 = await driver.exec("win-host", ["git", "--version"], {});
    expect(r3).toEqual({ code: 0, stdout: "ok", stderr: "" });
    expect(lsCalls).toBe(2);
  });

  test("exec does not retry non-not-found new_block errors and closes a leaked block_id on non-zero exit", async () => {
    let lsCalls = 0;
    let newBlockCalls = 0;
    let mode = "ok";
    const closedBlocks = [];
    const { transport } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "ls") {
        lsCalls += 1;
        return { stdout: JSON.stringify([{ session_id: "session:s1", label: "main" }]) };
      }
      if (sub[0] === "api" && sub[4] === "session.new_block") {
        newBlockCalls += 1;
        if (mode === "quota") {
          return { code: 1, stderr: "block quota exceeded" };
        }
        if (mode === "interrupted-with-id") {
          return { code: 3, stdout: JSON.stringify({ block_id: "block:leaked-1" }), stderr: "not found after create" };
        }
        return { stdout: JSON.stringify({ block_id: "block:ok" }) };
      }
      if (sub[0] === "wait") return { stdout: JSON.stringify({ exit_code: 0 }) };
      if (sub[0] === "capture") return { stdout: frameExecOutput({ code: 0, stdout: "ok" }) };
      if (sub[0] === "block" && sub[1] === "close") {
        closedBlocks.push(sub[4]);
        return { code: 0 };
      }
      return { code: 1, stderr: `unexpected: ${sub.join(" ")}` };
    });

    const driver = createDriver({ transport, env: {} });
    await driver.exec("win-host", ["git", "--version"], {});
    expect(lsCalls).toBe(1);
    expect(newBlockCalls).toBe(1);

    mode = "quota";
    await expect(driver.exec("win-host", ["git", "--version"], {})).rejects.toThrow("block quota exceeded");
    expect(lsCalls).toBe(1);
    expect(newBlockCalls).toBe(2);

    mode = "interrupted-with-id";
    await expect(driver.exec("win-host", ["git", "--version"], {})).rejects.toThrow(LaneError);
    expect(lsCalls).toBe(1);
    expect(newBlockCalls).toBe(3);
    expect(closedBlocks).toContain("block:leaked-1");
  });

  test("exec follows label-based defaultSession reassignment instead of serving a cached session", async () => {
    let workTarget = "session:a";
    const targetedSessions = [];
    const { transport } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "ls") {
        return {
          stdout: JSON.stringify([
            { session_id: "session:a", label: workTarget === "session:a" ? "work" : "old" },
            { session_id: "session:b", label: workTarget === "session:b" ? "work" : "other" },
          ]),
        };
      }
      if (sub[0] === "api" && sub[4] === "session.new_block") {
        targetedSessions.push(sub[3]);
        return { stdout: JSON.stringify({ block_id: "block:lbl" }) };
      }
      if (sub[0] === "wait") return { stdout: JSON.stringify({ exit_code: 0 }) };
      if (sub[0] === "capture") return { stdout: frameExecOutput({ code: 0, stdout: "ok" }) };
      if (sub[0] === "block" && sub[1] === "close") return { code: 0 };
      return { code: 1, stderr: `unexpected: ${sub.join(" ")}` };
    });

    const driver = createDriver({ transport, env: {}, defaultSession: "work" });
    await driver.exec("win-host", ["git", "--version"], {});
    workTarget = "session:b";
    await driver.exec("win-host", ["git", "--version"], {});
    expect(targetedSessions).toEqual(["session:a", "session:b"]);
  });

  test("open keeps child Windows shell when a startup helper is in the foreground", async () => {
    const runCmd = "& 'C:\\bun.exe' -e 'console.log(1)'";
    for (const helperClears of [true, false]) {
      let procPolls = 0;
      const sentTexts = [];
      const { transport } = createFakeTransport((args) => {
        const sub = stripHostPrefix(args);
        if (sub[0] === "whoami") {
          return { stdout: JSON.stringify({ api_revision: 31 }) };
        }
        if (sub[0] === "api" && sub[4] === "session.new_window") {
          return { stdout: JSON.stringify({ window_id: "window:w1", block_ids: ["block:b1"] }) };
        }
        if (sub[0] === "block" && sub[1] === "call" && sub[6] === "com.superlogical.terminal.process") {
          procPolls += 1;
          const fg =
            helperClears && procPolls >= 2
              ? { pid: 10, name: "pwsh.exe" }
              : { pid: 20, name: "starship.exe" };
          return { stdout: JSON.stringify({ child: { pid: 10, name: "pwsh.exe" }, foreground: fg }) };
        }
        if (sub[0] === "send") {
          sentTexts.push(sub.at(-1));
          return { code: 0, stdout: "" };
        }
        return { code: 0, stdout: "{}" };
      });

      const driver = createDriver({
        transport,
        env: {},
        defaultSession: "session:s1",
        timings: { readyTimeoutMs: 40, readyPollMs: 5 },
      });
      await driver.open(null, {
        name: "win-startup-helper",
        cwd: "C:\\work",
        mode: "window",
        focus: false,
        windows: [{ panes: [{ run: runCmd, agent: true }] }],
      });

      expect(sentTexts).toEqual([runCmd]);
      if (helperClears) {
        expect(procPolls).toBeGreaterThanOrEqual(2);
      }
    }
  });

  test("open wraps run for a recognized foreground non-POSIX shell nested inside a POSIX child shell", async () => {
    const runCmd = "case x in x) echo matched;; esac";
    const sentTexts = [];
    const { transport } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "whoami") {
        return { stdout: JSON.stringify({ api_revision: 31 }) };
      }
      if (sub[0] === "api" && sub[4] === "session.new_window") {
        return { stdout: JSON.stringify({ window_id: "window:w1", block_ids: ["block:b1"] }) };
      }
      if (sub[0] === "block" && sub[1] === "call" && sub[6] === "com.superlogical.terminal.process") {
        return {
          stdout: JSON.stringify({
            child: { pid: 10, name: "bash" },
            foreground: { pid: 20, name: "fish" },
          }),
        };
      }
      if (sub[0] === "send") {
        sentTexts.push(sub.at(-1));
        return { code: 0, stdout: "" };
      }
      return { code: 0, stdout: "{}" };
    });

    const driver = createDriver({
      transport,
      env: {},
      defaultSession: "session:s1",
      timings: { readyTimeoutMs: 40, readyPollMs: 5 },
    });
    await driver.open(null, {
      name: "nested-fish",
      cwd: "/work",
      mode: "window",
      focus: false,
      windows: [{ panes: [{ run: runCmd, agent: true }] }],
    });

    expect(sentTexts).toEqual([`sh -c '${runCmd}'`]);
  });

  test("find seeds workingSessionCache for exec/open, open retries stale cached session, and find preserves precedence across parallel inspects", async () => {
    let activeSessions = [
      { session_id: "session:first", label: "one" },
      { session_id: "session:second", label: "two" },
    ];
    let firstAlive = true;
    const { transport, calls } = createFakeTransport(async (args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "whoami") {
        return { stdout: JSON.stringify({ api_revision: 31, instance_id: "i1" }) };
      }
      if (sub[0] === "ls") {
        return { stdout: JSON.stringify({ sessions: activeSessions }) };
      }
      if (sub[0] === "session" && sub[1] === "inspect") {
        // Delay first session inspect slightly so second finishes first; find() must still return first
        if (sub[2] === "session:first") {
          await new Promise((r) => setTimeout(r, 15));
          return {
            stdout: JSON.stringify({
              session_id: "session:first",
              windows: [{ window_id: "window:from-first", label: "shared-win", block_ids: ["block:f1"] }],
            }),
          };
        }
        return {
          stdout: JSON.stringify({
            session_id: "session:second",
            windows: [{ window_id: "window:from-second", label: "shared-win", block_ids: ["block:s1"] }],
          }),
        };
      }
      if (sub[0] === "api" && sub[4] === "session.new_block") {
        return { stdout: JSON.stringify({ block_id: "block:ex1" }) };
      }
      if (sub[0] === "wait") return { stdout: JSON.stringify({ exit_code: 0 }) };
      if (sub[0] === "capture") return { stdout: frameExecOutput({ code: 0, stdout: "ok" }) };
      if (sub[0] === "block" && sub[1] === "close") return { code: 0 };
      if (sub[0] === "api" && sub[4] === "session.new_window") {
        if (sub[3] === "session:first" && !firstAlive) {
          return { code: 3, stderr: "session_not_found" };
        }
        return { stdout: JSON.stringify({ window_id: `window:new-${sub[3]}`, block_ids: ["block:n1"] }) };
      }
      return { code: 1, stderr: `unexpected: ${sub.join(" ")}` };
    });

    const driver = createDriver({ transport, env: {} });
    // 1. find() lists sessions once, inspects in parallel, and preserves orderedSessionIds precedence
    const found = await driver.find("win-host", "shared-win");
    expect(decodeRef(found).sessionId).toBe("session:first");
    expect(decodeRef(found).windowId).toBe("window:from-first");
    expect(calls.filter((c) => stripHostPrefix(c.args)[0] === "ls")).toHaveLength(1);

    // 2. exec() and open() reuse cached session:first without another rex ls
    await driver.exec("win-host", ["git", "--version"], {});
    const opened1 = await driver.open("win-host", {
      mode: "window",
      name: "w1",
      cwd: "/tmp",
      focus: false,
      windows: [{ panes: [{}] }],
    });
    expect(decodeRef(opened1).sessionId).toBe("session:first");
    expect(calls.filter((c) => stripHostPrefix(c.args)[0] === "ls")).toHaveLength(1);

    // 3. When session:first disappears, open() invalidates cache, re-lists once, and retries on session:second
    firstAlive = false;
    activeSessions = [{ session_id: "session:second", label: "two" }];
    const opened2 = await driver.open("win-host", {
      mode: "window",
      name: "w2",
      cwd: "/tmp",
      focus: false,
      windows: [{ panes: [{}] }],
    });
    expect(decodeRef(opened2).sessionId).toBe("session:second");
    expect(calls.filter((c) => stripHostPrefix(c.args)[0] === "ls")).toHaveLength(2);
  });

  test("find returns earlier match when a later session inspect errors, and listSessions refreshes workingSessionCache order", async () => {
    let sessions = [
      { session_id: "session:a", label: "one" },
      { session_id: "session:b", label: "two" },
    ];
    let bInspectFails = true;
    const { transport } = createFakeTransport((args) => {
      const sub = stripHostPrefix(args);
      if (sub[0] === "whoami") {
        return { stdout: JSON.stringify({ api_revision: 31, instance_id: "i2" }) };
      }
      if (sub[0] === "ls") {
        return { stdout: JSON.stringify({ sessions }) };
      }
      if (sub[0] === "session" && sub[1] === "inspect") {
        if (sub[2] === "session:a") {
          return {
            stdout: JSON.stringify({
              session_id: "session:a",
              windows: [{ window_id: "window:a1", label: "target-win", block_ids: ["block:a1"] }],
            }),
          };
        }
        if (bInspectFails) {
          return { code: 1, stderr: "transient inspect failure" };
        }
        return { stdout: JSON.stringify({ session_id: "session:b", windows: [] }) };
      }
      if (sub[0] === "api" && sub[4] === "session.new_window") {
        return { stdout: JSON.stringify({ window_id: `window:new-${sub[3]}`, block_ids: ["block:n1"] }) };
      }
      if (sub[0] === "api" && sub[2] === "session.create") {
        return {
          stdout: JSON.stringify({
            session_id: "session:created",
            initial_windows: [{ window_id: "window:c1", block_ids: ["block:c1"] }],
          }),
        };
      }
      return { code: 1, stderr: `unexpected: ${sub.join(" ")}` };
    });

    const driver = createDriver({ transport, env: {} });

    // Finding #3: earlier match wins even when later session inspect errors
    const found = await driver.find("win-host", "target-win");
    expect(decodeRef(found).sessionId).toBe("session:a");
    expect(decodeRef(found).windowId).toBe("window:a1");

    // When no earlier session matches, later inspect error still propagates
    await expect(driver.find("win-host", "missing-win")).rejects.toThrow(/rex session inspect failed/);

    // Finding #4: reordering sessions on a later listSessions refreshes workingSessionCache
    bInspectFails = false;
    sessions = [
      { session_id: "session:b", label: "two" },
      { session_id: "session:a", label: "one" },
    ];
    expect(await driver.find("win-host", "missing-win")).toBeNull();
    const opened = await driver.open("win-host", {
      mode: "window",
      name: "w-reordered",
      cwd: "/tmp",
      focus: false,
      windows: [{ panes: [{}] }],
    });
    expect(decodeRef(opened).sessionId).toBe("session:b");

    // Empty listing clears workingSessionCache so open() creates a fresh session
    sessions = [];
    expect(await driver.find("win-host", "missing-win")).toBeNull();
    const created = await driver.open("win-host", {
      mode: "window",
      name: "w-empty",
      cwd: "/tmp",
      focus: false,
      windows: [{ panes: [{}] }],
    });
    expect(decodeRef(created).sessionId).toBe("session:created");
  });
});

function probeLocalRex() {
  const rexBin = process.env.REX_BIN_DIR ? join(process.env.REX_BIN_DIR, "rex") : "rex";
  const res = spawnSync(rexBin, ["--autostart=false", "whoami", "--json"], {
    encoding: "utf8",
    timeout: 5000,
    shell: false,
  });
  if (res.error) {
    return { available: false, rexBin, reason: `rex binary unavailable: ${res.error.message}` };
  }
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || "").trim() || `exit ${res.status}`;
    return { available: false, rexBin, reason: `no local Rex server answered: ${detail}` };
  }
  try {
    const parsed = JSON.parse(res.stdout);
    if (parsed && typeof parsed === "object") {
      return { available: true, rexBin, reason: null };
    }
    return { available: false, rexBin, reason: "rex whoami returned non-object JSON" };
  } catch {
    return { available: false, rexBin, reason: "rex whoami returned invalid JSON" };
  }
}

const localRex = probeLocalRex();

describe("Rex driver real-Rex conformance on controller", () => {
  const conformanceTitle = localRex.available
    ? "passes full LaneDriver conformance() inside an isolated probe session with zero leftovers"
    : `passes full LaneDriver conformance() [skipped: ${localRex.reason}]`;

  test.skipIf(!localRex.available)(
    conformanceTitle,
    async () => {
      const runId = randomBytes(3).toString("hex");
      const prefix = `probe-279-conformance-${runId}-`;
      const mainLabel = `${prefix}main`;

      const runRawRex = (args) =>
        spawnSync(localRex.rexBin, ["--autostart=false", ...args], {
          encoding: "utf8",
          timeout: 15_000,
          shell: false,
        });

      const created = runRawRex(["new", mainLabel, "--json"]);
      expect(created.status).toBe(0);
      const createdJson = JSON.parse(created.stdout);
      const mainSessionId = createdJson.session_id ?? createdJson.id;
      expect(typeof mainSessionId).toBe("string");

      const isolatedEnv = { ...process.env };
      delete isolatedEnv.REX_BLOCK;
      delete isolatedEnv.REX_SESSION;
      delete isolatedEnv.REX_WINDOW;
      isolatedEnv.REX_CLIENT = "probe-61-no-client";

      try {
        const inspectMain = runRawRex(["session", "inspect", mainSessionId, "--json"]);
        expect(inspectMain.status).toBe(0);
        const mainInspJson = JSON.parse(inspectMain.stdout);
        const firstWin = (mainInspJson.windows ?? [])[0];
        const adoptWindowId = firstWin?.window_id ?? firstWin?.id ?? null;
        const adoptBlockId =
          firstWin?.focused_block_id ?? firstWin?.layers?.[0]?.blocks?.[0]?.block_id ?? null;
        expect(typeof adoptBlockId).toBe("string");

        const scriptedAdoptRef = encodeRef({
          v: 1,
          kind: "pane",
          host: null,
          sessionId: mainSessionId,
          windowId: adoptWindowId,
          blockId: adoptBlockId,
        });

        const unreachableSession = encodeRef({
          v: 1,
          kind: "window",
          host: "probe-61-unreachable.invalid",
          sessionId: "session:00000000-0000-0000-0000-000000000000",
          windowId: "window:00000000-0000-0000-0000-000000000000",
          blockId: "block:00000000-0000-0000-0000-000000000000",
        });

        const prefixName = (name) => (name.startsWith(prefix) ? name : `${prefix}${name}`);

        const makeIsolatedDriver = () => {
          const base = createDriver({
            defaultSession: mainSessionId,
            env: isolatedEnv,
            execNodeBin: process.execPath,
          });
          return {
            ...base,
            open(host, opts) {
              const nextOpts = { ...opts, name: prefixName(opts.name) };
              if (typeof opts.parentSession === "string" && opts.parentSession.length > 0) {
                nextOpts.parentSession = prefixName(opts.parentSession);
              }
              return base.open(host, nextOpts);
            },
            find(host, name) {
              return base.find(host, prefixName(name));
            },
            rename(session, name) {
              return base.rename(session, prefixName(name));
            },
          };
        };

        const stayAliveCode =
          'const rl=require("node:readline").createInterface({input:process.stdin});' +
          "setTimeout(()=>process.exit(0),60000);" +
          'rl.on("line",l=>{const m=/__LANE_TRIGGER__:([a-z]+)/.exec(l);' +
          'if(m)process.stdout.write("\\x1b]7501;state="+m[1]+":app=probe61\\x07");' +
          'else console.log(l);});console.log("__LANE_"+"READY__");';
        const stayAliveRun = formatNodeRun(process.execPath, stayAliveCode, process.platform === "win32");

        const summary = await conformance(makeIsolatedDriver, {
          host: null,
          timeoutMs: 10_000,
          nodeBin: process.execPath,
          stayAliveRun,
          stayAliveReadyMarker: "__LANE_READY__",
          agentKind: "claude",
          unreachableSession,
          scriptedAdoptId: adoptBlockId,
          scriptedAdoptRef,
          readFocus() {
            const res = runRawRex(["session", "inspect", mainSessionId, "--json"]);
            if (res.status !== 0) return null;
            const parsed = JSON.parse(res.stdout);
            return parsed.active_window_id ?? null;
          },
          readParentSession(_driver, _host, ref) {
            const decoded = decodeRef(ref);
            const res = runRawRex(["session", "inspect", decoded.sessionId, "--json"]);
            if (res.status !== 0) {
              throw new Error(`session inspect failed (${res.status}): ${res.stderr || res.stdout}`);
            }
            const parsed = JSON.parse(res.stdout);
            const rawName = parsed.label ?? parsed.name ?? null;
            const name =
              typeof rawName === "string" && rawName.startsWith(prefix) ? rawName.slice(prefix.length) : rawName;
            return { name, id: decoded.sessionId };
          },
          async triggerState(driver, ref, state) {
            await driver.send(ref, `__LANE_TRIGGER__:${state}`, { submit: true, paste: false });
          },
        });

        expect(summary.failed).toBe(0);
        expect(summary.passed).toBe(23);
        expect(summary.skipped).toEqual([]);
      } finally {
        runRawRex(["kill", mainSessionId]);
        const lsRes = runRawRex(["ls", "--json"]);
        if (lsRes.status === 0) {
          const parsed = JSON.parse(lsRes.stdout);
          const list = Array.isArray(parsed) ? parsed : parsed?.sessions ?? [];
          for (const s of list) {
            const sid = s?.session_id ?? s?.id;
            const label = s?.label ?? s?.name ?? "";
            if (typeof sid === "string" && label.startsWith(prefix)) {
              runRawRex(["kill", sid]);
            }
          }
        }
        const verifyLs = runRawRex(["ls", "--json"]);
        expect(verifyLs.status).toBe(0);
        const verifyParsed = JSON.parse(verifyLs.stdout);
        const remaining = (Array.isArray(verifyParsed) ? verifyParsed : verifyParsed?.sessions ?? []).filter((s) =>
          String(s?.label ?? s?.name ?? "").startsWith(prefix),
        );
        expect(remaining).toEqual([]);
      }
    },
    120_000,
  );

  const parentWhitespaceTitle = localRex.available
    ? "trims OpenOpts.parentSession on real Rex (whitespace-only fallback and padded reuse)"
    : `trims OpenOpts.parentSession on real Rex [skipped: ${localRex.reason}]`;

  test.skipIf(!localRex.available)(
    parentWhitespaceTitle,
    async () => {
      const runId = randomBytes(3).toString("hex");
      const prefix = `probe-279-parent-${runId}-`;
      const mainLabel = `${prefix}main`;
      const paddedLabel = `${prefix}padded`;
      const nelLabel = `${prefix}nel`;
      const bomLabel = `${prefix}bom\ufeff`;

      const runRawRex = (args) =>
        spawnSync(localRex.rexBin, ["--autostart=false", ...args], {
          encoding: "utf8",
          timeout: 15_000,
          shell: false,
        });

      const created = runRawRex(["new", mainLabel, "--json"]);
      expect(created.status).toBe(0);
      const createdJson = JSON.parse(created.stdout);
      const mainSessionId = createdJson.session_id ?? createdJson.id;
      expect(typeof mainSessionId).toBe("string");

      const isolatedEnv = { ...process.env };
      delete isolatedEnv.REX_BLOCK;
      delete isolatedEnv.REX_SESSION;
      delete isolatedEnv.REX_WINDOW;
      isolatedEnv.REX_CLIENT = "probe-246-no-client";

      const driver = createDriver({
        defaultSession: mainSessionId,
        env: isolatedEnv,
        execNodeBin: process.execPath,
      });

      const openedRefs = [];
      try {
        const wsRef = await driver.open(null, {
          name: `${prefix}ws-fallback`,
          cwd: process.cwd(),
          mode: "window",
          parentSession: "   ",
          focus: false,
          windows: [{ panes: [{ argv: [process.execPath, "-e", "setTimeout(() => {}, 30000)"] }] }],
        });
        openedRefs.push(wsRef);
        expect(decodeRef(wsRef).sessionId).toBe(mainSessionId);

        const paddedRef1 = await driver.open(null, {
          name: `${prefix}padded-1`,
          cwd: process.cwd(),
          mode: "window",
          parentSession: `  ${paddedLabel}  `,
          focus: false,
          windows: [{ panes: [{ argv: [process.execPath, "-e", "setTimeout(() => {}, 30000)"] }] }],
        });
        openedRefs.push(paddedRef1);

        const paddedRef2 = await driver.open(null, {
          name: `${prefix}padded-2`,
          cwd: process.cwd(),
          mode: "window",
          parentSession: `  ${paddedLabel}  `,
          focus: false,
          windows: [{ panes: [{ argv: [process.execPath, "-e", "setTimeout(() => {}, 30000)"] }] }],
        });
        openedRefs.push(paddedRef2);

        const decoded1 = decodeRef(paddedRef1);
        const decoded2 = decodeRef(paddedRef2);
        expect(decoded1.kind).toBe("window");
        expect(decoded2.kind).toBe("window");
        expect(decoded2.sessionId).toBe(decoded1.sessionId);

        const inspectPadded = runRawRex(["session", "inspect", decoded1.sessionId, "--json"]);
        expect(inspectPadded.status).toBe(0);
        const inspectJson = JSON.parse(inspectPadded.stdout);
        expect(inspectJson.label ?? inspectJson.name).toBe(paddedLabel);

        const nelRef1 = await driver.open(null, {
          name: `${prefix}nel-1`,
          cwd: process.cwd(),
          mode: "window",
          parentSession: `\u0085${nelLabel}\u0085`,
          focus: false,
          windows: [{ panes: [{ argv: [process.execPath, "-e", "setTimeout(() => {}, 30000)"] }] }],
        });
        openedRefs.push(nelRef1);

        const nelRef2 = await driver.open(null, {
          name: `${prefix}nel-2`,
          cwd: process.cwd(),
          mode: "window",
          parentSession: `\u0085${nelLabel}\u0085`,
          focus: false,
          windows: [{ panes: [{ argv: [process.execPath, "-e", "setTimeout(() => {}, 30000)"] }] }],
        });
        openedRefs.push(nelRef2);

        const decodedNel1 = decodeRef(nelRef1);
        const decodedNel2 = decodeRef(nelRef2);
        expect(decodedNel1.kind).toBe("window");
        expect(decodedNel2.kind).toBe("window");
        expect(decodedNel2.sessionId).toBe(decodedNel1.sessionId);

        const inspectNel = runRawRex(["session", "inspect", decodedNel1.sessionId, "--json"]);
        expect(inspectNel.status).toBe(0);
        const inspectNelJson = JSON.parse(inspectNel.stdout);
        expect(inspectNelJson.label ?? inspectNelJson.name).toBe(nelLabel);

        const bomRef1 = await driver.open(null, {
          name: `${prefix}bom-1`,
          cwd: process.cwd(),
          mode: "window",
          parentSession: bomLabel,
          focus: false,
          windows: [{ panes: [{ argv: [process.execPath, "-e", "setTimeout(() => {}, 30000)"] }] }],
        });
        openedRefs.push(bomRef1);

        const bomRef2 = await driver.open(null, {
          name: `${prefix}bom-2`,
          cwd: process.cwd(),
          mode: "window",
          parentSession: bomLabel,
          focus: false,
          windows: [{ panes: [{ argv: [process.execPath, "-e", "setTimeout(() => {}, 30000)"] }] }],
        });
        openedRefs.push(bomRef2);

        const decodedBom1 = decodeRef(bomRef1);
        const decodedBom2 = decodeRef(bomRef2);
        expect(decodedBom1.kind).toBe("window");
        expect(decodedBom2.kind).toBe("window");
        expect(decodedBom2.sessionId).toBe(decodedBom1.sessionId);

        const inspectBom = runRawRex(["session", "inspect", decodedBom1.sessionId, "--json"]);
        expect(inspectBom.status).toBe(0);
        const inspectBomJson = JSON.parse(inspectBom.stdout);
        expect(inspectBomJson.label ?? inspectBomJson.name).toBe(bomLabel);

        await driver.close(bomRef2);
        await driver.close(bomRef1);
        await driver.close(nelRef2);
        await driver.close(nelRef1);
        await driver.close(paddedRef2);
        await driver.close(paddedRef1);
        await driver.close(wsRef);
      } finally {
        for (const ref of openedRefs) {
          try {
            await driver.close(ref);
          } catch {}
        }
        runRawRex(["kill", mainSessionId]);
        const lsRes = runRawRex(["ls", "--json"]);
        if (lsRes.status === 0) {
          const parsed = JSON.parse(lsRes.stdout);
          const list = Array.isArray(parsed) ? parsed : parsed?.sessions ?? [];
          for (const s of list) {
            const sid = s?.session_id ?? s?.id;
            const label = s?.label ?? s?.name ?? "";
            if (typeof sid === "string" && label.startsWith(prefix)) {
              runRawRex(["kill", sid]);
            }
          }
        }
        const verifyLs = runRawRex(["ls", "--json"]);
        expect(verifyLs.status).toBe(0);
        const verifyParsed = JSON.parse(verifyLs.stdout);
        const remaining = (Array.isArray(verifyParsed) ? verifyParsed : verifyParsed?.sessions ?? []).filter((s) =>
          String(s?.label ?? s?.name ?? "").startsWith(prefix),
        );
        expect(remaining).toEqual([]);
      }
    },
    60_000,
  );
});
