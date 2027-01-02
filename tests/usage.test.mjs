import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as zlib from "node:zlib";

const scripts = fileURLToPath(new URL("../plugins/pstack/skills/poteto-mode/scripts/", import.meta.url));
const fixtures = fileURLToPath(new URL("fixtures/ledger/transcripts/", import.meta.url));
const cli = join(scripts, "usage.mjs");
const hour = "2026-01-01T00:00:00.000Z";

if (process.versions.bun) {
  const { test } = await import("bun:test");
  test("transcript collection and SQLite CLI under Node", () => {
    const result = spawnSync("node", ["--test", fileURLToPath(import.meta.url)], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }, 60000);
} else {
  const { test } = await import("node:test");
  const { DatabaseSync } = await import("node:sqlite");
  const { ADAPTERS, getAdapter, listAdapters, validateAdapter } = await import(
    "../plugins/pstack/skills/poteto-mode/scripts/adapters/index.mjs"
  );
  const { collectAgent, collectRun } = await import("../plugins/pstack/skills/poteto-mode/scripts/usage.mjs");
  const { startRun, record, readRun, leafDbPath, totals, exportDelta, mergeUpward, tagWorkflow } = await import(
    "../plugins/pstack/skills/poteto-mode/scripts/ledger.mjs"
  );
  const { captureRun } = await import("../plugins/pstack/skills/poteto-mode/scripts/ledger-capture.mjs");
  function temp(t) {
    const dir = mkdtempSync(join(tmpdir(), "pstack-usage-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }
  function run(t, harness) {
    const cwd = temp(t);
    return startRun({
      cwd,
      worktree: cwd,
      runsDir: join(cwd, "runs"),
      runId: "sample",
      rootAgentId: "root",
      harness,
      startedAt: hour,
    });
  }
  const names = {
    claude: "claude/root.jsonl",
    agy: "agy/lead/.system_generated/logs/transcript.jsonl",
    opencode: "opencode.json",
  };
  const fixture = (id) => join(fixtures, names[id] ?? id + ".jsonl");
  const parse = (id) => getAdapter(id).parseIncremental(fixture(id));
  const expected = {
    claude: ["claude-opus-5-5", null, 1, 8, 21, 3, 4],
    codex: ["model-c", "high", 2, 23, 13, 8, null],
    agy: ["model-a", null, 1, 10, 3, 25, null],
    pi: ["model-p", "high", 2, 12, 9, 4, 1],
    opencode: ["fixture-model", "high", 1, 11, 7, 5, 3],
    omp: ["model-o", "medium", 1, 5, 2, 0, null],
    muse: ["model-m", null, 1, 12, 5, 3, 2],
    grok: ["model-g", null, 2, 15, 6, 5, 1],
  };

  test("the registry covers the launcher contract and rejects malformed adapters", () => {
    const harnesses = JSON.parse(readFileSync(join(scripts, "harnesses.json"), "utf8"));
    assert.deepEqual(Object.keys(ADAPTERS).sort(), Object.keys(harnesses).sort());
    assert.deepEqual(
      listAdapters()
        .map((a) => a.id)
        .sort(),
      Object.keys(expected).sort()
    );
    assert.equal(getAdapter("constructor"), undefined);
    assert.throws(() => validateAdapter({ ...ADAPTERS.pi, capabilities: {} }), TypeError);
    assert.throws(() => validateAdapter({ ...ADAPTERS.pi, parseIncremental: null }), TypeError);
  });

  for (const [id, want] of Object.entries(expected)) {
    test(id + " reports its native counters, missing fields and tool failure", () => {
      const adapter = getAdapter(id);
      assert.equal(validateAdapter(adapter), true);
      const [first] = adapter.locateSessions({ transcriptPath: fixture(id), env: {}, home: fixtures });
      assert.equal(first.path, fixture(id));
      const r = adapter.parseIncremental(first.path);
      assert.equal(r.source, "transcript");
      assert.equal(r.nextCursor.byteOffset, statSync(first.path).size);
      assert.equal(r.usageBuckets.length, 1);
      const [b] = r.usageBuckets;
      assert.equal(b.hour, hour);
      assert.equal(b.model, r.observedModel);
      assert.deepEqual([b.model, r.observedEffort, b.calls, b.input, b.output, b.cacheRead, b.cacheWrite], want);
      assert.equal(r.errors.length, 1);
      const bad = r.toolCalls.find((c) => c.status === "fail");
      assert.equal(bad.callId, r.errors[0].toolCallId);
      assert.equal(bad.transcriptPath, first.path);
      assert.ok(bad.transcriptRef);
      assert.ok(bad.targetSummary);
      assert.equal(bad.errorPreview, r.errors[0].messagePreview);
      assert.equal(adapter.parseIncremental(join(fixtures, "absent")).source, "unavailable");
    });
  }

  test("role-spend reproduces the pre-move Claude CLI output byte for byte", (t) => {
    const file = fixture("claude");
    const sheet = join(temp(t), "empty.md");
    writeFileSync(sheet, "");
    const output = execFileSync("node", [join(scripts, "role-spend.mjs"), "--dir", dirname(file), "--sheet", sheet], {
      encoding: "utf8",
    });
    const day = statSync(file).mtime.toISOString().slice(0, 10);
    assert.equal(
      output,
      [
        "session root (" + day + "), main thread: input+cache 0.0M, output 0.0k",
        "sheet: " + sheet,
        "",
        "role\tran\teffort\tspawns\tinput+cache (M)\toutput (k)",
        "feature\tclaude-sonnet-5-5\thigh\t1\t0.1\t1.5",
        "bug-fix\tclaude-opus-5-5\tsession\t1\t0.0\t0.3",
        "",
        "routing: 2 spawns, 0 untagged, 0 with an unknown role, 0 off the sheet, 0 on a panel role without its skill, 0 with a sheet error",
        "",
      ].join("\n")
    );
  });

  test("Claude assigns repeated replies to the parent before a lexically earlier fork", (t) => {
    const ctx = run(t, "claude");
    collectAgent({ ...ctx, transcriptPath: fixture("claude") });
    const data = readRun(ctx);
    assert.deepEqual(
      data.agents.map((a) => [a.agent_id, a.parent_id, a.role]),
      [
        ["fork", "parent", "bug-fix"],
        ["parent", "root", "feature"],
        ["root", null, null],
      ]
    );
    assert.deepEqual(
      data.usage_buckets.map((r) => [r.agent_id, r.output_tokens]),
      [
        ["fork", 250],
        ["parent", 1500],
        ["root", 21],
      ]
    );
    assert.equal(totals(ctx).subtree.calls, 3);
    assert.equal(data.tool_calls.filter((c) => c.tool_name === "Task").length, 1);
    assert.ok(existsSync(leafDbPath(ctx.runId, "fork", ctx)));
    collectRun(ctx);
    assert.deepEqual(readRun(ctx), data);
  });

  test("a Claude subagent keeps its own times and issue although records repeat its messages undated", (t) => {
    const ctx = run(t, "claude");
    const at = (second) => new Date(Date.parse(hour) + second * 1000).toISOString();
    const root = join(ctx.worktree, "lead.jsonl");
    const dir = join(ctx.worktree, "lead", "subagents");
    mkdirSync(dir, { recursive: true });
    const write = (path, ...rows) => writeFileSync(path, rows.map((row) => JSON.stringify(row) + "\n").join(""));
    const turn = (id, name, input, from, to) => {
      const use = { content: [{ type: "tool_use", id, name, input }] };
      const result = { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] };
      return [
        { type: "assistant", timestamp: at(from), message: use },
        { type: "user", timestamp: at(to), message: result },
        { type: "api-request-blob", message: use },
        { type: "api-request-blob", message: result },
      ];
    };
    const description = "[bug-fix] Own #12 slow axis";
    write(root, ...turn("launch", "Agent", { description }, 600, 601));
    write(join(dir, "agent-owner.jsonl"), ...turn("read", "Read", {}, 660, 690));
    writeFileSync(join(dir, "agent-owner.meta.json"), JSON.stringify({ toolUseId: "launch", description, finished: true }));
    collectAgent({ ...ctx, transcriptPath: root });
    const data = readRun(ctx);
    const owner = data.agents.find((a) => a.agent_id === "owner");
    assert.deepEqual(
      [owner.role, owner.issue_num, owner.started_at, owner.finished_at],
      ["bug-fix", 12, at(600), at(690)]
    );
    assert.deepEqual(
      data.tool_calls.map((c) => [c.tool_name, c.ts, c.duration_ms]),
      [["Read", at(660), 30000], ["Agent", at(600), 1000]]
    );
  });

  test("an undated record takes the time of the one before it, also after a restart", (t) => {
    const path = join(temp(t), "log.jsonl");
    const call = (call_id, timestamp) =>
      JSON.stringify({ type: "response_item", timestamp, payload: { type: "custom_tool_call", call_id, name: "patch" } }) + "\n";
    writeFileSync(path, call("a", "2026-01-01T01:00:00Z") + call("b"));
    const first = getAdapter("codex").parseIncremental(path, null, { startedAt: hour });
    appendFileSync(path, call("c"));
    const second = getAdapter("codex").parseIncremental(path, first.nextCursor, { startedAt: hour });
    assert.deepEqual(
      [...first.toolCalls, ...second.toolCalls].map((c) => [c.callId, c.ts]),
      ["a", "b", "c"].map((id) => [id, "2026-01-01T01:00:00.000Z"])
    );
  });

  test("late child logs reuse the parent's claims and do not leave unavailable hours behind", (t) => {
    const first = run(t, "claude"),
      once = run(t, "claude");
    const path = install("claude", join(first.worktree, "root.jsonl"));
    const dir = join(first.worktree, "root", "subagents");
    mkdirSync(dir, { recursive: true });
    const copy = (name) => copyFileSync(join(fixtures, "claude", "root", "subagents", name), join(dir, name));
    copy("agent-parent.meta.json");
    collectAgent({ ...first, transcriptPath: path });
    const pending = readRun(first).ingest_cursors.find((c) => c.agent_id === "parent");
    assert.equal(JSON.parse(pending.extra_json).source, "unavailable");
    for (const name of ["agent-parent.jsonl", "agent-fork.meta.json", "agent-fork.jsonl"]) copy(name);
    appendFileSync(join(dir, "agent-fork.jsonl"), readFileSync(path));
    collectRun(first);
    collectAgent({ ...once, transcriptPath: path });
    assert.deepEqual(rows(first), rows(once));
    assert.equal(rows(first).errors.length, 1);
    assert.equal(totals(first).subtree.calls, 3);
  });

  test("Codex differences consecutive running totals and ignores a repeated report", () => {
    const [b] = parse("codex").usageBuckets;
    assert.equal(b.output, 13);
    assert.equal(b.calls, 2);
  });

  test("Codex separates cached reads from inclusive input", () => {
    const [b] = parse("codex").usageBuckets;
    assert.equal(b.input, 31 - 8);
    assert.equal(b.cacheRead, 8);
    assert.equal(b.cacheWrite, null);
  });

  test("Codex attributes only the delta after a model, effort and hour change", (t) => {
    const ctx = run(t, "codex");
    const path = join(ctx.worktree, "stream.jsonl");
    copyFileSync(fixture("codex"), path);
    collectAgent({ ...ctx, transcriptPath: path });
    const events = [
      { type: "turn_context", payload: { model: "second", effort: "low", turn_id: "turn-2" } },
      {
        type: "event_msg",
        payload: { type: "token_count", info: { total_token_usage: { input_tokens: 42, cached_input_tokens: 9, output_tokens: 16 } } },
      },
      { type: "response_item", payload: { type: "custom_tool_call", call_id: "edit", name: "patch" } },
      { type: "response_item", payload: { type: "custom_tool_call_output", call_id: "edit", output: "ok" } },
    ];
    for (const event of events) appendFileSync(path, JSON.stringify({ ...event, timestamp: "2026-01-01T01:01:00Z" }) + "\n");
    collectRun(ctx);
    const data = readRun(ctx);
    const b = data.usage_buckets.find((r) => r.model === "second");
    assert.deepEqual(
      [b.effort, b.hour, b.input_tokens, b.output_tokens, b.cache_read_tokens],
      ["low", "2026-01-01T01:00:00.000Z", 10, 3, 1]
    );
    assert.equal(data.tool_calls.find((r) => r.tool_name === "patch").status, "pass");
    assert.equal(data.agents[0].actual_effort, "low");
  });

  test("Agy does not subtract cache reads, invent writes, or lose step-linked subagents", (t) => {
    const ctx = run(t, "agy");
    collectAgent({ ...ctx, transcriptPath: fixture("agy") });
    const data = readRun(ctx);
    const parent = data.usage_buckets.find((b) => b.agent_id === "root");
    assert.deepEqual([parent.input_tokens, parent.cache_read_tokens, parent.cache_write_tokens], [10, 25, null]);
    assert.equal(getAdapter("agy").capabilities.cacheWrite, false);
    assert.deepEqual(
      data.agents.map((a) => [a.agent_id, a.role]),
      [
        ["child", "feature"],
        ["root", null],
      ]
    );
    assert.equal(totals(ctx).subtree.input, 12);
  });

  function rows(ctx) {
    const strip = (list) => list.map(({ updated_at, seq_ms, ...rest }) => rest);
    const { usage_buckets, tool_calls, errors } = readRun(ctx);
    return {
      usage_buckets: strip(usage_buckets),
      tool_calls: strip(tool_calls),
      errors: strip(errors),
    };
  }

  for (const id of Object.keys(expected)) {
    test(id + " halfway collection and retry yield the exact one-shot SQLite rows", (t) => {
      const first = run(t, id),
        once = run(t, id);
      const path = join(first.worktree, id + (id === "opencode" ? ".json" : ".jsonl"));
      const data = readFileSync(fixture(id));
      const cut = Math.floor(data.length / 2);
      writeFileSync(path, data.subarray(0, cut));
      collectAgent({ ...first, transcriptPath: path });
      assert.equal(readRun(first).ingest_cursors[0]?.byte_offset, id === "opencode" ? 0 : data.lastIndexOf(10, cut - 1) + 1);
      appendFileSync(path, data.subarray(cut));
      collectRun(first);
      collectAgent({ ...once, transcriptPath: path });
      assert.deepEqual(rows(first), rows(once));
      const before = readRun(first);
      assert.equal(before.ingest_cursors[0].byte_offset, data.length);
      assert.equal(before.errors.length, 1);
      assert.equal(before.errors[0].tool_call_id, before.tool_calls.find((c) => c.status === "fail").call_id);
      collectRun(first);
      assert.deepEqual(readRun(first), before);
    });
  }

  test("a partial UTF-8 line keeps its starting offset and the pending tool survives a restart", (t) => {
    const ctx = run(t, "claude");
    const path = join(ctx.worktree, "stream.jsonl");
    const bytes = readFileSync(fixture("claude"));
    const cut = bytes.indexOf("é") + 1;
    writeFileSync(path, bytes.subarray(0, cut));
    const call = (...args) =>
      execFileSync("node", [cli, ...args], { cwd: ctx.worktree, encoding: "utf8", env: { ...process.env, PSTACK_RUN: "" } });
    call("collect", "--agent", "root", "--transcript", path);
    const half = readRun(ctx);
    assert.equal(half.ingest_cursors[0].byte_offset, bytes.lastIndexOf(10, cut) + 1);
    assert.equal(half.tool_calls.find((c) => c.tool_name === "Read").status, "pending");
    appendFileSync(path, bytes.subarray(cut));
    call("collect-run");
    const final = readRun(ctx);
    assert.equal(final.errors[0].message_preview, "café missing");
    assert.equal(final.usage_buckets[0].calls, 1);
    assert.equal(final.tool_calls.find((c) => c.tool_name === "Read").duration_ms, 1000);
  });

  test("a resumed tail uses its cursor even when the previously read bytes are unavailable", (t) => {
    const ctx = run(t, "codex");
    const path = install("codex", join(ctx.worktree, "stream.jsonl"));
    collectAgent({ ...ctx, transcriptPath: path });
    const prior = rows(ctx);
    const size = statSync(path).size;
    rmSync(path);
    assert.equal(collectAgent(ctx).source, "unavailable");
    assert.deepEqual(rows(ctx), prior);
    writeFileSync(path, Buffer.alloc(size, 32));
    appendFileSync(
      path,
      JSON.stringify({
        timestamp: "2026-01-01T02:00:00Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { total_token_usage: { input_tokens: 41, cached_input_tokens: 10, output_tokens: 16 } },
        },
      })
    );
    collectRun(ctx);
    const data = readRun(ctx);
    assert.equal(data.ingest_cursors[0].byte_offset, statSync(path).size);
    const next = data.usage_buckets[1];
    assert.deepEqual([next.input_tokens, next.cache_read_tokens, next.output_tokens], [8, 2, 3]);
    assert.equal(totals(ctx).subtree.calls, 3);
  });

  test("the collector persists scrubbed metadata and leaves prompt and reply text in the log", (t) => {
    const ctx = run(t, "claude");
    const path = join(ctx.worktree, "stream.jsonl");
    const log = [
      { type: "user", message: { content: "private prompt" } },
      {
        type: "assistant",
        message: {
          id: "m",
          model: "m",
          usage: { input_tokens: 4 },
          content: [
            { type: "text", text: "private reply" },
            { type: "tool_use", name: "Bash", id: "t", input: { command: "echo PASSWORD=example", prompt: "raw input" } },
          ],
        },
      },
    ];
    writeFileSync(path, log.map((x) => JSON.stringify(x)).join("\n") + "\n");
    collectAgent({ ...ctx, transcriptPath: path });
    assert.doesNotMatch(JSON.stringify(readRun(ctx)), /private prompt|private reply|raw input|PASSWORD=example/);
    appendFileSync(
      path,
      JSON.stringify({
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "t", is_error: true, content: "Bearer fake-secret" }] },
      })
    );
    collectRun(ctx);
    assert.match(readRun(ctx).errors[0].message_preview, /\[REDACTED\]/);
    assert.doesNotMatch(JSON.stringify(readRun(ctx)), /fake-secret/);
  });

  test("missing and unreadable logs record null counters and the CLI exits successfully", (t) => {
    const ctx = run(t, "claude");
    for (const [agent, path] of [
      ["missing", join(ctx.worktree, "absent.jsonl")],
      ["unreadable", ctx.worktree],
    ]) {
      const child = spawnSync(
        "node",
        [cli, "collect", "--agent", agent, "--run", ctx.runId, "--runs-dir", ctx.runsDir, "--harness", "claude", "--transcript", path],
        { encoding: "utf8" }
      );
      assert.equal(child.status, 0, child.stderr);
      assert.equal(JSON.parse(child.stdout).source, "unavailable");
      const bucket = readRun(ctx).usage_buckets.find((b) => b.agent_id === agent);
      assert.deepEqual(
        [bucket.source, bucket.input_tokens, bucket.output_tokens, bucket.cache_read_tokens, bucket.cache_write_tokens],
        ["unavailable", null, null, null, null]
      );
    }
  });

  function install(id, path) {
    mkdirSync(dirname(path), { recursive: true });
    copyFileSync(fixture(id), path);
    return path;
  }

  test("session discovery respects each harness's root and exact session IDs", (t) => {
    const home = temp(t),
      cwd = "/project";
    const env = {
      CLAUDE_CONFIG_DIR: join(home, "config"),
      PI_CODING_AGENT_DIR: join(home, "pi"),
      CODEX_HOME: join(home, "codex"),
      OMP_PROFILE: "local",
      XDG_DATA_HOME: join(home, "data"),
    };
    const options = { home, cwd, env, sessionId: "chosen" };
    const paths = {
      claude: "config/projects/-project/chosen.jsonl",
      codex: "codex/sessions/2026/01/01/rollout-2026-chosen.jsonl",
      agy: ".gemini/antigravity-cli/brain/chosen/.system_generated/logs/transcript.jsonl",
      pi: "pi/sessions/--project--/2026-01-01T00-00-00Z_chosen.jsonl",
      omp: ".omp/profiles/local/agent/sessions/--project--/2026-01-01T00-00-00Z_chosen.jsonl",
      muse: "data/muse/sessions/2026/01/01/chosen/session.jsonl",
      grok: ".grok/sessions/chosen.jsonl",
    };
    for (const [id, relative] of Object.entries(paths)) {
      const path = install(id, join(home, relative));
      install(id, join(home, relative.replace("chosen", "chosen2")));
      assert.deepEqual(
        getAdapter(id)
          .locateSessions(options)
          .map((s) => s.path),
        [path],
        id
      );
    }
  });

  test("ambiguous Claude roots cannot charge other sessions' subagents to a run", (t) => {
    const ctx = run(t, "claude");
    const root = join(ctx.worktree, "config");
    const dir = join(root, "projects", ctx.worktree.replace(/[^a-zA-Z0-9]/g, "-"));
    for (const name of ["first", "second"]) {
      install("claude", join(dir, name + ".jsonl"));
      install("claude", join(dir, name, "subagents", "agent-" + name + ".jsonl"));
    }
    collectAgent({ ...ctx, env: { CLAUDE_CONFIG_DIR: root } });
    assert.equal(readRun(ctx).agents.length, 1);
    assert.equal(readRun(ctx).usage_buckets[0].source, "unavailable");
  });

  test("the Codex state index resolves replacement rollouts ahead of filename matches", (t) => {
    const ctx = run(t, "codex"),
      home = ctx.worktree;
    const original = install("codex", join(home, "sessions", "rollout-thread.jsonl"));
    const newer = install("codex", join(home, "sessions", "rollout-thread_replacement.jsonl"));
    const options = { sessionId: "thread", env: { CODEX_HOME: home } };
    assert.deepEqual(getAdapter("codex").locateSessions(options), []);
    const db = new DatabaseSync(join(home, "state_5.sqlite"));
    try {
      db.exec("CREATE TABLE threads(id TEXT,rollout_path TEXT)");
      db.prepare("INSERT INTO threads VALUES(?,?)").run("thread", newer);
    } finally {
      db.close();
    }
    writeFileSync(original, "");
    record("agent.started", { sessionId: "thread" }, ctx);
    collectRun({ ...ctx, env: options.env });
    const data = readRun(ctx);
    assert.equal(data.ingest_cursors[0].transcript_path, newer);
    assert.equal(data.usage_buckets[0].input_tokens, 23);
  });

  test("compressed Codex rollouts resume at the decoded byte offset", { skip: !zlib.zstdCompressSync }, (t) => {
    const home = temp(t);
    const path = join(home, "sessions", "rollout-thread.jsonl.zst");
    mkdirSync(dirname(path));
    const raw = readFileSync(fixture("codex"));
    writeFileSync(path, zlib.zstdCompressSync(raw));
    const a = getAdapter("codex");
    assert.equal(a.locateSessions({ sessionId: "thread", env: { CODEX_HOME: home } })[0].path, path);
    const first = a.parseIncremental(path);
    assert.equal(first.nextCursor.byteOffset, raw.length);
    assert.deepEqual(first.usageBuckets, parse("codex").usageBuckets);
    assert.deepEqual(a.parseIncremental(path, first.nextCursor).usageBuckets, []);
  });

  test("Pi joins custom agent records to child sessions and preserves branch effort", (t) => {
    const ctx = run(t, "pi");
    const root = join(ctx.worktree, "pi");
    const path = install("pi", join(root, "sessions", "--project--", "pi.jsonl"));
    const child = install("pi", join(root, "pstack", "pi", "agents", "2026-01-01T00-00-00Z_child.jsonl"));
    appendFileSync(
      path,
      JSON.stringify({
        type: "custom",
        customType: "pstack-agents",
        data: { agent: { id: "native", sessionId: "child", description: "[feature] Build", thinking: "high" } },
      }) + "\n"
    );
    writeFileSync(child, readFileSync(child, "utf8").replace('"id":"pi"', '"id":"child"'));
    const opts = { ...ctx, env: { PI_CODING_AGENT_DIR: root } };
    collectAgent({ ...opts, sessionId: "pi" });
    collectRun(opts);
    const data = readRun(ctx);
    assert.deepEqual(
      data.agents.map((a) => [a.agent_id, a.role, a.transcript_path]),
      [
        ["native", "feature", child],
        ["root", null, path],
      ]
    );
    assert.deepEqual(
      data.usage_buckets.map((b) => b.effort),
      ["high", "high"]
    );
    assert.equal(data.tool_calls.length, 2);
    assert.equal(data.errors.length, 2);
  });

  test("OpenCode local storage uses per-message usage once across several tool parts", (t) => {
    const ctx = run(t, "opencode");
    const path = join(ctx.worktree, "opencode", "opencode.db");
    mkdirSync(dirname(path));
    const db = new DatabaseSync(path);
    try {
      db.exec(`CREATE TABLE session(id TEXT,directory TEXT,parent_id TEXT,time_updated INTEGER);
        CREATE TABLE message(id TEXT,session_id TEXT,time_created INTEGER,data TEXT);
        CREATE TABLE part(id TEXT,message_id TEXT,session_id TEXT,time_created INTEGER,data TEXT);
        INSERT INTO session VALUES('chosen','/project',NULL,1),('other','/elsewhere',NULL,2);`);
      const { info, parts } = JSON.parse(readFileSync(fixture("opencode"))).messages[1];
      db.prepare("INSERT INTO message VALUES('m','chosen',1,?)").run(JSON.stringify(info));
      for (const id of ["one", "two"])
        db.prepare("INSERT INTO part VALUES(?,'m','chosen',1,?)").run(id, JSON.stringify({ ...parts[0], callID: id }));
    } finally {
      db.close();
    }
    collectAgent({ ...ctx, env: { XDG_DATA_HOME: ctx.worktree }, cwd: "/project" });
    const before = readRun(ctx);
    assert.equal(before.usage_buckets[0].input_tokens, 11);
    assert.equal(before.tool_calls.length, 2);
    assert.equal(before.agents[0].session_id, "chosen");
    collectRun(ctx);
    assert.deepEqual(readRun(ctx), before);
  });

  test("Grok usage exports count turns and do not add the session rollup", (t) => {
    const home = temp(t);
    const path = join(home, ".grok", "sessions", "%2Fproject", "s", "usage.json");
    mkdirSync(dirname(path), { recursive: true });
    const usage = { inputTokens: 10, cachedReadTokens: 2, outputTokens: 4, modelCalls: 2, primaryModelId: "model-g" };
    writeFileSync(path, JSON.stringify({ sessionId: "s", session: usage, turns: [{ ...usage, endedAt: hour }] }));
    const a = getAdapter("grok");
    assert.equal(a.locateSessions({ cwd: "/project", home, env: {}, sessionId: "s" })[0].path, path);
    const [b] = a.parseIncremental(path).usageBuckets;
    assert.deepEqual([b.input, b.output, b.cacheRead, b.cacheWrite, b.calls], [8, 4, 2, null, 2]);
  });

  test("Codex agents that reuse a checkout each get the session created during their lifetime", (t) => {
    const ctx = run(t, "claude");
    const home = ctx.worktree;
    const first = install("codex", join(home, "sessions", "rollout-first.jsonl"));
    const second = install("codex", join(home, "sessions", "rollout-second.jsonl"));
    const at = (minute) => `2026-01-01T00:${minute}:00.500Z`;
    const lone = join(home, "lone");
    const db = new DatabaseSync(join(home, "state_5.sqlite"));
    try {
      db.exec("CREATE TABLE threads(id TEXT,rollout_path TEXT,cwd TEXT,created_at INTEGER,source TEXT)");
      const add = db.prepare("INSERT INTO threads VALUES(?,?,?,?,?)");
      const seconds = (minute) => Math.floor(Date.parse(at(minute)) / 1000);
      add.run("old", first, lone, seconds("10"), "cli");
      add.run("first", first, home, seconds("10"), "cli");
      add.run("second", second, home, seconds("30"), "cli");
      add.run("child", second, home, seconds("31"), '{"subagent":{"other":"x"}}');
    } finally {
      db.close();
    }
    const pane = (agentId, from, to) => {
      const row = { agentId, parentId: "root", kind: "pane", harness: "codex", worktree: home };
      record("agent.started", { ...row, startedAt: at(from) }, ctx);
      record("agent.finished", { agentId, finishedAt: at(to) }, ctx);
    };
    pane("writer", "10", "20");
    pane("fixer", "29", "40");
    pane("unclear", "05", "50");
    pane("early", "01", "02");
    for (const agentId of ["early", "writer", "fixer", "unclear"]) collectAgent({ ...ctx, agentId, env: { CODEX_HOME: home } });
    record("agent.started", { agentId: "late", parentId: "root", kind: "pane", harness: "codex", worktree: lone, startedAt: at("45") }, ctx);
    collectAgent({ ...ctx, agentId: "late", env: { CODEX_HOME: home } });
    const found = Object.fromEntries(readRun(ctx).agents.map((a) => [a.agent_id, a.transcript_path]));
    assert.deepEqual([found.early, found.writer, found.fixer, found.unclear, found.late], [null, first, second, null, null]);
  });

  test("collectRun never double-counts a Codex rollout or shared OpenCode directory across agents without session IDs", (t) => {
    const ctx = run(t, "codex");
    const home = ctx.worktree;
    const rollout = install("codex", join(home, "sessions", "rollout-lead.jsonl"));
    record("agent.started", { agentId: "reviewer", parentId: "root", harness: "codex" }, ctx);
    collectRun({ ...ctx, env: { CODEX_HOME: home, CODEX_THREAD_ID: "lead" } });
    const data = readRun(ctx);
    assert.equal(data.agents.find((a) => a.agent_id === "root").transcript_path, rollout);
    const rev = data.agents.find((a) => a.agent_id === "reviewer");
    assert.equal(rev.transcript_path, null);
    assert.equal(rev.session_id, null);
    assert.equal(totals(ctx).subtree.input, 23);
    assert.equal(totals(ctx).subtree.calls, 2);

    const oc = run(t, "opencode");
    const dbPath = join(oc.worktree, "opencode", "opencode.db");
    mkdirSync(dirname(dbPath));
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`CREATE TABLE session(id TEXT,directory TEXT,parent_id TEXT,time_updated INTEGER);
        CREATE TABLE message(id TEXT,session_id TEXT,time_created INTEGER,data TEXT);
        CREATE TABLE part(id TEXT,message_id TEXT,session_id TEXT,time_created INTEGER,data TEXT);
        INSERT INTO session VALUES('s1','/shared',NULL,10),('s2','/shared',NULL,20);`);
    } finally {
      db.close();
    }
    collectAgent({ ...oc, env: { XDG_DATA_HOME: oc.worktree }, cwd: "/shared" });
    assert.equal(readRun(oc).usage_buckets[0].source, "unavailable");

    const single = run(t, "opencode");
    const singleDb = join(single.worktree, "opencode", "opencode.db");
    mkdirSync(dirname(singleDb));
    const sdb = new DatabaseSync(singleDb);
    try {
      sdb.exec(`CREATE TABLE session(id TEXT,directory TEXT,parent_id TEXT,time_updated INTEGER);
        CREATE TABLE message(id TEXT,session_id TEXT,time_created INTEGER,data TEXT);
        CREATE TABLE part(id TEXT,message_id TEXT,session_id TEXT,time_created INTEGER,data TEXT);
        INSERT INTO session VALUES('only','${single.worktree}',NULL,10);`);
      const { info } = JSON.parse(readFileSync(fixture("opencode"))).messages[1];
      sdb.prepare("INSERT INTO message VALUES('m','only',1,?)").run(JSON.stringify(info));
    } finally {
      sdb.close();
    }
    record("agent.started", { agentId: "peer", parentId: "root", harness: "opencode", worktree: single.worktree }, single);
    collectRun({ ...single, env: { XDG_DATA_HOME: single.worktree } });
    assert.equal(totals(single).subtree.input, 11);
    assert.equal(readRun(single).agents.find((a) => a.agent_id === "peer").transcript_path, null);
  });

  test("collecting a Claude fork directly before its parent still deduplicates copied parent replies", (t) => {
    const ctx = run(t, "claude");
    const forkPath = join(fixtures, "claude", "root", "subagents", "agent-fork.jsonl");
    collectAgent({ ...ctx, agentId: "fork", harness: "claude", transcriptPath: forkPath });
    assert.deepEqual(
      readRun(ctx).usage_buckets.map((b) => [b.agent_id, b.output_tokens]),
      [["fork", 250]]
    );
    collectAgent({ ...ctx, agentId: "root", harness: "claude", transcriptPath: fixture("claude") });
    assert.deepEqual(
      readRun(ctx).usage_buckets.map((b) => [b.agent_id, b.output_tokens]),
      [
        ["fork", 250],
        ["parent", 1500],
        ["root", 21],
      ]
    );
    assert.equal(totals(ctx).subtree.calls, 3);
  });

  test("a root polled before its transcript exists drops its unavailable placeholder once real usage arrives", (t) => {
    const early = run(t, "claude");
    const once = run(t, "claude");
    const path = join(early.worktree, "root.jsonl");
    collectAgent({ ...early, transcriptPath: path });
    assert.equal(readRun(early).usage_buckets[0].source, "unavailable");
    copyFileSync(fixture("claude"), path);
    collectRun(early);
    collectAgent({ ...once, transcriptPath: path });
    assert.deepEqual(rows(early), rows(once));
    assert.equal(totals(early).subtree.partialMissing, false);
    assert.deepEqual(totals(early).subtree.unreportedFields, []);
  });

  // One Claude session in its own folder, and the tackle runs that it leads.
  function led(t) {
    const cwd = temp(t);
    const path = join(cwd, "lead.jsonl");
    const dir = join(cwd, "lead", "subagents");
    mkdirSync(dir, { recursive: true });
    const at = (minute) => new Date(Date.parse(hour) + minute * 60_000).toISOString();
    const log = (file, ...rows) => appendFileSync(file, rows.map((row) => JSON.stringify(row) + "\n").join(""));
    const turn = (minute) => ({
      type: "assistant",
      timestamp: at(minute),
      message: { id: "m" + minute, model: "claude-opus-5-5", content: [], usage: { input_tokens: 1, output_tokens: minute } },
    });
    const tackle = (runId, minute) => {
      const ctx = startRun({
        cwd, worktree: cwd, runsDir: join(cwd, "runs"), runId, rootAgentId: "root", harness: "claude",
        startedAt: at(minute), workflowTag: "tackle", writePointer: false,
      });
      record("agent.started", { sessionId: "lead", transcriptPath: path }, ctx);
      record("tackle.run", { repo: "a/b", runBranch: runId, startedAt: at(minute), issues: [{ number: 1 }] }, ctx);
      mergeUpward(ctx);
      return ctx;
    };
    const output = (ctx, id) => readRun(ctx).usage_buckets.filter((b) => b.agent_id === id).reduce((n, b) => n + b.output_tokens, 0);
    const end = (ctx, minute) => record("agent.finished", { finishedAt: at(minute), outcome: "merged" }, ctx);
    return { path, dir, at, log, turn, tackle, output, end };
  }

  test("a tackle run stops counting its lead's session at its own end and at the next run that the session leads", (t) => {
    const { path, dir, at, log, turn, tackle, output, end } = led(t);
    const [first, second] = [tackle("first", 0), tackle("second", 60)];
    log(path, turn(10), turn(30), { type: "user" }, turn(60), turn(70));
    log(join(dir, "agent-helper.jsonl"), turn(15), turn(25));
    writeFileSync(join(dir, "agent-helper.meta.json"), JSON.stringify({ finished: true }));
    log(join(dir, "agent-late.jsonl"), turn(65));
    end(first, 20);
    const helper = () => readRun(first).agents.find((a) => a.agent_id === "helper").finished_at;
    for (const again of [1, 2]) {
      collectRun(first);
      assert.deepEqual([output(first, "root"), output(first, "helper"), helper()], [10, 15, null], String(again));
    }
    end(first, 90);
    collectRun(first);
    assert.deepEqual([output(first, "root"), output(first, "helper"), helper()], [40, 40, at(25)]);
    assert.ok(!readRun(first).agents.some((a) => a.agent_id === "late"));
    collectRun(second);
    assert.deepEqual([output(second, "root"), output(second, "late")], [130, 65]);
    log(path, turn(80));
    collectRun(first);
    collectRun(second);
    assert.deepEqual([output(first, "root"), output(second, "root")], [40, 210]);
  });

  test("a later end reported by the lander extends the collection up to that end", async (t) => {
    const { path, at, log, turn, tackle, output, end } = led(t);
    const ctx = tackle("landed", 0);
    log(path, turn(10), turn(30), turn(50));
    end(ctx, 20);
    await captureRun({ runId: ctx.runId, runsDir: ctx.runsDir }, { env: {}, final: { finishedAt: at(40) } });
    assert.equal(output(ctx, "root"), 40);
    assert.equal(readRun(ctx).runs[0].ended_at, at(40));
  });

  test("a document that is read as a whole leaves out what came after the end", () => {
    const parseUntil = (until) => getAdapter("opencode").parseIncremental(fixture("opencode"), null, { until });
    assert.equal(parseUntil("2999-01-01T00:00:00Z").usageBuckets.length, 1);
    const early = parseUntil("2001-01-01T00:00:00Z");
    assert.deepEqual([early.usageBuckets, early.toolCalls, early.errors], [[], [], []]);
  });

  test("a new child of a tackle run that only failed or only launched a child is kept, and an idle one is not", (t) => {
    const ctx = run(t, "pi");
    tagWorkflow("tackle", ctx);
    const write = (dir, name, ...rows) => {
      mkdirSync(join(ctx.worktree, dir), { recursive: true });
      const file = join(ctx.worktree, dir, name + ".jsonl");
      writeFileSync(file, rows.map((row) => JSON.stringify({ timestamp: hour, ...row }) + "\n").join(""));
    };
    const agents = "pstack/lead/agents";
    write("sessions/--x--", "lead", { type: "session", id: "lead" });
    write(agents, "idle", { type: "session", id: "idle" });
    write(agents, "failed", { type: "error", message: "no credit" });
    write(agents, "parent", { type: "custom", customType: "pstack-agents", data: { agent: { id: "nested", sessionId: "nested" } } });
    collectAgent({ ...ctx, sessionId: "lead", env: { PI_CODING_AGENT_DIR: ctx.worktree } });
    const data = readRun(ctx);
    assert.deepEqual(data.agents.map((a) => a.agent_id).sort(), ["failed", "nested", "parent", "root"]);
    assert.deepEqual(data.errors.map((e) => [e.agent_id, e.message_preview]), [["failed", "no credit"]]);
  });

  test("late-collected historical transcript rows advance updated_at so live exportDelta emits them", (t) => {
    const ctx = run(t, "codex");
    const before = exportDelta(ctx);
    collectAgent({ ...ctx, transcriptPath: fixture("codex") });
    const after = exportDelta({ ...ctx, since: before.cursor });
    assert.equal(after.tables.usage_buckets?.length, 1);
    assert.equal(after.tables.tool_calls?.length, 1);
    assert.equal(after.tables.errors?.length, 1);
  });

  test("non-current Claude agents without a worktree do not guess from process.cwd() and peers respect reserved session IDs", (t) => {
    const ctx = run(t, "codex");
    const claudeCfg = join(ctx.worktree, "claude-cfg");
    const dir = join(claudeCfg, "projects", process.cwd().replace(/[^a-zA-Z0-9]/g, "-"));
    install("claude", join(dir, "unrelated.jsonl"));
    record("agent.started", { agentId: "claude-rev", parentId: "root", harness: "claude" }, ctx);
    collectRun({ ...ctx, env: { CLAUDE_CONFIG_DIR: claudeCfg } });
    const rev = readRun(ctx).agents.find((a) => a.agent_id === "claude-rev");
    assert.equal(rev.transcript_path, null);
    assert.equal(rev.session_id, null);
    assert.equal(readRun(ctx).usage_buckets.find((b) => b.agent_id === "claude-rev").source, "unavailable");

    const shared = run(t, "claude");
    const sharedCfg = join(shared.worktree, "claude-cfg");
    const sharedDir = join(sharedCfg, "projects", shared.worktree.replace(/[^a-zA-Z0-9]/g, "-"));
    const rootLog = install("claude", join(sharedDir, "owned-by-root.jsonl"));
    record("agent.started", { agentId: "root", sessionId: "owned-by-root" }, shared);
    record("agent.started", { agentId: "peer", parentId: "root", harness: "claude", worktree: shared.worktree }, shared);
    collectAgent({ ...shared, agentId: "peer", env: { CLAUDE_CONFIG_DIR: sharedCfg } });
    assert.equal(readRun(shared).agents.find((a) => a.agent_id === "peer").transcript_path, null);
    collectAgent({ ...shared, agentId: "root", env: { CLAUDE_CONFIG_DIR: sharedCfg } });
    assert.equal(readRun(shared).agents.find((a) => a.agent_id === "root").transcript_path, rootLog);
    assert.equal(totals(shared).subtree.output, 21);
  });
}
