import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { main } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import { DEFAULT_GLOBAL_CONFIG } from "../plugins/pstack/skills/lane/scripts/lib/commands/config.mjs";
import { EXAMPLE_PROJECT_CONFIG, loadConfig } from "../plugins/pstack/skills/lane/scripts/lib/config.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { parseYaml } from "../plugins/pstack/skills/lane/scripts/lib/yaml.mjs";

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
