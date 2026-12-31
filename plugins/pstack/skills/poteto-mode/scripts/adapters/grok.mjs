import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  files,
  json,
  parseLog,
  readJson,
  roleTag,
  timestamp,
} from "./index.mjs";

export const id = "grok";
export const capabilities = {
  input: true,
  output: true,
  cacheRead: true,
  cacheWrite: true,
  effort: true,
  toolCalls: true,
  subagents: true,
  incremental: true,
};

const logs = [
  "updates.jsonl",
  "usage.json",
  "chat_history.jsonl",
  "events.jsonl",
];

export function locateSessions({
  cwd,
  sessionId,
  env = process.env,
  home = homedir(),
  transcriptPath,
} = {}) {
  if (transcriptPath) return [{ path: transcriptPath, sessionId }];
  if (!cwd && !sessionId) return [];
  const root = join(env.GROK_HOME || join(home, ".grok"), "sessions");
  const scope = cwd && join(root, encodeURIComponent(cwd));
  const paths = scope ? files(scope, 1) : files(root, 2);
  if (scope && sessionId)
    paths.push(
      ...files(root, 1).filter(
        (path) =>
          dirname(path) === root || basename(dirname(path)) === sessionId
      )
    );
  const sessions = new Map();
  for (const path of paths) {
    const name = basename(path);
    if (!/\.jsonl?$/.test(name)) continue;
    const nested = dirname(path) !== root && dirname(path) !== scope;
    if (nested && !logs.includes(name)) continue;
    const key = nested
      ? basename(dirname(path))
      : name.replace(/\.jsonl?$/, "");
    if (sessionId ? key !== sessionId : dirname(path) === root) continue;
    const priority = nested
      ? logs.indexOf(name)
      : name.endsWith(".jsonl")
        ? 1
        : 2;
    if (!sessions.has(key) || priority < sessions.get(key).priority)
      sessions.set(key, { path, priority });
  }
  return [...sessions].map(([sessionId, { path }]) => ({ path, sessionId }));
}

function count(log, usage, model) {
  const entries = Object.entries(usage.modelUsage ?? {});
  if (!entries.length) entries.push([model, usage]);
  if (!model && entries.length === 1) log.observe(entries[0][0]);
  for (const [name, detail] of entries) {
    if (!detail) continue;
    const tokens = entries.length === 1 ? { ...usage, ...detail } : detail;
    const input =
      tokens.inputTokens ??
      tokens.input_tokens ??
      tokens.prompt_tokens ??
      tokens.input;
    const cacheRead =
      tokens.cachedReadTokens ??
      tokens.cache_read_tokens ??
      tokens.cache_read_input_tokens ??
      tokens.cached_input_tokens ??
      tokens.prompt_tokens_details?.cached_tokens ??
      tokens.input_tokens_details?.cached_tokens ??
      tokens.cacheRead;
    log.usage({
      model: name,
      calls: tokens.modelCalls,
      input: input == null ? null : Math.max(0, input - (cacheRead ?? 0)),
      output:
        tokens.outputTokens ??
        tokens.output_tokens ??
        tokens.completion_tokens ??
        tokens.output,
      cacheRead,
      cacheWrite:
        tokens.cacheCreationTokens ??
        tokens.cache_write_tokens ??
        tokens.cache_creation_input_tokens ??
        tokens.cacheWrite,
    });
  }
}

function start(log, callId, name, args) {
  log.start(callId, name, args);
  if (name === "spawn_subagent") {
    const input = typeof args === "string" ? json(args) : args;
    (log.state.spawns ??= {})[callId] = {
      role: roleTag(input?.description),
      requestedModel: input?.model,
    };
  }
}

function visit(row, log) {
  const update =
    row.params?.update ??
    row.update ??
    (typeof row.message === "object" ? row.message : null) ??
    row;
  const kind = update.sessionUpdate ?? update.type;
  log.ts = timestamp(
    update.endedAt ?? row.timestamp ?? row.ts ?? row.timestamp_us,
    log.ts
  );
  log.messageId = update.prompt_id ?? update.id ?? row.id ?? log.messageId;
  const model =
    update.primaryModelId ?? update.model_id ?? update.model ?? row.model;
  log.observe(
    model,
    update.reasoning_effort ?? update.reasoningEffort ?? update.effort
  );
  const usage =
    update.usage ??
    row.usage ??
    (update.modelUsage ||
    update.inputTokens != null ||
    update.outputTokens != null
      ? update
      : undefined);
  if (usage && (!update.sessionUpdate || kind === "turn_completed"))
    count(log, usage, model);
  for (const call of Array.isArray(update.tool_calls)
    ? update.tool_calls
    : []) {
    const tool = call.function ?? call;
    start(log, call.id, tool.name, tool.arguments);
  }
  const callId = update.toolCallId ?? update.tool_call_id ?? update.id;
  const name =
    update._meta?.["x.ai/tool"]?.name ?? update.tool_name ?? update.name;
  if (kind === "tool_call")
    start(log, callId, name, update.rawInput ?? update.arguments);
  if (
    kind === "tool_result" ||
    kind === "tool_completed" ||
    (["tool_call", "tool_call_update"].includes(kind) &&
      ["failed", "completed"].includes(update.status))
  ) {
    const raw = update.rawOutput ?? update.content;
    const out = typeof raw === "string" ? json(raw) : raw;
    const failed =
      update.status === "failed" ||
      update.outcome === "error" ||
      update.is_error === true ||
      !!update.error ||
      !!out?.error;
    log.finish(callId, {
      name,
      failed,
      message:
        out?.error?.message ??
        out?.error ??
        update.error ??
        update.content ??
        raw,
      exitCode: out?.exit_code,
      durationMs: update.duration_ms,
    });
    const spawn = log.state.spawns?.[callId];
    if (spawn) {
      const agentId = out?.subagent_id ?? out?.agent_id ?? out?.task_id;
      if (!failed && agentId) log.spawn({ agentId, ...spawn });
      delete log.state.spawns[callId];
    }
  } else if (kind === "error") log.error(update.message ?? update.error);
}

export function parseIncremental(filePath, cursor, ctx = {}) {
  const summary =
    logs.includes(basename(filePath)) &&
    readJson(join(dirname(filePath), "summary.json"));
  return parseLog(filePath, cursor, ctx, (row, log) => {
    log.state.sessionId ??= row.params?.sessionId ?? row.sessionId;
    log.observe(
      row.session?.primaryModelId ??
        log.state.model ??
        summary?.current_model_id,
      log.state.effort ?? summary?.reasoning_effort
    );
    const entries = Array.isArray(row)
      ? row
      : (row.turns ??
        row.messages ?? [row.session?.modelUsage ? row.session : row]);
    if (Array.isArray(entries))
      for (const item of entries) if (item) visit(item, log);
  });
}
