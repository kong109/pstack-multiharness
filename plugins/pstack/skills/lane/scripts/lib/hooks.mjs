import { realpathSync } from "node:fs";
import { LaneError } from "./errors.mjs";

/**
 * @typedef {import("./types.mjs").HookVars} HookVars
 * @typedef {import("./types.mjs").Io} Io
 */

/**
 * @type {Readonly<Record<HookVars["kind"], Readonly<{
 *   label: string,
 *   fields: ReadonlyArray<readonly [string, string, boolean]>,
 * }>>>}
 */
const HOOK_VAR_SPEC = Object.freeze({
  post_create: Object.freeze({
    label: "post-create",
    fields: Object.freeze([
      Object.freeze(["handle", "LANE_HANDLE", false]),
      Object.freeze(["worktreePath", "LANE_WORKTREE_PATH", true]),
      Object.freeze(["projectRoot", "LANE_PROJECT_ROOT", true]),
      Object.freeze(["configDir", "LANE_CONFIG_DIR", true]),
    ]),
  }),
  pre_merge: Object.freeze({
    label: "pre-merge",
    fields: Object.freeze([
      Object.freeze(["handle", "LANE_HANDLE", false]),
      Object.freeze(["branchName", "LANE_BRANCH_NAME", false]),
      Object.freeze(["targetBranch", "LANE_TARGET_BRANCH", false]),
      Object.freeze(["worktreePath", "LANE_WORKTREE_PATH", true]),
      Object.freeze(["projectRoot", "LANE_PROJECT_ROOT", true]),
    ]),
  }),
  pre_remove: Object.freeze({
    label: "pre-remove",
    fields: Object.freeze([
      Object.freeze(["handle", "LANE_HANDLE", false]),
      Object.freeze(["worktreePath", "LANE_WORKTREE_PATH", true]),
      Object.freeze(["projectRoot", "LANE_PROJECT_ROOT", true]),
    ]),
  }),
});

/**
 * @param {string} program
 * @returns {boolean}
 */
function isAbsoluteProgram(program) {
  return /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(program);
}

/**
 * @param {string} value
 * @returns {string}
 */
function canonicalizeLocalPath(value) {
  try {
    return realpathSync(value);
  } catch {
    return value;
  }
}

/**
 * @param {HookVars} vars
 * @param {boolean} remote
 * @returns {{ label: string, env: Record<string, string> }}
 */
function buildHookEnv(vars, remote) {
  if (!vars || typeof vars !== "object") {
    throw new LaneError("error", "hook vars must be an object");
  }
  const kind = /** @type {Record<string, unknown>} */ (vars).kind;
  if (typeof kind !== "string" || !Object.hasOwn(HOOK_VAR_SPEC, kind)) {
    throw new LaneError("error", `unknown hook kind: ${String(kind)}`);
  }
  const spec = HOOK_VAR_SPEC[/** @type {HookVars["kind"]} */ (kind)];
  /** @type {Record<string, string>} */
  const env = {};
  const record = /** @type {Record<string, unknown>} */ (vars);

  for (const [field, envName, isPath] of spec.fields) {
    const raw = record[field];
    if (typeof raw !== "string") {
      throw new LaneError("error", `missing required ${spec.label} hook field '${field}'`);
    }
    env[envName] = isPath && !remote ? canonicalizeLocalPath(raw) : raw;
  }

  return { label: spec.label, env };
}

/**
 * @param {string[] | null | undefined} shell
 * @param {boolean} remote
 * @returns {string[] | null}
 */
function resolveShell(shell, remote) {
  if (shell == null) {
    return null;
  }
  if (!Array.isArray(shell) || shell.length === 0) {
    throw new LaneError("error", "'hook_shell' must contain an executable");
  }
  const executable = shell[0];
  if (typeof executable !== "string" || executable.trim().length === 0) {
    throw new LaneError("error", "'hook_shell' executable must not be empty");
  }
  for (const arg of shell) {
    if (typeof arg !== "string") {
      throw new LaneError("error", "'hook_shell' arguments must be strings");
    }
  }
  if (remote && isAbsoluteProgram(executable)) {
    return null;
  }
  return shell;
}

/**
 * @param {Io} io
 * @param {string[] | null} effectiveShell
 * @param {string} text
 * @returns {string[]}
 */
function buildHookArgv(io, effectiveShell, text) {
  if (effectiveShell !== null) {
    return [...effectiveShell, text];
  }
  if (io.os === "windows") {
    return io.shellArgv(text);
  }
  return ["bash", "-c", text];
}

/**
 * Run configured lifecycle hooks sequentially with `LANE_*` environment variables.
 *
 * @param {Io} io
 * @param {{ hooks: string[], vars: HookVars, cwd: string, shell: string[] | null, remote: boolean }} opts
 * @returns {Promise<void>}
 */
export async function runHooks(io, opts) {
  if (!opts || typeof opts !== "object") {
    throw new LaneError("error", "runHooks requires an options object");
  }
  const { hooks, vars, cwd, shell = null, remote = false } = opts;
  const { label, env } = buildHookEnv(vars, Boolean(remote));

  if (hooks == null) {
    return;
  }
  if (!Array.isArray(hooks)) {
    throw new LaneError("error", "hooks must be an array of commands");
  }
  if (hooks.length === 0) {
    return;
  }

  const effectiveShell = resolveShell(shell, Boolean(remote));

  for (const text of hooks) {
    if (typeof text !== "string") {
      throw new LaneError("error", `invalid ${label} hook command: expected a string`);
    }
    const argv = buildHookArgv(io, effectiveShell, text);
    const exe = argv[0];

    let res;
    try {
      res = await io.exec(argv, { cwd, env });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new LaneError(
        "error",
        `Failed to execute lifecycle hook shell '${exe}': ${text}: ${reason}`,
      );
    }

    if (res.code !== 0) {
      const outputParts = [];
      const stderrText = typeof res.stderr === "string" ? res.stderr.trim() : "";
      const stdoutText = typeof res.stdout === "string" ? res.stdout.trim() : "";
      if (stderrText.length > 0) outputParts.push(stderrText);
      if (stdoutText.length > 0) outputParts.push(stdoutText);
      const suffix = outputParts.length > 0 ? `\n${outputParts.join("\n")}` : "";
      throw new LaneError(
        "error",
        `Failed to run ${label} hook (exit code ${res.code}) using '${exe}': ${text}${suffix}`,
      );
    }
  }
}
