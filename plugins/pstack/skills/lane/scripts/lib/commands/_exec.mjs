import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { UsageError } from "../cli.mjs";
import { LaneError } from "../errors.mjs";

/**
 * @typedef {import("../types.mjs").Command} Command
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {{ command: string, argv?: string[], worktreePath: string }} RunSpec
 * @typedef {{ exitCode: number | null, signal: number | null }} RunResult
 */

const RUN_ID_RE = /^[A-Za-z0-9-]+$/;

/**
 * Generate a unique run identifier using only alphanumeric characters and hyphens.
 *
 * @returns {string}
 */
export function generateRunId() {
  return `${Date.now().toString(16)}-${process.pid}-${randomBytes(4).toString("hex")}`;
}

/**
 * Validate a run identifier against path traversal and unexpected characters.
 *
 * @param {string} runId
 * @returns {void}
 */
export function validateRunId(runId) {
  if (typeof runId !== "string" || runId.length === 0 || !RUN_ID_RE.test(runId)) {
    throw new LaneError("error", `Invalid run ID: '${String(runId)}'`);
  }
}

/**
 * Create a run artifact directory under `<stateDir>/runs/<runId>`, write `spec.json`,
 * and pre-create empty `stdout` and `stderr` files.
 *
 * @param {string} stateDir
 * @param {string} runId
 * @param {RunSpec} spec
 * @returns {Promise<string>}
 */
export async function createRun(stateDir, runId, spec) {
  validateRunId(runId);
  const runDir = resolve(stateDir, "runs", runId);
  await mkdir(runDir, { recursive: true });

  const payload = {
    command: spec.command,
    ...(spec.argv !== undefined ? { argv: spec.argv } : {}),
    worktreePath: spec.worktreePath,
  };
  await writeFile(join(runDir, "spec.json"), `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  await writeFile(join(runDir, "stdout"), "");
  await writeFile(join(runDir, "stderr"), "");
  return runDir;
}

/**
 * Read and validate `spec.json` from a run directory.
 *
 * @param {string} runDir
 * @returns {Promise<RunSpec>}
 */
export async function readSpec(runDir) {
  const specPath = join(runDir, "spec.json");
  let raw;
  try {
    raw = await readFile(specPath, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new LaneError("error", `Failed to read run spec '${specPath}': ${msg}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new LaneError("error", `Invalid run spec JSON in '${specPath}': ${msg}`);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new LaneError("error", `Invalid run spec in '${specPath}': expected an object`);
  }
  const obj = /** @type {Record<string, unknown>} */ (parsed);
  if (typeof obj.command !== "string" || obj.command.length === 0) {
    throw new LaneError("error", `Invalid run spec in '${specPath}': missing string "command"`);
  }
  if (typeof obj.worktreePath !== "string" || obj.worktreePath.length === 0) {
    throw new LaneError("error", `Invalid run spec in '${specPath}': missing string "worktreePath"`);
  }
  if (obj.argv !== undefined) {
    if (!Array.isArray(obj.argv) || !obj.argv.every((item) => typeof item === "string")) {
      throw new LaneError("error", `Invalid run spec in '${specPath}': "argv" must be a string array`);
    }
  }

  return {
    command: obj.command,
    ...(obj.argv !== undefined ? { argv: /** @type {string[]} */ (obj.argv) } : {}),
    worktreePath: obj.worktreePath,
  };
}

/**
 * Read `result.json` from a run directory, or return `null` if it does not exist yet.
 *
 * @param {string} runDir
 * @returns {Promise<RunResult | null>}
 */
export async function readResult(runDir) {
  const resultPath = join(runDir, "result.json");
  let raw;
  try {
    raw = await readFile(resultPath, "utf8");
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      return null;
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new LaneError("error", `Failed to read run result '${resultPath}': ${msg}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new LaneError("error", `Invalid run result JSON in '${resultPath}': ${msg}`);
  }

  const obj = /** @type {Record<string, unknown>} */ (parsed ?? {});
  return {
    exitCode: typeof obj.exit_code === "number" ? obj.exit_code : null,
    signal: typeof obj.signal === "number" ? obj.signal : null,
  };
}

/**
 * Atomically write `result.json` inside `runDir`.
 *
 * @param {string} runDir
 * @param {RunResult} result
 * @returns {Promise<void>}
 */
export async function writeResult(runDir, result) {
  const targetPath = join(runDir, "result.json");
  const tmpPath = join(runDir, `.result-${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
  const payload = `${JSON.stringify({
    exit_code: result.exitCode ?? null,
    signal: result.signal ?? null,
  })}\n`;

  try {
    await writeFile(tmpPath, payload, "utf8");
    await rename(tmpPath, targetPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    const msg = err instanceof Error ? err.message : String(err);
    throw new LaneError("error", `Failed to write run result '${targetPath}': ${msg}`);
  }
}

/**
 * Remove a run artifact directory and all of its contents.
 *
 * @param {string} runDir
 * @returns {Promise<void>}
 */
export async function cleanupRun(runDir) {
  await rm(runDir, { recursive: true, force: true });
}

/**
 * @param {import("node:fs/promises").FileHandle} handle
 * @param {string | Uint8Array} chunk
 * @returns {Promise<void>}
 */
async function writeAll(handle, chunk) {
  const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
  let offset = 0;
  while (offset < buf.length) {
    const { bytesWritten } = await handle.write(buf, offset, buf.length - offset);
    if (bytesWritten <= 0) {
      throw new Error("short write to run output file");
    }
    offset += bytesWritten;
  }
}

/**
 * @param {NodeJS.Signals | null} sig
 * @returns {number | null}
 */
function signalNumber(sig) {
  if (!sig) return null;
  const signals = /** @type {Record<string, number>} */ (osConstants.signals);
  return Object.hasOwn(signals, sig) ? signals[sig] : null;
}

/** @type {Command} */
export const command = {
  name: "_exec",
  aliases: [],
  hidden: true,
  summary: "Execute a run spec (internal use).",
  flags: [{ long: "run-dir", value: "RUN_DIR", summary: "Absolute path to run directory" }],
  positionals: [],
  subcommands: [],
  async run(context, args) {
    const flags = /** @type {Record<string, unknown>} */ (args?.flags ?? args ?? {});
    const runDir = flags["run-dir"];
    if (typeof runDir !== "string" || runDir.trim().length === 0) {
      throw new UsageError('missing required flag "--run-dir"');
    }

    /** @type {import("node:fs/promises").FileHandle | null} */
    let stdoutHandle = null;
    /** @type {import("node:fs/promises").FileHandle | null} */
    let stderrHandle = null;
    /** @type {(() => void) | null} */
    let onSigint = null;

    try {
      const spec = await readSpec(runDir);
      stdoutHandle = await open(join(runDir, "stdout"), "a");
      stderrHandle = await open(join(runDir, "stderr"), "a");

      let spawnCmd;
      let spawnArgs;
      if (process.platform === "win32") {
        if (Array.isArray(spec.argv) && spec.argv.length > 0) {
          spawnCmd = spec.argv[0];
          spawnArgs = spec.argv.slice(1);
        } else {
          const fallback = context.local.shellArgv(spec.command);
          spawnCmd = fallback[0];
          spawnArgs = fallback.slice(1);
        }
      } else {
        spawnCmd = "bash";
        spawnArgs = ["-c", spec.command];
      }

      const child = spawn(spawnCmd, spawnArgs, {
        cwd: spec.worktreePath,
        env: context.env,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });

      onSigint = () => {
        try {
          child.kill("SIGINT");
        } catch {}
      };
      process.on("SIGINT", onSigint);

      const outFh = stdoutHandle;
      const errFh = stderrHandle;
      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");
      let outWriteChain = Promise.resolve();
      let errWriteChain = Promise.resolve();

      const { code, signal } = await new Promise((resolveChild, rejectChild) => {
        let settled = false;
        const fail = (err) => {
          if (settled) return;
          settled = true;
          try {
            child.kill("SIGTERM");
          } catch {}
          rejectChild(err);
        };
        child.stdout.on("data", (chunk) => {
          outWriteChain = outWriteChain.then(() => writeAll(outFh, chunk));
          outWriteChain.catch(fail);
          const text = typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk);
          if (text.length > 0) context.stdout.write(text);
        });
        child.stderr.on("data", (chunk) => {
          errWriteChain = errWriteChain.then(() => writeAll(errFh, chunk));
          errWriteChain.catch(fail);
          const text = typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
          if (text.length > 0) context.stderr.write(text);
        });
        child.on("error", fail);
        child.on("close", (exitCode, exitSignal) => {
          if (settled) return;
          settled = true;
          resolveChild({ code: exitCode, signal: exitSignal });
        });
      });

      if (onSigint) {
        process.off("SIGINT", onSigint);
        onSigint = null;
      }

      const tailOut = stdoutDecoder.end();
      if (tailOut.length > 0) context.stdout.write(tailOut);
      const tailErr = stderrDecoder.end();
      if (tailErr.length > 0) context.stderr.write(tailErr);

      await Promise.all([outWriteChain, errWriteChain]);
      await Promise.all([stdoutHandle.close(), stderrHandle.close()]);
      stdoutHandle = null;
      stderrHandle = null;

      await writeResult(runDir, {
        exitCode: typeof code === "number" ? code : null,
        signal: signalNumber(signal),
      });
      return code ?? 1;
    } catch (err) {
      if (onSigint) {
        process.off("SIGINT", onSigint);
        onSigint = null;
      }
      await stdoutHandle?.close().catch(() => {});
      await stderrHandle?.close().catch(() => {});

      const msg = err instanceof Error ? err.message : String(err);
      context.stderr.write(`Execution failed: ${msg}\n`);
      await writeResult(runDir, { exitCode: 1, signal: null }).catch(() => {});
      return 1;
    }
  },
};
