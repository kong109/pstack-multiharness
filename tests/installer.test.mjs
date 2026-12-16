// open-pstack installs pstack into the harnesses on PATH using each
// README recipe. The registry is pinned to the README so neither side can
// drift, and the CLI runs end to end against stub harness binaries in a
// throwaway HOME.
import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { which } from "../installer/lib/detect.mjs";
import { execute } from "../installer/lib/steps.mjs";
import { HARNESSES } from "../installer/lib/harnesses.mjs";
import { validateSkillsTree } from "../tools/validate-skills.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const cli = join(repoRoot, "installer/bin/open-pstack.mjs");
const readme = readFileSync(join(repoRoot, "README.md"), "utf8");
const PLUGIN_DIR = "<pluginDir>";
const AGY_PLUGIN_DIR = `${PLUGIN_DIR}-agy`;
const laneTag = readFileSync(join(repoRoot, "plugins/pstack/skills/lane/release-tag"), "utf8").trim();
const laneFilename = process.platform === "win32" ? "lane.cmd" : "lane";

// README -> argv lists -----------------------------------------------------

function tokenize(line) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (let m; (m = re.exec(line)); ) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

const mapPluginPath = (t) => {
  if (t === "./plugins/pstack" || t === "$PWD/plugins/pstack") return PLUGIN_DIR;
  if (t === "$stage/pstack") return AGY_PLUGIN_DIR;
  return t;
};

// Fenced commands under each harness's <details> in the README Install section.
function readmeCommands() {
  const install = readme.slice(readme.indexOf("\n## Install"), readme.indexOf("\n### Configure"));
  const sections = {};
  for (const block of install.split("<details>").slice(1)) {
    const name = block.match(/<summary><strong>(.*?)<\/strong>/)[1];
    const lines = [];
    for (const fence of block.matchAll(/```(?:shell|text|bash)\n([\s\S]*?)```/g)) {
      lines.push(...fence[1].split("\n").filter(Boolean));
    }
    sections[name] = lines;
  }
  return sections;
}

const sections = readmeCommands();

const ctx = { home: "/home/u", env: {}, platform: "linux", pluginDir: PLUGIN_DIR };

describe("registry matches the README recipes", () => {
  test("the quickstart previews this fork instead of installing the upstream package", () => {
    expect(readme).toContain("node installer/bin/open-pstack.mjs --only codex --dry-run");
    expect(readme).not.toMatch(/(?:npx|npm install -g) open-pstack|brew install michael-denyer\/tap\/open-pstack/);
  });

  const withBin = HARNESSES.filter((h) => h.bin && !["minimax", "kimi", "vibe", "agy", "freehand"].includes(h.id));
  for (const harness of withBin) {
    test(`${harness.id} runs the README commands`, () => {
      // Claude Code's README uses the in-session /plugin form of the same commands.
      const readmeArgv = sections[harness.name]
        .map((line) => tokenize(line.replace(/^\/plugin /, "claude plugin ")))
        .filter(([bin, , sub]) => bin === harness.bin && !["check", "update"].includes(sub))
        .map((argv) => argv.map(mapPluginPath));
      const registryArgv = harness
        .steps(ctx)
        .filter((s) => s.kind === "run")
        .map((s) => s.argv);
      expect(registryArgv.length).toBeGreaterThan(0);
      expect(registryArgv).toEqual(readmeArgv);
    });
  }

  test("agy stages a copy without agents before installing, and README delegates to open-pstack", () => {
    const agy = HARNESSES.find((h) => h.id === "agy");
    expect(agy.layout).toEqual({ exclude: ["agents"] });
    expect(agy.steps(ctx)).toEqual([
      { kind: "stage", from: PLUGIN_DIR, to: AGY_PLUGIN_DIR, exclude: ["agents"] },
      { kind: "run", argv: ["agy", "plugin", "install", AGY_PLUGIN_DIR] },
    ]);
    const agyLines = sections["Antigravity (agy)"];
    expect(agyLines).toContain("git clone https://github.com/kong109/pstack-multiharness");
    expect(agyLines).toContain("node installer/bin/open-pstack.mjs --only agy");
  });

  test("kimi prints the README in-session commands", () => {
    const kimi = HARNESSES.find((h) => h.id === "kimi");
    const [step] = kimi.steps(ctx);
    expect(step.kind).toBe("manual");
    const slash = sections["Kimi Code CLI"].filter((l) => l.startsWith("/"));
    expect(slash.length).toBe(2);
    expect(step.lines.filter((l) => l.startsWith("/"))).toEqual(slash);
  });

  test("minimax copies the plugin where the README does", () => {
    const minimax = HARNESSES.find((h) => h.id === "minimax");
    const copy = readme.match(/cp -R plugins\/pstack "\$\{MINIMAX_DATA_DIR:-\$HOME\/\.minimax\}\/plugins\/pstack"/);
    expect(copy).not.toBeNull();
    const [step] = minimax.steps({ ...ctx, env: {} });
    expect(step).toEqual({ kind: "copy", from: PLUGIN_DIR, to: join("/home/u", ".minimax", "plugins", "pstack") });
    const [moved] = minimax.steps({ ...ctx, env: { MINIMAX_DATA_DIR: "/data" } });
    expect(moved.to).toBe(join("/data", "plugins", "pstack"));
  });

  test("vibe stages the plugin and overlays the native build, and README delegates to open-pstack", () => {
    const vibe = HARNESSES.find((h) => h.id === "vibe");
    expect(vibe.layout).toEqual({
      add: [
        { from: "vibe/plugin.json", to: "plugin.json" },
        { from: "vibe/ai.mistral.vibe", to: "ai.mistral.vibe" },
      ],
    });
    const vibeLines = sections.Vibe;
    expect(vibeLines).toContain("git clone https://github.com/kong109/pstack-multiharness");
    expect(vibeLines).toContain("node installer/bin/open-pstack.mjs --only vibe");
    const [step] = vibe.steps({ ...ctx, env: {} });
    expect(step).toEqual({
      kind: "stage",
      from: PLUGIN_DIR,
      to: join("/home/u", ".vibe", "plugins", "pstack"),
      add: [
        { from: "vibe/plugin.json", to: "plugin.json" },
        { from: "vibe/ai.mistral.vibe", to: "ai.mistral.vibe" },
      ],
    });
  });

  test("vibe follows an absolute VIBE_HOME and ignores a relative one", () => {
    const vibe = HARNESSES.find((h) => h.id === "vibe");
    const [moved] = vibe.steps({ ...ctx, env: { VIBE_HOME: "/data/vibe" } });
    expect(moved.to).toBe(join("/data/vibe", "plugins", "pstack"));
    const [relative] = vibe.steps({ ...ctx, env: { VIBE_HOME: "vibe-home" } });
    expect(relative.to).toBe(join("/home/u", ".vibe", "plugins", "pstack"));
  });

  test("Freehand links user skills and its README delegates to open-pstack", () => {
    const freehand = HARNESSES.find((h) => h.id === "freehand");
    expect(sections.Freehand).toContain("git clone https://github.com/kong109/pstack-multiharness");
    expect(sections.Freehand).toContain("node installer/bin/open-pstack.mjs --only freehand");
    expect(freehand.steps(ctx)).toEqual([
      { kind: "link-skills", from: join(PLUGIN_DIR, "skills"), to: resolve(ctx.home, ".freehand", "skills") },
    ]);
  });

  test("skills links each skill dir into ~/.agents/skills", () => {
    expect(readme).toContain("mkdir -p ~/.agents/skills");
    const skills = HARNESSES.find((h) => h.id === "skills");
    expect(skills.bin).toBeNull();
    expect(skills.steps({ ...ctx, pluginDir: "/p" })).toEqual([
      { kind: "link-skills", from: join("/p", "skills"), to: join("/home/u", ".agents", "skills") },
    ]);
  });

  test("every harness with a binary has a README section", () => {
    for (const h of HARNESSES.filter((h) => h.bin)) expect(sections[h.name]).toBeDefined();
  });
});

// CLI end to end -----------------------------------------------------------

const onWindows = process.platform === "win32";
// The Windows CI runner stalls now and then. In ci.yml runs 47249450249 to
// 47350891114, the --yes test passed in 6.8 to 21.1 s and twice hit the old 30 s
// limit, and tests that start no harness stub slowed in the same jobs (#663).
// Five tests start stubs, so if all of them hang, 5 x 90 s still ends inside the
// job's 10-minute timeout, with bun's summary printed.
const run = (name, fn) => test(name, fn, onWindows ? 90000 : 30000);

describe("detection", () => {
  test("on win32 a .cmd shim wins over the extensionless sh shim", () => {
    const dir = mkdtempSync(join(tmpdir(), "open-pstack-which-"));
    writeFileSync(join(dir, "claude"), "#!/bin/sh\n");
    writeFileSync(join(dir, "claude.cmd"), "@echo off\n");
    const env = { PATH: dir, PATHEXT: ".exe;.cmd" };
    expect(which("claude", { env, platform: "win32" })).toBe(join(dir, "claude.cmd"));
  });
});

function nodePath() {
  const name = onWindows ? "node.exe" : "node";
  for (const dir of (process.env.PATH ?? process.env.Path ?? "").split(delimiter)) {
    if (existsSync(join(dir, name))) return join(dir, name);
  }
  throw new Error("node not on PATH");
}

// The environment a user's shell gives the CLI. On Windows, homedir() reads
// USERPROFILE, and a .cmd shim launches through ComSpec, which needs SystemRoot.
function userEnv(home, extra) {
  const windows = onWindows
    ? { USERPROFILE: home, TEMP: home, TMP: home, ComSpec: process.env.ComSpec, SystemRoot: process.env.SystemRoot, PATHEXT: process.env.PATHEXT }
    : {};
  return { HOME: home, NODE_OPTIONS: `--import=${new URL("./fixtures/open-pstack-lane-download.mjs", import.meta.url).href}`, ...windows, ...extra };
}

function writeLaneLauncher(path, tag, { managed = false } = {}) {
  const report = `lane ${tag.slice(1)} (fixture.mjs)`;
  const lines = onWindows
    ? ["@echo off", managed ? "rem pstack-lane-launcher" : "rem user launcher", `echo ${report}`]
    : ["#!/bin/sh", managed ? "# pstack-lane-launcher" : "# user launcher", `printf '%s\\n' '${report}'`];
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${lines.join(onWindows ? "\r\n" : "\n")}\n`, { mode: 0o755 });
}

// Each stub records its argv as one JSON line and exits with its code. On
// Windows it is a .cmd shim, as npm installs, so the CLI launches it through cmd.exe.
// npm's shims forward %*; muse's stub reads "%~1" "%~2" "%~3" instead, as a
// launcher that names its arguments does, and gets the staged path that way.
function writeStubs(root, bin, log, exitCodes) {
  const logger = join(root, "log-call.mjs");
  writeFileSync(
    logger,
    `import { appendFileSync } from "node:fs";\n` +
      `const [code, ...argv] = process.argv.slice(2);\n` +
      `appendFileSync(${JSON.stringify(log)}, JSON.stringify(argv) + "\\n");\n` +
      `process.exit(Number(code));\n`,
  );
  const node = nodePath();
  for (const name of ["claude", "codex", "pi", "copilot", "muse", "omp", "kimi", "grok", "mcode", "opencode", "agy", "vibe", "freehand"]) {
    const code = exitCodes[name] ?? 0;
    if (onWindows) {
      const forward = name === "muse" ? `"%~1" "%~2" "%~3"` : "%*";
      writeFileSync(join(bin, `${name}.cmd`), `@"${node}" "${logger}" ${code} ${name} ${forward}\r\n@exit /b %ERRORLEVEL%\r\n`);
    } else {
      writeFileSync(join(bin, name), `#!/bin/sh\nexec "${node}" "${logger}" ${code} ${name} "$@"\n`, { mode: 0o755 });
    }
  }
}

// The data dir name holds a space, &, ^, and a %NAME% pair naming a variable
// the CLI passes on (SystemRoot, on Windows), so a staged path reaches a .cmd
// shim unchanged only if each argument is escaped for cmd.exe. The stubs sit in
// a directory with a space and &, as a home like C:\Users\Jane Doe can put them.
function sandbox(exitCodes = {}, extraEnv = {}, { laneOnPath = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "open-pstack-")));
  const home = join(root, "home");
  const xdg = join(root, "x d&g^%SystemRoot%");
  const minimax = join(root, "minimax");
  const bin = join(root, "b in&");
  const log = join(root, "calls.log");
  for (const dir of [home, xdg, bin]) mkdirSync(dir);
  writeFileSync(log, "");
  writeStubs(root, bin, log, exitCodes);
  if (laneOnPath) writeLaneLauncher(join(bin, laneFilename), laneTag);
  const env = userEnv(home, {
    PATH: [bin, dirname(nodePath())].join(delimiter),
    XDG_DATA_HOME: xdg,
    MINIMAX_DATA_DIR: minimax,
    ...extraEnv,
  });
  const open = (...args) => {
    const r = spawnSync(nodePath(), [cli, ...args], { env, encoding: "utf8", input: "" });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const argvs = () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const calls = () => argvs().map((argv) => argv.join(" "));
  return { root, home, xdg, minimax, env, open, argvs, calls, staged: join(xdg, "open-pstack", "pstack") };
}

function laneSandbox({ downloadFails = false } = {}) {
  const s = sandbox({}, {}, { laneOnPath: false });
  const launcher = join(s.home, ".local", "bin", laneFilename);
  const file = onWindows ? "install.ps1" : "install.sh";
  const requestLog = join(s.root, "lane-downloads.log");
  const installer = join(s.root, file);
  const payload = join(s.root, "publish-lane.mjs");
  writeFileSync(requestLog, "");
  const dataHome = onWindows ? join(s.home, "AppData", "Local") : s.xdg;
  if (onWindows) s.env.LOCALAPPDATA = dataHome;
  writeFileSync(payload, `import { mkdirSync, copyFileSync, chmodSync, realpathSync } from "node:fs";
    import { homedir } from "node:os";
    import { join, dirname } from "node:path";
    if (process.argv[2] !== ${JSON.stringify(laneTag)}) process.exit(1);
    const home = process.platform === "win32" ? process.env.USERPROFILE : process.env.HOME;
    const dataHome = process.platform === "win32" ? process.env.LOCALAPPDATA : process.env.XDG_DATA_HOME;
    if (!home || realpathSync(home) !== realpathSync(${JSON.stringify(s.home)}) || dataHome !== ${JSON.stringify(dataHome)}) {
      throw new Error("release installer did not receive the CLI's home and data directory");
    }
    const launcher = join(homedir(), ".local", "bin", ${JSON.stringify(laneFilename)});
    mkdirSync(dirname(launcher), { recursive: true });
    copyFileSync(${JSON.stringify(join(s.root, laneFilename))}, launcher);
    chmodSync(launcher, 0o755);
  `);
  writeLaneLauncher(join(s.root, laneFilename), laneTag, { managed: true });
  if (onWindows) {
    const callerModules = join(s.root, "caller modules");
    mkdirSync(callerModules);
    s.env.PsMoDuLePaTh = callerModules;
    writeFileSync(installer, `param([string]$Version)
Get-Command Expand-Archive -ErrorAction Stop | Out-Null
node '${payload.replaceAll("'", "''")}' $Version
exit $LASTEXITCODE
`);
  } else {
    writeFileSync(installer, `test "$1" = --version || exit 1\nexec node "${payload}" "$2"\n`);
  }
  s.env.PATH += delimiter + (onWindows ? join(s.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0") : "/bin");
  Object.assign(s.env, {
    LANE_FIXTURE_REQUESTS: requestLog,
    LANE_FIXTURE_URL: `https://raw.githubusercontent.com/kong109/lane/refs/tags/${laneTag}/${file}`,
    ...(downloadFails ? {} : { LANE_FIXTURE_INSTALLER: installer }),
  });
  return { ...s, launcher, installer, downloads: () => readFileSync(requestLog, "utf8").trim().split("\n").filter(Boolean) };
}

function seedBundledLane({ root, staged, launcher }) {
  const entry = join(staged, "skills", "lane", "scripts", "lane.mjs");
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, `console.log(\`lane 0.9.181 (\${process.argv[1]})\`);\n`);
  const runner = join(root, "find-bundled-lane.mjs");
  writeFileSync(runner, `import { existsSync } from "node:fs";
    import { spawnSync } from "node:child_process";
    const entry = ${JSON.stringify(entry)};
    if (!existsSync(entry)) {
      console.error("no pstack install with lane found");
      process.exit(1);
    }
    process.exitCode = spawnSync(process.execPath, [entry, ...process.argv.slice(2)], { stdio: "inherit" }).status;
  `);
  mkdirSync(dirname(launcher), { recursive: true });
  writeFileSync(launcher, onWindows
    ? `@echo off\r\nrem pstack-lane-launcher\r\nnode "${runner}" %*\r\nexit /b %ERRORLEVEL%\r\n`
    : `#!/bin/sh\n# pstack-lane-launcher\nexec node "${runner}" "$@"\n`, { mode: 0o755 });
  return { entry, runner };
}

describe("open-pstack CLI", () => {
  run("authorized installs add the global grant once and preserve unrelated instructions", () => {
    const s = sandbox();
    const codex = join(s.root, "codex home");
    const claude = join(s.root, "claude home");
    Object.assign(s.env, { CODEX_HOME: codex, CLAUDE_CONFIG_DIR: claude });
    for (const folder of [codex, claude]) mkdirSync(folder);
    const agents = join(codex, "AGENTS.md");
    const instructions = join(claude, "CLAUDE.md");
    const shared = join(s.home, ".agents", "AGENTS.md");
    writeFileSync(agents, "# Local rules\r\nKeep these.");
    writeFileSync(instructions, "# Example\n```text\n@~/.agents/AGENTS.md\n```\n");
    const args = ["--only", "codex", "--authorize-cross-harness"];
    const preview = s.open(...args, "--dry-run");
    expect(preview.code).toBe(0);
    for (const path of [agents, shared, instructions]) expect(preview.out).toContain(path);
    expect(s.calls()).toEqual([]);
    expect(existsSync(shared)).toBe(false);
    expect(readFileSync(agents, "utf8")).toBe("# Local rules\r\nKeep these.");
    expect(s.open(...args).code).toBe(0);
    const first = [agents, shared, instructions].map(path => readFileSync(path, "utf8"));
    expect(first[0]).toStartWith("# Local rules\r\nKeep these.\r\n\r\n");
    expect(first[0]).not.toMatch(/[^\r]\n/);
    expect(first[2]).toStartWith("# Example\n```text\n@~/.agents/AGENTS.md\n```\n");
    for (const text of first) {
      expect(text).toContain("owner-approved user or project model map");
      expect(text).toContain("private repository code");
      expect(text).toContain("Never send .env files, tokens, credentials");
    }
    expect(s.open(...args).code).toBe(0);
    expect([agents, shared, instructions].map(path => readFileSync(path, "utf8"))).toEqual(first);
  });

  run("Claude imports the shared grant and the installer leaves its file untouched", () => {
    const s = sandbox();
    const claude = join(s.home, ".claude", "CLAUDE.md");
    mkdirSync(dirname(claude));
    const old = "@~/.agents/AGENTS.md\n\n@~/.claude/pstack-models.md\n";
    writeFileSync(claude, old);
    const r = s.open("--only", "claude", "--authorize-cross-harness");
    expect(r.code).toBe(0);
    expect(r.out).toContain("imports " + join(s.home, ".agents", "AGENTS.md"));
    expect(readFileSync(claude, "utf8")).toBe(old);
    for (const dir of [".agents", ".codex"]) {
      expect(readFileSync(join(s.home, dir, "AGENTS.md"), "utf8")).toContain("BEGIN PSTACK CROSS-HARNESS AUTHORIZATION");
    }
  });

  run("direct setup honors relative imports and preserves a synced owner grant", () => {
    const s = sandbox({}, { CODEX_HOME: "~/custom" });
    const file = join(repoRoot, "plugins/pstack/skills/setup-pstack/scripts/cross-harness.mjs");
    const setup = arg => spawnSync(nodePath(), [file, arg], { env: s.env, encoding: "utf8" });
    const agents = join(s.home, "custom", "AGENTS.md");
    const shared = join(s.home, ".agents", "AGENTS.md");
    const claude = join(s.home, ".claude", "CLAUDE.md");
    const grant = "## pstack: cross-harness agents may see the code\nMy own terms.\n";
    const imports = "<!--\n@~/.agents/AGENTS.md\n-->\n@../custom/AGENTS.md\n";
    for (const path of [agents, shared, claude]) mkdirSync(dirname(path));
    writeFileSync(claude, imports);
    writeFileSync(shared, grant);
    expect(setup("--dry-run").stdout).toContain("imports " + agents);
    expect(existsSync(agents)).toBe(false);
    expect(setup("--apply").status).toBe(0);
    expect(readFileSync(agents, "utf8")).toContain("BEGIN PSTACK CROSS-HARNESS AUTHORIZATION");
    expect(readFileSync(shared, "utf8")).toBe(grant);
    expect(readFileSync(claude, "utf8")).toBe(imports);
    expect(setup("--dry-run").stdout).toContain("Existing pstack cross-harness authorization preserved");
  });

  run("an incomplete grant fails before changing any instructions", () => {
    const s = sandbox();
    const claude = join(s.home, ".claude", "CLAUDE.md");
    mkdirSync(dirname(claude));
    const original = "<!-- BEGIN PSTACK CROSS-HARNESS AUTHORIZATION -->\n";
    writeFileSync(claude, original);
    const result = s.open("--only", "codex", "--authorize-cross-harness");
    expect(result.code).toBe(1);
    expect(result.err).toContain("Incomplete authorization block");
    expect(readFileSync(claude, "utf8")).toBe(original);
    expect(readdirSync(s.home)).toEqual([".claude"]);
    expect(s.calls()).toEqual([]);
  });

  run("a failed, manual-only or unapproved install leaves global instructions alone", () => {
    const s = sandbox({ codex: 3 });
    expect(s.open("--only", "codex", "--authorize-cross-harness").code).toBe(1);
    expect(s.open("--only", "kimi", "--authorize-cross-harness").code).toBe(0);
    expect(s.open("--only", "claude").code).toBe(0);
    expect(readdirSync(s.home)).toEqual([]);
  });

  run("--yes installs into every detected harness", () => {
    const s = sandbox();
    const r = s.open("--yes");
    expect(r.code).toBe(0);
    const repo = "kong109/pstack-multiharness";
    expect(s.calls()).toEqual([
      `claude plugin marketplace add ${repo}`,
      "claude plugin install pstack@pstack-multiharness",
      `codex plugin marketplace add ${repo}`,
      "codex plugin add pstack@pstack-multiharness",
      `pi install git:github.com/${repo}`,
      `copilot plugin marketplace add ${repo}`,
      "copilot plugin install pstack@pstack-multiharness",
      `muse plugins install ${s.staged}`,
      "muse plugins approve pstack",
      `omp plugin marketplace add ${repo}`,
      "omp plugin install --scope user pstack@pstack-multiharness",
      `grok plugin install ${s.staged} --trust`,
      "grok plugin enable pstack",
      `opencode plugin add github:${repo}#main`,
      `agy plugin install ${s.staged}-agy`,
    ]);
    expect(r.out).toContain("kimi");
    expect(existsSync(join(s.staged, ".claude-plugin", "plugin.json"))).toBe(true);
    expect(existsSync(join(s.staged, "agents", "poteto-agent.md"))).toBe(true);
    expect(existsSync(join(s.minimax, "plugins", "pstack", ".claude-plugin", "plugin.json"))).toBe(true);
    expect(existsSync(join(s.minimax, "plugins", "pstack", "agents", "poteto-agent.md"))).toBe(true);
    expect(existsSync(join(s.home, ".vibe", "plugins", "pstack", ".claude-plugin", "plugin.json"))).toBe(true);
    expect(existsSync(join(s.home, ".vibe", "plugins", "pstack", "plugin.json"))).toBe(true);
    expect(existsSync(join(s.home, ".vibe", "plugins", "pstack", "ai.mistral.vibe", "hooks.toml"))).toBe(true);
    expect(realpathSync(join(s.home, ".freehand", "skills", "poteto-mode"))).toBe(
      realpathSync(join(s.staged, "skills", "poteto-mode")),
    );
    expect(existsSync(join(`${s.staged}-agy`, "agents"))).toBe(false);
    expect(existsSync(join(`${s.staged}-agy`, ".antigravity-plugin", "plugin.json"))).toBe(true);
    expect(existsSync(join(`${s.staged}-agy`, "hooks.json"))).toBe(true);
    expect(
      existsSync(join(`${s.staged}-agy`, "skills", "principle-laziness-protocol", "agents", "openai.yaml")),
    ).toBe(true);
    expect(existsSync(join(s.home, ".agents"))).toBe(false);
  });

  run("a harness gets the staged path as one argument, unchanged", () => {
    const s = sandbox();
    const r = s.open("--only", "muse");
    expect(r.code).toBe(0);
    expect(s.argvs()).toEqual([
      ["muse", "plugins", "install", s.staged],
      ["muse", "plugins", "approve", "pstack"],
    ]);
  });

  run("--only freehand honors FREEHAND_HOME and keeps an existing skill on reinstall", () => {
    const s = sandbox();
    const freehandHome = join(s.root, "custom freehand");
    const skills = join(freehandHome, "skills");
    const personal = join(skills, "bro", "SKILL.md");
    mkdirSync(dirname(personal), { recursive: true });
    writeFileSync(personal, "personal skill");
    const install = () => spawnSync(nodePath(), [cli, "--only", "freehand"], {
      cwd: s.root,
      env: { ...s.env, FREEHAND_HOME: "custom freehand" },
      encoding: "utf8",
    });
    expect(install().status).toBe(0);
    const second = install();
    expect(second.status).toBe(0);
    expect(second.stdout).toMatch(/freehand\s+skipped/);
    expect(readFileSync(personal, "utf8")).toBe("personal skill");
    expect(realpathSync(join(skills, "poteto-mode"))).toBe(realpathSync(join(s.staged, "skills", "poteto-mode")));
    expect(existsSync(join(s.home, ".freehand"))).toBe(false);
    expect(s.calls()).toEqual([]);
  });

  run("--only skills links every skill into ~/.agents/skills", () => {
    const s = sandbox();
    const r = s.open("--only", "skills");
    expect(r.code).toBe(0);
    const skills = readdirSync(join(s.staged, "skills"));
    expect(skills).toContain("poteto-mode");
    for (const skill of skills) {
      expect(realpathSync(join(s.home, ".agents", "skills", skill))).toBe(
        realpathSync(join(s.staged, "skills", skill)),
      );
    }
  });

  run("a rerun converges to the same state", () => {
    const s = sandbox();
    const everything = ["--only", "claude,muse,minimax,agy,skills"];
    s.open(...everything);
    const before = readdirSync(join(s.home, ".agents", "skills")).sort();
    const r = s.open(...everything);
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(readdirSync(join(s.home, ".agents", "skills")).sort()).toEqual(before);
    expect(readdirSync(join(s.xdg, "open-pstack")).sort()).toEqual(["pstack", "pstack-agy"]);
    expect(existsSync(join(`${s.staged}-agy`, "agents"))).toBe(false);
    expect(existsSync(join(s.staged, "skills", "poteto-mode", "SKILL.md"))).toBe(true);
    expect(r.out).toMatch(/minimax\s+skipped/);
    expect(r.out).toMatch(/skills\s+skipped/);
  });

  run("one failing harness does not stop the others and sets exit 1", () => {
    const s = sandbox({ claude: 3 });
    const r = s.open("--yes");
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/claude\s+failed \(exit 3\)/);
    expect(s.calls()).not.toContain("claude plugin install pstack@pstack-multiharness");
    expect(s.calls()).toContain("pi install git:github.com/kong109/pstack-multiharness");
    expect(existsSync(join(s.minimax, "plugins", "pstack", ".claude-plugin", "plugin.json"))).toBe(true);
  });

  run("--only installs just the named harnesses", () => {
    const s = sandbox();
    const r = s.open("--only", "pi");
    expect(r.code).toBe(0);
    expect(s.calls()).toEqual(["pi install git:github.com/kong109/pstack-multiharness"]);
    expect(existsSync(s.staged)).toBe(false);
  });

  run("--dry-run prints the steps and writes nothing", () => {
    const s = sandbox();
    const launcherDest = join(s.home, ".local", "bin", onWindows ? "lane.cmd" : "lane");
    const r = s.open("--yes", "--dry-run");
    expect(r.code).toBe(0);
    expect(r.out).toContain("claude plugin install pstack@pstack-multiharness");
    expect(r.out).toContain(`muse plugins install ${s.staged}`);
    expect(r.out).toContain(`install the pinned lane release at ${launcherDest} when needed`);
    expect(s.calls()).toEqual([]);
    expect(readdirSync(s.home)).toEqual([]);
    expect(readdirSync(s.xdg)).toEqual([]);
    expect(existsSync(s.minimax)).toBe(false);
    expect(existsSync(launcherDest)).toBe(false);

    const kimiOnly = s.open("--only", "kimi", "--dry-run");
    expect(kimiOnly.code).toBe(0);
    expect(kimiOnly.out).toContain(`install the pinned lane release at ${launcherDest} when needed`);
    expect(readdirSync(s.home)).toEqual([]);
    expect(existsSync(launcherDest)).toBe(false);
  });

  run("installs into the CLI's home and reuses its launcher off PATH", () => {
    const s = laneSandbox();
    try {
      const first = s.open("--only", "pi");
      expect(first.code).toBe(0);
      expect(first.out).toContain(`lane ${laneTag}: installed at ${s.launcher}`);
      const content = readFileSync(s.launcher);
      const modified = statSync(s.launcher).mtimeMs;
      expect(content.toString()).toContain(`lane ${laneTag.slice(1)} (fixture.mjs)`);
      const second = s.open("--only", "pi");
      expect(second.code).toBe(0);
      expect(second.out).toContain(`lane ${laneTag}: already installed at ${s.launcher}`);
      expect(s.downloads()).toEqual([s.env.LANE_FIXTURE_URL]);
      expect(readFileSync(s.launcher)).toEqual(content);
      expect(statSync(s.launcher).mtimeMs).toBe(modified);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  run("keeps an existing bundled lane working after a failed upgrade and drops it after a successful retry", () => {
    const s = laneSandbox({ downloadFails: true });
    try {
      const { entry, runner } = seedBundledLane(s);
      const prior = spawnSync(nodePath(), [runner, "--version"], { env: s.env, encoding: "utf8" });
      expect(prior.status).toBe(0);
      const first = s.open("--only", "skills");
      expect(first.code).toBe(0);
      expect(first.out).toContain("installer download returned HTTP 404");
      expect(first.out).toMatch(/Summary\r?\n\s+skills\s+ok/);
      expect(existsSync(join(s.staged, "skills", "lane", "release-tag"))).toBe(true);
      const retained = spawnSync(nodePath(), [runner, "--version"], { env: s.env, encoding: "utf8" });
      expect({ status: retained.status, stdout: retained.stdout, stderr: retained.stderr }).toEqual({
        status: 0, stdout: prior.stdout, stderr: "",
      });

      s.env.LANE_FIXTURE_INSTALLER = s.installer;
      const second = s.open("--only", "skills");
      expect(second.code).toBe(0);
      expect(second.out).toContain(`lane ${laneTag}: installed at ${s.launcher}`);
      expect(existsSync(entry)).toBe(false);
      expect(s.downloads()).toEqual([s.env.LANE_FIXTURE_URL, s.env.LANE_FIXTURE_URL]);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  run("upgrades the managed lane when PATH and the home use different names for the same directory", () => {
    const s = laneSandbox();
    try {
      const homeLink = join(s.root, "linked-home");
      symlinkSync(s.home, homeLink, onWindows ? "junction" : "dir");
      s.env[onWindows ? "USERPROFILE" : "HOME"] = homeLink;
      s.env.PATH = [dirname(s.launcher), s.env.PATH].join(delimiter);
      writeLaneLauncher(s.launcher, "v0.0.0", { managed: true });
      const result = s.open("--only", "pi");
      expect(result.code).toBe(0);
      expect(result.out).toContain(`lane ${laneTag}: installed at ${join(homeLink, ".local", "bin", laneFilename)}`);
      expect(s.downloads()).toEqual([s.env.LANE_FIXTURE_URL]);
      expect(readFileSync(s.launcher, "utf8")).toContain(`lane ${laneTag.slice(1)} (fixture.mjs)`);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  run("replaces an older plugin-managed lane launcher", () => {
    const s = laneSandbox();
    try {
      writeLaneLauncher(s.launcher, "v0.0.0", { managed: true });
      const result = s.open("--only", "pi");
      expect(result.code).toBe(0);
      expect(s.downloads()).toEqual([s.env.LANE_FIXTURE_URL]);
      expect(readFileSync(s.launcher, "utf8")).toContain(`lane ${laneTag.slice(1)} (fixture.mjs)`);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  run("keeps a plugin-managed lane release newer than the pin", () => {
    const s = laneSandbox();
    try {
      const tag = "v10.0.0";
      writeLaneLauncher(s.launcher, tag, { managed: true });
      s.env.PATH = [dirname(s.launcher), s.env.PATH].join(delimiter);
      const content = readFileSync(s.launcher);
      const result = s.open("--only", "skills");
      expect(result.code).toBe(0);
      const output = onWindows ? result.out.replace(/\.cmd$/gim, ".cmd") : result.out;
      expect(output).toContain(`lane ${tag}: already installed at ${s.launcher}`);
      expect(readFileSync(s.launcher)).toEqual(content);
      expect(s.downloads()).toEqual([]);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  run("keeps an unmanaged lane launcher with one message and no download", () => {
    const s = laneSandbox();
    try {
      writeLaneLauncher(s.launcher, "v0.0.0");
      const content = readFileSync(s.launcher);
      const result = s.open("--only", "pi");
      expect(result.code).toBe(0);
      expect(result.out.split(/\r?\n/).filter((line) => line.includes("launcher"))).toEqual([
        `  lane: kept unmanaged launcher at ${s.launcher}`,
      ]);
      expect(s.downloads()).toEqual([]);
      expect(readFileSync(s.launcher)).toEqual(content);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  run("reports a failed lane download and still reports the successful harness install", () => {
    const s = laneSandbox({ downloadFails: true });
    try {
      const result = s.open("--only", "pi");
      expect(result.code).toBe(0);
      expect(result.out).toContain("lane installation failed (installer download returned HTTP 404)");
      expect(result.out).toContain("Run by hand:");
      expect(result.out).toContain(s.env.LANE_FIXTURE_URL);
      expect(result.out).toMatch(/Summary\r?\n\s+pi\s+ok/);
      expect(s.downloads()).toEqual([s.env.LANE_FIXTURE_URL]);
      expect(existsSync(s.launcher)).toBe(false);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  run("no terminal and no flags exits 2 with usage", () => {
    const s = sandbox();
    const r = s.open();
    expect(r.code).toBe(2);
    expect(r.err).toContain("Usage: open-pstack");
    expect(s.calls()).toEqual([]);
  });

  run("an empty --only= exits 2", () => {
    const s = sandbox();
    const r = s.open("--only=");
    expect(r.code).toBe(2);
    expect(r.err).toContain("--only needs a comma list of ids");
    expect(s.calls()).toEqual([]);
  });

  run("a comma-only or whitespace --only value exits 2", () => {
    for (const value of [",,,", "   "]) {
      const s = sandbox();
      const r = s.open("--only", value);
      expect(r.code).toBe(2);
      expect(r.err).toContain("--only needs a comma list of ids");
      expect(s.calls()).toEqual([]);
    }
  });

  run("staging replaces a broken symlink at the destination", () => {
    const s = sandbox();
    mkdirSync(dirname(s.staged), { recursive: true });
    symlinkSync(join(s.root, "missing-target"), s.staged);
    const r = s.open("--only", "skills");
    expect(r.code).toBe(0);
    expect(existsSync(join(s.staged, "skills", "poteto-mode", "SKILL.md"))).toBe(true);
    expect(readdirSync(dirname(s.staged))).toEqual(["pstack"]);
  });

  test.skipIf(onWindows)("MiniMax retries an interrupted copy and preserves the finished installation", () => {
    const s = sandbox();
    const source = join(s.root, "source");
    mkdirSync(source);
    const entry = join(source, "example");
    expect(spawnSync("mkfifo", [entry]).status).toBe(0);
    const [step] = HARNESSES.find((h) => h.id === "minimax").steps({ pluginDir: source, home: s.home, env: { MINIMAX_DATA_DIR: s.minimax } });
    const destination = step.to;
    expect(execute(step, {}).ok).toBe(false);
    expect(readdirSync(dirname(destination))).toEqual([]);

    rmSync(entry);
    writeFileSync(entry, "complete");
    expect(execute(step, {})).toEqual({ ok: true });
    expect(readFileSync(join(destination, "example"), "utf8")).toBe("complete");
    writeFileSync(join(destination, "example"), "user edit");
    expect(execute(step, {})).toMatchObject({ ok: true, skipped: true });
    expect(readFileSync(join(destination, "example"), "utf8")).toBe("user edit");
  });

  run("--only vibe installs under VIBE_HOME when the CLI is given one", () => {
    const vibeHome = join(tmpdir(), `open-pstack-vibe-home-${process.pid}`);
    const s = sandbox({}, { VIBE_HOME: vibeHome });
    const r = s.open("--only", "vibe");
    expect(r.code).toBe(0);
    expect(existsSync(join(vibeHome, "plugins", "pstack", "plugin.json"))).toBe(true);
    expect(existsSync(join(s.home, ".vibe"))).toBe(false);
    rmSync(vibeHome, { recursive: true, force: true });
  });

  // Vibe expands a leading ~ in VIBE_HOME and resolves any other relative value
  // against its own working directory, which the installer cannot know, so it
  // installs under ~/.vibe and says so.
  run("--only vibe expands ~ in VIBE_HOME and warns when it ignores a relative one", () => {
    const absolute = join(tmpdir(), "vibe-home");
    for (const [value, home, warned] of [
      ["relative/vibe", ".vibe", true],
      ["~/vibe", "vibe", false],
      ["~/.vibe", ".vibe", false],
      ["", ".vibe", false],
      [absolute, null, false],
    ]) {
      const s = sandbox({}, { VIBE_HOME: value });
      const r = s.open("--only", "vibe", "--dry-run");
      expect(r.code).toBe(0);
      expect(r.out).toContain(`-> ${join(home === null ? absolute : join(s.home, home), "plugins", "pstack")}\n`);
      expect(r.out.includes("warning:")).toBe(warned);
      if (warned) expect(r.out).toContain(`warning: VIBE_HOME "${value}" is not an absolute path`);
    }
  });

  // A run whose renames both failed keeps the old copy in its staging folder,
  // since that copy is the only one left, so a failed run removes nothing. A
  // run still copying keeps its folder, and so does another destination.
  run("a successful staging run removes only the staging folders earlier runs of the same destination left", () => {
    const s = sandbox();
    const source = join(s.root, "source");
    mkdirSync(source);
    writeFileSync(join(source, "plugin.json"), "{}");
    const parent = join(s.root, "plugins");
    const dest = join(parent, "pstack");
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    const live = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
    try {
      const kept = join(parent, `.pstack-stage-${dead}-pstack-kept01`, "old");
      const stays = [`.pstack-stage-${live.pid}-pstack-live01`, `.pstack-stage-${dead}-pstack-agy-other1`, "other-plugin"];
      for (const dir of [kept, join(parent, ".pstack-stage-legacy", "new"), ...stays.map((name) => join(parent, name, "new"))]) {
        mkdirSync(dir, { recursive: true });
      }
      const step = { kind: "stage", from: source, to: dest };
      expect(execute({ ...step, from: join(s.root, "missing") }, {}).ok).toBe(false);
      expect(existsSync(kept)).toBe(true);
      expect(execute(step, {})).toEqual({ ok: true });
      expect(readdirSync(parent).sort()).toEqual([...stays, "pstack"].sort());
    } finally {
      live.kill();
    }
  });

  // A staging folder that cannot be removed must not fail the install.
  test.skipIf(onWindows || process.getuid?.() === 0)("a staging folder it cannot remove is reported and the install goes on", () => {
    const vibeHome = join(tmpdir(), `open-pstack-locked-vibe-${process.pid}`);
    const s = sandbox({}, { VIBE_HOME: vibeHome });
    const locked = [join(s.xdg, "open-pstack"), join(vibeHome, "plugins")].map((parent) => join(parent, ".pstack-stage-locked", "new"));
    for (const dir of locked) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "plugin.json"), "{}");
      chmodSync(dir, 0o555);
    }
    try {
      const r = s.open("--only", "vibe");
      expect(r.code).toBe(0);
      for (const dir of locked) expect(r.out).toContain(`could not remove ${dirname(dir)}`);
      expect(existsSync(join(vibeHome, "plugins", "pstack", "plugin.json"))).toBe(true);
    } finally {
      for (const dir of locked) chmodSync(dir, 0o755);
      rmSync(vibeHome, { recursive: true, force: true });
    }
  });

  // Vibe loads every directory in its plugins folder and drops all plugins that
  // share a name, so a copy left by an interrupted run must not look like one.
  test.skipIf(onWindows)("a killed staging run leaves nothing that holds a manifest, and the next run removes it", () => {
    const s = sandbox();
    const source = join(s.root, "source");
    mkdirSync(join(source, ".claude-plugin"), { recursive: true });
    writeFileSync(join(source, ".claude-plugin", "plugin.json"), "{}");
    writeFileSync(join(source, "plugin.json"), "{}");
    const dest = join(s.root, "plugins", "pstack");
    // The add list yields once, so the kill lands after the whole tree is copied.
    const script = `
      import { stagePlugin } from ${JSON.stringify(join(repoRoot, "installer/lib/bundle.mjs"))};
      const add = { *[Symbol.iterator]() { yield { from: "plugin.json", to: "native.json" }; process.kill(process.pid, "SIGKILL"); } };
      stagePlugin(${JSON.stringify(source)}, ${JSON.stringify(dest)}, { add });
    `;
    const r = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });
    expect(r.signal).toBe("SIGKILL");
    const parent = dirname(dest);
    const leftovers = readdirSync(parent);
    expect(leftovers.length).toBeGreaterThan(0);
    for (const entry of leftovers) {
      expect(existsSync(join(parent, entry, "plugin.json"))).toBe(false);
      expect(existsSync(join(parent, entry, ".claude-plugin"))).toBe(false);
    }
    expect(execute({ kind: "stage", from: source, to: dest }, {})).toEqual({ ok: true });
    expect(readdirSync(parent)).toEqual(["pstack"]);
  });

  run("a staging failure exits 1 and leaves no partial copy", () => {
    const s = sandbox();
    writeFileSync(join(s.xdg, "open-pstack"), "a file where the data dir should be");
    const r = s.open("--only", "skills");
    expect(r.code).toBe(1);
    expect(r.err).toContain("Could not stage the plugin");
    expect(existsSync(join(s.home, ".agents"))).toBe(false);
  });

  run("an unknown harness id exits 2", () => {
    const r = sandbox().open("--only", "nope");
    expect(r.code).toBe(2);
    expect(r.err).toContain("unknown harness id: nope");
  });

  run("stages the plugin when installed under node_modules", () => {
    const s = sandbox();
    const pkg = join(s.root, "node_modules", "open-pstack");
    mkdirSync(pkg, { recursive: true });
    for (const name of ["bin", "lib", "package.json"]) {
      cpSync(join(repoRoot, "installer", name), join(pkg, name), { recursive: true });
    }
    cpSync(join(repoRoot, "plugins/pstack"), join(pkg, "plugin"), {
      recursive: true,
      filter: (src) => !src.split(sep).includes("node_modules"),
    });
    const r = spawnSync(nodePath(), [join(pkg, "bin/open-pstack.mjs"), "--only", "skills"], {
      env: s.env,
      encoding: "utf8",
    });
    expect(r.status).toBe(0);
    expect(existsSync(join(s.staged, "skills", "poteto-mode", "SKILL.md"))).toBe(true);
    expect(realpathSync(join(s.home, ".agents", "skills", "poteto-mode"))).toBe(
      realpathSync(join(s.staged, "skills", "poteto-mode")),
    );
  });

  // Homebrew builds from the GitHub tag tarball, which keeps git's file mode;
  // npm sets the bit itself, so only this catches a 644 bin.
  test("the bin is committed executable", () => {
    const r = spawnSync("git", ["-C", repoRoot, "ls-files", "-s", "installer/bin/open-pstack.mjs"], {
      encoding: "utf8",
    });
    expect(r.stdout.split(" ")[0]).toBe("100755");
  });

  // npm pack runs prepack, which stages the plugin and the repository's notices
  // into installer/. A relative link in a shipped Markdown file must land on a
  // file the tarball carries, so NOTICE.md's links to other repository files
  // point at the release's tag instead. The same test executes the packed CLI
  // against throwaway homes for Vibe and Antigravity and checks the final
  // installed artifacts directly. The staged copies are removed after, or the
  // CLI tests in later runs would load installer/plugin instead of the source.
  test("the npm tarball resolves every Markdown link and installs Vibe and Antigravity end to end", () => {
    const installer = join(repoRoot, "installer");
    const tarball = mkdtempSync(join(tmpdir(), "open-pstack-tarball-"));
    const npmCache = mkdtempSync(join(tmpdir(), "open-pstack-npm-cache-"));
    try {
      const packEnv = { ...process.env, npm_config_cache: npmCache };
      const pack = onWindows
        ? spawnSync("npm pack --dry-run --json --ignore-scripts=false", { cwd: installer, env: packEnv, encoding: "utf8", shell: true })
        : spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts=false"], { cwd: installer, env: packEnv, encoding: "utf8" });
      expect({ status: pack.status, err: pack.status === 0 ? "" : (pack.error?.message ?? pack.stderr) }).toEqual({ status: 0, err: "" });
      const [{ version, files }] = JSON.parse(pack.stdout);
      for (const { path } of files) {
        mkdirSync(dirname(join(tarball, path)), { recursive: true });
        cpSync(join(installer, path), join(tarball, path));
      }
      let problems = null;
      try {
        validateSkillsTree(tarball);
      } catch (error) {
        problems = error.message;
      }
      expect(problems).toBeNull();
      expect(readFileSync(join(tarball, "NOTICE.md"), "utf8")).toContain(
        `](https://github.com/kong109/pstack-multiharness/blob/v${version}/CHANGES.md)`,
      );
      // Code spans are not links, so the link rewrite leaves them. They name
      // repository paths, including ones outside plugin/, and the staged copy
      // says so on its first line. The repository's own notices stay as written.
      const pathNote = `Backticked paths are repository paths at [this release](https://github.com/kong109/pstack-multiharness/tree/v${version}). This package holds \`plugins/pstack/\` as \`plugin/\`.`;
      const notice = readFileSync(join(tarball, "NOTICE.md"), "utf8");
      const skillsNotice = readFileSync(join(tarball, "NOTICE-skills.md"), "utf8");
      expect(notice.startsWith(`${pathNote}\n`)).toBe(true);
      expect(skillsNotice.startsWith(`${pathNote}\n`)).toBe(true);
      expect(notice).toContain("`plugins/pstack/.codex-plugin/plugin.json`");
      expect(notice).toContain("`.agents/plugins/marketplace.json`");
      expect(skillsNotice).toContain("`tools/forks.json`");
      expect(readFileSync(join(repoRoot, "NOTICE.md"), "utf8").includes(pathNote)).toBe(false);
      expect(readFileSync(join(repoRoot, "NOTICE-skills.md"), "utf8").includes(pathNote)).toBe(false);

      // Run the actual packed CLI into throwaway homes for Vibe (tilde VIBE_HOME,
      // rerun convergence, relative fallback) and Antigravity (agents excluded).
      const packedCli = join(tarball, "bin", "open-pstack.mjs");
      const runPacked = (extraEnv, ...args) => {
        const s = sandbox({}, extraEnv);
        const r = spawnSync(nodePath(), [packedCli, ...args], {
          env: userEnv(s.home, {
            PATH: [join(s.root, "b in&"), dirname(nodePath())].join(delimiter),
            XDG_DATA_HOME: s.xdg,
            MINIMAX_DATA_DIR: s.minimax,
            ...extraEnv,
          }),
          encoding: "utf8",
          input: "",
        });
        return { s, code: r.status, out: r.stdout, err: r.stderr };
      };

      const expectedAgents = readdirSync(join(repoRoot, "plugins/pstack/agents"))
        .filter((file) => file.endsWith(".md"))
        .map((file) => file.replace(/\.md$/, ".toml"))
        .sort();
      const expectedVibeManifest = readFileSync(join(repoRoot, "plugins/pstack/vibe/plugin.json"), "utf8");

      const vibeTilde = runPacked({ VIBE_HOME: "~/example" }, "--only", "vibe", "--authorize-cross-harness");
      for (const file of [".agents/AGENTS.md", ".codex/AGENTS.md", ".claude/CLAUDE.md"]) {
        expect(readFileSync(join(vibeTilde.s.home, file), "utf8")).toContain("BEGIN PSTACK CROSS-HARNESS AUTHORIZATION");
      }
      expect({ code: vibeTilde.code, err: vibeTilde.err }).toEqual({ code: 0, err: "" });
      const vibeDest = join(vibeTilde.s.home, "example", "plugins", "pstack");
      expect(readFileSync(join(vibeDest, "plugin.json"), "utf8")).toBe(expectedVibeManifest);
      expect(existsSync(join(vibeDest, "ai.mistral.vibe", "hooks.toml"))).toBe(true);
      expect(readdirSync(join(vibeDest, "ai.mistral.vibe", "agents")).sort()).toEqual(expectedAgents);
      expect(existsSync(join(vibeDest, "skills", "poteto-mode", "SKILL.md"))).toBe(true);
      expect(existsSync(join(vibeDest, "hooks", "session-start.sh"))).toBe(true);
      expect(existsSync(join(vibeDest, "hooks", "session-start.ps1"))).toBe(true);
      // Rerun converges without nesting pstack/pstack.
      const vibeRerun = spawnSync(nodePath(), [packedCli, "--only", "vibe"], {
        env: userEnv(vibeTilde.s.home, {
          PATH: [join(vibeTilde.s.root, "b in&"), dirname(nodePath())].join(delimiter),
          XDG_DATA_HOME: vibeTilde.s.xdg,
          VIBE_HOME: "~/example",
        }),
        encoding: "utf8",
        input: "",
      });
      expect({ code: vibeRerun.status, err: vibeRerun.stderr }).toEqual({ code: 0, err: "" });
      expect(existsSync(join(vibeDest, "pstack"))).toBe(false);
      expect(readFileSync(join(vibeDest, "plugin.json"), "utf8")).toBe(expectedVibeManifest);

      const vibeRelative = runPacked({ VIBE_HOME: "relative/vibe" }, "--only", "vibe");
      expect({ code: vibeRelative.code, err: vibeRelative.err }).toEqual({ code: 0, err: "" });
      expect(vibeRelative.out).toContain('warning: VIBE_HOME "relative/vibe" is not an absolute path');
      expect(existsSync(join(vibeRelative.s.home, ".vibe", "plugins", "pstack", "plugin.json"))).toBe(true);
      expect(existsSync(join(vibeRelative.s.home, "relative"))).toBe(false);

      const agyPacked = runPacked({}, "--only", "agy");
      expect({ code: agyPacked.code, err: agyPacked.err }).toEqual({ code: 0, err: "" });
      const agyDest = `${agyPacked.s.staged}-agy`;
      expect(agyPacked.s.argvs()).toEqual([["agy", "plugin", "install", agyDest]]);
      expect(existsSync(join(agyDest, "agents"))).toBe(false);
      expect(existsSync(join(agyDest, ".antigravity-plugin", "plugin.json"))).toBe(true);
      expect(existsSync(join(agyDest, "hooks.json"))).toBe(true);
      expect(existsSync(join(agyDest, "skills", "principle-laziness-protocol", "agents", "openai.yaml"))).toBe(true);
    } finally {
      rmSync(tarball, { recursive: true, force: true });
      rmSync(npmCache, { recursive: true, force: true });
      for (const staged of ["plugin", "LICENSE", "LICENSE-cursor-team-kit", "LICENSE-thermos", "NOTICE.md", "NOTICE-skills.md"])
        rmSync(join(installer, staged), { recursive: true, force: true });
    }
  }, 60000);

  run("--version prints the repo version", () => {
    const version = readFileSync(join(repoRoot, "VERSION"), "utf8").trim();
    expect(sandbox().open("--version").out.trim()).toBe(version);
  });
});
