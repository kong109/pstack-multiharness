import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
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
 * Recursively collect every `.mjs` file under `dir`.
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
 * Strip JS line and block comments while preserving string/template literals.
 * Single/double-quoted string scanning resets on unescaped newlines so quotes
 * inside regex literals cannot swallow subsequent lines.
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
 * Inspect stripped JS source for forbidden shell execution patterns.
 * Returns a list of violation descriptions.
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

  const dynamicCpRe = /(?:import|require)\s*\(\s*["'](?:node:)?child_process["']\s*\)\s*(?:\.\s*exec\b)/;
  if (dynamicCpRe.test(code)) {
    violations.push("dynamically calls child_process.exec");
  }

  return violations;
}

/**
 * Extract all JSDoc `@typedef { ... } Name` identifiers from a source string,
 * handling arbitrarily nested braces inside the type expression.
 * @param {string} source
 * @returns {Set<string>}
 */
function extractJsdocTypedefs(source) {
  /** @type {Set<string>} */
  const names = new Set();
  const tagRe = /@typedef\s*\{/g;
  for (const match of source.matchAll(tagRe)) {
    let idx = (match.index ?? 0) + match[0].length;
    let depth = 1;
    while (idx < source.length && depth > 0) {
      const ch = source[idx];
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
      idx++;
    }
    if (depth === 0) {
      const tail = source.slice(idx);
      const nameMatch = tail.match(/^\s*([A-Za-z_$][A-Za-z0-9_$]*)/);
      if (nameMatch) names.add(nameMatch[1]);
    }
  }
  return names;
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
  expect(typeof cmd.run).toBe("function");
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
    // 18 stub files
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
    // 7 full files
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

  test("types.mjs declares JSDoc @typedef for all 25 plan data shapes", () => {
    const typesPath = join(libDir, "types.mjs");
    expect(existsSync(typesPath)).toBe(true);
    const source = readFileSync(typesPath, "utf8");
    const declared = extractJsdocTypedefs(source);

    const requiredShapes = [
      "Lane",
      "Host",
      "Config",
      "PaneSpec",
      "SessionLayout",
      "AgentEntry",
      "Hooks",
      "FileLists",
      "HookVars",
      "DriverState",
      "AgentObservation",
      "SentTurn",
      "Target",
      "RemoveOpts",
      "Landing",
      "Pane",
      "Window",
      "OpenOpts",
      "AgentLaunch",
      "LaneDriver",
      "Pointer",
      "Io",
      "Context",
      "Command",
      "ParityCase",
    ];

    for (const shape of requiredShapes) {
      expect(declared.has(shape)).toBe(true);
    }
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
    expect(
      findShellExecViolations(`
        // Never use execSync or shell: true here.
        import { spawn } from "node:child_process";
        const m = /foo/.exec("foobar");
        await io.exec(["git", "status"]);
        spawn("git", ["status"], { shell: false });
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
  async run() {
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
    expect(visible.map((c) => c.name)).toEqual(["fail", "hello", "manage", "stubby"]);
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

  test("fixture stub command writes not implemented and exits 70", async () => {
    const dir = await makeTempDir("lane-cli-stub-");
    await writeFixtureCommands(dir);

    const io = captureStreams();
    const code = await main(["stubby"], defaultContext({ stdout: io.stdout, stderr: io.stderr }), {
      commandsDir: dir,
    });
    expect(code).toBe(70);
    expect(code).toBe(EXIT.notImplemented);
    expect(io.out()).toContain("not implemented");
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
  test("conformance suite passes every case on createTestDriver with 0 failures", async () => {
    const summary = await conformance(() => createTestDriver());
    expect(summary.failed).toBe(0);
    expect(summary.passed).toBeGreaterThan(0);
    expect(summary.passed).toBe(summary.results.length);
  });

  test("assertDriver accepts valid drivers and rejects invalid id or missing methods", () => {
    const valid = createTestDriver();
    expect(() => assertDriver(valid)).not.toThrow();

    expect(() => assertDriver(null)).toThrow();
    expect(() => assertDriver("not-an-object")).toThrow();
    expect(() => assertDriver({ ...valid, id: "unknown" })).toThrow();
    expect(() => assertDriver({ ...valid, id: "" })).toThrow();

    for (const method of DRIVER_METHODS) {
      const broken = { ...valid };
      delete broken[method];
      expect(() => assertDriver(broken)).toThrow();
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

    // Scripted isCurrent
    expect(await driver.isCurrent(ref)).toBe(false);
    driver.setCurrent(ref);
    expect(await driver.isCurrent(ref)).toBe(true);
    expect(await driver.isCurrent(splitRef)).toBe(false);

    // Scripted adopt & find & epoch
    expect(await driver.adopt(null, "native-1")).toBe("adopted-ref-1");
    expect(await driver.adopt(null, "missing-native")).toBeNull();
    expect(await driver.find(null, "scripted-name")).toBe("scripted-ref");
    expect(await driver.find(null, "demo-renamed")).toBe(ref);
    expect(await driver.epoch(null)).toBe("epoch-initial");
    driver.setEpoch(null);
    expect(await driver.epoch(null)).toBeNull();

    // Scripted status including null and queued transitions
    driver.enqueueStatus(ref, [{ state: "working" }, { state: "idle" }, null]);
    expect((await driver.status(ref))?.state).toBe("working");
    expect((await driver.status(ref))?.state).toBe("idle");
    expect(await driver.status(ref)).toBeNull();

    // Unreachable host throws rather than returning null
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
});
