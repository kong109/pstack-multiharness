import { UsageError } from "../cli.mjs";
import { LaneError } from "../errors.mjs";
import { findLane } from "../lanes.mjs";

const DEFAULT_LINES = 200;
const MAX_LINES = 65535;
const ANSI_ESCAPE_RE =
  /\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -/]*[0-~]/g;

/**
 * @param {unknown} raw
 * @returns {number}
 */
function parseLines(raw) {
  if (raw === undefined) return DEFAULT_LINES;
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
    throw new UsageError(
      `invalid value "${String(raw)}" for "--lines": expected an integer in 0..=${MAX_LINES}`,
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_LINES) {
    throw new UsageError(
      `invalid value "${raw}" for "--lines": expected an integer in 0..=${MAX_LINES}`,
    );
  }
  return value;
}

/**
 * Strip ANSI escape sequences, split lines like Rust `str::lines()`, drop trailing
 * blank lines, and keep at most the last `lines` lines.
 *
 * @param {string} raw
 * @param {number} lines
 * @returns {string}
 */
export function formatCapturedOutput(raw, lines) {
  const clean = raw.replace(ANSI_ESCAPE_RE, "");
  if (clean.length === 0) return "";

  let body = clean;
  if (body.endsWith("\r\n")) {
    body = body.slice(0, -2);
  } else if (body.endsWith("\n")) {
    body = body.slice(0, -1);
  }

  const split = body.split(/\r?\n/);
  let end = split.length;
  while (end > 0 && split[end - 1].trim().length === 0) {
    end -= 1;
  }

  const trimmed = split.slice(0, end);
  const sliced = lines === 0 ? [] : trimmed.slice(-lines);
  return sliced.length === 0 ? "" : `${sliced.join("\n")}\n`;
}

/** @type {import("../types.mjs").Command} */
export const command = {
  name: "capture",
  aliases: [],
  summary: "Capture terminal output from a running agent",
  flags: [
    {
      long: "lines",
      short: "n",
      value: "LINES",
      summary: "Number of lines to capture [default: 200]",
    },
  ],
  positionals: [{ name: "name", required: true }],
  subcommands: [],
  async run(context, args) {
    const lines = parseLines(args.lines);
    const lane = await findLane(context, String(args.name));
    if (!lane.session) {
      throw new LaneError("notFound", `No agent running in worktree '${lane.handle}'`);
    }

    const driver = await context.driverFor(lane.mux);
    const obs = await driver.status(lane.session);
    if (obs === null) {
      throw new LaneError("notFound", `No agent running in worktree '${lane.handle}'`);
    }

    if (lines === 0) {
      return 0;
    }

    const raw = await driver.capture(lane.session, {});
    const formatted = formatCapturedOutput(raw, lines);
    if (formatted.length > 0) {
      context.stdout.write(formatted);
    }
    return 0;
  },
};
