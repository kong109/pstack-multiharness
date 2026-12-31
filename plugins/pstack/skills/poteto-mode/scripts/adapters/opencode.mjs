import { homedir } from "node:os";
import { join } from "node:path";
import { json, parseLog, query, roleTag, timestamp } from "./index.mjs";

export const id = "opencode";
export const capabilities = {
  input: true,
  output: true,
  cacheRead: true,
  cacheWrite: true,
  effort: true,
  toolCalls: true,
  subagents: true,
  incremental: false,
};

const database = /\.(?:db|sqlite3?)$/i;

function sessions(path, { sessionId, cwd }) {
  if (!sessionId && !cwd) return [];
  const where = sessionId ? "id = ?" : "directory = ? AND parent_id IS NULL";
  const rows = ["session_v2", "session"]
    .flatMap((table) =>
      query(
        path,
        `SELECT id, time_updated, '${table}' AS storage FROM ${table}
         WHERE ${where} ORDER BY time_updated DESC, id DESC`,
        sessionId || cwd
      )
    )
    .sort((a, b) => b.time_updated - a.time_updated);
  const byId = new Map();
  for (const row of rows) if (!byId.has(row.id)) byId.set(row.id, row);
  return [...byId.values()];
}

export function locateSessions({
  cwd,
  sessionId,
  env = process.env,
  home = homedir(),
  transcriptPath,
} = {}) {
  if (transcriptPath && !database.test(transcriptPath))
    return [{ path: transcriptPath, sessionId }];
  const path =
    transcriptPath ||
    join(
      env.XDG_DATA_HOME || join(home, ".local", "share"),
      "opencode",
      "opencode.db"
    );
  return sessions(path, { cwd, sessionId }).map((found) => ({
    path,
    sessionId: found.id,
  }));
}

function snapshot(path, ctx) {
  const found = sessions(path, ctx)[0];
  if (!found) return;
  const v2 = found.storage === "session_v2";
  const prefix = v2 ? "session_" : "";
  const rows = query(
    path,
    `SELECT m.id, m.data, m.time_created, p.data AS part, ${v2 ? "p.call_id" : "NULL"} AS call_id
     FROM ${prefix}message m LEFT JOIN ${prefix}part p
       ON p.message_id = m.id AND p.session_id = m.session_id
       AND ${v2 ? "p.type" : "json_extract(p.data, '$.type')"} = 'tool'
     WHERE m.session_id = ? AND ${v2 ? "m.type" : "json_extract(m.data, '$.role')"} = 'assistant'
     ORDER BY ${v2 ? "m.seq, p.ordinal" : "m.time_created, m.id, p.time_created, p.id"}`,
    found.id
  );
  const messages = new Map();
  for (const row of rows) {
    if (!messages.has(row.id)) {
      const info = {
        ...json(row.data),
        id: row.id,
        role: "assistant",
        time_created: row.time_created,
      };
      messages.set(row.id, { info, parts: [] });
    }
    if (row.part) {
      const part = { callID: row.call_id, ...json(row.part) };
      messages.get(row.id).parts.push(part);
    }
  }
  const children = query(
    path,
    `SELECT id FROM ${found.storage} WHERE parent_id = ?`,
    found.id
  );
  return { messages: [...messages.values()], children };
}

function visit(row, log) {
  if (Array.isArray(row.children)) {
    for (const child of row.children) log.spawn({ agentId: child?.id });
  }
  const base = log.ts;
  for (const message of Array.isArray(row.messages) ? row.messages : [row]) {
    const info = message?.info;
    if (info?.role !== "assistant") continue;
    const created = timestamp(info.time?.created ?? info.time_created, base);
    log.ts = created;
    log.messageId = info.id;
    log.ref = info.id ?? log.ref;
    const effort = info.variant ?? info.model?.variant;
    log.observe(info.modelID ?? info.model?.id, effort);
    const { tokens, error } = info;
    if (tokens)
      log.usage({
        effort: effort ?? "",
        input: tokens.input,
        output: tokens.output,
        cacheRead: tokens.cache?.read,
        cacheWrite: tokens.cache?.write,
      });
    if (error)
      log.error(error.data?.message ?? error.message ?? error.name ?? error);
    if (!Array.isArray(message.parts)) continue;
    for (const part of message.parts) {
      if (part?.type !== "tool" || !part.state) continue;
      const { state } = part;
      const name = part.tool ?? part.name;
      const callId = part.callID ?? part.id;
      const start = state.time?.start ?? part.time?.ran ?? part.time?.created;
      const end = state.time?.end ?? part.time?.completed;
      log.ts = timestamp(start, created);
      log.start(callId, name, state.input);
      if (name === "task" || name === "subagent") {
        const child = state.metadata?.sessionID ?? state.metadata?.sessionId;
        if (child)
          log.spawn({
            agentId: child,
            role: roleTag(state.input?.description),
          });
      }
      if (state.status === "running" || state.status === "pending") continue;
      const failed = state.status === "error" || state.status === "failed";
      log.ts = timestamp(end, log.ts);
      log.finish(callId, {
        name,
        failed,
        message: state.error ?? (failed ? state.content : null),
        exitCode: state.metadata?.exit,
        durationMs:
          Number.isFinite(start) && Number.isFinite(end) ? end - start : null,
      });
    }
  }
}

export function parseIncremental(filePath, cursor, ctx = {}) {
  return parseLog(filePath, cursor, ctx, visit, {
    snapshot: database.test(filePath)
      ? () => snapshot(filePath, ctx)
      : undefined,
  });
}
