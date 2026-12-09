import { open } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { UsageError } from "../cli.mjs";
import { EXIT, LaneError } from "../errors.mjs";
import { findLane, requireLocal } from "../lanes.mjs";
import { shellQuote } from "../session.mjs";
import { cleanupRun, createRun, generateRunId, readResult } from "./_exec.mjs";

/**
 * @typedef {import("../types.mjs").Command} Command
 */

const POLL_INTERVAL_MS = 50;

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @param {string} filePath
 * @param {number} offset
 * @param {{ write(text: string): void }} writer
 * @param {StringDecoder} decoder
 * @returns {Promise<number>}
 */
async function drainFile(filePath, offset, writer, decoder) {
  let fh;
  try {
    fh = await open(filePath, "r");
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      return offset;
    }
    throw err;
  }

  try {
    const info = await fh.stat();
    if (info.size <= offset) return offset;
    const toRead = info.size - offset;
    const buf = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await fh.read(buf, 0, toRead, offset);
    if (bytesRead > 0) {
      const text = decoder.write(buf.subarray(0, bytesRead));
      if (text.length > 0) writer.write(text);
      return offset + bytesRead;
    }
    return offset;
  } finally {
    await fh.close();
  }
}

/**
 * @param {unknown} raw
 * @returns {number | null}
 */
function parseTimeout(raw) {
  if (raw === undefined) return null;
  const text = String(raw);
  if (!/^\d+$/.test(text)) {
    throw new UsageError(`invalid value "${text}" for "--timeout": expected a non-negative integer`);
  }
  const value = Number.parseInt(text, 10);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new UsageError(`invalid value "${text}" for "--timeout": expected a non-negative integer`);
  }
  return value;
}

/** @type {Command} */
export const command = {
  name: "run",
  aliases: [],
  summary: "Run a command in a worktree's window (pass command after --).",
  flags: [
    {
      long: "background",
      short: "b",
      summary: "Run in background without waiting (default: wait and stream output)",
    },
    {
      long: "keep",
      summary: "Keep run artifacts after completion (for debugging)",
    },
    {
      long: "timeout",
      value: "TIMEOUT",
      summary: "Maximum wait time in seconds",
    },
  ],
  positionals: [
    { name: "name", required: true },
    { name: "command", required: true, variadic: true },
  ],
  subcommands: [],
  async run(context, args) {
    const flags = /** @type {Record<string, unknown>} */ (args?.flags ?? {});
    const positionals = /** @type {Record<string, unknown>} */ (args?.positionals ?? {});
    const name = String(positionals.name ?? "");
    const commandParts = Array.isArray(positionals.command) ? positionals.command.map(String) : [];
    const afterDoubleDash = Array.isArray(args?.afterDoubleDash) ? args.afterDoubleDash.map(String) : [];

    if (afterDoubleDash.length === 0 || commandParts.length !== afterDoubleDash.length) {
      throw new UsageError('command must be passed after "--"');
    }

    const timeoutSecs = parseTimeout(flags.timeout);
    const background = Boolean(flags.background);
    const keep = Boolean(flags.keep);

    const lane = await findLane(context, name);
    requireLocal(lane, "run");

    if (!lane.session) {
      throw new LaneError("notFound", `No agent running in worktree '${name}'`);
    }

    const driver = await context.driverFor(lane.mux);
    const seen = await driver.status(lane.session);
    if (seen === null) {
      throw new LaneError("notFound", `No agent running in worktree '${name}'`);
    }

    const commandStr = commandParts.map((part) => shellQuote(part)).join(" ");
    const runId = generateRunId();
    const runDir = await createRun(context.dirs.state, runId, {
      command: commandStr,
      argv: commandParts,
      worktreePath: lane.worktree,
    });

    let newPaneId;
    try {
      newPaneId = await driver.split(lane.session, {
        cwd: lane.worktree,
        split: "vertical",
        percentage: 30,
        argv: [...context.self, "_exec", "--run-dir", runDir],
      });
    } catch (err) {
      await cleanupRun(runDir).catch(() => {});
      throw err;
    }

    if (background) {
      context.stderr.write(
        `Started: ${commandStr} (run_id: ${runId})\n` +
          `Pane: ${newPaneId}\n` +
          `Artifacts: ${runDir}\n`,
      );
      return 0;
    }

    const stdoutPath = join(runDir, "stdout");
    const stderrPath = join(runDir, "stderr");
    let stdoutOffset = 0;
    let stderrOffset = 0;
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    const startMs = context.now().getTime();

    const flush = async (isFinal = false) => {
      stdoutOffset = await drainFile(stdoutPath, stdoutOffset, context.stdout, stdoutDecoder);
      stderrOffset = await drainFile(stderrPath, stderrOffset, context.stderr, stderrDecoder);
      if (isFinal) {
        const tailOut = stdoutDecoder.end();
        if (tailOut.length > 0) context.stdout.write(tailOut);
        const tailErr = stderrDecoder.end();
        if (tailErr.length > 0) context.stderr.write(tailErr);
      }
    };

    while (true) {
      if (timeoutSecs !== null && context.now().getTime() - startMs > timeoutSecs * 1000) {
        await flush(true);
        context.stderr.write(`\nTimeout after ${timeoutSecs}s\n`);
        if (keep) {
          context.stderr.write(`Artifacts kept at: ${runDir}\n`);
        } else {
          await cleanupRun(runDir);
        }
        return EXIT.timeout;
      }

      await flush(false);

      const result = await readResult(runDir);
      if (result !== null) {
        await flush(true);
        if (keep) {
          context.stderr.write(`Artifacts kept at: ${runDir}\n`);
        } else {
          await cleanupRun(runDir);
        }
        return result.exitCode ?? 1;
      }

      await sleep(POLL_INTERVAL_MS);
    }
  },
};
