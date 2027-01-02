#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { SCHEMA_SQL, SCHEMA_VERSION, TABLES } from "./ledger-schema.mjs";
import { scrubJson, scrubRecord, scrubText } from "./ledger-redact.mjs";

const sqlite = await import("node:sqlite").catch(() => null);
export const sqliteAvailable = () => typeof sqlite?.DatabaseSync === "function";
const warned = Symbol.for("pstack.ledger.sqliteUnavailable");
if (!sqliteAvailable() && !process[warned]) {
  process[warned] = true;
  console.error(
    "pstack ledger: node:sqlite unavailable. Tracking disabled. Use Node 22.5 or newer with SQLite enabled."
  );
}

function defaultRoot(env = process.env) {
  return env.PSTACK_RUNS_DIR || join(homedir(), ".agents", "pstack", "runs");
}

function id(value) {
  if (
    typeof value !== "string" ||
    !/^[\w.-]+$/.test(value) ||
    value === "." ||
    value === ".."
  ) {
    throw new Error("Invalid ledger run or agent ID");
  }
  return value;
}

export function runDbPath(runId, { runsDir = defaultRoot() } = {}) {
  return join(runsDir, id(runId), "run.sqlite");
}

export function agentDbPath(runId, agentId, { runsDir = defaultRoot() } = {}) {
  return join(runsDir, id(runId), "agents", id(agentId) + ".sqlite");
}

export function leafDbPath(runId, agentId, { runsDir = defaultRoot() } = {}) {
  return join(runsDir, id(runId), "leaves", id(agentId) + ".sqlite");
}

function worktreeRoot(cwd = process.cwd()) {
  const git = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd,
    encoding: "utf8",
  });
  return git.status === 0 ? git.stdout.trim() : resolve(cwd);
}

function pointerAt(cwd) {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const file = join(dir, ".pstack", "run.json");
    if (existsSync(file)) {
      try {
        const pointer = JSON.parse(readFileSync(file, "utf8"));
        if (pointer.v === 1 && pointer.runId)
          return { ...pointer, worktree: dir };
      } catch {
        return null;
      }
    }
    if (existsSync(join(dir, ".git")) || dirname(dir) === dir) return null;
  }
}

// A lane's pointer can name the runs folder of the machine that launched it. A
// folder that this process may not look at still counts as there.
function missing(dir) {
  try {
    return !statSync(dir, { throwIfNoEntry: false });
  } catch {
    return false;
  }
}

export function resolveCurrentRun({
  runId,
  cwd = process.cwd(),
  env = process.env,
  runsDir,
} = {}) {
  const pointer = pointerAt(cwd);
  const current = runId || env.PSTACK_RUN || pointer?.runId;
  if (!current) return null;
  const match = current === pointer?.runId ? pointer : null;
  const shared =
    match?.runsDir && !missing(match.runsDir) ? match.runsDir : null;
  return {
    v: 1,
    runId: id(current),
    agentId:
      (current === env.PSTACK_RUN &&
        (env.PSTACK_AGENT_ID || env.PSTACK_AGENT)) ||
      match?.agentId,
    parentId: match?.parentId ?? null,
    repo: match?.repo,
    host: match?.host,
    runsDir: runsDir || env.PSTACK_RUNS_DIR || shared || defaultRoot(env),
  };
}

function transaction(db, work) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = work();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// Changing journal mode and taking the checkpoint lock can bypass busy_timeout.
function walPragma(db, sql) {
  const until = Date.now() + 5000;
  for (;;) {
    try {
      const result = db.prepare(sql).get();
      if (!result.busy) return result;
    } catch (error) {
      if ((error.errcode & 255) !== 5) throw error;
    }
    if (Date.now() >= until) throw new Error("Ledger WAL busy");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}

function initialize(db, runId) {
  walPragma(db, "PRAGMA journal_mode = WAL");
  const version = db.prepare("PRAGMA user_version").get().user_version;
  if (version === 0) {
    transaction(db, () => {
      db.exec(SCHEMA_SQL);
      const meta = db.prepare(
        "INSERT OR IGNORE INTO schema_meta VALUES (?, ?, '1970-01-01T00:00:00.000Z', 0)"
      );
      meta.run("schema_version", String(SCHEMA_VERSION));
      meta.run("run_id", runId);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    });
  } else if (version !== SCHEMA_VERSION) {
    throw new Error("Unsupported ledger schema version");
  }
}

function databaseRun(db, schema = "main") {
  return db
    .prepare(`SELECT value FROM ${schema}.schema_meta WHERE key='run_id'`)
    .get()?.value;
}

function openDb(file, readOnly = false) {
  const db = new sqlite.DatabaseSync(file, { readOnly });
  try {
    db.exec(
      "PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = OFF; PRAGMA trusted_schema = OFF"
    );
    // SQLite can defer opening WAL side files until the first page read.
    if (readOnly) db.exec("PRAGMA user_version");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function withDb(file, work, { runId, readOnly = false } = {}) {
  if (!readOnly) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    closeSync(openSync(file, "a", 0o600));
  }
  let uri = readOnly ? pathToFileURL(file).href + "?mode=ro" : file;
  let db;
  try {
    db = openDb(uri, readOnly);
  } catch (error) {
    if (!readOnly || !denied(error) || existsSync(file + "-wal")) throw error;
    uri += "&immutable=1";
    db = openDb(uri, true);
  }
  try {
    if (!readOnly) initialize(db, runId);
    if (runId && databaseRun(db) !== runId)
      throw new Error("Ledger run ID mismatch");
    return work(db, uri);
  } finally {
    db.close();
  }
}

export function checkpointDb(db) {
  if (!sqliteAvailable()) return null;
  return walPragma(db, "PRAGMA wal_checkpoint(TRUNCATE)");
}

function checkpoint(file) {
  if (statSync(file + "-wal", { throwIfNoEntry: false })?.size)
    withDb(file, checkpointDb);
}

function denied(error) {
  return (
    ["EACCES", "EPERM", "EROFS"].includes(error.code) ||
    (error.code === "ERR_SQLITE_ERROR" && [8, 14].includes(error.errcode & 255))
  );
}

function dropDirectory(worktree) {
  return join(worktree, ".pstack", "leaves");
}

function withLeaf({ runId, agentId, cwd, worktree, runsDir }, work) {
  const file = leafDbPath(runId, agentId, { runsDir });
  try {
    return withDb(file, work, { runId });
  } catch (error) {
    if (!denied(error)) throw error;
    const local = join(
      dropDirectory(worktree || worktreeRoot(cwd)),
      basename(file)
    );
    try {
      if (!existsSync(local) && existsSync(file)) {
        try {
          mergeDb(file, local);
        } catch (seedError) {
          if (!denied(seedError)) throw seedError;
        }
      }
      return withDb(local, work, { runId });
    } catch (fallback) {
      if (!denied(fallback)) throw fallback;
      console.error(
        "pstack ledger: cannot write to the runs directory or the worktree"
      );
      return null;
    }
  }
}

function rootInfo({ runId, runsDir }) {
  const file = runDbPath(runId, { runsDir });
  if (!existsSync(file)) return null;
  try {
    return withDb(
      file,
      (db) => db.prepare("SELECT * FROM runs WHERE run_id = ?").get(runId),
      { readOnly: true }
    );
  } catch (error) {
    if (denied(error)) return null;
    throw error;
  }
}

const sharedTables = new Set([
  "agents",
  "issue_synopses",
  "pr_outcomes",
  "tackle_runs",
]);
const defaultLists = new Set([
  "failure_causes_json",
  "timeline_json",
  "issues_json",
  "noteworthy_json",
]);

function conflict(name) {
  const { keys, columns } = TABLES[name];
  // Two syncs can overlap, so the later GitHub answer wins, not the later write.
  const version = name === "pr_outcomes" ? ["fetched_at"] : [];
  version.push("updated_at", "seq_ms");
  const side = (table) => version.map((column) => `${table}.${column}`);
  const newer = `(${side("excluded")}) >= (${side(name)})`;
  function value(column) {
    const incoming = "excluded." + column;
    if (!sharedTables.has(name)) return incoming;
    const current = name + "." + column;
    if (column === "coordinates" || column.endsWith("_failed"))
      return `max(${current}, ${incoming})`;
    if (column === "started_at")
      return `coalesce(nullif(min(${current}, ${incoming}), ''), max(${current}, ${incoming}))`;
    function prefer(a, b) {
      if (name === "agents") {
        a = `nullif(${a}, '')`;
        if (column === "kind") a = `nullif(${a}, 'agent')`;
      }
      if (defaultLists.has(column)) a = `nullif(${a}, '[]')`;
      return `coalesce(${a}, ${b})`;
    }
    return `CASE WHEN ${newer} THEN ${prefer(incoming, current)} ELSE ${prefer(current, incoming)} END`;
  }
  const fields = columns.filter((c) => !keys.includes(c));
  const updates = fields.map((c) => `${c}=${value(c)}`);
  // Every write makes an open monitor page reload, so skip a row that matches.
  const changed = `(${fields.map((c) => `${name}.${c}`)}) IS NOT (${fields.map(value)})`;
  const where = sharedTables.has(name) ? changed : `${newer} AND ${changed}`;
  return `ON CONFLICT (${keys}) DO UPDATE SET ${updates} WHERE ${where}`;
}

function upsert(db, name, row) {
  const columns = TABLES[name].columns.filter((c) => row[c] !== undefined);
  const sql = `INSERT INTO ${name} (${columns}) VALUES (${columns.map(() => "?")}) ${conflict(name)}`;
  return db.prepare(sql).run(...columns.map((c) => row[c]));
}

const latest = Object.keys(TABLES).map(
  (name) => `ifnull((SELECT MAX(updated_at) FROM ${name}),'')`
);
function timestamp(db, explicit) {
  if (explicit != null) return new Date(explicit).toISOString();
  const last = db.prepare(`SELECT max(${latest}) AS ts`).get().ts;
  return new Date(
    Math.max(Date.now(), (Date.parse(last) || 0) + 1)
  ).toISOString();
}

function cleanRow(name, values) {
  const row = {};
  for (const key of TABLES[name].columns) {
    let value = values[key];
    if (value === undefined) continue;
    if (value != null && TABLES[name].integers.has(key)) {
      if (value === "" || !Number.isSafeInteger(Number(value)))
        throw new Error("Invalid ledger count for " + key);
      value = Number(value);
    }
    if (value != null && (key.endsWith("_json") || key === "workflow_tags")) {
      row[key] = scrubJson(value);
    } else {
      row[key] = typeof value === "boolean" ? Number(value) : value;
    }
  }
  return scrubRecord(
    row,
    Object.keys(row).filter(
      (k) => !k.endsWith("_json") && k !== "workflow_tags"
    )
  );
}

function save(db, name, values, defaults = {}) {
  const { keys } = TABLES[name];
  const row = cleanRow(name, values);
  const condition = keys.map((key) => key + " = ?").join(" AND ");
  const lookup = db.prepare(`SELECT * FROM ${name} WHERE ${condition}`);
  const key = keys.map((k) => row[k] ?? null);
  const previous = lookup.get(...key);
  if (previous && Object.keys(row).every((k) => previous[k] === row[k]))
    return previous;
  const updated_at = timestamp(db, row.updated_at);
  const next = {
    ...cleanRow(name, defaults),
    ...previous,
    ...row,
    updated_at,
    seq_ms: row.seq_ms ?? Date.parse(updated_at),
  };
  if (!upsert(db, name, next).changes) return previous;
  return previous && sharedTables.has(name) ? lookup.get(...key) : next;
}

export function startRun({
  runId = randomUUID(),
  repo,
  rootAgentId = randomUUID(),
  harness,
  model,
  effort,
  host = hostname(),
  workflowTag,
  runsDir = defaultRoot(),
  cwd = process.cwd(),
  writePointer = true,
  startedAt,
  updatedAt,
  role,
  worktree,
} = {}) {
  if (!sqliteAvailable()) return null;
  worktree ??= worktreeRoot(cwd);
  const existing = rootInfo({ runId, runsDir });
  const agentId = id(existing?.root_agent_id || rootAgentId);
  const pointer = {
    v: 1,
    runId: id(runId),
    agentId,
    parentId: null,
    repo: repo ?? existing?.repo,
    host,
    runsDir: resolve(runsDir),
  };
  const ctx = { ...pointer, worktree };
  const started =
    startedAt || existing?.started_at || updatedAt || new Date().toISOString();
  const leaf = withLeaf(ctx, (db) =>
    transaction(db, () => {
      const prior = db.prepare("SELECT * FROM runs WHERE run_id=?").get(runId);
      const tags = new Set(JSON.parse(prior?.workflow_tags ?? "[]"));
      if (workflowTag) tags.add(workflowTag);
      save(
        db,
        "runs",
        {
          run_id: runId,
          root_agent_id: agentId,
          repo: pointer.repo,
          host,
          workflow_tags: [...tags],
          updated_at: updatedAt,
        },
        { started_at: started }
      );
      save(
        db,
        "agents",
        {
          run_id: runId,
          agent_id: agentId,
          role,
          actual_harness: harness,
          actual_model: model,
          actual_effort: effort,
          updated_at: updatedAt,
        },
        { kind: "root", coordinates: 1, host, worktree, started_at: started }
      );
      return true;
    })
  );
  if (!leaf) return null;
  const file = leafDbPath(runId, agentId, ctx);
  if (existsSync(file)) {
    try {
      mergeDb(file, runDbPath(runId, ctx));
    } catch (error) {
      if (!denied(error)) throw error;
    }
  }
  if (writePointer) {
    const dir = join(worktree, ".pstack");
    const temp = join(dir, "run-" + randomUUID() + ".tmp");
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(temp, JSON.stringify(pointer) + "\n", { mode: 0o600 });
      renameSync(temp, join(dir, "run.json"));
    } catch (error) {
      if (existsSync(temp)) rmSync(temp, { force: true });
      if (!denied(error)) throw error;
    }
  }
  return ctx;
}

const kinds = {
  "agent.started": "agents",
  "agent.finished": "agents",
  "usage.bucket": "usage_buckets",
  usage: "usage_buckets",
  "tool.call": "tool_calls",
  error: "errors",
  "hook.event": "hook_events",
  "issue.synopsis": "issue_synopses",
  "pr.link": "pr_links",
  "pr.linked": "pr_links",
  "pr.outcome": "pr_outcomes",
  decision: "decisions",
  "tackle.run": "tackle_runs",
  "tackle.round": "tackle_rounds",
  "lane.status": "lane_status",
  "workflow.tag": "runs",
  "sync.watermark": "sync_watermarks",
  "ingest.cursor": "ingest_cursors",
};

const tokenFields = {
  input: "input_tokens",
  output: "output_tokens",
  cacheRead: "cache_read_tokens",
  cacheWrite: "cache_write_tokens",
};

function snake(key) {
  return key
    .replace(/[A-Z]/g, (c) => "_" + c.toLowerCase())
    .replaceAll("-", "_");
}

function eventId(name, values) {
  const content = TABLES[name].columns
    .filter((key) => !["updated_at", "seq_ms"].includes(key))
    .map((key) => values[key]);
  return createHash("sha256")
    .update(JSON.stringify([name, ...content]))
    .digest("hex");
}

function fieldsFor(name, payload) {
  const row = Object.fromEntries(
    Object.entries(payload).map(([k, v]) => [snake(k), v])
  );
  for (const column of TABLES[name].columns) {
    if (column.endsWith("_json") && row[column] === undefined)
      row[column] = row[column.slice(0, -5)];
  }
  row.issue_num ??= row.issue;
  row.pr_num ??= row.pr;
  return row;
}

function coordinatorFor(db, writer, { runId, runsDir, parentId }) {
  const { agents, runs } = snapshot(
    { runId, runsDir },
    { only: ["runs", "agents"] }
  );
  const byId = new Map(agents.map((agent) => [agent.agent_id, agent]));
  if (db) {
    for (const agent of db.prepare("SELECT * FROM agents").all()) {
      const prior = byId.get(agent.agent_id);
      if (!prior) {
        byId.set(agent.agent_id, agent);
      } else {
        byId.set(agent.agent_id, {
          ...prior,
          parent_id: prior.parent_id ?? agent.parent_id,
          coordinates: Math.max(prior.coordinates ?? 0, agent.coordinates ?? 0),
        });
      }
    }
  }
  const seen = new Set([writer]);
  let parent = byId.get(writer)?.parent_id ?? parentId;
  while (parent && !seen.has(parent)) {
    const agent = byId.get(parent);
    if (agent?.coordinates === 1) return parent;
    seen.add(parent);
    parent = agent?.parent_id;
  }
  return runs[0]?.root_agent_id ?? writer;
}

// A run copied from another host has its header in run.sqlite only. That copy
// can also be newer than the leaf's, when the source sent its header again.
function rootHeader(db, agentId, ctx) {
  const own = db
    .prepare("SELECT * FROM runs WHERE root_agent_id=?")
    .get(agentId);
  let central;
  try {
    central = rootInfo(ctx);
  } catch {
    // A damaged run.sqlite must not stop the finish. The leaf can rebuild it.
  }
  if (central?.root_agent_id !== agentId) return own;
  return own && own.updated_at >= central.updated_at ? own : central;
}

function recordRow(db, name, kind, row, ctx) {
  const now = row.updated_at || new Date().toISOString();
  const defaults = {
    ts: now,
    started_at: row.ts || now,
    fetched_at: now,
    host: ctx.host,
    repo: ctx.repo,
  };
  if (name === "agents") {
    for (const key of ["model", "harness", "effort"]) {
      if (row[key] !== undefined) row["actual_" + key] = row[key];
    }
    if (kind === "agent.finished") {
      row.finished_at ??=
        db
          .prepare("SELECT finished_at FROM agents WHERE agent_id=?")
          .get(row.agent_id)?.finished_at ||
        row.ts ||
        now;
      const agent = save(db, name, row, {
        kind: "agent",
        started_at: defaults.started_at,
      });
      const root = rootHeader(db, row.agent_id, ctx);
      const end = {
        ended_at: agent.finished_at,
        status: row.status || "completed",
      };
      if (
        root &&
        agent.finished_at &&
        Object.keys(end).some((key) => root[key] !== end[key])
      ) {
        const after = Date.parse(root.updated_at) + 1;
        const updated_at =
          row.updated_at ?? new Date(Math.max(Date.now(), after)).toISOString();
        save(db, "runs", {
          ...root,
          ...end,
          updated_at,
          seq_ms: Date.parse(updated_at),
        });
      }
      return agent;
    }
    defaults.kind = "agent";
    defaults.parent_id =
      row.agent_id === ctx.agentId ? ctx.parentId : ctx.agentId;
  } else if (name === "usage_buckets") {
    row.effort ??= "";
    row.hour ??= (row.ts || now).slice(0, 13) + ":00:00.000Z";
    defaults.source = "transcript";
    for (const [field, column] of Object.entries(tokenFields)) {
      if (row[column] === undefined) row[column] = row[snake(field)] ?? null;
    }
    const source = row.source ?? defaults.source;
    if (
      source === "unavailable" &&
      row.model === "" &&
      (row.calls ?? 0) === 0
    ) {
      const hasReal = db
        .prepare(
          "SELECT 1 FROM usage_buckets WHERE agent_id=? AND source!='unavailable' LIMIT 1"
        )
        .get(row.agent_id);
      if (hasReal) return null;
    } else if (source !== "unavailable") {
      pruneUnavailableUsage(db, row.agent_id);
    }
  } else if (name === "pr_links") {
    row.repo ??= ctx.repo;
    row.round ??= 1;
    defaults.kind = Number(row.round) === 1 ? "initial" : "fix";
    defaults.writer_agent_id = row.agent_id;
    if (row.coordinator_agent_id === undefined)
      defaults.coordinator_agent_id = coordinatorFor(
        db,
        row.writer_agent_id ?? row.agent_id,
        ctx
      );
  } else if (name === "pr_outcomes") {
    row.repo ??= ctx.repo;
  } else if (name === "runs") {
    const run = db
      .prepare("SELECT workflow_tags FROM runs WHERE run_id=?")
      .get(row.run_id);
    if (!run) throw new Error("Start the run before tagging it");
    const tags = new Set(JSON.parse(run.workflow_tags));
    const tag = row.tag || row.workflow_tag;
    if (!tag) throw new Error("Missing workflow tag");
    tags.add(tag);
    return save(db, name, {
      run_id: row.run_id,
      workflow_tags: [...tags],
      updated_at: row.updated_at,
    });
  } else if (name === "sync_watermarks") {
    row.host ??= ctx.host;
    if ((row.status ?? "ok") === "ok") {
      row.status = "ok";
      row.error = null;
      row.last_sync_at ??= now;
    }
  }
  const [key] = TABLES[name].keys;
  if (["call_id", "error_id", "event_id", "decision_id"].includes(key)) {
    row[key] ??= row.id ?? eventId(name, row);
  }
  return save(db, name, row, defaults);
}

// A lane whose pointer names a missing folder wrote to its drop-box until it
// learned to use this machine's store. Nobody merges a lane on its own host, so
// its next record brings the earlier ones along.
function drainStranded(cwd, { runId, runsDir }) {
  const pointer = pointerAt(cwd ?? process.cwd());
  if (pointer?.runId !== runId || !pointer.runsDir || !missing(pointer.runsDir))
    return;
  try {
    drainDropBoxes({ worktree: pointer.worktree, runId, runsDir });
  } catch {
    // A sandbox cannot write to the store. Its drop-box waits for the next one.
  }
}

export function record(kind, payload, ctx = {}) {
  if (!sqliteAvailable()) return null;
  kind = kind.replace(/[_-]/g, ".");
  const name = Object.hasOwn(kinds, kind)
    ? kinds[kind]
    : kind.replaceAll(".", "_");
  if (!Object.hasOwn(TABLES, name))
    throw new Error("Unknown ledger record type");
  const row = fieldsFor(name, payload);
  const current = resolveCurrentRun({
    ...ctx,
    runId: ctx.runId ?? row.run_id,
    runsDir: ctx.runsDir ?? row.runs_dir,
    cwd: ctx.cwd ?? row.cwd,
  });
  if (!current) return null;
  const context = { ...current, ...ctx };
  if (row.run_id && context.runId !== row.run_id)
    throw new Error("Ledger run ID mismatch");
  row.run_id = context.runId;
  if (name === "runs" || (!row.agent_id && !context.agentId)) {
    const run = rootInfo(context);
    context.agentId = run?.root_agent_id ?? context.agentId;
    if (name === "runs") row.agent_id = context.agentId;
    context.repo ??= run?.repo;
  }
  row.agent_id ??= context.agentId;
  const write = (db) => {
    const result = transaction(db, () =>
      recordRow(db, name, kind, row, context)
    );
    if (kind === "agent.finished") checkpointDb(db);
    return result;
  };
  if (name === "sync_watermarks")
    return withDb(runDbPath(context.runId, context), write, context);
  const cwd = ctx.cwd ?? row.cwd;
  const saved = withLeaf({ ...context, agentId: row.agent_id, cwd }, write);
  drainStranded(cwd, context);
  return saved;
}

const recorder = (kind) => (payload, ctx) => record(kind, payload, ctx);
export const recordAgentStarted = recorder("agent.started");
export const recordAgentFinished = recorder("agent.finished");
export const recordUsageBucket = recorder("usage.bucket");
export const recordToolCall = recorder("tool.call");
export const recordError = recorder("error");
export const recordHookEvent = recorder("hook.event");
export const recordIssueSynopsis = recorder("issue.synopsis");
export const recordPrLink = recorder("pr.linked");
export const recordPrOutcome = recorder("pr.outcome");
export const recordDecision = recorder("decision");
export const recordTackleRun = recorder("tackle.run");
export const recordTackleRound = recorder("tackle.round");
export const recordLaneStatus = recorder("lane.status");
export const setSyncWatermark = recorder("sync.watermark");
export function tagWorkflow(payload, ctx) {
  return record(
    "workflow.tag",
    typeof payload === "string" ? { tag: payload } : payload,
    ctx
  );
}

function dbFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sqlite"))
    .map((entry) => join(dir, entry.name))
    .sort();
}

function removeDb(file) {
  for (const suffix of ["-wal", "-shm", ""])
    rmSync(file + suffix, { force: true });
}

function sourceInfo(file) {
  return withDb(file, (db, uri) => ({ runId: databaseRun(db), uri }), {
    readOnly: true,
  });
}

function drainRows(name) {
  const { keys, columns } = TABLES[name];
  const fields = columns.filter((c) => c !== "updated_at" && c !== "seq_ms");
  const sameKey = keys.map((c) => `dst.${c}=src.${c}`).join(" AND ");
  const row = (alias) => columns.map((c) => `${alias}.${c}`);
  // Compare original versions before stamping arrivals. The drop-box can
  // contain a copy of a leaf that has since advanced in the home store.
  return `SELECT ${fields}, max(updated_at, ?),
      CASE WHEN updated_at < ? THEN ? ELSE seq_ms END
    FROM incoming.${name} AS src
    WHERE NOT EXISTS (
      SELECT 1 FROM main.${name} AS dst WHERE ${sameKey} AND (
        (dst.updated_at, dst.seq_ms) > (src.updated_at, src.seq_ms)
        OR (${row("dst")}) IS (${row("src")})
      )
    )`;
}

function drainSharedTable(db, name, arrivedAt) {
  const { keys, columns } = TABLES[name];
  const dataCols = columns.filter((c) => c !== "updated_at" && c !== "seq_ms");
  const keyWhere = keys.map((k) => `${k}=?`).join(" AND ");
  const selectDst = db.prepare(
    `SELECT ${columns} FROM main.${name} WHERE ${keyWhere}`
  );
  const incomingRows = db
    .prepare(`SELECT ${columns} FROM incoming.${name}`)
    .all();
  const upsertStmt = db.prepare(
    `INSERT INTO main.${name} (${columns}) VALUES (${columns.map(() => "?").join(",")}) ${conflict(name)}`
  );
  const bumpStmt = db.prepare(
    `UPDATE main.${name} SET updated_at=?, seq_ms=? WHERE ${keyWhere}`
  );
  const arrivedSeq = Date.parse(arrivedAt);
  for (const src of incomingRows) {
    const keyVals = keys.map((k) => src[k]);
    const before = selectDst.get(...keyVals);
    if (!before) {
      const stale = src.updated_at < arrivedAt;
      const stamped = {
        ...src,
        updated_at: stale ? arrivedAt : src.updated_at,
        seq_ms: stale ? arrivedSeq : src.seq_ms,
      };
      upsertStmt.run(...columns.map((c) => stamped[c]));
      continue;
    }
    upsertStmt.run(...columns.map((c) => src[c]));
    const after = selectDst.get(...keyVals);
    if (dataCols.some((c) => after[c] !== before[c])) {
      const stale = after.updated_at < arrivedAt;
      bumpStmt.run(
        stale ? arrivedAt : after.updated_at,
        stale ? arrivedSeq : after.seq_ms,
        ...keyVals
      );
    }
  }
}

function pruneUnavailableUsage(db, agentId) {
  if (agentId) {
    db.prepare(
      "DELETE FROM usage_buckets WHERE agent_id=? AND source='unavailable' AND model='' AND calls=0"
    ).run(agentId);
    return;
  }
  db.exec(
    `DELETE FROM usage_buckets
     WHERE source='unavailable' AND model='' AND calls=0
       AND EXISTS (
         SELECT 1 FROM usage_buckets real
         WHERE real.agent_id=usage_buckets.agent_id
           AND real.source!='unavailable'
       )`
  );
}

function mergeTables(db, uri, runId, { agentId, since, only, arrivedAt } = {}) {
  db.prepare("ATTACH DATABASE ? AS incoming").run(uri);
  transaction(db, () => {
    if (databaseRun(db, "incoming") !== runId)
      throw new Error("Ledger run ID mismatch");
    for (const [name, { columns }] of Object.entries(TABLES)) {
      if (only && !only.includes(name)) continue;
      if (arrivedAt && sharedTables.has(name)) {
        drainSharedTable(db, name, arrivedAt);
        continue;
      }
      // Older rows supply missing fields and establish the scope of new events.
      const scope = agentId && (name === "runs" || name === "pr_links");
      const filter = since && !sharedTables.has(name) && !scope;
      const select = arrivedAt
        ? drainRows(name)
        : `SELECT ${columns} FROM incoming.${name} WHERE ${filter ? "updated_at >= ?" : "true"}`;
      const sql = `INSERT INTO main.${name} (${columns}) ${select} ${conflict(name)}`;
      if (arrivedAt)
        db.prepare(sql).run(arrivedAt, arrivedAt, Date.parse(arrivedAt));
      else if (filter) db.prepare(sql).run(since);
      else db.exec(sql);
    }
    if (!only || only.includes("usage_buckets")) pruneUnavailableUsage(db);
  });
  db.exec("DETACH DATABASE incoming");
}

export function mergeDb(sourceDbPath, targetDbPath) {
  if (!sqliteAvailable()) return null;
  if (resolve(sourceDbPath) === resolve(targetDbPath)) return;
  checkpoint(sourceDbPath);
  const { runId, uri } = sourceInfo(sourceDbPath);
  if (!runId) throw new Error("Missing ledger run ID");
  return withDb(
    targetDbPath,
    (db) => {
      mergeTables(db, uri, runId);
      return targetDbPath;
    },
    { runId }
  );
}

function drainTimestamp(runId, runsDir) {
  const root = runDbPath(runId, { runsDir });
  let next = new Date(Date.now()).toISOString();
  for (const file of [root, ...dbFiles(join(dirname(root), "leaves"))]) {
    if (!existsSync(file)) continue;
    const stamp = withDb(file, (db) => timestamp(db), {
      readOnly: true,
      runId,
    });
    if (stamp > next) next = stamp;
  }
  return next;
}

export function drainDropBoxes({ worktree, runId, runsDir, agentId }) {
  if (!sqliteAvailable()) return [];
  const drained = [];
  let arrivedAt;
  for (const file of dbFiles(dropDirectory(worktree ?? worktreeRoot()))) {
    const writer = basename(file, ".sqlite");
    if (agentId != null && writer !== agentId) continue;
    let verified = false;
    try {
      const target = leafDbPath(runId, writer, { runsDir });
      if (resolve(target) === resolve(file)) continue;
      const unchanged = withDb(
        file,
        (db, uri) => {
          if (databaseRun(db) !== runId) return false;
          const version = db.prepare("PRAGMA data_version");
          const before = version.get().data_version;
          verified = true;
          checkpoint(file);
          arrivedAt ??= drainTimestamp(runId, runsDir);
          withDb(
            target,
            (dest) => mergeTables(dest, uri, runId, { arrivedAt }),
            { runId }
          );
          checkpoint(target);
          return version.get().data_version === before;
        },
        { readOnly: true }
      );
      if (!unchanged) continue;
    } catch (error) {
      if (verified) throw error;
      console.error(
        scrubText(
          `pstack ledger: skipping unreadable drop-box ${basename(file)}: ${error.message}`
        )
      );
      continue;
    }
    removeDb(file);
    drained.push(writer);
  }
  return drained;
}

function parentOf(file, agentId) {
  return withDb(
    file,
    (db) =>
      db.prepare("SELECT parent_id FROM agents WHERE agent_id=?").get(agentId)
        ?.parent_id,
    { readOnly: true }
  );
}

function rollUp({ runId, agentId, runsDir }, destination) {
  id(agentId);
  const seen = new Set();
  let source;
  while (agentId) {
    if (seen.has(agentId)) throw new Error("Cycle in ledger agent parents");
    seen.add(agentId);
    const leaf = leafDbPath(runId, agentId, { runsDir });
    const aggregate = agentDbPath(runId, agentId, destination);
    if (source || existsSync(aggregate)) {
      if (existsSync(leaf)) mergeDb(leaf, aggregate);
      if (source) mergeDb(source, aggregate);
      source = aggregate;
    } else if (existsSync(leaf)) {
      source = leaf;
    } else {
      throw new Error("Missing agent leaf");
    }
    agentId = parentOf(source, agentId);
  }
  return mergeDb(source, runDbPath(runId, destination));
}

export function mergeUpward({ runId, agentId, runsDir, worktree }) {
  if (!sqliteAvailable()) return null;
  const ctx = { runId, agentId, runsDir };
  drainDropBoxes({ worktree, runId, runsDir, agentId });
  return rollUp(ctx, ctx);
}

// Folds every agent into run.sqlite once a run ends. Agents pulled from
// another host have rows there already but no leaf here.
export function mergeLeaves({ runId, runsDir }) {
  if (!sqliteAvailable()) return null;
  const ctx = { runId, runsDir };
  const failures = [];
  for (const file of dbFiles(join(dirname(runDbPath(runId, ctx)), "leaves"))) {
    try {
      rollUp({ ...ctx, agentId: basename(file, ".sqlite") }, ctx);
    } catch (error) {
      failures.push(error.message);
    }
  }
  if (failures.length)
    throw new Error(`${failures.length} leaves not merged: ${failures[0]}`);
}

export function recoverRunFromLeaves({ runId, runsDir }) {
  if (!sqliteAvailable()) return null;
  const file = runDbPath(runId, { runsDir });
  const folder = dirname(file);
  const leaves = dbFiles(join(folder, "leaves"));
  if (!leaves.length) return null;
  const staged = { runsDir: mkdtempSync(join(folder, ".recover-")) };
  try {
    for (const leaf of leaves) {
      const agentId = basename(leaf, ".sqlite");
      rollUp({ runId, agentId, runsDir }, staged);
    }
    const rebuilt = runDbPath(runId, staged);
    const parents = join(folder, "agents");
    mkdirSync(parents, { recursive: true });
    const copies = dbFiles(join(dirname(rebuilt), "agents"));
    const stale = new Set(dbFiles(parents));
    for (const source of [...copies, rebuilt]) {
      const target =
        source === rebuilt ? file : join(parents, basename(source));
      stale.delete(target);
      checkpoint(source);
      rmSync(target + "-wal", { force: true });
      rmSync(target + "-shm", { force: true });
      renameSync(source, target);
    }
    for (const orphan of stale) removeDb(orphan);
    return file;
  } finally {
    rmSync(staged.runsDir, { recursive: true, force: true });
  }
}

function keyOf(name, row) {
  return JSON.stringify(TABLES[name].keys.map((key) => row[key]));
}

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function snapshot({ runId, agentId, runsDir }, { since, only } = {}) {
  const root = runDbPath(runId, { runsDir });
  const sources = [root];
  if (agentId) sources.push(agentDbPath(runId, agentId, { runsDir }));
  sources.push(...dbFiles(join(dirname(root), "leaves")));
  const db = openDb(":memory:");
  try {
    db.exec(SCHEMA_SQL);
    for (const file of sources) {
      if (!existsSync(file)) continue;
      mergeTables(db, sourceInfo(file).uri, runId, { agentId, since, only });
    }
    const tables = {};
    for (const [name, { keys }] of Object.entries(TABLES)) {
      tables[name] = db
        .prepare(`SELECT * FROM ${name} ORDER BY json_array(${keys})`)
        .all()
        .map((row) => ({ ...row }));
    }
    return subtree(tables, agentId);
  } finally {
    db.close();
  }
}

export function descendants(agents, agentId) {
  const children = new Map();
  for (const { agent_id, parent_id } of agents) {
    if (!children.has(parent_id)) children.set(parent_id, []);
    children.get(parent_id).push(agent_id);
  }
  const ids = new Set([agentId]);
  for (const parent of ids)
    for (const child of children.get(parent) ?? []) ids.add(child);
  return ids;
}

const prKey = (row) => JSON.stringify([row.repo, row.pr_num]);

export function subtree(tables, agentId) {
  if (!agentId || tables.runs[0]?.root_agent_id === agentId) return tables;
  const ids = descendants(tables.agents, agentId);
  for (const [name, { columns }] of Object.entries(TABLES)) {
    if (columns.includes("agent_id"))
      tables[name] = tables[name].filter((row) => ids.has(row.agent_id));
  }
  tables.pr_links = tables.pr_links.filter(
    (link) =>
      ids.has(link.coordinator_agent_id) || ids.has(link.writer_agent_id)
  );
  const prs = new Set(tables.pr_links.map(prKey));
  tables.pr_outcomes = tables.pr_outcomes.filter((row) => prs.has(prKey(row)));
  const issues = new Set(
    [...tables.issue_synopses, ...tables.pr_links, ...tables.agents].map(
      (row) => row.issue_num
    )
  );
  tables.tackle_rounds = tables.tackle_rounds.filter((row) =>
    issues.has(row.issue_num)
  );
  const hosts = new Set(tables.agents.map((row) => row.host));
  tables.sync_watermarks = tables.sync_watermarks.filter((row) =>
    hosts.has(row.host)
  );
  return tables;
}

export function readRun(ctx, { only } = {}) {
  if (!sqliteAvailable()) return null;
  return snapshot(ctx, { only });
}

function cursorParts(cursor) {
  if (!cursor) return ["", "", ""];
  if (typeof cursor === "string" && cursor.startsWith("v1.")) {
    const parts = JSON.parse(
      Buffer.from(cursor.slice(3), "base64url").toString()
    );
    if (
      parts.length !== 3 ||
      !parts.every((value) => typeof value === "string")
    )
      throw new Error("Invalid ledger cursor");
    return parts;
  }
  return [new Date(cursor).toISOString(), "~", ""];
}

function compareParts(a, b) {
  return compare(a[0], b[0]) || compare(a[1], b[1]) || compare(a[2], b[2]);
}

export function exportDelta({ runId, since, runsDir, agentId, limit = 1000 }) {
  if (!sqliteAvailable()) return null;
  if (!Number.isSafeInteger(limit) || limit <= 0)
    throw new Error("Invalid ledger delta limit");
  const start = since ? cursorParts(since) : null;
  // A row can land in a file after this read it and be older than the cursor.
  // A puller must not remember a cursor past this time.
  const horizon = new Date(Date.now() - 30_000).toISOString();
  const data = snapshot({ runId, agentId, runsDir }, { since: start?.[0] });
  const rows = [];
  for (const [name, records] of Object.entries(data)) {
    for (const row of records) {
      const parts = [row.updated_at, name, keyOf(name, row)];
      if (!start || compareParts(parts, start) > 0) rows.push({ parts, row });
    }
  }
  rows.sort((a, b) => compareParts(a.parts, b.parts));
  const tables = {};
  const page = rows.slice(0, limit);
  for (const { parts, row } of page) {
    (tables[parts[1]] ??= []).push(row);
  }
  const cursor = page.length
    ? "v1." +
      Buffer.from(JSON.stringify(page.at(-1).parts)).toString("base64url")
    : (since ?? null);
  return {
    v: SCHEMA_VERSION,
    runId,
    cursor,
    horizon,
    hasMore: rows.length > limit,
    tables,
  };
}

// A pull of several pages is partial: each page stores the cursor it may
// resume from, and the pull itself records the success at its end.
export function applyDelta({
  runId,
  delta,
  runsDir,
  host,
  cursor = delta?.cursor,
  partial = false,
}) {
  if (!sqliteAvailable()) return null;
  if (delta?.v !== SCHEMA_VERSION || delta.runId !== runId || !delta.tables)
    throw new Error("Invalid ledger delta");
  return withDb(
    runDbPath(runId, { runsDir }),
    (db) =>
      transaction(db, () => {
        for (const [name, rows] of Object.entries(delta.tables)) {
          if (!Object.hasOwn(TABLES, name) || !Array.isArray(rows))
            throw new Error("Invalid ledger delta table");
          for (const row of rows) {
            if (
              (row.run_id != null && row.run_id !== runId) ||
              !Number.isFinite(Date.parse(row.updated_at))
            ) {
              throw new Error("Invalid ledger delta row");
            }
            upsert(db, name, cleanRow(name, row));
          }
        }
        if (delta.tables.usage_buckets?.length) pruneUnavailableUsage(db);
        if (host) {
          const prior = db
            .prepare("SELECT * FROM sync_watermarks WHERE run_id=? AND host=?")
            .get(runId, host);
          const advance = compareParts(
            cursorParts(cursor),
            cursorParts(prior?.last_cursor)
          );
          const row = { run_id: runId, host, last_cursor: cursor };
          if (partial) {
            if (advance > 0) save(db, "sync_watermarks", row);
          } else if (
            !prior ||
            advance > 0 ||
            (advance === 0 && prior.status !== "ok")
          ) {
            save(db, "sync_watermarks", {
              ...row,
              last_sync_at: new Date().toISOString(),
              status: "ok",
              error: null,
            });
          }
        }
        return delta.cursor;
      }),
    { runId }
  );
}

function sumUsage(buckets) {
  const realAgents = new Set(
    buckets.filter((b) => b.source !== "unavailable").map((b) => b.agent_id)
  );
  const active = buckets.filter(
    (b) =>
      !(
        b.source === "unavailable" &&
        b.model === "" &&
        b.calls === 0 &&
        realAgents.has(b.agent_id)
      )
  );
  const totals = { calls: 0, unreportedFields: [], partialMissing: false };
  for (const bucket of active) totals.calls += bucket.calls;
  for (const [field, column] of Object.entries(tokenFields)) {
    let value = null;
    let missing = !active.length;
    for (const bucket of active) {
      if (bucket[column] == null) missing = true;
      else value = (value ?? 0) + bucket[column];
    }
    totals[field] = value;
    if (missing) totals.unreportedFields.push(field);
    if (missing && value != null) totals.partialMissing = true;
  }
  return totals;
}

function pullRequests({ pr_links, pr_outcomes }) {
  const prs = new Map();
  for (const link of pr_links) {
    const key = prKey(link);
    const pr = prs.get(key) ?? {};
    if (link.round === 1) pr.owner = link;
    if (link.round > 1) pr.retried = true;
    prs.set(key, pr);
  }
  for (const outcome of pr_outcomes) {
    const key = prKey(outcome);
    prs.set(key, { ...prs.get(key), outcome });
  }
  return [...prs.values()];
}

function prStats(prs) {
  const failures = { gate: 0, review: 0, queue: 0, flaky: 0 };
  const firstPass = { passed: 0, n: 0 };
  let failedPrs = 0,
    mergedPrs = 0,
    unlinkedPrs = 0;
  for (const { owner, retried, outcome } of prs) {
    if (!owner) unlinkedPrs++;
    if (!outcome) continue;
    const merged =
      !!outcome.merged_at || outcome.state?.toLowerCase() === "merged";
    if (merged) mergedPrs++;
    let failed = false;
    for (const cause of Object.keys(failures)) {
      if (outcome[cause + "_failed"]) {
        failures[cause]++;
        failed = true;
      }
    }
    if (failed) failedPrs++;
    if (
      owner &&
      (merged || failed || outcome.state?.toLowerCase() === "closed")
    ) {
      firstPass.n++;
      if (merged && !failed && !retried) firstPass.passed++;
    }
  }
  if (firstPass.n >= 10)
    firstPass.percentage = (100 * firstPass.passed) / firstPass.n;
  return {
    prs: prs.length,
    mergedPrs,
    failedPrs,
    failures,
    firstPass,
    unlinkedPrs,
  };
}

function groupStats(by, data, prs) {
  const groups = new Map();
  const agents = new Map(data.agents.map((agent) => [agent.agent_id, agent]));
  function group(agent, bucket) {
    const model = bucket?.model ?? agent?.actual_model ?? null;
    const effort = bucket?.effort ?? agent?.actual_effort ?? "";
    const role = agent?.role ?? null;
    const key =
      by === "role"
        ? { role }
        : by === "writer"
          ? { model, effort, role }
          : { model, effort };
    const json = JSON.stringify(key);
    if (!groups.has(json))
      groups.set(json, { key, ids: new Set(), usage: [], prs: [] });
    return groups.get(json);
  }
  const ids = new Set();
  for (const pr of prs) {
    const id =
      by === "coordinator"
        ? pr.owner?.coordinator_agent_id
        : pr.owner?.writer_agent_id;
    if (id) ids.add(id);
    group(agents.get(id)).prs.push(pr);
  }
  const groupedByOwner = by === "writer" || by === "coordinator";
  const withUsage = new Set();
  for (const bucket of data.usage_buckets) {
    if (groupedByOwner && !ids.has(bucket.agent_id)) continue;
    withUsage.add(bucket.agent_id);
    const g = group(
      agents.get(bucket.agent_id),
      by === "model" ? bucket : null
    );
    g.ids.add(bucket.agent_id);
    g.usage.push(bucket);
  }
  for (const agent of data.agents) {
    if (groupedByOwner && !ids.has(agent.agent_id)) continue;
    if (!withUsage.has(agent.agent_id)) group(agent).ids.add(agent.agent_id);
  }
  return [...groups.values()].map(({ key, ids, usage, prs }) => ({
    ...key,
    agents: ids.size,
    tokens: sumUsage(usage),
    ...prStats(prs),
  }));
}

export function totals({ runId, agentId, by, runsDir }) {
  if (!sqliteAvailable()) return null;
  const data = snapshot(
    { runId, agentId, runsDir },
    {
      only: [
        "runs",
        "agents",
        "usage_buckets",
        "pr_links",
        "pr_outcomes",
        "sync_watermarks",
      ],
    }
  );
  return totalsOf(data, { runId, agentId, by });
}

// Takes rows from readRun, so a caller can total several runs together.
export function totalsOf(data, { runId, agentId, by }) {
  if (by && !["coordinator", "writer", "role", "model"].includes(by))
    throw new Error("Unknown ledger grouping");
  const owner = agentId ?? data.runs[0]?.root_agent_id;
  const prs = pullRequests(data);
  const missingHosts = data.sync_watermarks
    .filter((row) => row.status !== "ok")
    .map((row) => ({
      host: row.host,
      status: row.status,
      lastSyncAt: row.last_sync_at,
      error: row.error,
    }));
  const buckets = Map.groupBy(data.usage_buckets, (row) => row.agent_id);
  const unreported = data.agents.flatMap((agent) => {
    const fields = sumUsage(buckets.get(agent.agent_id) ?? []).unreportedFields;
    return fields.length
      ? [{ agentId: agent.agent_id, harness: agent.actual_harness, fields }]
      : [];
  });
  return {
    runId,
    agentId: owner,
    agents: data.agents.length,
    own: sumUsage(buckets.get(owner) ?? []),
    subtree: sumUsage(data.usage_buckets),
    ...prStats(prs),
    missingHosts,
    unreported,
    ...(by && { by, groups: groupStats(by, data, prs) }),
    note: "These numbers do not rank models.",
  };
}

const decisionColumns = [
  "ts",
  "phase",
  "decision",
  "why",
  "evidence",
  "result",
];
export function exportDecisionsTsv(ctx) {
  if (!sqliteAvailable()) return "";
  const { decisions } = snapshot(ctx, {
    only: ["runs", "agents", "decisions"],
  });
  decisions.sort(
    (a, b) => compare(a.ts, b.ts) || compare(a.decision_id, b.decision_id)
  );
  const clean = (value) =>
    value.replace(/[\t\n\r]/g, " ").replace(/^[=+@"-]/, "'$&");
  const rows = decisions.map((row) =>
    decisionColumns.map((key) => clean(row[key])).join("\t")
  );
  return [decisionColumns.join("\t"), ...rows].join("\n") + "\n";
}

function sessionFilesOnly(dir, agentId) {
  const files = (name, db) => [db, db + "-wal", db + "-shm"].includes(name);
  return readdirSync(dir, { withFileTypes: true }).every((entry) => {
    if (entry.isFile()) return files(entry.name, "run.sqlite");
    if (!entry.isDirectory() || !["agents", "leaves"].includes(entry.name))
      return false;
    return readdirSync(join(dir, entry.name), { withFileTypes: true }).every(
      (file) => file.isFile() && files(file.name, agentId + ".sqlite")
    );
  });
}

export function pruneIdleRuns({
  runsDir = defaultRoot(),
  maxAgeDays = 7,
  now = Date.now(),
} = {}) {
  if (!sqliteAvailable() || !existsSync(runsDir)) return [];
  const cutoff = new Date(now).getTime() - maxAgeDays * 86400000;
  if (!Number.isFinite(cutoff) || maxAgeDays < 0)
    throw new Error("Invalid ledger retention");
  const removed = [];
  for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const runId = entry.name;
    const dir = join(runsDir, runId);
    if (!existsSync(join(dir, "run.sqlite"))) continue;
    let data;
    try {
      data = readRun({ runId, runsDir });
    } catch {
      continue;
    }
    const run = data.runs[0];
    if (
      !run ||
      run.run_id !== runId ||
      run.workflow_tags !== "[]" ||
      data.agents.length !== 1 ||
      data.agents[0].agent_id !== run.root_agent_id
    )
      continue;
    if (
      Object.entries(data).some(
        ([name, rows]) =>
          !["runs", "agents", "usage_buckets", "ingest_cursors"].includes(
            name
          ) && rows.length
      )
    )
      continue;
    if (
      !Object.values(data)
        .flat()
        .every((row) => Date.parse(row.updated_at) < cutoff)
    )
      continue;
    if (
      [run.started_at, run.ended_at, data.agents[0].finished_at].some(
        (ts) => ts && !(Date.parse(ts) < cutoff)
      )
    )
      continue;
    if (!sessionFilesOnly(dir, run.root_agent_id)) continue;
    rmSync(dir, { recursive: true });
    removed.push(runId);
  }
  return removed.sort();
}

function renderTotals(summary) {
  function usage(row) {
    return Object.keys(tokenFields)
      .map((key) => {
        const partial = row[key] != null && row.unreportedFields.includes(key);
        return `${key} ${row[key] ?? "not reported"}${partial ? " (partial)" : ""}`;
      })
      .join(", ");
  }
  function counts(row) {
    const { passed, n, percentage } = row.firstPass;
    const rate = percentage == null ? "" : ` (${percentage.toFixed(1)}%)`;
    const failures = Object.entries(row.failures).map(
      ([cause, count]) => cause + " " + count
    );
    const agents = row.agents === 1 ? "1 agent" : row.agents + " agents";
    const prs = row.prs === 1 ? "1 PR" : row.prs + " PRs";
    return `${agents}, ${prs}, ${row.mergedPrs} merged, ${row.failedPrs} failed, ${failures.join(", ")}, first pass ${passed}/${n}${rate}, ${row.unlinkedPrs} unlinked`;
  }
  const lines = [
    counts(summary),
    "Own " + usage(summary.own),
    "Subtree " + usage(summary.subtree),
  ];
  for (const group of summary.groups ?? []) {
    const label =
      [group.role, group.model, group.effort].filter(Boolean).join(" ") ||
      "not recorded";
    lines.push(label + "\t" + counts(group) + "\t" + usage(group.tokens));
  }
  for (const { host, lastSyncAt, status } of summary.missingHosts)
    lines.push(`${host} ${status}, last sync ${lastSyncAt ?? "never"}`);
  for (const { agentId, harness, fields } of summary.unreported)
    lines.push(
      `${agentId} (${harness ?? "unknown"}) did not report ${fields.join(", ")}`
    );
  return [...lines, summary.note].join("\n");
}

function flags(args, command) {
  const options = Object.create(null);
  for (const arg of args) {
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2).split("=")[0];
    const bool =
      [
        "tsv",
        "no-pointer",
        "no-write-pointer",
        "write-pointer",
        "coordinates",
      ].includes(key) ||
      (key === "json" && !["record", "apply-delta"].includes(command));
    options[key] = { type: bool ? "boolean" : "string" };
  }
  const { values, positionals } = parseArgs({
    args,
    options,
    allowPositionals: true,
  });
  const params = Object.fromEntries(
    Object.entries(values).map(([key, value]) => [
      key.replace(/-([a-z])/g, (_, c) => c.toUpperCase()),
      value,
    ])
  );
  return { params, positionals };
}

async function cli([command, ...args]) {
  if (!sqliteAvailable()) return;
  if (command === "pull")
    return (await import("./ledger-pull.mjs")).pullCli(args);
  const { params, positionals } = flags(args, command);
  const { run, agent, json, host, cwd, runsDir, worktree, since, limit, by } =
    params;
  const runId = run ?? params.runId;
  const agentId = agent ?? params.agentId;
  if (command === "start")
    return startRun({
      ...params,
      runId,
      rootAgentId: params.rootAgentId ?? agentId,
      workflowTag: params.workflowTag ?? params.tag,
      writePointer: !params.noPointer && !params.noWritePointer,
    });
  if (command === "prune")
    return pruneIdleRuns({
      runsDir,
      maxAgeDays: params.maxAgeDays,
      now: params.now,
    });
  const current = resolveCurrentRun({ runId, cwd, runsDir });
  if (!current && !["apply-delta", "record"].includes(command))
    throw new Error("No active ledger run");
  const ctx = { ...current, cwd, worktree };
  if (agentId) ctx.agentId = agentId;
  if (host) ctx.host = host;
  const scope = { runId: current?.runId, runsDir: current?.runsDir, agentId };
  switch (command) {
    case "record": {
      const payload = json ? JSON.parse(json) : params;
      if (!current && !payload.runId && !payload.run_id) return;
      return record(positionals[0], payload, ctx);
    }
    case "status": {
      const [handle, kind, ...detail] = positionals;
      return recordLaneStatus(
        {
          handle,
          kind,
          detail: detail.join(" "),
          ts: params.ts,
          eventId: params.eventId ?? randomUUID(),
        },
        ctx
      );
    }
    case "merge-up":
      return mergeUpward({
        ...ctx,
        worktree: worktree ?? worktreeRoot(cwd),
        agentId: ctx.agentId ?? rootInfo(ctx)?.root_agent_id,
      });
    case "recover":
      return recoverRunFromLeaves(scope);
    case "export-delta":
      return exportDelta({
        ...scope,
        since,
        limit: limit == null ? undefined : Number(limit),
      });
    case "apply-delta": {
      const delta = JSON.parse(json ?? readFileSync(params.file ?? 0, "utf8"));
      return applyDelta({
        runId: current?.runId ?? delta.runId,
        runsDir: runsDir ?? current?.runsDir,
        delta,
        host,
      });
    }
    case "export-decisions":
      process.stdout.write(exportDecisionsTsv(scope));
      return;
    case "export":
      return readRun(scope);
    case "totals": {
      const summary = totals({ ...scope, by });
      if (json) return summary;
      console.log(renderTotals(summary));
      return;
    }
    default:
      throw new Error(
        "Expected start, record, merge-up, recover, export-delta, apply-delta, pull, export-decisions, totals, export, prune or status"
      );
  }
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url
)
  main();

async function main() {
  try {
    const result = await cli(process.argv.slice(2));
    if (result !== undefined) console.log(JSON.stringify(result));
  } catch (error) {
    console.error("pstack ledger: " + scrubText(error.message));
    process.exitCode = 1;
  }
}
