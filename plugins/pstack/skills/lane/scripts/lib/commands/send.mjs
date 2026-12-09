import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { resolveAgent } from "../agents.mjs";
import { UsageError } from "../cli.mjs";
import { LaneError } from "../errors.mjs";
import { findLane, projectOf, writeSent } from "../lanes.mjs";
import { deliverToAgent, placeBrief } from "../session.mjs";
import {
  formatElapsed,
  laneStatus,
  sameSecond,
  sleepToNextSecond,
  waitFor,
} from "../status.mjs";

/**
 * @typedef {import("../types.mjs").AgentLaunch} AgentLaunch
 * @typedef {import("../types.mjs").AgentObservation} AgentObservation
 * @typedef {import("../types.mjs").Command} Command
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").SentTurn} SentTurn
 * @typedef {"working" | "waiting" | "done"} TargetStatus
 */

export const AGENT_STARTUP_MS = 5_000;
const MAX_SAME_SECOND_RETRIES = 3;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const IS_DIR_SCRIPT =
  'const fs=require("node:fs");try{process.exit(fs.statSync(process.argv[1]).isDirectory()?0:44)}catch{process.exit(44)}';

/** @type {ReadonlySet<TargetStatus>} */
const VALID_UNTIL = new Set(["working", "waiting", "done"]);

/** @type {readonly TargetStatus[]} */
const DEFAULT_UNTIL = Object.freeze(["done", "waiting"]);

/** @type {Readonly<AgentLaunch>} */
const DEFAULT_AGENT_LAUNCH = Object.freeze({
  agent: "",
  kind: null,
  argv: [],
  env: {},
  prompt: null,
  input: "type",
  bangDelay: false,
  nameCommand: null,
});

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function defaultSleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

/**
 * @param {string[]} rawValues
 * @returns {TargetStatus[]}
 */
function parseUntil(rawValues) {
  if (rawValues.length === 0) {
    return [...DEFAULT_UNTIL];
  }

  /** @type {TargetStatus[]} */
  const result = [];
  /** @type {Set<TargetStatus>} */
  const seen = new Set();

  for (const entry of rawValues) {
    const parts = entry.split(",");
    for (const part of parts) {
      if (!VALID_UNTIL.has(/** @type {TargetStatus} */ (part))) {
        throw new UsageError(
          `invalid --until status "${part}" (expected one of: working, waiting, done)`,
        );
      }
      const status = /** @type {TargetStatus} */ (part);
      if (!seen.has(status)) {
        seen.add(status);
        result.push(status);
      }
    }
  }

  return result;
}

/**
 * @param {string | undefined} raw
 * @returns {number | null}
 */
function parseTimeoutSecs(raw) {
  if (raw === undefined) return null;
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
    throw new UsageError(`invalid --timeout value "${String(raw)}" (expected non-negative integer seconds)`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new UsageError(`invalid --timeout value "${raw}" (expected non-negative integer seconds)`);
  }
  return parsed;
}

/**
 * @param {AgentObservation | null} seen
 * @param {string} handle
 * @param {boolean} wait
 * @param {Date} now
 * @returns {asserts seen is AgentObservation}
 */
function assertSendable(seen, handle, wait, now) {
  if (seen === null) {
    throw new LaneError("notFound", `No agent running in worktree '${handle}'`);
  }
  const status = laneStatus(seen, null, now);
  if (status === "waiting") {
    throw new LaneError("waiting", `Agent in '${handle}' is waiting for input`);
  }
  if (wait && status === null) {
    throw new LaneError("unknownStatus", `Agent in '${handle}' has not reported a status yet`);
  }
}

/**
 * @param {Uint8Array} bytes
 * @param {string} label
 * @returns {string}
 */
function decodeUtf8Strict(bytes, label) {
  try {
    return UTF8_DECODER.decode(bytes);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new LaneError("error", `Failed to decode ${label} as UTF-8: ${detail}`);
  }
}

/**
 * @param {AgentObservation | null | undefined} seen
 * @returns {boolean}
 */
function isSameHostSecond(seen) {
  if (sameSecond(seen)) return true;
  if (
    seen == null ||
    seen.state === "working" ||
    typeof seen.changedAt !== "string" ||
    typeof seen.now !== "string"
  ) {
    return false;
  }
  const changedMs = Date.parse(seen.changedAt);
  const nowMs = Date.parse(seen.now);
  if (!Number.isFinite(changedMs) || !Number.isFinite(nowMs)) {
    return false;
  }
  return Math.floor(changedMs / 1000) >= Math.floor(nowMs / 1000);
}

/**
 * @param {Context} context
 * @param {import("../types.mjs").Io} io
 * @param {import("../types.mjs").Lane} lane
 * @param {import("../types.mjs").Config} cfg
 * @returns {Promise<string>}
 */
async function resolveWorkingDir(context, io, lane, cfg) {
  const loc = cfg.location;
  if (!loc || typeof loc.dir !== "string" || typeof loc.relDir !== "string") {
    return lane.worktree;
  }

  let cfgProject = null;
  try {
    cfgProject = await projectOf(context.local, loc.dir);
  } catch {
    return lane.worktree;
  }
  if (cfgProject !== lane.project) {
    return lane.worktree;
  }

  const rawParts = io.os === "windows" ? loc.relDir.split(/[\\/]+/) : loc.relDir.split("/");
  const parts = rawParts.filter((seg) => seg.length > 0 && seg !== ".");
  if (parts.length === 0 || parts.includes("..")) {
    return lane.worktree;
  }

  const sep = io.os === "windows" ? "\\" : "/";
  const base =
    io.os === "windows"
      ? lane.worktree.replace(/[\\/]+$/, "")
      : lane.worktree.replace(/\/+$/, "");
  const candidate = `${base}${sep}${parts.join(sep)}`;

  const res = await io.exec(["node", "-e", IS_DIR_SCRIPT, "--", candidate]);
  return res.code === 0 ? candidate : lane.worktree;
}

/**
 * @param {Context & { stdin?: unknown }} context
 * @param {{ text: string | undefined, file: string | undefined }} input
 * @returns {Promise<{ source: "inline" | "file" | "stdin", content: string }>}
 */
async function readPromptInput(context, { text, file }) {
  /** @type {"inline" | "file" | "stdin"} */
  let source;
  /** @type {string} */
  let raw;

  if (text !== undefined) {
    source = "inline";
    raw = text;
  } else if (file !== undefined) {
    source = "file";
    const filePath = resolve(context.cwd, file);
    let bytes;
    try {
      bytes = await readFile(filePath);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new LaneError("error", `Failed to read file '${file}': ${detail}`);
    }
    raw = decodeUtf8Strict(bytes, `file '${file}'`);
  } else {
    source = "stdin";
    const stdin = context.stdin !== undefined ? context.stdin : process.stdin;
    if (stdin && typeof stdin === "object" && "isTTY" in stdin && stdin.isTTY) {
      throw new LaneError(
        "error",
        "No content to send. Provide text argument, --file, or pipe stdin",
      );
    }
    if (typeof stdin === "string") {
      raw = stdin;
    } else if (stdin && typeof stdin === "object" && Symbol.asyncIterator in stdin) {
      /** @type {Buffer[]} */
      const chunks = [];
      for await (const chunk of /** @type {AsyncIterable<string | Uint8Array>} */ (stdin)) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk));
      }
      raw = decodeUtf8Strict(Buffer.concat(chunks), "stdin");
    } else {
      throw new LaneError(
        "error",
        "No content to send. Provide text argument, --file, or pipe stdin",
      );
    }
  }

  const content = raw.replace(/(?:\r?\n)+$/, "");
  if (content.length === 0) {
    throw new LaneError("error", "No content to send");
  }

  return { source, content };
}

/**
 * Execute `lane send` with validated options.
 *
 * @param {Context & { stdin?: unknown }} context
 * @param {{
 *   name: string,
 *   text?: string,
 *   file?: string,
 *   wait: boolean,
 *   until: TargetStatus[],
 *   timeoutSecs: number | null,
 * }} opts
 * @param {{
 *   sleep?: (ms: number) => Promise<void>,
 *   sleepToNextSecond?: (opts?: { signal?: AbortSignal, now?: () => Date }) => Promise<void>,
 *   pollIntervalMs?: number,
 * }} [hooks]
 * @returns {Promise<number>}
 */
export async function sendToLane(context, opts, hooks = {}) {
  const { name, text, file, wait, until, timeoutSecs } = opts;
  const sleep = hooks.sleep ?? defaultSleep;
  const sleepNext = hooks.sleepToNextSecond ?? sleepToNextSecond;

  const lane = await findLane(context, name);
  if (!lane.session) {
    throw new LaneError("notFound", `No agent running in worktree '${name}'`);
  }

  const driver = await context.driverFor(lane.mux);

  const preSeen = await driver.status(lane.session);
  assertSendable(preSeen, lane.handle, wait, context.now());

  const { source, content } = await readPromptInput(context, { text, file });
  const startMs = context.now().getTime();

  let seen = await driver.status(lane.session);
  assertSendable(seen, lane.handle, wait, context.now());

  const cfg = await context.config();
  const agentName = lane.agent || cfg.agent;
  const agentLaunch = agentName ? resolveAgent(cfg.agents, agentName) : DEFAULT_AGENT_LAUNCH;

  const isInlineSingleLine =
    source === "inline" && !content.includes("\n") && !content.includes("\r");

  /** @type {import("../types.mjs").Io | null} */
  let io = null;
  let deliveryText = content;
  if (!isInlineSingleLine) {
    io = await context.ioFor(lane.host, lane.mux);
    const workingDir = await resolveWorkingDir(context, io, lane, cfg);
    deliveryText = await placeBrief(io, {
      workingDir,
      text: content,
      now: context.now(),
    });
  }

  seen = await driver.status(lane.session);
  assertSendable(seen, lane.handle, wait, context.now());

  if (
    lane.host !== "local" &&
    seen.changedAt === null &&
    laneStatus(seen, null, context.now()) === null &&
    typeof lane.launch?.at === "string"
  ) {
    const launchMs = Date.parse(lane.launch.at);
    if (Number.isFinite(launchMs)) {
      const readyMs = launchMs + AGENT_STARTUP_MS;
      const remainingMs = readyMs - context.now().getTime();
      if (remainingMs > 0) {
        await sleep(remainingMs);
        seen = await driver.status(lane.session);
        assertSendable(seen, lane.handle, wait, context.now());
      }
    }
  }

  for (let attempt = 0; attempt < MAX_SAME_SECOND_RETRIES; attempt++) {
    if (!isSameHostSecond(seen)) break;
    await sleepNext({ now: context.now });
    seen = await driver.status(lane.session);
    if (seen === null) {
      throw new LaneError("notFound", `No agent running in worktree '${lane.handle}'`);
    }
  }
  assertSendable(seen, lane.handle, wait, context.now());

  await deliverToAgent(driver, lane.session, deliveryText, agentLaunch);

  const sentNow = context.now();
  const hasBaseline = !isSameHostSecond(seen) && seen.changedAt !== null;
  /** @type {SentTurn} */
  const fence = {
    at: sentNow.toISOString(),
    state: hasBaseline ? seen.state : null,
    changedAt: hasBaseline ? seen.changedAt : null,
  };

  try {
    if (io === null) {
      io = await context.ioFor(lane.host, lane.mux);
    }
    await writeSent(io, lane.worktree, fence);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    context.stderr.write(`Warning: failed to record the sent turn: ${detail}\n`);
  }

  if (!wait) {
    return 0;
  }

  const timeoutMs =
    timeoutSecs !== null
      ? Math.max(0, Math.floor(timeoutSecs * 1000 - (context.now().getTime() - startMs)))
      : undefined;

  /** @type {Parameters<typeof waitFor>[2]} */
  const waitOpts = {
    until,
    fence,
    mode: "send",
    launch: lane.launch,
    timeoutMs,
    now: context.now,
  };
  if (hooks.pollIntervalMs !== undefined) {
    waitOpts.pollIntervalMs = hooks.pollIntervalMs;
  }

  const result = await waitFor(driver, lane.session, waitOpts);
  switch (result.outcome) {
    case "reached": {
      const elapsed = formatElapsed(context.now().getTime() - startMs, "precise");
      context.stderr.write(`${name}: ${result.status} (${elapsed})\n`);
      return 0;
    }
    case "stalled":
      throw new LaneError(
        "stalled",
        `the agent of '${name}' showed no activity within 5s of the send`,
      );
    case "gone":
      throw new LaneError("gone", `the agent of '${name}' exited before its turn settled`);
    case "timeout":
      throw new LaneError("timeout", `timed out waiting for the agent of '${name}'`);
    default:
      throw new LaneError("error", `unexpected wait outcome: ${String(result.outcome)}`);
  }
}

/** @type {Command} */
export const command = {
  name: "send",
  aliases: [],
  summary: "Send a prompt or instruction to a running agent.",
  flags: [
    { long: "file", short: "f", value: "FILE", summary: "Read prompt from file" },
    {
      long: "wait",
      summary: "Confirm the agent acted on the prompt, then wait for an --until status",
    },
    {
      long: "until",
      value: "UNTIL",
      repeat: true,
      summary: "Statuses that end --wait, comma-separated (default: done,waiting)",
    },
    {
      long: "timeout",
      value: "TIMEOUT",
      summary: "Give up --wait after this many seconds (exit 124)",
    },
  ],
  positionals: [
    { name: "name", required: true },
    { name: "text", required: false },
  ],
  subcommands: [],
  async run(context, args) {
    const positionals = /** @type {Record<string, unknown>} */ (args.positionals ?? {});
    const flags = /** @type {Record<string, unknown>} */ (args.flags ?? {});

    const name = typeof positionals.name === "string" ? positionals.name : "";
    if (!name) {
      throw new UsageError("missing required argument <name>");
    }
    const text = typeof positionals.text === "string" ? positionals.text : undefined;
    const file = typeof flags.file === "string" ? flags.file : undefined;
    const wait = Boolean(flags.wait);
    const untilRaw = Array.isArray(flags.until)
      ? flags.until.filter((v) => typeof v === "string")
      : [];
    const timeoutRaw = typeof flags.timeout === "string" ? flags.timeout : undefined;

    if (text !== undefined && file !== undefined) {
      throw new UsageError("cannot specify both [text] and --file");
    }
    if (untilRaw.length > 0 && !wait) {
      throw new UsageError("--until requires --wait");
    }
    if (timeoutRaw !== undefined && !wait) {
      throw new UsageError("--timeout requires --wait");
    }

    const until = wait ? parseUntil(untilRaw) : [...DEFAULT_UNTIL];
    const timeoutSecs = wait ? parseTimeoutSecs(timeoutRaw) : null;

    return sendToLane(context, { name, text, file, wait, until, timeoutSecs });
  },
};
