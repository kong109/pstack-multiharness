import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { assertDriver, conformance } from "../plugins/pstack/skills/lane/scripts/lib/drivers/contract.mjs";
import { loadDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/index.mjs";
import {
  buildExecLine,
  buildObservation,
  createDriver,
  decodeRef,
  encodeRef,
  findInListing,
  groupedSessionLabel,
  isReservedContainerName,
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

const testBash = process.platform === "win32" ? null : Bun.which("bash");

/** Handle the fake pane's local terminal input; use a real shell only in execution tests. */
function createPromptTransport(handlers, submit = async (line) => {
  const ticket = line.match(/'([^']+\.ticket(?:-\d+)?)'/)?.[1];
  if (!ticket) throw new Error("submitted startup line is missing its ticket");
  const payload = ticket.replace(/\.ticket(?:-\d+)?$/, "");
  await rename(ticket, payload + ".ready");
  await writeFile(payload + ".taken", "");
}) {
  const lines = new Map();
  return createFakeTransport({
    ...handlers,
    async call(host, verb, params, opts) {
      const reply = await handlers.call(host, verb, params, opts);
      if (host !== null) return reply;
      if (verb === "send-text") lines.set(params.window, params.text);
      const submitted = (verb === "send-text" && params.submit) || (verb === "send-keys" && params.keys === "Enter");
      if (submitted && lines.has(params.window)) {
        const line = lines.get(params.window);
        lines.delete(params.window);
        await submit(line, params.window);
      }
      return reply;
    },
  });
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
      if (host === null) {
        expect(execCall?.params.line).toBe("env A='1' 'git' 'status'");
      } else {
        expect(execCall?.params.line).toContain("$HOME/.local/bin");
        expect(execCall?.params.line).toContain("$HOME/.local/share/mise/shims");
        expect(execCall?.params.line).toContain("export PATH; env A='1' 'git' 'status'");
      }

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

    if (host !== null) {
      test("remote exec: fallback PATH only when env.PATH is unset; Windows long exec stages UTF-8 BOM script with scriptblock; put retries only on exact unknown-host diagnostic", async () => {
        const execCalls = [];
        const cliCalls = [];
        let uploadedBytes = null;
        let expectedStagedName = null;
        let cpMode = "unknown-host";
        const { transport } = createFakeTransport({
          call(h, verb, params) {
            if (verb === "hello") return { os: h === "remote-win" ? "windows" : "linux" };
            if (verb === "exec") {
              execCalls.push({ host: h, params });
              return { exit: 0, stdout: Buffer.from("ok", "utf8").toString("base64"), stderr: "" };
            }
            return {};
          },
          cli(args, opts) {
            cliCalls.push({ args, opts });
            if (args[0] === "cp" && args[5] === "remote-linux:/tmp/f" && cpMode === "unknown-host" && !opts?.stripXdgConfigHome) {
              return {
                code: 2,
                stdout: "",
                stderr: 'remote-linux:/tmp/f names the host "remote-linux", and no host has that name.',
              };
            }
            if (args[0] === "cp" && cpMode === "unrelated-error") {
              return {
                code: 1,
                stdout: "",
                stderr: "open report names the host.txt: permission denied",
              };
            }
            if (args[0] === "cp" && args[5] === "remote-win:") {
              uploadedBytes = readFileSync(args[4]);
              expectedStagedName = basename(args[4]);
              return {
                code: 0,
                stdout: JSON.stringify({
                  event: "done",
                  dst: `remote-win:C:\\Users\\u\\Downloads\\tuios\\${expectedStagedName}`,
                }),
                stderr: "",
              };
            }
            return { code: 0, stdout: "", stderr: "" };
          },
        });

        const driver = createDriver({
          transport,
          env: { XDG_CONFIG_HOME: "/tmp/isolated-xdg" },
          hostOsByHost: { "remote-linux": "linux", "remote-win": "windows" },
        });

        // 1. Explicit PATH on remote POSIX suppresses fallback PATH prefix
        await driver.exec("remote-linux", ["node", "-v"], { env: { PATH: "/custom/bin" } });
        expect(execCalls[0].params.line).toBe("env PATH='/custom/bin' 'node' '-v'");

        // 2. put() retries without XDG_CONFIG_HOME on exact unknown-host diagnostic
        await driver.put("remote-linux", "/tmp/local.txt", "/tmp/f");
        expect(cliCalls.length).toBe(2);
        expect(cliCalls[0].opts?.stripXdgConfigHome).toBeUndefined();
        expect(cliCalls[1].opts?.stripXdgConfigHome).toBe(true);

        // 2b. Unrelated diagnostic mentioning "names the host" must NOT trigger XDG retry
        cpMode = "unrelated-error";
        const callsBefore = cliCalls.length;
        let unrelatedErr = null;
        try {
          await driver.put("remote-linux", "/tmp/local.txt", "/tmp/report names the host.txt");
        } catch (err) {
          unrelatedErr = err;
        }
        expect(unrelatedErr).toBeInstanceOf(LaneError);
        expect(cliCalls.length).toBe(callsBefore + 1);

        // 3. Windows long exec stages UTF-8 BOM script via tuios cp and runs via scriptblock::Create
        cpMode = "ok";
        const bigScript = `café-${"x".repeat(4000)}`;
        await driver.exec("remote-win", ["node", "-e", bigScript]);
        expect(uploadedBytes).not.toBeNull();
        expect(uploadedBytes[0]).toBe(0xef);
        expect(uploadedBytes[1]).toBe(0xbb);
        expect(uploadedBytes[2]).toBe(0xbf);
        expect(uploadedBytes.toString("utf8")).toContain("café-");
        expect(expectedStagedName).toMatch(/^lane-exec-[0-9a-f]+\.ps1$/);

        const winExec = execCalls.find((c) => c.host === "remote-win");
        expect(winExec).toBeTruthy();
        expect(winExec.params.line.length).toBeLessThan(6000);
        const b64 = winExec.params.line.split("-EncodedCommand ")[1];
        const decodedWrapper = Buffer.from(b64, "base64").toString("utf16le");
        expect(decodedWrapper).toContain(`C:\\Users\\u\\Downloads\\tuios\\${expectedStagedName}`);
        expect(decodedWrapper).toContain("[System.IO.File]::ReadAllText($p, [System.Text.Encoding]::UTF8)");
        expect(decodedWrapper).toContain("& ([scriptblock]::Create($code))");
        expect(decodedWrapper).toContain("Remove-Item -LiteralPath $p -Force");
      });

      test("remote Windows long exec cleans up staged remote script on exec throw or timeout and wraps staging failures in LaneError", async () => {
        for (const mode of ["throw", "timed_out"]) {
          const execCalls = [];
          let stagedName = null;
          let mainExecSeen = false;
          const { transport } = createFakeTransport({
            call(h, verb, params) {
              if (verb === "hello") return { os: "windows" };
              if (verb === "exec") {
                execCalls.push({ host: h, params });
                if (!mainExecSeen) {
                  mainExecSeen = true;
                  if (mode === "throw") throw new Error("socket reset");
                  return { exit: 124, stdout: "", stderr: "", timed_out: true };
                }
                return { exit: 0, stdout: "", stderr: "" };
              }
              return {};
            },
            cli(args) {
              if (args[0] === "cp" && args[5] === "remote-win:") {
                stagedName = basename(args[4]);
                return {
                  code: 0,
                  stdout: JSON.stringify({ event: "done", dst: `remote-win:C:\\Users\\u\\Downloads\\tuios\\${stagedName}` }),
                  stderr: "",
                };
              }
              return { code: 0, stdout: "", stderr: "" };
            },
          });

          const driver = createDriver({ transport, env: {}, hostOsByHost: { "remote-win": "windows" } });
          let caught = null;
          try {
            await driver.exec("remote-win", ["node", "-e", "y".repeat(4000)], { timeoutMs: 250 });
          } catch (err) {
            caught = err;
          }
          expect(caught).toBeInstanceOf(LaneError);
          expect(execCalls.length).toBe(2);
          const cleanupB64 = execCalls[1].params.line.split("-EncodedCommand ")[1];
          const cleanupScript = Buffer.from(cleanupB64, "base64").toString("utf16le");
          expect(cleanupScript).toContain("Remove-Item -LiteralPath");
          expect(cleanupScript).toContain(stagedName);
        }

        // Rejected transport.cli() during staging is wrapped in LaneError
        const { transport: rejectCliTransport } = createFakeTransport({
          call(_h, verb) {
            if (verb === "hello") return { os: "windows" };
            return {};
          },
          cli() {
            return Promise.reject(new Error("cli boom"));
          },
        });
        const driverRejectCli = createDriver({
          transport: rejectCliTransport,
          env: {},
          hostOsByHost: { "remote-win": "windows" },
        });
        let cliErr = null;
        try {
          await driverRejectCli.exec("remote-win", ["node", "-e", "z".repeat(4000)]);
        } catch (err) {
          cliErr = err;
        }
        expect(cliErr).toBeInstanceOf(LaneError);
        expect(cliErr?.message).toContain("cli boom");

        // Local mkdtemp failure (TMPDIR=/dev/null) is wrapped in LaneError
        const prevTmpdir = process.env.TMPDIR;
        process.env.TMPDIR = "/dev/null";
        try {
          let tmpErr = null;
          try {
            await driverRejectCli.exec("remote-win", ["node", "-e", "w".repeat(4000)]);
          } catch (err) {
            tmpErr = err;
          }
          expect(tmpErr).toBeInstanceOf(LaneError);
        } finally {
          if (prevTmpdir === undefined) delete process.env.TMPDIR;
          else process.env.TMPDIR = prevTmpdir;
        }
      });
    }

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

      const sessionWindows = new Map([
        ["main", [{ window_id: "win-1" }, { window_id: "win-2" }]],
        ["sess-old", [{ window_id: "win-s1" }]],
      ]);

      const { transport, calls } = createFakeTransport({
        call(h, verb, params) {
          if (verb === "list-sessions") {
            return { sessions: [...sessionWindows.keys()].map((name) => ({ name })) };
          }
          if (verb === "list-windows") {
            const wins = sessionWindows.get(params.session);
            if (!wins) throw rpcError("session_not_found", "not found");
            return { windows: wins };
          }
          if (verb === "rename-session") {
            const wins = sessionWindows.get(params.session);
            if (!wins) throw rpcError("session_not_found", "not found");
            sessionWindows.delete(params.session);
            sessionWindows.set(params.name, wins);
            return {};
          }
          if (verb === "kill-session") {
            sessionWindows.delete(params.session);
            return {};
          }
          if (verb === "capture-pane") return { content: "alpha\nbeta\n" };
          if (verb === "get-window") {
            const wins = sessionWindows.get(params.session);
            if (!wins || !wins.some((w) => w.window_id === params.window)) {
              throw rpcError("window_not_found", "not found");
            }
            return { window_id: params.window };
          }
          if (verb === "focus-window") {
            const wins = sessionWindows.get(params.session);
            if (!wins || !wins.some((w) => w.window_id === params.window)) {
              throw rpcError("window_not_found", "not found");
            }
            return {};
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
          verb: "focus-window",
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

  for (const shell of ["zsh", "bash"]) {
    test(`open keeps daemon-owned ${shell} startup and waits for the prompt before sending input`, async () => {
      const run = "echo " + "x".repeat(1500);
      let polls = 0;
      const promptSeenAtInput = [];
      const { transport, calls } = createPromptTransport({
        call(_host, verb) {
          if (verb === "list-windows") return { shell };
          if (verb === "new-window") return { window_id: "hook-pane" };
          if (verb === "get-window") return { at_prompt: ++polls >= 2 };
          if (verb === "send-text" || verb === "send-keys") promptSeenAtInput.push(polls >= 2);
          return {};
        },
      });
      const driver = createDriver({ transport, env: {}, hostOsByHost: { local: "linux" } });
      await driver.open(null, {
        name: "451-hook", cwd: "/work", mode: "session", windows: [{ panes: [{ run }] }],
      });
      const opened = calls.find(({ verb }) => verb === "new-window");
      expect(opened.params.command).toBeUndefined();
      const typed = calls.filter(({ verb }) => verb === "send-text").map(({ params }) => params.text);
      expect(typed.length).toBeGreaterThan(0);
      for (const line of typed) {
        expect(Buffer.byteLength(line)).toBeLessThan(1024);
        expect(line).not.toContain(run);
      }
      expect(promptSeenAtInput.every(Boolean)).toBe(true);
    });
  }

  for (const shell of [null, "unrecognized-shell"]) {
    test(`open respects the prompt mark in ${shell ?? "an unspecified shell"}`, async () => {
      const { transport, calls } = createPromptTransport({
        call(_host, verb) {
          if (verb === "list-windows") return { shell };
          if (verb === "new-window") return { window_id: "unrecognized" };
          if (verb === "get-window") return { at_prompt: true };
          return {};
        },
      });
      const driver = createDriver({ transport, env: {}, hostOsByHost: { local: "linux" } });
      await driver.open(null, {
        name: "451-unrecognized", cwd: "/work", mode: "session", windows: [{ panes: [{ run: "echo started" }] }],
      });
      expect(calls.find(({ verb }) => verb === "new-window").params.command).toBeUndefined();
      expect(calls.findIndex(({ verb }) => verb === "get-window")).toBeGreaterThan(-1);
      expect(calls.findIndex(({ verb }) => verb === "send-text")).toBeGreaterThan(
        calls.findIndex(({ verb }) => verb === "get-window"),
      );
    });
  }

  for (const [os, shell] of [["linux", "dash"], ["windows", "powershell"], ["windows", "cmd"]]) {
    test(`open runs a start command with an unmarked ${shell} prompt`, async () => {
      let entered = false;
      const uploads = [];
      const { transport, calls } = createFakeTransport({
        cli(args) {
          if (args[0] === "cp") uploads.push(readFileSync(args[4], "utf8"));
          return { code: 0 };
        },
        call(_host, verb, params) {
          if (verb === "new-window") return { window_id: "unmarked" };
          if (verb === "list-windows") return { shell };
          if (verb === "get-window") return { at_prompt: false, revision: 1 };
          if ((verb === "send-text" && params.submit) || (verb === "send-keys" && params.keys === "Enter")) entered = true;
          if (verb === "exec") {
            const script = os === "windows"
              ? Buffer.from(params.line.split(" ").at(-1), "base64").toString("utf16le")
              : params.line;
            if (script.includes("New-Item")) {
              const name = script.match(/lane-tuios-[a-f0-9]+/)[0];
              return { exit: 0, stdout: Buffer.from(`C:\\Temp\\${name}`).toString("base64") };
            }
            if (script.includes(".ready")) return { exit: entered ? 0 : 1 };
          }
          return {};
        },
      });
      const driver = createDriver({
        transport,
        env: {},
        hostOsByHost: { target: os },
        timings: { readyTimeoutMs: 500 },
      });
      const ref = await driver.open("target", {
        name: "451-unmarked",
        cwd: os === "windows" ? "C:\\work" : "/work",
        mode: "session",
        focus: false,
        windows: [{ panes: [{ run: "echo started" }] }],
      });
      expect(decodeRef(ref).windowId).toBe("unmarked");
      const opened = calls.find(({ verb }) => verb === "new-window");
      expect(opened.params.command).toBeUndefined();
      expect(uploads.join("\n").match(/echo started/g)).toHaveLength(1);
      expect(calls.some(({ verb, params }) => verb === "send-text" && params.window === "unmarked")).toBe(true);
    });
  }

  for (const shell of ["dash", "sh"]) {
    test(`the daemon starts its configured ${shell} with the supplied profile environment`, async () => {
      const { transport, calls } = createPromptTransport({
        call(_host, verb) {
          if (verb === "list-windows") return { shell };
          if (verb === "new-window") return { window_id: "dash-pane" };
          return {};
        },
      });
      await createDriver({ transport, env: {} }).open(null, {
        name: "451-dash", cwd: "/work", mode: "session", env: { ENV: "${RC_DIR}/profile" },
        windows: [{ panes: [{ run: "echo started" }] }],
      });
      const opened = calls.find(({ verb }) => verb === "new-window");
      expect(opened.params.command).toBeUndefined();
      expect(opened.params.env).toEqual({ ENV: "${RC_DIR}/profile" });
    });
  }

  test("a deferred Windows argv command keeps empty arguments and uses the pane environment", async () => {
    const args = ["", "a b", 'a"b', "-x"];
    const { transport, calls } = createFakeTransport({
      call(_host, verb) {
        if (verb === "new-window") return { window_id: "first" };
        if (verb === "split-window") return { window_id: "second" };
        return {};
      },
    });
    const driver = createDriver({ transport, hostOsByHost: { target: "windows" } });
    await driver.open("target", {
      name: "451-argv", cwd: "/work", mode: "session", focus: false,
      windows: [{ panes: [
        { env: { LANE_ARGV_TEST: "once" }, argv: [process.execPath, "-e",
          "console.log(JSON.stringify([process.env.LANE_ARGV_TEST, ...process.argv.slice(1)]))", "--", ...args] },
        { split: "horizontal" },
      ] }],
    });
    const [program, ...launcherArgs] = calls.find((c) => c.verb === "new-window").params.command;
    const result = spawnSync(program, launcherArgs, { input: "\n", encoding: "utf8", timeout: 5000 });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim().split("\n").at(-1))).toEqual(["once", ...args]);
  });

  test("open rolls back if an argv pane exited before it could return the layout", async () => {
    let goneChecks = 0;
    const { transport, calls } = createFakeTransport({
      call(_host, verb, params) {
        if (verb === "new-window") return { window_id: "alive" };
        if (verb === "split-window") return { window_id: "gone" };
        if (verb === "get-window") {
          if (params.window === "gone" && ++goneChecks === 2) throw rpcError("window_not_found", "window gone");
          return { pid: 123 };
        }
        return {};
      },
    });
    const driver = createDriver({ transport, env: {} });
    await expect(driver.open(null, {
      name: "451-exited", cwd: "/work", mode: "session", focus: false,
      windows: [{ panes: [{ argv: ["worker"] }, { split: "horizontal", argv: ["short-task"] }] }],
    })).rejects.toThrow(/gone/);
    expect(calls.some(({ verb, params }) => verb === "kill-session" && params.session === "451-exited")).toBe(true);
  });

  test("open: window/session modes, workspace picking, env filtering, remote env wrapping, focus/zoom Audit L7, group", async () => {
    let winSeq = 0;
    const { transport, calls } = createPromptTransport({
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
          return { window_id: params.window, pid: 123, at_prompt: true };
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
      command: ["/bin/sh", "-c", expect.any(String), expect.any(String), "node", "-v"],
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
    expect(firstSplit?.params.command).toBeUndefined();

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
      paneIds: ["w-3", "w-4"],
    });
    const remNewWin = calls.find((c) => c.verb === "new-window");
    expect(remNewWin?.params.env).toBeUndefined();
    expect(remNewWin?.params.command).toEqual(["env", "A=b", "/bin/sh", "-c", expect.any(String), expect.any(String), "claude", "--flag"]);
    expect(remNewWin?.params.close_on_exit).toBe(true);
    const remoteSplit = calls.find((c) => c.verb === "split-window");
    expect(remoteSplit?.params.env).toBeUndefined();
    expect(remoteSplit?.params.command).toBeUndefined();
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

  for (const host of [null, "remote-linux"]) {
    const label = host === null ? "local (host=null)" : `remote (host=${host})`;

    test(`${label}: open parentSession create, exact-name reuse, precedence, literal metacharacters, defaults, validation, focus, and Rule 1 stateless`, async () => {
      let winSeq = 0;
      /** @type {Map<string, { name: string, id: string, windows: Array<{ window_id: string, workspace: number }> }>} */
      const sessionsByName = new Map([
        ["existing-parent", { name: "existing-parent", id: "sid-existing", windows: [] }],
        ["other-by-id", { name: "other-by-id", id: "parent-id-only", windows: [] }],
        ["env-sess", { name: "env-sess", id: "sid-env", windows: [] }],
        ["default-sess", { name: "default-sess", id: "sid-def", windows: [] }],
      ]);

      const { transport, calls } = createFakeTransport({
        call(_h, verb, params) {
          if (verb === "list-sessions") {
            return {
              sessions: [...sessionsByName.values()].map((s) => ({
                name: s.name,
                id: s.id,
                session_id: s.id,
              })),
            };
          }
          if (verb === "new-session") {
            const name = String(params.name);
            sessionsByName.set(name, { name, id: `sid-${name}`, windows: [] });
            return { session: name, session_id: `sid-${name}` };
          }
          if (verb === "list-workspaces") {
            return {
              current_workspace: 1,
              workspaces: [
                { workspace: 1, window_count: 0, name: "" },
                { workspace: 2, window_count: 0, name: "" },
                { workspace: 3, window_count: 0, name: "" },
              ],
            };
          }
          if (verb === "new-window") {
            const wid = `w-p-${++winSeq}`;
            const sess = sessionsByName.get(String(params.session));
            if (sess) sess.windows.push({ window_id: wid, workspace: params.workspace ?? 1 });
            return { window_id: wid, workspace: params.workspace ?? 1 };
          }
          if (verb === "list-windows") {
            const sess = sessionsByName.get(String(params.session));
            if (!sess) throw rpcError("session_not_found", "not found");
            return { shell: "zsh", windows: sess.windows };
          }
          if (verb === "get-window") {
            const sess = sessionsByName.get(String(params.session));
            if (!sess || !sess.windows.some((w) => w.window_id === params.window)) {
              throw rpcError("window_not_found", "not found");
            }
            return { window_id: params.window, at_prompt: true };
          }
          if (verb === "close-window") {
            const sess = sessionsByName.get(String(params.session));
            if (!sess) throw rpcError("window_not_found", "not found");
            const idx = sess.windows.findIndex((w) => w.window_id === params.window);
            if (idx === -1) throw rpcError("window_not_found", "not found");
            sess.windows.splice(idx, 1);
            return {};
          }
          if (verb === "switch-session") {
            throw rpcError("needs_client", "detached");
          }
          return {};
        },
      });

      const makeDriver = (opts = {}) =>
        createDriver({
          transport,
          env: opts.env ?? {},
          defaultSession: opts.defaultSession ?? null,
          hostOsByHost: { local: "macos", "remote-linux": "linux" },
        });

      const baseWinOpts = {
        cwd: "/work",
        mode: /** @type {const} */ ("window"),
        focus: false,
        windows: [{ panes: [{ argv: ["node", "-v"], agent: true }] }],
      };

      calls.length = 0;
      const createdRef = await makeDriver().open(host, {
        ...baseWinOpts,
        name: "lane-create",
        parentSession: "brand-new-parent",
      });
      expect(decodeRef(createdRef).session).toBe("brand-new-parent");
      expect(calls).toContainEqual(
        expect.objectContaining({
          host,
          verb: "new-session",
          params: expect.objectContaining({ name: "brand-new-parent", window: false }),
        }),
      );
      expect(calls).toContainEqual(
        expect.objectContaining({
          host,
          verb: "new-window",
          params: expect.objectContaining({ session: "brand-new-parent" }),
        }),
      );

      calls.length = 0;
      const reuseRef = await makeDriver().open(host, {
        ...baseWinOpts,
        name: "lane-reuse",
        parentSession: "existing-parent",
      });
      expect(decodeRef(reuseRef).session).toBe("existing-parent");
      expect(calls.some((c) => c.verb === "new-session")).toBe(false);
      expect(calls).toContainEqual(
        expect.objectContaining({
          host,
          verb: "new-window",
          params: expect.objectContaining({ session: "existing-parent" }),
        }),
      );

      calls.length = 0;
      const idOnlyRef = await makeDriver().open(host, {
        ...baseWinOpts,
        name: "lane-id-only",
        parentSession: "parent-id-only",
      });
      expect(decodeRef(idOnlyRef).session).toBe("parent-id-only");
      expect(calls).toContainEqual(
        expect.objectContaining({
          host,
          verb: "new-session",
          params: expect.objectContaining({ name: "parent-id-only", window: false }),
        }),
      );

      calls.length = 0;
      const precRef = await makeDriver({
        env: { TUIOS_SESSION: "env-sess" },
        defaultSession: "default-sess",
      }).open(host, {
        ...baseWinOpts,
        name: "lane-prec",
        group: { project: "grp-proj" },
        parentSession: "existing-parent",
      });
      expect(decodeRef(precRef).session).toBe("existing-parent");
      expect(calls.some((c) => c.verb === "new-session")).toBe(false);

      const literalName = "parent $(echo x) ; echo";
      calls.length = 0;
      const litRef = await makeDriver().open(host, {
        ...baseWinOpts,
        name: "lane-literal",
        parentSession: literalName,
      });
      expect(decodeRef(litRef).session).toBe(literalName);
      expect(calls).toContainEqual(
        expect.objectContaining({
          host,
          verb: "new-session",
          params: expect.objectContaining({ name: literalName, window: false }),
        }),
      );
      expect(calls).toContainEqual(
        expect.objectContaining({
          host,
          verb: "new-window",
          params: expect.objectContaining({ session: literalName }),
        }),
      );

      const stickyDriver = makeDriver({
        env: { TUIOS_SESSION: "env-sess" },
        defaultSession: "default-sess",
      });
      await stickyDriver.open(host, { ...baseWinOpts, name: "lane-named", parentSession: "existing-parent" });
      const expectedEnvOrDef = host === null ? "env-sess" : "default-sess";
      for (const emptyParent of [undefined, null, ""]) {
        const opts =
          emptyParent === undefined
            ? { ...baseWinOpts, name: "lane-default-omitted" }
            : { ...baseWinOpts, name: `lane-default-${String(emptyParent)}`, parentSession: emptyParent };
        const defRef = await stickyDriver.open(host, opts);
        expect(decodeRef(defRef).session).toBe(expectedEnvOrDef);
      }

      const fallbackRef = await makeDriver().open(host, {
        ...baseWinOpts,
        name: "lane-fallback",
        parentSession: null,
      });
      expect(decodeRef(fallbackRef).session).toBe("__lane_window_host__");

      calls.length = 0;
      await expect(
        makeDriver().open(host, {
          name: "sess-bad",
          cwd: "/work",
          mode: "session",
          parentSession: "existing-parent",
          focus: false,
          windows: [{ panes: [{ argv: ["node", "-v"], agent: true }] }],
        }),
      ).rejects.toThrow(LaneError);
      expect(calls).toEqual([]);

      for (const allowedParent of [undefined, null, ""]) {
        const opts =
          allowedParent === undefined
            ? {
                name: "sess-ok-undef",
                cwd: "/work",
                mode: /** @type {const} */ ("session"),
                focus: false,
                windows: [{ panes: [{ argv: ["node", "-v"], agent: true }] }],
              }
            : {
                name: `sess-ok-${String(allowedParent)}`,
                cwd: "/work",
                mode: /** @type {const} */ ("session"),
                parentSession: allowedParent,
                focus: false,
                windows: [{ panes: [{ argv: ["node", "-v"], agent: true }] }],
              };
        const sessRef = await makeDriver().open(host, opts);
        expect(decodeRef(sessRef).kind).toBe("session");
      }

      for (const badParent of [42, {}, "bad\0parent"]) {
        calls.length = 0;
        await expect(
          makeDriver().open(host, {
            ...baseWinOpts,
            name: "lane-invalid-parent",
            parentSession: /** @type {any} */ (badParent),
          }),
        ).rejects.toThrow(LaneError);
        expect(calls).toEqual([]);
      }

      calls.length = 0;
      await makeDriver().open(host, {
        ...baseWinOpts,
        name: "lane-focus-existing",
        parentSession: "existing-parent",
        focus: true,
      });
      expect(calls).toContainEqual(
        expect.objectContaining({
          host,
          verb: "switch-session",
          params: { name: "existing-parent" },
        }),
      );

      const r1Parent = "stateless-parent";
      const r1Ref1 = await makeDriver().open(host, { ...baseWinOpts, name: "r1-w1", parentSession: r1Parent });
      const r1Ref2 = await makeDriver().open(host, { ...baseWinOpts, name: "r1-w2", parentSession: r1Parent });
      expect(decodeRef(r1Ref1).session).toBe(r1Parent);
      expect(decodeRef(r1Ref2).session).toBe(r1Parent);
      expect(await makeDriver().alive(r1Ref1)).toBe(true);
      expect(await makeDriver().alive(r1Ref2)).toBe(true);
      await makeDriver().close(r1Ref1);
      expect(await makeDriver().alive(r1Ref1)).toBe(false);
      expect(await makeDriver().alive(r1Ref2)).toBe(true);
      await makeDriver().close(r1Ref2);
      expect(await makeDriver().alive(r1Ref2)).toBe(false);
    });
  }

  test("open rejects leading/trailing/whitespace-only and reserved __lane_* parentSession before any transport call", async () => {
    const { transport, calls } = createFakeTransport({});
    const driver = createDriver({ transport, env: {}, hostOsByHost: { local: "macos" } });

    for (const mode of /** @type {const} */ (["window", "session"])) {
      for (const badParent of [
        " foo",
        "foo ",
        "   ",
        "\tfoo\n",
        "\u0085foo",
        "foo\u0085",
        "\u0085",
        "__lane_custom",
        "__lane_window_host__",
      ]) {
        calls.length = 0;
        await expect(
          driver.open(null, {
            name: "lane-bad-parent",
            cwd: "/work",
            mode,
            parentSession: badParent,
            focus: false,
            windows: [{ panes: [{ argv: ["node", "-v"], agent: true }] }],
          }),
        ).rejects.toThrow(LaneError);
        expect(calls).toEqual([]);
      }
    }
  });

  test("open window mode recovers from session_exists TOCTOU race and keeps createdNewSession=false", async () => {
    {
      let listCount = 0;
      const { transport, calls } = createFakeTransport({
        call(_h, verb, params) {
          if (verb === "list-sessions") {
            listCount += 1;
            return { sessions: listCount === 1 ? [] : [{ name: "race-parent" }] };
          }
          if (verb === "new-session") {
            throw rpcError("session_exists", `session "${params.name}" already exists`);
          }
          if (verb === "list-workspaces") {
            return { current_workspace: 1, workspaces: [{ workspace: 1, window_count: 1, name: "other" }] };
          }
          if (verb === "new-window") {
            return { window_id: "w-race-ok", workspace: params.workspace };
          }
          return {};
        },
      });
      const driver = createDriver({ transport, env: {}, hostOsByHost: { local: "macos" } });
      const ref = await driver.open(null, {
        name: "lane-race-ok",
        cwd: "/work",
        mode: "window",
        parentSession: "race-parent",
        focus: false,
        windows: [{ panes: [{ argv: ["node", "-v"], agent: true }] }],
      });
      const decoded = decodeRef(ref);
      expect(decoded.kind).toBe("window");
      expect(decoded.session).toBe("race-parent");
      expect(decoded.windowId).toBe("w-race-ok");
      expect(listCount).toBe(2);
      expect(calls.some((c) => c.verb === "kill-session")).toBe(false);
    }

    {
      let listCount = 0;
      const { transport, calls } = createFakeTransport({
        call(_h, verb, params) {
          if (verb === "list-sessions") {
            listCount += 1;
            return { sessions: listCount === 1 ? [] : [{ name: "race-shared" }] };
          }
          if (verb === "new-session") {
            throw rpcError("session_exists", `session "${params.name}" already exists`);
          }
          if (verb === "list-workspaces") {
            return { current_workspace: 1, workspaces: [{ workspace: 1, window_count: 0, name: "" }] };
          }
          if (verb === "new-window") {
            return { window_id: "w-race-pane1", workspace: params.workspace };
          }
          if (verb === "split-window") {
            throw rpcError("split_failed", "split boom");
          }
          return {};
        },
      });
      const driver = createDriver({ transport, env: {}, hostOsByHost: { local: "macos" } });
      await expect(
        driver.open(null, {
          name: "lane-race-split-fail",
          cwd: "/work",
          mode: "window",
          parentSession: "race-shared",
          focus: false,
          windows: [{ panes: [{ argv: ["node", "-v"], agent: true }, { argv: ["node", "-v"], split: "horizontal" }] }],
        }),
      ).rejects.toThrow(LaneError);
      expect(calls.some((c) => c.verb === "kill-session")).toBe(false);
      expect(calls).toContainEqual(
        expect.objectContaining({
          verb: "close-window",
          params: { session: "race-shared", window: "w-race-pane1" },
        }),
      );
      expect(calls).toContainEqual(
        expect.objectContaining({
          verb: "set-workspace-name",
          params: { session: "race-shared", workspace: 1, name: "" },
        }),
      );
    }
  });

  test("open window mode recovers from session_not_found reverse TOCTOU race on new-window", async () => {
    let sessionAlive = true;
    let newWindowAttempts = 0;
    const { transport, calls } = createFakeTransport({
      call(_h, verb, params) {
        if (verb === "list-sessions") {
          return { sessions: sessionAlive ? [{ name: "vanishing-parent" }] : [] };
        }
        if (verb === "new-session") {
          sessionAlive = true;
          return { session: params.name };
        }
        if (verb === "list-workspaces") {
          return { current_workspace: 1, workspaces: [{ workspace: 1, window_count: 0, name: "" }] };
        }
        if (verb === "new-window") {
          newWindowAttempts += 1;
          if (newWindowAttempts === 1) {
            sessionAlive = false;
            throw rpcError("session_not_found", `session "${params.session}" not found`);
          }
          return { window_id: "w-revived", workspace: params.workspace };
        }
        return {};
      },
    });

    const driver = createDriver({ transport, env: {}, hostOsByHost: { local: "macos" } });
    const ref = await driver.open(null, {
      name: "lane-vanish-recover",
      cwd: "/work",
      mode: "window",
      parentSession: "vanishing-parent",
      focus: false,
      windows: [{ panes: [{ argv: ["node", "-v"], agent: true }] }],
    });
    const decoded = decodeRef(ref);
    expect(decoded.session).toBe("vanishing-parent");
    expect(decoded.windowId).toBe("w-revived");
    expect(newWindowAttempts).toBe(2);
    expect(calls.filter((c) => c.verb === "new-session").length).toBe(1);
    expect(calls.some((c) => c.verb === "kill-session")).toBe(false);
    expect(calls.some((c) => c.verb === "close-window")).toBe(false);
  });

  test("failed window open removes only its own empty parent session", async () => {
    for (const scenario of ["empty", "existing", "sibling", "replacement", "attached"]) {
      const name = "451-rollback-parent";
      let parentId = scenario === "existing" ? "existing-id" : null;
      const windows = new Set();
      const { transport } = createFakeTransport({
        call(_host, verb, params) {
          if (verb === "list-sessions") {
            return { sessions: parentId ? [{
              name, id: parentId, window_count: windows.size, attached: scenario === "attached",
            }] : [] };
          }
          if (verb === "new-session") {
            parentId = "created-id";
            return { session: name, session_id: parentId };
          }
          if (verb === "list-workspaces") return { workspaces: [] };
          if (verb === "new-window") {
            windows.add("owned");
            return { window_id: "owned" };
          }
          if (verb === "split-window") throw rpcError("split_failed", "split failed");
          if (verb === "close-window") {
            windows.delete(params.window);
            if (scenario === "sibling") windows.add("sibling");
            if (scenario === "replacement") parentId = "replacement-id";
          }
          if (verb === "kill-session") {
            expect(params.session).toBe(name);
            parentId = null;
            windows.clear();
          }
          return {};
        },
      });
      const driver = createDriver({ transport, env: {} });
      await expect(driver.open(null, {
        name: "451-rollback", cwd: "/work", mode: "window", parentSession: name,
        windows: [{ panes: [{}, { split: "horizontal" }] }],
      })).rejects.toThrow(/split failed/);
      expect(parentId === null, scenario).toBe(scenario === "empty");
      expect([...windows], scenario).toEqual(scenario === "sibling" ? ["sibling"] : []);
    }
  });

  test("open rolls back partial failures: window mode closes only its own panes without kill-session (preserving concurrent siblings), session mode kills its session", async () => {
    const windowScenarios = [
      { label: "window createdNewSession + split-window failure", existing: false, failVerb: "split-window", focus: false },
      { label: "window createdNewSession + non-needs_client switch-session failure", existing: false, failVerb: "switch-session", focus: true },
      { label: "window reused parentSession + split-window failure", existing: true, failVerb: "split-window", focus: false },
      { label: "window reused parentSession + non-needs_client switch-session failure", existing: true, failVerb: "switch-session", focus: true },
    ];

    for (const sc of windowScenarios) {
      let winSeq = 0;
      const liveWindows = new Set(sc.existing ? ["w-sibling"] : []);
      let parentExists = sc.existing;
      const { transport, calls } = createFakeTransport({
        call(_h, verb, params) {
          if (verb === "list-sessions") {
            return { sessions: parentExists ? [{ name: "rollback-parent" }] : [] };
          }
          if (verb === "new-session") {
            parentExists = true;
            liveWindows.add("w-concurrent-sibling");
            return { session: params.name };
          }
          if (verb === "list-workspaces") {
            const ownAlive = [...liveWindows].some((id) => id.startsWith("w-rb-"));
            return {
              current_workspace: 1,
              workspaces: [{ workspace: 1, window_count: ownAlive ? 1 : 0, name: ownAlive ? "lane-rb" : "" }],
            };
          }
          if (verb === "new-window") {
            const wid = `w-rb-${++winSeq}`;
            liveWindows.add(wid);
            return { window_id: wid, workspace: params.workspace };
          }
          if (verb === "split-window") {
            if (sc.failVerb === "split-window") throw rpcError("split_failed", "boom");
            const wid = `w-rb-${++winSeq}`;
            liveWindows.add(wid);
            return { window_id: wid, workspace: 1 };
          }
          if (verb === "switch-session" && sc.failVerb === "switch-session") {
            throw rpcError("internal_error", "switch boom");
          }
          if (verb === "close-window") {
            liveWindows.delete(params.window);
            return {};
          }
          if (verb === "kill-session") {
            parentExists = false;
            liveWindows.clear();
            return {};
          }
          return {};
        },
      });

      const driver = createDriver({ transport, env: {}, hostOsByHost: { local: "macos" } });
      await expect(
        driver.open(null, {
          name: "lane-rb",
          cwd: "/work",
          mode: "window",
          parentSession: "rollback-parent",
          focus: sc.focus,
          windows: [
            {
              panes: [
                { argv: ["node", "-v"], agent: true },
                { argv: ["node", "-v"], split: "horizontal" },
              ],
            },
          ],
        }),
        sc.label,
      ).rejects.toThrow(LaneError);

      expect(calls.some((c) => c.verb === "kill-session"), sc.label).toBe(false);
      expect(parentExists, sc.label).toBe(true);
      expect(liveWindows.has(sc.existing ? "w-sibling" : "w-concurrent-sibling"), sc.label).toBe(true);
      expect(liveWindows.has("w-rb-1"), sc.label).toBe(false);
      expect(calls, sc.label).toContainEqual(
        expect.objectContaining({
          verb: "close-window",
          params: { session: "rollback-parent", window: "w-rb-1" },
        }),
      );
      if (sc.failVerb === "switch-session") {
        expect(liveWindows.has("w-rb-2"), sc.label).toBe(false);
        expect(calls, sc.label).toContainEqual(
          expect.objectContaining({
            verb: "close-window",
            params: { session: "rollback-parent", window: "w-rb-2" },
          }),
        );
      }
      expect(calls, sc.label).toContainEqual(
        expect.objectContaining({
          verb: "set-workspace-name",
          params: { session: "rollback-parent", workspace: 1, name: "" },
        }),
      );
    }

    {
      const { transport, calls } = createFakeTransport({
        call(_h, verb, params) {
          if (verb === "new-session") return { session: params.name };
          if (verb === "new-window") return { window_id: "w-sess-1", workspace: params.workspace };
          if (verb === "split-window") throw rpcError("split_failed", "boom");
          return {};
        },
      });
      const driver = createDriver({ transport, env: {}, hostOsByHost: { local: "macos" } });
      await expect(
        driver.open(null, {
          name: "lane-sess-rb",
          cwd: "/work",
          mode: "session",
          focus: false,
          windows: [
            {
              panes: [
                { argv: ["node", "-v"], agent: true },
                { argv: ["node", "-v"], split: "horizontal" },
              ],
            },
          ],
        }),
      ).rejects.toThrow(LaneError);
      expect(calls).toContainEqual(
        expect.objectContaining({
          verb: "kill-session",
          params: { session: "lane-sess-rb" },
        }),
      );
      expect(calls.some((c) => c.verb === "close-window")).toBe(false);
    }
  });

  test("split closes only the new pane when shell startup times out", async () => {
    const { transport, calls } = createFakeTransport({
      call(_host, verb) {
        if (verb === "split-window") return { window_id: "child" };
        if (verb === "list-windows") return { shell: "zsh" };
        if (verb === "get-window") return { at_prompt: true };
        return {};
      },
    });
    const driver = createDriver({ transport, env: {}, hostOsByHost: { local: "linux" }, timings: { readyTimeoutMs: 100 } });
    const parent = encodeRef({ v: 1, kind: "window", host: null, session: "451-parent", windowId: "parent", workspace: 1 });
    await expect(driver.split(parent, { cwd: "/work", run: "echo child" })).rejects.toThrow(/child/i);
    expect(calls.filter(({ verb }) => verb === "close-window" || verb === "kill-session").map(({ params }) => params))
      .toEqual([{ session: "451-parent", window: "child" }]);
    expect(calls.some(({ params }) => params.text === "echo child")).toBe(false);
  });

  test("split returns kind:'pane' ref with argv/run support and respects direction/ratio", async () => {
    const { transport, calls } = createPromptTransport({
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

  test("status builds stateless observations per reply (Rule 2), handles shell exit, ConPTY, unreported, and unreachable", async () => {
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
    expect(obs2?.changedAt).toBe("2025-10-09T08:53:30.000Z");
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
        if (verb === "list-windows") return { windows: [{ window_id: "w1", workspace: 1 }] };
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
    expect(subs[0].params.session).toBeUndefined();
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

    alive = false;
    subs[0].emitEvent({ type: "window-closed", session: "main", window: "w1" });
    await p1;
    expect(seen.at(-1)).toBeNull();
    expect(seen.filter((x) => x === null).length).toBe(1);
    expect(subs[0].closed).toBe(true);
    alive = true;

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
      paneIds: ["w-a1", "w-a2"],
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
    const uploadedScripts = [];
    let uploadPath = "";
    const occupiedWorkspaces = Array.from({ length: 9 }, (_, i) => ({
      workspace: i + 1,
      window_count: 1,
      name: `ws-${i + 1}`,
    }));
    const { transport, calls } = createFakeTransport({
      cli(args) {
        if (args[0] === "cp") {
          uploadPath = args[4];
          uploadedScripts.push(readFileSync(uploadPath, "utf8"));
        }
        return { code: 0, stdout: "", stderr: "" };
      },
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
    const remote = calls.find((c) => c.host === "linux-box" && c.verb === "new-window");
    expect(remote.params.session).toBe("def-sess");
    expect(remote.params.command).toBeUndefined();
    expect(uploadedScripts.join("\n")).toContain("export FOO='bar baz'");
    expect(await Bun.file(uploadPath).exists()).toBe(false);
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
        if (verb === "list-windows") return { windows: [{ window_id: "w1", workspace: 1 }] };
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
    alive = false;
    subs[1].emitEvent({ type: "session-closed", session: "main" });
    await pSess;
    expect(seenSessClosed.at(-1)).toBeNull();

    alive = true;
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
    let closed = false;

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
          } else if (msg.verb === "list-sessions") {
            socket.write(`${JSON.stringify({ id: msg.id, result: { sessions: closed ? [] : [{ name: "s1" }] } })}\n`);
          } else if (msg.verb === "list-windows") {
            socket.write(
              `${JSON.stringify({ id: msg.id, result: { windows: closed ? [] : [{ window_id: "w1", workspace: 1 }] } })}\n`,
            );
          } else if (msg.verb === "subscribe") {
            closed = true;
            socket.write(
              `${JSON.stringify({ id: msg.id, result: { boot_id: "mock-boot", seq: 1 } })}\n` +
                `${JSON.stringify({ type: "window-closed", session: "s1", window: "w1" })}\n`,
            );
          } else if (msg.verb === "get-agent-state") {
            if (closed) {
              socket.write(`${JSON.stringify({ id: msg.id, error: { code: "window_not_found", message: "gone" } })}\n`);
            } else {
              socket.write(`${JSON.stringify({ id: msg.id, result: { state: "working", agent_state_at: 1_760_000_000_000_000_000, evidence_age_ms: 0 } })}\n`);
            }
          } else if (msg.verb === "get-window") {
            if (closed) {
              socket.write(`${JSON.stringify({ id: msg.id, error: { code: "window_not_found", message: "gone" } })}\n`);
            } else {
              socket.write(`${JSON.stringify({ id: msg.id, result: { window_id: "w1", title: "Mock" } })}\n`);
            }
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

  test("exec/remote argv with '=', stripped PATH, zoom+focus, tcsh quoting, and default watch poll >= 2s", async () => {
    const expectedShExec = 'if (PATH=/dev/null exec -- /bin/sh -c :) 2>/dev/null; then exec -- "$@"; else exec "$@"; fi';
    const eqLine = buildExecLine("linux", ["/tmp/no-such-dir=1/tool.sh", "echo", "HIJACKED_EXEC"], { FOO: "bar" });
    expect(eqLine).toBe(`env FOO='bar' /bin/sh -c '${expectedShExec}' _ '/tmp/no-such-dir=1/tool.sh' 'echo' 'HIJACKED_EXEC'`);
    expect(buildExecLine("linux", ["/usr/bin/printenv", "PPID"], { PPID: "42" })).toBe(
      "env PPID='42' '/usr/bin/printenv' 'PPID'",
    );

    if (process.platform !== "win32") {
      const shRes = spawnSync("/bin/sh", ["-c", eqLine], { encoding: "utf8" });
      expect(shRes.status).not.toBe(0);
      expect(shRes.stdout).not.toContain("HIJACKED_EXEC");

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
        }
      } finally {
        await rm(tmpEqDir, { recursive: true, force: true });
      }
    }

    const remoteEq = createFakeTransport({
      call(_host, verb, params) {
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
    expect(remoteEq.calls.find((c) => c.verb === "new-window")?.params.command).toEqual([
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
    expect(remoteEq.calls.find((c) => c.verb === "split-window")?.params.command).toEqual([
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

    expect(wrapForNonPosixShell("echo 'hello!world'", "/bin/tcsh")).toBe("sh -c 'echo '\\''hello'\\!'world'\\'''");
    expect(wrapForNonPosixShell("echo line1\necho line2", "csh")).toBe("sh -c 'echo line1\\\necho line2'");

    const recordedIntervals = [];
    const origSetInterval = globalThis.setInterval;
    globalThis.setInterval = (fn, ms, ...rest) => {
      recordedIntervals.push(ms);
      return origSetInterval(fn, ms, ...rest);
    };
    try {
      const pollSim = createFakeTransport({
        call(_host, verb) {
          if (verb === "list-windows") return { windows: [{ window_id: "w-poll", workspace: 1 }] };
          if (verb === "get-agent-state") {
            return { state: "working", agent_state_at: 1_760_000_005_000_000_000, evidence_age_ms: 50 };
          }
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

  test("watch livenessTimer keeps Node alive until window closes and clears without leaking", () => {
    const tuiosModuleUrl = new URL(
      "../plugins/pstack/skills/lane/scripts/lib/drivers/tuios.mjs",
      import.meta.url,
    ).href;
    const laneModuleUrl = new URL(
      "../plugins/pstack/skills/lane/scripts/lane.mjs",
      import.meta.url,
    ).href;
    const probeScript = [
      `import { createDriver, encodeRef } from ${JSON.stringify(tuiosModuleUrl)};`,
      `import { runLauncher } from ${JSON.stringify(laneModuleUrl)};`,
      "let statePolls = 0;",
      "const events = [];",
      "const driver = createDriver({",
      "  env: {},",
      "  timings: { watchLivenessPollMs: 40 },",
      "  transport: {",
      "    async call(_host, verb) {",
      "      if (verb === 'list-windows') return { windows: [{ window_id: 'w-watch', workspace: 1 }] };",
      "      if (verb === 'get-agent-state') {",
      "        statePolls += 1;",
      "        if (statePolls === 1) {",
      "          return { state: 'working', agent_state_at: 1_760_000_005_000_000_000, evidence_age_ms: 50 };",
      "        }",
      "        const err = new Error('not_found: window not found');",
      "        err.rpcCode = 'not_found';",
      "        throw err;",
      "      }",
      "      if (verb === 'get-window') return { window_id: 'w-watch', title: 'agent', at_prompt: false };",
      "      if (verb === 'explain-agent-detect') return { process: { comm: 'claude' } };",
      "      return {};",
      "    },",
      "    async cli() { return { code: 0, stdout: '', stderr: '', timedOut: false }; },",
      "    async subscribe() {",
      "      return { ack: { boot_id: 'b1', seq: 1 }, onEvent() {}, onClose() {}, close() {} };",
      "    },",
      "  },",
      "});",
      "const ref = encodeRef({ v: 1, kind: 'window', host: null, session: 'main', windowId: 'w-watch', workspace: 1 });",
      "await runLauncher(['watch'], {}, {",
      "  run: async () => {",
      "    await driver.watch(ref, (obs) => {",
      "      events.push(obs === null ? 'null' : obs.state);",
      "    });",
      "    process.stdout.write(`POLLS=${statePolls} EVENTS=${events.join(',')}\\n`);",
      "    return 0;",
      "  },",
      "});",
    ].join("\n");

    const res = spawnSync("node", ["--input-type=module", "-e", probeScript], {
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe("POLLS=2 EVENTS=working,null");
  });

  test("default transport socket and cli timeout timers clear cleanly without holding Node open", () => {
    const tuiosModuleUrl = new URL(
      "../plugins/pstack/skills/lane/scripts/lib/drivers/tuios.mjs",
      import.meta.url,
    ).href;
    const laneModuleUrl = new URL(
      "../plugins/pstack/skills/lane/scripts/lane.mjs",
      import.meta.url,
    ).href;
    const probeScript = [
      "import net from 'node:net';",
      "import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';",
      "import { tmpdir } from 'node:os';",
      "import { join } from 'node:path';",
      `import { createDriver } from ${JSON.stringify(tuiosModuleUrl)};`,
      `import { runLauncher } from ${JSON.stringify(laneModuleUrl)};`,
      "const dir = mkdtempSync(join(tmpdir(), 'tuios-timer-'));",
      "const sockPath = join(dir, 's.sock');",
      "const fakeBin = join(dir, 'fake-tuios');",
      "writeFileSync(fakeBin, `#!/bin/sh\\nprintf '%s\\n' '${JSON.stringify({ daemon: { socket: sockPath } })}'\\n`);",
      "chmodSync(fakeBin, 0o755);",
      "const server = net.createServer((sock) => {",
      "  let buf = '';",
      "  sock.setEncoding('utf8');",
      "  sock.on('data', (chunk) => {",
      "    buf += chunk;",
      "    if (buf.includes('\\n')) {",
      "      sock.end(JSON.stringify({ result: { os: 'linux', sessions: [{ name: 'main' }] } }) + '\\n');",
      "    }",
      "  });",
      "});",
      "await new Promise((resolve) => server.listen(sockPath, resolve));",
      "try {",
      "  const driver = createDriver({",
      "    tuiosBin: fakeBin,",
      "    env: {},",
      "    timings: { commandTimeoutMs: 30_000 },",
      "  });",
      "  await runLauncher(['find'], {}, {",
      "    run: async () => {",
      "      const avail = await driver.available(null);",
      "      const found = await driver.find(null, 'main');",
      "      process.stdout.write(`AVAIL=${avail} FOUND=${found !== null}\\n`);",
      "      return 0;",
      "    },",
      "  });",
      "} finally {",
      "  await new Promise((resolve) => server.close(resolve));",
      "  rmSync(dir, { recursive: true, force: true });",
      "}",
    ].join("\n");

    const res = spawnSync("node", ["--input-type=module", "-e", probeScript], {
      encoding: "utf8",
      timeout: 5_000,
    });
    expect(res.error).toBeUndefined();
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe("AVAIL=true FOUND=true");
  });

  test.skipIf(!testBash)("a queued startup retry cannot become input to the user's command", async () => {
    const dir = await mkdtemp(join(tmpdir(), "451-queued-"));
    const shell = spawn(/** @type {string} */ (testBash), ["--noprofile", "--norc"], { cwd: dir, stdio: ["pipe", "ignore", "ignore"] });
    const exited = new Promise((resolve) => shell.once("close", resolve));
    const queued = [];
    let line = "";
    let deliveryStarted = false;
    const { transport } = createFakeTransport({
      call(_host, verb, params) {
        if (verb === "new-window") return { window_id: "queued" };
        if (verb === "list-windows") return { shell: "bash" };
        if (verb === "get-window") return { at_prompt: true };
        if (verb === "send-text") line = params.text;
        if ((verb === "send-text" && params.submit) || (verb === "send-keys" && params.keys === "Enter")) {
          queued.push(line);
          if (queued.length >= 2 || deliveryStarted) {
            deliveryStarted = true;
            shell.stdin.write(queued.splice(0).join("\n") + "\n");
          }
        }
        return {};
      },
    });
    try {
      await createDriver({ transport, env: {}, timings: { readyTimeoutMs: 3000 } }).open(null, {
        name: "451-queued", cwd: dir, mode: "session",
        windows: [{ panes: [{ run: 'IFS= read -r answer; echo "$answer" >> received' }] }],
      });
      shell.stdin.end("caller input\n");
      await exited;
      expect(await Bun.file(join(dir, "received")).text()).toBe("caller input\n");
    } finally {
      shell.kill();
      await exited;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(!testBash)("startup retries a lost submission and tolerates replay", async () => {
    const dir = await mkdtemp(join(tmpdir(), "451-retry-"));
    const starts = join(dir, "starts");
    let submissions = 0;
    let typedLine;
    const { transport } = createPromptTransport({
      call(_host, verb, params) {
        if (verb === "new-window") return { window_id: "retry" };
        if (verb === "list-windows") return { shell: "dash" };
        if (verb === "get-window") return { at_prompt: true };
        if (verb === "send-text") typedLine = params.text;
        return {};
      },
    }, (line) => {
      if (++submissions > 1) spawn(/** @type {string} */ (testBash), ["-c", line], { stdio: "ignore" });
    });
    const driver = createDriver({ transport, env: {}, timings: { readyTimeoutMs: 3000 } });
    try {
      await driver.open(null, {
        name: "451-retry", cwd: dir, mode: "session",
        windows: [{ panes: [{ run: `echo ran >> '${starts}'` }] }],
      });
      expect(submissions).toBeGreaterThan(1);
      spawnSync("/bin/sh", ["-c", typedLine]);
      const deadline = Date.now() + 1000;
      while (!(await Bun.file(starts).exists()) && Date.now() < deadline) await Bun.sleep(10);
      expect(await Bun.file(starts).text()).toBe("ran\n");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("tuios driver Overseer Ruling 2 stateless rules (Rules 1-6)", () => {
  function createStatefulDaemonMock() {
    /** @type {Map<string, { windows: Map<string, { workspace: number, custom_name: string, title: string, state: string, stateAtNs: number, evidenceAgeMs: number | null, comm: string }> }>} */
    const sessions = new Map();
    let seq = 0;

    const fake = createFakeTransport({
      call(_host, verb, params) {
        if (verb === "list-sessions") {
          return { sessions: [...sessions.keys()].map((name) => ({ name })) };
        }
        if (verb === "new-session") {
          if (sessions.has(params.name)) throw rpcError("already_exists", "session exists");
          sessions.set(params.name, { windows: new Map() });
          return { session: params.name };
        }
        if (verb === "new-window") {
          const s = sessions.get(params.session);
          if (!s) throw rpcError("session_not_found", "no session");
          const id = `pane-${++seq}`;
          s.windows.set(id, {
            workspace: params.workspace ?? 1,
            custom_name: params.name ?? "",
            title: params.name ?? `Terminal ${id}`,
            state: "working",
            stateAtNs: 1_760_000_000_000_000_000,
            evidenceAgeMs: 100,
            comm: "claude",
          });
          return { window_id: id, workspace: params.workspace ?? 1 };
        }
        if (verb === "list-windows") {
          const s = sessions.get(params.session);
          if (!s) throw rpcError("session_not_found", "no session");
          return {
            shell: "zsh",
            windows: [...s.windows.entries()].map(([id, w]) => ({
              window_id: id,
              workspace: w.workspace,
              custom_name: w.custom_name,
              title: w.title,
            })),
          };
        }
        if (verb === "list-workspaces") {
          const s = sessions.get(params.session);
          if (!s) throw rpcError("session_not_found", "no session");
          return { current_workspace: 1, workspaces: [] };
        }
        if (verb === "get-window") {
          const s = sessions.get(params.session);
          const w = s?.windows.get(params.window);
          if (!w) throw rpcError("window_not_found", "gone");
          return { window_id: params.window, workspace: w.workspace, custom_name: w.custom_name, title: w.title, at_prompt: false };
        }
        if (verb === "get-agent-state") {
          const s = sessions.get(params.session);
          const w = s?.windows.get(params.window);
          if (!w) throw rpcError("window_not_found", "gone");
          return { state: w.state, agent_state_at: w.stateAtNs, evidence_age_ms: w.evidenceAgeMs };
        }
        if (verb === "explain-agent-detect") {
          const s = sessions.get(params.session);
          const w = s?.windows.get(params.window);
          if (!w) throw rpcError("window_not_found", "gone");
          return { process: { comm: w.comm } };
        }
        if (verb === "rename-session") {
          const s = sessions.get(params.session);
          if (!s) throw rpcError("session_not_found", "no session");
          sessions.delete(params.session);
          sessions.set(params.name, s);
          return {};
        }
        if (verb === "focus-window") {
          const s = sessions.get(params.session);
          if (!s || !s.windows.has(params.window)) throw rpcError("window_not_found", "gone");
          return {};
        }
        if (verb === "switch-session") {
          throw rpcError("needs_client", "detached");
        }
        if (verb === "kill-session") {
          if (!sessions.has(params.session)) throw rpcError("session_not_found", "no session");
          sessions.delete(params.session);
          return {};
        }
        return {};
      },
    });

    return { ...fake, sessions };
  }

  test("Rule 1: fresh createDriver() per call succeeds across open, status, rename, alive, isCurrent, close", async () => {
    const mock = createStatefulDaemonMock();
    const fresh = (env = {}) => createDriver({ transport: mock.transport, env });

    const ref = await fresh().open(null, {
      name: "stateless-1",
      cwd: "/repo",
      mode: "session",
      focus: false,
      windows: [{ panes: [{ agent: true }] }],
    });
    const decoded = decodeRef(ref);
    expect(decoded.paneIds).toEqual([decoded.windowId]);

    const obs1 = await fresh().status(ref);
    assertObservationInvariants(obs1);
    expect(obs1?.state).toBe("working");

    await fresh().rename(ref, "stateless-renamed");
    expect(await fresh().alive(ref)).toBe(true);
    expect(await fresh({ TUIOS_ENV: "1", TUIOS_PANE_ID: decoded.windowId }).isCurrent(ref)).toBe(true);
    const obs2 = await fresh().status(ref);
    assertObservationInvariants(obs2);
    expect(obs2?.state).toBe("working");

    await fresh().close(ref);
    expect(await fresh().alive(ref)).toBe(false);
    expect(await fresh().status(ref)).toBeNull();
  });

  test("Rule 2: buildObservation table covers all tuios states, timestamps, shell detection, metadata, and invariants", () => {
    const T_NS = 1_760_000_000_500_000_000;
    const T_ISO = "2025-10-09T08:53:20.000Z";
    const HOST_NOW_MS = 1_760_000_005_900;
    const HOST_NOW_ISO = "2025-10-09T08:53:25.000Z";

    const rows = [
      {
        label: "working with evidence_age_ms",
        input: {
          stateRes: { state: "working", agent_state_at: T_NS, evidence_age_ms: 2_000 },
          win: { title: "Pane Title", at_prompt: false },
          detect: { process: { comm: "claude" } },
          hostNowMs: HOST_NOW_MS,
        },
        expected: { state: "working", changedAt: T_ISO, activeAt: T_ISO, now: "2025-10-09T08:53:22.000Z", title: "Pane Title", app: "claude" },
      },
      {
        label: "needs_input -> blocked",
        input: {
          stateRes: { state: "needs_input", agent_state_at: T_NS, evidence_age_ms: 0 },
          win: { display_name: "Disp" },
          detect: { process: { argv0: "/opt/bin/codex" } },
          hostNowMs: HOST_NOW_MS,
        },
        expected: { state: "blocked", changedAt: T_ISO, activeAt: T_ISO, now: T_ISO, title: "Disp", app: "codex" },
      },
      {
        label: "done",
        input: {
          stateRes: { state: "done", agent_state_at: T_NS, evidence_age_ms: 1_500 },
          win: { custom_name: "Custom" },
          detect: { process: { exe: "/usr/bin/pi" } },
          hostNowMs: HOST_NOW_MS,
        },
        expected: { state: "done", changedAt: T_ISO, activeAt: T_ISO, now: "2025-10-09T08:53:22.000Z", title: "Custom", app: "pi" },
      },
      {
        label: "errored -> error",
        input: {
          stateRes: { state: "errored", agent_state_at: T_NS, evidence_age_ms: null },
          win: {},
          detect: null,
          hostNowMs: HOST_NOW_MS,
        },
        expected: { state: "error", changedAt: T_ISO, activeAt: T_ISO, now: HOST_NOW_ISO },
      },
      {
        label: "idle with hostNowMs earlier than stateAtMs floors now to stateAtMs",
        input: {
          stateRes: { state: "idle", agent_state_at: T_NS, evidence_age_ms: null },
          win: {},
          detect: null,
          hostNowMs: 1_759_999_990_000,
        },
        expected: { state: "idle", changedAt: T_ISO, activeAt: T_ISO, now: T_ISO },
      },
      {
        label: "unknown with timestamp",
        input: {
          stateRes: { state: "unknown", agent_state_at: T_NS, evidence_age_ms: 500 },
          win: {},
          detect: null,
          hostNowMs: HOST_NOW_MS,
        },
        expected: { state: "unknown", changedAt: T_ISO, activeAt: T_ISO, now: "2025-10-09T08:53:21.000Z" },
      },
      {
        label: "limit_reached -> unknown",
        input: {
          stateRes: { state: "limit_reached", agent_state_at: T_NS, evidence_age_ms: 500 },
          win: {},
          detect: null,
          hostNowMs: HOST_NOW_MS,
        },
        expected: { state: "unknown", changedAt: T_ISO, activeAt: T_ISO, now: "2025-10-09T08:53:21.000Z" },
      },
      {
        label: "none -> unknown with null timestamps",
        input: {
          stateRes: { state: "none", agent_state_at: T_NS, evidence_age_ms: 1_000 },
          win: { title: "IdlePane" },
          detect: { process: { comm: "node" } },
          hostNowMs: HOST_NOW_MS,
        },
        expected: { state: "unknown", changedAt: null, activeAt: null, now: "2025-10-09T08:53:21.000Z", title: "IdlePane", app: "node" },
      },
      {
        label: "zero agent_state_at -> unknown with null timestamps and hostNowMs",
        input: {
          stateRes: { state: "working", agent_state_at: 0, evidence_age_ms: null },
          win: {},
          detect: null,
          hostNowMs: HOST_NOW_MS,
        },
        expected: { state: "unknown", changedAt: null, activeAt: null, now: HOST_NOW_ISO },
      },
      {
        label: "isAtShell via POSIX shell comm -> null",
        input: {
          stateRes: { state: "working", agent_state_at: T_NS, evidence_age_ms: 100 },
          win: { title: "zsh", at_prompt: false },
          detect: { process: { comm: "zsh" } },
          hostNowMs: HOST_NOW_MS,
        },
        expected: null,
      },
      {
        label: "isAtShell via at_prompt: true (no proc) -> null",
        input: {
          stateRes: { state: "working", agent_state_at: T_NS, evidence_age_ms: 100 },
          win: { title: "pwsh", at_prompt: true },
          detect: { process: null, verdict: "" },
          hostNowMs: HOST_NOW_MS,
        },
        expected: null,
      },
      {
        label: "isAtShell via verdict (no proc) -> null",
        input: {
          stateRes: { state: "done", agent_state_at: T_NS, evidence_age_ms: 100 },
          win: { at_prompt: false },
          detect: { process: null, verdict: "Pane is at its shell prompt." },
          hostNowMs: HOST_NOW_MS,
        },
        expected: null,
      },
    ];

    for (const row of rows) {
      const obs = buildObservation(row.input);
      expect(obs, row.label).toEqual(row.expected);
      assertObservationInvariants(obs);
    }
  });

  test("Rule 3: watch treats events as wake-ups; bogus state/time payloads yield identical observations to accurate events", async () => {
    const runWatchWithEvents = async (events) => {
      let curState = { state: "working", agent_state_at: 1_760_000_000_000_000_000, evidence_age_ms: 100 };
      const { transport, subs } = createFakeTransport({
        call(_host, verb) {
          if (verb === "list-windows") return { windows: [{ window_id: "w-1", workspace: 1 }] };
          if (verb === "get-agent-state") return curState;
          if (verb === "get-window") return { window_id: "w-1", title: "Agent", at_prompt: false };
          if (verb === "explain-agent-detect") return { process: { comm: "claude" } };
          return {};
        },
      });
      const driver = createDriver({ transport, timings: { watchLivenessPollMs: 0 } });
      const ref = encodeRef({ v: 1, kind: "window", host: null, session: "main", windowId: "w-1", workspace: 1 });
      const seen = [];
      const ac = new AbortController();
      const p = driver.watch(ref, (obs) => seen.push(obs), ac.signal);
      await new Promise((r) => setTimeout(r, 15));

      curState = { state: "done", agent_state_at: 1_760_000_010_000_000_000, evidence_age_ms: 50 };
      subs[0].emitEvent(events[0]);
      await new Promise((r) => setTimeout(r, 15));

      curState = { state: "errored", agent_state_at: 1_760_000_020_000_000_000, evidence_age_ms: 50 };
      subs[0].emitEvent(events[1]);
      await new Promise((r) => setTimeout(r, 15));

      subs[0].emitEvent(events[2]);
      await new Promise((r) => setTimeout(r, 15));

      ac.abort();
      await p;
      return seen;
    };

    const accurate = await runWatchWithEvents([
      { type: "agent-state", session: "main", window: "w-1", state: "done", time: 1_760_000_010_000_000_000 },
      { type: "agent-state", session: "main", window: "w-other", state: "errored", time: 1_760_000_020_000_000_000 },
      { type: "agent-state", session: "main", window: "w-1", state: "errored", time: 1_760_000_020_000_000_000 },
    ]);

    const bogus = await runWatchWithEvents([
      { type: "agent-state", session: "totally-wrong", window: "w-1", state: "errored", time: 9_999_999_999_999_999_000 },
      { type: "agent-state", session: "main", window: "w-other", state: "idle", time: 1 },
      { type: "agent-state", session: "wrong-again", window: "w-1", state: "idle", time: 123_456 },
    ]);

    expect(bogus).toEqual(accurate);
    expect(accurate.map((o) => o?.state)).toEqual(["working", "done", "error"]);
  });

  test("Rule 4 (fake-transport): rename across fresh driver instances and old-name reuse never touches new lane", async () => {
    const mock = createStatefulDaemonMock();
    const driverA = createDriver({ transport: mock.transport, env: {} });
    const oldRef = await driverA.open(null, {
      name: "reuse-me",
      cwd: "/repo",
      mode: "session",
      focus: false,
      windows: [{ panes: [{ agent: true }] }],
    });
    const oldDecoded = decodeRef(oldRef);
    await driverA.rename(oldRef, "moved-away");

    const driverB = createDriver({
      transport: mock.transport,
      env: { TUIOS_ENV: "1", TUIOS_PANE_ID: oldDecoded.windowId },
    });
    expect(await driverB.alive(oldRef)).toBe(true);
    expect((await driverB.status(oldRef))?.state).toBe("working");
    expect(await driverB.isCurrent(oldRef)).toBe(true);

    const newRef = await createDriver({ transport: mock.transport, env: {} }).open(null, {
      name: "reuse-me",
      cwd: "/repo",
      mode: "session",
      focus: false,
      windows: [{ panes: [{ agent: true }] }],
    });
    const newDecoded = decodeRef(newRef);
    expect(newDecoded.windowId).not.toBe(oldDecoded.windowId);

    await createDriver({ transport: mock.transport, env: {} }).close(oldRef);
    expect(mock.sessions.has("moved-away")).toBe(false);
    expect(mock.sessions.has("reuse-me")).toBe(true);

    const freshDriver = (env = {}) => createDriver({ transport: mock.transport, env });
    expect(await freshDriver().status(oldRef)).toBeNull();
    expect(await freshDriver().alive(oldRef)).toBe(false);
    expect(await freshDriver({ TUIOS_ENV: "1", TUIOS_PANE_ID: newDecoded.windowId }).isCurrent(oldRef)).toBe(false);
    await expect(freshDriver().focus(oldRef)).rejects.toThrow(LaneError);
    await expect(freshDriver().rename(oldRef, "hijack")).rejects.toThrow(LaneError);
    await freshDriver().close(oldRef);

    expect(mock.sessions.has("reuse-me")).toBe(true);
    expect(await freshDriver().alive(newRef)).toBe(true);
    expect(await freshDriver({ TUIOS_ENV: "1", TUIOS_PANE_ID: newDecoded.windowId }).isCurrent(newRef)).toBe(true);
  });

  test("Rule 5: findInListing table enforces narrowest-match-first, skips __lane_* containers, and ignores title/display_name", () => {
    const listing = [
      {
        session: "__lane_window_host__",
        focusedWindowId: "w-host-1",
        windows: [
          { window_id: "w-host-1", custom_name: "win-alpha", display_name: "prog-title", title: "prog-title", workspace: 1 },
          { window_id: "w-host-2", name: "win-by-name", display_name: "only-display", title: "only-title", workspace: 2 },
        ],
        workspaces: [
          { workspace: 1, name: "win-alpha", focused_window_id: "w-host-1" },
          { workspace: 2, name: "ws-beta", focused_window_id: "w-host-2" },
        ],
      },
      {
        session: "shared-name",
        focusedWindowId: "w-shared-1",
        windows: [
          { window_id: "w-shared-1", custom_name: "shared-name", workspace: 1 },
          { window_id: "w-shared-2", custom_name: "", workspace: 2 },
        ],
        workspaces: [{ workspace: 1, name: "shared-name", focused_window_id: "w-shared-1" }],
      },
      {
        session: "sess-only",
        focusedWindowId: "w-so-2",
        windows: [
          { window_id: "w-so-1", custom_name: "other", workspace: 1 },
          { window_id: "w-so-2", custom_name: "", workspace: 1 },
        ],
        workspaces: [],
      },
    ];

    const cases = [
      {
        label: "exact window custom_name in __lane_window_host__",
        name: "win-alpha",
        expected: { kind: "window", session: "__lane_window_host__", windowId: "w-host-1", workspace: 1, paneIds: ["w-host-1"] },
      },
      {
        label: "exact window name",
        name: "win-by-name",
        expected: { kind: "window", session: "__lane_window_host__", windowId: "w-host-2", workspace: null, paneIds: ["w-host-2"] },
      },
      {
        label: "exact workspace name",
        name: "ws-beta",
        expected: { kind: "window", session: "__lane_window_host__", windowId: "w-host-2", workspace: 2, paneIds: ["w-host-2"] },
      },
      {
        label: "narrowest match first: window beats session of same name",
        name: "shared-name",
        expected: { kind: "window", session: "shared-name", windowId: "w-shared-1", workspace: 1, paneIds: ["w-shared-1"] },
      },
      {
        label: "session match includes all paneIds and focused windowId",
        name: "sess-only",
        expected: { kind: "session", session: "sess-only", windowId: "w-so-2", workspace: 1, paneIds: ["w-so-1", "w-so-2"] },
      },
      {
        label: "reserved __lane_* container session is skipped",
        name: "__lane_window_host__",
        expected: null,
      },
      {
        label: "program-set display_name is never matched",
        name: "only-display",
        expected: null,
      },
      {
        label: "program-set title is never matched",
        name: "only-title",
        expected: null,
      },
      {
        label: "program-set prog-title is never matched",
        name: "prog-title",
        expected: null,
      },
    ];

    for (const c of cases) {
      const ref = findInListing(null, c.name, listing);
      if (c.expected === null) {
        expect(ref, c.label).toBeNull();
      } else {
        expect(ref, c.label).not.toBeNull();
        expect(decodeRef(ref), c.label).toMatchObject(c.expected);
      }
    }
  });

  test("Rule 6: open refuses any name starting with __lane_ in both window and session modes", async () => {
    expect(isReservedContainerName("__lane_window_host__")).toBe(true);
    expect(isReservedContainerName("__lane_anything")).toBe(true);
    expect(isReservedContainerName("lane_ok")).toBe(false);

    const { transport, calls } = createFakeTransport({});
    const driver = createDriver({ transport, env: {} });

    for (const mode of /** @type {const} */ (["window", "session"])) {
      for (const badName of ["__lane_", "__lane_window_host__", "__lane_custom"]) {
        await expect(
          driver.open(null, {
            name: badName,
            cwd: "/repo",
            mode,
            focus: false,
            windows: [{ panes: [{ agent: true }] }],
          }),
        ).rejects.toThrow(LaneError);
      }
    }
    expect(calls).toEqual([]);
  });

  test("Rule 4 (Act-on 1): isCurrent checks strict pane membership for window and session refs", async () => {
    const { transport } = createFakeTransport({
      call(h, verb, params) {
        if (verb === "list-sessions") {
          return { sessions: [{ name: "shared-ws-sess" }, { name: "multi-sess" }] };
        }
        if (verb === "list-windows") {
          if (params.session === "shared-ws-sess") {
            return {
              windows: [
                { window_id: "w-lane-1", workspace: 2 },
                { window_id: "w-unrelated-same-ws", workspace: 2 },
              ],
            };
          }
          if (params.session === "multi-sess") {
            return {
              windows: [
                { window_id: "w-s1", workspace: 1 },
                { window_id: "w-s2", workspace: 1 },
                { window_id: "w-s-unrelated", workspace: 1 },
              ],
            };
          }
          throw rpcError("session_not_found", "not found");
        }
        return {};
      },
    });

    const winRef = encodeRef({
      v: 1,
      kind: "window",
      host: null,
      session: "shared-ws-sess",
      windowId: "w-lane-1",
      workspace: 2,
      paneIds: ["w-lane-1"],
    });
    const sessRef = encodeRef({
      v: 1,
      kind: "session",
      host: null,
      session: "multi-sess",
      windowId: "w-s1",
      workspace: 1,
      paneIds: ["w-s1", "w-s2"],
    });

    const inPane = (paneId) => createDriver({ transport, env: { TUIOS_ENV: "1", TUIOS_PANE_ID: paneId } });

    expect(await inPane("w-lane-1").isCurrent(winRef)).toBe(true);
    expect(await inPane("w-unrelated-same-ws").isCurrent(winRef)).toBe(false);

    expect(await inPane("w-s1").isCurrent(sessRef)).toBe(true);
    expect(await inPane("w-s2").isCurrent(sessRef)).toBe(true);
    expect(await inPane("w-s-unrelated").isCurrent(sessRef)).toBe(false);
  });

  test("Rule 4 + A5 (Act-on 2): 2-pane session stays alive and focusable when primary pane closes", async () => {
    /** @type {Map<string, Set<string>>} */
    const sessions = new Map();
    let seq = 0;
    const focusedCalls = [];
    const switchedCalls = [];

    const { transport } = createFakeTransport({
      call(_host, verb, params) {
        if (verb === "list-sessions") {
          return { sessions: [...sessions.keys()].map((name) => ({ name })) };
        }
        if (verb === "new-session") {
          sessions.set(params.name, new Set());
          return { session: params.name };
        }
        if (verb === "new-window" || verb === "split-window") {
          const wins = sessions.get(params.session);
          if (!wins) throw rpcError("session_not_found", "no session");
          const id = `pane-${++seq}`;
          wins.add(id);
          return { window_id: id, workspace: params.workspace ?? 1 };
        }
        if (verb === "list-windows") {
          const wins = sessions.get(params.session);
          if (!wins) throw rpcError("session_not_found", "no session");
          return {
            shell: "zsh",
            windows: [...wins].map((id) => ({ window_id: id, workspace: 1 })),
          };
        }
        if (verb === "list-workspaces") {
          return { current_workspace: 1, workspaces: [] };
        }
        if (verb === "close-window") {
          const wins = sessions.get(params.session);
          if (!wins || !wins.has(params.window)) throw rpcError("window_not_found", "gone");
          wins.delete(params.window);
          return {};
        }
        if (verb === "focus-window") {
          const wins = sessions.get(params.session);
          if (!wins || !wins.has(params.window)) throw rpcError("window_not_found", "gone");
          focusedCalls.push({ session: params.session, window: params.window });
          return {};
        }
        if (verb === "switch-session") {
          switchedCalls.push({ name: params.name });
          throw rpcError("needs_client", "detached");
        }
        return {};
      },
    });

    const driver = createDriver({ transport, env: {} });
    const ref = await driver.open(null, {
      name: "two-pane-sess",
      cwd: "/repo",
      mode: "session",
      focus: false,
      windows: [{ panes: [{ agent: true }, { split: "horizontal" }] }],
    });
    const decoded = decodeRef(ref);
    expect(decoded.kind).toBe("session");
    expect(decoded.paneIds?.length).toBe(2);
    const primaryId = decoded.windowId;
    const siblingId = decoded.paneIds?.find((id) => id !== primaryId);
    expect(siblingId).toBeTruthy();

    await transport.call(null, "close-window", { session: decoded.session, window: primaryId });

    expect(await driver.alive(ref)).toBe(true);
    await driver.focus(ref);
    expect(focusedCalls.at(-1)).toEqual({ session: decoded.session, window: siblingId });
    expect(switchedCalls.at(-1)).toEqual({ name: decoded.session });

    await transport.call(null, "close-window", { session: decoded.session, window: siblingId });

    expect(await driver.alive(ref)).toBe(false);
    await expect(driver.focus(ref)).rejects.toMatchObject({ kind: "notFound" });
  });

  test("Rule 3 (Act-on 3): watch onClose serializes with in-flight readStatus (max concurrency 1)", async () => {
    for (const goneAfterClose of [false, true]) {
      let inFlight = 0;
      let maxInFlight = 0;
      let stateCalls = 0;
      let alive = true;
      /** @type {(() => void) | null} */
      let releaseFirst = null;
      const firstStarted = new Promise((resolve) => {
        releaseFirst = resolve;
      });
      /** @type {(() => void) | null} */
      let unblockFirst = null;
      const firstGate = new Promise((resolve) => {
        unblockFirst = resolve;
      });

      const { transport, subs } = createFakeTransport({
        async call(h, verb) {
          if (verb === "list-windows") {
            return { windows: alive ? [{ window_id: "w-ser", title: "Agent" }] : [] };
          }
          if (verb === "list-sessions") {
            return { sessions: [{ name: "ser-sess" }] };
          }
          if (verb === "get-agent-state") {
            stateCalls += 1;
            inFlight += 1;
            if (inFlight > maxInFlight) maxInFlight = inFlight;
            try {
              if (stateCalls === 1) {
                releaseFirst?.();
                await firstGate;
              }
              if (!alive) throw rpcError("window_not_found", "gone");
              return { state: "working", agent_state_at: 1_760_000_000_000_000_000, evidence_age_ms: 50 };
            } finally {
              inFlight -= 1;
            }
          }
          if (verb === "get-window") {
            if (!alive) throw rpcError("window_not_found", "gone");
            return { window_id: "w-ser", title: "Agent" };
          }
          if (verb === "explain-agent-detect") {
            return { process: { comm: "claude" } };
          }
          return {};
        },
      });

      const driver = createDriver({ transport, env: {}, timings: { watchLivenessPollMs: 0 } });
      const ref = encodeRef({
        v: 1,
        kind: "window",
        host: null,
        session: "ser-sess",
        windowId: "w-ser",
        workspace: 1,
      });

      const seen = [];
      const ac = new AbortController();
      const watchP = driver.watch(ref, (obs) => seen.push(obs), ac.signal);

      await firstStarted;
      expect(inFlight).toBe(1);

      if (goneAfterClose) alive = false;
      subs[0].emitClose(new Error("eof"));

      await new Promise((r) => setTimeout(r, 20));
      expect(maxInFlight).toBe(1);
      expect(stateCalls).toBe(1);

      unblockFirst?.();

      if (goneAfterClose) {
        await watchP;
        expect(seen.at(-1)).toBeNull();
      } else {
        await expect(watchP).rejects.toThrow(LaneError);
        expect(stateCalls).toBe(2);
      }
      expect(maxInFlight).toBe(1);
    }
  });

  test("Rule 1 (Consider 1): remote non-unknown observation without evidence_age_ms ignores remoteClockOffsetCache", async () => {
    const localClockMs = Date.parse("2026-06-01T10:00:00.000Z");
    const stateAtMs = Date.parse("2026-06-01T09:59:50.000Z");
    let mode = "unknown";
    let execCount = 0;

    const { transport } = createFakeTransport({
      call(h, verb) {
        if (verb === "get-agent-state") {
          if (mode === "unknown") {
            return { state: "none", agent_state_at: 0, evidence_age_ms: null };
          }
          return { state: "working", agent_state_at: stateAtMs * 1e6, evidence_age_ms: null };
        }
        if (verb === "get-window") return { window_id: "w-clk", title: "Agent" };
        if (verb === "explain-agent-detect") return { process: { comm: "claude" } };
        if (verb === "exec") {
          execCount += 1;
          return {
            exit: 0,
            stdout: Buffer.from(`${Math.floor(Date.parse("2026-06-01T10:15:00.000Z") / 1000)}\n`).toString("base64"),
            stderr: "",
          };
        }
        return {};
      },
    });

    const ref = encodeRef({
      v: 1,
      kind: "window",
      host: "linux-box",
      session: "s",
      windowId: "w-clk",
      workspace: 1,
    });

    const warmDriver = createDriver({
      transport,
      env: {},
      now: () => new Date(localClockMs),
      hostOsByHost: { "linux-box": "linux" },
    });
    const coldDriver = createDriver({
      transport,
      env: {},
      now: () => new Date(localClockMs),
      hostOsByHost: { "linux-box": "linux" },
    });

    mode = "unknown";
    const unknownObs = await warmDriver.status(ref);
    expect(unknownObs?.now).toBe("2026-06-01T10:15:00.000Z");
    expect(execCount).toBe(1);

    mode = "working";
    const warmObs = await warmDriver.status(ref);
    const coldObs = await coldDriver.status(ref);
    assertObservationInvariants(warmObs);
    assertObservationInvariants(coldObs);
    expect(warmObs).toEqual(coldObs);
    expect(warmObs?.now).toBe("2026-06-01T10:00:00.000Z");
    expect(execCount).toBe(1);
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
      const prefix = `probe-247-${runId}-`;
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
          host: "probe-247-unreachable.invalid",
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
          async readParentSession(_driver, _host, ref) {
            const decoded = decodeRef(ref);
            const [sessRes, winRes] = await Promise.all([
              rawTuiosCall(sockPath, "list-sessions", {}),
              rawTuiosCall(sockPath, "list-windows", { session: decoded.session }),
            ]);
            const sessions = Array.isArray(sessRes?.sessions) ? sessRes.sessions : [];
            const matchedSession = sessions.find((s) => s?.name === decoded.session);
            expect(matchedSession).toBeTruthy();
            const windows = Array.isArray(winRes?.windows) ? winRes.windows : [];
            expect(windows.some((w) => (w?.window_id ?? w?.id) === decoded.windowId)).toBe(true);
            const strippedName = decoded.session.startsWith(prefix)
              ? decoded.session.slice(prefix.length)
              : decoded.session;
            return {
              name: strippedName,
              id: matchedSession?.id ?? matchedSession?.session_id ?? null,
            };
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
        expect(summary.passed).toBe(23);
        expect(summary.results.some((r) => r.name.includes("parentSession") && r.passed)).toBe(true);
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

  const liveRule4Title = localTuios.available
    ? "live tuios (Rules 1 & 4): fresh driver per call follows renamed session and old-name reuse never touches new lane"
    : `live tuios (Rules 1 & 4): rename & name reuse [skipped: ${localTuios.reason}]`;

  test.skipIf(!localTuios.available)(
    liveRule4Title,
    async () => {
      const sockPath = /** @type {string} */ (localTuios.socket);
      const runId = randomBytes(3).toString("hex");
      const prefix = `probe-62-r4-${runId}-`;
      const origName = `${prefix}orig`;
      const renamedName = `${prefix}moved`;

      const isolatedEnv = { ...process.env };
      delete isolatedEnv.TUIOS_PANE_ID;
      delete isolatedEnv.TUIOS_SESSION;
      delete isolatedEnv.TUIOS_ENV;
      isolatedEnv.TUIOS_SOCKET = sockPath;

      const freshDriver = (extraEnv = {}) => createDriver({ env: { ...isolatedEnv, ...extraEnv } });

      /** @type {string | null} */
      let oldRef = null;
      /** @type {string | null} */
      let newRef = null;
      try {
        const stayArgv = [process.execPath, "-e", "setTimeout(()=>process.exit(0),30000)"];

        const driverA = freshDriver();
        oldRef = await driverA.open(null, {
          name: origName,
          cwd: tmpdir(),
          mode: "session",
          focus: false,
          windows: [{ panes: [{ argv: stayArgv, agent: true }] }],
        });
        const oldDecoded = decodeRef(oldRef);
        expect(oldDecoded.paneIds).toEqual([oldDecoded.windowId]);

        await driverA.rename(oldRef, renamedName);

        expect(await freshDriver().alive(oldRef)).toBe(true);
        expect(await freshDriver({ TUIOS_ENV: "1", TUIOS_PANE_ID: oldDecoded.windowId }).isCurrent(oldRef)).toBe(true);
        await rawTuiosCall(sockPath, "set-agent-state", {
          session: renamedName,
          window: oldDecoded.windowId,
          state: "working",
          message: "live rule 4 check",
        });
        const movedObs = await freshDriver().status(oldRef);
        assertObservationInvariants(movedObs);
        expect(movedObs?.state).toBe("working");

        newRef = await freshDriver().open(null, {
          name: origName,
          cwd: tmpdir(),
          mode: "session",
          focus: false,
          windows: [{ panes: [{ argv: stayArgv, agent: true }] }],
        });
        const newDecoded = decodeRef(newRef);
        expect(newDecoded.windowId).not.toBe(oldDecoded.windowId);

        await freshDriver().close(oldRef);
        expect(await freshDriver().alive(oldRef)).toBe(false);
        expect(await freshDriver().alive(newRef)).toBe(true);

        expect(await freshDriver().status(oldRef)).toBeNull();
        expect(await freshDriver().alive(oldRef)).toBe(false);
        expect(await freshDriver({ TUIOS_ENV: "1", TUIOS_PANE_ID: newDecoded.windowId }).isCurrent(oldRef)).toBe(false);
        await expect(freshDriver().focus(oldRef)).rejects.toThrow(LaneError);
        await expect(freshDriver().rename(oldRef, `${prefix}hijack`)).rejects.toThrow(LaneError);
        await freshDriver().close(oldRef);

        expect(await freshDriver().alive(newRef)).toBe(true);
        await freshDriver().close(newRef);
        expect(await freshDriver().alive(newRef)).toBe(false);
      } finally {
        if (oldRef) await freshDriver().close(oldRef).catch(() => {});
        if (newRef) await freshDriver().close(newRef).catch(() => {});
        const listed = await rawTuiosCall(sockPath, "list-sessions", {}).catch(() => ({ sessions: [] }));
        for (const s of Array.isArray(listed?.sessions) ? listed.sessions : []) {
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
    30_000,
  );

  const liveR2FixesTitle = localTuios.available
    ? "live tuios (Act-on 1 & 2): pane-membership isCurrent and surviving 2-pane session alive/focus"
    : `live tuios (Act-on 1 & 2): isCurrent and 2-pane session survival [skipped: ${localTuios.reason}]`;

  test.skipIf(!localTuios.available)(
    liveR2FixesTitle,
    async () => {
      const sockPath = /** @type {string} */ (localTuios.socket);
      const runId = randomBytes(3).toString("hex");
      const prefix = `probe-62-r2fix-${runId}-`;
      const hostSessName = `${prefix}winhost`;
      const multiSessName = `${prefix}multi`;

      const isolatedEnv = { ...process.env };
      delete isolatedEnv.TUIOS_PANE_ID;
      delete isolatedEnv.TUIOS_SESSION;
      delete isolatedEnv.TUIOS_ENV;
      isolatedEnv.TUIOS_SOCKET = sockPath;

      const freshDriver = (extraEnv = {}) => createDriver({ env: { ...isolatedEnv, ...extraEnv } });
      const stayArgv = [process.execPath, "-e", "setTimeout(()=>process.exit(0),30000)"];

      /** @type {string | null} */
      let winRef = null;
      /** @type {string | null} */
      let sessRef = null;
      try {
        // Act-on 1 (window ref): unrelated pane sharing the same workspace must return isCurrent === false
        winRef = await freshDriver().open(null, {
          name: `${prefix}lane-win`,
          cwd: tmpdir(),
          mode: "window",
          group: { project: hostSessName },
          focus: false,
          windows: [{ panes: [{ argv: stayArgv, agent: true }] }],
        });
        const winDecoded = decodeRef(winRef);
        expect(winDecoded.kind).toBe("window");
        expect(winDecoded.session).toBe(hostSessName);
        expect(winDecoded.windowId).toBeTruthy();

        const extraWin = await rawTuiosCall(sockPath, "split-window", {
          session: winDecoded.session,
          window: winDecoded.windowId,
          side: "right",
          focus: false,
          cwd: tmpdir(),
          command: stayArgv,
          close_on_exit: true,
        });
        const extraWinId = extraWin?.window_id ?? extraWin?.id;
        expect(typeof extraWinId).toBe("string");

        expect(await freshDriver({ TUIOS_ENV: "1", TUIOS_PANE_ID: winDecoded.windowId }).isCurrent(winRef)).toBe(true);
        expect(await freshDriver({ TUIOS_ENV: "1", TUIOS_PANE_ID: extraWinId }).isCurrent(winRef)).toBe(false);

        // Act-on 1 (session ref) & Act-on 2 (2-pane session survives primary pane close)
        sessRef = await freshDriver().open(null, {
          name: multiSessName,
          cwd: tmpdir(),
          mode: "session",
          focus: false,
          windows: [{ panes: [{ argv: stayArgv, agent: true }, { argv: stayArgv, split: "horizontal" }] }],
        });
        const sessDecoded = decodeRef(sessRef);
        expect(sessDecoded.kind).toBe("session");
        expect(sessDecoded.paneIds?.length).toBe(2);
        const primaryId = /** @type {string} */ (sessDecoded.windowId);
        const siblingId = /** @type {string} */ (sessDecoded.paneIds?.find((id) => id !== primaryId));
        expect(siblingId).toBeTruthy();

        const extraSessPane = await rawTuiosCall(sockPath, "split-window", {
          session: sessDecoded.session,
          window: siblingId,
          side: "down",
          focus: false,
          cwd: tmpdir(),
          command: stayArgv,
          close_on_exit: true,
        });
        const extraSessPaneId = extraSessPane?.window_id ?? extraSessPane?.id;
        expect(typeof extraSessPaneId).toBe("string");

        expect(await freshDriver({ TUIOS_ENV: "1", TUIOS_PANE_ID: primaryId }).isCurrent(sessRef)).toBe(true);
        expect(await freshDriver({ TUIOS_ENV: "1", TUIOS_PANE_ID: siblingId }).isCurrent(sessRef)).toBe(true);
        expect(await freshDriver({ TUIOS_ENV: "1", TUIOS_PANE_ID: extraSessPaneId }).isCurrent(sessRef)).toBe(false);

        // Close primary pane: session lane must remain alive and focusable via surviving sibling
        await rawTuiosCall(sockPath, "close-window", { session: sessDecoded.session, window: primaryId });
        expect(await freshDriver().alive(sessRef)).toBe(true);
        await freshDriver().focus(sessRef);
        const afterFocus = await rawTuiosCall(sockPath, "list-windows", { session: sessDecoded.session });
        expect(afterFocus?.focused_window_id).toBe(siblingId);

        // Close surviving sibling pane: even with extraSessPaneId still in the session, ref.paneIds are all gone
        await rawTuiosCall(sockPath, "close-window", { session: sessDecoded.session, window: siblingId });
        expect(await freshDriver().alive(sessRef)).toBe(false);
        await expect(freshDriver().focus(sessRef)).rejects.toMatchObject({ kind: "notFound" });
      } finally {
        if (winRef) await freshDriver().close(winRef).catch(() => {});
        if (sessRef) await freshDriver().close(sessRef).catch(() => {});
        const listed = await rawTuiosCall(sockPath, "list-sessions", {}).catch(() => ({ sessions: [] }));
        for (const s of Array.isArray(listed?.sessions) ? listed.sessions : []) {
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
    30_000,
  );

  const liveParentTitle = localTuios.available
    ? "live tuios (Rule 1): fresh driver per call creates/reuses parentSession and keeps sibling alive on close"
    : `live tuios (Rule 1): parentSession stateless multi-call [skipped: ${localTuios.reason}]`;

  test.skipIf(!localTuios.available)(
    liveParentTitle,
    async () => {
      const sockPath = /** @type {string} */ (localTuios.socket);
      const runId = randomBytes(3).toString("hex");
      const prefix = `probe-247-parent-${runId}-`;
      const parentName = `${prefix}shared`;

      const isolatedEnv = { ...process.env };
      delete isolatedEnv.TUIOS_PANE_ID;
      delete isolatedEnv.TUIOS_SESSION;
      delete isolatedEnv.TUIOS_ENV;
      isolatedEnv.TUIOS_SOCKET = sockPath;

      const freshDriver = () => createDriver({ env: isolatedEnv });
      const stayArgv = [process.execPath, "-e", "setTimeout(()=>process.exit(0),30000)"];

      /** @type {string | null} */
      let ref1 = null;
      /** @type {string | null} */
      let ref2 = null;
      try {
        ref1 = await freshDriver().open(null, {
          name: `${prefix}win-1`,
          cwd: tmpdir(),
          mode: "window",
          parentSession: parentName,
          focus: false,
          windows: [{ panes: [{ argv: stayArgv, agent: true }] }],
        });
        const d1 = decodeRef(ref1);
        expect(d1.kind).toBe("window");
        expect(d1.session).toBe(parentName);

        const sessAfter1 = await rawTuiosCall(sockPath, "list-sessions", {});
        const matched1 = (Array.isArray(sessAfter1?.sessions) ? sessAfter1.sessions : []).find(
          (s) => s?.name === parentName,
        );
        expect(matched1).toBeTruthy();

        ref2 = await freshDriver().open(null, {
          name: `${prefix}win-2`,
          cwd: tmpdir(),
          mode: "window",
          parentSession: parentName,
          focus: false,
          windows: [{ panes: [{ argv: stayArgv, agent: true }] }],
        });
        const d2 = decodeRef(ref2);
        expect(d2.kind).toBe("window");
        expect(d2.session).toBe(parentName);
        expect(d2.windowId).not.toBe(d1.windowId);

        const sessAfter2 = await rawTuiosCall(sockPath, "list-sessions", {});
        const matchedAll = (Array.isArray(sessAfter2?.sessions) ? sessAfter2.sessions : []).filter(
          (s) => s?.name === parentName,
        );
        expect(matchedAll.length).toBe(1);
        if (matched1?.id ?? matched1?.session_id) {
          expect(matchedAll[0]?.id ?? matchedAll[0]?.session_id).toBe(matched1?.id ?? matched1?.session_id);
        }

        expect(await freshDriver().alive(ref1)).toBe(true);
        expect(await freshDriver().alive(ref2)).toBe(true);

        await freshDriver().close(ref1);
        expect(await freshDriver().alive(ref1)).toBe(false);
        expect(await freshDriver().alive(ref2)).toBe(true);

        await freshDriver().close(ref2);
        expect(await freshDriver().alive(ref2)).toBe(false);
      } finally {
        if (ref1) await freshDriver().close(ref1).catch(() => {});
        if (ref2) await freshDriver().close(ref2).catch(() => {});
        const listed = await rawTuiosCall(sockPath, "list-sessions", {}).catch(() => ({ sessions: [] }));
        for (const s of Array.isArray(listed?.sessions) ? listed.sessions : []) {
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
    30_000,
  );

  const liveRaceTitle = localTuios.available
    ? "live tuios (Act-on 1): concurrent open into same absent parentSession succeeds with zero leftovers"
    : `live tuios (Act-on 1): concurrent parentSession open [skipped: ${localTuios.reason}]`;

  test.skipIf(!localTuios.available)(
    liveRaceTitle,
    async () => {
      const sockPath = /** @type {string} */ (localTuios.socket);
      const runId = randomBytes(3).toString("hex");
      const prefix = `probe-247-race-${runId}-`;
      const parentName = `${prefix}parent`;

      const isolatedEnv = { ...process.env };
      delete isolatedEnv.TUIOS_PANE_ID;
      delete isolatedEnv.TUIOS_SESSION;
      delete isolatedEnv.TUIOS_ENV;
      isolatedEnv.TUIOS_SOCKET = sockPath;

      const freshDriver = () => createDriver({ env: isolatedEnv });
      const stayArgv = [process.execPath, "-e", "setTimeout(()=>process.exit(0),30000)"];

      /** @type {string | null} */
      let ref1 = null;
      /** @type {string | null} */
      let ref2 = null;
      try {
        [ref1, ref2] = await Promise.all([
          freshDriver().open(null, {
            name: `${prefix}win-1`,
            cwd: tmpdir(),
            mode: "window",
            parentSession: parentName,
            focus: false,
            windows: [{ panes: [{ argv: stayArgv, agent: true }] }],
          }),
          freshDriver().open(null, {
            name: `${prefix}win-2`,
            cwd: tmpdir(),
            mode: "window",
            parentSession: parentName,
            focus: false,
            windows: [{ panes: [{ argv: stayArgv, agent: true }] }],
          }),
        ]);

        const d1 = decodeRef(ref1);
        const d2 = decodeRef(ref2);
        expect(d1.kind).toBe("window");
        expect(d2.kind).toBe("window");
        expect(d1.session).toBe(parentName);
        expect(d2.session).toBe(parentName);
        expect(d1.session).toBe(d2.session);
        expect(d1.windowId).toBeTruthy();
        expect(d2.windowId).toBeTruthy();
        expect(d1.windowId).not.toBe(d2.windowId);

        expect(await freshDriver().alive(ref1)).toBe(true);
        expect(await freshDriver().alive(ref2)).toBe(true);

        await freshDriver().close(ref1);
        expect(await freshDriver().alive(ref1)).toBe(false);
        expect(await freshDriver().alive(ref2)).toBe(true);

        await freshDriver().close(ref2);
        expect(await freshDriver().alive(ref2)).toBe(false);
      } finally {
        if (ref1) await freshDriver().close(ref1).catch(() => {});
        if (ref2) await freshDriver().close(ref2).catch(() => {});
        const listed = await rawTuiosCall(sockPath, "list-sessions", {}).catch(() => ({ sessions: [] }));
        for (const s of Array.isArray(listed?.sessions) ? listed.sessions : []) {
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
    30_000,
  );
});

test.skipIf(!localTuios.available || process.platform === "win32")(
  "a failed multi-pane open leaves its argv sibling unexecuted",
  async () => {
    const socket = /** @type {string} */ (localTuios.socket);
    const dir = await mkdtemp(join(tmpdir(), "451-argv-"));
    const name = `451-argv-${randomBytes(5).toString("hex")}`;
    const { transport } = createFakeTransport({
      async call(_host, verb, params) {
        if (verb === "list-windows") return { ...await rawTuiosCall(socket, verb, params), shell: "zsh" };
        if (verb === "split-window") params = { ...params, command: ["/bin/sh", "-c", "sleep 20"] };
        return rawTuiosCall(socket, verb, params);
      },
    });
    const driver = createDriver({ transport, timings: { readyTimeoutMs: 500 } });
    try {
      await expect(driver.open(null, {
        name, cwd: dir, mode: "session", focus: false,
        windows: [{ panes: [
          { argv: ["/bin/sh", "-c", "echo started > ran; sleep 20"] },
          { split: "horizontal", run: "echo sibling" },
        ] }],
      })).rejects.toThrow(/prompt/i);
      expect(await Bun.file(join(dir, "ran")).exists()).toBe(false);
    } finally {
      const { sessions } = await rawTuiosCall(socket, "list-sessions");
      if (sessions.some((s) => s.name === name)) await rawTuiosCall(socket, "kill-session", { session: name });
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test.skipIf(!localTuios.available || process.platform === "win32")(
  "live tuios runs the start command once after six seconds of shell startup",
  async () => {
    const socket = /** @type {string} */ (localTuios.socket);
    const name = `451-slow-${randomBytes(5).toString("hex")}`;
    const dir = await mkdtemp(join(tmpdir(), "451-slow-"));
    const startup = join(dir, ".bashrc");
    const transport = liveShellTransport(socket, "/bin/bash");
    const driver = createDriver({ transport, env: {} });
    try {
      await writeFile(startup, [
        'printf "Starting shell\\n"',
        "sleep 6",
        // Startup can consume input, for example when a profile asks a question.
        "while IFS= read -r -t 1 unused; do :; done",
        'PS1=$\'\\[\\e]133;A\\a\\]ready> \\[\\e]133;B\\a\\]\'',
        "touch ready",
      ].join("\n"));
      await driver.open(null, {
        name,
        cwd: dir,
        env: { HOME: dir },
        mode: "session",
        focus: false,
        windows: [{ panes: [{ run: "echo ran >> runs" }] }],
      });
      const deadline = Date.now() + 12_000;
      while (!(await Bun.file(join(dir, "runs")).exists()) && Date.now() < deadline) {
        await Bun.sleep(50);
      }
      expect(await Bun.file(join(dir, "ready")).exists()).toBe(true);
      expect(await Bun.file(join(dir, "runs")).exists()).toBe(true);
      expect(await Bun.file(join(dir, "runs")).text()).toBe("ran\n");
    } finally {
      const { sessions } = await rawTuiosCall(socket, "list-sessions");
      if (sessions.some((s) => s.name === name)) await rawTuiosCall(socket, "kill-session", { session: name });
      await rm(dir, { recursive: true, force: true });
    }
  },
  35_000,
);

test.skipIf(!testBash)("open releases no commands if a sibling never accepts input", async () => {
  const dir = await mkdtemp(join(tmpdir(), "451-barrier-"));
  const starts = join(dir, "starts");
  const { transport, calls } = createPromptTransport({
    call(_host, verb, params) {
      if (verb === "list-windows") return { shell: "dash" };
      if (verb === "new-window") return { window_id: "ready" };
      if (verb === "split-window") return { window_id: "waiting" };
      if (verb === "get-window") return { window_id: params.window, at_prompt: true };
      return {};
    },
  }, (line, window) => {
    if (window === "ready") spawn(/** @type {string} */ (testBash), ["-c", line], { stdio: "ignore" });
  });
  const driver = createDriver({ transport, env: {}, timings: { readyTimeoutMs: 500 } });
  try {
    const run = `echo ran >> '${starts}'`;
    await expect(driver.open(null, {
      name: "451-barrier", cwd: dir, mode: "session",
      windows: [{ panes: [{ run }, { split: "horizontal", run }] }],
    })).rejects.toThrow(/window waiting/i);
    expect(calls.some(({ verb, params }) => verb === "send-text" && params.window === "ready")).toBe(true);
    expect(calls.some(({ verb }) => verb === "kill-session")).toBe(true);
    expect(await Bun.file(starts).exists()).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test.skipIf(!localTuios.available || !Bun.which("dash"))(
  "live tuios starts every command once in four progressively narrower panes",
  async () => {
    const socket = /** @type {string} */ (localTuios.socket);
    const name = `451-narrow-${randomBytes(5).toString("hex")}`;
    const dir = await mkdtemp(join(tmpdir(), "451-narrow-"));
    const transport = liveShellTransport(socket, /** @type {string} */ (Bun.which("dash")));
    const driver = createDriver({ transport, env: {}, timings: { readyTimeoutMs: 3000 } });
    try {
      const panes = [
        { run: "echo 1 >> starts" },
        { run: "echo 2 >> starts", split: "horizontal" },
        { run: "echo 3 >> starts", split: "horizontal" },
        { run: "echo 4 >> starts", split: "horizontal", percentage: 8 },
      ];
      await driver.open(null, { name, cwd: dir, mode: "session", focus: false, windows: [{ panes }] });
      const file = join(dir, "starts");
      const deadline = Date.now() + 3000;
      let records = [];
      do {
        if (await Bun.file(file).exists()) records = readFileSync(file, "utf8").trim().split("\n");
        if (records.length >= panes.length) break;
        await Bun.sleep(25);
      } while (Date.now() < deadline);
      expect(records.sort()).toEqual(["1", "2", "3", "4"]);
    } finally {
      const { sessions } = await rawTuiosCall(socket, "list-sessions");
      if (sessions.some((s) => s.name === name)) await rawTuiosCall(socket, "kill-session", { session: name });
      await rm(dir, { recursive: true, force: true });
    }
  },
  15_000,
);

test.skipIf(!localTuios.available || !Bun.which("dash")).each(["dash", "sh"])(
  "live tuios runs startup in dash invoked as %s and preserves its environment and cwd for later input",
  async (shellName) => {
    const dash = /** @type {string} */ (Bun.which("dash"));
    const socket = /** @type {string} */ (localTuios.socket);
    const name = `451-dash-${randomBytes(5).toString("hex")}`;
    const dir = await mkdtemp(join(tmpdir(), "451-dash-"));
    const shell = shellName === "dash" ? dash : join(dir, "sh");
    const profile = join(dir, "profile");
    const { transport } = createFakeTransport({
      call: async (_host, verb, params) => {
        if (verb === "new-window" && !params.command) params = { ...params, command: [shell, "-i"] };
        const reply = await rawTuiosCall(socket, verb, params);
        return verb === "list-windows" ? { ...reply, shell: basename(shell) } : reply;
      },
    });
    const driver = createDriver({ transport, env: { SHELL: shell }, timings: { readyTimeoutMs: 10_000 } });
    try {
      if (shellName === "sh") await symlink(dash, shell);
      await writeFile(profile, 'echo sourced >> "$PROFILE_LOG"\nrecord_start() { echo "$STARTED" >> starts; }\n');
      const ref = await driver.open(null, {
        name,
        cwd: dir,
        mode: "session",
        focus: false,
        env: { ENV: "${LANE_RC_DIR}/profile", LANE_RC_DIR: dir, SHELL: shell, PROFILE_LOG: join(dir, "profile-log"), PATH: dir },
        windows: [{ panes: [{ run: 'export STARTED=once; /bin/mkdir -p child; cd child; record_start' }] }],
      });
      await driver.send(ref, 'echo "$STARTED" > followup.tmp && /bin/mv followup.tmp followup', { submit: true });
      const followup = Bun.file(join(dir, "child", "followup"));
      const deadline = Date.now() + 5_000;
      while (!(await followup.exists()) && Date.now() < deadline) await Bun.sleep(50);
      expect(await Bun.file(join(dir, "child", "starts")).text()).toBe("once\n");
      expect(readFileSync(join(dir, "child", "followup"), "utf8")).toBe("once\n");
      expect(await Bun.file(join(dir, "profile-log")).text()).toBe("sourced\n");
    } finally {
      const { sessions } = await rawTuiosCall(socket, "list-sessions");
      if (sessions.some((s) => s.name === name)) await rawTuiosCall(socket, "kill-session", { session: name });
      await rm(dir, { recursive: true, force: true });
    }
  },
  25_000,
);

/** Select a test shell without reconfiguring the running daemon. */
function liveShellTransport(socket, shell) {
  let useDefaultShell = false;
  return createFakeTransport({
    async call(_host, verb, params) {
      if (["new-window", "split-window"].includes(verb) && !params.command && !useDefaultShell) {
        params = { ...params, command: [shell, "-i"] };
      }
      const reply = await rawTuiosCall(socket, verb, params);
      if (verb !== "list-windows") return reply;
      useDefaultShell = typeof reply.shell === "string" && basename(reply.shell) === basename(shell);
      return { ...reply, shell };
    },
  }).transport;
}

test.skipIf(!localTuios.available || !Bun.which("zsh"))(
  "live tuios runs a 1500-byte zsh command once with an appended precmd hook",
  async () => {
    const socket = /** @type {string} */ (localTuios.socket);
    const shell = /** @type {string} */ (Bun.which("zsh"));
    const dir = await mkdtemp(join(tmpdir(), "451-precmd-"));
    const name = `451-precmd-${randomBytes(5).toString("hex")}`;
    const transport = liveShellTransport(socket, shell);
    const driver = createDriver({ transport, env: {} });
    try {
      await writeFile(join(dir, ".zshrc"), [
        "print loaded >> profile",
        "announce_prompt() { printf '\\033]133;A\\007'; }",
        "slow_prompt() { sleep 0.05; }",
        "precmd_functions+=(announce_prompt slow_prompt)",
        "record_start() {",
        '  payload_length=${#1}',
        '  print -r -- "$payload_length" >> starts',
        "  /bin/sh -c 'echo waiting > ready; exec sleep 30'",
        "}",
      ].join("\n"));
      const prefix = "record_start ";
      const payload = "x".repeat(1500 - prefix.length);
      const ref = await driver.open(null, {
        name, cwd: dir, mode: "session", focus: false, env: { ZDOTDIR: dir, HOME: dir },
        windows: [{ panes: [{ run: prefix + payload }] }],
      });
      const ready = Bun.file(join(dir, "ready"));
      const deadline = Date.now() + 4000;
      while (!(await ready.exists()) && Date.now() < deadline) await Bun.sleep(20);
      expect(await ready.exists()).toBe(true);
      await driver.keys(ref, ["C-c"]);
      await driver.send(ref, 'print -r -- "$payload_length ${options[interactive]}" > done.tmp && mv done.tmp done', { submit: true });
      const done = Bun.file(join(dir, "done"));
      const followupDeadline = Date.now() + 4000;
      while (!(await done.exists()) && Date.now() < followupDeadline) await Bun.sleep(20);
      expect(readFileSync(join(dir, "done"), "utf8")).toBe(`${payload.length} on\n`);
      expect(await Bun.file(join(dir, "starts")).text()).toBe(`${payload.length}\n`);
      expect(await Bun.file(join(dir, "profile")).text()).toBe("loaded\n");
    } finally {
      const { sessions } = await rawTuiosCall(socket, "list-sessions");
      if (sessions.some((s) => s.name === name)) await rawTuiosCall(socket, "kill-session", { session: name });
      await rm(dir, { recursive: true, force: true });
    }
  },
  15_000,
);

test.skipIf(!localTuios.available || !Bun.which("zsh"))(
  "live tuios waits for a terminal-reading zsh profile before startup input",
  async () => {
    const socket = /** @type {string} */ (localTuios.socket);
    const shell = /** @type {string} */ (Bun.which("zsh"));
    const dir = await mkdtemp(join(tmpdir(), "451-profile-read-"));
    const name = `451-profile-read-${randomBytes(5).toString("hex")}`;
    const transport = liveShellTransport(socket, shell);
    const driver = createDriver({ transport, env: {}, timings: { readyTimeoutMs: 2500 } });
    try {
      await writeFile(join(dir, ".zshrc"), [
        "IFS= read -r -t 0.25 consumed",
        'print -r -- "$consumed" >> profile-input',
        "announce_prompt() { printf '\\033]133;A\\007'; }",
        "precmd_functions+=(announce_prompt)",
      ].join("\n"));
      await driver.open(null, {
        name, cwd: dir, mode: "session", focus: false, env: { ZDOTDIR: dir, HOME: dir },
        windows: [{ panes: [{ run: "echo ran >> starts" }] }],
      });
      const starts = Bun.file(join(dir, "starts"));
      const deadline = Date.now() + 3000;
      while (!(await starts.exists()) && Date.now() < deadline) await Bun.sleep(20);
      expect(readFileSync(join(dir, "profile-input"), "utf8")).toBe("\n");
      expect(readFileSync(join(dir, "starts"), "utf8")).toBe("ran\n");
    } finally {
      const { sessions } = await rawTuiosCall(socket, "list-sessions");
      if (sessions.some((s) => s.name === name)) await rawTuiosCall(socket, "kill-session", { session: name });
      await rm(dir, { recursive: true, force: true });
    }
  },
  10_000,
);

test.skipIf(!localTuios.available || process.platform === "win32")(
  "native startup rejects a missing argv before its sibling runs",
  async () => {
    const socket = /** @type {string} */ (localTuios.socket);
    const dir = await mkdtemp(join(tmpdir(), "451-argv-missing-"));
    const name = basename(dir);
    const driver = createDriver({ timings: { readyTimeoutMs: 3000 } });
    const sessions = async () => (await rawTuiosCall(socket, "list-sessions")).sessions.filter((s) => s.name === name);
    try {
      for (const sibling of [{ run: "echo ran >> starts" }, { argv: ["/bin/sh", "-c", "echo ran >> starts; exec sleep 10"] }]) {
        await expect(driver.open(null, {
          name, cwd: dir, mode: "session", focus: false,
          windows: [{ panes: [sibling, { split: "horizontal", argv: [join(dir, "missing-program")] }] }],
        })).rejects.toThrow(/missing-program/);
        expect(await sessions()).toEqual([]);
        expect(await Bun.file(join(dir, "starts")).exists()).toBe(false);
      }
    } finally {
      if ((await sessions()).length) await rawTuiosCall(socket, "kill-session", { session: name });
      await rm(dir, { recursive: true, force: true });
    }
  },
  10_000,
);

for (const [shellName, condition, profile, run] of [
  ["zsh", "the profile disables ICRNL", "stty -icrnl", "echo ran >> starts"],
  ["zsh", "the command invokes the interactive shell through $0", "", '"$0" -c "echo ran >> starts"'],
  ["ksh", "the default profile defines the command", "record_start() { echo ran >> starts; }", "record_start"],
  ["bash", "the command is on PATH only after the first prompt hook",
    'load_path() { export PATH="$HOME/bin:$PATH"; }\nPROMPT_COMMAND=load_path', "run-from-hook"],
  ["tcsh", "the command is on PATH only after the first prompt hook",
    "alias precmd 'setenv PATH \"${HOME}/bin:${PATH}\"'", "run-from-hook"],
]) {
  const shell = Bun.which(shellName);
  test.skipIf(!localTuios.available || process.platform === "win32" || !shell)(
    `native startup runs once in ${shellName} when ${condition}`,
    async () => {
      const socket = /** @type {string} */ (localTuios.socket);
      const dir = await mkdtemp(join(tmpdir(), "451-native-"));
      const name = basename(dir);
      const transport = liveShellTransport(socket, shell);
      const driver = createDriver({ transport, env: {}, timings: { readyTimeoutMs: 3000 } });
      try {
        if (run === "run-from-hook") {
          await mkdir(join(dir, "bin"));
          await writeFile(join(dir, "bin", run), "#!/bin/sh\necho ran >> starts\n", { mode: 0o700 });
        }
        await writeFile(join(dir, `.${shellName}rc`), profile + "\n");
        await driver.open(null, {
          name, cwd: dir, mode: "session", focus: false, env: { HOME: dir, ZDOTDIR: dir },
          windows: [{ panes: [{ run }] }],
        });
        const starts = join(dir, "starts");
        const deadline = Date.now() + 2000;
        let records = "";
        do {
          if (await Bun.file(starts).exists()) records = readFileSync(starts, "utf8");
          if (records.includes("\n")) break;
          await Bun.sleep(20);
        } while (Date.now() < deadline);
        expect(records).toBe("ran\n");
      } finally {
        const { sessions } = await rawTuiosCall(socket, "list-sessions");
        if (sessions.some((s) => s.name === name)) await rawTuiosCall(socket, "kill-session", { session: name });
        await rm(dir, { recursive: true, force: true });
      }
    },
    10_000,
  );
}
