import { fileURLToPath } from "node:url";
import { loadCommands, UsageError } from "../cli.mjs";

/**
 * @typedef {import("../types.mjs").Command} Command
 * @typedef {"handles" | "branches"} DynamicKind
 * @typedef {"none" | "required" | "equals-only" | "space-optional"} FlagValueMode
 *
 * @typedef {object} CompletionFlag
 * @property {string} long
 * @property {string | null} short
 * @property {FlagValueMode} valueMode
 * @property {boolean} repeat
 * @property {string | null} valueName
 * @property {string} summary
 * @property {DynamicKind | null} dynamic
 *
 * @typedef {object} CompletionCommand
 * @property {string} name
 * @property {string[]} aliases
 * @property {string[]} tokens
 * @property {string[]} path
 * @property {string} summary
 * @property {CompletionFlag[]} flags
 * @property {CompletionCommand[]} subcommands
 * @property {DynamicKind | null} dynamicPositional
 * @property {string[] | null} staticPositionals
 * @property {Record<string, DynamicKind>} flagValueDynamics
 *
 * @typedef {object} CompletionModel
 * @property {string} bin
 * @property {CompletionFlag[]} globalFlags
 * @property {CompletionCommand[]} commands
 * @property {boolean} usesHandles
 * @property {boolean} usesBranches
 */

export const SUPPORTED_SHELLS = Object.freeze(["bash", "elvish", "fish", "powershell", "zsh"]);

/** @type {ReadonlyMap<string, DynamicKind>} */
const DYNAMIC_POSITIONALS = new Map([
  ["open", "handles"],
  ["remove", "handles"],
  ["rename", "handles"],
  ["path", "handles"],
  ["merge", "handles"],
  ["rebase", "handles"],
  ["close", "handles"],
  ["send", "handles"],
  ["capture", "handles"],
  ["status", "handles"],
  ["wait", "handles"],
  ["run", "handles"],
  ["shell", "handles"],
  ["remote pull", "handles"],
  ["add", "branches"],
]);

/** @type {Readonly<Record<string, Readonly<Record<string, DynamicKind>>>>} */
const DYNAMIC_FLAG_VALUES = Object.freeze({
  merge: Object.freeze({ into: "branches" }),
  add: Object.freeze({ base: "branches" }),
});

/** @type {Readonly<Record<string, readonly string[]>>} */
const STATIC_POSITIONAL_VALUES = Object.freeze({
  completions: SUPPORTED_SHELLS,
});

/** @type {readonly CompletionFlag[]} */
const GLOBAL_FLAGS = Object.freeze([
  Object.freeze({
    long: "help",
    short: "h",
    valueMode: "none",
    repeat: false,
    valueName: null,
    summary: "Show help",
    dynamic: null,
  }),
  Object.freeze({
    long: "version",
    short: "V",
    valueMode: "none",
    repeat: false,
    valueName: null,
    summary: "Show version",
    dynamic: null,
  }),
]);

/**
 * @param {string} raw
 * @returns {string}
 */
function normalizeLong(raw) {
  return String(raw ?? "").replace(/^--?/, "");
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
 * @param {string | undefined} text
 * @returns {string}
 */
function sanitizeSummary(text) {
  return String(text ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * @param {Command} cmd
 * @param {string[]} parentPath
 * @param {Command["flags"]} [inheritedRawFlags]
 * @returns {CompletionCommand}
 */
function normalizeCommand(cmd, parentPath, inheritedRawFlags = []) {
  const path = [...parentPath, cmd.name];
  const pathKey = path.join(" ");
  const knownFlagDynamics = Object.hasOwn(DYNAMIC_FLAG_VALUES, pathKey)
    ? DYNAMIC_FLAG_VALUES[pathKey]
    : {};

  /** @type {Map<string, CompletionFlag>} */
  const flagMap = new Map();
  /** @type {Map<string, string>} */
  const shortOwner = new Map();
  const ownRawFlags = cmd.flags ?? [];

  for (const rawFlag of [...inheritedRawFlags, ...ownRawFlags]) {
    const long = normalizeLong(rawFlag.long);
    if (!long) continue;
    const prev = flagMap.get(long);
    if (prev?.short && shortOwner.get(prev.short) === long) {
      shortOwner.delete(prev.short);
    }
    const short = normalizeShort(rawFlag.short);
    if (short) {
      const displacedLong = shortOwner.get(short);
      if (displacedLong && displacedLong !== long) {
        const displaced = flagMap.get(displacedLong);
        if (displaced) {
          flagMap.set(displacedLong, { ...displaced, short: null });
        }
      }
      shortOwner.set(short, long);
    }
    const hasValue = typeof rawFlag.value === "string" && rawFlag.value.length > 0;
    /** @type {FlagValueMode} */
    const valueMode = !hasValue
      ? "none"
      : rawFlag.optionalValue === true
        ? "equals-only"
        : rawFlag.optionalValue === "space"
          ? "space-optional"
          : "required";
    const valueName = hasValue ? rawFlag.value : null;
    const dynamic = Object.hasOwn(knownFlagDynamics, long) ? knownFlagDynamics[long] : null;
    flagMap.set(long, {
      long,
      short,
      valueMode,
      repeat: Boolean(rawFlag.repeat),
      valueName,
      summary: sanitizeSummary(rawFlag.summary),
      dynamic,
    });
  }

  if (!flagMap.has("help")) {
    const helpShort = shortOwner.has("h") ? null : "h";
    flagMap.set("help", {
      long: "help",
      short: helpShort,
      valueMode: "none",
      repeat: false,
      valueName: null,
      summary: "Show help",
      dynamic: null,
    });
  }

  const flags = [...flagMap.values()];
  /** @type {Record<string, DynamicKind>} */
  const flagValueDynamics = {};
  for (const flag of flags) {
    if (flag.dynamic) {
      flagValueDynamics[`--${flag.long}`] = flag.dynamic;
      if (flag.short) flagValueDynamics[`-${flag.short}`] = flag.dynamic;
    }
  }

  const nextInherited = [...inheritedRawFlags, ...ownRawFlags];
  const subcommands = (cmd.subcommands ?? [])
    .filter((sub) => sub && sub.hidden !== true)
    .map((sub) => normalizeCommand(sub, path, nextInherited));

  const dynamicPositional = DYNAMIC_POSITIONALS.get(pathKey) ?? null;

  const staticPositionals = Object.hasOwn(STATIC_POSITIONAL_VALUES, pathKey)
    ? [...STATIC_POSITIONAL_VALUES[pathKey]]
    : null;

  const aliases = [...(cmd.aliases ?? [])];

  return {
    name: cmd.name,
    aliases,
    tokens: [cmd.name, ...aliases],
    path,
    summary: sanitizeSummary(cmd.summary),
    flags,
    subcommands,
    dynamicPositional,
    staticPositionals,
    flagValueDynamics,
  };
}

/**
 * @param {Command[]} commands
 * @returns {CompletionModel}
 */
function buildCompletionModel(commands) {
  const visible = (commands ?? [])
    .filter((cmd) => cmd && cmd.hidden !== true)
    .map((cmd) => normalizeCommand(cmd, []));

  let usesHandles = false;
  let usesBranches = false;

  /** @param {CompletionCommand[]} list */
  const scanDynamics = (list) => {
    for (const cmd of list) {
      if (cmd.dynamicPositional === "handles") usesHandles = true;
      if (cmd.dynamicPositional === "branches") usesBranches = true;
      for (const flag of cmd.flags) {
        if (flag.dynamic === "handles") usesHandles = true;
        if (flag.dynamic === "branches") usesBranches = true;
      }
      for (const kind of Object.values(cmd.flagValueDynamics)) {
        if (kind === "handles") usesHandles = true;
        if (kind === "branches") usesBranches = true;
      }
      if (cmd.subcommands.length > 0) scanDynamics(cmd.subcommands);
    }
  };
  scanDynamics(visible);

  return {
    bin: "lane",
    globalFlags: [...GLOBAL_FLAGS],
    commands: visible,
    usesHandles,
    usesBranches,
  };
}

/**
 * @param {CompletionCommand[]} commands
 * @returns {CompletionCommand[]}
 */
function flattenCommands(commands) {
  /** @type {CompletionCommand[]} */
  const out = [];
  /** @param {CompletionCommand[]} list */
  const visit = (list) => {
    for (const cmd of list) {
      out.push(cmd);
      if (cmd.subcommands.length > 0) visit(cmd.subcommands);
    }
  };
  visit(commands);
  return out;
}

/**
 * @param {CompletionFlag[]} flags
 * @returns {string[]}
 */
function flagTokens(flags) {
  /** @type {string[]} */
  const out = [];
  for (const flag of flags) {
    if (flag.short) out.push(`-${flag.short}`);
    out.push(`--${flag.long}`);
  }
  return out;
}

/**
 * @param {CompletionCommand} cmd
 * @returns {{ requiredValueFlags: string[], spaceOptionalFlags: string[] }}
 */
function separateValueFlagsFor(cmd) {
  /** @type {Set<string>} */
  const required = new Set();
  /** @type {Set<string>} */
  const spaceOptional = new Set();

  for (const flag of cmd.flags) {
    if (flag.valueMode !== "required" && flag.valueMode !== "space-optional") continue;
    const target = flag.valueMode === "space-optional" ? spaceOptional : required;
    target.add(`--${flag.long}`);
    if (flag.short) target.add(`-${flag.short}`);
  }

  for (const flagToken of Object.keys(cmd.flagValueDynamics)) {
    if (!spaceOptional.has(flagToken)) {
      required.add(flagToken);
    }
  }

  return {
    requiredValueFlags: [...required],
    spaceOptionalFlags: [...spaceOptional],
  };
}

/**
 * @param {string} text
 * @returns {string}
 */
function quotePosixSingle(text) {
  return `'${String(text).replaceAll("'", "'\\''")}'`;
}

/**
 * @param {string} text
 * @returns {string}
 */
function escapeZshArgDesc(text) {
  return sanitizeSummary(text)
    .replaceAll("\\", "\\\\")
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]")
    .replaceAll(":", "\\:");
}

/**
 * @param {string} token
 * @param {string} summary
 * @returns {string}
 */
function formatZshDescribeEntry(token, summary) {
  const escToken = String(token).replaceAll("\\", "\\\\").replaceAll(":", "\\:");
  const escSummary = sanitizeSummary(summary).replaceAll("\\", "\\\\");
  return quotePosixSingle(escSummary ? `${escToken}:${escSummary}` : escToken);
}

/**
 * @param {string} text
 * @returns {string}
 */
function quoteFishSummary(text) {
  const clean = sanitizeSummary(text);
  return `'${clean.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
}

/**
 * @param {string} text
 * @returns {string}
 */
function quoteFishToken(text) {
  return `'${String(text).replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
}

/**
 * @param {string} text
 * @returns {string}
 */
function quotePsSummary(text) {
  return `'${sanitizeSummary(text).replaceAll("'", "''")}'`;
}

/**
 * @param {string} text
 * @returns {string}
 */
function quotePsToken(text) {
  return `'${String(text).replaceAll("'", "''")}'`;
}

/**
 * @param {string} text
 * @returns {string}
 */
function quoteElvishSummary(text) {
  return `'${sanitizeSummary(text).replaceAll("'", "''")}'`;
}

/**
 * @param {string} text
 * @returns {string}
 */
function quoteElvishToken(text) {
  return `'${String(text).replaceAll("'", "''")}'`;
}

/**
 * @param {string} prefix
 * @param {string[]} path
 * @param {Set<string>} used
 * @returns {string}
 */
function makeShellFnName(prefix, path, used) {
  const base = `${prefix}${path.map((seg) => seg.replace(/[^A-Za-z0-9]/g, "_")).join("__")}`;
  let candidate = base;
  let counter = 2;
  while (used.has(candidate)) {
    candidate = `${base}_${counter++}`;
  }
  used.add(candidate);
  return candidate;
}

/**
 * @param {CompletionModel} model
 * @returns {string}
 */
function renderBash(model) {
  const allCommands = flattenCommands(model.commands);
  const topTokens = model.commands.flatMap((c) => c.tokens);
  const globalFlagList = flagTokens(model.globalFlags);

  /** @type {string[]} */
  const lines = [];

  lines.push("# Bash completion for lane");
  lines.push("");

  if (model.usesHandles) {
    lines.push("_lane_handles() {");
    lines.push('    local cur="$1"');
    lines.push("    local out line");
    lines.push('    out="$(lane _complete handles 2>/dev/null)" || return 0');
    lines.push('    [[ -n "$out" ]] || return 0');
    lines.push("    while IFS= read -r line; do");
    lines.push('        [[ -n "$line" ]] || continue');
    lines.push('        if [[ "$line" == "$cur"* ]]; then');
    lines.push('            COMPREPLY+=("$line")');
    lines.push("        fi");
    lines.push('    done <<< "$out"');
    lines.push("}");
    lines.push("");
  }

  if (model.usesBranches) {
    lines.push("_lane_branches() {");
    lines.push('    local cur="$1"');
    lines.push("    local out line");
    lines.push('    out="$(lane _complete branches 2>/dev/null)" || return 0');
    lines.push('    [[ -n "$out" ]] || return 0');
    lines.push("    while IFS= read -r line; do");
    lines.push('        [[ -n "$line" ]] || continue');
    lines.push('        if [[ "$line" == "$cur"* ]]; then');
    lines.push('            COMPREPLY+=("$line")');
    lines.push("        fi");
    lines.push('    done <<< "$out"');
    lines.push("}");
    lines.push("");
  }

  lines.push("_lane_reply_words() {");
  lines.push('    local cur="$1"');
  lines.push("    shift");
  lines.push("    local w");
  lines.push('    for w in "$@"; do');
  lines.push('        if [[ "$w" == "$cur"* ]]; then');
  lines.push('            COMPREPLY+=("$w")');
  lines.push("        fi");
  lines.push("    done");
  lines.push("}");
  lines.push("");

  const hasShortValueFlags = allCommands.some((cmd) =>
    cmd.flags.some((f) => f.short && (f.valueMode === "required" || f.valueMode === "space-optional")),
  );
  if (hasShortValueFlags) {
    lines.push("_lane_short_cluster() {");
    lines.push('    local word="$1"');
    lines.push('    local req="$2"');
    lines.push('    local opt="$3"');
    lines.push('    local len=${#word}');
    lines.push("    local j ch");
    lines.push("    for (( j = 1; j < len; j++ )); do");
    lines.push('        ch="${word:j:1}"');
    lines.push('        if [[ -n "$req" && "$req" == *"$ch"* ]]; then');
    lines.push("            if [[ $((j + 1)) -eq $len ]]; then");
    lines.push("                skip_next=1");
    lines.push('                pending_flag="-${ch}"');
    lines.push("            fi");
    lines.push("            return 0");
    lines.push("        fi");
    lines.push('        if [[ -n "$opt" && "$opt" == *"$ch"* ]]; then');
    lines.push("            if [[ $((j + 1)) -eq $len ]]; then");
    lines.push("                skip_if_non_flag=1");
    lines.push('                pending_flag="-${ch}"');
    lines.push("                return 0");
    lines.push("            fi");
    lines.push('            if [[ "${word:j+1:1}" == "=" ]]; then');
    lines.push("                return 0");
    lines.push("            fi");
    lines.push("        fi");
    lines.push("    done");
    lines.push("}");
    lines.push("");
  }

  lines.push("_lane() {");
  lines.push("    local cur prev words cword");
  lines.push("    COMPREPLY=()");
  lines.push("    if declare -F _init_completion >/dev/null 2>&1; then");
  lines.push("        _init_completion -n =: || return");
  lines.push("    else");
  lines.push('        cur="${COMP_WORDS[COMP_CWORD]}"');
  lines.push('        prev=""');
  lines.push("        if [[ ${COMP_CWORD} -gt 0 ]]; then");
  lines.push('            prev="${COMP_WORDS[COMP_CWORD-1]}"');
  lines.push("        fi");
  lines.push('        words=("${COMP_WORDS[@]}")');
  lines.push("        cword=${COMP_CWORD}");
  lines.push("    fi");
  lines.push("");
  lines.push('    local cmd_path=""');
  lines.push("    local after_dd=0");
  lines.push("    local skip_next=0");
  lines.push("    local skip_if_non_flag=0");
  lines.push('    local pending_flag=""');
  lines.push("    local pos_count=0");
  lines.push("    local i w");
  lines.push("    for (( i = 1; i < cword; i++ )); do");
  lines.push('        w="${words[i]}"');
  lines.push("        if [[ $after_dd -eq 1 ]]; then");
  lines.push('            if [[ -n "$cmd_path" ]]; then');
  lines.push("                pos_count=$((pos_count + 1))");
  lines.push("            fi");
  lines.push("            continue");
  lines.push("        fi");
  lines.push("        if [[ $skip_next -eq 1 ]]; then");
  lines.push('            if [[ "$w" == "=" && "$pending_flag" == --* ]]; then');
  lines.push("                continue");
  lines.push("            fi");
  lines.push("            skip_next=0");
  lines.push('            pending_flag=""');
  lines.push("            continue");
  lines.push("        fi");
  lines.push("        if [[ $skip_if_non_flag -eq 1 ]]; then");
  lines.push('            if [[ "$w" == "=" && "$pending_flag" == --* ]]; then');
  lines.push("                skip_if_non_flag=0");
  lines.push("                skip_next=1");
  lines.push("                continue");
  lines.push("            fi");
  lines.push("            skip_if_non_flag=0");
  lines.push('            pending_flag=""');
  lines.push('            if [[ "$w" != -* ]]; then');
  lines.push("                continue");
  lines.push("            fi");
  lines.push("        fi");
  lines.push('        if [[ "$w" == "=" && $i -gt 1 && "${words[i-1]}" == --* ]]; then');
  lines.push("            skip_next=1");
  lines.push('            pending_flag="${words[i-1]}"');
  lines.push("            continue");
  lines.push("        fi");
  lines.push('        if [[ "$w" == "--" ]]; then');
  lines.push("            after_dd=1");
  lines.push("            continue");
  lines.push("        fi");
  lines.push('        if [[ "$w" == -* ]]; then');
  lines.push('            if [[ "$w" != *=* ]]; then');
  lines.push('                case "$cmd_path" in');
  for (const cmd of allCommands) {
    const { requiredValueFlags, spaceOptionalFlags } = separateValueFlagsFor(cmd);
    const shortReqChars = cmd.flags
      .filter((f) => f.short && f.valueMode === "required")
      .map((f) => f.short)
      .join("");
    const shortOptChars = cmd.flags
      .filter((f) => f.short && f.valueMode === "space-optional")
      .map((f) => f.short)
      .join("");
    if (requiredValueFlags.length === 0 && spaceOptionalFlags.length === 0) continue;
    const key = cmd.path.join("/");
    lines.push(`                    ${quotePosixSingle(key)})`);
    lines.push('                        case "$w" in');
    if (requiredValueFlags.length > 0) {
      lines.push(`                            ${requiredValueFlags.map(quotePosixSingle).join("|")})`);
      lines.push("                                skip_next=1");
      lines.push('                                pending_flag="$w"');
      lines.push("                                ;;");
    }
    if (spaceOptionalFlags.length > 0) {
      lines.push(`                            ${spaceOptionalFlags.map(quotePosixSingle).join("|")})`);
      lines.push("                                skip_if_non_flag=1");
      lines.push('                                pending_flag="$w"');
      lines.push("                                ;;");
    }
    if (shortReqChars.length > 0 || shortOptChars.length > 0) {
      lines.push("                            -[!-]?*)");
      lines.push(
        `                                _lane_short_cluster "$w" ${quotePosixSingle(shortReqChars)} ${quotePosixSingle(shortOptChars)}`,
      );
      lines.push("                                ;;");
    }
    lines.push("                        esac");
    lines.push("                        ;;");
  }
  lines.push("                esac");
  lines.push("            fi");
  lines.push("            continue");
  lines.push("        fi");
  lines.push('        case "$cmd_path" in');
  lines.push("            '')");
  if (model.commands.length > 0) {
    lines.push('                case "$w" in');
    for (const cmd of model.commands) {
      const pats = cmd.tokens.map(quotePosixSingle).join("|");
      lines.push(`                    ${pats}) cmd_path=${quotePosixSingle(cmd.name)}; pos_count=0 ;;`);
    }
    lines.push("                esac");
  }
  lines.push("                ;;");
  for (const cmd of allCommands) {
    if (cmd.subcommands.length === 0) continue;
    const key = cmd.path.join("/");
    lines.push(`            ${quotePosixSingle(key)})`);
    lines.push('                case "$w" in');
    for (const sub of cmd.subcommands) {
      const pats = sub.tokens.map(quotePosixSingle).join("|");
      const subKey = sub.path.join("/");
      lines.push(`                    ${pats}) cmd_path=${quotePosixSingle(subKey)}; pos_count=0 ;;`);
    }
    lines.push("                    *) pos_count=$((pos_count + 1)) ;;");
    lines.push("                esac");
    lines.push("                ;;");
  }
  lines.push("            *)");
  lines.push("                pos_count=$((pos_count + 1))");
  lines.push("                ;;");
  lines.push("        esac");
  lines.push("    done");
  lines.push("");

  lines.push('    if [[ $after_dd -eq 0 && ( $skip_next -eq 1 || ( $skip_if_non_flag -eq 1 && "$cur" != -* ) ) ]]; then');
  lines.push('        case "$cmd_path" in');
  for (const cmd of allCommands) {
    const entries = Object.entries(cmd.flagValueDynamics);
    if (entries.length === 0) continue;
    const key = cmd.path.join("/");
    lines.push(`            ${quotePosixSingle(key)})`);
    lines.push('                case "$pending_flag" in');
    for (const [flagTok, kind] of entries) {
      const helper = kind === "handles" ? "_lane_handles" : "_lane_branches";
      lines.push(`                    ${quotePosixSingle(flagTok)}) ${helper} "$cur"; return 0 ;;`);
    }
    lines.push("                esac");
    lines.push("                ;;");
  }
  lines.push("        esac");
  lines.push("        return 0");
  lines.push("    fi");
  lines.push("");

  lines.push('    if [[ $after_dd -eq 0 && "$cur" == --*=* ]]; then');
  lines.push('        local flag_part="${cur%%=*}"');
  lines.push('        local val_part="${cur#*=}"');
  lines.push('        case "$cmd_path" in');
  for (const cmd of allCommands) {
    const entries = Object.entries(cmd.flagValueDynamics).filter(([tok]) => tok.startsWith("--"));
    if (entries.length === 0) continue;
    const key = cmd.path.join("/");
    lines.push(`            ${quotePosixSingle(key)})`);
    lines.push('                case "$flag_part" in');
    for (const [flagTok, kind] of entries) {
      const helper = kind === "handles" ? "_lane_handles" : "_lane_branches";
      lines.push(`                    ${quotePosixSingle(flagTok)})`);
      lines.push(`                        ${helper} "$val_part"`);
      lines.push('                        if [[ "${COMP_WORDBREAKS-}" != *=* ]]; then');
      lines.push("                            local idx");
      lines.push('                            for (( idx = 0; idx < ${#COMPREPLY[@]}; idx++ )); do');
      lines.push('                                COMPREPLY[idx]="${flag_part}=${COMPREPLY[idx]}"');
      lines.push("                            done");
      lines.push("                        fi");
      lines.push("                        return 0");
      lines.push("                        ;;");
    }
    lines.push("                esac");
    lines.push("                ;;");
  }
  lines.push("        esac");
  lines.push("    fi");
  lines.push("");

  lines.push('    case "$cmd_path" in');
  lines.push("        '')");
  lines.push("            if [[ $after_dd -eq 1 ]]; then");
  lines.push("                return 0");
  lines.push("            fi");
  lines.push('            if [[ "$cur" == -* ]]; then');
  if (globalFlagList.length > 0) {
    lines.push(`                _lane_reply_words "$cur" ${globalFlagList.map(quotePosixSingle).join(" ")}`);
  } else {
    lines.push("                :");
  }
  if (topTokens.length > 0) {
    lines.push("            else");
    lines.push(`                _lane_reply_words "$cur" ${topTokens.map(quotePosixSingle).join(" ")}`);
  }
  lines.push("            fi");
  lines.push("            return 0");
  lines.push("            ;;");

  for (const cmd of allCommands) {
    const key = cmd.path.join("/");
    const flags = flagTokens(cmd.flags);
    const subTokens = cmd.subcommands.flatMap((s) => s.tokens);
    lines.push(`        ${quotePosixSingle(key)})`);
    lines.push('            if [[ $after_dd -eq 0 && "$cur" == -* ]]; then');
    if (flags.length > 0) {
      lines.push(`                _lane_reply_words "$cur" ${flags.map(quotePosixSingle).join(" ")}`);
    }
    lines.push("                return 0");
    lines.push("            fi");
    if (subTokens.length > 0) {
      lines.push(`            _lane_reply_words "$cur" ${subTokens.map(quotePosixSingle).join(" ")}`);
    }
    if (cmd.staticPositionals && cmd.staticPositionals.length > 0) {
      lines.push("            if [[ $pos_count -eq 0 ]]; then");
      lines.push(
        `                _lane_reply_words "$cur" ${cmd.staticPositionals.map(quotePosixSingle).join(" ")}`,
      );
      lines.push("            fi");
    }
    if (cmd.dynamicPositional === "handles") {
      lines.push('            _lane_handles "$cur"');
    } else if (cmd.dynamicPositional === "branches") {
      lines.push('            _lane_branches "$cur"');
    }
    lines.push("            return 0");
    lines.push("            ;;");
  }

  lines.push("    esac");
  lines.push("}");
  lines.push("");
  lines.push("complete -F _lane -o bashdefault -o default lane");

  return `${lines.join("\n")}\n`;
}

/**
 * @param {CompletionFlag} flag
 * @returns {string[]}
 */
function zshFlagSpecs(flag) {
  const desc = escapeZshArgDesc(flag.summary);
  let valueSuffix = "";
  if (flag.valueMode !== "none") {
    const valLabel = escapeZshArgDesc(flag.valueName ?? "value");
    const action =
      flag.dynamic === "handles"
        ? "_lane_handles"
        : flag.dynamic === "branches"
          ? "_lane_branches"
          : " ";
    const colon = flag.valueMode === "required" ? ":" : "::";
    valueSuffix = `${colon}${valLabel}:${action}`;
  }

  const longOp =
    flag.valueMode === "none" ? "" : flag.valueMode === "equals-only" ? "=-" : "=";
  const shortOp = flag.valueMode !== "none" ? "+" : "";
  const rep = flag.repeat ? "*" : "";

  if (flag.short) {
    const prefix = flag.repeat ? "*" : `(-${flag.short} --${flag.long})`;
    return [
      quotePosixSingle(`${prefix}-${flag.short}${shortOp}[${desc}]${valueSuffix}`),
      quotePosixSingle(`${prefix}--${flag.long}${longOp}[${desc}]${valueSuffix}`),
    ];
  }
  return [quotePosixSingle(`${rep}--${flag.long}${longOp}[${desc}]${valueSuffix}`)];
}

/**
 * @param {CompletionModel} model
 * @returns {string}
 */
function renderZsh(model) {
  /** @type {Set<string>} */
  const usedFns = new Set(["_lane", "_lane_commands", "_lane_handles", "_lane_branches"]);
  /** @type {Map<CompletionCommand, string>} */
  const cmdFnNames = new Map();
  /** @type {Map<CompletionCommand, string>} */
  const subListFnNames = new Map();

  const allCommands = flattenCommands(model.commands);
  for (const cmd of allCommands) {
    cmdFnNames.set(cmd, makeShellFnName("_lane_cmd_", cmd.path, usedFns));
    if (cmd.subcommands.length > 0) {
      subListFnNames.set(cmd, makeShellFnName("_lane_sub_", cmd.path, usedFns));
    }
  }

  /** @type {string[]} */
  const lines = [];

  lines.push("#compdef lane");
  lines.push("");

  if (model.usesHandles) {
    lines.push("_lane_handles() {");
    lines.push("    local -a handles");
    lines.push('    handles=("${(@f)$(lane _complete handles 2>/dev/null)}")');
    lines.push("    handles=(${handles:#})");
    lines.push('    (( ${#handles} )) && compadd "$@" -a handles');
    lines.push("}");
    lines.push("");
  }

  if (model.usesBranches) {
    lines.push("_lane_branches() {");
    lines.push("    local -a branches");
    lines.push('    branches=("${(@f)$(lane _complete branches 2>/dev/null)}")');
    lines.push("    branches=(${branches:#})");
    lines.push('    (( ${#branches} )) && compadd "$@" -a branches');
    lines.push("}");
    lines.push("");
  }

  lines.push("_lane_commands() {");
  lines.push("    local -a commands");
  lines.push("    commands=(");
  for (const cmd of model.commands) {
    for (const tok of cmd.tokens) {
      lines.push(`        ${formatZshDescribeEntry(tok, cmd.summary)}`);
    }
  }
  lines.push("    )");
  lines.push("    _describe -t commands 'lane command' commands");
  lines.push("}");
  lines.push("");

  for (const cmd of allCommands) {
    const fnName = /** @type {string} */ (cmdFnNames.get(cmd));
    const flagSpecs = cmd.flags.flatMap(zshFlagSpecs);

    if (cmd.subcommands.length > 0) {
      const subFn = /** @type {string} */ (subListFnNames.get(cmd));
      lines.push(`${subFn}() {`);
      lines.push("    local -a subcommands");
      lines.push("    subcommands=(");
      for (const sub of cmd.subcommands) {
        for (const tok of sub.tokens) {
          lines.push(`        ${formatZshDescribeEntry(tok, sub.summary)}`);
        }
      }
      lines.push("    )");
      lines.push(`    _describe -t commands ${quotePosixSingle(`lane ${cmd.path.join(" ")} subcommand`)} subcommands`);
      lines.push("}");
      lines.push("");

      lines.push(`${fnName}() {`);
      lines.push("    local context state state_descr line");
      lines.push("    typeset -A opt_args");
      const argSpecs = [
        ...flagSpecs,
        quotePosixSingle(`1: :${subFn}`),
        quotePosixSingle("*::arg:->args"),
      ];
      lines.push("    _arguments -s -S -C \\");
      for (let i = 0; i < argSpecs.length; i++) {
        const tail = i + 1 < argSpecs.length ? " \\" : " && return 0";
        lines.push(`        ${argSpecs[i]}${tail}`);
      }
      lines.push("");
      lines.push('    case "$state" in');
      lines.push("        args)");
      lines.push('            case "$line[1]" in');
      for (const sub of cmd.subcommands) {
        const subCmdFn = /** @type {string} */ (cmdFnNames.get(sub));
        const pats = sub.tokens.map(quotePosixSingle).join("|");
        lines.push(`                ${pats})`);
        lines.push(`                    ${subCmdFn}`);
        lines.push("                    ;;");
      }
      lines.push("            esac");
      lines.push("            ;;");
      lines.push("    esac");
      lines.push("}");
      lines.push("");
      continue;
    }

    /** @type {string[]} */
    const posSpecs = [];
    if (cmd.staticPositionals && cmd.staticPositionals.length > 0) {
      const vals = cmd.staticPositionals.map((v) => escapeZshArgDesc(v)).join(" ");
      posSpecs.push(quotePosixSingle(`1:value:(${vals})`));
    } else if (cmd.dynamicPositional === "handles") {
      posSpecs.push(quotePosixSingle("*:handle:_lane_handles"));
    } else if (cmd.dynamicPositional === "branches") {
      posSpecs.push(quotePosixSingle("*:branch:_lane_branches"));
    }

    const argSpecs = [...flagSpecs, ...posSpecs];
    lines.push(`${fnName}() {`);
    if (argSpecs.length === 0) {
      lines.push("    return 0");
    } else {
      lines.push("    _arguments -s -S \\");
      for (let i = 0; i < argSpecs.length; i++) {
        const tail = i + 1 < argSpecs.length ? " \\" : " && return 0";
        lines.push(`        ${argSpecs[i]}${tail}`);
      }
    }
    lines.push("}");
    lines.push("");
  }

  lines.push("_lane() {");
  lines.push("    emulate -L zsh");
  lines.push("    setopt extended_glob");
  lines.push("    setopt no_nomatch");
  lines.push("");
  lines.push('    [[ "${words[2]}" == "--" && $CURRENT -gt 2 ]] && return 0');
  lines.push("");
  lines.push("    local context state state_descr line");
  lines.push("    typeset -A opt_args");
  lines.push("");
  const topSpecs = [
    ...model.globalFlags.flatMap(zshFlagSpecs),
    quotePosixSingle("1: :_lane_commands"),
    quotePosixSingle("*::arg:->args"),
  ];
  lines.push("    _arguments -s -S -C \\");
  for (let i = 0; i < topSpecs.length; i++) {
    const tail = i + 1 < topSpecs.length ? " \\" : " && return 0";
    lines.push(`        ${topSpecs[i]}${tail}`);
  }
  lines.push("");
  lines.push('    case "$state" in');
  lines.push("        args)");
  lines.push('            case "$line[1]" in');
  for (const cmd of model.commands) {
    const fnName = /** @type {string} */ (cmdFnNames.get(cmd));
    const pats = cmd.tokens.map(quotePosixSingle).join("|");
    lines.push(`                ${pats})`);
    lines.push(`                    ${fnName}`);
    lines.push("                    ;;");
  }
  lines.push("            esac");
  lines.push("            ;;");
  lines.push("    esac");
  lines.push("}");
  lines.push("");
  lines.push('if [ "$funcstack[1]" = "_lane" ]; then');
  lines.push('    _lane "$@"');
  lines.push("else");
  lines.push("    compdef _lane lane");
  lines.push("fi");

  return `${lines.join("\n")}\n`;
}

/**
 * @param {CompletionCommand[]} pathChain
 * @returns {string}
 */
function fishUsingCond(pathChain) {
  const args = pathChain.map((c) => quoteFishToken(c.tokens.join("|"))).join(" ");
  return `__fish_lane_using_subcommand ${args}`;
}

/**
 * @param {CompletionModel} model
 * @returns {string}
 */
function renderFish(model) {
  /** @type {string[]} */
  const lines = [];

  lines.push("# Fish completion for lane");
  lines.push("");

  if (model.usesHandles) {
    lines.push("function __lane_handles");
    lines.push("    lane _complete handles 2>/dev/null");
    lines.push("end");
    lines.push("");
  }

  if (model.usesBranches) {
    lines.push("function __lane_branches");
    lines.push("    lane _complete branches 2>/dev/null");
    lines.push("end");
    lines.push("");
  }

  lines.push("function __fish_lane_needs_command");
  lines.push("    set -l cmd (commandline -opc)");
  lines.push("    test (count $cmd) -eq 1");
  lines.push("end");
  lines.push("");

  lines.push("function __fish_lane_using_subcommand");
  lines.push("    set -l cmd (commandline -opc)");
  lines.push("    set -l argc (count $argv)");
  lines.push("    if test (count $cmd) -lt (math $argc + 1)");
  lines.push("        return 1");
  lines.push("    end");
  lines.push("    for i in (seq 1 $argc)");
  lines.push("        set -l tok $cmd[(math $i + 1)]");
  lines.push("        set -l matched 0");
  lines.push("        for alt in (string split '|' -- $argv[$i])");
  lines.push('            if test "$tok" = "$alt"');
  lines.push("                set matched 1");
  lines.push("                break");
  lines.push("            end");
  lines.push("        end");
  lines.push("        if test $matched -eq 0");
  lines.push("            return 1");
  lines.push("        end");
  lines.push("    end");
  lines.push("    return 0");
  lines.push("end");
  lines.push("");

  for (const flag of model.globalFlags) {
    const parts = ["complete -c lane -n '__fish_lane_needs_command'"];
    if (flag.short) parts.push(`-s ${quoteFishToken(flag.short)}`);
    parts.push(`-l ${quoteFishToken(flag.long)}`);
    if (flag.summary) parts.push(`-d ${quoteFishSummary(flag.summary)}`);
    lines.push(parts.join(" "));
  }

  for (const cmd of model.commands) {
    for (const tok of cmd.tokens) {
      const parts = [
        "complete -c lane -n '__fish_lane_needs_command' -f",
        `-a ${quoteFishToken(tok)}`,
      ];
      if (cmd.summary) parts.push(`-d ${quoteFishSummary(cmd.summary)}`);
      lines.push(parts.join(" "));
    }
  }

  /**
   * @param {CompletionCommand} cmd
   * @param {CompletionCommand[]} chain
   */
  const emitCommand = (cmd, chain) => {
    const baseCond = fishUsingCond(chain);
    const childAlts = cmd.subcommands.flatMap((s) => s.tokens);
    const selfCond =
      childAlts.length > 0
        ? `${baseCond}; and not __fish_lane_using_subcommand ${chain
            .map((c) => quoteFishToken(c.tokens.join("|")))
            .join(" ")} ${quoteFishToken(childAlts.join("|"))}`
        : baseCond;

    lines.push("");
    for (const flag of cmd.flags) {
      const parts = [`complete -c lane -n ${quoteFishToken(selfCond)}`];
      if (flag.short) parts.push(`-s ${quoteFishToken(flag.short)}`);
      parts.push(`-l ${quoteFishToken(flag.long)}`);
      if (flag.valueMode !== "none") {
        if (flag.valueMode === "required") parts.push("-r");
        if (flag.dynamic === "handles") {
          parts.push("-f -a '(__lane_handles)'");
        } else if (flag.dynamic === "branches") {
          parts.push("-f -a '(__lane_branches)'");
        }
      }
      if (flag.summary) parts.push(`-d ${quoteFishSummary(flag.summary)}`);
      lines.push(parts.join(" "));
    }

    for (const sub of cmd.subcommands) {
      for (const tok of sub.tokens) {
        const parts = [
          `complete -c lane -n ${quoteFishToken(selfCond)} -f`,
          `-a ${quoteFishToken(tok)}`,
        ];
        if (sub.summary) parts.push(`-d ${quoteFishSummary(sub.summary)}`);
        lines.push(parts.join(" "));
      }
    }

    if (cmd.staticPositionals && cmd.staticPositionals.length > 0) {
      for (const val of cmd.staticPositionals) {
        lines.push(
          `complete -c lane -n ${quoteFishToken(selfCond)} -f -a ${quoteFishToken(val)}`,
        );
      }
    }

    if (cmd.dynamicPositional === "handles") {
      lines.push(`complete -c lane -n ${quoteFishToken(selfCond)} -f -a '(__lane_handles)'`);
    } else if (cmd.dynamicPositional === "branches") {
      lines.push(`complete -c lane -n ${quoteFishToken(selfCond)} -f -a '(__lane_branches)'`);
    }

    for (const sub of cmd.subcommands) {
      emitCommand(sub, [...chain, sub]);
    }
  };

  for (const cmd of model.commands) {
    emitCommand(cmd, [cmd]);
  }

  return `${lines.join("\n")}\n`;
}

/**
 * @param {CompletionModel} model
 * @returns {string}
 */
function renderPowershell(model) {
  const allCommands = flattenCommands(model.commands);
  /** @type {string[]} */
  const lines = [];

  lines.push("using namespace System.Management.Automation");
  lines.push("");
  lines.push("Register-ArgumentCompleter -Native -CommandName 'lane' -ScriptBlock {");
  lines.push("    param($wordToComplete, $commandAst, $cursorPosition)");
  lines.push("");

  if (model.usesHandles) {
    lines.push("    $getHandles = {");
    lines.push("        & lane _complete handles 2>$null | Where-Object { $_ -ne '' }");
    lines.push("    }");
  }
  if (model.usesBranches) {
    lines.push("    $getBranches = {");
    lines.push("        & lane _complete branches 2>$null | Where-Object { $_ -ne '' }");
    lines.push("    }");
  }
  if (model.usesHandles || model.usesBranches) {
    lines.push("");
  }

  lines.push("    $transitions = @{");
  lines.push("        '' = @{");
  for (const cmd of model.commands) {
    for (const tok of cmd.tokens) {
      lines.push(`            ${quotePsToken(tok)} = ${quotePsToken(cmd.name)}`);
    }
  }
  lines.push("        }");
  for (const cmd of allCommands) {
    if (cmd.subcommands.length === 0) continue;
    const key = cmd.path.join(";");
    lines.push(`        ${quotePsToken(key)} = @{`);
    for (const sub of cmd.subcommands) {
      const subKey = sub.path.join(";");
      for (const tok of sub.tokens) {
        lines.push(`            ${quotePsToken(tok)} = ${quotePsToken(subKey)}`);
      }
    }
    lines.push("        }");
  }
  lines.push("    }");
  lines.push("");

  lines.push("    $valueFlags = @{");
  for (const cmd of allCommands) {
    const { requiredValueFlags } = separateValueFlagsFor(cmd);
    if (requiredValueFlags.length === 0) continue;
    const key = cmd.path.join(";");
    lines.push(`        ${quotePsToken(key)} = @(${requiredValueFlags.map(quotePsToken).join(", ")})`);
  }
  lines.push("    }");
  lines.push("    $spaceOptFlags = @{");
  for (const cmd of allCommands) {
    const { spaceOptionalFlags } = separateValueFlagsFor(cmd);
    if (spaceOptionalFlags.length === 0) continue;
    const key = cmd.path.join(";");
    lines.push(`        ${quotePsToken(key)} = @(${spaceOptionalFlags.map(quotePsToken).join(", ")})`);
  }
  lines.push("    }");
  lines.push("");

  lines.push("    $elements = @($commandAst.CommandElements)");
  lines.push("    $tokens = @()");
  lines.push("    for ($i = 1; $i -lt $elements.Count; $i++) {");
  lines.push("        $el = $elements[$i]");
  lines.push("        if ($el.Extent.EndOffset -le $cursorPosition) {");
  lines.push(
    "            if ($wordToComplete -ne '' -and $i -eq ($elements.Count - 1) -and $el.Extent.Text -eq $wordToComplete) {",
  );
  lines.push("                continue");
  lines.push("            }");
  lines.push("            $tokens += $el.Extent.Text");
  lines.push("        }");
  lines.push("    }");
  lines.push("");
  lines.push("    $commandPath = ''");
  lines.push("    $afterDoubleDash = $false");
  lines.push("    $expectValue = $false");
  lines.push("    $expectOptValue = $false");
  lines.push("    $prev = ''");
  lines.push("    $posCount = 0");
  lines.push("    foreach ($tok in $tokens) {");
  lines.push("        $prev = $tok");
  lines.push("        if ($afterDoubleDash) {");
  lines.push("            if ($commandPath -ne '') { $posCount++ }");
  lines.push("            continue");
  lines.push("        }");
  lines.push("        if ($expectValue) { $expectValue = $false; continue }");
  lines.push("        if ($expectOptValue) {");
  lines.push("            $expectOptValue = $false");
  lines.push("            if (-not $tok.StartsWith('-')) { continue }");
  lines.push("        }");
  lines.push("        if ($tok -eq '--') { $afterDoubleDash = $true; continue }");
  lines.push("        if ($tok.StartsWith('-')) {");
  lines.push("            if ($tok -notlike '*=*') {");
  lines.push("                if ($valueFlags.ContainsKey($commandPath) -and ($valueFlags[$commandPath] -contains $tok)) {");
  lines.push("                    $expectValue = $true");
  lines.push("                } elseif ($spaceOptFlags.ContainsKey($commandPath) -and ($spaceOptFlags[$commandPath] -contains $tok)) {");
  lines.push("                    $expectOptValue = $true");
  lines.push("                }");
  lines.push("            }");
  lines.push("            continue");
  lines.push("        }");
  lines.push("        if ($transitions.ContainsKey($commandPath) -and $transitions[$commandPath].ContainsKey($tok)) {");
  lines.push("            $commandPath = $transitions[$commandPath][$tok]");
  lines.push("            $posCount = 0");
  lines.push("        } elseif ($commandPath -ne '') {");
  lines.push("            $posCount++");
  lines.push("        }");
  lines.push("    }");
  lines.push("");

  lines.push("    $candidates = @()");
  lines.push("    if (-not $afterDoubleDash -and ($expectValue -or ($expectOptValue -and -not $wordToComplete.StartsWith('-')))) {");
  lines.push("        switch ($commandPath) {");
  for (const cmd of allCommands) {
    const entries = Object.entries(cmd.flagValueDynamics);
    if (entries.length === 0) continue;
    lines.push(`            ${quotePsToken(cmd.path.join(";"))} {`);
    lines.push("                switch ($prev) {");
    for (const [flagTok, kind] of entries) {
      const getter = kind === "handles" ? "$getHandles" : "$getBranches";
      lines.push(`                    ${quotePsToken(flagTok)} {`);
      lines.push(`                        foreach ($item in (& ${getter})) {`);
      lines.push(
        "                            $candidates += [CompletionResult]::new($item, $item, [CompletionResultType]::ParameterValue, $item)",
      );
      lines.push("                        }");
      lines.push("                    }");
    }
    lines.push("                }");
    lines.push("            }");
  }
  lines.push("        }");
  lines.push("        return $candidates | Where-Object { $_.CompletionText.StartsWith($wordToComplete) }");
  lines.push("    }");
  lines.push("");

  lines.push("    $isFlag = (-not $afterDoubleDash) -and $wordToComplete.StartsWith('-')");
  lines.push("    switch ($commandPath) {");

  lines.push("        '' {");
  lines.push("            if ($afterDoubleDash) { return @() }");
  lines.push("            if ($isFlag) {");
  for (const flag of model.globalFlags) {
    if (flag.short) {
      lines.push(
        `                $candidates += [CompletionResult]::new(${quotePsToken(`-${flag.short}`)}, ${quotePsToken(`-${flag.short}`)}, [CompletionResultType]::ParameterName, ${quotePsSummary(flag.summary || `-${flag.short}`)})`,
      );
    }
    lines.push(
      `                $candidates += [CompletionResult]::new(${quotePsToken(`--${flag.long}`)}, ${quotePsToken(`--${flag.long}`)}, [CompletionResultType]::ParameterName, ${quotePsSummary(flag.summary || `--${flag.long}`)})`,
    );
  }
  lines.push("            } else {");
  for (const cmd of model.commands) {
    for (const tok of cmd.tokens) {
      lines.push(
        `                $candidates += [CompletionResult]::new(${quotePsToken(tok)}, ${quotePsToken(tok)}, [CompletionResultType]::ParameterValue, ${quotePsSummary(cmd.summary || tok)})`,
      );
    }
  }
  lines.push("            }");
  lines.push("        }");

  for (const cmd of allCommands) {
    const key = cmd.path.join(";");
    lines.push(`        ${quotePsToken(key)} {`);
    lines.push("            if ($isFlag) {");
    for (const flag of cmd.flags) {
      if (flag.short) {
        lines.push(
          `                $candidates += [CompletionResult]::new(${quotePsToken(`-${flag.short}`)}, ${quotePsToken(`-${flag.short}`)}, [CompletionResultType]::ParameterName, ${quotePsSummary(flag.summary || `-${flag.short}`)})`,
        );
      }
      lines.push(
        `                $candidates += [CompletionResult]::new(${quotePsToken(`--${flag.long}`)}, ${quotePsToken(`--${flag.long}`)}, [CompletionResultType]::ParameterName, ${quotePsSummary(flag.summary || `--${flag.long}`)})`,
      );
    }
    lines.push("            } else {");
    for (const sub of cmd.subcommands) {
      for (const tok of sub.tokens) {
        lines.push(
          `                $candidates += [CompletionResult]::new(${quotePsToken(tok)}, ${quotePsToken(tok)}, [CompletionResultType]::ParameterValue, ${quotePsSummary(sub.summary || tok)})`,
        );
      }
    }
    if (cmd.staticPositionals && cmd.staticPositionals.length > 0) {
      lines.push("                if ($posCount -eq 0) {");
      for (const val of cmd.staticPositionals) {
        lines.push(
          `                    $candidates += [CompletionResult]::new(${quotePsToken(val)}, ${quotePsToken(val)}, [CompletionResultType]::ParameterValue, ${quotePsSummary(val)})`,
        );
      }
      lines.push("                }");
    }
    if (cmd.dynamicPositional === "handles") {
      lines.push("                foreach ($item in (& $getHandles)) {");
      lines.push(
        "                    $candidates += [CompletionResult]::new($item, $item, [CompletionResultType]::ParameterValue, $item)",
      );
      lines.push("                }");
    } else if (cmd.dynamicPositional === "branches") {
      lines.push("                foreach ($item in (& $getBranches)) {");
      lines.push(
        "                    $candidates += [CompletionResult]::new($item, $item, [CompletionResultType]::ParameterValue, $item)",
      );
      lines.push("                }");
    }
    lines.push("            }");
    lines.push("        }");
  }

  lines.push("    }");
  lines.push("");
  lines.push("    $candidates | Where-Object { $_.CompletionText.StartsWith($wordToComplete) }");
  lines.push("}");

  return `${lines.join("\n")}\n`;
}

/**
 * @param {CompletionModel} model
 * @returns {string}
 */
function renderElvish(model) {
  const allCommands = flattenCommands(model.commands);
  /** @type {string[]} */
  const lines = [];

  lines.push("use builtin;");
  lines.push("use str;");
  lines.push("");
  lines.push("set edit:completion:arg-completer[lane] = {|@words|");
  lines.push("    fn cand {|text desc|");
  lines.push("        if (eq $desc '') {");
  lines.push("            edit:complex-candidate $text");
  lines.push("        } else {");
  lines.push("            edit:complex-candidate $text &display=$text' ('$desc')'");
  lines.push("        }");
  lines.push("    }");

  if (model.usesHandles) {
    lines.push("    fn complete-handles {");
    lines.push("        try {");
    lines.push("            var out = (lane _complete handles | slurp)");
    lines.push('            for line [(str:split "\\n" $out)] {');
    lines.push("                if (not-eq $line '') {");
    lines.push("                    cand $line ''");
    lines.push("                }");
    lines.push("            }");
    lines.push("        } catch {");
    lines.push("        }");
    lines.push("    }");
  }

  if (model.usesBranches) {
    lines.push("    fn complete-branches {");
    lines.push("        try {");
    lines.push("            var out = (lane _complete branches | slurp)");
    lines.push('            for line [(str:split "\\n" $out)] {');
    lines.push("                if (not-eq $line '') {");
    lines.push("                    cand $line ''");
    lines.push("                }");
    lines.push("            }");
    lines.push("        } catch {");
    lines.push("        }");
    lines.push("    }");
  }

  lines.push("    var transitions = [");
  if (model.commands.length === 0) {
    lines.push("        &'lane'=[&]");
  } else {
    lines.push("        &'lane'=[");
    for (const cmd of model.commands) {
      for (const tok of cmd.tokens) {
        lines.push(`            &${quoteElvishToken(tok)}=${quoteElvishToken(`lane;${cmd.name}`)}`);
      }
    }
    lines.push("        ]");
  }
  for (const cmd of allCommands) {
    if (cmd.subcommands.length === 0) continue;
    const key = `lane;${cmd.path.join(";")}`;
    lines.push(`        &${quoteElvishToken(key)}=[`);
    for (const sub of cmd.subcommands) {
      const subKey = `lane;${sub.path.join(";")}`;
      for (const tok of sub.tokens) {
        lines.push(`            &${quoteElvishToken(tok)}=${quoteElvishToken(subKey)}`);
      }
    }
    lines.push("        ]");
  }
  lines.push("    ]");

  const valueFlagEntries = allCommands
    .map((cmd) => ({ cmd, flags: separateValueFlagsFor(cmd).requiredValueFlags }))
    .filter((entry) => entry.flags.length > 0);
  if (valueFlagEntries.length === 0) {
    lines.push("    var value-flags = [&]");
  } else {
    lines.push("    var value-flags = [");
    for (const { cmd, flags } of valueFlagEntries) {
      const key = `lane;${cmd.path.join(";")}`;
      const flagMap = flags.map((f) => `&${quoteElvishToken(f)}=$true`).join(" ");
      lines.push(`        &${quoteElvishToken(key)}=[${flagMap}]`);
    }
    lines.push("    ]");
  }

  const spaceOptEntries = allCommands
    .map((cmd) => ({ cmd, flags: separateValueFlagsFor(cmd).spaceOptionalFlags }))
    .filter((entry) => entry.flags.length > 0);
  if (spaceOptEntries.length === 0) {
    lines.push("    var space-opt-flags = [&]");
  } else {
    lines.push("    var space-opt-flags = [");
    for (const { cmd, flags } of spaceOptEntries) {
      const key = `lane;${cmd.path.join(";")}`;
      const flagMap = flags.map((f) => `&${quoteElvishToken(f)}=$true`).join(" ");
      lines.push(`        &${quoteElvishToken(key)}=[${flagMap}]`);
    }
    lines.push("    ]");
  }

  const dynamicFlagEntries = allCommands
    .map((cmd) => ({ cmd, entries: Object.entries(cmd.flagValueDynamics) }))
    .filter((entry) => entry.entries.length > 0);
  if (dynamicFlagEntries.length === 0) {
    lines.push("    var dynamic-flag-values = [&]");
  } else {
    lines.push("    var dynamic-flag-values = [");
    for (const { cmd, entries } of dynamicFlagEntries) {
      const key = `lane;${cmd.path.join(";")}`;
      const mapEntries = entries
        .map(([f, kind]) => `&${quoteElvishToken(f)}=${quoteElvishToken(kind)}`)
        .join(" ");
      lines.push(`        &${quoteElvishToken(key)}=[${mapEntries}]`);
    }
    lines.push("    ]");
  }

  lines.push("    var command = 'lane'");
  lines.push("    var after-dd = $false");
  lines.push("    var expect-value = $false");
  lines.push("    var expect-opt-value = $false");
  lines.push("    var prev = ''");
  lines.push("    var pos-count = 0");
  lines.push("    var cur = $words[-1]");
  lines.push("    for word $words[1..-1] {");
  lines.push("        set prev = $word");
  lines.push("        if $after-dd {");
  lines.push("            if (not-eq $command 'lane') { set pos-count = (+ $pos-count 1) }");
  lines.push("            continue");
  lines.push("        }");
  lines.push("        if $expect-value { set expect-value = $false; continue }");
  lines.push("        if $expect-opt-value {");
  lines.push("            set expect-opt-value = $false");
  lines.push("            if (not (str:has-prefix $word '-')) { continue }");
  lines.push("        }");
  lines.push("        if (eq $word '--') { set after-dd = $true; continue }");
  lines.push("        if (str:has-prefix $word '-') {");
  lines.push("            if (not (str:contains $word '=')) {");
  lines.push("                if (and (has-key $value-flags $command) (has-key $value-flags[$command] $word)) {");
  lines.push("                    set expect-value = $true");
  lines.push("                } elif (and (has-key $space-opt-flags $command) (has-key $space-opt-flags[$command] $word)) {");
  lines.push("                    set expect-opt-value = $true");
  lines.push("                }");
  lines.push("            }");
  lines.push("            continue");
  lines.push("        }");
  lines.push("        if (and (has-key $transitions $command) (has-key $transitions[$command] $word)) {");
  lines.push("            set command = $transitions[$command][$word]");
  lines.push("            set pos-count = 0");
  lines.push("        } elif (not-eq $command 'lane') {");
  lines.push("            set pos-count = (+ $pos-count 1)");
  lines.push("        }");
  lines.push("    }");

  lines.push("    if (and (not $after-dd) (or $expect-value (and $expect-opt-value (not (str:has-prefix $cur '-'))))) {");
  lines.push("        if (and (has-key $dynamic-flag-values $command) (has-key $dynamic-flag-values[$command] $prev)) {");
  lines.push("            var kind = $dynamic-flag-values[$command][$prev]");
  if (model.usesHandles) {
    lines.push("            if (eq $kind 'handles') { complete-handles }");
  }
  if (model.usesBranches) {
    lines.push("            if (eq $kind 'branches') { complete-branches }");
  }
  lines.push("        }");
  lines.push("        return");
  lines.push("    }");

  lines.push("    var handlers = [");
  lines.push("        &'lane'= {");
  lines.push("            if $after-dd { return }");
  for (const flag of model.globalFlags) {
    if (flag.short) {
      lines.push(`            cand ${quoteElvishToken(`-${flag.short}`)} ${quoteElvishSummary(flag.summary)}`);
    }
    lines.push(`            cand ${quoteElvishToken(`--${flag.long}`)} ${quoteElvishSummary(flag.summary)}`);
  }
  for (const cmd of model.commands) {
    for (const tok of cmd.tokens) {
      lines.push(`            cand ${quoteElvishToken(tok)} ${quoteElvishSummary(cmd.summary)}`);
    }
  }
  lines.push("        }");

  for (const cmd of allCommands) {
    const key = `lane;${cmd.path.join(";")}`;
    lines.push(`        &${quoteElvishToken(key)}= {`);
    for (const flag of cmd.flags) {
      if (flag.short) {
        lines.push(`            cand ${quoteElvishToken(`-${flag.short}`)} ${quoteElvishSummary(flag.summary)}`);
      }
      lines.push(`            cand ${quoteElvishToken(`--${flag.long}`)} ${quoteElvishSummary(flag.summary)}`);
    }
    for (const sub of cmd.subcommands) {
      for (const tok of sub.tokens) {
        lines.push(`            cand ${quoteElvishToken(tok)} ${quoteElvishSummary(sub.summary)}`);
      }
    }
    if (cmd.staticPositionals && cmd.staticPositionals.length > 0) {
      lines.push("            if (eq $pos-count 0) {");
      for (const val of cmd.staticPositionals) {
        lines.push(`                cand ${quoteElvishToken(val)} ''`);
      }
      lines.push("            }");
    }
    if (cmd.dynamicPositional === "handles") {
      lines.push("            complete-handles");
    } else if (cmd.dynamicPositional === "branches") {
      lines.push("            complete-branches");
    }
    lines.push("        }");
  }

  lines.push("    ]");
  lines.push("    if (has-key $handlers $command) {");
  lines.push("        $handlers[$command]");
  lines.push("    }");
  lines.push("}");

  return `${lines.join("\n")}\n`;
}

/**
 * @type {Readonly<Record<string, (model: CompletionModel) => string>>}
 */
const SHELL_RENDERERS = Object.freeze({
  bash: renderBash,
  elvish: renderElvish,
  fish: renderFish,
  powershell: renderPowershell,
  zsh: renderZsh,
});

/**
 * @param {string} shell
 */
function assertSupportedShell(shell) {
  if (!Object.hasOwn(SHELL_RENDERERS, shell)) {
    throw new UsageError(
      `unsupported shell "${shell}" (expected: ${SUPPORTED_SHELLS.join(", ")})`,
    );
  }
}

/**
 * Generate a shell completion script for `shell` from a `Command[]` table.
 *
 * @param {string} shell
 * @param {Command[]} commands
 * @returns {string}
 */
export function generateCompletions(shell, commands) {
  assertSupportedShell(shell);
  const model = buildCompletionModel(commands);
  return SHELL_RENDERERS[shell](model);
}

/** @type {Command} */
export const command = {
  name: "completions",
  aliases: [],
  summary: "Generate shell completions",
  flags: [],
  positionals: [{ name: "shell", required: true }],
  subcommands: [],
  async run(context, args) {
    const positionals = /** @type {Record<string, unknown> | undefined} */ (args?.positionals);
    const shell = String(positionals?.shell ?? args?.shell ?? "");
    assertSupportedShell(shell);
    const commands = await loadCommands(fileURLToPath(new URL(".", import.meta.url)));
    context.stdout.write(generateCompletions(shell, commands));
    return 0;
  },
};
