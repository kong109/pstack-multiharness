import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assertDriver, conformance } from "../plugins/pstack/skills/lane/scripts/lib/drivers/contract.mjs";
import { loadDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/index.mjs";
import {
  applyStateObservation,
  buildExecLine,
  createDriver,
  decodeRef,
  encodeRef,
  groupedSessionLabel,
  mapTuiosState,
  REPORTED_AGENT_KINDS,
  translateKey,
  wrapForNonPosixShell,
} from "../plugins/pstack/skills/lane/scripts/lib/drivers/tuios.mjs";
import { LaneError } from "../plugins/pstack/skills/lane/scripts/lib/errors.mjs";
import { waitFor } from "../plugins/pstack/skills/lane/scripts/lib/status.mjs";

/**
 * @param {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").AgentObservation | null} obs
 */
function assertObservationInvariants(obs) {
  if (obs === null) return;
  if (obs.changedAt !== null && obs.activeAt !== null) {
    expect(Date.parse(obs.changedAt)).toBeLessThanOrEqual(Date.parse(obs.activeAt));
  }
  if (obs.activeAt !== null) {
    expect(Date.parse(obs.activeAt)).toBeLessThanOrEqual(Date.parse(obs.now));
  }
  if (obs.changedAt !== null) {
    expect(Date.parse(obs.changedAt)).toBeLessThanOrEqual(Date.parse(obs.now));
  }
}

/**
 * @param {string} rpcCode
 * @param {string} rpcMessage
 * @param {{ isConnectionError?: boolean, isTimeout?: boolean }} [extra]
 */
function rpcError(rpcCode, rpcMessage, extra = {}) {
  const err = new Error(`${rpcCode}: ${rpcMessage}`);
  /** @type {any} */ (err).rpcCode = rpcCode;
  /** @type {any} */ (err).rpcMessage = rpcMessage;
  /** @type {any} */ (err).isConnectionError = Boolean(extra.isConnectionError);
  /** @type {any} */ (err).isTimeout = Boolean(extra.isTimeout);
  return err;
}

/**
 * @param {{
 *   call?: (host: string | null, verb: string, params: Record<string, any>, opts: any) => any,
 *   cli?: (args: string[], opts: any) => any,
 *   subscribe?: (host: string | null, params: Record<string, any>, opts: any) => any,
 * }} handlers
 */
function createFakeTransport(handlers = {}) {
  /** @type {Array<{ host: string | null, verb: string, params: Record<string, any>, opts: any }>} */
  const calls = [];
  /** @type {Array<{ args: string[], opts: any }>} */
  const cliCalls = [];
  /** @type {Array<{ host: string | null, params: Record<string, any>, opts: any, closed: boolean, emitEvent: (ev: any) => void, emitClose: (err?: Error) => void }>} */
  const subs = [];

  const transport = {
    async call(host, verb, params = {}, opts = {}) {
      calls.push({ host, verb, params: { ...params }, opts });
      if (handlers.call) {
        return await handlers.call(host, verb, params, opts);
      }
      return {};
    },
    async cli(args, opts = {}) {
      cliCalls.push({ args: [...args], opts });
      if (handlers.cli) {
        const res = await handlers.cli(args, opts);
        return {
          code: res?.code ?? 0,
          stdout: res?.stdout ?? "",
          stderr: res?.stderr ?? "",
          timedOut: Boolean(res?.timedOut),
          ...(res?.spawnError ? { spawnError: res.spawnError } : {}),
        };
      }
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    },
    async subscribe(host, params = {}, opts = {}) {
      if (handlers.subscribe) {
        const custom = await handlers.subscribe(host, params, opts);
        if (custom) return custom;
      }
      /** @type {Array<(ev: any) => void>} */
      const eventListeners = [];
      /** @type {Array<(err?: Error) => void>} */
      const closeListeners = [];
      const record = {
        host,
        params: { ...params },
        opts,
        closed: false,
        emitEvent(ev) {
          for (const fn of [...eventListeners]) fn(ev);
        },
        emitClose(err) {
          for (const fn of [...closeListeners]) fn(err);
        },
      };
      subs.push(record);
      return {
        ack: { boot_id: "boot-hex-1234", seq: 10 },
        onEvent(fn) {
          eventListeners.push(fn);
        },
        onClose(fn) {
          closeListeners.push(fn);
        },
        close() {
          record.closed = true;
        },
      };
    },
  };

  return { transport, calls, cliCalls, subs };
}

describe("tuios driver pure helpers & contract shape", () => {
  test("createDriver() and loadDriver('tuios') satisfy assertDriver and omit statusMany", async () => {
    const direct = createDriver();
    assertDriver(direct);
    expect(direct.id).toBe("tuios");
    expect(direct.statusMany).toBeUndefined();

    const loaded = await loadDriver("tuios");
    assertDriver(loaded);
    expect(loaded.id).toBe("tuios");
    expect(loaded.statusMany).toBeUndefined();
  });

  test("encodeRef and decodeRef roundtrip with and without paneIds and reject malformed refs", () => {
    const winRef = {
      v: 1,
      kind: "window",
      host: "remote-linux",
      session: "main",
      windowId: "win-1",
      workspace: 2,
      paneIds: ["win-1", "win-2"],
    };
    const encoded = encodeRef(winRef);
    expect(encoded.startsWith("tuios:1:")).toBe(true);
    expect(decodeRef(encoded)).toEqual(winRef);

    const sessRef = {
      v: 1,
      kind: "session",
      host: null,
      session: "work",
      windowId: null,
      workspace: null,
    };
    const decodedSess = decodeRef(encodeRef(sessRef));
    expect(decodedSess).toEqual(sessRef);
    expect("paneIds" in decodedSess).toBe(false);

    for (const bad of [
      "",
      null,
      undefined,
      42,
      "rex:1:abc",
      "tuios:1:",
      "tuios:1:!!!bad!!!",
      `tuios:1:${Buffer.from("not-json").toString("base64url")}`,
      `tuios:1:${Buffer.from(JSON.stringify({ v: 2, kind: "window", host: null, session: "s", windowId: "w", workspace: 1 })).toString("base64url")}`,
      `tuios:1:${Buffer.from(JSON.stringify({ v: 1, kind: "other", host: null, session: "s", windowId: "w", workspace: 1 })).toString("base64url")}`,
      `tuios:1:${Buffer.from(JSON.stringify({ v: 1, kind: "window", host: null, session: "", windowId: "w", workspace: 1 })).toString("base64url")}`,
      `tuios:1:${Buffer.from(JSON.stringify({ v: 1, kind: "window", host: null, session: "s", windowId: "w", workspace: 10 })).toString("base64url")}`,
      `tuios:1:${Buffer.from(JSON.stringify({ v: 1, kind: "window", host: null, session: "s", windowId: "w", workspace: 0 })).toString("base64url")}`,
      `tuios:1:${Buffer.from(JSON.stringify({ v: 1, kind: "window", host: null, session: "s", windowId: "w", workspace: 1, paneIds: [""] })).toString("base64url")}`,
    ]) {
      expect(() => decodeRef(bad)).toThrow(LaneError);
    }
  });

  test("every session-accepting method rejects malformed session references with LaneError", async () => {
    const { transport } = createFakeTransport();
    const driver = createDriver({ transport, env: {} });
    const bad = "not-a-tuios-ref";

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

  test("translateKey maps tmux key names, special chars, and stacked modifiers", () => {
    const cases = [
      ["Enter", "Enter"],
      ["Escape", "Escape"],
      ["Tab", "Tab"],
      ["BTab", "BTab"],
      ["S-Tab", "BTab"],
      ["BSpace", "Backspace"],
      ["DC", "Delete"],
      ["IC", "Insert"],
      ["PPage", "PageUp"],
      ["PgUp", "PageUp"],
      ["NPage", "PageDown"],
      ["PgDn", "PageDown"],
      [" ", "Space"],
      [",", "Comma"],
      ["C-c", "ctrl+c"],
      ["C-C", "ctrl+c"],
      ["M-x", "alt+x"],
      ["M-X", "alt+x"],
      ["C-S-a", "ctrl+shift+a"],
      ["C-S-A", "ctrl+shift+a"],
      ["C-M-Left", "ctrl+alt+Left"],
      ["S-Up", "shift+Up"],
      ["F12", "F12"],
      ["q", "q"],
    ];
    for (const [tmuxKey, expected] of cases) {
      expect(translateKey(tmuxKey)).toBe(expected);
    }
    expect(() => translateKey("")).toThrow(LaneError);
  });

  test("mapTuiosState maps all documented tuios states to DriverState", () => {
    expect(mapTuiosState("working")).toBe("working");
    expect(mapTuiosState("needs_input")).toBe("blocked");
    expect(mapTuiosState("done")).toBe("done");
    expect(mapTuiosState("errored")).toBe("error");
    expect(mapTuiosState("idle")).toBe("idle");
    expect(mapTuiosState("none")).toBe("unknown");
    expect(mapTuiosState("unknown")).toBe("unknown");
    expect(mapTuiosState("limit_reached")).toBe("unknown");
    expect(mapTuiosState("something-else")).toBe("unknown");
    expect(mapTuiosState(null)).toBe("unknown");
  });

  test("buildExecLine builds POSIX and Windows commands and rejects invalid inputs", () => {
    const posix = buildExecLine("linux", ["echo", "hello world", "it's"], { FOO: "bar baz" });
    expect(posix).toBe("env FOO='bar baz' 'echo' 'hello world' 'it'\\''s'");

    const posixNoEnv = buildExecLine("macos", ["git", "status"]);
    expect(posixNoEnv).toBe("'git' 'status'");

    const win = buildExecLine("windows", ["node", "-e", 'console.log("hi")', "a'b"], { MY_VAR: "x'y" });
    expect(win.startsWith("powershell -NoProfile -NonInteractive -EncodedCommand ")).toBe(true);
    const decodedPs = Buffer.from(win.split(" ").at(-1), "base64").toString("utf16le");
    expect(decodedPs).toContain("$env:MY_VAR = 'x''y'");
    expect(decodedPs).toContain("& 'node' '-e' 'console.log(\\\"hi\\\")' 'a''b'");
    expect(decodedPs).toContain("exit $LASTEXITCODE");

    expect(() => buildExecLine("linux", [])).toThrow(LaneError);
    expect(() => buildExecLine("linux", ["bad\0arg"])).toThrow(LaneError);
    expect(() => buildExecLine("linux", ["echo"], { "1BAD": "x" })).toThrow(LaneError);
    expect(() => buildExecLine("linux", ["echo"], { OK: "bad\0val" })).toThrow(LaneError);
  });

  test("groupedSessionLabel and wrapForNonPosixShell match Workrex & Rex rules", () => {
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

    const cmd = "FOO='bar' echo hi";
    for (const s of ["sh", "bash", "zsh", "-zsh", "/bin/bash", "pwsh", "powershell", "cmd", "login", null]) {
      expect(wrapForNonPosixShell(cmd, s)).toBe(cmd);
    }
    expect(wrapForNonPosixShell(cmd, "fish")).toBe("sh -c 'FOO=\\'bar\\' echo hi'");
    expect(wrapForNonPosixShell("echo a\\b 'c'", "fish")).toBe("sh -c 'echo a\\\\b \\'c\\''");
    expect(wrapForNonPosixShell(cmd, "/usr/bin/csh")).toBe("sh -c 'FOO='\\''bar'\\'' echo hi'");
    expect(wrapForNonPosixShell('echo "hi"', "nu")).toBe('sh -c "echo \\"hi\\""');
  });

  test("reportsState returns true only for REPORTED_AGENT_KINDS", () => {
    const driver = createDriver();
    const expectedKinds = [
      "claude",
      "codex",
      "copilot",
      "gemini",
      "omp",
      "opencode",
      "pi",
      "amp",
      "cursor-agent",
      "kilo",
      "kimi",
      "qwen",
      "agy",
      "grok",
    ];
    expect(REPORTED_AGENT_KINDS.size).toBe(expectedKinds.length);
    for (const k of expectedKinds) {
      expect(REPORTED_AGENT_KINDS.has(k)).toBe(true);
      expect(driver.reportsState(k)).toBe(true);
    }
    for (const k of ["unknown-cli", "bash", "zsh", ""]) {
      expect(driver.reportsState(k)).toBe(false);
    }
  });
});

describe("tuios driver fake-transport unit tests (all 19 methods, local & remote)", () => {
  for (const host of [null, "remote-linux"]) {
    const label = host === null ? "local (host=null)" : `remote (host=${host})`;

    test(`${label}: available and epoch (hello.instance, subscribe boot_id fallback, unreachable)`, async () => {
      let mode = "ok";
      const { transport, calls } = createFakeTransport({
        call(h, verb) {
          if (verb === "hello") {
            if (mode === "ok") return { instance: "inst-uuid-1", os: "linux" };
            if (mode === "no-instance") return { os: "linux" };
            throw rpcError("host_offline", "host unreachable", { isConnectionError: true });
          }
          return {};
        },
      });

      const driver = createDriver({ transport, env: {} });
      expect(await driver.available(host)).toBe(true);
      expect(await driver.epoch(host)).toBe("inst-uuid-1");

      mode = "no-instance";
      expect(await driver.epoch(host)).toBe("boot-hex-1234");

      mode = "down";
      expect(await driver.available(host)).toBe(false);
      await expect(driver.epoch(host)).rejects.toThrow(LaneError);

      expect(calls[0]).toMatchObject({
        host,
        verb: "hello",
        params: { client: "lane", version: "1", protocol: 1 },
      });
    });

    test(`${label}: exec decodes base64 stdout/stderr, honors cwd/env/exit, throws LaneError('error') on timeout`, async () => {
      let execMode = "ok";
      const { transport, calls } = createFakeTransport({
        call(h, verb) {
          if (verb === "hello") return { os: "linux" };
          if (verb === "exec") {
            if (execMode === "ok") {
              return {
                exit: 7,
                stdout: Buffer.from("out-line\n", "utf8").toString("base64"),
                stderr: Buffer.from("err-line\n", "utf8").toString("base64"),
                timed_out: false,
              };
            }
            if (execMode === "timed_out") {
              return {
                exit: 124,
                stdout: "",
                stderr: "",
                timed_out: true,
              };
            }
            throw rpcError("timeout", "socket timed out", { isConnectionError: true, isTimeout: true });
          }
          return {};
        },
      });

      const driver = createDriver({ transport, env: {}, hostOsByHost: { "remote-linux": "linux" } });
      const res = await driver.exec(host, ["git", "status"], {
        cwd: "/work",
        env: { A: "1" },
        timeoutMs: 5000,
      });
      expect(res).toEqual({ code: 7, stdout: "out-line\n", stderr: "err-line\n" });

      const execCall = calls.find((c) => c.verb === "exec");
      expect(execCall?.host).toBe(host);
      expect(execCall?.params.cwd).toBe("/work");
      expect(execCall?.params.timeout_ms).toBe(5000);
      expect(execCall?.params.line).toBe("env A='1' 'git' 'status'");

      execMode = "timed_out";
      let caught = null;
      try {
        await driver.exec(host, ["sleep", "30"], { timeoutMs: 100 });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(LaneError);
      expect(caught?.kind).toBe("error");
      expect(caught?.kind).not.toBe("timeout");

      execMode = "rpc_timeout";
      caught = null;
      try {
        await driver.exec(host, ["sleep", "30"], { timeoutMs: 100 });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(LaneError);
      expect(caught?.kind).toBe("error");
    });

    test(`${label}: send (paste vs non-paste submit), keys, capture, alive, focus, rename, close`, async () => {
      const winRef = encodeRef({
        v: 1,
        kind: "window",
        host,
        session: "main",
        windowId: "win-1",
        workspace: 2,
        paneIds: ["win-1", "win-2"],
      });
      const sessRef = encodeRef({
        v: 1,
        kind: "session",
        host,
        session: "sess-old",
        windowId: "win-s1",
        workspace: 1,
      });
      const paneRef = encodeRef({
        v: 1,
        kind: "pane",
        host,
        session: "main",
        windowId: "win-dead",
        workspace: 2,
      });

      const { transport, calls } = createFakeTransport({
        call(h, verb, params) {
          if (verb === "capture-pane") return { content: "alpha\nbeta\n" };
          if (verb === "get-window") {
            if (params.window === "win-dead") throw rpcError("window_not_found", "not found");
            return { window_id: params.window };
          }
          if (verb === "switch-session") {
            throw rpcError("needs_client", "no client attached");
          }
          if (verb === "list-workspaces") {
            return { workspaces: [{ workspace: 2, window_count: 0, name: "renamed-win" }] };
          }
          if (verb === "close-window" && params.window === "win-dead") {
            throw rpcError("window_not_found", "already gone");
          }
          return {};
        },
      });

      const driver = createDriver({ transport, env: {} });

      await driver.send(winRef, "hello", { paste: false, submit: true });
      await driver.send(winRef, "", { paste: false, submit: true });
      await driver.send(winRef, "multi\nline", { paste: true, submit: true });
      await driver.send(winRef, "raw-paste", { paste: true, submit: false });

      await driver.keys(winRef, ["C-c", "BSpace", "S-Tab", " ", ","]);
      await driver.keys(winRef, []);

      expect(await driver.capture(winRef, {})).toBe("alpha\nbeta\n");
      expect(await driver.capture(winRef, { lines: 2 })).toBe("alpha\nbeta\n");
      expect(await driver.capture(winRef, { lines: 0 })).toBe("");

      expect(await driver.alive(winRef)).toBe(true);
      expect(await driver.alive(paneRef)).toBe(false);

      await driver.rename(winRef, "renamed-win");
      await driver.rename(paneRef, "renamed-pane");
      await driver.rename(sessRef, "sess-new");
      expect(await driver.alive(sessRef)).toBe(true);

      await driver.focus(winRef);
      await driver.focus(sessRef);

      await driver.close(paneRef);
      await driver.close(winRef);
      await driver.close(sessRef);

      expect(calls).toContainEqual(
        expect.objectContaining({
          host,
          verb: "send-text",
          params: { session: "main", window: "win-1", text: "hello", paste: false, submit: false, allow_blocked: true },
        }),
      );
      expect(calls).toContainEqual(
        expect.objectContaining({
          host,
          verb: "send-keys",
          params: { session: "main", window: "win-1", keys: "Enter", allow_blocked: true },
        }),
      );
      expect(calls).toContainEqual(
        expect.objectContaining({
          host,
          verb: "send-text",
          params: { session: "main", window: "win-1", text: "multi\nline", paste: true, submit: true, allow_blocked: true },
        }),
      );
      expect(calls).toContainEqual(
        expect.objectContaining({
          host,
          verb: "send-text",
          params: { session: "main", window: "win-1", text: "raw-paste", paste: true, submit: false, allow_blocked: true },
        }),
      );
      expect(calls).toContainEqual(
        expect.objectContaining({
          host,
          verb: "send-keys",
          params: { session: "main", window: "win-1", keys: "ctrl+c Backspace BTab Space Comma", allow_blocked: true },
        }),
      );
      expect(calls).toContainEqual(
        expect.objectContaining({
          host,
          verb: "capture-pane",
          params: { session: "main", window: "win-1", source: "recent", trim: false },
        }),
      );
      expect(calls).toContainEqual(
        expect.objectContaining({
          host,
          verb: "capture-pane",
          params: { session: "main", window: "win-1", source: "recent", lines: 2, trim: false },
        }),
      );
      expect(calls).toContainEqual(
        expect.objectContaining({
          host,
          verb: "set-window",
          params: { session: "main", window: "win-1", name: "renamed-win" },
        }),
      );
      expect(calls).toContainEqual(
        expect.objectContaining({
          host,
          verb: "set-workspace-name",
          params: { session: "main", workspace: 2, name: "renamed-win" },
        }),
      );
      expect(calls).toContainEqual(
        expect.objectContaining({
          host,
          verb: "rename-session",
          params: { session: "sess-old", name: "sess-new" },
        }),
      );
      expect(calls).toContainEqual(
        expect.objectContaining({
          host,
          verb: "get-window",
          params: { session: "sess-new", window: "win-s1" },
        }),
      );
      expect(calls).toContainEqual(
        expect.objectContaining({
          host,
          verb: "switch-session",
          params: { name: "sess-new" },
        }),
      );
      expect(calls).toContainEqual(
        expect.objectContaining({
          host,
          verb: "close-window",
          params: { session: "main", window: "win-1" },
        }),
      );
      expect(calls).toContainEqual(
        expect.objectContaining({
          host,
          verb: "close-window",
          params: { session: "main", window: "win-2" },
        }),
      );
      expect(calls).toContainEqual(
        expect.objectContaining({
          host,
          verb: "set-workspace-name",
          params: { session: "main", workspace: 2, name: "" },
        }),
      );
      expect(calls).toContainEqual(
        expect.objectContaining({
          host,
          verb: "kill-session",
          params: { session: "sess-new" },
        }),
      );
    });
  }

  test("put: local missing parent calls mkdirParent and retries; remote forbidden stages via POSIX and Windows atomic rename", async () => {
    let localAttempts = 0;
    /** @type {string[]} */
    const createdDirs = [];
    const localFake = createFakeTransport({
      cli(args) {
        if (args[0] === "cp") {
          localAttempts += 1;
          if (localAttempts === 1) {
            return {
              code: 1,
              stdout: JSON.stringify({ event: "failed", code: "no_file", message: "copy: /tmp/missing does not exist" }),
            };
          }
          return { code: 0, stdout: JSON.stringify({ event: "done", dst: "/tmp/missing/out.txt" }) };
        }
        return { code: 0 };
      },
    });
    const localDriver = createDriver({
      transport: localFake.transport,
      env: {},
      mkdirParent: async (dir) => {
        createdDirs.push(dir);
      },
    });
    await localDriver.put(null, "/tmp/src.txt", "/tmp/missing/out.txt");
    expect(localAttempts).toBe(2);
    expect(createdDirs).toEqual(["/tmp/missing"]);
    expect(localFake.cliCalls[0].args).toEqual(["cp", "--json", "--conflict", "replace", "/tmp/src.txt", "/tmp/missing/out.txt"]);

    const remotePosixFake = createFakeTransport({
      cli(args) {
        if (args[0] === "cp" && args[5] === "linux-box:/srv/app/config.json") {
          return { code: 4, stdout: JSON.stringify({ event: "failed", code: "forbidden", message: "outside files_roots" }) };
        }
        if (args[0] === "cp" && args[5] === "linux-box:") {
          return { code: 0, stdout: JSON.stringify({ event: "done", dst: "linux-box:~/Downloads/tuios/src.json" }) };
        }
        return { code: 1 };
      },
      call(h, verb) {
        if (verb === "exec") return { exit: 0, stdout: "", stderr: "" };
        return {};
      },
    });
    const remotePosixDriver = createDriver({
      transport: remotePosixFake.transport,
      env: {},
      hostOsByHost: { "linux-box": "linux" },
    });
    await remotePosixDriver.put("linux-box", "/local/src.json", "/srv/app/config.json");
    expect(remotePosixFake.cliCalls.map((c) => c.args)).toEqual([
      ["cp", "--json", "--conflict", "replace", "/local/src.json", "linux-box:/srv/app/config.json"],
      ["cp", "--json", "--conflict", "replace", "/local/src.json", "linux-box:"],
    ]);
    const posixExec = remotePosixFake.calls.find((c) => c.verb === "exec");
    expect(posixExec?.host).toBe("linux-box");
    expect(posixExec?.params.line).toContain("mv -f");
    expect(posixExec?.params.line).toContain("~/Downloads/tuios/src.json");
    expect(posixExec?.params.line).toContain("/srv/app/config.json");

    const remoteWinFake = createFakeTransport({
      cli(args) {
        if (args[0] === "cp" && args[5] === "win-box:C:\\work\\file.txt") {
          return { code: 4, stdout: JSON.stringify({ event: "failed", code: "forbidden" }) };
        }
        if (args[0] === "cp" && args[5] === "win-box:") {
          return { code: 0, stdout: JSON.stringify({ event: "done", dst: "~/Downloads/tuios/file.txt" }) };
        }
        return { code: 1 };
      },
      call(h, verb) {
        if (verb === "exec") return { exit: 0, stdout: "", stderr: "" };
        return {};
      },
    });
    const remoteWinDriver = createDriver({
      transport: remoteWinFake.transport,
      env: {},
      hostOsByHost: { "win-box": "windows" },
    });
    await remoteWinDriver.put("win-box", "/local/file.txt", "C:\\work\\file.txt");
    const winExec = remoteWinFake.calls.find((c) => c.verb === "exec");
    expect(winExec?.host).toBe("win-box");
    expect(winExec?.params.line.startsWith("powershell -NoProfile -NonInteractive -EncodedCommand ")).toBe(true);
    const decodedOuter = Buffer.from(winExec?.params.line.split(" ").at(-1), "base64").toString("utf16le");
    expect(decodedOuter).toContain("[System.IO.File]::Move");
    expect(decodedOuter).toContain("C:\\work\\file.txt");

    await expect(localDriver.put(null, "", "/tmp/x")).rejects.toThrow(LaneError);
    await expect(localDriver.put(null, "/tmp/x", "bad\0path")).rejects.toThrow(LaneError);
  });

  test("open: window/session modes, workspace picking, env filtering, remote env wrapping, focus/zoom Audit L7, group", async () => {
    let winSeq = 0;
    const { transport, calls } = createFakeTransport({
      call(h, verb, params) {
        if (verb === "list-sessions") {
          return { sessions: [{ name: "existing-sess", id: "sid-1" }] };
        }
        if (verb === "list-workspaces") {
          return {
            current_workspace: 2,
            workspaces: [
              { workspace: 1, window_count: 0, name: "" },
              { workspace: 2, window_count: 1, name: "cur" },
              { workspace: 3, window_count: 0, name: "" },
              { workspace: 4, window_count: 0, name: "" },
            ],
          };
        }
        if (verb === "new-session") {
          return { session: params.name, session_id: `sid-${params.name}` };
        }
        if (verb === "new-window" || verb === "split-window") {
          return { window_id: `w-${++winSeq}`, workspace: params.workspace ?? 3 };
        }
        if (verb === "list-windows") {
          return { shell: "fish", windows: [] };
        }
        if (verb === "get-window") {
          return { window_id: params.window, at_prompt: true };
        }
        if (verb === "switch-session") {
          throw rpcError("needs_client", "detached");
        }
        return {};
      },
    });

    const driver = createDriver({
      transport,
      env: {},
      defaultSession: "existing-sess",
      hostOsByHost: { local: "macos", "linux-box": "linux", "win-box": "windows" },
    });

    const bgWinRef = await driver.open(null, {
      name: "lane-bg",
      cwd: "/work",
      mode: "window",
      after: "current",
      focus: false,
      env: { KEEP: "yes", TUIOS_PANE_ID: "drop", TMUX: "drop", TMUX_PANE: "drop" },
      windows: [
        {
          panes: [
            { argv: ["node", "-v"], env: { EXTRA: "1" } },
            { run: "echo hi", split: "horizontal", percentage: 30, agent: true, focus: true, zoom: true },
            { run: "ignored-no-split" },
          ],
        },
      ],
    });
    expect(decodeRef(bgWinRef)).toEqual({
      v: 1,
      kind: "window",
      host: null,
      session: "existing-sess",
      windowId: "w-2",
      workspace: 3,
      paneIds: ["w-1", "w-2"],
    });
    expect(calls.some((c) => c.verb === "focus-window" || c.verb === "zoom-window" || c.verb === "switch-session")).toBe(
      false,
    );
    const firstNewWin = calls.find((c) => c.verb === "new-window");
    expect(firstNewWin?.params).toEqual({
      session: "existing-sess",
      workspace: 3,
      focus: false,
      cwd: "/work",
      command: ["node", "-v"],
      close_on_exit: true,
      env: { KEEP: "yes", EXTRA: "1" },
    });
    const firstSplit = calls.find((c) => c.verb === "split-window");
    expect(firstSplit?.params).toMatchObject({
      session: "existing-sess",
      window: "w-1",
      side: "right",
      ratio: 30,
      focus: false,
      name: "lane-bg",
      env: { KEEP: "yes" },
    });
    expect(calls).toContainEqual(
      expect.objectContaining({
        verb: "send-text",
        params: { session: "existing-sess", window: "w-2", text: "sh -c 'echo hi'", paste: false, submit: false },
      }),
    );

    calls.length = 0;
    const remoteSessRef = await driver.open("linux-box", {
      name: "rem-sess",
      cwd: "/srv",
      mode: "session",
      focus: false,
      env: { A: "b" },
      windows: [
        {
          name: "editor",
          panes: [
            { argv: ["claude", "--flag"], agent: true },
            { run: "tail -f log", split: "vertical", focus: true, zoom: true },
          ],
        },
      ],
    });
    expect(decodeRef(remoteSessRef)).toEqual({
      v: 1,
      kind: "session",
      host: "linux-box",
      session: "rem-sess",
      windowId: "w-3",
      workspace: 1,
    });
    const remNewWin = calls.find((c) => c.verb === "new-window");
    expect(remNewWin?.params.env).toBeUndefined();
    expect(remNewWin?.params.command).toEqual(["env", "A=b", "claude", "--flag"]);
    expect(remNewWin?.params.close_on_exit).toBe(true);
    expect(calls).toContainEqual(
      expect.objectContaining({
        host: "linux-box",
        verb: "send-text",
        params: {
          session: "rem-sess",
          window: "w-4",
          text: "sh -c 'export A=\\'b\\'; tail -f log'",
          paste: false,
          submit: false,
        },
      }),
    );
    expect(calls).toContainEqual(
      expect.objectContaining({ host: "linux-box", verb: "focus-window", params: { session: "rem-sess", window: "w-4" } }),
    );
    expect(calls).toContainEqual(
      expect.objectContaining({
        host: "linux-box",
        verb: "zoom-window",
        params: { session: "rem-sess", window: "w-4", zoom: true },
      }),
    );
    expect(calls.some((c) => c.verb === "switch-session")).toBe(false);

    calls.length = 0;
    await driver.open("win-box", {
      name: "win-group",
      cwd: "C:\\proj",
      mode: "window",
      focus: true,
      group: { project: "myproj" },
      env: { TOKEN: "val" },
      windows: [{ panes: [{ argv: ["node", "app.js"], agent: true }] }],
    });
    expect(calls).toContainEqual(
      expect.objectContaining({
        host: "win-box",
        verb: "new-session",
        params: expect.objectContaining({ name: "myproj", window: false }),
      }),
    );
    const winArgvCall = calls.find((c) => c.verb === "new-window");
    expect(winArgvCall?.params.command[0]).toBe("powershell");
    expect(winArgvCall?.params.command[3]).toBe("-EncodedCommand");
    expect(winArgvCall?.params.close_on_exit).toBe(true);
    expect(calls).toContainEqual(
      expect.objectContaining({ host: "win-box", verb: "switch-session", params: { name: "myproj" } }),
    );
  });

  test("split returns kind:'pane' ref with argv/run support and respects direction/ratio", async () => {
    const { transport, calls } = createFakeTransport({
      call(h, verb, params) {
        if (verb === "split-window") return { window_id: "w-child", workspace: 2 };
        if (verb === "list-windows") return { shell: "zsh" };
        if (verb === "get-window") return { window_id: params.window, at_prompt: true };
        return {};
      },
    });
    const driver = createDriver({ transport, env: {}, hostOsByHost: { local: "macos" } });
    const baseRef = encodeRef({
      v: 1,
      kind: "window",
      host: null,
      session: "main",
      windowId: "w-parent",
      workspace: 2,
      paneIds: ["w-parent"],
    });

    const childRef = await driver.split(baseRef, {
      cwd: "/work",
      split: "vertical",
      percentage: 40,
      run: "echo child",
      zoom: true,
    });
    expect(decodeRef(childRef)).toEqual({
      v: 1,
      kind: "pane",
      host: null,
      session: "main",
      windowId: "w-child",
      workspace: 2,
    });
    expect(calls).toContainEqual(
      expect.objectContaining({
        verb: "split-window",
        params: expect.objectContaining({
          session: "main",
          window: "w-parent",
          side: "down",
          ratio: 40,
          cwd: "/work",
          focus: false,
        }),
      }),
    );
    expect(calls).toContainEqual(
      expect.objectContaining({
        verb: "zoom-window",
        params: { session: "main", window: "w-child", zoom: true },
      }),
    );
  });

  test("status preserves changedAt across repeated same state (Audit A3), handles shell exit, ConPTY, unreported, and unreachable", async () => {
    let statePayload = {
      state: "working",
      agent_state_at: 1_760_000_000_500_000_000,
      evidence_age_ms: 2000,
    };
    let winPayload = {
      window_id: "w1",
      title: "Agent Pane",
      at_prompt: false,
    };
    let detectPayload = {
      process: { comm: "claude", argv0: "claude", exe: "/usr/local/bin/claude" },
      verdict: "Matched claude-code",
    };
    let detectThrows = null;
    let statusThrows = null;

    const { transport } = createFakeTransport({
      call(h, verb) {
        if (statusThrows) throw statusThrows;
        if (verb === "get-agent-state") return statePayload;
        if (verb === "get-window") return winPayload;
        if (verb === "explain-agent-detect") {
          if (detectThrows) throw detectThrows;
          return detectPayload;
        }
        return {};
      },
    });

    const driver = createDriver({
      transport,
      env: {},
      now: () => new Date("2025-10-09T08:53:20.000Z"),
    });
    const ref = encodeRef({
      v: 1,
      kind: "window",
      host: null,
      session: "main",
      windowId: "w1",
      workspace: 1,
    });

    const obs1 = await driver.status(ref);
    expect(obs1).toEqual({
      state: "working",
      changedAt: "2025-10-09T08:53:20.000Z",
      activeAt: "2025-10-09T08:53:20.000Z",
      now: "2025-10-09T08:53:22.000Z",
      title: "Agent Pane",
      app: "claude",
    });

    statePayload = {
      state: "working",
      agent_state_at: 1_760_000_010_200_000_000,
      evidence_age_ms: 500,
    };
    const obs2 = await driver.status(ref);
    expect(obs2?.state).toBe("working");
    expect(obs2?.changedAt).toBe("2025-10-09T08:53:20.000Z");
    expect(obs2?.activeAt).toBe("2025-10-09T08:53:30.000Z");
    expect(obs2?.now).toBe("2025-10-09T08:53:30.000Z");

    statePayload = {
      state: "needs_input",
      agent_state_at: 1_760_000_015_000_000_000,
      evidence_age_ms: 1000,
    };
    const obs3 = await driver.status(ref);
    expect(obs3?.state).toBe("blocked");
    expect(obs3?.changedAt).toBe("2025-10-09T08:53:35.000Z");

    detectThrows = rpcError("unsupported", "explain-agent-detect disabled");
    const obsNoDetect = await driver.status(ref);
    expect(obsNoDetect?.state).toBe("blocked");
    expect(obsNoDetect?.app).toBeUndefined();
    detectThrows = null;

    statePayload = { state: "none", agent_state_at: 0, evidence_age_ms: null };
    const unreported = await driver.status(ref);
    expect(unreported?.state).toBe("unknown");
    expect(unreported?.changedAt).toBeNull();
    expect(unreported?.activeAt).toBeNull();

    detectPayload = { process: { comm: "zsh", argv0: "-zsh" }, verdict: "shell" };
    expect(await driver.status(ref)).toBeNull();

    detectPayload = { process: null, verdict: "This pane is at its shell prompt." };
    expect(await driver.status(ref)).toBeNull();

    detectPayload = { process: null, verdict: "" };
    winPayload = { window_id: "w1", title: "pwsh", at_prompt: true };
    expect(await driver.status(ref)).toBeNull();

    statusThrows = rpcError("window_not_found", "gone");
    expect(await driver.status(ref)).toBeNull();

    statusThrows = rpcError("host_offline", "disconnected", { isConnectionError: true });
    await expect(driver.status(ref)).rejects.toThrow(LaneError);
  });

  test("watch delivers state updates, emits null once on close, stops on abort, and rejects unexpected drop while alive", async () => {
    let curState = "none";
    let curAt = 0;
    let alive = true;

    const { transport, subs } = createFakeTransport({
      call(h, verb) {
        if (!alive) throw rpcError("window_not_found", "gone");
        if (verb === "get-agent-state") {
          return { state: curState, agent_state_at: curAt, evidence_age_ms: curAt > 0 ? 100 : null };
        }
        if (verb === "get-window") return { window_id: "w1", title: "Agent", at_prompt: false };
        if (verb === "explain-agent-detect") return { process: { comm: "claude" } };
        return {};
      },
    });

    const driver = createDriver({ transport, env: {} });
    const ref = encodeRef({ v: 1, kind: "window", host: null, session: "main", windowId: "w1", workspace: 1 });

    const seen = [];
    const ac1 = new AbortController();
    const p1 = driver.watch(ref, (obs) => seen.push(obs), ac1.signal);
    await new Promise((r) => setTimeout(r, 10));
    expect(subs.length).toBe(1);
    expect(subs[0].params.session).toBe("main");
    expect(subs[0].params.types).toEqual([
      "agent-state",
      "window-closed",
      "window-exit",
      "session-closed",
      "command-finished",
      "prompt",
      "gap",
    ]);
    expect(seen).toEqual([]);

    curState = "working";
    curAt = 1_760_000_000_000_000_000;
    subs[0].emitEvent({ type: "agent-state", session: "main", window: "w1", state: "working" });
    await new Promise((r) => setTimeout(r, 10));
    expect(seen.length).toBe(1);
    expect(seen[0]?.state).toBe("working");

    subs[0].emitEvent({ type: "agent-state", session: "main", window: "w1", state: "working" });
    await new Promise((r) => setTimeout(r, 10));
    expect(seen.length).toBe(1);

    subs[0].emitEvent({ type: "window-closed", session: "main", window: "w1" });
    await p1;
    expect(seen.at(-1)).toBeNull();
    expect(seen.filter((x) => x === null).length).toBe(1);
    expect(subs[0].closed).toBe(true);

    const ac2 = new AbortController();
    const seenAbort = [];
    const p2 = driver.watch(ref, (obs) => seenAbort.push(obs), ac2.signal);
    await new Promise((r) => setTimeout(r, 10));
    ac2.abort();
    await p2;
    expect(subs[1].closed).toBe(true);
    expect(seenAbort.includes(null)).toBe(false);

    const ac3 = new AbortController();
    const p3 = driver.watch(ref, () => {}, ac3.signal);
    await new Promise((r) => setTimeout(r, 10));
    subs[2].emitClose(new Error("socket reset"));
    await expect(p3).rejects.toThrow(LaneError);

    alive = false;
    const seenDead = [];
    const ac4 = new AbortController();
    const p4 = driver.watch(ref, (obs) => seenDead.push(obs), ac4.signal);
    await p4;
    expect(seenDead).toEqual([null]);
  });

  test("isCurrent, find, and adopt handle sessions, windows, workspaces, and panes", async () => {
    const { transport } = createFakeTransport({
      call(h, verb, params) {
        if (verb === "list-sessions") {
          return {
            sessions: [
              { name: "alpha-sess", id: "sid-alpha" },
              { name: "beta-sess", id: "sid-beta" },
            ],
          };
        }
        if (verb === "list-windows") {
          if (params.session === "alpha-sess") {
            return {
              focused_window_id: "w-a1",
              windows: [
                { window_id: "w-a1", custom_name: "win-named", workspace: 2 },
                { window_id: "w-a2", custom_name: "", workspace: 2 },
              ],
            };
          }
          if (params.session === "beta-sess") {
            return {
              focused_window_id: "w-b1",
              windows: [{ window_id: "w-b1", display_name: "Terminal b1", workspace: 3 }],
            };
          }
          throw rpcError("session_not_found", "not found");
        }
        if (verb === "list-workspaces") {
          if (params.session === "alpha-sess") {
            return { workspaces: [{ workspace: 2, name: "win-named", window_count: 2, focused_window_id: "w-a1" }] };
          }
          if (params.session === "beta-sess") {
            return { workspaces: [{ workspace: 3, name: "ws-only-label", window_count: 1, focused_window_id: "w-b1" }] };
          }
        }
        return {};
      },
      cli(args) {
        if (args[0] === "whoami") {
          return { code: 0, stdout: JSON.stringify({ in_pane: true, window_id: "w-a2", session: "alpha-sess" }) };
        }
        return { code: 0 };
      },
    });

    const driverOutside = createDriver({ transport, env: {} });
    const driverInside = createDriver({
      transport,
      env: { TUIOS_ENV: "1", TUIOS_PANE_ID: "w-a2", TUIOS_SESSION: "alpha-sess" },
    });
    const driverWhoamiFallback = createDriver({
      transport,
      env: { TUIOS_ENV: "1" },
    });

    const foundSess = await driverOutside.find(null, "alpha-sess");
    expect(decodeRef(foundSess)).toEqual({
      v: 1,
      kind: "session",
      host: null,
      session: "alpha-sess",
      windowId: "w-a1",
      workspace: 2,
    });

    const foundWin = await driverOutside.find(null, "win-named");
    expect(decodeRef(foundWin)).toEqual({
      v: 1,
      kind: "window",
      host: null,
      session: "alpha-sess",
      windowId: "w-a1",
      workspace: 2,
      paneIds: ["w-a1", "w-a2"],
    });

    const foundWs = await driverOutside.find(null, "ws-only-label");
    expect(decodeRef(foundWs)).toEqual({
      v: 1,
      kind: "window",
      host: null,
      session: "beta-sess",
      windowId: "w-b1",
      workspace: 3,
      paneIds: ["w-b1"],
    });

    expect(await driverOutside.find(null, "win-name")).toBeNull();
    expect(await driverOutside.find(null, "missing")).toBeNull();

    const adoptedBySessId = await driverOutside.adopt(null, "sid-alpha");
    expect(decodeRef(adoptedBySessId)).toMatchObject({ kind: "session", session: "alpha-sess", windowId: "w-a1" });

    const adoptedByWinId = await driverOutside.adopt(null, "w-b1");
    expect(decodeRef(adoptedByWinId)).toEqual({
      v: 1,
      kind: "pane",
      host: null,
      session: "beta-sess",
      windowId: "w-b1",
      workspace: 3,
    });
    expect(await driverOutside.adopt(null, "unknown-id")).toBeNull();

    const remoteWin = encodeRef({ ...decodeRef(foundWin), host: "remote-linux" });
    expect(await driverOutside.isCurrent(foundWin)).toBe(false);
    expect(await driverInside.isCurrent(remoteWin)).toBe(false);
    expect(await driverInside.isCurrent(foundSess)).toBe(true);
    expect(await driverInside.isCurrent(foundWin)).toBe(true);
    expect(await driverInside.isCurrent(adoptedByWinId)).toBe(false);
    expect(await driverWhoamiFallback.isCurrent(foundWin)).toBe(true);
  });

  test("open handles all-9-workspaces-occupied fallback, env.TUIOS_SESSION priority, and remote default-shell env export", async () => {
    let wSeq = 0;
    const occupiedWorkspaces = Array.from({ length: 9 }, (_, i) => ({
      workspace: i + 1,
      window_count: 1,
      name: `ws-${i + 1}`,
    }));
    const { transport, calls } = createFakeTransport({
      call(h, verb, params) {
        if (verb === "list-sessions") {
          return { sessions: [{ name: "env-sess" }, { name: "def-sess" }] };
        }
        if (verb === "list-workspaces") {
          return { current_workspace: 4, workspaces: occupiedWorkspaces };
        }
        if (verb === "new-window") {
          return { window_id: `w-${++wSeq}`, workspace: params.workspace };
        }
        if (verb === "list-windows") return { shell: "zsh", windows: [] };
        if (verb === "get-window") return { window_id: params.window, at_prompt: true };
        return {};
      },
    });

    const driver = createDriver({
      transport,
      env: { TUIOS_SESSION: "env-sess" },
      defaultSession: "def-sess",
      hostOsByHost: { "linux-box": "linux" },
    });

    const ref = await driver.open(null, {
      name: "shared-ws",
      cwd: "/work",
      mode: "window",
      focus: false,
      windows: [{ panes: [{ agent: true }] }],
    });
    expect(decodeRef(ref)).toEqual({
      v: 1,
      kind: "window",
      host: null,
      session: "env-sess",
      windowId: "w-1",
      workspace: null,
      paneIds: ["w-1"],
    });
    expect(calls.some((c) => c.verb === "set-workspace-name")).toBe(false);
    expect(calls.find((c) => c.verb === "new-window")?.params.workspace).toBe(4);
    expect(calls.find((c) => c.verb === "new-window")?.params.name).toBe("shared-ws");

    calls.length = 0;
    await driver.open("linux-box", {
      name: "rem-shell-env",
      cwd: "/srv",
      mode: "window",
      focus: false,
      env: { FOO: "bar baz" },
      windows: [{ panes: [{}] }],
    });
    expect(calls).toContainEqual(
      expect.objectContaining({
        host: "linux-box",
        verb: "send-text",
        params: expect.objectContaining({
          session: "def-sess",
          text: "export FOO='bar baz'",
          paste: false,
          submit: false,
        }),
      }),
    );
  });

  test("remote status probes remote clock once when agent_state_at is zero and caches offset", async () => {
    let clockMs = Date.parse("2026-06-01T10:00:00.000Z");
    let execCount = 0;
    const { transport } = createFakeTransport({
      call(h, verb) {
        if (verb === "get-agent-state") return { state: "none", agent_state_at: 0, evidence_age_ms: null };
        if (verb === "get-window") return { window_id: "w1", title: "App" };
        if (verb === "explain-agent-detect") return { process: { comm: "node" } };
        if (verb === "exec") {
          execCount += 1;
          return {
            exit: 0,
            stdout: Buffer.from(String(Math.floor(Date.parse("2026-06-01T10:05:00.000Z") / 1000)) + "\n").toString(
              "base64",
            ),
            stderr: "",
          };
        }
        return {};
      },
    });
    const driver = createDriver({
      transport,
      env: {},
      now: () => new Date(clockMs),
      hostOsByHost: { "linux-box": "linux" },
    });
    const ref = encodeRef({ v: 1, kind: "window", host: "linux-box", session: "s", windowId: "w1", workspace: 1 });

    const first = await driver.status(ref);
    expect(first?.now).toBe("2026-06-01T10:05:00.000Z");
    expect(execCount).toBe(1);

    clockMs += 3000;
    const second = await driver.status(ref);
    expect(second?.now).toBe("2026-06-01T10:05:03.000Z");
    expect(execCount).toBe(1);
  });

  test("watch handles gap, prompt exit, session-closed, already-aborted signal, and close-when-gone", async () => {
    let atShell = false;
    let alive = true;
    const { transport, subs } = createFakeTransport({
      call(h, verb) {
        if (!alive) throw rpcError("window_not_found", "gone");
        if (verb === "get-agent-state") {
          return { state: "working", agent_state_at: 1_760_000_000_000_000_000, evidence_age_ms: 0 };
        }
        if (verb === "get-window") return { window_id: "w1", title: "Agent", at_prompt: atShell };
        if (verb === "explain-agent-detect") return { process: { comm: atShell ? "zsh" : "claude" } };
        return {};
      },
    });

    const driver = createDriver({ transport, env: {} });
    const ref = encodeRef({ v: 1, kind: "window", host: null, session: "main", windowId: "w1", workspace: 1 });

    const preAborted = new AbortController();
    preAborted.abort();
    await driver.watch(ref, () => {
      throw new Error("should not fire on pre-aborted watch");
    }, preAborted.signal);
    expect(subs.length).toBe(0);

    const seenPrompt = [];
    const pPrompt = driver.watch(ref, (obs) => seenPrompt.push(obs), new AbortController().signal);
    await new Promise((r) => setTimeout(r, 10));
    atShell = true;
    subs[0].emitEvent({ type: "prompt", session: "main", window: "w1" });
    await pPrompt;
    expect(seenPrompt.at(-1)).toBeNull();
    expect(seenPrompt.filter((x) => x === null).length).toBe(1);

    atShell = false;
    const seenSessClosed = [];
    const pSess = driver.watch(ref, (obs) => seenSessClosed.push(obs), new AbortController().signal);
    await new Promise((r) => setTimeout(r, 10));
    subs[1].emitEvent({ type: "session-closed", session: "main" });
    await pSess;
    expect(seenSessClosed.at(-1)).toBeNull();

    const seenDropDead = [];
    const pDrop = driver.watch(ref, (obs) => seenDropDead.push(obs), new AbortController().signal);
    await new Promise((r) => setTimeout(r, 10));
    alive = false;
    subs[2].emitClose(new Error("eof"));
    await pDrop;
    expect(seenDropDead.at(-1)).toBeNull();
  });

  test("default socket transport sends open-host-connection for remotes, handles RPC errors, and buffers subscribe events", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "tuios-mock-sock-"));
    const sockPath = join(tmpDir, "tuios.sock");
    /** @type {Array<Array<Record<string, any>>>} */
    const receivedByConn = [];

    const server = net.createServer((socket) => {
      /** @type {Array<Record<string, any>>} */
      const msgs = [];
      receivedByConn.push(msgs);
      let buf = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\n")) !== -1) {
          const msg = JSON.parse(buf.slice(0, idx));
          buf = buf.slice(idx + 1);
          msgs.push(msg);

          if (msg.verb === "open-host-connection") {
            if (msg.params?.host === "bad-host") {
              socket.write(`${JSON.stringify({ id: msg.id, error: { code: "unknown_host", message: "unknown" } })}\n`);
            } else {
              socket.write(`${JSON.stringify({ id: msg.id, result: { ok: true } })}\n`);
            }
          } else if (msg.verb === "hello") {
            socket.write(`${JSON.stringify({ id: msg.id, result: { instance: "mock-inst-1", os: "linux" } })}\n`);
          } else if (msg.verb === "subscribe") {
            socket.write(
              `${JSON.stringify({ id: msg.id, result: { boot_id: "mock-boot", seq: 1 } })}\n` +
                `${JSON.stringify({ type: "window-closed", session: "s1", window: "w1" })}\n`,
            );
          } else if (msg.verb === "get-agent-state") {
            socket.write(`${JSON.stringify({ id: msg.id, result: { state: "working", agent_state_at: 1_760_000_000_000_000_000, evidence_age_ms: 0 } })}\n`);
          } else if (msg.verb === "get-window") {
            socket.write(`${JSON.stringify({ id: msg.id, result: { window_id: "w1", title: "Mock" } })}\n`);
          } else if (msg.verb === "explain-agent-detect") {
            socket.write(`${JSON.stringify({ id: msg.id, result: { process: { comm: "claude" } } })}\n`);
          }
        }
      });
    });

    await new Promise((resolve) => server.listen(sockPath, resolve));
    try {
      const driver = createDriver({ env: { TUIOS_SOCKET: sockPath } });

      expect(await driver.available("remote-ok")).toBe(true);
      expect(await driver.epoch("remote-ok")).toBe("mock-inst-1");
      expect(await driver.available("bad-host")).toBe(false);
      await expect(driver.epoch("bad-host")).rejects.toThrow(LaneError);

      expect(receivedByConn[0].map((m) => m.verb)).toEqual(["open-host-connection", "hello"]);
      expect(receivedByConn[0][0].params).toEqual({ host: "remote-ok" });

      const ref = encodeRef({ v: 1, kind: "window", host: "remote-ok", session: "s1", windowId: "w1", workspace: 1 });
      const seen = [];
      await driver.watch(ref, (obs) => seen.push(obs), new AbortController().signal);
      expect(seen.at(-1)).toBeNull();
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
  test("focus switches session on window refs, open handles existing grouped focus and absent defaultSession, and find prefers caller session", async () => {
    const { transport, calls } = createFakeTransport({
      call(host, verb, params) {
        if (verb === "list-sessions") {
          return { sessions: [{ name: "other-sess" }, { name: "caller-sess" }, { name: "my-tab" }] };
        }
        if (verb === "list-workspaces") {
          return {
            current_workspace: 1,
            workspaces: Array.from({ length: 9 }, (_, i) => ({
              workspace: i + 1,
              name: i === 0 && params.session === "caller-sess" ? "my-tab" : "",
              window_count: i === 0 ? 1 : 0,
              focused_window_id: i === 0 ? "w-base" : "",
            })),
          };
        }
        if (verb === "list-windows") {
          if (params.session === "caller-sess") {
            return {
              shell: "zsh",
              windows: [{ window_id: "w-caller-dup", custom_name: "dup-name", workspace: 1 }],
            };
          }
          return {
            shell: "zsh",
            windows: [{ window_id: "w-other-dup", custom_name: "dup-name", workspace: 1 }],
          };
        }
        if (verb === "new-window") return { window_id: "w-new", workspace: params.workspace };
        if (verb === "switch-session") throw rpcError("needs_client", "no client attached");
        return {};
      },
    });

    const driver = createDriver({
      transport,
      env: { TUIOS_SESSION: "caller-sess", TUIOS_PANE_ID: "w-caller-dup" },
      defaultSession: "missing-default",
    });

    const found = await driver.find(null, "dup-name");
    expect(found).not.toBeNull();
    expect(decodeRef(found)).toMatchObject({ session: "caller-sess", windowId: "w-caller-dup" });

    calls.length = 0;
    await driver.focus(found);
    expect(calls.map((c) => [c.verb, c.params])).toEqual([
      ["focus-window", { session: "caller-sess", window: "w-caller-dup" }],
      ["switch-session", { name: "caller-sess" }],
    ]);

    calls.length = 0;
    await driver.open(null, {
      name: "grp-lane",
      cwd: "/repo",
      mode: "window",
      focus: true,
      group: { project: "alpha" },
      windows: [{ panes: [{ agent: true }] }],
    });
    expect(calls.some((c) => c.verb === "switch-session" && c.params.name === "my-tab")).toBe(true);

    const noEnvDriver = createDriver({ transport, env: {}, defaultSession: "missing-default" });
    calls.length = 0;
    const fallbackRef = await noEnvDriver.open(null, {
      name: "fallback-lane",
      cwd: "/repo",
      mode: "window",
      focus: false,
      windows: [{ panes: [{ agent: true }] }],
    });
    expect(decodeRef(fallbackRef).session).toBe("missing-default");
  });

  test("round 2 regressions: exec/remote argv with '=', empty-server window container, alias clearing, zoom+focus, isCurrent after rename, watch rename/fast-transition/non-OSC133, and tcsh quoting", async () => {
    const expectedShExec = 'if (PATH=/dev/null exec -- /bin/sh -c :) 2>/dev/null; then exec -- "$@"; else exec "$@"; fi';
    const eqLine = buildExecLine("linux", ["/tmp/no-such-dir=1/tool.sh", "echo", "HIJACKED_EXEC"], { FOO: "bar" });
    expect(eqLine).toBe(`env FOO='bar' /bin/sh -c '${expectedShExec}' _ '/tmp/no-such-dir=1/tool.sh' 'echo' 'HIJACKED_EXEC'`);
    if (process.platform !== "win32") {
      const shRes = spawnSync("/bin/sh", ["-c", eqLine], { encoding: "utf8" });
      expect(shRes.status).not.toBe(0);
      expect(shRes.stdout).not.toContain("HIJACKED_EXEC");
    }

    const remoteEq = createFakeTransport({
      call(host, verb, params) {
        if (verb === "new-session") return { session: params.name };
        if (verb === "new-window") return { window_id: "w-eq-1", workspace: 1 };
        if (verb === "split-window") return { window_id: "w-eq-2", workspace: 1 };
        return {};
      },
    });
    const remoteDriver = createDriver({
      transport: remoteEq.transport,
      hostOsByHost: { "remote-linux": "linux" },
    });
    const eqRef = await remoteDriver.open("remote-linux", {
      name: "eq-sess",
      cwd: "/work",
      mode: "session",
      focus: false,
      env: { FOO: "bar" },
      windows: [{ panes: [{ argv: ["/tmp/dir=1/tool.sh", "echo", "HIJACKED"], agent: true }] }],
    });
    const eqNewWin = remoteEq.calls.find((c) => c.verb === "new-window");
    expect(eqNewWin?.params.command).toEqual([
      "env",
      "FOO=bar",
      "/bin/sh",
      "-c",
      expectedShExec,
      "_",
      "/tmp/dir=1/tool.sh",
      "echo",
      "HIJACKED",
    ]);
    await remoteDriver.split(eqRef, {
      cwd: "/work",
      argv: ["-a=1", "echo", "HIJACKED"],
      env: { FOO: "baz" },
      split: "horizontal",
    });
    const eqSplit = remoteEq.calls.find((c) => c.verb === "split-window");
    expect(eqSplit?.params.command).toEqual([
      "env",
      "FOO=baz",
      "/bin/sh",
      "-c",
      expectedShExec,
      "_",
      "-a=1",
      "echo",
      "HIJACKED",
    ]);

    /** @type {Map<string, Map<string, { workspace: number, name: string }>>} */
    const liveSessions = new Map();
    /** @type {Map<string, Map<number, string>>} */
    const liveWsNames = new Map();
    let nextWinSeq = 0;
    const emptyServer = createFakeTransport({
      call(_host, verb, params) {
        if (verb === "list-sessions") {
          return { sessions: [...liveSessions.keys()].map((name) => ({ name })) };
        }
        if (verb === "new-session") {
          liveSessions.set(params.name, new Map());
          liveWsNames.set(params.name, new Map());
          return { session: params.name };
        }
        if (verb === "list-workspaces") {
          const wins = liveSessions.get(params.session) ?? new Map();
          const wsMap = liveWsNames.get(params.session) ?? new Map();
          return {
            current_workspace: 1,
            workspaces: Array.from({ length: 9 }, (_, i) => {
              const ws = i + 1;
              const wsWins = [...wins.entries()].filter(([, w]) => w.workspace === ws);
              return {
                workspace: ws,
                name: wsMap.get(ws) ?? "",
                window_count: wsWins.length,
                focused_window_id: wsWins[0]?.[0] ?? "",
              };
            }),
          };
        }
        if (verb === "set-workspace-name") {
          liveWsNames.get(params.session)?.set(params.workspace, params.name);
          return {};
        }
        if (verb === "new-window") {
          const id = `w-${++nextWinSeq}`;
          liveSessions.get(params.session)?.set(id, { workspace: params.workspace ?? 1, name: params.name ?? "" });
          return { window_id: id, workspace: params.workspace ?? 1 };
        }
        if (verb === "list-windows") {
          const wins = liveSessions.get(params.session);
          if (!wins) throw rpcError("session_not_found", "no such session");
          return {
            shell: "zsh",
            windows: [...wins.entries()].map(([id, w]) => ({
              window_id: id,
              workspace: w.workspace,
              custom_name: w.name,
              display_name: w.name,
            })),
          };
        }
        if (verb === "get-window") {
          const wins = liveSessions.get(params.session);
          if (!wins || !wins.has(params.window)) throw rpcError("window_not_found", "gone");
          const w = wins.get(params.window);
          return { window_id: params.window, workspace: w.workspace, custom_name: w.name };
        }
        if (verb === "close-window") {
          liveSessions.get(params.session)?.delete(params.window);
          return {};
        }
        if (verb === "kill-session") {
          liveSessions.delete(params.session);
          liveWsNames.delete(params.session);
          return {};
        }
        return {};
      },
    });
    const emptyDriver = createDriver({ transport: emptyServer.transport, env: {} });
    const laneA = await emptyDriver.open(null, {
      name: "lane-a",
      cwd: "/repo",
      mode: "window",
      focus: false,
      windows: [{ panes: [{ agent: true }] }],
    });
    const laneB = await emptyDriver.open(null, {
      name: "lane-b",
      cwd: "/repo",
      mode: "window",
      focus: false,
      windows: [{ panes: [{ agent: true }] }],
    });
    expect(decodeRef(laneA).session).not.toBe("lane-a");
    expect(decodeRef(laneA).session).toBe("__lane_window_host__");
    await emptyDriver.close(laneA);
    expect(await emptyDriver.find(null, "lane-a")).toBeNull();
    expect(await emptyDriver.alive(laneB)).toBe(true);

    /** @type {Set<string>} */
    const activeSess = new Set();
    const killedSess = [];
    const aliasSim = createFakeTransport({
      call(_host, verb, params) {
        if (verb === "new-session") {
          activeSess.add(params.name);
          return { session: params.name };
        }
        if (verb === "new-window") return { window_id: `win-${params.session}`, workspace: 1 };
        if (verb === "rename-session") {
          activeSess.delete(params.session);
          activeSess.add(params.name);
          return {};
        }
        if (verb === "get-window") {
          if (!activeSess.has(params.session)) throw rpcError("session_not_found", "gone");
          return { window_id: params.window };
        }
        if (verb === "kill-session") {
          killedSess.push(params.session);
          activeSess.delete(params.session);
          return {};
        }
        return {};
      },
    });
    const aliasDriver = createDriver({ transport: aliasSim.transport, env: {} });
    const r1 = await aliasDriver.open(null, {
      name: "s1",
      cwd: "/repo",
      mode: "session",
      focus: false,
      windows: [{ panes: [{ agent: true }] }],
    });
    await aliasDriver.rename(r1, "s2");
    const r2 = await aliasDriver.open(null, {
      name: "s1",
      cwd: "/repo",
      mode: "session",
      focus: false,
      windows: [{ panes: [{ agent: true }] }],
    });
    expect(await aliasDriver.alive(r2)).toBe(true);
    await aliasDriver.close(r2);
    expect(killedSess).toEqual(["s1"]);
    expect(activeSess.has("s2")).toBe(true);
    expect(activeSess.has("s1")).toBe(false);

    const zoomSim = createFakeTransport({
      call(_host, verb, params) {
        if (verb === "new-session") return { session: params.name };
        if (verb === "new-window") return { window_id: "w-zoom-0", workspace: 1 };
        if (verb === "split-window") return { window_id: "w-focus-1", workspace: 1 };
        return {};
      },
    });
    const zoomDriver = createDriver({ transport: zoomSim.transport, env: {} });
    await zoomDriver.open(null, {
      name: "zoom-test",
      cwd: "/repo",
      mode: "session",
      focus: true,
      windows: [
        {
          panes: [
            { zoom: true, agent: true },
            { split: "horizontal", focus: true },
          ],
        },
      ],
    });
    const zoomCalls = zoomSim.calls.filter((c) => c.verb === "zoom-window");
    expect(zoomCalls).toHaveLength(1);
    expect(zoomCalls[0].params).toEqual({ session: "zoom-test", window: "w-zoom-0", zoom: true });

    const currentSim = createFakeTransport({
      call(_host, verb, params) {
        if (verb === "list-sessions") return { sessions: [{ name: "renamed-sess" }] };
        if (verb === "list-windows" && params.session === "renamed-sess") {
          return { focused_window_id: "w-1", windows: [{ window_id: "w-1", workspace: 1 }] };
        }
        return {};
      },
    });
    const currentDriver = createDriver({
      transport: currentSim.transport,
      env: { TUIOS_ENV: "1", TUIOS_SESSION: "orig-sess", TUIOS_PANE_ID: "w-1" },
    });
    const foundRenamed = await currentDriver.find(null, "renamed-sess");
    expect(foundRenamed).not.toBeNull();
    expect(await currentDriver.isCurrent(foundRenamed)).toBe(true);

    let renamedState = { state: "idle", agent_state_at: 1_760_000_000_000_000_000, evidence_age_ms: 100 };
    const watchRenameSim = createFakeTransport({
      call(_host, verb, params) {
        if (verb === "rename-session") return {};
        if (verb === "get-agent-state") return renamedState;
        if (verb === "get-window") return { window_id: "w-r", title: "agent", at_prompt: false };
        if (verb === "explain-agent-detect") return { process: { comm: "claude" } };
        return {};
      },
    });
    const watchRenameDriver = createDriver({
      transport: watchRenameSim.transport,
      timings: { watchLivenessPollMs: 0 },
    });
    const watchRenameRef = encodeRef({
      v: 1,
      kind: "session",
      host: null,
      session: "sess-a",
      windowId: "w-r",
      workspace: 1,
    });
    const renameSeen = [];
    const renameAc = new AbortController();
    const watchRenameP = watchRenameDriver.watch(
      watchRenameRef,
      (obs) => {
        renameSeen.push(obs);
        if (obs === null) renameAc.abort();
      },
      renameAc.signal,
    );
    await new Promise((r) => setTimeout(r, 15));
    await watchRenameDriver.rename(watchRenameRef, "sess-b");
    renamedState = { state: "working", agent_state_at: 1_760_000_010_000_000_000, evidence_age_ms: 50 };
    watchRenameSim.subs[0].emitEvent({
      type: "agent-state",
      session: "sess-b",
      window: "w-r",
      state: "working",
      time: 1_760_000_010_000_000_000,
    });
    await new Promise((r) => setTimeout(r, 20));
    watchRenameSim.subs[0].emitEvent({ type: "session-closed", session: "sess-b" });
    await watchRenameP;
    expect(renameSeen.some((o) => o?.state === "working")).toBe(true);
    expect(renameSeen.at(-1)).toBeNull();

    let fastReadCount = 0;
    /** @type {(() => void) | null} */
    let releaseFirstRead = null;
    let fastServerState = { state: "done", agent_state_at: 1_760_000_000_000_000_000, evidence_age_ms: 50 };
    const fastSim = createFakeTransport({
      async call(_host, verb) {
        if (verb === "get-agent-state") {
          fastReadCount += 1;
          if (fastReadCount === 2) {
            await new Promise((resolve) => {
              releaseFirstRead = resolve;
            });
          }
          return fastServerState;
        }
        if (verb === "get-window") return { window_id: "w-fast", title: "agent", at_prompt: false };
        if (verb === "explain-agent-detect") return { process: { comm: "claude" } };
        return {};
      },
    });
    const fastDriver = createDriver({
      transport: fastSim.transport,
      timings: { watchLivenessPollMs: 0 },
    });
    const fastRef = encodeRef({
      v: 1,
      kind: "window",
      host: null,
      session: "main",
      windowId: "w-fast",
      workspace: 1,
    });
    const initialDone = await fastDriver.status(fastRef);
    expect(initialDone?.state).toBe("done");
    const t0 = initialDone?.changedAt;
    const fastSeen = [];
    const fastAc = new AbortController();
    const fastWatchP = fastDriver.watch(fastRef, (obs) => fastSeen.push(obs), fastAc.signal);
    await new Promise((r) => setTimeout(r, 15));
    fastSim.subs[0].emitEvent({
      type: "agent-state",
      session: "main",
      window: "w-fast",
      state: "working",
      time: 1_760_000_005_000_000_000,
    });
    fastServerState = { state: "done", agent_state_at: 1_760_000_010_000_000_000, evidence_age_ms: 50 };
    fastSim.subs[0].emitEvent({
      type: "agent-state",
      session: "main",
      window: "w-fast",
      state: "done",
      time: 1_760_000_010_000_000_000,
    });
    releaseFirstRead?.();
    await new Promise((r) => setTimeout(r, 30));
    fastAc.abort();
    await fastWatchP;
    const finalDone = fastSeen.find((o) => o?.state === "done" && o.changedAt !== t0);
    expect(finalDone).toBeDefined();
    expect(finalDone?.changedAt).toBe(new Date(1_760_000_010_000).toISOString());

    let shExited = false;
    const shSim = createFakeTransport({
      call(_host, verb) {
        if (verb === "get-agent-state") return { state: "none", agent_state_at: 0, evidence_age_ms: null };
        if (verb === "get-window") return { window_id: "w-sh", title: "sh" };
        if (verb === "explain-agent-detect") return { process: { comm: shExited ? "sh" : "node" } };
        return {};
      },
    });
    const shDriver = createDriver({
      transport: shSim.transport,
      timings: { watchLivenessPollMs: 25 },
    });
    const shRef = encodeRef({
      v: 1,
      kind: "window",
      host: null,
      session: "main",
      windowId: "w-sh",
      workspace: 1,
    });
    const shSeen = [];
    const shWatchP = shDriver.watch(shRef, (obs) => shSeen.push(obs), new AbortController().signal);
    await new Promise((r) => setTimeout(r, 20));
    shExited = true;
    await shWatchP;
    expect(shSeen).toEqual([null]);

    expect(wrapForNonPosixShell("echo 'hello!world'", "/bin/tcsh")).toBe("sh -c 'echo '\\''hello'\\!'world'\\'''");
    expect(wrapForNonPosixShell("echo line1\necho line2", "csh")).toBe("sh -c 'echo line1\\\necho line2'");
    const tcshCheck = spawnSync("/bin/tcsh", ["-c", "echo ok"], { encoding: "utf8" });
    if (tcshCheck.status === 0) {
      for (const sample of ["echo 'hello!world'", "echo line1\necho line2", "printf '%s\\n' 'a!b' 'c!d'"]) {
        const expected = spawnSync("/bin/sh", ["-c", sample], { encoding: "utf8" });
        const actual = spawnSync("/bin/tcsh", ["-c", wrapForNonPosixShell(sample, "/bin/tcsh")], { encoding: "utf8" });
        expect(actual.status).toBe(expected.status);
        expect(actual.stdout).toBe(expected.stdout);
        expect(actual.stderr).toBe("");
      }
    }
  });

  test("round 3 regressions: stale pre-rename event, in-flight readStatus tracker clobber, POSIX readonly env vars, lane container collision, and transitive alias cleanup", async () => {
    const ppidLine = buildExecLine("linux", ["/usr/bin/printenv", "PPID"], { PPID: "42" });
    expect(ppidLine).toBe("env PPID='42' '/usr/bin/printenv' 'PPID'");
    if (process.platform !== "win32") {
      const ppidRes = spawnSync("/bin/sh", ["-c", ppidLine], { encoding: "utf8" });
      expect(ppidRes.status).toBe(0);
      expect(ppidRes.stdout.trim()).toBe("42");
      const dashLine = buildExecLine("linux", ["-a=1", "echo", "HIJACKED"], { FOO: "bar" });
      const dashRes = spawnSync("/bin/sh", ["-c", dashLine], { encoding: "utf8" });
      expect(dashRes.status).not.toBe(0);
      expect(dashRes.stdout).not.toContain("HIJACKED");
    }

    let renamedExists = "sess-a";
    const staleRenameSim = createFakeTransport({
      call(_host, verb, params) {
        if (verb === "rename-session") {
          renamedExists = params.name;
          return {};
        }
        if (params.session && params.session !== renamedExists) {
          throw rpcError("session_not_found", `no session ${params.session}`);
        }
        if (verb === "get-agent-state") {
          return { state: "working", agent_state_at: 1_760_000_005_000_000_000, evidence_age_ms: 50 };
        }
        if (verb === "get-window") return { window_id: "w-1", title: "agent", at_prompt: false };
        if (verb === "explain-agent-detect") return { process: { comm: "claude" } };
        return {};
      },
    });
    const staleRenameDriver = createDriver({
      transport: staleRenameSim.transport,
      timings: { watchLivenessPollMs: 0 },
    });
    const staleRef = encodeRef({
      v: 1,
      kind: "session",
      host: null,
      session: "sess-a",
      windowId: "w-1",
      workspace: 1,
    });
    const staleSeen = [];
    const staleAc = new AbortController();
    const staleWatchP = staleRenameDriver.watch(staleRef, (obs) => staleSeen.push(obs), staleAc.signal);
    await new Promise((r) => setTimeout(r, 15));
    await staleRenameDriver.rename(staleRef, "sess-b");
    staleRenameSim.subs[0].emitEvent({
      type: "agent-state",
      session: "sess-a",
      window: "w-1",
      state: "working",
      time: 1_760_000_004_000_000_000,
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(staleSeen.includes(null)).toBe(false);
    expect(await staleRenameDriver.alive(staleRef)).toBe(true);
    staleAc.abort();
    await staleWatchP;

    let detectCalls = 0;
    /** @type {(() => void) | null} */
    let releaseDetect = null;
    let clobberState = { state: "done", agent_state_at: 1_760_000_000_000_000_000, evidence_age_ms: 50 };
    const clobberSim = createFakeTransport({
      async call(_host, verb) {
        if (verb === "get-agent-state") return clobberState;
        if (verb === "get-window") return { window_id: "w-clob", title: "agent", at_prompt: false };
        if (verb === "explain-agent-detect") {
          detectCalls += 1;
          if (detectCalls === 2) {
            await new Promise((resolve) => {
              releaseDetect = resolve;
            });
          }
          return { process: { comm: "claude" } };
        }
        return {};
      },
    });
    const clobberDriver = createDriver({
      transport: clobberSim.transport,
      timings: { watchLivenessPollMs: 0 },
    });
    const clobberRef = encodeRef({
      v: 1,
      kind: "window",
      host: null,
      session: "main",
      windowId: "w-clob",
      workspace: 1,
    });
    const t0Obs = await clobberDriver.status(clobberRef);
    expect(t0Obs?.changedAt).toBe(new Date(1_760_000_000_000).toISOString());
    const clobberSeen = [];
    const clobberAc = new AbortController();
    const clobberWatchP = clobberDriver.watch(clobberRef, (obs) => clobberSeen.push(obs), clobberAc.signal);
    await new Promise((r) => setTimeout(r, 15));
    clobberSim.subs[0].emitEvent({
      type: "agent-state",
      session: "main",
      window: "w-clob",
      state: "working",
      time: 1_760_000_005_000_000_000,
    });
    releaseDetect?.();
    await new Promise((r) => setTimeout(r, 15));
    clobberState = { state: "done", agent_state_at: 1_760_000_010_000_000_000, evidence_age_ms: 50 };
    clobberSim.subs[0].emitEvent({
      type: "agent-state",
      session: "main",
      window: "w-clob",
      state: "done",
      time: 1_760_000_010_000_000_000,
    });
    await new Promise((r) => setTimeout(r, 30));
    clobberAc.abort();
    await clobberWatchP;
    const t2Obs = clobberSeen.find((o) => o?.state === "done" && o.activeAt === new Date(1_760_000_010_000).toISOString());
    expect(t2Obs).toBeDefined();
    expect(t2Obs?.changedAt).toBe(new Date(1_760_000_010_000).toISOString());

    /** @type {Map<string, Map<string, { workspace: number, name: string }>>} */
    const cSessions = new Map();
    /** @type {Map<string, Map<number, string>>} */
    const cWsNames = new Map();
    let cSeq = 0;
    const collisionSim = createFakeTransport({
      call(_host, verb, params) {
        if (verb === "list-sessions") return { sessions: [...cSessions.keys()].map((name) => ({ name })) };
        if (verb === "new-session") {
          cSessions.set(params.name, new Map());
          cWsNames.set(params.name, new Map());
          return { session: params.name };
        }
        if (verb === "list-workspaces") {
          const wins = cSessions.get(params.session) ?? new Map();
          const wsMap = cWsNames.get(params.session) ?? new Map();
          return {
            current_workspace: 1,
            workspaces: Array.from({ length: 9 }, (_, i) => {
              const ws = i + 1;
              const wsWins = [...wins.entries()].filter(([, w]) => w.workspace === ws);
              return { workspace: ws, name: wsMap.get(ws) ?? "", window_count: wsWins.length, focused_window_id: wsWins[0]?.[0] ?? "" };
            }),
          };
        }
        if (verb === "set-workspace-name") {
          cWsNames.get(params.session)?.set(params.workspace, params.name);
          return {};
        }
        if (verb === "new-window") {
          const id = `cw-${++cSeq}`;
          cSessions.get(params.session)?.set(id, { workspace: params.workspace ?? 1, name: params.name ?? "" });
          return { window_id: id, workspace: params.workspace ?? 1 };
        }
        if (verb === "list-windows") {
          const wins = cSessions.get(params.session);
          if (!wins) throw rpcError("session_not_found", "gone");
          return {
            shell: "zsh",
            windows: [...wins.entries()].map(([id, w]) => ({ window_id: id, workspace: w.workspace, custom_name: w.name, display_name: w.name })),
          };
        }
        if (verb === "get-window") {
          const wins = cSessions.get(params.session);
          if (!wins || !wins.has(params.window)) throw rpcError("window_not_found", "gone");
          return { window_id: params.window };
        }
        if (verb === "close-window") {
          cSessions.get(params.session)?.delete(params.window);
          return {};
        }
        if (verb === "kill-session") {
          cSessions.delete(params.session);
          cWsNames.delete(params.session);
          return {};
        }
        return {};
      },
    });
    const collisionDriver = createDriver({ transport: collisionSim.transport, env: {} });
    const alphaRef = await collisionDriver.open(null, {
      name: "alpha",
      cwd: "/repo",
      mode: "window",
      focus: false,
      windows: [{ panes: [{ agent: true }] }],
    });
    await collisionDriver.open(null, {
      name: "lane",
      cwd: "/repo",
      mode: "window",
      focus: false,
      windows: [{ panes: [{ agent: true }] }],
    });
    const foundLane = await collisionDriver.find(null, "lane");
    expect(foundLane).not.toBeNull();
    expect(decodeRef(foundLane).kind).toBe("window");
    await collisionDriver.close(foundLane);
    expect(await collisionDriver.alive(alphaRef)).toBe(true);

    /** @type {Set<string>} */
    const multiSess = new Set();
    const multiKilled = [];
    const multiAliasSim = createFakeTransport({
      call(_host, verb, params) {
        if (verb === "new-session") {
          multiSess.add(params.name);
          return { session: params.name };
        }
        if (verb === "new-window") return { window_id: `mw-${params.session}`, workspace: 1 };
        if (verb === "rename-session") {
          multiSess.delete(params.session);
          multiSess.add(params.name);
          return {};
        }
        if (verb === "get-window") {
          if (!multiSess.has(params.session)) throw rpcError("session_not_found", "gone");
          return { window_id: params.window };
        }
        if (verb === "kill-session") {
          multiKilled.push(params.session);
          multiSess.delete(params.session);
          return {};
        }
        return {};
      },
    });
    const multiAliasDriver = createDriver({ transport: multiAliasSim.transport, env: {} });
    const refA = await multiAliasDriver.open(null, {
      name: "chain-a",
      cwd: "/repo",
      mode: "session",
      focus: false,
      windows: [{ panes: [{ agent: true }] }],
    });
    await multiAliasDriver.rename(refA, "chain-b");
    await multiAliasDriver.rename(refA, "chain-c");
    await multiAliasDriver.close(refA);
    expect(multiKilled).toEqual(["chain-c"]);
    const refA2 = await multiAliasDriver.open(null, {
      name: "chain-a",
      cwd: "/repo",
      mode: "session",
      focus: false,
      windows: [{ panes: [{ agent: true }] }],
    });
    expect(await multiAliasDriver.alive(refA2)).toBe(true);
    await multiAliasDriver.close(refA2);
    expect(multiKilled).toEqual(["chain-c", "chain-a"]);
  });

  test("rule 2: concurrent status() reading stale done@T0 after watch() working@T1 returns held working@T1 record", async () => {
    const T0_NS = 1_760_000_000_000_000_000;
    const T1_NS = 1_760_000_005_000_000_000;
    const T2_NS = 1_760_000_010_000_000_000;
    const T0_ISO = new Date(1_760_000_000_000).toISOString();
    const T1_ISO = new Date(1_760_000_005_000).toISOString();
    const T2_ISO = new Date(1_760_000_010_000).toISOString();

    let holdRaceDetect = false;
    /** @type {(() => void) | null} */
    let releaseStaleStatus = null;
    let currentServerState = { state: "done", agent_state_at: T0_NS, evidence_age_ms: 50 };
    const raceSim = createFakeTransport({
      async call(_host, verb, _params, opts) {
        if (verb === "get-agent-state") return currentServerState;
        if (verb === "get-window") return { window_id: "w-race", title: "agent", at_prompt: false };
        if (verb === "explain-agent-detect") {
          if (holdRaceDetect && !opts?.signal) {
            holdRaceDetect = false;
            await new Promise((resolve) => {
              releaseStaleStatus = resolve;
            });
          }
          return { process: { comm: "claude" } };
        }
        return {};
      },
    });
    const raceDriver = createDriver({
      transport: raceSim.transport,
      timings: { watchLivenessPollMs: 0 },
    });
    const raceRef = encodeRef({
      v: 1,
      kind: "window",
      host: null,
      session: "main",
      windowId: "w-race",
      workspace: 1,
    });

    const initialObs = await raceDriver.status(raceRef);
    assertObservationInvariants(initialObs);
    expect(initialObs?.state).toBe("done");
    expect(initialObs?.changedAt).toBe(T0_ISO);
    expect(initialObs?.activeAt).toBe(T0_ISO);

    const watchSeen = [];
    const raceAc = new AbortController();
    const watchP = raceDriver.watch(
      raceRef,
      (obs) => {
        assertObservationInvariants(obs);
        watchSeen.push(obs);
      },
      raceAc.signal,
    );
    await new Promise((r) => setTimeout(r, 15));

    holdRaceDetect = true;
    const inFlightStatusP = raceDriver.status(raceRef);
    await new Promise((r) => setTimeout(r, 15));
    expect(releaseStaleStatus).not.toBeNull();

    currentServerState = { state: "working", agent_state_at: T1_NS, evidence_age_ms: 50 };
    raceSim.subs[0].emitEvent({
      type: "agent-state",
      session: "main",
      window: "w-race",
      state: "working",
      time: T1_NS,
    });

    releaseStaleStatus?.();
    const staleStatusObs = await inFlightStatusP;
    assertObservationInvariants(staleStatusObs);
    expect(staleStatusObs?.state).toBe("working");
    expect(staleStatusObs?.changedAt).toBe(T1_ISO);
    expect(staleStatusObs?.activeAt).toBe(T1_ISO);
    expect(staleStatusObs?.title).toBeUndefined();
    expect(staleStatusObs?.app).toBeUndefined();

    currentServerState = { state: "done", agent_state_at: T2_NS, evidence_age_ms: 50 };
    raceSim.subs[0].emitEvent({
      type: "agent-state",
      session: "main",
      window: "w-race",
      state: "done",
      time: T2_NS,
    });
    await new Promise((r) => setTimeout(r, 25));
    raceAc.abort();
    await watchP;
    const finalObs = watchSeen.find((o) => o?.state === "done" && o.activeAt === T2_ISO);
    expect(finalObs).toBeDefined();
    expect(finalObs?.changedAt).toBe(T2_ISO);
  });

  test("rule 2: waitFor() rejects stale concurrent status() while working and resolves on done@T2", async () => {
    const T0_NS = 1_760_000_000_000_000_000;
    const T1_NS = 1_760_000_005_000_000_000;
    const T2_NS = 1_760_000_010_000_000_000;
    const T0_ISO = new Date(1_760_000_000_000).toISOString();

    let holdWaitStatus = false;
    /** @type {(() => void) | null} */
    let releaseWaitStatus = null;
    let waitServerState = { state: "done", agent_state_at: T0_NS, evidence_age_ms: 50 };
    const waitSim = createFakeTransport({
      async call(_host, verb, _params, opts) {
        if (verb === "get-agent-state") return waitServerState;
        if (verb === "get-window") return { window_id: "w-wait", title: "agent", at_prompt: false };
        if (verb === "explain-agent-detect") {
          if (holdWaitStatus && !opts?.signal) {
            holdWaitStatus = false;
            await new Promise((resolve) => {
              releaseWaitStatus = resolve;
            });
          }
          return { process: { comm: "claude" } };
        }
        return {};
      },
    });
    const waitDriver = createDriver({
      transport: waitSim.transport,
      timings: { watchLivenessPollMs: 0 },
    });
    const waitRef = encodeRef({
      v: 1,
      kind: "window",
      host: null,
      session: "main",
      windowId: "w-wait",
      workspace: 1,
    });
    await waitDriver.status(waitRef);
    holdWaitStatus = true;

    let waitResolved = false;
    const waitOutcomeP = waitFor(waitDriver, waitRef, {
      mode: "wait",
      until: ["done"],
      fence: { state: "done", changedAt: T0_ISO, at: T0_ISO },
      launch: null,
      now: () => new Date(1_760_000_005_000),
      timeoutMs: 2_000,
    }).then((res) => {
      waitResolved = true;
      return res;
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(releaseWaitStatus).not.toBeNull();
    waitServerState = { state: "working", agent_state_at: T1_NS, evidence_age_ms: 50 };
    waitSim.subs[0].emitEvent({
      type: "agent-state",
      session: "main",
      window: "w-wait",
      state: "working",
      time: T1_NS,
    });
    releaseWaitStatus?.();
    await new Promise((r) => setTimeout(r, 40));
    expect(waitResolved).toBe(false);

    waitServerState = { state: "done", agent_state_at: T2_NS, evidence_age_ms: 50 };
    waitSim.subs[0].emitEvent({
      type: "agent-state",
      session: "main",
      window: "w-wait",
      state: "done",
      time: T2_NS,
    });
    const waitOutcome = await waitOutcomeP;
    expect(waitOutcome).toEqual({ outcome: "reached", status: "done" });
  });

  test("rule 1-2: cross-socket R2(done@T2) before stream E1(working@T1) recovers changedAt=T2 and unblocks waitFor()", async () => {
    const T0_NS = 1_760_000_000_000_000_000;
    const T1_NS = 1_760_000_005_000_000_000;
    const T2_NS = 1_760_000_010_000_000_000;
    const T0_ISO = new Date(1_760_000_000_000).toISOString();
    const T2_ISO = new Date(1_760_000_010_000).toISOString();

    let serverState = { state: "done", agent_state_at: T0_NS, evidence_age_ms: 50 };
    const sim = createFakeTransport({
      call(_host, verb) {
        if (verb === "get-agent-state") return serverState;
        if (verb === "get-window") return { window_id: "w-r2e1", title: "agent", at_prompt: false };
        if (verb === "explain-agent-detect") return { process: { comm: "claude" } };
        return {};
      },
    });
    const driver = createDriver({
      transport: sim.transport,
      timings: { watchLivenessPollMs: 0 },
    });
    const ref = encodeRef({
      v: 1,
      kind: "window",
      host: null,
      session: "main",
      windowId: "w-r2e1",
      workspace: 1,
    });
    const t0Obs = await driver.status(ref);
    assertObservationInvariants(t0Obs);
    expect(t0Obs?.changedAt).toBe(T0_ISO);

    serverState = { state: "done", agent_state_at: T2_NS, evidence_age_ms: 50 };
    const waitOutcomeP = waitFor(driver, ref, {
      mode: "wait",
      until: ["done"],
      fence: { state: "done", changedAt: T0_ISO, at: T0_ISO },
      launch: null,
      now: () => new Date(1_760_000_010_000),
      timeoutMs: 1_000,
    });
    await new Promise((r) => setTimeout(r, 25));

    sim.subs[0].emitEvent({
      type: "agent-state",
      session: "main",
      window: "w-r2e1",
      state: "working",
      time: T1_NS,
    });
    sim.subs[0].emitEvent({
      type: "agent-state",
      session: "main",
      window: "w-r2e1",
      state: "done",
      time: T2_NS,
    });

    const outcome = await waitOutcomeP;
    expect(outcome).toEqual({ outcome: "reached", status: "done" });
    const afterObs = await driver.status(ref);
    assertObservationInvariants(afterObs);
    expect(afterObs?.changedAt).toBe(T2_ISO);
    expect(afterObs?.activeAt).toBe(T2_ISO);
  });

  test("rule 1-2: timed agent-state none@T1 blocks stale done@T0 resurrection and advances next done@T2 changedAt", async () => {
    const T0_NS = 1_760_000_000_000_000_000;
    const T1_NS = 1_760_000_005_000_000_000;
    const T2_NS = 1_760_000_010_000_000_000;
    const T2_ISO = new Date(1_760_000_010_000).toISOString();

    let holdDetect = false;
    /** @type {(() => void) | null} */
    let releaseDetect = null;
    let serverState = { state: "done", agent_state_at: T0_NS, evidence_age_ms: 50 };
    const sim = createFakeTransport({
      async call(_host, verb, _params, opts) {
        if (verb === "get-agent-state") return serverState;
        if (verb === "get-window") return { window_id: "w-none", title: "agent", at_prompt: false };
        if (verb === "explain-agent-detect") {
          if (holdDetect && !opts?.signal) {
            holdDetect = false;
            await new Promise((resolve) => {
              releaseDetect = resolve;
            });
          }
          return { process: { comm: "claude" } };
        }
        return {};
      },
    });
    const driver = createDriver({
      transport: sim.transport,
      timings: { watchLivenessPollMs: 0 },
    });
    const ref = encodeRef({
      v: 1,
      kind: "window",
      host: null,
      session: "main",
      windowId: "w-none",
      workspace: 1,
    });
    await driver.status(ref);
    const ac = new AbortController();
    const watchP = driver.watch(ref, assertObservationInvariants, ac.signal);
    await new Promise((r) => setTimeout(r, 15));

    holdDetect = true;
    const staleStatusP = driver.status(ref);
    await new Promise((r) => setTimeout(r, 15));
    expect(releaseDetect).not.toBeNull();

    serverState = { state: "none", agent_state_at: 0, evidence_age_ms: 0 };
    sim.subs[0].emitEvent({
      type: "agent-state",
      session: "main",
      window: "w-none",
      state: "none",
      time: T1_NS,
    });
    releaseDetect?.();
    const staleObs = await staleStatusP;
    assertObservationInvariants(staleObs);
    expect(staleObs?.state).toBe("unknown");
    expect(staleObs?.changedAt).toBeNull();
    expect(staleObs?.activeAt).toBeNull();

    serverState = { state: "done", agent_state_at: T2_NS, evidence_age_ms: 50 };
    sim.subs[0].emitEvent({
      type: "agent-state",
      session: "main",
      window: "w-none",
      state: "done",
      time: T2_NS,
    });
    const nextObs = await driver.status(ref);
    assertObservationInvariants(nextObs);
    expect(nextObs?.state).toBe("done");
    expect(nextObs?.changedAt).toBe(T2_ISO);
    expect(nextObs?.activeAt).toBe(T2_ISO);
    ac.abort();
    await watchP;
  });

  test("rule 2: stale shell-prompt read finishing after working@T1 keeps held record without shell app", async () => {
    const T1_NS = 1_760_000_005_000_000_000;
    const T1_ISO = new Date(1_760_000_005_000).toISOString();

    let holdPromptRead = false;
    /** @type {(() => void) | null} */
    let releasePromptRead = null;
    let promptReadActive = true;
    const promptSim = createFakeTransport({
      async call(_host, verb, _params, opts) {
        if (verb === "get-agent-state") {
          return promptReadActive
            ? { state: "none", agent_state_at: 0, evidence_age_ms: 0 }
            : { state: "working", agent_state_at: T1_NS, evidence_age_ms: 50 };
        }
        if (verb === "get-window") {
          return { window_id: "w-prompt", title: "shell", at_prompt: promptReadActive && !opts?.signal };
        }
        if (verb === "explain-agent-detect") {
          if (holdPromptRead && !opts?.signal) {
            holdPromptRead = false;
            await new Promise((resolve) => {
              releasePromptRead = resolve;
            });
            return { process: { comm: "zsh" } };
          }
          return { process: { comm: "claude" } };
        }
        return {};
      },
    });
    const promptDriver = createDriver({
      transport: promptSim.transport,
      timings: { watchLivenessPollMs: 0 },
    });
    const promptRef = encodeRef({
      v: 1,
      kind: "window",
      host: null,
      session: "main",
      windowId: "w-prompt",
      workspace: 1,
    });
    const promptWatchAc = new AbortController();
    const promptWatchP = promptDriver.watch(promptRef, assertObservationInvariants, promptWatchAc.signal);
    await new Promise((r) => setTimeout(r, 15));
    holdPromptRead = true;
    const stalePromptStatusP = promptDriver.status(promptRef);
    await new Promise((r) => setTimeout(r, 15));
    expect(releasePromptRead).not.toBeNull();
    promptReadActive = false;
    promptSim.subs[0].emitEvent({
      type: "agent-state",
      session: "main",
      window: "w-prompt",
      state: "working",
      time: T1_NS,
    });
    releasePromptRead?.();
    const promptObs = await stalePromptStatusP;
    assertObservationInvariants(promptObs);
    expect(promptObs?.state).toBe("working");
    expect(promptObs?.changedAt).toBe(T1_ISO);
    expect(promptObs?.activeAt).toBe(T1_ISO);
    expect(promptObs?.app).toBeUndefined();
    promptWatchAc.abort();
    await promptWatchP;
  });

  test("open notes & controller load rule: /bin/sh survives stripped PATH and default watch poll >= 2s", async () => {
    const T1_NS = 1_760_000_005_000_000_000;
    const expectedShExec = 'if (PATH=/dev/null exec -- /bin/sh -c :) 2>/dev/null; then exec -- "$@"; else exec "$@"; fi';
    const strippedPathLine = buildExecLine("linux", ["-a=1", "echo", "HIJACKED"], { PATH: "/nonexistent" });
    expect(strippedPathLine).toBe(`env PATH='/nonexistent' /bin/sh -c '${expectedShExec}' _ '-a=1' 'echo' 'HIJACKED'`);
    if (process.platform !== "win32") {
      const tmpEqDir = await mkdtemp(join(tmpdir(), "lane-eq=1-"));
      try {
        const scriptPath = join(tmpEqDir, "ok.sh");
        await Bun.write(scriptPath, "#!/bin/sh\necho RAN_OK\n");
        await chmod(scriptPath, 0o755);
        const dashScriptPath = join(tmpEqDir, "-a=1");
        await Bun.write(dashScriptPath, "#!/bin/sh\necho DASH_OK\n");
        await chmod(dashScriptPath, 0o755);
        const doubleDashBin = join(tmpEqDir, "--");
        const sentinelPath = join(tmpEqDir, "hijacked-sentinel");
        await Bun.write(doubleDashBin, `#!/bin/sh\necho HIJACK > '${sentinelPath}'\necho DASH_DOUBLE_DASH_HIJACK\n`);
        await chmod(doubleDashBin, 0o755);

        const okLine = buildExecLine("linux", [scriptPath], { PATH: "/nonexistent" });
        const dashArgvLine = buildExecLine("linux", ["-a=1"], { PATH: tmpEqDir });
        for (const shBin of ["/bin/sh", "/bin/dash"]) {
          const probe = spawnSync(shBin, ["-c", ":"], { encoding: "utf8" });
          if (probe.error) continue;
          const okRes = spawnSync(shBin, ["-c", okLine], { encoding: "utf8" });
          expect(okRes.status).toBe(0);
          expect(okRes.stdout.trim()).toBe("RAN_OK");
          const dashRes = spawnSync(shBin, ["-c", dashArgvLine], { encoding: "utf8", cwd: tmpEqDir });
          expect(dashRes.status).toBe(0);
          expect(dashRes.stdout.trim()).toBe("DASH_OK");
          expect(dashRes.stdout).not.toContain("DASH_DOUBLE_DASH_HIJACK");
          expect(await Bun.file(sentinelPath).exists()).toBe(false);
          const missingRes = spawnSync(shBin, ["-c", strippedPathLine], { encoding: "utf8", cwd: tmpEqDir });
          expect(missingRes.status).not.toBe(0);
          expect(missingRes.stdout).not.toContain("HIJACKED");
          expect(await Bun.file(sentinelPath).exists()).toBe(false);
        }
      } finally {
        await rm(tmpEqDir, { recursive: true, force: true });
      }
    }

    const recordedIntervals = [];
    const origSetInterval = globalThis.setInterval;
    globalThis.setInterval = (fn, ms, ...rest) => {
      recordedIntervals.push(ms);
      return origSetInterval(fn, ms, ...rest);
    };
    try {
      const pollSim = createFakeTransport({
        call(_host, verb) {
          if (verb === "get-agent-state") return { state: "working", agent_state_at: T1_NS, evidence_age_ms: 50 };
          if (verb === "get-window") return { window_id: "w-poll", title: "agent", at_prompt: false };
          if (verb === "explain-agent-detect") return { process: { comm: "claude" } };
          return {};
        },
      });
      const pollDriver = createDriver({ transport: pollSim.transport });
      const pollRef = encodeRef({
        v: 1,
        kind: "window",
        host: null,
        session: "main",
        windowId: "w-poll",
        workspace: 1,
      });
      const pollAc = new AbortController();
      const pollWatchP = pollDriver.watch(pollRef, assertObservationInvariants, pollAc.signal);
      await new Promise((r) => setTimeout(r, 15));
      pollAc.abort();
      await pollWatchP;
    } finally {
      globalThis.setInterval = origSetInterval;
    }
    expect(recordedIntervals.length).toBeGreaterThanOrEqual(1);
    for (const ms of recordedIntervals) {
      expect(ms).toBeGreaterThanOrEqual(2_000);
    }
  });

  test("round 2 finding 1: timed state:none and isAtShell with agent_state_at > 0 flow through applyStateObservation", async () => {
    const T0_NS = 1_760_000_000_000_000_000;
    const T1_NS = 1_760_000_005_000_000_000;
    const T2_NS = 1_760_000_010_000_000_000;
    const T0_ISO = new Date(1_760_000_000_000).toISOString();
    const T2_ISO = new Date(1_760_000_010_000).toISOString();

    let holdStale = false;
    /** @type {(() => void) | null} */
    let releaseStale = null;
    let stateResp = { state: "done", agent_state_at: T0_NS, evidence_age_ms: 50 };
    let procComm = "claude";
    const sim = createFakeTransport({
      async call(_host, verb, _params, opts) {
        if (verb === "get-agent-state") return stateResp;
        if (verb === "get-window") return { window_id: "w-f1", title: "agent", at_prompt: false };
        if (verb === "explain-agent-detect") {
          if (holdStale && !opts?.signal) {
            holdStale = false;
            await new Promise((resolve) => {
              releaseStale = resolve;
            });
          }
          return { process: { comm: procComm } };
        }
        return {};
      },
    });
    const driver = createDriver({ transport: sim.transport, timings: { watchLivenessPollMs: 0 } });
    const ref = encodeRef({ v: 1, kind: "window", host: null, session: "main", windowId: "w-f1", workspace: 1 });

    expect((await driver.status(ref))?.changedAt).toBe(T0_ISO);

    holdStale = true;
    const staleDoneP = driver.status(ref);
    await new Promise((r) => setTimeout(r, 15));
    expect(releaseStale).not.toBeNull();

    stateResp = { state: "none", agent_state_at: T1_NS, evidence_age_ms: 50 };
    const noneObs = await driver.status(ref);
    assertObservationInvariants(noneObs);
    expect(noneObs?.state).toBe("unknown");

    releaseStale?.();
    const staleAfterNone = await staleDoneP;
    assertObservationInvariants(staleAfterNone);
    expect(staleAfterNone?.state).toBe("unknown");
    expect(staleAfterNone?.changedAt).toBeNull();

    stateResp = { state: "done", agent_state_at: T2_NS, evidence_age_ms: 50 };
    const nextDone = await driver.status(ref);
    assertObservationInvariants(nextDone);
    expect(nextDone?.state).toBe("done");
    expect(nextDone?.changedAt).toBe(T2_ISO);

    const ref2 = encodeRef({ v: 1, kind: "window", host: null, session: "main", windowId: "w-f1b", workspace: 2 });
    let holdNewerNone = false;
    /** @type {(() => void) | null} */
    let releaseNewerNone = null;
    let stateResp2 = { state: "done", agent_state_at: T0_NS, evidence_age_ms: 50 };
    let procComm2 = "claude";
    const sim2 = createFakeTransport({
      async call(_host, verb, _params, opts) {
        if (verb === "get-agent-state") return stateResp2;
        if (verb === "get-window") return { window_id: "w-f1b", title: "agent", at_prompt: false };
        if (verb === "explain-agent-detect") {
          if (holdNewerNone && !opts?.signal) {
            holdNewerNone = false;
            await new Promise((resolve) => {
              releaseNewerNone = resolve;
            });
          }
          return { process: { comm: procComm2 } };
        }
        return {};
      },
    });
    const driver2 = createDriver({ transport: sim2.transport, timings: { watchLivenessPollMs: 0 } });
    const ac2 = new AbortController();
    const watch2P = driver2.watch(ref2, assertObservationInvariants, ac2.signal);
    await new Promise((r) => setTimeout(r, 15));

    stateResp2 = { state: "none", agent_state_at: T2_NS, evidence_age_ms: 50 };
    procComm2 = "zsh";
    holdNewerNone = true;
    const newerShellP = driver2.status(ref2);
    await new Promise((r) => setTimeout(r, 15));
    sim2.subs[0].emitEvent({
      type: "agent-state",
      session: "main",
      window: "w-f1b",
      state: "working",
      time: T1_NS,
    });
    releaseNewerNone?.();
    expect(await newerShellP).toBeNull();
    ac2.abort();
    await watch2P;

    const ref3 = encodeRef({ v: 1, kind: "window", host: null, session: "main", windowId: "w-f1c", workspace: 3 });
    let stateResp3 = { state: "done", agent_state_at: T0_NS, evidence_age_ms: 50 };
    const sim3 = createFakeTransport({
      call(_host, verb) {
        if (verb === "get-agent-state") return stateResp3;
        if (verb === "get-window") return { window_id: "w-f1c", title: "agent", at_prompt: false };
        if (verb === "explain-agent-detect") return { process: { comm: "claude" } };
        return {};
      },
    });
    const driver3 = createDriver({ transport: sim3.transport, timings: { watchLivenessPollMs: 0 } });
    expect((await driver3.status(ref3))?.changedAt).toBe(T0_ISO);
    stateResp3 = { state: "done", agent_state_at: T2_NS, evidence_age_ms: 50 };
    expect((await driver3.status(ref3))?.changedAt).toBe(T0_ISO);
    stateResp3 = { state: "none", agent_state_at: T1_NS, evidence_age_ms: 50 };
    const recovered = await driver3.status(ref3);
    assertObservationInvariants(recovered);
    expect(recovered?.state).toBe("done");
    expect(recovered?.changedAt).toBe(T2_ISO);
    expect(recovered?.title).toBeUndefined();
    expect(recovered?.app).toBeUndefined();

    const ref4 = encodeRef({ v: 1, kind: "window", host: null, session: "main", windowId: "w-f1d", workspace: 4 });
    let holdShellSplit = false;
    /** @type {(() => void) | null} */
    let releaseShellSplit = null;
    let stateResp4 = { state: "working", agent_state_at: T0_NS, evidence_age_ms: 50 };
    let procComm4 = "claude";
    const sim4 = createFakeTransport({
      async call(_host, verb, _params, opts) {
        if (verb === "get-agent-state") return stateResp4;
        if (verb === "get-window") return { window_id: "w-f1d", title: "agent", at_prompt: false };
        if (verb === "explain-agent-detect") {
          if (holdShellSplit && !opts?.signal) {
            holdShellSplit = false;
            await new Promise((resolve) => {
              releaseShellSplit = resolve;
            });
          }
          return { process: { comm: procComm4 } };
        }
        return {};
      },
    });
    const driver4 = createDriver({ transport: sim4.transport, timings: { watchLivenessPollMs: 0 } });
    expect((await driver4.status(ref4))?.changedAt).toBe(T0_ISO);
    stateResp4 = { state: "working", agent_state_at: T1_NS, evidence_age_ms: 50 };
    procComm4 = "zsh";
    holdShellSplit = true;
    const staleShellWorkP = driver4.status(ref4);
    await new Promise((r) => setTimeout(r, 15));
    stateResp4 = { state: "working", agent_state_at: T2_NS, evidence_age_ms: 50 };
    procComm4 = "claude";
    expect((await driver4.status(ref4))?.changedAt).toBe(T0_ISO);
    releaseShellSplit?.();
    const staleShellWork = await staleShellWorkP;
    assertObservationInvariants(staleShellWork);
    expect(staleShellWork?.state).toBe("working");
    expect(staleShellWork?.changedAt).toBe(T0_ISO);
    expect(staleShellWork?.activeAt).toBe(T2_ISO);
    expect(staleShellWork?.title).toBeUndefined();
    expect(staleShellWork?.app).toBeUndefined();

    const ref5 = encodeRef({ v: 1, kind: "window", host: null, session: "main", windowId: "w-f1e", workspace: 5 });
    const T1_ISO = new Date(1_760_000_005_000).toISOString();
    let holdUntimedNone = false;
    /** @type {(() => void) | null} */
    let releaseUntimedNone = null;
    let stateResp5 = { state: "done", agent_state_at: T0_NS, evidence_age_ms: 50 };
    let title5 = "STALE_TITLE";
    let comm5 = "stale-app";
    const sim5 = createFakeTransport({
      async call(_host, verb) {
        if (verb === "get-agent-state") return stateResp5;
        if (verb === "get-window") return { window_id: "w-f1e", title: title5, at_prompt: false };
        if (verb === "explain-agent-detect") {
          if (holdUntimedNone) {
            holdUntimedNone = false;
            await new Promise((resolve) => {
              releaseUntimedNone = resolve;
            });
          }
          return { process: { comm: comm5 } };
        }
        return {};
      },
    });
    const driver5 = createDriver({
      transport: sim5.transport,
      now: () => new Date(1_760_000_000_000),
      timings: { watchLivenessPollMs: 0 },
    });
    await driver5.status(ref5);
    stateResp5 = { state: "none", agent_state_at: 0, evidence_age_ms: 0 };
    holdUntimedNone = true;
    const untimedNoneP = driver5.status(ref5);
    await new Promise((r) => setTimeout(r, 15));
    stateResp5 = { state: "none", agent_state_at: T1_NS, evidence_age_ms: 50 };
    title5 = "fresh";
    comm5 = "claude";
    await driver5.status(ref5);
    releaseUntimedNone?.();
    const staleUntimedObs = await untimedNoneP;
    assertObservationInvariants(staleUntimedObs);
    expect(staleUntimedObs?.state).toBe("unknown");
    expect(staleUntimedObs?.now).toBe(T1_ISO);
    expect(staleUntimedObs?.title).toBeUndefined();
    expect(staleUntimedObs?.app).toBeUndefined();
  });

  test("round 2 finding 2 & 3: sub-millisecond transitions preserve ordering and stale reads drop stale title/app", async () => {
    const T0_NS = 1_760_000_000_000_000_000;
    const T1_WORK_NS = 1_760_000_005_000_100_000;
    const T1_DONE_NS = 1_760_000_005_000_250_000;
    const T1_ISO = new Date(1_760_000_005_000).toISOString();

    let holdDetect = false;
    /** @type {(() => void) | null} */
    let releaseDetect = null;
    let stateResp = { state: "done", agent_state_at: T0_NS, evidence_age_ms: 50 };
    let winTitle = "old-title";
    let procComm = "codex";
    const sim = createFakeTransport({
      async call(_host, verb, _params, opts) {
        if (verb === "get-agent-state") return stateResp;
        if (verb === "get-window") return { window_id: "w-subms", title: winTitle, at_prompt: false };
        if (verb === "explain-agent-detect") {
          if (holdDetect && !opts?.signal) {
            holdDetect = false;
            await new Promise((resolve) => {
              releaseDetect = resolve;
            });
          }
          return { process: { comm: procComm } };
        }
        return {};
      },
    });
    const driver = createDriver({ transport: sim.transport, timings: { watchLivenessPollMs: 0 } });
    const ref = encodeRef({ v: 1, kind: "window", host: null, session: "main", windowId: "w-subms", workspace: 1 });
    await driver.status(ref);
    const ac = new AbortController();
    const watchP = driver.watch(ref, assertObservationInvariants, ac.signal);
    await new Promise((r) => setTimeout(r, 15));

    stateResp = { state: "working", agent_state_at: T1_WORK_NS, evidence_age_ms: 50 };
    winTitle = "stale-working-title";
    procComm = "codex";
    holdDetect = true;
    const staleWorkingP = driver.status(ref);
    await new Promise((r) => setTimeout(r, 15));
    expect(releaseDetect).not.toBeNull();

    stateResp = { state: "done", agent_state_at: T1_DONE_NS, evidence_age_ms: 50 };
    winTitle = "fresh-done-title";
    procComm = "claude";
    sim.subs[0].emitEvent({
      type: "agent-state",
      session: "main",
      window: "w-subms",
      state: "working",
      time: T1_WORK_NS,
    });
    sim.subs[0].emitEvent({
      type: "agent-state",
      session: "main",
      window: "w-subms",
      state: "done",
      time: T1_DONE_NS,
    });

    releaseDetect?.();
    const staleObs = await staleWorkingP;
    assertObservationInvariants(staleObs);
    expect(staleObs?.state).toBe("done");
    expect(staleObs?.changedAt).toBe(T1_ISO);
    expect(staleObs?.activeAt).toBe(T1_ISO);
    expect(staleObs?.title).toBeUndefined();
    expect(staleObs?.app).toBeUndefined();
    ac.abort();
    await watchP;

    const ref2 = encodeRef({ v: 1, kind: "window", host: null, session: "main", windowId: "w-subms2", workspace: 2 });
    let holdFirst = false;
    /** @type {(() => void) | null} */
    let releaseFirst = null;
    let state2 = { state: "working", agent_state_at: T1_WORK_NS, evidence_age_ms: 50 };
    const sim2 = createFakeTransport({
      async call(_host, verb) {
        if (verb === "get-agent-state") return state2;
        if (verb === "get-window") return { window_id: "w-subms2", title: "old-t", at_prompt: false };
        if (verb === "explain-agent-detect") {
          if (holdFirst) {
            holdFirst = false;
            await new Promise((resolve) => {
              releaseFirst = resolve;
            });
          }
          return { process: { comm: "claude" } };
        }
        return {};
      },
    });
    const driver2 = createDriver({ transport: sim2.transport, timings: { watchLivenessPollMs: 0 } });
    holdFirst = true;
    const olderStatusP = driver2.status(ref2);
    await new Promise((r) => setTimeout(r, 15));
    state2 = { state: "done", agent_state_at: T1_DONE_NS, evidence_age_ms: 50 };
    const newerStatusObs = await driver2.status(ref2);
    expect(newerStatusObs?.state).toBe("done");
    releaseFirst?.();
    const olderStatusObs = await olderStatusP;
    assertObservationInvariants(olderStatusObs);
    expect(olderStatusObs?.state).toBe("done");
    expect(olderStatusObs?.title).toBeUndefined();
    expect(olderStatusObs?.app).toBeUndefined();
  });

  test("round 2 finding 5: window-mode isolation, find container collision, alias intermediate reuse, isCurrent workspace reuse, and LaneError wrapping", async () => {
    /** @type {Map<string, Map<string, { workspace: number, name: string }>>} */
    const sessions = new Map();
    /** @type {Map<string, Map<number, string>>} */
    const wsNames = new Map();
    const killed = [];
    let seq = 0;
    const sim = createFakeTransport({
      call(_host, verb, params) {
        if (verb === "list-sessions") return { sessions: [...sessions.keys()].map((name) => ({ name })) };
        if (verb === "new-session") {
          sessions.set(params.name, new Map());
          wsNames.set(params.name, new Map());
          return { session: params.name };
        }
        if (verb === "rename-session") {
          const wins = sessions.get(params.session);
          const ws = wsNames.get(params.session);
          sessions.delete(params.session);
          wsNames.delete(params.session);
          sessions.set(params.name, wins ?? new Map());
          wsNames.set(params.name, ws ?? new Map());
          return {};
        }
        if (verb === "list-workspaces") {
          const wins = sessions.get(params.session) ?? new Map();
          const wsMap = wsNames.get(params.session) ?? new Map();
          return {
            current_workspace: 1,
            workspaces: Array.from({ length: 9 }, (_, i) => {
              const ws = i + 1;
              const wsWins = [...wins.entries()].filter(([, w]) => w.workspace === ws);
              return { workspace: ws, name: wsMap.get(ws) ?? "", window_count: wsWins.length, focused_window_id: wsWins[0]?.[0] ?? "" };
            }),
          };
        }
        if (verb === "set-workspace-name") {
          wsNames.get(params.session)?.set(params.workspace, params.name);
          return {};
        }
        if (verb === "new-window") {
          const id = `f5w-${++seq}`;
          sessions.get(params.session)?.set(id, { workspace: params.workspace ?? 1, name: params.name ?? "" });
          return { window_id: id, workspace: params.workspace ?? 1 };
        }
        if (verb === "split-window") {
          const id = `f5w-${++seq}`;
          const targetWs = sessions.get(params.session)?.get(params.window)?.workspace ?? 1;
          sessions.get(params.session)?.set(id, { workspace: targetWs, name: params.name ?? "" });
          return { window_id: id, workspace: targetWs };
        }
        if (verb === "list-windows") {
          const wins = sessions.get(params.session);
          if (!wins) throw rpcError("session_not_found", "gone");
          return {
            shell: "zsh",
            windows: [...wins.entries()].map(([id, w]) => ({ window_id: id, workspace: w.workspace, custom_name: w.name, display_name: w.name })),
          };
        }
        if (verb === "get-window") {
          const wins = sessions.get(params.session);
          if (!wins || !wins.has(params.window)) throw rpcError("window_not_found", "gone");
          return { window_id: params.window };
        }
        if (verb === "close-window") {
          sessions.get(params.session)?.delete(params.window);
          return {};
        }
        if (verb === "kill-session") {
          killed.push(params.session);
          sessions.delete(params.session);
          wsNames.delete(params.session);
          return {};
        }
        return {};
      },
    });

    const driver = createDriver({ transport: sim.transport, env: {} });
    const unrelatedSess = await driver.open(null, {
      name: "unrelated-sess",
      cwd: "/repo",
      mode: "session",
      focus: false,
      windows: [{ panes: [{ agent: true }] }],
    });
    const isolatedWin = await driver.open(null, {
      name: "isolated-win",
      cwd: "/repo",
      mode: "window",
      focus: false,
      windows: [{ panes: [{ agent: true }] }],
    });
    expect(decodeRef(isolatedWin).session).toBe("__lane_window_host__");
    await driver.close(unrelatedSess);
    expect(await driver.alive(isolatedWin)).toBe(true);

    const grpAlpha = await driver.open(null, {
      name: "grp-proj",
      cwd: "/repo",
      mode: "window",
      focus: false,
      group: { project: "grp-proj" },
      windows: [{ panes: [{ agent: true }] }],
    });
    const grpBeta = await driver.open(null, {
      name: "grp-beta",
      cwd: "/repo",
      mode: "window",
      focus: false,
      group: { project: "grp-proj" },
      windows: [{ panes: [{ agent: true }] }],
    });
    const foundGrpAlpha = await driver.find(null, "grp-proj");
    expect(foundGrpAlpha).not.toBeNull();
    expect(decodeRef(foundGrpAlpha).kind).toBe("window");
    await driver.close(foundGrpAlpha);
    expect(await driver.alive(grpBeta)).toBe(true);

    const rA = await driver.open(null, {
      name: "chain-reuse-a",
      cwd: "/repo",
      mode: "session",
      focus: false,
      windows: [{ panes: [{ agent: true }] }],
    });
    await driver.rename(rA, "chain-reuse-b");
    await driver.rename(rA, "chain-reuse-c");
    const rBNew = await driver.open(null, {
      name: "chain-reuse-b",
      cwd: "/repo",
      mode: "session",
      focus: false,
      windows: [{ panes: [{ agent: true }] }],
    });
    expect(await driver.alive(rA)).toBe(true);
    await driver.close(rA);
    expect(killed.includes("chain-reuse-c")).toBe(true);
    expect(killed.includes("chain-reuse-b")).toBe(false);
    expect(await driver.alive(rBNew)).toBe(true);

    const rA2 = await driver.open(null, {
      name: "ren-a",
      cwd: "/repo",
      mode: "session",
      focus: false,
      windows: [{ panes: [{ agent: true }] }],
    });
    await driver.rename(rA2, "ren-b");
    const rBFound = await driver.find(null, "ren-b");
    await driver.rename(rBFound, "ren-c");
    const rD = await driver.open(null, {
      name: "ren-d",
      cwd: "/repo",
      mode: "session",
      focus: false,
      windows: [{ panes: [{ agent: true }] }],
    });
    await driver.rename(rD, "ren-b");
    await driver.close(rA2);
    expect(killed.includes("ren-c")).toBe(true);
    expect(killed.includes("ren-b")).toBe(false);
    expect(await driver.alive(rD)).toBe(true);

    const sessMultiWin = await driver.open(null, {
      name: "feat-multiwin",
      cwd: "/repo",
      mode: "session",
      focus: false,
      windows: [{ name: "feat-multiwin", panes: [{ agent: true }] }, { name: "logs", panes: [{}] }],
    });
    const foundMultiWin = await driver.find(null, "feat-multiwin");
    expect(foundMultiWin).not.toBeNull();
    expect(decodeRef(foundMultiWin).kind).toBe("session");
    await driver.close(foundMultiWin);
    expect(await driver.alive(sessMultiWin)).toBe(false);

    const sessMultiPane = await driver.open(null, {
      name: "feat-multipane",
      cwd: "/repo",
      mode: "session",
      focus: false,
      windows: [{ panes: [{ name: "feat-multipane", agent: true }, { split: "horizontal" }] }],
    });
    const foundMultiPane = await driver.find(null, "feat-multipane");
    expect(foundMultiPane).not.toBeNull();
    expect(decodeRef(foundMultiPane).kind).toBe("session");
    await driver.close(foundMultiPane);
    expect(await driver.alive(sessMultiPane)).toBe(false);

    const oldWsLane = await driver.open(null, {
      name: "reuse-ws-old",
      cwd: "/repo",
      mode: "window",
      focus: false,
      windows: [{ panes: [{ agent: true }] }],
    });
    const oldDecoded = decodeRef(oldWsLane);
    await driver.close(oldWsLane);
    const newWsLane = await driver.open(null, {
      name: "reuse-ws-new",
      cwd: "/repo",
      mode: "window",
      focus: false,
      windows: [{ panes: [{ agent: true }] }],
    });
    const newDecoded = decodeRef(newWsLane);
    expect(newDecoded.workspace).toBe(oldDecoded.workspace);
    const insideNewDriver = createDriver({
      transport: sim.transport,
      env: { TUIOS_ENV: "1", TUIOS_SESSION: newDecoded.session, TUIOS_PANE_ID: newDecoded.windowId ?? "" },
    });
    expect(await insideNewDriver.isCurrent(oldWsLane)).toBe(false);
    expect(await insideNewDriver.isCurrent(newWsLane)).toBe(true);

    const errSim = createFakeTransport({
      call(_host, verb, params) {
        if (verb === "new-session") return { session: params.name };
        if (verb === "new-window") return { window_id: "w-err-1", workspace: 1 };
        if (verb === "split-window") return { window_id: "w-err-2", workspace: 1 };
        if (verb === "get-window") return { window_id: params.window, at_prompt: true };
        if (verb === "send-text") throw new Error("raw startup boom");
        return {};
      },
      cli() {
        return { code: 1, stdout: JSON.stringify({ event: "failed", code: "no_file", message: "missing parent" }), stderr: "" };
      },
    });
    const errDriver = createDriver({
      transport: errSim.transport,
      timings: { readyTimeoutMs: 50, shellSettleMs: 5, readyPollMs: 5 },
      mkdirParent: async () => {
        throw new Error("EACCES raw mkdir");
      },
    });
    await expect(
      errDriver.open(null, {
        name: "err-open",
        cwd: "/repo",
        mode: "session",
        focus: false,
        windows: [{ panes: [{ run: "echo hi", agent: true }] }],
      }),
    ).rejects.toBeInstanceOf(LaneError);
    const splitTargetRef = encodeRef({ v: 1, kind: "session", host: null, session: "err-open", windowId: "w-err-1", workspace: 1 });
    await expect(
      errDriver.split(splitTargetRef, { cwd: "/repo", run: "echo hi", split: "horizontal" }),
    ).rejects.toBeInstanceOf(LaneError);
    await expect(errDriver.put(null, "/tmp/src", "/no/perm/dst")).rejects.toBeInstanceOf(LaneError);
  });

  test("round 3 group 1: ev.time leading agent_state_at by 19-100us preserves title/app and allows shell exit, plus isAtShell non-none Cases A/B/C", async () => {
    const T0_NS = 1_760_000_000_000_000_000;
    const T1_NS = 1_760_000_005_000_000_000;
    const T1_LEAD_NS = T1_NS + 19_000;
    const T2_NS = 1_760_000_010_000_000_000;
    const T0_ISO = new Date(1_760_000_000_000).toISOString();
    const T2_ISO = new Date(1_760_000_010_000).toISOString();

    let liveComm = "node";
    const leadSim = createFakeTransport({
      call(_host, verb) {
        if (verb === "get-agent-state") return { state: "working", agent_state_at: T1_NS, evidence_age_ms: 50 };
        if (verb === "get-window") return { window_id: "w-lead", title: "my-agent", at_prompt: false };
        if (verb === "explain-agent-detect") return { process: { comm: liveComm } };
        return {};
      },
    });
    const leadDriver = createDriver({ transport: leadSim.transport, timings: { watchLivenessPollMs: 25 } });
    const leadRef = encodeRef({ v: 1, kind: "window", host: null, session: "main", windowId: "w-lead", workspace: 1 });
    const leadAc = new AbortController();
    const leadWatchP = leadDriver.watch(leadRef, assertObservationInvariants, leadAc.signal);
    await new Promise((r) => setTimeout(r, 15));
    leadSim.subs[0].emitEvent({
      type: "agent-state",
      session: "main",
      window: "w-lead",
      state: "working",
      time: T1_LEAD_NS,
    });
    await new Promise((r) => setTimeout(r, 15));

    const statusAfterLead = await leadDriver.status(leadRef);
    assertObservationInvariants(statusAfterLead);
    expect(statusAfterLead?.state).toBe("working");
    expect(statusAfterLead?.title).toBe("my-agent");
    expect(statusAfterLead?.app).toBe("node");

    const exitOutcomeP = waitFor(leadDriver, leadRef, {
      mode: "wait",
      until: ["done"],
      fence: null,
      launch: null,
      timeoutMs: 500,
    });
    await new Promise((r) => setTimeout(r, 20));
    liveComm = "zsh";
    const exitOutcome = await exitOutcomeP;
    expect(exitOutcome).toEqual({ outcome: "gone" });
    expect(await leadDriver.status(leadRef)).toBeNull();
    leadAc.abort();
    await leadWatchP;

    let holdCaseA = false;
    /** @type {(() => void) | null} */
    let releaseCaseA = null;
    let stateA = { state: "done", agent_state_at: T2_NS, evidence_age_ms: 50 };
    let commA = "zsh";
    const simA = createFakeTransport({
      async call(_host, verb, _params, opts) {
        if (verb === "get-agent-state") return stateA;
        if (verb === "get-window") return { window_id: "w-caseA", title: "sh", at_prompt: false };
        if (verb === "explain-agent-detect") {
          const snapComm = commA;
          if (holdCaseA && !opts?.signal) {
            holdCaseA = false;
            await new Promise((resolve) => {
              releaseCaseA = resolve;
            });
          }
          return { process: { comm: snapComm } };
        }
        return {};
      },
    });
    const driverA = createDriver({ transport: simA.transport, timings: { watchLivenessPollMs: 0 } });
    const refA = encodeRef({ v: 1, kind: "window", host: null, session: "main", windowId: "w-caseA", workspace: 1 });
    stateA = { state: "done", agent_state_at: T0_NS, evidence_age_ms: 50 };
    commA = "claude";
    await driverA.status(refA);
    const acA = new AbortController();
    const watchAP = driverA.watch(refA, assertObservationInvariants, acA.signal);
    await new Promise((r) => setTimeout(r, 15));
    stateA = { state: "done", agent_state_at: T2_NS, evidence_age_ms: 50 };
    commA = "zsh";
    holdCaseA = true;
    const newerExitP = driverA.status(refA);
    await new Promise((r) => setTimeout(r, 15));
    simA.subs[0].emitEvent({
      type: "agent-state",
      session: "main",
      window: "w-caseA",
      state: "working",
      time: T1_NS,
    });
    releaseCaseA?.();
    expect(await newerExitP).toBeNull();
    acA.abort();
    await watchAP;

    let holdCaseB = false;
    /** @type {(() => void) | null} */
    let releaseCaseB = null;
    let stateB = { state: "done", agent_state_at: T0_NS, evidence_age_ms: 50 };
    let commB = "claude";
    const simB = createFakeTransport({
      async call(_host, verb) {
        if (verb === "get-agent-state") return stateB;
        if (verb === "get-window") return { window_id: "w-caseB", title: "agent", at_prompt: false };
        if (verb === "explain-agent-detect") {
          const snapComm = commB;
          if (holdCaseB) {
            holdCaseB = false;
            await new Promise((resolve) => {
              releaseCaseB = resolve;
            });
          }
          return { process: { comm: snapComm } };
        }
        return {};
      },
    });
    const driverB = createDriver({ transport: simB.transport, timings: { watchLivenessPollMs: 0 } });
    const refB = encodeRef({ v: 1, kind: "window", host: null, session: "main", windowId: "w-caseB", workspace: 1 });
    expect((await driverB.status(refB))?.changedAt).toBe(T0_ISO);
    holdCaseB = true;
    const staleB = driverB.status(refB);
    await new Promise((r) => setTimeout(r, 15));
    stateB = { state: "done", agent_state_at: T1_NS, evidence_age_ms: 50 };
    commB = "zsh";
    expect(await driverB.status(refB)).toBeNull();
    releaseCaseB?.();
    const afterB = await staleB;
    assertObservationInvariants(afterB);
    expect(afterB?.state).toBe("unknown");
    stateB = { state: "done", agent_state_at: T2_NS, evidence_age_ms: 50 };
    commB = "claude";
    const nextB = await driverB.status(refB);
    assertObservationInvariants(nextB);
    expect(nextB?.changedAt).toBe(T2_ISO);

    let stateC = { state: "done", agent_state_at: T0_NS, evidence_age_ms: 50 };
    let commC = "claude";
    const simC = createFakeTransport({
      call(_host, verb) {
        if (verb === "get-agent-state") return stateC;
        if (verb === "get-window") return { window_id: "w-caseC", title: "agent", at_prompt: false };
        if (verb === "explain-agent-detect") return { process: { comm: commC } };
        return {};
      },
    });
    const driverC = createDriver({ transport: simC.transport, timings: { watchLivenessPollMs: 0 } });
    const refC = encodeRef({ v: 1, kind: "window", host: null, session: "main", windowId: "w-caseC", workspace: 1 });
    expect((await driverC.status(refC))?.changedAt).toBe(T0_ISO);
    stateC = { state: "done", agent_state_at: T2_NS, evidence_age_ms: 50 };
    expect((await driverC.status(refC))?.changedAt).toBe(T0_ISO);
    stateC = { state: "working", agent_state_at: T1_NS, evidence_age_ms: 50 };
    commC = "zsh";
    const recoveredC = await driverC.status(refC);
    assertObservationInvariants(recoveredC);
    expect(recoveredC?.state).toBe("done");
    expect(recoveredC?.changedAt).toBe(T2_ISO);
    expect(recoveredC?.title).toBeUndefined();
    expect(recoveredC?.app).toBeUndefined();
  });

  test("round 3 group 2: find() session-vs-container precedence, cross-session matchDisplay order, and __lane_window_host__ focus switch", async () => {
    /** @type {Map<string, Map<string, { workspace: number, customName: string, displayName: string }>>} */
    const sessions = new Map();
    /** @type {Map<string, Map<number, string>>} */
    const wsNames = new Map();
    const switchCalls = [];
    let seq = 0;
    const sim = createFakeTransport({
      call(_host, verb, params) {
        if (verb === "list-sessions") return { sessions: [...sessions.keys()].map((name) => ({ name })) };
        if (verb === "new-session") {
          sessions.set(params.name, new Map());
          wsNames.set(params.name, new Map());
          return { session: params.name };
        }
        if (verb === "list-workspaces") {
          const wins = sessions.get(params.session) ?? new Map();
          const wsMap = wsNames.get(params.session) ?? new Map();
          return {
            current_workspace: 1,
            workspaces: Array.from({ length: 9 }, (_, i) => {
              const ws = i + 1;
              const wsWins = [...wins.entries()].filter(([, w]) => w.workspace === ws);
              return { workspace: ws, name: wsMap.get(ws) ?? "", window_count: wsWins.length, focused_window_id: wsWins[0]?.[0] ?? "" };
            }),
          };
        }
        if (verb === "set-workspace-name") {
          wsNames.get(params.session)?.set(params.workspace, params.name);
          return {};
        }
        if (verb === "new-window") {
          const id = `r3w-${++seq}`;
          sessions.get(params.session)?.set(id, {
            workspace: params.workspace ?? 1,
            customName: params.name ?? "",
            displayName: params.name ?? "",
          });
          return { window_id: id, workspace: params.workspace ?? 1 };
        }
        if (verb === "list-windows") {
          const wins = sessions.get(params.session);
          if (!wins) throw rpcError("session_not_found", "gone");
          return {
            shell: "zsh",
            windows: [...wins.entries()].map(([id, w]) => ({
              window_id: id,
              workspace: w.workspace,
              custom_name: w.customName,
              display_name: w.displayName,
            })),
          };
        }
        if (verb === "get-window") {
          const wins = sessions.get(params.session);
          if (!wins || !wins.has(params.window)) throw rpcError("window_not_found", "gone");
          return { window_id: params.window };
        }
        if (verb === "close-window") {
          sessions.get(params.session)?.delete(params.window);
          return {};
        }
        if (verb === "kill-session") {
          sessions.delete(params.session);
          wsNames.delete(params.session);
          return {};
        }
        if (verb === "switch-session") {
          switchCalls.push(params.name);
          return {};
        }
        return {};
      },
    });

    const driver = createDriver({ transport: sim.transport, env: {} });

    const sessBoth = await driver.open(null, {
      name: "feat-both",
      cwd: "/repo",
      mode: "session",
      focus: false,
      windows: [{ name: "feat-both", panes: [{ name: "feat-both", agent: true }] }, { name: "logs", panes: [{}] }],
    });
    const foundBoth = await driver.find(null, "feat-both");
    expect(foundBoth).not.toBeNull();
    expect(decodeRef(foundBoth).kind).toBe("session");
    await driver.close(foundBoth);
    expect(await driver.alive(sessBoth)).toBe(false);

    await driver.open(null, {
      name: "grp-pane",
      cwd: "/repo",
      mode: "window",
      focus: false,
      group: { project: "grp-pane" },
      windows: [{ panes: [{ name: "editor", agent: true }] }],
    });
    const grpSib = await driver.open(null, {
      name: "grp-sib",
      cwd: "/repo",
      mode: "window",
      focus: false,
      group: { project: "grp-pane" },
      windows: [{ panes: [{ agent: true }] }],
    });
    const foundGrpPane = await driver.find(null, "grp-pane");
    expect(foundGrpPane).not.toBeNull();
    expect(decodeRef(foundGrpPane).kind).toBe("window");
    await driver.close(foundGrpPane);
    expect(await driver.alive(grpSib)).toBe(true);

    sessions.set("full-proj", new Map());
    wsNames.set("full-proj", new Map());
    for (let ws = 1; ws <= 9; ws += 1) {
      sessions.get("full-proj").set(`occ-${ws}`, { workspace: ws, customName: `occ-${ws}`, displayName: `occ-${ws}` });
    }
    await driver.open(null, {
      name: "full-proj",
      cwd: "/repo",
      mode: "window",
      focus: false,
      group: { project: "full-proj" },
      windows: [{ panes: [{ agent: true }] }],
    });
    const foundFull = await driver.find(null, "full-proj");
    expect(foundFull).not.toBeNull();
    expect(decodeRef(foundFull).kind).toBe("window");
    await driver.close(foundFull);
    expect(sessions.has("full-proj")).toBe(true);

    sessions.set("caller-sess", new Map([["w-disp", { workspace: 1, customName: "", displayName: "target-lane" }]]));
    wsNames.set("caller-sess", new Map());
    const firstFallback = await driver.open(null, {
      name: "first-fb",
      cwd: "/repo",
      mode: "window",
      focus: false,
      windows: [{ panes: [{ agent: true }] }],
    });
    expect(decodeRef(firstFallback).session).toBe("__lane_window_host__");
    switchCalls.length = 0;
    const targetLane = await driver.open(null, {
      name: "target-lane",
      cwd: "/repo",
      mode: "window",
      focus: true,
      windows: [{ panes: [{ agent: true }] }],
    });
    expect(decodeRef(targetLane).session).toBe("__lane_window_host__");
    expect(switchCalls).toContain("__lane_window_host__");

    const callerDriver = createDriver({ transport: sim.transport, env: { TUIOS_SESSION: "caller-sess" } });
    const foundTarget = await callerDriver.find(null, "target-lane");
    expect(foundTarget).not.toBeNull();
    expect(decodeRef(foundTarget).session).toBe("__lane_window_host__");
    expect(decodeRef(foundTarget).windowId).toBe(decodeRef(targetLane).windowId);
  });
});

describe("applyStateObservation ordering table (Rule 3)", () => {
  const T0 = 1_760_000_000_000;
  const T1 = 1_760_000_005_000;
  const T2 = 1_760_000_010_000;
  const INITIAL = Object.freeze({ state: "done", at: T0, changedAt: T0 });

  const E1 = Object.freeze({ label: "E1(working@T1)", state: "working", at: T1 });
  const E2 = Object.freeze({ label: "E2(done@T2)", state: "done", at: T2 });
  const R0 = Object.freeze({ label: "R0(done@T0)", state: "done", at: T0 });
  const R1 = Object.freeze({ label: "R1(working@T1)", state: "working", at: T1 });
  const R2 = Object.freeze({ label: "R2(done@T2)", state: "done", at: T2 });

  const READ_PHASES = [
    { phase: "before", read: R0 },
    { phase: "between", read: R1 },
    { phase: "after", read: R2 },
  ];

  function expectedRecordForSeen(seenT1, seenT2) {
    if (seenT2) {
      return { state: "done", at: T2, changedAt: seenT1 ? T2 : T0 };
    }
    if (seenT1) {
      return { state: "working", at: T1, changedAt: T1 };
    }
    return { state: "done", at: T0, changedAt: T0 };
  }

  function buildAllOneReadRows() {
    const rows = [];
    for (const { phase, read } of READ_PHASES) {
      const sequences = [
        [read, E1, E2],
        [E1, read, E2],
        [E1, E2, read],
      ];
      for (const seq of sequences) {
        rows.push({
          name: `1-read (${phase}): [${seq.map((s) => s.label).join(", ")}]`,
          seq,
          finalState: "done",
          finalChangedAt: T2,
        });
      }
    }
    return rows;
  }

  function buildAllTwoReadRows() {
    const rows = [];
    const seenKeys = new Set();
    for (let i = 0; i < READ_PHASES.length; i += 1) {
      for (let j = i; j < READ_PHASES.length; j += 1) {
        const a = READ_PHASES[i];
        const b = READ_PHASES[j];
        for (let slotA = 0; slotA < 3; slotA += 1) {
          for (let slotB = 0; slotB < 3; slotB += 1) {
            const pairOrders =
              slotA === slotB && a.read !== b.read
                ? [
                    [a.read, b.read],
                    [b.read, a.read],
                  ]
                : [[a.read, b.read]];
            for (const [firstSame, secondSame] of pairOrders) {
              const slots = [[], [], []];
              if (slotA === slotB) {
                slots[slotA].push(firstSame, secondSame);
              } else {
                slots[slotA].push(a.read);
                slots[slotB].push(b.read);
              }
              const seq = [...slots[0], E1, ...slots[1], E2, ...slots[2]];
              const key = seq.map((s) => s.label).join("|");
              if (seenKeys.has(key)) continue;
              seenKeys.add(key);
              rows.push({
                name: `2-reads (${a.phase}, ${b.phase}): [${seq.map((s) => s.label).join(", ")}]`,
                seq,
                finalState: "done",
                finalChangedAt: T2,
              });
            }
          }
        }
      }
    }
    return rows;
  }

  const ONE_READ_ROWS = buildAllOneReadRows();
  const TWO_READ_ROWS = buildAllTwoReadRows();

  const FOUND_PR177_CASES = [
    {
      name: "PR #177 Round 1 #8 (fast done->working->done during refresh): [E1, E2, R2]",
      steps: [
        { obs: E1, state: "working", changedAt: T1, at: T1 },
        { obs: E2, state: "done", changedAt: T2, at: T2 },
        { obs: R2, state: "done", changedAt: T2, at: T2 },
      ],
    },
    {
      name: "PR #177 Round 2 #2 & Round 3 #1 (in-flight R0 finishes after E1): [E1, R0, E2]",
      steps: [
        { obs: E1, state: "working", changedAt: T1, at: T1 },
        { obs: R0, state: "working", changedAt: T1, at: T1 },
        { obs: E2, state: "done", changedAt: T2, at: T2 },
      ],
    },
    {
      name: "Cross-socket R2 before E1: [R2, E1, E2]",
      steps: [
        { obs: R2, state: "done", changedAt: T0, at: T2 },
        { obs: E1, state: "done", changedAt: T2, at: T2 },
        { obs: E2, state: "done", changedAt: T2, at: T2 },
      ],
    },
  ];

  test("named PR #177 defect cases and cross-socket R2-before-E1 satisfy Rules 1 and 2 step by step", () => {
    for (const row of FOUND_PR177_CASES) {
      let rec = INITIAL;
      for (const step of row.steps) {
        rec = applyStateObservation(rec, { state: step.obs.state, at: step.obs.at });
        expect(rec, `${row.name} @ ${step.obs.label}`).toEqual({
          state: step.state,
          changedAt: step.changedAt,
          at: step.at,
        });
        expect(rec.changedAt, `${row.name} invariant changedAt <= at`).toBeLessThanOrEqual(rec.at);
      }
    }
  });

  test("all 9 one-read orderings across done -> working -> done satisfy Rules 1 and 2", () => {
    expect(ONE_READ_ROWS.length).toBe(9);
    for (const row of ONE_READ_ROWS) {
      let rec = INITIAL;
      let seenT1 = false;
      let seenT2 = false;
      for (let i = 0; i < row.seq.length; i += 1) {
        const obs = row.seq[i];
        if (obs.at === T1) seenT1 = true;
        if (obs.at === T2) seenT2 = true;
        rec = applyStateObservation(rec, { state: obs.state, at: obs.at });
        expect(rec, `${row.name} step ${i} (${obs.label})`).toEqual(expectedRecordForSeen(seenT1, seenT2));
        expect(rec.changedAt, `${row.name} step ${i} invariant changedAt <= at`).toBeLessThanOrEqual(rec.at);
      }
      expect(rec.state, row.name).toBe(row.finalState);
      expect(rec.changedAt, row.name).toBe(row.finalChangedAt);
    }
  });

  test("all 54 two-read orderings across done -> working -> done satisfy Rules 1 and 2", () => {
    expect(TWO_READ_ROWS.length).toBe(54);
    for (const row of TWO_READ_ROWS) {
      let rec = INITIAL;
      let seenT1 = false;
      let seenT2 = false;
      for (let i = 0; i < row.seq.length; i += 1) {
        const obs = row.seq[i];
        if (obs.at === T1) seenT1 = true;
        if (obs.at === T2) seenT2 = true;
        rec = applyStateObservation(rec, { state: obs.state, at: obs.at });
        expect(rec, `${row.name} step ${i} (${obs.label})`).toEqual(expectedRecordForSeen(seenT1, seenT2));
        expect(rec.changedAt, `${row.name} step ${i} invariant changedAt <= at`).toBeLessThanOrEqual(rec.at);
      }
      expect(rec.state, row.name).toBe(row.finalState);
      expect(rec.changedAt, row.name).toBe(row.finalChangedAt);
    }
  });

  test("initialization, repeat-state heartbeat, sub-second ordering, and timed vs unconditional clearing", () => {
    const first = applyStateObservation(null, { state: "done", at: T0 });
    expect(first).toEqual({ state: "done", at: T0, changedAt: T0 });
    expect(first.changedAt).toBeLessThanOrEqual(first.at);

    const repeat = applyStateObservation(first, { state: "done", at: T0 + 2_000 });
    expect(repeat).toEqual({ state: "done", at: T0 + 2_000, changedAt: T0 });
    expect(repeat.changedAt).toBeLessThanOrEqual(repeat.at);

    const subA = applyStateObservation(null, { state: "done", at: T0 + 100 });
    const subB = applyStateObservation(subA, { state: "working", at: T0 + 500 });
    const subStale = applyStateObservation(subB, { state: "done", at: T0 + 100 });
    expect(subStale).toEqual({ state: "working", at: T0 + 500, changedAt: T0 + 500 });
    expect(subStale.changedAt).toBeLessThanOrEqual(subStale.at);

    const subMsWork = applyStateObservation(null, { state: "working", at: T0 * 1_000 + 100 });
    const subMsDone = applyStateObservation(subMsWork, { state: "done", at: T0 * 1_000 + 189 });
    const subMsStaleWork = applyStateObservation(subMsDone, { state: "working", at: T0 * 1_000 + 100 });
    expect(subMsStaleWork).toEqual({ state: "done", at: T0 * 1_000 + 189, changedAt: T0 * 1_000 + 189 });
    expect(subMsStaleWork.changedAt).toBeLessThanOrEqual(subMsStaleWork.at);

    const staleClear = applyStateObservation(subB, { state: null, at: T0 + 100 });
    expect(staleClear).toEqual(subB);
    const freshClear = applyStateObservation(subB, { state: null, at: T0 + 900 });
    expect(freshClear).toEqual({ state: null, at: T0 + 900, changedAt: null });
    const staleAfterClear = applyStateObservation(freshClear, { state: "done", at: T0 + 100 });
    expect(staleAfterClear).toEqual(freshClear);
    const sameTsAfterClear = applyStateObservation(freshClear, { state: "done", at: T0 + 900 });
    expect(sameTsAfterClear).toEqual(freshClear);
    const newerAfterClear = applyStateObservation(freshClear, { state: "done", at: T0 + 1_200 });
    expect(newerAfterClear).toEqual({ state: "done", at: T0 + 1_200, changedAt: T0 + 1_200 });
    const gapClear = applyStateObservation(repeat, { state: null, at: T0 + 1_000 });
    expect(gapClear).toEqual({ state: "done", at: T0 + 2_000, changedAt: T0 + 2_000 });
    const unconditionalClear = applyStateObservation(subB, { state: null, at: null });
    expect(unconditionalClear).toBeNull();
  });
});

function probeLocalTuios() {
  const res = spawnSync("tuios", ["whoami", "--json"], {
    encoding: "utf8",
    timeout: 5000,
    shell: false,
  });
  if (res.error) {
    return { available: false, socket: null, reason: `tuios binary unavailable: ${res.error.message}` };
  }
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || "").trim() || `exit ${res.status}`;
    return { available: false, socket: null, reason: `no local tuios daemon answered: ${detail}` };
  }
  try {
    const parsed = JSON.parse(res.stdout);
    const socket = parsed?.daemon?.socket ?? parsed?.socket ?? null;
    if (typeof socket === "string" && socket.length > 0) {
      return { available: true, socket, reason: null };
    }
    return { available: false, socket: null, reason: "tuios whoami returned no daemon socket" };
  } catch {
    return { available: false, socket: null, reason: "tuios whoami returned invalid JSON" };
  }
}

/**
 * @param {string} sockPath
 * @param {string} verb
 * @param {Record<string, unknown>} [params]
 * @returns {Promise<Record<string, any>>}
 */
function rawTuiosCall(sockPath, verb, params = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(sockPath);
    let buf = "";
    socket.setEncoding("utf8");
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`rawTuiosCall(${verb}) timed out`));
    }, 10_000);
    socket.on("data", (chunk) => {
      buf += chunk;
      const idx = buf.indexOf("\n");
      if (idx !== -1) {
        clearTimeout(timer);
        socket.destroy();
        try {
          const parsed = JSON.parse(buf.slice(0, idx));
          if (parsed.error) reject(new Error(`${parsed.error.code}: ${parsed.error.message}`));
          else resolve(parsed.result ?? {});
        } catch (err) {
          reject(err);
        }
      }
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    socket.once("connect", () => {
      const req = Object.keys(params).length > 0 ? { id: 1, verb, params } : { id: 1, verb };
      socket.write(`${JSON.stringify(req)}\n`);
    });
  });
}

const localTuios = probeLocalTuios();

describe("tuios driver real-tuios conformance on controller", () => {
  const conformanceTitle = localTuios.available
    ? "passes full LaneDriver conformance() inside an isolated probe session with zero leftovers"
    : `passes full LaneDriver conformance() [skipped: ${localTuios.reason}]`;

  test.skipIf(!localTuios.available)(
    conformanceTitle,
    async () => {
      const sockPath = /** @type {string} */ (localTuios.socket);
      const runId = randomBytes(3).toString("hex");
      const prefix = `probe-62-${runId}-`;
      const mainSession = `${prefix}main`;

      const created = await rawTuiosCall(sockPath, "new-session", {
        name: mainSession,
        window: true,
        cwd: tmpdir(),
        width: 120,
        height: 40,
      });
      const mainWindowId = created.window_id;
      expect(typeof mainWindowId).toBe("string");
      await rawTuiosCall(sockPath, "focus-window", { session: mainSession, window: mainWindowId });

      const isolatedEnv = { ...process.env };
      delete isolatedEnv.TUIOS_PANE_ID;
      delete isolatedEnv.TUIOS_SESSION;
      delete isolatedEnv.TUIOS_ENV;
      isolatedEnv.TUIOS_SOCKET = sockPath;

      try {
        const scriptedAdoptRef = encodeRef({
          v: 1,
          kind: "pane",
          host: null,
          session: mainSession,
          windowId: mainWindowId,
          workspace: 1,
        });

        const unreachableSession = encodeRef({
          v: 1,
          kind: "window",
          host: "probe-62-unreachable.invalid",
          session: "unreachable-session",
          windowId: "00000000-0000-0000-0000-000000000000",
          workspace: 1,
        });

        const prefixName = (name) => (name.startsWith(prefix) ? name : `${prefix}${name}`);

        let checkedObservations = 0;
        const makeIsolatedDriver = () => {
          const base = createDriver({
            defaultSession: mainSession,
            env: isolatedEnv,
          });
          return {
            ...base,
            open(host, opts) {
              return base.open(host, { ...opts, name: prefixName(opts.name) });
            },
            find(host, name) {
              return base.find(host, prefixName(name));
            },
            rename(session, name) {
              return base.rename(session, prefixName(name));
            },
            async status(session) {
              const obs = await base.status(session);
              if (obs !== null) checkedObservations += 1;
              assertObservationInvariants(obs);
              return obs;
            },
            watch(session, onChange, signal) {
              return base.watch(
                session,
                (obs) => {
                  if (obs !== null) checkedObservations += 1;
                  assertObservationInvariants(obs);
                  onChange(obs);
                },
                signal,
              );
            },
          };
        };

        const stayAliveCode =
          'const rl=require("node:readline").createInterface({input:process.stdin});' +
          "setTimeout(()=>process.exit(0),60000);" +
          'rl.on("line",l=>console.log(l));';
        const quote = (arg) => "'" + arg.replaceAll("'", `'"'"'`) + "'";
        const stayAliveRun = `${quote(process.execPath)} -e ${quote(stayAliveCode)}`;

        const stateMapReverse = {
          working: "working",
          blocked: "needs_input",
          done: "done",
          error: "errored",
          idle: "idle",
          unknown: "unknown",
        };

        const summary = await conformance(makeIsolatedDriver, {
          host: null,
          timeoutMs: 10_000,
          nodeBin: process.execPath,
          stayAliveRun,
          agentKind: "claude",
          unreachableSession,
          scriptedAdoptId: mainWindowId,
          scriptedAdoptRef,
          async readFocus() {
            const listRes = await rawTuiosCall(sockPath, "list-windows", { session: mainSession });
            return typeof listRes?.focused_window_id === "string" && listRes.focused_window_id.length > 0
              ? listRes.focused_window_id
              : null;
          },
          async triggerState(_driver, ref, state) {
            const decoded = decodeRef(ref);
            await rawTuiosCall(sockPath, "set-agent-state", {
              session: decoded.session,
              window: decoded.windowId,
              state: stateMapReverse[state] ?? "working",
              message: "conformance trigger",
            });
          },
        });

        expect(summary.failed).toBe(0);
        expect(summary.skipped).toEqual([]);
        expect(summary.passed).toBe(22);
        expect(checkedObservations).toBeGreaterThan(0);
      } finally {
        await rawTuiosCall(sockPath, "kill-session", { session: mainSession }).catch(() => {});
        const listed = await rawTuiosCall(sockPath, "list-sessions", {}).catch(() => ({ sessions: [] }));
        const sessions = Array.isArray(listed?.sessions) ? listed.sessions : [];
        for (const s of sessions) {
          if (typeof s?.name === "string" && s.name.startsWith(prefix)) {
            await rawTuiosCall(sockPath, "kill-session", { session: s.name }).catch(() => {});
          }
        }
        const verify = await rawTuiosCall(sockPath, "list-sessions", {});
        const remaining = (Array.isArray(verify?.sessions) ? verify.sessions : []).filter(
          (s) => typeof s?.name === "string" && s.name.startsWith(prefix),
        );
        expect(remaining).toEqual([]);
      }
    },
    120_000,
  );

  const liveExitTitle = localTuios.available
    ? "live tuios: watch() + set-agent-state preserves title/app on status() and resolves waitFor() to gone after shell exit"
    : `live tuios: watch() + shell exit [skipped: ${localTuios.reason}]`;

  test.skipIf(!localTuios.available)(
    liveExitTitle,
    async () => {
      const sockPath = /** @type {string} */ (localTuios.socket);
      const runId = randomBytes(3).toString("hex");
      const prefix = `probe-62-exit-${runId}-`;
      const sessName = `${prefix}sess`;
      const stopFile = join(tmpdir(), `${prefix}stop`);

      const isolatedEnv = { ...process.env };
      delete isolatedEnv.TUIOS_PANE_ID;
      delete isolatedEnv.TUIOS_SESSION;
      delete isolatedEnv.TUIOS_ENV;
      isolatedEnv.TUIOS_SOCKET = sockPath;

      const driver = createDriver({ env: isolatedEnv, timings: { watchLivenessPollMs: 2_000 } });
      /** @type {string | null} */
      let ref = null;
      const watchAc = new AbortController();
      /** @type {Promise<void> | null} */
      let watchP = null;
      try {
        const quote = (arg) => "'" + arg.replaceAll("'", `'"'"'`) + "'";
        const childScript = `const fs=require("fs");const end=Date.now()+25000;const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(stopFile)})||Date.now()>end){clearInterval(t);process.exit(0);}},50);`;
        ref = await driver.open(null, {
          name: sessName,
          cwd: tmpdir(),
          mode: "session",
          focus: false,
          windows: [{ panes: [{ run: `${quote(process.execPath)} -e ${quote(childScript)}`, agent: true }] }],
        });
        const decoded = decodeRef(ref);
        let sawRunning = false;
        const waitUntilRunning = Date.now() + 8_000;
        while (Date.now() < waitUntilRunning) {
          const cur = await driver.status(ref);
          if (cur !== null && cur.app) {
            sawRunning = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        expect(sawRunning).toBe(true);

        let sawWorkingEvent = false;
        watchP = driver.watch(
          ref,
          (obs) => {
            assertObservationInvariants(obs);
            if (obs?.state === "working") sawWorkingEvent = true;
          },
          watchAc.signal,
        );
        await new Promise((r) => setTimeout(r, 150));

        const eventDeadline = Date.now() + 5_000;
        let nextEmitAt = 0;
        while (!sawWorkingEvent && Date.now() < eventDeadline) {
          if (Date.now() >= nextEmitAt) {
            await rawTuiosCall(sockPath, "set-agent-state", {
              session: decoded.session,
              window: decoded.windowId,
              state: "working",
              message: "live round-3 check",
            });
            nextEmitAt = Date.now() + 600;
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(sawWorkingEvent).toBe(true);

        const liveObs = await driver.status(ref);
        assertObservationInvariants(liveObs);
        expect(liveObs?.state).toBe("working");
        expect(typeof liveObs?.title).toBe("string");
        expect((liveObs?.title ?? "").length).toBeGreaterThan(0);
        expect(typeof liveObs?.app).toBe("string");
        expect((liveObs?.app ?? "").length).toBeGreaterThan(0);

        const outcomeP = waitFor(driver, ref, {
          mode: "wait",
          until: ["done"],
          fence: null,
          launch: null,
          timeoutMs: 10_000,
        });
        await new Promise((r) => setTimeout(r, 150));
        await writeFile(stopFile, "1");
        const outcome = await outcomeP;
        expect(outcome).toEqual({ outcome: "gone" });
        expect(await driver.status(ref)).toBeNull();
      } finally {
        watchAc.abort();
        await watchP?.catch(() => {});
        await rm(stopFile, { force: true }).catch(() => {});
        if (ref) await driver.close(ref).catch(() => {});
        await rawTuiosCall(sockPath, "kill-session", { session: sessName }).catch(() => {});
        const verify = await rawTuiosCall(sockPath, "list-sessions", {});
        const remaining = (Array.isArray(verify?.sessions) ? verify.sessions : []).filter(
          (s) => typeof s?.name === "string" && s.name.startsWith(prefix),
        );
        expect(remaining).toEqual([]);
      }
    },
    30_000,
  );
});
