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

const GENERIC_REMOTE_HOSTS = new Set(["linux-host", "macos-host", "windows-host", "<host>", "local"]);

function section(markdown, heading) {
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const level = heading.match(/^(#{2,6}) /)?.[1].length ?? 2;
  return markdown.match(new RegExp(`${escaped}[\\s\\S]*?(?=\\n#{2,${level}} |$)`))?.[0] ?? "";
}

function assertPrivateInfoAbsent(text, label) {
  expect(text, `${label} mentions workrex`).not.toMatch(/workrex/i);
  expect(text, `${label} names an account with digits`).not.toMatch(/(?<!#)\b[a-z]{4,}\d{2,}\b/i);
  expect(text, `${label} names a local home or drive path`).not.toMatch(/(?:^|[\s"'`(])(?:[A-Z]:[\\/]|\/Users\/|\/home\/)/);
  expect(text, `${label} names a ~user home path`).not.toMatch(/(?:^|[\s"'`(])~[a-z_][a-z0-9_.-]*\//i);
  expect(text, `${label} references loose skills path`).not.toMatch(/(?:~|\$HOME)\/\.agents\/skills\/coordinator/);
  expect(text, `${label} names a private hostname suffix`).not.toMatch(/\b[a-z0-9-]+\.(?:local|internal|lan|home|ts\.net)\b/i);
  expect(text, `${label} contains an IPv4 address`).not.toMatch(/\b\d{1,3}(?:\.\d{1,3}){3}\b/);
  expect(text, `${label} contains an ssh user@host target`).not.toMatch(/\b[a-z0-9._-]+@[a-z0-9.-]+\b/i);
  expect(text, `${label} contains a past-run date`).not.toMatch(/\b20\d{2}-\d{2}-\d{2}\b/);

  for (const match of text.matchAll(/--remote\s+(?!\[)([^\s`"'|;]+)/g)) {
    const host = match[1];
    expect(GENERIC_REMOTE_HOSTS.has(host), `${label} passes non-generic --remote host "${host}"`).toBe(true);
  }
}

describe("coordinator skill privacy and migration hygiene", () => {
  test("contains no workrex references, private accounts, local or ~user paths, non-generic hosts, or past-run dates", () => {
    assertPrivateInfoAbsent(skillText, "coordinator/SKILL.md");
    assertPrivateInfoAbsent(readFileSync(FRAGMENT_PATH, "utf8"), `changes/${FRAGMENT_NAME}`);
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
      "lane merge",
      "lane open",
      "lane remove",
      "lane worktrees --prune --lanes",
    ]) {
      expect(skillText).toContain(command);
    }
  });

  test("merge step uses lane merge with carried flags and depends on no unbundled merge skill", () => {
    const mergeSection = section(skillText, "### Merge and cleanup");
    expect(mergeSection).toContain("lane merge");
    for (const flag of ["--into", "--rebase", "--squash", "--keep", "--no-verify", "--no-hooks"]) {
      expect(mergeSection).toContain(flag);
    }

    const fanInSection = section(skillText, "### Fan-out and fan-in");
    expect(fanInSection).toContain("lane merge auth-module || exit 1");
    expect(fanInSection).toContain("lane merge docs-update || exit 1");
    expect(fanInSection).toContain("lane merge api-tests || exit 1");

    const rulesSection = section(skillText, "## Rules");
    expect(rulesSection).toContain("lane merge");

    expect(skillText).not.toMatch(/\$merge\b|merge skill|commit skill/i);
  });

  test("documents hosts, github.author, and github.reviewer in config.yaml without claiming bare lane config prints them", () => {
    expect(skillText).toContain("~/.config/lane/config.yaml");
    expect(skillText).toContain("hosts");
    expect(skillText).toContain("github.author");
    expect(skillText).toContain("github.reviewer");
    expect(skillText).not.toMatch(/\blane config\b/);
  });

  test("documents accurate lane wait exit codes, omits stale exit code 2, and notes tmux state limits", () => {
    const waitSection = section(skillText, "### Wait for status");
    expect(waitSection.length).toBeGreaterThan(0);
    expect(waitSection).toMatch(/`0`[^\n]*target status/);
    expect(waitSection).toMatch(/`1`[^\n]*timeout/);
    expect(waitSection).toMatch(/`3`[^\n]*exited/);
    expect(waitSection).toMatch(/`4`[^\n]*stalled/);
    expect(waitSection).toMatch(/`tmux`[^\n]*no agent state/);
    expect(skillText).not.toMatch(/worktree not found/i);
    expect(waitSection).not.toMatch(/`2`|\b2\s*=/);

    const rulesSection = section(skillText, "## Rules");
    expect(rulesSection).toMatch(/`tmux`[^\n]*skip `--status working`/);
  });

  test("preserves original host on follow-up worktree recreation", () => {
    const followUpSection = section(skillText, "### Follow-up work");
    expect(followUpSection).toContain("--continue");
    expect(followUpSection).toContain("--remote <host>");
    expect(followUpSection).toContain("--local");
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
  test("every fenced bash or sh code block passes bash -n and every lane wait example sets --timeout", () => {
    const blocks = extractShellBlocks(skillText);
    expect(blocks.length).toBeGreaterThan(0);

    for (const { startLine, code } of blocks) {
      const result = spawnSync("bash", ["-n"], { input: code, encoding: "utf8" });
      expect(result.status, `bash -n failed at line ${startLine}: ${result.stderr}`).toBe(0);

      for (const line of code.split("\n")) {
        const trimmed = line.trim();
        if (trimmed.startsWith("lane wait ")) {
          expect(trimmed, `lane wait without --timeout near line ${startLine}: ${trimmed}`).toContain("--timeout");
        }
      }
    }
  });
});
