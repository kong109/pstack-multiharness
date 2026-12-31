import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { files, json, parseLog, query, roleTag, timestamp } from "./index.mjs";

export const id = "muse";
export const capabilities = {
  input: true,
  output: true,
  cacheRead: true,
  cacheWrite: true,
  effort: false,
  toolCalls: true,
  subagents: true,
  incremental: true,
};

export function locateSessions({
  cwd,
  sessionId,
  env = process.env,
  home = homedir(),
  transcriptPath,
} = {}) {
  const root = join(env.XDG_DATA_HOME || join(home, ".local", "share"), "muse");
  let sessions = [];
  if (transcriptPath) sessions.push({ path: transcriptPath, sessionId });
  else if (sessionId || cwd) {
    const rows = query(
      join(root, "session-index.db"),
      "SELECT session_id, session_log_path, workspace_root FROM sessions WHERE " +
        (sessionId ? "session_id = ?" : "workspace_root = ?"),
      sessionId || cwd
    );
    sessions = rows
      .filter((r) => r.session_log_path && (!cwd || r.workspace_root === cwd))
      .map((r) => ({
        path: resolve(root, r.session_log_path),
        sessionId: r.session_id,
      }));
    if (sessionId && !rows.length) {
      sessions = files(join(root, "sessions"), 6)
        .filter(
          (path) =>
            basename(path) === "session.jsonl" &&
            basename(dirname(path)) === sessionId
        )
        .map((path) => ({ path, sessionId }));
    }
  }
  if (sessions.length !== 1 || basename(sessions[0].path) !== "session.jsonl")
    return sessions;
  const dir = dirname(sessions[0].path);
  sessions[0].sessionId ??= basename(dir);
  for (const path of files(join(dir, "subagent"), 1)) {
    if (basename(path) !== "session.jsonl") continue;
    const agentId = basename(dirname(path));
    sessions.push({
      path,
      agentId,
      sessionId: agentId,
      kind: "subagent",
      spawnDepth: 1,
    });
  }
  return sessions;
}

function visit(row, log) {
  if (Array.isArray(row.children)) {
    for (const child of row.children) {
      const record = json(child.record_json);
      if (record) visit(record, log);
    }
    return;
  }
  log.ts = timestamp(row.recorded_at ?? row.timestamp, log.ts);
  log.messageId = row.id ?? log.messageId;
  const payload = row.payload ?? row;
  const event =
    payload.event ??
    payload.record ??
    (typeof payload.message === "object" ? payload.message : null) ??
    payload;
  const kind = event.kind ?? event.type;
  log.observe(event.model_id ?? event.model ?? row.model);
  const usage =
    event.usage ??
    row.usage ??
    (event.input_tokens != null || event.output_tokens != null ? event : null);
  if (usage && (kind === "model_completed" || !row.payload)) {
    log.usage({
      input: usage.input_tokens ?? usage.input,
      output: usage.output_tokens ?? usage.output,
      cacheRead:
        usage.cache_read_tokens ?? usage.cached_tokens ?? usage.cacheRead,
      cacheWrite: usage.cache_write_tokens ?? usage.cacheWrite,
    });
  }
  const calls = kind === "tool_call" ? [event] : event.tool_calls;
  for (const call of Array.isArray(calls) ? calls : []) {
    const callId = call.call_id ?? call.id;
    const args = call.args ?? call.arguments ?? call.input;
    log.start(callId, call.name, args);
    if (call.name === "subagent_spawn") {
      const input = typeof args === "string" ? json(args) : args;
      (log.state.spawns ??= {})[callId] = roleTag(
        input?.description ?? input?.role ?? input?.objective
      );
    }
  }
  if (payload.kind === "tool_batch_effect" && event.task_id && event.call_id) {
    log.start(event.call_id, event.tool_name);
    (log.state.tasks ??= {})[event.task_id] = event.call_id;
  }
  if (
    payload.kind === "task" &&
    ["failed", "completed", "succeeded"].includes(kind)
  ) {
    const callId = log.state.tasks?.[event.task_id];
    if (kind === "failed") {
      if (callId) {
        log.finish(callId, { failed: true, message: event.reason });
        (log.state.failed ??= {})[callId] = true;
        delete log.state.spawns?.[callId];
      } else log.error(event.reason);
    }
    if (callId) delete log.state.tasks[event.task_id];
  }
  const results = kind === "tool_result" ? [event] : event.results;
  for (const result of Array.isArray(results) ? results : []) {
    const callId = result.tool_call_id ?? result.call_id;
    if (log.state.failed?.[callId]) {
      delete log.state.failed[callId];
      continue;
    }
    const failed = result.is_error === true || !!result.error;
    log.finish(callId, {
      failed,
      message: result.error ?? result.text,
      exitCode: result.exit_code,
    });
    if (Object.hasOwn(log.state.spawns ?? {}, callId)) {
      const output = json(result.text) ?? result;
      const agentId =
        output.subagent_id ?? output.agent_id ?? output.session_id;
      if (agentId && !failed)
        log.spawn({ agentId, role: log.state.spawns[callId] });
      delete log.state.spawns[callId];
    }
  }
  if (kind === "error") log.error(event.message ?? event.error);
}

export function parseIncremental(filePath, cursor, ctx = {}) {
  return parseLog(filePath, cursor, ctx, visit);
}
