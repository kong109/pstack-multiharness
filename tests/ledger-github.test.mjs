import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

if (process.versions.bun) {
  const { test } = await import("bun:test");
  test("GitHub ledger library, SQLite cache and CLIs under Node", () => {
    const result = spawnSync("node", ["--test", fileURLToPath(import.meta.url)], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }, 60000);
} else {
  const { test } = await import("node:test");
  const { DatabaseSync } = await import("node:sqlite");
  const scripts = new URL("../plugins/pstack/skills/poteto-mode/scripts/", import.meta.url);
  const script = fileURLToPath(new URL("ledger-github.mjs", scripts));
  const { linkPullRequest, syncPullRequests, pullRequestTotals } = await import(new URL("ledger-github.mjs", scripts));
  const {
    startRun, recordAgentStarted, recordAgentFinished, recordUsageBucket, readRun, totals, runDbPath, leafDbPath, record,
    applyDelta, exportDelta,
  } = await import(new URL("ledger.mjs", scripts));
  const { evaluateFlake, formatMarker } = await import(new URL("flake.mjs", scripts));
  const repo = "org/demo";
  const at = (minute) => new Date(Date.UTC(2026, 9, 1, 0, minute)).toISOString();
  const merged = { title: "Fix it", state: "MERGED", openedAt: at(1), mergedAt: at(9), closedAt: at(9) };
  const emptyEnv = { ...process.env, PSTACK_RUN: "", PSTACK_AGENT_ID: "", PSTACK_AGENT: "", PSTACK_RUNS_DIR: "" };

  function start(t, overrides = {}) {
    const cwd = mkdtempSync(join(tmpdir(), "pstack-pr-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const ctx = startRun({
      runId: "test", rootAgentId: "root", startedAt: at(0), model: "lead", effort: "high",
      repo, runsDir: join(cwd, "runs"), worktree: cwd, ...overrides,
    });
    return { ...ctx, cwd, env: emptyEnv };
  }

  function cli(ctx, args, env = emptyEnv) {
    return execFileSync(process.execPath, [script, ...args], { cwd: ctx.cwd, env, encoding: "utf8" });
  }

  function sync(ctx, pr, more = {}) {
    return syncPullRequests({ ...ctx, fetchPr: () => pr, fetchFlakes: () => [], now: () => at(30), ...more });
  }

  function cached(ctx) {
    const db = new DatabaseSync(runDbPath(ctx.runId, ctx), { readOnly: true });
    try {
      return db.prepare("SELECT * FROM pr_outcomes ORDER BY pr_num").all();
    } finally {
      db.close();
    }
  }

  test("a gate failure and changes requested before merge count once and replay in time order", async (t) => {
    const ctx = start(t);
    const link = linkPullRequest({ ...ctx, prNum: 1 });
    assert.equal(link.writer_agent_id, "root");
    assert.equal(link.coordinator_agent_id, "root");
    await sync(ctx, {
      ...merged,
      gates: [
        { check: "unit", headSha: "old", conclusion: "FAILURE", ts: at(2) },
        { check: "unit", headSha: "new", conclusion: "success", ts: at(4) },
      ],
      reviews: [
        { state: "CHANGES_REQUESTED", ts: at(3), headSha: "old" },
        { state: "APPROVED", ts: at(5), headSha: "new" },
      ],
      queue: [{ kind: "queued", ts: at(6) }],
    });
    const [row] = cached(ctx);
    assert.equal(row.title, merged.title);
    assert.equal(row.fetched_at, at(30));
    assert.equal(row.closed_at, at(9));
    assert.deepEqual(JSON.parse(row.timeline_json).map((event) => [event.kind, event.ts]), [
      ["opened", at(1)], ["gate_failed", at(2)], ["review_changes_requested", at(3)],
      ["gate_passed", at(4)], ["review_approved", at(5)], ["queued", at(6)], ["merged", at(9)],
    ]);
    assert.deepEqual(JSON.parse(row.failure_causes_json), [
      { kind: "gate", ts: at(2), check: "unit", headSha: "old", reason: "unknown" },
      { kind: "review", ts: at(3), headSha: "old", reason: "unknown" },
    ]);
    const result = totals(ctx);
    assert.equal(result.failedPrs, 1);
    assert.equal(result.mergedPrs, 1);
    assert.deepEqual(result.failures, { gate: 1, review: 1, queue: 0, flaky: 0 });
    assert.deepEqual(result.firstPass, { n: 1, passed: 0 });
  });

  test("a superseded cancelled gate is neither a pass nor a failure", async (t) => {
    const ctx = start(t);
    linkPullRequest({ ...ctx, prNum: 2 });
    await sync(ctx, {
      ...merged,
      gates: [
        { name: "suite", headSha: "first", conclusion: "cancelled", startedAt: at(2), ts: at(3) },
        { name: "suite", headSha: "next", conclusion: "SUCCESS", startedAt: at(3), ts: at(4) },
      ],
    });
    const [row] = cached(ctx);
    assert.equal(row.gate_failed, 0);
    assert.equal(row.failure_causes_json, "[]");
    const tl = JSON.parse(row.timeline_json);
    assert.deepEqual(tl.map((e) => e.kind), ["opened", "gate_cancelled", "gate_passed", "merged"]);
    assert.equal(tl[1].startedAt, at(2));
    assert.equal(tl[2].startedAt, at(3));
    assert.deepEqual(totals(ctx).firstPass, { n: 1, passed: 1 });
  });

  test("in-progress gates and baseBranch round-trip and clear once the gate completes", async (t) => {
    const ctx = start(t);
    linkPullRequest({ ...ctx, prNum: 9 });
    await sync(ctx, {
      title: "Live PR",
      state: "OPEN",
      baseBranch: "tackle/perf/base",
      openedAt: at(1),
      gates: [{ name: "Windows gate", headSha: "abc", status: "IN_PROGRESS", startedAt: at(2) }],
      reviews: [{ state: "DISMISSED", ts: at(3), headSha: "abc" }],
      queue: [],
    });
    let [row] = cached(ctx);
    let tl = JSON.parse(row.timeline_json);
    assert.equal(tl.find((e) => e.kind === "opened").baseBranch, "tackle/perf/base");
    assert.equal(tl.some((e) => e.kind === "gate_running" && e.ts === at(2)), true);
    assert.equal(tl.some((e) => e.kind === "review_dismissed"), true);
    assert.equal(row.gate_failed, 0);
    assert.equal(row.review_failed, 0);

    await sync(ctx, {
      title: "Live PR",
      state: "MERGED",
      baseBranch: "tackle/perf/base",
      openedAt: at(1),
      mergedAt: at(8),
      closedAt: at(8),
      gates: [{ name: "Windows gate", headSha: "abc", status: "COMPLETED", conclusion: "SUCCESS", startedAt: at(2), completedAt: at(6) }],
      reviews: [{ state: "DISMISSED", ts: at(3), headSha: "abc" }],
      queue: [{ kind: "queued", ts: at(6) }],
    });
    [row] = cached(ctx);
    tl = JSON.parse(row.timeline_json);
    assert.equal(tl.some((e) => e.kind === "gate_running"), false);
    const passed = tl.find((e) => e.kind === "gate_passed");
    assert.equal(passed.startedAt, at(2));
    assert.equal(passed.ts, at(6));
    assert.equal(tl.some((e) => e.kind === "queued"), true);

    // Merged PRs and QUEUED-only checks must not store stale gate_running entries.
    linkPullRequest({ ...ctx, prNum: 10 });
    await sync(ctx, {
      title: "Already merged with optional running check",
      state: "MERGED",
      baseBranch: "main",
      openedAt: at(1),
      mergedAt: at(5),
      closedAt: at(5),
      gates: [{ name: "optional-check", headSha: "m1", status: "IN_PROGRESS", startedAt: at(4) }],
      reviews: [],
      queue: [],
    });
    const mergedRow = cached(ctx).find((r) => r.pr_num === 10);
    assert.equal(JSON.parse(mergedRow.timeline_json).some((e) => e.kind === "gate_running"), false);
  });

  test("first writer and nearest coordinator keep attribution across fixes and all four groupings", async (t) => {
    const ctx = start(t);
    const agents = [
      ["coord", "root", "coordinator", "supervisor", 100],
      ["middle", "coord", "helper", "helper", 200],
      ["writer", "middle", "feature", "one", 10],
      ["child", "writer", "review", "other", 3],
      ["fix", "coord", "fix", "two", 5],
      ["reviewer", "coord", "reviewer", "other", 7],
      ["unrelated", "coord", "reviewer", "other", 300],
    ];
    for (const [agentId, parentId, role, model, input] of agents) {
      recordAgentStarted({
        agentId, parentId, model, effort: "high", role, coordinates: agentId === "coord",
        kind: agentId === "writer" ? "lane" : "pane",
        issueNum: agentId === "writer" ? 5 : null,
        prNum: ["child", "reviewer"].includes(agentId) ? 9 : null,
      }, ctx);
      recordUsageBucket({ agentId, model, effort: "high", input, output: 1, cacheRead: 2, cacheWrite: 0 }, ctx);
    }
    const first = JSON.parse(cli(ctx, ["link", "--repo", repo, "--issue", "5", "--pr", "9", "--head", "abc"]));
    assert.equal(first.writer_agent_id, "writer");
    assert.equal(first.coordinator_agent_id, "coord");
    assert.equal(first.kind, "issue");
    const fix = linkPullRequest({ ...ctx, prNum: 9, writerAgentId: "fix", headSha: "def" });
    assert.equal(fix.round, 2);
    assert.equal(fix.issue_num, 5);
    assert.throws(() => linkPullRequest({ ...ctx, prNum: 9, writerAgentId: "fix", round: 1 }));
    assert.deepEqual(readRun(ctx).pr_links.map((row) => row.writer_agent_id), ["writer", "fix"]);
    await sync(ctx, merged);
    for (const [by, field, expected] of [
      ["writer", "model", "one"], ["coordinator", "model", "supervisor"],
      ["role", "role", "feature"], ["model", "model", "one"],
    ]) {
      const summary = JSON.parse(cli(ctx, ["totals", "--by", by, "--json"]));
      const group = summary.groups.find((g) => g[field] === expected);
      if (field === "model") assert.equal(group.effort, "high");
      assert.deepEqual(group.firstPass, { passed: 0, n: 1 });
      assert.equal(group.mergedPrs, 1);
      assert.equal(group.agents, 1);
      assert.equal(group.tokens.input, by === "coordinator" ? 100 : 10);
      assert.deepEqual(group.tokensPerMergedPr, { input: 25, output: 4, cacheRead: 8, cacheWrite: 0 });
      assert.equal(group.medianTimeToMergeMs, 480000);
      assert.equal(summary.groups.find((g) => g.model === "two")?.prs ?? 0, 0);
    }
  });

  test("closed and merged outcomes are cached, open PRs refresh once per sync and retain earlier failure history", async (t) => {
    const ctx = start(t);
    for (const prNum of [1, 2, 3, 3]) linkPullRequest({ ...ctx, prNum });
    const seen = [];
    let round = 1;
    const fetchPr = async (ref) => {
      assert.equal(ref.repo, repo);
      seen.push(ref.prNum);
      if (ref.prNum === 1) return merged;
      if (ref.prNum === 2) return { state: "CLOSED", openedAt: at(1), closedAt: at(7) };
      if (round === 3) return merged;
      return { state: "OPEN", openedAt: at(1), gates: [{ check: "build", conclusion: "TIMED_OUT", ts: at(2) }] };
    };
    for (; round <= 3; round++) await sync(ctx, null, { fetchPr });
    assert.deepEqual(seen, [1, 2, 3, 3, 3]);
    assert.deepEqual(JSON.parse(cli(ctx, ["sync", "--json"])), { runId: "test", cached: 3, fetched: 0, unlinkedPrs: 0 });
    const rows = cached(ctx);
    assert.deepEqual(rows.map((r) => r.state), ["MERGED", "CLOSED", "MERGED"]);
    assert.equal(JSON.parse(rows[1].timeline_json).at(-1).kind, "closed");
    assert.deepEqual(JSON.parse(rows[2].timeline_json).map((e) => e.kind), ["opened", "gate_failed", "merged"]);
    assert.equal(JSON.parse(rows[2].failure_causes_json).length, 1);
    assert.equal(rows[2].gate_failed, 1);
  });

  test("an interrupted sync leaves completed PRs in run.sqlite and retries only the missing PR", async (t) => {
    const ctx = start(t);
    for (const prNum of [1, 2]) linkPullRequest({ ...ctx, prNum });
    await assert.rejects(sync(ctx, null, {
      fetchPr({ prNum }) {
        if (prNum === 2) throw new Error("offline");
        return merged;
      },
    }), /offline/);
    assert.deepEqual(cached(ctx).map((pr) => pr.pr_num), [1]);
    const result = await sync(ctx, null, {
      fetchPr({ prNum }) {
        assert.equal(prNum, 2);
        return { ...merged, mergedAt: at(5) };
      },
    });
    assert.equal(result.cached, 1);
    assert.equal(cached(ctx).length, 2);
    const summary = await pullRequestTotals(ctx);
    assert.equal(summary.medianTimeToMergeMs, 360000);
    assert.deepEqual(summary.tokensPerMergedPr, { input: null, output: null, cacheRead: null, cacheWrite: null });
  });

  test("a trusted flake occurrence matches only its failed job and attempt, including a separate queue drop", async (t) => {
    const ctx = start(t);
    linkPullRequest({ ...ctx, prNum: 7 });
    const runUrl = "https://github.com/org/demo/actions/runs/100";
    const dropUrl = "https://github.com/org/demo/actions/runs/200";
    const issue = evaluateFlake({
      number: 55, state: "OPEN", authorAssociation: "OWNER",
      body: formatMarker({ v: 1, type: "test", test: "testFoo" }),
      comments: [
        ["100", "88", "pr-ci", "MEMBER"], ["100", "89", "pr-ci", "NONE"],
        ["200", null, "queue-drop", "OWNER"],
      ].map(([run, job, kind, authorAssociation]) => ({
        authorAssociation, createdAt: at(8),
        body: formatMarker({ v: 1, type: "occurrence", repo, run, attempt: 2, pr: 7, job, kind, at: at(7),
          url: job ? runUrl + "/job/" + job : dropUrl }),
      })),
    });
    const gate = { ts: at(2), headSha: "a", conclusion: "FAILURE" };
    await sync(ctx, {
      ...merged,
      gates: [
        { ...gate, check: "test", url: runUrl + "/job/88", attempt: 2 },
        { ...gate, check: "lint", url: runUrl + "/job/89", attempt: 2 },
        { ...gate, check: "build", url: runUrl + "/attempts/1/job/88" },
      ],
      queue: [
        { kind: "queued", ts: at(3) },
        { kind: "queue_dropped", ts: at(6), reason: "CI", runs: [dropUrl] },
        { kind: "queued", ts: at(8) },
      ],
    }, { fetchFlakes: async () => [issue] });
    const [row] = cached(ctx);
    const causes = JSON.parse(row.failure_causes_json);
    assert.deepEqual(causes.map(({ kind, reason, flakeIssue }) => [kind, reason, flakeIssue]), [
      ["gate", "flaky", "org/demo#55"], ["gate", "unknown", undefined], ["gate", "unknown", undefined],
      ["queue", "flaky", "org/demo#55"],
    ]);
    assert.equal(row.flaky_failed, 1);
    assert.equal(row.queue_failed, 1);
    assert.equal(row.review_failed, 0);
    assert.deepEqual(totals(ctx).failures, { gate: 1, review: 0, queue: 1, flaky: 1 });
    assert.equal(totals(ctx).failedPrs, 1);
  });

  test("the text and JSON samples omit percentages up to nine, then report a rate at ten", async (t) => {
    const ctx = start(t);
    for (let prNum = 1; prNum < 10; prNum++) linkPullRequest({ ...ctx, prNum });
    await sync(ctx, merged);
    const small = cli(ctx, ["totals", "--by", "model"]);
    assert.match(small, /lead high\t.*first pass 9\/9/);
    assert.doesNotMatch(small, /%/);
    assert.match(small, /do not rank models/);
    assert.deepEqual((await pullRequestTotals({ ...ctx, by: "writer" })).groups[0].firstPass, { passed: 9, n: 9 });
    linkPullRequest({ ...ctx, prNum: 10 });
    await sync(ctx, { state: "CLOSED", openedAt: at(2), closedAt: at(4) });
    const large = cli(ctx, ["totals", "--sync", "--by", "writer"]);
    assert.match(large, /lead high\t.*first pass 9\/10 \(90\.0%\)/);
    assert.deepEqual(totals(ctx).firstPass, { passed: 9, n: 10, percentage: 90 });
    recordAgentStarted({ agentId: "other", model: "lead", effort: "low" }, ctx);
    linkPullRequest({ ...ctx, prNum: 11, writerAgentId: "other" });
    await sync(ctx, merged);
    const groups = cli(ctx, ["totals", "--by", "model"]).split("\n");
    assert.match(groups.find((line) => line.startsWith("lead high")), /90\.0%/);
    const low = groups.find((line) => line.startsWith("lead low"));
    assert.match(low, /first pass 1\/1/);
    assert.doesNotMatch(low, /%/);
  });

  test("discovery counts only distinct unlinked PRs in the run window and can later fill in a link", async (t) => {
    const ctx = start(t);
    linkPullRequest({ ...ctx, prNum: 1 });
    recordAgentFinished({ finishedAt: at(12) }, ctx);
    const repoPrs = [[1, 2], [2, 2], [2, 2], [3, 10], [4, -1], [5, 14]].map(([number, minute]) => ({
      number, state: "MERGED", createdAt: at(minute),
    }));
    for (let pass = 0; pass < 2; pass++) {
      const result = await sync(ctx, merged, { repoPrs });
      assert.equal(result.unlinkedPrs, 2);
      assert.equal(totals(ctx).unlinkedPrs, 2);
    }
    const output = cli(ctx, ["totals", "--by", "coordinator"]);
    assert.match(output, /2 unlinked PRs \(not recorded\)/);
    assert.match(output, /not recorded\t.*2 PRs/);
    assert.equal(readRun(ctx).pr_links.length, 1);
    linkPullRequest({ ...ctx, prNum: 2 });
    assert.equal((await sync(ctx, merged)).fetched, 1);
    assert.equal(totals(ctx).unlinkedPrs, 1);
    assert.equal(totals(ctx).mergedPrs, 2);
  });

  function stubGh(ctx, program) {
    writeFileSync(join(ctx.cwd, "gh"), `#!${process.execPath}\n${program}\n`, { mode: 0o755 });
    return { ...emptyEnv, PATH: ctx.cwd + delimiter + process.env.PATH };
  }

  test("sync and totals --sync read paginated GitHub history, flake.mjs and queue runs without writing to GitHub", (t) => {
    const ctx = start(t);
    linkPullRequest({ ...ctx, prNum: 7 });
    recordAgentFinished({ finishedAt: at(10) }, ctx);
    const issue = {
      number: 88, state: "CLOSED", authorAssociation: "MEMBER",
      body: formatMarker({ v: 1, type: "test", test: "widget" }),
      comments: { pageInfo: { hasNextPage: false }, nodes: [{
        authorAssociation: "OWNER", createdAt: at(3),
        body: formatMarker({ v: 1, type: "occurrence", kind: "pr-ci", repo, run: 9, attempt: 1, job: "90", at: at(2) }),
      }] },
    };
    const gate = { name: "suite", conclusion: "FAILURE", completedAt: at(2),
      detailsUrl: "https://github.com/org/demo/actions/runs/9/job/90" };
    const items = [
      { __typename: "PullRequestCommit", commit: { oid: "old", statusCheckRollup: {
        contexts: { nodes: [gate], pageInfo: { hasNextPage: true, endCursor: "checks" } },
      } } },
      { __typename: "PullRequestReview", state: "APPROVED", submittedAt: at(4), commit: { oid: "old" } },
      { __typename: "AddedToMergeQueueEvent", createdAt: at(5) },
      { __typename: "RemovedFromMergeQueueEvent", reason: "CI", createdAt: at(6) },
      { __typename: "AddedToMergeQueueEvent", createdAt: at(7) },
      { __typename: "RemovedFromMergeQueueEvent", reason: "MERGED", createdAt: at(9) },
    ];
    const env = stubGh(ctx, `
      const args = process.argv.slice(2);
      const query = args.find(a => a.startsWith("query=query"));
      if (args[0] !== "api" || args.includes("--method") || args.includes("-X") || query?.includes("mutation")) process.exit(1);
      if (args[1].startsWith("repos/org/demo/actions/runs?")) {
        console.log(JSON.stringify({ workflow_runs: [] }));
        process.exit(0);
      }
      if (args[1] !== "graphql" || !query) process.exit(1);
      const page = (nodes, endCursor) => ({ nodes, pageInfo: { hasNextPage: !!endCursor, endCursor } });
      const facts = { ...${JSON.stringify(merged)}, createdAt: "${at(1)}", baseRefName: "main" };
      const items = ${JSON.stringify(items)};
      let repository;
      if (query.includes("LedgerPr")) {
        const timelineItems = args.includes("after=more") ? page(items.slice(1)) : page(items.slice(0, 1), "more");
        repository = { pullRequest: { ...facts, timelineItems } };
      } else if (query.includes("LedgerChecks") && args.includes("after=checks")) {
        const contexts = page([{ context: "build", state: "SUCCESS", createdAt: "${at(3)}" }]);
        repository = { object: { statusCheckRollup: { contexts } } };
      } else if (query.includes("LedgerOpenings")) {
        repository = { pullRequests: page([{ number: 99, createdAt: "${at(4)}" }]) };
      } else if (query.includes("issues(") && args.includes("label=flake")) {
        repository = { issues: page([${JSON.stringify(issue)}]) };
      } else process.exit(1);
      console.log(JSON.stringify({ data: { repository } }));
    `);
    const stats = JSON.parse(cli(ctx, ["totals", "--sync", "--discover", "--json"], env));
    assert.equal(stats.unlinkedPrs, 1);
    assert.equal(stats.failedPrs, 1);
    assert.deepEqual(stats.failures, { gate: 1, queue: 1, review: 0, flaky: 1 });
    const [row] = cached(ctx);
    assert.deepEqual(JSON.parse(row.timeline_json).map(({ kind }) => kind), [
      "opened", "gate_failed", "gate_passed", "review_approved", "queued", "queue_dropped", "queued", "merged",
    ]);
    assert.deepEqual(JSON.parse(row.failure_causes_json).map((c) => [c.kind, c.reason, c.flakeIssue]), [
      ["gate", "flaky", "org/demo#88"], ["queue", "unknown", undefined],
    ]);
  });

  test("watch-pr and pr-landing link once, respect run boundaries, and stay silent without SQLite", async (t) => {
    const ctx = start(t);
    const nested = join(ctx.cwd, "src");
    mkdirSync(nested);
    recordAgentStarted({ agentId: "worker", issueNum: 72, kind: "lane", worktree: nested }, ctx);
    const marker = join(ctx.cwd, "finished");
    writeFileSync(join(ctx.cwd, "node"), `#!/bin/sh
"${process.execPath}" $DISABLE_SQLITE "$@"
printf . >> "${marker}"
`, { mode: 0o755 });
    const facts = { ...merged, isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
      reviewDecision: "APPROVED", headRefOid: "abc1234", baseRefName: "main", headRefName: "fix", baseRef: null };
    const env = stubGh(ctx, `console.log(JSON.stringify({ data: { repository: { pullRequest: ${JSON.stringify(facts)} } } }));`);
    const count = () => existsSync(marker) ? readFileSync(marker, "utf8").length : 0;
    async function waitForChild(n) {
      for (let i = 0; i < 200 && count() < n; i++) await delay(25);
      assert.equal(count(), n);
    }
    function watch(pr, extra = {}) {
      const result = spawnSync("bun", [
        join(dirname(script), "watch-pr/watch-pr"), "--owner", "org", "--repo", "demo", "--pr", String(pr),
        "--head", "abc1234", "--status-only", "--max-query-errors", "1",
      ], { cwd: nested, env: { ...env, XDG_CACHE_HOME: join(ctx.cwd, "cache"), ...extra }, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr + result.stdout);
      assert.equal(result.stderr, "");
      assert.equal(JSON.parse(result.stdout).kind, "STATUS");
    }
    watch(5);
    await waitForChild(1);
    const [first] = readRun(ctx).pr_links;
    assert.equal(first.kind, "direct");
    assert.equal(first.coordinator_agent_id, "root");
    assert.equal(first.head_sha, "abc1234");
    const status = execFileSync(process.execPath, [join(dirname(script), "pr-landing.mjs"), "wait", "org/demo#5"],
      { cwd: nested, encoding: "utf8", env });
    assert.equal(status, "MERGED org/demo#5\n");
    await waitForChild(2);
    assert.deepEqual(readRun(ctx).pr_links, [first]);
    mkdirSync(join(nested, ".git"));
    watch(6);
    watch(7, { PSTACK_RUN: ctx.runId, PSTACK_RUNS_DIR: ctx.runsDir });
    await waitForChild(3);
    watch(8, { PSTACK_RUN: ctx.runId, PSTACK_RUNS_DIR: ctx.runsDir, DISABLE_SQLITE: "--no-experimental-sqlite" });
    await waitForChild(4);
    assert.deepEqual(readRun(ctx).pr_links.map((p) => [p.pr_num, p.writer_agent_id, p.kind, p.issue_num]),
      [[5, "root", "direct", null], [7, "worker", "issue", 72]]);
  });

  test("auto-links skip reviewers, stay idempotent for the same writer, preserve root fix rounds, and update coordinator on provisional replacement", async (t) => {
    const ctx = start(t);
    recordAgentStarted({ agentId: "lead", parentId: "root", kind: "lane", role: "coordinators", coordinates: 1 }, ctx);
    recordAgentStarted({ agentId: "rev", parentId: "lead", kind: "pane", role: "thermos reviewers" }, ctx);
    recordAgentStarted({ agentId: "writer", parentId: "lead", kind: "lane", role: "feature", issueNum: 91 }, ctx);
    recordAgentStarted({ agentId: "fixer", parentId: "root", kind: "pane", role: "bug-fix" }, ctx);
    // Reviewer watching a PR never hijacks round 1.
    assert.equal(linkPullRequest({ ...ctx, agentId: "rev", prNum: 12, ifUnlinked: true }), null);
    assert.equal(readRun(ctx).pr_links.length, 0);
    // Provisional direct auto-link from coordinator/root replaced by explicit writer updates coordinator to lead!
    linkPullRequest({ ...ctx, agentId: "lead", prNum: 12, headSha: "aaa1111", ifUnlinked: true });
    linkPullRequest({ ...ctx, agentId: "lead", prNum: 12, writerAgentId: "writer", issueNum: 91, headSha: "aaa1111" });
    // Same writer linking again without --round or new head stays on round 1.
    linkPullRequest({ ...ctx, prNum: 12, writerAgentId: "writer", headSha: "aaa1111" });
    const links12 = readRun(ctx).pr_links.filter((l) => l.pr_num === 12);
    assert.equal(links12.length, 1);
    assert.equal(links12[0].round, 1);
    assert.equal(links12[0].writer_agent_id, "writer");
    assert.equal(links12[0].coordinator_agent_id, "lead");
    assert.equal(links12[0].kind, "issue");
    // Root opens PR #13 directly at aaa1111; fixer pushes fix round at bbb2222 -> MUST keep root on round 1 and add round 2!
    linkPullRequest({ ...ctx, prNum: 13, headSha: "aaa1111" });
    linkPullRequest({ ...ctx, prNum: 13, writerAgentId: "fixer", headSha: "bbb2222" });
    const links13 = readRun(ctx).pr_links.filter((l) => l.pr_num === 13).sort((a, b) => a.round - b.round);
    assert.equal(links13.length, 2);
    assert.equal(links13[0].writer_agent_id, "root");
    assert.equal(links13[1].writer_agent_id, "fixer");
    await sync(ctx, merged);
    assert.deepEqual(totals(ctx).firstPass, { passed: 1, n: 2 });
  });

  test("a PR that the lead links is credited to the agent that worked on the issue", async (t) => {
    const ctx = start(t);
    const agent = (agentId, issueNum, role, from, to) => {
      recordAgentStarted({ agentId, parentId: "root", kind: "pane", role, issueNum, startedAt: at(from) }, ctx);
      if (to) recordAgentFinished({ agentId, finishedAt: at(to) }, ctx);
    };
    agent("owner", 7, "coordinators", 1);
    agent("writer", 7, "feature, refactoring", 2, 5);
    agent("reviewer", 7, "interrogate reviewers", 3, 4);
    agent("fixer", 7, "bug-fix", 8, 9);
    agent("checker", 8, "swarm workers", 2, 3);
    agent("solo", 9, "coordinators", 2);
    const link = (prNum, issueNum, round, minute) =>
      record("pr.link", { prNum, issueNum, round, kind: "issue", ts: at(minute), writerAgentId: "root" }, ctx);
    link(1, 7, 1, 6);
    link(1, 7, 2, 10);
    link(2, 8, 1, 6);
    link(3, 9, 1, 6);
    await sync(ctx, merged);
    const writers = () => readRun(ctx).pr_links.map((l) => [l.pr_num, l.round, l.writer_agent_id]);
    assert.deepEqual(writers(), [[1, 1, "writer"], [1, 2, "fixer"], [2, 1, "root"], [3, 1, "solo"]]);
    // A link made once the writer is known needs no later correction.
    assert.equal(linkPullRequest({ ...ctx, agentId: "root", prNum: 4, issueNum: 7, kind: "issue" }).writer_agent_id, "writer");
    linkPullRequest({ ...ctx, agentId: "root", prNum: 4, issueNum: 7 });
    assert.deepEqual(writers().slice(4), [[4, 1, "writer"]]);
  });

  test("a run ends when its landing PR merges, whoever merges it", async (t) => {
    const ctx = start(t, { workflowTag: "tackle" });
    const end = () => { const [run] = readRun(ctx).runs; return [run.status, run.ended_at]; };
    record("tackle.run", { repo, runBranch: "tackle/x/base", startedAt: at(0), issues: [{ number: 5 }], landing: { pr: 2 } }, ctx);
    linkPullRequest({ ...ctx, prNum: 1 });
    recordAgentStarted({ agentId: "late", parentId: "root", kind: "subagent" }, ctx);
    await sync(ctx, merged);
    assert.deepEqual(end(), ["active", null]);
    linkPullRequest({ ...ctx, prNum: 2, kind: "landing" });
    await sync(ctx, { title: "Land", state: "OPEN", openedAt: at(10) });
    assert.deepEqual(end(), ["active", null]);
    await sync(ctx, { title: "Land", state: "MERGED", openedAt: at(10), mergedAt: at(20), closedAt: at(20) });
    assert.deepEqual(end(), ["completed", at(20)]);
    const db = new DatabaseSync(runDbPath(ctx.runId, ctx), { readOnly: true });
    t.after(() => db.close());
    assert.ok(db.prepare("SELECT 1 FROM agents WHERE agent_id='late'").get(), "run.sqlite holds every agent");
  });

  test("a run copied from another host ends with its landing, also when only its lead had finished", async (t) => {
    const source = start(t, { workflowTag: "tackle" });
    record("tackle.run", { repo, runBranch: "tackle/x/base", startedAt: at(0), issues: [{ number: 5 }], landing: { pr: 2 } }, source);
    linkPullRequest({ ...source, prNum: 2, kind: "landing" });
    const landed = { title: "Land", state: "MERGED", openedAt: at(10), mergedAt: at(20), closedAt: at(20) };
    const copyOf = (change = () => {}) => {
      const ctx = { runId: source.runId, runsDir: mkdtempSync(join(source.cwd, "copy-")), cwd: source.cwd };
      const delta = exportDelta(source);
      change(delta.tables);
      applyDelta({ ...ctx, delta });
      return ctx;
    };
    const end = (ctx) => { const [run] = readRun(ctx).runs; return [run.status, run.ended_at, run.repo]; };
    const copy = copyOf();
    await sync(copy, landed);
    assert.deepEqual(end(copy), ["completed", at(20), repo]);
    assert.equal(readRun(copy).agents[0].kind, "root");

    const half = copyOf((tables) => Object.assign(tables.agents[0], { finished_at: at(20), outcome: "merged", verdict: "merged" }));
    await sync(half, landed);
    assert.deepEqual(end(half), ["completed", at(20), repo]);

    // The source still has the run open and sends its header again, stamped later.
    const later = exportDelta(source);
    for (const row of later.tables.runs) Object.assign(row, { updated_at: "2030-01-01T00:00:00.000Z", seq_ms: Date.parse("2030-01-01") });
    applyDelta({ ...copy, delta: { ...later, tables: { runs: later.tables.runs } } });
    assert.equal(end(copy)[0], "active");
    await sync(copy, landed);
    assert.deepEqual(end(copy), ["completed", at(20), repo]);

    const joined = copyOf((tables) => { tables.runs[0].workflow_tags = '["session-only","tackle"]'; });
    await sync(joined, landed);
    assert.deepEqual(end(joined), ["active", null, repo]);
  });

  test("one unreadable PR and a failed flake lookup are reported and stop nothing else", async (t) => {
    const ctx = start(t, { workflowTag: "tackle" });
    record("tackle.run", { repo, runBranch: "tackle/x/base", startedAt: at(0), issues: [{ number: 5 }], landing: { pr: 3 } }, ctx);
    for (const prNum of [1, 2, 3]) linkPullRequest({ ...ctx, prNum });
    await assert.rejects(sync(ctx, null, {
      fetchPr({ prNum }) {
        if (prNum === 1) throw new Error("offline");
        if (prNum === 2) return { state: "OPEN", openedAt: at(1), gates: [{ check: "build", conclusion: "FAILURE", ts: at(2) }] };
        return merged;
      },
      fetchFlakes() { throw new Error("no flake list"); },
    }), /org\/demo#1: offline.*org\/demo.*no flake list/);
    assert.deepEqual(cached(ctx).map((pr) => [pr.pr_num, pr.state, pr.gate_failed]), [[2, "OPEN", 1], [3, "MERGED", 0]]);
    assert.equal(readRun(ctx).runs[0].ended_at, merged.mergedAt);
  });

  test("a sync without news writes nothing, and each answer carries the time of its own request", async (t) => {
    const ctx = start(t);
    for (const prNum of [1, 2]) linkPullRequest({ ...ctx, prNum });
    let minute = 30;
    const now = () => at(minute++);
    const open = { title: "token=abc", state: "OPEN", openedAt: at(1), gates: [{ check: "build", conclusion: "FAILURE", ts: at(2) }] };
    await sync(ctx, open, { now });
    assert.deepEqual(cached(ctx).map((pr) => pr.fetched_at), [at(30), at(31)]);
    const files = [runDbPath(ctx.runId, ctx), leafDbPath(ctx.runId, "root", ctx)];
    const readers = files.map((file) => new DatabaseSync(file));
    t.after(() => readers.forEach((db) => db.close()));
    const versions = () => readers.map((db) => db.prepare("PRAGMA data_version").get().data_version);
    const before = versions();
    await sync(ctx, open, { now });
    assert.deepEqual(versions(), before);
    await sync(ctx, { ...open, title: "New title" }, { now });
    assert.deepEqual(cached(ctx).map((pr) => pr.title), ["New title", "New title"]);
  });
}
