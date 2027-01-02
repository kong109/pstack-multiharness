#!/usr/bin/env node
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  getAdapter,
  issueTag,
  query,
  roleTag,
  unavailable,
} from "./adapters/index.mjs";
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

function ownershipKey(harness, path, sessionId) {
  if (!path) return null;
  if (harness === "opencode" && /\.(?:db|sqlite3?)$/i.test(path) && sessionId)
    return `opencode:${path}\0${sessionId}`;
  return `file:${path}`;
}

// Reused checkouts hold one session per agent that ran there. Take the only one
// created during this agent's own lifetime, and guess nothing when two fit.
function sessionDuring(roots, agent) {
  const from = Date.parse(agent?.started_at);
  const to = agent?.finished_at ? Date.parse(agent.finished_at) : Infinity;
  const matches = roots.filter(({ createdAt }) => {
    const at = Date.parse(createdAt);
    // Codex stores whole seconds.
    return at >= Math.floor(from / 1000) * 1000 && at <= to;
  });
  return matches.length === 1 ? matches[0] : null;
}

function discover(adapter, harness, context, item, queue, owned, reserved) {
  const id = item.agentId;
  const sessions =
    adapter?.locateSessions({
      ...context,
      transcriptPath: item.path,
      sessionId: item.sessionId,
      ambient: Boolean(item.ambient),
    }) ?? [];
  const roots = sessions.filter((s) => !s.agentId);
  let session =
    roots.length === 1 && !roots[0].createdAt
      ? roots[0]
      : sessionDuring(roots, item.agent);
  if (!item.path && session) {
    const key = ownershipKey(harness, session.path, session.sessionId);
    const owner = key && owned.get(key);
    const sessionOwner =
      !item.sessionId &&
      session.sessionId &&
      reserved.get(`${harness}\0${session.sessionId}`);
    if ((owner && owner !== id) || (sessionOwner && sessionOwner !== id))
      session = null;
  }
  const path = session?.path ?? item.path;
  const sessionId = session?.sessionId ?? item.sessionId;
  const key = ownershipKey(harness, path, sessionId);
  if (key && !owned.has(key)) owned.set(key, id);
  if (sessionId && item.kind !== "subagent") {
    const rkey = `${harness}\0${sessionId}`;
    if (!reserved.has(rkey)) reserved.set(rkey, id);
  }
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
        claimedSeeded: true,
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

// The next tackle run that this session leads takes over from its start.
function nextRunStart({ runId, runsDir }, { started_at }, { session_id }) {
  if (!session_id) return Infinity;
  const startedAt = Date.parse(started_at);
  const starts = readdirSync(runsDir, { withFileTypes: true }).flatMap(
    (entry) => {
      const file = join(runsDir, entry.name, "run.sqlite");
      const stat =
        entry.isDirectory() &&
        entry.name !== runId &&
        statSync(file, { throwIfNoEntry: false });
      // A file that last changed before this run started is an older run.
      if (!(stat?.mtimeMs >= startedAt)) return [];
      return query(
        file,
        `SELECT r.started_at FROM runs r JOIN tackle_runs t USING (run_id)
         JOIN agents a ON a.agent_id = r.root_agent_id WHERE a.session_id = ?`,
        session_id
      ).map((row) => Date.parse(row.started_at));
    }
  );
  return Math.min(...starts.filter((start) => start > startedAt));
}

// The end of a tackle run's share of its lead's session. A run that tackle
// joined belongs to that whole session, so it has no such end.
function shareEnd(current, run, root, finishedAt) {
  if (run.workflow_tags !== '["tackle"]') return;
  const end = Math.max(
    Date.parse(run.ended_at) || 0,
    Date.parse(finishedAt) || 0
  );
  const until = Math.min(end || Infinity, nextRunStart(current, run, root) - 1);
  return until === Infinity ? undefined : new Date(until).toISOString();
}

function collector(options) {
  if (!sqliteAvailable()) return;
  const current = resolveCurrentRun(options);
  if (!current) return;
  const { runId, runsDir } = current;
  const data = readRun(
    { runId, runsDir },
    { only: ["runs", "agents", "ingest_cursors"] }
  );
  const agents = new Map(data.agents.map((a) => [a.agent_id, a]));
  const currentAgentId = current.agentId ?? data.runs[0]?.root_agent_id;
  const owned = new Map();
  const reserved = new Map();
  for (const agent of data.agents) {
    const h = agent.actual_harness ?? agent.requested_harness;
    const key = ownershipKey(h, agent.transcript_path, agent.session_id);
    if (key) owned.set(key, agent.agent_id);
    if (agent.session_id && agent.kind !== "subagent")
      reserved.set(`${h}\0${agent.session_id}`, agent.agent_id);
  }
  const cursors = new Map(
    data.ingest_cursors.map((c) => [
      [c.agent_id, c.transcript_path].join("\n"),
      c,
    ])
  );
  const visited = new Set();
  // One session can lead several tackle runs, one after another.
  const [run] = data.runs;
  const tackled = JSON.parse(run?.workflow_tags ?? "[]").includes("tackle");

  function collect(agentId, override = {}) {
    if (visited.has(agentId)) return;
    const root = agents.get(agentId);
    const harness =
      override.harness ?? root?.actual_harness ?? root?.requested_harness;
    const adapter = getAdapter(harness);
    const isCurrent = agentId === currentAgentId;
    const cwd =
      override.cwd ?? root?.worktree ?? (isCurrent ? process.cwd() : undefined);
    const claimed = new Set();
    const leads = tackled && root && agentId === run.root_agent_id;
    const since = leads ? run.started_at : undefined;
    const until = leads
      ? shareEnd(current, run, root, options.finishedAt)
      : undefined;
    const queue = [
      {
        agentId,
        path: override.transcriptPath ?? root?.transcript_path,
        sessionId: override.sessionId ?? root?.session_id,
        ambient: isCurrent,
        agent: root,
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
      const { path, sessionId } = discover(
        adapter,
        harness,
        context,
        item,
        queue,
        owned,
        reserved
      );
      const cursor = cursors.get([id, path].join("\n"));
      const result =
        adapter && path
          ? adapter.parseIncremental(path, cursor, {
              ...context,
              agentId: id,
              sessionId,
              claimed,
              since,
              until,
              claimedSeeded: Boolean(item.claimedSeeded),
              isFork: item.isFork,
              sessions: queue,
              model: prior?.actual_model,
              effort: prior?.actual_effort,
              startedAt:
                item.startedAt ?? prior?.started_at ?? root?.started_at,
            })
          : unavailable();
      const idle =
        result.nextCursor &&
        !result.usageBuckets.length &&
        !result.toolCalls.length &&
        !result.errors.length &&
        !result.subagents.length;
      if (since && id !== agentId && !prior && idle) continue;
      const ctx = { ...current, agentId: id, env: options.env, cwd };
      const started = record(
        "agent.started",
        {
          parentId: item.parentId,
          kind: item.kind,
          role: item.role,
          issueNum: issueTag(item.meta?.description),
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
      const finishedAt =
        item.meta?.finished === true &&
        !result.clipped &&
        result.nextCursor?.extra.ts;
      if (finishedAt && finishedAt !== prior?.finished_at)
        record("agent.finished", { finishedAt }, ctx);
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
    agentId: currentAgentId,
  };
}

export function collectAgent(options = {}) {
  const run = collector(options);
  return run?.collect(options.agentId ?? run.agentId, options);
}

export function collectRun(options = {}) {
  const run = collector(options);
  if (!run) return [];
  const kindOrder = (kind) =>
    kind === "root" ? 0 : kind === "subagent" ? 2 : 1;
  const agents = [...run.agents.values()].sort(
    (a, b) =>
      kindOrder(a.kind) - kindOrder(b.kind) ||
      String(a.started_at ?? "").localeCompare(String(b.started_at ?? "")) ||
      String(a.agent_id).localeCompare(String(b.agent_id))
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
