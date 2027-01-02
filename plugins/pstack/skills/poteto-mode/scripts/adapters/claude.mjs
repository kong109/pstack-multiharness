import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { files, json, parseLog, readJson, roleTag } from "./index.mjs";

export const id = "claude";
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

export const transcriptDir = (
  cwd,
  config = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude")
) => join(config, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));

export function ownerOrder(a, b) {
  return (
    Number(!!a.isFork) - Number(!!b.isFork) ||
    (a.spawnDepth ?? 1) - (b.spawnDepth ?? 1)
  );
}

export function locateSessions({
  cwd,
  sessionId: requestedId,
  env = process.env,
  home = homedir(),
  transcriptPath,
} = {}) {
  if (!transcriptPath && !cwd) return [];
  const roots = transcriptPath
    ? [transcriptPath]
    : files(
        transcriptDir(cwd, env.CLAUDE_CONFIG_DIR || join(home, ".claude")),
        1
      ).filter(
        (path) =>
          path.endsWith(".jsonl") &&
          (!requestedId || basename(path, ".jsonl") === requestedId)
      );
  return roots.flatMap((path) => {
    const sessionId = requestedId ?? basename(path, ".jsonl");
    const subdir = join(path.slice(0, -6), "subagents");
    const bases = new Set(
      files(subdir)
        .filter((f) => /^agent-.+\.(meta\.json|jsonl)$/.test(basename(f)))
        .map((f) => f.replace(/\.(meta\.json|jsonl)$/, ""))
    );
    const children = [...bases].map((base) => {
      const meta = readJson(base + ".meta.json") ?? {};
      return {
        agentId: basename(base).slice(6),
        sessionId,
        parentAgentId: meta.parentAgentId,
        kind: "subagent",
        path: base + ".jsonl",
        meta,
        isFork: meta.isFork,
        spawnDepth: meta.spawnDepth,
      };
    });
    return [{ path, sessionId }, ...children.sort(ownerOrder)];
  });
}

// All streamed fragments describe one reply. Only a larger output replaces
// its entire usage report, even if a later fragment zeros out the counters.
function reply(message, previous) {
  const u = message?.usage;
  if (
    !u ||
    message.model === "<synthetic>" ||
    (previous && (u.output_tokens ?? 0) <= (previous.output ?? 0))
  )
    return;
  return {
    model: message.model,
    input: u.input_tokens ?? null,
    cacheWrite: u.cache_creation_input_tokens ?? null,
    cacheRead: u.cache_read_input_tokens ?? null,
    output: u.output_tokens ?? null,
  };
}

export function spend(entries, claimed = new Set()) {
  const replies = new Map();
  for (const entry of entries) {
    if (entry.type !== "assistant") continue;
    const id = entry.message?.id ?? Symbol();
    if (claimed.has(id)) continue;
    const best = reply(entry.message, replies.get(id));
    if (best) replies.set(id, best);
  }
  const usage = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
  const ran = new Set();
  for (const [id, u] of replies) {
    claimed.add(id);
    for (const k of Object.keys(usage)) usage[k] += u[k] ?? 0;
    if (u.model) ran.add(u.model);
  }
  return { usage, ran: [...ran] };
}

function collectMessageIds(filePath, claimed) {
  if (!existsSync(filePath)) return;
  let text;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    return;
  }
  for (const line of text.split("\n")) {
    if (!line) continue;
    const row = json(line);
    const m = row?.message;
    if (
      row?.type === "assistant" &&
      m?.id &&
      m.usage &&
      m.model !== "<synthetic>"
    )
      claimed.add(m.id);
  }
}

function resolveSubagentContext(path, claimed, ctx) {
  const dir = dirname(path);
  const name = basename(path);
  if (basename(dir) !== "subagents" || !/^agent-.+\.jsonl$/.test(name)) {
    return Boolean(ctx.isFork);
  }
  const meta = readJson(path.replace(/\.jsonl$/, ".meta.json")) ?? {};
  const isFork = Boolean(ctx.isFork ?? meta.isFork);
  if (ctx.claimedSeeded) return isFork;
  const selfId = name.slice(6, -6);
  const self = {
    agentId: selfId,
    isFork: Boolean(meta.isFork),
    spawnDepth: meta.spawnDepth,
    parentAgentId: meta.parentAgentId,
  };
  const bases = new Set(
    files(dir)
      .filter((f) => /^agent-.+\.(meta\.json|jsonl)$/.test(basename(f)))
      .map((f) => f.replace(/\.(meta\.json|jsonl)$/, ""))
  );
  const siblings = [...bases].map((base) => {
    const m = readJson(base + ".meta.json") ?? {};
    return {
      agentId: basename(base).slice(6),
      path: base + ".jsonl",
      parentAgentId: m.parentAgentId,
      isFork: Boolean(m.isFork),
      spawnDepth: m.spawnDepth,
    };
  });
  const byId = new Map(siblings.map((s) => [s.agentId, s]));
  const ancestors = new Set();
  for (let cur = self.parentAgentId; cur && !ancestors.has(cur); ) {
    ancestors.add(cur);
    cur = byId.get(cur)?.parentAgentId;
  }
  collectMessageIds(dirname(dir) + ".jsonl", claimed);
  for (const sibling of siblings.sort(ownerOrder)) {
    if (sibling.agentId === selfId) continue;
    if (ancestors.has(sibling.agentId) || ownerOrder(sibling, self) < 0)
      collectMessageIds(sibling.path, claimed);
  }
  return isFork;
}

export function parseIncremental(path, cursor, ctx = {}) {
  const claimed = ctx.claimed ?? new Set();
  const isFork = resolveSubagentContext(path, claimed, ctx);
  let replies;
  const result = parseLog(path, cursor, ctx, (row, log) => {
    // Other records, such as api-request-blob, repeat these messages undated.
    if (row.type !== "assistant" && row.type !== "user") return;
    const m = row.message;
    if (!m || m.model === "<synthetic>") return;
    if (row.type === "assistant") {
      replies ??= new Map(log.state.replies);
      const previous = replies.get(m.id);
      if (!previous && claimed.has(m.id)) return;
      log.observe(m.model);
      const best = reply(m, previous);
      if (best) {
        best.ts = previous?.ts ?? log.ts;
        best.model = previous?.model ?? best.model;
        log.usage(best, previous);
        if (m.id) {
          replies.set(m.id, best);
          log.messageId = m.id;
        }
      }
    }
    if (!Array.isArray(m.content)) return;
    for (const block of m.content) {
      if (block?.type === "tool_use") {
        log.start(block.id, block.name, block.input);
        if (block.name === "Agent" || block.name === "Task") {
          log.spawn({
            toolUseId: block.id,
            role: roleTag(block.input?.description),
            requestedModel: block.input?.model,
            requestedEffort: block.input?.effort,
          });
        }
      } else if (block?.type === "tool_result") {
        if (isFork && !log.hasPending(block.tool_use_id)) continue;
        log.finish(block.tool_use_id, {
          failed: block.is_error,
          message: block.content,
          exitCode: row.toolUseResult?.exitCode,
        });
      }
    }
  });
  const state = result.nextCursor?.extra;
  if (state) {
    if (replies) state.replies = [...replies];
    for (const [id] of state.replies ?? []) claimed.add(id);
    const children = ctx.sessions ?? locateSessions({ transcriptPath: path });
    for (const launch of result.subagents) {
      const child = children.find(
        (item) => item.meta?.toolUseId === launch.toolUseId
      );
      if (child) {
        launch.agentId = child.agentId;
        launch.path = child.path;
        launch.role ??= roleTag(child.meta.description);
      }
    }
  }
  return result;
}
