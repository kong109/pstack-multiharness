import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { loadCommands, main, parseArgs, UsageError } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import { defaultContext, shellArgvFor } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { assertDriver, conformance, DRIVER_METHODS } from "../plugins/pstack/skills/lane/scripts/lib/drivers/contract.mjs";
import { loadDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/index.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { EXIT, LaneError, NAME } from "../plugins/pstack/skills/lane/scripts/lib/errors.mjs";
import { parseYaml } from "../plugins/pstack/skills/lane/scripts/lib/yaml.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const laneRoot = join(repoRoot, "plugins/pstack/skills/lane");
const scriptsDir = join(laneRoot, "scripts");
const libDir = join(scriptsDir, "lib");
const commandsDir = join(libDir, "commands");
const laneEntry = join(scriptsDir, "lane.mjs");

/** @type {string[]} */
const tempDirs = [];

async function makeTempDir(prefix = "lane-scaffold-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function captureStreams() {
  let out = "";
  let err = "";
  return {
    stdout: {
      write(text) {
        out += String(text);
      },
    },
    stderr: {
      write(text) {
        err += String(text);
      },
    },
    out: () => out,
    err: () => err,
  };
}

/**
 * @param {string} dir
 * @returns {Promise<string[]>}
 */
async function collectMjsFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  /** @type {string[]} */
  const files = [];
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectMjsFiles(fullPath)));
    } else if (entry.isFile() && entry.name.endsWith(".mjs")) {
      files.push(fullPath);
    }
  }
  return files.sort();
}

/**
 * @param {string} source
 * @returns {string}
 */
function stripJsComments(source) {
  let out = "";
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ch;
      i++;
      while (i < len && source[i] !== "\n") {
        const cur = source[i];
        out += cur;
        if (cur === "\\" && i + 1 < len) {
          out += source[i + 1];
          i += 2;
          continue;
        }
        i++;
        if (cur === quote) break;
      }
      continue;
    }
    if (ch === "`") {
      out += ch;
      i++;
      while (i < len) {
        const cur = source[i];
        out += cur;
        if (cur === "\\" && i + 1 < len) {
          out += source[i + 1];
          i += 2;
          continue;
        }
        i++;
        if (cur === "`") break;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * @param {string} clause
 * @returns {string[]}
 */
function extractDestructuredNames(clause) {
  return clause
    .split(",")
    .map((part) => part.trim().replace(/^\.\.\./, "").split(/[:=]/)[0].trim())
    .filter((name) => name.length > 0);
}

/**
 * @param {string} source
 * @returns {string[]}
 */
function findShellExecViolations(source) {
  const code = stripJsComments(source);
  /** @type {string[]} */
  const violations = [];

  if (/\bshell\s*:\s*true\b/.test(code)) {
    violations.push("sets shell: true");
  }
  if (/\bshell\s*:\s*(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)/.test(code)) {
    violations.push("sets shell to a string path");
  }
  if (/\bexecSync\b/.test(code)) {
    violations.push("references execSync");
  }
  if (/\bchild_process\s*\.\s*exec\b/.test(code)) {
    violations.push("calls child_process.exec");
  }

  const cpImportRe = /(?:^|[;\n])\s*import\s+([^;'"`]+?)\s+from\s+["'](?:node:)?child_process["']/g;
  for (const match of code.matchAll(cpImportRe)) {
    const clause = match[1];
    const namedMatch = clause.match(/\{([\s\S]*?)\}/);
    if (namedMatch) {
      const names = namedMatch[1].split(",").map((part) => part.trim().split(/\s+as\s+/)[0].trim());
      if (names.includes("exec")) {
        violations.push("imports exec from child_process");
      }
      if (names.includes("execSync")) {
        violations.push("imports execSync from child_process");
      }
    }
    const nsMatch = clause.match(/\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)/);
    if (nsMatch) {
      const alias = nsMatch[1];
      if (new RegExp(`\\b${alias}\\s*\\.\\s*exec\\s*\\(`).test(code)) {
        violations.push(`calls ${alias}.exec() on child_process namespace`);
      }
    }
    const defaultMatch = clause.match(/^([A-Za-z_$][A-Za-z0-9_$]*)/);
    if (defaultMatch && !defaultMatch[1].startsWith("{") && defaultMatch[1] !== "*") {
      const alias = defaultMatch[1];
      if (new RegExp(`\\b${alias}\\s*\\.\\s*exec\\s*\\(`).test(code)) {
        violations.push(`calls ${alias}.exec() on child_process default import`);
      }
    }
  }

  const dynamicDirectRe = /(?:\(\s*await\s+)?(?:import|require)\s*\(\s*["'](?:node:)?child_process["']\s*\)\s*\)?\s*\.\s*(?:exec|execSync)\b/;
  if (dynamicDirectRe.test(code)) {
    violations.push("dynamically calls child_process.exec");
  }

  const dynamicDestructureRe =
    /(?:const|let|var)\s*\{([\s\S]*?)\}\s*=\s*(?:await\s+)?(?:import|require)\s*\(\s*["'](?:node:)?child_process["']\s*\)/g;
  for (const match of code.matchAll(dynamicDestructureRe)) {
    const names = extractDestructuredNames(match[1]);
    if (names.includes("exec")) {
      violations.push("dynamically destructures exec from child_process");
    }
    if (names.includes("execSync")) {
      violations.push("dynamically destructures execSync from child_process");
    }
  }

  const dynamicThenDestructureRe =
    /\bimport\s*\(\s*["'](?:node:)?child_process["']\s*\)\s*\.\s*then\s*\(\s*(?:async\s*)?\(\s*\{([\s\S]*?)\}/g;
  for (const match of code.matchAll(dynamicThenDestructureRe)) {
    const names = extractDestructuredNames(match[1]);
    if (names.includes("exec")) {
      violations.push("dynamically destructures exec in import().then()");
    }
    if (names.includes("execSync")) {
      violations.push("dynamically destructures execSync in import().then()");
    }
  }

  const dynamicAliasRe =
    /(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:await\s+)?(?:import|require)\s*\(\s*["'](?:node:)?child_process["']\s*\)/g;
  for (const match of code.matchAll(dynamicAliasRe)) {
    const alias = match[1];
    if (new RegExp(`\\b${alias}\\s*\\.\\s*(?:exec|execSync)\\s*\\(`).test(code)) {
      violations.push(`calls ${alias}.exec() on dynamically imported child_process`);
    }
  }

  const dynamicThenAliasRe =
    /\bimport\s*\(\s*["'](?:node:)?child_process["']\s*\)\s*\.\s*then\s*\(\s*(?:async\s*)?\(?\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\)?\s*=>/g;
  for (const match of code.matchAll(dynamicThenAliasRe)) {
    const alias = match[1];
    if (new RegExp(`\\b${alias}\\s*\\.\\s*(?:exec|execSync)\\s*\\(`).test(code)) {
      violations.push(`calls ${alias}.exec() in import().then()`);
    }
  }

  return violations;
}

/**
 * Extract a balanced `{...}` type expression starting at the index right after `{`.
 * @param {string} text
 * @param {number} startAfterOpenBrace
 * @returns {{ expr: string, endIndex: number } | null}
 */
function readBalancedTypeExpr(text, startAfterOpenBrace) {
  let idx = startAfterOpenBrace;
  let depth = 1;
  while (idx < text.length && depth > 0) {
    const ch = text[idx];
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    idx++;
  }
  if (depth !== 0) return null;
  const raw = text.slice(startAfterOpenBrace, idx - 1);
  const expr = raw
    .split("\n")
    .map((line) => line.replace(/^\s*\*\s?/, "").trim())
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return { expr, endIndex: idx };
}

/**
 * Parse every JSDoc `@typedef` block along with its type expression and `@property` map.
 * @param {string} source
 * @returns {Map<string, { typeExpr: string, properties: Map<string, { type: string, optional: boolean }> }>}
 */
function parseJsdocTypedefs(source) {
  /** @type {Map<string, { typeExpr: string, properties: Map<string, { type: string, optional: boolean }> }>} */
  const defs = new Map();
  const blockRe = /\/\*\*[\s\S]*?\*\//g;

  for (const blockMatch of source.matchAll(blockRe)) {
    const block = blockMatch[0];
    const typedefRe = /@typedef\s*\{/g;
    const matches = [...block.matchAll(typedefRe)];
    for (let m = 0; m < matches.length; m++) {
      const match = matches[m];
      const start = (match.index ?? 0) + match[0].length;
      const sliceEnd = m + 1 < matches.length ? (matches[m + 1].index ?? block.length) : block.length;
      const section = block.slice(0, sliceEnd);
      const typeInfo = readBalancedTypeExpr(section, start);
      if (!typeInfo) continue;

      const tail = section.slice(typeInfo.endIndex);
      const nameMatch = tail.match(/^\s*([A-Za-z_$][A-Za-z0-9_$]*)/);
      if (!nameMatch) continue;
      const name = nameMatch[1];

      /** @type {Map<string, { type: string, optional: boolean }>} */
      const properties = new Map();
      const propTail = tail.slice(nameMatch[0].length);
      const propRe = /@property\s*\{/g;
      for (const propMatch of propTail.matchAll(propRe)) {
        const propStart = (propMatch.index ?? 0) + propMatch[0].length;
        const propType = readBalancedTypeExpr(propTail, propStart);
        if (!propType) continue;
        const propAfter = propTail.slice(propType.endIndex);
        const propNameMatch = propAfter.match(/^\s*(\[)?([A-Za-z_$][A-Za-z0-9_$]*)(?:\])?/);
        if (propNameMatch) {
          properties.set(propNameMatch[2], {
            type: propType.expr,
            optional: Boolean(propNameMatch[1]),
          });
        }
      }

      defs.set(name, { typeExpr: typeInfo.expr, properties });
    }
  }
  return defs;
}

/**
 * Verify that `source` declares each expected JSDoc typedef with its structural kind and core properties/tokens.
 * Superset-safe: extra optional or required fields added by later units are permitted.
 *
 * @param {string} source
 * @param {Record<string, { kind: "object", properties: string[] } | { kind: "union" | "function", mustInclude: string[] }>} expectations
 * @returns {string[]}
 */
function verifyTypedefShapes(source, expectations) {
  const defs = parseJsdocTypedefs(source);
  /** @type {string[]} */
  const errors = [];

  for (const [name, spec] of Object.entries(expectations)) {
    const def = defs.get(name);
    if (!def) {
      errors.push(`missing @typedef ${name}`);
      continue;
    }
    if (spec.kind === "object") {
      if (def.typeExpr !== "object") {
        errors.push(`@typedef ${name} must be {object}, got {${def.typeExpr}}`);
        continue;
      }
      for (const prop of spec.properties) {
        const found = def.properties.get(prop);
        if (!found || found.type.length === 0) {
          errors.push(`@typedef ${name} missing @property ${prop}`);
        }
      }
    } else if (spec.kind === "union") {
      if (!def.typeExpr.includes("|")) {
        errors.push(`@typedef ${name} must be a union type, got {${def.typeExpr}}`);
        continue;
      }
      for (const token of spec.mustInclude) {
        if (!def.typeExpr.includes(token)) {
          errors.push(`@typedef ${name} union missing ${token}`);
        }
      }
    } else if (spec.kind === "function") {
      if (!def.typeExpr.includes("=>")) {
        errors.push(`@typedef ${name} must be a function type, got {${def.typeExpr}}`);
        continue;
      }
      for (const token of spec.mustInclude) {
        if (!def.typeExpr.includes(token)) {
          errors.push(`@typedef ${name} function type missing ${token}`);
        }
      }
    }
  }

  return errors;
}

function assertValidCommandShape(cmd) {
  expect(typeof cmd.name).toBe("string");
  expect(cmd.name.length).toBeGreaterThan(0);
  expect(Array.isArray(cmd.aliases)).toBe(true);
  for (const alias of cmd.aliases) {
    expect(typeof alias).toBe("string");
    expect(alias.length).toBeGreaterThan(0);
  }
  expect(typeof cmd.summary).toBe("string");
  if (!cmd.hidden) {
    expect(cmd.summary.length).toBeGreaterThan(0);
  }
  if (cmd.hidden !== undefined) {
    expect(typeof cmd.hidden).toBe("boolean");
  }
  expect(Array.isArray(cmd.flags)).toBe(true);
  for (const flag of cmd.flags) {
    expect(typeof flag.long).toBe("string");
    expect(flag.long.length).toBeGreaterThan(0);
    expect(typeof flag.summary).toBe("string");
  }
  expect(Array.isArray(cmd.positionals)).toBe(true);
  for (const pos of cmd.positionals) {
    expect(typeof pos.name).toBe("string");
    expect(pos.name.length).toBeGreaterThan(0);
  }
  const hasSubcommands = Array.isArray(cmd.subcommands) && cmd.subcommands.length > 0;
  if (cmd.run !== undefined || !hasSubcommands) {
    expect(typeof cmd.run).toBe("function");
  }
  if (cmd.subcommands !== undefined) {
    expect(Array.isArray(cmd.subcommands)).toBe(true);
    for (const sub of cmd.subcommands) {
      assertValidCommandShape(sub);
    }
  }
}

const EXPECTED_VISIBLE_COMMANDS = [
  "add",
  "capture",
  "close",
  "completions",
  "config",
  "init",
  "list",
  "merge",
  "migrate",
  "open",
  "path",
  "reap-agents",
  "rebase",
  "remote",
  "remove",
  "rename",
  "resurrect",
  "run",
  "send",
  "shell",
  "status",
  "sync-files",
  "wait",
  "worktrees",
];

describe("1. Command scan & shape", () => {
  test("loadCommands finds 24 non-hidden commands with exact names and aliases", async () => {
    const commands = await loadCommands(commandsDir);
    const visible = commands.filter((c) => !c.hidden);

    expect(visible.length).toBe(24);
    expect(visible.map((c) => c.name)).toEqual(EXPECTED_VISIBLE_COMMANDS);

    const byName = new Map(commands.map((c) => [c.name, c]));
    expect(byName.get("remove")?.aliases).toContain("rm");
    expect(byName.get("list")?.aliases).toContain("ls");

    for (const cmd of commands) {
      assertValidCommandShape(cmd);
    }
  });
});

describe("2. Library & driver exports", () => {
  /** @type {Array<[string, string[]]>} */
  const REQUIRED_EXPORTS = [
    ["config.mjs", ["loadConfig", "hostFor"]],
    [
      "git.mjs",
      [
        "repoRoot",
        "defaultBranch",
        "resolveBase",
        "worktreeList",
        "worktreeAdd",
        "branchList",
        "worktreeRemove",
        "branchDelete",
        "isMerged",
        "isClean",
        "ensurePushed",
        "cloneIfMissing",
        "bringHome",
        "dropRemoteBranch",
      ],
    ],
    [
      "lanes.mjs",
      [
        "readLane",
        "writeLane",
        "readSent",
        "writeSent",
        "listLanes",
        "findLane",
        "findTarget",
        "allLanes",
        "knownHandles",
        "assertFree",
        "requireLocal",
        "writePointer",
        "removePointer",
        "forgetPointer",
        "listPointers",
        "projectOf",
        "clonePath",
        "deriveHandle",
        "branchName",
        "worktreePath",
        "sessionName",
      ],
    ],
    ["github.mjs", ["prForBranch", "prByNumber", "listPrs"]],
    ["status.mjs", ["laneStatus", "waitFor", "formatElapsed"]],
    ["agents.mjs", ["resolveAgent", "prepareFork"]],
    ["trust.mjs", ["preapprove", "forgetTrust"]],
    ["drivers/select.mjs", ["selectDriver"]],
    ["hooks.mjs", ["runHooks"]],
    ["files.mjs", ["syncFiles", "sendFiles"]],
    ["session.mjs", ["startSession", "placeBrief"]],
    ["brief.mjs", ["loadBrief", "renderBrief", "briefFlags"]],
    ["teardown.mjs", ["removeLane", "closeSession"]],
    ["homecoming.mjs", ["hydrateLane", "comeHome"]],
    ["drivers/rex.mjs", ["createDriver"]],
    ["drivers/tuios.mjs", ["createDriver"]],
    ["drivers/herdr.mjs", ["createDriver"]],
    ["drivers/tmux.mjs", ["createDriver"]],
    ["cli.mjs", ["main", "loadCommands", "parseArgs"]],
    ["context.mjs", ["defaultContext"]],
    ["errors.mjs", ["LaneError", "EXIT", "NAME"]],
    ["yaml.mjs", ["parseYaml"]],
    ["drivers/contract.mjs", ["DRIVER_METHODS", "assertDriver", "conformance"]],
    ["drivers/index.mjs", ["loadDriver"]],
    ["drivers/test.mjs", ["createTestDriver"]],
  ];

  test("every planned library and driver file exists and exports every required symbol", async () => {
    for (const [relFile, requiredNames] of REQUIRED_EXPORTS) {
      const fullPath = join(libDir, relFile);
      expect(existsSync(fullPath)).toBe(true);
      const mod = await import(pathToFileURL(fullPath).href);
      for (const name of requiredNames) {
        expect(Object.hasOwn(mod, name)).toBe(true);
        expect(mod[name]).not.toBeUndefined();
      }
    }
  });

  test("briefFlags, DRIVER_METHODS, EXIT, and NAME match plan contracts", async () => {
    const briefMod = await import(pathToFileURL(join(libDir, "brief.mjs")).href);
    expect(Array.isArray(briefMod.briefFlags)).toBe(true);

    expect(Array.isArray(DRIVER_METHODS)).toBe(true);
    expect(Object.isFrozen(DRIVER_METHODS)).toBe(true);
    expect(DRIVER_METHODS.length).toBe(19);
    expect([...DRIVER_METHODS]).toEqual([
      "available",
      "exec",
      "put",
      "find",
      "epoch",
      "open",
      "send",
      "keys",
      "capture",
      "status",
      "watch",
      "alive",
      "reportsState",
      "rename",
      "focus",
      "close",
      "isCurrent",
      "split",
      "adopt",
    ]);

    expect(Object.isFrozen(EXIT)).toBe(true);
    expect(EXIT).toEqual({
      error: 1,
      waiting: 3,
      ambiguous: 4,
      notFound: 5,
      stalled: 6,
      gone: 7,
      unknownStatus: 8,
      notImplemented: 70,
      timeout: 124,
    });

    expect(Object.isFrozen(NAME)).toBe(true);
    expect(NAME).toEqual({
      waiting: "agent_waiting",
      ambiguous: "ambiguous_target",
      notFound: "agent_not_found",
      stalled: "send_stalled",
      gone: "agent_gone",
      unknownStatus: "agent_status_unknown",
      timeout: "timeout",
    });
  });

  test("types.mjs declares JSDoc @typedef shapes and core properties for all 25 plan data shapes", () => {
    const typesPath = join(libDir, "types.mjs");
    expect(existsSync(typesPath)).toBe(true);
    const source = readFileSync(typesPath, "utf8");

    /** @type {Record<string, { kind: "object", properties: string[] } | { kind: "union" | "function", mustInclude: string[] }>} */
    const requiredShapes = {
      Lane: {
        kind: "object",
        properties: [
          "handle",
          "project",
          "host",
          "mux",
          "worktree",
          "branch",
          "base",
          "agent",
          "session",
          "launch",
          "epoch",
          "extraWindows",
          "mode",
          "target",
          "parentSession",
          "headless",
          "homecoming",
          "createdAt",
        ],
      },
      Host: { kind: "object", properties: ["os", "projects"] },
      Config: {
        kind: "object",
        properties: [
          "location",
          "main_branch",
          "base_branch",
          "worktree_dir",
          "worktree_naming",
          "worktree_prefix",
          "layout",
          "agent",
          "agents",
          "hooks",
          "files",
          "remote_files",
          "merge_strategy",
          "merge_keep",
          "confirm_unmerged_removal",
          "auto_name",
          "nerdfont",
          "status_icons",
          "placement",
          "hosts",
          "cleanup",
          "github",
          "parity",
        ],
      },
      PaneSpec: {
        kind: "object",
        properties: ["name", "command", "focus", "zoom", "split", "size", "percentage", "target"],
      },
      SessionLayout: {
        kind: "object",
        properties: [
          "windows",
          "fromWindowsKey",
          "mode",
          "windowPlacement",
          "sessionGrouping",
          "windowPrefix",
          "defaultSession",
          "promptFileOnly",
        ],
      },
      AgentEntry: { kind: "object", properties: ["command", "type", "args", "env"] },
      Hooks: { kind: "object", properties: ["shell", "post_create", "pre_merge", "pre_remove"] },
      FileLists: { kind: "object", properties: ["copy", "symlink"] },
      HookVars: { kind: "union", mustInclude: ['"post_create"', '"pre_merge"', '"pre_remove"'] },
      DriverState: {
        kind: "union",
        mustInclude: ['"idle"', '"working"', '"blocked"', '"done"', '"error"', '"unknown"'],
      },
      AgentObservation: { kind: "object", properties: ["state", "changedAt", "activeAt", "now"] },
      SentTurn: { kind: "object", properties: ["at", "state", "changedAt"] },
      Target: { kind: "object", properties: ["lane", "worktree", "branch", "host"] },
      RemoveOpts: { kind: "object", properties: ["hooks", "keepBranch", "checked"] },
      Landing: { kind: "function", mustInclude: ["Promise<", '"landed"', '"conflicted"'] },
      Pane: { kind: "object", properties: ["run", "argv", "env", "agent", "split"] },
      Window: { kind: "object", properties: ["name", "panes"] },
      OpenOpts: { kind: "object", properties: ["name", "cwd", "windows", "mode", "focus"] },
      AgentLaunch: {
        kind: "object",
        properties: ["agent", "kind", "argv", "env", "prompt", "input", "bangDelay", "nameCommand"],
      },
      LaneDriver: { kind: "object", properties: ["id", ...DRIVER_METHODS] },
      Pointer: { kind: "object", properties: ["handle", "project", "host", "mux", "worktree"] },
      Io: { kind: "object", properties: ["os", "exec", "put", "read", "shellArgv"] },
      Context: {
        kind: "object",
        properties: [
          "cwd",
          "env",
          "home",
          "dirs",
          "stdout",
          "stderr",
          "now",
          "config",
          "driverFor",
          "local",
          "ioFor",
          "hostName",
          "self",
        ],
      },
      Command: { kind: "object", properties: ["name", "aliases", "summary", "flags", "positionals"] },
      ParityCase: { kind: "object", properties: ["name", "command", "setup", "argv", "compare"] },
    };

    expect(Object.keys(requiredShapes).length).toBe(25);
    expect(verifyTypedefShapes(source, requiredShapes)).toEqual([]);

    const bogusSingle = "/** @typedef {number} Lane */";
    expect(verifyTypedefShapes(bogusSingle, { Lane: requiredShapes.Lane }).length).toBeGreaterThan(0);

    const bogusAll = Object.keys(requiredShapes)
      .map((name) => `/** @typedef {number} ${name} */`)
      .join("\n");
    expect(verifyTypedefShapes(bogusAll, requiredShapes).length).toBe(25);

    const missingProp = "/**\n * @typedef {object} Target\n * @property {Lane | null} lane\n */";
    expect(verifyTypedefShapes(missingProp, { Target: requiredShapes.Target }).length).toBe(3);

    const withExtraOptional = `/**
 * @typedef {object} Target
 * @property {Lane | null} lane
 * @property {string} worktree
 * @property {string | null} branch
 * @property {string} host
 * @property {string} [futureField]
 */`;
    expect(verifyTypedefShapes(withExtraOptional, { Target: requiredShapes.Target })).toEqual([]);
  });
});

describe("3. No shell execution & vendor isolation", () => {
  test("no .mjs file under plugins/pstack/skills/lane/ uses child_process.exec, execSync, or shell: true", async () => {
    const files = await collectMjsFiles(laneRoot);
    expect(files.length).toBeGreaterThan(20);
    expect(files.some((f) => f.endsWith(`${sep}vendor${sep}js-yaml.mjs`))).toBe(true);

    /** @type {string[]} */
    const failures = [];
    for (const file of files) {
      const source = await readFile(file, "utf8");
      const issues = findShellExecViolations(source);
      if (issues.length > 0) {
        failures.push(`${relative(laneRoot, file)}: ${issues.join(", ")}`);
      }
    }
    expect(failures).toEqual([]);
  });

  test("shell-execution detector catches real violations and ignores comments and safe exec methods", () => {
    expect(findShellExecViolations('import { exec } from "node:child_process";').length).toBeGreaterThan(0);
    expect(findShellExecViolations('import { execSync } from "child_process";').length).toBeGreaterThan(0);
    expect(findShellExecViolations('import * as cp from "node:child_process"; cp.exec("ls");').length).toBeGreaterThan(0);
    expect(findShellExecViolations('spawn("git", ["status"], { shell: true });').length).toBeGreaterThan(0);
    expect(findShellExecViolations('spawn("git", ["status"], { shell: "/bin/sh" });').length).toBeGreaterThan(0);
    expect(findShellExecViolations("spawn('git', ['status'], { shell: '/bin/bash' });").length).toBeGreaterThan(0);
    expect(findShellExecViolations("spawn('git', ['status'], { shell: `/bin/sh` });").length).toBeGreaterThan(0);
    expect(
      findShellExecViolations('const { exec } = await import("node:child_process"); exec("ls");').length,
    ).toBeGreaterThan(0);
    expect(
      findShellExecViolations('const { execSync } = await import("child_process");').length,
    ).toBeGreaterThan(0);
    expect(
      findShellExecViolations('(await import("node:child_process")).exec("ls");').length,
    ).toBeGreaterThan(0);
    expect(
      findShellExecViolations('import("child_process").then(({ exec }) => exec("ls"));').length,
    ).toBeGreaterThan(0);
    expect(
      findShellExecViolations('const cp = await import("node:child_process"); cp.exec("ls");').length,
    ).toBeGreaterThan(0);
    expect(
      findShellExecViolations(`
        // Never use execSync, shell: true, or shell: "/bin/sh" here.
        import { spawn } from "node:child_process";
        const { spawn: dynSpawn } = await import("node:child_process");
        const m = /foo/.exec("foobar");
        await io.exec(["git", "status"]);
        spawn("git", ["status"], { shell: false });
        dynSpawn("git", ["status"], { shell: false });
      `),
    ).toEqual([]);
  });

  test("only scripts/lib/yaml.mjs imports from vendor/", async () => {
    const files = await collectMjsFiles(laneRoot);
    const vendorDir = join(scriptsDir, "vendor");
    /** @type {string[]} */
    const importers = [];

    for (const file of files) {
      if (file.startsWith(vendorDir + sep)) continue;
      const code = stripJsComments(await readFile(file, "utf8"));
      const staticVendor = /(?:^|[;\n])\s*import\s+(?:[^;'"`]*?\bfrom\s*)?["'][^"']*vendor\/[^"']*["']/;
      const dynamicVendor = /\bimport\s*\(\s*["'][^"']*vendor\/[^"']*["']\s*\)/;
      if (staticVendor.test(code) || dynamicVendor.test(code)) {
        importers.push(relative(laneRoot, file).split(sep).join("/"));
      }
    }

    expect(importers).toEqual(["scripts/lib/yaml.mjs"]);
  });
});

describe("4. CLI (cli.mjs & lane.mjs)", () => {
  async function writeFixtureCommands(dir) {
    const errorsUrl = pathToFileURL(join(libDir, "errors.mjs")).href;

    await writeFile(
      join(dir, "hello.mjs"),
      `
export const command = {
  name: "hello",
  aliases: ["hi"],
  summary: "Greet a target.",
  flags: [
    { long: "loud", short: "l", summary: "Shout greeting" },
    { long: "tag", short: "t", value: "TEXT", repeat: true, summary: "Attach tag" },
  ],
  positionals: [{ name: "who", required: true }],
  async run(context, args) {
    context.stdout.write(JSON.stringify({ loud: args.loud, tag: args.tag, who: args.who }) + "\\n");
    return 0;
  },
};
`,
      "utf8",
    );

    await writeFile(
      join(dir, "stubby.mjs"),
      `
import { EXIT } from ${JSON.stringify(errorsUrl)};
export const command = {
  name: "stubby",
  aliases: [],
  summary: "Placeholder command.",
  stub: true,
  flags: [],
  positionals: [],
  async run(context) {
    context.stdout.write("not implemented\\n");
    return EXIT.notImplemented;
  },
};
`,
      "utf8",
    );

    await writeFile(
      join(dir, "_secret.mjs"),
      `
export const command = {
  name: "_secret",
  aliases: [],
  summary: "Internal hidden helper.",
  hidden: true,
  flags: [{ long: "code", value: "N", summary: "Exit code" }],
  positionals: [],
  async run(context, args) {
    const code = args.code ? Number(args.code) : 0;
    context.stdout.write("ran-hidden\\n");
    return code;
  },
};
`,
      "utf8",
    );

    await writeFile(
      join(dir, "manage.mjs"),
      `
export const command = {
  name: "manage",
  aliases: [],
  summary: "Manage items.",
  flags: [],
  positionals: [],
  subcommands: [
    {
      name: "start",
      aliases: ["up"],
      summary: "Start an item.",
      flags: [{ long: "dry-run", short: "n", summary: "Preview only" }],
      positionals: [{ name: "item", required: true }],
      async run(context, args) {
        context.stdout.write(JSON.stringify({ sub: "start", dryRun: args["dry-run"], item: args.item }) + "\\n");
        return 0;
      },
    },
    {
      name: "stop",
      aliases: [],
      summary: "Stop an item.",
      flags: [],
      positionals: [],
      async run(context) {
        context.stdout.write("stopped\\n");
        return 0;
      },
    },
  ],
};
`,
      "utf8",
    );

    await writeFile(
      join(dir, "remote-demo.mjs"),
      `
export const command = {
  name: "remote-demo",
  aliases: [],
  summary: "Inspect and manage remote hosts.",
  flags: [{ long: "json", summary: "Emit JSON output" }],
  positionals: [],
  subcommands: [
    {
      name: "list",
      aliases: ["ls"],
      summary: "List configured remotes.",
      flags: [],
      positionals: [],
      async run(context, args) {
        context.stdout.write(JSON.stringify({ sub: "list", json: Boolean(args.json) }) + "\\n");
        return 0;
      },
    },
  ],
  async run(context, args) {
    context.stdout.write(JSON.stringify({ parent: true, json: Boolean(args.json) }) + "\\n");
    return 0;
  },
};
`,
      "utf8",
    );

    await writeFile(
      join(dir, "fail.mjs"),
      `
import { LaneError } from ${JSON.stringify(errorsUrl)};
export const command = {
  name: "fail",
  aliases: [],
  summary: "Throw a requested error kind.",
  flags: [],
  positionals: [
    { name: "kind", required: true },
    { name: "message", required: true },
  ],
  async run(_context, args) {
    if (args.kind === "unexpected") {
      throw new Error(String(args.message));
    }
    throw new LaneError(String(args.kind), String(args.message));
  },
};
`,
      "utf8",
    );
  }

  test("--help on real commands lists every non-hidden command and exits 0", async () => {
    const io = captureStreams();
    const ctx = defaultContext({ stdout: io.stdout, stderr: io.stderr });
    const code = await main(["--help"], ctx);
    expect(code).toBe(0);
    expect(io.err()).toBe("");
    for (const name of EXPECTED_VISIBLE_COMMANDS) {
      expect(io.out()).toMatch(new RegExp(`\\b${name}\\b`));
    }
  });

  test("fixture dir: hidden command runs, stays out of help and visible count", async () => {
    const dir = await makeTempDir("lane-cli-fixture-");
    await writeFixtureCommands(dir);

    const loaded = await loadCommands(dir);
    const visible = loaded.filter((c) => !c.hidden);
    expect(visible.map((c) => c.name)).toEqual(["fail", "hello", "manage", "remote-demo", "stubby"]);
    expect(visible.some((c) => c.name === "_secret")).toBe(false);
    expect(loaded.some((c) => c.name === "_secret")).toBe(true);

    const helpIo = captureStreams();
    const helpCode = await main(["--help"], defaultContext({ stdout: helpIo.stdout, stderr: helpIo.stderr }), {
      commandsDir: dir,
    });
    expect(helpCode).toBe(0);
    expect(helpIo.out()).toContain("hello");
    expect(helpIo.out()).toContain("stubby");
    expect(helpIo.out()).not.toContain("_secret");

    const runIo = captureStreams();
    const runCode = await main(
      ["_secret", "--code", "11"],
      defaultContext({ stdout: runIo.stdout, stderr: runIo.stderr }),
      { commandsDir: dir },
    );
    expect(runCode).toBe(11);
    expect(runIo.out()).toBe("ran-hidden\n");
  });

  test("fixture stub command exits 70 bare or with arbitrary args, and still serves --help", async () => {
    const dir = await makeTempDir("lane-cli-stub-");
    await writeFixtureCommands(dir);

    const bareIo = captureStreams();
    const bareCode = await main(["stubby"], defaultContext({ stdout: bareIo.stdout, stderr: bareIo.stderr }), {
      commandsDir: dir,
    });
    expect(bareCode).toBe(70);
    expect(bareCode).toBe(EXIT.notImplemented);
    expect(bareIo.out()).toContain("not implemented");
    expect(bareIo.err()).toBe("");

    const withArgsIo = captureStreams();
    const withArgsCode = await main(
      ["stubby", "my-feature", "--base", "main", "--json"],
      defaultContext({ stdout: withArgsIo.stdout, stderr: withArgsIo.stderr }),
      { commandsDir: dir },
    );
    expect(withArgsCode).toBe(70);
    expect(withArgsCode).toBe(EXIT.notImplemented);
    expect(withArgsIo.out()).toContain("not implemented");
    expect(withArgsIo.err()).toBe("");

    const helpIo = captureStreams();
    const helpCode = await main(
      ["stubby", "--help"],
      defaultContext({ stdout: helpIo.stdout, stderr: helpIo.stderr }),
      { commandsDir: dir },
    );
    expect(helpCode).toBe(0);
    expect(helpIo.out()).toContain("Usage: lane stubby");
    expect(helpIo.err()).toBe("");
  });

  test("subcommands dispatch on first positional, support help, and reject unknown subcommands", async () => {
    const dir = await makeTempDir("lane-cli-sub-");
    await writeFixtureCommands(dir);

    const okIo = captureStreams();
    const okCode = await main(
      ["manage", "start", "-n", "alpha"],
      defaultContext({ stdout: okIo.stdout, stderr: okIo.stderr }),
      { commandsDir: dir },
    );
    expect(okCode).toBe(0);
    expect(JSON.parse(okIo.out())).toEqual({ sub: "start", dryRun: true, item: "alpha" });

    const aliasIo = captureStreams();
    const aliasCode = await main(
      ["manage", "up", "beta"],
      defaultContext({ stdout: aliasIo.stdout, stderr: aliasIo.stderr }),
      { commandsDir: dir },
    );
    expect(aliasCode).toBe(0);
    expect(JSON.parse(aliasIo.out())).toEqual({ sub: "start", dryRun: false, item: "beta" });

    const helpIo = captureStreams();
    const helpCode = await main(
      ["manage", "start", "--help"],
      defaultContext({ stdout: helpIo.stdout, stderr: helpIo.stderr }),
      { commandsDir: dir },
    );
    expect(helpCode).toBe(0);
    expect(helpIo.out()).toContain("Usage: lane manage start");
    expect(helpIo.out()).toContain("--dry-run");

    const badIo = captureStreams();
    const badCode = await main(
      ["manage", "nonexistent"],
      defaultContext({ stdout: badIo.stdout, stderr: badIo.stderr }),
      { commandsDir: dir },
    );
    expect(badCode).toBe(2);
    expect(badIo.err()).toContain("nonexistent");

    const emptySubIo = captureStreams();
    const emptySubCode = await main(["manage"], defaultContext({ stdout: emptySubIo.stdout, stderr: emptySubIo.stderr }), {
      commandsDir: dir,
    });
    expect(emptySubCode).toBe(2);
    expect(emptySubIo.err()).toContain("Usage: lane manage");

    const parentBareIo = captureStreams();
    const parentBareCode = await main(
      ["remote-demo"],
      defaultContext({ stdout: parentBareIo.stdout, stderr: parentBareIo.stderr }),
      { commandsDir: dir },
    );
    expect(parentBareCode).toBe(0);
    expect(JSON.parse(parentBareIo.out())).toEqual({ parent: true, json: false });

    const preFlagSubIo = captureStreams();
    const preFlagSubCode = await main(
      ["remote-demo", "--json", "list"],
      defaultContext({ stdout: preFlagSubIo.stdout, stderr: preFlagSubIo.stderr }),
      { commandsDir: dir },
    );
    expect(preFlagSubCode).toBe(0);
    expect(JSON.parse(preFlagSubIo.out())).toEqual({ sub: "list", json: true });

    const postFlagSubIo = captureStreams();
    const postFlagSubCode = await main(
      ["remote-demo", "list", "--json"],
      defaultContext({ stdout: postFlagSubIo.stdout, stderr: postFlagSubIo.stderr }),
      { commandsDir: dir },
    );
    expect(postFlagSubCode).toBe(0);
    expect(JSON.parse(postFlagSubIo.out())).toEqual({ sub: "list", json: true });

    const dupFlagSubIo = captureStreams();
    const dupFlagSubCode = await main(
      ["remote-demo", "--json", "list", "--json"],
      defaultContext({ stdout: dupFlagSubIo.stdout, stderr: dupFlagSubIo.stderr }),
      { commandsDir: dir },
    );
    expect(dupFlagSubCode).toBe(2);
    expect(dupFlagSubIo.err()).toContain("--json");

    const parentHelpIo = captureStreams();
    const parentHelpCode = await main(
      ["remote-demo", "--help"],
      defaultContext({ stdout: parentHelpIo.stdout, stderr: parentHelpIo.stderr }),
      { commandsDir: dir },
    );
    expect(parentHelpCode).toBe(0);
    expect(parentHelpIo.err()).toBe("");
    expect(parentHelpIo.out()).toContain("list");
    expect(parentHelpIo.out()).toContain("--json");
  });

  test("lane help prints top-level, command, and subcommand help and rejects unknown commands", async () => {
    const dir = await makeTempDir("lane-cli-help-");
    await writeFixtureCommands(dir);

    const topIo = captureStreams();
    expect(
      await main(["help"], defaultContext({ stdout: topIo.stdout, stderr: topIo.stderr }), { commandsDir: dir }),
    ).toBe(0);
    expect(topIo.err()).toBe("");
    expect(topIo.out()).toContain("Usage: lane <command> [options]");
    expect(topIo.out()).toContain("hello");
    expect(topIo.out()).toContain("remote-demo");
    expect(topIo.out()).not.toContain("_secret");

    const cmdIo = captureStreams();
    expect(
      await main(["help", "hello"], defaultContext({ stdout: cmdIo.stdout, stderr: cmdIo.stderr }), {
        commandsDir: dir,
      }),
    ).toBe(0);
    expect(cmdIo.err()).toBe("");
    expect(cmdIo.out()).toContain("Usage: lane hello");
    expect(cmdIo.out()).toContain("--loud");

    const subIo = captureStreams();
    expect(
      await main(["help", "remote-demo", "list"], defaultContext({ stdout: subIo.stdout, stderr: subIo.stderr }), {
        commandsDir: dir,
      }),
    ).toBe(0);
    expect(subIo.err()).toBe("");
    expect(subIo.out()).toContain("Usage: lane remote-demo list");

    const badIo = captureStreams();
    expect(
      await main(["help", "nonexistent"], defaultContext({ stdout: badIo.stdout, stderr: badIo.stderr }), {
        commandsDir: dir,
      }),
    ).toBe(2);
    expect(badIo.out()).toBe("");
    expect(badIo.err()).toContain("nonexistent");
  });

  test("value flags reject flag-shaped next tokens, allow inline and bare '-', and reject repeated non-repeatable flags", async () => {
    const dir = await makeTempDir("lane-cli-flag-guards-");
    await writeFile(
      join(dir, "wait.mjs"),
      `
export const command = {
  name: "wait",
  aliases: [],
  summary: "Wait for a status.",
  flags: [
    { long: "status", short: "s", value: "STATE", summary: "Target status" },
    { long: "force", short: "f", summary: "Force wait" },
  ],
  positionals: [{ name: "target", required: true }],
  async run(context, args) {
    context.stdout.write(JSON.stringify({ status: args.status, force: args.force, target: args.target }) + "\\n");
    return 0;
  },
};
`,
      "utf8",
    );

    const waitSpec = {
      name: "wait",
      aliases: [],
      summary: "Wait for a status.",
      flags: [
        { long: "status", short: "s", value: "STATE", summary: "Target status" },
        { long: "force", short: "f", summary: "Force wait" },
      ],
      positionals: [{ name: "target", required: true }],
      async run() {
        return 0;
      },
    };

    expect(() => parseArgs(waitSpec, ["--status", "--no-such-flag", "example"])).toThrow(UsageError);
    expect(() => parseArgs(waitSpec, ["-s", "-x", "example"])).toThrow(UsageError);
    expect(parseArgs(waitSpec, ["--status=-val", "example"]).flags.status).toBe("-val");
    expect(parseArgs(waitSpec, ["--status", "-", "example"]).flags.status).toBe("-");
    expect(parseArgs(waitSpec, ["-s", "-", "example"]).flags.status).toBe("-");

    expect(() => parseArgs(waitSpec, ["--status", "done", "--status", "working", "example"])).toThrow(UsageError);
    expect(() => parseArgs(waitSpec, ["-f", "-f", "example"])).toThrow(UsageError);
    expect(() => parseArgs(waitSpec, ["-ff", "example"])).toThrow(UsageError);
    expect(() => parseArgs(waitSpec, ["--force", "-f", "example"])).toThrow(UsageError);

    const flagShapedIo = captureStreams();
    expect(
      await main(
        ["wait", "--status", "--no-such-flag", "example"],
        defaultContext({ stdout: flagShapedIo.stdout, stderr: flagShapedIo.stderr }),
        { commandsDir: dir },
      ),
    ).toBe(2);
    expect(flagShapedIo.err()).toContain("--status");

    const inlineIo = captureStreams();
    expect(
      await main(
        ["wait", "--status=-val", "example"],
        defaultContext({ stdout: inlineIo.stdout, stderr: inlineIo.stderr }),
        { commandsDir: dir },
      ),
    ).toBe(0);
    expect(JSON.parse(inlineIo.out())).toEqual({ status: "-val", force: false, target: "example" });

    const dashIo = captureStreams();
    expect(
      await main(
        ["wait", "--status", "-", "example"],
        defaultContext({ stdout: dashIo.stdout, stderr: dashIo.stderr }),
        { commandsDir: dir },
      ),
    ).toBe(0);
    expect(JSON.parse(dashIo.out())).toEqual({ status: "-", force: false, target: "example" });

    const dupValueIo = captureStreams();
    expect(
      await main(
        ["wait", "--status", "done", "--status", "working", "example"],
        defaultContext({ stdout: dupValueIo.stdout, stderr: dupValueIo.stderr }),
        { commandsDir: dir },
      ),
    ).toBe(2);
    expect(dupValueIo.err()).toContain("--status");

    const dupBoolIo = captureStreams();
    expect(
      await main(
        ["wait", "-f", "-f", "example"],
        defaultContext({ stdout: dupBoolIo.stdout, stderr: dupBoolIo.stderr }),
        { commandsDir: dir },
      ),
    ).toBe(2);
    expect(dupBoolIo.err()).toContain("--force");
  });

  test("unknown command, unknown flag, and empty argv exit 2", async () => {
    const dir = await makeTempDir("lane-cli-usage-");
    await writeFixtureCommands(dir);

    const emptyIo = captureStreams();
    expect(await main([], defaultContext({ stdout: emptyIo.stdout, stderr: emptyIo.stderr }), { commandsDir: dir })).toBe(2);
    expect(emptyIo.out()).toBe("");
    expect(emptyIo.err()).toContain("Usage: lane");

    const badCmdIo = captureStreams();
    expect(
      await main(["does-not-exist"], defaultContext({ stdout: badCmdIo.stdout, stderr: badCmdIo.stderr }), {
        commandsDir: dir,
      }),
    ).toBe(2);
    expect(badCmdIo.err()).toContain("does-not-exist");

    const topFlagIo = captureStreams();
    expect(
      await main(["--bogus"], defaultContext({ stdout: topFlagIo.stdout, stderr: topFlagIo.stderr }), {
        commandsDir: dir,
      }),
    ).toBe(2);
    expect(topFlagIo.err()).toContain("--bogus");

    const cmdFlagIo = captureStreams();
    expect(
      await main(["hello", "--bogus", "world"], defaultContext({ stdout: cmdFlagIo.stdout, stderr: cmdFlagIo.stderr }), {
        commandsDir: dir,
      }),
    ).toBe(2);
    expect(cmdFlagIo.err()).toContain("--bogus");
  });

  test("--version prints version and path of scripts/lane.mjs and exits 0", async () => {
    const io = captureStreams();
    const code = await main(["--version"], defaultContext({ stdout: io.stdout, stderr: io.stderr }));
    expect(code).toBe(0);
    expect(io.err()).toBe("");
    expect(io.out()).toMatch(/^lane \S+ \(.+\)\n$/);
    expect(io.out()).toContain(laneEntry);
  });

  test("LaneError and unexpected Error formatting and exit codes", async () => {
    const dir = await makeTempDir("lane-cli-errors-");
    await writeFixtureCommands(dir);

    for (const [kind, label] of Object.entries(NAME)) {
      const io = captureStreams();
      const code = await main(
        ["fail", kind, "detail text"],
        defaultContext({ stdout: io.stdout, stderr: io.stderr }),
        { commandsDir: dir },
      );
      expect(code).toBe(EXIT[/** @type {keyof typeof EXIT} */ (kind)]);
      expect(io.err()).toBe(`Error: ${label}: detail text\n`);
    }

    const plainIo = captureStreams();
    expect(
      await main(["fail", "error", "plain refusal"], defaultContext({ stdout: plainIo.stdout, stderr: plainIo.stderr }), {
        commandsDir: dir,
      }),
    ).toBe(1);
    expect(plainIo.err()).toBe("Error: plain refusal\n");

    const crashIo = captureStreams();
    expect(
      await main(["fail", "unexpected", "boom"], defaultContext({ stdout: crashIo.stdout, stderr: crashIo.stderr }), {
        commandsDir: dir,
      }),
    ).toBe(1);
    expect(crashIo.err()).toBe("Error: boom\n");
  });

  test("parseArgs handles flags, clusters, repeatables, --, positionals, and UsageError", () => {
    const spec = {
      name: "demo",
      aliases: [],
      summary: "Demo",
      flags: [
        { long: "verbose", short: "v", repeat: true, summary: "Verbosity" },
        { long: "force", short: "f", summary: "Force" },
        { long: "host", short: "H", value: "HOST", summary: "Target host" },
        { long: "env", short: "e", value: "KV", repeat: true, summary: "Env pair" },
      ],
      positionals: [
        { name: "target", required: true },
        { name: "extra", required: false },
        { name: "rest", variadic: true },
      ],
      async run() {
        return 0;
      },
    };

    const parsed = parseArgs(spec, [
      "-vvf",
      "--host=box-1",
      "-e",
      "A=1",
      "-eB=2",
      "--",
      "--not-a-flag",
      "-h",
      "tail-1",
      "tail-2",
    ]);
    expect(parsed.help).toBe(false);
    expect(parsed.flags).toEqual({
      verbose: 2,
      force: true,
      host: "box-1",
      env: ["A=1", "B=2"],
    });
    expect(parsed.positionals).toEqual({
      target: "--not-a-flag",
      extra: "-h",
      rest: ["tail-1", "tail-2"],
    });
    expect(parsed._).toEqual(["--not-a-flag", "-h", "tail-1", "tail-2"]);

    const omittedOpt = parseArgs(spec, ["-H", "local", "only-target"]);
    expect(omittedOpt.flags.host).toBe("local");
    expect(omittedOpt.positionals).toEqual({ target: "only-target", extra: undefined, rest: [] });

    expect(parseArgs(spec, ["--help"]).help).toBe(true);
    expect(parseArgs(spec, ["-h"]).help).toBe(true);

    expect(() => parseArgs(spec, ["--unknown", "t"])).toThrow(UsageError);
    expect(() => parseArgs(spec, ["-z", "t"])).toThrow(UsageError);
    expect(() => parseArgs(spec, ["--host"])).toThrow(UsageError);
    expect(() => parseArgs(spec, ["-H"])).toThrow(UsageError);
    expect(() => parseArgs(spec, ["--force=yes", "t"])).toThrow(UsageError);
    expect(() => parseArgs(spec, [])).toThrow(UsageError);

    const fixedPos = {
      ...spec,
      positionals: [{ name: "one", required: true }],
    };
    expect(() => parseArgs(fixedPos, ["a", "b"])).toThrow(UsageError);

    const reqVariadic = {
      ...spec,
      positionals: [{ name: "items", required: true, variadic: true }],
    };
    expect(() => parseArgs(reqVariadic, [])).toThrow(UsageError);
  });

  test("running scripts/lane.mjs --version directly with node exits 0 and prints version + path", async () => {
    const ctx = defaultContext();
    const res = await ctx.local.exec(["node", laneEntry, "--version"]);
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toMatch(/^lane \S+ \(.+\)\n$/);
    expect(res.stdout).toContain(laneEntry);
  });

  test("loadCommands rejects stub commands that declare flags, positionals, or subcommands", async () => {
    const badCases = [
      {
        label: "flags",
        source: `export const command = {
  name: "bad-stub",
  aliases: [],
  summary: "Invalid stub with flags.",
  stub: true,
  flags: [{ long: "force", summary: "Force" }],
  positionals: [],
  async run() { return 70; },
};`,
      },
      {
        label: "positionals",
        source: `export const command = {
  name: "bad-stub",
  aliases: [],
  summary: "Invalid stub with positionals.",
  stub: true,
  flags: [],
  positionals: [{ name: "target" }],
  async run() { return 70; },
};`,
      },
      {
        label: "subcommands",
        source: `export const command = {
  name: "bad-stub",
  aliases: [],
  summary: "Invalid stub with subcommands.",
  stub: true,
  flags: [],
  positionals: [],
  subcommands: [
    {
      name: "child",
      aliases: [],
      summary: "Child subcommand.",
      flags: [],
      positionals: [],
      async run() { return 0; },
    },
  ],
  async run() { return 70; },
};`,
      },
    ];

    for (const item of badCases) {
      const dir = await makeTempDir(`lane-cli-bad-stub-${item.label}-`);
      await writeFile(join(dir, "bad-stub.mjs"), item.source, "utf8");
      try {
        await loadCommands(dir);
        throw new Error(`expected loadCommands to reject stub with ${item.label}`);
      } catch (err) {
        expect(err).toBeInstanceOf(LaneError);
        expect(/** @type {LaneError} */ (err).kind).toBe("error");
      }
    }
  });

  test("stub command serves --help after arbitrary arguments while non-help invocation exits 70", async () => {
    const dir = await makeTempDir("lane-cli-stub-help-");
    await writeFixtureCommands(dir);

    const helpAfterArgIo = captureStreams();
    const helpAfterArgCode = await main(
      ["stubby", "my-feature", "--help"],
      defaultContext({ stdout: helpAfterArgIo.stdout, stderr: helpAfterArgIo.stderr }),
      { commandsDir: dir },
    );
    expect(helpAfterArgCode).toBe(0);
    expect(helpAfterArgIo.out()).toContain("Usage: lane stubby");
    expect(helpAfterArgIo.err()).toBe("");

    const shortHelpIo = captureStreams();
    const shortHelpCode = await main(
      ["stubby", "my-feature", "-h"],
      defaultContext({ stdout: shortHelpIo.stdout, stderr: shortHelpIo.stderr }),
      { commandsDir: dir },
    );
    expect(shortHelpCode).toBe(0);
    expect(shortHelpIo.out()).toContain("Usage: lane stubby");
    expect(shortHelpIo.err()).toBe("");

    const stubRunIo = captureStreams();
    const stubRunCode = await main(
      ["stubby", "my-feature"],
      defaultContext({ stdout: stubRunIo.stdout, stderr: stubRunIo.stderr }),
      { commandsDir: dir },
    );
    expect(stubRunCode).toBe(70);
    expect(stubRunCode).toBe(EXIT.notImplemented);
    expect(stubRunIo.out()).toContain("not implemented");
    expect(stubRunIo.err()).toBe("");

    const afterDdHelpIo = captureStreams();
    const afterDdHelpCode = await main(
      ["stubby", "--", "--help"],
      defaultContext({ stdout: afterDdHelpIo.stdout, stderr: afterDdHelpIo.stderr }),
      { commandsDir: dir },
    );
    expect(afterDdHelpCode).toBe(70);
    expect(afterDdHelpIo.out()).toContain("not implemented");
    expect(afterDdHelpIo.err()).toBe("");
  });

  test("optionalValue flags parse inline value or bare boolean and render [=VAL] in help", async () => {
    const forkSpec = {
      name: "forkcmd",
      aliases: [],
      summary: "Fork a session.",
      flags: [{ long: "fork", short: "F", value: "ID", optionalValue: true, summary: "Fork from session" }],
      positionals: [{ name: "name", required: true }],
      async run() {
        return 0;
      },
    };

    const withValue = parseArgs(forkSpec, ["--fork=abc", "target"]);
    expect(withValue.flags.fork).toBe("abc");
    expect(withValue.positionals.name).toBe("target");

    const bareFlag = parseArgs(forkSpec, ["--fork", "target"]);
    expect(bareFlag.flags.fork).toBe(true);
    expect(bareFlag.positionals.name).toBe("target");

    const shortWithValue = parseArgs(forkSpec, ["-F=xyz", "target"]);
    expect(shortWithValue.flags.fork).toBe("xyz");
    expect(shortWithValue.positionals.name).toBe("target");

    const shortBare = parseArgs(forkSpec, ["-F", "target"]);
    expect(shortBare.flags.fork).toBe(true);
    expect(shortBare.positionals.name).toBe("target");

    const omitted = parseArgs(forkSpec, ["target"]);
    expect(omitted.flags.fork).toBeUndefined();
    expect(omitted.positionals.name).toBe("target");

    const dir = await makeTempDir("lane-cli-optval-");
    await writeFile(
      join(dir, "forkcmd.mjs"),
      `export const command = {
  name: "forkcmd",
  aliases: [],
  summary: "Fork a session.",
  flags: [{ long: "fork", short: "F", value: "ID", optionalValue: true, summary: "Fork from session" }],
  positionals: [{ name: "name", required: true }],
  async run(context, args) {
    context.stdout.write(JSON.stringify({ fork: args.flags.fork, name: args.positionals.name }) + "\\n");
    return 0;
  },
};`,
      "utf8",
    );

    const helpIo = captureStreams();
    expect(
      await main(["forkcmd", "--help"], defaultContext({ stdout: helpIo.stdout, stderr: helpIo.stderr }), {
        commandsDir: dir,
      }),
    ).toBe(0);
    expect(helpIo.out()).toContain("--fork[=<ID>]");
    expect(helpIo.err()).toBe("");

    const valIo = captureStreams();
    expect(
      await main(["forkcmd", "--fork=abc", "target"], defaultContext({ stdout: valIo.stdout, stderr: valIo.stderr }), {
        commandsDir: dir,
      }),
    ).toBe(0);
    expect(JSON.parse(valIo.out())).toEqual({ fork: "abc", name: "target" });

    const bareIo = captureStreams();
    expect(
      await main(["forkcmd", "--fork", "target"], defaultContext({ stdout: bareIo.stdout, stderr: bareIo.stderr }), {
        commandsDir: dir,
      }),
    ).toBe(0);
    expect(JSON.parse(bareIo.out())).toEqual({ fork: true, name: "target" });
  });

  test("parseArgs and main runArgs expose afterDoubleDash with only post-separator tokens", async () => {
    const dashSpec = {
      name: "dashcmd",
      aliases: [],
      summary: "Forward trailing args.",
      flags: [{ long: "quiet", short: "q", summary: "Quiet mode" }],
      positionals: [
        { name: "name", required: true },
        { name: "rest", variadic: true },
      ],
      async run() {
        return 0;
      },
    };

    const withDd = parseArgs(dashSpec, ["-q", "alpha", "--", "--not-a-flag", "beta"]);
    expect(withDd.flags.quiet).toBe(true);
    expect(withDd.positionals).toEqual({ name: "alpha", rest: ["--not-a-flag", "beta"] });
    expect(withDd._).toEqual(["alpha", "--not-a-flag", "beta"]);
    expect(withDd.afterDoubleDash).toEqual(["--not-a-flag", "beta"]);

    const withoutDd = parseArgs(dashSpec, ["-q", "alpha", "beta"]);
    expect(withoutDd._).toEqual(["alpha", "beta"]);
    expect(withoutDd.afterDoubleDash).toEqual([]);

    const dir = await makeTempDir("lane-cli-doubledash-");
    await writeFile(
      join(dir, "dashcmd.mjs"),
      `export const command = {
  name: "dashcmd",
  aliases: [],
  summary: "Forward trailing args.",
  flags: [{ long: "quiet", short: "q", summary: "Quiet mode" }],
  positionals: [
    { name: "name", required: true },
    { name: "rest", variadic: true },
  ],
  async run(context, args) {
    context.stdout.write(JSON.stringify({ _: args._, afterDoubleDash: args.afterDoubleDash, name: args.name }) + "\\n");
    return 0;
  },
};`,
      "utf8",
    );

    const runWithDdIo = captureStreams();
    expect(
      await main(
        ["dashcmd", "-q", "alpha", "--", "--not-a-flag", "beta"],
        defaultContext({ stdout: runWithDdIo.stdout, stderr: runWithDdIo.stderr }),
        { commandsDir: dir },
      ),
    ).toBe(0);
    expect(JSON.parse(runWithDdIo.out())).toEqual({
      _: ["alpha", "--not-a-flag", "beta"],
      afterDoubleDash: ["--not-a-flag", "beta"],
      name: "alpha",
    });

    const runWithoutDdIo = captureStreams();
    expect(
      await main(
        ["dashcmd", "-q", "alpha", "beta"],
        defaultContext({ stdout: runWithoutDdIo.stdout, stderr: runWithoutDdIo.stderr }),
        { commandsDir: dir },
      ),
    ).toBe(0);
    expect(JSON.parse(runWithoutDdIo.out())).toEqual({
      _: ["alpha", "beta"],
      afterDoubleDash: [],
      name: "alpha",
    });
  });
});

describe("5. Context & Io (context.mjs)", () => {
  test("defaultContext resolves XDG dirs for absolute overrides and ignores relative/empty values", () => {
    const fakeHome = "/tmp/fake-home-unit";

    const abs = defaultContext({
      home: fakeHome,
      env: { XDG_CONFIG_HOME: "/tmp/custom-cfg", XDG_STATE_HOME: "/tmp/custom-state" },
    });
    expect(abs.dirs).toEqual({
      config: join("/tmp/custom-cfg", "lane"),
      state: join("/tmp/custom-state", "lane"),
    });

    const rel = defaultContext({
      home: fakeHome,
      env: { XDG_CONFIG_HOME: "relative/cfg", XDG_STATE_HOME: "./relative/state" },
    });
    expect(rel.dirs).toEqual({
      config: join(fakeHome, ".config", "lane"),
      state: join(fakeHome, ".local", "state", "lane"),
    });

    const empty = defaultContext({
      home: fakeHome,
      env: { XDG_CONFIG_HOME: "", XDG_STATE_HOME: "" },
    });
    expect(empty.dirs).toEqual({
      config: join(fakeHome, ".config", "lane"),
      state: join(fakeHome, ".local", "state", "lane"),
    });

    if (process.platform !== "win32") {
      const winStyle = defaultContext({
        home: fakeHome,
        env: { XDG_CONFIG_HOME: "C:/copied/config", XDG_STATE_HOME: "\\\\srv\\share" },
      });
      expect(winStyle.dirs).toEqual({
        config: join(fakeHome, ".config", "lane"),
        state: join(fakeHome, ".local", "state", "lane"),
      });
    }
  });

  test("local.exec runs real argv and captures code, stdout, stderr, cwd, and env", async () => {
    const dir = await makeTempDir("lane-ctx-exec-");
    const ctx = defaultContext({ cwd: dir, env: { PATH: process.env.PATH ?? "", BASE_KEY: "from-base" } });

    const ok = await ctx.local.exec(
      [
        "node",
        "-e",
        'process.stdout.write(JSON.stringify({ cwd: process.cwd(), base: process.env.BASE_KEY, extra: process.env.EXTRA_KEY })); process.stderr.write("warn-out");',
      ],
      { cwd: dir, env: { EXTRA_KEY: "from-opt" } },
    );
    expect(ok.code).toBe(0);
    expect(ok.stderr).toBe("warn-out");
    const payload = JSON.parse(ok.stdout);
    expect(payload.base).toBe("from-base");
    expect(payload.extra).toBe("from-opt");
    expect(payload.cwd.endsWith(dir.split(sep).pop())).toBe(true);

    const nonZero = await ctx.local.exec(["node", "-e", "process.exit(9)"]);
    expect(nonZero.code).toBe(9);

    try {
      await ctx.local.exec(["node", "bad\0arg"]);
      throw new Error("expected local.exec to reject NUL byte");
    } catch (err) {
      expect(err).toBeInstanceOf(LaneError);
      expect(/** @type {LaneError} */ (err).kind).toBe("error");
    }
  });

  test("local.put writes and atomically replaces files; local.read reads or returns null", async () => {
    const dir = await makeTempDir("lane-ctx-io-");
    const ctx = defaultContext({ cwd: dir });
    const src = join(dir, "source.txt");
    const dst = join(dir, "nested", "target.txt");

    expect(await ctx.local.read(dst)).toBeNull();

    await writeFile(src, "alpha\n", "utf8");
    await ctx.local.put(src, dst);
    expect(await ctx.local.read(dst)).toBe("alpha\n");

    await writeFile(src, "beta\n", "utf8");
    await ctx.local.put(src, dst);
    expect(await ctx.local.read(dst)).toBe("beta\n");

    const siblings = await readdir(join(dir, "nested"));
    expect(siblings).toEqual(["target.txt"]);
  });

  test("shellArgv returns sh -c for linux/macos and PowerShell argv for windows", async () => {
    expect(shellArgvFor("linux", "echo hi")).toEqual(["sh", "-c", "echo hi"]);
    expect(shellArgvFor("macos", "echo hi")).toEqual(["sh", "-c", "echo hi"]);
    expect(shellArgvFor("windows", "Write-Host hi")).toEqual(["powershell.exe", "-NoProfile", "-Command", "Write-Host hi"]);

    const driver = createTestDriver();
    const ctx = defaultContext({
      config: async () =>
        /** @type {any} */ ({
          hosts: {
            "windows-host": { os: "windows", projects: "C:\\work", rex: "win-mux-host" },
          },
        }),
      driverFor: async () => driver,
    });

    const winIo = await ctx.ioFor("windows-host", "rex");
    expect(winIo.os).toBe("windows");
    expect(winIo.shellArgv("Get-Location")).toEqual(["powershell.exe", "-NoProfile", "-Command", "Get-Location"]);
  });

  test("hostName and ioFor handle local and remote hosts cleanly", async () => {
    const dir = await makeTempDir("lane-ctx-remote-");
    const baseDriver = createTestDriver();
    /** @type {Array<{ host: string | null, argv: string[] }>} */
    const execCalls = [];
    /** @type {Array<{ host: string | null, localPath: string, hostPath: string }>} */
    const putCalls = [];

    const spyDriver = {
      ...baseDriver,
      async exec(host, argv, opts) {
        execCalls.push({ host, argv });
        return baseDriver.exec(host, argv, opts);
      },
      async put(host, localPath, hostPath) {
        putCalls.push({ host, localPath, hostPath });
        return baseDriver.put(host, localPath, hostPath);
      },
    };

    const ctx = defaultContext({
      cwd: dir,
      config: async () =>
        /** @type {any} */ ({
          hosts: {
            box: { os: "linux", projects: "/srv/work", rex: "box-rex-name" },
            nomux: { os: "linux", projects: "/srv/work" },
          },
        }),
      driverFor: async () => spyDriver,
    });

    expect(await ctx.hostName("local", "rex")).toBeNull();
    expect(await ctx.ioFor("local", "rex")).toBe(ctx.local);

    expect(await ctx.hostName("box", "rex")).toBe("box-rex-name");
    await expect(ctx.hostName("missing", "rex")).rejects.toThrow(LaneError);
    await expect(ctx.hostName("nomux", "rex")).rejects.toThrow(LaneError);

    const remoteIo = await ctx.ioFor("box", "rex");
    expect(remoteIo.os).toBe("linux");
    expect(remoteIo.shellArgv("pwd")).toEqual(["sh", "-c", "pwd"]);

    const execRes = await remoteIo.exec(["node", "-e", 'process.stdout.write("remote-ok")']);
    expect(execRes.code).toBe(0);
    expect(execRes.stdout).toBe("remote-ok");
    expect(execCalls[0].host).toBe("box-rex-name");

    const src = join(dir, "upload.txt");
    const dst = join(dir, "remote-dst.txt");
    await writeFile(src, "payload-123\n", "utf8");
    await remoteIo.put(src, dst);
    expect(putCalls).toEqual([{ host: "box-rex-name", localPath: src, hostPath: dst }]);

    expect(await remoteIo.read(dst)).toBe("payload-123\n");
    expect(await remoteIo.read(join(dir, "does-not-exist.txt"))).toBeNull();
    expect(execCalls.every((c) => c.host === "box-rex-name")).toBe(true);
  });

  test("context.self is [nodeExecutable, pathToLaneMjs]", () => {
    const ctx = defaultContext();
    expect(ctx.self).toEqual([process.execPath, laneEntry]);
  });
});

describe("6. YAML (yaml.mjs)", () => {
  test("parseYaml parses mappings, sequences, and scalars", () => {
    const parsed = parseYaml(`
name: sample
enabled: true
count: 42
nested:
  empty: null
  items:
    - first
    - second
`);
    expect(parsed).toEqual({
      name: "sample",
      enabled: true,
      count: 42,
      nested: {
        empty: null,
        items: ["first", "second"],
      },
    });
  });

  test("parseYaml returns null for empty or comment-only YAML", () => {
    expect(parseYaml("")).toBeNull();
    expect(parseYaml("   \n\t\n")).toBeNull();
    expect(parseYaml("# comment one\n# comment two\n")).toBeNull();
  });

  test("parseYaml throws LaneError(error) on malformed or multi-document YAML", () => {
    try {
      parseYaml("broken: [1, 2\n");
      throw new Error("expected parseYaml to throw on malformed YAML");
    } catch (err) {
      expect(err).toBeInstanceOf(LaneError);
      expect(/** @type {LaneError} */ (err).kind).toBe("error");
    }

    try {
      parseYaml("a: 1\n---\nb: 2\n");
      throw new Error("expected parseYaml to throw on multi-document YAML");
    } catch (err) {
      expect(err).toBeInstanceOf(LaneError);
      expect(/** @type {LaneError} */ (err).kind).toBe("error");
    }
  });
});

describe("7. Driver contract & test driver", () => {
  /**
   * Wrap a driver so ONLY `id` and the 19 `DRIVER_METHODS` are exposed (no test-only helpers).
   * @param {ReturnType<typeof createTestDriver>} raw
   * @param {Partial<Record<typeof DRIVER_METHODS[number], (...args: any[]) => any>>} [overrides]
   */
  function toContractOnlyDriver(raw, overrides = {}) {
    /** @type {Record<string, unknown>} */
    const proxy = { id: raw.id };
    for (const method of DRIVER_METHODS) {
      proxy[method] = overrides[method] ?? raw[method].bind(raw);
    }
    return /** @type {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").LaneDriver} */ (proxy);
  }

  test("conformance suite passes every case on createTestDriver with 0 failures", async () => {
    const summary = await conformance(() => createTestDriver());
    expect(summary.failed).toBe(0);
    expect(summary.passed).toBeGreaterThan(0);
    expect(summary.passed).toBe(summary.results.length);
  });

  test("conformance works on a contract-only driver with and without options.unreachableSession", async () => {
    const rawByProxy = new WeakMap();
    const expectedKeys = ["id", ...DRIVER_METHODS].sort();
    const UNREACHABLE_REF = "contract-unreachable-session-ref";

    /** @type {string[]} */
    const statusCallsWithOpt = [];
    const summaryWithOpt = await conformance(
      () => {
        const raw = createTestDriver();
        const proxy = toContractOnlyDriver(raw, {
          async status(session) {
            statusCallsWithOpt.push(session);
            if (session === UNREACHABLE_REF) {
              throw new LaneError("error", "remote host unreachable");
            }
            return raw.status(session);
          },
        });
        expect(Object.keys(proxy).sort()).toEqual(expectedKeys);
        rawByProxy.set(proxy, raw);
        return proxy;
      },
      {
        unreachableSession: UNREACHABLE_REF,
        readPaneMarker: (d, host, path) => rawByProxy.get(d).readPaneMarker(path),
        triggerShellExit: async (d, ref) => rawByProxy.get(d).exitProgram(ref),
        triggerArgvExit: async (d, ref) => rawByProxy.get(d).exitProgram(ref),
        triggerState: async (d, ref, state) =>
          rawByProxy.get(d).setStatus(ref, { state, changedAt: "2026-01-01T00:00:00.000Z" }),
      },
    );
    expect(summaryWithOpt.failed).toBe(0);
    expect(summaryWithOpt.passed).toBe(summaryWithOpt.results.length);
    expect(statusCallsWithOpt).toContain(UNREACHABLE_REF);

    await expect(
      conformance(
        () => {
          const raw = createTestDriver();
          const proxy = toContractOnlyDriver(raw, {
            async status(session) {
              if (session === UNREACHABLE_REF) return null;
              return raw.status(session);
            },
          });
          rawByProxy.set(proxy, raw);
          return proxy;
        },
        {
          unreachableSession: UNREACHABLE_REF,
          readPaneMarker: (d, host, path) => rawByProxy.get(d).readPaneMarker(path),
          triggerShellExit: async (d, ref) => rawByProxy.get(d).exitProgram(ref),
          triggerArgvExit: async (d, ref) => rawByProxy.get(d).exitProgram(ref),
          triggerState: async (d, ref, state) =>
            rawByProxy.get(d).setStatus(ref, { state, changedAt: "2026-01-01T00:00:00.000Z" }),
        },
      ),
    ).rejects.toThrow(/status handles gone, exited to shell, unreported agent, and unreachable host/);

    /** @type {Set<string>} */
    const openedRefs = new Set();
    /** @type {string[]} */
    const statusCallsWithoutOpt = [];
    const summaryWithoutOpt = await conformance(
      () => {
        const raw = createTestDriver();
        const proxy = toContractOnlyDriver(raw, {
          async open(host, opts) {
            const ref = await raw.open(host, opts);
            openedRefs.add(ref);
            return ref;
          },
          async status(session) {
            statusCallsWithoutOpt.push(session);
            return raw.status(session);
          },
        });
        rawByProxy.set(proxy, raw);
        return proxy;
      },
      {
        unreachableHost: "never-pass-host-to-status",
        readPaneMarker: (d, host, path) => rawByProxy.get(d).readPaneMarker(path),
        triggerShellExit: async (d, ref) => rawByProxy.get(d).exitProgram(ref),
        triggerArgvExit: async (d, ref) => rawByProxy.get(d).exitProgram(ref),
        triggerState: async (d, ref, state) =>
          rawByProxy.get(d).setStatus(ref, { state, changedAt: "2026-01-01T00:00:00.000Z" }),
      },
    );
    expect(summaryWithoutOpt.failed).toBe(0);
    expect(statusCallsWithoutOpt).not.toContain("never-pass-host-to-status");
    expect(
      statusCallsWithoutOpt.every((s) => s === "lane-nonexistent-session-ref" || openedRefs.has(s)),
    ).toBe(true);
  });

  test("conformance passes 100% on a faithful-exit driver where echo and process.exit(0) exit immediately", async () => {
    const rawByProxy = new WeakMap();
    const summary = await conformance(
      () => {
        const raw = createTestDriver();
        const proxy = toContractOnlyDriver(raw, {
          async open(host, opts) {
            const ref = await raw.open(host, opts);
            const info = raw.paneInfo(ref);
            if (info) {
              if (typeof info.spec.run === "string" && /^\s*echo\b/.test(info.spec.run)) {
                raw.exitProgram(ref);
              } else if (
                Array.isArray(info.spec.argv) &&
                info.spec.argv.some((arg) => arg.includes("process.exit(0)"))
              ) {
                raw.exitProgram(ref);
              }
            }
            return ref;
          },
        });
        rawByProxy.set(proxy, raw);
        return proxy;
      },
      {
        readPaneMarker: (d, host, path) => rawByProxy.get(d).readPaneMarker(path),
        triggerState: async (d, ref, state) =>
          rawByProxy.get(d).setStatus(ref, { state, changedAt: "2026-01-01T00:00:00.000Z" }),
      },
    );
    expect(summary.failed).toBe(0);
    expect(summary.passed).toBe(summary.results.length);
  });

  test("conformance passes 100% on a no-state tmux driver whose status always returns unknown with null changedAt/activeAt", async () => {
    const rawByProxy = new WeakMap();
    const summary = await conformance(
      () => {
        const raw = createTestDriver({ id: "tmux", reportsState: false });
        const proxy = toContractOnlyDriver(raw, {
          reportsState: () => false,
          async status(session) {
            const obs = await raw.status(session);
            if (obs === null) return null;
            return { state: "unknown", changedAt: null, activeAt: null, now: obs.now };
          },
        });
        rawByProxy.set(proxy, raw);
        return proxy;
      },
      {
        readPaneMarker: (d, host, path) => rawByProxy.get(d).readPaneMarker(path),
        triggerShellExit: async (d, ref) => rawByProxy.get(d).exitProgram(ref),
        triggerArgvExit: async (d, ref) => rawByProxy.get(d).exitProgram(ref),
      },
    );
    expect(summary.failed).toBe(0);
    expect(summary.passed).toBe(summary.results.length);
  });

  test("conformance on a remote host uses driver.exec for put readback and runs node rather than controller execPath", async () => {
    const remoteRoot = realpathSync(await makeTempDir("lane-conf-sim-remote-"));
    const virtualPrefix = "/sim-remote-fs";
    const mapToReal = (val) =>
      val.startsWith(virtualPrefix) ? join(remoteRoot, val.slice(virtualPrefix.length)) : val;

    /** @type {Array<{ host: string | null, argv: string[] }>} */
    const execCalls = [];
    /** @type {Array<{ host: string | null, localPath: string, hostPath: string }>} */
    const putCalls = [];

    const summary = await conformance(
      () => {
        const raw = createTestDriver();
        return {
          ...raw,
          async exec(host, argv, opts = {}) {
            execCalls.push({ host, argv: [...argv] });
            const mappedArgv = argv.map((arg) => mapToReal(arg));
            const mappedOpts = {
              ...opts,
              cwd: typeof opts?.cwd === "string" ? mapToReal(opts.cwd) : opts?.cwd,
              env: {
                ...(opts?.env ?? {}),
                TMPDIR: remoteRoot,
                TEMP: remoteRoot,
                TMP: remoteRoot,
              },
            };
            const res = await raw.exec(host, mappedArgv, mappedOpts);
            return {
              ...res,
              stdout: res.stdout.split(remoteRoot).join(virtualPrefix),
            };
          },
          async put(host, localPath, hostPath) {
            putCalls.push({ host, localPath, hostPath });
            expect(host).toBe("remote-host");
            expect(hostPath.startsWith(`${virtualPrefix}/`)).toBe(true);
            expect(existsSync(hostPath)).toBe(false);
            return raw.put(host, localPath, mapToReal(hostPath));
          },
        };
      },
      { host: "remote-host" },
    );

    expect(summary.failed).toBe(0);
    expect(summary.passed).toBe(summary.results.length);
    expect(execCalls.length).toBeGreaterThan(0);
    expect(execCalls.every((c) => c.host === "remote-host")).toBe(true);
    expect(execCalls.every((c) => c.argv[0] === "node")).toBe(true);
    if (process.execPath !== "node") {
      expect(execCalls.some((c) => c.argv[0] === process.execPath)).toBe(false);
    }
    expect(putCalls.length).toBe(2);
    expect(
      execCalls.some((c) => c.argv.some((arg) => arg.startsWith(`${virtualPrefix}/`) && arg.endsWith("/put-dst.txt"))),
    ).toBe(true);
  });

  test(
    "conformance catches broken contract-only drivers for agent:true pick, two-window session mode, and keys C-c",
    async () => {
      const rawByProxy = new WeakMap();
      let errorMsg = "";
      try {
        await conformance(
          () => {
            const raw = createTestDriver();
            const proxy = toContractOnlyDriver(raw, {
              async open(host, opts) {
                const windows = opts.mode === "session" ? opts.windows.slice(0, 1) : opts.windows;
                const stripped = windows.map((win) => ({
                  ...win,
                  panes: win.panes.map((pane) => ({ ...pane, agent: false })),
                }));
                return raw.open(host, { ...opts, windows: stripped });
              },
              async keys() {},
            });
            expect(Object.keys(proxy).sort()).toEqual(["id", ...DRIVER_METHODS].sort());
            rawByProxy.set(proxy, raw);
            return proxy;
          },
          {
            timeoutMs: 1000,
            readPaneMarker: (d, host, path) => rawByProxy.get(d).readPaneMarker(path),
            triggerShellExit: async (d, ref) => rawByProxy.get(d).exitProgram(ref),
            triggerArgvExit: async (d, ref) => rawByProxy.get(d).exitProgram(ref),
            triggerState: async (d, ref, state) =>
              rawByProxy.get(d).setStatus(ref, { state, changedAt: "2026-01-01T00:00:00.000Z" }),
          },
        );
        throw new Error("expected conformance to fail on broken contract-only driver");
      } catch (err) {
        errorMsg = err instanceof Error ? err.message : String(err);
      }

      expect(errorMsg).toContain("open selects first agent:true pane and falls back to windows[0].panes[0]");
      expect(errorMsg).toContain("open two windows in session mode returns agent pane ref and close closes all");
      expect(errorMsg).toContain("keys delivers C-c");
    },
    15000,
  );

  test("conformance passes 22/22 on a contract-only driver whose status returns null for ~80ms after open", async () => {
    const rawByProxy = new WeakMap();
    let delayedNullHits = 0;

    const summary = await conformance(
      () => {
        const raw = createTestDriver();
        /** @type {Map<string, number>} */
        const openedAt = new Map();
        const proxy = toContractOnlyDriver(raw, {
          async open(host, opts) {
            const ref = await raw.open(host, opts);
            openedAt.set(ref, Date.now());
            return ref;
          },
          async status(session) {
            const start = openedAt.get(session);
            if (start !== undefined && Date.now() - start < 80) {
              delayedNullHits++;
              return null;
            }
            return raw.status(session);
          },
        });
        rawByProxy.set(proxy, raw);
        return proxy;
      },
      {
        readPaneMarker: (d, host, path) => rawByProxy.get(d).readPaneMarker(path),
        triggerShellExit: async (d, ref) => rawByProxy.get(d).exitProgram(ref),
        triggerArgvExit: async (d, ref) => rawByProxy.get(d).exitProgram(ref),
        triggerState: async (d, ref, state) =>
          rawByProxy.get(d).setStatus(ref, { state, changedAt: "2026-01-01T00:00:00.000Z" }),
      },
    );

    expect(summary.failed).toBe(0);
    expect(summary.passed).toBe(22);
    expect(summary.results.length).toBe(22);
    expect(delayedNullHits).toBeGreaterThan(0);
  });

  test("conformance passes 22/22 on a contract-only state-reporting driver whose watch polls status every 25ms", async () => {
    const rawByProxy = new WeakMap();
    /** @type {Array<string | null>} */
    const observedWatchEvents = [];

    const summary = await conformance(
      () => {
        const raw = createTestDriver();
        const proxy = toContractOnlyDriver(raw, {
          async watch(session, onChange, signal) {
            if (signal?.aborted) return;
            let lastKey = "";
            while (!signal?.aborted) {
              await new Promise((resolve) => {
                const onAbort = () => {
                  clearTimeout(timer);
                  resolve(undefined);
                };
                const timer = setTimeout(() => {
                  signal?.removeEventListener("abort", onAbort);
                  resolve(undefined);
                }, 25);
                signal?.addEventListener("abort", onAbort, { once: true });
              });
              if (signal?.aborted) return;
              const obs = await raw.status(session);
              if (obs === null) {
                observedWatchEvents.push(null);
                onChange(null);
                return;
              }
              const key = `${obs.state}|${obs.changedAt ?? ""}`;
              if (key !== lastKey) {
                lastKey = key;
                observedWatchEvents.push(obs.state);
                onChange(obs);
              }
            }
          },
        });
        rawByProxy.set(proxy, raw);
        return proxy;
      },
      {
        readPaneMarker: (d, host, path) => rawByProxy.get(d).readPaneMarker(path),
        triggerShellExit: async (d, ref) => rawByProxy.get(d).exitProgram(ref),
        triggerArgvExit: async (d, ref) => rawByProxy.get(d).exitProgram(ref),
        triggerState: async (d, ref, state) =>
          rawByProxy.get(d).setStatus(ref, { state, changedAt: "2026-01-01T00:00:00.000Z" }),
      },
    );

    expect(summary.failed).toBe(0);
    expect(summary.passed).toBe(22);
    expect(summary.results.length).toBe(22);
    const workingIdx = observedWatchEvents.indexOf("working");
    const nullIdx = observedWatchEvents.indexOf(null);
    expect(workingIdx).toBeGreaterThanOrEqual(0);
    expect(nullIdx).toBeGreaterThan(workingIdx);
  });

  test(
    "conformance catches dropAllOtherPanes driver that only creates the returned pane",
    async () => {
      const rawByProxy = new WeakMap();
      let errorMsg = "";
      try {
        await conformance(
          () => {
            const raw = createTestDriver();
            const proxy = toContractOnlyDriver(raw, {
              async open(host, opts) {
                let chosen = opts.windows[0].panes[0];
                for (const win of opts.windows) {
                  const found = win.panes.find((p) => p.agent === true);
                  if (found) {
                    chosen = found;
                    break;
                  }
                }
                return raw.open(host, {
                  ...opts,
                  windows: [{ panes: [chosen] }],
                });
              },
            });
            rawByProxy.set(proxy, raw);
            return proxy;
          },
          {
            timeoutMs: 1000,
            readPaneMarker: (d, host, path) => rawByProxy.get(d).readPaneMarker(path),
            triggerShellExit: async (d, ref) => rawByProxy.get(d).exitProgram(ref),
            triggerArgvExit: async (d, ref) => rawByProxy.get(d).exitProgram(ref),
            triggerState: async (d, ref, state) =>
              rawByProxy.get(d).setStatus(ref, { state, changedAt: "2026-01-01T00:00:00.000Z" }),
          },
        );
        throw new Error("expected conformance to fail on dropAllOtherPanes");
      } catch (err) {
        errorMsg = err instanceof Error ? err.message : String(err);
      }

      expect(errorMsg).toContain("open selects first agent:true pane and falls back to windows[0].panes[0]");
      expect(errorMsg).toContain("open two windows in session mode returns agent pane ref and close closes all");
    },
    15000,
  );

  test(
    "conformance catches dropNonAgentWindow driver that drops non-agent windows in session mode",
    async () => {
      const rawByProxy = new WeakMap();
      let errorMsg = "";
      try {
        await conformance(
          () => {
            const raw = createTestDriver();
            const proxy = toContractOnlyDriver(raw, {
              async open(host, opts) {
                if (opts.mode === "session" && opts.windows.length > 1) {
                  const agentWindows = opts.windows.filter((win) => win.panes.some((p) => p.agent === true));
                  if (agentWindows.length > 0) {
                    return raw.open(host, { ...opts, windows: agentWindows });
                  }
                }
                return raw.open(host, opts);
              },
            });
            rawByProxy.set(proxy, raw);
            return proxy;
          },
          {
            timeoutMs: 1000,
            readPaneMarker: (d, host, path) => rawByProxy.get(d).readPaneMarker(path),
            triggerShellExit: async (d, ref) => rawByProxy.get(d).exitProgram(ref),
            triggerArgvExit: async (d, ref) => rawByProxy.get(d).exitProgram(ref),
            triggerState: async (d, ref, state) =>
              rawByProxy.get(d).setStatus(ref, { state, changedAt: "2026-01-01T00:00:00.000Z" }),
          },
        );
        throw new Error("expected conformance to fail on dropNonAgentWindow");
      } catch (err) {
        errorMsg = err instanceof Error ? err.message : String(err);
      }

      expect(errorMsg).toContain("open two windows in session mode returns agent pane ref and close closes all");
      expect(errorMsg).not.toContain("open selects first agent:true pane and falls back to windows[0].panes[0]");
    },
    15000,
  );

  test(
    "conformance catches lastAgentPick driver that returns the last agent:true pane instead of the first",
    async () => {
      const rawByProxy = new WeakMap();
      let errorMsg = "";
      try {
        await conformance(
          () => {
            const raw = createTestDriver();
            const proxy = toContractOnlyDriver(raw, {
              async open(host, opts) {
                /** @type {Array<{ w: number, p: number }>} */
                const agentCoords = [];
                opts.windows.forEach((win, w) => {
                  win.panes.forEach((pane, p) => {
                    if (pane.agent === true) agentCoords.push({ w, p });
                  });
                });
                if (agentCoords.length >= 2) {
                  const last = agentCoords[agentCoords.length - 1];
                  const rewritten = opts.windows.map((win, w) => ({
                    ...win,
                    panes: win.panes.map((pane, p) => ({
                      ...pane,
                      agent: w === last.w && p === last.p,
                    })),
                  }));
                  return raw.open(host, { ...opts, windows: rewritten });
                }
                return raw.open(host, opts);
              },
            });
            rawByProxy.set(proxy, raw);
            return proxy;
          },
          {
            timeoutMs: 1000,
            readPaneMarker: (d, host, path) => rawByProxy.get(d).readPaneMarker(path),
            triggerShellExit: async (d, ref) => rawByProxy.get(d).exitProgram(ref),
            triggerArgvExit: async (d, ref) => rawByProxy.get(d).exitProgram(ref),
            triggerState: async (d, ref, state) =>
              rawByProxy.get(d).setStatus(ref, { state, changedAt: "2026-01-01T00:00:00.000Z" }),
          },
        );
        throw new Error("expected conformance to fail on lastAgentPick");
      } catch (err) {
        errorMsg = err instanceof Error ? err.message : String(err);
      }

      expect(errorMsg).toContain("open selects first agent:true pane and falls back to windows[0].panes[0]");
    },
    15000,
  );

  test(
    "conformance catches echoOnlyNoExec driver that only echoes raw spec.run text without executing it",
    async () => {
      const rawByProxy = new WeakMap();
      let errorMsg = "";
      try {
        await conformance(
          () => {
            const raw = createTestDriver();
            /** @type {Map<string, string>} */
            const rawRunByRef = new Map();
            const proxy = toContractOnlyDriver(raw, {
              async open(host, opts) {
                let chosenRun = opts.windows[0].panes[0]?.run;
                for (const win of opts.windows) {
                  const found = win.panes.find((p) => p.agent === true);
                  if (found) {
                    chosenRun = found.run;
                    break;
                  }
                }
                const sanitized = opts.windows.map((win) => ({
                  ...win,
                  panes: win.panes.map((pane) =>
                    typeof pane.run === "string" ? { ...pane, run: "__echo_only__" } : pane,
                  ),
                }));
                const ref = await raw.open(host, { ...opts, windows: sanitized });
                if (typeof chosenRun === "string") {
                  rawRunByRef.set(ref, chosenRun);
                }
                return ref;
              },
              async capture(session, opts) {
                const text = await raw.capture(session, opts);
                const origRun = rawRunByRef.get(session);
                return origRun !== undefined ? text.replace("__echo_only__", origRun) : text;
              },
            });
            rawByProxy.set(proxy, raw);
            return proxy;
          },
          {
            timeoutMs: 1000,
            readPaneMarker: (d, host, path) => rawByProxy.get(d).readPaneMarker(path),
            triggerShellExit: async (d, ref) => rawByProxy.get(d).exitProgram(ref),
            triggerArgvExit: async (d, ref) => rawByProxy.get(d).exitProgram(ref),
            triggerState: async (d, ref, state) =>
              rawByProxy.get(d).setStatus(ref, { state, changedAt: "2026-01-01T00:00:00.000Z" }),
          },
        );
        throw new Error("expected conformance to fail on echoOnlyNoExec");
      } catch (err) {
        errorMsg = err instanceof Error ? err.message : String(err);
      }

      expect(errorMsg).toContain("open selects first agent:true pane and falls back to windows[0].panes[0]");
      expect(errorMsg).toContain("open two windows in session mode returns agent pane ref and close closes all");
    },
    15000,
  );

  test("conformance quotes spaced nodeBin for POSIX and Windows and runs with a real spaced symlink", async () => {
    const posixNodeBin = "/tmp/node with spaces";
    /** @type {string[]} */
    const posixNodeRuns = [];
    const posixSummary = await conformance(
      () => {
        const raw = createTestDriver();
        return {
          ...raw,
          async exec(host, argv, opts) {
            const mapped = argv[0] === posixNodeBin ? [process.execPath, ...argv.slice(1)] : argv;
            return raw.exec(host, mapped, opts);
          },
          async open(host, opts) {
            for (const win of opts.windows) {
              for (const pane of win.panes) {
                if (typeof pane.run === "string" && pane.run.includes(" -e ")) {
                  posixNodeRuns.push(pane.run);
                }
              }
            }
            return raw.open(host, opts);
          },
        };
      },
      { nodeBin: posixNodeBin },
    );
    expect(posixSummary.failed).toBe(0);
    expect(posixSummary.passed).toBe(22);
    expect(posixNodeRuns.length).toBeGreaterThan(0);
    for (const cmd of posixNodeRuns) {
      expect(cmd.startsWith(`'${posixNodeBin}' -e `)).toBe(true);
    }

    const winNodeBin = "C:\\Program Files\\nodejs\\node.exe";
    /** @type {string[]} */
    const winNodeRuns = [];
    const winSummary = await conformance(
      () => {
        const raw = createTestDriver();
        return {
          ...raw,
          async exec(host, argv, opts) {
            const mapped = argv[0] === winNodeBin ? [process.execPath, ...argv.slice(1)] : argv;
            return raw.exec(host, mapped, opts);
          },
          async open(host, opts) {
            for (const win of opts.windows) {
              for (const pane of win.panes) {
                if (typeof pane.run === "string" && pane.run.includes(" -e ")) {
                  winNodeRuns.push(pane.run);
                }
              }
            }
            return raw.open(host, opts);
          },
        };
      },
      { nodeBin: winNodeBin, hostOs: "windows" },
    );
    expect(winSummary.failed).toBe(0);
    expect(winSummary.passed).toBe(22);
    expect(winNodeRuns.length).toBeGreaterThan(0);
    for (const cmd of winNodeRuns) {
      expect(cmd.startsWith(`& '${winNodeBin}' -e `)).toBe(true);
    }

    if (process.platform !== "win32") {
      const binDir = await makeTempDir("lane-spaced-node-");
      const spacedLink = join(binDir, "node with spaces");
      await symlink(process.execPath, spacedLink);

      /** @type {string[]} */
      const realExecBins = [];
      /** @type {string[]} */
      const realNodeRuns = [];
      const realSummary = await conformance(
        () => {
          const raw = createTestDriver();
          return {
            ...raw,
            async exec(host, argv, opts) {
              realExecBins.push(argv[0]);
              return raw.exec(host, argv, opts);
            },
            async open(host, opts) {
              for (const win of opts.windows) {
                for (const pane of win.panes) {
                  if (typeof pane.run === "string" && pane.run.includes(" -e ")) {
                    realNodeRuns.push(pane.run);
                  }
                }
              }
              return raw.open(host, opts);
            },
          };
        },
        { nodeBin: spacedLink },
      );
      expect(realSummary.failed).toBe(0);
      expect(realSummary.passed).toBe(22);
      expect(realExecBins.length).toBeGreaterThan(0);
      expect(realExecBins.every((bin) => bin === spacedLink)).toBe(true);
      expect(realNodeRuns.length).toBeGreaterThan(0);
      expect(realNodeRuns.every((cmd) => cmd.startsWith(`'${spacedLink}' -e `))).toBe(true);
    }
  });

  test("conformance preserves caller-owned files under options.cwd including put-nested", async () => {
    const callerCwd = await makeTempDir("lane-conf-caller-cwd-");
    const callerNestedDir = join(callerCwd, "put-nested");
    const callerFile = join(callerNestedDir, "caller-file.txt");
    const expectedContent = "caller-owned-content\n";

    await mkdir(callerNestedDir, { recursive: true });
    await writeFile(callerFile, expectedContent, "utf8");

    const summary = await conformance(() => createTestDriver(), { cwd: callerCwd });
    expect(summary.failed).toBe(0);
    expect(summary.passed).toBe(22);
    expect(summary.results.length).toBe(22);
    expect(existsSync(callerFile)).toBe(true);
    expect(await readFile(callerFile, "utf8")).toBe(expectedContent);
    expect(existsSync(join(callerNestedDir, "put-dst.txt"))).toBe(false);
  });

  test(
    "conformance catches prefix-matching find, close closing another window, always-true isCurrent, and reports skipped",
    async () => {
    const rawByProxy = new WeakMap();
    let errorMsg = "";
    try {
      await conformance(
        () => {
          const raw = createTestDriver();
          /** @type {Map<string, string>} */
          const openNames = new Map();
          /** @type {Set<string>} */
          const topLevelRefs = new Set();

          const proxy = toContractOnlyDriver(raw, {
            async open(host, opts) {
              const ref = await raw.open(host, opts);
              openNames.set(ref, opts.name);
              topLevelRefs.add(ref);
              return ref;
            },
            async find(host, name) {
              const exact = await raw.find(host, name);
              if (exact !== null) return exact;
              for (const [ref, fullName] of openNames) {
                if (name.length < fullName.length && fullName.startsWith(name) && (await raw.alive(ref))) {
                  return ref;
                }
              }
              return null;
            },
            async close(session) {
              const info = raw.paneInfo(session);
              await raw.close(session);
              openNames.delete(session);
              if (info && !info.isSplit) {
                topLevelRefs.delete(session);
                for (const other of [...topLevelRefs]) {
                  await raw.close(other);
                  openNames.delete(other);
                  topLevelRefs.delete(other);
                }
              }
            },
            async isCurrent() {
              return true;
            },
          });
          rawByProxy.set(proxy, raw);
          return proxy;
        },
        {
          readPaneMarker: (d, host, path) => rawByProxy.get(d).readPaneMarker(path),
          triggerShellExit: async (d, ref) => rawByProxy.get(d).exitProgram(ref),
          triggerArgvExit: async (d, ref) => rawByProxy.get(d).exitProgram(ref),
          triggerState: async (d, ref, state) =>
            rawByProxy.get(d).setStatus(ref, { state, changedAt: "2026-01-01T00:00:00.000Z" }),
        },
      );
      throw new Error("expected conformance to fail on broken find/close/isCurrent driver");
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : String(err);
    }

    expect(errorMsg).toContain("find returns ref by full name and null for unknown name");
    expect(errorMsg).toContain("alive is true while open and false after close");
    expect(errorMsg).toContain("isCurrent returns boolean");

    const withSetUnreachable = await conformance(() => createTestDriver());
    expect(withSetUnreachable.skipped.some((s) => s.includes("unreachable"))).toBe(false);

    const UNREACHABLE_REF = "contract-unreachable-skip-check";
    const rawMap = new WeakMap();
    const withUnreachableOpt = await conformance(
      () => {
        const raw = createTestDriver();
        const proxy = toContractOnlyDriver(raw, {
          async status(session) {
            if (session === UNREACHABLE_REF) {
              throw new LaneError("error", "unreachable");
            }
            return raw.status(session);
          },
        });
        rawMap.set(proxy, raw);
        return proxy;
      },
      {
        unreachableSession: UNREACHABLE_REF,
        readPaneMarker: (d, host, path) => rawMap.get(d).readPaneMarker(path),
        triggerShellExit: async (d, ref) => rawMap.get(d).exitProgram(ref),
        triggerArgvExit: async (d, ref) => rawMap.get(d).exitProgram(ref),
        triggerState: async (d, ref, state) =>
          rawMap.get(d).setStatus(ref, { state, changedAt: "2026-01-01T00:00:00.000Z" }),
      },
    );
    expect(withUnreachableOpt.skipped.some((s) => s.includes("unreachable"))).toBe(false);

    const withoutUnreachableOpt = await conformance(
      () => {
        const raw = createTestDriver();
        const proxy = toContractOnlyDriver(raw);
        rawMap.set(proxy, raw);
        return proxy;
      },
      {
        readPaneMarker: (d, host, path) => rawMap.get(d).readPaneMarker(path),
        triggerShellExit: async (d, ref) => rawMap.get(d).exitProgram(ref),
        triggerArgvExit: async (d, ref) => rawMap.get(d).exitProgram(ref),
        triggerState: async (d, ref, state) =>
          rawMap.get(d).setStatus(ref, { state, changedAt: "2026-01-01T00:00:00.000Z" }),
      },
    );
    expect(withoutUnreachableOpt.skipped.length).toBeGreaterThan(0);
    expect(withoutUnreachableOpt.skipped.some((entry) => entry.includes("unreachable"))).toBe(true);
    },
    15000,
  );

  test("assertDriver accepts valid drivers and rejects invalid id or missing methods with LaneError(error)", () => {
    const valid = createTestDriver();
    expect(() => assertDriver(valid)).not.toThrow();

    const expectLaneError = (fn) => {
      try {
        fn();
        throw new Error("expected assertDriver to throw LaneError");
      } catch (err) {
        expect(err).toBeInstanceOf(LaneError);
        expect(/** @type {LaneError} */ (err).kind).toBe("error");
      }
    };

    expectLaneError(() => assertDriver(null));
    expectLaneError(() => assertDriver("not-an-object"));
    expectLaneError(() => assertDriver({ ...valid, id: "unknown" }));
    expectLaneError(() => assertDriver({ ...valid, id: "" }));

    for (const method of DRIVER_METHODS) {
      const broken = { ...valid };
      delete broken[method];
      expectLaneError(() => assertDriver(broken));
    }
  });

  test("loadDriver rejects unknown mux with LaneError(error)", async () => {
    try {
      await loadDriver("unknown");
      throw new Error("expected loadDriver to reject");
    } catch (err) {
      expect(err).toBeInstanceOf(LaneError);
      expect(/** @type {LaneError} */ (err).kind).toBe("error");
    }
  });

  test("createTestDriver records operations and respects scripted behaviors", async () => {
    const driver = createTestDriver({
      epoch: "epoch-initial",
      isCurrent: false,
      adopt: new Map([["native-1", "adopted-ref-1"]]),
      find: new Map([["scripted-name", "scripted-ref"]]),
    });

    const ref = await driver.open(null, {
      name: "demo-lane",
      cwd: tmpdir(),
      mode: "window",
      focus: false,
      windows: [{ panes: [{ run: "echo hi", agent: true }] }],
    });
    const splitRef = await driver.split(ref, { cwd: tmpdir(), run: "echo side", split: "horizontal" });
    await driver.focus(ref);
    await driver.send(ref, "hello", { submit: true, paste: false });
    await driver.keys(ref, ["C-c"]);
    await driver.rename(ref, "demo-renamed");

    expect(driver.calls.open.length).toBe(1);
    expect(driver.calls.open[0].session).toBe(ref);
    expect(driver.calls.split.length).toBe(1);
    expect(driver.calls.split[0]).toMatchObject({ session: ref, ref: splitRef });
    expect(driver.calls.focus).toEqual([{ session: ref }]);
    expect(driver.calls.send).toEqual([{ session: ref, text: "hello", opts: { submit: true, paste: false } }]);
    expect(driver.calls.keys).toEqual([{ session: ref, keys: ["C-c"] }]);
    expect(driver.calls.rename).toEqual([{ session: ref, name: "demo-renamed" }]);

    expect(await driver.isCurrent(ref)).toBe(false);
    driver.setCurrent(ref);
    expect(await driver.isCurrent(ref)).toBe(true);
    expect(await driver.isCurrent(splitRef)).toBe(false);

    expect(await driver.adopt(null, "native-1")).toBe("adopted-ref-1");
    expect(await driver.adopt(null, "missing-native")).toBeNull();
    expect(await driver.find(null, "scripted-name")).toBe("scripted-ref");
    expect(await driver.find(null, "demo-renamed")).toBe(ref);
    expect(await driver.epoch(null)).toBe("epoch-initial");
    driver.setEpoch(null);
    expect(await driver.epoch(null)).toBeNull();

    driver.enqueueStatus(ref, [{ state: "working" }, { state: "idle" }, null]);
    expect((await driver.status(ref))?.state).toBe("working");
    expect((await driver.status(ref))?.state).toBe("idle");
    expect(await driver.status(ref)).toBeNull();

    const remoteRef = await driver.open("remote-box", {
      name: "remote-lane",
      cwd: tmpdir(),
      mode: "window",
      focus: false,
      windows: [{ panes: [{ run: "echo remote", agent: true }] }],
    });
    driver.setUnreachable("remote-box", true);
    await expect(driver.status(remoteRef)).rejects.toThrow(LaneError);
    driver.setUnreachable("remote-box", false);

    await driver.close(ref);
    expect(driver.calls.close).toEqual([{ session: ref }]);
    expect(await driver.alive(ref)).toBe(false);
  });

  test("createTestDriver handles bare shell panes, watch notifications from enqueueStatus, argv close with split, and NUL-byte exec rejection", async () => {
    const driver = createTestDriver();

    const bareRef = await driver.open(null, {
      name: "bare-shell-pane",
      cwd: tmpdir(),
      mode: "window",
      focus: false,
      windows: [{ panes: [{}] }],
    });
    expect(await driver.alive(bareRef)).toBe(true);
    expect(await driver.status(bareRef)).toBeNull();

    const watchRef = await driver.open(null, {
      name: "watch-enqueue-pane",
      cwd: tmpdir(),
      mode: "window",
      focus: false,
      windows: [{ panes: [{ run: "agent-cli", agent: true }] }],
    });
    /** @type {Array<string | null>} */
    const seenStates = [];
    const ac = new AbortController();
    const watchDone = driver.watch(
      watchRef,
      (obs) => {
        seenStates.push(obs ? obs.state : null);
      },
      ac.signal,
    );

    driver.enqueueStatus(watchRef, [{ state: "working" }, { state: "done" }, null]);
    expect((await driver.status(watchRef))?.state).toBe("working");
    expect((await driver.status(watchRef))?.state).toBe("done");
    expect(await driver.status(watchRef)).toBeNull();
    await watchDone;
    expect(seenStates).toEqual(["working", "done", null]);

    const argvRef = await driver.open(null, {
      name: "argv-with-split",
      cwd: tmpdir(),
      mode: "window",
      focus: false,
      windows: [{ panes: [{ argv: ["node", "-e", "process.exit(0)"], agent: true }] }],
    });
    const splitRef = await driver.split(argvRef, { cwd: tmpdir(), run: "tail -f /dev/null", split: "horizontal" });
    driver.exitProgram(argvRef);
    expect(await driver.alive(argvRef)).toBe(false);
    expect(await driver.alive(splitRef)).toBe(true);
    expect(await driver.find(null, "argv-with-split")).toBe(argvRef);

    await driver.close(argvRef);
    expect(await driver.alive(splitRef)).toBe(false);
    expect(await driver.find(null, "argv-with-split")).toBeNull();

    try {
      await driver.exec(null, ["node", "bad\0arg"], {});
      throw new Error("expected driver.exec to reject NUL byte");
    } catch (err) {
      expect(err).toBeInstanceOf(LaneError);
      expect(/** @type {LaneError} */ (err).kind).toBe("error");
    }
  });
});
