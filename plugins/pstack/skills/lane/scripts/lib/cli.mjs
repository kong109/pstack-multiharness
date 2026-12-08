import { readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EXIT, LaneError, NAME } from "./errors.mjs";

/**
 * @typedef {import("./types.mjs").Command} Command
 * @typedef {import("./types.mjs").Context} Context
 */

const USAGE_EXIT = 2;

/**
 * Thrown when CLI arguments fail validation against a command definition.
 */
export class UsageError extends Error {
  /**
   * @param {string} message
   */
  constructor(message) {
    super(message);
    this.name = "UsageError";
  }
}

/**
 * Strip leading dashes from a long flag definition.
 * @param {string} raw
 * @returns {string}
 */
function normalizeLong(raw) {
  return raw.replace(/^--?/, "");
}

/**
 * Strip leading dash from a short flag definition.
 * @param {string | undefined} raw
 * @returns {string | null}
 */
function normalizeShort(raw) {
  if (typeof raw !== "string" || raw.length === 0) return null;
  const trimmed = raw.replace(/^-/, "");
  return trimmed.length === 1 ? trimmed : null;
}

/**
 * Validate a single command object loaded from disk.
 * @param {unknown} candidate
 * @param {string} source
 * @returns {Command}
 */
function validateCommand(candidate, source) {
  if (!candidate || typeof candidate !== "object") {
    throw new LaneError("error", `invalid command export in ${source}: expected an object`);
  }
  const cmd = /** @type {Record<string, unknown>} */ (candidate);
  if (typeof cmd.name !== "string" || cmd.name.length === 0) {
    throw new LaneError("error", `invalid command in ${source}: missing name`);
  }
  if (!Array.isArray(cmd.aliases) || !cmd.aliases.every((a) => typeof a === "string" && a.length > 0)) {
    throw new LaneError("error", `invalid command "${cmd.name}" in ${source}: aliases must be a string array`);
  }
  if (typeof cmd.summary !== "string") {
    throw new LaneError("error", `invalid command "${cmd.name}" in ${source}: missing summary`);
  }
  if (cmd.hidden !== undefined && typeof cmd.hidden !== "boolean") {
    throw new LaneError("error", `invalid command "${cmd.name}" in ${source}: hidden must be boolean`);
  }
  if (!Array.isArray(cmd.flags)) {
    throw new LaneError("error", `invalid command "${cmd.name}" in ${source}: flags must be an array`);
  }
  for (const flag of cmd.flags) {
    if (!flag || typeof flag !== "object" || typeof flag.long !== "string" || normalizeLong(flag.long).length === 0) {
      throw new LaneError("error", `invalid flag definition in command "${cmd.name}" (${source})`);
    }
    if (typeof flag.summary !== "string") {
      throw new LaneError("error", `flag "${flag.long}" in command "${cmd.name}" (${source}) missing summary`);
    }
    if (flag.short !== undefined && normalizeShort(flag.short) === null) {
      throw new LaneError("error", `invalid short flag "${flag.short}" in command "${cmd.name}" (${source})`);
    }
  }
  if (!Array.isArray(cmd.positionals)) {
    throw new LaneError("error", `invalid command "${cmd.name}" in ${source}: positionals must be an array`);
  }
  for (let i = 0; i < cmd.positionals.length; i++) {
    const pos = cmd.positionals[i];
    if (!pos || typeof pos !== "object" || typeof pos.name !== "string" || pos.name.length === 0) {
      throw new LaneError("error", `invalid positional definition in command "${cmd.name}" (${source})`);
    }
    if (pos.variadic && i !== cmd.positionals.length - 1) {
      throw new LaneError("error", `variadic positional "${pos.name}" in command "${cmd.name}" must be last`);
    }
  }
  if (typeof cmd.run !== "function") {
    throw new LaneError("error", `invalid command "${cmd.name}" in ${source}: run must be a function`);
  }
  if (cmd.subcommands !== undefined) {
    if (!Array.isArray(cmd.subcommands)) {
      throw new LaneError("error", `invalid command "${cmd.name}" in ${source}: subcommands must be an array`);
    }
    const subSeen = new Set();
    for (const sub of cmd.subcommands) {
      const validSub = validateCommand(sub, `${source}:${cmd.name}`);
      for (const token of [validSub.name, ...validSub.aliases]) {
        if (subSeen.has(token)) {
          throw new LaneError("error", `duplicate subcommand name or alias "${token}" in "${cmd.name}"`);
        }
        subSeen.add(token);
      }
    }
  }
  return /** @type {Command} */ (candidate);
}

/**
 * Scan a directory of `*.mjs` command modules, validate each exported `command`,
 * reject duplicate names or aliases, and return commands sorted by `name`.
 *
 * @param {string} dir
 * @returns {Promise<Command[]>}
 */
export async function loadCommands(dir) {
  let entries;
  try {
    entries = await readdir(dir);
  } catch (err) {
    throw new LaneError(
      "error",
      `failed to read commands directory "${dir}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const files = entries
    .filter((entry) => entry.endsWith(".mjs"))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  /** @type {Command[]} */
  const commands = [];
  /** @type {Map<string, string>} */
  const seen = new Map();

  for (const file of files) {
    const fullPath = join(dir, file);
    const mod = await import(pathToFileURL(fullPath).href);
    const cmd = validateCommand(mod.command, file);

    for (const token of [cmd.name, ...cmd.aliases]) {
      if (seen.has(token)) {
        throw new LaneError(
          "error",
          `duplicate command name or alias "${token}" in ${file} (already defined by ${seen.get(token)})`,
        );
      }
      seen.set(token, file);
    }

    commands.push(cmd);
  }

  return commands.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * Parse `argv` strictly against `command.flags` and `command.positionals`.
 *
 * Returns `{ help: true, flags: {}, positionals: {}, _: [] }` when `-h` or `--help`
 * appears before `--`. Otherwise returns `{ help: false, flags, positionals, _ }`,
 * where `flags` is indexed by normalized long names without leading dashes,
 * `positionals` is indexed by positional `name`, and `_` holds the raw positional tokens.
 *
 * Throws `UsageError` (exit code 2) on unknown flags, missing flag values,
 * missing required positionals, or unexpected extra positionals.
 *
 * @param {Command} command
 * @param {string[]} argv
 * @returns {{ help: boolean, flags: Record<string, unknown>, positionals: Record<string, unknown>, _: string[] }}
 */
export function parseArgs(command, argv) {
  /** @type {Map<string, { long: string, short: string | null, takesValue: boolean, repeat: boolean }>} */
  const longMap = new Map();
  /** @type {Map<string, { long: string, short: string | null, takesValue: boolean, repeat: boolean }>} */
  const shortMap = new Map();
  /** @type {Record<string, unknown>} */
  const flags = {};

  for (const rawFlag of command.flags ?? []) {
    const longName = normalizeLong(rawFlag.long);
    const shortName = normalizeShort(rawFlag.short);
    const takesValue = typeof rawFlag.value === "string" && rawFlag.value.length > 0;
    const repeat = Boolean(rawFlag.repeat);
    const def = { long: longName, short: shortName, takesValue, repeat };
    longMap.set(longName, def);
    if (shortName) shortMap.set(shortName, def);

    if (takesValue) {
      if (repeat) flags[longName] = [];
    } else {
      flags[longName] = repeat ? 0 : false;
    }
  }

  /**
   * @param {{ long: string, takesValue: boolean, repeat: boolean }} def
   * @param {string | null} val
   */
  const recordFlag = (def, val) => {
    if (def.takesValue) {
      if (def.repeat) {
        /** @type {string[]} */ (flags[def.long]).push(/** @type {string} */ (val));
      } else {
        flags[def.long] = val;
      }
    } else if (def.repeat) {
      flags[def.long] = /** @type {number} */ (flags[def.long]) + 1;
    } else {
      flags[def.long] = true;
    }
  };

  /** @type {string[]} */
  const rawPositionals = [];
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];

    if (afterDoubleDash) {
      rawPositionals.push(token);
      continue;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (token === "-h" || token === "--help") {
      return { help: true, flags: {}, positionals: {}, _: [] };
    }

    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      const rawName = eqIdx === -1 ? token.slice(2) : token.slice(2, eqIdx);
      const inlineVal = eqIdx === -1 ? null : token.slice(eqIdx + 1);
      const def = longMap.get(rawName);
      if (!def) {
        throw new UsageError(`unknown flag "--${rawName}"`);
      }
      if (def.takesValue) {
        if (inlineVal !== null) {
          recordFlag(def, inlineVal);
        } else if (i + 1 < argv.length) {
          recordFlag(def, argv[++i]);
        } else {
          throw new UsageError(`flag "--${rawName}" requires a value`);
        }
      } else {
        if (inlineVal !== null) {
          throw new UsageError(`flag "--${rawName}" does not take a value`);
        }
        recordFlag(def, null);
      }
      continue;
    }

    if (token.startsWith("-") && token.length > 1) {
      const cluster = token.slice(1);
      for (let j = 0; j < cluster.length; j++) {
        const ch = cluster[j];
        if (ch === "h") {
          return { help: true, flags: {}, positionals: {}, _: [] };
        }
        const def = shortMap.get(ch);
        if (!def) {
          throw new UsageError(`unknown flag "-${ch}"`);
        }
        if (def.takesValue) {
          if (j + 1 < cluster.length) {
            recordFlag(def, cluster.slice(j + 1));
            break;
          }
          if (i + 1 < argv.length) {
            recordFlag(def, argv[++i]);
          } else {
            throw new UsageError(`flag "-${ch}" requires a value`);
          }
        } else {
          recordFlag(def, null);
        }
      }
      continue;
    }

    rawPositionals.push(token);
  }

  /** @type {Record<string, unknown>} */
  const positionals = {};
  let posIdx = 0;

  for (const spec of command.positionals ?? []) {
    if (spec.variadic) {
      const rest = rawPositionals.slice(posIdx);
      if (spec.required && rest.length === 0) {
        throw new UsageError(`missing required argument <${spec.name}>`);
      }
      positionals[spec.name] = rest;
      posIdx = rawPositionals.length;
    } else if (posIdx < rawPositionals.length) {
      positionals[spec.name] = rawPositionals[posIdx++];
    } else if (spec.required) {
      throw new UsageError(`missing required argument <${spec.name}>`);
    } else {
      positionals[spec.name] = undefined;
    }
  }

  if (posIdx < rawPositionals.length) {
    throw new UsageError(`unexpected argument "${rawPositionals[posIdx]}"`);
  }

  return { help: false, flags, positionals, _: rawPositionals };
}

/**
 * Read the lane tool version from the plugin manifest or repository VERSION file.
 * @returns {string}
 */
function readVersion() {
  const pluginJsonUrl = new URL("../../../../.claude-plugin/plugin.json", import.meta.url);
  try {
    const parsed = JSON.parse(readFileSync(pluginJsonUrl, "utf8"));
    if (typeof parsed?.version === "string" && parsed.version.trim().length > 0) {
      return parsed.version.trim();
    }
  } catch {
    // fall through to repo VERSION file
  }

  const versionFileUrl = new URL("../../../../../../VERSION", import.meta.url);
  try {
    const text = readFileSync(versionFileUrl, "utf8").trim();
    if (text.length > 0) return text;
  } catch {
    // fall through to dev default
  }

  return "0.0.0-dev";
}

/**
 * Render aligned two-column rows for help output.
 * @param {Array<[string, string]>} rows
 * @returns {string[]}
 */
function formatRows(rows) {
  const width = rows.reduce((max, [left]) => Math.max(max, left.length), 0);
  return rows.map(([left, right]) => (right ? `  ${left.padEnd(width + 2)}${right}` : `  ${left}`));
}

/**
 * Format top-level CLI help text listing only non-hidden commands.
 * @param {Command[]} commands
 * @returns {string}
 */
function formatTopHelp(commands) {
  const visible = commands.filter((cmd) => !cmd.hidden);
  const lines = ["Usage: lane <command> [options]", ""];

  if (visible.length > 0) {
    lines.push("Commands:");
    const rows = visible.map((cmd) => {
      const label = cmd.aliases.length > 0 ? `${cmd.name}, ${cmd.aliases.join(", ")}` : cmd.name;
      return /** @type {[string, string]} */ ([label, cmd.summary]);
    });
    lines.push(...formatRows(rows), "");
  }

  lines.push("Options:");
  lines.push(
    ...formatRows([
      ["-h, --help", "Show help"],
      ["-V, --version", "Show version"],
    ]),
  );

  return `${lines.join("\n")}\n`;
}

/**
 * Format help text for a single command or subcommand.
 * @param {Command} cmd
 * @param {string[]} pathTokens
 * @returns {string}
 */
function formatCommandHelp(cmd, pathTokens) {
  const visibleSubs = (cmd.subcommands ?? []).filter((sub) => !sub.hidden);
  const usageParts = [...pathTokens];

  if ((cmd.subcommands ?? []).length > 0) {
    usageParts.push("<subcommand>");
  } else {
    if ((cmd.flags ?? []).length > 0) usageParts.push("[options]");
    for (const pos of cmd.positionals ?? []) {
      const suffix = pos.variadic ? "..." : "";
      usageParts.push(pos.required ? `<${pos.name}${suffix}>` : `[${pos.name}${suffix}]`);
    }
  }

  const lines = [`Usage: ${usageParts.join(" ")}`];
  if (cmd.summary) {
    lines.push("", cmd.summary);
  }

  if (visibleSubs.length > 0) {
    lines.push("", "Subcommands:");
    const rows = visibleSubs.map((sub) => {
      const label = sub.aliases.length > 0 ? `${sub.name}, ${sub.aliases.join(", ")}` : sub.name;
      return /** @type {[string, string]} */ ([label, sub.summary]);
    });
    lines.push(...formatRows(rows));
  }

  if ((cmd.positionals ?? []).length > 0) {
    lines.push("", "Arguments:");
    const rows = cmd.positionals.map((pos) => {
      const suffix = pos.variadic ? "..." : "";
      const label = pos.required ? `<${pos.name}${suffix}>` : `[${pos.name}${suffix}]`;
      const desc = pos.required ? "required" : "optional";
      return /** @type {[string, string]} */ ([label, desc]);
    });
    lines.push(...formatRows(rows));
  }

  const flagRows = (cmd.flags ?? []).map((flag) => {
    const longName = normalizeLong(flag.long);
    const shortName = normalizeShort(flag.short);
    const valuePart = flag.value ? ` <${flag.value}>` : "";
    const left = shortName ? `-${shortName}, --${longName}${valuePart}` : `--${longName}${valuePart}`;
    return /** @type {[string, string]} */ ([left, flag.summary]);
  });
  flagRows.push(["-h, --help", "Show help"]);

  lines.push("", "Options:", ...formatRows(flagRows));
  return `${lines.join("\n")}\n`;
}

/**
 * Find a command matching `token` by name or alias (including hidden commands).
 * @param {Command[]} commands
 * @param {string} token
 * @returns {Command | null}
 */
function findCommand(commands, token) {
  for (const cmd of commands) {
    if (cmd.name === token || cmd.aliases.includes(token)) return cmd;
  }
  return null;
}

/**
 * Dispatch a resolved command (and any nested subcommands).
 *
 * Commands receive `args` containing both structured properties
 * (`args.flags`, `args.positionals`, `args._`) and top-level flag/positional fields
 * for ergonomic access.
 *
 * @param {Command} cmd
 * @param {string[]} argv
 * @param {Context} context
 * @param {string[]} pathTokens
 * @returns {Promise<number>}
 */
async function dispatchCommand(cmd, argv, context, pathTokens) {
  if (Array.isArray(cmd.subcommands) && cmd.subcommands.length > 0) {
    if (argv.length === 0) {
      context.stderr.write(formatCommandHelp(cmd, pathTokens));
      return USAGE_EXIT;
    }
    const subToken = argv[0];
    if (subToken === "-h" || subToken === "--help") {
      context.stdout.write(formatCommandHelp(cmd, pathTokens));
      return 0;
    }
    if (subToken.startsWith("-")) {
      context.stderr.write(`Error: unknown flag "${subToken}"\n`);
      return USAGE_EXIT;
    }
    const subCmd = findCommand(cmd.subcommands, subToken);
    if (!subCmd) {
      context.stderr.write(`Error: unknown subcommand "${subToken}" for "${pathTokens.join(" ")}"\n`);
      return USAGE_EXIT;
    }
    return dispatchCommand(subCmd, argv.slice(1), context, [...pathTokens, subCmd.name]);
  }

  const parsed = parseArgs(cmd, argv);
  if (parsed.help) {
    context.stdout.write(formatCommandHelp(cmd, pathTokens));
    return 0;
  }

  /** @type {Record<string, unknown>} */
  const runArgs = {
    ...parsed.flags,
    ...parsed.positionals,
    flags: parsed.flags,
    positionals: parsed.positionals,
    _: parsed._,
  };
  return await cmd.run(context, runArgs);
}

/**
 * Main CLI entry point.
 *
 * @param {string[]} argv
 * @param {Context} context
 * @param {{ commandsDir?: string }} [opts]
 * @returns {Promise<number>}
 */
export async function main(argv, context, opts = {}) {
  const commandsDir = opts.commandsDir ?? fileURLToPath(new URL("./commands", import.meta.url));

  try {
    if (argv.length > 0 && (argv[0] === "--version" || argv[0] === "-V")) {
      const version = readVersion();
      const lanePath = fileURLToPath(new URL("../lane.mjs", import.meta.url));
      context.stdout.write(`lane ${version} (${lanePath})\n`);
      return 0;
    }

    const commands = await loadCommands(commandsDir);

    if (argv.length === 0) {
      context.stderr.write(formatTopHelp(commands));
      return USAGE_EXIT;
    }

    const first = argv[0];
    if (first === "--help" || first === "-h") {
      context.stdout.write(formatTopHelp(commands));
      return 0;
    }
    if (first.startsWith("-")) {
      context.stderr.write(`Error: unknown flag "${first}"\n`);
      return USAGE_EXIT;
    }

    const cmd = findCommand(commands, first);
    if (!cmd) {
      context.stderr.write(`Error: unknown command "${first}"\n`);
      return USAGE_EXIT;
    }

    return await dispatchCommand(cmd, argv.slice(1), context, ["lane", cmd.name]);
  } catch (err) {
    if (err instanceof UsageError) {
      context.stderr.write(`Error: ${err.message}\n`);
      return USAGE_EXIT;
    }
    if (err instanceof LaneError) {
      if (Object.hasOwn(NAME, err.kind)) {
        const label = NAME[/** @type {keyof typeof NAME} */ (err.kind)];
        context.stderr.write(`Error: ${label}: ${err.message}\n`);
      } else {
        context.stderr.write(`Error: ${err.message}\n`);
      }
      return EXIT[err.kind] ?? EXIT.error;
    }
    const msg = err instanceof Error ? err.message : String(err);
    context.stderr.write(`Error: ${msg}\n`);
    return EXIT.error;
  }
}
