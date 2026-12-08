import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LaneError } from "./errors.mjs";
import { loadDriver } from "./drivers/index.mjs";

/**
 * @typedef {import("./types.mjs").Config} Config
 * @typedef {import("./types.mjs").Context} Context
 * @typedef {import("./types.mjs").Io} Io
 * @typedef {import("./types.mjs").Lane} Lane
 * @typedef {import("./types.mjs").LaneDriver} LaneDriver
 */

const REMOTE_READ_SCRIPT =
  'const fs=require("node:fs");try{process.stdout.write(fs.readFileSync(process.argv[1],"utf8"))}catch(e){if(e&&e.code==="ENOENT")process.exit(44);process.stderr.write(String(e&&e.message||e));process.exit(1)}';

/**
 * Copy string-valued process environment entries without forwarding the live env object.
 * @returns {Record<string, string>}
 */
function snapshotEnv() {
  const { env: source } = process;
  /** @type {Record<string, string>} */
  const copy = {};
  for (const [name, val] of Object.entries(source)) {
    if (typeof val === "string") copy[name] = val;
  }
  return copy;
}

/**
 * Return true when `val` is a non-empty POSIX or Windows absolute path.
 * @param {unknown} val
 * @returns {val is string}
 */
function isAbsolutePath(val) {
  if (typeof val !== "string" || val.length === 0) return false;
  return isAbsolute(val) || /^[A-Za-z]:[\\/]/.test(val) || /^\\\\[^\\]/.test(val);
}

/**
 * Resolve XDG config and state directories for `lane`, ignoring non-absolute overrides.
 * @param {Record<string, string>} env
 * @param {string} home
 * @returns {{ config: string, state: string }}
 */
export function resolveDirs(env, home) {
  const configRoot = isAbsolutePath(env.XDG_CONFIG_HOME)
    ? env.XDG_CONFIG_HOME
    : join(home, ".config");
  const stateRoot = isAbsolutePath(env.XDG_STATE_HOME)
    ? env.XDG_STATE_HOME
    : join(home, ".local", "state");
  return {
    config: join(configRoot, "lane"),
    state: join(stateRoot, "lane"),
  };
}

/**
 * Map `process.platform` to the lane OS tag.
 * @param {NodeJS.Platform} [platform]
 * @returns {"macos" | "linux" | "windows"}
 */
export function detectOs(platform = process.platform) {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  return "linux";
}

/**
 * Return the argument list that runs user-written shell text on `os`.
 * @param {"macos" | "linux" | "windows"} os
 * @param {string} text
 * @returns {string[]}
 */
export function shellArgvFor(os, text) {
  if (os === "windows") {
    return ["powershell.exe", "-NoProfile", "-Command", text];
  }
  return ["sh", "-c", text];
}

/**
 * Run a command directly with `spawn` and no shell.
 * @param {string[]} argv
 * @param {{ cwd?: string, env?: Record<string, string>, timeoutMs?: number }} opts
 * @param {Record<string, string>} baseEnv
 * @param {string} defaultCwd
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
function execLocal(argv, opts, baseEnv, defaultCwd) {
  if (!Array.isArray(argv) || argv.length === 0 || typeof argv[0] !== "string" || argv[0].length === 0) {
    return Promise.reject(new LaneError("error", "exec requires a non-empty argv array"));
  }

  const childEnv = opts?.env ? Object.assign({}, baseEnv, opts.env) : Object.assign({}, baseEnv);
  const cwd = opts?.cwd ?? defaultCwd;
  const timeoutMs = opts?.timeoutMs;

  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env: childEnv,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });

    /** @type {Buffer[]} */
    const stdoutChunks = [];
    /** @type {Buffer[]} */
    const stderrChunks = [];
    let settled = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill("SIGTERM");
        const hardKill = setTimeout(() => child.kill("SIGKILL"), 250);
        hardKill.unref?.();
        reject(new LaneError("timeout", `command timed out after ${timeoutMs}ms: ${argv[0]}`));
      }, timeoutMs);
      timer.unref?.();
    }

    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new LaneError("error", `failed to run "${argv[0]}": ${err.message}`));
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

/**
 * Copy a local file to `hostPath` atomically via a temp file in the destination directory.
 * @param {string} localPath
 * @param {string} hostPath
 * @returns {Promise<void>}
 */
async function putLocal(localPath, hostPath) {
  const parent = dirname(hostPath);
  const tmpName = `.lane-put-${process.pid}-${randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = join(parent, tmpName);
  let wroteTmp = false;

  try {
    const [bytes, info] = await Promise.all([readFile(localPath), stat(localPath)]);
    await mkdir(parent, { recursive: true });
    await writeFile(tmpPath, bytes);
    wroteTmp = true;
    try {
      await chmod(tmpPath, info.mode & 0o777);
    } catch {
      // chmod may not apply on all filesystems
    }
    await rename(tmpPath, hostPath);
    wroteTmp = false;
  } catch (err) {
    if (wroteTmp) {
      try {
        await unlink(tmpPath);
      } catch {
        // ignore cleanup error
      }
    }
    throw new LaneError(
      "error",
      `failed to put "${localPath}" to "${hostPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Read a UTF-8 file on this machine, returning `null` when it does not exist.
 * @param {string} hostPath
 * @returns {Promise<string | null>}
 */
async function readLocal(hostPath) {
  try {
    return await readFile(hostPath, "utf8");
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      return null;
    }
    throw new LaneError(
      "error",
      `failed to read "${hostPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Build the default `Context` for the current machine, with optional overrides for tests.
 *
 * @param {Partial<Context>} [overrides]
 * @returns {Context}
 */
export function defaultContext(overrides = {}) {
  const cwd = overrides.cwd ?? process.cwd();
  const env = overrides.env ? Object.assign({}, overrides.env) : snapshotEnv();
  const home = overrides.home ?? homedir();
  const dirs = overrides.dirs ?? resolveDirs(env, home);
  const stdout = overrides.stdout ?? process.stdout;
  const stderr = overrides.stderr ?? process.stderr;
  const now = overrides.now ?? (() => new Date());
  const localOs = detectOs();

  /** @type {Io} */
  const local = overrides.local ?? {
    os: localOs,
    exec(argv, opts = {}) {
      return execLocal(argv, opts, env, cwd);
    },
    put(localPath, hostPath) {
      return putLocal(localPath, hostPath);
    },
    read(hostPath) {
      return readLocal(hostPath);
    },
    shellArgv(text) {
      return shellArgvFor(localOs, text);
    },
  };

  /** @type {Map<Lane["mux"], Promise<LaneDriver>>} */
  const driverCache = new Map();

  const self = overrides.self ?? [
    process.execPath,
    fileURLToPath(new URL("../lane.mjs", import.meta.url)),
  ];

  /** @type {Context} */
  const ctx = {
    cwd,
    env,
    home,
    dirs,
    stdout,
    stderr,
    now,
    local,
    self,
    config:
      overrides.config ??
      (async (opts) => {
        const { loadConfig } = await import("./config.mjs");
        return loadConfig(ctx.local, {
          configDir: ctx.dirs.config,
          cwd: ctx.cwd,
          ...(opts ?? {}),
        });
      }),
    driverFor:
      overrides.driverFor ??
      ((mux) => {
        let pending = driverCache.get(mux);
        if (!pending) {
          pending = loadDriver(mux).catch((err) => {
            driverCache.delete(mux);
            throw err;
          });
          driverCache.set(mux, pending);
        }
        return pending;
      }),
    hostName:
      overrides.hostName ??
      (async (host, mux) => {
        if (host === "local") return null;
        const cfg = await ctx.config();
        const entry = cfg.hosts?.[host];
        if (!entry) {
          throw new LaneError("error", `unknown host "${host}"`);
        }
        const mapped = /** @type {Record<string, unknown>} */ (entry)[mux];
        if (typeof mapped !== "string" || mapped.length === 0) {
          throw new LaneError("error", `host "${host}" has no "${mux}" name configured`);
        }
        return mapped;
      }),
    ioFor:
      overrides.ioFor ??
      (async (host, mux) => {
        if (host === "local") return ctx.local;
        const cfg = await ctx.config();
        const entry = cfg.hosts?.[host];
        if (!entry) {
          throw new LaneError("error", `unknown host "${host}"`);
        }
        const muxHost = await ctx.hostName(host, mux);
        const driver = await ctx.driverFor(mux);
        const hostOs = entry.os;
        /** @type {Io} */
        return {
          os: hostOs,
          exec(argv, opts = {}) {
            return driver.exec(muxHost, argv, opts);
          },
          put(localPath, hostPath) {
            return driver.put(muxHost, localPath, hostPath);
          },
          async read(hostPath) {
            const res = await driver.exec(
              muxHost,
              ["node", "-e", REMOTE_READ_SCRIPT, "--", hostPath],
              {},
            );
            if (res.code === 44) return null;
            if (res.code === 0) return res.stdout;
            throw new LaneError(
              "error",
              `failed to read "${hostPath}" on "${host}": ${res.stderr.trim() || `exit ${res.code}`}`,
            );
          },
          shellArgv(text) {
            return shellArgvFor(hostOs, text);
          },
        };
      }),
  };

  return ctx;
}
