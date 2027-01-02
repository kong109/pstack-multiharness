import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { scrubJson, scrubRecord, scrubText } from "../plugins/pstack/skills/poteto-mode/scripts/ledger-redact.mjs";

const script = fileURLToPath(new URL("../plugins/pstack/skills/poteto-mode/scripts/ledger.mjs", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/ledger", import.meta.url));

if (process.versions.bun) {
  const { test } = await import("bun:test");
  test("SQLite ledger library and CLI under Node", () => {
    const result = spawnSync("node", ["--test", fileURLToPath(import.meta.url)], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }, 60000);
} else {
  const { test, afterEach } = await import("node:test");
  const { DatabaseSync } = await import("node:sqlite");
  const ledger = await import(pathToFileURL(script));
  const {
    agentDbPath,
    applyDelta,
    checkpointDb,
    drainDropBoxes,
    exportDecisionsTsv,
    exportDelta,
    leafDbPath,
    mergeDb,
    mergeUpward,
    pruneIdleRuns,
    readRun,
    record,
    recordAgentFinished,
    recordAgentStarted,
    recordDecision,
    recordError,
    recordHookEvent,
    recordIssueSynopsis,
    recordLaneStatus,
    recordPrLink,
    recordPrOutcome,
    recordTackleRound,
    recordTackleRun,
    recordToolCall,
    recordUsageBucket,
    recoverRunFromLeaves,
    resolveCurrentRun,
    runDbPath,
    setSyncWatermark,
    sqliteAvailable,
    startRun,
    tagWorkflow,
    totals,
  } = ledger;
  const made = [];
  function temp() {
    const path = mkdtempSync(join(tmpdir(), "pstack-ledger-"));
    made.push(path);
    return path;
  }
  afterEach(() => {
    for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
  });

  function start(options = {}) {
    const cwd = temp();
    return startRun({
      cwd,
      runsDir: join(cwd, "runs"),
      repo: "org/repo",
      host: "local",
      runId: "test",
      rootAgentId: "root",
      ...options,
    });
  }
  const leaf = (ctx) => leafDbPath(ctx.runId, ctx.agentId, ctx);
  const root = (ctx) => runDbPath(ctx.runId, ctx);
  const aggregate = (ctx, id) => agentDbPath(ctx.runId, id, ctx);
  function moveToDrop(ctx) {
    const file = join(ctx.worktree, ".pstack/leaves", ctx.agentId + ".sqlite");
    mkdirSync(dirname(file), { recursive: true });
    fs.renameSync(leaf(ctx), file);
    return file;
  }
  function query(file, sql) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db
        .prepare(sql)
        .all()
        .map((row) => ({ ...row }));
    } finally {
      db.close();
    }
  }
  function cli(cwd, args, input) {
    return execFileSync("node", [script, ...args], {
      encoding: "utf8",
      cwd,
      input,
      env: { ...process.env, PSTACK_RUN: "", PSTACK_RUNS_DIR: "", PSTACK_AGENT_ID: "", PSTACK_AGENT: "" },
    });
  }
  const hour = "2026-01-10T12:00:00.000Z";
  const later = "2026-01-10T12:00:01.000Z";
  const decision = { phase: "design", decision: "test", why: "evidence", evidence: "PR 7", result: "pass" };
  const bucket = { hour, model: "model", effort: "high", calls: 1, source: "test" };

  test("the worktree pointer stays inside its git root and explicit IDs win", () => {
    const ctx = start();
    const dir = join(ctx.worktree, "src", "sub");
    mkdirSync(dir, { recursive: true });
    const pointer = JSON.parse(readFileSync(join(ctx.worktree, ".pstack/run.json"), "utf8"));
    assert.deepEqual(pointer, {
      v: 1,
      runId: "test",
      agentId: "root",
      parentId: null,
      repo: "org/repo",
      host: "local",
      runsDir: ctx.runsDir,
    });
    assert.deepEqual(resolveCurrentRun({ cwd: dir, env: {} }), pointer);
    const env = { PSTACK_RUN: "inherited", PSTACK_RUNS_DIR: "custom", PSTACK_AGENT_ID: "lane" };
    assert.equal(resolveCurrentRun({ cwd: dir, env }).agentId, "lane");
    assert.equal(resolveCurrentRun({ cwd: dir, env, runId: "manual" }).runId, "manual");
    assert.equal(resolveCurrentRun({ cwd: dir, env, runId: "manual" }).agentId, undefined);
    assert.equal(resolveCurrentRun({ cwd: dir, env, runsDir: "override" }).runsDir, "override");
    mkdirSync(join(dir, ".git"));
    assert.equal(resolveCurrentRun({ cwd: dir, env: {} }), null);
    assert.throws(() => leafDbPath("run", "../escape", ctx));
    assert.throws(() => runDbPath("..", ctx));
    assert.equal(startRun({ ...ctx, rootAgentId: "second", writePointer: false }).agentId, "root");
    tagWorkflow("tackle", ctx);
    tagWorkflow("tackle", ctx);
    assert.deepEqual(JSON.parse(readRun(ctx).runs[0].workflow_tags), ["tackle"]);
  });

  test("a pointer to a runs folder from another machine falls back to this one and brings its drop-boxes along", () => {
    const ctx = start();
    const lane = { ...ctx, agentId: "lane" };
    recordAgentStarted({ kind: "lane", parentId: "root" }, lane);
    recordLaneStatus({ handle: "lane", kind: "BLOCKED", eventId: "before" }, lane);
    recordDecision({ ...decision, decisionId: "child" }, { ...ctx, agentId: "child" });
    const boxes = [lane, { ...ctx, agentId: "child" }].map(moveToDrop);
    fs.renameSync(ctx.runsDir, ctx.runsDir + "-on-the-other-machine");
    const home = temp();
    const env = { ...process.env, HOME: home, USERPROFILE: home, PSTACK_RUN: "", PSTACK_RUNS_DIR: "", PSTACK_AGENT_ID: "lane", PSTACK_AGENT: "" };
    execFileSync("node", [script, "status", "lane", "QUESTION", "which base?"], { cwd: ctx.worktree, env });
    const rows = readRun({ runId: ctx.runId, runsDir: join(home, ".agents", "pstack", "runs") });
    assert.deepEqual(rows.lane_status.map((row) => row.kind).sort(), ["BLOCKED", "QUESTION"]);
    assert.deepEqual(rows.decisions.map((row) => row.decision_id), ["child"]);
    assert.deepEqual(boxes.map((file) => existsSync(file)), [false, false]);
    assert(!existsSync(ctx.runsDir));
  });

  test("the root starts a versioned WAL ledger and finish preserves agent metadata", () => {
    assert.equal(sqliteAvailable(), true);
    const ctx = start({ harness: "codex", model: "gpt", effort: "high", role: "lead" });
    assert.equal(leaf(ctx), join(ctx.runsDir, "test/leaves/root.sqlite"));
    assert.equal(root(ctx), join(ctx.runsDir, "test/run.sqlite"));
    assert.equal(aggregate(ctx, "root"), join(ctx.runsDir, "test/agents/root.sqlite"));
    const db = new DatabaseSync(leaf(ctx));
    try {
      assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
      assert.equal(db.prepare("SELECT value FROM schema_meta WHERE key='schema_version'").get().value, "1");
      const names = db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all();
      assert.equal(names.length, 16);
      for (const { name } of names) {
        const fields = db.prepare(`PRAGMA table_info(${name})`).all();
        assert(fields.some((f) => f.pk));
        assert(fields.some((f) => f.name === "updated_at" && f.notnull));
        assert(fields.some((f) => f.name === "seq_ms" && f.notnull));
      }
      assert.equal(checkpointDb(db).busy, 0);
    } finally {
      db.close();
    }
    recordAgentFinished({ outcome: "done", verdict: "PASS" }, ctx);
    const before = readRun(ctx);
    recordAgentFinished({ outcome: "done", verdict: "PASS" }, ctx);
    assert.deepEqual(readRun(ctx), before);
    assert.equal(before.agents[0].actual_model, "gpt");
    assert.equal(before.agents[0].role, "lead");
    assert.equal(before.runs[0].ended_at, before.agents[0].finished_at);
    assert.equal(before.runs[0].status, "completed");
  });

  test("retrying natural keys, explicit IDs and inferred event IDs leaves rows unchanged", () => {
    const ctx = start();
    function write() {
      recordUsageBucket({ ...bucket, input: 7, outputTokens: 0 }, ctx);
      recordToolCall({ callId: "t", toolName: "shell", status: "fail", exitCode: 4 }, ctx);
      recordError({ errorId: "e", category: "shell", messagePreview: "failed", toolCallId: "t" }, ctx);
      recordHookEvent({ hookEvent: "start", hookName: "init", status: "fail", harness: "codex" }, ctx);
      recordIssueSynopsis({ issueNum: 1, files: ["a"], tests: ["check"], rootCause: "missing" }, ctx);
      recordDecision(decision, ctx);
      recordTackleRun({ repo: "org/repo", issues: [1] }, ctx);
      recordTackleRound({ issueNum: 1, round: 1, kind: "handin", payload: { result: "ok" } }, ctx);
      recordLaneStatus({ handle: "one", kind: "DONE" }, ctx);
      record("ingest.cursor", { transcript_path: "a.jsonl", byte_offset: 100 }, ctx);
    }
    write();
    const before = readRun(ctx);
    const first = totals(ctx);
    write();
    assert.deepEqual(readRun(ctx), before);
    assert.deepEqual(totals(ctx), first);
    assert.equal(first.subtree.input, 7);
    assert.equal(before.tackle_rounds[0].payload_json, '{"result":"ok"}');
    assert.equal(before.issue_synopses[0].root_cause, "missing");
    assert.equal(before.ingest_cursors[0].byte_offset, 100);
    for (const name of ["usage_buckets", "tool_calls", "errors", "hook_events", "decisions", "lane_status"]) {
      assert.equal(before[name].length, 1);
    }
  });

  test("all-null sums stay null and partial sums identify the missing agent and field", () => {
    const ctx = start();
    recordUsageBucket({ ...bucket, cacheRead: 0, cacheWrite: null, input: 7 }, ctx);
    recordAgentStarted({ agentId: "agy", parentId: "root", harness: "agy" }, ctx);
    recordUsageBucket({ ...bucket, agentId: "agy", input: 3, output: undefined, cacheRead: 12 }, ctx);
    let result = totals(ctx);
    assert.equal(result.subtree.input, 10);
    assert.equal(result.subtree.output, null);
    assert.equal(result.subtree.cacheWrite, null);
    assert.equal(result.subtree.cacheRead, 12);
    assert.equal(result.own.cacheRead, 0);
    assert.equal(result.subtree.partialMissing, false);
    recordUsageBucket({ ...bucket, cacheRead: 0, cacheWrite: 4, input: 7 }, ctx);
    result = totals(ctx);
    assert.equal(result.subtree.cacheWrite, 4);
    assert.equal(result.subtree.partialMissing, true);
    assert.deepEqual(result.subtree.unreportedFields, ["output", "cacheWrite"]);
    assert.deepEqual(
      result.unreported.find((row) => row.agentId === "agy"),
      { agentId: "agy", harness: "agy", fields: ["output", "cacheWrite"] },
    );
    assert.equal(totals({ ...ctx, agentId: "agy" }).own.cacheWrite, null);
    assert.match(cli(ctx.worktree, ["totals"]), /output not reported/);
    assert.match(cli(ctx.worktree, ["totals"]), /cacheWrite 4 \(partial\)/);
    assert.equal(JSON.parse(cli(ctx.worktree, ["totals", "--json"])).subtree.output, null);
  });

  test("secrets and private keys are removed before storage and UTF-8 previews stay bounded", () => {
    const secrets = [
      "Authorization: Bearer sentinel",
      "Bearer sentinel",
      ...["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "sk-", "sk-ant-", "xoxb-", "xoxp-"].map(
        (prefix) => prefix + "sentinel",
      ),
      "password=sentinel",
      "secret=sentinel",
      "token=sentinel",
      "api_key=sentinel",
      "KEY=sentinel",
      "error: API_KEY=sentinel",
      'password="sentinel',
      "run: token=sentinel",
      'export API_KEY="a sentinel value"',
      "DOG_SECRET_KEY='sentinel value'",
      "MY_ACCESS_TOKEN=sentinel",
      "-----BEGIN OPENSSH PRIVATE KEY-----\nsentinel\n-----END OPENSSH PRIVATE KEY-----",
      "-----BEGIN PRIVATE KEY-----\nsentinel",
    ];
    for (const value of secrets) {
      assert(!scrubText(value).includes("sentinel"), value);
      assert.match(scrubText(value), /\[REDACTED\]/);
    }
    assert.equal(scrubText("AKIA1234567890ABCDEF"), "[REDACTED]");
    assert.equal(scrubText("ordinary=visible"), "ordinary=visible");
    assert.deepEqual(scrubRecord({ message: "ghp_sentinel", keep: "ok" }, ["message"]), {
      message: "[REDACTED]",
      keep: "ok",
    });
    const long = "🛠️".repeat(3000);
    for (const maxBytes of [0, 4, 16, 31, 4096]) {
      const clean = scrubText(long, { maxBytes });
      assert(Buffer.byteLength(clean) <= maxBytes);
      assert(!clean.includes("�"));
      if (maxBytes >= 16) assert(clean.endsWith("… [truncated]"));
    }
    const ctx = start();
    recordToolCall(
      { toolName: "shell", targetSummary: "token=sentinel", status: "fail", errorPreview: long, rawPrompt: "sentinel" },
      ctx,
    );
    recordError({ category: "test", messagePreview: "ghp_sentinel", detailPreview: secrets.join("\n") }, ctx);
    recordHookEvent(
      { harness: "claude", hookName: "check", hookEvent: "Stop", status: "fail", stderrPreview: "Bearer sentinel" },
      ctx,
    );
    recordDecision({ ...decision, evidence: "SECRET=sentinel" }, ctx);
    recordTackleRound(
      { issueNum: 5, round: 1, kind: "review", payload: { auth: { password: "sentinel" }, title: "token=sentinel" } },
      ctx,
    );
    assert(!readFileSync(leaf(ctx)).includes("sentinel"));
    const data = readRun(ctx);
    assert(!JSON.stringify(data).includes("sentinel"));
    assert(data.tool_calls[0].error_preview.endsWith("… [truncated]"));
    assert.equal(JSON.parse(data.tackle_rounds[0].payload_json).auth.password, "[REDACTED]");
  });

  test("key assignments and JSON fields redact secrets without hiding counts or ordinary words", () => {
    for (const key of ["key", "STRIPE_KEY", "ENCRYPTION_KEY", "SIGNING_KEY", "service-key", "signingKey", "SSHKey"]) {
      assert.equal(scrubText(key + "=rk_live_sentinel"), key + "=[REDACTED]");
      assert.equal(JSON.parse(scrubJson({ [key]: "sentinel" }))[key], "[REDACTED]");
    }
    assert.equal(scrubText("monkey=visible"), "monkey=visible");
    const keep = { monkey: "visible", input_tokens: 5, output_tokens: 0 };
    assert.deepEqual(JSON.parse(scrubJson(keep)), keep);
  });

  test("authorization headers keep their scheme and remove the credential", () => {
    for (const scheme of ["Basic", "token", "Digest", "Bearer"]) {
      const header = "Authorization: " + scheme + " ";
      assert.equal(scrubText(header + "sentinel==, next"), header + "[REDACTED], next");
    }
  });

  test("escaped JSON previews and URLs redact only the credential", () => {
    const escaped = (password) => JSON.stringify(JSON.stringify({ password, ok: true }));
    for (const password of ["sentinel value", 'a "sentinel"', "sentinel\\"]) {
      assert.equal(scrubText(escaped(password)), escaped("[REDACTED]"));
    }
    for (const url of [
      "postgres://user:sentinel@host/db",
      "postgres://user:sen@tinel@host/db",
      "postgres://user:sen,tinel@host/db",
      "https://user:sentinel@github.com/org/repo",
      "https://token:sentinel@host",
    ]) {
      assert.equal(scrubText(url), url.replace(/sen[@,]?tinel/, "[REDACTED]"));
    }
    const jsonWithPortAndEmail = '{"url":"http://localhost:3000","email":"a@b.com"}';
    assert.equal(scrubText(jsonWithPortAndEmail), jsonWithPortAndEmail);
    assert.equal(scrubText("Authorization: ApiKey sentinel, ok"), "Authorization: ApiKey [REDACTED], ok");
  });

  test("each parent contains only its own branch and recovery replaces a crashed intermediate database", () => {
    const ctx = start({ runId: "tree" });
    const members = [
      ["root", null, 1],
      ["lane", "root", 10],
      ["pane", "lane", 100],
      ["native", "pane", 1000],
      ["sibling", "root", 5],
    ];
    for (const [agentId, parentId, input] of members) {
      if (parentId) recordAgentStarted({ agentId, parentId, kind: agentId }, ctx);
      recordUsageBucket({ ...bucket, agentId, input }, ctx);
      recordDecision({ ...decision, agentId }, ctx);
    }
    const bytes = members.map(([agentId]) => readFileSync(leaf({ ...ctx, agentId })));
    mergeUpward({ ...ctx, agentId: "sibling" });
    mergeUpward({ ...ctx, agentId: "native" });
    const check = () => {
      for (const [id, expected, agents] of [
        ["root", 1116, 5],
        ["lane", 1110, 3],
        ["pane", 1100, 2],
        ["native", 1000, 1],
      ]) {
        const stats = totals({ ...ctx, agentId: id });
        assert.equal(stats.agents, agents);
        assert.equal(stats.subtree.input, expected);
        assert.equal(stats.own.input, members.find(([name]) => name === id)[2]);
        const db = id === "native" ? leaf({ ...ctx, agentId: id }) : aggregate(ctx, id);
        assert.deepEqual(
          query(db, "SELECT SUM(input_tokens) AS tokens, SUM(cache_write_tokens) AS missing FROM usage_buckets"),
          [{ tokens: expected, missing: null }],
        );
        assert.equal(query(db, "SELECT * FROM decisions").length, agents);
      }
      assert.equal(query(root(ctx), "SELECT * FROM decisions").length, 5);
      assert.equal(query(root(ctx), "SELECT SUM(input_tokens) AS n FROM usage_buckets")[0].n, 1116);
      members.forEach(([agentId], i) => assert.deepEqual(readFileSync(leaf({ ...ctx, agentId })), bytes[i]));
    };
    check();
    mergeUpward({ ...ctx, agentId: "native" });
    mergeUpward({ ...ctx, agentId: "pane" });
    mergeUpward({ ...ctx, agentId: "lane" });
    check();
    writeFileSync(aggregate(ctx, "lane"), "crash");
    rmSync(root(ctx));
    writeFileSync(aggregate(ctx, "obsolete"), "stale");
    recoverRunFromLeaves(ctx);
    assert(!existsSync(aggregate(ctx, "obsolete")));
    check();
    recoverRunFromLeaves(ctx);
    check();
  });

  test("parallel processes preserve every event in private leaves, a shared leaf and the root", async () => {
    const ctx = start();
    const code = `
      import { recordAgentStarted, recordToolCall, mergeUpward } from ${JSON.stringify(pathToFileURL(script).href)};
      const [runsDir,index] = process.argv.slice(1);
      const ctx={runId:"test",runsDir,agentId:"child-"+index};
      recordAgentStarted({parentId:"root",kind:"native"},ctx);
      for (let k=0;k<10;k++) {
        const call={callId:index+"-"+k,toolName:"check",status:"pass"};
        recordToolCall(call,ctx);
        recordToolCall({...call,callId:"shared-"+call.callId,agentId:"root"},ctx);
      }
      mergeUpward(ctx);
    `;
    const count = 6;
    const writers = await Promise.allSettled(
      Array.from({ length: count }, (_, i) =>
        promisify(execFile)("node", ["--input-type=module", "-e", code, ctx.runsDir, String(i)], { cwd: ctx.worktree }),
      ),
    );
    for (const result of writers) if (result.status === "rejected") throw result.reason;
    mergeUpward(ctx);
    assert.equal(query(leaf(ctx), "SELECT * FROM tool_calls").length, 60);
    assert.equal(query(root(ctx), "SELECT * FROM tool_calls").length, 120);
    assert.equal(readRun(ctx).agents.length, 7);
    for (let i = 0; i < count; i++)
      assert.equal(query(leaf({ ...ctx, agentId: "child-" + i }), "SELECT * FROM tool_calls").length, 10);
  });

  test("a denied leaf falls back to the worktree and drains only after a successful merge for this run", (t) => {
    const ctx = start();
    const child = { ...ctx, agentId: "pane" };
    recordAgentStarted({ kind: "pane", parentId: "root" }, child);
    recordDecision({ ...decision, decisionId: "before" }, child);
    const original = fs.mkdirSync;
    let code = "EPERM";
    const mock = t.mock.method(fs, "mkdirSync", (dir, options) => {
      if (dir.startsWith(ctx.runsDir) && dir.endsWith("leaves")) throw Object.assign(new Error("denied"), { code });
      return original(dir, options);
    });
    syncBuiltinESMExports();
    try {
      for (code of ["EPERM", "EACCES", "EROFS"]) recordDecision({ ...decision, decisionId: code }, child);
      recordAgentFinished({ outcome: "done" }, child);
      recordDecision({ ...decision, agentId: "other", decisionId: "keep" }, { ...child, runId: "another" });
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    const drop = join(ctx.worktree, ".pstack/leaves/pane.sqlite");
    assert(existsSync(drop));
    assert.equal(query(drop, "SELECT * FROM decisions").length, 4);
    const wrong = start({ runId: "wrong" });
    const existing = readFileSync(leaf(child));
    writeFileSync(leaf(child), readFileSync(leaf(wrong)));
    const all = { ...ctx, agentId: undefined };
    assert.throws(() => drainDropBoxes(all), /mismatch/);
    assert(existsSync(drop));
    writeFileSync(leaf(child), existing);
    mergeUpward(child);
    assert(!existsSync(drop));
    assert(existsSync(join(dirname(drop), "other.sqlite")));
    assert.deepEqual(drainDropBoxes(all), []);
    assert.equal(query(leaf(child), "SELECT * FROM decisions").length, 4);
    assert.deepEqual(query(leaf(child), "SELECT kind,parent_id,outcome FROM agents"), [
      { kind: "pane", parent_id: "root", outcome: "done" },
    ]);
    assert.equal(query(root(ctx), "SELECT * FROM decisions").length, 4);
  });

  test("a read-only WAL directory still seeds the drop-box with the child's start record", (t) => {
    if (process.platform === "win32" || process.getuid() === 0) return t.skip("chmod cannot deny this writer");
    const ctx = start();
    const child = { ...ctx, agentId: "lane" };
    recordAgentStarted({ parentId: "root", kind: "lane", role: "writer", model: "m", startedAt: hour }, child);
    const dir = dirname(leaf(child));
    const mode = fs.statSync(dir).mode;
    const drop = join(ctx.worktree, ".pstack/leaves/lane.sqlite");
    try {
      fs.chmodSync(dir, 0o555);
      recordAgentFinished({ outcome: "done", finishedAt: later }, child);
      assert(existsSync(drop));
    } finally {
      fs.chmodSync(dir, mode);
    }
    const sql =
      "SELECT parent_id,kind,role,actual_model,started_at,finished_at,outcome FROM agents WHERE agent_id='lane'";
    const expected = [
      {
        parent_id: "root",
        kind: "lane",
        role: "writer",
        actual_model: "m",
        started_at: hour,
        finished_at: later,
        outcome: "done",
      },
    ];
    assert.deepEqual(query(drop, sql), expected);
    mergeUpward(child);
    assert(!existsSync(drop));
    for (const file of [leaf(child), aggregate(ctx, "root"), root(ctx)]) assert.deepEqual(query(file, sql), expected);
  });

  test("a finish without a seed preserves the original agent fields across a merge", () => {
    const child = { ...start(), agentId: "child" };
    recordAgentStarted(
      {
        parentId: "root",
        kind: "pane",
        role: "writer",
        coordinates: true,
        model: "m",
        requestedHarness: "codex",
        requestedModel: "requested",
        requestedEffort: "high",
        sheetModel: "sheet",
        sheetEffort: "medium",
        host: "remote",
        worktree: "/w",
        lane: "lane",
        issueNum: 42,
        prNum: 9,
        updatedAt: hour,
      },
      child,
    );
    const [before] = query(leaf(child), "SELECT * FROM agents");
    const isolated = { ...child, agentId: "other", runsDir: temp() };
    recordAgentFinished({ agentId: "child", role: "", outcome: "done", updatedAt: later }, isolated);
    mergeDb(leaf({ ...isolated, agentId: "child" }), leaf(child));
    assert.deepEqual(query(leaf(child), "SELECT * FROM agents"), [
      { ...before, outcome: "done", finished_at: later, updated_at: later, seq_ms: Date.parse(later) },
    ]);
    const finished = recordAgentFinished({ role: "", kind: "agent", startedAt: "", verdict: "PASS" }, child);
    assert.equal(finished.started_at, hour);
    assert.equal(finished.role, "writer");
    assert.equal(finished.kind, "pane");
    assert.equal(finished.verdict, "PASS");
    assert.deepEqual({ ...finished }, query(leaf(child), "SELECT * FROM agents")[0]);
  });

  test("merge-up drains only the selected writer and a later full drain skips broken files", (t) => {
    const ctx = start();
    const child = { ...ctx, agentId: "lane" };
    const sibling = { ...ctx, agentId: "sibling" };
    for (const writer of [child, sibling]) recordAgentStarted({ parentId: "root" }, writer);
    const drop = moveToDrop(child);
    const active = moveToDrop(sibling);
    const empty = join(dirname(drop), "broken.sqlite");
    const corrupt = join(dirname(drop), "corrupt.sqlite");
    writeFileSync(empty, "");
    writeFileSync(corrupt, "corrupt database");
    const warn = t.mock.method(console, "error", () => {});
    const writer = new DatabaseSync(active);
    try {
      writer.exec("BEGIN IMMEDIATE");
      mergeUpward(child);
      assert(!existsSync(drop));
      assert(existsSync(active));
      assert(!existsSync(leaf(sibling)));
      assert.equal(warn.mock.callCount(), 0);
      writer.exec("UPDATE agents SET role='still writing'; COMMIT");
    } finally {
      writer.close();
    }
    assert.deepEqual(drainDropBoxes({ ...ctx, agentId: undefined }), ["sibling"]);
    assert.equal(query(leaf(sibling), "SELECT role FROM agents")[0].role, "still writing");
    assert(existsSync(empty) && existsSync(corrupt));
    assert.equal(warn.mock.callCount(), 2);
  });

  test("a noon drop-box drained at 12:06 reaches the poll after the 12:05 cursor", (t) => {
    const poll = "2026-01-10T12:05:00.000Z";
    const drain = "2026-01-10T12:06:00.000Z";
    const ctx = start({ startedAt: hour, updatedAt: hour });
    const child = { ...ctx, agentId: "lane" };
    recordAgentStarted({ parentId: "root", updatedAt: hour }, child);
    recordDecision({ ...decision, decisionId: "late", ts: hour, updatedAt: hour }, child);
    moveToDrop(child);
    recordLaneStatus({ handle: "lane", kind: "START", updatedAt: poll }, ctx);
    const first = exportDelta(ctx);
    assert.equal(first.tables.lane_status[0].updated_at, poll);
    assert.equal(first.tables.decisions, undefined);
    t.mock.method(Date, "now", () => Date.parse(drain));
    assert.deepEqual(drainDropBoxes(child), ["lane"]);
    const next = exportDelta({ ...ctx, since: first.cursor });
    assert.deepEqual(
      next.tables.decisions?.map((row) => row.decision_id),
      ["late"],
    );
    const [row] = next.tables.decisions;
    assert.equal(row.ts, hour);
    assert.equal(row.updated_at, drain);
    assert.equal(row.seq_ms, Date.parse(drain));
    assert.deepEqual(exportDelta({ ...ctx, since: next.cursor }).tables, {});
    const remote = { runId: ctx.runId, runsDir: temp() };
    for (const delta of [first, next, next]) applyDelta({ ...remote, delta });
    const full = exportDelta(ctx);
    assert.equal(full.hasMore, false);
    assert.deepEqual(full.tables.decisions, [row]);
    applyDelta({ ...remote, delta: full });
    assert.deepEqual(readRun(remote), readRun(ctx));
  });

  test("drain advances past a tied cursor without promoting an unchanged seed or a stale copy", (t) => {
    const ctx = start({ startedAt: hour, updatedAt: hour });
    const child = { ...ctx, agentId: "child" };
    recordAgentStarted({ parentId: "root", updatedAt: hour }, child);
    recordDecision({ ...decision, decisionId: "known", updatedAt: hour }, child);
    const bytes = readFileSync(leaf(child));
    recordDecision({ ...decision, decisionId: "late", updatedAt: hour }, child);
    moveToDrop(child);
    writeFileSync(leaf(child), bytes);
    recordDecision({ ...decision, decisionId: "known", result: "newer", updatedAt: later }, child);
    recordLaneStatus({ handle: "other", kind: "START", updatedAt: later }, ctx);
    const first = exportDelta(ctx);
    t.mock.method(Date, "now", () => Date.parse(later));
    mergeUpward(child);
    const next = exportDelta({ ...ctx, since: first.cursor });
    assert.deepEqual(Object.keys(next.tables), ["decisions"]);
    assert.deepEqual(
      next.tables.decisions.map((row) => row.decision_id),
      ["late"],
    );
    assert(next.tables.decisions[0].updated_at > later);
    assert.equal(query(leaf(child), "SELECT result FROM decisions WHERE decision_id='known'")[0].result, "newer");
  });

  test("drain merges an older drop-box start row into a newer home finish row and exports the filled row", (t) => {
    const ctx = start({ startedAt: hour, updatedAt: hour });
    const child = { ...ctx, agentId: "lane" };
    recordAgentStarted(
      { parentId: "root", kind: "lane", role: "writer", model: "m", updatedAt: hour },
      child,
    );
    moveToDrop(child);
    recordAgentFinished({ outcome: "done", updatedAt: later }, child);
    const beforePoll = exportDelta(ctx);
    const drainAt = "2026-01-10T12:06:00.000Z";
    t.mock.method(Date, "now", () => Date.parse(drainAt));
    mergeUpward(child);
    assert.deepEqual(
      query(leaf(child), "SELECT parent_id,kind,role,actual_model,outcome FROM agents WHERE agent_id='lane'"),
      [{ parent_id: "root", kind: "lane", role: "writer", actual_model: "m", outcome: "done" }],
    );
    assert.equal(
      query(agentDbPath(ctx.runId, ctx.agentId, ctx), "SELECT parent_id FROM agents WHERE agent_id='lane'")[0]
        ?.parent_id,
      "root",
    );
    const afterPoll = exportDelta({ ...ctx, since: beforePoll.cursor });
    assert.deepEqual(
      afterPoll.tables.agents?.map((row) => ({
        agent_id: row.agent_id,
        parent_id: row.parent_id,
        role: row.role,
        actual_model: row.actual_model,
        outcome: row.outcome,
      })),
      [{ agent_id: "lane", parent_id: "root", role: "writer", actual_model: "m", outcome: "done" }],
    );
  });

  test("pr.linked resolves coordinator from open drop-box DB or ctx.parentId when home leaf lacks start row", () => {
    const ctx = start({ startedAt: hour, updatedAt: hour });
    recordAgentStarted({ agentId: "lead", parentId: "root", kind: "lane", coordinates: 1 }, ctx);
    const child = { ...ctx, agentId: "worker", parentId: "lead" };
    recordPrLink({ repo: "org/repo", prNum: 77, kind: "issue" }, child);
    const rows = query(leaf(child), "SELECT writer_agent_id, coordinator_agent_id FROM pr_links WHERE pr_num=77");
    assert.deepEqual(rows, [{ writer_agent_id: "worker", coordinator_agent_id: "lead" }]);
  });

  test("cursor pagination preserves timestamp ties, advances after updates and ignores stale retries", () => {
    const ctx = start({ startedAt: hour, updatedAt: hour });
    const target = { runId: ctx.runId, runsDir: temp() };
    for (const key of ["b", "a", "d", "c"]) recordDecision({ ...decision, decisionId: key, updatedAt: hour }, ctx);
    recordUsageBucket({ ...bucket, updatedAt: hour, cacheRead: 0 }, ctx);
    assert.deepEqual(exportDelta({ ...ctx, since: hour }).tables, {});
    let since;
    const pages = [];
    do {
      const page = exportDelta({ ...ctx, since, limit: 2 });
      assert.deepEqual({ ...exportDelta({ ...ctx, since, limit: 2 }), horizon: page.horizon }, page);
      pages.push(page);
      assert(Object.values(page.tables).flat().length <= 2);
      assert.notEqual(page.cursor, since);
      since = applyDelta({ ...target, delta: JSON.parse(JSON.stringify(page)) });
      applyDelta({ ...target, delta: page });
      assert(pages.length < 6);
    } while (pages.at(-1).hasMore);
    assert.equal(pages.length, 4);
    assert.deepEqual(readRun(target), readRun(ctx));
    assert.deepEqual(exportDelta({ ...ctx, since }).tables, {});
    recordUsageBucket({ ...bucket, input: 80, updatedAt: later }, ctx);
    const delta = exportDelta({ ...ctx, since });
    assert.deepEqual(Object.keys(delta.tables), ["usage_buckets"]);
    applyDelta({ ...target, delta, host: "remote" });
    const copy = readRun(target);
    for (const page of pages) applyDelta({ ...target, delta: page, host: "remote" });
    applyDelta({ ...target, delta, host: "remote" });
    assert.deepEqual(readRun(target), copy);
    assert.equal(copy.sync_watermarks[0].last_cursor, delta.cursor);
    assert.equal(totals(target).subtree.input, 80);
    assert.equal(totals(target).subtree.cacheWrite, null);
    const bad = { ...delta, tables: { usage_buckets: [{ ...delta.tables.usage_buckets[0], input_tokens: 91 }], bad: [] } };
    assert.throws(() => applyDelta({ ...target, delta: bad, host: "remote" }));
    assert.deepEqual(readRun(target), copy);
    assert.throws(() => applyDelta({ ...target, delta: { ...delta, runId: "wrong" } }));
    assert.throws(() => applyDelta({ ...target, delta: { ...delta, v: 10 } }));
    assert.throws(() => mergeDb(root(ctx), root(start({ runId: "wrong" }))));
    assert.throws(() => exportDelta({ ...ctx, limit: 0 }));
  });

  test("applying a delta again writes nothing, and a later answer from GitHub wins whatever arrives last", () => {
    const ctx = start({ startedAt: hour, updatedAt: hour });
    const target = { runId: ctx.runId, runsDir: temp() };
    recordUsageBucket({ ...bucket, updatedAt: hour }, ctx);
    recordPrOutcome({ prNum: 9, state: "MERGED", mergedAt: later, fetchedAt: later, updatedAt: hour }, ctx);
    const delta = exportDelta(ctx);
    applyDelta({ ...target, delta });
    const reader = new DatabaseSync(root(target));
    try {
      const version = () => reader.prepare("PRAGMA data_version").get().data_version;
      const before = version();
      applyDelta({ ...target, delta });
      assert.equal(version(), before);
      const stale = { ...delta.tables.pr_outcomes[0], state: "OPEN", fetched_at: hour, updated_at: "2030-01-01T00:00:00.000Z" };
      applyDelta({ ...target, delta: { ...delta, tables: { pr_outcomes: [stale] } } });
      assert.equal(readRun(target).pr_outcomes[0].state, "MERGED");
      assert.equal(readRun(target).pr_outcomes[0].fetched_at, later);
    } finally {
      reader.close();
    }
  });

  test("a live export leaves another process's database journal alone", () => {
    const ctx = start();
    const writer = new DatabaseSync(leaf(ctx));
    try {
      writer.exec("PRAGMA wal_autocheckpoint=0; SELECT count(*) FROM decisions");
      recordDecision({ ...decision, decisionId: "late" }, ctx);
      const files = [leaf(ctx), leaf(ctx) + "-wal"];
      const before = files.map((file) => readFileSync(file));
      assert(before[1].length > 0);
      assert.equal(exportDelta(ctx).tables.decisions.length, 1);
      assert.deepEqual(files.map((file) => readFileSync(file)), before);
    } finally {
      writer.close();
    }
  });

  test("a failed sync keeps the last successful timestamp and cursor", () => {
    const ctx = start();
    setSyncWatermark({ host: "build", lastSyncAt: hour, lastCursor: "a" }, ctx);
    setSyncWatermark({ host: "build", status: "unreachable", error: "password=sentinel" }, ctx);
    setSyncWatermark({ host: "new", status: "missing" }, ctx);
    assert.deepEqual(totals(ctx).missingHosts, [
      { host: "build", lastSyncAt: hour, status: "unreachable", error: "password=[REDACTED]" },
      { host: "new", lastSyncAt: null, status: "missing", error: null },
    ]);
    assert.equal(readRun(ctx).sync_watermarks[0].last_cursor, "a");
    assert.match(cli(ctx.worktree, ["totals"]), /build unreachable, last sync 2026-01-10/);
  });

  test("a scoped delta uses older parent and PR links and scrubs imported previews", () => {
    const ctx = start({ startedAt: hour, updatedAt: hour });
    recordAgentStarted({ agentId: "lane", parentId: "root", updatedAt: hour }, ctx);
    recordAgentStarted({ agentId: "pane", parentId: "lane", updatedAt: hour }, ctx);
    recordPrLink({ prNum: 9, writerAgentId: "pane", updatedAt: hour }, ctx);
    recordPrOutcome({ prNum: 9, state: "merged", updatedAt: later }, ctx);
    recordToolCall({ agentId: "pane", callId: "kept", toolName: "shell", status: "pass", updatedAt: later }, ctx);
    recordToolCall({ callId: "out-of-scope", toolName: "read", status: "pass", updatedAt: later }, ctx);
    const delta = exportDelta({ ...ctx, agentId: "lane", since: hour });
    assert.deepEqual(Object.keys(delta.tables), ["pr_outcomes", "tool_calls"]);
    assert.deepEqual(
      delta.tables.tool_calls.map((row) => row.call_id),
      ["kept"],
    );
    delta.tables.tool_calls[0].target_summary = "failed: PASSWORD=sentinel";
    const remote = { runId: ctx.runId, runsDir: temp() };
    applyDelta({ ...remote, delta });
    assert.equal(readRun(remote).tool_calls[0].target_summary, "failed: PASSWORD=[REDACTED]");
    assert(!readFileSync(root(remote)).includes("sentinel"));
  });

  test("partial rows from another leaf keep PR failures, issue context and tackle state", () => {
    const ctx = start({ startedAt: hour, updatedAt: hour });
    const child = { ...ctx, agentId: "lane" };
    recordAgentStarted({ parentId: "root", updatedAt: hour }, child);
    recordPrOutcome(
      {
        prNum: 9,
        title: "Fix",
        state: "OPEN",
        gateFailed: true,
        reviewFailed: true,
        queueFailed: true,
        flakyFailed: true,
        failureCauses: ["gate"],
        timeline: ["failed"],
        updatedAt: hour,
      },
      ctx,
    );
    recordIssueSynopsis({ issueNum: 42, problem: "broken", files: ["a"], updatedAt: hour }, ctx);
    recordTackleRun({ baseBranch: "main", issues: [42], noteworthy: ["note"], updatedAt: hour }, ctx);
    recordPrOutcome({ prNum: 9, state: "MERGED", updatedAt: later }, child);
    recordIssueSynopsis({ issueNum: 42, solution: "fixed", updatedAt: later }, child);
    recordTackleRun({ final: { done: true }, updatedAt: later }, child);
    function check({ pr_outcomes: [pr], issue_synopses: [issue], tackle_runs: [run] }) {
      assert.equal(pr.state, "MERGED");
      assert.equal(pr.gate_failed, 1);
      assert.equal(pr.review_failed, 1);
      assert.equal(pr.queue_failed, 1);
      assert.equal(pr.flaky_failed, 1);
      assert.equal(pr.title, "Fix");
      assert.equal(pr.failure_causes_json, '["gate"]');
      assert.equal(pr.timeline_json, '["failed"]');
      assert.equal(issue.problem, "broken");
      assert.equal(issue.files_json, '["a"]');
      assert.equal(issue.solution, "fixed");
      assert.equal(run.base_branch, "main");
      assert.equal(run.issues_json, "[42]");
      assert.equal(run.noteworthy_json, '["note"]');
      assert.equal(run.final_json, '{"done":true}');
      assert.equal(run.started_at, hour);
    }
    check(readRun(ctx));
    check(exportDelta({ ...ctx, since: hour }).tables);
    mergeUpward(child);
    check(readRun(ctx));
    assert.equal(query(root(ctx), "SELECT gate_failed FROM pr_outcomes")[0].gate_failed, 1);
    assert.equal(totals(ctx).failedPrs, 1);
    const remote = { runId: ctx.runId, runsDir: temp() };
    mergeDb(leaf(child), root(remote));
    mergeDb(leaf(ctx), root(remote));
    check(readRun(remote));
  });

  test("CLI pr.linked uses the writer's nearest coordinating ancestor from a root pointer", () => {
    const ctx = start();
    const run = (...args) => JSON.parse(cli(ctx.worktree, ["record", ...args]));
    run("agent.started", "--agent", "lead", "--parent-id", "root", "--coordinates");
    run("agent.started", "--agent", "lane", "--parent-id", "lead");
    run("agent.started", "--agent", "child", "--parent-id", "lane");
    const direct = run("pr.linked", "--agent", "lane", "--pr", "9");
    assert.equal(direct.writer_agent_id, "lane");
    assert.equal(direct.coordinator_agent_id, "lead");
    assert.equal(run("pr.linked", "--agent", "child", "--pr", "10").coordinator_agent_id, "lead");
    assert.equal(
      run("pr.linked", "--agent", "child", "--pr", "11", "--coordinator-agent-id", "root").coordinator_agent_id,
      "root",
    );
    assert.equal(run("pr.linked", "--agent", "lead", "--pr", "12").coordinator_agent_id, "root");
  });

  test("CLI status records repeated transitions and accepts a stable ID and timestamp for retries", () => {
    const ctx = start();
    const status = (...args) => JSON.parse(cli(ctx.worktree, ["status", "lane", ...args]));
    const first = status("BLOCKED", "waiting");
    status("START");
    const last = status("BLOCKED", "waiting");
    assert.notEqual(last.event_id, first.event_id);
    const rows = query(leaf(ctx), "SELECT kind FROM lane_status ORDER BY updated_at");
    assert.deepEqual(
      rows.map((row) => row.kind),
      ["BLOCKED", "START", "BLOCKED"],
    );
    const replay = ["DONE", "--ts", hour, "--event-id", "complete"];
    status(...replay);
    status(...replay);
    assert.deepEqual(query(leaf(ctx), "SELECT event_id,ts FROM lane_status WHERE kind='DONE'"), [
      { event_id: "complete", ts: hour },
    ]);
    status("START", "--event-id", "retry");
    const before = readRun(ctx).lane_status;
    status("START", "--event-id", "retry");
    assert.deepEqual(readRun(ctx).lane_status, before);
  });

  test("decision export follows log.sh quoting and subtree scoping", () => {
    const ctx = start();
    recordAgentStarted({ agentId: "child", parentId: "root" }, ctx);
    recordDecision(
      {
        ts: later,
        phase: "=1",
        decision: "+two",
        why: "-3",
        evidence: "@test\tcmd\r\ninput",
        result: '"quote',
        agentId: "child",
      },
      ctx,
    );
    recordDecision({ ...decision, ts: hour }, ctx);
    const header = "ts\tphase\tdecision\twhy\tevidence\tresult\n";
    const first = hour + "\tdesign\ttest\tevidence\tPR 7\tpass\n";
    const second = later + "\t'=1\t'+two\t'-3\t'@test cmd  input\t'\"quote\n";
    assert.equal(exportDecisionsTsv(ctx), header + first + second);
    assert.equal(cli(ctx.worktree, ["export-decisions", "--tsv", "--agent", "child"]), header + second);
  });

  test("the first writer keeps attribution after a fix, failed PRs count once and small samples omit percentages", () => {
    const ctx = start();
    recordAgentStarted({ agentId: "one", parentId: "root", role: "feature", model: "a", effort: "high" }, ctx);
    recordAgentStarted({ agentId: "fix", parentId: "root", role: "bug-fix", model: "b", effort: "low" }, ctx);
    recordPrLink({ prNum: 1, writerAgentId: "one", coordinatorAgentId: "root" }, ctx);
    recordPrLink({ prNum: 1, writerAgentId: "fix", round: 2, kind: "fix" }, ctx);
    recordPrOutcome({ prNum: 1, state: "MERGED", gateFailed: true, reviewFailed: true }, ctx);
    recordPrOutcome({ prNum: 42, state: "CLOSED" }, ctx);
    const stats = totals({ ...ctx, by: "writer" });
    assert.equal(stats.prs, 2);
    assert.equal(stats.unlinkedPrs, 1);
    assert.equal(stats.failedPrs, 1);
    assert.deepEqual(stats.failures, { gate: 1, review: 1, queue: 0, flaky: 0 });
    assert.deepEqual(stats.firstPass, { n: 1, passed: 0 });
    assert.equal(stats.groups.find((g) => g.model === "a").failedPrs, 1);
    assert.equal(
      stats.groups.some((g) => g.model === "b"),
      false,
    );
    assert.match(stats.note, /do not rank models/);
    assert(!cli(ctx.worktree, ["totals", "--by", "writer"]).includes("%"));
    for (let prNum = 2; prNum <= 10; prNum++) {
      recordPrLink({ prNum, writerAgentId: "one" }, ctx);
      recordPrOutcome({ prNum, state: "MERGED" }, ctx);
    }
    assert.deepEqual(totals(ctx).firstPass, { passed: 9, n: 10, percentage: 90 });
    for (const by of ["writer", "coordinator", "role", "model"]) assert(totals({ ...ctx, by }).groups.length > 0);
  });

  test("prune only removes expired session-only runs", () => {
    const runsDir = temp();
    const options = { runsDir, startedAt: hour, updatedAt: hour, writePointer: false };
    function make(runId) {
      return start({ ...options, runId });
    }
    make("stale");
    const other = make("unexpected");
    writeFileSync(join(dirname(root(other)), "notes.txt"), "keep");
    recordAgentFinished({ updatedAt: later }, make("done"));
    tagWorkflow({ tag: "tackle", updatedAt: hour }, make("workflow"));
    recordAgentStarted({ agentId: "child", updatedAt: hour }, make("child"));
    recordToolCall({ toolName: "read", status: "pass", updatedAt: hour }, make("tool"));
    recordDecision({ ...decision, updatedAt: hour }, make("decision"));
    recordPrLink({ prNum: 1, updatedAt: hour }, make("pr"));
    recordPrOutcome({ prNum: 1, updatedAt: hour }, make("unlinked"));
    start({ ...options, runId: "recent", startedAt: "2026-01-18T00:00:00Z", updatedAt: "2026-01-18T00:00:00Z" });
    const now = "2026-01-20T00:00:00Z";
    assert.deepEqual(pruneIdleRuns({ runsDir, now }), ["done", "stale"]);
    assert.deepEqual(pruneIdleRuns({ runsDir, now }), []);
    assert(!existsSync(join(runsDir, "done")));
    assert.equal(readFileSync(join(dirname(root(other)), "notes.txt"), "utf8"), "keep");
    for (const name of ["recent", "workflow", "child", "tool", "decision", "pr", "unlinked"])
      assert(existsSync(join(runsDir, name)));
    assert.throws(() => pruneIdleRuns({ runsDir, maxAgeDays: -1 }));
  });

  test("the sample rebuilds the same rows and covers the tree, failures, tackle rounds, and Antigravity", () => {
    const sample = { runId: "sample", runsDir: fixture };
    const rebuilt = temp();
    execFileSync("node", [join(fixture, "build.mjs"), rebuilt]);
    const data = readRun(sample);
    assert.deepEqual(readRun({ ...sample, runsDir: rebuilt }), data);
    assert.equal(data.agents.length, 6);
    assert.equal(data.agents.filter((a) => a.kind === "native").length, 2);
    assert.equal(new Set(data.agents.map((a) => a.host)).size, 2);
    assert.equal(data.hook_events[0].status, "fail");
    assert.equal(data.errors[0].tool_call_id, "test");
    assert.equal(data.tackle_rounds.length, 2);
    assert.equal(data.pr_links[1].kind, "fix");
    assert.equal(data.issue_synopses[0].issue_num, 42);
    assert.equal(data.decisions.length, 2);
    assert.equal(data.tool_calls.length, 2);
    const stats = totals(sample);
    assert.deepEqual(stats.subtree, {
      input: 2100,
      output: 420,
      cacheRead: 630,
      cacheWrite: 100,
      calls: 12,
      unreportedFields: ["cacheWrite"],
      partialMissing: true,
    });
    assert.equal(stats.failures.flaky, 1);
    assert.equal(totals({ ...sample, agentId: "native-a" }).subtree.cacheWrite, null);
    assert.equal(totals({ ...sample, agentId: "pane" }).subtree.input, 1500);
    const other = { runId: "sample", runsDir: temp() };
    const delta = exportDelta(sample);
    applyDelta({ ...other, delta });
    applyDelta({ ...other, delta });
    assert.deepEqual(readRun(other), data);
    assert.deepEqual(totals(other), stats);
  });

  test("CLI flags, JSON, lane status, recovery, and piped delta export work together", () => {
    const cwd = temp();
    const dest = temp();
    const source = join(cwd, "runs");
    const ctx = JSON.parse(
      cli(cwd, ["start", "--run", "cli", "--agent", "root", "--repo", "org/test", "--runs-dir", source]),
    );
    assert.equal(ctx.runId, "cli");
    cli(cwd, ["record", "agent.started", "--agent", "child", "--kind", "pane", "--parent-id", "root"]);
    cli(cwd, ["record", "usage.bucket", "--agent", "child", "--model", "m", "--input", "5", "--output", "0"]);
    cli(cwd, ["record", "decision", "--json", JSON.stringify(decision)]);
    cli(cwd, ["status", "worker", "BLOCKED", "needs tests"]);
    cli(cwd, ["merge-up", "--agent", "child"]);
    cli(cwd, ["recover"]);
    const json = cli(cwd, ["export", "--json"]);
    const data = JSON.parse(json);
    assert.equal(data.decisions.length, 1);
    assert.equal(data.lane_status[0].detail, "needs tests");
    assert.equal(data.usage_buckets[0].input_tokens, 5);
    assert.equal(data.usage_buckets[0].output_tokens, 0);
    const delta = cli(cwd, ["export-delta"]);
    cli(dest, ["apply-delta", "--runs-dir", dest], delta);
    assert.deepEqual(JSON.parse(cli(dest, ["export", "--json", "--run", "cli", "--runs-dir", dest])), data);
    assert.equal(JSON.parse(cli(cwd, ["totals", "--agent", "child", "--json"])).subtree.input, 5);
    assert.deepEqual(JSON.parse(cli(cwd, ["prune", "--runs-dir", source])), []);
  });

  test("missing node:sqlite warns once per process, skips every write and never creates a run", () => {
    const cwd = temp();
    const disabled = ["--no-experimental-sqlite"];
    const code = `
      import * as ledger from ${JSON.stringify(pathToFileURL(script).href)};
      await import(${JSON.stringify(pathToFileURL(script).href + "?again")});
      const ctx={runId:"unit",agentId:"root",runsDir:process.cwd()};
      if (ledger.sqliteAvailable()) throw new Error("unexpected SQLite");
      ledger.startRun(ctx);
      ledger.recordDecision({},ctx);
      ledger.recordToolCall({},ctx);
      ledger.mergeDb("a","b");
      ledger.mergeUpward(ctx);
      ledger.recoverRunFromLeaves(ctx);
      ledger.applyDelta(ctx);
      ledger.pruneIdleRuns(ctx);
    `;
    for (const args of [
      [script, "start", "--run", "unit", "--runs-dir", cwd],
      [script, "record", "decision"],
      ["--input-type=module", "-e", code],
    ]) {
      const result = spawnSync("node", [...disabled, ...args], { cwd, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr.trim().split("\n").length, 1);
      assert.match(result.stderr, /node:sqlite unavailable/);
      assert.equal(result.stdout, "");
      assert.deepEqual(fs.readdirSync(cwd), []);
    }
  });
}
