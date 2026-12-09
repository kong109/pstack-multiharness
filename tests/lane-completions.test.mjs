import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { loadCommands, main, UsageError } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import {
  generateCompletions,
  SUPPORTED_SHELLS,
} from "../plugins/pstack/skills/lane/scripts/lib/commands/completions.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { LaneError } from "../plugins/pstack/skills/lane/scripts/lib/errors.mjs";
import {
  forgetPointer,
  writeLane,
  writePointer,
} from "../plugins/pstack/skills/lane/scripts/lib/lanes.mjs";
import { loadCases } from "../tools/lane-parity/cases.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const COMMANDS_DIR = join(REPO_ROOT, "plugins/pstack/skills/lane/scripts/lib/commands");
const PARITY_CASES_FILE = join(REPO_ROOT, "tools/lane-parity/cases/completions.mjs");
const hasZsh = spawnSync("zsh", ["--version"]).status === 0;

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

/** @type {string[]} */
const tempDirs = [];

async function makeTempDir(prefix = "lane-completions-") {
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
 * @param {string} cwd
 * @param {string[]} args
 */
function runGitSync(cwd, args) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  expect(res.error).toBeUndefined();
  expect(res.status, `git ${args.join(" ")} failed: ${res.stderr}`).toBe(0);
  return res.stdout;
}

async function initGitRepo(baseDir, name = "repo") {
  const repoDir = join(baseDir, name);
  await mkdir(repoDir, { recursive: true });
  runGitSync(repoDir, ["init", "-b", "main"]);
  await writeFile(join(repoDir, "README.md"), "# demo\n", "utf8");
  runGitSync(repoDir, ["add", "README.md"]);
  runGitSync(repoDir, ["commit", "-m", "initial commit"]);
  return repoDir;
}

/**
 * @param {string} shellBin
 * @param {string} script
 */
function checkShellSyntax(shellBin, script) {
  const res = spawnSync(shellBin, ["-n"], {
    input: script,
    encoding: "utf8",
  });
  expect(res.error).toBeUndefined();
  expect(res.status, `${shellBin} -n failed:\n${res.stderr}`).toBe(0);
  expect(res.stderr).toBe("");
}

/**
 * @param {string} script
 * @param {string[]} words
 * @param {number} cword
 * @param {{ handles?: string[], branches?: string[], wordbreaks?: string }} [mockDynamic]
 * @returns {string[]}
 */
function evalBashCompletion(script, words, cword, mockDynamic = {}) {
  const handlesBody = (mockDynamic.handles ?? []).map((h) => `printf '%s\\n' '${h.replaceAll("'", "'\\''")}'`).join("; ");
  const branchesBody = (mockDynamic.branches ?? []).map((b) => `printf '%s\\n' '${b.replaceAll("'", "'\\''")}'`).join("; ");
  const quotedWords = words.map((w) => `'${w.replaceAll("'", "'\\''")}'`).join(" ");
  const wbLine =
    mockDynamic.wordbreaks !== undefined
      ? `COMP_WORDBREAKS='${mockDynamic.wordbreaks.replaceAll("'", "'\\''")}'`
      : `COMP_WORDBREAKS=' \t\n"><=;|&(:'`;
  const harness = [
    script,
    "lane() {",
    '  if [[ "$1" == "_complete" && "$2" == "handles" ]]; then',
    `    ${handlesBody || ":"}`,
    "    return 0",
    "  fi",
    '  if [[ "$1" == "_complete" && "$2" == "branches" ]]; then',
    `    ${branchesBody || ":"}`,
    "    return 0",
    "  fi",
    "  return 1",
    "}",
    wbLine,
    `COMP_WORDS=(${quotedWords})`,
    `COMP_CWORD=${cword}`,
    "COMPREPLY=()",
    "_lane",
    'for item in "${COMPREPLY[@]}"; do printf "%s\\n" "$item"; done',
  ].join("\n");

  const res = spawnSync("bash", ["-c", harness], { encoding: "utf8" });
  expect(res.error).toBeUndefined();
  expect(res.status, `bash completion harness failed:\n${res.stderr}`).toBe(0);
  return res.stdout.length === 0 ? [] : res.stdout.replace(/\n$/, "").split("\n");
}

/**
 * @param {Partial<import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Lane>} overrides
 * @returns {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Lane}
 */
function makeLaneRecord(overrides) {
  return {
    handle: "feat-alpha",
    project: "demo-org/demo-repo",
    host: "local",
    mux: "rex",
    worktree: "/tmp/demo-wt",
    branch: "feat/alpha",
    base: "main",
    agent: "claude",
    session: null,
    launch: null,
    epoch: null,
    extraWindows: [],
    mode: "window",
    target: null,
    parentSession: null,
    headless: false,
    homecoming: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

/** @returns {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Command[]} */
function makeSyntheticCommands() {
  const noop = async () => 0;
  return [
    {
      name: "widget",
      aliases: ["wg"],
      summary: "It's $HOME `id` [a:b]\n\"quoted\" \\ widget",
      flags: [
        { long: "--output", short: "o", value: "path", summary: "Write [out:file] 'here'" },
        { long: "--tag", short: "t", value: "name", repeat: true, summary: "Repeatable tag" },
        { long: "--fork", value: "id", optionalValue: true, summary: "Optional equals value" },
        { long: "--remote", value: "host", optionalValue: "space", summary: "Optional space value" },
        { long: "--verbose", short: "v", summary: "Verbose mode" },
      ],
      positionals: [],
      subcommands: [],
      run: noop,
    },
    {
      name: "manage",
      aliases: ["mg"],
      summary: "Manage nested resources",
      flags: [{ long: "--cfg", short: "c", value: "file", summary: "Config file" }],
      positionals: [],
      subcommands: [
        {
          name: "pull",
          aliases: ["pl"],
          summary: "Pull item's [state:ok]",
          flags: [{ long: "--no-hooks", summary: "Skip hooks" }],
          positionals: [],
          subcommands: [],
          run: noop,
        },
        {
          name: "secret-sub",
          aliases: ["ss"],
          summary: "Hidden subcommand",
          hidden: true,
          flags: [],
          positionals: [],
          subcommands: [],
          run: noop,
        },
      ],
    },
    {
      name: "_secret",
      aliases: ["_s"],
      summary: "Hidden command",
      hidden: true,
      flags: [{ long: "--hidden-flag", summary: "Should never appear" }],
      positionals: [],
      subcommands: [],
      run: noop,
    },
  ];
}

describe("lane completions <shell>", () => {
  test("exports SUPPORTED_SHELLS matching the five supported shells", () => {
    expect([...SUPPORTED_SHELLS]).toEqual(["bash", "elvish", "fish", "powershell", "zsh"]);
    expect(Object.isFrozen(SUPPORTED_SHELLS)).toBe(true);
  });

  test("main(['completions', shell]) generates valid scripts for all 5 shells", async () => {
    const driver = createTestDriver();
    const commands = await loadCommands(COMMANDS_DIR);
    expect(commands.filter((c) => !c.hidden).length).toBe(24);
    expect(commands.some((c) => c.name === "_complete" && c.hidden === true)).toBe(true);

    for (const shell of SUPPORTED_SHELLS) {
      const io = captureStreams();
      const ctx = defaultContext({
        stdout: io.stdout,
        stderr: io.stderr,
        driverFor: async () => driver,
        ioFor: async () => {
          throw new Error("completions must not call ioFor");
        },
      });

      const code = await main(["completions", shell], ctx);
      expect(code, `completions ${shell} exit`).toBe(0);
      expect(io.err(), `completions ${shell} stderr`).toBe("");

      const script = io.out();
      expect(script.length).toBeGreaterThan(200);

      for (const cmdName of EXPECTED_VISIBLE_COMMANDS) {
        expect(script, `${shell} missing visible command ${cmdName}`).toContain(cmdName);
      }
      expect(script, `${shell} missing alias rm`).toContain("rm");
      expect(script, `${shell} missing alias ls`).toContain("ls");

      expect(script, `${shell} leaked _exec`).not.toContain("_exec");
      expect(script, `${shell} leaked _teardown`).not.toContain("_teardown");
      expect(script, `${shell} leaked _complete as a command`).not.toContain("'_complete'");
      expect(script, `${shell} leaked _complete describe`).not.toContain("_complete:");

      expect(script, `${shell} missing dynamic handles`).toContain("lane _complete handles");
      expect(script, `${shell} missing dynamic branches`).toContain("lane _complete branches");
    }
  });

  test("shell-specific structural requirements and real bash -n syntax checks", async () => {
    const commands = await loadCommands(COMMANDS_DIR);

    const bashScript = generateCompletions("bash", commands);
    expect(bashScript).toContain("_init_completion");
    expect(bashScript).toContain("COMP_WORDS");
    expect(bashScript).toContain("COMP_CWORD");
    expect(bashScript).toContain("_lane_handles");
    expect(bashScript).toContain("_lane_branches");
    expect(bashScript.endsWith("complete -F _lane -o bashdefault -o default lane\n")).toBe(true);
    checkShellSyntax("bash", bashScript);

    const zshScript = generateCompletions("zsh", commands);
    expect(zshScript.startsWith("#compdef lane\n")).toBe(true);
    expect(zshScript).toContain("emulate -L zsh");
    expect(zshScript).toContain("setopt extended_glob");
    expect(zshScript).toContain("setopt no_nomatch");
    expect(zshScript).toContain("_lane_handles()");
    expect(zshScript).toContain("_lane_branches()");
    expect(zshScript).toContain("(${handles:#})");
    expect(zshScript).toContain("(${branches:#})");
    expect(zshScript).toContain('compadd "$@" -a handles');
    expect(zshScript).toContain('compadd "$@" -a branches');
    expect(zshScript).toContain('_describe');
    expect(zshScript).toContain('_arguments -s -S');
    expect(zshScript).toContain('[[ "${words[2]}" == "--" && $CURRENT -gt 2 ]] && return 0');
    expect(zshScript).toContain('if [ "$funcstack[1]" = "_lane" ]; then');
    expect(zshScript).toContain("compdef _lane lane");

    const fishScript = generateCompletions("fish", commands);
    expect(fishScript).toContain("function __lane_handles");
    expect(fishScript).toContain("function __lane_branches");
    expect(fishScript).toContain("function __fish_lane_needs_command");
    expect(fishScript).toContain("function __fish_lane_using_subcommand");
    expect(fishScript).toContain("complete -c lane");

    const psScript = generateCompletions("powershell", commands);
    expect(psScript).toContain("using namespace System.Management.Automation");
    expect(psScript).toContain("Register-ArgumentCompleter -Native -CommandName 'lane' -ScriptBlock");
    expect(psScript).toContain("& lane _complete handles 2>$null");
    expect(psScript).toContain("& lane _complete branches 2>$null");

    const elvishScript = generateCompletions("elvish", commands);
    expect(elvishScript).toContain("use builtin;");
    expect(elvishScript).toContain("use str;");
    expect(elvishScript).toContain("set edit:completion:arg-completer[lane] = {|@words|");
    expect(elvishScript).toContain("lane _complete handles");
    expect(elvishScript).toContain("lane _complete branches");
  });

  test.skipIf(!hasZsh)(
    "generated zsh scripts pass zsh -n across live, synthetic, dynamic-flag, and empty tables",
    async () => {
      const commands = await loadCommands(COMMANDS_DIR);
      const noop = async () => 0;
      const dynamicFlagCmds = [
        {
          name: "merge",
          aliases: [],
          summary: "Merge a lane",
          flags: [{ long: "--into", value: "branch", summary: "Target branch" }],
          positionals: [],
          subcommands: [],
          run: noop,
        },
        {
          name: "add",
          aliases: ["a"],
          summary: "Add a lane",
          flags: [{ long: "--base", value: "ref", summary: "Base branch" }],
          positionals: [],
          subcommands: [],
          run: noop,
        },
      ];

      checkShellSyntax("zsh", generateCompletions("zsh", commands));
      checkShellSyntax("zsh", generateCompletions("zsh", makeSyntheticCommands()));
      checkShellSyntax("zsh", generateCompletions("zsh", dynamicFlagCmds));
      checkShellSyntax("zsh", generateCompletions("zsh", []));

      const zshScript = generateCompletions("zsh", commands);
      const harness = [
        "compdef() { :; }",
        zshScript,
        "lane() {",
        '  if [[ "$1" == "_complete" && "$2" == "handles" ]]; then print -r -- "Alpha-Lane"; fi',
        '  if [[ "$1" == "_complete" && "$2" == "branches" ]]; then print -r -- "Release/V2"; fi',
        "}",
        'compadd() { print -r -- "$*"; }',
        "_lane_handles -M 'm:{a-z}={A-Z}' -J handles",
        "_lane_branches -M 'm:{a-z}={A-Z}' -J branches",
      ].join("\n");
      const res = spawnSync("zsh", ["-c", harness], { encoding: "utf8" });
      expect(res.error).toBeUndefined();
      expect(res.status, `zsh compadd forwarding check failed:\n${res.stderr}`).toBe(0);
      expect(res.stdout.trim().split("\n")).toEqual([
        "-M m:{a-z}={A-Z} -J handles -a handles",
        "-M m:{a-z}={A-Z} -J branches -a branches",
      ]);
    },
  );

  test("generateCompletions dynamically reflects synthetic commands, omits hidden entries, and never leaks unlisted commands", () => {
    const synthetic = makeSyntheticCommands();

    for (const shell of SUPPORTED_SHELLS) {
      const script = generateCompletions(shell, synthetic);
      expect(script, `${shell} should include widget`).toContain("widget");
      expect(script, `${shell} should include alias wg`).toContain("wg");
      expect(script, `${shell} should include --output`).toContain("output");
      expect(script, `${shell} should include --fork`).toContain("fork");
      expect(script, `${shell} should include --remote`).toContain("remote");
      expect(script, `${shell} should include manage`).toContain("manage");
      expect(script, `${shell} should include subcommand pull`).toContain("pull");
      expect(script, `${shell} should include subcommand alias pl`).toContain("pl");
      expect(script, `${shell} should include --no-hooks`).toContain("no-hooks");

      expect(script, `${shell} leaked _secret`).not.toContain("_secret");
      expect(script, `${shell} leaked --hidden-flag`).not.toContain("hidden-flag");
      expect(script, `${shell} leaked secret-sub`).not.toContain("secret-sub");

      expect(script, `${shell} leaked unlisted merge`).not.toContain("merge");
      expect(script, `${shell} leaked unlisted completions`).not.toContain("completions");
      expect(script, `${shell} leaked unused handles completer`).not.toContain("lane _complete handles");
      expect(script, `${shell} leaked unused branches completer`).not.toContain("lane _complete branches");
    }

    checkShellSyntax("bash", generateCompletions("bash", synthetic));
    checkShellSyntax("bash", generateCompletions("bash", []));
    const emptyElvish = generateCompletions("elvish", []);
    expect(emptyElvish).toContain("[&]");
  });

  test("generateCompletions attaches dynamic flag value hooks for merge --into (branches), add --base (branches), and remote pull (handles)", () => {
    const noop = async () => 0;
    const cmds = [
      {
        name: "merge",
        aliases: [],
        summary: "Merge a lane",
        flags: [{ long: "--into", value: "branch", summary: "Target branch" }],
        positionals: [],
        subcommands: [],
        run: noop,
      },
      {
        name: "add",
        aliases: ["a"],
        summary: "Add a lane",
        flags: [
          { long: "--base", value: "ref", summary: "Base branch" },
          { long: "--remote", value: "host", optionalValue: "space", summary: "Remote host" },
          { long: "--background", short: "b", summary: "Run in background" },
          { long: "--agent", short: "a", value: "name", summary: "Agent profile" },
        ],
        positionals: [],
        subcommands: [],
        run: noop,
      },
      {
        name: "remote",
        aliases: [],
        summary: "Manage remote lanes",
        flags: [],
        positionals: [],
        subcommands: [
          {
            name: "pull",
            aliases: [],
            summary: "Pull a remote lane",
            flags: [{ long: "--no-hooks", summary: "Skip hooks" }],
            positionals: [{ name: "handle", required: false }],
            subcommands: [],
            run: noop,
          },
        ],
      },
    ];

    for (const shell of SUPPORTED_SHELLS) {
      const script = generateCompletions(shell, cmds);
      expect(script, `${shell} missing --into`).toContain("into");
      expect(script, `${shell} missing --base`).toContain("base");
      expect(script, `${shell} missing handles lookup`).toContain("lane _complete handles");
      expect(script, `${shell} missing branches lookup`).toContain("lane _complete branches");
    }

    const bashScript = generateCompletions("bash", cmds);
    checkShellSyntax("bash", bashScript);

    expect(
      evalBashCompletion(bashScript, ["lane", "merge", "--into", ""], 3, {
        handles: ["alpha"],
        branches: ["main", "release/v2"],
      }),
    ).toEqual(["main", "release/v2"]);
    expect(
      evalBashCompletion(bashScript, ["lane", "merge", ""], 2, {
        handles: ["alpha"],
        branches: ["main", "release/v2"],
      }),
    ).toEqual(["alpha"]);

    expect(
      evalBashCompletion(bashScript, ["lane", "merge", "--into=re"], 2, {
        branches: ["main", "release/v2"],
      }),
    ).toEqual(["release/v2"]);
    expect(
      evalBashCompletion(bashScript, ["lane", "merge", "--into", "=", "re"], 4, {
        branches: ["main", "release/v2"],
      }),
    ).toEqual(["release/v2"]);
    expect(
      evalBashCompletion(bashScript, ["lane", "merge", "--into=re"], 2, {
        branches: ["main", "release/v2"],
        wordbreaks: ' \t\n"><;|&(:',
      }),
    ).toEqual(["--into=release/v2"]);
    expect(
      evalBashCompletion(bashScript, ["lane", "add", "--base=m"], 2, {
        branches: ["main", "dev"],
      }),
    ).toEqual(["main"]);
    expect(
      evalBashCompletion(bashScript, ["lane", "add", "--base", "m"], 3, {
        branches: ["main", "dev"],
      }),
    ).toEqual(["main"]);
    expect(
      evalBashCompletion(bashScript, ["lane", "a", ""], 2, {
        branches: ["main", "feat/x"],
      }),
    ).toEqual(["main", "feat/x"]);

    expect(
      evalBashCompletion(bashScript, ["lane", "add", "--remote", ""], 3, {
        branches: ["main", "dev"],
      }),
    ).toEqual([]);
    expect(
      evalBashCompletion(bashScript, ["lane", "add", "--remote", "-"], 3, {
        branches: ["main", "dev"],
      }),
    ).toContain("--base");

    expect(
      evalBashCompletion(bashScript, ["lane", "add", "-ba", ""], 3, {
        branches: ["main", "dev"],
      }),
    ).toEqual([]);
    expect(
      evalBashCompletion(bashScript, ["lane", "add", "-ab", ""], 3, {
        branches: ["main", "dev"],
      }),
    ).toEqual(["main", "dev"]);

    const remoteOnly = [cmds[2]];
    for (const shell of SUPPORTED_SHELLS) {
      const script = generateCompletions(shell, remoteOnly);
      expect(script, `${shell} remote pull missing handles lookup`).toContain("lane _complete handles");
      expect(script, `${shell} remote pull leaked branches lookup`).not.toContain("lane _complete branches");
    }
    expect(
      evalBashCompletion(bashScript, ["lane", "remote", "pull", ""], 3, {
        handles: ["alpha", "beta"],
      }),
    ).toEqual(["alpha", "beta"]);

    const bareMerge = [
      {
        name: "merge",
        aliases: [],
        summary: "Merge a lane",
        flags: [],
        positionals: [],
        subcommands: [],
        run: noop,
      },
    ];
    for (const shell of SUPPORTED_SHELLS) {
      expect(generateCompletions(shell, bareMerge), `${shell} leaked undeclared --into`).not.toContain("--into");
    }
  });

  test("real bash execution verifies COMPREPLY for live and synthetic tables", async () => {
    const liveCommands = await loadCommands(COMMANDS_DIR);
    const liveBash = generateCompletions("bash", liveCommands);

    const topReplies = evalBashCompletion(liveBash, ["lane", ""], 1);
    for (const cmdName of EXPECTED_VISIBLE_COMMANDS) {
      expect(topReplies).toContain(cmdName);
    }
    expect(topReplies).toContain("rm");
    expect(topReplies).toContain("ls");
    expect(topReplies).not.toContain("_complete");

    expect(evalBashCompletion(liveBash, ["lane", "-"], 1)).toEqual(["-h", "--help", "-V", "--version"]);
    expect(evalBashCompletion(liveBash, ["lane", "completions", ""], 2)).toEqual([
      "bash",
      "elvish",
      "fish",
      "powershell",
      "zsh",
    ]);
    expect(evalBashCompletion(liveBash, ["lane", "completions", "z"], 2)).toEqual(["zsh"]);
    expect(evalBashCompletion(liveBash, ["lane", "completions", "bash", "z"], 3)).toEqual([]);
    expect(evalBashCompletion(liveBash, ["lane", "completions", "-"], 2)).toEqual(["-h", "--help"]);
    expect(evalBashCompletion(liveBash, ["lane", "--", ""], 2)).toEqual([]);
    expect(
      evalBashCompletion(liveBash, ["lane", "rm", ""], 2, { handles: ["lane-a", "lane-b"] }),
    ).toEqual(["lane-a", "lane-b"]);
    expect(
      evalBashCompletion(liveBash, ["lane", "add", "fe"], 2, { branches: ["main", "feat/one"] }),
    ).toEqual(["feat/one"]);

    const synBash = generateCompletions("bash", makeSyntheticCommands());
    expect(evalBashCompletion(synBash, ["lane", "manage", ""], 2)).toEqual(["pull", "pl"]);
    expect(evalBashCompletion(synBash, ["lane", "mg", "--cfg", "file.yaml", "pull", "-"], 5)).toEqual([
      "-c",
      "--cfg",
      "--no-hooks",
      "-h",
      "--help",
    ]);
    expect(evalBashCompletion(synBash, ["lane", "widget", "--fork", "-"], 3)).toContain("--verbose");
    expect(evalBashCompletion(synBash, ["lane", "widget", "--remote", "-"], 3)).toContain("--verbose");
    expect(evalBashCompletion(synBash, ["lane", "widget", "--output", ""], 3)).toEqual([]);
  });

  test("completions error paths and help", async () => {
    const cases = [
      { argv: ["completions"], label: "missing shell" },
      { argv: ["completions", "sh"], label: "invalid shell sh" },
      { argv: ["completions", "BASH"], label: "case-sensitive BASH" },
      { argv: ["completions", "toString"], label: "Object.prototype property" },
      { argv: ["completions", "bash", "extra"], label: "extra positional" },
      { argv: ["completions", "--unknown", "bash"], label: "unknown flag" },
    ];

    for (const tc of cases) {
      const io = captureStreams();
      const code = await main(tc.argv, defaultContext({ stdout: io.stdout, stderr: io.stderr }));
      expect(code, tc.label).toBe(2);
      expect(io.out(), `${tc.label} stdout`).toBe("");
      expect(io.err().length, `${tc.label} stderr`).toBeGreaterThan(0);
    }

    expect(() => generateCompletions("tcsh", [])).toThrow(UsageError);

    for (const flag of ["-h", "--help"]) {
      const io = captureStreams();
      const code = await main(["completions", flag], defaultContext({ stdout: io.stdout, stderr: io.stderr }));
      expect(code).toBe(0);
      expect(io.err()).toBe("");
      expect(io.out()).toContain("Usage: lane completions <shell>");
    }
  });
});

describe("hidden lane _complete <kind>", () => {
  test("_complete is hidden from top-level help yet directly executable", async () => {
    const helpIo = captureStreams();
    const helpCode = await main(["--help"], defaultContext({ stdout: helpIo.stdout, stderr: helpIo.stderr }));
    expect(helpCode).toBe(0);
    expect(helpIo.out()).not.toContain("_complete");

    const subHelpIo = captureStreams();
    const subHelpCode = await main(
      ["_complete", "--help"],
      defaultContext({ stdout: subHelpIo.stdout, stderr: subHelpIo.stderr }),
    );
    expect(subHelpCode).toBe(0);
    expect(subHelpIo.err()).toBe("");
    expect(subHelpIo.out()).toContain("Usage: lane _complete <kind>");

    const shortHelpIo = captureStreams();
    const shortHelpCode = await main(
      ["_complete", "-h"],
      defaultContext({ stdout: shortHelpIo.stdout, stderr: shortHelpIo.stderr }),
    );
    expect(shortHelpCode).toBe(0);
    expect(shortHelpIo.out()).toContain("Usage: lane _complete <kind>");
  });

  test("_complete handles returns sorted unique local and pointer handles without calling ioFor", async () => {
    const root = await makeTempDir("lane-complete-handles-");
    const repo = await initGitRepo(root, "demo-repo");
    const wtActive = join(root, "demo-repo__worktrees", "alpha");
    const wtForeign = join(root, "demo-repo__worktrees", "foreign-one");
    const wtPulled = join(root, "demo-repo__worktrees", "pulled-one");

    runGitSync(repo, ["worktree", "add", "-b", "feat/alpha", wtActive]);
    runGitSync(repo, ["worktree", "add", "-b", "feat/foreign", wtForeign]);
    runGitSync(repo, ["worktree", "add", "-b", "feat/pulled", wtPulled]);

    const stateDir = join(root, "state");
    const configDir = join(root, "config");
    let ioForCalled = false;

    const io = captureStreams();
    const ctx = defaultContext({
      cwd: repo,
      home: root,
      dirs: { config: configDir, state: stateDir },
      stdout: io.stdout,
      stderr: io.stderr,
      ioFor: async () => {
        ioForCalled = true;
        throw new Error("_complete handles must never call ioFor");
      },
    });

    await writeLane(ctx.local, makeLaneRecord({ handle: "alpha", worktree: wtActive, branch: "feat/alpha" }));
    await writeLane(
      ctx.local,
      makeLaneRecord({ handle: "foreign-local", host: "remote-a", worktree: wtForeign, branch: "feat/foreign" }),
    );
    await writeLane(
      ctx.local,
      makeLaneRecord({
        handle: "pulled-local",
        worktree: wtPulled,
        branch: "feat/pulled",
        homecoming: {
          stage: "pulled",
          head: "abc123",
          local: wtPulled,
          createdBranch: false,
          createdOnOrigin: false,
        },
      }),
    );

    await writePointer(ctx, makeLaneRecord({ handle: "alpha", worktree: wtActive, branch: "feat/alpha" }));
    await writePointer(
      ctx,
      makeLaneRecord({
        handle: "zeta-remote",
        host: "remote-host",
        project: "other-org/other-repo",
        worktree: "/srv/worktrees/zeta-remote",
        branch: "feat/zeta",
      }),
    );
    await writePointer(
      ctx,
      makeLaneRecord({
        handle: "forgotten-one",
        host: "remote-host",
        worktree: "/srv/worktrees/forgotten-one",
        branch: "feat/forgotten",
      }),
    );
    await forgetPointer(ctx, {
      project: "demo-org/demo-repo",
      handle: "forgotten-one",
      host: "remote-host",
    });

    const code = await main(["_complete", "handles"], ctx);
    expect(code).toBe(0);
    expect(io.err()).toBe("");
    expect(ioForCalled).toBe(false);
    expect(io.out()).toBe("alpha\nzeta-remote\n");
  });

  test("_complete handles outside a git repo returns empty output when no pointers exist", async () => {
    const nonGit = await makeTempDir("lane-complete-nongit-");
    const io = captureStreams();
    const ctx = defaultContext({
      cwd: nonGit,
      home: nonGit,
      dirs: { config: join(nonGit, "cfg"), state: join(nonGit, "state") },
      stdout: io.stdout,
      stderr: io.stderr,
      ioFor: async () => {
        throw new Error("_complete handles must never call ioFor");
      },
    });

    const code = await main(["_complete", "handles"], ctx);
    expect(code).toBe(0);
    expect(io.out()).toBe("");
    expect(io.err()).toBe("");

    const errIo = captureStreams();
    const errCode = await main(
      ["_complete", "handles"],
      defaultContext({
        cwd: nonGit,
        home: nonGit,
        dirs: { config: join(nonGit, "cfg"), state: join(nonGit, "state") },
        stdout: errIo.stdout,
        stderr: errIo.stderr,
        local: {
          os: "linux",
          async exec() {
            throw new LaneError("error", "simulated git failure");
          },
          async put() {},
          async read() {
            return null;
          },
          shellArgv: (t) => ["sh", "-c", t],
        },
      }),
    );
    expect(errCode).toBe(0);
    expect(errIo.out()).toBe("");
    expect(errIo.err()).toBe("");
  });

  test("_complete branches lists local git branches without calling ioFor and degrades silently outside git or on unborn repos", async () => {
    const root = await makeTempDir("lane-complete-branches-");
    const repo = await initGitRepo(root, "branch-repo");
    runGitSync(repo, ["branch", "feat/one"]);
    runGitSync(repo, ["branch", "bugfix/two"]);

    let ioForCalled = false;
    const io = captureStreams();
    const ctx = defaultContext({
      cwd: repo,
      home: root,
      dirs: { config: join(root, "cfg"), state: join(root, "state") },
      stdout: io.stdout,
      stderr: io.stderr,
      ioFor: async () => {
        ioForCalled = true;
        throw new Error("_complete branches must never call ioFor");
      },
    });

    const code = await main(["_complete", "branches"], ctx);
    expect(code).toBe(0);
    expect(io.err()).toBe("");
    expect(ioForCalled).toBe(false);
    expect(io.out().trim().split("\n")).toEqual(["bugfix/two", "feat/one", "main"]);

    const nonGit = join(root, "plain-dir");
    await mkdir(nonGit, { recursive: true });
    const nonGitIo = captureStreams();
    const nonGitCode = await main(
      ["_complete", "branches"],
      defaultContext({
        cwd: nonGit,
        home: root,
        dirs: { config: join(root, "cfg"), state: join(root, "state") },
        stdout: nonGitIo.stdout,
        stderr: nonGitIo.stderr,
        ioFor: async () => {
          throw new Error("must not call ioFor");
        },
      }),
    );
    expect(nonGitCode).toBe(0);
    expect(nonGitIo.out()).toBe("");
    expect(nonGitIo.err()).toBe("");

    const unborn = join(root, "unborn-repo");
    await mkdir(unborn, { recursive: true });
    runGitSync(unborn, ["init", "-b", "main"]);
    const unbornIo = captureStreams();
    const unbornCode = await main(
      ["_complete", "branches"],
      defaultContext({
        cwd: unborn,
        home: root,
        dirs: { config: join(root, "cfg"), state: join(root, "state") },
        stdout: unbornIo.stdout,
        stderr: unbornIo.stderr,
      }),
    );
    expect(unbornCode).toBe(0);
    expect(unbornIo.out()).toBe("");
    expect(unbornIo.err()).toBe("");

    const errIo = captureStreams();
    const errCode = await main(
      ["_complete", "branches"],
      defaultContext({
        cwd: repo,
        stdout: errIo.stdout,
        stderr: errIo.stderr,
        local: {
          os: "linux",
          async exec() {
            throw new LaneError("error", "simulated git failure");
          },
          async put() {},
          async read() {
            return null;
          },
          shellArgv: (t) => ["sh", "-c", t],
        },
      }),
    );
    expect(errCode).toBe(0);
    expect(errIo.out()).toBe("");
    expect(errIo.err()).toBe("");
  });

  test("_complete error paths exit 2", async () => {
    const cases = [
      { argv: ["_complete"], label: "missing kind" },
      { argv: ["_complete", "tags"], label: "unknown kind" },
      { argv: ["_complete", "toString"], label: "Object.prototype kind" },
      { argv: ["_complete", "handles", "extra"], label: "extra arg" },
      { argv: ["_complete", "--bad", "handles"], label: "unknown flag" },
    ];

    for (const tc of cases) {
      const io = captureStreams();
      const code = await main(tc.argv, defaultContext({ stdout: io.stdout, stderr: io.stderr }));
      expect(code, tc.label).toBe(2);
      expect(io.out(), `${tc.label} stdout`).toBe("");
      expect(io.err().length, `${tc.label} stderr`).toBeGreaterThan(0);
    }
  });
});

describe("parity cases for completions", () => {
  test("tools/lane-parity/cases/completions.mjs validates cleanly through loadCases", async () => {
    const loaded = await loadCases(PARITY_CASES_FILE);
    expect(loaded.length).toBe(5);
    expect(loaded.map((c) => c.name)).toEqual([
      "completions-bash",
      "completions-zsh",
      "completions-fish",
      "completions-powershell",
      "completions-elvish",
    ]);

    for (const item of loaded) {
      expect(item.command).toBe("completions");
      expect(item.setup).toEqual([]);
      expect(item.compare).toEqual(["exit", "worktrees", "branches"]);
      expect(item.mode).toBe("both");
      expect(item.argv.length).toBe(2);
      expect(item.argv[0]).toBe("completions");
      expect(SUPPORTED_SHELLS).toContain(item.argv[1]);
    }
  });
});
