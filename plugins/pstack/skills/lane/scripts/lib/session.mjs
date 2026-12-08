import { randomBytes } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractExecutableStem,
  isKnownAgent,
  parseAgentCommand,
  resolveAgent,
  splitShellWords,
} from "./agents.mjs";
import { LaneError } from "./errors.mjs";
import { sessionName } from "./lanes.mjs";

/**
 * @typedef {import("./types.mjs").AgentLaunch} AgentLaunch
 * @typedef {import("./types.mjs").Config} Config
 * @typedef {import("./types.mjs").Io} Io
 * @typedef {import("./types.mjs").Lane} Lane
 * @typedef {import("./types.mjs").LaneDriver} LaneDriver
 * @typedef {import("./types.mjs").OpenOpts} OpenOpts
 * @typedef {import("./types.mjs").Pane} Pane
 * @typedef {import("./types.mjs").PaneSpec} PaneSpec
 * @typedef {import("./types.mjs").SessionLayout} SessionLayout
 * @typedef {import("./types.mjs").Window} Window
 */

/**
 * @typedef {
 *   | { kind: "shell" }
 *   | { kind: "agent", launch: AgentLaunch, rawCommand?: string, envPrefix?: Record<string, string> }
 *   | { kind: "command", raw: string }
 * } ClassifiedPane
 */

const SAFE_SHELL_WORD_RE = /^[A-Za-z0-9%+,\-./:=@_]+$/;
const DEFAULT_READY_POLL_MS = 50;
const DEFAULT_READY_TIMEOUT_MS = 15_000;
const DEFAULT_BANG_DELAY_MS = 50;
const DEFAULT_WINDOWS_MODE_HINT = "Add 'mode: session' to your config.";

let briefSeq = 0;

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @param {Date | (() => Date) | undefined} nowInput
 * @returns {Date}
 */
function resolveDate(nowInput) {
  const date = typeof nowInput === "function" ? nowInput() : nowInput === undefined ? new Date() : nowInput;
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new LaneError("error", "now must be a valid Date");
  }
  return date;
}

/**
 * @param {string} p
 * @param {Io["os"]} os
 * @returns {boolean}
 */
function isHostAbsolutePath(p, os) {
  if (os === "windows") {
    return p.startsWith("/") || p.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(p);
  }
  return p.startsWith("/");
}

/**
 * @param {string} p
 * @param {Io["os"]} os
 * @returns {string}
 */
function stripTrailingHostSep(p, os) {
  let s = p;
  if (os !== "windows") {
    while (s.length > 1 && s.endsWith("/")) {
      s = s.slice(0, -1);
    }
    return s;
  }
  while (s.length > 1 && (s.endsWith("/") || s.endsWith("\\"))) {
    if (/^[A-Za-z]:[\\/]$/.test(s)) break;
    if (/^(\/\/|\\\\)[^\\/]+[\\/][^\\/]+[\\/]$/.test(s)) break;
    s = s.slice(0, -1);
  }
  return s;
}

/**
 * @param {string} base
 * @param {string} rel
 * @param {Io["os"]} os
 * @returns {string}
 */
function joinHostPath(base, rel, os) {
  if (os !== "windows") {
    const cleanBase = stripTrailingHostSep(base, os);
    const cleanRel = rel.replace(/^\/+/, "");
    if (!cleanBase) return cleanRel;
    if (!cleanRel) return cleanBase;
    if (cleanBase.endsWith("/")) {
      return `${cleanBase}${cleanRel}`;
    }
    return `${cleanBase}/${cleanRel}`;
  }
  const useBackslash = base.includes("\\") && !base.includes("/");
  const sep = useBackslash ? "\\" : "/";
  const cleanBase = stripTrailingHostSep(base, os);
  const strippedRel = rel.replace(/^[\\/]+/, "");
  const cleanRel = useBackslash
    ? strippedRel.replaceAll("/", "\\")
    : strippedRel.replaceAll("\\", "/");
  if (!cleanBase) return cleanRel;
  if (!cleanRel) return cleanBase;
  if (cleanBase.endsWith("/") || cleanBase.endsWith("\\")) {
    return `${cleanBase}${cleanRel}`;
  }
  return `${cleanBase}${sep}${cleanRel}`;
}

/**
 * @param {string} base
 * @param {string} target
 * @param {Io["os"]} os
 * @returns {string}
 */
function resolveHostPath(base, target, os) {
  if (isHostAbsolutePath(target, os)) {
    return stripTrailingHostSep(target, os);
  }
  if (os !== "windows") {
    const cleanBase = stripTrailingHostSep(base, os);
    const root = cleanBase.startsWith("/") ? "/" : "";
    const rest = root ? cleanBase.replace(/^\/+/, "") : cleanBase;

    /** @type {string[]} */
    const parts = [];
    for (const seg of [...rest.split("/"), ...target.split("/")]) {
      if (!seg || seg === ".") continue;
      if (seg === "..") {
        if (parts.length > 0 && parts[parts.length - 1] !== "..") {
          parts.pop();
        } else if (!root) {
          parts.push("..");
        }
      } else {
        parts.push(seg);
      }
    }

    return stripTrailingHostSep(`${root}${parts.join("/")}`, os);
  }

  const useBackslash = base.includes("\\") && !base.includes("/");
  const normBase = stripTrailingHostSep(base, os).replaceAll("\\", "/");
  const normTarget = target.replaceAll("\\", "/");

  let root = "";
  let rest = normBase;
  const driveMatch = /^([A-Za-z]:)(\/.*)?$/.exec(normBase);
  const uncMatch = /^(\/\/[^/]+\/[^/]+)(\/.*)?$/.exec(normBase);
  if (driveMatch) {
    root = `${driveMatch[1]}/`;
    rest = (driveMatch[2] ?? "").replace(/^\/+/, "");
  } else if (uncMatch) {
    root = `${uncMatch[1]}/`;
    rest = (uncMatch[2] ?? "").replace(/^\/+/, "");
  } else if (normBase.startsWith("/")) {
    root = "/";
    rest = normBase.replace(/^\/+/, "");
  }

  /** @type {string[]} */
  const parts = [];
  for (const seg of [...rest.split("/"), ...normTarget.split("/")]) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") {
        parts.pop();
      } else if (!root) {
        parts.push("..");
      }
    } else {
      parts.push(seg);
    }
  }

  const resolved = stripTrailingHostSep(`${root}${parts.join("/")}`, os);
  return useBackslash ? resolved.replaceAll("/", "\\") : resolved;
}

/**
 * @param {string} p
 * @param {Io["os"]} os
 * @returns {string}
 */
function basenameOf(p, os) {
  if (typeof p !== "string") return "";
  const norm = (os === "windows" ? p.replaceAll("\\", "/") : p).replace(/\/+$/, "");
  if (!norm || (os === "windows" && /^[A-Za-z]:$/.test(norm))) return "";
  const idx = norm.lastIndexOf("/");
  return idx === -1 ? norm : norm.slice(idx + 1);
}

/**
 * @param {string} worktree
 * @param {Io["os"]} os
 * @returns {string}
 */
function projectNameFromWorktree(worktree, os) {
  if (typeof worktree !== "string") return "";
  const norm = os === "windows" ? worktree.replaceAll("\\", "/") : worktree;
  const segments = norm
    .split("/")
    .filter((s) => s.length > 0 && !(os === "windows" && /^[A-Za-z]:$/.test(s)));
  for (let i = segments.length - 2; i >= 0; i--) {
    if (segments[i].endsWith("__worktrees") && segments[i].length > "__worktrees".length) {
      return segments[i].slice(0, -"__worktrees".length);
    }
  }
  return basenameOf(worktree, os);
}

/**
 * @param {Io} io
 * @param {string} hostPath
 * @param {string} content
 * @param {string} prefix
 * @returns {Promise<void>}
 */
async function writeTextViaPut(io, hostPath, content, prefix) {
  const tmpPath = join(
    tmpdir(),
    `lane-${prefix}-${process.pid}-${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    try {
      await writeFile(tmpPath, content, "utf8");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new LaneError("error", `Failed to stage temporary file '${tmpPath}': ${msg}`);
    }
    await io.put(tmpPath, hostPath);
  } finally {
    await unlink(tmpPath).catch(() => {});
  }
}

/**
 * Quote a single POSIX shell word, matching Rust `shlex::try_quote`.
 *
 * @param {string} s
 * @returns {string}
 */
export function shellQuote(s) {
  if (typeof s !== "string") {
    throw new LaneError("error", "shell argument must be a string");
  }
  if (s.includes("\0")) {
    throw new LaneError("error", "shell argument cannot contain NUL byte");
  }
  if (s.length === 0) return "''";
  if (SAFE_SHELL_WORD_RE.test(s)) return s;
  return `'${s.replaceAll("'", "'\\''")}'`;
}

/**
 * Format a POSIX shell launch line from an `AgentLaunch` and optional prompt sentence.
 *
 * @param {AgentLaunch} agentLaunch
 * @param {string | null} [promptSentence]
 * @returns {string}
 */
export function formatAgentLaunchLine(agentLaunch, promptSentence = null) {
  /** @type {string[]} */
  const parts = [];
  const envEntries = Object.entries(agentLaunch.env ?? {});
  if (envEntries.length > 0) {
    envEntries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    parts.push("env");
    for (const [key, val] of envEntries) {
      parts.push(`${key}=${shellQuote(val)}`);
    }
  }

  for (const tok of agentLaunch.argv) {
    parts.push(shellQuote(tok));
  }

  if (promptSentence !== null && promptSentence !== undefined && Array.isArray(agentLaunch.prompt)) {
    for (const tok of agentLaunch.prompt) {
      parts.push(shellQuote(tok.replaceAll("{prompt}", () => promptSentence)));
    }
  }

  return parts.join(" ");
}

/**
 * Format a POSIX shell launch line for a literal agent command while preserving
 * shell expansions in `rawCommand`.
 *
 * @param {string} rawCommand
 * @param {Record<string, string> | undefined} envPrefix
 * @param {string[] | null} promptTemplate
 * @param {string | null} [promptSentence]
 * @returns {string}
 */
function formatRawAgentCommand(rawCommand, envPrefix, promptTemplate, promptSentence = null) {
  /** @type {string[]} */
  const parts = [];
  const envEntries = Object.entries(envPrefix ?? {});
  if (envEntries.length > 0) {
    envEntries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    parts.push("env");
    for (const [key, val] of envEntries) {
      parts.push(`${key}=${shellQuote(val)}`);
    }
    parts.push(rawCommand.trimStart());
  } else {
    parts.push(rawCommand);
  }

  if (promptSentence !== null && promptSentence !== undefined && Array.isArray(promptTemplate)) {
    for (const tok of promptTemplate) {
      parts.push(shellQuote(tok.replaceAll("{prompt}", () => promptSentence)));
    }
  }

  return parts.join(" ");
}

/**
 * Deliver text to a running agent pane according to `agentLaunch.input` and `agentLaunch.bangDelay`.
 *
 * @param {LaneDriver} driver
 * @param {string} session
 * @param {string} text
 * @param {AgentLaunch} agentLaunch
 * @param {{ bangDelayMs?: number }} [opts]
 * @returns {Promise<void>}
 */
export async function deliverToAgent(driver, session, text, agentLaunch, opts = {}) {
  if (agentLaunch.input === "paste") {
    await driver.send(session, text, { submit: true, paste: true });
    return;
  }

  if (agentLaunch.bangDelay && text.startsWith("!")) {
    await driver.send(session, "!", { submit: false, paste: false });
    const delayMs = opts?.bangDelayMs ?? DEFAULT_BANG_DELAY_MS;
    if (delayMs > 0) {
      await sleep(delayMs);
    }
    await driver.send(session, text.slice(1), { submit: true, paste: false });
    return;
  }

  await driver.send(session, text, { submit: true, paste: false });
}

/**
 * Place a rendered brief file inside `opts.workingDir`, exclude `.lane/` in git `info/exclude`,
 * and return the prompt sentence naming the relative path.
 *
 * @param {Io} io
 * @param {{ workingDir: string, text: string, now?: Date }} opts
 * @returns {Promise<string>}
 */
export async function placeBrief(io, opts) {
  if (!opts || typeof opts.workingDir !== "string" || opts.workingDir.trim().length === 0) {
    throw new LaneError("error", "workingDir must be a non-empty string");
  }
  if (typeof opts.text !== "string") {
    throw new LaneError("error", "brief text must be a string");
  }
  const nowDate = resolveDate(opts.now);
  const compactIso = nowDate.toISOString().replace(/[-:.]/g, "");
  const suffix = randomBytes(8).toString("hex");
  const relPath = `.lane/brief-${compactIso}-${++briefSeq}-${suffix}.md`;
  const hostPath = joinHostPath(opts.workingDir, relPath, io.os);

  await writeTextViaPut(io, hostPath, opts.text, "brief");

  const res = await io.exec(["git", "rev-parse", "--git-common-dir"], { cwd: opts.workingDir });
  const rawCommonDir = res.code === 0 ? res.stdout.replace(/(?:\r?\n)+$/, "") : "";
  if (rawCommonDir.length > 0) {
    const commonDir = resolveHostPath(opts.workingDir, rawCommonDir, io.os);
    const excludePath = joinHostPath(commonDir, "info/exclude", io.os);
    const existing = await io.read(excludePath);
    const hasEntry =
      existing !== null &&
      existing.split("\n").some((line) => line.replace(/\r$/, "") === ".lane/");
    if (!hasEntry) {
      const prefix =
        existing !== null && existing.length > 0
          ? existing.endsWith("\n")
            ? existing
            : `${existing}\n`
          : "";
      const updated = `${prefix}# lane brief files\n.lane/\n`;
      await writeTextViaPut(io, excludePath, updated, "exclude");
    }
  }

  return `Read and follow the instructions in ${relPath}.`;
}

/**
 * Validate a single window's pane layout specifications.
 *
 * @param {PaneSpec[]} panes
 * @returns {void}
 */
export function validatePanesConfig(panes) {
  if (!Array.isArray(panes)) {
    throw new LaneError("error", "Pane configuration must be an array.");
  }

  let zoomCount = 0;

  for (let i = 0; i < panes.length; i++) {
    const pane = panes[i];

    if (pane.name !== null && pane.name !== undefined && pane.name.trim().length === 0) {
      throw new LaneError("error", `Pane ${i} has an empty 'name'.`);
    }

    if (i === 0) {
      if (pane.split !== null && pane.split !== undefined) {
        throw new LaneError("error", "First pane (index 0) cannot have a 'split' direction.");
      }
      if (
        (pane.size !== null && pane.size !== undefined) ||
        (pane.percentage !== null && pane.percentage !== undefined)
      ) {
        throw new LaneError("error", "First pane (index 0) cannot have 'size' or 'percentage'.");
      }
    } else {
      if (pane.split === null || pane.split === undefined) {
        throw new LaneError("error", `Pane ${i} must have a 'split' direction specified.`);
      }
      if (pane.split !== "horizontal" && pane.split !== "vertical") {
        throw new LaneError(
          "error",
          `Pane ${i} has invalid split direction '${String(pane.split)}'. Must be 'horizontal' or 'vertical'.`,
        );
      }
    }

    if (
      pane.size !== null &&
      pane.size !== undefined &&
      pane.percentage !== null &&
      pane.percentage !== undefined
    ) {
      throw new LaneError(
        "error",
        `Pane ${i} cannot have both 'size' and 'percentage' specified.`,
      );
    }

    if (
      pane.percentage !== null &&
      pane.percentage !== undefined &&
      (!Number.isInteger(pane.percentage) || pane.percentage < 1 || pane.percentage > 100)
    ) {
      throw new LaneError(
        "error",
        `Pane ${i} has invalid percentage ${pane.percentage}. Must be between 1 and 100.`,
      );
    }

    if (
      pane.target !== null &&
      pane.target !== undefined &&
      (!Number.isInteger(pane.target) || pane.target < 0 || pane.target >= i)
    ) {
      throw new LaneError(
        "error",
        `Pane ${i} has invalid target ${pane.target}. Target must reference a previously created pane (0-${Math.max(0, i - 1)}).`,
      );
    }

    if (pane.zoom) {
      zoomCount++;
    }
  }

  if (zoomCount > 1) {
    throw new LaneError("error", `Only one pane can have 'zoom: true' (found ${zoomCount}).`);
  }
}

/**
 * Validate a multi-window configuration from the `windows:` key.
 *
 * @param {Array<{ name: string | null, panes: PaneSpec[] }>} windows
 * @returns {void}
 */
export function validateWindowsConfig(windows) {
  if (!Array.isArray(windows) || windows.length === 0) {
    throw new LaneError("error", "'windows' list must not be empty.");
  }

  for (let i = 0; i < windows.length; i++) {
    const win = windows[i];
    try {
      validatePanesConfig(win.panes ?? []);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new LaneError("error", `Window ${i} (${win.name ?? "unnamed"}): ${msg}`);
    }
  }
}

/**
 * Return `true` if `cmd` contains an unquoted shell operator (`;`, `|`, `&`, or `\n`).
 *
 * @param {string} cmd
 * @returns {boolean}
 */
function hasUnquotedShellOperator(cmd) {
  let inSingle = false;
  let inDouble = false;
  const len = cmd.length;

  for (let i = 0; i < len; i++) {
    const ch = cmd[i];
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && i + 1 < len) {
        i++;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 < len) {
        i++;
      }
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === "\n") {
      return true;
    }
  }

  return false;
}

/**
 * Return `true` if `commandLine` invokes `<agent>` or the same executable stem as `agentCommand`.
 *
 * @param {string} commandLine
 * @param {string} agentCommand
 * @returns {boolean}
 */
export function isAgentCommand(commandLine, agentCommand) {
  if (typeof commandLine !== "string" || commandLine.trim().length === 0) {
    return false;
  }
  if (hasUnquotedShellOperator(commandLine)) {
    return false;
  }

  let parsedCmd;
  try {
    parsedCmd = parseAgentCommand(commandLine);
  } catch {
    return false;
  }

  if (parsedCmd.program === "<agent>") {
    return true;
  }

  if (typeof agentCommand !== "string" || agentCommand.trim().length === 0) {
    return false;
  }

  let parsedAgent;
  try {
    parsedAgent = parseAgentCommand(agentCommand);
  } catch {
    return false;
  }

  const cmdStem = extractExecutableStem(parsedCmd.program);
  const agentStem = extractExecutableStem(parsedAgent.program);
  return cmdStem.length > 0 && cmdStem === agentStem;
}

/**
 * Parse `<agent>`, `<agent> <extraArgs>`, `<agent:name>`, or `<agent:name> <extraArgs>`.
 *
 * @param {string} rawCommand
 * @returns {{ kind: "default", name: null, extraArgs: string } | { kind: "named", name: string, extraArgs: string } | null}
 */
export function parseAgentPlaceholder(rawCommand) {
  if (typeof rawCommand !== "string") return null;
  const trimmed = rawCommand.trim();
  if (trimmed === "<agent>") {
    return { kind: "default", name: null, extraArgs: "" };
  }
  const defaultWithArgs = /^<agent>\s+([\s\S]+)$/.exec(trimmed);
  if (defaultWithArgs) {
    return { kind: "default", name: null, extraArgs: defaultWithArgs[1].trim() };
  }
  if (trimmed.startsWith("<agent:")) {
    const closeIdx = trimmed.indexOf(">");
    if (closeIdx === -1) return null;
    const name = trimmed.slice("<agent:".length, closeIdx);
    if (name.trim().length === 0 || /\s/.test(name)) return null;
    const rest = trimmed.slice(closeIdx + 1);
    if (rest.length === 0) {
      return { kind: "named", name, extraArgs: "" };
    }
    if (/^\s+/.test(rest)) {
      return { kind: "named", name, extraArgs: rest.trim() };
    }
  }
  return null;
}

/**
 * @param {AgentLaunch | null | undefined} launch
 * @returns {string | null}
 */
function extractLaunchProgram(launch) {
  if (!launch || !Array.isArray(launch.argv) || launch.argv.length === 0) {
    return null;
  }
  try {
    return parseAgentCommand(launch.argv.map(shellQuote).join(" ")).program;
  } catch {
    return launch.argv[0] ?? null;
  }
}

/**
 * @param {AgentLaunch} launch
 * @param {string[]} extraArgs
 * @returns {AgentLaunch}
 */
function cloneLaunchWithExtraArgs(launch, extraArgs) {
  return {
    agent: launch.agent,
    kind: launch.kind,
    argv: [...launch.argv, ...extraArgs],
    env: { ...launch.env },
    prompt: launch.prompt ? [...launch.prompt] : null,
    input: launch.input,
    bangDelay: launch.bangDelay,
    nameCommand: launch.nameCommand ? [...launch.nameCommand] : null,
  };
}

/**
 * Inject `<agent>` into a window's pane list when `launch` is set and no pane already runs an agent.
 *
 * @param {PaneSpec[]} panes
 * @param {AgentLaunch | null} launch
 * @returns {PaneSpec[]}
 */
export function resolvePaneConfiguration(panes, launch) {
  if (launch === null || launch === undefined) {
    return panes;
  }

  const launchProgram = extractLaunchProgram(launch);
  const alreadyHasAgent = panes.some((pane) => {
    if (typeof pane.command !== "string" || pane.command.trim().length === 0) {
      return false;
    }
    const cmd = pane.command.trim();
    if (parseAgentPlaceholder(cmd) !== null) return true;
    if (hasUnquotedShellOperator(cmd)) return false;
    if (isKnownAgent(cmd)) return true;
    if (launchProgram !== null && isAgentCommand(cmd, launchProgram)) return true;
    if (launch.kind !== null && launch.kind !== undefined && isAgentCommand(cmd, launch.kind)) {
      return true;
    }
    return false;
  });

  if (alreadyHasAgent) {
    return panes;
  }

  const resolved = panes.map((pane) => ({ ...pane }));
  const isEmptyCommand = (/** @type {PaneSpec} */ p) =>
    p.command === null || p.command === undefined;

  const focusedEmptyIdx = resolved.findIndex((p) => p.focus && isEmptyCommand(p));
  if (focusedEmptyIdx !== -1) {
    resolved[focusedEmptyIdx].command = "<agent>";
    return resolved;
  }

  const firstEmptyIdx = resolved.findIndex((p) => isEmptyCommand(p));
  if (firstEmptyIdx !== -1) {
    resolved[firstEmptyIdx].command = "<agent>";
    return resolved;
  }

  if (resolved.length === 0) {
    return [
      {
        name: null,
        command: "<agent>",
        focus: true,
        zoom: false,
        split: null,
        size: null,
        percentage: null,
        target: null,
      },
    ];
  }

  return resolved;
}

/**
 * Classify a pane command into a plain shell, a resolved agent launch, or a raw non-agent command.
 *
 * @param {string | null | undefined} rawCommand
 * @param {AgentLaunch | null} launch
 * @param {Config["agents"]} [agents]
 * @param {{ resume?: boolean, fork?: { session: string, worktree?: string, cwd?: string } | null, env?: Record<string, string | undefined> }} [agentOpts]
 * @returns {ClassifiedPane}
 */
export function classifyPaneCommand(rawCommand, launch, agents = {}, agentOpts = {}) {
  if (typeof rawCommand !== "string" || rawCommand.trim().length === 0) {
    return { kind: "shell" };
  }

  const placeholder = parseAgentPlaceholder(rawCommand);
  if (placeholder !== null) {
    if (placeholder.kind === "default") {
      if (launch === null || launch === undefined) {
        return { kind: "shell" };
      }
      if (placeholder.extraArgs.length === 0) {
        return { kind: "agent", launch };
      }
      const extra = splitShellWords(placeholder.extraArgs);
      const hasConfigured =
        agents !== null &&
        agents !== undefined &&
        typeof agents === "object" &&
        Object.hasOwn(agents, launch.agent);
      /** @type {AgentLaunch} */
      let resolved;
      if (hasConfigured) {
        const mergedEntry = {
          ...agents[launch.agent],
          args: [...(agents[launch.agent].args ?? []), ...extra],
        };
        const mergedAgents = { ...agents, [launch.agent]: mergedEntry };
        resolved = resolveAgent(mergedAgents, launch.agent, agentOpts);
      } else if (typeof launch.agent === "string" && launch.agent.trim().length > 0) {
        const launchProgram = extractLaunchProgram(launch);
        let parsedAgent = null;
        try {
          parsedAgent = parseAgentCommand(launch.agent);
        } catch {
          parsedAgent = null;
        }
        if (
          parsedAgent !== null &&
          (launchProgram === null || parsedAgent.program === launchProgram)
        ) {
          const inlineKeys = new Set(parsedAgent.inlineEnv.map(([k]) => k));
          /** @type {Record<string, string>} */
          const inheritedEnv = {};
          for (const [k, v] of Object.entries(launch.env ?? {})) {
            if (!inlineKeys.has(k)) {
              inheritedEnv[k] = v;
            }
          }
          resolved = resolveAgent(
            {
              [launch.agent]: {
                command: launch.agent,
                type: launch.kind ?? null,
                args: extra,
                env: inheritedEnv,
              },
            },
            launch.agent,
            agentOpts,
          );
        } else if (Array.isArray(launch.argv) && launch.argv.length > 0) {
          resolved = resolveAgent(
            {
              [launch.agent]: {
                command: launch.argv.map(shellQuote).join(" "),
                type: launch.kind ?? null,
                args: extra,
                env: { ...(launch.env ?? {}) },
              },
            },
            launch.agent,
            agentOpts,
          );
        } else {
          resolved = cloneLaunchWithExtraArgs(launch, extra);
        }
      } else {
        resolved = cloneLaunchWithExtraArgs(launch, extra);
      }
      if (launch.prompt === null) {
        resolved = { ...resolved, prompt: null };
      }
      return { kind: "agent", launch: resolved };
    }

    if (placeholder.extraArgs.length === 0) {
      return { kind: "agent", launch: resolveAgent(agents, placeholder.name, agentOpts) };
    }

    const extra = splitShellWords(placeholder.extraArgs);
    const hasConfigured =
      agents !== null &&
      agents !== undefined &&
      typeof agents === "object" &&
      Object.hasOwn(agents, placeholder.name);
    const mergedEntry = hasConfigured
      ? {
          ...agents[placeholder.name],
          args: [...(agents[placeholder.name].args ?? []), ...extra],
        }
      : {
          command: placeholder.name,
          type: null,
          args: extra,
          env: {},
        };
    const mergedAgents = { ...(agents ?? {}), [placeholder.name]: mergedEntry };
    return { kind: "agent", launch: resolveAgent(mergedAgents, placeholder.name, agentOpts) };
  }

  if (hasUnquotedShellOperator(rawCommand)) {
    return { kind: "command", raw: rawCommand };
  }

  const launchProgram = extractLaunchProgram(launch);
  const matchesLaunch =
    launch !== null &&
    launch !== undefined &&
    ((launchProgram !== null && isAgentCommand(rawCommand, launchProgram)) ||
      (launch.kind !== null && launch.kind !== undefined && isAgentCommand(rawCommand, launch.kind)));

  if (matchesLaunch) {
    const parsed = parseAgentCommand(rawCommand);
    const inlineKeys = new Set(parsed.inlineEnv.map(([k]) => k));
    /** @type {Record<string, string>} */
    const inheritedEnv = {};
    for (const [k, v] of Object.entries(launch.env ?? {})) {
      if (!inlineKeys.has(k)) {
        inheritedEnv[k] = v;
      }
    }
    const syntheticKey = launch.agent || rawCommand;
    const resolved = resolveAgent(
      {
        [syntheticKey]: {
          command: rawCommand,
          type: launch.kind ?? null,
          args: [],
          env: inheritedEnv,
        },
      },
      syntheticKey,
      agentOpts,
    );
    const envPrefix =
      launchProgram !== null &&
      rawCommand.trimStart().startsWith(launchProgram) &&
      Object.keys(inheritedEnv).length > 0
        ? inheritedEnv
        : undefined;
    return envPrefix !== undefined
      ? { kind: "agent", launch: resolved, rawCommand, envPrefix }
      : { kind: "agent", launch: resolved, rawCommand };
  }

  if (isKnownAgent(rawCommand)) {
    return { kind: "agent", launch: resolveAgent(agents, rawCommand, agentOpts), rawCommand };
  }

  return { kind: "command", raw: rawCommand };
}

/**
 * Verify that an active prompt will be consumed by at least one agent pane.
 *
 * @param {ClassifiedPane[][]} classifiedWindows
 * @param {PaneSpec[]} allResolvedPanes
 * @param {AgentLaunch | null} launch
 * @param {boolean} runCommands
 * @returns {void}
 */
export function validatePromptConsumption(classifiedWindows, allResolvedPanes, launch, runCommands) {
  if (!runCommands) {
    throw new LaneError(
      "error",
      "Prompt provided (-p/-P/-e) but pane commands are disabled (--no-pane-cmds). The prompt would be ignored.",
    );
  }

  const hasAgentPane = classifiedWindows.some((panes) => panes.some((c) => c.kind === "agent"));
  if (hasAgentPane) {
    return;
  }

  if (launch === null || launch === undefined) {
    throw new LaneError(
      "error",
      "Prompt provided but no agent is configured to consume it. Set 'agent' in config or use -a/--agent flag.",
    );
  }

  const commands = allResolvedPanes.map((p) => p.command ?? "<shell>");
  throw new LaneError(
    "error",
    `Prompt provided, but no pane is configured to run the agent '${launch.agent}'.\nResolved pane commands: ${JSON.stringify(commands)}\nEnsure your panes config includes '<agent>' or runs the configured agent.`,
  );
}

/**
 * Start a multiplexer session for a lane from its resolved layout, agent launch, and brief.
 *
 * @param {LaneDriver} driver
 * @param {Io} io
 * @param {{
 *   host: string | null,
 *   name: string,
 *   cwd: string,
 *   worktree: string,
 *   launch: AgentLaunch | null,
 *   agents?: Config["agents"],
 *   agentOpts?: { resume?: boolean, fork?: { session: string, worktree?: string, cwd?: string } | null, env?: Record<string, string | undefined> },
 *   brief?: string | null,
 *   layout: SessionLayout,
 *   runCommands?: boolean,
 *   env?: Record<string, string>,
 *   focus?: boolean,
 *   project?: string,
 *   now?: Date | (() => Date),
 *   readyPollMs?: number,
 *   readyTimeoutMs?: number,
 *   bangDelayMs?: number,
 *   windowsModeHint?: string,
 * }} opts
 * @returns {Promise<{ session: string, launch: Lane["launch"] }>}
 */
export async function startSession(driver, io, opts) {
  const {
    host,
    name,
    cwd,
    worktree,
    launch = null,
    agents = {},
    agentOpts = {},
    brief = null,
    layout,
    runCommands = true,
    env,
    focus = true,
    project,
    now,
    readyPollMs = DEFAULT_READY_POLL_MS,
    readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS,
    bangDelayMs = DEFAULT_BANG_DELAY_MS,
    windowsModeHint = DEFAULT_WINDOWS_MODE_HINT,
  } = opts;

  const hasGroup = layout.sessionGrouping === "source_tab";
  const effectiveMode = hasGroup ? "window" : layout.mode;
  if (effectiveMode !== "window" && effectiveMode !== "session") {
    throw new LaneError(
      "error",
      `Invalid layout mode '${String(effectiveMode)}'. Must be 'window' or 'session'.`,
    );
  }

  const rawWindows = Array.isArray(layout.windows) ? layout.windows : [];
  if (layout.fromWindowsKey) {
    if (effectiveMode !== "session") {
      throw new LaneError(
        "error",
        `'windows' configuration requires 'mode: session'. ${windowsModeHint}`,
      );
    }
    validateWindowsConfig(rawWindows);
  } else {
    if (effectiveMode === "window" && rawWindows.length > 1) {
      throw new LaneError(
        "error",
        "Window mode supports only a single window; use 'mode: session' for multiple windows.",
      );
    }
    for (const win of rawWindows) {
      validatePanesConfig(win.panes ?? []);
    }
  }

  const normalizedWindows = rawWindows.length === 0 ? [{ name: null, panes: [] }] : rawWindows;
  const resolvedWindows = normalizedWindows.map((win) => ({
    name: win.name ?? null,
    panes: resolvePaneConfiguration(win.panes ?? [], launch),
  }));

  const classifiedWindows = resolvedWindows.map((win) =>
    win.panes.map((pane) =>
      runCommands ? classifyPaneCommand(pane.command, launch, agents, agentOpts) : { kind: "shell" },
    ),
  );

  const hasBrief = brief !== null && brief !== undefined;
  const deliverPrompt = hasBrief && !layout.promptFileOnly;
  if (deliverPrompt) {
    const allResolvedPanes = resolvedWindows.flatMap((win) => win.panes);
    validatePromptConsumption(classifiedWindows, allResolvedPanes, launch, runCommands);
  }

  /** @type {string | null} */
  let promptSentence = null;
  if (hasBrief) {
    const placedSentence = await placeBrief(io, {
      workingDir: cwd,
      text: brief,
      now: resolveDate(now),
    });
    if (deliverPrompt) {
      promptSentence = placedSentence;
    }
  }

  /** @type {AgentLaunch | null} */
  let primaryAgentLaunch = null;
  const isWindowsHost = io.os === "windows";

  /** @type {Window[]} */
  const outWindows = resolvedWindows.map((win, wIdx) => {
    /** @type {Pane[]} */
    const outPanes = win.panes.map((spec, pIdx) => {
      const classified = classifiedWindows[wIdx][pIdx];
      /** @type {Pane} */
      const pane = {};

      if (spec.name !== null && spec.name !== undefined) pane.name = spec.name;
      if (spec.zoom) {
        pane.zoom = true;
        pane.focus = true;
      } else if (spec.focus) {
        pane.focus = true;
      }
      if (spec.split !== null && spec.split !== undefined) pane.split = spec.split;
      if (spec.size !== null && spec.size !== undefined) pane.size = spec.size;
      if (spec.percentage !== null && spec.percentage !== undefined) {
        pane.percentage = spec.percentage;
      }
      if (spec.target !== null && spec.target !== undefined) pane.target = spec.target;

      if (!runCommands || classified.kind === "shell") {
        return pane;
      }

      if (classified.kind === "agent") {
        pane.agent = true;
        if (primaryAgentLaunch === null) {
          primaryAgentLaunch = classified.launch;
        }
        if (isWindowsHost) {
          const promptArgs =
            promptSentence !== null && Array.isArray(classified.launch.prompt)
              ? classified.launch.prompt.map((tok) =>
                  tok.replaceAll("{prompt}", () => promptSentence),
                )
              : [];
          pane.argv = [...classified.launch.argv, ...promptArgs];
          if (classified.launch.env && Object.keys(classified.launch.env).length > 0) {
            pane.env = { ...classified.launch.env };
          }
        } else if (classified.rawCommand !== undefined) {
          pane.run = formatRawAgentCommand(
            classified.rawCommand,
            classified.envPrefix,
            classified.launch.prompt,
            promptSentence,
          );
        } else {
          pane.run = formatAgentLaunchLine(classified.launch, promptSentence);
        }
        return pane;
      }

      if (isWindowsHost) {
        pane.argv = io.shellArgv(classified.raw);
      } else {
        pane.run = classified.raw;
      }
      return pane;
    });

    if (outPanes.length === 0) {
      outPanes.push({});
    }

    /** @type {Window} */
    const outWin = { panes: outPanes };
    if (win.name !== null && win.name !== undefined) {
      outWin.name = win.name;
    }
    return outWin;
  });

  /** @type {OpenOpts} */
  const openOpts = {
    name: sessionName(layout.windowPrefix ?? "", name),
    cwd,
    windows: outWindows,
    mode: effectiveMode,
    focus: Boolean(focus),
  };

  if (env !== undefined) {
    openOpts.env = { ...env };
  }
  if (effectiveMode === "window") {
    openOpts.after = layout.windowPlacement === "rightmost" ? "last" : "current";
  }
  if (hasGroup) {
    const groupProject =
      typeof project === "string" && project.trim().length > 0
        ? project.trim()
        : projectNameFromWorktree(worktree, io.os);
    openOpts.group = { project: groupProject };
  }

  const launchAt = resolveDate(now).toISOString();
  const session = await driver.open(host, openOpts);

  if (promptSentence !== null && primaryAgentLaunch !== null && primaryAgentLaunch.prompt === null) {
    const pollMs = typeof readyPollMs === "number" && readyPollMs >= 0 ? readyPollMs : DEFAULT_READY_POLL_MS;
    const timeoutMs =
      typeof readyTimeoutMs === "number" && readyTimeoutMs >= 0
        ? readyTimeoutMs
        : DEFAULT_READY_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;

    while (true) {
      const obs = await driver.status(session);
      if (Date.now() >= deadline) {
        throw new LaneError("timeout", "Timed out waiting for agent to start before sending brief");
      }
      if (obs !== null) {
        break;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new LaneError("timeout", "Timed out waiting for agent to start before sending brief");
      }
      await sleep(Math.min(pollMs, remaining));
    }

    await deliverToAgent(driver, session, promptSentence, primaryAgentLaunch, { bangDelayMs });
  }

  const laneLaunch =
    primaryAgentLaunch !== null &&
    primaryAgentLaunch.kind !== null &&
    driver.reportsState(primaryAgentLaunch.kind)
      ? { at: launchAt, prompted: promptSentence !== null }
      : null;

  return { session, launch: laneLaunch };
}
