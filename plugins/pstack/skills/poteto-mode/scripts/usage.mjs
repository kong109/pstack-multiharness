#!/usr/bin/env node
import { existsSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { getAdapter, roleTag, unavailable } from "./adapters/index.mjs";
import {
  readRun,
  record,
  resolveCurrentRun,
  sqliteAvailable,
} from "./ledger.mjs";
import { scrubText } from "./ledger-redact.mjs";

function persist(result, ctx, path, agent, cursor) {
  const { agentId } = ctx;
  const { source, nextCursor } = result;
  if (!nextCursor) {
    // A child can be announced before its log exists. A running transcript
    // can also disappear temporarily. Preserve the last good observations.
    if (path && (cursor || agent?.kind === "subagent")) {
      record(
        "ingest.cursor",
        {
          transcriptPath: path,
          extra: { ...JSON.parse(cursor?.extra_json ?? "{}"), source },
        },
        ctx
      );
      return;
    }
    record(
      "usage.bucket",
      {
        model: "",
        ts: agent?.started_at,
        calls: 0,
        input: null,
        output: null,
        cacheRead: null,
        cacheWrite: null,
        source,
      },
      ctx
    );
    return;
  }
  for (const bucket of result.usageBuckets)
    record("usage.bucket", { ...bucket, source }, ctx);
  for (const call of result.toolCalls)
    record("tool.call", { ...call, callId: agentId + ":" + call.callId }, ctx);
  for (const error of result.errors)
    record(
      "error",
      {
        ...error,
        errorId: agentId + ":" + error.errorId,
        toolCallId: error.toolCallId ? agentId + ":" + error.toolCallId : null,
      },
      ctx
    );
  // Commit progress last. Retrying any partially written batch replaces the
  // same cumulative buckets and agent-scoped event IDs.
  record("ingest.cursor", { transcriptPath: path, ...nextCursor }, ctx);
}

function discover(adapter, context, item, queue) {
  const id = item.agentId;
  const sessions =
    adapter?.locateSessions({
      ...context,
      transcriptPath: item.path,
      sessionId: item.sessionId,
    }) ?? [];
  const roots = sessions.filter((s) => !s.agentId);
  const session = roots.length === 1 ? roots[0] : null;
  const path = session?.path ?? item.path;
  const sessionId = session?.sessionId ?? item.sessionId;
  if (session)
    for (const child of sessions.filter((s) => s.agentId)) {
      if (queue.some((q) => q.agentId === child.agentId)) continue;
      const parentId =
        child.parentAgentId && child.parentAgentId !== sessionId
          ? child.parentAgentId
          : id;
      queue.push({
        ...child,
        parentId,
        role: child.role ?? roleTag(child.meta?.description),
      });
    }
  return { path, sessionId };
}

function linkChildren(queue, id, launches) {
  for (const launch of launches) {
    const child = queue.find(
      (q) =>
        (launch.agentId && q.agentId === launch.agentId) ||
        (launch.sessionId && q.sessionId === launch.sessionId) ||
        (launch.toolUseId && q.meta?.toolUseId === launch.toolUseId)
    );
    if (child?.agentId === id) continue;
    if (child) {
      child.role = launch.role ?? child.role;
      child.requestedModel = launch.requestedModel;
      child.requestedEffort = launch.requestedEffort;
      child.startedAt = launch.startedAt;
      if (launch.agentId) child.agentId = launch.agentId;
      if (!child.parentAgentId) child.parentId = id;
    } else if (launch.agentId) {
      queue.push({
        ...launch,
        sessionId: launch.sessionId ?? launch.agentId,
        parentId: id,
        kind: "subagent",
      });
    }
  }
}

function collector(options) {
  if (!sqliteAvailable()) return;
  const current = resolveCurrentRun(options);
  if (!current) return;
  const { runId, runsDir } = current;
  const data = readRun({ runId, runsDir });
  const agents = new Map(data.agents.map((a) => [a.agent_id, a]));
  const cursors = new Map(
    data.ingest_cursors.map((c) => [
      [c.agent_id, c.transcript_path].join("\n"),
      c,
    ])
  );
  const visited = new Set();

  function collect(agentId, override = {}) {
    if (visited.has(agentId)) return;
    const root = agents.get(agentId);
    const harness =
      override.harness ?? root?.actual_harness ?? root?.requested_harness;
    const adapter = getAdapter(harness);
    const cwd = override.cwd ?? root?.worktree ?? process.cwd();
    const claimed = new Set();
    const queue = [
      {
        agentId,
        path: override.transcriptPath ?? root?.transcript_path,
        sessionId: override.sessionId ?? root?.session_id,
      },
    ];
    const context = { cwd, home: options.home, env: options.env };
    let report;
    for (const item of queue) {
      const id = item.agentId;
      if (
        visited.has(id) ||
        typeof id !== "string" ||
        !/^[\w.-]+$/.test(id) ||
        id === "." ||
        id === ".."
      )
        continue;
      visited.add(id);
      const prior = agents.get(id);
      const { path, sessionId } = discover(adapter, context, item, queue);
      const cursor = cursors.get([id, path].join("\n"));
      const result =
        adapter && path
          ? adapter.parseIncremental(path, cursor, {
              ...context,
              agentId: id,
              sessionId,
              claimed,
              isFork: item.isFork,
              sessions: queue,
              model: prior?.actual_model,
              effort: prior?.actual_effort,
              startedAt:
                item.startedAt ?? prior?.started_at ?? root?.started_at,
            })
          : unavailable();
      const ctx = { ...current, agentId: id, env: options.env, cwd };
      const started = record(
        "agent.started",
        {
          parentId: item.parentId,
          kind: item.kind,
          role: item.role,
          requestedModel: item.requestedModel,
          requestedEffort: item.requestedEffort,
          harness,
          model: result.observedModel ?? undefined,
          effort: result.observedEffort ?? undefined,
          sessionId:
            result.nextCursor?.extra.sessionId ?? sessionId ?? undefined,
          transcriptPath: path ?? undefined,
          startedAt: item.startedAt,
        },
        ctx
      );
      persist(result, ctx, path, started ?? prior, cursor);
      if (id === agentId)
        report = {
          agentId: id,
          harness,
          source: result.source,
          transcriptPath: path,
        };
      linkChildren(queue, id, result.subagents);
    }
    return report;
  }
  return {
    agents,
    collect,
    agentId: current.agentId ?? data.runs[0]?.root_agent_id,
  };
}

export function collectAgent(options = {}) {
  const run = collector(options);
  return run?.collect(options.agentId ?? run.agentId, options);
}

export function collectRun(options = {}) {
  const run = collector(options);
  if (!run) return [];
  const agents = [...run.agents.values()].sort(
    (a, b) => Number(a.kind === "subagent") - Number(b.kind === "subagent")
  );
  return agents.map((agent) => run.collect(agent.agent_id)).filter(Boolean);
}

function cli([command, ...args]) {
  const { values } = parseArgs({
    args,
    options: {
      agent: { type: "string" },
      run: { type: "string" },
      harness: { type: "string" },
      transcript: { type: "string" },
      "runs-dir": { type: "string" },
    },
  });
  const options = { runId: values.run, runsDir: values["runs-dir"] };
  if (command === "collect-run") return collectRun(options);
  if (command !== "collect" || !values.agent)
    throw new Error("Expected collect --agent <id> or collect-run");
  return collectAgent({
    ...options,
    agentId: values.agent,
    harness: values.harness,
    transcriptPath: values.transcript,
  });
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url
) {
  try {
    const result = cli(process.argv.slice(2));
    if (result) console.log(JSON.stringify(result));
  } catch (error) {
    console.error("pstack usage: " + scrubText(error.message));
    process.exitCode = 1;
  }
}
