import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const plugin = fileURLToPath(new URL("../plugins/pstack/", import.meta.url));
const scripts = join(plugin, "skills/poteto-mode/scripts");
const hook = join(plugin, "hooks/session-start.sh");

if (process.versions.bun) {
  const { test } = await import("bun:test");
  test("lifecycle hooks and sandbox handoff under Node", () => {
    const result = spawnSync(
      "node",
      ["--test", fileURLToPath(import.meta.url)],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }, 60000);
} else {
  const { test } = await import("node:test");
  const { DatabaseSync } = await import("node:sqlite");
  const load = (name) => import(pathToFileURL(join(scripts, name + ".mjs")));
  const ledger = await load("ledger");
  const panes = await load("pane-agent");
  const { laneMapStatus } = await load("lane-map-status");
  const { audit } = await load("worktree-audit");

  function fixture(t) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ps-hooks-")));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const cwd = join(dir, "repo");
    const runsDir = join(dir, "run store");
    const brief = join(dir, "brief.md");
    const env = {
      ...process.env,
      HOME: dir,
      USERPROFILE: dir,
      PATH:
        dirname(process.execPath) +
        (process.platform === "win32" ? ";" : ":") +
        process.env.PATH,
      NODE_NO_WARNINGS: "1",
      GIT_CONFIG_GLOBAL: join(dir, "gitconfig"),
      XDG_CONFIG_HOME: join(dir, "config"),
      XDG_STATE_HOME: join(dir, "state"),
      PSTACK_RUN: "",
      PSTACK_AGENT_ID: "",
      PSTACK_PARENT_ID: "",
      PSTACK_AGENT: "",
      PSTACK_LEDGER: "on",
      PSTACK_RUNS_DIR: runsDir,
      PSTACK_PANES_DIR: join(dir, "panes"),
      PSTACK_SESSION_HOOK: "on",
      CODEX_THREAD_ID: "",
      CLAUDE_CODE_SESSION_ID: "",
      CODEX_HOME: join(dir, ".codex"),
      CLAUDE_PLUGIN_ROOT: plugin,
      CLAUDE_PROJECT_DIR: cwd,
      MINIMAX_PLUGIN_ROOT: "",
    };
    mkdirSync(cwd);
    writeFileSync(brief, "Review.");
    const git = (...args) =>
      execFileSync("git", args, {
        cwd,
        env,
        encoding: "utf8",
        stdio: "pipe",
      }).trim();
    git("init", "-q", "-b", "main");
    writeFileSync(join(cwd, "a"), "base");
    git("add", "a");
    git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.test",
      "commit",
      "-qm",
      "base",
    );
    const root = () =>
      ledger.startRun({
        runId: "demo",
        rootAgentId: "root",
        repo: "test/repo",
        cwd,
        runsDir,
      });
    return { dir, cwd, runsDir, brief, env, git, root };
  }

  function command(program, args, { cwd, env }, input = "") {
    const result = spawnSync(program, args, {
      cwd,
      env,
      input,
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.equal(result.stderr, "");
    return result.stdout;
  }

  function session(f, data = {}) {
    const args =
      process.platform === "win32"
        ? [
            "powershell.exe",
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            join(plugin, "hooks/session-start.ps1"),
            "codex",
          ]
        : ["sh", hook, "codex"];
    const out = command(
      args[0],
      args.slice(1),
      f,
      JSON.stringify({ cwd: f.cwd, ...data }),
    );
    assert.equal(
      out,
      readFileSync(join(plugin, "hooks/session-start-context.md"), "utf8"),
    );
  }

  function dbRows(file, sql) {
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

  test("SessionStart creates a pointer-free session and prunes only expired empty sessions", (t) => {
    const f = fixture(t);
    const old = "2020-05-01T00:00:00Z";
    const stale = (runId, workflowTag = "session-only") => {
      const run = ledger.startRun({
        cwd: f.cwd,
        runsDir: f.runsDir,
        runId,
        startedAt: old,
        updatedAt: old,
        workflowTag,
        writePointer: false,
      });
      utimesSync(ledger.runDbPath(runId, f), new Date(old), new Date(old));
      return run;
    };
    stale("empty");
    stale("workflow", "tackle");
    const busy = stale("busy");
    ledger.recordError(
      { category: "tool", messagePreview: "evidence", updatedAt: old },
      busy,
    );
    stale("unrelated");
    writeFileSync(join(f.runsDir, "unrelated", "notes"), "keep");
    session(f, { session_id: "session-123" });
    assert(!existsSync(join(f.cwd, ".pstack")));
    const ids = readdirSync(f.runsDir);
    assert(!ids.includes("empty"));
    assert.equal(ids.length, 4);
    for (const keep of ["busy", "workflow", "unrelated"])
      assert(ids.includes(keep));
    const runId = ids.find(
      (id) => !["busy", "workflow", "unrelated"].includes(id),
    );
    const data = ledger.readRun({ runsDir: f.runsDir, runId });
    assert.equal(data.runs[0].workflow_tags, '["session-only"]');
    assert.equal(data.agents[0].actual_harness, "codex");
    assert.equal(data.agents[0].session_id, "session-123");
    assert(existsSync(ledger.leafDbPath(runId, data.agents[0].agent_id, f)));
  });

  test("session joins the pointer or environment, and opt-out and an unavailable store never change output", (t) => {
    const f = fixture(t);
    const ctx = f.root();
    session(f, { session_id: "lead" });
    session(
      {
        ...f,
        env: {
          ...f.env,
          PSTACK_RUN: ctx.runId,
          PSTACK_AGENT_ID: "child",
          PSTACK_PARENT_ID: "root",
        },
      },
      { session_id: "worker" },
    );
    const rows = ledger.readRun(ctx).agents;
    assert.deepEqual(
      rows.map((a) => [a.agent_id, a.session_id, a.parent_id]),
      [
        ["child", "worker", "root"],
        ["root", "lead", null],
      ],
    );
    for (const env of [{ PSTACK_LEDGER: "off" }, { PSTACK_RUNS_DIR: f.brief }])
      session({ ...f, env: { ...f.env, ...env } }, { session_id: "ignore" });
    assert.deepEqual(ledger.readRun(ctx).agents, rows);
  });

  test(
    "a failed shell command leaves the hook successful and stores only a scrubbed diagnostic",
    { skip: process.platform === "win32" },
    (t) => {
      const f = fixture(t);
      const root = f.root();
      writeFileSync(
        join(f.dir, "cat"),
        "#!/bin/sh\necho 'TOKEN=hidden Shell failed' >&2\nexit 9\n",
        { mode: 0o700 },
      );
      const out = command("sh", [hook, "codex"], {
        ...f,
        env: { ...f.env, PATH: f.dir + ":" + f.env.PATH },
      });
      assert.equal(out, "");
      const [failure] = ledger.readRun(root).hook_events;
      assert.equal(failure.status, "fail");
      assert.equal(failure.exit_code, 9);
      assert.equal(failure.harness, "codex");
      assert.equal(failure.hook_event, "SessionStart");
      assert.equal(failure.hook_name, "session-start.sh");
      assert(failure.duration_ms >= 0);
      assert.equal(failure.stderr_preview, "TOKEN=[REDACTED] Shell failed");
    },
  );

  test("in-process async and synchronous extension failures attach to the same Leaf DB", (t) => {
    const f = fixture(t);
    const root = f.root();
    const code = `
      import {sessionHook} from ${JSON.stringify(pathToFileURL(join(plugin, "hooks/ledger-hook.mjs")).href)};
      import omp from ${JSON.stringify(pathToFileURL(join(plugin, "omp/index.mjs")).href)};
      await sessionHook("pi")({hookName:"session_start"}, async () => {throw new Error("Bearer private-value");});
      omp({on: (key,handler) => { if (key === "before_agent_start") handler({systemPrompt:{some(){throw new Error("TOKEN=secret");}}}, {agent:{kind:"main"}}); }});
    `;
    assert.equal(
      command(process.execPath, ["--input-type=module", "-e", code], f),
      "",
    );
    const failures = ledger.readRun(root).hook_events;
    assert.deepEqual(failures.map((row) => row.hook_name).sort(), [
      "before_agent_start",
      "session_start",
    ]);
    for (const event of failures) {
      assert.equal(event.exit_code, 1);
      assert.match(event.stderr_preview, /\[REDACTED\]/);
      assert.doesNotMatch(event.stderr_preview, /private-value|secret/);
    }
  });

  function addLane(f, name = "ps-lane") {
    const text = command(
      process.execPath,
      [
        join(scripts, "lane-map.mjs"),
        "--session",
        "codex",
        "add",
        name,
        "--headless",
        "--json",
        "--local",
        "--name",
        name,
      ],
      f,
    );
    return JSON.parse(text).worktree_path;
  }

  function mux(f, status = () => ({ state: "done" })) {
    let pane;
    let live = false;
    const driver = {
      id: "herdr",
      available: async () => true,
      find: async () => null,
      epoch: async () => "test",
      reportsState: () => true,
      isCurrent: async () => false,
      adopt: async () => null,
      async open(host, opts) {
        pane = opts.windows.flatMap((w) => w.panes).find((p) => p.agent);
        live = true;
        return "herdr:sample";
      },
      status: async () => status(),
      alive: async () => live,
      close: async () => {
        live = false;
      },
      send: async () => {},
      capture: async () => "screen",
    };
    let now = 0;
    return {
      driverFor: async () => driver,
      env: { ...f.env, HERDR_ENV: "1", HERDR_WORKSPACE_ID: "workspace" },
      clock: {
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
      },
      get pane() {
        return pane;
      },
    };
  }

  const launchOptions = (f) => ({
    name: "seat",
    cwd: f.cwd,
    brief: f.brief,
    harness: "codex",
    model: "requested",
    effort: "high",
    sheetModel: "sheet",
    sheetEffort: "medium",
    role: "feature",
    issue: "484",
    wait: false,
    mux: "herdr",
  });

  test("the pane CLI separates sheet and requested values and only warns for an omitted role", async (t) => {
    const f = fixture(t);
    const root = f.root();
    const deps = mux(f);
    const warnings = t.mock.method(console, "error", () => {});
    const output = t.mock.method(console, "log", () => {});
    const args = [
      "launch",
      "--brief",
      f.brief,
      "--cwd",
      f.cwd,
      "--harness",
      "codex",
      "--model",
      "override",
      "--effort",
      "high",
      "--sheet-model",
      "default",
      "--sheet-effort",
      "low",
      "--mux",
      "herdr",
      "--pr",
      "42",
      "--no-wait",
    ];
    assert.equal(
      await panes.main(
        [...args, "--name", "seat", "--role", "swarm workers"],
        deps,
      ),
      0,
    );
    assert.equal(JSON.parse(output.mock.calls[0].arguments[0]).launched, true);
    assert.equal(warnings.mock.callCount(), 0);
    const { PSTACK_AGENT_ID: id } = deps.pane.env;
    const row = ledger.readRun(root).agents.find((a) => a.agent_id === id);
    assert.deepEqual(
      [
        row.parent_id,
        row.role,
        row.pr_num,
        row.requested_model,
        row.requested_effort,
        row.sheet_model,
        row.sheet_effort,
      ],
      ["root", "swarm workers", 42, "override", "high", "default", "low"],
    );
    await panes.close("seat", {}, deps);
    assert.equal(await panes.main([...args, "--name", "again"], deps), 0);
    assert.equal(warnings.mock.callCount(), 1);
    assert.match(warnings.mock.calls[0].arguments[0], /--role/);
    assert.equal(
      ledger
        .readRun(root)
        .agents.find((a) => a.agent_id === deps.pane.env.PSTACK_AGENT_ID).role,
      null,
    );
    await panes.close("again", {}, deps);
  });

  test("a lane, pane and native child merge into each parent and root before the sandbox disappears", async (t) => {
    const f = fixture(t);
    const root = f.root();
    writeFileSync(
      join(f.cwd, ".lane.yaml"),
      "agent: 'codex -m lead -c model_reasoning_effort=high'\n",
    );
    const lane = addLane({
      ...f,
      env: { ...f.env, PSTACK_ROLE: "coordinators" },
    });
    const current = ledger.resolveCurrentRun({ cwd: lane, env: f.env });
    assert.equal(current.agentId, "ps-lane");
    assert.equal(current.parentId, root.agentId);
    const lead = ledger
      .readRun(root)
      .agents.find((a) => a.agent_id === current.agentId);
    assert.deepEqual(
      [
        lead.kind,
        lead.host,
        lead.lane,
        lead.worktree,
        lead.role,
        lead.coordinates,
        lead.requested_model,
        lead.requested_effort,
      ],
      ["lane", "local", "ps-lane", lane, "coordinators", 1, "lead", "high"],
    );
    const deps = mux(f);
    const opened = await panes.launch(
      { ...launchOptions(f), cwd: lane, access: "write" },
      deps,
    );
    const tree = opened.worktree;
    const pointer = ledger.resolveCurrentRun({ cwd: tree, env: f.env });
    const id = pointer.agentId;
    assert.equal(pointer.parentId, current.agentId);
    assert.deepEqual(
      {
        PSTACK_RUN: deps.pane.env.PSTACK_RUN,
        PSTACK_AGENT_ID: deps.pane.env.PSTACK_AGENT_ID,
        PSTACK_PARENT_ID: deps.pane.env.PSTACK_PARENT_ID,
        PSTACK_RUNS_DIR: deps.pane.env.PSTACK_RUNS_DIR,
      },
      {
        PSTACK_RUN: root.runId,
        PSTACK_AGENT_ID: id,
        PSTACK_PARENT_ID: current.agentId,
        PSTACK_RUNS_DIR: f.runsDir,
      },
    );
    const box = join(tree, ".pstack", "leaves");
    mkdirSync(box, { recursive: true });
    const log = join(opened.run, "transcript.jsonl");
    const timestamp = new Date().toISOString();
    const turn = (input_tokens) =>
      JSON.stringify({
        timestamp,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { last_token_usage: { input_tokens, output_tokens: 2 } },
        },
      }) + "\n";
    const event = (type, payload) =>
      JSON.stringify({ type, timestamp, payload }) + "\n";
    writeFileSync(
      log,
      event("turn_context", { model: "observed", effort: "low" }) +
        turn(10) +
        event("event_msg", {
          type: "collab_agent_spawn_end",
          new_thread_id: "child",
          prompt: "[review] Check",
        }),
    );
    mkdirSync(join(f.env.CODEX_HOME, "sessions"), { recursive: true });
    writeFileSync(join(f.env.CODEX_HOME, "sessions", "child.jsonl"), turn(7));
    // Simulate the same writer with access only to a private copy of its leaf.
    const sandbox = { ...pointer, runsDir: join(f.dir, "sandbox") };
    const drop = () =>
      renameSync(
        ledger.leafDbPath(root.runId, id, sandbox),
        join(box, id + ".sqlite"),
      );
    ledger.recordAgentStarted(
      { transcriptPath: log, sessionId: "pane-session" },
      sandbox,
    );
    drop();
    assert.equal(f.git("-C", tree, "status", "--porcelain"), "");
    assert.equal(laneMapStatus(tree), "keep");
    writeFileSync(join(opened.run, "result.md"), "ok");
    const done = await panes.waitFor("seat", {}, deps);
    assert.equal(done.verdict, "done");
    assert.equal(done.usage.own.input, 10);
    assert.equal(done.usage.subtree.input, 17);
    assert.equal(laneMapStatus(tree), "inherited");
    const [{ finished_at }] = dbRows(
      ledger.runDbPath(root.runId, f),
      "SELECT finished_at FROM agents WHERE kind='pane'",
    );
    assert(finished_at);
    appendFileSync(log, turn(4));
    ledger.recordError(
      { category: "tool", messagePreview: "last write" },
      sandbox,
    );
    drop();
    const extra = { ...sandbox, agentId: "sandbox-only" };
    ledger.recordAgentStarted({ kind: "subagent", parentId: id }, extra);
    ledger.recordUsageBucket({ model: "sandbox", input: 5, calls: 1 }, extra);
    renameSync(
      ledger.leafDbPath(root.runId, extra.agentId, extra),
      join(box, extra.agentId + ".sqlite"),
    );
    const closed = await panes.close("seat", {}, deps);
    assert.equal(closed.worktree.removed, true);
    assert(!existsSync(tree));
    assert(!existsSync(opened.run));
    for (const database of [
      ledger.agentDbPath(root.runId, id, f),
      ledger.agentDbPath(root.runId, current.agentId, f),
      ledger.agentDbPath(root.runId, root.agentId, f),
      ledger.runDbPath(root.runId, f),
    ]) {
      const [pane] = dbRows(database, "SELECT * FROM agents WHERE kind='pane'");
      assert.deepEqual(
        [
          pane.parent_id,
          pane.role,
          pane.issue_num,
          pane.requested_model,
          pane.requested_effort,
          pane.sheet_model,
          pane.sheet_effort,
          pane.actual_model,
          pane.actual_effort,
          pane.verdict,
          pane.finished_at,
        ],
        [
          current.agentId,
          "feature",
          484,
          "requested",
          "high",
          "sheet",
          "medium",
          "observed",
          "low",
          "done",
          finished_at,
        ],
      );
      assert.deepEqual(
        dbRows(database, "SELECT parent_id FROM agents WHERE agent_id='child'"),
        [{ parent_id: id }],
      );
      assert.deepEqual(
        dbRows(
          database,
          "SELECT sum(input_tokens) AS tokens FROM usage_buckets",
        ),
        [{ tokens: 26 }],
      );
      assert.deepEqual(dbRows(database, "SELECT message_preview FROM errors"), [
        { message_preview: "last write" },
      ]);
    }
  });

  test("audit holds undrained files and recognizes the drained pointer and empty directory", (t) => {
    const f = fixture(t);
    f.git("clone", "--bare", f.cwd, join(f.dir, "remote.git"));
    f.git("remote", "add", "origin", join(f.dir, "remote.git"));
    f.root();
    const tree = addLane(f);
    const box = join(tree, ".pstack", "leaves");
    mkdirSync(box);
    const bucket = () =>
      audit({ repo: f.cwd, transcripts: [], gh: () => "[]" })
        .trimEnd()
        .split("\n")
        .at(-1)
        .split("\t")[7];
    assert.equal(bucket(), "safe");
    writeFileSync(join(box, "one.sqlite-wal"), "pending");
    assert.equal(bucket(), "hold-ignored");
    rmSync(join(box, "one.sqlite-wal"));
    assert.equal(bucket(), "safe");
    rmSync(join(tree, ".pstack", "models.md"));
    assert.equal(laneMapStatus(tree), "inherited");
    writeFileSync(join(tree, ".pstack", "local.txt"), "manual");
    assert.equal(laneMapStatus(tree), "keep");
    if (process.platform !== "win32") {
      rmSync(join(tree, ".pstack", "local.txt"));
      rmSync(box, { recursive: true });
      symlinkSync(f.dir, box);
      assert.equal(laneMapStatus(tree), "keep");
    }
  });

  test("the T3 CLI records metadata without adding fields to delegate_task", (t) => {
    const f = fixture(t);
    const root = f.root();
    const args = [
      join(scripts, "t3-task.mjs"),
      "--name",
      "worker",
      "--harness",
      "codex",
      "--model",
      "model",
      "--effort",
      "high",
      "--brief",
      f.brief,
    ];
    const request = JSON.parse(
      command(
        process.execPath,
        [...args, "--role", "reviewer", "--pr", "45", "--issue", "23"],
        f,
      ),
    );
    const plain = JSON.parse(
      command(process.execPath, args, {
        ...f,
        env: { ...f.env, PSTACK_LEDGER: "off" },
      }),
    );
    assert.deepEqual(request, plain);
    const task = ledger.readRun(root).agents.find((a) => a.kind === "t3");
    assert.deepEqual(
      [
        task.agent_id,
        task.parent_id,
        task.role,
        task.pr_num,
        task.issue_num,
        task.requested_harness,
        task.requested_model,
        task.requested_effort,
      ],
      [
        request.clientRequestId,
        "root",
        "reviewer",
        45,
        23,
        "codex",
        "model",
        "high",
      ],
    );
    assert.equal(
      command(process.execPath, args, {
        ...f,
        env: { ...f.env, PSTACK_RUNS_DIR: f.brief },
      }),
      JSON.stringify(plain, null, 2) + "\n",
    );
  });

  test("an unavailable run directory cannot block a lane or pane launch or cleanup", async (t) => {
    const f = fixture(t);
    const root = f.root();
    f.env.PSTACK_RUNS_DIR = f.brief;
    const lane = addLane(f);
    assert.equal(laneMapStatus(lane), "inherited");
    const deps = mux(f);
    const opened = await panes.launch(
      { ...launchOptions(f), access: "write" },
      deps,
    );
    writeFileSync(join(opened.run, "result.md"), "done");
    const done = await panes.waitFor("seat", {}, deps);
    assert.equal(done.verdict, "done");
    assert(!("usage" in done));
    assert.equal((await panes.close("seat", {}, deps)).worktree.removed, true);
    assert.equal(ledger.readRun(root).agents.length, 1);
  });

  test("close without a prior wait finalizes a hookless pane and keeps unmerged drop-boxes", async (t) => {
    const f = fixture(t);
    const deps = mux(f);
    const opened = await panes.launch(
      { ...launchOptions(f), session: "kimi", access: "write" },
      deps,
    );
    const pointer = ledger.resolveCurrentRun({
      cwd: opened.worktree,
      env: f.env,
    });
    assert(pointer?.agentId);
    const box = join(opened.worktree, ".pstack", "leaves");
    mkdirSync(box);
    const foreign = ledger.startRun({
      runId: "other",
      rootAgentId: "writer",
      cwd: f.cwd,
      runsDir: f.runsDir,
      writePointer: false,
    });
    const copy = join(box, "writer.sqlite");
    renameSync(ledger.leafDbPath(foreign.runId, "writer", f), copy);
    const closed = await panes.close("seat", {}, deps);
    assert(closed.closed);
    assert(!closed.worktree.removed);
    assert(existsSync(copy));
    assert.deepEqual(
      dbRows(
        ledger.runDbPath(pointer.runId, pointer),
        "SELECT outcome FROM agents WHERE kind='pane'",
      ),
      [{ outcome: "closed" }],
    );
  });

  test("a pane that only timed out stays open, and its finish is the time of its latest result", async (t) => {
    const f = fixture(t);
    const root = f.root();
    let at = 0;
    let state = "working";
    const deps = mux(f, () => ({ state, changedAt: new Date(++at).toISOString() }));
    const opened = await panes.launch(launchOptions(f), deps);
    const pane = () => {
      const [row] = dbRows(ledger.runDbPath(root.runId, root), "SELECT outcome, verdict, finished_at FROM agents WHERE kind='pane'");
      return [row.outcome, row.verdict, row.finished_at];
    };
    const report = (when) => {
      const file = join(opened.run, "result.md");
      writeFileSync(file, "ok");
      utimesSync(file, new Date(when), new Date(when));
    };
    const read = async () => (await panes.waitFor("seat", { timeoutMs: 1 }, deps)).verdict;
    assert.equal(await read(), "timeout");
    assert.deepEqual(pane(), [null, null, null]);
    state = "done";
    const [first, second] = [60_000, 120_000].map((ms) => new Date(Date.now() + ms).toISOString());
    report(first);
    for (const again of [1, 2]) {
      assert.equal(await read(), "done", String(again));
      assert.deepEqual(pane(), ["done", "done", first]);
    }
    report(second);
    assert.equal(await read(), "done");
    assert.deepEqual(pane(), ["done", "done", second]);
    report(first);
    await read();
    await panes.close("seat", {}, deps);
    assert.deepEqual(pane(), ["done", "done", second]);
  });

  for (const verdict of ["error", "no_result", "timeout"]) {
    test(
      "the " + verdict + " verdict has nullable usage and survives close",
      async (t) => {
        const f = fixture(t);
        const root = f.root();
        let at = 0;
        const deps = mux(f, () => ({
          state:
            verdict === "timeout"
              ? "working"
              : verdict === "error"
                ? "error"
                : "done",
          changedAt: new Date(++at).toISOString(),
        }));
        await panes.launch(launchOptions(f), deps);
        const out = await panes.waitFor("seat", { timeoutMs: 1 }, deps);
        assert.equal(out.verdict, verdict);
        assert.equal(out.usage.own.input, null);
        assert.equal(out.usage.subtree.cacheWrite, null);
        await panes.close("seat", {}, deps);
        assert.deepEqual(
          dbRows(
            ledger.runDbPath(root.runId, root),
            "SELECT outcome,verdict FROM agents WHERE kind='pane'",
          ),
          // A timeout is no end, so the close is.
          verdict === "timeout" ? [{ outcome: "closed", verdict: "closed" }] : [{ outcome: verdict, verdict }],
        );
      },
    );
  }

  test("Pi, OpenCode and OMP subagent hooks never overwrite their parent or spawn orphan runs", (t) => {
    const f = fixture(t);
    const fakeBun = `globalThis.Bun = { YAML: { parse: () => ({ name: "x", description: "x" }) } };`;
    const code = `
      ${fakeBun}
      import { sessionHook } from ${JSON.stringify(pathToFileURL(join(plugin, "hooks/ledger-hook.mjs")).href)};
      import opencode from ${JSON.stringify(pathToFileURL(join(plugin, "opencode/index.js")).href)};
      import omp from ${JSON.stringify(pathToFileURL(join(plugin, "omp/index.mjs")).href)};
      const ocHooks = {};
      await opencode.setup({
        directory: ${JSON.stringify(f.cwd)},
        skill: { transform: async () => {}, list: async () => ({ data: [] }) },
        agent: { transform: async () => {} },
        session: {
          hook: async (name, fn) => { ocHooks[name] = fn; },
          get: async ({ sessionID }) =>
            sessionID === "oc-child" ? { id: sessionID, parentID: "oc-parent" } : { id: sessionID },
        },
      });
      await ocHooks.context({ sessionID: "oc-child", system: [] });
      let ompHandler;
      omp({ on: (name, fn) => { if (name === "before_agent_start") ompHandler = fn; } });
      ompHandler(
        { systemPrompt: [] },
        {
          cwd: ${JSON.stringify(f.cwd)},
          agent: { kind: "sub" },
          sessionManager: { getSessionId: () => "omp-child" },
        },
      );
      await sessionHook("pi")(
        {
          hookName: "session_start",
          cwd: ${JSON.stringify(f.cwd)},
          isSubagent: true,
          sessionManager: {
            getSessionId: () => "pi-orphan",
            getSessionFile: () => "/tmp/pi-orphan.jsonl",
          },
        },
        async () => {},
      );
    `;
    assert.equal(
      command(process.execPath, ["--input-type=module", "-e", code], f),
      "",
    );
    assert.equal(existsSync(f.runsDir) ? readdirSync(f.runsDir).length : 0, 0);

    const root = f.root();
    const tracked = `
      ${fakeBun}
      import { sessionHook } from ${JSON.stringify(pathToFileURL(join(plugin, "hooks/ledger-hook.mjs")).href)};
      import opencode from ${JSON.stringify(pathToFileURL(join(plugin, "opencode/index.js")).href)};
      import omp from ${JSON.stringify(pathToFileURL(join(plugin, "omp/index.mjs")).href)};
      const piHook = sessionHook("pi");
      await piHook(
        {
          hookName: "session_start",
          cwd: ${JSON.stringify(f.cwd)},
          isSubagent: false,
          sessionManager: {
            getSessionId: () => "pi-parent",
            getSessionFile: () => "/tmp/pi-parent.jsonl",
          },
        },
        async () => {},
      );
      await piHook(
        {
          hookName: "session_start",
          cwd: ${JSON.stringify(f.cwd)},
          isSubagent: true,
          sessionManager: {
            getSessionId: () => "pi-child",
            getSessionFile: () => "/tmp/pi-child.jsonl",
          },
        },
        async () => {},
      );
      const ocHooks = {};
      await opencode.setup({
        directory: ${JSON.stringify(f.cwd)},
        skill: { transform: async () => {}, list: async () => ({ data: [] }) },
        agent: { transform: async () => {} },
        session: {
          hook: async (name, fn) => { ocHooks[name] = fn; },
          get: async ({ sessionID }) => ({ id: sessionID, parentID: "pi-parent" }),
        },
      });
      await ocHooks.context({ sessionID: "oc-child", system: [] });
      let ompHandler;
      omp({ on: (name, fn) => { if (name === "before_agent_start") ompHandler = fn; } });
      ompHandler(
        { systemPrompt: [] },
        {
          cwd: ${JSON.stringify(f.cwd)},
          agent: { kind: "sub" },
          sessionManager: { getSessionId: () => "omp-child" },
        },
      );
      await new Promise((r) => setTimeout(r, 50));
    `;
    assert.equal(
      command(process.execPath, ["--input-type=module", "-e", tracked], f),
      "",
    );
    const byId = new Map(
      ledger.readRun(root).agents.map((row) => [row.agent_id, row]),
    );
    assert.equal(byId.get("root").session_id, "pi-parent");
    assert.equal(byId.get("root").transcript_path, "/tmp/pi-parent.jsonl");
    assert.equal(byId.get("pi-child").parent_id, "root");
    assert.equal(byId.get("pi-child").transcript_path, "/tmp/pi-child.jsonl");
    assert.equal(byId.get("oc-child").parent_id, "root");
    assert.equal(byId.get("omp-child").parent_id, "root");
  });

  test("auto-started sessions are discovered by panes, lanes and T3 tasks and reused on compact/resume", async (t) => {
    const f = fixture(t);
    session(f, { session_id: "lead-session" });
    session(f, { session_id: "lead-session" });
    const runIds = readdirSync(f.runsDir);
    assert.equal(runIds.length, 1);
    const [runId] = runIds;

    const deps = mux(f);
    const opened = await panes.launch(
      { ...launchOptions(f), session: "codex", access: "write" },
      deps,
    );
    assert.equal(deps.pane.env.PSTACK_RUN, runId);
    const lane = addLane(f, "auto-lane");
    assert.equal(
      ledger.resolveCurrentRun({ cwd: lane, env: f.env }).runId,
      runId,
    );
    const t3Out = JSON.parse(
      command(
        process.execPath,
        [
          join(scripts, "t3-task.mjs"),
          "--name",
          "t3-auto",
          "--harness",
          "codex",
          "--model",
          "model",
          "--effort",
          "high",
          "--brief",
          f.brief,
        ],
        f,
      ),
    );
    await panes.close("seat", {}, deps);
    assert.equal(readdirSync(f.runsDir).length, 1);
    const agents = ledger.readRun({ runId, runsDir: f.runsDir }).agents;
    const rootId = ledger.readRun({ runId, runsDir: f.runsDir }).runs[0]
      .root_agent_id;
    assert(
      agents.some(
        (a) => a.kind === "pane" && a.parent_id === rootId && a.finished_at,
      ),
    );
    assert(
      agents.some((a) => a.agent_id === "auto-lane" && a.parent_id === rootId),
    );
    assert(
      agents.some(
        (a) => a.agent_id === t3Out.clientRequestId && a.parent_id === rootId,
      ),
    );
  });

  test("a pane joins its lead's tackle run, not another session's run in the same checkout", async (t) => {
    const f = fixture(t);
    const start = (runId, harness, sessionId, minutesAgo, extra = {}) => {
      const startedAt = new Date(Date.now() - minutesAgo * 60_000).toISOString();
      const run = ledger.startRun({
        runId,
        runsDir: f.runsDir,
        cwd: f.dir,
        worktree: f.dir,
        workflowTag: "session-only",
        writePointer: false,
        startedAt,
        ...extra,
      });
      ledger.recordAgentStarted({ harness, sessionId, startedAt }, run);
      ledger.mergeUpward(run);
    };
    start("tackle-run", "claude", "lead", 30, { workflowTag: "tackle" });
    start("lead-chat", "claude", "lead", 5);
    start("stray", "agy", "other", 1, { worktree: f.cwd });
    for (const session of ["claude", undefined]) {
      const deps = mux(f);
      deps.env.CLAUDE_CODE_SESSION_ID = "lead";
      await panes.launch({ ...launchOptions(f), session }, deps);
      assert.equal(deps.pane.env.PSTACK_RUN, "tackle-run");
      await panes.close("seat", {}, deps);
    }
  });

  test("two hookless panes launched from one checkout share a single lazily started run", async (t) => {
    const f = fixture(t);
    const deps1 = mux(f);
    const deps2 = mux(f);
    await panes.launch(
      { ...launchOptions(f), name: "k1", session: "kimi" },
      deps1,
    );
    await panes.launch(
      { ...launchOptions(f), name: "k2", session: "kimi" },
      deps2,
    );
    assert.equal(readdirSync(f.runsDir).length, 1);
    assert.equal(deps1.pane.env.PSTACK_RUN, deps2.pane.env.PSTACK_RUN);
    await panes.close("k1", {}, deps1);
    await panes.close("k2", {}, deps2);
  });

  test("closing an in-place pane drains its own descendants without touching sibling drop-boxes", async (t) => {
    const f = fixture(t);
    const root = f.root();
    const depsA = mux(f);
    const depsB = mux(f);
    await panes.launch({ ...launchOptions(f), name: "pane-a" }, depsA);
    await panes.launch({ ...launchOptions(f), name: "pane-b" }, depsB);
    const idA = depsA.pane.env.PSTACK_AGENT_ID;
    const idB = depsB.pane.env.PSTACK_AGENT_ID;
    const childA = "nested-a-child";
    ledger.recordAgentStarted(
      { kind: "subagent", parentId: idA },
      { ...root, agentId: childA, parentId: idA, cwd: f.cwd },
    );
    const sandbox = { ...root, runsDir: join(f.dir, "sandbox") };
    const box = join(f.cwd, ".pstack", "leaves");
    mkdirSync(box, { recursive: true });
    ledger.recordAgentStarted(
      { kind: "subagent", parentId: idA },
      { ...sandbox, agentId: childA, parentId: idA, cwd: f.cwd },
    );
    ledger.recordError(
      { category: "tool", messagePreview: "nested-error" },
      { ...sandbox, agentId: childA, parentId: idA, cwd: f.cwd },
    );
    renameSync(
      ledger.leafDbPath(root.runId, childA, sandbox),
      join(box, childA + ".sqlite"),
    );
    ledger.recordAgentStarted(
      { kind: "pane", parentId: root.agentId },
      { ...sandbox, agentId: idB, parentId: root.agentId, cwd: f.cwd },
    );
    ledger.recordError(
      { category: "tool", messagePreview: "sibling-error" },
      { ...sandbox, agentId: idB, parentId: root.agentId, cwd: f.cwd },
    );
    renameSync(
      ledger.leafDbPath(root.runId, idB, sandbox),
      join(box, idB + ".sqlite"),
    );

    await panes.close("pane-a", {}, depsA);
    assert(!existsSync(join(box, childA + ".sqlite")));
    assert(existsSync(join(box, idB + ".sqlite")));
    assert.deepEqual(
      dbRows(
        ledger.runDbPath(root.runId, f),
        "SELECT message_preview FROM errors",
      ),
      [{ message_preview: "nested-error" }],
    );

    await panes.close("pane-b", {}, depsB);
    assert(!existsSync(join(box, idB + ".sqlite")));
    assert.deepEqual(
      dbRows(
        ledger.runDbPath(root.runId, f),
        "SELECT message_preview FROM errors ORDER BY message_preview",
      ),
      [
        { message_preview: "nested-error" },
        { message_preview: "sibling-error" },
      ],
    );
  });
}
