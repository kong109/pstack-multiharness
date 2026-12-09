import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import { EXAMPLE_PROJECT_CONFIG, loadConfig } from "../plugins/pstack/skills/lane/scripts/lib/config.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "lane-init-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
}

async function runCli(argv, { cwd, configDir }) {
  let stdout = "";
  let stderr = "";
  const driver = createTestDriver();
  const context = defaultContext({
    cwd,
    dirs: {
      config: configDir,
      state: join(configDir, "state"),
    },
    stdout: { write(chunk) { stdout += chunk; } },
    stderr: { write(chunk) { stderr += chunk; } },
    driverFor: async () => driver,
  });
  const code = await main(argv, context);
  return { code, stdout, stderr, context, driver };
}

describe("lane init", () => {
  test("creates .lane.yaml at repo root with EXAMPLE_PROJECT_CONFIG and valid YAML", async () => {
    await withTempDir(async (tmp) => {
      const repoDir = join(tmp, "repo");
      const configDir = join(tmp, "xdg-config", "lane");
      await mkdir(repoDir, { recursive: true });
      initGitRepo(repoDir);

      const { code, stdout, stderr, context, driver } = await runCli(["init"], {
        cwd: repoDir,
        configDir,
      });

      expect(code).toBe(0);
      expect(stderr).toBe("");
      expect(stdout).toBe(
        `✓ Created .lane.yaml\n\nThis file provides project-specific overrides.\nFor global settings, edit ${join(configDir, "config.yaml")}\n`,
      );

      const createdPath = join(repoDir, ".lane.yaml");
      const content = await readFile(createdPath, "utf8");
      expect(content).toBe(EXAMPLE_PROJECT_CONFIG);

      const loaded = await loadConfig(context.local, { configDir, cwd: repoDir });
      expect(loaded.location?.file).toBe(await realpath(createdPath));

      expect(driver.calls.open).toHaveLength(0);
      expect(driver.calls.send).toHaveLength(0);
      expect(driver.calls.close).toHaveLength(0);
    });
  });

  test("writes .lane.yaml at repo root when invoked from a subdirectory", async () => {
    await withTempDir(async (tmp) => {
      const repoDir = join(tmp, "repo");
      const subDir = join(repoDir, "nested", "subdir");
      const configDir = join(tmp, "xdg-config", "lane");
      await mkdir(subDir, { recursive: true });
      initGitRepo(repoDir);

      const { code, stderr } = await runCli(["init"], { cwd: subDir, configDir });

      expect(code).toBe(0);
      expect(stderr).toBe("");
      expect(existsSync(join(repoDir, ".lane.yaml"))).toBe(true);
      expect(existsSync(join(subDir, ".lane.yaml"))).toBe(false);
      expect(await readFile(join(repoDir, ".lane.yaml"), "utf8")).toBe(EXAMPLE_PROJECT_CONFIG);
    });
  });

  test("never overwrites an existing .lane.yaml and preserves its exact bytes", async () => {
    await withTempDir(async (tmp) => {
      const repoDir = join(tmp, "repo");
      const configDir = join(tmp, "xdg-config", "lane");
      await mkdir(repoDir, { recursive: true });
      initGitRepo(repoDir);

      const existingPath = join(repoDir, ".lane.yaml");
      const originalBytes = Buffer.from("# custom config\nmain_branch: develop\n", "utf8");
      await writeFile(existingPath, originalBytes);

      const { code, stdout, stderr } = await runCli(["init"], { cwd: repoDir, configDir });

      expect(code).toBe(1);
      expect(stdout).toBe("");
      expect(stderr).toBe(
        "Error: .lane.yaml already exists. Remove it first if you want to regenerate it.\n",
      );
      expect(await readFile(existingPath)).toEqual(originalBytes);
    });
  });

  test("refuses to overwrite an existing symlink at .lane.yaml", async () => {
    await withTempDir(async (tmp) => {
      const repoDir = join(tmp, "repo");
      const configDir = join(tmp, "xdg-config", "lane");
      await mkdir(repoDir, { recursive: true });
      initGitRepo(repoDir);

      const targetPath = join(tmp, "outside.yaml");
      const linkPath = join(repoDir, ".lane.yaml");
      await symlink(targetPath, linkPath);

      const { code, stderr } = await runCli(["init"], { cwd: repoDir, configDir });

      expect(code).toBe(1);
      expect(stderr).toContain(".lane.yaml already exists");
      expect(existsSync(targetPath)).toBe(false);
    });
  });

  test("never overwrites an existing .lane.yaml when invoked from a subdirectory", async () => {
    await withTempDir(async (tmp) => {
      const repoDir = join(tmp, "repo");
      const subDir = join(repoDir, "packages", "app");
      const configDir = join(tmp, "xdg-config", "lane");
      await mkdir(subDir, { recursive: true });
      initGitRepo(repoDir);

      const existingPath = join(repoDir, ".lane.yaml");
      const original = "# keep me\nagent: codex\n";
      await writeFile(existingPath, original, "utf8");

      const { code, stdout, stderr } = await runCli(["init"], { cwd: subDir, configDir });

      expect(code).toBe(1);
      expect(stdout).toBe("");
      expect(stderr).toContain(".lane.yaml already exists");
      expect(await readFile(existingPath, "utf8")).toBe(original);
      expect(existsSync(join(subDir, ".lane.yaml"))).toBe(false);
    });
  });

  test("falls back to cwd outside a git repo and refuses to overwrite on second run", async () => {
    await withTempDir(async (tmp) => {
      const plainDir = join(tmp, "not-a-repo");
      const configDir = join(tmp, "xdg-config", "lane");
      await mkdir(plainDir, { recursive: true });

      const first = await runCli(["init"], { cwd: plainDir, configDir });
      expect(first.code).toBe(0);
      expect(first.stderr).toBe("");
      const createdPath = join(plainDir, ".lane.yaml");
      expect(await readFile(createdPath, "utf8")).toBe(EXAMPLE_PROJECT_CONFIG);

      const custom = "# user edited\n";
      await writeFile(createdPath, custom, "utf8");

      const second = await runCli(["init"], { cwd: plainDir, configDir });
      expect(second.code).toBe(1);
      expect(second.stdout).toBe("");
      expect(second.stderr).toContain(".lane.yaml already exists");
      expect(await readFile(createdPath, "utf8")).toBe(custom);
    });
  });

  test("fails without writing .lane.yaml when .git/config is corrupt", async () => {
    await withTempDir(async (tmp) => {
      const repoDir = join(tmp, "repo");
      const subDir = join(repoDir, "pkg");
      const configDir = join(tmp, "xdg-config", "lane");
      await mkdir(subDir, { recursive: true });
      initGitRepo(repoDir);
      await writeFile(join(repoDir, ".git", "config"), "[broken\n", "utf8");

      const { code, stdout, stderr } = await runCli(["init"], { cwd: subDir, configDir });

      expect(code).toBe(1);
      expect(stdout).toBe("");
      expect(stderr.length).toBeGreaterThan(0);
      expect(existsSync(join(subDir, ".lane.yaml"))).toBe(false);
      expect(existsSync(join(repoDir, ".lane.yaml"))).toBe(false);
    });
  });

  test("returns exit 2 for unknown flag or unexpected positional argument", async () => {
    await withTempDir(async (tmp) => {
      const repoDir = join(tmp, "repo");
      const configDir = join(tmp, "xdg-config", "lane");
      await mkdir(repoDir, { recursive: true });
      initGitRepo(repoDir);

      const badFlag = await runCli(["init", "--unknown"], { cwd: repoDir, configDir });
      expect(badFlag.code).toBe(2);
      expect(badFlag.stderr).toContain("unknown flag");
      expect(existsSync(join(repoDir, ".lane.yaml"))).toBe(false);

      const badPos = await runCli(["init", "extra"], { cwd: repoDir, configDir });
      expect(badPos.code).toBe(2);
      expect(badPos.stderr).toContain("unexpected argument");
      expect(existsSync(join(repoDir, ".lane.yaml"))).toBe(false);
    });
  });
});
