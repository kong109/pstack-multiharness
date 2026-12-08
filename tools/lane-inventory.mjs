#!/usr/bin/env node

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { isMain } from "./plugin.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const DEFAULT_HELP_DIR = join(REPO_ROOT, "tests/fixtures/lane-parity/help");
const DEFAULT_PARITY_DIR = join(REPO_ROOT, "docs/lanes/parity");
const UNLISTED_CARRIED_COMMANDS = ["shell"];
const VALID_NOT_CARRIED_REASONS = new Set(["not rebuilt", "covered by pstack"]);
const USAGE = "usage: node tools/lane-inventory.mjs [--strict] [--help-dir <dir>] [--parity-dir <dir>]";
const HELP_TEXT = [
  USAGE,
  "",
  "Compares committed Workrex --help captures against docs/lanes/parity/*.md.",
  "Built-in help subcommands are excluded, and -h and --help flags are optional in ## Flags tables.",
].join("\n");

const SECTION_HEADING_RE = /^([A-Za-z][A-Za-z0-9 _-]*):$/;
const USAGE_LINE_RE = /^Usage:\s+(\S+)(.*)$/;
const OPT_VALUE_PART = String.raw`(?:(?:\s*\[?=|\s+\[?)<[^>]+>(?:\.\.\.)?\]?)*`;
const OPT_SHORT_AND_LONG_RE = new RegExp(`^  (-[A-Za-z0-9]), (--[a-z0-9][a-z0-9-]*)${OPT_VALUE_PART}(?:$| {2,}|\t)`);
const OPT_LONG_ONLY_RE = new RegExp(`^      (--[a-z0-9][a-z0-9-]*)${OPT_VALUE_PART}(?:$| {2,}|\t)`);
const OPT_SHORT_ONLY_RE = new RegExp(`^  (-[A-Za-z0-9])${OPT_VALUE_PART}(?:$| {2,}|\t)`);
const UNRECOGNIZED_OPT_RE = /^ {1,8}-/;
const COMMAND_LINE_RE = /^  ([a-z][a-z0-9-]*)(?: {2,}|\t|$)/;
const PARITY_FLAG_KEY_RE = /^(?:[a-z][a-z0-9-]*\s+)?--[a-z0-9][a-z0-9-]*$/;
const SHORT_FLAG_RE = /^-[A-Za-z0-9]$/;
const COMMAND_NAME_RE = /^[a-z][a-z0-9-]*$/;
const EMPTY_SHORT_RE = /^(?:-|—|–|none|n\/a)$/i;

function splitLines(text) {
  return text.split(/\r\n|\r|\n/);
}

function isHelpFlag(long) {
  return long === "--help" || long === "--version" || long === "-h" || long === "-V";
}

function findMatchingBackticks(text, startIdx, tickCount) {
  let i = startIdx;
  while (i < text.length) {
    if (text[i] === "\n" && (text[i + 1] === "\n" || (text[i + 1] === "\r" && text[i + 2] === "\n"))) {
      return -1;
    }
    if (text[i] === "`") {
      let run = 0;
      while (i + run < text.length && text[i + run] === "`") {
        run += 1;
      }
      if (run === tickCount) {
        return i + run;
      }
      i += run;
    } else {
      i += 1;
    }
  }
  return -1;
}

export function stripHtmlComments(markdown) {
  let out = "";
  let i = 0;
  let atLineStart = true;
  let fenceChar = null;
  let fenceLen = 0;
  let inComment = false;

  while (i < markdown.length) {
    if (inComment) {
      if (markdown.startsWith("-->", i)) {
        inComment = false;
        i += 3;
      } else {
        const ch = markdown[i];
        if (ch === "\n" || ch === "\r") {
          out += ch;
          atLineStart = true;
        }
        i += 1;
      }
      continue;
    }

    if (atLineStart) {
      let lineEnd = markdown.indexOf("\n", i);
      if (lineEnd === -1) lineEnd = markdown.length;
      const line = markdown.slice(i, lineEnd).replace(/\r$/, "");
      const sliceEnd = lineEnd < markdown.length ? lineEnd + 1 : lineEnd;

      if (fenceChar) {
        const closeMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/);
        if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
          fenceChar = null;
          fenceLen = 0;
        }
        out += markdown.slice(i, sliceEnd);
        i = sliceEnd;
        atLineStart = true;
        continue;
      }

      const openMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
      if (openMatch && (openMatch[1][0] === "~" || !openMatch[2].includes("`"))) {
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
        out += markdown.slice(i, sliceEnd);
        i = sliceEnd;
        atLineStart = true;
        continue;
      }
    }

    if (markdown.startsWith("<!--", i)) {
      inComment = true;
      atLineStart = false;
      i += 4;
      continue;
    }

    if (markdown[i] === "`") {
      let run = 0;
      while (i + run < markdown.length && markdown[i + run] === "`") {
        run += 1;
      }
      const closeEnd = findMatchingBackticks(markdown, i + run, run);
      if (closeEnd !== -1) {
        const span = markdown.slice(i, closeEnd);
        out += span;
        atLineStart = span.endsWith("\n");
        i = closeEnd;
        continue;
      }
      out += markdown.slice(i, i + run);
      atLineStart = false;
      i += run;
      continue;
    }

    const ch = markdown[i];
    out += ch;
    atLineStart = ch === "\n";
    i += 1;
  }

  return out;
}

export function parseHelpCapture(text) {
  let usage = null;
  const commands = [];
  const flags = [];
  const unparsedOptions = [];
  let section = null;

  for (const line of splitLines(text)) {
    const usageMatch = line.match(USAGE_LINE_RE);
    if (usageMatch) {
      if (!usage) {
        const bin = usageMatch[1];
        const command = [];
        for (const token of usageMatch[2].trim().split(/\s+/).filter(Boolean)) {
          if (token.startsWith("[") || token.startsWith("<") || token.startsWith("-")) break;
          if (!COMMAND_NAME_RE.test(token)) break;
          command.push(token);
        }
        usage = { bin, command };
      }
      section = null;
      continue;
    }

    const headingMatch = line.match(SECTION_HEADING_RE);
    if (headingMatch) {
      section = headingMatch[1] === "Usage" ? null : headingMatch[1];
      continue;
    }
    if (line.length > 0 && !line.startsWith(" ") && !line.startsWith("\t")) {
      section = null;
      continue;
    }

    if (section === "Options") {
      const both = line.match(OPT_SHORT_AND_LONG_RE);
      if (both) {
        const short = both[1];
        const long = both[2];
        flags.push({ long, short, isHelp: isHelpFlag(long) });
        continue;
      }
      const longOnly = line.match(OPT_LONG_ONLY_RE);
      if (longOnly) {
        const long = longOnly[1];
        flags.push({ long, short: null, isHelp: isHelpFlag(long) });
        continue;
      }
      const shortOnly = line.match(OPT_SHORT_ONLY_RE);
      if (shortOnly) {
        const short = shortOnly[1];
        flags.push({ long: short, short, isHelp: isHelpFlag(short) });
        continue;
      }
      if (UNRECOGNIZED_OPT_RE.test(line)) {
        unparsedOptions.push(line.trim());
      }
    } else if (section && section !== "Arguments") {
      const cmdMatch = line.match(COMMAND_LINE_RE);
      if (cmdMatch && cmdMatch[1] !== "help") {
        commands.push(cmdMatch[1]);
      }
    }
  }

  return { usage, commands, flags, unparsedOptions };
}

function validateCapture(fileName, parsed, expectedTokens, errors) {
  const expectedLabel = expectedTokens.length === 0 ? "top-level command" : expectedTokens.join(" ");
  if (!parsed.usage) {
    errors.push(`capture "${fileName}" is missing a Usage line`);
  } else if (!parsed.usage.bin.startsWith("workrex")) {
    errors.push(`capture "${fileName}" Usage line does not start with workrex (found "${parsed.usage.bin}")`);
  } else {
    const foundTokens = parsed.usage.command;
    const matches =
      foundTokens.length === expectedTokens.length &&
      foundTokens.every((token, idx) => token === expectedTokens[idx]);
    if (!matches) {
      const foundLabel = foundTokens.length === 0 ? "top-level command" : foundTokens.join(" ");
      errors.push(`capture "${fileName}" Usage line does not match "${expectedLabel}" (found "${foundLabel}")`);
    }
  }

  for (const optionLine of parsed.unparsedOptions) {
    errors.push(`unrecognized option line in "${fileName}": ${optionLine}`);
  }
}

export function loadCaptureInventory(helpDir, { notCarried = null } = {}) {
  const notCarriedSet = notCarried ? new Set(notCarried) : null;
  const errors = [];
  const commands = new Map();
  const strayFiles = [];

  if (!existsSync(helpDir)) {
    return {
      topLevelCommands: [],
      allCommands: [],
      commands,
      strayFiles,
      errors: [`help capture directory not found: ${helpDir}`],
    };
  }

  const rootFile = join(helpDir, "workrex.txt");
  if (!existsSync(rootFile)) {
    return {
      topLevelCommands: [],
      allCommands: [],
      commands,
      strayFiles,
      errors: [`missing top-level capture "workrex.txt" in ${helpDir}`],
    };
  }

  const rootParsed = parseHelpCapture(readFileSync(rootFile, "utf8"));
  validateCapture("workrex.txt", rootParsed, [], errors);
  const topLevelCommands = [...new Set(rootParsed.commands)];
  const allCommands = [...new Set([...topLevelCommands, ...UNLISTED_CARRIED_COMMANDS])].sort();
  const expectedFiles = new Set(["workrex.txt"]);

  for (const cmd of allCommands) {
    const cmdFileName = `${cmd}.txt`;
    expectedFiles.add(cmdFileName);
    const cmdFilePath = join(helpDir, cmdFileName);

    if (!existsSync(cmdFilePath)) {
      errors.push(`missing command capture "${cmdFileName}"`);
      commands.set(cmd, {
        name: cmd,
        subcommands: [],
        flags: [],
        missingCaptures: [cmdFileName],
      });
      continue;
    }

    const parsed = parseHelpCapture(readFileSync(cmdFilePath, "utf8"));
    validateCapture(cmdFileName, parsed, [cmd], errors);
    const flags = parsed.flags.map((flag) => ({
      key: flag.long,
      long: flag.long,
      short: flag.short,
      isHelp: flag.isHelp,
      subcommand: null,
    }));
    const missingCaptures = [];
    const requireSubcommands = notCarriedSet ? !notCarriedSet.has(cmd) : false;

    for (const sub of parsed.commands) {
      const subFileName = `${cmd}-${sub}.txt`;
      const subFilePath = join(helpDir, subFileName);
      const allowSubcommand = notCarriedSet ? !notCarriedSet.has(cmd) : existsSync(subFilePath);

      if (allowSubcommand) {
        expectedFiles.add(subFileName);
      }
      if (!existsSync(subFilePath)) {
        if (requireSubcommands) {
          missingCaptures.push(subFileName);
          errors.push(`missing subcommand capture "${subFileName}"`);
        }
        continue;
      }
      if (allowSubcommand) {
        const subParsed = parseHelpCapture(readFileSync(subFilePath, "utf8"));
        validateCapture(subFileName, subParsed, [cmd, sub], errors);
        for (const flag of subParsed.flags) {
          flags.push({
            key: `${sub} ${flag.long}`,
            long: flag.long,
            short: flag.short,
            isHelp: flag.isHelp,
            subcommand: sub,
          });
        }
      }
    }

    commands.set(cmd, {
      name: cmd,
      subcommands: parsed.commands,
      flags,
      missingCaptures,
    });
  }

  for (const entry of readdirSync(helpDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith(".txt")) continue;
    if (!expectedFiles.has(entry.name)) {
      strayFiles.push(entry.name);
      errors.push(`stray capture file "${entry.name}"`);
    }
  }

  return {
    topLevelCommands,
    allCommands,
    commands,
    strayFiles,
    errors,
  };
}

function splitTableRow(line) {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return null;
  let raw = trimmed;
  if (raw.startsWith("|")) raw = raw.slice(1);
  if (raw.endsWith("|") && !raw.endsWith("\\|")) raw = raw.slice(0, -1);

  const cells = [];
  let current = "";
  let inCode = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "\\" && !inCode && i + 1 < raw.length && raw[i + 1] === "|") {
      current += "|";
      i += 1;
    } else if (ch === "`") {
      inCode = !inCode;
      current += ch;
    } else if (ch === "|" && !inCode) {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function isSeparatorRow(cells) {
  return cells !== null && cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell));
}

function stripCode(cell) {
  const trimmed = cell.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("`") && trimmed.endsWith("`")) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function extractAllTables(lines) {
  const tables = [];
  let fence = null;
  for (let i = 0; i < lines.length - 1; i += 1) {
    const line = lines[i];
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (
        fenceMatch &&
        fenceMatch[1][0] === fence[0] &&
        fenceMatch[1].length >= fence.length &&
        fenceMatch[2].trim() === ""
      ) {
        fence = null;
      }
      continue;
    }
    if (fenceMatch && (fenceMatch[1][0] === "~" || !fenceMatch[2].includes("`"))) {
      fence = fenceMatch[1];
      continue;
    }

    const header = splitTableRow(line);
    const separator = splitTableRow(lines[i + 1]);
    if (!header || !isSeparatorRow(separator)) continue;

    const rows = [];
    let j = i + 2;
    for (; j < lines.length; j += 1) {
      if (lines[j].trim() === "") break;
      const cells = splitTableRow(lines[j]);
      if (!cells) break;
      rows.push(cells);
    }
    tables.push({ header, rows });
    i = j - 1;
  }
  return tables;
}

export function parseNotCarried(markdown) {
  const table = extractAllTables(splitLines(stripHtmlComments(markdown)))[0] ?? null;
  if (!table) {
    return { entries: [], errors: ["not-carried.md: missing command table"] };
  }

  const headers = table.header.map((h) => stripCode(h).toLowerCase());
  const commandIdx = headers.findIndex((h) => h === "command");
  const reasonIdx = headers.findIndex((h) => h === "reason");
  const cmdCol = commandIdx === -1 ? 0 : commandIdx;
  const reasonCol = reasonIdx === -1 ? 1 : reasonIdx;

  const entries = [];
  const errors = [];
  const seen = new Set();

  for (const cells of table.rows) {
    const command = stripCode(cells[cmdCol] ?? "");
    const reason = stripCode(cells[reasonCol] ?? "");

    if (!command || !COMMAND_NAME_RE.test(command)) {
      errors.push(`not-carried.md: invalid command "${command}"`);
      continue;
    }
    if (seen.has(command)) {
      errors.push(`not-carried.md: duplicate command "${command}"`);
      continue;
    }
    seen.add(command);

    if (!VALID_NOT_CARRIED_REASONS.has(reason)) {
      errors.push(
        `not-carried.md: invalid reason "${reason}" for "${command}" (expected "not rebuilt" or "covered by pstack")`,
      );
    }
    entries.push({ command, reason });
  }

  return { entries, errors };
}

export function parseParityFlags(markdown) {
  const lines = splitLines(stripHtmlComments(markdown));
  let start = -1;
  let end = lines.length;
  let fence = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (
        fenceMatch &&
        fenceMatch[1][0] === fence[0] &&
        fenceMatch[1].length >= fence.length &&
        fenceMatch[2].trim() === ""
      ) {
        fence = null;
      }
      continue;
    }
    if (fenceMatch && (fenceMatch[1][0] === "~" || !fenceMatch[2].includes("`"))) {
      fence = fenceMatch[1];
      continue;
    }

    if (start === -1) {
      if (/^##\s+(?:1\.\s+)?Flags\s*$/i.test(line)) {
        start = i + 1;
      }
    } else if (/^##\s+/.test(line)) {
      end = i;
      break;
    }
  }

  if (start === -1) {
    return {
      found: false,
      tableCount: 0,
      hasShortColumn: false,
      missingShortColumns: 0,
      rows: [],
      duplicates: [],
      invalid: [],
    };
  }

  const sectionLines = lines.slice(start, end);
  const tables = extractAllTables(sectionLines);
  if (tables.length === 0) {
    return {
      found: true,
      tableCount: 0,
      hasShortColumn: false,
      missingShortColumns: 0,
      rows: [],
      duplicates: [],
      invalid: [],
    };
  }

  const rows = [];
  const duplicates = [];
  const invalid = [];
  const seen = new Set();
  let missingShortColumns = 0;

  for (const table of tables) {
    const headers = table.header.map((h) => stripCode(h).toLowerCase());
    const longIdx = headers.findIndex((h) => /\b(long|flag)\b/.test(h));
    const shortIdx = headers.findIndex((h) => /\bshort\b/.test(h));
    const keyCol = longIdx === -1 ? 0 : longIdx;
    const tableHasShort = shortIdx !== -1;
    if (!tableHasShort) {
      missingShortColumns += 1;
    }

    for (const cells of table.rows) {
      const rawKey = stripCode(cells[keyCol] ?? "").replace(/\s+/g, " ");
      if (!rawKey || !PARITY_FLAG_KEY_RE.test(rawKey)) {
        invalid.push(rawKey || "<empty>");
        continue;
      }
      if (seen.has(rawKey)) {
        duplicates.push(rawKey);
        continue;
      }
      seen.add(rawKey);

      let short = null;
      if (tableHasShort) {
        const rawShort = stripCode(cells[shortIdx] ?? "");
        if (rawShort && !EMPTY_SHORT_RE.test(rawShort)) {
          if (!SHORT_FLAG_RE.test(rawShort)) {
            invalid.push(`${rawKey} short "${rawShort}"`);
            continue;
          }
          short = rawShort;
        }
      }

      rows.push({ key: rawKey, short });
    }
  }

  return {
    found: true,
    tableCount: tables.length,
    hasShortColumn: missingShortColumns === 0,
    missingShortColumns,
    rows,
    duplicates,
    invalid,
  };
}

export function checkInventory({
  helpDir = DEFAULT_HELP_DIR,
  parityDir = DEFAULT_PARITY_DIR,
  strict = false,
} = {}) {
  const errors = [];
  const notCarriedPath = join(parityDir, "not-carried.md");
  let notCarriedEntries = [];

  if (!existsSync(notCarriedPath)) {
    errors.push(`missing not-carried table "${notCarriedPath}"`);
  } else {
    const parsedNotCarried = parseNotCarried(readFileSync(notCarriedPath, "utf8"));
    notCarriedEntries = parsedNotCarried.entries;
    errors.push(...parsedNotCarried.errors);
  }

  const notCarried = notCarriedEntries.map((entry) => entry.command);
  const notCarriedSet = new Set(notCarried);

  const inventory = loadCaptureInventory(helpDir, { notCarried: notCarriedSet });
  errors.push(...inventory.errors);

  const topLevelSet = new Set(inventory.topLevelCommands);
  for (const cmd of notCarried) {
    if (inventory.topLevelCommands.length > 0 && !topLevelSet.has(cmd)) {
      errors.push(`not-carried.md names command not in workrex.txt: "${cmd}"`);
    }
    if (existsSync(join(parityDir, `${cmd}.md`))) {
      errors.push(`not-carried command "${cmd}" also has parity file "${cmd}.md"`);
    }
  }

  const carriedCommands = inventory.allCommands.filter((cmd) => !notCarriedSet.has(cmd)).sort();
  const results = [];

  for (const command of carriedCommands) {
    const parityPath = join(parityDir, `${command}.md`);
    if (!existsSync(parityPath)) {
      results.push({ command, status: "missing" });
      continue;
    }

    const capture = inventory.commands.get(command);
    const parsed = parseParityFlags(readFileSync(parityPath, "utf8"));
    const requiredFlags = new Map();
    const allowedFlags = new Map();

    for (const flag of capture?.flags ?? []) {
      allowedFlags.set(flag.key, flag);
      if (!flag.isHelp) {
        requiredFlags.set(flag.key, flag);
      }
    }

    const parityRows = new Map(parsed.rows.map((row) => [row.key, row]));
    const cmdErrors = [];
    if (!parsed.found) {
      cmdErrors.push("missing ## Flags section");
    }
    if (parsed.missingShortColumns > 0) {
      const capturedShorts = [
        ...new Set(
          [...allowedFlags.values()]
            .filter((flag) => flag.short && (!flag.isHelp || parityRows.has(flag.key)))
            .map((flag) => flag.short),
        ),
      ].sort();
      if (capturedShorts.length > 0) {
        cmdErrors.push(`missing Short name column (cannot verify ${capturedShorts.join(", ")})`);
      } else {
        cmdErrors.push("missing Short name column");
      }
    }
    for (const dup of parsed.duplicates) {
      cmdErrors.push(`duplicate flag "${dup}"`);
    }
    for (const inv of parsed.invalid) {
      cmdErrors.push(`invalid flag row "${inv}"`);
    }

    const lacking = [...requiredFlags.keys()].filter((key) => !parityRows.has(key)).sort();
    const extra = [...parityRows.keys()].filter((key) => !allowedFlags.has(key)).sort();
    const shortMismatches = [];

    if (parsed.hasShortColumn) {
      for (const key of [...allowedFlags.keys()].sort()) {
        const row = parityRows.get(key);
        if (!row) continue;
        const expected = allowedFlags.get(key).short;
        if (row.short !== expected) {
          shortMismatches.push(`${key} (expected ${expected ?? "none"}, got ${row.short ?? "none"})`);
        }
      }
    }

    if (lacking.length === 0 && extra.length === 0 && shortMismatches.length === 0 && cmdErrors.length === 0) {
      results.push({ command, status: "covered" });
    } else {
      results.push({
        command,
        status: "failed",
        lacking,
        extra,
        shortMismatches,
        errors: cmdErrors,
      });
    }
  }

  const ok =
    errors.length === 0 &&
    results.every((result) => result.status === "covered" || (!strict && result.status === "missing"));

  return {
    ok,
    results,
    notCarried,
    errors,
  };
}

export function formatReport(report) {
  const lines = [];

  for (const result of report.results) {
    if (result.status === "covered" || result.status === "missing") {
      lines.push(`${result.command}: ${result.status}`);
      continue;
    }
    const parts = [];
    if (result.lacking.length > 0) parts.push(`lacking ${result.lacking.join(", ")}`);
    if (result.extra.length > 0) parts.push(`extra ${result.extra.join(", ")}`);
    if (result.shortMismatches.length > 0) parts.push(`short ${result.shortMismatches.join(", ")}`);
    if (result.errors.length > 0) parts.push(`error ${result.errors.join("; ")}`);
    lines.push(`${result.command}: ${parts.join("; ")}`);
  }

  for (const err of report.errors) {
    lines.push(`error: ${err}`);
  }

  return lines.join("\n");
}

function parseCliArgs(argv) {
  let strict = false;
  let helpDir = DEFAULT_HELP_DIR;
  let parityDir = DEFAULT_PARITY_DIR;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      return { help: true };
    }
    if (arg === "--strict") {
      strict = true;
      continue;
    }
    if (arg === "--help-dir" || arg === "--parity-dir") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) {
        return { error: `missing value for ${arg}` };
      }
      if (arg === "--help-dir") helpDir = resolve(value);
      else parityDir = resolve(value);
      i += 1;
      continue;
    }
    if (arg.startsWith("--help-dir=")) {
      const value = arg.slice("--help-dir=".length);
      if (!value) return { error: "missing value for --help-dir" };
      helpDir = resolve(value);
      continue;
    }
    if (arg.startsWith("--parity-dir=")) {
      const value = arg.slice("--parity-dir=".length);
      if (!value) return { error: "missing value for --parity-dir" };
      parityDir = resolve(value);
      continue;
    }
    return { error: `unknown argument: ${arg}` };
  }

  return { help: false, strict, helpDir, parityDir };
}

export function main(argv = process.argv.slice(2)) {
  const parsed = parseCliArgs(argv);
  if (parsed.error) {
    console.error(`${parsed.error}\n${USAGE}`);
    return 2;
  }
  if (parsed.help) {
    console.log(HELP_TEXT);
    return 0;
  }

  const report = checkInventory({
    helpDir: parsed.helpDir,
    parityDir: parsed.parityDir,
    strict: parsed.strict,
  });
  const output = formatReport(report);
  if (output) {
    console.log(output);
  }
  return report.ok ? 0 : 1;
}

if (isMain(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
