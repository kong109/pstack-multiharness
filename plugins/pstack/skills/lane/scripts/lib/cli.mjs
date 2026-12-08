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
 * @param {string} raw
 * @returns {string}
 */
function normalizeLong(raw) {
  return raw.replace(/^--?/, "");
}

/**
 * @param {string | undefined} raw
 * @returns {string | null}
 */
function normalizeShort(raw) {
  if (typeof raw !== "string" || raw.length === 0) return null;
  const trimmed = raw.replace(/^-/, "");
  return trimmed.length === 1 ? trimmed : null;
}

/**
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
  if (cmd.stub !== undefined && typeof cmd.stub !== "boolean") {
    throw new LaneError("error", `invalid command "${cmd.name}" in ${source}: stub must be boolean`);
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
    if (flag.optionalValue !== undefined && typeof flag.optionalValue !== "boolean" && flag.optionalValue !== "space") {
      throw new LaneError("error", `invalid optionalValue for flag "${flag.long}" in command "${cmd.name}" (${source})`);
    }
    if (flag.optionalValue && (typeof flag.value !== "string" || flag.value.length === 0)) {
      throw new LaneError("error", `flag "${flag.long}" in command "${cmd.name}" (${source}) requires a non-empty value for optionalValue`);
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
  if (cmd.subcommands !== undefined && !Array.isArray(cmd.subcommands)) {
    throw new LaneError("error", `invalid command "${cmd.name}" in ${source}: subcommands must be an array`);
  }
  const hasSubcommands = Array.isArray(cmd.subcommands) && cmd.subcommands.length > 0;
  if (cmd.run !== undefined && typeof cmd.run !== "function") {
    throw new LaneError("error", `invalid command "${cmd.name}" in ${source}: run must be a function`);
  }
  if (cmd.run === undefined && !hasSubcommands) {
    throw new LaneError("error", `invalid command "${cmd.name}" in ${source}: run must be a function`);
  }
  if (cmd.stub === true) {
    if (typeof cmd.run !== "function") {
      throw new LaneError("error", `invalid command "${cmd.name}" in ${source}: stub command must provide run`);
    }
    if (cmd.flags.length > 0 || cmd.positionals.length > 0 || hasSubcommands) {
      throw new LaneError(
        "error",
        `invalid command "${cmd.name}" in ${source}: stub command cannot declare flags, positionals, or subcommands`,
      );
    }
  }
  if (Array.isArray(cmd.subcommands)) {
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
 * @typedef {{ long: string, short: string | null, takesValue: boolean, optionalValue: boolean | "space", repeat: boolean }} FlagDef
 * @typedef {{
 *   inheritedFlags: Command["flags"],
 *   inheritedValues: Record<string, unknown>,
 *   inheritedSeen: Set<string>,
 * }} InheritedFlagState
 */

/** @type {InheritedFlagState} */
const EMPTY_INHERITED = {
  inheritedFlags: [],
  inheritedValues: {},
  inheritedSeen: new Set(),
};

/**
 * @param {string | undefined} token
 * @returns {boolean}
 */
function isFlagShaped(token) {
  return typeof token === "string" && token.startsWith("-") && token.length > 1;
}

/**
 * @param {Command["flags"]} ownFlags
 * @param {InheritedFlagState} inherited
 */
function buildFlagState(ownFlags, inherited) {
  /** @type {Map<string, FlagDef>} */
  const longMap = new Map();
  /** @type {Map<string, FlagDef>} */
  const shortMap = new Map();
  /** @type {Record<string, unknown>} */
  const flags = {};
  /** @type {Set<string>} */
  const seenFlags = new Set();

  /** @param {Command["flags"][number]} rawFlag */
  const register = (rawFlag) => {
    const longName = normalizeLong(rawFlag.long);
    const shortName = normalizeShort(rawFlag.short);
    const takesValue = typeof rawFlag.value === "string" && rawFlag.value.length > 0;
    const optionalValue = rawFlag.optionalValue ?? false;
    const repeat = Boolean(rawFlag.repeat);
    const def = { long: longName, short: shortName, takesValue, optionalValue, repeat };
    const prev = longMap.get(longName);
    if (prev?.short && shortMap.get(prev.short) === prev) {
      shortMap.delete(prev.short);
    }
    longMap.set(longName, def);
    if (shortName) shortMap.set(shortName, def);
  };

  for (const rawFlag of inherited.inheritedFlags) register(rawFlag);
  for (const rawFlag of ownFlags ?? []) register(rawFlag);

  for (const def of longMap.values()) {
    if (def.takesValue) {
      if (def.repeat) flags[def.long] = [];
    } else {
      flags[def.long] = def.repeat ? 0 : false;
    }
  }

  for (const name of inherited.inheritedSeen) {
    seenFlags.add(name);
    if (Object.hasOwn(inherited.inheritedValues, name)) {
      const val = inherited.inheritedValues[name];
      flags[name] = Array.isArray(val) ? [...val] : val;
    }
  }

  /**
   * @param {FlagDef} def
   * @param {string | null} val
   */
  const recordFlag = (def, val) => {
    if (!def.repeat && seenFlags.has(def.long)) {
      throw new UsageError(`flag "--${def.long}" cannot be used multiple times`);
    }
    seenFlags.add(def.long);
    if (def.takesValue) {
      const recorded = def.optionalValue && val === null ? true : val;
      if (def.repeat) {
        if (!Array.isArray(flags[def.long])) flags[def.long] = [];
        /** @type {Array<string | boolean>} */ (flags[def.long]).push(
          /** @type {string | boolean} */ (recorded),
        );
      } else {
        flags[def.long] = recorded;
      }
    } else if (def.repeat) {
      flags[def.long] = (typeof flags[def.long] === "number" ? /** @type {number} */ (flags[def.long]) : 0) + 1;
    } else {
      flags[def.long] = true;
    }
  };

  return { longMap, shortMap, flags, seenFlags, recordFlag };
}

/**
 * Parse a single flag token (long or short cluster) starting at `argv[index]`.
 *
 * @param {string[]} argv
 * @param {number} index
 * @param {Map<string, FlagDef>} longMap
 * @param {Map<string, FlagDef>} shortMap
 * @param {(def: FlagDef, val: string | null) => void} recordFlag
 * @returns {{ kind: "help" } | { kind: "positional" } | { kind: "flag", nextIndex: number }}
 */
function parseFlagToken(argv, index, longMap, shortMap, recordFlag) {
  const token = argv[index];
  if (token === "-h" || token === "--help") {
    return { kind: "help" };
  }

  /** @param {FlagDef} def */
  function recordSeparateValue(def) {
    const next = argv[index + 1];
    if (def.optionalValue === true || (def.optionalValue === "space" && (next === undefined || next.startsWith("-")))) {
      recordFlag(def, null);
      return index;
    }
    if (next === undefined || isFlagShaped(next)) throw new UsageError(`flag "--${def.long}" requires a value`);
    recordFlag(def, next);
    return index + 1;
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
        return { kind: "flag", nextIndex: index };
      }
      return { kind: "flag", nextIndex: recordSeparateValue(def) };
    }
    if (inlineVal !== null) {
      throw new UsageError(`flag "--${rawName}" does not take a value`);
    }
    recordFlag(def, null);
    return { kind: "flag", nextIndex: index };
  }

  if (token.startsWith("-") && token.length > 1) {
    const cluster = token.slice(1);
    let nextIndex = index;
    for (let j = 0; j < cluster.length; j++) {
      const ch = cluster[j];
      if (ch === "h") {
        return { kind: "help" };
      }
      const def = shortMap.get(ch);
      if (!def) {
        throw new UsageError(`unknown flag "-${ch}"`);
      }
      if (def.takesValue) {
        if (j + 1 < cluster.length) {
          if (!def.optionalValue) {
            recordFlag(def, cluster.slice(j + 1));
            break;
          }
          if (cluster[j + 1] === "=") {
            recordFlag(def, cluster.slice(j + 2));
            break;
          }
          recordFlag(def, null);
          continue;
        }
        nextIndex = recordSeparateValue(def);
        break;
      }
      recordFlag(def, null);
    }
    return { kind: "flag", nextIndex };
  }

  return { kind: "positional" };
}

/**
 * Scan leading parent flags before the first non-flag token or `--`.
 *
 * @param {Command} command
 * @param {string[]} argv
 * @param {InheritedFlagState} inherited
 * @returns {{
 *   help: boolean,
 *   flags: Record<string, unknown>,
 *   seenFlags: Set<string>,
 *   rest: string[],
 *   afterDoubleDash: boolean,
 * }}
 */
function parseLeadingFlags(command, argv, inherited) {
  const { longMap, shortMap, flags, seenFlags, recordFlag } = buildFlagState(command.flags ?? [], inherited);

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--") {
      return { help: false, flags, seenFlags, rest: argv.slice(i + 1), afterDoubleDash: true };
    }
    const res = parseFlagToken(argv, i, longMap, shortMap, recordFlag);
    if (res.kind === "help") {
      return { help: true, flags: {}, seenFlags: new Set(), rest: [], afterDoubleDash: false };
    }
    if (res.kind === "flag") {
      i = res.nextIndex;
      continue;
    }
    return { help: false, flags, seenFlags, rest: argv.slice(i), afterDoubleDash: false };
  }

  return { help: false, flags, seenFlags, rest: [], afterDoubleDash: false };
}

/**
 * @param {Command} command
 * @param {string[]} argv
 * @param {InheritedFlagState} inherited
 * @returns {{ help: boolean, flags: Record<string, unknown>, positionals: Record<string, unknown>, _: string[], afterDoubleDash: string[] }}
 */
function parseArgsInternal(command, argv, inherited) {
  const { longMap, shortMap, flags, recordFlag } = buildFlagState(command.flags ?? [], inherited);

  /** @type {string[]} */
  const rawPositionals = [];
  /** @type {string[]} */
  const postDoubleDash = [];
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];

    if (afterDoubleDash) {
      rawPositionals.push(token);
      postDoubleDash.push(token);
      continue;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }

    const res = parseFlagToken(argv, i, longMap, shortMap, recordFlag);
    if (res.kind === "help") {
      return { help: true, flags: {}, positionals: {}, _: [], afterDoubleDash: [] };
    }
    if (res.kind === "flag") {
      i = res.nextIndex;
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

  return { help: false, flags, positionals, _: rawPositionals, afterDoubleDash: postDoubleDash };
}

/**
 * Parse `argv` strictly against `command.flags` and `command.positionals`.
 *
 * Returns `{ help: true, flags: {}, positionals: {}, _: [], afterDoubleDash: [] }` when `-h` or `--help`
 * appears before `--`. Otherwise returns `{ help: false, flags, positionals, _, afterDoubleDash }`,
 * where `flags` is indexed by normalized long names without leading dashes,
 * `positionals` is indexed by positional `name`, `_` holds the raw positional tokens,
 * and `afterDoubleDash` holds only tokens that appeared after `--`.
 *
 * With `optionalValue: true`, only `=` introduces a value. With `optionalValue: "space"`,
 * a value can also be the next token if it does not start with `-`. A bare flag records `true`.
 *
 * Throws `UsageError` (exit code 2) on unknown flags, missing flag values,
 * repeated non-repeatable flags, missing required positionals, or unexpected extra positionals.
 * Command handlers throw `UsageError` (exit code 2) for conflicting flags.
 *
 * @param {Command} command
 * @param {string[]} argv
 * @returns {{ help: boolean, flags: Record<string, unknown>, positionals: Record<string, unknown>, _: string[], afterDoubleDash: string[] }}
 */
export function parseArgs(command, argv) {
  return parseArgsInternal(command, argv, EMPTY_INHERITED);
}

/**
 * @returns {string}
 */
function readVersion() {
  const pluginJsonUrl = new URL("../../../../.claude-plugin/plugin.json", import.meta.url);
  try {
    const parsed = JSON.parse(readFileSync(pluginJsonUrl, "utf8"));
    if (typeof parsed?.version === "string" && parsed.version.trim().length > 0) {
      return parsed.version.trim();
    }
  } catch {}

  const versionFileUrl = new URL("../../../../../../VERSION", import.meta.url);
  try {
    const text = readFileSync(versionFileUrl, "utf8").trim();
    if (text.length > 0) return text;
  } catch {}

  return "0.0.0-dev";
}

/**
 * @param {Array<[string, string]>} rows
 * @returns {string[]}
 */
function formatRows(rows) {
  const width = rows.reduce((max, [left]) => Math.max(max, left.length), 0);
  return rows.map(([left, right]) => (right ? `  ${left.padEnd(width + 2)}${right}` : `  ${left}`));
}

/**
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
    let valuePart = "";
    if (flag.value) {
      if (flag.optionalValue === "space") valuePart = ` [<${flag.value}>]`;
      else if (flag.optionalValue) valuePart = `[=<${flag.value}>]`;
      else valuePart = ` <${flag.value}>`;
    }
    const left = shortName ? `-${shortName}, --${longName}${valuePart}` : `--${longName}${valuePart}`;
    return /** @type {[string, string]} */ ([left, flag.summary]);
  });
  flagRows.push(["-h, --help", "Show help"]);

  lines.push("", "Options:", ...formatRows(flagRows));
  return `${lines.join("\n")}\n`;
}

/**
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
 * @param {Command} cmd
 * @param {string[]} argv
 * @param {Context} context
 * @param {string[]} pathTokens
 * @param {InheritedFlagState} [inherited]
 * @returns {Promise<number>}
 */
async function dispatchCommand(cmd, argv, context, pathTokens, inherited = EMPTY_INHERITED) {
  if (cmd.stub === true) {
    const ddIdx = argv.indexOf("--");
    const beforeDd = ddIdx === -1 ? argv : argv.slice(0, ddIdx);
    if (beforeDd.some((tok) => tok === "-h" || tok === "--help")) {
      context.stdout.write(formatCommandHelp(cmd, pathTokens));
      return 0;
    }
    return await /** @type {NonNullable<Command["run"]>} */ (cmd.run)(context, {
      flags: {},
      positionals: {},
      _: argv,
      afterDoubleDash: ddIdx === -1 ? [] : argv.slice(ddIdx + 1),
    });
  }

  if (Array.isArray(cmd.subcommands) && cmd.subcommands.length > 0) {
    const leading = parseLeadingFlags(cmd, argv, inherited);
    if (leading.help) {
      context.stdout.write(formatCommandHelp(cmd, pathTokens));
      return 0;
    }

    if (leading.rest.length === 0) {
      if (typeof cmd.run === "function") {
        const parsed = parseArgsInternal(cmd, argv, inherited);
        /** @type {Record<string, unknown>} */
        const runArgs = {
          ...parsed.flags,
          ...parsed.positionals,
          flags: parsed.flags,
          positionals: parsed.positionals,
          _: parsed._,
          afterDoubleDash: parsed.afterDoubleDash,
        };
        return await cmd.run(context, runArgs);
      }
      context.stderr.write(formatCommandHelp(cmd, pathTokens));
      return USAGE_EXIT;
    }

    if (!leading.afterDoubleDash) {
      const subCmd = findCommand(cmd.subcommands, leading.rest[0]);
      if (subCmd) {
        /** @type {InheritedFlagState} */
        const nextInherited = {
          inheritedFlags: [...inherited.inheritedFlags, ...(cmd.flags ?? [])],
          inheritedValues: leading.flags,
          inheritedSeen: leading.seenFlags,
        };
        return dispatchCommand(
          subCmd,
          leading.rest.slice(1),
          context,
          [...pathTokens, subCmd.name],
          nextInherited,
        );
      }
    }

    if ((cmd.positionals ?? []).length > 0 && typeof cmd.run === "function") {
      const parsed = parseArgsInternal(cmd, argv, inherited);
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
        afterDoubleDash: parsed.afterDoubleDash,
      };
      return await cmd.run(context, runArgs);
    }

    if (leading.afterDoubleDash) {
      throw new UsageError(`unexpected argument "${leading.rest[0]}"`);
    }
    context.stderr.write(`Error: unknown subcommand "${leading.rest[0]}" for "${pathTokens.join(" ")}"\n`);
    return USAGE_EXIT;
  }

  const parsed = parseArgsInternal(cmd, argv, inherited);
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
    afterDoubleDash: parsed.afterDoubleDash,
  };
  return await /** @type {NonNullable<Command["run"]>} */ (cmd.run)(context, runArgs);
}

/**
 * @param {Command[]} commands
 * @param {string[]} tokens
 * @param {Context} context
 * @returns {number}
 */
function dispatchHelp(commands, tokens, context) {
  if (tokens.length === 0 || (tokens.length === 1 && (tokens[0] === "-h" || tokens[0] === "--help"))) {
    context.stdout.write(formatTopHelp(commands));
    return 0;
  }
  let current = findCommand(commands, tokens[0]);
  if (!current) {
    context.stderr.write(`Error: unknown command "${tokens[0]}"\n`);
    return USAGE_EXIT;
  }
  const pathTokens = ["lane", current.name];
  for (let i = 1; i < tokens.length; i++) {
    const next = findCommand(current.subcommands ?? [], tokens[i]);
    if (!next) {
      context.stderr.write(`Error: unknown command "${tokens[i]}" for "${pathTokens.join(" ")}"\n`);
      return USAGE_EXIT;
    }
    current = next;
    pathTokens.push(current.name);
  }
  context.stdout.write(formatCommandHelp(current, pathTokens));
  return 0;
}

/**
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
      if (first === "help") {
        return dispatchHelp(commands, argv.slice(1), context);
      }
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
