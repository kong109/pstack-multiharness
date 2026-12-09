import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { main } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import { DEFAULT_GLOBAL_CONFIG } from "../plugins/pstack/skills/lane/scripts/lib/commands/config.mjs";
import { EXAMPLE_PROJECT_CONFIG, loadConfig } from "../plugins/pstack/skills/lane/scripts/lib/config.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { parseYaml } from "../plugins/pstack/skills/lane/scripts/lib/yaml.mjs";

const LANE_CLI = fileURLToPath(
  new URL("../plugins/pstack/skills/lane/scripts/lane.mjs", import.meta.url),
);

/** @type {string[]} */
const tempDirs = [];

async function makeTempDir(prefix = "lane-config-") {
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
 * @param {string} home
 * @param {Record<string, string>} [env]
 * @param {Partial<import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Context>} [overrides]
 */
function makeContext(cwd, home, env = {}, overrides = {}) {
  const streams = captureStreams();
  const driver = createTestDriver();
  const ctx = defaultContext({
    cwd,
    home,
    env,
    stdout: streams.stdout,
    stderr: streams.stderr,
    driverFor: async () => driver,
    ...overrides,
  });
  return { ctx, streams, driver };
}

describe("lane config path", () => {
  test("prints default config.yaml path when no user config file exists", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const { ctx, streams } = makeContext(root, home, {});

    const code = await main(["config", "path"], ctx);
    expect(code).toBe(0);
    expect(streams.out()).toBe(`${join(home, ".config", "lane", "config.yaml")}\n`);
    expect(streams.err()).toBe("");
  });

  test("prefers existing config.yml when config.yaml is absent", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const cfgDir = join(home, ".config", "lane");
    await mkdir(cfgDir, { recursive: true });
    const ymlPath = join(cfgDir, "config.yml");
    await writeFile(ymlPath, "agent: claude\n", "utf8");

    const { ctx, streams } = makeContext(root, home, {});
    const code = await main(["config", "path"], ctx);
    expect(code).toBe(0);
    expect(streams.out()).toBe(`${ymlPath}\n`);
  });

  test("prefers config.yaml over config.yml when both exist", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const cfgDir = join(home, ".config", "lane");
    await mkdir(cfgDir, { recursive: true });
    const yamlPath = join(cfgDir, "config.yaml");
    const ymlPath = join(cfgDir, "config.yml");
    await writeFile(yamlPath, "agent: claude\n", "utf8");
    await writeFile(ymlPath, "agent: codex\n", "utf8");

    const { ctx, streams } = makeContext(root, home, {});
    const code = await main(["config", "path"], ctx);
    expect(code).toBe(0);
    expect(streams.out()).toBe(`${yamlPath}\n`);
  });

  test("respects absolute XDG_CONFIG_HOME and ignores relative XDG_CONFIG_HOME", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const xdgDir = join(root, "xdg");

    const absRun = makeContext(root, home, { XDG_CONFIG_HOME: xdgDir });
    expect(await main(["config", "path"], absRun.ctx)).toBe(0);
    expect(absRun.streams.out()).toBe(`${join(xdgDir, "lane", "config.yaml")}\n`);

    const relRun = makeContext(root, home, { XDG_CONFIG_HOME: "relative/config" });
    expect(await main(["config", "path"], relRun.ctx)).toBe(0);
    expect(relRun.streams.out()).toBe(`${join(home, ".config", "lane", "config.yaml")}\n`);
  });
});

describe("lane config reference", () => {
  test("prints EXAMPLE_PROJECT_CONFIG verbatim as valid YAML and exits 0", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const { ctx, streams } = makeContext(root, home, {});

    const code = await main(["config", "reference"], ctx);
    expect(code).toBe(0);
    expect(streams.out()).toBe(EXAMPLE_PROJECT_CONFIG);
    expect(streams.err()).toBe("");
    expect(() => parseYaml(streams.out())).not.toThrow();
  });
});

describe("lane config edit", () => {
  test("creates missing parent dir and config.yaml, prints Created, and runs multi-word editor", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const editorScript = join(root, "fake-editor.mjs");
    await writeFile(
      editorScript,
      [
        'import { appendFileSync, writeFileSync } from "node:fs";',
        'const args = process.argv.slice(2);',
        'const target = args[args.length - 1];',
        'writeFileSync("editor-args.json", JSON.stringify(args));',
        'appendFileSync(target, "\\n# edited-by-test\\n");',
      ].join("\n"),
      "utf8",
    );

    const { ctx, streams } = makeContext(root, home, {
      VISUAL: `${process.execPath} ./fake-editor.mjs --wait --flag`,
    });

    const expectedPath = join(home, ".config", "lane", "config.yaml");
    const code = await main(["config", "edit"], ctx);
    expect(code).toBe(0);
    expect(streams.out()).toBe(`Created ${expectedPath}\n`);
    expect(streams.err()).toBe("");

    const recordedArgs = JSON.parse(await readFile(join(root, "editor-args.json"), "utf8"));
    expect(recordedArgs).toEqual(["--wait", "--flag", expectedPath]);

    const onDisk = await readFile(expectedPath, "utf8");
    expect(onDisk.startsWith(DEFAULT_GLOBAL_CONFIG)).toBe(true);
    expect(onDisk).toContain("# edited-by-test");
  });

  test("does not overwrite existing config.yaml or config.yml and does not print Created", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const cfgDir = join(home, ".config", "lane");
    await mkdir(cfgDir, { recursive: true });

    const ymlPath = join(cfgDir, "config.yml");
    await writeFile(ymlPath, "agent: codex\n", "utf8");

    /** @type {string[][]} */
    const calls = [];
    const base = defaultContext({ cwd: root, home, env: { EDITOR: "custom-ed" } });
    const ymlRun = makeContext(root, home, { EDITOR: "custom-ed" }, {
      local: {
        ...base.local,
        async exec(argv) {
          calls.push(argv);
          return { code: 0, stdout: "", stderr: "" };
        },
      },
    });

    expect(await main(["config", "edit"], ymlRun.ctx)).toBe(0);
    expect(ymlRun.streams.out()).toBe("");
    expect(calls).toEqual([["custom-ed", ymlPath]]);
    expect(await readFile(ymlPath, "utf8")).toBe("agent: codex\n");

    const yamlPath = join(cfgDir, "config.yaml");
    await writeFile(yamlPath, "mode: window\n", "utf8");
    calls.length = 0;

    const yamlRun = makeContext(root, home, { EDITOR: "custom-ed" }, {
      local: {
        ...base.local,
        async exec(argv) {
          calls.push(argv);
          return { code: 0, stdout: "", stderr: "" };
        },
      },
    });

    expect(await main(["config", "edit"], yamlRun.ctx)).toBe(0);
    expect(yamlRun.streams.out()).toBe("");
    expect(calls).toEqual([["custom-ed", yamlPath]]);
    expect(await readFile(yamlPath, "utf8")).toBe("mode: window\n");
  });

  test("resolves editor precedence: VISUAL over EDITOR over vi default", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const cfgDir = join(home, ".config", "lane");
    await mkdir(cfgDir, { recursive: true });
    const yamlPath = join(cfgDir, "config.yaml");
    await writeFile(yamlPath, "# existing\n", "utf8");

    /** @type {Array<{ env: Record<string, string>, expected: string[] }>} */
    const cases = [
      { env: { VISUAL: "vis --wait", EDITOR: "ed" }, expected: ["vis", "--wait", yamlPath] },
      { env: { EDITOR: "ed -f" }, expected: ["ed", "-f", yamlPath] },
      { env: {}, expected: ["vi", yamlPath] },
    ];

    for (const item of cases) {
      /** @type {string[][]} */
      const calls = [];
      const base = defaultContext({ cwd: root, home, env: item.env });
      const { ctx, streams } = makeContext(root, home, item.env, {
        local: {
          ...base.local,
          async exec(argv) {
            calls.push(argv);
            return { code: 0, stdout: "", stderr: "" };
          },
        },
      });
      const code = await main(["config", "edit"], ctx);
      expect(code).toBe(0);
      expect(streams.err()).toBe("");
      expect(calls).toEqual([item.expected]);
    }
  });

  test("fails with exit 1 when VISUAL is empty or whitespace-only even if EDITOR is set", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const cfgDir = join(home, ".config", "lane");
    await mkdir(cfgDir, { recursive: true });
    await writeFile(join(cfgDir, "config.yaml"), "# existing\n", "utf8");

    for (const val of ["", "   \t  "]) {
      const { ctx, streams } = makeContext(root, home, { VISUAL: val, EDITOR: "true" });
      const code = await main(["config", "edit"], ctx);
      expect(code).toBe(1);
      expect(streams.err()).toContain("Editor variable is empty");
    }
  });

  test("fails with exit 1 when editor exits with non-zero status", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const failScript = join(root, "fail-editor.mjs");
    await writeFile(failScript, "process.exit(3);\n", "utf8");

    const { ctx, streams } = makeContext(root, home, {
      EDITOR: `${process.execPath} ./fail-editor.mjs`,
    });

    const code = await main(["config", "edit"], ctx);
    expect(code).toBe(1);
    expect(streams.err()).toContain("exited with non-zero status");
  });

  test("fails with exit 1 when editor binary does not exist", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");

    const { ctx, streams } = makeContext(root, home, {
      EDITOR: "nonexistent-lane-editor-binary-xyz",
    });

    const code = await main(["config", "edit"], ctx);
    expect(code).toBe(1);
    expect(streams.err()).toContain("Failed to open editor");
  });

  test("DEFAULT_GLOBAL_CONFIG parses cleanly with parseYaml and loadConfig", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const cfgDir = join(home, ".config", "lane");
    await mkdir(cfgDir, { recursive: true });
    await writeFile(join(cfgDir, "config.yaml"), DEFAULT_GLOBAL_CONFIG, "utf8");

    expect(() => parseYaml(DEFAULT_GLOBAL_CONFIG)).not.toThrow();
    expect(DEFAULT_GLOBAL_CONFIG).not.toContain("sandbox");
    expect(DEFAULT_GLOBAL_CONFIG).toContain(".lane.yaml");

    const { ctx } = makeContext(root, home, {});
    const loaded = await loadConfig(ctx.local, { configDir: cfgDir, cwd: root });
    expect(loaded.agent).toBe("claude");
    expect(loaded.layout.mode).toBe("session");
  });

  test("splits editor command on Unicode White_Space (e.g. U+0085)", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const cfgDir = join(home, ".config", "lane");
    await mkdir(cfgDir, { recursive: true });
    const yamlPath = join(cfgDir, "config.yaml");
    await writeFile(yamlPath, "# existing\n", "utf8");

    /** @type {string[][]} */
    const calls = [];
    const env = { VISUAL: "vis\u0085--wait\u0085-f" };
    const base = defaultContext({ cwd: root, home, env });
    const { ctx, streams } = makeContext(root, home, env, {
      local: {
        ...base.local,
        async exec(argv) {
          calls.push(argv);
          return { code: 0, stdout: "", stderr: "" };
        },
      },
    });

    expect(await main(["config", "edit"], ctx)).toBe(0);
    expect(streams.err()).toBe("");
    expect(calls).toEqual([["vis", "--wait", "-f", yamlPath]]);
  });

  test("forwards editor stdout and stderr on custom streams for both zero and non-zero exits", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const cfgDir = join(home, ".config", "lane");
    await mkdir(cfgDir, { recursive: true });
    await writeFile(join(cfgDir, "config.yaml"), "# existing\n", "utf8");

    const base = defaultContext({ cwd: root, home, env: { EDITOR: "custom-ed" } });

    const okRun = makeContext(root, home, { EDITOR: "custom-ed" }, {
      local: {
        ...base.local,
        async exec() {
          return { code: 0, stdout: "editor-out-ok\n", stderr: "editor-err-ok\n" };
        },
      },
    });
    expect(await main(["config", "edit"], okRun.ctx)).toBe(0);
    expect(okRun.streams.out()).toBe("editor-out-ok\n");
    expect(okRun.streams.err()).toBe("editor-err-ok\n");

    const failRun = makeContext(root, home, { EDITOR: "custom-ed" }, {
      local: {
        ...base.local,
        async exec() {
          return { code: 2, stdout: "editor-out-fail\n", stderr: "editor-err-fail\n" };
        },
      },
    });
    expect(await main(["config", "edit"], failRun.ctx)).toBe(1);
    expect(failRun.streams.out()).toBe("editor-out-fail\n");
    expect(failRun.streams.err()).toContain("editor-err-fail\n");
    expect(failRun.streams.err()).toContain("exited with non-zero status");
  });

  test("detects non-readable existing config.yaml (0o000) and config.yml (0o200) without overwriting", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const cfgDir = join(home, ".config", "lane");
    await mkdir(cfgDir, { recursive: true });

    const ymlPath = join(cfgDir, "config.yml");
    await writeFile(ymlPath, "agent: codex\n", "utf8");
    await chmod(ymlPath, 0o200);
    try {
      const pathRun = makeContext(root, home, {});
      expect(await main(["config", "path"], pathRun.ctx)).toBe(0);
      expect(pathRun.streams.out()).toBe(`${ymlPath}\n`);

      /** @type {string[][]} */
      const calls = [];
      const base = defaultContext({ cwd: root, home, env: { EDITOR: "noop-ed" } });
      const editRun = makeContext(root, home, { EDITOR: "noop-ed" }, {
        local: {
          ...base.local,
          async exec(argv) {
            calls.push(argv);
            return { code: 0, stdout: "", stderr: "" };
          },
        },
      });
      expect(await main(["config", "edit"], editRun.ctx)).toBe(0);
      expect(editRun.streams.out()).toBe("");
      expect(editRun.streams.out()).not.toContain("Created");
      expect(calls).toEqual([["noop-ed", ymlPath]]);
    } finally {
      await chmod(ymlPath, 0o600);
    }
    expect(await readFile(ymlPath, "utf8")).toBe("agent: codex\n");

    const yamlPath = join(cfgDir, "config.yaml");
    await writeFile(yamlPath, "mode: window\n", "utf8");
    await chmod(yamlPath, 0o000);
    try {
      const pathRun = makeContext(root, home, {});
      expect(await main(["config", "path"], pathRun.ctx)).toBe(0);
      expect(pathRun.streams.out()).toBe(`${yamlPath}\n`);

      /** @type {string[][]} */
      const calls = [];
      const base = defaultContext({ cwd: root, home, env: { EDITOR: "noop-ed" } });
      const editRun = makeContext(root, home, { EDITOR: "noop-ed" }, {
        local: {
          ...base.local,
          async exec(argv) {
            calls.push(argv);
            return { code: 0, stdout: "", stderr: "" };
          },
        },
      });
      expect(await main(["config", "edit"], editRun.ctx)).toBe(0);
      expect(editRun.streams.out()).toBe("");
      expect(editRun.streams.out()).not.toContain("Created");
      expect(calls).toEqual([["noop-ed", yamlPath]]);
    } finally {
      await chmod(yamlPath, 0o600);
    }
    expect(await readFile(yamlPath, "utf8")).toBe("mode: window\n");
  });

  test("CLI subprocess inherits stdio so piped stdin and editor stdout/stderr propagate", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const xdgDir = join(root, "xdg");
    const editorScript = join(root, "stdin-editor.mjs");
    await writeFile(
      editorScript,
      [
        'import { readFileSync, writeFileSync } from "node:fs";',
        "const target = process.argv[process.argv.length - 1];",
        'const piped = readFileSync(0, "utf8");',
        'writeFileSync(target, piped, "utf8");',
        'process.stdout.write("SUBPROCESS_EDITOR_STDOUT\\n");',
        'process.stderr.write("SUBPROCESS_EDITOR_STDERR\\n");',
      ].join("\n"),
      "utf8",
    );

    const res = spawnSync("node", [LANE_CLI, "config", "edit"], {
      cwd: root,
      input: "mode: window\n",
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        XDG_CONFIG_HOME: xdgDir,
        VISUAL: `${process.execPath} ${editorScript}`,
      },
    });

    const expectedPath = join(xdgDir, "lane", "config.yaml");
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(`Created ${expectedPath}\n`);
    expect(res.stdout).toContain("SUBPROCESS_EDITOR_STDOUT\n");
    expect(res.stderr).toContain("SUBPROCESS_EDITOR_STDERR\n");
    expect(await readFile(expectedPath, "utf8")).toBe("mode: window\n");
  });

  test("CLI subprocess fails with exit 1 when inherited-stdio editor exits non-zero", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const xdgDir = join(root, "xdg");
    const failScript = join(root, "fail-cli-editor.mjs");
    await writeFile(failScript, "process.exit(4);\n", "utf8");

    const res = spawnSync("node", [LANE_CLI, "config", "edit"], {
      cwd: root,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        XDG_CONFIG_HOME: xdgDir,
        EDITOR: `${process.execPath} ${failScript}`,
      },
    });

    expect(res.status).toBe(1);
    expect(res.stderr).toContain("exited with non-zero status");
  });

  test("CLI subprocess fails with exit 1 when inherited-stdio editor binary is missing", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const xdgDir = join(root, "xdg");

    const res = spawnSync("node", [LANE_CLI, "config", "edit"], {
      cwd: root,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        XDG_CONFIG_HOME: xdgDir,
        EDITOR: "nonexistent-lane-cli-editor-binary-xyz",
      },
    });

    expect(res.status).toBe(1);
    expect(res.stderr).toContain("Failed to open editor");
  });
});

describe("lane config CLI usage and help", () => {
  test("bare `lane config` exits 2 and prints usage to stderr", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const { ctx, streams } = makeContext(root, home, {});

    const code = await main(["config"], ctx);
    expect(code).toBe(2);
    expect(streams.out()).toBe("");
    expect(streams.err()).toContain("Usage: lane config <subcommand>");
    expect(streams.err()).toContain("edit");
    expect(streams.err()).toContain("path");
    expect(streams.err()).toContain("reference");
  });

  test("help flags exit 0 for config and all subcommands", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");

    const invocations = [
      ["config", "--help"],
      ["config", "-h"],
      ["config", "edit", "--help"],
      ["config", "path", "--help"],
      ["config", "reference", "--help"],
    ];

    for (const argv of invocations) {
      const { ctx, streams } = makeContext(root, home, {});
      const code = await main(argv, ctx);
      expect(code).toBe(0);
      expect(streams.out()).toContain("Usage: lane config");
      expect(streams.err()).toBe("");
    }
  });

  test("unknown subcommand, extra positional, and unknown flag exit 2", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");

    const invalidInvocations = [
      ["config", "unknown"],
      ["config", "path", "extra-arg"],
      ["config", "path", "--bogus"],
    ];

    for (const argv of invalidInvocations) {
      const { ctx, streams } = makeContext(root, home, {});
      const code = await main(argv, ctx);
      expect(code).toBe(2);
      expect(streams.err().length).toBeGreaterThan(0);
    }
  });
});
