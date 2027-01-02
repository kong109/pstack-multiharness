import { existsSync, lstatSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  agentDbPath,
  leafDbPath,
  readRun,
  resolveCurrentRun,
  runDbPath,
  sqliteAvailable,
  totalsOf,
} from "../../poteto-mode/scripts/ledger.mjs";
import { laneRuns } from "../../poteto-mode/scripts/ledger-pull.mjs";

const defaultDirectory = (env) =>
  env.PSTACK_RUNS_DIR || join(homedir(), ".agents", "pstack", "runs");
const sqlite = sqliteAvailable() && (await import("node:sqlite"));

function time(value) {
  if (!Number.isFinite(Date.parse(value)))
    throw new Error("Expected an ISO date or timestamp");
  return new Date(value).toISOString();
}

function safeTime(value, fallback) {
  for (const candidate of [value, fallback]) {
    if (candidate != null && Number.isFinite(Date.parse(candidate)))
      return new Date(candidate).toISOString();
  }
  return null;
}

function existingAgentScope(runId, candidate, runsDir) {
  if (!candidate) return undefined;
  try {
    const data = readRun({ runId, runsDir });
    if (data?.agents?.some((a) => a.agent_id === candidate)) return candidate;
  } catch {
    // Fall back to full run when an inherited agent ID is not recorded yet.
  }
  return undefined;
}

function describe(run) {
  const tags = JSON.parse(run.workflow_tags);
  return {
    runId: run.run_id,
    rootAgentId: run.root_agent_id,
    repo: run.repo,
    tags,
    status: run.status,
    startedAt: run.started_at,
    endedAt: run.ended_at,
    active: !run.ended_at && run.status === "active",
  };
}

// The root leaf can tag or finish a run before it merges into run.sqlite.
// The switcher needs those two headers, not the contents of every live leaf.
function runHeader(file, runId) {
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return;
  const mode = existsSync(file + "-wal") ? "?mode=ro" : "?mode=ro&immutable=1";
  const db = new sqlite.DatabaseSync(pathToFileURL(file).href + mode, {
    readOnly: true,
  });
  try {
    db.exec("PRAGMA trusted_schema=OFF");
    return db.prepare("SELECT * FROM runs WHERE run_id=?").get(runId);
  } finally {
    db.close();
  }
}

// Every tackle run that belongs to a lane of this run, with that lane.
function linkedRuns(data, runsDir) {
  const lanes = new Map(
    data.agents
      .filter((agent) => agent.kind === "lane")
      .map((agent) => [agent.lane ?? agent.agent_id, agent]),
  );
  if (!lanes.size) return [];
  const started = [...lanes].map(([handle, lane]) => [handle, lane.started_at]);
  return laneRuns(runsDir, JSON.stringify(started))
    .filter((run) => run.runId !== data.runs[0].run_id)
    .map((run) => ({ ...run, lane: lanes.get(run.handle) }));
}

export function laneRunIds({ runId, runsDir }) {
  return linkedRuns(readRun({ runId, runsDir }), runsDir).map(
    (run) => run.runId,
  );
}

function withLanes(data, runsDir) {
  const merged = { ...data };
  // A lane that started over has several tackle runs. Keep the one updated last.
  const latest = new Map();
  for (const run of linkedRuns(data, runsDir)) {
    const prior = latest.get(run.handle);
    if (!prior || run.updatedAt > prior.updatedAt) latest.set(run.handle, run);
  }
  const linked = [...latest.values()];
  for (const { runId, lane } of linked) {
    const run = readRun({ runId, runsDir });
    const rootId = run.runs[0].root_agent_id;
    const root = run.agents.find((agent) => agent.agent_id === rootId);
    // The lane and its tackle lead can be one session, counted once.
    if (root.session_id && root.session_id === lane.session_id)
      merged.usage_buckets = merged.usage_buckets.filter(
        (row) => row.agent_id !== lane.agent_id,
      );
    root.parent_id ??= lane.agent_id;
    for (const [table, rows] of Object.entries(run))
      if (table !== "runs") merged[table] = [...merged[table], ...rows];
  }
  return {
    data: merged,
    laneOf: new Map(linked.map(({ runId, handle }) => [runId, handle])),
  };
}

export function listRuns({
  runsDir = defaultDirectory(process.env),
  repo,
  includeAll = false,
  since,
} = {}) {
  const from = since && time(since);
  if (!sqliteAvailable())
    throw new Error("Use Node 22.5 or newer with node:sqlite enabled.");
  if (!existsSync(runsDir)) return [];
  const runs = [];
  for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[\w.-]+$/.test(entry.name)) continue;
    const runId = entry.name;
    try {
      const root = runHeader(runDbPath(runId, { runsDir }), runId);
      if (!root) continue;
      const leaf =
        root.root_agent_id &&
        runHeader(leafDbPath(runId, root.root_agent_id, { runsDir }), runId);
      const run = describe(
        leaf && leaf.updated_at >= root.updated_at ? leaf : root,
      );
      if (repo && repo !== run.repo) continue;
      if (from && time(run.endedAt || new Date().toISOString()) < from)
        continue;
      const tagged = run.tags.some(
        (tag) => tag !== "session-only" && tag !== "session",
      );
      if (includeAll || tagged) runs.push(run);
    } catch {
      // A pruned or incomplete sibling should not prevent opening a known run.
    }
  }
  return runs.sort(
    (a, b) =>
      b.startedAt.localeCompare(a.startedAt) || a.runId.localeCompare(b.runId),
  );
}

export function findActiveOrLatestRun({
  runsDir,
  cwd,
  env = process.env,
  runId,
  agentId,
  repo,
  includeAll,
  since,
} = {}) {
  const current = resolveCurrentRun({ runsDir, cwd, env, runId });
  const directory = resolve(
    runsDir || current?.runsDir || defaultDirectory(env),
  );
  if (
    current &&
    (runId || existsSync(runDbPath(current.runId, { runsDir: directory })))
  ) {
    const inherited = !env.PSTACK_RUN || current.runId === env.PSTACK_RUN;
    const inheritedScope =
      (inherited && env.PSTACK_AGENT_ID) || current.agentId;
    const scope =
      agentId || existingAgentScope(current.runId, inheritedScope, directory);
    if (scope) agentDbPath(current.runId, scope, { runsDir: directory });
    if (
      runId ||
      (!repo && !since) ||
      listRuns({ runsDir: directory, repo, includeAll: true, since }).some(
        (run) => run.runId === current.runId,
      )
    ) {
      return { runId: current.runId, agentId: scope, runsDir: directory };
    }
  }
  const runs = listRuns({ runsDir: directory, repo, includeAll, since });
  const newest = runs.find((run) => run.active) ?? runs[0];
  // Prefer the run that launched the newest run's lane: it shows every lane.
  const launcher =
    newest?.active &&
    runs.find(
      (run) =>
        run.active &&
        linkedRuns(
          readRun({ runId: run.runId, runsDir: directory }),
          directory,
        ).some((linked) => linked.runId === newest.runId),
    );
  const latest = launcher || newest;
  return latest
    ? {
        runId: latest.runId,
        agentId:
          agentId ??
          (current
            ? undefined
            : existingAgentScope(
                latest.runId,
                env.PSTACK_AGENT_ID || undefined,
                directory,
              )),
        runsDir: directory,
      }
    : null;
}

const eventTables = {
  usage_buckets: "usage.bucket",
  tool_calls: "tool.call",
  errors: "error",
  hook_events: "hook.event",
  issue_synopses: "issue.synopsis",
  pr_links: "pr.linked",
  decisions: "decision",
  lane_status: "lane.status",
  tackle_rounds: "tackle.round",
  sync_watermarks: "sync.watermark",
};

// Usage is often collected long after it was spent. Place each hourly bucket at
// the end of its hour, never later than it was recorded or the run ended.
function spentAt(bucket, endedAt) {
  const hour = Date.parse(bucket.hour);
  const recorded = bucket.ts ?? bucket.updated_at;
  if (!Number.isFinite(hour)) return recorded;
  const limits = [recorded, endedAt]
    .map((ts) => Date.parse(ts))
    .filter((ms) => ms >= hour);
  return new Date(Math.min(hour + 3600000, ...limits)).toISOString();
}

function timeline(data) {
  const events = [];
  function add(type, ts, record) {
    const { seq_ms, updated_at, ...fields } = record;
    const iso = safeTime(ts, updated_at);
    if (!iso) return;
    events.push({ ts: iso, type, data: fields });
  }
  for (const row of data.agents) {
    const { finished_at, outcome, verdict, ...start } = row;
    add("agent.started", row.started_at, start);
    if (finished_at)
      add("agent.finished", finished_at, {
        agent_id: row.agent_id,
        finished_at,
        outcome,
        verdict,
      });
  }
  for (const [table, type] of Object.entries(eventTables)) {
    for (const row of data[table])
      add(
        type,
        table === "usage_buckets"
          ? spentAt(row, data.runs[0].ended_at)
          : (row.ts ?? row.updated_at),
        row,
      );
  }
  for (const row of data.pr_outcomes) {
    const {
      repo,
      pr_num,
      title,
      opened_at,
      merged_at,
      closed_at,
      timeline_json,
      ...result
    } = row;
    const pr = { repo, pr_num, title };
    const entries = JSON.parse(timeline_json);
    const change = (ts, kind, status) => {
      const iso = safeTime(ts);
      if (
        iso &&
        !entries.some((e) => {
          const entryIso = safeTime(e.ts ?? e.at);
          return entryIso === iso && [kind, status].includes(e.kind);
        })
      )
        add("pr.outcome", iso, { ...pr, kind, status });
    };
    change(opened_at, "open", "opened");
    for (const entry of entries) {
      const entryIso = safeTime(entry.ts ?? entry.at, row.fetched_at);
      const startIso = safeTime(entry.startedAt);
      const entryKind = String(entry.kind ?? "")
        .toLowerCase()
        .replace(/[. -]/g, "_");
      if (
        startIso &&
        entryIso &&
        startIso < entryIso &&
        /^gate_(passed|failed|cancelled)$/.test(entryKind)
      ) {
        add("pr.outcome", startIso, {
          ...pr,
          kind: "gate_started",
          startedAt: startIso,
          check: entry.check,
          headSha: entry.headSha,
        });
      }
      const normalized = { ...entry, ...pr };
      if ("startedAt" in entry) {
        if (startIso) normalized.startedAt = startIso;
        else delete normalized.startedAt;
      }
      add("pr.outcome", entry.ts ?? entry.at ?? row.fetched_at, normalized);
    }
    change(merged_at, "merge", "merged");
    if (!merged_at) change(closed_at, "close", "closed");
    add("pr.outcome", merged_at ?? closed_at ?? row.fetched_at, {
      ...pr,
      ...result,
      opened_at,
      merged_at,
      closed_at,
      kind: "summary",
    });
  }
  return events.sort((a, b) => a.ts.localeCompare(b.ts));
}

function commandsFor(event, agents, ctx) {
  const quote = (value) =>
    /^[\w.][\w.-]*$/.test(value)
      ? value
      : "'" + value.replaceAll("'", "'\\''") + "'";
  const id = event.data.agent_id;
  const agent = agents.get(id);
  const commands = [];
  let handle = event.data.handle;
  const visited = new Set();
  for (
    let row = agent;
    row && !visited.has(row);
    row = agents.get(row.parent_id)
  ) {
    visited.add(row);
    handle ||= row.lane || (row.kind === "lane" && row.agent_id);
    if (row.kind === "pane")
      commands.push("pane-agent peek --name " + quote(row.agent_id));
  }
  if (handle)
    commands.push(
      "lane capture " + quote(handle),
      "lane send " + quote(handle) + " '...'",
    );
  const files =
    id && /^[\w-][\w.-]*$/.test(id)
      ? [leafDbPath(ctx.runId, id, ctx), agentDbPath(ctx.runId, id, ctx)]
      : [];
  commands.push(
    "sqlite3 -readonly " +
      quote(files.find(existsSync) || runDbPath(ctx.runId, ctx)),
  );
  return commands;
}

function collectAlerts(events, data, ctx, baseline = []) {
  const agents = new Map(data.agents.map((a) => [a.agent_id, a]));
  const alerts = [];
  const lanes = new Map();
  for (const event of baseline) {
    if (event.type !== "lane.status") continue;
    const { ts, data: row } = event;
    lanes.delete(row.handle);
    if (/^(stall(ed)?|block(ed)?|error|fail(ed)?)$/i.test(row.kind)) {
      lanes.set(row.handle, {
        kind: row.kind,
        ts,
        index: -1,
        commands: commandsFor(event, agents, ctx),
      });
    }
  }
  alerts.push(...lanes.values());
  for (const [index, event] of events.entries()) {
    const { type, ts, data: row } = event;
    let kind;
    if (type === "lane.status") {
      const previous = lanes.get(row.handle);
      if (previous) previous.until = ts;
      lanes.delete(row.handle);
      if (/^(stall(ed)?|block(ed)?|error|fail(ed)?)$/i.test(row.kind))
        kind = row.kind;
    } else if (type === "error") kind = "Error";
    else if (
      ["hook.event", "tool.call", "agent.finished"].includes(type) &&
      (row.exit_code ||
        /fail|error|block|stall|timeout/i.test(
          [row.status, row.outcome, row.verdict].join(" "),
        ))
    ) {
      kind = {
        "hook.event": "Hook failure",
        "tool.call": "Tool failure",
        "agent.finished": "Agent failure",
      }[type];
    }
    if (!kind) continue;
    const alert = {
      kind,
      ts,
      index,
      commands: commandsFor(event, agents, ctx),
    };
    if (type === "lane.status") lanes.set(row.handle, alert);
    alerts.push(alert);
  }
  return alerts;
}

export function buildSnapshot({
  runId,
  agentId,
  runsDir = defaultDirectory(process.env),
  since,
  repo,
  includeAll,
} = {}) {
  const ctx = { runId, agentId, runsDir: resolve(runsDir) };
  let data = readRun(ctx);
  if (!data)
    throw new Error("Use Node 22.5 or newer with node:sqlite enabled.");
  if (!data.runs.length) throw new Error("Run not found");
  if (agentId && !data.agents.some((a) => a.agent_id === agentId))
    throw new Error("Agent not found");
  const run = describe(data.runs[0]);
  if (repo && repo !== run.repo) throw new Error("Run not found");
  let laneOf = new Map();
  if (!agentId || agentId === run.rootAgentId)
    ({ data, laneOf } = withLanes(data, ctx.runsDir));
  const events = timeline(data);
  const summary = totalsOf(data, ctx);
  const start = time(run.startedAt);
  const end = time(
    run.active
      ? new Date().toISOString()
      : run.endedAt || events.at(-1)?.ts || start,
  );
  const endTs = events.at(-1)?.ts > end ? events.at(-1).ts : end;
  const from = since && time(since);
  const startTs = from && from > start ? from : start;
  if (startTs > endTs) throw new Error("No run data after the requested date");
  const runs = listRuns({ runsDir, repo: repo ?? run.repo, includeAll, since });
  if (!runs.some((r) => r.runId === runId)) runs.unshift(run);
  const first = events.findIndex((event) => event.ts >= startTs);
  const offset = first < 0 ? events.length : first;
  const visible = events.slice(offset);
  const baseline = events
    .slice(0, offset)
    .filter((e) =>
      [
        "agent.started",
        "agent.finished",
        "usage.bucket",
        "pr.linked",
        "pr.outcome",
        "lane.status",
        "sync.watermark",
      ].includes(e.type),
    );
  const issuePrs = new Map(
    data.pr_links
      .filter((link) => link.issue_num != null)
      .map((link) => [link.repo + "#" + link.issue_num, link.pr_num]),
  );
  const tackleRuns = (data.tackle_runs ?? []).map((tackle) => {
    let issues = [],
      landing = null,
      final = null;
    try {
      issues = JSON.parse(tackle.issues_json ?? "[]");
    } catch {
      issues = [];
    }
    try {
      landing = tackle.landing_json ? JSON.parse(tackle.landing_json) : null;
    } catch {
      landing = null;
    }
    try {
      final = tackle.final_json ? JSON.parse(tackle.final_json) : null;
    } catch {
      final = null;
    }
    return {
      runId: tackle.run_id,
      repo: tackle.repo,
      // A lane's own run names its branches tackle/<lane or run>/...
      lane:
        laneOf.get(tackle.run_id) ??
        /^tackle\/([^/]+)\//.exec(tackle.run_branch ?? "")?.[1] ??
        null,
      branch: tackle.run_branch || null,
      base: tackle.base_branch || null,
      startedAt: safeTime(tackle.started_at),
      aborted: tackle.abort_json != null,
      landingPr: landing?.pr ?? final?.pr ?? null,
      issues: Array.isArray(issues)
        ? issues.map((it) => ({
            number: it?.number ?? it?.issue ?? null,
            title: it?.title ?? null,
            pr:
              it?.pr ??
              it?.merged?.pr ??
              issuePrs.get(tackle.repo + "#" + it?.number) ??
              null,
          }))
        : [],
    };
  });
  return {
    runId,
    agentId: summary.agentId,
    run,
    runs,
    tackleRuns,
    laneRunIds: [...laneOf.keys()],
    fullRunAvailable: summary.agentId !== run.rootAgentId,
    startTs,
    endTs,
    since: from,
    includeAll: !!includeAll,
    totals: summary,
    baseline,
    events: visible,
    alerts: collectAlerts(visible, data, ctx, baseline),
    missing: {
      unreachableHosts: summary.missingHosts,
      unreported: summary.unreported,
      unlinkedPrs: summary.unlinkedPrs,
    },
  };
}
