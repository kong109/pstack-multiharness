#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { readSheetText } from "../lib/model-sheet.mjs";
import {
  fallbackRoles,
  findSheet,
  parseEntry,
  resolveEntry,
  resolveRole,
} from "../skills/poteto-mode/scripts/resolve-models.mjs";

const pluginRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const foreignGuide = join(
  pluginRoot,
  "skills",
  "poteto-mode",
  "references",
  "foreign-harness.md",
);
const paneScript = join(
  pluginRoot,
  "skills",
  "poteto-mode",
  "scripts",
  "pane-agent.mjs",
);

const ROLE_ALIASES = new Map([
  ["feature", "feature, refactoring"],
  ["refactoring", "feature, refactoring"],
  ["feature, refactoring", "feature, refactoring"],
  ["feature/refactoring", "feature, refactoring"],
  ["bug-fix", "bug-fix"],
  ["bugfix", "bug-fix"],
  ["bug fix", "bug-fix"],
  ["perf-issue", "perf-issue"],
  ["perf", "perf-issue"],
  ["performance", "perf-issue"],
  ["hillclimb", "hillclimb"],
  ["coordinator", "coordinators"],
  ["coordinators", "coordinators"],
  ["judgment and prose", "judgment and prose"],
  ["judgment", "judgment and prose"],
  ["prose", "judgment and prose"],
  ["strongest judgment", "strongest judgment"],
  ["swarm", "swarm workers"],
  ["swarm worker", "swarm workers"],
  ["swarm workers", "swarm workers"],
  ["thermos", "thermos reviewers"],
  ["thermos reviewer", "thermos reviewers"],
  ["thermos reviewers", "thermos reviewers"],
  ["no-comments", "no-comments reviewer"],
  ["no-comments reviewer", "no-comments reviewer"],
  ["comment-sicko", "no-comments reviewer"],
  ["arena", "arena runners"],
  ["arena runner", "arena runners"],
  ["arena runners", "arena runners"],
  ["reduce", "reduce runners"],
  ["reduce runner", "reduce runners"],
  ["reduce runners", "reduce runners"],
  ["arena cross-judge pool", "arena cross-judge pool"],
  ["arena cross-judge", "arena cross-judge pool"],
  ["cross-judge", "arena cross-judge pool"],
  ["trail reviewer pool", "trail reviewer pool"],
  ["trail reviewer", "trail reviewer pool"],
  ["trail", "trail reviewer pool"],
  ["interrogate", "interrogate reviewers"],
  ["interrogate reviewer", "interrogate reviewers"],
  ["interrogate reviewers", "interrogate reviewers"],
]);

const READ_ROLES = new Set([
  "thermos reviewers",
  "no-comments reviewer",
  "interrogate reviewers",
  "trail reviewer pool",
  "arena cross-judge pool",
]);

const PI_CLAUDE_ALIASES = new Set(["opus", "fable", "sonnet", "haiku"]);

function canonicalRole(raw) {
  if (typeof raw !== "string") return null;
  const key = raw.trim().toLowerCase().replace(/\s+/g, " ");
  return ROLE_ALIASES.get(key) ?? null;
}

function bracketTag(text) {
  if (typeof text !== "string") return null;
  const match = /^\s*(?:(?:pr|issue)[ #/-]*[1-9]\d*[\s:,-]*)?\[([^\]]+)\]/i.exec(text);
  return match ? canonicalRole(match[1]) : null;
}

export function extractRole({
  description,
  role,
  taskName,
  prompt,
  subagentType,
} = {}) {
  for (const field of [description, role, taskName]) {
    const found = bracketTag(field);
    if (found) return found;
  }
  const directRole = canonicalRole(role);
  if (directRole) return directRole;
  if (typeof prompt === "string") {
    for (const line of prompt.split(/\r?\n/).slice(0, 4)) {
      const found = bracketTag(line);
      if (found) return found;
      const roleHeader = /^\s*role\s*:\s*(.+?)\s*$/i.exec(line);
      if (roleHeader) {
        const headerRole = canonicalRole(roleHeader[1]);
        if (headerRole) return headerRole;
      }
    }
  }
  if (typeof subagentType === "string") {
    if (/(?:^|[:/])comment-sicko$/i.test(subagentType))
      return "no-comments reviewer";
    if (/(?:^|[:/])thermo-nuclear-(?:code-quality-)?review-subagent$/i.test(subagentType))
      return "thermos reviewers";
  }
  if (typeof prompt === "string") {
    if (/\b(?:read|follow|load)\b[^\n]*poteto-mode\/references\/agents\/comment-sicko\.md/i.test(prompt))
      return "no-comments reviewer";
    if (/\b(?:read|follow|load)\b[^\n]*thermo-nuclear-(?:code-quality-)?review\/SKILL\.md/i.test(prompt))
      return "thermos reviewers";
  }
  return null;
}

function shellQuote(value) {
  return /^[a-zA-Z0-9_./:@-]+$/.test(value)
    ? value
    : `'${String(value).replaceAll("'", "'\\''")}'`;
}

function formatEntry(entry) {
  const name = entry.model ?? "default";
  const effort = entry.effort ? `@${entry.effort}` : "";
  return `${name}${effort} on harness "${entry.harness}"`;
}

function formatNativeEntry(entry) {
  const name = entry.model ?? "default";
  const effort = entry.effort ? `@${entry.effort}` : "";
  return `${name}${effort}`;
}

function formatDenyReason({
  session,
  toolName,
  role,
  explicitModel,
  sheetPath,
  entries,
  nativeEntries,
  cwd,
}) {
  const first = entries[0];
  const access = role && READ_ROLES.has(role) ? "read" : "write";
  const target = entries.map(formatEntry).join(", ");
  const roleArg = role ? ` --role ${shellQuote(role)}` : "";
  const modelArg = first.model ? ` --model ${shellQuote(first.model)}` : "";
  const effortArg = first.effort ? ` --effort ${shellQuote(first.effort)}` : "";
  const cwdArg = cwd ? ` --cwd ${shellQuote(cwd)}` : "";
  const paneCmd =
    `node ${shellQuote(paneScript)} launch --session ${shellQuote(session)} --name <handle>${roleArg}` +
    ` --harness ${shellQuote(first.harness)}${modelArg}${effortArg} --access ${access} --brief <brief-file>${cwdArg}`;
  const subject = nativeEntries?.length
    ? `requested model "${explicitModel}" is not one of the native seats for role "${role}" in ${sheetPath} (native: ${nativeEntries.map(formatNativeEntry).join(", ")}; foreign: ${target})`
    : explicitModel
      ? `requested model "${explicitModel}"${role ? ` for role "${role}"` : ""} resolves to ${target}`
      : `role "${role}" resolves in ${sheetPath} to ${target}`;
  const lead = nativeEntries?.length
    ? `Blocked by pstack foreign-harness guard: ${subject}. Do not substitute another native model for a foreign seat.`
    : `Blocked by pstack foreign-harness guard: ${subject}, which ${session}'s native ${toolName} tool cannot run. Do not fall back to ${session}'s built-in subagent tool or session model.`;
  return (
    `${lead} ` +
    `Read ${foreignGuide} and launch it via T3 Code (t3-task.mjs) or a multiplexer pane: ${paneCmd}`
  );
}

function rawRoleText(sheetText, role) {
  for (const raw of sheetText.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("```")) continue;
    const sep = line.indexOf(":");
    if (sep < 0) continue;
    if (line.slice(0, sep).trim() === role) return line.slice(sep + 1).trim();
  }
  if (Object.hasOwn(fallbackRoles, role)) {
    return rawRoleText(sheetText, fallbackRoles[role]);
  }
  return null;
}

export function checkNativeDispatch({
  session,
  cwd = process.cwd(),
  description,
  role,
  taskName,
  prompt,
  subagentType,
  model,
  toolName = "subagent",
  piAliases,
  sheetText: providedSheetText,
  sheetPath: providedSheetPath,
  env = process.env,
  home = homedir(),
} = {}) {
  if (env?.PSTACK_FOREIGN_GUARD === "off") return { allow: true };
  let runtime = session || "claude";
  if (runtime === "claude" && env?.MINIMAX_PLUGIN_ROOT) runtime = "minimax";
  const matchedRole = extractRole({
    description,
    role,
    taskName,
    prompt,
    subagentType,
  });

  let resolvedExplicit = null;
  if (typeof model === "string" && model.trim()) {
    const trimmed = model.trim();
    const base = trimmed.split("@")[0];
    const skipPiAlias =
      runtime === "pi" &&
      !trimmed.includes("->") &&
      (PI_CLAUDE_ALIASES.has(base) || Boolean(piAliases?.has?.(base)));
    if (!skipPiAlias) {
      try {
        const resolved = resolveEntry(parseEntry(trimmed), { session: runtime });
        if (resolved.harness) {
          return {
            allow: false,
            role: matchedRole,
            resolved: [resolved],
            reason: formatDenyReason({
              session: runtime,
              toolName,
              role: matchedRole,
              explicitModel: trimmed,
              entries: [resolved],
              cwd,
            }),
          };
        }
        resolvedExplicit = { raw: trimmed, resolved };
      } catch {
        // Leave unknown/native model strings to the host tool's own validator.
      }
    } else {
      resolvedExplicit = { raw: trimmed, resolved: { model: base, effort: null } };
    }
  }

  if (!matchedRole) return { allow: true };

  let sheetText = typeof providedSheetText === "string" ? providedSheetText : null;
  let sheetPath = providedSheetPath ?? "the active pstack model sheet";
  if (sheetText === null) {
    let found;
    try {
      found = findSheet({ session: runtime, cwd, env, home });
    } catch {
      return { allow: true };
    }
    if (!found?.path) return { allow: true };
    sheetPath = found.path;
    sheetText = readSheetText(found.path);
  }
  if (!sheetText) return { allow: true };

  let entries;
  try {
    entries = resolveRole(sheetText, matchedRole, undefined, { session: runtime });
  } catch {
    return { allow: true };
  }
  if (!entries.length) return { allow: true };

  const rawText = rawRoleText(sheetText, matchedRole);
  const rawParsed = rawText
    ? rawText.split(",").map((part) => {
        try {
          return parseEntry(part);
        } catch {
          return null;
        }
      })
    : [];
  const isNative = (entry, index) => {
    if (!entry.harness) return true;
    const parsed = rawParsed[index];
    if (runtime === "pi" && parsed && !parsed.harness) {
      if (PI_CLAUDE_ALIASES.has(parsed.model)) return true;
      if (
        piAliases &&
        typeof piAliases.has === "function" &&
        piAliases.has(parsed.model)
      ) {
        return true;
      }
    }
    return false;
  };
  const nativeEntries = entries.filter((entry, index) => isNative(entry, index));
  const foreignEntries = entries.filter((entry, index) => !isNative(entry, index));
  if (foreignEntries.length > 0 && nativeEntries.length === 0) {
    return {
      allow: false,
      role: matchedRole,
      sheetPath,
      resolved: foreignEntries,
      reason: formatDenyReason({
        session: runtime,
        toolName,
        role: matchedRole,
        sheetPath,
        entries: foreignEntries,
        cwd,
      }),
    };
  }
  if (
    foreignEntries.length > 0 &&
    nativeEntries.length > 0 &&
    resolvedExplicit?.resolved?.model &&
    resolvedExplicit.resolved.model !== "inherit" &&
    nativeEntries.every((entry) => entry.model !== null && entry.model !== "inherit") &&
    !nativeEntries.some((entry) => entry.model === resolvedExplicit.resolved.model)
  ) {
    return {
      allow: false,
      role: matchedRole,
      sheetPath,
      resolved: foreignEntries,
      reason: formatDenyReason({
        session: runtime,
        toolName,
        role: matchedRole,
        explicitModel: resolvedExplicit.raw,
        sheetPath,
        entries: foreignEntries,
        nativeEntries,
        cwd,
      }),
    };
  }
  return { allow: true, role: matchedRole };
}

export function evaluateHookPayload(runtime, payload, { env = process.env, home = homedir() } = {}) {
  if (!payload || typeof payload !== "object") return { allow: true };
  let toolName = "";
  let args = null;
  let cwd = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : process.cwd();

  if (runtime === "agy") {
    toolName = payload.toolCall?.name ?? payload.tool_name ?? "";
    args = payload.toolCall?.args ?? payload.tool_input ?? null;
    if (!payload.cwd && Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]) {
      cwd = payload.workspacePaths[0];
    }
    if (toolName !== "invoke_subagent" || !args || typeof args !== "object") {
      return { allow: true };
    }
    return checkNativeDispatch({
      session: "agy",
      cwd,
      role: args.Role,
      prompt: args.Prompt,
      subagentType: args.TypeName,
      model: args.Model,
      toolName,
      env,
      home,
    });
  }

  toolName = payload.tool_name ?? payload.toolName ?? "";
  args = payload.tool_input ?? payload.toolArgs ?? null;
  if (!args || typeof args !== "object") return { allow: true };

  if (runtime === "codex") {
    if (toolName !== "spawn_agent") return { allow: true };
    return checkNativeDispatch({
      session: "codex",
      cwd,
      description: args.description,
      taskName: args.task_name,
      prompt: args.message ?? args.prompt,
      subagentType: args.agent_type,
      model: args.model,
      toolName,
      env,
      home,
    });
  }

  if (!/^(Agent|Task|task)$/.test(toolName)) return { allow: true };
  return checkNativeDispatch({
    session: runtime,
    cwd,
    description: args.description,
    prompt: args.prompt,
    subagentType: args.subagent_type ?? args.agent_type ?? args.agent_name,
    model: args.model,
    toolName,
    env,
    home,
  });
}

function main() {
  const runtime = process.argv[2] || "claude";
  let raw = "";
  try {
    raw = readFileSync(0, "utf8");
  } catch {
    if (runtime === "agy") process.stdout.write("{}\n");
    return;
  }
  let payload;
  try {
    payload = raw.trim() ? JSON.parse(raw) : null;
  } catch {
    if (runtime === "agy") process.stdout.write("{}\n");
    return;
  }
  let verdict = { allow: true };
  try {
    verdict = evaluateHookPayload(runtime, payload);
  } catch {
    verdict = { allow: true };
  }
  if (verdict.allow) {
    if (runtime === "agy") process.stdout.write("{}\n");
    return;
  }
  if (runtime === "agy") {
    process.stdout.write(JSON.stringify({ decision: "deny", reason: verdict.reason }) + "\n");
    return;
  }
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: verdict.reason,
      },
    }) + "\n",
  );
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href
) {
  main();
}
