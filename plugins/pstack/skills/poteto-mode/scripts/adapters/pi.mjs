import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { files, parseLog, roleTag, timestamp } from "./index.mjs";

export const id = "pi";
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

const sessionName = (path) =>
  basename(path, ".jsonl").replace(/^\d{4}-\d\d-\d\dT[^_]+_/, "");

export function sessions(root, { cwd, sessionId, transcriptPath }) {
  if (transcriptPath)
    return [
      {
        path: transcriptPath,
        sessionId: sessionId ?? sessionName(transcriptPath),
      },
    ];
  if (!sessionId && !cwd) return [];
  const dir = join(root, "sessions");
  const encoded =
    cwd && "--" + cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--";
  return files(dir, 2)
    .filter(
      (path) =>
        path.endsWith(".jsonl") &&
        (sessionId
          ? sessionName(path) === sessionId
          : basename(dirname(path)) === encoded)
    )
    .map((path) => ({ path, sessionId: sessionName(path) }));
}

export function locateSessions(options = {}) {
  const { home = homedir(), env = process.env } = options;
  const root = env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent");
  return sessions(root, options).flatMap((parent) => {
    if (!/^[\w-]+$/.test(parent.sessionId)) return [parent];
    const children = files(join(root, "pstack", parent.sessionId, "agents"))
      .filter((p) => p.endsWith(".jsonl"))
      .map((path) => ({
        path,
        agentId: sessionName(path),
        sessionId: sessionName(path),
        kind: "subagent",
      }));
    return [parent, ...children];
  });
}

function message(m, log) {
  if (!m) return;
  log.ts = timestamp(m.timestamp, log.ts);
  if (m.role === "assistant") {
    log.observe(m.model, m.thinkingLevel ?? m.effort);
    const u = m.usage;
    if (u)
      log.usage({
        input: u.input,
        output: u.output,
        cacheRead: u.cacheRead,
        cacheWrite: u.cacheWrite,
      });
    if (m.stopReason === "error" || m.errorMessage) log.error(m.errorMessage);
    if (Array.isArray(m.content))
      for (const block of m.content) {
        if (block?.type === "toolCall")
          log.start(block.id, block.name, block.arguments);
      }
  } else if (m.role === "toolResult") {
    log.finish(m.toolCallId, {
      name: m.toolName,
      failed: m.isError,
      message: m.content,
      exitCode: m.details?.exitCode,
    });
  }
}

// A branch keeps its ancestor's model and thinking level. Every executed
// reply costs tokens, including replies on branches the user later left.
export function parseIncremental(path, cursor, ctx = {}) {
  let branches;
  const result = parseLog(path, cursor, ctx, (row, log) => {
    if (row.type === "session") {
      log.state.sessionId = row.id;
      return;
    }
    const entry = row.id && Object.hasOwn(row, "parentId");
    if (entry) {
      branches ??= new Map(log.state.branches);
      if (branches.has(row.id)) return;
      const [model, effort] = branches.get(row.parentId) ?? [];
      log.state.model = model;
      log.state.effort = effort;
    }
    switch (row.type) {
      case "model_change":
        log.observe(row.modelId ?? row.model);
        break;
      case "thinking_level_change":
        log.observe(null, row.thinkingLevel);
        break;
      case "message":
      case "message_end":
        log.messageId = row.id ?? row.message?.id ?? log.messageId;
        message(row.message, log);
        break;
      case "tool_execution_start":
        log.start(row.toolCallId, row.toolName, row.args);
        break;
      case "tool_execution_end":
        log.finish(row.toolCallId, {
          name: row.toolName,
          failed: row.isError,
          message: row.result?.content ?? row.result?.error,
          exitCode: row.result?.details?.exitCode,
          durationMs: row.durationMs,
        });
        break;
      case "custom": {
        const agent = row.data?.agent;
        if (row.customType === "pstack-agents" && agent?.sessionId) {
          log.spawn({
            agentId: agent.id,
            sessionId: agent.sessionId,
            role: roleTag(agent.description),
            requestedModel: agent.model,
            requestedEffort: agent.thinking,
            startedAt: agent.startedAt,
          });
        }
        break;
      }
      case "error":
        log.error(row.message ?? row.error);
        break;
    }
    if (entry) branches.set(row.id, [log.state.model, log.state.effort]);
  });
  if (branches) result.nextCursor.extra.branches = [...branches];
  return result;
}
