import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter as PATH_DELIMITER, isAbsolute, join, resolve } from "node:path";

import {
  assertAllowedShell,
  assertWindowsRexPipeAddress,
  buildRexServerEnv,
  buildServerGitConfig,
  buildWindowsRexPipeAddress,
  resolveAllowedShell,
  resolveWindowsSystemRoot,
} from "./env.mjs";
import { assertSocketInsideDir } from "./path-guard.mjs";
import { ParityRefusalError } from "./policy.mjs";

export const MIN_READY_POLL_INTERVAL_MS = 1_000;

function isExecutableFile(filePath) {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function defaultExec(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: opts.env,
    input: opts.input,
    timeout: opts.timeoutMs ?? 15_000,
    killSignal: "SIGKILL",
    encoding: "utf8",
    stdio: [opts.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
  });
  if (res.error) throw res.error;
  return {
    code: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function parseJsonOutput(label, stdout) {
  try {
    return JSON.parse(stdout);
  } catch (err) {
    throw new Error(`failed to parse ${label} JSON: ${err.message}`);
  }
}

export function assertRunOwnedSocket(server, socketDir, { platform = process.platform, runId } = {}) {
  if (platform === "win32") {
    assertWindowsRexPipeAddress(server, runId);
    return;
  }
  if (typeof server !== "string" || !server.startsWith("unix://")) {
    throw new ParityRefusalError(
      "invalid-rex-server",
      `Rex server address must be a run-owned unix:// socket, got "${server ?? ""}"`,
    );
  }
  if (typeof socketDir !== "string" || socketDir.length === 0) {
    throw new ParityRefusalError(
      "invalid-rex-server",
      "Rex adapter requires the run-owned socketDir to verify server ownership",
    );
  }
  const sockPath = server.slice("unix://".length);
  if (!isAbsolute(sockPath)) {
    throw new ParityRefusalError(
      "invalid-rex-server",
      `Rex socket path must be absolute: "${sockPath}"`,
    );
  }
  assertSocketInsideDir(sockPath, socketDir, "invalid-rex-server");
}

export function resolveRexBinary({ rexBin, sourceEnv = {} } = {}) {
  if (typeof rexBin === "string" && rexBin.length > 0) {
    if (isAbsolute(rexBin) || rexBin.includes("/") || rexBin.includes("\\")) {
      const resolved = resolve(rexBin);
      return isExecutableFile(resolved) ? resolved : null;
    }
    for (const dir of (sourceEnv.PATH ?? "").split(PATH_DELIMITER).filter(Boolean)) {
      const candidate = join(dir, rexBin);
      if (isExecutableFile(candidate)) return resolve(candidate);
    }
    return null;
  }

  const binNames = process.platform === "win32" ? ["rex.exe", "rex"] : ["rex"];
  for (const dir of (sourceEnv.PATH ?? "").split(PATH_DELIMITER).filter(Boolean)) {
    for (const name of binNames) {
      const candidate = join(dir, name);
      if (isExecutableFile(candidate)) return resolve(candidate);
    }
  }

  if (typeof sourceEnv.HOME === "string" && sourceEnv.HOME.length > 0) {
    const macBundle = join(
      sourceEnv.HOME,
      "Library",
      "Application Support",
      "com.superlogical.rex",
      "RexServer",
      "Versions",
      "Current",
      "Rex Server.app",
      "Contents",
      "MacOS",
      "rex",
    );
    if (isExecutableFile(macBundle)) return macBundle;
  }

  return null;
}

export function createShortSocketDir({ platform = process.platform, runId } = {}) {
  const base = platform === "win32" ? tmpdir() : "/tmp";
  const rawDir = mkdtempSync(join(base, "rx"));
  const socketDir = realpathSync(rawDir);
  const socketPath = join(socketDir, "s.sock");

  if (platform === "win32") {
    const effectiveRunId = runId ?? `lp-${randomBytes(4).toString("hex")}`;
    let address;
    try {
      address = buildWindowsRexPipeAddress(effectiveRunId);
    } catch (err) {
      rmSync(socketDir, { recursive: true, force: true });
      throw err;
    }
    return {
      socketDir,
      socketPath,
      address,
      runId: effectiveRunId,
      stateDir: join(socketDir, "state"),
      emptyConfigPath: join(socketDir, "empty.conf"),
    };
  }

  if (Buffer.byteLength(socketPath) >= 104) {
    rmSync(socketDir, { recursive: true, force: true });
    throw new ParityRefusalError(
      "socket-path-too-long",
      `Rex socket path exceeds 104-byte Unix socket limit (${Buffer.byteLength(socketPath)} bytes): ${socketPath}`,
    );
  }

  return {
    socketDir,
    socketPath,
    address: `unix://${socketPath}`,
    stateDir: join(socketDir, "state"),
    emptyConfigPath: join(socketDir, "empty.conf"),
  };
}

export async function stopRexServer(handle, { sigtermTimeoutMs = 5000, sigkillTimeoutMs = 3000 } = {}) {
  if (!handle) return;
  const pid = handle.pid;
  if (!Number.isInteger(pid) || pid <= 0) {
    handle._stopped = true;
    return;
  }

  const isDead = () => (typeof handle._hasExited === "function" && handle._hasExited()) || !isPidAlive(pid);

  if (isDead()) {
    handle._stopped = true;
    return;
  }

  try {
    process.kill(pid, "SIGTERM");
  } catch (err) {
    if (err?.code === "ESRCH") {
      handle._stopped = true;
      return;
    }
    throw err;
  }

  const termDeadline = Date.now() + sigtermTimeoutMs;
  while (Date.now() < termDeadline) {
    if (isDead()) {
      handle._stopped = true;
      return;
    }
    await sleep(50);
  }

  if (!isDead()) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (err) {
      if (err?.code !== "ESRCH") throw err;
    }
    if (process.platform !== "win32") {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
      }
    }

    const killDeadline = Date.now() + sigkillTimeoutMs;
    while (Date.now() < killDeadline) {
      if (isDead()) {
        handle._stopped = true;
        return;
      }
      await sleep(100);
    }
  }

  handle._stopped = true;
  if (!isDead()) {
    throw new Error(`isolated Rex server (pid ${pid}) survived SIGKILL`);
  }
}

export async function startRexServer({
  rexBin,
  serverDirs,
  sourceEnv = {},
  readyTimeoutMs = 15_000,
  readyPollIntervalMs = MIN_READY_POLL_INTERVAL_MS,
  socketInfo = null,
  onHandle = null,
  exec = defaultExec,
  platform = process.platform,
  runId,
} = {}) {
  const resolvedBin = resolveRexBinary({ rexBin, sourceEnv });
  if (!resolvedBin) {
    throw new ParityRefusalError("rex-not-found", "rex binary not found on PATH or standard install location");
  }

  const pollIntervalMs = Math.max(
    MIN_READY_POLL_INTERVAL_MS,
    Number.isFinite(readyPollIntervalMs) ? readyPollIntervalMs : MIN_READY_POLL_INTERVAL_MS,
  );
  const createdSocketDir = !socketInfo;
  const sock = socketInfo ?? createShortSocketDir({ platform, runId });
  const effectiveRunId = runId ?? sock.runId;

  for (const dir of [
    sock.stateDir,
    serverDirs.home,
    serverDirs.config,
    serverDirs.state,
    serverDirs.cache,
    serverDirs.claude,
    serverDirs.codex,
    serverDirs.grok,
    serverDirs.pi,
    serverDirs.tmp,
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(sock.emptyConfigPath, "", "utf8");
  buildServerGitConfig({ destPath: join(serverDirs.config, "gitconfig") });

  const serverEnv = buildRexServerEnv({
    serverDirs,
    rexServer: sock.address,
    sourceEnv,
    platform,
    runId: effectiveRunId,
  });

  const logPath = join(sock.socketDir, "server.log");
  const logFd = openSync(logPath, "a");

  let child;
  try {
    child = spawn(
      resolvedBin,
      [
        "server",
        "run",
        "--listen",
        sock.address,
        "--state-dir",
        sock.stateDir,
        "--restore=false",
        "--config",
        sock.emptyConfigPath,
      ],
      {
        env: serverEnv,
        stdio: ["ignore", logFd, logFd],
        detached: true,
      },
    );
  } finally {
    closeSync(logFd);
  }

  let exited = false;
  let exitCode = null;
  let exitSignal = null;
  let spawnError = null;
  child.once("exit", (code, signal) => {
    exited = true;
    exitCode = code;
    exitSignal = signal;
  });
  child.once("error", (err) => {
    spawnError = err;
    exited = true;
  });
  child.unref();

  const handle = {
    address: sock.address,
    runId: effectiveRunId,
    socketPath: sock.socketPath,
    socketDir: sock.socketDir,
    stateDir: sock.stateDir,
    emptyConfigPath: sock.emptyConfigPath,
    pid: child.pid,
    logPath,
    env: serverEnv,
    _stopped: false,
    _hasExited: () => exited || child.exitCode !== null,
    isAlive() {
      return !handle._stopped && !exited && child.exitCode === null && isPidAlive(child.pid);
    },
    async stop() {
      return stopRexServer(handle);
    },
  };

  if (typeof onHandle === "function") {
    onHandle(handle);
  }

  const readLogTail = () => {
    try {
      return readFileSync(logPath, "utf8").trim().slice(-600);
    } catch {
      return "";
    }
  };

  const deadline = Date.now() + readyTimeoutMs;
  let lastErr = "";

  try {
    while (Date.now() < deadline) {
      if (spawnError) {
        throw new Error(`failed to spawn isolated Rex server: ${spawnError.message}`);
      }
      if (exited || child.exitCode !== null) {
        const logTail = readLogTail();
        throw new Error(
          `isolated Rex server exited prematurely (code=${exitCode ?? child.exitCode}, signal=${exitSignal ?? "none"})${logTail ? `: ${logTail}` : ""}`,
        );
      }

      try {
        const probe = exec(
          resolvedBin,
          ["--autostart=false", "-S", sock.address, "whoami", "--json"],
          { env: serverEnv, timeoutMs: 2000 },
        );
        if (probe.code === 0) {
          return handle;
        }
        lastErr = probe.stderr.trim() || probe.stdout.trim();
      } catch (err) {
        lastErr = err?.message ?? String(err);
      }

      await sleep(pollIntervalMs);
    }

    const logTail = readLogTail();
    throw new Error(
      `isolated Rex server did not become ready within ${readyTimeoutMs}ms${lastErr ? ` (${lastErr})` : ""}${logTail ? `: ${logTail}` : ""}`,
    );
  } catch (err) {
    try {
      await stopRexServer(handle);
    } catch {
    }
    if (createdSocketDir) {
      rmSync(sock.socketDir, { recursive: true, force: true });
    }
    throw err;
  }
}

function extractSessionsList(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed?.sessions)) return parsed.sessions;
  return [];
}

function countWindowBlocks(win) {
  if (Array.isArray(win?.layers)) {
    return win.layers.reduce(
      (sum, layer) => sum + (Array.isArray(layer?.blocks) ? layer.blocks.length : 0),
      0,
    );
  }
  if (Array.isArray(win?.blocks)) return win.blocks.length;
  if (Array.isArray(win?.block_ids)) return win.block_ids.length;
  if (typeof win?.block_count === "number") return win.block_count;
  if (typeof win?.blockCount === "number") return win.blockCount;
  return 0;
}

function countSessionBlocks(session) {
  if (Array.isArray(session?.windows)) {
    return session.windows.reduce((sum, w) => sum + countWindowBlocks(w), 0);
  }
  if (typeof session?.block_count === "number") return session.block_count;
  if (typeof session?.blockCount === "number") return session.blockCount;
  return 0;
}

function shellBlock(cwd, shell, { platform = process.platform } = {}) {
  let command;
  if (platform === "win32") {
    command = shell.toLowerCase().endsWith("\\powershell.exe")
      ? [shell, "-NoLogo", "-NoProfile"]
      : [shell];
  } else {
    command = [shell, "-l"];
  }
  const options = {
    shell: "none",
    login: false,
    command,
  };
  if (cwd) options.cwd = cwd;
  return {
    block: {
      flavor: "com.superlogical.terminal.shell",
      options,
    },
  };
}

export function createRexAdapter({
  rexBin = "rex",
  server,
  socketDir,
  serverEnv = {},
  exec = defaultExec,
  timeoutMs = 15_000,
  platform = process.platform,
  runId,
  dirExists,
} = {}) {
  assertRunOwnedSocket(server, socketDir, { platform, runId });

  let shell;
  if (platform === "win32") {
    const systemRoot = resolveWindowsSystemRoot(
      serverEnv,
      dirExists ? { dirExists } : undefined,
    );
    shell =
      serverEnv.SHELL !== undefined
        ? assertAllowedShell(serverEnv.SHELL, { platform: "win32", systemRoot })
        : resolveAllowedShell({ shell: undefined, platform: "win32", systemRoot });
  } else {
    shell =
      serverEnv.SHELL !== undefined
        ? assertAllowedShell(serverEnv.SHELL, { platform })
        : "/bin/sh";
  }

  function runRex(args, opts = {}) {
    assertRunOwnedSocket(server, socketDir, { platform, runId });
    const fullArgs = ["--autostart=false", "-S", server, ...args];
    const res = exec(rexBin, fullArgs, {
      cwd: opts.cwd,
      env: serverEnv,
      input: opts.input,
      timeoutMs,
    });
    if (res.code !== 0) {
      throw new Error(`rex ${args.join(" ")} failed (exit ${res.code}): ${res.stderr.trim()}`);
    }
    return res.stdout;
  }

  function apiCall(method, payload = {}, opts = {}) {
    const out = runRex(["api", "call", method, "-"], {
      cwd: opts.cwd,
      input: JSON.stringify(payload),
    });
    if (!out.trim()) return {};
    return parseJsonOutput(`rex api call ${method}`, out);
  }

  return {
    createSession(label, cwd) {
      const parsed = apiCall(
        "session.create",
        {
          label,
          initial_windows: [
            {
              window_label: "init",
              layout: shellBlock(cwd, shell, { platform }),
            },
          ],
        },
        { cwd },
      );
      const sessionId = parsed.session_id ?? parsed.sessionId ?? parsed.id;
      const firstInitial = parsed.initial_windows?.[0];
      const initWindowId =
        parsed.window_id ??
        parsed.windowId ??
        parsed.init_window_id ??
        firstInitial?.window_id ??
        parsed.windows?.[0]?.id ??
        null;
      const initBlockId =
        parsed.block_id ??
        parsed.blockId ??
        parsed.init_block_id ??
        parsed.block_ids?.[0] ??
        firstInitial?.block_ids?.[0] ??
        parsed.windows?.[0]?.blocks?.[0]?.id ??
        null;
      if (!sessionId) {
        throw new Error("rex api call session.create did not return a session id");
      }
      return { sessionId, label, initWindowId, initBlockId };
    },

    createCasePane(sessionId, label, cwd) {
      const parsed = apiCall(
        "session.new_window",
        {
          session_id: sessionId,
          window_label: label,
          layout: shellBlock(cwd, shell, { platform }),
          focus: false,
        },
        { cwd },
      );
      const windowId = parsed.window_id ?? parsed.windowId ?? parsed.id ?? null;
      const blockId =
        parsed.block_id ??
        parsed.blockId ??
        parsed.block_ids?.[0] ??
        parsed.blocks?.[0]?.id ??
        null;
      if (!blockId) {
        throw new Error("rex api call session.new_window did not return a block id");
      }
      return {
        sessionId: parsed.session_id ?? parsed.sessionId ?? sessionId,
        windowId,
        blockId,
      };
    },

    collectSessions(callerSessionId, prefix) {
      const sessions = extractSessionsList(apiCall("session.list", {}));
      const descriptors = [];

      const resolveSessionDetail = (s, sId) => {
        if (Array.isArray(s.windows)) return s;
        if (!sId) return s;
        return apiCall("session.view", { session_id: sId });
      };

      for (const s of sessions) {
        const sId = s.id ?? s.session_id ?? s.sessionId;
        const sLabel = typeof s.label === "string" ? s.label : s.name ?? "";

        if (sId === callerSessionId) {
          const detail = resolveSessionDetail(s, sId);
          const windows = Array.isArray(detail.windows) ? detail.windows : [];
          for (const w of windows) {
            const wLabel = typeof w.label === "string" ? w.label : w.name ?? "";
            if (wLabel === "init" || wLabel.startsWith("case-")) continue;
            if (!wLabel.includes(prefix)) continue;
            descriptors.push({
              kind: "window",
              label: wLabel,
              windowCount: 1,
              blockCount: countWindowBlocks(w),
            });
          }
          continue;
        }

        if (sLabel.includes(prefix)) {
          const detail = resolveSessionDetail(s, sId);
          const windowCount = Array.isArray(detail.windows)
            ? detail.windows.length
            : (detail.window_count ?? detail.windowCount ?? 0);
          descriptors.push({
            kind: "session",
            label: sLabel,
            windowCount,
            blockCount: countSessionBlocks(detail),
          });
        }
      }

      descriptors.sort((a, b) => a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label));
      return descriptors;
    },

    resetSessions() {
      const before = extractSessionsList(apiCall("session.list", {}));
      for (const s of before) {
        const sId = s.id ?? s.session_id ?? s.sessionId;
        if (sId) apiCall("session.destroy", { session_id: sId });
      }
      const after = extractSessionsList(apiCall("session.list", {}));
      if (after.length > 0) {
        const names = after.map((s) => s.label ?? s.id ?? s.session_id).join(", ");
        throw new Error(`Rex session reset left surviving sessions: ${names}`);
      }
    },

    blockCall(blockId, method, args = {}) {
      const out = runRex(["block", "call", "-b", blockId, method, "-"], {
        input: JSON.stringify(args),
      });
      const trimmed = out.trim();
      if (!trimmed) return {};
      try {
        return JSON.parse(trimmed);
      } catch {
        return out;
      }
    },
  };
}

function canonComparePath(p, { platform = process.platform } = {}) {
  if (typeof p !== "string" || p.length === 0) return "";
  const abs = resolve(p);
  let out;
  try {
    out = realpathSync(abs);
  } catch {
    out = abs;
  }
  return platform === "win32" ? out.toLowerCase() : out;
}

export function assertPaneIsolationReport(
  report,
  expectedEnv = {},
  { platform = process.platform } = {},
) {
  if (!report || typeof report !== "object") {
    throw new ParityRefusalError(
      "rex-pane-isolation-failed",
      "Rex pane isolation probe returned no report",
    );
  }

  for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) {
    if (!expectedEnv[key]) continue;
    const actual = canonComparePath(report[key], { platform });
    const expected = canonComparePath(expectedEnv[key], { platform });
    if (!actual || actual !== expected) {
      throw new ParityRefusalError(
        "rex-pane-isolation-failed",
        `Rex pane login shell received wrong ${key}: expected "${expectedEnv[key]}", got "${report[key] ?? ""}"`,
      );
    }
  }

  if (expectedEnv.REX_SERVER && report.REX_SERVER !== expectedEnv.REX_SERVER) {
    throw new ParityRefusalError(
      "rex-pane-isolation-failed",
      `Rex pane login shell received wrong REX_SERVER: expected "${expectedEnv.REX_SERVER}", got "${report.REX_SERVER ?? ""}"`,
    );
  }

  if (expectedEnv.GIT_CONFIG_GLOBAL && report.GIT_CONFIG_GLOBAL !== undefined) {
    const actualGit = canonComparePath(report.GIT_CONFIG_GLOBAL, { platform });
    const expectedGit = canonComparePath(expectedEnv.GIT_CONFIG_GLOBAL, { platform });
    if (!actualGit || actualGit !== expectedGit) {
      throw new ParityRefusalError(
        "rex-pane-isolation-failed",
        `Rex pane login shell received wrong GIT_CONFIG_GLOBAL: expected "${expectedEnv.GIT_CONFIG_GLOBAL}", got "${report.GIT_CONFIG_GLOBAL ?? ""}"`,
      );
    }
  }

  if (expectedEnv.GIT_CONFIG_NOSYSTEM && report.GIT_CONFIG_NOSYSTEM !== undefined) {
    if (report.GIT_CONFIG_NOSYSTEM !== expectedEnv.GIT_CONFIG_NOSYSTEM) {
      throw new ParityRefusalError(
        "rex-pane-isolation-failed",
        `Rex pane login shell received wrong GIT_CONFIG_NOSYSTEM: expected "${expectedEnv.GIT_CONFIG_NOSYSTEM}", got "${report.GIT_CONFIG_NOSYSTEM ?? ""}"`,
      );
    }
  }

  if (typeof report.WORKREX === "string" && report.WORKREX.trim().length > 0) {
    throw new ParityRefusalError(
      "rex-pane-isolation-failed",
      `Rex pane login shell found workrex on PATH: "${report.WORKREX.trim()}"`,
    );
  }

  if (typeof report.LANE === "string" && report.LANE.trim().length > 0) {
    throw new ParityRefusalError(
      "rex-pane-isolation-failed",
      `Rex pane login shell found lane on PATH: "${report.LANE.trim()}"`,
    );
  }
}

export async function verifyRexPaneIsolation({
  rexAdapter,
  serverEnv = {},
  probeDir,
  prefix = "lp-probe",
  timeoutMs = 10_000,
  platform = process.platform,
} = {}) {
  mkdirSync(probeDir, { recursive: true });
  const outFile = join(probeDir, "pane-isolation.env");
  const tmpFile = `${outFile}.tmp`;
  rmSync(outFile, { force: true });
  rmSync(tmpFile, { force: true });

  const session = rexAdapter.createSession(`${prefix}-probe`, probeDir);
  try {
    const pane = rexAdapter.createCasePane(session.sessionId, "probe-0", probeDir);
    let cmd;
    if (platform === "win32") {
      const quotePs = (s) => `'${String(s).replace(/'/g, "''")}'`;
      const isCmd =
        typeof serverEnv.SHELL === "string" && serverEnv.SHELL.toLowerCase().endsWith("\\cmd.exe");
      if (isCmd) {
        if (/["%&|<>^\r\n]/.test(tmpFile) || /["%&|<>^\r\n]/.test(outFile)) {
          throw new ParityRefusalError(
            "rex-pane-isolation-failed",
            "Rex pane isolation probe path contains unsafe cmd.exe metacharacters",
          );
        }
        cmd = [
          `set "_LP_W="`,
          `set "_LP_L="`,
          `for /f "delims=" %i in ('where workrex 2^>nul') do @if not defined _LP_W set "_LP_W=%i"`,
          `for /f "delims=" %i in ('where lane 2^>nul') do @if not defined _LP_L set "_LP_L=%i"`,
          `> "${tmpFile}" echo HOME=%HOME%`,
          `>> "${tmpFile}" echo XDG_CONFIG_HOME=%XDG_CONFIG_HOME%`,
          `>> "${tmpFile}" echo XDG_STATE_HOME=%XDG_STATE_HOME%`,
          `>> "${tmpFile}" echo XDG_CACHE_HOME=%XDG_CACHE_HOME%`,
          `>> "${tmpFile}" echo REX_SERVER=%REX_SERVER%`,
          `>> "${tmpFile}" echo GIT_CONFIG_GLOBAL=%GIT_CONFIG_GLOBAL%`,
          `>> "${tmpFile}" echo GIT_CONFIG_NOSYSTEM=%GIT_CONFIG_NOSYSTEM%`,
          `if defined _LP_W >> "${tmpFile}" echo WORKREX=%_LP_W%`,
          `if not defined _LP_W >> "${tmpFile}" echo WORKREX=`,
          `if defined _LP_L >> "${tmpFile}" echo LANE=%_LP_L%`,
          `if not defined _LP_L >> "${tmpFile}" echo LANE=`,
          `move /Y "${tmpFile}" "${outFile}"`,
        ].join("\r\n");
      } else {
        cmd = [
          `$w = (Get-Command workrex -ErrorAction SilentlyContinue | Select-Object -First 1).Source;`,
          `$l = (Get-Command lane -ErrorAction SilentlyContinue | Select-Object -First 1).Source;`,
          `@("HOME=$env:HOME","XDG_CONFIG_HOME=$env:XDG_CONFIG_HOME","XDG_STATE_HOME=$env:XDG_STATE_HOME","XDG_CACHE_HOME=$env:XDG_CACHE_HOME","REX_SERVER=$env:REX_SERVER","GIT_CONFIG_GLOBAL=$env:GIT_CONFIG_GLOBAL","GIT_CONFIG_NOSYSTEM=$env:GIT_CONFIG_NOSYSTEM","WORKREX=$w","LANE=$l") | Set-Content -LiteralPath ${quotePs(tmpFile)} -Encoding UTF8;`,
          `Move-Item -Force -LiteralPath ${quotePs(tmpFile)} -Destination ${quotePs(outFile)}`,
        ].join(" ");
      }
    } else {
      const quoteSingle = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
      cmd = [
        `printf 'HOME=%s\\nXDG_CONFIG_HOME=%s\\nXDG_STATE_HOME=%s\\nXDG_CACHE_HOME=%s\\nREX_SERVER=%s\\nGIT_CONFIG_GLOBAL=%s\\nGIT_CONFIG_NOSYSTEM=%s\\nWORKREX=%s\\nLANE=%s\\n'`,
        `"$HOME" "$XDG_CONFIG_HOME" "$XDG_STATE_HOME" "$XDG_CACHE_HOME" "$REX_SERVER" "$GIT_CONFIG_GLOBAL" "$GIT_CONFIG_NOSYSTEM"`,
        `"$(command -v workrex 2>/dev/null || true)"`,
        `"$(command -v lane 2>/dev/null || true)"`,
        `> ${quoteSingle(tmpFile)} && mv ${quoteSingle(tmpFile)} ${quoteSingle(outFile)}`,
      ].join(" ");
    }

    rexAdapter.blockCall(pane.blockId, "write", { data: `${cmd}${platform === "win32" ? "\r\n" : "\n"}` });

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !existsSync(outFile)) {
      await sleep(100);
    }

    if (!existsSync(outFile)) {
      throw new ParityRefusalError(
        "rex-pane-isolation-failed",
        `timed out after ${timeoutMs}ms waiting for Rex pane login shell isolation probe`,
      );
    }

    const raw = readFileSync(outFile, "utf8").replace(/^\uFEFF/, "");
    const report = {};
    for (const line of raw.split(/\r?\n/)) {
      const idx = line.indexOf("=");
      if (idx === -1) continue;
      report[line.slice(0, idx)] = line.slice(idx + 1);
    }

    assertPaneIsolationReport(report, serverEnv, { platform });
    return report;
  } finally {
    rmSync(outFile, { force: true });
    rmSync(tmpFile, { force: true });
    if (typeof rexAdapter.resetSessions === "function") {
      rexAdapter.resetSessions();
    }
  }
}
