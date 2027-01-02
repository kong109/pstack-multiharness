import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join, posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";

if (process.versions.bun) {
  const { test } = await import("bun:test");
  test("remote ledger pulls and CLI under Node", () => {
    const result = spawnSync("node", ["--test", fileURLToPath(import.meta.url)], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }, 60000);
} else {
  const { test } = await import("node:test");
  const { DatabaseSync } = await import("node:sqlite");
  const scripts = new URL("../plugins/pstack/skills/poteto-mode/scripts/", import.meta.url);
  const ledger = fileURLToPath(new URL("ledger.mjs", scripts));
  const { pullRemote, pullLanes } = await import(new URL("ledger-pull.mjs", scripts));
  const {
    startRun, record, exportDelta, leafDbPath, runDbPath, readRun, totals, setSyncWatermark, mergeDb,
  } = await import(new URL("ledger.mjs", scripts));
  const runId = "demo";
  const at = "2026-01-01T00:00:00.000Z";
  const newer = "2026-01-01T01:00:00.000Z";
  const leaf = (ctx, id) => leafDbPath(ctx.runId, id, ctx);
  const root = (ctx) => runDbPath(ctx.runId, ctx);
  const wm = (ctx, host) => readRun(ctx).sync_watermarks.find((row) => row.host === host);

  function store(t) {
    const runsDir = mkdtempSync(join(tmpdir(), "pstack remote ledger-"));
    t.after(() => rmSync(runsDir, { recursive: true, force: true }));
    return { runId, runsDir };
  }

  function controller(t, worktree) {
    const ctx = store(t);
    return startRun({
      ...ctx, host: "mac", rootAgentId: "lead", worktree: worktree ?? ctx.runsDir,
      startedAt: at, updatedAt: at, writePointer: false,
    });
  }

  function events(ctx, agentId, host) {
    const write = (kind, payload) =>
      record(kind, { ...payload, ts: at, updatedAt: at }, { ...ctx, agentId, host });
    write("agent.started", { parentId: "lead", kind: "lane", host });
    write("usage.bucket", { model: "m", effort: "high", hour: at, calls: 1, input: 14, output: 3, cacheRead: 1 });
    write("tool.call", { callId: agentId, toolName: "test", status: "failed" });
    write("error", { errorId: agentId, category: "tool", messagePreview: "test failed", toolCallId: agentId });
    write("decision", { decisionId: agentId, phase: "test", decision: "fix", why: "error", evidence: "test", result: "pass" });
    write("lane.status", { eventId: agentId, handle: agentId, host, kind: "DONE" });
    write("agent.finished", { outcome: "done" });
  }

  function forensicRows(ctx) {
    const db = new DatabaseSync(root(ctx), { readOnly: true });
    try {
      const tables = ["agents", "usage_buckets", "tool_calls", "errors", "decisions", "lane_status"];
      return Object.fromEntries(tables.map((name) => [name, db.prepare("SELECT * FROM " + name + " ORDER BY 1").all()]));
    } finally {
      db.close();
    }
  }

  // Resolve host paths only when the command reaches that host. Every command
  // runs unmodified under Node against the host's own SQLite store. Cap stdout
  // at 1 MiB by default to enforce tuios's documented per-stream exec limit.
  function driver(ctx, prefix = "/home/dev/runs", os = "linux", { maxStdout = 1024 * 1024 } = {}) {
    const path = os === "windows" ? win32 : posix;
    const aliases = new Map([[prefix, ctx.runsDir]]);
    const calls = [];
    return {
      os,
      calls,
      exec(argv, options) {
        assert.equal(argv[0], "node");
        assert.ok(argv.every((arg) => typeof arg === "string"));
        assert.ok(options.timeoutMs > 0);
        calls.push(argv);
        const result = spawnSync(process.execPath, argv.slice(1).map((arg) => aliases.get(arg) ?? arg), {
          encoding: "utf8", cwd: ctx.runsDir, timeout: options.timeoutMs, maxBuffer: 64 * 1024 * 1024,
          env: {
            ...process.env, HOME: ctx.runsDir, USERPROFILE: ctx.runsDir, CLAUDE_CONFIG_DIR: "", CODEX_HOME: "",
            PSTACK_RUN: "", PSTACK_AGENT: "", PSTACK_AGENT_ID: "", PSTACK_RUNS_DIR: ctx.runsDir,
          },
        });
        if (result.error) throw result.error;
        let { stdout } = result;
        if (Buffer.byteLength(stdout, "utf8") > maxStdout) {
          stdout = Buffer.from(stdout, "utf8").subarray(0, maxStdout).toString("utf8");
        } else if (result.status === 0 && stdout.trim()) {
          const value = JSON.parse(stdout);
          if (value?.runDir) {
            for (const [key, file] of Object.entries(value)) {
              const alias = path.join(prefix, ...file.slice(ctx.runsDir.length).split(/[\\/]/));
              aliases.set(alias, file);
              value[key] = alias;
            }
            stdout = JSON.stringify(value) + "\r\n";
          }
        }
        return { code: result.status, stdout, stderr: result.stderr };
      },
    };
  }

  function installScripts(ctx) {
    const dir = join(ctx.runsDir, ".agents/skills/poteto-mode/scripts");
    mkdirSync(dirname(dir), { recursive: true });
    symlinkSync(dirname(ledger), dir, "junction");
  }

  test("live pages preserve every tied row and match a single-host Run DB, even on retry", async (t) => {
    const local = controller(t);
    const reference = controller(t, local.worktree);
    const remote = store(t);
    installScripts(remote);
    for (const id of ["a", "b"]) {
      for (const target of [reference, remote]) events(target, id, "linux");
      mergeDb(leaf(reference, id), root(reference));
    }
    mergeDb(leaf(remote, "a"), root(remote));
    const io = driver(remote);
    const pull = () => pullRemote({ ...local, hosts: ["linux", "linux"], ioFor: () => io, limit: 2 });
    const results = await pull();
    assert.equal(results.length, 1);
    const [first] = results;
    assert.equal(first.status, "ok", first.error);
    assert.equal(first.mode, "live");
    assert.equal(first.pages, 6);
    assert.equal(first.rowsApplied, 12);
    assert.equal(first.leavesArchived, 0);
    assert.equal(first.lastSyncAt, wm(local, "linux").last_sync_at);
    assert.equal(wm(local, "linux").last_cursor, exportDelta(remote).cursor);
    assert.deepEqual(forensicRows(local), forensicRows(reference));
    assert.deepEqual(totals(local), totals(reference));
    assert.equal(existsSync(leaf(local, "a")), false);
    const [second] = await pull();
    assert.equal(second.status, "ok", second.error);
    assert.equal(second.pages, 1);
    assert.equal(second.rowsApplied, 0);
    assert.deepEqual(totals(local), totals(reference));
    assert.deepEqual(forensicRows(local), forensicRows(reference));
    record("usage.bucket", {
      hour: at, model: "m", effort: "high", calls: 2, input: 55, updatedAt: newer,
    }, { ...remote, agentId: "a" });
    assert.equal((await pull())[0].rowsApplied, 1);
    assert.equal(totals(local).subtree.input, 69);
  });

  test("collect-run flushes a real transcript before export over Windows-style argv", async (t) => {
    const local = controller(t);
    const remote = store(t);
    installScripts(remote);
    const transcriptPath = fileURLToPath(new URL("./fixtures/ledger/transcripts/codex.jsonl", import.meta.url));
    record("agent.started", {
      agentId: "worker", parentId: "lead", host: "win", harness: "codex", transcriptPath, startedAt: at,
    }, remote);
    const remoteRunsDir = "D:\\Users\\Dev Team\\runs";
    const io = driver(remote, remoteRunsDir, "windows");
    const [result] = await pullRemote({ ...local, hosts: "win", ioFor: () => io, remoteRunsDir });
    assert.equal(result.status, "ok", result.error);
    assert.equal(totals(local).subtree.input, 23);
    assert.equal(totals(local).subtree.cacheRead, 8);
    assert.equal(forensicRows(local).tool_calls[0].tool_name, "shell");
    assert.ok(io.calls.some((args) => args.includes("collect-run") && args.includes(remoteRunsDir)));
  });

  test("a remote Run DB cannot replace the controller's host cursors or prevent an explicit retry", async (t) => {
    const local = controller(t);
    const remote = startRun({
      ...store(t), host: "build", rootAgentId: "worker", startedAt: newer, updatedAt: newer,
      worktree: local.worktree, writePointer: false,
    });
    setSyncWatermark({ host: "elsewhere", lastSyncAt: at, lastCursor: at }, local);
    setSyncWatermark({ host: "elsewhere", lastSyncAt: newer, lastCursor: newer, updatedAt: "2030-01-01" }, remote);
    const io = driver(remote);
    const options = { ...local, hosts: ["build"], ioFor: () => io };
    const [live] = await pullRemote(options);
    assert.equal(live.status, "ok", live.error);
    assert.equal(readRun(local).runs[0].root_agent_id, "lead");
    assert.equal(wm(local, "elsewhere").last_cursor, at);
    const [final] = await pullRemote({ ...options, mode: "final" });
    assert.equal(final.status, "ok", final.error);
    assert.equal(final.leavesArchived, 1);
    assert.equal(readRun(local).runs[0].root_agent_id, "lead");
    assert.equal(readRun(remote).runs[0].root_agent_id, "worker");
    assert.equal(wm(local, "elsewhere").last_cursor, at);
  });

  test("SQLite-only pulls keep parent and role when a later leaf contains just a finish", async (t) => {
    const local = controller(t);
    const remote = store(t);
    const original = store(t);
    record("agent.started", {
      agentId: "child", host: "build", kind: "lane", role: "reviewer", parentId: "lead", updatedAt: at,
    }, original);
    mergeDb(leaf(original, "child"), root(remote));
    record("agent.finished", { agentId: "child", outcome: "done", updatedAt: newer }, remote);
    const [result] = await pullRemote({ ...local, hosts: ["build"], ioFor: () => driver(remote), limit: 1 });
    assert.equal(result.status, "ok", result.error);
    const child = readRun(local).agents.find((agent) => agent.agent_id === "child");
    assert.deepEqual(child, readRun(remote).agents[0]);
  });

  test("discover agents, lane status and watermarks, skip local names and isolate each configured host", async (t) => {
    const local = controller(t);
    record("agent.started", { agentId: "one", host: "linux" }, local);
    record("lane.status", { host: "wsl", handle: "two", kind: "START" }, local);
    record("lane.status", { host: hostname(), handle: "mac", kind: "START" }, local);
    record("lane.status", { host: "local", handle: "self", kind: "START" }, local);
    setSyncWatermark({ host: "win", status: "unreachable" }, local);
    const config = {
      linux: { os: "linux", rex: "build" },
      wsl: { os: "linux", tuios: "wsl" },
      win: { os: "windows", herdr: "win" },
    };
    const ios = {};
    const chosen = {};
    for (const [host, id, prefix] of [
      ["linux", "one", "/home/dev/ledger"], ["wsl", "two", "/mnt/c/Dev Team/runs"], ["win", "three", "C:\\Dev Team\\runs"],
    ]) {
      const remote = store(t);
      events(remote, id, host);
      ios[host] = driver(remote, prefix, config[host].os);
    }
    const loadLaneApi = () => ({
      detectMux: () => "tmux",
      defaultContext: () => ({
        config: async () => ({ hosts: config }),
        async ioFor(host, mux) {
          chosen[host] = mux;
          return ios[host];
        },
      }),
    });
    const results = await pullRemote({ ...local, mode: "final", loadLaneApi, limit: 2 });
    assert.deepEqual(chosen, { linux: "rex", wsl: "tuios", win: "herdr" });
    for (const result of results) {
      assert.equal(result.status, "ok", result.error);
      assert.equal(result.pages, 3);
      assert.equal(result.leavesArchived, 1);
    }
    assert.equal(totals(local).subtree.input, 42);
    assert.deepEqual(totals(local).missingHosts, []);
    for (const id of ["one", "two", "three"]) assert.ok(existsSync(leaf(local, id)));
  });

  test("final checkpoints a live WAL, transfers multiple chunks and merges late rows without replacing newer local usage", async (t) => {
    const local = controller(t);
    const remote = store(t);
    for (const id of ["a", "b"]) events(remote, id, "build");
    const io = driver(remote);
    const options = { ...local, hosts: ["build"], ioFor: () => io };
    const [live] = await pullRemote(options);
    assert.equal(live.status, "ok", live.error);
    assert.equal(wm(local, "build").last_cursor, exportDelta(remote).cursor);
    record("usage.bucket", {
      hour: at, model: "m", effort: "high", calls: 3, input: 100, updatedAt: newer,
    }, { ...local, agentId: "a" });
    mergeDb(leaf(local, "a"), root(local));
    const file = leaf(remote, "b");
    const db = new DatabaseSync(file);
    try {
      db.exec("PRAGMA wal_autocheckpoint=0; CREATE TABLE pad(x); INSERT INTO pad VALUES(zeroblob(4000000)); DROP TABLE pad");
      // This older row falls behind the live cursor. Only the snapshot can restore it.
      record("tool.call", {
        callId: "late", ts: at, updatedAt: at, toolName: "build", status: "ok",
      }, { ...remote, agentId: "b" });
      assert.ok(statSync(file + "-wal").size > 0);
      const [first] = await pullRemote({ ...options, mode: "final" });
      assert.equal(first.status, "ok", first.error);
      assert.equal(first.leavesArchived, 2);
      assert.equal(first.rowsApplied, 0);
      assert.equal(statSync(file + "-wal").size, 0);
      assert.ok(statSync(file).size > 3 * 1024 * 1024);
      assert.deepEqual(readFileSync(leaf(local, "b")), readFileSync(file));
    } finally {
      db.close();
    }
    const rows = forensicRows(local);
    const summary = totals(local);
    assert.deepEqual(rows.tool_calls.map((row) => row.call_id), ["a", "b", "late"]);
    assert.equal(rows.usage_buckets[0].input_tokens, 100);
    assert.equal(summary.subtree.input, 114);
    const [retry] = await pullRemote({ ...options, mode: "final" });
    assert.equal(retry.status, "ok", retry.error);
    assert.deepEqual(forensicRows(local), rows);
    assert.deepEqual(totals(local), summary);
    const archived = new DatabaseSync(leaf(local, "a"), { readOnly: true });
    try {
      assert.equal(archived.prepare("SELECT input_tokens FROM usage_buckets").get().input_tokens, 100);
    } finally {
      archived.close();
    }
  });

  test("offline hosts retain their exact last success, redact errors and do not block healthy hosts", async (t) => {
    const local = controller(t);
    const remote = store(t);
    events(remote, "healthy", "up");
    const prior = exportDelta(remote).cursor;
    setSyncWatermark({ host: "down", lastSyncAt: at, lastCursor: prior }, local);
    const results = await pullRemote({
      ...local, hosts: ["down", "unknown", "up"],
      ioFor(host) {
        if (host === "down") return { exec() { throw new Error("timeout password=sentinel"); } };
        if (host === "unknown") return { exec: () => ({ code: 1, stderr: "No such built-in module: node:sqlite" }) };
        return driver(remote);
      },
    });
    assert.deepEqual(results.map((r) => r.status), ["unreachable", "unreachable", "ok"]);
    assert.equal(results[0].lastSyncAt, at);
    assert.equal(results[0].error, "timeout password=[REDACTED]");
    assert.match(results[1].error, /node:sqlite/);
    assert.equal(results[1].lastSyncAt, null);
    assert.equal(wm(local, "down").last_sync_at, at);
    assert.equal(wm(local, "down").last_cursor, prior);
    assert.equal(wm(local, "unknown").last_cursor, null);
    assert.equal(totals(local).subtree.input, 14);
    assert.ok(!readFileSync(root(local)).includes("sentinel"));
    const text = execFileSync(process.execPath, [ledger, "totals", "--run", runId, "--runs-dir", local.runsDir], { encoding: "utf8" });
    assert.ok(text.includes("down unreachable, last sync " + at));
    assert.ok(text.includes("unknown unreachable, last sync never"));
  });

  function modify(io, change) {
    return {
      exec(...args) {
        const result = io.exec(...args);
        if (result.code !== 0) return result;
        const value = JSON.parse(result.stdout);
        return { ...result, stdout: JSON.stringify(change(value) ?? value) };
      },
    };
  }

  test("a stalled cursor on a later page keeps the applied page and the last success, and a retry finishes", async (t) => {
    const local = controller(t);
    const remote = store(t);
    events(remote, "jobs", "build");
    const io = driver(remote);
    const options = { ...local, hosts: ["build"], limit: 2 };
    const since = "2025-12-31T23:59:00.000Z";
    setSyncWatermark({ host: "build", lastSyncAt: at, lastCursor: since }, local);
    let cursor;
    const stalled = modify(io, (value) => {
      if (value.tables) {
        cursor ??= value.cursor;
        value.cursor = cursor;
      }
    });
    const [failure] = await pullRemote({ ...options, ioFor: () => stalled });
    assert.equal(failure.status, "unreachable");
    assert.equal(failure.pages, 1);
    assert.match(failure.error, /cursor did not advance/);
    assert.equal(wm(local, "build").last_cursor, cursor);
    assert.equal(wm(local, "build").last_sync_at, at);
    const [retry] = await pullRemote({ ...options, ioFor: () => io });
    assert.equal(retry.status, "ok", retry.error);
    for (const table of ["tool_calls", "errors", "decisions", "lane_status"])
      assert.deepEqual(readRun(local)[table], readRun(remote)[table]);
    assert.equal(totals(local).subtree.input, 14);
    assert.deepEqual(totals(local).missingHosts, []);
    assert.equal(wm(local, "build").last_cursor, exportDelta(remote).cursor);
  });

  test("final rejects traversal, corrupt payloads and a different run before installing a leaf", async (t) => {
    const local = controller(t);
    const remote = store(t);
    events(remote, "safe", "build");
    const other = { ...store(t), runId: "other" };
    events(other, "safe", "build");
    const io = driver(remote);
    const options = { ...local, hosts: ["build"], mode: "final" };
    const wrong = readFileSync(leaf(other, "safe"));
    const broken = store(t);
    events(broken, "safe", "build");
    const db = new DatabaseSync(leaf(broken, "safe"));
    db.exec("ALTER TABLE tool_calls RENAME COLUMN tool_name TO unexpected");
    db.close();
    const payload = (bytes) => (value) =>
      value.data ? { ...value, size: bytes.length, data: bytes.toString("base64") } : value;
    for (const [change, expected] of [
      [(v) => Array.isArray(v) ? ["../evil"] : v, /Invalid ledger run or agent ID/],
      [payload(Buffer.from("bad")), /SQLite leaf header/],
      [payload(Buffer.from("SQLite format 3\0garbage")), /database|table/i],
      [payload(wrong), /run ID mismatch/],
      [payload(readFileSync(leaf(broken, "safe"))), /tool_name/],
    ]) {
      const [result] = await pullRemote({ ...options, ioFor: () => modify(io, change) });
      assert.equal(result.status, "unreachable");
      assert.match(result.error, expected);
      assert.equal(result.leavesArchived, 0);
      assert.equal(wm(local, "build").last_sync_at, null);
      assert.equal(existsSync(leaf(local, "safe")), false);
      assert.equal(existsSync(join(dirname(root(local)), "evil.sqlite")), false);
      assert.ok(!readdirSync(dirname(leaf(local, "safe"))).some((name) => name.includes(".tmp")));
    }
    const [good] = await pullRemote({ ...options, ioFor: () => io });
    assert.equal(good.status, "ok", good.error);
    const original = readFileSync(leaf(local, "safe"));
    const [bad] = await pullRemote({ ...options, ioFor: () => modify(io, payload(wrong)) });
    assert.equal(bad.status, "unreachable");
    assert.equal(bad.lastSyncAt, good.lastSyncAt);
    assert.deepEqual(readFileSync(leaf(local, "safe")), original);
  });

  test("CLI accepts repeated hosts, paginates with installed scripts and tolerates unavailable collection", (t) => {
    const local = controller(t);
    const remote = store(t);
    events(remote, "worker", "build");
    const home = local.runsDir;
    const api = join(home, "test lane.mjs");
    writeFileSync(api, [
      'import { spawnSync } from "node:child_process";',
      'export const apiVersion = 1;',
      'export function defaultContext() {',
      '  return {ioFor(host) {',
      '    return {exec([node, ...args], opts) {',
      '      if (node !== "node" || !opts.timeoutMs) throw new Error("expected node argv and timeout");',
      '      if (host === "absent") throw new Error("offline");',
      '      if (args.includes("collect-run")) return { code: 1, stderr: "unavailable" };',
      '      const result = spawnSync(process.execPath, args, {encoding: "utf8"});',
      '      return {...result, code: result.status};',
      '    }};',
      '  }};',
      '}',
    ].join("\n"));
    const windows = process.platform === "win32";
    const launcher = windows
      ? '@echo off\r\nif "%~1"=="--version" echo lane v10.0.0 (test.mjs)\r\nif "%~1"=="--api-path" echo %TEST_API%\r\n'
      : '#!/bin/sh\ncase "$1" in\n--version) echo "lane v10.0.0 (test.mjs)";;\n--api-path) echo "$TEST_API";;\nesac\n';
    writeFileSync(join(home, windows ? "lane.cmd" : "lane"), launcher, { mode: 0o755 });
    const env = { ...process.env, PATH: home, TEST_API: api, PSTACK_RUN: runId, PSTACK_RUNS_DIR: home };
    const cli = (...args) => spawnSync(process.execPath, [ledger, "pull", ...args], { cwd: home, encoding: "utf8", env });
    const result = cli("--live", "--host", "absent", "--host", "build", "--remote-runs-dir", remote.runsDir,
      "--remote-scripts-dir", dirname(ledger), "--limit", "2");
    assert.equal(result.status, 0, result.stderr);
    const [absent, build] = JSON.parse(result.stdout);
    assert.equal(absent.status, "unreachable");
    assert.equal(build.status, "ok", build.error);
    assert.equal(build.pages, 3);
    assert.ok(build.warnings?.some((w) => w.includes("collect-run")));
    assert.equal(totals(local).subtree.input, 14);
    const final = cli("--run", runId, "--runs-dir", home, "--final", "--host", "build",
      "--remote-runs-dir", remote.runsDir, "--remote-scripts-dir", dirname(ledger));
    assert.equal(final.status, 0, final.stderr);
    assert.equal(JSON.parse(final.stdout)[0].leavesArchived, 1);
    assert.equal(cli("--live", "--final").status, 1);
    assert.equal(cli("--limit", "0").status, 1);
    assert.deepEqual(JSON.parse(cli("--host", "local").stdout), []);
  });

  test("a row that lands in a file the export already read arrives with the next pull", async (t) => {
    for (const ledgerInstalled of [true, false]) {
      const local = controller(t);
      const remote = store(t);
      if (ledgerInstalled) installScripts(remote);
      const now = () => new Date().toISOString();
      const write = (agentId, callId, updatedAt) => record("tool.call",
        { callId, toolName: "test", status: "pass", ts: updatedAt, updatedAt }, { ...remote, agentId });
      write("a", "early", at);
      const late = now();
      write("b", "seen", now());
      const options = { ...local, hosts: ["build"], ioFor: () => driver(remote) };
      const [first] = await pullRemote(options);
      assert.equal(first.status, "ok", first.error);
      // Agent a stamped this row before b did, but saved it after the export read a's file.
      write("a", "late", late);
      const [second] = await pullRemote(options);
      assert.equal(second.status, "ok", second.error);
      assert.deepEqual(readRun(local).tool_calls.map((row) => row.call_id), ["early", "late", "seen"]);
    }
  });

  test("a pull that fails keeps another pull's later success, its own cursor and the last success time", async (t) => {
    const local = controller(t);
    const remote = store(t);
    events(remote, "jobs", "build");
    const io = driver(remote);
    const options = { ...local, hosts: ["build"] };
    let other;
    const [failure] = await pullRemote({
      ...options,
      async ioFor() {
        [other] = await pullRemote({ ...options, ioFor: () => io });
        throw new Error("connect timed out");
      },
    });
    assert.equal(other.status, "ok", other.error);
    assert.equal(failure.status, "unreachable");
    const row = wm(local, "build");
    assert.deepEqual([row.status, row.error, row.last_sync_at], ["ok", null, other.lastSyncAt]);
    assert.equal(row.last_cursor, exportDelta(remote).cursor);
    await pullRemote({ ...options, ioFor() { throw new Error("connect timed out"); } });
    const down = wm(local, "build");
    assert.deepEqual([down.status, down.last_sync_at, down.last_cursor], ["unreachable", other.lastSyncAt, row.last_cursor]);
  });

  test("a copied run pulls from the host it came from, also when that host gave the run its name", async (t) => {
    const remote = startRun({ ...store(t), host: "build", rootAgentId: "worker", startedAt: at, updatedAt: at, writePointer: false });
    const copy = store(t);
    const options = { ...copy, hosts: ["build"], ioFor: () => driver(remote) };
    assert.equal((await pullRemote(options))[0].status, "ok");
    record("lane.status", { eventId: "news", handle: "x", kind: "BLOCKED" }, remote);
    const [again] = await pullRemote(options);
    assert.equal(again?.status, "ok");
    assert.equal(readRun(copy).lane_status.length, 1);
    assert.deepEqual(await pullRemote({ ...options, hosts: ["local", hostname()] }), []);
  });

  function laneStore(t) {
    const local = controller(t);
    const lane = (handle, host) =>
      record("agent.started", { parentId: "lead", kind: "lane", host, lane: handle, ts: at, updatedAt: at },
        { ...local, agentId: handle, host });
    return { local, lane };
  }

  function tackle(ctx, id, handle, { startedAt = newer, launcher, landing } = {}) {
    const run = startRun({ runId: id, runsDir: ctx.runsDir, rootAgentId: id + "-lead", worktree: "/work/" + handle,
      repo: "demo/atlas", startedAt, updatedAt: startedAt, workflowTag: "tackle", writePointer: false });
    record("tackle.run", { repo: "demo/atlas", runBranch: id, startedAt, issues: [{ number: 7 }], landing }, run);
    if (launcher) record("tackle.round", { issueNum: 0, round: 0, kind: "meta", payload: { launcher } }, run);
    mergeDb(leaf(run, run.agentId), root(run));
    return run;
  }

  test("pullLanes copies each remote lane's own tackle run and reports a host it cannot reach", async (t) => {
    const { local, lane } = laneStore(t);
    const remote = store(t);
    lane("atlas1-a", "build");
    lane("atlas2-b", "down");
    lane("atlas3-c", "mac");
    tackle(remote, "mine", "atlas1-a");
    tackle(remote, "before-the-lane", "atlas1-a", { startedAt: "2025-12-01T00:00:00.000Z" });
    tackle(remote, "other", "atlas9-z");
    tackle(local, "here", "atlas3-c");

    const synced = [];
    const results = await pullLanes({
      ...local,
      syncPrs: ({ runId: id }) => synced.push(id),
      ioFor(host) {
        if (host === "down") throw new Error("connect timed out");
        return driver(remote);
      },
    });
    assert.deepEqual(results.map((r) => [r.host, r.runId, r.status]).sort(),
      [["build", "mine", "ok"], ["down", "demo", "unreachable"]]);
    assert.equal(readRun({ ...local, runId: "mine" }).tackle_runs.length, 1);
    assert.deepEqual(readdirSync(local.runsDir).filter((f) => ["other", "before-the-lane"].includes(f)), []);
    assert.deepEqual(synced.sort(), ["demo", "here", "mine"]);
    assert.equal(wm(local, "build").status, "ok");
    assert.equal(wm(local, "down").status, "unreachable");
  });

  test("pullLanes refreshes a copied run from its source and the wave's own records from its lanes' hosts", async (t) => {
    const { local, lane } = laneStore(t);
    lane("atlas1-a", "build");
    lane("atlas2-b", "bare");
    const remote = store(t);
    const mine = tackle(remote, "mine", "atlas1-a");
    record("lane.status", { eventId: "q1", handle: "atlas1-a", kind: "QUESTION" }, { ...remote, agentId: "atlas1-a" });
    const hosts = { build: driver(remote), bare: driver(store(t)) };
    const options = { runsDir: local.runsDir, syncPrs() {}, ioFor: (host) => hosts[host] };
    const results = await pullLanes({ ...options, runId });
    assert.deepEqual(results.map((r) => [r.runId, r.host, r.status]).sort(), [["demo", "build", "ok"], ["mine", "build", "ok"]]);
    assert.equal(readRun(local).lane_status[0].kind, "QUESTION");
    assert.equal(readRun(local).runs[0].root_agent_id, "lead");
    assert.equal(wm(local, "bare").status, "ok");
    assert.equal(hosts.bare.calls.length, 1);

    record("lane.status", { eventId: "b1", handle: "atlas1-a", kind: "BLOCKED" }, mine);
    hosts.build.calls.length = 0;
    const [copy] = await pullLanes({ ...options, runId: "mine" });
    assert.deepEqual([copy.runId, copy.host, copy.status], ["mine", "build", "ok"]);
    assert.equal(readRun({ runsDir: local.runsDir, runId: "mine" }).lane_status[0].kind, "BLOCKED");
    assert.ok(!hosts.build.calls.some((args) => args.includes("collect-run")));
  });

  test("a failed copy marks its host, and every failure is in the JSON that the command prints", async (t) => {
    const { local, lane } = laneStore(t);
    lane("atlas1-a", "build");
    lane("atlas2-b", "build");
    const remote = store(t);
    tackle(remote, "good", "atlas1-a");
    tackle(remote, "bad", "atlas2-b");
    const io = driver(remote);
    const flaky = { exec: (argv, opts) => argv.includes("bad") && !argv.at(-1).includes("lanes")
      ? { code: 1, stderr: "disk image is malformed" } : io.exec(argv, opts) };
    const pull = (host) => pullLanes({ ...local, ioFor: () => host, syncPrs({ runId: id }) { if (id === "good") throw new Error("gh offline"); } });
    const results = await pull(flaky);
    assert.deepEqual(results.map((r) => [r.runId, r.host, r.status, r.error]).sort(), [
      ["bad", "build", "unreachable", "disk image is malformed"],
      ["good", undefined, "sync-failed", "gh offline"],
      ["good", "build", "ok", null],
    ]);
    assert.deepEqual([wm(local, "build").status, wm(local, "build").error], ["unreachable", "disk image is malformed"]);
    await pull(io);
    assert.equal(wm(local, "build").status, "ok");

    mkdirSync(join(local.runsDir, "empty path"));
    record("pr.linked", { prNum: 1, repo: "demo/atlas" }, { ...local, runId: "good" });
    const printed = spawnSync(process.execPath, [ledger, "pull", "--lanes", "--json", "--run", runId, "--runs-dir", local.runsDir],
      { encoding: "utf8", cwd: local.runsDir, env: { ...process.env, PATH: join(local.runsDir, "empty path"), PSTACK_RUN: "", PSTACK_RUNS_DIR: "" } });
    assert.equal(printed.status, 0, printed.stderr);
    const failures = JSON.parse(printed.stdout);
    assert.deepEqual(failures.map((r) => [r.runId, r.host, r.status]), [["demo", "build", "unreachable"], ["good", undefined, "sync-failed"]]);
    assert.ok(failures.every((r) => r.error));
  });

  test("a lane finds its own tackle run by the recorded launcher, or else by name within the launching run's time", async (t) => {
    const { local, lane } = laneStore(t);
    lane("atlas1-a", "mac");
    lane("atlas2-b", "mac");
    const after = "2026-01-03T00:00:00.000Z";
    record("agent.finished", { finishedAt: "2026-01-02T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z" }, { ...local, agentId: "lead" });
    tackle(local, "named", "atlas1-a");
    tackle(local, "reused-later", "atlas1-a", { startedAt: after });
    tackle(local, "reused-by-another", "atlas1-a", { launcher: { runId: "wave-2", agentId: "atlas1-a" } });
    tackle(local, "linked-late", "atlas1-a", { startedAt: after, launcher: { runId, agentId: "atlas1-a" } });
    tackle(local, "linked-elsewhere", "other-folder", { launcher: { runId, agentId: "atlas2-b" } });
    const synced = [];
    await pullLanes({ ...local, syncPrs: ({ runId: id }) => synced.push(id) });
    assert.deepEqual(synced.sort(), ["demo", "linked-elsewhere", "linked-late", "named"]);
  });

  test("one pullLanes call asks GitHub once for a pull request or flake list that several runs need", async (t) => {
    const { local, lane } = laneStore(t);
    for (const handle of ["atlas1-a", "atlas2-b"]) {
      lane(handle, "mac");
      const run = tackle(local, "run-" + handle, handle);
      record("pr.linked", { prNum: 1, repo: "demo/atlas" }, run);
    }
    const asked = [];
    const results = await pullLanes({
      ...local,
      fetchPr(ref) {
        asked.push(ref.prNum);
        return { title: "Fix", state: "OPEN", openedAt: at, gates: [{ check: "build", conclusion: "FAILURE", ts: newer }] };
      },
      fetchFlakes(repo) { asked.push(repo); return []; },
    });
    assert.deepEqual(results, []);
    assert.deepEqual(asked, [1, "demo/atlas"]);
    const [a, b] = ["run-atlas1-a", "run-atlas2-b"].map((id) => readRun({ runsDir: local.runsDir, runId: id }).pr_outcomes[0]);
    assert.equal(a.gate_failed, 1);
    assert.equal(a.fetched_at, b.fetched_at);
  });

  test("oversized live delta pages automatically halve limit under a capped stdout stream", async (t) => {
    const local = controller(t);
    const remote = store(t);
    installScripts(remote);
    const large = "x".repeat(3000);
    for (let i = 0; i < 16; i++) {
      record(
        "decision",
        { decisionId: "d" + i, phase: "test", decision: large, why: large, evidence: "ev", result: "ok" },
        { ...remote, agentId: "big", host: "tuios-host" }
      );
    }
    const io = driver(remote, "/home/dev/runs", "linux", { maxStdout: 16 * 1024 });
    const [res] = await pullRemote({ ...local, hosts: ["tuios-host"], limit: 500, ioFor: () => io });
    assert.equal(res.status, "ok", res.error);
    assert.ok(res.pages > 1);
    assert.equal(readRun(local).decisions.length, 16);
  });
}
