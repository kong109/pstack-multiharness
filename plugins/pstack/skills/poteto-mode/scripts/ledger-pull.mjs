import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { loadLaneApi as installedLane } from "../../lane/release.mjs";
import {
  applyDelta,
  leafDbPath,
  mergeDb,
  readRun,
  resolveCurrentRun,
  runDbPath,
  setSyncWatermark,
} from "./ledger.mjs";
import {
  fetchHistory,
  fetchKnownFlakes,
  syncPullRequests,
} from "./ledger-github.mjs";
import { scrubText } from "./ledger-redact.mjs";
import { SCHEMA_VERSION, TABLES } from "./ledger-schema.mjs";

// laneRuns also runs here, for the lanes on this machine.
const require = createRequire(import.meta.url);

// These functions run under the host's Node. Resolve paths there, including
// drive letters, the host's home directory and any PSTACK_RUNS_DIR override.
function discover(runId, runsDir, scriptsDir) {
  const { existsSync, readdirSync } = require("node:fs");
  const { join, resolve } = require("node:path");
  const home = require("node:os").homedir();
  const env = process.env;
  if (!require("node:sqlite").DatabaseSync)
    throw new Error("Remote Node lacks node:sqlite");
  runsDir = resolve(
    runsDir || env.PSTACK_RUNS_DIR || join(home, ".agents/pstack/runs")
  );
  const runDir = join(runsDir, runId);
  if (
    !existsSync(join(runDir, "run.sqlite")) &&
    !existsSync(join(runDir, "leaves"))
  )
    throw new Error("Missing remote ledger run " + runId);

  const roots = [
    join(home, ".agents"),
    join(home, ".gemini/config/plugins/pstack"),
    join(home, ".config/opencode"),
    join(home, ".pi/agent"),
    join(
      home,
      ".pi/agent/git/github.com/kong109/pstack-multiharness/plugins/pstack"
    ),
  ];
  for (const base of [
    env.CLAUDE_CONFIG_DIR || join(home, ".claude"),
    env.CODEX_HOME || join(home, ".codex"),
  ]) {
    roots.push(base);
    const cache = join(base, "plugins/cache/pstack-multiharness/pstack");
    if (!scriptsDir && existsSync(cache)) {
      const versions = readdirSync(cache).sort((a, b) =>
        b.localeCompare(a, "en", { numeric: true })
      );
      for (const version of versions) roots.push(join(cache, version));
    }
  }
  const dirs = scriptsDir
    ? [resolve(scriptsDir)]
    : roots.map((root) => join(root, "skills/poteto-mode/scripts"));
  const find = (name) => dirs.map((dir) => join(dir, name)).find(existsSync);
  return {
    runsDir,
    runDir,
    ledger: find("ledger.mjs"),
    usage: find("usage.mjs"),
  };
}

function listLeaves(runDir) {
  const { existsSync, readdirSync } = require("node:fs");
  const leaves = require("node:path").join(runDir, "leaves");
  if (!existsSync(leaves)) return [];
  return readdirSync(leaves, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sqlite"))
    .map((entry) => entry.name.slice(0, -7))
    .sort();
}

// Each lane's tackle run has its own run ID on the lane's host. Its root agent
// works in the lane's worktree, whose folder name is the lane handle. A newer
// run names the run and the agent that launched it. `launcher` is the JSON of
// { runId, endedAt, lanes: [[handle, startedAt]] }. The result also names the
// launcher's own run, without a handle, when this host holds records of it.
// A caller that asks often can keep what `read` returned for an unchanged file.
export function laneRuns(runsDir, launcher, keep = (file, read) => read()) {
  const { DatabaseSync } = require("node:sqlite");
  const { existsSync, readdirSync } = require("node:fs");
  const { join, resolve } = require("node:path");
  const home = require("node:os").homedir();
  runsDir = resolve(
    runsDir || process.env.PSTACK_RUNS_DIR || join(home, ".agents/pstack/runs")
  );
  const { runId, endedAt, lanes } = JSON.parse(launcher);
  const started = new Map(lanes);
  const found = [];
  if (!existsSync(runsDir)) return found;
  function read(file) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000");
      return db
        .prepare(
          `SELECT a.worktree, t.started_at, t.updated_at,
             (SELECT payload_json FROM tackle_rounds
              WHERE kind = 'meta' AND issue_num = 0 AND round = 0) AS meta
           FROM tackle_runs t
           JOIN runs r USING (run_id)
           JOIN agents a ON a.agent_id = r.root_agent_id`
        )
        .get();
    } finally {
      db.close();
    }
  }
  for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
    const file = join(runsDir, entry.name, "run.sqlite");
    if (!entry.isDirectory()) continue;
    if (entry.name === runId) {
      if (existsSync(file) || existsSync(join(runsDir, runId, "leaves")))
        found.push({ runId });
      continue;
    }
    if (!existsSync(file)) continue;
    try {
      const row = keep(file, () => read(file));
      const link = JSON.parse(row?.meta ?? "{}").launcher;
      const handle = started.has(link?.agentId)
        ? link.agentId
        : row?.worktree?.split(/[\\/]/).at(-1);
      // The lane's host keeps its own clock. Allow a difference of 5 minutes.
      const at = Date.parse(row?.started_at);
      const inTime =
        at + 300_000 >= Date.parse(started.get(handle)) &&
        !(at - 300_000 > Date.parse(endedAt));
      if (link ? link.runId === runId && started.has(handle) : inTime)
        found.push({
          runId: entry.name,
          handle,
          updatedAt: row.updated_at,
        });
    } catch {
      // One damaged or older run must not hide the others.
    }
  }
  return found;
}

// A host may retain just its SQLite store. Use the same v1 ordering as
// exportDelta, including the primary key for ties across page boundaries.
function sqlitePage(runDir, runId, options) {
  const { DatabaseSync } = require("node:sqlite");
  const { existsSync } = require("node:fs");
  const { join } = require("node:path");
  const { keys, start, since, limit, v } = JSON.parse(options);
  const horizon = new Date(Date.now() - 30_000).toISOString();
  const files = listLeaves(runDir).map((id) =>
    join(runDir, "leaves", id + ".sqlite")
  );
  const root = join(runDir, "run.sqlite");
  if (existsSync(root)) files.unshift(root);
  const rows = new Map();
  for (const file of files) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000");
      if (
        db.prepare("SELECT value FROM schema_meta WHERE key='run_id'").get()
          ?.value !== runId
      )
        throw new Error("Remote ledger run ID mismatch");
      for (const [name, columns] of Object.entries(keys)) {
        // Keep distinct versions so applyDelta can combine a partial finish
        // with an earlier start. Each source need only contribute one page.
        const query = db.prepare(
          `SELECT *, json_array(${columns}) AS row_key FROM ${name}
           WHERE (updated_at, ?, row_key) > (?, ?, ?)
           ORDER BY updated_at, row_key LIMIT ?`
        );
        for (const { row_key, ...row } of query.iterate(
          name,
          ...start,
          limit + 1
        )) {
          const order = [row.updated_at, name, row_key].join("\0");
          const prior = rows.get(order);
          if (!prior || row.seq_ms >= prior.seq_ms) rows.set(order, row);
        }
      }
    } finally {
      db.close();
    }
  }
  const tables = {};
  const page = [...rows.keys()].sort().slice(0, limit);
  for (const order of page)
    (tables[order.split("\0")[1]] ??= []).push(rows.get(order));
  const cursor = page.length
    ? "v1." +
      Buffer.from(JSON.stringify(page.at(-1).split("\0"))).toString("base64url")
    : since;
  return { v, runId, cursor, horizon, hasMore: rows.size > limit, tables };
}

function snapshotChunk(runDir, agentId, offset, chunkSize) {
  const fs = require("node:fs");
  const { DatabaseSync } = require("node:sqlite");
  const file = require("node:path").join(runDir, "leaves", agentId + ".sqlite");
  if (!fs.lstatSync(file).isFile()) throw new Error("Invalid remote leaf");
  if (offset === "0") {
    const db = new DatabaseSync(file);
    try {
      db.exec("PRAGMA busy_timeout=5000");
      if (db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get().busy)
        throw new Error("Remote leaf WAL busy");
    } finally {
      db.close();
    }
  }
  const fd = fs.openSync(file, "r");
  try {
    const { size, mtimeMs } = fs.fstatSync(fd);
    const bytes = Buffer.alloc(
      Math.min(Number(chunkSize), size - Number(offset))
    );
    const n = fs.readSync(fd, bytes, 0, bytes.length, Number(offset));
    if (
      n !== bytes.length ||
      fs.statSync(file + "-wal", { throwIfNoEntry: false })?.size
    )
      throw new Error("Remote leaf changed during transfer");
    return { size, mtimeMs, data: bytes.toString("base64") };
  } finally {
    fs.closeSync(fd);
  }
}

function remoteNode(io) {
  async function node(...args) {
    const { code, stdout, stderr } = await io.exec(["node", ...args], {
      timeoutMs: 30_000,
    });
    if (code !== 0)
      throw new Error(stderr?.trim() || "Remote node exited " + code);
    try {
      return JSON.parse(stdout.trim());
    } catch {
      const err = new Error(
        "Expected remote ledger JSON. Check Node and node:sqlite availability."
      );
      err.code = "REMOTE_JSON";
      throw err;
    }
  }
  function probe(fn, ...args) {
    const helpers = fn === sqlitePage ? listLeaves.toString() : "";
    const script = `${helpers}\nconsole.log(JSON.stringify((${fn})(...process.argv.slice(1))))`;
    return node("-e", script, "--", ...args);
  }
  return { node, probe };
}

function cursorParts(cursor) {
  if (!cursor) return ["", "", ""];
  if (!cursor.startsWith("v1."))
    return [new Date(cursor).toISOString(), "~", ""];
  const parts = JSON.parse(
    Buffer.from(cursor.slice(3), "base64url").toString()
  );
  if (
    !Array.isArray(parts) ||
    parts.length !== 3 ||
    !parts.every((part) => typeof part === "string")
  )
    throw new Error("Invalid remote ledger cursor");
  return parts;
}

const keys = Object.fromEntries(
  Object.entries(TABLES).map(([name, table]) => [name, table.keys])
);

async function pullPages(remote, paths, ctx, summary, since, limit) {
  const { runId } = ctx;
  const args = ["--run", runId, "--runs-dir", paths.runsDir];
  if (paths.usage) {
    await remote.node(paths.usage, "collect-run", ...args).catch((error) => {
      (summary.warnings ??= []).push(
        "collect-run: " + scrubText(error?.message ?? String(error))
      );
    });
  }
  let pageLimit = limit;
  let horizon;
  for (;;) {
    const start = cursorParts(since);
    let delta;
    try {
      delta = paths.ledger
        ? await remote.node(
            paths.ledger,
            "export-delta",
            ...args,
            "--limit",
            String(pageLimit),
            ...(since ? ["--since", since] : [])
          )
        : await remote.probe(
            sqlitePage,
            paths.runDir,
            runId,
            JSON.stringify({
              v: SCHEMA_VERSION,
              keys,
              start,
              since,
              limit: pageLimit,
            })
          );
    } catch (error) {
      if (
        pageLimit > 1 &&
        (error?.code === "REMOTE_JSON" ||
          /maxBuffer|stdout.*exceeded|truncated/i.test(error?.message ?? ""))
      ) {
        pageLimit = Math.max(1, Math.floor(pageLimit / 2));
        continue;
      }
      throw error;
    }
    if (
      !delta?.tables ||
      typeof delta.hasMore !== "boolean" ||
      typeof delta.tables !== "object" ||
      Array.isArray(delta.tables)
    )
      throw new Error("Invalid remote ledger delta");
    const hasRows = Object.values(delta.tables).some((rows) => rows.length);
    if (
      (delta.hasMore || hasRows) &&
      cursorParts(delta.cursor).join("\0") <= start.join("\0")
    )
      throw new Error("Remote ledger cursor did not advance");
    // A host can start its own subtree under the same run ID. Its local
    // root and connection history must not reparent the controller's run.
    delete delta.tables.sync_watermarks;
    if (ctx.rootAgentId && delta.tables.runs)
      delta.tables.runs = delta.tables.runs.filter(
        (row) => row.root_agent_id === ctx.rootAgentId
      );
    const rows = Object.values(delta.tables).flat();
    for (const row of rows) {
      if (row.agent_id != null) leafDbPath(runId, row.agent_id, ctx);
    }
    // Older hosts report no horizon.
    if (delta.horizon && !(delta.horizon >= horizon)) horizon = delta.horizon;
    const late = horizon && cursorParts(delta.cursor)[0] > horizon;
    since = applyDelta({
      ...ctx,
      delta,
      host: summary.host,
      cursor: late ? horizon : delta.cursor,
      partial: true,
    });
    summary.pages++;
    summary.rowsApplied += rows.length;
    if (!delta.hasMore) return;
  }
}

function prepareLeaf(file, { runId, rootAgentId }, agentId) {
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA trusted_schema=OFF");
    if (
      db.prepare("SELECT value FROM schema_meta WHERE key='run_id'").get()
        ?.value !== runId
    )
      throw new Error("Remote leaf run ID mismatch");
    if (db.prepare("PRAGMA user_version").get().user_version !== SCHEMA_VERSION)
      throw new Error("Unsupported remote leaf schema");
    if (db.prepare("PRAGMA quick_check").get().quick_check !== "ok")
      throw new Error("Corrupt SQLite leaf");
    if (
      db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type IN ('trigger', 'view')"
        )
        .get()
    )
      throw new Error("Unexpected SQLite leaf schema");
    if (db.prepare("SELECT 1 FROM sync_watermarks LIMIT 1").get())
      throw new Error("Remote leaf contains controller watermarks");
    for (const [name, { columns }] of Object.entries(TABLES)) {
      const ids = Object.entries({ run_id: runId, agent_id: agentId }).filter(
        ([key]) => columns.includes(key)
      );
      const where = ids.map(([key]) => key + " != ?").join(" OR ");
      const check = db.prepare(
        `SELECT ${columns} FROM ${name} WHERE ${where} LIMIT 1`
      );
      if (check.get(...ids.map(([, value]) => value)))
        throw new Error("Remote leaf run or agent ID mismatch");
    }
    // readRun merges archived leaves again, so apply the same root rule
    // to the staged copy. Keep all the agent's own forensic records.
    if (rootAgentId)
      db.prepare("DELETE FROM runs WHERE root_agent_id IS NOT ?").run(
        rootAgentId
      );
  } finally {
    db.close();
  }
}

// Keep base64 + JSON well under tuios's 1 MiB per-stream exec cap and Rex capture buffers.
const chunkSize = 256 * 1024;

async function archiveLeaf(remote, runDir, ctx, agentId) {
  const file = leafDbPath(ctx.runId, agentId, ctx);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    let size, mtimeMs;
    let offset = 0;
    do {
      const chunk = await remote.probe(
        snapshotChunk,
        runDir,
        agentId,
        String(offset),
        String(chunkSize)
      );
      const bytes = Buffer.from(chunk.data, "base64");
      if (!offset) {
        if (bytes.toString("latin1", 0, 16) !== "SQLite format 3\0")
          throw new Error("Invalid SQLite leaf header");
        ({ size, mtimeMs } = chunk);
      }
      if (
        !Number.isSafeInteger(size) ||
        chunk.size !== size ||
        chunk.mtimeMs !== mtimeMs ||
        bytes.length !== Math.min(chunkSize, size - offset) ||
        bytes.toString("base64") !== chunk.data
      )
        throw new Error("Invalid or changed SQLite leaf chunk");
      writeFileSync(temp, bytes, { flag: offset ? "a" : "wx", mode: 0o600 });
      offset += bytes.length;
    } while (offset < size);
    prepareLeaf(temp, ctx, agentId);
    if (existsSync(file)) mergeDb(file, temp);
    renameSync(temp, file);
    mergeDb(file, runDbPath(ctx.runId, ctx));
  } finally {
    for (const suffix of ["", "-shm", "-wal"])
      rmSync(temp + suffix, { force: true });
  }
}

// Returns the last success. A pull that started later may have had one since,
// and then this failure is old news.
function recordFailure(ctx, host, startedAt, { status, error }) {
  const { sync_watermarks } = readRun(ctx, { only: ["sync_watermarks"] });
  const lastSyncAt =
    sync_watermarks.find((row) => row.host === host)?.last_sync_at ?? null;
  if (!(lastSyncAt > startedAt))
    setSyncWatermark({ host, status, error }, ctx);
  return lastSyncAt;
}

async function laneTransport(loadLaneApi) {
  const api = await loadLaneApi();
  const ctx = api.defaultContext();
  const config = await ctx.config?.();
  let active;
  try {
    active = api.detectMux?.(ctx.env);
  } catch {
    // Monitoring can run outside a multiplexer.
  }
  return (host) => {
    const entry = config?.hosts?.[host];
    const mux =
      entry?.mux ??
      [active, "rex", "tuios", "herdr", "tmux"].find(
        (name) => name && entry?.[name]
      );
    return ctx.ioFor(host, mux ?? active ?? "rex");
  };
}

export async function pullRemote({
  runId,
  runsDir,
  cwd,
  hosts,
  mode = "live",
  collect = true,
  limit = 500,
  remoteRunsDir = "",
  remoteScriptsDir = "",
  ioFor,
  loadLaneApi = installedLane,
} = {}) {
  const current = resolveCurrentRun({ runId, runsDir, cwd });
  if (!current) throw new Error("No active ledger run");
  if (!["live", "final"].includes(mode))
    throw new Error("Expected live or final pull");
  if (!Number.isSafeInteger(limit) || limit <= 0)
    throw new Error("Invalid ledger delta limit");
  const ctx = { runId: current.runId, runsDir: current.runsDir };
  const data = readRun(ctx, {
    only: ["runs", "agents", "lane_status", "sync_watermarks"],
  });
  ctx.rootAgentId = data.runs[0]?.root_agent_id;
  const local = new Set(["local", hostname()]);
  // A copied run names the machine it came from, so only a guess skips it.
  if (!hosts?.length) local.add(data.runs[0]?.host);
  const names = hosts?.length
    ? [hosts].flat()
    : [...data.agents, ...data.lane_status, ...data.sync_watermarks].map(
        (row) => row.host
      );
  const targets = new Set(names.filter((host) => host && !local.has(host)));
  if (!targets.size) return [];
  const transport = ioFor ?? laneTransport(loadLaneApi);
  const results = [];
  for (const host of targets) {
    const prior = data.sync_watermarks.find((row) => row.host === host);
    const summary = {
      host,
      mode,
      status: "ok",
      pages: 0,
      rowsApplied: 0,
      leavesArchived: 0,
      lastSyncAt: prior?.last_sync_at ?? null,
      error: null,
    };
    const startedAt = new Date().toISOString();
    try {
      const connect = await transport;
      const remote = remoteNode(await connect(host));
      const paths = await remote.probe(
        discover,
        ctx.runId,
        remoteRunsDir,
        remoteScriptsDir
      );
      if (!collect) delete paths.usage;
      await pullPages(
        remote,
        paths,
        ctx,
        summary,
        prior?.last_cursor ?? null,
        limit
      );
      if (mode === "final") {
        const ids = await remote.probe(listLeaves, paths.runDir);
        for (const agentId of ids) {
          await archiveLeaf(remote, paths.runDir, ctx, agentId);
          summary.leavesArchived++;
        }
      }
      summary.lastSyncAt = setSyncWatermark(
        { host, status: "ok" },
        ctx
      ).last_sync_at;
    } catch (error) {
      summary.status = "unreachable";
      summary.error = scrubText(error?.message ?? String(error));
      summary.lastSyncAt = recordFailure(ctx, host, startedAt, summary);
    }
    results.push(summary);
  }
  return results;
}

// Several runs can need the same answer. Ask once, and keep a failure too.
function once(load) {
  const kept = new Map();
  return (arg) => {
    const key = JSON.stringify(arg);
    if (!kept.has(key)) kept.set(key, (async () => load(arg))());
    return kept.get(key);
  };
}

// Refreshes what this run's page shows: the run itself when another host holds
// records of it, the tackle run of every lane it launched, and their PRs. It
// changes nothing on those hosts. Every failure is in the returned array.
export async function pullLanes({
  runId,
  runsDir,
  cwd,
  remoteRunsDir = "",
  ioFor,
  loadLaneApi = installedLane,
  syncPrs = syncPullRequests,
  fetchPr = fetchHistory,
  fetchFlakes = fetchKnownFlakes,
} = {}) {
  const current = resolveCurrentRun({ runId, runsDir, cwd });
  if (!current) throw new Error("No active ledger run");
  const ctx = { runId: current.runId, runsDir: current.runsDir };
  const data = readRun(ctx, { only: ["runs", "agents", "sync_watermarks"] });
  const [run] = data.runs;
  const lanes = data.agents.filter((agent) => agent.kind === "lane");
  const query = (rows) =>
    JSON.stringify({
      runId: ctx.runId,
      endedAt: run?.ended_at,
      lanes: rows.map((row) => [row.lane ?? row.agent_id, row.started_at]),
    });
  // Only a pull stores a cursor, so these hosts hold records of this run. A
  // copied run came from one of them, and its header can carry that name.
  const sources = new Set(
    data.sync_watermarks.filter((row) => row.last_cursor).map((row) => row.host)
  );
  const local = new Set([null, "local", hostname()]);
  if (!sources.has(run?.host)) local.add(run?.host);
  const byHost = Map.groupBy(lanes, (lane) => lane.host);
  for (const host of sources) if (!byHost.has(host)) byHost.set(host, []);

  const results = [];
  const message = (error) => scrubText(error?.message ?? String(error));
  const runs = new Set([ctx.runId]);
  try {
    // Lanes on this machine, and earlier copies of the others.
    for (const { runId: id } of laneRuns(ctx.runsDir, query(lanes)))
      runs.add(id);
  } catch (error) {
    results.push({
      runId: ctx.runId,
      status: "unreachable",
      error: message(error),
    });
  }

  let transport;
  const connect = async (host) => {
    transport ??= ioFor ?? laneTransport(loadLaneApi);
    return (await transport)(host);
  };
  async function copy(id, host) {
    const options = { runId: id, runsDir: ctx.runsDir, remoteRunsDir };
    try {
      const [result] = await pullRemote({
        ...options,
        hosts: [host],
        collect: false,
        ioFor: connect,
      });
      return { runId: id, ...result };
    } catch (error) {
      const status = "unreachable";
      return { runId: id, host, status, error: message(error) };
    }
  }
  for (const [host, rows] of byHost) {
    if (local.has(host)) continue;
    const startedAt = new Date().toISOString();
    try {
      const found = rows.length
        ? await remoteNode(await connect(host)).probe(
            laneRuns,
            remoteRunsDir,
            query(rows)
          )
        : [ctx];
      // Each run has its own database, so the copies cannot collide.
      const copies = await Promise.all(found.map((r) => copy(r.runId, host)));
      results.push(...copies);
      for (const { runId: id, status } of copies)
        if (status === "ok") runs.add(id);
      const failed = copies.find((result) => result.status !== "ok");
      const { status, error } = failed ?? { status: "ok" };
      setSyncWatermark({ host, status, error }, ctx);
    } catch (error) {
      const failure = { host, status: "unreachable", error: message(error) };
      results.push({ runId: ctx.runId, ...failure });
      try {
        recordFailure(ctx, host, startedAt, failure);
      } catch {
        // The result carries the failure when the store is busy.
      }
    }
  }

  const github = {
    // Every run must date a shared answer by its one request.
    fetchPr: once(async (ref) => {
      const fetchedAt = new Date().toISOString();
      return { fetchedAt, ...(await fetchPr(ref)) };
    }),
    fetchFlakes: once(fetchFlakes),
  };
  for (const id of runs) {
    try {
      await syncPrs({ runId: id, runsDir: ctx.runsDir, ...github });
    } catch (error) {
      results.push({ runId: id, status: "sync-failed", error: message(error) });
    }
  }
  return results;
}

export function pullCli(args) {
  const string = { type: "string" };
  const boolean = { type: "boolean" };
  const { values } = parseArgs({
    args,
    options: {
      run: string,
      cwd: string,
      "runs-dir": string,
      "remote-runs-dir": string,
      "remote-scripts-dir": string,
      limit: string,
      host: { ...string, multiple: true },
      live: boolean,
      final: boolean,
      lanes: boolean,
      json: boolean,
    },
  });
  if (values.live && values.final)
    throw new Error("Choose either --live or --final");
  if (values.lanes)
    return pullLanes({
      runId: values.run,
      cwd: values.cwd,
      runsDir: values["runs-dir"],
      remoteRunsDir: values["remote-runs-dir"],
    });
  return pullRemote({
    runId: values.run,
    cwd: values.cwd,
    runsDir: values["runs-dir"],
    remoteRunsDir: values["remote-runs-dir"],
    remoteScriptsDir: values["remote-scripts-dir"],
    hosts: values.host,
    mode: values.final ? "final" : "live",
    limit: values.limit === undefined ? undefined : Number(values.limit),
  });
}
