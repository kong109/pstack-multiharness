import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { checkNativeDispatch, extractRole } from "../plugins/pstack/hooks/guard-foreign-dispatch.mjs";
import ompPlugin from "../plugins/pstack/omp/index.mjs";
import opencodePlugin from "../plugins/pstack/opencode/index.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const guardScript = join(repoRoot, "plugins/pstack/hooks/guard-foreign-dispatch.mjs");

function withTempEnv(fn) {
  const root = mkdtempSync(join(tmpdir(), "pstack-foreign-guard-"));
  const home = join(root, "home");
  const cwd = join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const cleanup = () => rmSync(root, { recursive: true, force: true });
  try {
    const out = fn({ root, home, cwd });
    if (out && typeof out.finally === "function") return out.finally(cleanup);
    cleanup();
    return out;
  } catch (err) {
    cleanup();
    throw err;
  }
}

function writeFile(filePath, content) {
  mkdirSync(join(filePath, ".."), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

function runGuard(runtime, payload, { home, env = {} } = {}) {
  const mergedEnv = { ...process.env, ...env };
  if (home) {
    mergedEnv.HOME = home;
    mergedEnv.USERPROFILE = home;
    delete mergedEnv.CLAUDE_CONFIG_DIR;
    delete mergedEnv.CODEX_HOME;
    delete mergedEnv.PI_CODING_AGENT_DIR;
    delete mergedEnv.XDG_CONFIG_HOME;
    delete mergedEnv.MINIMAX_PLUGIN_ROOT;
    delete mergedEnv.PSTACK_FOREIGN_GUARD;
    Object.assign(mergedEnv, env);
  }
  const res = spawnSync(process.execPath, [guardScript, runtime], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: mergedEnv,
  });
  expect(res.status).toBe(0);
  expect(res.stderr).toBe("");
  return res.stdout.trim() ? JSON.parse(res.stdout) : null;
}

describe("extractRole", () => {
  test("extracts canonical roles from bracket tags, direct role, prompt headers, and agent types", () => {
    expect(extractRole({ description: "[feature] Implement widget" })).toBe("feature, refactoring");
    expect(extractRole({ description: "PR #503 [feature] Build guard" })).toBe("feature, refactoring");
    expect(extractRole({ description: "Issue #12 [bug-fix] Fix parser" })).toBe("bug-fix");
    expect(extractRole({ description: "[refactoring] Split module" })).toBe("feature, refactoring");
    expect(extractRole({ description: "[bug-fix] Fix parser" })).toBe("bug-fix");
    expect(extractRole({ description: "[perf-issue] Cache glyphs" })).toBe("perf-issue");
    expect(extractRole({ description: "[judgment] Review API" })).toBe("judgment and prose");
    expect(extractRole({ role: "perf-issue" })).toBe("perf-issue");
    expect(extractRole({ prompt: "Role: feature\nImplement parser" })).toBe("feature, refactoring");
    expect(extractRole({ prompt: "[swarm] Slice 1\nDo work" })).toBe("swarm workers");
    expect(extractRole({ subagentType: "pstack:comment-sicko" })).toBe("no-comments reviewer");
    expect(extractRole({ subagentType: "pstack:thermo-nuclear-review-subagent" })).toBe("thermos reviewers");
    expect(extractRole({ prompt: "Read poteto-mode/references/agents/comment-sicko.md first." })).toBe(
      "no-comments reviewer",
    );
    expect(extractRole({ prompt: "Read thermo-nuclear-code-quality-review/SKILL.md first." })).toBe(
      "thermos reviewers",
    );
    expect(extractRole({ prompt: "Edit poteto-mode/references/agents/comment-sicko.md to tighten wording." })).toBeNull();
    expect(extractRole({ description: "Explore feature flags", subagentType: "Explore" })).toBeNull();
  });
});

describe("Claude Code PreToolUse guard", () => {
  test("blocks native Agent dispatch when role resolves to a foreign harness, even with model omitted or substituted", () => {
    withTempEnv(({ home, cwd }) => {
      writeFile(
        join(home, ".claude", "pstack-models.md"),
        [
          "feature, refactoring: gpt-6.3-astra@max",
          "bug-fix: opus@medium",
          "no-comments reviewer: gpt-6.2-sol@medium",
          "arena runners: opus@low, gemini-4-neon@high, gpt-6.3-astra@high",
          "interrogate reviewers: gemini-4-neon@high, gpt-6.3-astra@high",
        ].join("\n") + "\n",
      );

      // Reproduces the exact failure: Claude drops model and falls back to session model.
      const omitted = runGuard(
        "claude",
        {
          tool_name: "Agent",
          cwd,
          tool_input: {
            description: "[feature] Animation rig",
            subagent_type: "pstack:poteto-agent",
            prompt: "Build the rig.",
          },
        },
        { home },
      );
      expect(omitted?.hookSpecificOutput?.permissionDecision).toBe("deny");
      expect(omitted.hookSpecificOutput.permissionDecisionReason).toContain("gpt-6.3-astra@max");
      expect(omitted.hookSpecificOutput.permissionDecisionReason).toContain('--harness codex --model gpt-6.3-astra --effort max');
      expect(omitted.hookSpecificOutput.permissionDecisionReason).toContain("foreign-harness.md");

      // Substituting a native Claude model for a foreign-harness role is also blocked.
      const substituted = runGuard(
        "claude",
        {
          tool_name: "Agent",
          cwd,
          tool_input: {
            description: "[feature] Animation rig",
            subagent_type: "pstack:poteto-agent",
            model: "opus",
            prompt: "Build the rig.",
          },
        },
        { home },
      );
      expect(substituted?.hookSpecificOutput?.permissionDecision).toBe("deny");

      // Passing a foreign model directly without a role tag is also blocked.
      const directForeign = runGuard(
        "claude",
        {
          tool_name: "Agent",
          cwd,
          tool_input: {
            description: "Quick review",
            model: "gpt-6.3-astra@max",
            prompt: "Review diff.",
          },
        },
        { home },
      );
      expect(directForeign?.hookSpecificOutput?.permissionDecision).toBe("deny");
      expect(directForeign.hookSpecificOutput.permissionDecisionReason).toContain('requested model "gpt-6.3-astra@max"');

      // Implicit role via pstack:comment-sicko is blocked when mapped to Codex.
      const commentSicko = runGuard(
        "claude",
        {
          tool_name: "Agent",
          cwd,
          tool_input: {
            description: "Audit comments",
            subagent_type: "pstack:comment-sicko",
            prompt: "Review comments.",
          },
        },
        { home },
      );
      expect(commentSicko?.hookSpecificOutput?.permissionDecision).toBe("deny");
      expect(commentSicko.hookSpecificOutput.permissionDecisionReason).toContain("--access read");

      // Native role (bug-fix -> opus@medium) is allowed.
      expect(
        runGuard(
          "claude",
          {
            tool_name: "Agent",
            cwd,
            tool_input: {
              description: "[bug-fix] Fix parser",
              subagent_type: "pstack:poteto-agent",
              model: "opus",
              prompt: "Fix it.",
            },
          },
          { home },
        ),
      ).toBeNull();

      // Untagged Explore helper is allowed.
      expect(
        runGuard(
          "claude",
          {
            tool_name: "Agent",
            cwd,
            tool_input: {
              description: "Explore feature flags",
              subagent_type: "Explore",
              prompt: "Search repo.",
            },
          },
          { home },
        ),
      ).toBeNull();

      // Mixed panel allows native Claude seat, blocks explicit foreign seat.
      expect(
        runGuard(
          "claude",
          {
            tool_name: "Agent",
            cwd,
            tool_input: {
              description: "[arena] Candidate 1",
              model: "opus",
              prompt: "Design A.",
            },
          },
          { home },
        ),
      ).toBeNull();
      const foreignSeat = runGuard(
        "claude",
        {
          tool_name: "Agent",
          cwd,
          tool_input: {
            description: "[arena] Candidate 2",
            model: "gemini-4-neon",
            prompt: "Design B.",
          },
        },
        { home },
      );
      expect(foreignSeat?.hookSpecificOutput?.permissionDecision).toBe("deny");

      // Substituting an off-line native model (sonnet) for a mixed panel (opus + foreign) is blocked.
      const wrongNativeSeat = runGuard(
        "claude",
        {
          tool_name: "Agent",
          cwd,
          tool_input: {
            description: "[arena] Candidate 3",
            model: "sonnet",
            prompt: "Design C.",
          },
        },
        { home },
      );
      expect(wrongNativeSeat?.hookSpecificOutput?.permissionDecision).toBe("deny");
      expect(wrongNativeSeat.hookSpecificOutput.permissionDecisionReason).toContain(
        'requested model "sonnet" is not one of the native seats for role "arena runners"',
      );
      expect(wrongNativeSeat.hookSpecificOutput.permissionDecisionReason).toContain("native: opus@low");

      // All-foreign panel blocks native fallback even when model is omitted.
      const allForeignPanel = runGuard(
        "claude",
        {
          tool_name: "Agent",
          cwd,
          tool_input: {
            description: "[interrogate] Adversary 1",
            prompt: "Attack design.",
          },
        },
        { home },
      );
      expect(allForeignPanel?.hookSpecificOutput?.permissionDecision).toBe("deny");

      // Escape hatch PSTACK_FOREIGN_GUARD=off disables the guard.
      expect(
        runGuard(
          "claude",
          {
            tool_name: "Agent",
            cwd,
            tool_input: {
              description: "[feature] Override",
              prompt: "Do it.",
            },
          },
          { home, env: { PSTACK_FOREIGN_GUARD: "off" } },
        ),
      ).toBeNull();
    });
  });

  test("project .pstack/models.md overrides user sheet and MiniMax auto-detection allows native provider models", () => {
    withTempEnv(({ home, cwd }) => {
      writeFile(join(home, ".claude", "pstack-models.md"), "feature, refactoring: opus@high\n");
      writeFile(join(cwd, ".pstack", "models.md"), "feature, refactoring: gemini-4-neon@xhigh\n");
      const blocked = runGuard(
        "claude",
        {
          tool_name: "Agent",
          cwd,
          tool_input: { description: "[feature] UI pass", prompt: "Build UI." },
        },
        { home },
      );
      expect(blocked?.hookSpecificOutput?.permissionDecision).toBe("deny");
      expect(blocked.hookSpecificOutput.permissionDecisionReason).toContain("--harness agy --model gemini-4-neon --effort xhigh");

      // MiniMax shares hooks/hooks.json; MINIMAX_PLUGIN_ROOT switches session to minimax.
      writeFile(
        join(cwd, ".pstack", "models.md"),
        "feature, refactoring: openai/gpt-6.3-astra@max\nbug-fix: gpt-6.3-astra->codex@max\nno-comments reviewer: opus->claude@low\n",
      );
      expect(
        runGuard(
          "claude",
          {
            tool_name: "task",
            cwd,
            tool_input: { description: "[feature] Native provider", prompt: "Build it." },
          },
          { home, env: { MINIMAX_PLUGIN_ROOT: "/tmp/minimax" } },
        ),
      ).toBeNull();
      const minimaxForeign = runGuard(
        "claude",
        {
          tool_name: "task",
          cwd,
          tool_input: { description: "[bug-fix] Explicit codex arrow", prompt: "Fix it." },
        },
        { home, env: { MINIMAX_PLUGIN_ROOT: "/tmp/minimax" } },
      );
      expect(minimaxForeign?.hookSpecificOutput?.permissionDecision).toBe("deny");
      expect(minimaxForeign.hookSpecificOutput.permissionDecisionReason).toContain("--harness codex");
      const minimaxAgentName = runGuard(
        "claude",
        {
          tool_name: "task",
          cwd,
          tool_input: { description: "Audit comments", agent_name: "pstack:comment-sicko", prompt: "Check comments." },
        },
        { home, env: { MINIMAX_PLUGIN_ROOT: "/tmp/minimax" } },
      );
      expect(minimaxAgentName?.hookSpecificOutput?.permissionDecision).toBe("deny");
      expect(minimaxAgentName.hookSpecificOutput.permissionDecisionReason).toContain("--harness claude");
    });
  });
});

describe("Codex PreToolUse guard", () => {
  test("blocks foreign-harness roles and models on spawn_agent while allowing native Codex roles", () => {
    withTempEnv(({ home, cwd }) => {
      writeFile(
        join(home, ".codex", "pstack-models.md"),
        "feature, refactoring: gpt-6.3-astra@max\nbug-fix: opus@medium\n",
      );

      const blockedRole = runGuard(
        "codex",
        {
          tool_name: "spawn_agent",
          cwd,
          tool_input: {
            message: "[bug-fix] Fix auth token refresh",
            model: "gpt-6.2-sol",
          },
        },
        { home },
      );
      expect(blockedRole?.hookSpecificOutput?.permissionDecision).toBe("deny");
      expect(blockedRole.hookSpecificOutput.permissionDecisionReason).toContain("--harness claude --model opus --effort medium");

      const blockedModel = runGuard(
        "codex",
        {
          tool_name: "spawn_agent",
          cwd,
          tool_input: {
            message: "Review PR",
            model: "opus",
          },
        },
        { home },
      );
      expect(blockedModel?.hookSpecificOutput?.permissionDecision).toBe("deny");

      expect(
        runGuard(
          "codex",
          {
            tool_name: "spawn_agent",
            cwd,
            tool_input: {
              message: "[feature] Implement cache",
              model: "gpt-6.3-astra",
            },
          },
          { home },
        ),
      ).toBeNull();
    });
  });
});

describe("Antigravity PreToolUse guard", () => {
  test("blocks both foreign-vendor and specific agy models while returning strict protojson", () => {
    withTempEnv(({ home, cwd }) => {
      writeFile(
        join(home, ".gemini", "config", "pstack-models.md"),
        "feature, refactoring: gpt-6.3-astra@max\nperf-issue: gemini-4-neon@xhigh\nswarm workers: pro\nbug-fix: inherit\n",
      );

      const foreignCodex = runGuard(
        "agy",
        {
          workspacePaths: [cwd],
          toolCall: {
            name: "invoke_subagent",
            args: {
              TypeName: "self",
              Role: "[feature] Parser refactor",
              Prompt: "Refactor parser.",
            },
          },
        },
        { home },
      );
      expect(foreignCodex).toEqual({
        decision: "deny",
        reason: expect.stringContaining("--harness codex --model gpt-6.3-astra --effort max"),
      });

      // Specific Gemini 4 model resolves with harness: "agy" because invoke_subagent only takes tiers.
      const specificAgy = runGuard(
        "agy",
        {
          workspacePaths: [cwd],
          toolCall: {
            name: "invoke_subagent",
            args: {
              TypeName: "self",
              Role: "perf-issue",
              Model: "pro",
              Prompt: "Profile hot loop.",
            },
          },
        },
        { home },
      );
      expect(specificAgy).toEqual({
        decision: "deny",
        reason: expect.stringContaining("--harness agy --model gemini-4-neon --effort xhigh"),
      });

      // Native tier role returns strict empty JSON object `{}`.
      expect(
        runGuard(
          "agy",
          {
            workspacePaths: [cwd],
            toolCall: {
              name: "invoke_subagent",
              args: {
                TypeName: "self",
                Role: "[swarm] Check module",
                Model: "pro",
                Prompt: "Check it.",
              },
            },
          },
          { home },
        ),
      ).toEqual({});

      // Untagged research helper and explicit Model: "inherit" return `{}`.
      expect(
        runGuard(
          "agy",
          {
            workspacePaths: [cwd],
            toolCall: {
              name: "invoke_subagent",
              args: {
                TypeName: "research",
                Role: "Codebase Researcher",
                Model: "inherit",
                Prompt: "Find callers.",
              },
            },
          },
          { home },
        ),
      ).toEqual({});

      // Role explicitly configured as `inherit` stays native and returns `{}`.
      expect(
        runGuard(
          "agy",
          {
            workspacePaths: [cwd],
            toolCall: {
              name: "invoke_subagent",
              args: {
                TypeName: "self",
                Role: "[bug-fix] Fix typo",
                Prompt: "Fix typo.",
              },
            },
          },
          { home },
        ),
      ).toEqual({});
    });
  });
});

describe("OMP tool_call guard", () => {
  test("blocks foreign-harness roles on single and batched task calls and allows native omp arrows", async () => {
    await withTempEnv(async ({ cwd }) => {
      writeFile(
        join(cwd, ".pstack", "models.md"),
        "feature, refactoring: gpt-6.3-astra@max\nbug-fix: gpt-6.3-astra->omp@high\n",
      );
      const handlers = new Map();
      ompPlugin({ on: (event, fn) => handlers.set(event, fn) });
      const toolCall = handlers.get("tool_call");
      expect(toolCall).toBeDefined();

      const blockedSingle = await toolCall(
        { toolName: "task", input: { description: "[feature] Add metrics", assignment: "Implement." } },
        { cwd },
      );
      expect(blockedSingle?.block).toBe(true);
      expect(blockedSingle?.reason).toContain("--harness codex --model gpt-6.3-astra --effort max");

      const blockedBatch = await toolCall(
        {
          toolName: "task",
          input: {
            tasks: [
              { id: "t1", description: "[bug-fix] Native fix", assignment: "Fix." },
              { id: "t2", description: "[feature] Foreign task", assignment: "Build." },
            ],
          },
        },
        { cwd },
      );
      expect(blockedBatch?.block).toBe(true);

      expect(
        await toolCall(
          { toolName: "task", input: { description: "[bug-fix] Native fix", assignment: "Fix." } },
          { cwd },
        ),
      ).toBeUndefined();
      expect(await toolCall({ toolName: "bash", input: { command: "ls" } }, { cwd })).toBeUndefined();
    });
  });
});

describe("OpenCode execute.before guard", () => {
  test("throws on foreign-harness subagent calls and allows native provider/model roles", async () => {
    await withTempEnv(async ({ cwd }) => {
      writeFile(
        join(cwd, ".pstack", "models.md"),
        "feature, refactoring: gpt-6.3-astra@max\nbug-fix: openai/gpt-6.3-astra\n",
      );
      let beforeTool;
      await opencodePlugin.setup({
        directory: cwd,
        skill: { transform: async () => {}, list: async () => ({ data: [] }) },
        session: { hook: async () => {}, get: async () => ({}) },
        tool: { hook: async (name, fn) => { if (name === "execute.before") beforeTool = fn; } },
        agent: { transform: async () => {} },
      });
      expect(beforeTool).toBeDefined();

      await expect(
        beforeTool({
          tool: "subagent",
          input: { description: "[feature] Add cache", prompt: "Build cache." },
        }),
      ).rejects.toThrow("--harness codex --model gpt-6.3-astra --effort max");

      await expect(
        beforeTool({
          tool: "subagent",
          input: { description: "[bug-fix] Native OpenCode", prompt: "Fix it." },
        }),
      ).resolves.toBeUndefined();
    });
  });
});

describe("Pi dispatch semantics", () => {
  test("keeps standard Pi Claude aliases native while blocking explicit arrows and foreign models", () => {
    withTempEnv(({ home, cwd }) => {
      writeFile(
        join(cwd, ".pstack", "models.md"),
        [
          "bug-fix: opus@high",
          "judgment and prose: opus->claude@low",
          "feature, refactoring: gpt-6.3-astra@max",
          "swarm workers: gpt-6.3-astra->pi@high",
        ].join("\n") + "\n",
      );

      expect(checkNativeDispatch({ session: "pi", cwd, home, description: "[bug-fix] Native alias" }).allow).toBe(true);
      expect(checkNativeDispatch({ session: "pi", cwd, home, description: "[swarm] Native arrow" }).allow).toBe(true);

      const arrowClaude = checkNativeDispatch({ session: "pi", cwd, home, description: "[judgment] Explicit claude" });
      expect(arrowClaude.allow).toBe(false);
      expect(arrowClaude.reason).toContain("--harness claude");

      const foreignCodex = checkNativeDispatch({ session: "pi", cwd, home, description: "[feature] Foreign codex" });
      expect(foreignCodex.allow).toBe(false);
      expect(foreignCodex.reason).toContain("--harness codex");

      // Remapping via piAliases (`pi models:`) makes it native on Pi.
      const remapped = checkNativeDispatch({
        session: "pi",
        cwd,
        home,
        description: "[feature] Remapped",
        piAliases: new Map([["gpt-6.3-astra", "openai-codex/gpt-6.3-astra"]]),
      });
      expect(remapped.allow).toBe(true);
    });
  });

  test("imports cleanly inside a compiled Bun binary whose argv[1] is a virtual /$bunfs path", () => {
    const script = `process.argv[1] = "/$bunfs/root/pi";
      const mod = await import(${JSON.stringify(new URL("../plugins/pstack/hooks/guard-foreign-dispatch.mjs", import.meta.url).href)});
      console.log(JSON.stringify(mod.extractRole({ description: "PR #503 [feature] Build guard" })));`;
    const res = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });
    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");
    expect(JSON.parse(res.stdout)).toBe("feature, refactoring");
  });
});
