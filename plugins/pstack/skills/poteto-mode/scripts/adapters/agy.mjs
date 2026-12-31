import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { files, parseLog, query, readJson, roleTag } from "./index.mjs";

export const id = "agy";
export const capabilities = {
  input: true,
  output: true,
  cacheRead: true,
  cacheWrite: false,
  effort: false,
  toolCalls: true,
  subagents: true,
  incremental: true,
};

const transcript = (brain, id) =>
  join(brain, id, ".system_generated", "logs", "transcript.jsonl");

function children(path) {
  const system = dirname(dirname(path));
  if (basename(system) !== ".system_generated") return [];
  const dir = join(system, "subagents");
  const brain = dirname(dirname(system));
  const agents = new Map();
  for (const file of files(dir, 3)) {
    if (!file.endsWith(".json") && !file.endsWith(".jsonl")) continue;
    const meta = file.endsWith(".json") ? readJson(file) : undefined;
    const agentId =
      meta?.conversationId ??
      (basename(file) === "transcript.jsonl"
        ? file.slice(dir.length + 1).split(/[\\/]/)[0]
        : basename(file).replace(/\.(jsonl|json)$/, ""));
    if (!/^[\w-]+$/.test(agentId)) continue;
    const prior = agents.get(agentId);
    agents.set(agentId, {
      agentId,
      sessionId: agentId,
      kind: "subagent",
      path: meta ? (prior?.path ?? transcript(brain, agentId)) : file,
      meta: meta
        ? { ...meta, toolUseId: "step:" + meta.spawnStepIndex }
        : prior?.meta,
      role: roleTag(meta?.subagentDescriptor?.role) ?? prior?.role,
    });
  }
  return [...agents.values()];
}

export function locateSessions({
  sessionId,
  transcriptPath,
  cwd,
  home = homedir(),
} = {}) {
  const root = join(home, ".gemini", "antigravity-cli");
  if (!transcriptPath && !sessionId && cwd) {
    const rows = query(
      join(root, "conversation_summaries.db"),
      "SELECT conversation_id FROM conversation_summaries, json_each(workspace_uris) WHERE value=? AND parent_conversation_id='' ",
      pathToFileURL(cwd).href
    );
    if (rows.length === 1) sessionId = rows[0].conversation_id;
  }
  if (!transcriptPath && (!sessionId || !/^[\w-]+$/.test(sessionId))) return [];
  const path = transcriptPath ?? transcript(join(root, "brain"), sessionId);
  return [{ path, sessionId }, ...children(path)];
}

export function parseIncremental(path, cursor, ctx = {}) {
  const sessions = ctx.sessions ?? children(path);
  return parseLog(path, cursor, ctx, (row, log) => {
    const usage = row.usage ?? row;
    log.observe(row.model);
    if (row.step_index != null) log.messageId = String(row.step_index);
    if (
      usage.input_tokens != null ||
      usage.output_tokens != null ||
      usage.cache_read_tokens != null
    ) {
      log.usage({
        input: usage.input_tokens,
        output: usage.output_tokens,
        cacheRead: usage.cache_read_tokens,
        cacheWrite: null,
      });
    }
    // A planner's batch of N calls owns the following N GENERIC steps.
    const calls = Array.isArray(row.tool_calls) ? row.tool_calls : [];
    for (const [index, call] of calls.entries()) {
      if (!call?.name) continue;
      const step = Number(row.step_index) + 1 + index;
      const key = call.id ?? call.tool_call_id ?? "step:" + step;
      const args = call.args ?? call.arguments;
      log.start(key, call.name, args);
      if (call.name === "invoke_subagent") {
        const child = sessions.find((s) => s.meta?.spawnStepIndex === step);
        log.spawn({
          toolUseId: key,
          agentId: child?.agentId ?? args?.ConversationId,
          path: child?.path,
          role: roleTag(args?.Role ?? args?.description) ?? child?.role,
          requestedModel: args?.Model,
        });
      }
    }
    if (row.type === "GENERIC" || row.type === "tool_result") {
      if (row.status === "RUNNING") return;
      const key = row.tool_call_id ?? "step:" + row.step_index;
      if (row.type === "GENERIC" && !log.hasPending(key)) {
        if (row.error) log.error(row.error);
        return;
      }
      log.finish(key, {
        name: row.tool_name,
        failed:
          row.is_error ||
          !!row.error ||
          ["ERROR", "FAILED", "CANCELED"].includes(row.status),
        message: row.error ?? row.content,
        exitCode: row.exit_code,
      });
    } else if (row.error) log.error(row.error);
  });
}
