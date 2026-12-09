import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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

const tempRoot = mkdtempSync(join(tmpdir(), "coordinator-test-"));
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

const hasZsh = spawnSync("zsh", ["--version"]).status === 0;
const SHELLS = [
  { name: "bash", available: true },
  { name: "zsh", available: hasZsh },
];

function statusTable6({
  project = "myproject",
  session = "dev session",
  worktree,
  status,
  elapsed = "12s",
  title = "task",
}) {
  return [
    "PROJECT          SESSION          WORKTREE     STATUS   ELAPSED  TITLE",
    `${project}  ${session}  ${worktree}  ${status}  ${elapsed}  ${title}`,
  ].join("\n");
}

function statusTable4({ worktree, status, elapsed = "12s", title = "task" }) {
  return [
    "WORKTREE     STATUS   ELAPSED  TITLE",
    `${worktree}  ${status}  ${elapsed}  ${title}`,
  ].join("\n");
}

function runFanInWithStub({
  shell = "bash",
  statusByStep = {},
  failMerge = false,
  failLaunchWait = false,
  failAnyWaitAtStep = 0,
}) {
  const dir = mkdtempSync(join(tempRoot, "fanin-"));
  const logPath = join(dir, "lane.log");
  const stepPath = join(dir, "wait-step");
  const stubPath = join(dir, "lane");
  writeFileSync(stepPath, "0");

  for (const [step, handles] of Object.entries(statusByStep)) {
    for (const [handle, spec] of Object.entries(handles)) {
      const output = typeof spec === "string" ? spec : (spec.output ?? "");
      const exitCode = typeof spec === "string" ? 0 : (spec.exitCode ?? 0);
      writeFileSync(join(dir, `status-${step}-${handle}.out`), output.length > 0 ? `${output}\n` : "");
      if (exitCode !== 0) {
        writeFileSync(join(dir, `status-${step}-${handle}.exit`), `${exitCode}\n`);
      }
    }
  }

  writeFileSync(
    stubPath,
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(logPath)}
cmd="$1"
shift
case "$cmd" in
  wait)
    if [[ " $* " == *" --status working "* ]]; then
      exit ${failLaunchWait ? 1 : 0}
    fi
    if [[ " $* " == *" --any "* ]]; then
      step=$(cat ${JSON.stringify(stepPath)})
      step=$((step + 1))
      echo "$step" > ${JSON.stringify(stepPath)}
      if [ ${failAnyWaitAtStep} -gt 0 ] && [ "$step" -ge ${failAnyWaitAtStep} ]; then
        exit 1
      fi
    fi
    exit 0
    ;;
  status)
    step=$(cat ${JSON.stringify(stepPath)})
    if [ "$#" -eq 1 ]; then
      out_file=${JSON.stringify(dir)}"/status-\${step}-$1.out"
      exit_file=${JSON.stringify(dir)}"/status-\${step}-$1.exit"
      if [ ! -f "$out_file" ]; then
        out_file=${JSON.stringify(dir)}"/status-default-$1.out"
        exit_file=${JSON.stringify(dir)}"/status-default-$1.exit"
      fi
      if [ -f "$out_file" ]; then
        cat "$out_file"
      fi
      if [ -f "$exit_file" ]; then
        exit "$(cat "$exit_file")"
      fi
    fi
    exit 0
    ;;
  merge)
    exit ${failMerge ? 1 : 0}
    ;;
  *)
    exit 0
    ;;
esac
`,
  );
  chmodSync(stubPath, 0o755);

  const fanInBlock = extractShellBlocks(section(skillText, "### Fan-out and fan-in"))[0];
  expect(fanInBlock).toBeDefined();

  const result = spawnSync(shell, ["-uc", fanInBlock.code], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH ?? ""}`,
      tmpfile_auth: join(dir, "auth.md"),
      tmpfile_tests: join(dir, "tests.md"),
      tmpfile_docs: join(dir, "docs.md"),
    },
  });
  const calls = readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean);
  return { status: result.status, stderr: result.stderr, calls };
}

function commandLines(code) {
  return code
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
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

  test("merge step runs lane merge with carried flags, documents recorded base default, and depends on no unbundled merge skill", () => {
    const mergeSection = section(skillText, "### Merge and cleanup");
    const mergeBlocks = extractShellBlocks(mergeSection);
    expect(mergeBlocks.length).toBeGreaterThan(0);
    const mergeCmds = commandLines(mergeBlocks[0].code);
    expect(mergeCmds.some((line) => /\blane merge lane-a\b/.test(line))).toBe(true);
    expect(mergeCmds.some((line) => /\blane merge lane-a --into /.test(line))).toBe(true);
    expect(mergeBlocks[0].code).toMatch(/lane wait lane-a --timeout 120\s*&&\s*\n?\s*lane merge lane-a/);

    for (const flag of ["--into", "--rebase", "--squash", "--keep", "--no-verify", "--no-hooks"]) {
      expect(mergeSection).toContain(flag);
    }
    expect(mergeSection).toContain("recorded base branch");
    expect(mergeSection).toContain("default branch otherwise");
    expect(mergeSection).not.toContain("main_branch");

    const fanInBlocks = extractShellBlocks(section(skillText, "### Fan-out and fan-in"));
    expect(fanInBlocks.length).toBeGreaterThan(0);
    expect(commandLines(fanInBlocks[0].code).some((line) => /\blane merge\b/.test(line))).toBe(true);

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

  test("documents accurate lane wait exit codes, omits stale exit code 2, and notes tmux wait outcomes", () => {
    const waitSection = section(skillText, "### Wait for status");
    expect(waitSection.length).toBeGreaterThan(0);
    expect(waitSection).toMatch(/`0`[^\n]*target status/);
    expect(waitSection).toMatch(/`1`[^\n]*timeout/);
    expect(waitSection).toMatch(/`3`[^\n]*exited/);
    expect(waitSection).toMatch(/`4`[^\n]*stalled/);
    expect(waitSection).toMatch(/`tmux`[^\n]*no agent state[^\n]*never stalls/);
    expect(waitSection).toMatch(/In `tmux`[^\n]*exit `1` on timeout[^\n]*exit `3` when the agent exits[^\n]*exit `0` if the worktree is removed/);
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

      for (const line of commandLines(code)) {
        if (/\blane wait\b/.test(line)) {
          expect(line, `lane wait without --timeout near line ${startLine}: ${line}`).toContain("--timeout");
        }
      }
    }
  });

  test.skipIf(!hasZsh)("every fenced bash or sh code block passes zsh -n", () => {
    const blocks = extractShellBlocks(skillText);
    expect(blocks.length).toBeGreaterThan(0);

    for (const { startLine, code } of blocks) {
      const result = spawnSync("zsh", ["-n"], { input: code, encoding: "utf8" });
      expect(result.status, `zsh -n failed at line ${startLine}: ${result.stderr}`).toBe(0);
    }
  });

  for (const { name: shell, available } of SHELLS) {
    test.skipIf(!available)(
      `fan-in block (${shell}) merges lanes in completion order across table formats and prunes at the end`,
      () => {
        const { status, stderr, calls } = runFanInWithStub({
          shell,
          statusByStep: {
            1: {
              "docs-update": statusTable6({
                project: "working-project",
                session: "stalled session",
                worktree: "docs update",
                status: "done",
                title: "fix working waiting and stalled lane",
              }),
              "api-tests": statusTable6({
                session: "dev session",
                worktree: "api-tests",
                status: "working",
                title: "add api tests",
              }),
              "auth-module": statusTable4({
                worktree: "auth module",
                status: "-",
                title: "auth flow",
              }),
            },
            2: {
              "api-tests": statusTable4({
                worktree: "api-tests",
                status: "done",
                title: "add api tests",
              }),
              "auth-module": statusTable6({
                session: "dev session",
                worktree: "auth-module",
                status: "waiting",
                title: "needs input",
              }),
            },
            3: {
              "auth-module": "myproject  dev session  auth-module  done  40s  implement auth",
            },
          },
        });

        expect(status, stderr).toBe(0);
        expect(stderr).toBe("");
        const lifecycleCalls = calls.filter(
          (line) =>
            line.includes(" --any ") ||
            line.startsWith("capture ") ||
            line.startsWith("merge ") ||
            line.startsWith("worktrees "),
        );
        expect(lifecycleCalls).toEqual([
          "wait auth-module api-tests docs-update --any --timeout 7200",
          "capture docs-update -n 50",
          "merge docs-update",
          "wait auth-module api-tests --any --timeout 7200",
          "capture api-tests -n 50",
          "merge api-tests",
          "wait auth-module --any --timeout 7200",
          "capture auth-module -n 50",
          "merge auth-module",
          "worktrees --prune --lanes",
        ]);
      },
    );

    test.skipIf(!available)(
      `fan-in block (${shell}) never merges -, waiting, working, stalled, empty, or failing status rows`,
      () => {
        const partial = runFanInWithStub({
          shell,
          statusByStep: {
            1: {
              "docs-update": statusTable6({
                worktree: "docs-update",
                status: "done",
                title: "update docs",
              }),
              "api-tests": statusTable6({
                worktree: "api-tests",
                status: "-",
                title: "mark auth done",
              }),
              "auth-module": statusTable6({
                worktree: "auth-module",
                status: "waiting",
                title: "done soon",
              }),
            },
            2: {
              "api-tests": "api-tests  stalled  30s  almost done",
              "auth-module": "",
            },
          },
        });

        expect(partial.status, partial.stderr).toBe(1);
        expect(partial.stderr).toBe("");
        expect(partial.calls.filter((line) => line.startsWith("merge "))).toEqual(["merge docs-update"]);
        expect(partial.calls.filter((line) => line.startsWith("capture "))).toEqual(["capture docs-update -n 50"]);
        expect(partial.calls.filter((line) => line.includes(" --any "))).toHaveLength(2);
        expect(partial.calls.at(-1)).toBe("worktrees --prune --lanes");

        const noneDone = runFanInWithStub({
          shell,
          statusByStep: {
            1: {
              "auth-module": statusTable6({
                worktree: "auth-module",
                status: "working",
                title: "done",
              }),
              "api-tests": {
                output: statusTable6({
                  worktree: "api-tests",
                  status: "done",
                  title: "should fail status exit",
                }),
                exitCode: 1,
              },
              "docs-update": "docs-update -",
            },
          },
        });

        expect(noneDone.status, noneDone.stderr).toBe(1);
        expect(noneDone.stderr).toBe("");
        expect(noneDone.calls.filter((line) => line.startsWith("merge "))).toEqual([]);
        expect(noneDone.calls.filter((line) => line.startsWith("capture "))).toEqual([]);
        expect(noneDone.calls.filter((line) => line.includes(" --any "))).toHaveLength(1);
        expect(noneDone.calls.at(-1)).toBe("worktrees --prune --lanes");
      },
    );

    test.skipIf(!available)(
      `fan-in block (${shell}) skips later merges, watches remaining lanes, prunes, and exits non-zero when a merge fails`,
      () => {
        const { status, stderr, calls } = runFanInWithStub({
          shell,
          failMerge: true,
          statusByStep: {
            1: {
              "docs-update": statusTable6({ worktree: "docs-update", status: "done" }),
              "api-tests": statusTable6({ worktree: "api-tests", status: "working" }),
              "auth-module": statusTable6({ worktree: "auth-module", status: "working" }),
            },
            2: {
              "api-tests": statusTable6({ worktree: "api-tests", status: "done" }),
              "auth-module": statusTable6({ worktree: "auth-module", status: "working" }),
            },
            3: {
              "auth-module": statusTable6({ worktree: "auth-module", status: "done" }),
            },
          },
        });

        expect(status, stderr).toBe(1);
        expect(stderr).toBe("");
        expect(calls.filter((line) => line.startsWith("merge "))).toEqual(["merge docs-update"]);
        expect(calls.filter((line) => line.startsWith("capture "))).toEqual([
          "capture docs-update -n 50",
          "capture api-tests -n 50",
          "capture auth-module -n 50",
        ]);
        expect(calls.at(-1)).toBe("worktrees --prune --lanes");
      },
    );

    test.skipIf(!available)(
      `fan-in block (${shell}) skips merges, prunes, and exits non-zero when launch or --any wait fails`,
      () => {
        const launchFail = runFanInWithStub({
          shell,
          failLaunchWait: true,
        });

        expect(launchFail.status, launchFail.stderr).toBe(1);
        expect(launchFail.stderr).toBe("");
        expect(launchFail.calls.filter((line) => line.startsWith("merge "))).toEqual([]);
        expect(launchFail.calls.filter((line) => line.startsWith("capture "))).toEqual([]);
        expect(launchFail.calls.filter((line) => line.includes(" --any "))).toEqual([]);
        expect(launchFail.calls.at(-1)).toBe("worktrees --prune --lanes");

        const anyWaitFail = runFanInWithStub({
          shell,
          failAnyWaitAtStep: 1,
        });

        expect(anyWaitFail.status, anyWaitFail.stderr).toBe(1);
        expect(anyWaitFail.stderr).toBe("");
        expect(anyWaitFail.calls.filter((line) => line.startsWith("merge "))).toEqual([]);
        expect(anyWaitFail.calls.filter((line) => line.startsWith("capture "))).toEqual([]);
        expect(anyWaitFail.calls.filter((line) => line.includes(" --any "))).toHaveLength(1);
        expect(anyWaitFail.calls.at(-1)).toBe("worktrees --prune --lanes");
      },
    );
  }
});
