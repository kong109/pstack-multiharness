import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

if (process.versions.bun) {
  const { test } = await import("bun:test");
  test("tackle SQLite lifecycle and CLI under Node", () => {
    const result = spawnSync("node", ["--test", fileURLToPath(import.meta.url)], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }, 120000);
} else {
  const { test } = await import("node:test");
  const { DatabaseSync } = await import("node:sqlite");
  const { linkPullRequest } = await import("../plugins/pstack/skills/poteto-mode/scripts/ledger-github.mjs");
  const {
    readRun,
    recordAgentStarted,
    recordTackleRound,
    recordTackleRun,
    recoverRunFromLeaves,
    runDbPath,
    startRun,
    totals,
  } = await import("../plugins/pstack/skills/poteto-mode/scripts/ledger.mjs");

  const skill = fileURLToPath(new URL("../plugins/pstack/skills/tackle", import.meta.url));
  const script = join(skill, "scripts/tackle.mjs");
  const repo = "example-org/sample-app";
  const sha = (c) => c.repeat(40);
  const actOn = { category: "act-on", summary: "wrong edge", where: "src/a.rs:1" };
  const consider = { category: "consider", summary: "missing test for the empty case", where: "src/a.rs:2" };
  const handin = (round = 1, extra = {}) => ({
    round,
    pr: 101,
    url: `https://github.com/${repo}/pull/101`,
    branch: "tackle/demo/11",
    head: sha(String(round)),
    problem: "Chart freezes on resize",
    rootCause: "Stale size",
    solution: "Refresh the size",
    files: ["src/a.rs"],
    tests: ["resize during draw"],
    gate: "cargo test: 10 passed, 0 failed",
    mutants: ["m1", "m2", "m3"],
    ...extra,
  });
  const review = (round = 1, verdict = "PASS", findings = [], extra = {}) => ({
    round,
    head: sha(String(round)),
    baseSha: sha("0"),
    patchId: sha("9"),
    verdict,
    summary: "sum",
    findings,
    lanes: [{ name: "gates", result: "pass" }],
    ...extra,
  });
  const landing = (approvedAt = "2026-10-15T01:00:00Z", pr = 200) => ({
    pr,
    url: `https://github.com/${repo}/pull/${pr}`,
    head: sha("e"),
    approvedAt,
  });
  const final = (pr = 200) => ({
    pr,
    url: `https://github.com/${repo}/pull/${pr}`,
    commit: sha("f"),
    finishedAt: "2026-10-15T01:30:00Z",
  });
  const merge = (n = 11, pr = 101) => [
    "--merge-issue",
    String(n),
    "--pr",
    String(pr),
    "--url",
    `https://github.com/${repo}/pull/${pr}`,
    "--commit",
    sha("c"),
  ];

  function fixture(t) {
    const cwd = mkdtempSync(join(tmpdir(), "tackle-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const runsDir = join(cwd, "runs");
    const env = {
      ...process.env,
      HOME: cwd,
      USERPROFILE: cwd,
      PSTACK_RUNS_DIR: "",
      PSTACK_RUN: "",
      PSTACK_AGENT: "",
      PSTACK_AGENT_ID: "",
      CLAUDE_CODE_SESSION_ID: "",
      CLAUDE_CONFIG_DIR: "",
      CODEX_THREAD_ID: "",
      // Keep the GitHub sync signed out and offline.
      GH_TOKEN: "",
      GITHUB_TOKEN: "",
      GH_CONFIG_DIR: join(cwd, "gh"),
    };
    const run = (args, input = "") =>
      spawnSync(process.execPath, [script, ...args], { cwd, env, encoding: "utf8", input });
    const invoke = (args, input) => {
      const result = run(args, input);
      assert.equal(result.status, 0, result.stderr || result.error?.message);
      return args[0] === "render" ? result.stdout.trim() : JSON.parse(result.stdout);
    };
    const cli = (...args) => invoke([...args, "--runs-dir", runsDir]);
    const reject = (args, pattern, code = 1) => {
      const result = run([...args, "--runs-dir", runsDir]);
      assert.equal(result.status, code, result.stderr);
      assert.match(result.stderr, pattern);
      assert.doesNotMatch(result.stderr, /\n\s+at /);
    };

    function plan(runId = "demo", numbers = [11], extra = {}) {
      const spec = {
        repo,
        runId,
        base: "main",
        branch: `tackle/${runId}/base`,
        worktreeDir: join(cwd, "wt", runId),
        startedAt: "2026-10-14T15:02:00Z",
        issues: numbers.map((number) => ({
          number,
          title: `Issue ${number}`,
          url: `https://github.com/${repo}/issues/${number}`,
        })),
        noteworthy: [],
        ...extra,
      };
      const command = (name, ...args) => [name, "--run", runId, ...args];
      const write = (name, n, payload) => command(name, "--issue", String(n), "--json", JSON.stringify(payload));
      const init = () => cli(...command("init", "--json", JSON.stringify(spec)));
      const send = (h = handin(), n = 11) => cli(...write("handin", n, h));
      const verdict = (r = review(), n = 11) => cli(...write("review", n, r));
      const update = (...args) => cli(...command("update", ...args));
      const status = () => cli("status", runId);
      const render = (...args) => readFileSync(cli("render", runId, ...args), "utf8");
      const approve = (record = landing()) => {
        init();
        send();
        verdict();
        update(...merge());
        update("--landing-json", JSON.stringify(record));
      };
      return {
        scope: { runId, runsDir },
        dir: join(runsDir, runId),
        spec,
        command,
        write,
        init,
        send,
        verdict,
        update,
        status,
        render,
        approve,
      };
    }
    return { cwd, runsDir, env, cli, reject, invoke, plan };
  }

  test("init joins a run, owners hand in from their leaves, and the lander completes the verified PR", (t) => {
    const { cwd, runsDir, env, plan, cli, invoke } = fixture(t);
    const r = plan();
    const ctx = startRun({ ...r.scope, repo, rootAgentId: "root", cwd, workflowTag: "other", writePointer: false });
    recordAgentStarted({ agentId: "owner", parentId: "root", role: "writer", kind: "lane", issueNum: 11 }, ctx);
    const wt = r.spec.worktreeDir;
    const initial = invoke(["init", "--run", "demo", "--runs-dir", runsDir], JSON.stringify(r.spec));
    assert.deepEqual(initial, {
      outcome: "running",
      issue: 11,
      strikes: 0,
      next: "fix",
      round: 1,
      worktree: join(wt, "sa11-owner"),
      issues: [{ issue: 11, state: "open", rounds: 0, strikes: 0 }],
    });
    assert.deepEqual(r.init(), initial);
    assert.deepEqual(cli("status", r.dir), initial);
    env.PSTACK_RUN = "demo";
    env.PSTACK_AGENT_ID = "owner";
    const file = join(cwd, "input");
    writeFileSync(file, JSON.stringify(handin()));
    const waiting = cli(...r.command("handin", "--issue", "11", "--file", file));
    assert.equal(waiting.next, "verify");
    assert.deepEqual(waiting.lanes, {
      gates: join(wt, "sa11-gates"),
      live: join(wt, "sa11-live"),
      regression: join(wt, "sa11-regression"),
    });
    assert.deepEqual(r.send(), waiting);
    env.PSTACK_AGENT_ID = "root";
    const rework = r.verdict(review(1, "FAIL", [actOn]));
    assert.deepEqual([rework.next, rework.round, rework.strikes], ["rework", 2, 1]);
    const h = handin(2, { solution: "Recompute bounds", noteworthy: [{ kind: "follow-up", text: "Filed #77." }] });
    env.PSTACK_AGENT_ID = "owner";
    r.send(h);
    env.PSTACK_AGENT_ID = "root";
    const reviewUrl = `https://github.com/${repo}/pull/101#pullrequestreview-123`;
    const passing = review(2, "PASS+NOTES", [consider], { head: h.head.slice(0, 7), reviewUrl });
    assert.equal(r.verdict(passing).next, "merge");
    assert.equal(r.verdict(passing).next, "merge");
    assert.equal(r.update(...merge()).next, "land");

    const db = new DatabaseSync(runDbPath("demo", r.scope), { readOnly: true });
    try {
      assert.equal(db.prepare("PRAGMA user_version").get().user_version, 1);
      const row = db.prepare("SELECT * FROM tackle_runs").get();
      assert.equal(JSON.parse(row.issues_json)[0].merged.commit, sha("c"));
      assert.deepEqual(JSON.parse(row.noteworthy_json), []);
      assert.equal(db.prepare("SELECT count(*) n FROM tackle_rounds").get().n, 5);
      const syn = db.prepare("SELECT * FROM issue_synopses").get();
      assert.deepEqual(
        [syn.issue_num, syn.agent_id, syn.repo, syn.title, syn.source],
        [11, "owner", repo, "Issue 11", "tackle"],
      );
      assert.deepEqual(
        [syn.problem, syn.root_cause, syn.solution, JSON.parse(syn.files_json), JSON.parse(syn.tests_json), syn.gate],
        [h.problem, h.rootCause, h.solution, h.files, h.tests, h.gate],
      );
      assert.equal(db.prepare("SELECT count(*) n FROM pr_links").get().n, 2);
    } finally {
      db.close();
    }
    const snapshot = readRun(r.scope);
    assert.deepEqual(JSON.parse(snapshot.runs[0].workflow_tags), ["other", "tackle"]);
    assert.equal(snapshot.issue_synopses[0].solution, h.solution);
    assert.deepEqual(
      snapshot.pr_links.map((p) => [
        p.writer_agent_id,
        p.coordinator_agent_id,
        p.pr_num,
        p.issue_num,
        p.round,
        p.head_sha,
      ]),
      [
        ["owner", "root", 101, 11, 1, sha("1")],
        ["owner", "root", 101, 11, 2, sha("2")],
      ],
    );
    assert.equal(totals(r.scope).prs, 1);
    assert.equal(totals({ ...r.scope, agentId: "owner" }).unlinkedPrs, 0);

    const approved = r.update("--landing-json", JSON.stringify(landing()));
    assert.deepEqual(
      [approved.outcome, approved.next, approved.pr, approved.head],
      ["approved", "await-lander", 200, sha("e")],
    );
    const pending = r.render();
    assert.match(pending, /1 issue verified and approved to land on main/);
    assert.match(pending, /waits its turn in the lander's queue/);
    assert.ok(pending.includes(`<dt>Landing PR</dt><dd><a href="${landing().url}"`));
    assert.equal(cli("claim", repo, "one").claimed, true);
    assert.equal(cli("queue", repo).next, "land");
    r.update("--final-json", JSON.stringify(final()));
    assert.deepEqual(cli("queue", repo), { next: "idle", queue: [] });
    assert.equal(cli("release", repo, "one").released, true);
    recoverRunFromLeaves(r.scope);
    assert.deepEqual(r.status(), {
      outcome: "merged",
      next: "done",
      issues: [{ issue: 11, state: "merged", rounds: 2, strikes: 1 }],
    });
    assert.equal(totals(r.scope).prs, 2);
    assert.equal(readRun(r.scope).pr_links.at(-1).kind, "landing");
    assert.equal(cli("render", "demo"), join(r.dir, "presentation.html"));
    const html = r.render();
    assert.doesNotMatch(html, /^<!doctype/);
    assert.ok(
      html.includes(
        "Every issue passed pstack verification, was approved by the reviewer account, and landed through one PR.",
      ),
    );
    assert.ok(html.includes(`<a href="${reviewUrl}" target="_blank" rel="noopener">PR review</a>`));
    assert.doesNotMatch(html, /approved as [a-z0-9-]+/i);
    assert.doesNotMatch(html, /(?<!#)\b[a-z]{4,}\d{2,}\b/i);
    const standalone = join(cwd, "deck.html");
    assert.equal(cli("render", r.dir, "--standalone", "--out", standalone), standalone);
    assert.match(readFileSync(standalone, "utf8"), /^<!doctype html>/);
    assert.ok(!existsSync(join(cwd, ".agents", "tackle")));
    assert.ok(!existsSync(join(cwd, ".pstack")));
    assert.deepEqual(
      readdirSync(runsDir, { recursive: true }).filter((name) => name.endsWith(".json")),
      [],
    );
  });

  const claudeLog = (file, id, timestamp = "2099-01-01T00:00:00Z") => {
    mkdirSync(join(file, ".."), { recursive: true });
    appendFileSync(
      file,
      JSON.stringify({
        type: "assistant",
        timestamp,
        message: {
          id,
          role: "assistant",
          model: "claude-opus-5-6",
          content: [],
          usage: { input_tokens: 3, output_tokens: 5, cache_read_input_tokens: 7, cache_creation_input_tokens: 2 },
        },
      }) + "\n",
    );
  };

  test("a tackle run records its lead, the lead's subagents, PR outcomes and its own end", (t) => {
    const { cwd, env, plan } = fixture(t);
    const session = "0b0e6f0e-lead";
    const project = join(cwd, ".claude", "projects", "-launched-elsewhere");
    claudeLog(join(project, session + ".jsonl"), "m0", "2001-01-01T00:00:00Z");
    claudeLog(join(project, session + ".jsonl"), "m1");
    claudeLog(join(project, session, "subagents", "agent-before.jsonl"), "m3", "2001-01-01T00:00:00Z");
    claudeLog(join(project, session, "subagents", "agent-helper.jsonl"), "m2");
    env.CLAUDE_CODE_SESSION_ID = session;
    if (process.platform !== "win32") {
      const bin = join(cwd, "bin");
      mkdirSync(bin);
      const pullRequest = {
        title: "Fix",
        state: "MERGED",
        baseRefName: "main",
        createdAt: "2026-10-14T16:00:00Z",
        mergedAt: "2026-10-14T17:00:00Z",
        closedAt: "2026-10-14T17:00:00Z",
        commits: { nodes: [] },
        timelineItems: { nodes: [], pageInfo: { hasNextPage: false } },
      };
      const reply = JSON.stringify({ data: { repository: { pullRequest } } });
      writeFileSync(join(bin, "gh"), `#!/bin/sh\ncat <<'JSON'\n${reply}\nJSON\n`, { mode: 0o755 });
      env.PATH = bin + ":" + env.PATH;
    }
    const r = plan();
    r.approve();
    const open = readRun(r.scope);
    const root = open.agents.find((a) => a.kind === "root");
    assert.deepEqual([root.actual_harness, root.session_id], ["claude", session]);
    // The landing PR is already merged on GitHub, so the sync ends the run there.
    // The lander's later report below moves the end.
    const windows = process.platform === "win32";
    assert.equal(open.runs[0].ended_at, windows ? null : "2026-10-14T17:00:00Z");
    assert.deepEqual(open.agents.filter((a) => a.kind === "subagent").map((a) => a.agent_id), ["helper"]);
    assert.equal(totals(r.scope).own.output, 5);
    assert.equal(totals(r.scope).subtree.output, 10);
    if (process.platform !== "win32") assert.equal(totals(r.scope).mergedPrs, 2);
    rmSync(join(r.scope.runsDir, r.scope.runId, "leaves", "helper.sqlite"));
    r.update("--final-json", JSON.stringify(final()));
    r.update("--final-json", JSON.stringify(final()));
    const db = new DatabaseSync(join(r.scope.runsDir, r.scope.runId, "run.sqlite"), { readOnly: true });
    try {
      assert.ok(db.prepare("SELECT ended_at FROM runs").get().ended_at);
    } finally {
      db.close();
    }
    const [done] = readRun(r.scope).runs;
    assert.equal(Date.parse(done.ended_at), Date.parse(final().finishedAt));
    assert.equal(done.status, "completed");
    assert.equal(totals(r.scope).subtree.output, 10);
  });

  test("an unknown lead is reported, and rerunning init with flags fills it in", (t) => {
    const { cwd, runsDir, env, plan, cli, reject } = fixture(t);
    env.CLAUDE_CODE_SESSION_ID = "one";
    env.CODEX_THREAD_ID = "two";
    const r = plan();
    const args = r.command("init", "--json", JSON.stringify(r.spec));
    const first = spawnSync(process.execPath, [script, ...args, "--runs-dir", runsDir], { cwd, env, encoding: "utf8" });
    assert.equal(first.status, 0);
    assert.match(first.stderr, /lead session unknown/);
    const root = () => readRun(r.scope).agents.find((a) => a.kind === "root");
    assert.equal(root().session_id, null);
    reject([...args, "--harness", "nope"], /unknown harness/);
    env.CODEX_THREAD_ID = "";
    cli(...args, "--harness", "codex");
    assert.equal(root().session_id, null);
    cli(...args, "--harness", "codex", "--session", "three");
    assert.deepEqual([root().actual_harness, root().session_id], ["codex", "three"]);
  });

  test("a run that started without its lead learns it at the lead's next transition, never from an owner or the lander", (t) => {
    const { env, plan } = fixture(t);
    const learned = (runId, act) => {
      const r = plan(runId);
      env.CLAUDE_CODE_SESSION_ID = "";
      r.init();
      act(r);
      return readRun(r.scope).agents.find((a) => a.kind === "root").session_id;
    };
    const as = (session, ...acts) => {
      env.CLAUDE_CODE_SESSION_ID = session;
      for (const act of acts) act();
    };
    assert.equal(learned("owner", (r) => as("owner", r.send)), null);
    assert.equal(learned("lead", (r) => { r.send(); as("lead", r.verdict); }), "lead");
    const landed = (r) => {
      r.send();
      r.verdict();
      r.update(...merge());
      r.update("--landing-json", JSON.stringify(landing()));
      as("lander", () => r.update("--final-json", JSON.stringify(final())));
    };
    assert.equal(learned("landed", landed), null);
  });

  test("finishing tackle leaves a joined session's run open", (t) => {
    const { cwd, plan } = fixture(t);
    const r = plan();
    startRun({ ...r.scope, repo, rootAgentId: "root", cwd, workflowTag: "session-only", writePointer: false });
    r.approve();
    r.update("--final-json", JSON.stringify(final()));
    assert.equal(readRun(r.scope).runs[0].ended_at, null);
  });

  test("default Run DB, project ID override and existing worktree paths survive resume", (t) => {
    const { cwd, env, plan, invoke, cli } = fixture(t);
    const r = plan("paths", [115], { repo: "org/ZovaChart" });
    const wt = r.spec.worktreeDir;
    const { runId, ...spec } = r.spec;
    const init = ["init", "--run", runId, "--json", JSON.stringify(spec)];
    assert.equal(invoke(init).worktree, join(wt, "zc115-owner"));
    const defaultDir = join(cwd, ".agents", "pstack", "runs");
    assert.ok(existsSync(join(defaultDir, runId, "run.sqlite")));
    assert.equal(invoke(["status", runId]).worktree, join(wt, "zc115-owner"));
    mkdirSync(join(wt, "115"), { recursive: true });
    mkdirSync(join(wt, "live"));
    invoke(r.write("handin", 115, handin()));
    const state = invoke(["status", runId]);
    assert.equal(state.worktree, join(wt, "115"));
    assert.equal(state.lanes.live, join(wt, "live"));
    assert.equal(state.lanes.gates, join(wt, "zc115-gates"));
    env.PSTACK_RUNS_DIR = defaultDir;
    const other = plan("override", [11], { projectId: "x2" });
    other.init();
    assert.equal(other.status().worktree, join(other.spec.worktreeDir, "x211-owner"));
    assert.deepEqual(JSON.parse(readRun(other.scope).tackle_runs[0].issues_json), other.spec.issues);
    assert.deepEqual(cli("queue", repo), { next: "idle", queue: [] });
    assert.ok(!existsSync(join(cwd, ".agents", "tackle")));
  });

  test("rejects bad specs before creating a run, invalid usage, and retired directories", (t) => {
    const { cwd, runsDir, plan, reject } = fixture(t);
    const r = plan();
    for (const [bad, pattern] of [
      [{ runId: "other" }, /runId/],
      [{ repo: "invalid" }, /owner\/name/],
      [{ projectId: "../" }, /projectId/],
      [{ projectId: "AA" }, /projectId/],
      [{ issues: [] }, /"issues" is empty/],
      [{ issues: [...r.spec.issues, ...r.spec.issues] }, /duplicate issue/],
      [{ worktreeDir: "wt/relative" }, /"worktreeDir" must be an absolute path/],
      [{ startedAt: "last night" }, /"startedAt" must be an ISO date/],
      [{ issues: [{ ...r.spec.issues[0], merged: final() }] }, /start with open issues/],
      [{ issues: [{ ...r.spec.issues[0], resets: [99] }] }, /start with open issues/],
      [{ issues: [{ ...r.spec.issues[0], resets: "oops" }] }, /"resets" must be an array/],
      [{ landing: landing(), abort: { issue: 11, reason: "x" } }, /"landing" and "abort" are both set/],
    ])
      reject(r.command("init", "--json", JSON.stringify({ ...r.spec, ...bad })), pattern);
    reject(r.command("init", "--json", "{"), /not valid JSON/);
    reject(r.command("init", "--json", "{}", "--file", "x"), /choose/);
    reject(["bogus"], /usage/, 2);
    reject(["claim", repo], /usage/, 2);
    reject(["handin", "--run", "abc"], /usage/, 2);
    reject(["status", "unknown"], /no tackle record/);
    assert.ok(!existsSync(runsDir));
    writeFileSync(join(cwd, "run.json"), JSON.stringify(r.spec));
    for (const cmd of ["status", "render"]) reject([cmd, cwd], /legacy JSON runs are retired/);
    assert.ok(!existsSync(join(cwd, "presentation.html")));
  });

  test("rejects gaps, out-of-order starts, unverified merges, and transitions that skip a verdict", (t) => {
    const { plan, reject } = fixture(t);
    const r = plan("order", [11, 12]);
    r.init();
    reject(r.write("handin", 11, handin(2)), /handin 1: missing/);
    reject(r.write("handin", 11, handin(1, { rootCause: "" })), /"rootCause" must be a non-empty string/);
    reject(r.write("handin", 11, handin(1, { noteworthy: [{ kind: "gossip", text: "x" }] })), /"kind" must be one of/);
    reject(r.write("handin", 12, handin()), /#12 has started although #11/);
    reject(r.write("handin", 99, handin()), /unknown issue/);
    reject(r.write("review", 11, review()), /no hand-in/);
    reject(r.command("update", ...merge()), /passing verdict/);
    reject(
      r.command("update", "--landing-json", JSON.stringify(landing())),
      /"landing" is set although #11 has not merged/,
    );
    reject(r.command("update", "--json", '{"issues":[]}'), /invalid patch field/);
    assert.deepEqual(readRun(r.scope).tackle_rounds, []);
    assert.equal(totals(r.scope).prs, 0);
    r.send();
    reject(r.write("handin", 11, handin(1, { head: sha("f") })), /already recorded/);
    reject(r.write("handin", 11, handin(2)), /round 1 is awaiting-verdict/);
    assert.equal(r.status().next, "verify");
    r.verdict();
    reject(r.write("handin", 11, handin(2)), /round 1 is passed/);
    reject(r.command("update", ...merge(11, 102)), /passing verdict/);
    const second = r.update(...merge());
    assert.deepEqual([second.next, second.issue], ["fix", 12]);
    assert.equal(r.send(handin(1, { pr: 102 }), 12).lanes.gates, join(r.spec.worktreeDir, "sa11-gates"));
  });

  test("validates every verdict and the reviewed SHA before committing a review", (t) => {
    const { plan, reject } = fixture(t);
    const r = plan();
    r.init();
    r.send();
    const failLane = { lanes: [{ name: "live", result: "fail" }] };
    for (const [bad, pattern] of [
      [review(1, "PASS+NOTES", [actOn]), /is PASS\+NOTES despite an act-on finding/],
      [review(1, "PASS", [], failLane), /is PASS despite an act-on finding or failed lane/],
      [review(1, "PASS", [consider]), /that verdict is PASS\+NOTES/],
      [review(1, "PASS+NOTES"), /PASS\+NOTES with no findings/],
      [review(1, "FAIL", [consider]), /is FAIL with no act-on finding/],
      [{ ...review(), patchId: "" }, /"patchId" must be a non-empty string/],
      [{ ...review(), head: sha("b") }, /not the handed-in head/],
      [{ ...review(), head: "111111" }, /not the handed-in head/],
      [review(1, "OK"), /"verdict" must be one of/],
      [review(1, "FAIL", [{ category: "other", summary: "x" }]), /"category" must be one of/],
      [{ ...review(), lanes: [{ name: "live", result: "blocked" }] }, /"result" must be pass or fail/],
    ])
      reject(r.write("review", 11, bad), pattern);
    assert.equal(readRun(r.scope).tackle_rounds.length, 1);
    assert.equal(r.verdict(review(1, "FAIL", [], failLane)).next, "rework");
  });

  test("init records which run launched it, from the environment or the worktree's pointer", (t) => {
    const { cwd, env, plan } = fixture(t);
    const init = (id, extra) => {
      const r = plan(id, [11], extra);
      r.init();
      r.init();
      assert.equal(r.status().next, "fix");
      const meta = readRun(r.scope).tackle_rounds.find((row) => row.kind === "meta");
      return meta && [meta.issue_num, meta.round, JSON.parse(meta.payload_json)];
    };
    const link = (runId, agentId) => ({ runId, agentId });
    assert.equal(init("alone"), undefined);
    Object.assign(env, { PSTACK_RUN: "wave", PSTACK_AGENT_ID: "sa11-a" });
    assert.deepEqual(init("by-env"), [0, 0, { launcher: link("wave", "sa11-a") }]);
    assert.deepEqual(init("with-id", { projectId: "x2" }), [0, 0, { projectId: "x2", launcher: link("wave", "sa11-a") }]);
    mkdirSync(join(cwd, ".pstack"));
    writeFileSync(join(cwd, ".pstack/run.json"), JSON.stringify({ v: 1, runId: "wave-2", agentId: "sa11-b" }));
    env.PSTACK_RUN = "by-pointer";
    assert.deepEqual(init("by-pointer"), [0, 0, { launcher: link("wave-2", "sa11-b") }]);
    env.PSTACK_RUN = "";
    assert.equal(init("wave-2"), undefined);
  });

  test("each transition leaves one dated row, and a repeated command neither adds nor moves one", (t) => {
    const { runsDir, plan } = fixture(t);
    const r = plan("dated", [11, 12]);
    const kinds = ["merge", "abort", "reset", "block", "unblock"];
    const rows = () => readRun(r.scope).tackle_rounds.filter((row) => kinds.includes(row.kind))
      .sort((a, b) => a.ts.localeCompare(b.ts));
    const twice = (...args) => {
      const start = new Date().toISOString();
      r.update(...args);
      const first = rows();
      r.update(...args);
      assert.deepEqual(rows(), first);
      const { ts, issue_num, round, kind, payload_json } = first.at(-1);
      assert.ok(ts >= start && ts <= new Date().toISOString(), `${kind} ${ts}`);
      return [first.length, kind, issue_num, round, JSON.parse(payload_json)];
    };
    const merged = (pr) => ({ pr, url: `https://github.com/${repo}/pull/${pr}`, commit: sha("c") });
    r.init();
    r.send();
    r.verdict();
    assert.deepEqual(twice(...merge()), [1, "merge", 11, 1, merged(101)]);
    for (const k of [1, 2, 3]) {
      r.send(handin(k, { pr: 102 }), 12);
      r.verdict(review(k, "FAIL", [actOn]), 12);
    }
    assert.deepEqual(twice("--abort-issue", "12", "--reason", "stuck"), [2, "abort", 12, 3, { reason: "stuck" }]);
    const stopped = rows().at(-1).ts;
    r.update("--abort-issue", "12", "--reason", "needs a human");
    assert.deepEqual([rows().at(-1).ts, JSON.parse(rows().at(-1).payload_json).reason], [stopped, "needs a human"]);
    assert.deepEqual(twice("--reset-issue", "12", "--round", "3"), [3, "reset", 12, 3, {}]);
    r.send(handin(4, { pr: 102 }), 12);
    r.verdict(review(4), 12);
    assert.deepEqual(twice(...merge(12, 102)), [4, "merge", 12, 4, merged(102)]);
    r.update("--landing-json", JSON.stringify(landing()));
    assert.deepEqual(twice("--block-landing", "CI"), [5, "block", 0, 1, { reason: "CI" }]);
    const blocked = rows().at(-1).ts;
    r.update("--block-landing", "CI is red");
    assert.deepEqual([rows().length, rows().at(-1).ts, rows().at(-1).payload_json], [5, blocked, '{"reason":"CI is red"}']);
    assert.deepEqual(twice("--unblock-landing"), [6, "unblock", 0, 1, {}]);
    assert.deepEqual(twice("--block-landing", "again"), [7, "block", 0, 2, { reason: "again" }]);
    assert.deepEqual(twice("--unblock-landing"), [8, "unblock", 0, 2, {}]);
    recoverRunFromLeaves(r.scope);
    assert.equal(rows().length, 8);

    // A lane that switches to this version in the middle of a block has no row for it.
    const old = plan("older");
    old.approve({ ...landing(), blocked: { reason: "CI" } });
    const file = join(runsDir, "older");
    for (const db of [join(file, "run.sqlite"), ...readdirSync(join(file, "leaves")).filter((n) => n.endsWith(".sqlite")).map((n) => join(file, "leaves", n))]) {
      const open = new DatabaseSync(db);
      open.exec("DELETE FROM tackle_rounds WHERE kind = 'block'");
      open.close();
    }
    const last = () => readRun(old.scope).tackle_rounds.filter((row) => row.issue_num === 0).map((row) => [row.kind, row.round]);
    old.update("--unblock-landing");
    assert.deepEqual(last(), [["unblock", 1]]);
    old.update("--block-landing", "again");
    assert.deepEqual(last().sort(), [["block", 2], ["unblock", 1]]);
  });

  test("three strikes stop the run, abort renders all evidence, and reset survives recovery", (t) => {
    const { plan, reject } = fixture(t);
    const r = plan("abort", [11, 12, 13]);
    r.init();
    r.update("--noteworthy-json", JSON.stringify([{ kind: "decision", text: "Kept the <legacy> path. See #40." }]));
    r.send(handin(1, { noteworthy: [{ kind: "follow-up", text: "Filed #77." }] }));
    r.verdict(review(1, "PASS+NOTES", [consider], { lanes: [{ name: "live <ui>", result: "pass" }] }));
    r.update(...merge());
    for (const k of [1, 2, 3]) {
      r.send(handin(k, { pr: 102 }), 12);
      const step = r.verdict(review(k, "FAIL", [actOn]), 12);
      assert.equal(step.next, k === 3 ? "abort" : "rework");
    }
    const stopped = r.status();
    assert.match(stopped.reason, /3 rounds in a row/);
    reject(r.write("handin", 12, handin(4)), /stopped/);
    const result = r.update("--abort-issue", "12", "--reason", stopped.reason);
    assert.deepEqual([result.outcome, result.next, result.issue], ["aborted", "stopped", 12]);
    const html = r.render();
    assert.match(html, /<title>sample-app issues #11 #12 #13<\/title>/);
    assert.match(html, /Stopped at #12/);
    assert.match(html, /Why the run stopped at #12/);
    assert.ok(html.includes(`still on disk at <code>${join(r.spec.worktreeDir, "sa12-owner")}</code>`));
    assert.match(html, /Kept the &lt;legacy&gt; path/);
    assert.ok(html.includes(`href="https://github.com/${repo}/issues/40"`));
    assert.match(html, /Filed <a [^>]*issues\/77/);
    assert.match(html, /Deferred findings/);
    assert.match(html, /missing test for the empty case/);
    assert.match(html, /PASS\+NOTES/);
    assert.match(html, /live &lt;ui&gt;/);
    assert.match(html, /Act on<\/span> <span>wrong edge/);
    assert.match(html, /Not started/);
    assert.equal((html.match(/class="slide"/g) ?? []).length, 6);
    reject(r.command("update", "--reset-issue", "12", "--round", "2"), /last round/);
    r.update("--reset-issue", "12", "--round", "3");
    recoverRunFromLeaves(r.scope);
    const resumed = r.status();
    assert.deepEqual([resumed.next, resumed.round, resumed.strikes], ["rework", 4, 0]);
    assert.equal(r.send(handin(4, { pr: 102 }), 12).next, "verify");
    assert.equal(r.verdict(review(4, "FAIL", [actOn]), 12).strikes, 1);
  });

  test("a blocked round counts as a strike and needsHuman stops immediately", (t) => {
    const { plan, reject } = fixture(t);
    const r = plan();
    r.init();
    const first = r.send({ round: 1, blocked: { reason: "flaky env" } });
    assert.deepEqual([first.next, first.strikes], ["rework", 1]);
    reject(r.write("review", 11, review()), /blocked/);
    const second = r.send({ round: 2, blocked: { reason: "needs a product call", needsHuman: true } });
    assert.equal(second.next, "abort");
    assert.match(second.reason, /product call/);
    assert.deepEqual(readRun(r.scope).pr_links, []);
    assert.equal(r.update("--reset-issue", "11", "--round", "2").strikes, 0);
    assert.equal(r.send(handin(3)).next, "verify");
    assert.equal(totals(r.scope).unlinkedPrs, 0);
    assert.equal(readRun(r.scope).pr_links[0].round, 1);
  });

  test("queue filters by repository, respects approval order and ties, and stops at a blocked head", (t) => {
    const { plan, cli, reject, runsDir } = fixture(t);
    const queue = () => cli("queue", repo);
    const late = plan("run-02");
    const tied = plan("run-01");
    const early = plan("run-03");
    late.approve(landing("2026-10-15T03:00:00Z", 202));
    tied.approve(landing("2026-10-15T03:00:00Z", 201));
    early.approve(landing("2026-10-15T01:00:00Z", 203));
    plan("busy").init();
    plan("other", [11], { repo: "org/other" }).approve(landing("2026-10-14T01:00:00Z"));
    mkdirSync(join(runsDir, "not-a-run"));
    const q = queue();
    assert.deepEqual(
      q.queue.map((e) => e.runId),
      ["run-03", "run-01", "run-02"],
    );
    assert.deepEqual(
      [q.next, q.runDir, q.pr, q.worktree],
      ["land", early.dir, 203, join(early.spec.worktreeDir, "sapr203-land")],
    );
    reject(early.command("update", "--final-json", JSON.stringify(final(201))), /match/);
    early.update("--final-json", JSON.stringify(final(203)));
    assert.equal(queue().runId, "run-01");
    const reason = "CI red on the merge of main";
    const block = tied.update("--block-landing", reason);
    assert.deepEqual([block.next, block.reason], ["await-human", reason]);
    const stopped = queue();
    assert.deepEqual([stopped.next, stopped.runId, stopped.reason], ["stopped", "run-01", reason]);
    reject(tied.command("update", "--final-json", JSON.stringify(final(201))), /unblocked/);
    tied.update("--unblock-landing");
    assert.equal(queue().next, "land");
    tied.update("--final-json", JSON.stringify(final(201)));
    late.update("--json", JSON.stringify({ final: final(202) }));
    assert.deepEqual(queue(), { next: "idle", queue: [] });
  });

  test("rejects conflicting and malformed landing updates without changing state", (t) => {
    const { plan, reject } = fixture(t);
    const r = plan();
    r.init();
    r.send();
    r.verdict();
    r.update(...merge());
    reject(
      r.command("update", "--landing-json", JSON.stringify(landing("last night"))),
      /"landing.approvedAt" must be an ISO date/,
    );
    reject(
      r.command("update", "--landing-json", JSON.stringify({ ...landing(), head: "" })),
      /"head" must be a non-empty string/,
    );
    reject(
      r.command("update", "--json", JSON.stringify({ landing: landing(), abort: { issue: 11, reason: "x" } })),
      /"landing" and "abort" are both set/,
    );
    reject(r.command("update", "--block-landing", "problem"), /pending landing/);
    reject(r.command("update", "--final-json", JSON.stringify(final())), /approved landing PR/);
    assert.equal(r.status().next, "land");
    r.update("--json", JSON.stringify({ landing: landing(), noteworthy: [{ kind: "risk", text: "Watch CI." }] }));
    reject(r.command("update", "--landing-json", JSON.stringify({ ...landing(), head: sha("b") })), /cannot replace/);
    assert.equal(r.status().head, sha("e"));
    assert.match(r.render(), /Watch CI/);
  });

  test("queue reports invalid pending runs, skips other repos and unfinished work, and validates live leaves", (t) => {
    const { plan, cli } = fixture(t);
    const good = plan("good");
    good.approve();
    for (const name of ["busy", "broken", "unrelated"]) {
      const otherRepo = name === "unrelated" ? "org/other" : repo;
      const run = plan(name, [11], { repo: otherRepo });
      run.init();
      const ctx = { ...run.scope, agentId: "late-writer" };
      if (name === "busy") {
        recordTackleRound({ issueNum: 11, round: 1, kind: "handin", payload: { round: 1 } }, ctx);
      } else {
        recordTackleRun({ repo: otherRepo, landing: { ...landing(), head: "" } }, ctx);
      }
      if (name === "busy") assert.equal(cli("queue", repo).next, "land");
    }
    const q = cli("queue", repo);
    assert.equal(q.next, "fix-invalid");
    assert.deepEqual(
      q.invalid.map((i) => i.runDir),
      [plan("broken").dir],
    );
    assert.match(q.invalid[0].error, /"head" must be a non-empty string/);
    assert.deepEqual(
      q.queue.map((i) => i.runId),
      ["good"],
    );
  });

  test("simultaneous landers produce one holder per repo, with checked, repeatable release", async (t) => {
    const { cwd, env, runsDir, cli, reject } = fixture(t);
    const contenders = Array.from({ length: 6 }, (_, i) => `lander-${i}`);
    const results = await Promise.allSettled(
      contenders.map((id, i) =>
        promisify(execFile)(
          process.execPath,
          [script, "claim", i % 2 ? repo.toUpperCase() : repo, id, "--runs-dir", runsDir],
          { cwd, env, encoding: "utf8" },
        ),
      ),
    );
    const wins = results.filter((r) => r.status === "fulfilled");
    assert.equal(wins.length, 1, JSON.stringify(results));
    const { by } = JSON.parse(wins[0].value.stdout);
    assert.ok(contenders.includes(by));
    for (const result of results.filter((r) => r.status === "rejected")) {
      assert.equal(result.reason.code, 1);
      assert.ok(result.reason.stderr.includes(`held by ${by}`), result.reason.stderr);
    }
    assert.ok(existsSync(join(runsDir, "_tackle-queue.sqlite")));
    assert.equal(cli("claim", repo, by).claimed, true);
    assert.equal(cli("claim", "org/other", "other").claimed, true);
    reject(["release", repo, "other"], new RegExp(`held by ${by}, not other`));
    reject(["claim", repo, "other"], new RegExp(`held by ${by}`));
    assert.equal(cli("release", repo, by).released, true);
    assert.equal(cli("release", repo, by).released, false);
    assert.equal(cli("claim", repo, "other").claimed, true);
  });

  test("unavailable node:sqlite fails cleanly without writing state", (t) => {
    const { cwd, env } = fixture(t);
    for (const args of [
      ["init", "--run", "missing", "--json", "{}"],
      ["claim", repo, "lander"],
    ]) {
      const result = spawnSync(process.execPath, ["--no-experimental-sqlite", script, ...args], {
        cwd,
        env,
        encoding: "utf8",
      });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /node:sqlite unavailable/);
      assert.doesNotMatch(result.stderr, /ERR_UNKNOWN_BUILTIN_MODULE|\n\s+at /);
      assert.equal(result.stdout, "");
      assert.deepEqual(readdirSync(cwd), []);
    }
  });

  test("skill files have LF endings and contain no private accounts, home paths, or obsolete state instructions", () => {
    const files = readdirSync(skill, { withFileTypes: true, recursive: true }).filter((entry) => entry.isFile());
    assert.ok(files.length >= 4);
    for (const file of files) {
      const text = readFileSync(join(file.parentPath, file.name), "utf8");
      assert.doesNotMatch(text, /\r/);
      assert.doesNotMatch(text, /(?<!#)\b[a-z]{4,}\d{2,}\b/i);
      assert.doesNotMatch(text, /(?:^|[\s"'`(])(?:[A-Z]:[\\/]|\/Users\/|\/home\/)/);
      assert.doesNotMatch(text, /workrex/i);
      assert.doesNotMatch(text, /(?:~|\$HOME)\/\.agents\/skills\/tackle/);
      if (file.name.endsWith(".md"))
        assert.doesNotMatch(
          text,
          /\.agents\/tackle|run\.json|handin-.*\.json|review-.*\.json|decisions\.tsv|lander\.lock/,
        );
    }
  });

  test("operator and owner instructions cover accounts, built-in commands, cleanup, and forensic export", () => {
    const guide = readFileSync(join(skill, "SKILL.md"), "utf8");
    for (const phrase of [
      "github.author",
      "github.reviewer",
      "<skill>/scripts/tackle.mjs",
      "lane worktrees --prune --lanes",
      "pstack:poteto-agent",
      "/pstack-monitor --export",
      "--runs-dir",
    ])
      assert.ok(guide.includes(phrase), phrase);
    const briefs = readFileSync(join(skill, "briefs.md"), "utf8");
    for (const phrase of [
      "<author>",
      "<reviewer>",
      "<skill>/formats.md",
      "show-me-your-work/scripts/log.sh",
      "handin --run",
    ])
      assert.ok(briefs.includes(phrase), phrase);
  });

  test("provisional watcher links are enriched on handin and landing, corrupt unrelated DBs do not stall queue, and cross-agent re-block + duplicate retries succeed", (t) => {
    const { env, runsDir, plan, cli } = fixture(t);
    const r = plan("enrich");
    r.init();
    // Simulate watch-pr calling link --if-unlinked before handin 1.
    linkPullRequest({ ...r.scope, repo, prNum: 101, ifUnlinked: true });
    const provisional = readRun(r.scope).pr_links.find((l) => l.pr_num === 101);
    assert.equal(provisional.kind, "direct");
    assert.equal(provisional.issue_num, null);

    // Owner submits handin 1 and replacement agent with no leaf retries identically.
    r.send(handin(1, { pr: 101, head: sha("a") }));
    const enriched = readRun(r.scope).pr_links.find((l) => l.pr_num === 101 && l.round === 1);
    assert.equal(enriched.kind, "issue");
    assert.equal(enriched.issue_num, 11);
    assert.equal(enriched.branch, "tackle/demo/11");
    assert.equal(enriched.head_sha, sha("a"));
    assert.equal(enriched.writer_agent_id, provisional.writer_agent_id);

    const retryEnv = { ...env, PSTACK_RUNS_DIR: runsDir, PSTACK_AGENT_ID: "replacement-owner" };
    const retried = execFileSync(process.execPath, [script, ...r.write("handin", 11, handin(1, { pr: 101, head: sha("a") }))], {
      env: retryEnv,
      encoding: "utf8",
    });
    assert.equal(JSON.parse(retried).next, "verify");

    r.verdict(review(1, "PASS", [], { head: sha("a") }));
    r.update(...merge(11, 101));

    // Simulate watch-pr linking landing PR #200 before --landing-json.
    linkPullRequest({ ...r.scope, repo, prNum: 200, ifUnlinked: true });
    r.update("--landing-json", JSON.stringify(landing()));
    const landLink = readRun(r.scope).pr_links.find((l) => l.pr_num === 200 && l.round === 1);
    assert.equal(landLink.kind, "landing");
    assert.equal(landLink.head_sha, sha("e"));
    assert.equal(landLink.branch, r.spec.branch);

    // Two agents: lander blocks with X, coordinator unblocks, lander re-blocks with same X.
    const asAgent = (agentId, ...args) =>
      JSON.parse(
        execFileSync(process.execPath, [script, ...r.command("update", ...args)], {
          env: { ...env, PSTACK_RUNS_DIR: runsDir, PSTACK_AGENT_ID: agentId },
          encoding: "utf8",
        }),
      );
    assert.equal(asAgent("lander-a", "--block-landing", "CI red").next, "await-human");
    // Resubmitting --landing-json must preserve existing blocked reason.
    assert.equal(asAgent("coord-a", "--landing-json", JSON.stringify(landing())).next, "await-human");
    assert.equal(asAgent("coord-a", "--unblock-landing").next, "await-lander");
    assert.equal(asAgent("lander-a", "--block-landing", "CI red").next, "await-human");

    // Corrupt zero-byte unrelated run.sqlite under runsDir must not poison queue.
    const corruptDir = join(runsDir, "corrupt-other");
    mkdirSync(corruptDir, { recursive: true });
    writeFileSync(join(corruptDir, "run.sqlite"), "");
    const q = cli("queue", repo);
    assert.equal(q.next, "stopped");
    assert.equal(q.runId, "enrich");
  });
}
