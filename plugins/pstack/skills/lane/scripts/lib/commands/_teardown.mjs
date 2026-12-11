import { UsageError } from "../cli.mjs";
import { DEFAULT_CLOSE_TIMEOUT_MS, runDeferredTeardown } from "../teardown.mjs";

const VALID_MUXES = new Set(["rex", "tuios", "herdr", "tmux"]);
const VALID_MODES = new Set(["window", "session"]);

/**
 * @param {unknown} raw
 * @param {string} flagName
 * @param {{ nonNegative?: boolean, positive?: boolean, integer?: boolean }} [opts]
 * @returns {number | null}
 */
function parseNumericFlag(raw, flagName, opts = {}) {
  if (raw === undefined) return null;
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new UsageError(`flag "--${flagName}" expects a number`);
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new UsageError(`flag "--${flagName}" expects a finite number, got "${raw}"`);
  }
  if (opts.integer && !Number.isInteger(n)) {
    throw new UsageError(`flag "--${flagName}" expects an integer, got "${raw}"`);
  }
  if (opts.positive && n <= 0) {
    throw new UsageError(`flag "--${flagName}" must be greater than 0`);
  }
  if (opts.nonNegative && n < 0) {
    throw new UsageError(`flag "--${flagName}" must be 0 or greater`);
  }
  return n;
}

/**
 * @param {unknown} raw
 * @returns {Record<string, string>}
 */
function parseAgentEnv(raw) {
  if (raw === undefined) return {};
  if (typeof raw !== "string") {
    throw new UsageError('flag "--agent-env" expects a JSON object');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new UsageError(
      `flag "--agent-env" must be valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new UsageError('flag "--agent-env" must be a JSON object');
  }
  /** @type {Record<string, string>} */
  const env = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== "string") {
      throw new UsageError(`flag "--agent-env" value for "${key}" must be a string`);
    }
    env[key] = value;
  }
  return env;
}

/**
 * @param {unknown} raw
 * @returns {string | null}
 */
function optionalString(raw) {
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

/** @type {import("../types.mjs").Command} */
export const command = {
  name: "_teardown",
  aliases: [],
  summary: "Internal deferred teardown worker.",
  hidden: true,
  flags: [
    { long: "worktree", value: "PATH", summary: "Worktree directory path to remove" },
    { long: "repo", value: "PATH", summary: "Main repository root on the target host" },
    { long: "handle", value: "NAME", summary: "Lane handle for pointer cleanup and error messages" },
    { long: "project", value: "NAME", summary: "Project identifier for pointer removal" },
    { long: "host", value: "NAME", summary: "Host key from config, or local" },
    { long: "mux", value: "MUX", summary: "Multiplexer driver id" },
    { long: "mode", value: "MODE", summary: "Lane mode (window or session)" },
    { long: "session", value: "REF", summary: "Caller session reference to close and wait on" },
    { long: "other-session", value: "REF", repeat: true, summary: "Another lane session to close after host verification" },
    { long: "default-session", value: "NAME", summary: "Unprefixed default session to focus in session mode" },
    { long: "branch", value: "NAME", summary: "Branch name to delete unless --keep-branch is set" },
    { long: "base", value: "NAME", summary: "Recorded base of the host lane" },
    { long: "main-branch", value: "NAME", summary: "Project default branch" },
    { long: "allow-unmerged", summary: "Allow deletion of unpublished work on a host" },
    { long: "keep-branch", summary: "Keep the git branch after removing the worktree" },
    { long: "checked", summary: "Remove via unlock, quarantine rename, prune, and recursive delete" },
    { long: "squash-merged", summary: "Delete branch with -D on unchecked removal" },
    { long: "merged-pr-head", value: "OID", summary: "Exact head reported by a merged pull request" },
    { long: "agent-env", value: "JSON", summary: "JSON map of agent launch environment variables" },
    { long: "device", value: "NUMBER", summary: "Expected POSIX device number" },
    { long: "inode", value: "NUMBER", summary: "Expected POSIX inode number" },
    { long: "admin-dir", value: "PATH", summary: "Expected linked-worktree git admin directory" },
    { long: "common-dir", value: "PATH", summary: "Expected git common directory" },
    { long: "delay-ms", value: "MS", summary: "Delay in milliseconds before closing the session" },
    { long: "close-timeout-ms", value: "MS", summary: "Timeout in milliseconds waiting for session exit" },
  ],
  positionals: [],
  async run(context, args) {
    const worktree = optionalString(args.worktree);
    if (!worktree) {
      throw new UsageError('missing required flag "--worktree"');
    }

    const modeRaw = optionalString(args.mode) ?? "window";
    if (!VALID_MODES.has(modeRaw)) {
      throw new UsageError(`invalid value "${modeRaw}" for "--mode" (expected "window" or "session")`);
    }

    const muxRaw = optionalString(args.mux);
    if (muxRaw !== null && !VALID_MUXES.has(muxRaw)) {
      throw new UsageError(`invalid value "${muxRaw}" for "--mux"`);
    }

    const device = parseNumericFlag(args.device, "device", { nonNegative: true, integer: true });
    const inode = parseNumericFlag(args.inode, "inode", { nonNegative: true, integer: true });
    const delayMs = parseNumericFlag(args["delay-ms"], "delay-ms", { nonNegative: true }) ?? 0;
    const closeTimeoutMs =
      parseNumericFlag(args["close-timeout-ms"], "close-timeout-ms", { positive: true }) ??
      DEFAULT_CLOSE_TIMEOUT_MS;
    const agentEnv = parseAgentEnv(args["agent-env"]);

    await runDeferredTeardown(context, {
      worktree,
      repo: optionalString(args.repo),
      handle: optionalString(args.handle),
      project: optionalString(args.project),
      host: optionalString(args.host) ?? "local",
      mux: /** @type {import("../types.mjs").Lane["mux"] | null} */ (muxRaw),
      mode: /** @type {"window" | "session"} */ (modeRaw),
      session: optionalString(args.session),
      otherSessions: Array.isArray(args["other-session"]) ? args["other-session"] : [],
      defaultSession: optionalString(args["default-session"]),
      branch: optionalString(args.branch),
      base: optionalString(args.base),
      mainBranch: optionalString(args["main-branch"]),
      allowUnmerged: Boolean(args["allow-unmerged"]),
      keepBranch: Boolean(args["keep-branch"]),
      checked: Boolean(args.checked),
      squashMerged: Boolean(args["squash-merged"]),
      mergedPrHead: optionalString(args["merged-pr-head"]),
      agentEnv,
      device,
      inode,
      adminDir: optionalString(args["admin-dir"]),
      commonDir: optionalString(args["common-dir"]),
      delayMs,
      closeTimeoutMs,
    });

    return 0;
  },
};
