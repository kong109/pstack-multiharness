import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  agentSkills,
  loadModels,
  markdownBlocks,
  parseFrontmatter,
  publicSkills,
  slashCommands,
  strayModelSlugs,
} from "../tools/generate.mjs";
import { parseFragment } from "../tools/release.mjs";
import { validateProsePaths, validateSkillsTree } from "../tools/validate-skills.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const SKILLS_DIR = join(REPO_ROOT, "plugins/pstack/skills");
const SKILL_REL_PATH = "plugins/pstack/skills/coordinator/SKILL.md";
const SKILL_PATH = join(REPO_ROOT, SKILL_REL_PATH);
const REFERENCE_PATH = join(REPO_ROOT, "docs/reference.md");
const MUSE_MANIFEST_PATH = join(REPO_ROOT, "plugins/pstack/.muse-plugin/plugin.json");
const FRAGMENT_NAME = "add-coordinator-skill.md";
const FRAGMENT_PATH = join(REPO_ROOT, "changes", FRAGMENT_NAME);

const skillText = readFileSync(SKILL_PATH, "utf8");

function extractShellBlocks(markdown) {
  const lines = markdown.split("\n");
  const blocks = [];
  for (const block of markdownBlocks(lines)) {
    if (block.close === undefined) continue;
    const lang = block.line.replace(/^ {0,3}(?:`{3,}|~{3,})/, "").trim().split(/\s+/)[0]?.toLowerCase();
    if (lang === "bash" || lang === "sh") {
      blocks.push({
        startLine: block.start + 1,
        code: lines.slice(block.start + 1, block.close).join("\n"),
      });
    }
  }
  return blocks;
}

describe("coordinator skill packaging and generator invariants", () => {
  test("uses LF endings only and portable Agent Skills frontmatter", () => {
    expect(skillText.includes("\r")).toBe(false);

    const { data } = parseFrontmatter(skillText);
    expect(data).not.toBeNull();
    expect(data.name).toBe("coordinator");
    expect(typeof data.description).toBe("string");
    expect(data.description.trim().length).toBeGreaterThan(0);
    expect(data.description.length).toBeLessThanOrEqual(1024);
    expect(data["disable-model-invocation"]).not.toBe(true);
    expect(data["allowed-tools"]).toBeUndefined();
  });

  test("passes Agent Skills, markdown link, prose path, and stray model slug checks", () => {
    const skills = agentSkills(SKILLS_DIR);
    const coordinator = skills.find((entry) => entry.name === "coordinator");
    expect(coordinator).toBeDefined();
    expect(coordinator.userInvocable).toBe(true);

    expect(() => validateSkillsTree(SKILLS_DIR)).not.toThrow();
    expect(() => validateProsePaths(SKILLS_DIR)).not.toThrow();

    const models = loadModels(REPO_ROOT);
    expect(strayModelSlugs(SKILL_REL_PATH, skillText, models)).toEqual([]);
  });

  test("is listed in docs/reference.md and plugins/pstack/.muse-plugin/plugin.json", () => {
    const reference = readFileSync(REFERENCE_PATH, "utf8");
    const commands = slashCommands(reference, publicSkills(SKILLS_DIR));
    expect(commands.some((row) => row.name === "coordinator")).toBe(true);

    const manifest = JSON.parse(readFileSync(MUSE_MANIFEST_PATH, "utf8"));
    const skillEntry = manifest.capabilities.skills.find((entry) => entry.id === "coordinator");
    expect(skillEntry).toEqual({
      id: "coordinator",
      path: "skills/coordinator/SKILL.md",
      enabledDefault: true,
    });
  });

  test("changelog fragment passes parseFragment", () => {
    const fragmentText = readFileSync(FRAGMENT_PATH, "utf8");
    const parsed = parseFragment(FRAGMENT_NAME, fragmentText);
    expect(parsed.name).toBe(FRAGMENT_NAME);
    expect(parsed.body).toContain("coordinator");
  });
});

describe("coordinator skill privacy and migration hygiene", () => {
  test("contains no workrex references, private accounts, local paths, loose skill paths, or past-run dates", () => {
    expect(skillText).not.toMatch(/workrex/i);
    expect(skillText).not.toMatch(/(?<!#)\b[a-z]{4,}\d{2,}\b/i);
    expect(skillText).not.toMatch(/(?:^|[\s"'`(])(?:[A-Z]:[\\/]|\/Users\/|\/home\/)/);
    expect(skillText).not.toMatch(/(?:~|\$HOME)\/\.agents\/skills\/coordinator/);
    expect(skillText).not.toMatch(/\b20\d{2}-\d{2}-\d{2}\b/);
  });
});

describe("coordinator skill lane CLI and config contracts", () => {
  test("covers every coordinator lane subcommand", () => {
    for (const command of [
      "lane add",
      "lane status",
      "lane wait",
      "lane capture",
      "lane send",
      "lane run",
      "lane open",
      "lane remove",
      "lane worktrees --prune --lanes",
    ]) {
      expect(skillText).toContain(command);
    }
  });

  test("documents hosts, github.author, and github.reviewer in config.yaml without claiming bare lane config prints them", () => {
    expect(skillText).toContain("~/.config/lane/config.yaml");
    expect(skillText).toContain("hosts");
    expect(skillText).toContain("github.author");
    expect(skillText).toContain("github.reviewer");
    expect(skillText).not.toMatch(/\blane config\b/);
  });

  test("documents accurate lane wait exit codes and omits stale exit code 2", () => {
    const waitSection = skillText.match(/### Wait for status[\s\S]*?(?=\n### |\n## |$)/)?.[0] ?? "";
    expect(waitSection.length).toBeGreaterThan(0);
    expect(waitSection).toMatch(/`0`[^\n]*target status/);
    expect(waitSection).toMatch(/`1`[^\n]*timeout/);
    expect(waitSection).toMatch(/`3`[^\n]*exited/);
    expect(waitSection).toMatch(/`4`[^\n]*stalled/);
    expect(skillText).not.toMatch(/worktree not found/i);
    expect(waitSection).not.toMatch(/`2`|\b2\s*=/);
  });

  test("documents lane send refusal codes", () => {
    for (const code of [
      "agent_waiting",
      "ambiguous_target",
      "agent_not_found",
      "send_stalled",
      "agent_gone",
      "agent_status_unknown",
      "timeout",
    ]) {
      expect(skillText).toContain(code);
    }
  });
});

describe("coordinator skill shell snippets", () => {
  test("every fenced bash or sh code block passes bash -n", () => {
    const blocks = extractShellBlocks(skillText);
    expect(blocks.length).toBeGreaterThan(0);

    for (const { startLine, code } of blocks) {
      const result = spawnSync("bash", ["-n"], { input: code, encoding: "utf8" });
      expect(result.status, `bash -n failed at line ${startLine}: ${result.stderr}`).toBe(0);
    }
  });
});
