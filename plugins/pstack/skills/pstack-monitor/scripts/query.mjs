import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  agentDbPath,
  descendants,
  leafDbPath,
  readRun,
  resolveCurrentRun,
  runDbPath,
  sqliteAvailable,
  subtree,
  totalsOf,
} from "../../poteto-mode/scripts/ledger.mjs";
import { laneRuns } from "../../poteto-mode/scripts/ledger-pull.mjs";

const paneAgent = fileURLToPath(
  new URL("../../poteto-mode/scripts/pane-agent.mjs", import.meta.url),
);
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

const later = (a, b) => (a > b ? a : b);

function parsed(json) {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

// The databases that hold a run: the run itself and every live leaf.
function runFiles({ runId, runsDir }) {
  const root = runDbPath(runId, { runsDir });
  const leaves = join(dirname(root), "leaves");
  const live = existsSync(leaves) ? readdirSync(leaves) : [];
  return [
    root,
    ...live
      .filter((name) => name.endsWith(".sqlite"))
      .sort()
      .map((name) => join(leaves, name)),
  ];
}

// Changes whenever one of these databases, or its write-ahead log, does.
function fileVersion(files) {
  return files
    .flatMap((file) => [file, file + "-wal"])
    .map((path) => {
      const stat = statSync(path, { throwIfNoEntry: false });
      return stat?.size
        ? [path, stat.ino, stat.size, stat.mtimeMs].join(":")
        : "";
    })
    .join("|");
}

// A page asks again every few seconds while most runs have long stopped
// changing. Keep what was read from a set of files until one of them changes.
function keeper(limit) {
  const kept = new Map();
  return (key, files, read) => {
    const version = fileVersion(files);
    const prior = kept.get(key);
    const entry =
      prior?.version === version ? prior : { version, value: read() };
    kept.delete(key);
    kept.set(key, entry);
    if (kept.size > limit) kept.delete(kept.keys().next().value);
    return entry.value;
  };
}
const keepRun = keeper(32),
  keepHeader = keeper(4000);

const rootOf = (data) =>
  data.agents.find((agent) => agent.agent_id === data.runs[0]?.root_agent_id);

// A run's rows and its agents' events. Callers share them, so never change them.
function loadRun({ runId, runsDir, parentId }) {
  const ctx = { runId, runsDir };
  const key = [runsDir, runId, parentId].join("\0");
  return keepRun(key, runFiles(ctx), () => {
    const data = readRun(ctx);
    if (!data) return null;
    const root = rootOf(data);
    if (root && parentId) root.parent_id ??= parentId;
    return { data, ...timeline(data) };
  });
}

function existingAgentScope(runId, candidate, runsDir) {
  if (!candidate) return undefined;
  try {
    const { data } = loadRun({ runId, runsDir });
    if (data.agents.some((a) => a.agent_id === candidate)) return candidate;
  } catch {
    // Fall back to full run when an inherited agent ID is not recorded yet.
  }
  return undefined;
}

// A lane's name, as its run branch or its worktree gives it.
function laneName(runId, branch, worktree) {
  const segment = /^tackle\/([^/]+)\//.exec(branch ?? "")?.[1];
  const folder = worktree?.split(/[\\/]/).findLast(Boolean);
  return (segment !== runId && segment) || folder || segment || null;
}

function describe(run) {
  const tags = JSON.parse(run.workflow_tags);
  const issues = [].concat(parsed(run.issues_json) ?? []);
  return {
    runId: run.run_id,
    rootAgentId: run.root_agent_id,
    repo: run.repo,
    tags,
    status: run.status,
    startedAt: run.started_at,
    endedAt: run.ended_at,
    active: !run.ended_at && run.status === "active",
    // A run that launched lanes is none of them, even if one joined it.
    lanes: run.lanes ?? 0,
    name: run.lanes
      ? null
      : laneName(run.run_id, run.run_branch, run.worktree),
    issue: issues.find((issue) => !issue?.merged)?.number ?? null,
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
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=2000");
    return db
      .prepare(
        `SELECT runs.*, run_branch, issues_json, agents.worktree,
           (SELECT COUNT(*) FROM agents WHERE kind = 'lane') AS lanes
         FROM runs LEFT JOIN tackle_runs USING (run_id)
         LEFT JOIN agents ON agents.agent_id = runs.root_agent_id
         WHERE runs.run_id = ?`,
      )
      .get(runId);
  } finally {
    db.close();
  }
}

function headerOf(runId, runsDir) {
  const read = (file) =>
    keepHeader("run\0" + file, [file], () => runHeader(file, runId));
  const run = read(runDbPath(runId, { runsDir }));
  const leaf =
    run?.root_agent_id && read(leafDbPath(runId, run.root_agent_id, { runsDir }));
  if (!leaf) return run;
  return {
    ...(leaf.updated_at >= run.updated_at ? leaf : run),
    worktree: leaf.worktree ?? run.worktree,
    run_branch: leaf.run_branch ?? run.run_branch,
    issues_json: leaf.issues_json ?? run.issues_json,
    lanes: run.lanes,
  };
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
  const { run_id: runId, ended_at: endedAt } = data.runs[0];
  const launcher = JSON.stringify({ runId, endedAt, lanes: started });
  return laneRuns(runsDir, launcher, (file, read) =>
    keepHeader("lane\0" + file, [file], read),
  )
    .filter((run) => run.runId !== data.runs[0].run_id)
    .map((run) => ({ ...run, lane: lanes.get(run.handle) }));
}

export function laneRunIds({ runId, runsDir }) {
  return linkedRuns(loadRun({ runId, runsDir }).data, runsDir).map(
    (run) => run.runId,
  );
}

// A run goes on for as long as the tackle run of one of its lanes does.
export function isActive({ runId, runsDir }) {
  return [runId, ...laneRunIds({ runId, runsDir })].some(
    (id) => describe(headerOf(id, runsDir)).active,
  );
}

// Names what a page would show, so it can ask again only when that changes.
export function snapshotVersion(ctx) {
  const files = [ctx.runId, ...laneRunIds(ctx)].flatMap((runId) =>
    runFiles({ runId, runsDir: ctx.runsDir }),
  );
  return createHash("sha256").update(fileVersion(files)).digest("hex");
}

const byTime = (a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0);
const prKey = (row) => row.repo + "#" + row.pr_num;
const isMerged = (row) => !!row.merged_at || /^merged$/i.test(row.state ?? "");

// Keeps one row for each key: the first one, unless a later one is better.
function pick(rows, keyOf, better) {
  const kept = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (!kept.has(key) || better(row, kept.get(key))) kept.set(key, row);
  }
  return kept;
}

const tokensIn = (row) =>
  (row.input_tokens ?? 0) +
  (row.output_tokens ?? 0) +
  (row.cache_read_tokens ?? 0) +
  (row.cache_write_tokens ?? 0);

// Tackle records each merge itself, so GitHub's answer can be missing. Older
// runs did not record when, only that it was before their last update.
function recordedMerges({ run_id, repo, updated_at, ...tackle }, rounds) {
  const merges = new Map(
    rounds
      .filter((row) => row.kind === "merge" && row.run_id === run_id)
      .map((row) => [row.issue_num, row.ts]),
  );
  const final = parsed(tackle.final_json);
  const done = [].concat(parsed(tackle.issues_json) ?? []).map((issue) => ({
    pr: issue?.merged?.pr,
    at: merges.get(issue?.number),
  }));
  done.push({ pr: final?.pr, at: final?.finishedAt });
  return done
    .filter(({ pr }) => pr)
    .map(({ pr, at }) => ({
      run_id,
      repo,
      pr_num: pr,
      merged_at: safeTime(at, updated_at),
    }));
}

// Puts a run together with the tackle runs of its lanes. An agent, an hour of
// usage or a PR can be recorded in more than one of them, and counts once.
function withLanes(loaded, { runsDir, agentId }) {
  // A lane that started over has several tackle runs. Keep the one updated last.
  const latest = new Map();
  for (const run of linkedRuns(loaded.data, runsDir)) {
    const prior = latest.get(run.handle);
    if (!prior || run.updatedAt > prior.updatedAt) latest.set(run.handle, run);
  }
  const lanes = [...latest.values()].map(({ runId, handle, lane }) => {
    const run = loadRun({ runId, runsDir, parentId: lane.agent_id });
    return { ...run, handle, lane, lead: rootOf(run.data) };
  });
  const parts = [loaded, ...lanes];
  const all = (table) => parts.flatMap((part) => part.data[table]);
  const leads = new Map(
    lanes.filter((run) => run.lead).map((run) => [run.lane.agent_id, run]),
  );
  const inLane = new Set(
    lanes.flatMap((run) => run.data.agents.map((agent) => agent.agent_id)),
  );

  // A lane is done when its tackle run is.
  const agents = loaded.data.agents
    .filter((agent) => !inLane.has(agent.agent_id))
    .map((agent) => {
      const run = leads.get(agent.agent_id);
      if (!run) return agent;
      const { agent_id: lead, outcome, verdict } = run.lead;
      const finished_at = run.lead.finished_at ?? run.data.runs[0].ended_at;
      return agent.finished_at || !finished_at
        ? { ...agent, lead }
        : { ...agent, lead, finished_at, outcome, verdict };
    })
    .concat(...lanes.map((run) => run.data.agents));

  // A lane and its tackle lead can be one session, recorded by both runs.
  const counted = (row) => {
    const run = leads.get(row.agent_id);
    const same = run?.lead.session_id === run?.lane.session_id;
    return same && run?.lane.session_id ? run.lead.agent_id : row.agent_id;
  };
  const usage = pick(
    all("usage_buckets"),
    (row) => [counted(row), row.model, row.effort, row.hour].join("\0"),
    (row, kept) =>
      row.calls === kept.calls
        ? tokensIn(row) > tokensIn(kept)
        : row.calls > kept.calls,
  );
  const links = pick(
    all("pr_links"),
    (row) => prKey(row) + "\0" + row.round,
    (row, kept) => kept.kind === "direct" && row.kind !== "direct",
  );
  const outcomes = pick(all("pr_outcomes"), prKey, (row, kept) =>
    isMerged(row) === isMerged(kept)
      ? row.fetched_at > kept.fetched_at
      : isMerged(row),
  );
  const tackles = all("tackle_runs"),
    rounds = all("tackle_rounds");
  for (const merge of tackles.flatMap((row) => recordedMerges(row, rounds))) {
    const known = outcomes.get(prKey(merge));
    if (!known || !isMerged(known))
      outcomes.set(prKey(merge), {
        title: null,
        opened_at: null,
        closed_at: null,
        failure_causes_json: "[]",
        timeline_json: "[]",
        fetched_at: merge.merged_at,
        ...known,
        ...merge,
        state: "MERGED",
      });
  }

  const empty = Object.keys(loaded.data).map((table) => [table, []]);
  const data = {
    ...Object.fromEntries(empty),
    runs: loaded.data.runs,
    agents,
    usage_buckets: [...usage.values()],
    pr_links: [...links.values()],
    pr_outcomes: [...outcomes.values()],
    issue_synopses: all("issue_synopses"),
    sync_watermarks: all("sync_watermarks"),
    tackle_runs: tackles,
    tackle_rounds: rounds,
  };
  if (agentId && !agents.some((agent) => agent.agent_id === agentId))
    throw new Error("Agent not found");
  const full = { ...data };
  subtree(data, agentId);

  const shown = new Set(data.agents.map((agent) => agent.agent_id));
  const partial = data.agents.length < full.agents.length;
  const logs = parts.flatMap(({ events }) =>
    events.filter(({ type, data: { agent_id } }) =>
      events === loaded.events &&
      inLane.has(agent_id) &&
      /^(tool.call|error)$/.test(type)
        ? false
        : !partial || shown.has(agent_id),
    ),
  );
  const ends = new Map(
    parts.map(({ data: { runs } }) => [runs[0].run_id, runs[0].ended_at]),
  );
  const seen = new Map(parts.flatMap((part) => [...part.seen]));
  return {
    data,
    full,
    lanes,
    ends,
    parts,
    events: logs.concat(rowEvents(data, ends, seen)).sort(byTime),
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
    try {
      const header = headerOf(entry.name, runsDir);
      if (!header) continue;
      const run = describe(header);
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

// A launcher keeps each of its lanes as an agent named by the lane's handle.
// Look for that before reading the whole run.
function launched(runId, lane, runsDir) {
  const handle = headerOf(lane, runsDir).worktree?.split(/[\\/]/).at(-1);
  if (!/^[\w-][\w.-]*$/.test(handle ?? "")) return false;
  return (
    (headerOf(runId, runsDir).lanes ||
      existsSync(leafDbPath(runId, handle, { runsDir })) ||
      existsSync(agentDbPath(runId, handle, { runsDir }))) &&
    laneRunIds({ runId, runsDir }).includes(lane)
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
        run !== newest &&
        launched(run.runId, newest.runId, directory),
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

const hasFailed = (row) =>
  !!row.exit_code ||
  /fail|error|block|stall|timeout/i.test(
    [row.status, row.outcome, row.verdict].join(" "),
  );

// Tables whose rows an agent wrote as it worked.
const logTables = {
  hook_events: "hook.event",
  decisions: "decision",
  lane_status: "lane.status",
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

function eventFor(type, ts, record) {
  const { seq_ms, updated_at, ...data } = record;
  const iso = safeTime(ts, updated_at);
  return iso ? [{ ts: iso, type, data }] : [];
}

// What a run's agents did, when each of them was seen doing it, and the spans
// in which at least one was busy.
function timeline(data) {
  const events = [],
    seen = new Map(),
    busy = [];
  const transcripts = new Map(
    data.agents.map((agent) => [agent.agent_id, agent.transcript_path]),
  );
  const errors = new Map(data.errors.map((row) => [row.tool_call_id, row]));
  const shownByCall = new Set();
  for (const row of data.tool_calls) {
    // Nine in ten events are tool calls, so send only what says something.
    const { call_id, run_id, ts, transcript_path, ...call } = row;
    const known = transcripts.get(call.agent_id) === transcript_path;
    const start = safeTime(ts, row.updated_at);
    if (!start) continue;
    let end = new Date(Date.parse(start) + (call.duration_ms ?? 0)).toISOString();
    const failed = hasFailed(call);
    if (failed) {
      // The call's own row keeps its start. It failed when its error says so.
      const error = errors.get(call_id);
      if (error) end = later(safeTime(error.ts, start), start);
      if (error?.category === "tool") shownByCall.add(error);
    }
    const [event] = eventFor("tool.call", failed ? end : start, {
      ...call,
      ...(failed && end > start && { started_at: start }),
      ...(!known && { transcript_path }),
    });
    for (const key in event.data)
      if (event.data[key] == null) delete event.data[key];
    events.push(event);
    busy.push([start, end]);
    const span = seen.get(call.agent_id);
    seen.set(call.agent_id, {
      first: span && span.first < start ? span.first : start,
      last: span ? later(span.last, end) : end,
    });
  }
  for (const row of data.errors)
    if (!shownByCall.has(row)) events.push(...eventFor("error", row.ts, row));
  for (const [table, type] of Object.entries(logTables))
    for (const row of data[table]) events.push(...eventFor(type, row.ts, row));
  for (const { ts, type } of events) if (type !== "tool.call") busy.push([ts, ts]);
  return { events: events.sort(byTime), seen, busy: spans(busy) };
}

// Joins times that are less than five minutes apart.
function spans(times) {
  const joined = [];
  for (const [from, to] of times.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const [start, end] = [Date.parse(from), Date.parse(to)];
    const last = joined.at(-1);
    if (last && start - last[1] < 300_000) last[1] = Math.max(last[1], end);
    else joined.push([start, end]);
  }
  return joined;
}

// The events of the rows that several runs can share.
function rowEvents(data, ends, seen) {
  const events = [];
  const add = (type, ts, row) => events.push(...eventFor(type, ts, row));
  const runOf = new Map(data.agents.map((row) => [row.agent_id, row.run_id]));
  // A copy or a GitHub answer that arrived after the end says how it ended.
  const withinRun = (ts, runId) => {
    const end = ends.get(runId);
    return end && ts > end ? end : ts;
  };
  for (const row of data.agents) {
    const { finished_at, outcome, verdict, ...start } = row;
    const calls = seen.get(row.agent_id);
    if (row.kind === "t3") start.active_at = calls?.first ?? null;
    add("agent.started", row.started_at, start);
    // An agent can go on after a finish that was only a wait that timed out.
    const last = /^(pane|subagent)$/.test(row.kind) && calls?.last;
    if (finished_at)
      add("agent.finished", last ? later(finished_at, last) : finished_at, {
        agent_id: row.agent_id,
        finished_at,
        outcome,
        verdict,
      });
  }
  for (const row of data.usage_buckets)
    add("usage.bucket", spentAt(row, ends.get(runOf.get(row.agent_id))), row);
  for (const row of data.issue_synopses)
    add("issue.synopsis", row.updated_at, row);
  for (const row of data.pr_links) add("pr.linked", row.ts, row);
  for (const row of data.tackle_rounds) add("tackle.round", row.ts, row);
  for (const row of data.sync_watermarks)
    add("sync.watermark", withinRun(row.updated_at, row.run_id), row);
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
    const entries = parsed(timeline_json) ?? [];
    const fetched = withinRun(row.fetched_at, row.run_id);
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
      const entryIso = safeTime(entry.ts ?? entry.at, fetched);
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
      add("pr.outcome", entry.ts ?? entry.at ?? fetched, normalized);
    }
    change(merged_at, "merge", "merged");
    if (!merged_at) change(closed_at, "close", "closed");
    add("pr.outcome", merged_at ?? closed_at ?? fetched, {
      ...pr,
      ...result,
      opened_at,
      merged_at,
      closed_at,
      kind: "summary",
    });
  }
  return events;
}

function commandsFor({ data: row }, agents, ctx) {
  const quote = (value) =>
    /^[\w.][\w.-]*$/.test(value)
      ? value
      : "'" + value.replaceAll("'", "'\\''") + "'";
  const agent = agents.get(row.agent_id);
  const commands = [];
  let handle = row.handle;
  const visited = new Set();
  for (
    let next = agent;
    next && !visited.has(next);
    next = agents.get(next.parent_id)
  ) {
    visited.add(next);
    handle ||= next.lane || (next.kind === "lane" && next.agent_id);
    // A pane's ID holds its name. Only an open pane on this machine has a screen.
    const pane = /^pane-(.+)-[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/.exec(
      next.agent_id,
    );
    if (pane && !next.finished_at && next.host === hostname())
      commands.push("node " + quote(paneAgent) + " peek --name " + pane[1]);
  }
  if (handle)
    commands.push(
      "lane capture " + quote(handle),
      "lane send " + quote(handle) + " '...'",
    );
  const id = row.agent_id,
    runId = agent?.run_id ?? row.run_id ?? ctx.runId;
  const files =
    id && /^[\w-][\w.-]*$/.test(id)
      ? [leafDbPath(runId, id, ctx), agentDbPath(runId, id, ctx)]
      : [];
  commands.push(
    "sqlite3 -readonly " +
      quote(files.find(existsSync) || runDbPath(runId, ctx)),
  );
  return commands;
}

const needsHelp =
  /^(stall(ed)?|block(ed)?|question|stop(ped)?|escalated?|held|unreachable|error|fail(ed)?)$/i;

// What went wrong, in three groups: a lane that asks for help, an agent or a
// hook that failed, and a command that failed, which an agent mostly expects.
function collectAlerts(events, baseline, agents, ctx) {
  const alerts = [],
    asking = new Map(),
    commands = new Map();
  const add = (event, index, kind, group) => {
    const key = event.data.agent_id + "\0" + event.data.handle;
    if (!commands.has(key)) commands.set(key, commandsFor(event, agents, ctx));
    alerts.push({
      kind,
      group,
      ts: event.ts,
      index,
      commands: commands.get(key),
      // Only the page's own events can be looked up by their index.
      ...(index < 0 && { event }),
    });
  };
  // A lane asks for help until it reports something else.
  const report = (event, index) => {
    const { handle, kind } = event.data;
    const prior = asking.get(handle);
    if (prior) prior.until = event.ts;
    asking.delete(handle);
    if (!needsHelp.test(kind)) return;
    add(event, index, kind, "help");
    asking.set(handle, alerts.at(-1));
  };
  for (const event of baseline)
    if (event.type === "lane.status") report(event, -1);
  const earlier = alerts.splice(0).filter((alert) => !alert.until);
  alerts.push(...earlier);
  for (const [index, event] of events.entries()) {
    const { type, data: row } = event;
    if (type === "lane.status") report(event, index);
    else if (type === "error")
      add(event, index, "Error", row.category === "tool" ? "command" : "failure");
    else if (type === "tool.call" && hasFailed(row))
      add(event, index, "Tool failure", "command");
    else if (type === "hook.event" && hasFailed(row))
      add(event, index, "Hook failure", "failure");
    else if (type === "agent.finished" && hasFailed(row))
      add(event, index, "Agent failure", "failure");
  }
  return alerts;
}

// When and why tackle stopped at an issue (or, as issue 0, before it landed).
// It records each stop and restart now. Earlier runs kept only the last stop
// and the rounds they were reset after, so date those by the rounds around them.
function stopsOf(tackle, rounds) {
  const stops = [],
    open = new Map(),
    strikes = new Map(),
    last = new Map();
  const resets = new Map(
    []
      .concat(parsed(tackle.issues_json) ?? [])
      .map((issue) => [issue?.number, issue?.resets ?? []]),
  );
  const resume = (issue, ts) => {
    if (open.has(issue)) open.get(issue).until = ts;
    open.delete(issue);
  };
  const stop = (issue, from, reason, number) => {
    if (!open.has(issue)) {
      open.set(issue, { issue, from, until: null, number });
      stops.push(open.get(issue));
    }
    open.get(issue).reason = reason;
  };
  for (const row of rounds) {
    const { issue_num: issue, round: number, kind, ts } = row;
    const round = parsed(row.payload_json) ?? {};
    last.set(issue, { ts, number });
    if (/^(handin|reset|unblock|merge)$/.test(kind)) resume(issue, ts);
    if (kind === "abort" || kind === "block")
      stop(issue, ts, round.reason, number);
    if (!round.blocked && round.verdict !== "FAIL") continue;
    const cleared = (resets.get(issue) ?? []).filter((n) => n < number);
    const failed = (strikes.get(issue) ?? []).filter(
      (n) => n > Math.max(0, ...cleared),
    );
    strikes.set(issue, [...failed, number]);
    if (round.blocked?.needsHuman)
      stop(issue, ts, round.blocked.reason, number);
    else if (failed.length >= 2)
      stop(
        issue,
        ts,
        "3 rounds in a row ended without a passing verdict",
        number,
      );
  }
  const landing = parsed(tackle.landing_json),
    abort = parsed(tackle.abort_json);
  const blocked = !parsed(tackle.final_json) && landing?.blocked;
  const updated = safeTime(tackle.updated_at);
  for (const [issue, { number }] of open)
    if (resets.get(issue)?.some((n) => n >= number)) resume(issue, updated);
  if (abort) {
    const { ts, number } = last.get(abort.issue) ?? {};
    stop(abort.issue, ts ?? updated, abort.reason, number);
  }
  if (blocked) stop(0, updated, blocked.reason);
  else resume(0, updated);
  return stops.map(({ number, ...item }) => ({
    ...item,
    from: safeTime(item.from, updated),
  }));
}

// One entry for each tackle run in this scope. Tackle works its issues in
// order, so a scope without the lead shows only the issues its agents have.
function tackleRunsOf({ data, full, lanes, ends, parts }, ctx) {
  const shown = new Set(data.agents.map((agent) => agent.agent_id));
  const agents = new Map(full.agents.map((agent) => [agent.agent_id, agent]));
  const issuePrs = new Map(
    full.pr_links
      .filter((link) => link.issue_num != null)
      .map((link) => [link.repo + "#" + link.issue_num, link.pr_num]),
  );
  return full.tackle_runs.flatMap((tackle) => {
    const { run_id: runId, repo } = tackle;
    const part = parts.find(({ data: { runs } }) => runs[0].run_id === runId);
    const root = rootOf(part.data);
    const lane = lanes.find((run) => run.data === part.data);
    const name =
      lane?.handle ?? laneName(runId, tackle.run_branch, root?.worktree);
    // A lane can also keep its tackle run in its launcher's ledger.
    const joined =
      !lane &&
      full.agents.find(
        (agent) =>
          agent.kind === "lane" && (agent.lane ?? agent.agent_id) === name,
      );
    const lead = lane?.lane ?? (joined || root);
    const whole =
      shown.has(lead?.agent_id) || shown.has(root?.agent_id) || data === full;
    const crew = data.agents.filter(
      (agent) => agent.run_id === runId && agent.issue_num != null,
    );
    const issues = [].concat(parsed(tackle.issues_json) ?? []).map((it) => {
      const number = typeof it === "number" ? it : (it?.number ?? it?.issue);
      return {
        number: number ?? null,
        title: it?.title ?? null,
        pr:
          it?.pr ?? it?.merged?.pr ?? issuePrs.get(repo + "#" + number) ?? null,
      };
    });
    const own = new Set(whole ? [] : crew.map((agent) => agent.issue_num));
    if (!whole && !own.size) return [];
    const rounds = full.tackle_rounds
      .filter((row) => row.run_id === runId)
      .sort(byTime);
    const landing = parsed(tackle.landing_json);
    const final = parsed(tackle.final_json);
    const under = joined && descendants(full.agents, joined.agent_id);
    return {
      runId,
      repo,
      lane: name,
      agentId: lead?.agent_id ?? null,
      branch: tackle.run_branch || null,
      base: tackle.base_branch || null,
      startedAt: safeTime(tackle.started_at),
      endedAt: safeTime(final?.finishedAt, ends.get(runId)),
      landingPr: landing?.pr ?? final?.pr ?? null,
      stops: stopsOf(tackle, rounds).filter(
        ({ issue }) => whole || own.has(issue),
      ),
      busy: under
        ? spans(
            part.events
              .filter((event) => under.has(event.data.agent_id))
              .map(({ ts }) => [ts, ts]),
          )
        : part.busy,
      issues: whole
        ? issues
        : issues
            .filter((issue) => own.has(issue.number))
            .map((issue) => ({
              ...issue,
              crew: crew
                .filter((agent) => agent.issue_num === issue.number)
                .map((agent) => [agent.started_at, agent.finished_at]),
            })),
      partial: !whole,
      commands: commandsFor(
        { data: { agent_id: lead?.agent_id, handle: name, run_id: runId } },
        agents,
        ctx,
      ),
    };
  });
}

export function buildSnapshot({
  runId,
  agentId,
  runsDir = defaultDirectory(process.env),
  since,
  repo,
  includeAll,
  calls = true,
} = {}) {
  const ctx = { runId, agentId, runsDir: resolve(runsDir) };
  const loaded = loadRun(ctx);
  if (!loaded)
    throw new Error("Use Node 22.5 or newer with node:sqlite enabled.");
  if (!loaded.data.runs.length) throw new Error("Run not found");
  // Taken before the rows are read, so that a later change is never missed.
  const version = snapshotVersion(ctx);
  const joined = withLanes(loadRun(ctx), ctx);
  const { data, lanes, parts } = joined;
  const run = describe({
    ...data.runs[0],
    run_branch: loaded.data.tackle_runs[0]?.run_branch,
    issues_json: loaded.data.tackle_runs[0]?.issues_json,
    worktree: rootOf(loaded.data)?.worktree,
    lanes: loaded.data.agents.filter((agent) => agent.kind === "lane").length,
  });
  if (repo && repo !== run.repo) throw new Error("Run not found");
  const summary = totalsOf(data, ctx);
  // A lane goes on for as long as its tackle run does.
  const shown = new Set(
    data.agents.filter((agent) => !agent.lead).map((agent) => agent.run_id),
  );
  const headers = parts
    .map((part) => describe(part.data.runs[0]))
    .filter((header) => shown.has(header.runId));
  const active = headers.some((header) => header.active);
  const start = time(run.startedAt);
  const ended = headers.reduce((ts, { endedAt }) => later(ts, endedAt ?? ""), "");
  const end = time(
    active
      ? new Date().toISOString()
      : ended || joined.events.at(-1)?.ts || start,
  );
  const endTs = later(joined.events.at(-1)?.ts ?? "", end);
  const from = since && time(since);
  const startTs = from && from > start ? from : start;
  if (startTs > endTs) throw new Error("No run data after the requested date");
  const runs = listRuns({ runsDir, repo: repo ?? run.repo, includeAll, since });
  if (!runs.some((r) => r.runId === runId)) runs.unshift(run);
  // Nine in ten events are commands that worked. Leave those out on request.
  const events = calls
    ? joined.events
    : joined.events.filter(
        ({ type, data: row }) => type !== "tool.call" || hasFailed(row),
      );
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
  const agents = new Map(data.agents.map((a) => [a.agent_id, a]));
  const laneOf = new Map(
    lanes.map(({ data: { runs: rows }, handle }) => [rows[0].run_id, handle]),
  );
  return {
    version,
    runId,
    agentId: summary.agentId,
    run,
    runs,
    active,
    tackleRuns: tackleRunsOf(joined, ctx),
    laneRunIds: [...laneOf.keys()].filter((id) => shown.has(id)),
    runEnds: Object.fromEntries(joined.ends),
    fullRunAvailable: summary.agentId !== run.rootAgentId,
    startTs,
    endTs,
    since: from,
    includeAll: !!includeAll,
    totals: summary,
    baseline,
    events: visible,
    omittedCalls: joined.events.length - events.length,
    alerts: collectAlerts(visible, baseline, agents, ctx),
    missing: {
      unreachableHosts: data.sync_watermarks
        .filter((row) => row.status !== "ok")
        .map((row) => ({
          host: row.host,
          lane: laneOf.get(row.run_id) ?? null,
          status: row.status,
          lastSyncAt: row.last_sync_at,
          error: row.error,
        })),
      // A lane's usage is reported by its tackle lead.
      unreported: summary.unreported.filter(
        (row) => !agents.has(agents.get(row.agentId)?.lead),
      ),
      unlinkedPrs: summary.unlinkedPrs,
    },
  };
}
