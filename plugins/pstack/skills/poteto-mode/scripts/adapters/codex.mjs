import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  files,
  json,
  parseLog,
  query,
  roleTag,
  timestamp,
} from "./index.mjs";

export const id = "codex";
export const capabilities = {
  input: true,
  output: true,
  cacheRead: true,
  cacheWrite: false,
  effort: true,
  toolCalls: true,
  subagents: true,
  incremental: true,
};

// Subagent threads share their parent's folder but are not sessions of their own.
function threadsIn(db, cwd) {
  const rows = query(db, "SELECT * FROM threads WHERE cwd=?", cwd);
  return rows.filter((row) => !String(row.source).startsWith('{"subagent"'));
}

export function locateSessions({
  cwd,
  sessionId,
  env = process.env,
  home = homedir(),
  transcriptPath,
  ambient = true,
} = {}) {
  if (transcriptPath) return [{ path: transcriptPath, sessionId }];
  const root = env.CODEX_HOME || join(home, ".codex");
  if (!sessionId && ambient) sessionId = env.CODEX_THREAD_ID;
  if (!sessionId && !cwd) return [];
  for (const db of files(root)
    .filter((p) => /^state_\d+\.sqlite$/.test(basename(p)))
    .reverse()) {
    const rows = sessionId
      ? query(db, "SELECT rollout_path FROM threads WHERE id=?", sessionId)
      : threadsIn(db, cwd);
    if (rows.length)
      return rows.flatMap((row) => {
        let path = row.rollout_path;
        if (!path?.match(/\.jsonl(\.zst)?$/)) return [];
        if (!existsSync(path) && existsSync(path + ".zst")) path += ".zst";
        return [
          {
            path,
            sessionId: row.id ?? sessionId,
            // Only a folder search is a guess that needs checking.
            createdAt: sessionId ? undefined : timestamp(row.created_at),
          },
        ];
      });
  }
  if (!sessionId) return [];
  const matches = ["sessions", "archived_sessions"]
    .flatMap((dir) => files(join(root, dir), 3))
    .filter((path) => {
      if (!/\.jsonl(\.zst)?$/.test(path)) return false;
      const stem = basename(path).replace(/\.jsonl(\.zst)?$/, "");
      return (
        stem === sessionId ||
        stem.endsWith("-" + sessionId) ||
        stem.includes("-" + sessionId + "_")
      );
    });
  return matches.length === 1 ? [{ path: matches[0], sessionId }] : [];
}

function usage(info, log) {
  const total = info?.total_token_usage;
  const report = total ?? info?.last_token_usage;
  if (!report) return;
  const next = {
    input: report.input_tokens,
    output: report.output_tokens,
    cacheRead: report.cached_input_tokens,
  };
  const prior = total && log.state.totals;
  const delta = {};
  for (const [k, n] of Object.entries(next)) {
    if (!Number.isSafeInteger(n) || n < 0) {
      next[k] = prior?.[k];
      continue;
    }
    const before = prior?.[k] ?? 0;
    delta[k] = n >= before ? n - before : n;
  }
  if (total) log.state.totals = next;
  if (
    !Object.keys(delta).length ||
    (prior && Object.values(delta).every((n) => n === 0))
  )
    return;
  if (delta.input != null)
    delta.input = Math.max(0, delta.input - (delta.cacheRead ?? 0));
  log.usage(delta);
}

function toolResult(data, log) {
  const raw = data.output;
  const result = typeof raw === "string" ? json(raw) : raw;
  const match =
    typeof raw === "string" &&
    raw.match(/(?:Process exited with code|Exit code:?)\s*(-?\d+)/i);
  const exitCode =
    result?.metadata?.exit_code ??
    result?.exit_code ??
    data.exit_code ??
    (match ? Number(match[1]) : null);
  log.finish(data.call_id, {
    failed:
      data.is_error ||
      data.status === "failed" ||
      result?.is_error ||
      !!result?.error,
    exitCode,
    durationMs: result?.metadata?.duration_ms ?? data.duration_ms,
    message: result?.error ?? result?.output ?? raw,
  });
}

export function parseIncremental(path, cursor, ctx = {}) {
  return parseLog(path, cursor, ctx, (row, log) => {
    const data = row.payload ?? row;
    if (row.type === "session_meta") {
      log.state.sessionId = data.id;
      log.observe(data.model, data.effort);
    } else if (row.type === "turn_context") {
      log.observe(data.model, data.effort);
      log.messageId = data.turn_id;
    } else if (data.type === "token_count") {
      usage(data.info ?? data, log);
    } else if (["function_call", "custom_tool_call"].includes(data.type)) {
      log.start(data.call_id, data.name, data.arguments ?? data.input);
    } else if (
      ["function_call_output", "custom_tool_call_output"].includes(data.type)
    ) {
      toolResult(data, log);
    } else if (data.type === "error") {
      log.error(data.message ?? data.error);
    } else if (data.type === "collab_agent_spawn_end" && data.new_thread_id) {
      log.spawn({
        agentId: data.new_thread_id,
        sessionId: data.new_thread_id,
        role: roleTag(data.prompt),
        requestedModel: data.model,
        requestedEffort: data.reasoning_effort,
      });
    }
  });
}
