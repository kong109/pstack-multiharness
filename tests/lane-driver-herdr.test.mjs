import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmod, link, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assertDriver, conformance } from "../plugins/pstack/skills/lane/scripts/lib/drivers/contract.mjs";
import {
  advanceStatusRecord,
  createDriver,
  decodeRef,
  encodeRef,
  groupedSessionLabel,
  herdrArgs,
  observationFromRecord,
  ratioFromPercentage,
  REPORTED_AGENT_KINDS,
  resolveHerdrSpawnEnv,
  translateKey,
  wrapForNonPosixShell,
} from "../plugins/pstack/skills/lane/scripts/lib/drivers/herdr.mjs";
import { loadDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/index.mjs";
import { LaneError } from "../plugins/pstack/skills/lane/scripts/lib/errors.mjs";

/**
 * @param {string} startSentinel
 * @param {string} endSentinel
 * @param {{ code?: number | null, stdout?: string, stderr?: string, timedOut?: boolean, spawnError?: string | null }} payload
 * @param {{ wrapWidth?: number, banner?: string }} [opts]
 * @returns {string}
 */
function frameExecOutput(startSentinel, endSentinel, payload, opts = {}) {
  const encoded = Buffer.from(
    JSON.stringify({
      code: payload.code ?? 0,
      signal: null,
      stdout: payload.stdout ?? "",
      stderr: payload.stderr ?? "",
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
  return `${prefix}${startSentinel}${body}${endSentinel}\n`;
}

/**
 * @param {(args: string[], opts: any) => any} runHandler
 * @param {(socketPath: string, requestObj: any, ctrl: any) => void} [socketHandler]
 */
function createFakeTransport(runHandler, socketHandler) {
  /** @type {Array<{ args: string[], opts: any }>} */
  const calls = [];
  /** @type {Array<{ socketPath: string, requestObj: any, closed: boolean, emitMessage: (msg: any) => void, emitError: (err: Error) => void, emitClose: () => void }>} */
  const sockets = [];

  const transport = {
    async run(args, opts = {}) {
      calls.push({ args: [...args], opts });
      const res = await runHandler(args, opts);
      return {
        code: res?.code ?? 0,
        stdout: res?.stdout ?? "",
        stderr: res?.stderr ?? "",
        timedOut: Boolean(res?.timedOut),
        ...(res?.spawnError ? { spawnError: res.spawnError } : {}),
      };
    },
    connectSocket(socketPath, requestObj, handlers = {}) {
      const record = {
        socketPath,
        requestObj,
        closed: false,
        emitMessage(msg) {
          if (!record.closed) handlers.onMessage?.(msg, JSON.stringify(msg));
        },
        emitError(err) {
          if (!record.closed) handlers.onError?.(err);
        },
        emitClose() {
          if (!record.closed) {
            record.closed = true;
            handlers.onClose?.();
          }
        },
      };
      sockets.push(record);
      if (handlers.signal?.aborted) {
        record.closed = true;
        queueMicrotask(() => handlers.onClose?.());
      } else {
        handlers.signal?.addEventListener(
          "abort",
          () => {
            record.closed = true;
          },
          { once: true },
        );
        if (typeof socketHandler === "function") {
          socketHandler(socketPath, requestObj, record);
        }
      }
      return {
        close() {
          record.closed = true;
        },
      };
    },
  };

  return { transport, calls, sockets };
}

/**
 * @param {string[]} args
 * @returns {string[]}
 */
function stripPrefix(args) {
  if ((args[0] === "--machine" || args[0] === "--session") && args.length >= 2) {
    return args.slice(2);
  }
  return args;
}

/**
 * @param {string[]} args
 * @returns {Record<string, string>}
 */
function extractEnvFlags(args) {
  /** @type {Record<string, string>} */
  const out = {};
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--env" && i + 1 < args.length) {
      const pair = args[i + 1];
      const eq = pair.indexOf("=");
      if (eq > 0) out[pair.slice(0, eq)] = pair.slice(eq + 1);
      i += 1;
    }
  }
  return out;
}

/**
 * Decode an initial `tab create`/`workspace create` helper request from `--env` flags.
 * @param {string[]} sub
 * @returns {{ kind: string, meta: any, dataB64: string }}
 */
function parseCreateHelperReq(sub) {
  const envFlags = extractEnvFlags(sub);
  const raw = envFlags.LANE_HERDR_P ?? "";
  const dataB64 = envFlags.LANE_HERDR_D ?? "";
  return {
    kind: raw[0],
    meta: JSON.parse(Buffer.from(raw.slice(2), "base64url").toString("utf8")),
    dataB64,
  };
}

/**
 * Decode a reused-pane `__LHREQ__` request from `pane run <paneId> <cmd>`.
 * @param {string} cmd
 * @returns {{ kind: string, meta: any, dataB64: string } | null}
 */
function parsePaneRunHelperReq(cmd) {
  const idx = cmd.indexOf("__LHREQ__");
  if (idx < 0) return null;
  const body = cmd.slice(idx + 9);
  if (body.length < 3 || body[1] !== ":") return null;
  const kind = body[0];
  const rest = body.slice(2);
  const sep = rest.indexOf(":");
  const metaB64 = sep >= 0 ? rest.slice(0, sep) : rest;
  const dataB64 = sep >= 0 ? rest.slice(sep + 1) : "";
  return {
    kind,
    meta: JSON.parse(Buffer.from(metaB64, "base64url").toString("utf8")),
    dataB64,
  };
}

function createFakeProc() {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    pid: 99999,
    killedSignals: /** @type {string[]} */ ([]),
    kill(_pid, sig) {
      this.killedSignals.push(String(sig));
    },
  });
}

describe("Herdr driver pure helpers & contract shape", () => {
  test("createDriver() and loadDriver('herdr') satisfy assertDriver and omit statusMany", async () => {
    const direct = createDriver();
    assertDriver(direct);
    expect(direct.id).toBe("herdr");
    expect(direct.statusMany).toBeUndefined();

    const loaded = await loadDriver("herdr");
    assertDriver(loaded);
    expect(loaded.id).toBe("herdr");
    expect(loaded.statusMany).toBeUndefined();
  });

  test("encodeRef and decodeRef roundtrip and reject malformed refs", () => {
    const ref = {
      v: 1,
      kind: "window",
      host: "linux-box",
      workspaceId: "ws-1",
      tabId: "tab-2",
      paneId: "pane-3",
    };
    const encoded = encodeRef(ref);
    expect(encoded.startsWith("herdr:1:")).toBe(true);
    expect(decodeRef(encoded)).toEqual(ref);

    const localSessionRef = {
      v: 1,
      kind: "session",
      host: null,
      workspaceId: "ws-local",
      tabId: null,
      paneId: null,
    };
    expect(decodeRef(encodeRef(localSessionRef))).toEqual(localSessionRef);

    for (const bad of [
      "",
      null,
      undefined,
      42,
      "rex:1:abc",
      "herdr:1:",
      "herdr:1:!!!bad!!!",
      `herdr:1:${Buffer.from("not-json").toString("base64url")}`,
      `herdr:1:${Buffer.from(JSON.stringify({ v: 2, kind: "window", host: null, workspaceId: "ws", tabId: null, paneId: null })).toString("base64url")}`,
      `herdr:1:${Buffer.from(JSON.stringify({ v: 1, kind: "other", host: null, workspaceId: "ws", tabId: null, paneId: null })).toString("base64url")}`,
      `herdr:1:${Buffer.from(JSON.stringify({ v: 1, kind: "pane", host: null, workspaceId: "", tabId: null, paneId: "p1" })).toString("base64url")}`,
      `herdr:1:${Buffer.from(JSON.stringify({ v: 1, kind: "pane", host: "", workspaceId: "ws", tabId: null, paneId: "p1" })).toString("base64url")}`,
    ]) {
      expect(() => decodeRef(bad)).toThrow(LaneError);
    }

    expect(() => encodeRef({ v: 1, kind: "bad", host: null, workspaceId: "ws", tabId: null, paneId: null })).toThrow(LaneError);
    expect(() => encodeRef({ v: 1, kind: "pane", host: null, workspaceId: "", tabId: null, paneId: "p1" })).toThrow(LaneError);
  });

  test("resolveHerdrSpawnEnv omits redirected or empty XDG_STATE_HOME on --machine calls across POSIX and Windows defaults", () => {
    const baseEnv = {
      HOME: "/fake/home",
      XDG_STATE_HOME: "/tmp/isolated-state",
      PATH: "/usr/bin",
    };
    const defaultEndpoints = join("/fake/home", ".local", "state", "herdr", "client", "endpoints.json");
    const xdgEndpoints = join("/tmp/isolated-state", "herdr", "client", "endpoints.json");

    const remoteFallback = resolveHerdrSpawnEnv(
      ["--machine", "remote-box", "api", "snapshot"],
      baseEnv,
      (p) => p === defaultEndpoints,
    );
    expect(remoteFallback.XDG_STATE_HOME).toBeUndefined();
    expect(remoteFallback.HOME).toBe("/fake/home");
    expect(baseEnv.XDG_STATE_HOME).toBe("/tmp/isolated-state");

    const emptyXdgEnv = {
      HOME: "/fake/home",
      XDG_STATE_HOME: "",
    };
    const emptyXdgFallback = resolveHerdrSpawnEnv(
      ["--machine", "remote-box", "api", "snapshot"],
      emptyXdgEnv,
      (p) => p === defaultEndpoints,
    );
    expect(emptyXdgFallback.XDG_STATE_HOME).toBeUndefined();

    const winLocalAppDataEnv = {
      LocalAppData: "C:/Users/tester/AppData/Local",
      Xdg_State_Home: "C:/Temp/isolated-state",
    };
    const winLocalAppDataEndpoints = join("C:/Users/tester/AppData/Local", "herdr", "client", "endpoints.json");
    const winLocalAppDataFallback = resolveHerdrSpawnEnv(
      ["--machine", "remote-box", "api", "snapshot"],
      winLocalAppDataEnv,
      (p) => p === winLocalAppDataEndpoints,
    );
    expect(winLocalAppDataFallback.Xdg_State_Home).toBeUndefined();
    expect(winLocalAppDataFallback.LocalAppData).toBe("C:/Users/tester/AppData/Local");

    const winUserProfileEnv = {
      USERPROFILE: "C:/Users/tester",
      XDG_STATE_HOME: "C:/Temp/isolated-state",
      xdg_state_home: "C:/Temp/other-state",
    };
    const winUserProfileEndpoints = join("C:/Users/tester", "AppData", "Local", "herdr", "client", "endpoints.json");
    const winUserProfileFallback = resolveHerdrSpawnEnv(
      ["--machine", "remote-box", "api", "snapshot"],
      winUserProfileEnv,
      (p) => p === winUserProfileEndpoints,
    );
    expect(winUserProfileFallback.XDG_STATE_HOME).toBeUndefined();
    expect(winUserProfileFallback.xdg_state_home).toBeUndefined();

    const remoteWithXdgRegistry = resolveHerdrSpawnEnv(
      ["--machine", "remote-box", "api", "snapshot"],
      baseEnv,
      (p) => p === xdgEndpoints || p === defaultEndpoints,
    );
    expect(remoteWithXdgRegistry).toBe(baseEnv);

    const localCall = resolveHerdrSpawnEnv(
      ["status", "--json"],
      baseEnv,
      (p) => p === defaultEndpoints,
    );
    expect(localCall).toBe(baseEnv);

    const neitherExists = resolveHerdrSpawnEnv(
      ["--machine", "remote-box", "api", "snapshot"],
      baseEnv,
      () => false,
    );
    expect(neitherExists).toBe(baseEnv);
  });

  test("createDefaultTransport passes resolveHerdrSpawnEnv result to spawned herdr child process", async () => {
    const tmpRoot = await mkdtemp(join(tmpdir(), "herdr-spawn-env-"));
    try {
      const fakeHome = join(tmpRoot, "home");
      const isolatedState = join(tmpRoot, "isolated-state");
      const provisionedState = join(tmpRoot, "provisioned-state");
      const logFile = join(tmpRoot, "seen-env.jsonl");
      await mkdir(join(fakeHome, ".local", "state", "herdr", "client"), { recursive: true });
      await writeFile(join(fakeHome, ".local", "state", "herdr", "client", "endpoints.json"), "[]", "utf8");
      await mkdir(join(provisionedState, "herdr", "client"), { recursive: true });
      await writeFile(join(provisionedState, "herdr", "client", "endpoints.json"), "[]", "utf8");
      await mkdir(isolatedState, { recursive: true });

      const fakeHerdrPath = join(tmpRoot, "fake-herdr.mjs");
      await writeFile(
        fakeHerdrPath,
        [
          `#!${process.execPath}`,
          'import { appendFileSync } from "node:fs";',
          `const logPath = ${JSON.stringify(logFile)};`,
          'appendFileSync(logPath, JSON.stringify({ args: process.argv.slice(2), xdg: process.env.XDG_STATE_HOME ?? null }) + "\\n");',
          'if (process.argv.includes("--machine")) {',
          '  process.stdout.write(JSON.stringify({ result: { snapshot: { workspaces: [] } } }));',
          '} else {',
          '  process.stdout.write(JSON.stringify({ server: { running: true, compatible: true } }));',
          '}',
        ].join("\n"),
        "utf8",
      );
      await chmod(fakeHerdrPath, 0o755);

      const isolatedDriver = createDriver({
        herdrBin: fakeHerdrPath,
        env: { ...process.env, HOME: fakeHome, XDG_STATE_HOME: isolatedState },
      });
      expect(await isolatedDriver.available("remote-box")).toBe(true);
      expect(await isolatedDriver.available(null)).toBe(true);

      const provisionedDriver = createDriver({
        herdrBin: fakeHerdrPath,
        env: { ...process.env, HOME: fakeHome, XDG_STATE_HOME: provisionedState },
      });
      expect(await provisionedDriver.available("remote-box")).toBe(true);

      const records = (await readFile(logFile, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(records).toEqual([
        { args: ["--machine", "remote-box", "api", "snapshot"], xdg: null },
        { args: ["status", "--json"], xdg: isolatedState },
        { args: ["--machine", "remote-box", "api", "snapshot"], xdg: provisionedState },
      ]);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  test("every session-accepting method rejects malformed session references with LaneError", async () => {
    const { transport } = createFakeTransport(() => ({ code: 0, stdout: "{}" }));
    const driver = createDriver({ transport, env: {} });
    const bad = "not-a-herdr-ref";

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

  test("herdrArgs builds local, named-session, and remote machine argument lists", () => {
    expect(herdrArgs(null, ["status", "--json"])).toEqual(["status", "--json"]);
    expect(herdrArgs(null, ["status", "--json"], "probe-iso")).toEqual([
      "--session",
      "probe-iso",
      "status",
      "--json",
    ]);
    expect(herdrArgs("linux-box", ["api", "snapshot"], "probe-iso")).toEqual([
      "--machine",
      "linux-box",
      "api",
      "snapshot",
    ]);
  });

  test("translateKey converts tmux key names to Herdr canonical names", () => {
    const cases = [
      ["Enter", "enter"],
      ["Escape", "esc"],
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
      ["C-M-Escape", "ctrl+alt+esc"],
      ["q", "q"],
    ];
    for (const [tmuxKey, expected] of cases) {
      expect(translateKey(tmuxKey)).toBe(expected);
    }
    expect(() => translateKey("")).toThrow(LaneError);
    expect(() => translateKey(null)).toThrow(LaneError);
  });

  test("groupedSessionLabel implements source_tab naming and local collision suffix", () => {
    expect(
      groupedSessionLabel({ callerTabLabel: "", callerWorkspaceLabel: "main", project: "alpha", isLocal: true }),
    ).toBe("alpha");
    expect(
      groupedSessionLabel({
        callerTabLabel: "Window 89abcdef",
        callerWorkspaceLabel: "main",
        project: "alpha",
        isLocal: true,
      }),
    ).toBe("alpha");
    expect(
      groupedSessionLabel({
        callerTabLabel: "feature-tab",
        callerWorkspaceLabel: "main",
        project: "alpha",
        isLocal: true,
      }),
    ).toBe("feature-tab");
    expect(
      groupedSessionLabel({
        callerTabLabel: "alpha",
        callerWorkspaceLabel: "alpha",
        project: "alpha",
        isLocal: true,
      }),
    ).toBe("alpha (worktrees)");
    expect(
      groupedSessionLabel({
        callerTabLabel: "alpha",
        callerWorkspaceLabel: "alpha",
        project: "alpha",
        isLocal: false,
      }),
    ).toBe("alpha");
    expect(
      groupedSessionLabel({ callerTabLabel: null, callerWorkspaceLabel: null, project: "", isLocal: true }),
    ).toBe("worktrees");
  });

  test("wrapForNonPosixShell leaves POSIX/Windows shells untouched and wraps fish/nu/csh/tcsh", () => {
    const cmd = "FOO='bar' echo hi";
    for (const untouched of [
      "sh",
      "bash",
      "zsh",
      "-zsh",
      "/bin/bash",
      "dash",
      "ksh",
      "mksh",
      "ash",
      "pdksh",
      "pwsh",
      "pwsh.exe",
      "powershell",
      "cmd",
      "login",
      "/usr/bin/login",
      null,
    ]) {
      expect(wrapForNonPosixShell(cmd, untouched)).toBe(cmd);
    }
    expect(wrapForNonPosixShell(cmd, "fish")).toBe("sh -c 'FOO=\\'bar\\' echo hi'");
    expect(wrapForNonPosixShell("echo a\\b 'c'", "fish")).toBe("sh -c 'echo a\\\\b \\'c\\''");
    expect(wrapForNonPosixShell('echo "hi"', "nu")).toBe('sh -c "echo \\"hi\\""');
    expect(wrapForNonPosixShell('echo "hi"', "nushell")).toBe('sh -c "echo \\"hi\\""');
    expect(wrapForNonPosixShell(cmd, "/usr/bin/csh")).toBe("sh -c 'FOO='\\''bar'\\'' echo hi'");
    expect(wrapForNonPosixShell(cmd, "tcsh")).toBe("sh -c 'FOO='\\''bar'\\'' echo hi'");
  });

  test("ratioFromPercentage converts percentage to clamped target-pane ratio", () => {
    expect(ratioFromPercentage(undefined)).toBe(0.5);
    expect(ratioFromPercentage(30)).toBe(0.7);
    expect(ratioFromPercentage(50)).toBe(0.5);
    expect(ratioFromPercentage(100)).toBe(0.05);
    expect(ratioFromPercentage(1)).toBe(0.95);
    expect(ratioFromPercentage(0)).toBe(0.5);
  });

  test("reportsState matches the 22 built-in screen-detected CLIs plus kiro-cli alias", () => {
    const driver = createDriver();
    const expectedReported = [
      "pi",
      "claude",
      "codex",
      "gemini",
      "cursor",
      "devin",
      "agy",
      "cline",
      "opencode",
      "copilot",
      "kimi",
      "kiro",
      "kiro-cli",
      "droid",
      "amp",
      "grok",
      "hermes",
      "kilo",
      "qodercli",
      "qwen",
      "letta",
      "maki",
      "muse",
    ];
    for (const kind of expectedReported) {
      expect(REPORTED_AGENT_KINDS.has(kind)).toBe(true);
      expect(driver.reportsState(kind)).toBe(true);
    }
    for (const kind of ["omp", "mastracode", "vibe", "unknown-cli", ""]) {
      expect(driver.reportsState(kind)).toBe(false);
    }
  });
});

describe("Herdr driver local exec & put behavior", () => {
  test("local exec runs argv directly with cwd/env/exit code and timeout returns code 1 (not 124)", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "herdr-local-exec-"));
    try {
      const driver = createDriver();
      const ok = await driver.exec(
        null,
        [
          process.execPath,
          "-e",
          'process.stdout.write(JSON.stringify({cwd:process.cwd(),v:process.env.LANE_T}));process.stderr.write("err-msg");',
        ],
        { cwd: tmp, env: { LANE_T: "yes" } },
      );
      expect(ok.code).toBe(0);
      expect(ok.stderr).toBe("err-msg");
      expect(JSON.parse(ok.stdout).v).toBe("yes");

      const fail = await driver.exec(null, [process.execPath, "-e", "process.exit(9)"], { cwd: tmp });
      expect(fail.code).toBe(9);

      const timed = await driver.exec(null, [process.execPath, "-e", "setTimeout(()=>{},60000)"], {
        timeoutMs: 80,
      });
      expect(timed.code).toBe(1);
      expect(timed.code).not.toBe(124);
      expect(timed.stderr).toContain("timed out");

      await expect(driver.exec(null, [], {})).rejects.toThrow(LaneError);
      await expect(driver.exec(null, ["bad\0arg"], {})).rejects.toThrow(LaneError);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("local put creates parent dirs, preserves mode, and replaces atomically preserving hard links", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "herdr-local-put-"));
    try {
      const driver = createDriver();
      const src = join(tmp, "src.sh");
      const dst = join(tmp, "nested", "dst.sh");
      const hardlink = join(tmp, "orig-link.sh");

      await writeFile(src, "v1\n", "utf8");
      await chmod(src, 0o755);
      await driver.put(null, src, dst);
      expect(await readFile(dst, "utf8")).toBe("v1\n");
      expect((await stat(dst)).mode & 0o777).toBe(0o755);

      await link(dst, hardlink);
      await writeFile(src, "v2\n", "utf8");
      await driver.put(null, src, dst);
      expect(await readFile(dst, "utf8")).toBe("v2\n");
      expect(await readFile(hardlink, "utf8")).toBe("v1\n");

      await expect(driver.put(null, "", dst)).rejects.toThrow(LaneError);
      await expect(driver.put(null, src, "")).rejects.toThrow(LaneError);
      await expect(driver.put(null, join(tmp, "missing.txt"), dst)).rejects.toThrow(LaneError);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("Herdr driver fake-transport unit tests (all 19 methods, local & remote)", () => {
  for (const host of [null, "linux-box"]) {
    const label = host === null ? "local (host=null)" : `remote (host=${host})`;
    const expectPrefixAndNoDoubleDash = (args) => {
      if (host === null) {
        expect(args[0]).not.toBe("--machine");
      } else {
        expect(args.slice(0, 2)).toEqual(["--machine", host]);
      }
      expect(args).not.toContain("--");
    };

    test(`${label}: available and epoch`, async () => {
      let mode = "ok";
      const { transport, calls } = createFakeTransport((args) => {
        const sub = stripPrefix(args);
        if (sub[0] === "status") {
          if (mode === "ok") {
            return { stdout: JSON.stringify({ server: { running: true, compatible: true, socket: "/tmp/h.sock" } }) };
          }
          if (mode === "incompatible") {
            return { stdout: JSON.stringify({ server: { running: true, compatible: false } }) };
          }
          return { stdout: JSON.stringify({ server: { running: false, compatible: null } }) };
        }
        if (sub[0] === "api" && sub[1] === "snapshot") {
          if (mode === "ok") {
            return { stdout: JSON.stringify({ result: { type: "session_snapshot", snapshot: { workspaces: [], tabs: [], panes: [] } } }) };
          }
          return { code: 1, stderr: '{"error":{"code":"server_not_running","message":"down"}}' };
        }
        return { code: 1, stderr: "unexpected" };
      });

      const driver = createDriver({ transport, env: {} });
      expect(await driver.available(host)).toBe(true);
      expect(await driver.epoch(host)).toBeNull();

      mode = host === null ? "incompatible" : "down";
      expect(await driver.available(host)).toBe(false);

      mode = "down";
      expect(await driver.available(host)).toBe(false);

      for (const call of calls) expectPrefixAndNoDoubleDash(call.args);
    });

    test(`${label}: send (type & paste & multiline), keys, capture, alive, rename, focus, close`, async () => {
      const winRef = encodeRef({
        v: 1,
        kind: "window",
        host,
        workspaceId: "ws-1",
        tabId: "tab-1",
        paneId: "pane-1",
      });
      const sessRef = encodeRef({
        v: 1,
        kind: "session",
        host,
        workspaceId: "ws-2",
        tabId: "tab-2",
        paneId: "pane-2",
      });
      const paneRef = encodeRef({
        v: 1,
        kind: "pane",
        host,
        workspaceId: "ws-1",
        tabId: "tab-1",
        paneId: "pane-3",
      });

      const sleeps = [];
      let socketFocusOk = true;
      const { transport, calls, sockets } = createFakeTransport(
        (args) => {
          const sub = stripPrefix(args);
          if (sub[0] === "status") {
            return { stdout: JSON.stringify({ server: { running: true, socket: "/tmp/herdr-test.sock" } }) };
          }
          if (sub[0] === "pane" && sub[1] === "read") {
            return { stdout: "\x1b[32mline1\x1b[0m\nline2\nline3\n" };
          }
          if (sub[0] === "pane" && sub[1] === "get") {
            if (sub[2] === "pane-3") {
              return { code: 1, stderr: JSON.stringify({ error: { code: "pane_not_found", message: "pane not found" } }) };
            }
            return { stdout: JSON.stringify({ result: { type: "pane_info", pane: { pane_id: sub[2] } } }) };
          }
          if (sub[0] === "agent" && sub[1] === "focus") {
            return { code: 1, stderr: JSON.stringify({ error: { code: "agent_not_found", message: "no agent" } }) };
          }
          if (sub[0] === "pane" && sub[1] === "close" && sub[2] === "pane-3") {
            return { code: 1, stderr: JSON.stringify({ error: { code: "pane_not_found", message: "already closed" } }) };
          }
          return { code: 0, stdout: JSON.stringify({ result: { type: "ok" } }) };
        },
        (_sockPath, req, ctrl) => {
          queueMicrotask(() => {
            if (req.method === "pane.focus") {
              if (socketFocusOk) ctrl.emitMessage({ id: req.id, result: { type: "ok" } });
              else ctrl.emitMessage({ id: req.id, error: { code: "internal", message: "socket failed" } });
            }
          });
        },
      );

      const driver = createDriver({
        transport,
        env: {},
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });

      await driver.send(winRef, "hello", { submit: true, paste: false });
      await driver.send(winRef, "m1\nm2", { submit: true, paste: false });
      await driver.send(winRef, "p1\np2", { submit: true, paste: true });
      await driver.send(winRef, "no-submit", { submit: false, paste: true });
      await driver.keys(winRef, ["C-c", "Escape", "BTab", "Enter"]);
      await driver.keys(winRef, []);

      expect(await driver.capture(winRef, {})).toBe("\x1b[32mline1\x1b[0m\nline2\nline3\n");
      expect(await driver.capture(winRef, { lines: 2 })).toBe("line2\nline3");
      expect(await driver.capture(winRef, { lines: 0 })).toBe("");

      expect(await driver.alive(winRef)).toBe(true);
      expect(await driver.alive(paneRef)).toBe(false);

      await driver.rename(winRef, "renamed-tab");
      await driver.rename(sessRef, "renamed-ws");
      await driver.rename(paneRef, "renamed-pane");

      await driver.focus(winRef);
      if (host === null) {
        expect(sockets.length).toBe(1);
        expect(sockets[0].requestObj.method).toBe("pane.focus");
        expect(sockets[0].requestObj.params).toEqual({ pane_id: "pane-1" });

        socketFocusOk = false;
        await driver.focus(sessRef);
      } else {
        await driver.focus(sessRef);
      }

      await driver.close(paneRef);
      await driver.close(winRef);
      await driver.close(sessRef);

      const stripped = calls.map((c) => stripPrefix(c.args));
      expect(stripped).toContainEqual(["pane", "send-text", "pane-1", "hello"]);
      expect(stripped).toContainEqual(["pane", "send-text", "pane-1", "\x1b[200~p1\np2\x1b[201~"]);
      expect(stripped).toContainEqual(["pane", "send-text", "pane-1", "\x1b[200~no-submit\x1b[201~"]);
      expect(stripped).toContainEqual(["pane", "send-keys", "pane-1", "enter"]);
      expect(stripped).toContainEqual(["pane", "send-keys", "pane-1", "ctrl+c", "esc", "shift+tab", "enter"]);
      expect(stripped).toContainEqual(["pane", "read", "pane-1", "--source", "recent-unwrapped"]);
      expect(stripped).toContainEqual(["pane", "read", "pane-1", "--source", "recent-unwrapped", "--lines", "2"]);
      expect(stripped).toContainEqual(["tab", "rename", "tab-1", "renamed-tab"]);
      expect(stripped).toContainEqual(["workspace", "rename", "ws-2", "renamed-ws"]);
      expect(stripped).toContainEqual(["pane", "rename", "pane-3", "renamed-pane"]);
      expect(stripped).toContainEqual(["workspace", "focus", "ws-2"]);
      expect(stripped).toContainEqual(["tab", "focus", "tab-2"]);
      expect(stripped).toContainEqual(["agent", "focus", "pane-2"]);
      expect(stripped).toContainEqual(["pane", "close", "pane-3"]);
      expect(stripped).toContainEqual(["tab", "close", "tab-1"]);
      expect(stripped).toContainEqual(["workspace", "close", "ws-2"]);

      expect(sleeps).toEqual([100, 100]);

      for (const call of calls) expectPrefixAndNoDoubleDash(call.args);
    });

    test(`${label}: send non-paste delivers leading-dash text without -- and splits global-flag tokens`, async () => {
      const winRef = encodeRef({
        v: 1,
        kind: "window",
        host,
        workspaceId: "ws-1",
        tabId: "tab-1",
        paneId: "pane-1",
      });

      let failNext = false;
      const { transport, calls } = createFakeTransport(() => {
        if (failNext) {
          failNext = false;
          return { code: 1, stderr: JSON.stringify({ error: { code: "internal", message: "send failed" } }) };
        }
        return { code: 0, stdout: "" };
      });

      const driver = createDriver({ transport, env: {} });

      for (const single of ["-n", "--help", "--", "---session", "--session foo"]) {
        calls.length = 0;
        await driver.send(winRef, single, { submit: false, paste: false });
        expect(calls.map((c) => stripPrefix(c.args))).toEqual([["pane", "send-text", "pane-1", single]]);
        if (single !== "--") {
          for (const call of calls) expectPrefixAndNoDoubleDash(call.args);
        }
      }

      for (const flag of [
        "--session",
        "--session=foo",
        "--remote",
        "--remote=box",
        "--remote-keybindings",
        "--remote-keybindings=local",
      ]) {
        calls.length = 0;
        const submit = flag === "--remote-keybindings=local";
        await driver.send(winRef, flag, { submit, paste: false });
        const expected = [
          ["pane", "send-text", "pane-1", "-"],
          ["pane", "send-text", "pane-1", flag.slice(1)],
        ];
        if (submit) expected.push(["pane", "send-keys", "pane-1", "enter"]);
        expect(calls.map((c) => stripPrefix(c.args))).toEqual(expected);
        for (const call of calls) expectPrefixAndNoDoubleDash(call.args);
      }

      calls.length = 0;
      failNext = true;
      await expect(driver.send(winRef, "--session=foo", { submit: true, paste: false })).rejects.toThrow(LaneError);
      expect(calls.map((c) => stripPrefix(c.args))).toEqual([["pane", "send-text", "pane-1", "-"]]);
      for (const call of calls) expectPrefixAndNoDoubleDash(call.args);
    });

    test(`${label}: open (window, session, multi-pane, group, focus, zoom, run, argv) and split`, async () => {
      let splitSeq = 0;
      let tabSeq = 0;
      let wsSeq = 0;
      let shellForProcessInfo = "fish";

      const { transport, calls } = createFakeTransport(
        (args) => {
          const sub = stripPrefix(args);
          if (sub[0] === "status") {
            return { stdout: JSON.stringify({ server: { running: true, socket: "/tmp/h.sock" } }) };
          }
          if (sub[0] === "api" && sub[1] === "snapshot") {
            return {
              stdout: JSON.stringify({
                result: {
                  type: "session_snapshot",
                  snapshot: {
                    focused_workspace_id: "ws-base",
                    focused_tab_id: "tab-caller",
                    focused_pane_id: "pane-caller",
                    workspaces: [
                      { workspace_id: "ws-base", label: "alpha", active_tab_id: "tab-caller" },
                      { workspace_id: "ws-grp-existing", label: "existing-group", active_tab_id: "tab-ge" },
                    ],
                    tabs: [
                      { tab_id: "tab-caller", workspace_id: "ws-base", label: "alpha" },
                      { tab_id: "tab-ge", workspace_id: "ws-grp-existing", label: "t0" },
                    ],
                    panes: [
                      { pane_id: "pane-caller", workspace_id: "ws-base", tab_id: "tab-caller", focused: true },
                    ],
                  },
                },
              }),
            };
          }
          if (sub[0] === "workspace" && sub[1] === "create") {
            wsSeq += 1;
            return {
              stdout: JSON.stringify({
                result: {
                  type: "workspace_created",
                  workspace: { workspace_id: `ws-new-${wsSeq}` },
                  tab: { tab_id: `tab-ws-${wsSeq}` },
                  root_pane: { pane_id: `pane-ws-${wsSeq}` },
                },
              }),
            };
          }
          if (sub[0] === "tab" && sub[1] === "create") {
            tabSeq += 1;
            return {
              stdout: JSON.stringify({
                result: {
                  type: "tab_created",
                  tab: { tab_id: `tab-new-${tabSeq}` },
                  root_pane: { pane_id: `pane-tab-${tabSeq}` },
                },
              }),
            };
          }
          if (sub[0] === "pane" && sub[1] === "split") {
            splitSeq += 1;
            return {
              stdout: JSON.stringify({
                result: {
                  type: "pane_info",
                  pane: { pane_id: `pane-sp-${splitSeq}`, workspace_id: "ws-base", tab_id: "tab-new-1" },
                },
              }),
            };
          }
          if (sub[0] === "pane" && sub[1] === "process-info") {
            return {
              stdout: JSON.stringify({
                result: {
                  type: "pane_process_info",
                  process_info: {
                    pane_id: sub[3],
                    foreground_processes: [{ pid: 100, name: shellForProcessInfo }],
                  },
                },
              }),
            };
          }
          return { code: 0, stdout: JSON.stringify({ result: { type: "ok" } }) };
        },
        (_sockPath, req, ctrl) => {
          queueMicrotask(() => {
            if (req.method === "pane.focus") {
              ctrl.emitMessage({ id: req.id, result: { type: "ok" } });
            }
          });
        },
      );

      const driver = createDriver({
        transport,
        env: { HERDR_WORKSPACE_ID: "ws-base", HERDR_TAB_ID: "tab-caller" },
        execNodeBin: "node",
      });

      const winRef = await driver.open(host, {
        name: "win-one",
        cwd: "/repo",
        env: { BASE: "1" },
        mode: "window",
        focus: false,
        windows: [
          {
            panes: [
              { name: "p0", run: "echo hi", env: { P0: "a" } },
              { name: "p1", argv: ["node", "-e", "1"], agent: true, split: "horizontal", percentage: 30, zoom: true },
              { name: "skipped", run: "echo skip" },
              { name: "p3", run: "echo bottom", split: "vertical", target: 0 },
            ],
          },
        ],
      });

      expect(decodeRef(winRef)).toEqual({
        v: 1,
        kind: "window",
        host,
        workspaceId: "ws-base",
        tabId: "tab-new-1",
        paneId: "pane-sp-1",
      });

      const stripped1 = calls.map((c) => stripPrefix(c.args));
      expect(stripped1.some((a) => a[0] === "workspace" && a[1] === "focus")).toBe(false);
      expect(stripped1.some((a) => a[0] === "tab" && a[1] === "focus")).toBe(false);
      expect(stripped1.some((a) => a[0] === "pane" && a[1] === "zoom")).toBe(false);
      expect(stripped1).toContainEqual(["pane", "rename", "pane-tab-1", "p0"]);
      expect(stripped1).toContainEqual(["pane", "rename", "pane-sp-1", "p1"]);
      expect(stripped1).toContainEqual(["pane", "rename", "pane-sp-2", "p3"]);
      expect(stripped1).toContainEqual(["pane", "run", "pane-tab-1", "sh -c 'echo hi'"]);
      const split1Args = stripped1.find((a) => a[0] === "pane" && a[1] === "split" && a[2] === "pane-tab-1" && a[4] === "right");
      expect(split1Args).toBeDefined();
      expect(split1Args).toContain("--ratio");
      expect(split1Args).toContain("0.7");
      expect(split1Args).toContain("--no-focus");
      const split1Env = extractEnvFlags(split1Args);
      expect(split1Env.BASE).toBe("1");
      expect(JSON.parse(Buffer.from(split1Env.LANE_HERDR_ARGV, "base64").toString("utf8"))).toEqual([
        "node",
        "-e",
        "1",
      ]);
      expect(split1Env.LANE_HERDR_E).toBe("base64");
      const run1 = stripped1.find((a) => a[0] === "pane" && a[1] === "run" && a[2] === "pane-sp-1");
      expect(run1[3].startsWith('exec node -e "')).toBe(true);
      const split2Args = stripped1.find((a) => a[0] === "pane" && a[1] === "split" && a[4] === "down");
      expect(split2Args[2]).toBe("pane-tab-1");

      calls.length = 0;
      shellForProcessInfo = "pwsh.exe";
      await driver.open(host, {
        name: "grp-tab",
        cwd: "/repo",
        mode: "window",
        group: { project: "alpha" },
        focus: false,
        windows: [{ panes: [{ argv: ["node", "-v"] }] }],
      });
      if (host === null) {
        const grpWsCreate = calls.map((c) => stripPrefix(c.args)).find((a) => a[0] === "workspace" && a[1] === "create");
        expect(grpWsCreate).toBeDefined();
        const labelIdx = grpWsCreate.indexOf("--label");
        expect(grpWsCreate[labelIdx + 1]).toBe("alpha (worktrees)");
      } else {
        const grpTabCreate = calls.map((c) => stripPrefix(c.args)).find((a) => a[0] === "tab" && a[1] === "create");
        expect(grpTabCreate).toBeDefined();
        expect(grpTabCreate[grpTabCreate.indexOf("--workspace") + 1]).toBe("ws-base");
      }
      const pwshRun = calls.map((c) => stripPrefix(c.args)).find((a) => a[0] === "pane" && a[1] === "run");
      expect(pwshRun[3]).toContain("& node -e");
      expect(pwshRun[3]).toContain("exit $LASTEXITCODE");

      calls.length = 0;
      shellForProcessInfo = "zsh";
      const expectedWsNum = wsSeq + 1;
      const sessRef = await driver.open(host, {
        name: "sess-multi",
        cwd: "/repo",
        mode: "session",
        focus: true,
        windows: [
          { name: "editor", panes: [{ run: "vim" }] },
          { name: "logs", panes: [{ run: "tail -f log", focus: true }] },
        ],
      });
      const decodedSess = decodeRef(sessRef);
      expect(decodedSess.kind).toBe("session");
      expect(decodedSess.tabId).toBe(`tab-ws-${expectedWsNum}`);
      expect(decodedSess.paneId).toBe(`pane-ws-${expectedWsNum}`);
      const sessCalls = calls.map((c) => stripPrefix(c.args));
      expect(sessCalls).toContainEqual(["tab", "rename", `tab-ws-${expectedWsNum}`, "editor"]);
      expect(sessCalls).toContainEqual(["pane", "run", `pane-ws-${expectedWsNum}`, "vim"]);

      calls.length = 0;
      const childRef = await driver.split(winRef, {
        cwd: "/repo",
        split: "vertical",
        percentage: 25,
        name: "helper",
        run: "echo split",
        focus: true,
        zoom: true,
      });
      expect(decodeRef(childRef).kind).toBe("pane");
      const spCalls = calls.map((c) => stripPrefix(c.args));
      const spCall = spCalls.find((a) => a[0] === "pane" && a[1] === "split");
      expect(spCall).toEqual([
        "pane",
        "split",
        "pane-sp-1",
        "--direction",
        "down",
        "--ratio",
        "0.75",
        "--cwd",
        "/repo",
        "--focus",
      ]);
      expect(spCalls).toContainEqual(["pane", "rename", "pane-sp-3", "helper"]);
      expect(spCalls).toContainEqual(["pane", "run", "pane-sp-3", "echo split"]);
      expect(spCalls).toContainEqual(["pane", "zoom", "pane-sp-3", "--on"]);

      for (const call of calls) expectPrefixAndNoDoubleDash(call.args);
    });

    test(`${label}: find (exact, prefix non-match, workspace vs tab), adopt, isCurrent`, async () => {
      const { transport, calls } = createFakeTransport((args) => {
        const sub = stripPrefix(args);
        if (sub[0] === "api" && sub[1] === "snapshot") {
          return {
            stdout: JSON.stringify({
              result: {
                type: "session_snapshot",
                snapshot: {
                  focused_workspace_id: "ws-2",
                  focused_tab_id: "tab-2a",
                  focused_pane_id: "pane-2a",
                  workspaces: [
                    { workspace_id: "ws-1", label: "proj-alpha", active_tab_id: "tab-1a" },
                    { workspace_id: "ws-2", label: "proj-beta", active_tab_id: "tab-2a" },
                  ],
                  tabs: [
                    { tab_id: "tab-1a", workspace_id: "ws-1", label: "shared-tab" },
                    { tab_id: "tab-2a", workspace_id: "ws-2", label: "shared-tab" },
                    { tab_id: "tab-2b", workspace_id: "ws-2", label: "unique-tab" },
                  ],
                  panes: [
                    { pane_id: "pane-1a", workspace_id: "ws-1", tab_id: "tab-1a", focused: true },
                    { pane_id: "pane-2a", workspace_id: "ws-2", tab_id: "tab-2a", focused: true },
                    { pane_id: "pane-2b", workspace_id: "ws-2", tab_id: "tab-2b", focused: false },
                  ],
                },
              },
            }),
          };
        }
        return { code: 0, stdout: "{}" };
      });

      const driver = createDriver({
        transport,
        env: { HERDR_WORKSPACE_ID: "ws-1", HERDR_TAB_ID: "tab-1a", HERDR_PANE_ID: "pane-1a" },
      });

      const foundWs = await driver.find(host, "proj-alpha");
      expect(decodeRef(foundWs)).toEqual({
        v: 1,
        kind: "session",
        host,
        workspaceId: "ws-1",
        tabId: "tab-1a",
        paneId: "pane-1a",
      });

      expect(await driver.find(host, "proj-alp")).toBeNull();
      expect(await driver.find(host, "unique-ta")).toBeNull();
      expect(await driver.find(host, "")).toBeNull();

      const foundShared = await driver.find(host, "shared-tab");
      expect(decodeRef(foundShared).workspaceId).toBe(host === null ? "ws-1" : "ws-2");

      expect(decodeRef(await driver.adopt(host, "pane-2b"))).toEqual({
        v: 1,
        kind: "pane",
        host,
        workspaceId: "ws-2",
        tabId: "tab-2b",
        paneId: "pane-2b",
      });
      expect(decodeRef(await driver.adopt(host, "tab-2b"))).toEqual({
        v: 1,
        kind: "window",
        host,
        workspaceId: "ws-2",
        tabId: "tab-2b",
        paneId: "pane-2b",
      });
      expect(decodeRef(await driver.adopt(host, "ws-2"))).toEqual({
        v: 1,
        kind: "session",
        host,
        workspaceId: "ws-2",
        tabId: "tab-2a",
        paneId: "pane-2a",
      });
      expect(await driver.adopt(host, "does-not-exist")).toBeNull();

      expect(await driver.isCurrent(foundWs)).toBe(host === null);
      const tab1Ref = encodeRef({ v: 1, kind: "window", host, workspaceId: "ws-1", tabId: "tab-1a", paneId: "pane-1a" });
      const pane1Ref = encodeRef({ v: 1, kind: "pane", host, workspaceId: "ws-1", tabId: "tab-1a", paneId: "pane-1a" });
      const otherRef = encodeRef({ v: 1, kind: "pane", host, workspaceId: "ws-2", tabId: "tab-2b", paneId: "pane-2b" });
      expect(await driver.isCurrent(tab1Ref)).toBe(host === null);
      expect(await driver.isCurrent(pane1Ref)).toBe(host === null);
      expect(await driver.isCurrent(otherRef)).toBe(false);

      for (const call of calls) expectPrefixAndNoDoubleDash(call.args);
    });

    test(`${label}: open honors parentSession (create, reuse, precedence, defaults, validation, rollback)`, async () => {
      let wsSeq = 0;
      let tabSeq = 0;
      let failSplit = false;
      /** @type {Array<{ workspace_id: string, label: string, active_tab_id: string }>} */
      const workspaces = [
        { workspace_id: "ws-default", label: "default-ws", active_tab_id: "tab-default" },
        { workspace_id: "ws-caller", label: "caller-ws", active_tab_id: "tab-caller" },
        { workspace_id: "ws-group", label: "group-ws", active_tab_id: "tab-group" },
        { workspace_id: "ws-parent-existing", label: "existing-parent", active_tab_id: "tab-pe" },
      ];

      const { transport, calls } = createFakeTransport((args) => {
        const sub = stripPrefix(args);
        if (sub[0] === "api" && sub[1] === "snapshot") {
          return {
            stdout: JSON.stringify({
              result: {
                type: "session_snapshot",
                snapshot: {
                  focused_workspace_id: "ws-caller",
                  focused_tab_id: "tab-caller",
                  focused_pane_id: "pane-caller",
                  workspaces,
                  tabs: [
                    { tab_id: "tab-default", workspace_id: "ws-default", label: "default-tab" },
                    { tab_id: "tab-caller", workspace_id: "ws-caller", label: "caller-tab" },
                    { tab_id: "tab-group", workspace_id: "ws-group", label: "group-tab" },
                    { tab_id: "tab-pe", workspace_id: "ws-parent-existing", label: "pe-tab" },
                  ],
                  panes: [],
                },
              },
            }),
          };
        }
        if (sub[0] === "workspace" && sub[1] === "create") {
          wsSeq += 1;
          const wsId = `ws-ps-${wsSeq}`;
          const tabId = `tab-ps-${wsSeq}`;
          const paneId = `pane-ps-${wsSeq}`;
          const labelIdx = sub.indexOf("--label");
          const wsLabel = labelIdx >= 0 ? sub[labelIdx + 1] : `ws-${wsSeq}`;
          workspaces.push({ workspace_id: wsId, label: wsLabel, active_tab_id: tabId });
          return {
            stdout: JSON.stringify({
              result: {
                type: "workspace_created",
                workspace: { workspace_id: wsId },
                tab: { tab_id: tabId },
                root_pane: { pane_id: paneId },
              },
            }),
          };
        }
        if (sub[0] === "tab" && sub[1] === "create") {
          tabSeq += 1;
          return {
            stdout: JSON.stringify({
              result: {
                type: "tab_created",
                tab: { tab_id: `tab-reused-${tabSeq}` },
                root_pane: { pane_id: `pane-reused-${tabSeq}` },
              },
            }),
          };
        }
        if (sub[0] === "pane" && sub[1] === "split") {
          if (failSplit) {
            return { code: 1, stderr: JSON.stringify({ error: { code: "internal", message: "split boom" } }) };
          }
          return {
            stdout: JSON.stringify({
              result: {
                type: "pane_info",
                pane: { pane_id: "pane-split-ok" },
              },
            }),
          };
        }
        return { code: 0, stdout: JSON.stringify({ result: { type: "ok" } }) };
      });

      const driver = createDriver({
        transport,
        defaultWorkspace: "ws-default",
        env: { HERDR_WORKSPACE_ID: "ws-caller", HERDR_TAB_ID: "tab-caller" },
      });

      for (const badParent of [123, { name: "x" }, ["x"], true, "bad\0parent"]) {
        await expect(
          driver.open(host, {
            name: "bad-ps",
            cwd: "/repo",
            mode: "window",
            parentSession: /** @type {any} */ (badParent),
            focus: false,
            windows: [{ panes: [{}] }],
          }),
        ).rejects.toThrow(LaneError);
      }
      await expect(
        driver.open(host, {
          name: "session-with-ps",
          cwd: "/repo",
          mode: "session",
          parentSession: "existing-parent",
          focus: false,
          windows: [{ panes: [{}] }],
        }),
      ).rejects.toThrow(LaneError);
      expect(calls.length).toBe(0);

      const sessNullRef = await driver.open(host, {
        name: "sess-null-ps",
        cwd: "/repo",
        mode: "session",
        parentSession: null,
        focus: false,
        windows: [{ panes: [{}] }],
      });
      expect(decodeRef(sessNullRef)).toEqual({
        v: 1,
        kind: "session",
        host,
        workspaceId: "ws-ps-1",
        tabId: "tab-ps-1",
        paneId: "pane-ps-1",
      });

      const sessOmittedRef = await driver.open(host, {
        name: "sess-omitted-ps",
        cwd: "/repo",
        mode: "session",
        focus: false,
        windows: [{ panes: [{}] }],
      });
      expect(decodeRef(sessOmittedRef).kind).toBe("session");

      const callsBeforeCreate = calls.length;
      const literalParent = "$(echo x) ; echo 'quoted'";
      const createdRef = await driver.open(host, {
        name: "win-literal",
        cwd: "/repo",
        mode: "window",
        parentSession: literalParent,
        group: { project: "group-ws" },
        focus: false,
        windows: [{ panes: [{}] }],
      });
      expect(decodeRef(createdRef)).toEqual({
        v: 1,
        kind: "window",
        host,
        workspaceId: "ws-ps-3",
        tabId: "tab-ps-3",
        paneId: "pane-ps-3",
      });
      const createSlice = calls.slice(callsBeforeCreate).map((c) => stripPrefix(c.args));
      expect(createSlice).toContainEqual([
        "workspace",
        "create",
        "--label",
        literalParent,
        "--cwd",
        "/repo",
        "--no-focus",
      ]);
      expect(createSlice).toContainEqual(["tab", "rename", "tab-ps-3", "win-literal"]);

      const callsBeforeReuse = calls.length;
      const reusedRef = await driver.open(host, {
        name: "win-reused",
        cwd: "/repo",
        mode: "window",
        parentSession: "existing-parent",
        group: { project: "group-ws" },
        focus: false,
        windows: [{ panes: [{}] }],
      });
      expect(decodeRef(reusedRef)).toEqual({
        v: 1,
        kind: "window",
        host,
        workspaceId: "ws-parent-existing",
        tabId: "tab-reused-1",
        paneId: "pane-reused-1",
      });
      const reuseSlice = calls.slice(callsBeforeReuse).map((c) => stripPrefix(c.args));
      expect(reuseSlice.some((sub) => sub[0] === "workspace" && sub[1] === "create")).toBe(false);
      expect(reuseSlice).toContainEqual([
        "tab",
        "create",
        "--workspace",
        "ws-parent-existing",
        "--label",
        "win-reused",
        "--cwd",
        "/repo",
        "--no-focus",
      ]);

      for (const [winName, ps] of [
        ["win-omitted", undefined],
        ["win-null", null],
        ["win-empty", ""],
      ]) {
        const ref = await driver.open(host, {
          name: /** @type {string} */ (winName),
          cwd: "/repo",
          mode: "window",
          ...(ps !== undefined ? { parentSession: /** @type {any} */ (ps) } : {}),
          focus: false,
          windows: [{ panes: [{}] }],
        });
        expect(decodeRef(ref).workspaceId).toBe("ws-default");
      }

      failSplit = true;
      const callsBeforeRollbackCreate = calls.length;
      await expect(
        driver.open(host, {
          name: "rb-create",
          cwd: "/repo",
          mode: "window",
          parentSession: "brand-new-rollback-ws",
          focus: false,
          windows: [{ panes: [{}, { split: "horizontal" }] }],
        }),
      ).rejects.toThrow(LaneError);
      const rbCreateSlice = calls.slice(callsBeforeRollbackCreate).map((c) => stripPrefix(c.args));
      expect(rbCreateSlice).toContainEqual(["workspace", "close", "ws-ps-4"]);

      const callsBeforeRollbackReuse = calls.length;
      await expect(
        driver.open(host, {
          name: "rb-reuse",
          cwd: "/repo",
          mode: "window",
          parentSession: "existing-parent",
          focus: false,
          windows: [{ panes: [{}, { split: "horizontal" }] }],
        }),
      ).rejects.toThrow(LaneError);
      const rbReuseSlice = calls.slice(callsBeforeRollbackReuse).map((c) => stripPrefix(c.args));
      expect(rbReuseSlice.some((sub) => sub[0] === "workspace" && sub[1] === "close")).toBe(false);
      expect(rbReuseSlice).toContainEqual(["tab", "close", `tab-reused-${tabSeq}`]);

      for (const call of calls) expectPrefixAndNoDoubleDash(call.args);
    });
  }
});

describe("Herdr driver remote exec & remote put via reusable helper pane", () => {
  test.each(["same driver", "concurrent driver"])("a window opened on an empty server survives helper cleanup (%s)", async (caller) => {
    const workspaces = new Map();
    const tabs = new Map();
    let lastRequest;
    let nextId = 0;
    const { transport } = createFakeTransport((args) => {
      const sub = stripPrefix(args);
      const [object, verb, id] = sub;
      const result = (value) => ({ stdout: JSON.stringify({ result: value }) });
      if (verb === "snapshot") {
        return result({ snapshot: { workspaces: [...workspaces.values()], focused_workspace_id: "ws-1" } });
      }
      if (verb === "create") {
        const sequence = ++nextId;
        const workspaceId = object === "workspace" ? `ws-${sequence}` : sub[sub.indexOf("--workspace") + 1];
        if (object === "workspace") {
          workspaces.set(workspaceId, { workspace_id: workspaceId, label: sub[sub.indexOf("--label") + 1] });
        }
        if (sub.includes("--env")) lastRequest = parseCreateHelperReq(sub).meta;
        const tabId = `tab-${sequence}`;
        tabs.set(tabId, workspaceId);
        return result({ workspace: { workspace_id: workspaceId }, tab: { tab_id: tabId }, root_pane: { pane_id: `pane-${sequence}` } });
      }
      if (verb === "process-info") return result({ process_info: { foreground_processes: [{ pid: 1, name: "bash" }] } });
      if (verb === "wait-output") {
        return result({ read: { text: frameExecOutput(lastRequest.startSentinel, lastRequest.endSentinel, { code: 0 }) } });
      }
      if (object === "workspace" && verb === "close") {
        workspaces.delete(id);
        for (const [tabId, wsId] of tabs) if (wsId === id) tabs.delete(tabId);
      }
      if (object === "tab" && verb === "get" && !tabs.has(id)) {
        return { code: 1, stdout: JSON.stringify({ error: { code: "tab_not_found", message: "tab not found" } }) };
      }
      return result({});
    });

    const proc = createFakeProc();
    const driver = createDriver({ transport, proc, env: {} });
    await driver.exec("host", ["true"]);
    const opener = caller === "same driver" ? driver : createDriver({ transport, env: {} });
    const ref = await opener.open("host", { mode: "window", name: "work", cwd: "/repo", windows: [{ panes: [{}] }] });
    proc.emit("beforeExit");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(workspaces.has("ws-1")).toBe(false);
    expect(await opener.alive(ref)).toBe(true);
  });

  test("remote exec captures stdout/stderr/code, handles timeout (code 1 not 124) & spawnError, reuses helper tab, and closes tab/workspace on beforeExit", async () => {
    let scenario = "ok";
    let hasWorkspace = true;
    const closedTargets = [];
    let lastSentinels = { start: "", end: "" };

    const { transport, calls } = createFakeTransport((args) => {
      const sub = stripPrefix(args);
      if (sub[0] === "api" && sub[1] === "snapshot") {
        return {
          stdout: JSON.stringify({
            result: {
              type: "session_snapshot",
              snapshot: {
                workspaces: hasWorkspace ? [{ workspace_id: "ws-1", label: "main" }] : [],
                tabs: [],
                panes: [],
              },
            },
          }),
        };
      }
      if ((sub[0] === "tab" || sub[0] === "workspace") && sub[1] === "create") {
        const req = parseCreateHelperReq(sub);
        lastSentinels = { start: req.meta.startSentinel, end: req.meta.endSentinel };
        if (sub[0] === "tab") {
          if (!hasWorkspace) {
            return {
              code: 1,
              stdout: JSON.stringify({ error: { code: "not_found", message: "workspace not found" } }),
            };
          }
          return {
            stdout: JSON.stringify({
              result: { tab: { tab_id: "tab-exec-1" }, root_pane: { pane_id: "pane-exec-1" } },
            }),
          };
        }
        return {
          stdout: JSON.stringify({
            result: {
              workspace: { workspace_id: "ws-exec-1" },
              tab: { tab_id: "tab-exec-w" },
              root_pane: { pane_id: "pane-exec-w" },
            },
          }),
        };
      }
      if (sub[0] === "pane" && sub[1] === "process-info") {
        return {
          stdout: JSON.stringify({
            result: { process_info: { pane_id: sub[3], foreground_processes: [{ pid: 5, name: "bash" }] } },
          }),
        };
      }
      if (sub[0] === "pane" && sub[1] === "run") {
        const req = parsePaneRunHelperReq(sub[3] ?? "");
        if (req) {
          lastSentinels = { start: req.meta.startSentinel, end: req.meta.endSentinel };
        }
        return { code: 0, stdout: "{}" };
      }
      if (sub[0] === "pane" && sub[1] === "read") {
        if (scenario === "ok") {
          return {
            stdout: frameExecOutput(
              lastSentinels.start,
              lastSentinels.end,
              { code: 7, stdout: "out-val", stderr: "err-val" },
              { wrapWidth: 16, banner: "welcome" },
            ),
          };
        }
        if (scenario === "timeout") {
          return {
            stdout: frameExecOutput(lastSentinels.start, lastSentinels.end, {
              code: null,
              stdout: "partial",
              stderr: "",
              timedOut: true,
            }),
          };
        }
        return {
          stdout: frameExecOutput(lastSentinels.start, lastSentinels.end, {
            code: null,
            spawnError: "ENOENT",
          }),
        };
      }
      if ((sub[0] === "tab" || sub[0] === "workspace") && sub[1] === "close") {
        closedTargets.push(`${sub[0]}:${sub[2]}`);
        return { code: 0, stdout: "{}" };
      }
      return { code: 0, stdout: "{}" };
    });

    const fakeProc = createFakeProc();
    const driver = createDriver({ transport, env: {}, proc: fakeProc });

    const res = await driver.exec("linux-box", ["git", "status"], { cwd: "/repo", env: { K: "V" }, timeoutMs: 5000 });
    expect(res).toEqual({ code: 7, stdout: "out-val", stderr: "err-val" });
    expect(closedTargets).toEqual([]);

    fakeProc.emit("beforeExit");
    await new Promise((r) => setTimeout(r, 0));
    expect(closedTargets).toEqual(["tab:tab-exec-1"]);

    hasWorkspace = false;
    scenario = "timeout";
    const timed = await driver.exec("linux-box", ["sleep", "60"], { timeoutMs: 100 });
    expect(timed.code).toBe(1);
    expect(timed.code).not.toBe(124);
    expect(timed.stdout).toBe("partial");
    expect(closedTargets).toEqual(["tab:tab-exec-1"]);

    scenario = "spawnError";
    await expect(driver.exec("linux-box", ["missing-bin"], {})).rejects.toThrow(LaneError);
    expect(closedTargets).toEqual(["tab:tab-exec-1"]);

    fakeProc.emit("beforeExit");
    await new Promise((r) => setTimeout(r, 0));
    expect(closedTargets).toEqual(["tab:tab-exec-1", "workspace:ws-exec-1"]);

    for (const c of calls) expect(c.args).not.toContain("--");
  });

  test.each(["bash", "cmd.exe", "pwsh.exe"])("remote put transfers bytes through one %s helper within the CLI and environment limits", async (shellName) => {
    const receivedChunks = [];
    let tabCreates = 0;
    let lastSentinels = { start: "", end: "" };

    const { transport, calls } = createFakeTransport((args) => {
      const sub = stripPrefix(args);
      if (sub[0] === "api" && sub[1] === "snapshot") {
        return {
          stdout: JSON.stringify({
            result: { snapshot: { workspaces: [{ workspace_id: "ws-1" }], tabs: [], panes: [] } },
          }),
        };
      }
      if (sub[0] === "tab" && sub[1] === "create") {
        tabCreates += 1;
        const req = parseCreateHelperReq(sub);
        lastSentinels = { start: req.meta.startSentinel, end: req.meta.endSentinel };
        receivedChunks.push(req);
        return {
          stdout: JSON.stringify({
            result: { tab: { tab_id: "tab-put" }, root_pane: { pane_id: "pane-put" } },
          }),
        };
      }
      if (sub[0] === "pane" && sub[1] === "process-info") {
        return {
          stdout: JSON.stringify({
            result: { process_info: { pane_id: "pane-put", foreground_processes: [{ pid: 1, name: shellName }] } },
          }),
        };
      }
      if (sub[0] === "pane" && sub[1] === "run") {
        const req = parsePaneRunHelperReq(sub[3] ?? "");
        if (req) {
          lastSentinels = { start: req.meta.startSentinel, end: req.meta.endSentinel };
          receivedChunks.push(req);
        }
        return { code: 0, stdout: "{}" };
      }
      if (sub[0] === "pane" && sub[1] === "read") {
        return { stdout: frameExecOutput(lastSentinels.start, lastSentinels.end, { code: 0 }) };
      }
      return { code: 0, stdout: "{}" };
    });

    const smallBytes = Buffer.from("hello-small");
    const largeBytes = Buffer.alloc(110_000, 0x41);
    const fakeProc = createFakeProc();

    const driver = createDriver({
      transport,
      env: {},
      proc: fakeProc,
      readLocal: async (p) => (p.includes("large") ? largeBytes : smallBytes),
      statLocal: async () => ({ mode: 0o100644 }),
    });

    await driver.put("linux-box", "/local/small.txt", "/remote/small.txt");
    expect(receivedChunks.length).toBe(1);
    expect(receivedChunks[0].kind).toBe("P");
    expect(Buffer.from(receivedChunks[0].dataB64, "base64").toString("utf8")).toBe("hello-small");

    receivedChunks.length = 0;
    await driver.put("linux-box", "/local/large.bin", "/remote/large.bin");
    const expectedChunks = process.platform === "win32" ? 6 : 2;
    expect(receivedChunks.length).toBe(expectedChunks);
    expect(tabCreates).toBe(1);
    const reassembled = Buffer.concat(
      receivedChunks.map((r) => Buffer.from(r.dataB64, "base64")),
    );
    expect(reassembled.equals(largeBytes)).toBe(true);
    const create = calls.map(c => stripPrefix(c.args)).find(a => a[0] === "tab" && a[1] === "create");
    expect(create.join(" ").length).toBeLessThan(32_767);
    const runLines = calls.map(c => stripPrefix(c.args)).filter(a => a[1] === "run");
    expect(runLines[0][3].length).toBeLessThan(8191);
    expect(runLines.slice(1).every(a => a[3].startsWith("__LHREQ__"))).toBe(true);
    expect(runLines.every(a => a.join(" ").length < (process.platform === "win32" ? 32_767 : 131_072))).toBe(true);
    fakeProc.emit("beforeExit");
    await new Promise((r) => setTimeout(r, 0));
  });

  test("remote chunked put cleans up temporary file when a mid-transfer chunk fails", async () => {
    let chunkCount = 0;
    const kinds = [];
    let lastSentinels = { start: "", end: "" };

    const { transport } = createFakeTransport((args) => {
      const sub = stripPrefix(args);
      if (sub[0] === "api" && sub[1] === "snapshot") {
        return { stdout: JSON.stringify({ result: { snapshot: { workspaces: [{ workspace_id: "ws-1" }], tabs: [], panes: [] } } }) };
      }
      if (sub[0] === "tab" && sub[1] === "create") {
        chunkCount += 1;
        const req = parseCreateHelperReq(sub);
        lastSentinels = { start: req.meta.startSentinel, end: req.meta.endSentinel };
        kinds.push(req.kind);
        return { stdout: JSON.stringify({ result: { tab: { tab_id: "tab-p" }, root_pane: { pane_id: "pane-p" } } }) };
      }
      if (sub[0] === "pane" && sub[1] === "process-info") {
        return { stdout: JSON.stringify({ result: { process_info: { pane_id: "pane-p", foreground_processes: [{ pid: 1, name: "bash" }] } } }) };
      }
      if (sub[0] === "pane" && sub[1] === "run") {
        const req = parsePaneRunHelperReq(sub[3] ?? "");
        if (req) {
          chunkCount += 1;
          lastSentinels = { start: req.meta.startSentinel, end: req.meta.endSentinel };
          kinds.push(req.kind);
        }
        return { code: 0, stdout: "{}" };
      }
      if (sub[0] === "pane" && sub[1] === "read") {
        const code = chunkCount === 2 ? 1 : 0;
        return {
          stdout: frameExecOutput(lastSentinels.start, lastSentinels.end, {
            code,
            stderr: code === 1 ? "disk full" : "",
          }),
        };
      }
      return { code: 0, stdout: "{}" };
    });

    const fakeProc = createFakeProc();
    const driver = createDriver({
      transport,
      env: {},
      proc: fakeProc,
      readLocal: async () => Buffer.alloc(110_000, 0x42),
      statLocal: async () => ({ mode: 0o100644 }),
    });

    await expect(driver.put("linux-box", "/local/big.bin", "/remote/big.bin")).rejects.toThrow(LaneError);
    expect(kinds).toEqual(["P", "P", "U"]);
    fakeProc.emit("beforeExit");
    await new Promise((r) => setTimeout(r, 0));
  });

  test("remote exec reuses helper tab, waits past startup children on cold open, reuses wait-output text, and falls back on stale workspace, truncated, or corrupt payloads", async () => {
    let activeWorkspace = "ws-1";
    let waitOutputMode = "inline";
    let processInfoPolls = 0;
    let simulateStartupChild = false;
    let lastSentinels = { start: "", end: "" };
    const subCommands = [];

    const { transport } = createFakeTransport((args) => {
      const sub = stripPrefix(args);
      subCommands.push(`${sub[0]} ${sub[1]}`);
      if (sub[0] === "api" && sub[1] === "snapshot") {
        return {
          stdout: JSON.stringify({
            result: {
              type: "session_snapshot",
              snapshot: {
                workspaces: [{ workspace_id: activeWorkspace, label: "main" }],
                tabs: [],
                panes: [],
              },
            },
          }),
        };
      }
      if (sub[0] === "tab" && sub[1] === "create") {
        const wsIdx = sub.indexOf("--workspace");
        const wsArg = wsIdx >= 0 ? sub[wsIdx + 1] : null;
        if (wsArg !== activeWorkspace) {
          return {
            code: 1,
            stdout: JSON.stringify({ error: { code: "not_found", message: "workspace not found" } }),
          };
        }
        const req = parseCreateHelperReq(sub);
        lastSentinels = { start: req.meta.startSentinel, end: req.meta.endSentinel };
        return {
          stdout: JSON.stringify({
            result: { tab: { tab_id: "tab-exec-1" }, root_pane: { pane_id: "pane-exec-1" } },
          }),
        };
      }
      if (sub[0] === "pane" && sub[1] === "process-info") {
        processInfoPolls += 1;
        if (simulateStartupChild && processInfoPolls === 1) {
          return {
            stdout: JSON.stringify({
              result: {
                process_info: {
                  pane_id: sub[3],
                  shell_pid: 9,
                  foreground_process_group_id: 42,
                  foreground_processes: [{ pid: 42, name: "mise" }],
                },
              },
            }),
          };
        }
        return {
          stdout: JSON.stringify({
            result: {
              process_info: {
                pane_id: sub[3],
                shell_pid: 9,
                foreground_process_group_id: 9,
                foreground_processes: [{ pid: 9, name: "zsh" }],
              },
            },
          }),
        };
      }
      if (sub[0] === "pane" && sub[1] === "run") {
        const req = parsePaneRunHelperReq(sub[3] ?? "");
        if (req) {
          lastSentinels = { start: req.meta.startSentinel, end: req.meta.endSentinel };
        }
        return { code: 0, stdout: "{}" };
      }
      if (sub[0] === "pane" && sub[1] === "wait-output") {
        if (waitOutputMode === "corrupt") {
          return {
            stdout: JSON.stringify({
              result: {
                type: "output_matched",
                read: { text: `${lastSentinels.start}!!!not-valid-json!!!${lastSentinels.end}`, truncated: false },
              },
            }),
          };
        }
        const framed = frameExecOutput(lastSentinels.start, lastSentinels.end, {
          code: 0,
          stdout: "ok",
          stderr: "",
        });
        if (waitOutputMode === "inline") {
          return {
            stdout: JSON.stringify({
              result: {
                type: "output_matched",
                read: { text: framed, truncated: false },
              },
            }),
          };
        }
        return {
          stdout: JSON.stringify({
            result: {
              type: "output_matched",
              read: { text: framed, truncated: true },
            },
          }),
        };
      }
      if (sub[0] === "pane" && sub[1] === "read") {
        return {
          stdout: frameExecOutput(lastSentinels.start, lastSentinels.end, {
            code: 0,
            stdout: "from-read",
            stderr: "",
          }),
        };
      }
      return { code: 0, stdout: "{}" };
    });

    const fakeProc = createFakeProc();
    const driver = createDriver({ transport, env: {}, proc: fakeProc, timings: { readyPollMs: 1 } });

    simulateStartupChild = true;
    const r1 = await driver.exec("linux-box", ["echo", "1"]);
    expect(r1).toEqual({ code: 0, stdout: "ok", stderr: "" });
    expect(subCommands).toEqual([
      "api snapshot",
      "tab create",
      "pane process-info",
      "pane process-info",
      "pane run",
      "pane wait-output",
    ]);

    subCommands.length = 0;
    const r2 = await driver.exec("linux-box", ["echo", "2"]);
    expect(r2).toEqual({ code: 0, stdout: "ok", stderr: "" });
    expect(subCommands).toEqual(["pane run", "pane wait-output"]);

    subCommands.length = 0;
    waitOutputMode = "truncated";
    const r3 = await driver.exec("linux-box", ["echo", "3"]);
    expect(r3).toEqual({ code: 0, stdout: "from-read", stderr: "" });
    expect(subCommands).toEqual(["pane run", "pane wait-output", "pane read"]);

    subCommands.length = 0;
    waitOutputMode = "corrupt";
    const r4 = await driver.exec("linux-box", ["echo", "4"]);
    expect(r4).toEqual({ code: 0, stdout: "from-read", stderr: "" });
    expect(subCommands).toEqual(["pane run", "pane wait-output", "pane read"]);

    subCommands.length = 0;
    fakeProc.emit("beforeExit");
    await new Promise((r) => setTimeout(r, 0));
    expect(subCommands).toEqual(["tab close"]);

    subCommands.length = 0;
    simulateStartupChild = false;
    waitOutputMode = "inline";
    activeWorkspace = "ws-2";
    const r5 = await driver.exec("linux-box", ["echo", "5"]);
    expect(r5).toEqual({ code: 0, stdout: "ok", stderr: "" });
    expect(subCommands).toEqual([
      "tab create",
      "api snapshot",
      "tab create",
      "pane process-info",
      "pane run",
      "pane wait-output",
    ]);
    fakeProc.emit("beforeExit");
    await new Promise((r) => setTimeout(r, 0));
  });

  test("reusable helper tab serializes concurrent exec/put calls without interleaving and isolates separate hosts", async () => {
    const tabCreatesByHost = { "host-a": 0, "host-b": 0 };
    const closedTabs = [];
    const activeByPane = new Map();
    let overlapDetected = false;
    let tabSeq = 0;

    const { transport } = createFakeTransport(async (args) => {
      const host = args[0] === "--machine" ? args[1] : "local";
      const sub = stripPrefix(args);
      if (sub[0] === "api" && sub[1] === "snapshot") {
        return {
          stdout: JSON.stringify({
            result: { snapshot: { workspaces: [{ workspace_id: `ws-${host}` }], tabs: [], panes: [] } },
          }),
        };
      }
      if (sub[0] === "tab" && sub[1] === "create") {
        tabCreatesByHost[host] = (tabCreatesByHost[host] ?? 0) + 1;
        tabSeq += 1;
        const tabId = `tab-${host}-${tabSeq}`;
        const paneId = `pane-${host}-${tabSeq}`;
        const req = parseCreateHelperReq(sub);
        activeByPane.set(paneId, { inFlight: false, req });
        return { stdout: JSON.stringify({ result: { tab: { tab_id: tabId }, root_pane: { pane_id: paneId } } }) };
      }
      if (sub[0] === "pane" && sub[1] === "process-info") {
        return {
          stdout: JSON.stringify({
            result: { process_info: { pane_id: sub[3], foreground_processes: [{ pid: 1, name: "bash" }] } },
          }),
        };
      }
      if (sub[0] === "pane" && sub[1] === "run") {
        const paneId = sub[2];
        const state = activeByPane.get(paneId);
        if (state.inFlight) overlapDetected = true;
        state.inFlight = true;
        const parsed = parsePaneRunHelperReq(sub[3] ?? "");
        if (parsed) state.req = parsed;
        await new Promise((r) => setTimeout(r, 5));
        return { code: 0, stdout: "{}" };
      }
      if (sub[0] === "pane" && sub[1] === "wait-output") {
        const paneId = sub[2];
        const state = activeByPane.get(paneId);
        await new Promise((r) => setTimeout(r, 5));
        const outText = state.req.kind === "E" ? state.req.meta.argv.join(":") : "put-ok";
        const framed = frameExecOutput(state.req.meta.startSentinel, state.req.meta.endSentinel, {
          code: 0,
          stdout: outText,
          stderr: "",
        });
        state.inFlight = false;
        return {
          stdout: JSON.stringify({ result: { type: "output_matched", read: { text: framed, truncated: false } } }),
        };
      }
      if (sub[0] === "tab" && sub[1] === "close") {
        closedTabs.push(`${host}:${sub[2]}`);
        return { code: 0, stdout: "{}" };
      }
      return { code: 0, stdout: "{}" };
    });

    const fakeProc = createFakeProc();
    const driver = createDriver({
      transport,
      env: {},
      proc: fakeProc,
      readLocal: async () => Buffer.from("concurrent-payload"),
      statLocal: async () => ({ mode: 0o644 }),
    });

    const [a1, a2, a3, , b1, b2] = await Promise.all([
      driver.exec("host-a", ["cmd", "1"]),
      driver.exec("host-a", ["cmd", "2"]),
      driver.exec("host-a", ["cmd", "3"]),
      driver.put("host-a", "/local/f.txt", "/remote/f.txt"),
      driver.exec("host-b", ["other", "1"]),
      driver.exec("host-b", ["other", "2"]),
    ]);

    expect(overlapDetected).toBe(false);
    expect(a1.stdout).toBe("cmd:1");
    expect(a2.stdout).toBe("cmd:2");
    expect(a3.stdout).toBe("cmd:3");
    expect(b1.stdout).toBe("other:1");
    expect(b2.stdout).toBe("other:2");
    expect(tabCreatesByHost).toEqual({ "host-a": 1, "host-b": 1 });

    fakeProc.emit("beforeExit");
    await new Promise((r) => setTimeout(r, 0));
    expect(closedTabs.sort()).toEqual(["host-a:tab-host-a-1", "host-b:tab-host-b-2"]);
    expect(fakeProc.listenerCount("beforeExit")).toBe(0);
    expect(fakeProc.listenerCount("exit")).toBe(0);
    expect(fakeProc.listenerCount("SIGINT")).toBe(0);
    expect(fakeProc.listenerCount("SIGTERM")).toBe(0);
  });

  test("recovers cleanly when helper pane dies before pane run, during wait-output, or on wait-output timeout", async () => {
    let tabSeq = 0;
    let killNextRun = false;
    let killNextWait = false;
    let timeoutNextWait = false;
    const closedTabs = [];
    const paneReq = new Map();

    const { transport } = createFakeTransport((args) => {
      const sub = stripPrefix(args);
      if (sub[0] === "api" && sub[1] === "snapshot") {
        return {
          stdout: JSON.stringify({
            result: { snapshot: { workspaces: [{ workspace_id: "ws-1" }], tabs: [], panes: [] } },
          }),
        };
      }
      if (sub[0] === "tab" && sub[1] === "create") {
        tabSeq += 1;
        const tabId = `tab-${tabSeq}`;
        const paneId = `pane-${tabSeq}`;
        paneReq.set(paneId, parseCreateHelperReq(sub));
        return { stdout: JSON.stringify({ result: { tab: { tab_id: tabId }, root_pane: { pane_id: paneId } } }) };
      }
      if (sub[0] === "pane" && sub[1] === "process-info") {
        return {
          stdout: JSON.stringify({
            result: { process_info: { pane_id: sub[3], foreground_processes: [{ pid: 1, name: "bash" }] } },
          }),
        };
      }
      if (sub[0] === "pane" && sub[1] === "run") {
        const paneId = sub[2];
        const parsed = parsePaneRunHelperReq(sub[3] ?? "");
        if (parsed && killNextRun) {
          killNextRun = false;
          return { code: 1, stderr: JSON.stringify({ error: { code: "pane_not_found", message: "pane died" } }) };
        }
        if (parsed) paneReq.set(paneId, parsed);
        return { code: 0, stdout: "{}" };
      }
      if (sub[0] === "pane" && sub[1] === "wait-output") {
        const paneId = sub[2];
        if (killNextWait) {
          killNextWait = false;
          return { code: 1, stderr: JSON.stringify({ error: { code: "pane_not_found", message: "pane died mid-cmd" } }) };
        }
        if (timeoutNextWait) {
          timeoutNextWait = false;
          return { code: 1, stderr: JSON.stringify({ error: { code: "timeout", message: "timed out" } }) };
        }
        const req = paneReq.get(paneId);
        const framed = frameExecOutput(req.meta.startSentinel, req.meta.endSentinel, {
          code: 0,
          stdout: `${paneId}:${req.meta.argv.join(" ")}`,
          stderr: "",
        });
        return {
          stdout: JSON.stringify({ result: { type: "output_matched", read: { text: framed, truncated: false } } }),
        };
      }
      if (sub[0] === "tab" && sub[1] === "close") {
        closedTabs.push(sub[2]);
        return { code: 0, stdout: "{}" };
      }
      return { code: 0, stdout: "{}" };
    });

    const fakeProc = createFakeProc();
    const driver = createDriver({ transport, env: {}, proc: fakeProc });

    const r1 = await driver.exec("linux-box", ["step", "1"]);
    expect(r1.stdout).toBe("pane-1:step 1");

    killNextRun = true;
    const r2 = await driver.exec("linux-box", ["step", "2"]);
    expect(r2.stdout).toBe("pane-2:step 2");

    killNextWait = true;
    await expect(driver.exec("linux-box", ["step", "3"])).rejects.toThrow(LaneError);

    const r4 = await driver.exec("linux-box", ["step", "4"]);
    expect(r4.stdout).toBe("pane-3:step 4");

    timeoutNextWait = true;
    const r5 = await driver.exec("linux-box", ["step", "5"], { timeoutMs: 50 });
    expect(r5.code).toBe(1);
    expect(closedTabs).toEqual(["tab-1", "tab-2", "tab-3"]);

    const r6 = await driver.exec("linux-box", ["step", "6"]);
    expect(r6.stdout).toBe("pane-4:step 6");

    fakeProc.emit("beforeExit");
    await new Promise((r) => setTimeout(r, 0));
    expect(closedTabs).toEqual(["tab-1", "tab-2", "tab-3", "tab-4"]);
  });

  test.skipIf(process.platform === "win32")("closes its owned helper on startup signals and explicit process exit", async () => {
    const dir = await mkdtemp(join(tmpdir(), "herdr-cleanup-"));
    const cli = join(dir, "herdr-stub");
    const moduleUrl = new URL("../plugins/pstack/skills/lane/scripts/lib/drivers/herdr.mjs", import.meta.url).href;
    try {
      await writeFile(cli, [
        "#!/usr/bin/env node",
        'const { appendFileSync, existsSync, writeFileSync } = require("node:fs");',
        'const [op, verb, id] = process.argv.slice(4);',
        'let result = {};',
        'const owner = Number(process.env.CALLER_PID);',
        'if (op === "api") result.snapshot = { workspaces: process.env.STOP === "create-exit" ? [] : [{ workspace_id: "existing" }] };',
        'if (verb === "create") {',
        '  if (process.env.STOP === "creating") process.kill(owner, "SIGTERM");',
        '  if (process.env.STOP === "create-kill" || process.env.STOP === "create-exit") {',
        '    process.kill(owner, process.env.STOP === "create-kill" ? "SIGKILL" : "SIGUSR2");',
        '    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);',
        '  }',
        '  if (process.env.STOP === "group") {',
        '    process.kill(-owner, "SIGINT");',
        '  }',
        '  result = { [op]: { [op + "_id"]: "owned" }, root_pane: { pane_id: "p" } };',
        '}',
        'if (verb === "process-info") {',
        '  if (process.env.STOP === "startup") process.kill(owner, "SIGTERM");',
        '  if (process.env.STOP === "startup-kill") process.kill(owner, "SIGKILL");',
        '  result.process_info = { foreground_processes: [{ pid: 1, name: "bash" }] };',
        '}',
        'if (verb === "run" && process.env.STOP === "startup-close-fail") process.exit(1);',
        'if (verb === "wait-output") {',
        '  const end = process.argv[process.argv.indexOf("--match") + 1];',
        '  const data = Buffer.from(JSON.stringify({code: 0})).toString("base64");',
        '  result.read = { text: end.replace("_E_", "_S_") + data + end, truncated: false };',
        '}',
        'if (verb === "close" && ["retry-close", "startup-close-fail", "create-kill"].includes(process.env.STOP) && !existsSync(process.env.LOG + ".failed")) { writeFileSync(process.env.LOG + ".failed", ""); process.exit(1); }',
        'if (verb === "close") appendFileSync(process.env.LOG, JSON.stringify([op, id]) + "\\n");',
        'console.log(JSON.stringify({ result }));',
      ].join("\n"), { mode: 0o755 });
      for (const stop of ["startup-close-fail", "create-kill", "create-exit", "startup-kill", "group", "creating", "startup", "exit", "SIGINT", "SIGHUP", "SIGQUIT", "natural", "retry-close"]) {
        const log = join(dir, stop);
        await writeFile(log, "");
        const action = stop === "exit" ? "process.exit(17)" :
          ["SIGINT", "SIGHUP", "SIGQUIT"].includes(stop) ? "process.kill(process.pid, process.env.STOP); setInterval(() => {}, 1000)" : "";
        const probe = `import {createDriver} from ${JSON.stringify(moduleUrl)};
          process.env.CALLER_PID = String(process.pid);
          process.once("SIGUSR2", () => process.exit(17));
          try { await createDriver({herdrBin: process.env.CLI}).exec("host", ["true"]); }
          catch (err) { if (process.env.STOP !== "startup-close-fail") throw err; process.exitCode = 19; }
          ${action}`;
        const child = spawn("node", ["--input-type=module", "-e", probe], {
          env: { ...process.env, STOP: stop, LOG: log, CLI: cli },
          detached: true,
          stdio: "ignore",
          timeout: 5000,
        });
        const result = await new Promise((resolve, reject) => {
          child.once("error", reject);
          child.once("exit", (code, signal) => resolve(signal ?? code));
        });
        const expected = { "startup-close-fail": 19, "create-kill": "SIGKILL", "create-exit": 17, "startup-kill": "SIGKILL", group: "SIGINT", creating: "SIGTERM", startup: "SIGTERM", "retry-close": 0, exit: 17, SIGINT: "SIGINT", SIGHUP: "SIGHUP", SIGQUIT: "SIGQUIT", natural: 0 };
        expect(result).toBe(expected[stop]);
        const deadline = Date.now() + 2000;
        let closed = (await readFile(log, "utf8")).trim();
        while (!closed && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 20));
          closed = (await readFile(log, "utf8")).trim();
        }
        expect(closed).toBe(JSON.stringify([stop === "create-exit" ? "workspace" : "tab", "owned"]));
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 20000);

  test("worker transfers oversized requests, spilled output, and atomic puts end-to-end", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "herdr-worker-e2e-"));
    let workerChild = null;
    let truncateNextPut = false;
    let outputBuf = "";
    /** @type {Array<{ match: string, resolve: (text: string) => void }>} */
    const waiters = [];

    const notifyWaiters = () => {
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (outputBuf.includes(waiters[i].match)) {
          const w = waiters.splice(i, 1)[0];
          w.resolve(outputBuf);
        }
      }
    };

    try {
      const { transport } = createFakeTransport(async (args) => {
        const sub = stripPrefix(args);
        if (sub[0] === "api" && sub[1] === "snapshot") {
          return {
            stdout: JSON.stringify({
              result: { snapshot: { workspaces: [{ workspace_id: "ws-e2e" }], tabs: [], panes: [] } },
            }),
          };
        }
        if (sub[0] === "tab" && sub[1] === "create") {
          const envFlags = extractEnvFlags(sub);
          for (const value of Object.values(envFlags)) expect(value.length).toBeLessThan(8191);
          workerChild = spawn(
            process.execPath,
            [
              "-e",
              "Function(String.fromCharCode(114,101,113,117,105,114,101),Buffer.from(process.env.LANE_HERDR_S,process.env.LANE_HERDR_E).toString())(require)",
            ],
            {
              env: { ...process.env, ...envFlags },
              stdio: ["pipe", "pipe", "pipe"],
            },
          );
          workerChild.stdout.setEncoding("utf8");
          workerChild.stdout.on("data", (chunk) => {
            outputBuf += chunk;
            notifyWaiters();
          });
          return {
            stdout: JSON.stringify({ result: { tab: { tab_id: "tab-e2e" }, root_pane: { pane_id: "pane-e2e" } } }),
          };
        }
        if (sub[0] === "pane" && sub[1] === "process-info") {
          return {
            stdout: JSON.stringify({
              result: { process_info: { pane_id: "pane-e2e", foreground_processes: [{ pid: 1, name: "bash" }] } },
            }),
          };
        }
        if (sub[0] === "pane" && ["run", "send-text"].includes(sub[1])) {
          let cmd = sub[3] ?? "";
          if (truncateNextPut && cmd.startsWith("__LHREQ__P:")) {
            cmd = cmd.slice(0, -4);
            truncateNextPut = false;
          }
          expect(cmd.length).toBeLessThan(process.platform === "win32" ? 32_767 : 131_072);
          if (!cmd.includes("LANE_HERDR_S")) workerChild.stdin.write(cmd + (sub[1] === "run" ? "\r" : ""));
          return { code: 0, stdout: "{}" };
        }
        if (sub[0] === "pane" && sub[1] === "wait-output") {
          const matchIdx = sub.indexOf("--match");
          const match = sub[matchIdx + 1];
          const text = await new Promise((resolve) => {
            if (outputBuf.includes(match)) {
              resolve(outputBuf);
            } else {
              waiters.push({ match, resolve });
            }
          });
          return {
            stdout: JSON.stringify({
              result: { type: "output_matched", read: { text, truncated: false } },
            }),
          };
        }
        if (sub[0] === "tab" && sub[1] === "close") {
          workerChild?.stdin.end();
          workerChild?.kill("SIGTERM");
          return { code: 0, stdout: "{}" };
        }
        return { code: 0, stdout: "{}" };
      });

      const fakeProc = createFakeProc();
      const driver = createDriver({ transport, env: {}, proc: fakeProc, execNodeBin: process.execPath });

      const r1 = await driver.exec(
        "remote-e2e",
        [process.execPath, "-e", 'process.stdout.write(process.env.K + ":" + (process.env.LANE_HERDR_P || "clean"))'],
        { cwd: tmp, env: { K: "v1", PADDING: "x".repeat(19_000) } },
      );
      expect(r1).toEqual({ code: 0, stdout: "v1:clean", stderr: "" });

      const long = await driver.exec("remote-e2e", [
        process.execPath, "-e", "process.stdout.write(String(process.argv.length))",
        ...Array.from({ length: process.platform === "win32" ? 30 : 200 }, () => "1234567890".repeat(58)),
      ]);
      expect(long.stdout).toBe(process.platform === "win32" ? "31" : "201");

      const r2 = await driver.exec(
        "remote-e2e",
        [process.execPath, "-e", 'process.stdout.write("second-" + process.env.K2); process.stderr.write("e2"); process.exit(3)'],
        { cwd: tmp, env: { K2: "ok" } },
      );
      expect(r2).toEqual({ code: 3, stdout: "second-ok", stderr: "e2" });

      const eof = await driver.exec("remote-e2e", [
        process.execPath, "-e", 'process.stdin.on("end", () => process.stdout.write("eof")); process.stdin.resume()',
      ], { timeoutMs: 2_000 });
      expect(eof).toEqual({ code: 0, stdout: "eof", stderr: "" });
      const timed = await driver.exec("remote-e2e", [process.execPath, "-e", "setInterval(() => {}, 1000)"], {
        timeoutMs: 100,
      });
      expect(timed.code).toBe(1);
      expect(timed.stderr).toContain("timed out");
      await expect(driver.exec("remote-e2e", [join(tmp, "missing-executable")])).rejects.toThrow(LaneError);

      const bigStr = "A".repeat(45_000) + "TAIL";
      const rBig = await driver.exec(
        "remote-e2e",
        [process.execPath, "-e", 'process.stdout.write("A".repeat(45000) + "TAIL")'],
        { cwd: tmp },
      );
      expect(rBig.code).toBe(0);
      expect(rBig.stdout).toBe(bigStr);

      const localSrc = join(tmp, "src.bin");
      const remoteDst = join(tmp, "nested", "dst.bin");
      const payload = randomBytes(100_000);
      await writeFile(localSrc, payload);
      await chmod(localSrc, 0o755);
      await driver.put("remote-e2e", localSrc, remoteDst);
      expect((await readFile(remoteDst)).equals(payload)).toBe(true);
      if (process.platform !== "win32") {
        expect((await stat(remoteDst)).mode & 0o777).toBe(0o755);
      }

      truncateNextPut = true;
      await writeFile(localSrc, "new data");
      await expect(driver.put("remote-e2e", localSrc, remoteDst)).rejects.toThrow(LaneError);
      expect((await readFile(remoteDst)).equals(payload)).toBe(true);

      fakeProc.emit("beforeExit");
      await new Promise((r) => setTimeout(r, 0));
    } finally {
      try {
        workerChild?.kill("SIGKILL");
      } catch {}
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("Herdr driver status & watch behavior", () => {
  test("status handles gone, shell foreground, unreported non-shell, stable changedAt, advancing activeAt, and unreachable host", async () => {
    let clockMs = Date.parse("2026-12-09T01:00:00.500Z");
    let paneState = "gone";
    let agentStatus = "working";
    let stateChangeSeq = 1;
    let revision = 10;

    const { transport } = createFakeTransport((args) => {
      const sub = stripPrefix(args);
      if (sub[0] === "pane" && sub[1] === "get") {
        if (paneState === "gone") {
          return { code: 1, stderr: JSON.stringify({ error: { code: "pane_not_found", message: "gone" } }) };
        }
        if (paneState === "unreachable") {
          return { code: 1, stderr: JSON.stringify({ error: { code: "server_not_running", message: "server down" } }) };
        }
        return {
          stdout: JSON.stringify({
            result: {
              pane: {
                pane_id: "pane-1",
                terminal_title_stripped: "Working Title",
                agent_status: paneState === "reported" ? agentStatus : "unknown",
                revision,
              },
            },
          }),
        };
      }
      if (sub[0] === "pane" && sub[1] === "process-info") {
        if (paneState === "shell") {
          return {
            stdout: JSON.stringify({
              result: { process_info: { pane_id: "pane-1", foreground_processes: [{ pid: 10, name: "zsh" }] } },
            }),
          };
        }
        if (paneState === "empty-fg") {
          return {
            stdout: JSON.stringify({
              result: { process_info: { pane_id: "pane-1", foreground_processes: [] } },
            }),
          };
        }
        return {
          stdout: JSON.stringify({
            result: {
              process_info: {
                pane_id: "pane-1",
                foreground_processes: [
                  { pid: 10, name: "zsh" },
                  { pid: 20, name: "/usr/local/bin/claude" },
                ],
              },
            },
          }),
        };
      }
      if (sub[0] === "agent" && sub[1] === "get") {
        if (paneState !== "reported") {
          return { code: 1, stderr: JSON.stringify({ error: { code: "agent_not_found", message: "no agent" } }) };
        }
        return {
          stdout: JSON.stringify({
            result: {
              agent: {
                pane_id: "pane-1",
                agent_status: agentStatus,
                state_change_seq: stateChangeSeq,
                revision,
              },
            },
          }),
        };
      }
      return { code: 0, stdout: "{}" };
    });

    const driver = createDriver({ transport, env: {}, now: () => new Date(clockMs) });
    const ref = encodeRef({ v: 1, kind: "window", host: null, workspaceId: "ws-1", tabId: "tab-1", paneId: "pane-1" });

    expect(await driver.status(ref)).toBeNull();

    paneState = "shell";
    expect(await driver.status(ref)).toBeNull();
    paneState = "empty-fg";
    expect(await driver.status(ref)).toBeNull();

    paneState = "unreported";
    const unrep = await driver.status(ref);
    expect(unrep).toEqual({
      state: "unknown",
      changedAt: null,
      activeAt: null,
      now: "2026-12-09T01:00:00.000Z",
      title: "Working Title",
      app: "claude",
    });

    paneState = "reported";
    const obs1 = await driver.status(ref);
    expect(obs1).toEqual({
      state: "working",
      changedAt: "2026-12-09T01:00:00.000Z",
      activeAt: "2026-12-09T01:00:00.000Z",
      now: "2026-12-09T01:00:00.000Z",
      title: "Working Title",
      app: "claude",
    });

    clockMs += 5000;
    const obs2 = await driver.status(ref);
    expect(obs2.changedAt).toBe(obs1.changedAt);
    expect(obs2.activeAt).toBe(obs1.activeAt);
    expect(obs2.now).toBe("2026-12-09T01:00:05.000Z");

    clockMs += 5000;
    revision = 11;
    await driver.send(ref, "typed", { submit: false, paste: false });
    const obs3 = await driver.status(ref);
    expect(obs3.changedAt).toBe(obs1.changedAt);
    expect(obs3.activeAt).toBe("2026-12-09T01:00:10.000Z");

    clockMs += 5000;
    agentStatus = "blocked";
    stateChangeSeq = 2;
    const obs4 = await driver.status(ref);
    expect(obs4.state).toBe("blocked");
    expect(obs4.changedAt).toBe("2026-12-09T01:00:15.000Z");
    expect(obs4.activeAt).toBe("2026-12-09T01:00:15.000Z");

    paneState = "unreachable";
    await expect(driver.status(ref)).rejects.toThrow(LaneError);
  });

  test("local watch delivers live socket events, emits single null on pane_closed, and stops cleanly on abort", async () => {
    let agentStatus = "idle";
    let seq = 1;
    let paneAlive = true;

    const { transport, sockets } = createFakeTransport((args) => {
      const sub = stripPrefix(args);
      if (sub[0] === "status") {
        return { stdout: JSON.stringify({ server: { running: true, socket: "/tmp/watch.sock" } }) };
      }
      if (sub[0] === "pane" && sub[1] === "get") {
        if (!paneAlive) {
          return { code: 1, stderr: JSON.stringify({ error: { code: "pane_not_found", message: "closed" } }) };
        }
        return { stdout: JSON.stringify({ result: { pane: { pane_id: "pane-w", agent_status: agentStatus, revision: seq } } }) };
      }
      if (sub[0] === "pane" && sub[1] === "process-info") {
        return {
          stdout: JSON.stringify({
            result: { process_info: { pane_id: "pane-w", foreground_processes: [{ pid: 9, name: "claude" }] } },
          }),
        };
      }
      if (sub[0] === "agent" && sub[1] === "get") {
        return {
          stdout: JSON.stringify({
            result: { agent: { pane_id: "pane-w", agent_status: agentStatus, state_change_seq: seq, revision: seq } },
          }),
        };
      }
      return { code: 0, stdout: "{}" };
    });

    const driver = createDriver({
      transport,
      env: {},
      timings: { pollIntervalMs: 5000 },
    });
    const ref = encodeRef({ v: 1, kind: "window", host: null, workspaceId: "ws-1", tabId: "tab-1", paneId: "pane-w" });

    const seen = [];
    const ac = new AbortController();
    const watchPromise = driver.watch(ref, (obs) => seen.push(obs), ac.signal);

    await new Promise((r) => setTimeout(r, 20));
    expect(sockets.length).toBe(1);
    expect(sockets[0].requestObj.method).toBe("events.subscribe");
    expect(seen.map((o) => o?.state)).toEqual(["idle"]);

    agentStatus = "working";
    seq = 2;
    sockets[0].emitMessage({
      event: "pane.agent_status_changed",
      data: { pane_id: "pane-w", workspace_id: "ws-1", agent_status: "working" },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(seen.map((o) => o?.state)).toEqual(["idle", "working"]);

    paneAlive = false;
    sockets[0].emitMessage({
      event: "pane.closed",
      data: { type: "pane_closed", pane_id: "pane-w", workspace_id: "ws-1" },
    });
    sockets[0].emitMessage({
      event: "pane.closed",
      data: { type: "pane_closed", pane_id: "pane-w", workspace_id: "ws-1" },
    });
    await watchPromise;
    expect(seen.at(-1)).toBeNull();
    expect(seen.filter((o) => o === null).length).toBe(1);

    paneAlive = true;
    const seenAbort = [];
    const ac2 = new AbortController();
    const watch2 = driver.watch(ref, (obs) => seenAbort.push(obs), ac2.signal);
    await new Promise((r) => setTimeout(r, 15));
    ac2.abort();
    await watch2;
    expect(seenAbort.includes(null)).toBe(false);
  });

  test("remote watch uses bounded polling and rejects with LaneError on unreachable host", async () => {
    let pollCount = 0;
    let reachable = true;
    let agentStatus = "working";

    const { transport } = createFakeTransport((args) => {
      const sub = stripPrefix(args);
      if (!reachable) {
        return { code: 1, stderr: JSON.stringify({ error: { code: "ssh_error", message: "unreachable" } }) };
      }
      if (sub[0] === "api" && sub[1] === "snapshot") {
        return { stdout: JSON.stringify({ result: { snapshot: { workspaces: [{ workspace_id: "ws-r" }], tabs: [], panes: [] } } }) };
      }
      if (sub[0] === "pane" && sub[1] === "get") {
        pollCount += 1;
        return { stdout: JSON.stringify({ result: { pane: { pane_id: "pane-r", agent_status: agentStatus, revision: pollCount } } }) };
      }
      if (sub[0] === "pane" && sub[1] === "process-info") {
        const procName = sub[3] === "pane-clk" ? "bash" : "claude";
        return { stdout: JSON.stringify({ result: { process_info: { pane_id: sub[3], foreground_processes: [{ pid: 1, name: procName }] } } }) };
      }
      if (sub[0] === "agent" && sub[1] === "get") {
        return { stdout: JSON.stringify({ result: { agent: { pane_id: "pane-r", agent_status: agentStatus, state_change_seq: 1, revision: pollCount } } }) };
      }
      if (sub[0] === "tab" && sub[1] === "create") {
        return { stdout: JSON.stringify({ result: { tab: { tab_id: "tab-clk" }, root_pane: { pane_id: "pane-clk" } } }) };
      }
      if (sub[0] === "pane" && sub[1] === "read") {
        return { code: 1, stderr: "clock probe skipped" };
      }
      return { code: 0, stdout: "{}" };
    });

    const sleeps = [];
    const driver = createDriver({
      transport,
      env: {},
      timings: { remotePollIntervalMs: 50 },
      sleep: async (ms, signal) => {
        sleeps.push(ms);
        await new Promise((r) => {
          const t = setTimeout(r, 10);
          signal?.addEventListener("abort", () => {
            clearTimeout(t);
            r();
          }, { once: true });
        });
      },
    });

    const ref = encodeRef({ v: 1, kind: "window", host: "linux-box", workspaceId: "ws-r", tabId: "tab-r", paneId: "pane-r" });
    const ac = new AbortController();
    const seen = [];
    const p = driver.watch(ref, (obs) => {
      seen.push(obs);
      if (seen.length === 1) {
        reachable = false;
      }
    }, ac.signal);

    await expect(p).rejects.toThrow(LaneError);
    expect(sleeps.every((ms) => ms === 50)).toBe(true);
  });

  test("local watch falls back cleanly to bounded polling when Unix socket fails", async () => {
    let step = 0;
    const { transport } = createFakeTransport(
      (args) => {
        const sub = stripPrefix(args);
        if (sub[0] === "status") {
          return { stdout: JSON.stringify({ server: { running: true, socket: "/tmp/broken.sock" } }) };
        }
        if (sub[0] === "pane" && sub[1] === "get") {
          step += 1;
          if (step >= 3) {
            return { code: 1, stderr: JSON.stringify({ error: { code: "pane_not_found", message: "closed" } }) };
          }
          return {
            stdout: JSON.stringify({
              result: { pane: { pane_id: "pane-fb", agent_status: step === 1 ? "idle" : "working", revision: step } },
            }),
          };
        }
        if (sub[0] === "pane" && sub[1] === "process-info") {
          return {
            stdout: JSON.stringify({
              result: { process_info: { pane_id: "pane-fb", foreground_processes: [{ pid: 7, name: "claude" }] } },
            }),
          };
        }
        if (sub[0] === "agent" && sub[1] === "get") {
          return {
            stdout: JSON.stringify({
              result: {
                agent: {
                  pane_id: "pane-fb",
                  agent_status: step === 1 ? "idle" : "working",
                  state_change_seq: step,
                  revision: step,
                },
              },
            }),
          };
        }
        return { code: 0, stdout: "{}" };
      },
      (_sock, _req, ctrl) => {
        queueMicrotask(() => {
          ctrl.emitError(new Error("ECONNREFUSED"));
          ctrl.emitClose();
        });
      },
    );

    const sleeps = [];
    const driver = createDriver({
      transport,
      env: {},
      timings: { pollIntervalMs: 25 },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    const ref = encodeRef({ v: 1, kind: "window", host: null, workspaceId: "ws-1", tabId: "tab-1", paneId: "pane-fb" });
    const seen = [];
    await driver.watch(ref, (obs) => seen.push(obs), new AbortController().signal);
    expect(seen.map((o) => o?.state ?? null)).toEqual(["idle", "working", null]);
    expect(sleeps.length).toBeGreaterThanOrEqual(2);
    expect(sleeps.every((ms) => ms === 25)).toBe(true);
  });

  function busyRemoteHost() {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const statusRead = Promise.withResolvers();
    const remoteSkew = 12_000;
    let clock = Date.UTC(2026, 11, 10);
    let request;
    let clockProbes = 0;
    const json = (result) => ({ stdout: JSON.stringify({ result }) });
    const { transport } = createFakeTransport(async (args) => {
      const sub = stripPrefix(args);
      switch (sub.slice(0, 2).join(" ")) {
        case "api snapshot":
          return json({ snapshot: { workspaces: [{ workspace_id: "ws" }] } });
        case "tab create":
          request = parseCreateHelperReq(sub).meta;
          return json({ tab: { tab_id: "helper" }, root_pane: { pane_id: "worker" } });
        case "pane get":
          return json({ pane: { pane_id: "lane" } });
        case "agent get":
          statusRead.resolve();
          return json({ agent: { agent_status: "working", state_change_seq: 1 } });
        case "pane process-info":
          return json({ process_info: { foreground_processes: [{ pid: 1, name: sub[3] === "worker" ? "bash" : "editor" }] } });
        case "pane run":
          request = parsePaneRunHelperReq(sub[3])?.meta ?? request;
          return json({});
        case "pane wait-output": {
          if (request.argv[0] === "slow") {
            entered.resolve();
            await release.promise;
          } else {
            clockProbes++;
          }
          const text = frameExecOutput(request.startSentinel, request.endSentinel, { code: 0, stdout: String(clock + remoteSkew) });
          return json({ read: { text } });
        }
        default:
          return json({});
      }
    });
    const proc = createFakeProc();
    const driver = createDriver({ transport, proc, now: () => new Date(clock) });
    const ref = encodeRef({ v: 1, kind: "window", host: "host", workspaceId: "ws", tabId: "tab", paneId: "lane" });
    const slow = driver.exec("host", ["slow"]);
    return {
      driver, ref, proc, slow, entered, release, statusRead,
      advance: () => { clock += 60_000; },
      remoteNow: () => new Date(clock + remoteSkew).toISOString(),
      clockProbes: () => clockProbes,
    };
  }

  test("queued clock probe excludes the preceding exec from host time", async () => {
    const fixture = busyRemoteHost();
    await fixture.entered.promise;
    const pending = fixture.driver.status(fixture.ref);
    await fixture.statusRead.promise;
    await new Promise(resolve => setImmediate(resolve));
    const sampled = fixture.remoteNow();
    fixture.advance();
    fixture.release.resolve();
    await fixture.slow;
    try {
      const first = await pending;
      const cached = await fixture.driver.status(fixture.ref);
      expect(cached.now).toBe(fixture.remoteNow());
      expect(first.now).toBe(fixture.remoteNow());
      expect(first.changedAt).toBe(sampled);
      expect(fixture.clockProbes()).toBe(1);
    } finally {
      fixture.proc.emit("beforeExit");
    }
  });

  test("queued watch abort settles before an unrelated exec releases the helper", async () => {
    const fixture = busyRemoteHost();
    await fixture.entered.promise;
    const controller = new AbortController();
    const changes = [];
    let settled = false;
    const watching = fixture.driver.watch(fixture.ref, obs => changes.push(obs), controller.signal).then(() => { settled = true; });
    await fixture.statusRead.promise;
    await new Promise(resolve => setImmediate(resolve));
    controller.abort();
    await new Promise(resolve => setImmediate(resolve));
    const settledWhileBusy = settled;
    fixture.release.resolve();
    await Promise.all([fixture.slow, watching]);
    try {
      expect(settledWhileBusy).toBe(true);
      expect(changes).toEqual([]);
      expect(fixture.clockProbes()).toBe(0);
      const status = await fixture.driver.status(fixture.ref);
      expect(status.now).toBe(fixture.remoteNow());
      expect(fixture.clockProbes()).toBe(1);
    } finally {
      fixture.proc.emit("beforeExit");
    }
  });

  test("remote status caches remote clock offset on success and never caches probe failures", async () => {
    let clockMs = Date.parse("2026-12-09T02:00:00.000Z");
    const remoteOffsetMs = 120_000;
    let clockProbeAttempts = 0;
    let lastSentinels = { start: "", end: "" };

    const { transport } = createFakeTransport((args) => {
      const sub = stripPrefix(args);
      if (sub[0] === "api" && sub[1] === "snapshot") {
        return { stdout: JSON.stringify({ result: { snapshot: { workspaces: [{ workspace_id: "ws-r" }], tabs: [], panes: [] } } }) };
      }
      if (sub[0] === "tab" && sub[1] === "create") {
        clockProbeAttempts += 1;
        const req = parseCreateHelperReq(sub);
        lastSentinels = { start: req.meta.startSentinel, end: req.meta.endSentinel };
        return { stdout: JSON.stringify({ result: { tab: { tab_id: "tab-clk" }, root_pane: { pane_id: "pane-clk" } } }) };
      }
      if (sub[0] === "pane" && sub[1] === "run") {
        const req = parsePaneRunHelperReq(sub[3] ?? "");
        if (req) {
          clockProbeAttempts += 1;
          lastSentinels = { start: req.meta.startSentinel, end: req.meta.endSentinel };
        }
        return { code: 0, stdout: "{}" };
      }
      if (sub[0] === "pane" && sub[1] === "read") {
        if (clockProbeAttempts === 1) {
          return { code: 1, stderr: "transient clock probe failure" };
        }
        return {
          stdout: frameExecOutput(lastSentinels.start, lastSentinels.end, {
            code: 0,
            stdout: String(clockMs + remoteOffsetMs),
          }),
        };
      }
      if (sub[0] === "pane" && sub[1] === "get") {
        return { stdout: JSON.stringify({ result: { pane: { pane_id: "pane-r", agent_status: "working", revision: 1 } } }) };
      }
      if (sub[0] === "pane" && sub[1] === "process-info") {
        return {
          stdout: JSON.stringify({
            result: {
              process_info: {
                pane_id: sub[3],
                foreground_processes: [{ pid: 1, name: sub[3] === "pane-clk" ? "bash" : "claude" }],
              },
            },
          }),
        };
      }
      if (sub[0] === "agent" && sub[1] === "get") {
        return { stdout: JSON.stringify({ result: { agent: { pane_id: "pane-r", agent_status: "working", state_change_seq: 1, revision: 1 } } }) };
      }
      return { code: 0, stdout: "{}" };
    });

    const driver = createDriver({ transport, env: {}, now: () => new Date(clockMs) });
    const ref = encodeRef({ v: 1, kind: "window", host: "linux-box", workspaceId: "ws-r", tabId: "tab-r", paneId: "pane-r" });

    const obs1 = await driver.status(ref);
    expect(clockProbeAttempts).toBe(1);
    expect(obs1?.now).toBe("2026-12-09T02:00:00.000Z");

    const obs2 = await driver.status(ref);
    expect(clockProbeAttempts).toBe(2);
    expect(obs2?.now).toBe("2026-12-09T02:02:00.000Z");

    clockMs += 10_000;
    const obs3 = await driver.status(ref);
    expect(clockProbeAttempts).toBe(2);
    expect(obs3?.now).toBe("2026-12-09T02:02:10.000Z");
  });

  test("not-found errors surface as LaneError('notFound'), capture(lines:0) still validates pane, empty-server window mode avoids workspace label collision, and focus precedes zoom", async () => {
    const socketRequests = [];
    const { transport, calls } = createFakeTransport(
      (args) => {
        const sub = stripPrefix(args);
        if (sub[0] === "status") {
          return { stdout: JSON.stringify({ server: { running: true, socket: "/tmp/h63-test.sock" } }) };
        }
        if (sub[0] === "pane" && sub[1] === "read") {
          return {
            code: 1,
            stderr: JSON.stringify({ error: { code: "pane_not_found", message: "pane w1:p9 not found" } }),
          };
        }
        if (sub[0] === "api" && sub[1] === "snapshot") {
          return { stdout: JSON.stringify({ result: { snapshot: { workspaces: [], tabs: [], panes: [] } } }) };
        }
        if (sub[0] === "workspace" && sub[1] === "create") {
          return {
            stdout: JSON.stringify({
              result: {
                workspace: { workspace_id: "w1", label: sub[sub.indexOf("--label") + 1] },
                tab: { tab_id: "w1:t1" },
                root_pane: { pane_id: "w1:p1" },
              },
            }),
          };
        }
        if (sub[0] === "pane" && sub[1] === "split") {
          return { stdout: JSON.stringify({ result: { pane: { pane_id: "w1:p2", tab_id: "w1:t1", workspace_id: "w1" } } }) };
        }
        if (sub[0] === "pane" && sub[1] === "zoom") {
          return { code: 0, stdout: "{}" };
        }
        return { code: 0, stdout: "{}" };
      },
      (socketPath, req, ctrl) => {
        socketRequests.push({ socketPath, req });
        if (req.method === "pane.focus" && req.params?.pane_id === "w1:p9") {
          queueMicrotask(() => {
            ctrl.emitMessage({ id: req.id, error: { code: "pane_not_found", message: "pane w1:p9 not found" } });
          });
        } else {
          queueMicrotask(() => {
            ctrl.emitMessage({ id: req.id, result: { type: "pane_info" } });
          });
        }
      },
    );

    const driver = createDriver({ transport, env: {} });
    const gonePaneRef = encodeRef({ v: 1, kind: "pane", host: null, workspaceId: "w1", tabId: "w1:t9", paneId: "w1:p9" });

    let capErr = null;
    try {
      await driver.capture(gonePaneRef, { lines: 0 });
    } catch (e) {
      capErr = e;
    }
    expect(capErr).toBeInstanceOf(LaneError);
    expect(capErr.kind).toBe("notFound");

    let focusErr = null;
    try {
      await driver.focus(gonePaneRef);
    } catch (e) {
      focusErr = e;
    }
    expect(focusErr).toBeInstanceOf(LaneError);
    expect(focusErr.kind).toBe("notFound");
    expect(calls.some((c) => stripPrefix(c.args)[0] === "workspace" && stripPrefix(c.args)[1] === "focus")).toBe(false);

    calls.length = 0;
    socketRequests.length = 0;
    const order = [];
    const orderedTransport = {
      async run(args, opts) {
        const sub = stripPrefix(args);
        order.push(`cli:${sub[0]}:${sub[1]}`);
        return transport.run(args, opts);
      },
      connectSocket(socketPath, req, handlers) {
        order.push(`sock:${req.method}`);
        return transport.connectSocket(socketPath, req, handlers);
      },
    };
    const orderedDriver = createDriver({ transport: orderedTransport, env: {} });
    await orderedDriver.open(null, {
      name: "wr-solo",
      cwd: "/tmp",
      mode: "window",
      focus: true,
      windows: [{ panes: [{}, { split: "horizontal", zoom: true }] }],
    });

    const wsCreateCall = calls.find((c) => stripPrefix(c.args)[0] === "workspace" && stripPrefix(c.args)[1] === "create");
    expect(wsCreateCall).toBeDefined();
    const wsLabel = stripPrefix(wsCreateCall.args)[stripPrefix(wsCreateCall.args).indexOf("--label") + 1];
    expect(wsLabel).not.toBe("wr-solo");

    const focusIdx = order.indexOf("sock:pane.focus");
    const zoomIdx = order.indexOf("cli:pane:zoom");
    expect(focusIdx).toBeGreaterThan(-1);
    expect(zoomIdx).toBeGreaterThan(focusIdx);
  });

  test("status advances changedAt on same-state round-trip via state_change_seq while holding steady on identical seq and revision bumps", async () => {
    let clockMs = Date.parse("2026-12-09T03:00:00.000Z");
    let state = "blocked";
    let seq = 1;
    let revision = 1;

    const { transport } = createFakeTransport((args) => {
      const sub = stripPrefix(args);
      if (sub[0] === "pane" && sub[1] === "get") {
        return { stdout: JSON.stringify({ result: { pane: { pane_id: "w1:p1", agent_status: state, revision } } }) };
      }
      if (sub[0] === "pane" && sub[1] === "process-info") {
        return {
          stdout: JSON.stringify({
            result: { process_info: { pane_id: "w1:p1", foreground_processes: [{ pid: 42, name: "claude" }] } },
          }),
        };
      }
      if (sub[0] === "agent" && sub[1] === "get") {
        return {
          stdout: JSON.stringify({
            result: { agent: { pane_id: "w1:p1", agent_status: state, state_change_seq: seq, revision } },
          }),
        };
      }
      return { code: 0, stdout: "{}" };
    });

    const driver = createDriver({ transport, env: {}, now: () => new Date(clockMs) });
    const ref = encodeRef({ v: 1, kind: "window", host: null, workspaceId: "w1", tabId: "w1:t1", paneId: "w1:p1" });

    const obs1 = await driver.status(ref);
    expect(obs1?.state).toBe("blocked");
    expect(obs1?.changedAt).toBe("2026-12-09T03:00:00.000Z");

    clockMs += 5_000;
    revision = 2;
    const obs2 = await driver.status(ref);
    expect(obs2?.changedAt).toBe("2026-12-09T03:00:00.000Z");
    expect(obs2?.activeAt).toBe("2026-12-09T03:00:05.000Z");

    clockMs += 5_000;
    seq = 3;
    const obs3 = await driver.status(ref);
    expect(obs3?.state).toBe("blocked");
    expect(obs3?.changedAt).toBe("2026-12-09T03:00:10.000Z");
    expect(obs3?.activeAt).toBe("2026-12-09T03:00:10.000Z");
  });

  test("find resolves grouped window tabs before shared workspace labels and keeps session workspaces discoverable", async () => {
    const { transport, calls } = createFakeTransport((args) => {
      const sub = stripPrefix(args);
      if (sub[0] === "api" && sub[1] === "snapshot") {
        return {
          stdout: JSON.stringify({
            result: {
              snapshot: {
                focused_workspace_id: "w1",
                workspaces: [
                  { workspace_id: "w1", label: "alpha", active_tab_id: "w1:t1" },
                  { workspace_id: "w2", label: "sess-only", active_tab_id: "w2:t1" },
                ],
                tabs: [
                  { tab_id: "w1:t1", workspace_id: "w1", label: "alpha" },
                  { tab_id: "w1:t2", workspace_id: "w1", label: "beta" },
                  { tab_id: "w2:t1", workspace_id: "w2", label: "editor" },
                ],
                panes: [
                  { pane_id: "w1:p1", tab_id: "w1:t1", workspace_id: "w1", focused: true },
                  { pane_id: "w1:p2", tab_id: "w1:t2", workspace_id: "w1", focused: false },
                  { pane_id: "w2:p1", tab_id: "w2:t1", workspace_id: "w2", focused: true },
                ],
              },
            },
          }),
        };
      }
      return { code: 0, stdout: "{}" };
    });

    const driver = createDriver({ transport, env: {} });
    const foundAlpha = await driver.find(null, "alpha");
    expect(decodeRef(foundAlpha)).toEqual({
      v: 1,
      kind: "window",
      host: null,
      workspaceId: "w1",
      tabId: "w1:t1",
      paneId: "w1:p1",
    });

    calls.length = 0;
    await driver.close(foundAlpha);
    expect(calls.map((c) => stripPrefix(c.args))).toEqual([["tab", "close", "w1:t1"]]);

    const foundSession = await driver.find(null, "sess-only");
    expect(decodeRef(foundSession)).toEqual({
      v: 1,
      kind: "session",
      host: null,
      workspaceId: "w2",
      tabId: "w2:t1",
      paneId: "w2:p1",
    });
  });

  test("open skips zoom when focus is false or when a later pane carries focus:true, and rolls back created resources on partial failure", async () => {
    let splitCalls = 0;
    let failSecondSplit = false;
    const { transport, calls } = createFakeTransport(
      (args) => {
        const sub = stripPrefix(args);
        if (sub[0] === "status") {
          return { stdout: JSON.stringify({ server: { running: true, socket: "/tmp/h63-z.sock" } }) };
        }
        if (sub[0] === "api" && sub[1] === "snapshot") {
          return { stdout: JSON.stringify({ result: { snapshot: { workspaces: [{ workspace_id: "w1" }], tabs: [], panes: [] } } }) };
        }
        if (sub[0] === "workspace" && sub[1] === "create") {
          return {
            stdout: JSON.stringify({
              result: {
                workspace: { workspace_id: "w-new" },
                tab: { tab_id: "w-new:t1" },
                root_pane: { pane_id: "w-new:p1" },
              },
            }),
          };
        }
        if (sub[0] === "tab" && sub[1] === "create") {
          return {
            stdout: JSON.stringify({
              result: { tab: { tab_id: "w1:t-new" }, root_pane: { pane_id: "w1:p-new" } },
            }),
          };
        }
        if (sub[0] === "pane" && sub[1] === "split") {
          splitCalls += 1;
          if (failSecondSplit && splitCalls === 2) {
            return { code: 1, stderr: JSON.stringify({ error: { code: "split_failed", message: "pane too small" } }) };
          }
          return {
            stdout: JSON.stringify({
              result: { pane: { pane_id: `w-new:p${splitCalls + 1}`, tab_id: "w-new:t1", workspace_id: "w-new" } },
            }),
          };
        }
        return { code: 0, stdout: "{}" };
      },
      (_socketPath, req, ctrl) => {
        queueMicrotask(() => ctrl.emitMessage({ id: req.id, result: { type: "pane_info" } }));
      },
    );

    const driver = createDriver({ transport, env: {} });
    await driver.open(null, {
      name: "override-focus",
      cwd: "/tmp",
      mode: "session",
      focus: true,
      windows: [{ panes: [{ zoom: true }, { split: "horizontal", focus: true }] }],
    });
    expect(calls.some((c) => stripPrefix(c.args)[0] === "pane" && stripPrefix(c.args)[1] === "zoom")).toBe(false);

    calls.length = 0;
    splitCalls = 0;
    failSecondSplit = true;
    await expect(
      driver.open(null, {
        name: "rollback-ws",
        cwd: "/tmp",
        mode: "session",
        focus: false,
        windows: [{ panes: [{}, { split: "horizontal" }, { split: "vertical" }] }],
      }),
    ).rejects.toThrow(LaneError);
    expect(calls.map((c) => stripPrefix(c.args))).toContainEqual(["workspace", "close", "w-new"]);

    calls.length = 0;
    splitCalls = 0;
    await expect(
      driver.open(null, {
        name: "rollback-tab",
        cwd: "/tmp",
        mode: "window",
        focus: false,
        windows: [{ panes: [{}, { split: "horizontal" }, { split: "vertical" }] }],
      }),
    ).rejects.toThrow(LaneError);
    expect(calls.map((c) => stripPrefix(c.args))).toContainEqual(["tab", "close", "w1:t-new"]);
    expect(calls.some((c) => stripPrefix(c.args)[0] === "workspace" && stripPrefix(c.args)[1] === "close")).toBe(false);
  });

  test("waitForPaneShell waits past startup child processes until the interactive shell owns the foreground", async () => {
    let poll = 0;
    const { transport, calls } = createFakeTransport((args) => {
      const sub = stripPrefix(args);
      if (sub[0] === "api" && sub[1] === "snapshot") {
        return { stdout: JSON.stringify({ result: { snapshot: { workspaces: [{ workspace_id: "w1" }], tabs: [], panes: [] } } }) };
      }
      if (sub[0] === "tab" && sub[1] === "create") {
        return { stdout: JSON.stringify({ result: { tab: { tab_id: "w1:t1" }, root_pane: { pane_id: "w1:p1" } } }) };
      }
      if (sub[0] === "pane" && sub[1] === "read") {
        return { code: 0, stdout: poll === 4 ? "" : "prompt % \n" };
      }
      if (sub[0] === "pane" && sub[1] === "process-info") {
        poll += 1;
        if (poll === 1) {
          return {
            stdout: JSON.stringify({
              result: {
                process_info: {
                  pane_id: "w1:p1",
                  shell_pid: 100,
                  foreground_process_group_id: 200,
                  foreground_processes: [{ pid: 200, name: "mise" }],
                },
              },
            }),
          };
        }
        if (poll === 2) {
          return {
            stdout: JSON.stringify({
              result: {
                process_info: {
                  pane_id: "w1:p1",
                  shell_pid: 100,
                  foreground_process_group_id: 201,
                  foreground_processes: [{ pid: 201, name: "zsh" }],
                },
              },
            }),
          };
        }
        if (poll === 3) {
          return {
            stdout: JSON.stringify({
              result: {
                process_info: {
                  pane_id: "w1:p1",
                  shell_pid: 100,
                  foreground_process_group_id: 100,
                  foreground_processes: [
                    { pid: 100, name: "zsh" },
                    { pid: 101, name: "zsh" },
                  ],
                },
              },
            }),
          };
        }
        return {
          stdout: JSON.stringify({
            result: {
              process_info: {
                pane_id: "w1:p1",
                shell_pid: 100,
                foreground_process_group_id: 100,
                foreground_processes: [{ pid: 100, name: "zsh" }],
              },
            },
          }),
        };
      }
      return { code: 0, stdout: "{}" };
    });

    const driver = createDriver({
      transport,
      env: {},
      timings: { readyPollMs: 1 },
      sleep: async () => {},
    });
    await driver.open(null, {
      name: "rc-startup",
      cwd: "/tmp",
      mode: "window",
      focus: false,
      windows: [{ panes: [{ run: "my_zsh_fn" }] }],
    });

    expect(poll).toBe(5);
    const runCall = calls.map((c) => stripPrefix(c.args)).find((a) => a[0] === "pane" && a[1] === "run");
    expect(runCall).toEqual(["pane", "run", "w1:p1", "my_zsh_fn"]);
  });

  test("alive checks tab/workspace/pane by ref kind, focus falls back when window/session pane exits, and remote pane focus verifies pane get", async () => {
    const { transport, calls } = createFakeTransport(
      (args) => {
        const sub = stripPrefix(args);
        if (sub[0] === "status") {
          return { stdout: JSON.stringify({ server: { running: true, socket: "/tmp/h63-a.sock" } }) };
        }
        if (sub[0] === "pane" && sub[1] === "get" && sub[2] === "w1:p-dead") {
          return { code: 1, stderr: JSON.stringify({ error: { code: "pane_not_found", message: "pane gone" } }) };
        }
        if (sub[0] === "tab" && sub[1] === "get" && sub[2] === "w1:t1") {
          return { code: 0, stdout: JSON.stringify({ result: { tab: { tab_id: "w1:t1" } } }) };
        }
        if (sub[0] === "workspace" && sub[1] === "get" && sub[2] === "w1") {
          return { code: 0, stdout: JSON.stringify({ result: { workspace: { workspace_id: "w1" } } }) };
        }
        if (sub[0] === "tab" && sub[1] === "focus" && sub[2] === "w1:t-dead") {
          return { code: 1, stderr: JSON.stringify({ error: { code: "tab_not_found", message: "tab gone" } }) };
        }
        if (sub[0] === "agent" && sub[1] === "focus") {
          return { code: 1, stderr: JSON.stringify({ error: { code: "pane_not_found", message: "pane gone" } }) };
        }
        return { code: 0, stdout: "{}" };
      },
      (_socketPath, req, ctrl) => {
        if (req.method === "pane.focus" && req.params?.pane_id === "w1:p-dead") {
          queueMicrotask(() => ctrl.emitMessage({ id: req.id, error: { code: "pane_not_found", message: "pane gone" } }));
        } else {
          queueMicrotask(() => ctrl.emitMessage({ id: req.id, result: { type: "pane_info" } }));
        }
      },
    );

    const driver = createDriver({ transport, env: {} });
    const winDeadPane = encodeRef({ v: 1, kind: "window", host: null, workspaceId: "w1", tabId: "w1:t1", paneId: "w1:p-dead" });
    const sessDeadTab = encodeRef({ v: 1, kind: "session", host: null, workspaceId: "w1", tabId: "w1:t-dead", paneId: "w1:p-dead" });
    const paneDeadLocal = encodeRef({ v: 1, kind: "pane", host: null, workspaceId: "w1", tabId: "w1:t1", paneId: "w1:p-dead" });
    const paneDeadRemote = encodeRef({ v: 1, kind: "pane", host: "linux-box", workspaceId: "w1", tabId: "w1:t1", paneId: "w1:p-dead" });

    expect(await driver.alive(winDeadPane)).toBe(true);
    expect(await driver.alive(sessDeadTab)).toBe(true);
    expect(await driver.alive(paneDeadLocal)).toBe(false);

    calls.length = 0;
    await driver.focus(winDeadPane);
    expect(calls.map((c) => stripPrefix(c.args))).toContainEqual(["workspace", "focus", "w1"]);
    expect(calls.map((c) => stripPrefix(c.args))).toContainEqual(["tab", "focus", "w1:t1"]);

    calls.length = 0;
    await driver.focus(sessDeadTab);
    expect(calls.map((c) => stripPrefix(c.args))).toContainEqual(["workspace", "focus", "w1"]);

    let remoteErr = null;
    try {
      await driver.focus(paneDeadRemote);
    } catch (e) {
      remoteErr = e;
    }
    expect(remoteErr).toBeInstanceOf(LaneError);
    expect(remoteErr.kind).toBe("notFound");
  });

  test("remote exec throws LaneError on SSH wait-output timeouts, cleans up chunk 1 remote put failures, escapes tcsh newlines, and reads --lines 4000", async () => {
    expect(wrapForNonPosixShell("echo hi!\necho line2", "tcsh")).toBe("sh -c 'echo hi\\!\\\necho line2'");

    let waitMode = "ssh-timeout";
    let readArgs = null;
    let lastSentinels = { start: "", end: "" };
    const largeStdout = "x".repeat(50_000);

    const { transport } = createFakeTransport((args) => {
      const sub = stripPrefix(args);
      if (sub[0] === "api" && sub[1] === "snapshot") {
        return { stdout: JSON.stringify({ result: { snapshot: { workspaces: [{ workspace_id: "ws-r" }], tabs: [], panes: [] } } }) };
      }
      if (sub[0] === "tab" && sub[1] === "create") {
        const req = parseCreateHelperReq(sub);
        lastSentinels = { start: req.meta.startSentinel, end: req.meta.endSentinel };
        return { stdout: JSON.stringify({ result: { tab: { tab_id: "tab-e" }, root_pane: { pane_id: "pane-e" } } }) };
      }
      if (sub[0] === "pane" && sub[1] === "run") {
        const req = parsePaneRunHelperReq(sub[3] ?? "");
        if (req) {
          lastSentinels = { start: req.meta.startSentinel, end: req.meta.endSentinel };
        }
        return { code: 0, stdout: "{}" };
      }
      if (sub[0] === "pane" && sub[1] === "process-info") {
        return { stdout: JSON.stringify({ result: { process_info: { pane_id: "pane-e", foreground_processes: [{ pid: 1, name: "bash" }] } } }) };
      }
      if (sub[0] === "pane" && sub[1] === "wait-output") {
        if (waitMode === "ssh-timeout") {
          return { code: 1, stderr: "ssh: connect to host remote-box port 22: Operation timed out" };
        }
        if (waitMode === "ssh-silent-hang") {
          return { code: 124, timedOut: true, stderr: "" };
        }
        if (waitMode === "herdr-timeout") {
          return { code: 1, stderr: JSON.stringify({ error: { code: "timeout", message: "timed out waiting for output" } }) };
        }
        return { code: 0, stdout: "{}" };
      }
      if (sub[0] === "pane" && sub[1] === "read") {
        readArgs = sub;
        return { stdout: frameExecOutput(lastSentinels.start, lastSentinels.end, { code: 0, stdout: largeStdout }) };
      }
      return { code: 0, stdout: "{}" };
    });

    const driver = createDriver({ transport, env: {} });
    await expect(driver.exec("linux-box", ["echo", "hi"], {})).rejects.toThrow(LaneError);

    waitMode = "ssh-silent-hang";
    await expect(driver.exec("linux-box", ["echo", "hi"], { timeoutMs: 100 })).rejects.toThrow(LaneError);

    waitMode = "herdr-timeout";
    const timedRes = await driver.exec("linux-box", ["sleep", "60"], { timeoutMs: 100 });
    expect(timedRes.code).toBe(1);
    expect(timedRes.stderr).toContain("timed out");

    waitMode = "ok";
    const bigRes = await driver.exec("linux-box", ["cat", "big"], {});
    expect(bigRes.code).toBe(0);
    expect(bigRes.stdout.length).toBe(50_000);
    expect(readArgs).toEqual(["pane", "read", "pane-e", "--source", "recent-unwrapped", "--lines", "4000"]);

    const putKinds = [];
    let chunkExecCount = 0;
    const { transport: putTransport } = createFakeTransport((args) => {
      const sub = stripPrefix(args);
      if (sub[0] === "api" && sub[1] === "snapshot") {
        return { stdout: JSON.stringify({ result: { snapshot: { workspaces: [{ workspace_id: "ws-r" }], tabs: [], panes: [] } } }) };
      }
      if (sub[0] === "tab" && sub[1] === "create") {
        chunkExecCount += 1;
        const req = parseCreateHelperReq(sub);
        lastSentinels = { start: req.meta.startSentinel, end: req.meta.endSentinel };
        putKinds.push(req.kind);
        return { stdout: JSON.stringify({ result: { tab: { tab_id: "tab-p" }, root_pane: { pane_id: "pane-p" } } }) };
      }
      if (sub[0] === "pane" && sub[1] === "process-info") {
        return { stdout: JSON.stringify({ result: { process_info: { pane_id: "pane-p", foreground_processes: [{ pid: 1, name: "bash" }] } } }) };
      }
      if (sub[0] === "pane" && sub[1] === "run") {
        const req = parsePaneRunHelperReq(sub[3] ?? "");
        if (req) {
          chunkExecCount += 1;
          lastSentinels = { start: req.meta.startSentinel, end: req.meta.endSentinel };
          putKinds.push(req.kind);
        }
        return { code: 0, stdout: "{}" };
      }
      if (sub[0] === "pane" && sub[1] === "read") {
        return {
          stdout: frameExecOutput(lastSentinels.start, lastSentinels.end, {
            code: chunkExecCount === 1 ? 1 : 0,
            stderr: chunkExecCount === 1 ? "disk error after partial write" : "",
          }),
        };
      }
      return { code: 0, stdout: "{}" };
    });

    const putFakeProc = createFakeProc();
    const putDriver = createDriver({
      transport: putTransport,
      env: {},
      proc: putFakeProc,
      readLocal: async () => Buffer.alloc(110_000, 0x41),
      statLocal: async () => ({ mode: 0o644 }),
    });
    await expect(putDriver.put("linux-box", "/local/big.bin", "/remote/big.bin")).rejects.toThrow(LaneError);
    expect(putKinds).toEqual(["P", "U"]);
    putFakeProc.emit("beforeExit");
    await new Promise((r) => setTimeout(r, 0));
  });

  test("advanceStatusRecord table test covers done -> working -> done event/read orderings, same-state round-trips, stale reads, and changedAt <= activeAt", () => {
    const T0 = Date.parse("2026-12-09T04:00:00.000Z");
    const iso = (sec) => new Date(T0 + sec * 1000).toISOString();
    const rep = (state, stateChangeSeq, revision, sec, extra = {}) => ({
      kind: "reported",
      state,
      stateChangeSeq,
      revision,
      atMs: T0 + sec * 1000,
      ...extra,
    });

    const baseline = rep("done", 1, 1, 10, { app: "claude", title: "t0" });
    const evWorking = rep("working", 2, 2, 20, { app: "claude", title: "t1" });
    const evDone = rep("done", 3, 3, 30, { app: "claude", title: "t2" });

    const cases = [
      {
        name: "repeat read with identical state and seq keeps changedAt and activeAt fixed",
        steps: [baseline, rep("done", 1, 1, 15, { app: "claude", title: "t0" })],
        expected: { state: "done", changedAt: iso(10), activeAt: iso(10), title: "t0" },
      },
      {
        name: "revision bump without state_change_seq bump holds changedAt and advances activeAt",
        steps: [baseline, rep("done", 1, 2, 15, { app: "claude", title: "t0" })],
        expected: { state: "done", changedAt: iso(10), activeAt: iso(15), title: "t0" },
      },
      {
        name: "read before both events, then working event, then done event",
        steps: [baseline, rep("done", 1, 1, 12), evWorking, evDone],
        expected: { state: "done", changedAt: iso(30), activeAt: iso(30), title: "t2" },
      },
      {
        name: "read started before evWorking finishes after evWorking (stale seq 1 < 2)",
        steps: [baseline, evWorking, rep("done", 1, 1, 19, { title: "stale" })],
        expected: { state: "working", changedAt: iso(20), activeAt: iso(20), title: "t1" },
      },
      {
        name: "read started before evWorking finishes after both evWorking and evDone (stale seq 1 < 3)",
        steps: [baseline, evWorking, evDone, rep("done", 1, 1, 19, { title: "stale" })],
        expected: { state: "done", changedAt: iso(30), activeAt: iso(30), title: "t2" },
      },
      {
        name: "read between evWorking and evDone sees working, then evDone advances changedAt",
        steps: [baseline, evWorking, rep("working", 2, 2, 24), evDone],
        expected: { state: "done", changedAt: iso(30), activeAt: iso(30), title: "t2" },
      },
      {
        name: "read started between evWorking and evDone finishes after evDone (stale seq 2 < 3)",
        steps: [baseline, evWorking, evDone, rep("working", 2, 2, 24, { title: "stale-mid" })],
        expected: { state: "done", changedAt: iso(30), activeAt: iso(30), title: "t2" },
      },
      {
        name: "two overlapping stale reads finish out of order after evWorking and evDone",
        steps: [
          baseline,
          evWorking,
          evDone,
          rep("working", 2, 2, 24, { title: "stale-2" }),
          rep("done", 1, 1, 19, { title: "stale-1" }),
        ],
        expected: { state: "done", changedAt: iso(30), activeAt: iso(30), title: "t2" },
      },
      {
        name: "read started after evDone finishes cleanly with same seq 3 and keeps changedAt at 30s",
        steps: [baseline, evWorking, evDone, rep("done", 3, 3, 35, { app: "claude", title: "t2" })],
        expected: { state: "done", changedAt: iso(30), activeAt: iso(30), title: "t2" },
      },
      {
        name: "same-state round-trip where evWorking was missed advances changedAt via seq 1 -> 3",
        steps: [baseline, evDone],
        expected: { state: "done", changedAt: iso(30), activeAt: iso(30), title: "t2" },
      },
      {
        name: "stale older revision within same seq does not overwrite newer revision or activeAt",
        steps: [
          baseline,
          rep("done", 1, 4, 18, { title: "newer-rev" }),
          rep("done", 1, 2, 16, { title: "older-rev" }),
        ],
        expected: { state: "done", changedAt: iso(10), activeAt: iso(18), title: "newer-rev" },
      },
      {
        name: "stale unreported read started before evWorking does not clobber live record",
        steps: [baseline, evWorking, { kind: "unreported", startedAtVersion: 1 }],
        expected: { state: "working", changedAt: iso(20), activeAt: iso(20), title: "t1" },
      },
      {
        name: "stale gone read started before evWorking does not clobber live record",
        steps: [baseline, evWorking, { kind: "gone", startedAtVersion: 1 }],
        expected: { state: "working", changedAt: iso(20), activeAt: iso(20), title: "t1" },
      },
      {
        name: "fresh gone after evDone writes versioned gone tombstone (observation is null)",
        steps: [baseline, evWorking, evDone, { kind: "gone", startedAtVersion: 3 }],
        expected: null,
      },
      {
        name: "authoritative gone (no startedAtVersion, e.g. close or pane_closed event) writes versioned gone tombstone",
        steps: [baseline, evWorking, { kind: "gone" }],
        expected: null,
      },
      {
        name: "R0 -> R1(start@v1) -> R2(gone@v1 -> v2) -> R3(start@v2, gone) -> R1(finish@v1) -> R3(finish@v2) cannot resurrect zombie record",
        steps: [
          baseline,
          { kind: "gone", startedAtVersion: 1 },
          rep("done", 1, 1, 12, { startedAtVersion: 1, title: "zombie" }),
          { kind: "gone", startedAtVersion: 2 },
        ],
        expected: null,
      },
      {
        name: "watch pane.closed tombstone fences out in-flight reported read started before close, while fresh read after tombstone succeeds",
        steps: [
          baseline,
          { kind: "gone" },
          rep("working", 2, 2, 20, { startedAtVersion: 1, title: "stale-after-close" }),
        ],
        expected: null,
      },
      {
        name: "fresh reported read started after gone/unreported tombstone advances cleanly with higher version",
        steps: [
          baseline,
          { kind: "unreported", startedAtVersion: 1 },
          rep("working", 2, 2, 25, { startedAtVersion: 2, title: "relaunched" }),
        ],
        expected: { state: "working", changedAt: iso(25), activeAt: iso(25), title: "relaunched" },
      },
      {
        name: "equal (stateChangeSeq, revision) stale slow read with lower startedAtVersion cannot clobber newer metadata",
        steps: [
          baseline,
          rep("done", 1, 1, 15, { startedAtVersion: 1, app: "claude", title: "newer-title" }),
          rep("done", 1, 1, 15, { startedAtVersion: 1, app: "claude", title: "stale-title" }),
        ],
        expected: { state: "done", changedAt: iso(10), activeAt: iso(10), title: "newer-title" },
      },
    ];

    for (const row of cases) {
      let record = null;
      for (const sample of row.steps) {
        record = advanceStatusRecord(record, sample);
        const obs = observationFromRecord(record, T0 + 40_000);
        if (obs !== null) {
          expect(Date.parse(obs.changedAt)).toBeLessThanOrEqual(Date.parse(obs.activeAt));
          expect(Date.parse(obs.activeAt)).toBeLessThanOrEqual(Date.parse(obs.now));
        }
      }
      const finalObs = observationFromRecord(record, T0 + 40_000);
      if (row.expected === null) {
        expect(record).not.toBeNull();
        expect(record.kind).not.toBe("reported");
        expect(finalObs).toBeNull();
      } else {
        expect(finalObs).not.toBeNull();
        expect(finalObs.state).toBe(row.expected.state);
        expect(finalObs.changedAt).toBe(row.expected.changedAt);
        expect(finalObs.activeAt).toBe(row.expected.activeAt);
        if (row.expected.title !== undefined) {
          expect(finalObs.title).toBe(row.expected.title);
        }
        expect(Date.parse(finalObs.changedAt)).toBeLessThanOrEqual(Date.parse(finalObs.activeAt));
      }
    }
  });

  test("overlapping slow status read started before a newer watch refresh returns the newer single record without mixed fields", async () => {
    let clockMs = Date.parse("2026-12-09T04:10:00.000Z");
    let releaseSlowRead;
    let paneGetCalls = 0;
    let agentGetCalls = 0;

    const { transport } = createFakeTransport((args) => {
      const sub = stripPrefix(args);
      if (sub[0] === "pane" && sub[1] === "get") {
        paneGetCalls += 1;
        return {
          stdout: JSON.stringify({
            result: { pane: { pane_id: "w1:p1", agent_status: paneGetCalls === 1 ? "done" : "working", revision: paneGetCalls, title: paneGetCalls === 1 ? "old-title" : "new-title" } },
          }),
        };
      }
      if (sub[0] === "pane" && sub[1] === "process-info") {
        return {
          stdout: JSON.stringify({
            result: { process_info: { pane_id: "w1:p1", foreground_processes: [{ pid: 9, name: "claude" }] } },
          }),
        };
      }
      if (sub[0] === "agent" && sub[1] === "get") {
        agentGetCalls += 1;
        if (agentGetCalls === 1) {
          return new Promise((resolve) => {
            releaseSlowRead = () =>
              resolve({
                code: 0,
                stdout: JSON.stringify({
                  result: { agent: { pane_id: "w1:p1", agent_status: "done", state_change_seq: 1, revision: 1 } },
                }),
              });
          });
        }
        return {
          stdout: JSON.stringify({
            result: { agent: { pane_id: "w1:p1", agent_status: "working", state_change_seq: 2, revision: 2 } },
          }),
        };
      }
      return { code: 0, stdout: "{}" };
    });

    const driver = createDriver({ transport, env: {}, now: () => new Date(clockMs) });
    const ref = encodeRef({ v: 1, kind: "window", host: null, workspaceId: "w1", tabId: "w1:t1", paneId: "w1:p1" });

    const slowReadPromise = driver.status(ref);
    await new Promise((r) => setTimeout(r, 10));

    clockMs += 5_000;
    const fastObs = await driver.status(ref);
    expect(fastObs?.state).toBe("working");
    expect(fastObs?.changedAt).toBe("2026-12-09T04:10:05.000Z");
    expect(fastObs?.title).toBe("new-title");
    expect(Date.parse(fastObs.changedAt)).toBeLessThanOrEqual(Date.parse(fastObs.activeAt));

    releaseSlowRead();
    const slowObs = await slowReadPromise;
    expect(slowObs?.state).toBe("working");
    expect(slowObs?.changedAt).toBe("2026-12-09T04:10:05.000Z");
    expect(slowObs?.title).toBe("new-title");
    expect(Date.parse(slowObs.changedAt)).toBeLessThanOrEqual(Date.parse(slowObs.activeAt));
  });

  test("in-flight status read started before close/pane.closed cannot resurrect closed pane or poison later gone reads", async () => {
    let clockMs = Date.parse("2026-12-09T04:20:00.000Z");
    let releaseSlowRead;
    let agentGetCalls = 0;
    let isClosed = false;

    const { transport } = createFakeTransport((args) => {
      const sub = stripPrefix(args);
      if (sub[0] === "pane" && sub[1] === "get") {
        if (isClosed) {
          return { code: 1, stderr: JSON.stringify({ error: { code: "pane_not_found", message: "pane gone" } }) };
        }
        return {
          stdout: JSON.stringify({
            result: { pane: { pane_id: "w1:p1", agent_status: "done", revision: 1, title: "live" } },
          }),
        };
      }
      if (sub[0] === "pane" && sub[1] === "process-info") {
        if (isClosed) {
          return { code: 1, stderr: JSON.stringify({ error: { code: "pane_not_found", message: "pane gone" } }) };
        }
        return {
          stdout: JSON.stringify({
            result: { process_info: { pane_id: "w1:p1", foreground_processes: [{ pid: 9, name: "claude" }] } },
          }),
        };
      }
      if (sub[0] === "agent" && sub[1] === "get") {
        agentGetCalls += 1;
        if (agentGetCalls === 2) {
          return new Promise((resolve) => {
            releaseSlowRead = () =>
              resolve({
                code: 0,
                stdout: JSON.stringify({
                  result: { agent: { pane_id: "w1:p1", agent_status: "done", state_change_seq: 1, revision: 1 } },
                }),
              });
          });
        }
        if (isClosed) {
          return { code: 1, stderr: JSON.stringify({ error: { code: "pane_not_found", message: "pane gone" } }) };
        }
        return {
          stdout: JSON.stringify({
            result: { agent: { pane_id: "w1:p1", agent_status: "done", state_change_seq: 1, revision: 1 } },
          }),
        };
      }
      return { code: 0, stdout: "{}" };
    });

    const driver = createDriver({ transport, env: {}, now: () => new Date(clockMs) });
    const ref = encodeRef({ v: 1, kind: "window", host: null, workspaceId: "w1", tabId: "w1:t1", paneId: "w1:p1" });

    const r0 = await driver.status(ref);
    expect(r0?.state).toBe("done");

    const r1Promise = driver.status(ref);
    await new Promise((r) => setTimeout(r, 10));

    isClosed = true;
    const r2 = await driver.status(ref);
    expect(r2).toBeNull();

    const r3Promise = driver.status(ref);
    releaseSlowRead();
    expect(await r1Promise).toBeNull();
    expect(await r3Promise).toBeNull();
  });

  test("watch pane.closed event fences out an overlapping in-flight status read without resurrecting the pane", async () => {
    let clockMs = Date.parse("2026-12-09T04:25:00.000Z");
    let releaseSlowRead;
    let agentGetCalls = 0;
    let emitEvent;

    const { transport } = createFakeTransport(
      (args) => {
        const sub = stripPrefix(args);
        if (sub[0] === "status") {
          return { stdout: JSON.stringify({ server: { running: true, socket: "/tmp/h63-wclose.sock" } }) };
        }
        if (sub[0] === "pane" && sub[1] === "get") {
          return { stdout: JSON.stringify({ result: { pane: { pane_id: "w1:p1", agent_status: "working", revision: 1 } } }) };
        }
        if (sub[0] === "pane" && sub[1] === "process-info") {
          return { stdout: JSON.stringify({ result: { process_info: { pane_id: "w1:p1", foreground_processes: [{ pid: 9, name: "claude" }] } } }) };
        }
        if (sub[0] === "agent" && sub[1] === "get") {
          agentGetCalls += 1;
          if (agentGetCalls === 2) {
            return new Promise((resolve) => {
              releaseSlowRead = () =>
                resolve({
                  code: 0,
                  stdout: JSON.stringify({
                    result: { agent: { pane_id: "w1:p1", agent_status: "working", state_change_seq: 1, revision: 1 } },
                  }),
                });
            });
          }
          return { stdout: JSON.stringify({ result: { agent: { pane_id: "w1:p1", agent_status: "working", state_change_seq: 1, revision: 1 } } }) };
        }
        return { code: 0, stdout: "{}" };
      },
      (_socketPath, req, ctrl) => {
        if (req.method === "events.subscribe") {
          queueMicrotask(() => ctrl.emitMessage({ id: req.id, result: { subscription_id: "sub-1" } }));
          emitEvent = (ev) => ctrl.emitMessage(ev);
        }
      },
    );

    const driver = createDriver({ transport, env: {}, now: () => new Date(clockMs), timings: { pollIntervalMs: 5000 } });
    const ref = encodeRef({ v: 1, kind: "window", host: null, workspaceId: "w1", tabId: "w1:t1", paneId: "w1:p1" });

    const seen = [];
    const ac = new AbortController();
    const watchDone = driver.watch(
      ref,
      (obs) => {
        seen.push(obs);
      },
      ac.signal,
    );

    await new Promise((r) => setTimeout(r, 15));
    expect(seen.length).toBe(1);
    expect(seen[0]?.state).toBe("working");

    const inflightStatus = driver.status(ref);
    await new Promise((r) => setTimeout(r, 10));

    emitEvent({ event: "pane.closed", data: { type: "pane_closed", pane_id: "w1:p1", workspace_id: "w1" } });
    await watchDone;

    releaseSlowRead();
    expect(await inflightStatus).toBeNull();
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBeNull();
  });

  test("focus(closedWindowRef) checks tab get before workspace focus and never steals focus on notFound", async () => {
    const { transport, calls } = createFakeTransport(
      (args) => {
        const sub = stripPrefix(args);
        if (sub[0] === "status") {
          return { stdout: JSON.stringify({ server: { running: true, socket: "/tmp/h63-f.sock" } }) };
        }
        if (sub[0] === "tab" && sub[1] === "get" && sub[2] === "w2:t-closed") {
          return { code: 1, stderr: JSON.stringify({ error: { code: "tab_not_found", message: "tab closed" } }) };
        }
        return { code: 0, stdout: "{}" };
      },
      (_socketPath, req, ctrl) => {
        if (req.method === "pane.focus") {
          queueMicrotask(() => ctrl.emitMessage({ id: req.id, error: { code: "pane_not_found", message: "pane closed" } }));
        }
      },
    );

    const driver = createDriver({ transport, env: {} });
    const closedLocalWin = encodeRef({ v: 1, kind: "window", host: null, workspaceId: "w2", tabId: "w2:t-closed", paneId: "w2:p-closed" });
    const closedRemoteWin = encodeRef({ v: 1, kind: "window", host: "linux-box", workspaceId: "w2", tabId: "w2:t-closed", paneId: "w2:p-closed" });

    for (const ref of [closedLocalWin, closedRemoteWin]) {
      calls.length = 0;
      let err = null;
      try {
        await driver.focus(ref);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(LaneError);
      expect(err.kind).toBe("notFound");
      const cmds = calls.map((c) => stripPrefix(c.args));
      expect(cmds).toContainEqual(["tab", "get", "w2:t-closed"]);
      expect(cmds.some((c) => c[0] === "workspace" && c[1] === "focus")).toBe(false);
    }
  });

  test.each(["success", "timeout", "truncated", "short body"])("remote exec spill file recovery: %s", async (scenario) => {
    const bigStdout = "Z".repeat(160_000) + "\nTAIL_160K";
    const fullB64 = Buffer.from(JSON.stringify({ code: 0, stdout: bigStdout, stderr: "", timedOut: false, spawnError: null }), "utf8").toString("base64");
    const spillPath = "/tmp/lane-herdr-exec-fake.b64";

    let lastSentinels = { start: "", end: "" };
    let lastChunkReq = null;
    const chunkReqs = [];
    let tabCreates = 0;
    const closedTabs = [];
    let response = null;
    let workerDead = false;
    let spillExists = true;

    const { transport } = createFakeTransport((args) => {
      const sub = stripPrefix(args);
      if (sub[0] === "api" && sub[1] === "snapshot") {
        return { stdout: JSON.stringify({ result: { snapshot: { workspaces: [{ workspace_id: "ws-r" }], tabs: [], panes: [] } } }) };
      }
      if (sub[0] === "tab" && sub[1] === "create") {
        tabCreates++;
        workerDead = false;
        lastChunkReq = null;
        const req = parseCreateHelperReq(sub);
        if (req.kind === "U" && req.meta.file === spillPath) {
          spillExists = false;
          response = { code: 0 };
        }
        lastSentinels = { start: req.meta.startSentinel, end: req.meta.endSentinel };
        return { stdout: JSON.stringify({ result: { tab: { tab_id: `tab-chunk-${tabCreates}` }, root_pane: { pane_id: "pane-chunk" } } }) };
      }
      if (sub[0] === "tab" && sub[1] === "close") {
        closedTabs.push(sub[2]);
        return { code: 0 };
      }
      if (sub[0] === "pane" && sub[1] === "process-info") {
        return { stdout: JSON.stringify({ result: { process_info: { pane_id: "pane-chunk", foreground_processes: [{ pid: 1, name: "bash" }] } } }) };
      }
      if (sub[0] === "pane" && sub[1] === "run") {
        const parsed = parsePaneRunHelperReq(sub[3] ?? "");
        if (parsed && parsed.kind === "R") {
          lastChunkReq = parsed.meta;
          chunkReqs.push(lastChunkReq);
          if (!workerDead && lastChunkReq.unlink) spillExists = false;
        } else if (parsed?.kind === "E") {
          response = { stdout: parsed.meta.argv[1] };
          lastSentinels = { start: parsed.meta.startSentinel, end: parsed.meta.endSentinel };
          lastChunkReq = null;
        }
        return { code: 0, stdout: "{}" };
      }
      if (sub[0] === "pane" && sub[1] === "wait-output") {
        if (scenario === "timeout" && tabCreates === 1 && chunkReqs.length === 2) workerDead = true;
        if (workerDead) {
          return { code: 1, stderr: JSON.stringify({ error: { code: "timeout", message: "worker exited" } }) };
        }
        return { code: 0, stdout: "{}" };
      }
      if (sub[0] === "pane" && sub[1] === "read") {
        if (!lastChunkReq) {
          if (response) return { stdout: frameExecOutput(lastSentinels.start, lastSentinels.end, response) };
          const ptrB64 = Buffer.from(
            JSON.stringify({ __laneHerdrFile: spillPath, len: fullB64.length }),
            "utf8",
          ).toString("base64");
          return { stdout: `${lastSentinels.start}${ptrB64}${lastSentinels.end}\n` };
        }
        if (scenario === "truncated" && chunkReqs.length === 2) return { stdout: "missing chunk frame" };
        const len = scenario === "short body" && chunkReqs.length === 2 ? lastChunkReq.len - 4 : lastChunkReq.len;
        const slice = fullB64.slice(lastChunkReq.offset, lastChunkReq.offset + len);
        return { stdout: `${lastChunkReq.start}${slice}${lastChunkReq.end}\n` };
      }
      return { code: 0, stdout: "{}" };
    });

    const driver = createDriver({ transport, env: {}, proc: createFakeProc() });
    const first = driver.exec("host", ["cat", "huge"]);
    if (scenario === "success") {
      expect((await first).stdout).toBe(bigStdout);
      expect(tabCreates).toBe(1);
      expect(chunkReqs.length).toBeGreaterThanOrEqual(5);
      expect(chunkReqs.at(-1).unlink).toBe(true);
      expect(chunkReqs.slice(0, -1).every((r) => r.unlink === false)).toBe(true);
      expect(spillExists).toBe(false);
      return;
    }

    await expect(first).rejects.toThrow(LaneError);
    expect(spillExists).toBe(false);
    const next = await driver.exec("host", ["echo", "two"]);
    expect(next).toEqual({ code: 0, stdout: "two", stderr: "" });
    expect(tabCreates).toBe(2);
    expect(closedTabs).toEqual(["tab-chunk-1"]);
  });
});

function probeLocalHerdrBinary() {
  const res = spawnSync("herdr", ["--version"], {
    encoding: "utf8",
    timeout: 5000,
    shell: false,
  });
  if (res.error) {
    return { available: false, reason: `herdr binary unavailable: ${res.error.message}` };
  }
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || "").trim() || `exit ${res.status}`;
    return { available: false, reason: `herdr --version failed: ${detail}` };
  }
  return { available: true, version: res.stdout.trim(), reason: null };
}

const localHerdr = probeLocalHerdrBinary();

describe("Herdr driver real-Herdr conformance on controller", () => {
  const conformanceTitle = localHerdr.available
    ? "passes full LaneDriver conformance() inside an isolated named session with zero leftovers"
    : `passes full LaneDriver conformance() [skipped: ${localHerdr.reason}]`;

  test.skipIf(!localHerdr.available)(
    conformanceTitle,
    async () => {
      const runId = randomBytes(3).toString("hex");
      const sessionName = `probe-63-${runId}`;
      const prefix = `${sessionName}-`;
      const mainLabel = `${prefix}main`;
      // Short /tmp path on macOS keeps Unix socket sun_path well under the 104-byte limit
      // while isolating config, plugins (no Sidebar plugin stealing focus), and shell rc files.
      const baseTmp = process.platform === "darwin" ? "/tmp" : tmpdir();
      const tempHomeDir = await mkdtemp(join(baseTmp, `h63-${runId}-`));
      const tempConfigPath = join(tempHomeDir, "config.toml");
      await writeFile(tempConfigPath, "", "utf8");

      const isolatedEnv = {
        ...process.env,
        HOME: tempHomeDir,
        HERDR_CONFIG_PATH: tempConfigPath,
      };
      delete isolatedEnv.HERDR_ENV;
      delete isolatedEnv.HERDR_WORKSPACE_ID;
      delete isolatedEnv.HERDR_TAB_ID;
      delete isolatedEnv.HERDR_PANE_ID;

      const runRawHerdr = (args) =>
        spawnSync("herdr", args, {
          encoding: "utf8",
          timeout: 15_000,
          shell: false,
          env: isolatedEnv,
        });

      const runSessionHerdr = (args) => runRawHerdr(["--session", sessionName, ...args]);

      const serverProc = spawn("herdr", ["--session", sessionName, "server"], {
        env: isolatedEnv,
        shell: false,
        stdio: "ignore",
      });

      try {
        const startDeadline = Date.now() + 10_000;
        let serverReady = false;
        while (Date.now() < startDeadline) {
          const st = runSessionHerdr(["status", "--json"]);
          if (st.status === 0) {
            try {
              const parsed = JSON.parse(st.stdout);
              if (parsed?.server?.running === true) {
                serverReady = true;
                break;
              }
            } catch {}
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        expect(serverReady).toBe(true);

        const created = runSessionHerdr(["workspace", "create", "--label", mainLabel, "--focus"]);
        expect(created.status).toBe(0);
        const createdJson = JSON.parse(created.stdout);
        const mainWorkspaceId = createdJson.result?.workspace?.workspace_id;
        const mainTabId = createdJson.result?.tab?.tab_id;
        const mainPaneId = createdJson.result?.root_pane?.pane_id;
        expect(typeof mainWorkspaceId).toBe("string");
        expect(typeof mainTabId).toBe("string");
        expect(typeof mainPaneId).toBe("string");

        const scriptedAdoptRef = encodeRef({
          v: 1,
          kind: "pane",
          host: null,
          workspaceId: mainWorkspaceId,
          tabId: mainTabId,
          paneId: mainPaneId,
        });

        const unreachableSession = encodeRef({
          v: 1,
          kind: "window",
          host: "probe-63-unreachable.invalid",
          workspaceId: "ws-00000000",
          tabId: "tab-00000000",
          paneId: "pane-00000000",
        });

        const prefixName = (name) => (name.startsWith(prefix) ? name : `${prefix}${name}`);

        const makeIsolatedDriver = () => {
          const base = createDriver({
            session: sessionName,
            defaultWorkspace: mainWorkspaceId,
            env: isolatedEnv,
            execNodeBin: process.execPath,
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
          };
        };

        const summary = await conformance(makeIsolatedDriver, {
          host: null,
          timeoutMs: 10_000,
          nodeBin: process.execPath,
          agentKind: "claude",
          unreachableSession,
          scriptedAdoptId: mainPaneId,
          scriptedAdoptRef,
          readFocus() {
            const res = runSessionHerdr(["api", "snapshot"]);
            if (res.status !== 0) return null;
            const snap = JSON.parse(res.stdout)?.result?.snapshot;
            if (!snap?.focused_workspace_id || !snap?.focused_tab_id) return null;
            return `${snap.focused_workspace_id}:${snap.focused_tab_id}`;
          },
          readParentSession(_driver, _host, ref) {
            const decoded = decodeRef(ref);
            const res = runSessionHerdr(["api", "snapshot"]);
            if (res.status !== 0) return null;
            const snap = JSON.parse(res.stdout)?.result?.snapshot;
            if (!snap) return null;
            if (decoded.tabId) {
              const tab = (snap.tabs ?? []).find((t) => t?.tab_id === decoded.tabId);
              if (!tab || tab.workspace_id !== decoded.workspaceId) return null;
            }
            const ws = (snap.workspaces ?? []).find((w) => w?.workspace_id === decoded.workspaceId);
            if (!ws || typeof ws.workspace_id !== "string") return null;
            return {
              name: typeof ws.label === "string" ? ws.label : null,
              id: ws.workspace_id,
            };
          },
          async triggerState(_driver, ref, state) {
            const decoded = decodeRef(ref);
            expect(typeof decoded.paneId).toBe("string");
            const res = runSessionHerdr([
              "pane",
              "report-agent",
              "--source",
              "probe-63",
              "--agent",
              "claude",
              "--state",
              state,
              decoded.paneId,
            ]);
            expect(res.status).toBe(0);
          },
        });

        expect(summary.failed).toBe(0);
        expect(summary.skipped).toEqual([]);
        expect(summary.passed).toBe(23);

        const afterConformanceSnap = JSON.parse(runSessionHerdr(["api", "snapshot"]).stdout)?.result?.snapshot;
        expect((afterConformanceSnap?.workspaces ?? []).map((w) => w.workspace_id)).toEqual([mainWorkspaceId]);

        const isoDriver = makeIsolatedDriver();
        const sleepRun = `'${process.execPath.replaceAll("'", "'\"'\"'")}' -e 'setTimeout(()=>{},60000)'`;
        const rtRef = await isoDriver.open(null, {
          name: "rt-status",
          cwd: tempHomeDir,
          mode: "window",
          focus: false,
          windows: [{ panes: [{ run: sleepRun, agent: true }] }],
        });
        try {
          const rtPaneId = decodeRef(rtRef).paneId;
          const rtDeadline = Date.now() + 5000;
          while ((await isoDriver.status(rtRef)) === null && Date.now() < rtDeadline) {
            await new Promise((r) => setTimeout(r, 50));
          }
          expect(runSessionHerdr(["pane", "report-agent", "--source", "probe-63", "--agent", "claude", "--state", "blocked", rtPaneId]).status).toBe(0);
          const obsB1 = await isoDriver.status(rtRef);
          expect(obsB1?.state).toBe("blocked");
          await new Promise((r) => setTimeout(r, 1100));
          expect(runSessionHerdr(["pane", "report-agent", "--source", "probe-63", "--agent", "claude", "--state", "working", rtPaneId]).status).toBe(0);
          expect(runSessionHerdr(["pane", "report-agent", "--source", "probe-63", "--agent", "claude", "--state", "blocked", rtPaneId]).status).toBe(0);
          const obsB2 = await isoDriver.status(rtRef);
          expect(obsB2?.state).toBe("blocked");
          expect(obsB2?.changedAt).not.toBe(obsB1?.changedAt);
        } finally {
          await isoDriver.close(rtRef);
        }

        const rawDriver = createDriver({
          session: sessionName,
          defaultWorkspace: mainWorkspaceId,
          env: isolatedEnv,
          execNodeBin: process.execPath,
        });
        const grpAlphaName = `${prefix}alpha`;
        const grpBetaName = `${prefix}beta`;
        const alphaRef = await rawDriver.open(null, {
          name: grpAlphaName,
          cwd: tempHomeDir,
          mode: "window",
          group: { project: grpAlphaName },
          focus: false,
          windows: [{ panes: [{ run: sleepRun }] }],
        });
        const betaRef = await rawDriver.open(null, {
          name: grpBetaName,
          cwd: tempHomeDir,
          mode: "window",
          group: { project: grpAlphaName },
          focus: false,
          windows: [{ panes: [{ run: sleepRun }] }],
        });
        try {
          const foundAlpha = await rawDriver.find(null, grpAlphaName);
          expect(foundAlpha).not.toBeNull();
          expect(decodeRef(foundAlpha).kind).toBe("window");
          await rawDriver.close(foundAlpha);
          expect(await rawDriver.alive(betaRef)).toBe(true);
        } finally {
          await rawDriver.close(alphaRef);
          await rawDriver.close(betaRef);
        }

        const beforeZoomFocus = JSON.parse(runSessionHerdr(["api", "snapshot"]).stdout).result.snapshot;
        const bgZoomRef = await isoDriver.open(null, {
          name: "bg-zoom",
          cwd: tempHomeDir,
          mode: "window",
          focus: false,
          windows: [{ panes: [{ run: sleepRun, zoom: true }] }],
        });
        try {
          const afterZoomFocus = JSON.parse(runSessionHerdr(["api", "snapshot"]).stdout).result.snapshot;
          expect(afterZoomFocus.focused_tab_id).toBe(beforeZoomFocus.focused_tab_id);
        } finally {
          await isoDriver.close(bgZoomRef);
        }

        const multiRef = await isoDriver.open(null, {
          name: "multi-argv-exit",
          cwd: tempHomeDir,
          mode: "window",
          focus: false,
          windows: [
            {
              panes: [
                { run: sleepRun },
                { argv: [process.execPath, "-e", "process.exit(0)"], split: "horizontal", agent: true },
              ],
            },
          ],
        });
        try {
          const exitDeadline = Date.now() + 5000;
          while ((await isoDriver.status(multiRef)) !== null && Date.now() < exitDeadline) {
            await new Promise((r) => setTimeout(r, 50));
          }
          expect(await isoDriver.status(multiRef)).toBeNull();
          expect(await isoDriver.alive(multiRef)).toBe(true);
          await isoDriver.focus(multiRef);
        } finally {
          await isoDriver.close(multiRef);
        }

        const otherWs = runSessionHerdr(["workspace", "create", "--label", `${prefix}other-ws`, "--no-focus"]);
        expect(otherWs.status).toBe(0);
        const otherWsId = JSON.parse(otherWs.stdout).result.workspace.workspace_id;
        const otherTab = runSessionHerdr(["tab", "create", "--workspace", otherWsId, "--label", `${prefix}other-tab`, "--no-focus"]);
        expect(otherTab.status).toBe(0);
        const otherTabJson = JSON.parse(otherTab.stdout).result;
        const closedWinRef = encodeRef({
          v: 1,
          kind: "window",
          host: null,
          workspaceId: otherWsId,
          tabId: otherTabJson.tab.tab_id,
          paneId: otherTabJson.root_pane.pane_id,
        });
        expect(runSessionHerdr(["tab", "close", otherTabJson.tab.tab_id]).status).toBe(0);
        try {
          const beforeClosedFocus = JSON.parse(runSessionHerdr(["api", "snapshot"]).stdout).result.snapshot;
          let focusErr = null;
          try {
            await isoDriver.focus(closedWinRef);
          } catch (e) {
            focusErr = e;
          }
          expect(focusErr).toBeInstanceOf(LaneError);
          expect(focusErr.kind).toBe("notFound");
          const afterClosedFocus = JSON.parse(runSessionHerdr(["api", "snapshot"]).stdout).result.snapshot;
          expect(afterClosedFocus.focused_workspace_id).toBe(beforeClosedFocus.focused_workspace_id);
          expect(afterClosedFocus.focused_tab_id).toBe(beforeClosedFocus.focused_tab_id);
        } finally {
          runSessionHerdr(["workspace", "close", otherWsId]);
        }

        const loopbackProc = createFakeProc();
        const loopbackDriver = createDriver({
          proc: loopbackProc,
          defaultWorkspace: mainWorkspaceId,
          env: isolatedEnv,
          execNodeBin: process.execPath,
          transport: {
            async run(args, opts = {}) {
              const mapped =
                args[0] === "--machine" && args[1] === "loopback-63"
                  ? ["--session", sessionName, ...args.slice(2)]
                  : args;
              const r = spawnSync("herdr", mapped, {
                encoding: "utf8",
                env: isolatedEnv,
                timeout: opts.timeoutMs ?? 30_000,
                shell: false,
                maxBuffer: 16 * 1024 * 1024,
              });
              return {
                code: r.status ?? (r.error?.code === "ETIMEDOUT" ? 124 : 1),
                stdout: r.stdout ?? "",
                stderr: r.stderr ?? (r.error ? r.error.message : ""),
                timedOut: r.error?.code === "ETIMEDOUT",
                spawnError: r.error && r.error.code !== "ETIMEDOUT" ? r.error.message : undefined,
              };
            },
            connectSocket() {
              throw new Error("unused in loopback exec");
            },
          },
        });
        try {
          const expectedLarge = "A".repeat(160_000) + "\nEND_160K";
          const largeExecRes = await loopbackDriver.exec(
            "loopback-63",
            [process.execPath, "-e", "process.stdout.write('A'.repeat(160000) + '\\nEND_160K')"],
            {},
          );
          expect(largeExecRes.code).toBe(0);
          expect(largeExecRes.stdout).toBe(expectedLarge);
          const tmpEntries = await readdir(tmpdir());
          expect(tmpEntries.filter((f) => f.startsWith("lane-herdr-exec-"))).toEqual([]);
        } finally {
          loopbackProc.emit("beforeExit");
          await new Promise((resolve) => setImmediate(resolve));
        }
      } finally {
        runSessionHerdr(["server", "stop"]);
        const exitDeadline = Date.now() + 5000;
        while (serverProc.exitCode === null && Date.now() < exitDeadline) {
          await new Promise((r) => setTimeout(r, 50));
        }
        if (serverProc.exitCode === null) {
          try {
            serverProc.kill("SIGKILL");
          } catch {}
        }
        runRawHerdr(["session", "delete", sessionName]);

        const listRes = runRawHerdr(["session", "list"]);
        expect(listRes.status).toBe(0);
        expect(listRes.stdout).not.toContain(sessionName);

        await rm(tempHomeDir, { recursive: true, force: true });
      }
    },
    120_000,
  );

  const leadingDashTitle = localHerdr.available
    ? "delivers leading-dash text literally in non-paste send() without -- corruption"
    : `delivers leading-dash text literally in non-paste send() [skipped: ${localHerdr.reason}]`;

  test.skipIf(!localHerdr.available)(
    leadingDashTitle,
    async () => {
      const runId = randomBytes(3).toString("hex");
      const sessionName = `probe-274-${runId}`;
      const baseTmp = process.platform === "darwin" ? "/tmp" : tmpdir();
      const tempHomeDir = await mkdtemp(join(baseTmp, `h274-${runId}-`));
      const tempConfigPath = join(tempHomeDir, "config.toml");
      const outFile = join(tempHomeDir, "received.jsonl");
      const readerScript = join(tempHomeDir, "reader.mjs");
      await writeFile(tempConfigPath, "", "utf8");
      await writeFile(
        readerScript,
        [
          'import { appendFileSync } from "node:fs";',
          'import { createInterface } from "node:readline";',
          `const out = ${JSON.stringify(outFile)};`,
          'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });',
          'rl.on("line", (line) => {',
          '  appendFileSync(out, JSON.stringify(line) + "\\n", "utf8");',
          '  if (line === "DONE_274") process.exit(0);',
          "});",
        ].join("\n"),
        "utf8",
      );

      const isolatedEnv = {
        ...process.env,
        HOME: tempHomeDir,
        HERDR_CONFIG_PATH: tempConfigPath,
      };
      delete isolatedEnv.HERDR_ENV;
      delete isolatedEnv.HERDR_WORKSPACE_ID;
      delete isolatedEnv.HERDR_TAB_ID;
      delete isolatedEnv.HERDR_PANE_ID;

      const runRawHerdr = (args) =>
        spawnSync("herdr", args, {
          encoding: "utf8",
          timeout: 15_000,
          shell: false,
          env: isolatedEnv,
        });
      const runSessionHerdr = (args) => runRawHerdr(["--session", sessionName, ...args]);

      const serverProc = spawn("herdr", ["--session", sessionName, "server"], {
        env: isolatedEnv,
        shell: false,
        stdio: "ignore",
      });

      try {
        const startDeadline = Date.now() + 10_000;
        let serverReady = false;
        while (Date.now() < startDeadline) {
          const st = runSessionHerdr(["status", "--json"]);
          if (st.status === 0) {
            try {
              if (JSON.parse(st.stdout)?.server?.running === true) {
                serverReady = true;
                break;
              }
            } catch {}
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        expect(serverReady).toBe(true);

        const driver = createDriver({
          session: sessionName,
          env: isolatedEnv,
          execNodeBin: process.execPath,
        });
        const ref = await driver.open(null, {
          name: `${sessionName}-dash`,
          cwd: tempHomeDir,
          mode: "session",
          focus: false,
          windows: [{ panes: [{ argv: [process.execPath, readerScript] }] }],
        });
        try {
          const readyDeadline = Date.now() + 5_000;
          while (Date.now() < readyDeadline) {
            if ((await driver.status(ref)) !== null) break;
            await new Promise((r) => setTimeout(r, 50));
          }

          const samples = [
            "-n",
            "--help",
            "--",
            "---session",
            "--session",
            "--session=foo",
            "--remote",
            "--remote=host",
            "--remote-keybindings",
            "--remote-keybindings=local",
            "DONE_274",
          ];
          for (const sample of samples) {
            await driver.send(ref, sample, { submit: true, paste: false });
          }

          const readDeadline = Date.now() + 10_000;
          let received = [];
          while (Date.now() < readDeadline) {
            try {
              const raw = await readFile(outFile, "utf8");
              received = raw
                .trim()
                .split("\n")
                .filter(Boolean)
                .map((line) => JSON.parse(line));
              if (received.includes("DONE_274")) break;
            } catch {}
            await new Promise((r) => setTimeout(r, 50));
          }
          expect(received).toEqual(samples);
        } finally {
          await driver.close(ref);
        }
      } finally {
        runSessionHerdr(["server", "stop"]);
        const exitDeadline = Date.now() + 5_000;
        while (serverProc.exitCode === null && Date.now() < exitDeadline) {
          await new Promise((r) => setTimeout(r, 50));
        }
        if (serverProc.exitCode === null) {
          try {
            serverProc.kill("SIGKILL");
          } catch {}
        }
        runRawHerdr(["session", "delete", sessionName]);

        const listRes = runRawHerdr(["session", "list"]);
        expect(listRes.status).toBe(0);
        expect(listRes.stdout).not.toContain(sessionName);

        await rm(tempHomeDir, { recursive: true, force: true });
      }
    },
    60_000,
  );

  test("defaultSleep keeps Node alive across awaited waitForPaneShell polls without exiting 13", () => {
    const herdrModuleUrl = new URL(
      "../plugins/pstack/skills/lane/scripts/lib/drivers/herdr.mjs",
      import.meta.url,
    ).href;
    const probeScript = [
      `import { createDriver } from ${JSON.stringify(herdrModuleUrl)};`,
      "let infoPolls = 0;",
      "let sentSentinel = '';",
      "const driver = createDriver({",
      "  env: {},",
      "  timings: { readyPollMs: 40, readyTimeoutMs: 2000 },",
      "  transport: {",
      "    async run(args) {",
      "      if (args.includes('snapshot')) {",
      "        return { code: 0, stdout: JSON.stringify({ result: { snapshot: { workspaces: [], tabs: [], panes: [] } } }), stderr: '' };",
      "      }",
      "      if (args.includes('workspace') && args.includes('create')) {",
      "        return { code: 0, stdout: JSON.stringify({ result: { workspace: { workspace_id: 'ws-1' }, root_pane: { pane_id: 'pane-1' } } }), stderr: '' };",
      "      }",
      "      if (args.includes('workspace') && args.includes('list')) {",
      "        return { code: 0, stdout: JSON.stringify({ result: { workspaces: [] } }), stderr: '' };",
      "      }",
      "      if (args.includes('pane') && args.includes('process-info')) {",
      "        infoPolls += 1;",
      "        if (infoPolls === 1) {",
      "          return { code: 0, stdout: JSON.stringify({ result: { process_info: { shell_pid: 100, foreground_processes: [] } } }), stderr: '' };",
      "        }",
      "        return { code: 0, stdout: JSON.stringify({ result: { process_info: { shell_pid: 100, foreground_process_group_id: 100, foreground_processes: [{ pid: 100, name: 'bash' }] } } }), stderr: '' };",
      "      }",
      "      if (args.includes('pane') && args.includes('run')) {",
      "        return { code: 0, stdout: '{}', stderr: '' };",
      "      }",
      "      if (args.includes('pane') && args.includes('wait-output')) {",
      "        const matchIdx = args.indexOf('--match');",
      "        sentSentinel = matchIdx >= 0 ? args[matchIdx + 1] : '';",
      "        const startSentinel = sentSentinel.replace('__LANE_HERDR_E_', '__LANE_HERDR_S_');",
      "        const envelope = Buffer.from(JSON.stringify({ code: 0, stdout: 'ok', stderr: '' })).toString('base64');",
      "        return { code: 0, stdout: JSON.stringify({ result: { read: { text: `${startSentinel}${envelope}${sentSentinel}`, truncated: false } } }), stderr: '' };",
      "      }",
      "      if (args.includes('workspace') && args.includes('close')) {",
      "        return { code: 0, stdout: '{}', stderr: '' };",
      "      }",
      "      return { code: 0, stdout: '{}', stderr: '' };",
      "    },",
      "    connectSocket() { throw new Error('unused'); },",
      "  },",
      "});",
      "const res = await driver.exec('linux-box', ['echo', 'ok'], {});",
      "process.stdout.write(`POLLS=${infoPolls} OUT=${res.stdout}\\n`);",
    ].join("\n");

    const res = spawnSync("node", ["--input-type=module", "-e", probeScript], {
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe("POLLS=2 OUT=ok");
  });
});
