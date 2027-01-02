import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";

const here = fileURLToPath(import.meta.url);
const scripts = fileURLToPath(new URL("../plugins/pstack/skills/pstack-monitor/scripts/", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/ledger/", import.meta.url));
const sample = { runsDir: fixture, runId: "sample" };
const ledger = join(scripts, "../../poteto-mode/scripts/ledger.mjs");
const server = join(scripts, "serve.mjs");
const time = minute => new Date(Date.UTC(2026, 10, 5, 12, minute)).toISOString();
const env = { ...process.env, PSTACK_AGENT_ID: "", PSTACK_AGENT: "", PSTACK_RUN: "", PSTACK_RUNS_DIR: "" };

function embedded(html) {
  const match = html.match(/<script id="snapshot" type="application\/json">([\s\S]*?)<\/script>/);
  assert.ok(match, "page includes snapshot");
  new Script(html.match(/<script>([\s\S]*?)<\/script>/)[1]);
  return JSON.parse(match[1]);
}

if (process.versions.bun) {
  const { test } = await import("bun:test");
  test("Run monitor tests using the ledger's Node SQLite runtime", () => {
    const run = spawnSync("node", ["--test", here], { env, encoding: "utf8" });
    assert.equal(run.status, 0, run.stdout + run.stderr);
  }, 60000);
} else {
  const { test } = await import("node:test");
  const { startRun, record, mergeUpward } = await import(ledger);
  const { buildSnapshot, findActiveOrLatestRun, listRuns, snapshotVersion } = await import(join(scripts, "query.mjs"));
  const { frameAt, gateClock } = await import(join(scripts, "frame.mjs"));
  const { renderWorkgraphHtml } = await import(join(scripts, "render.mjs"));

  function fresh(t, overrides = {}) {
    const cwd = mkdtempSync(join(tmpdir(), "monitor-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    return startRun({ runsDir: join(cwd, "runs"), worktree: cwd, runId: "live", repo: "demo/atlas",
      rootAgentId: "root", workflowTag: "tackle", ...overrides });
  }
  function fromCli(agentId, by) {
    return JSON.parse(execFileSync("node", [ledger, "totals", "--runs-dir", fixture, "--run", "sample", "--json",
      ...(agentId ? ["--agent", agentId] : []), ...(by ? ["--by", by] : [])], { env, encoding: "utf8" }));
  }
  async function launch(t, ...args) {
    const child = spawn("node", [server, ...args], { env, stdio: ["ignore", "pipe", "inherit"] });
    t.after(async () => {
      if (child.exitCode == null && !child.signalCode) {
        child.kill();
        await once(child, "exit");
      }
    });
    const [data] = await Promise.race([once(child.stdout, "data"), once(child, "exit")]);
    assert.match(String(data), /^PSTACK_MONITOR_READY http:\/\/127\.0\.0\.1:\d+\//);
    return String(data).trim().split(" ")[1];
  }

  test("standalone sample uses the exact ledger totals and first-round attribution, with no network or model dependencies", () => {
    const snapshot = buildSnapshot(sample);
    const html = renderWorkgraphHtml(snapshot);
    const data = embedded(html);
    assert.equal(data.liveMode, false);
    assert.deepEqual(data.totals, fromCli());
    const frame = frameAt(data, data.endTs);
    assert.deepEqual(frame.hours[0].tokens, data.totals.subtree);
    assert.equal(frame.hours[0].gates, 2);
    assert.equal(frame.hours[0].failures, 1);
    assert.equal(frame.agents.size, 6);
    for (const [by, group] of [["writer", frame.writers[0]], ["coordinator", frame.coordinators[0]]]) {
      const owner = fromCli(null, by).groups[0];
      assert.deepEqual(group.label, [owner.model, owner.effort, ...(by === "writer" ? [owner.role] : [])]);
      assert.deepEqual(group.failures, owner.failures);
      assert.deepEqual(group.firstPass, { n: 1, passed: 0 });
    }
    assert.equal(frame.tokenGroups.find(g => g.label[0] === "gemini").cacheWrite, null);
    assert.equal(frame.tokenGroups.find(g => g.label[0] === "gpt").cacheWrite, 0);
    assert.deepEqual(data.missing.unreported, [{ agentId: "native-a", harness: "agy", fields: ["cacheWrite"] }]);
    assert.match(html, /not reported/);
    assert.match(html, /connect-src 'none'/);
    assert.doesNotMatch(html, /https?:\/\/|\bfetch\s*\(|EventSource|XMLHttpRequest|WebSocket|\bsrc\s*=/i);
    assert.match(html, /contains pull request titles/);
  });

  test("a rewind hides future PR results, agent verdicts, alerts, usage and transcript details", () => {
    const s = buildSnapshot(sample);
    const at = minute => frameAt(s, time(minute));
    assert.equal(s.startTs, time(0));
    assert.deepEqual(s.events, buildSnapshot(sample).events);
    assert.deepEqual(s.events.map(e => e.ts), s.events.map(e => e.ts).sort());
    assert.equal(at(0).agents.size, 1);
    assert.equal(at(0).agents.get("root").verdict, undefined);
    assert.equal(at(7).alerts.length, 0);
    assert.equal(at(9).alerts.length, 3);
    assert.ok(at(9).alerts.find(a => a.kind === "Hook failure").commands.includes("lane capture remote"));
    assert.equal(at(10).events.find(e => e.type === "error").data.transcript_ref, "line:21");
    assert.equal(at(10).events.some(e => e.type === "issue.synopsis"), false);
    assert.ok(at(11).events.some(e => e.type === "issue.synopsis"));
    assert.equal(at(11).prs.size, 0);
    assert.equal(at(12).totals.failedPrs, 0);
    const pr = at(13).prs.get("demo/atlas#81");
    assert.equal(pr.stage, 0);
    assert.equal(pr.failed, true);
    assert.equal(pr.merged, false);
    assert.equal(pr.history.at(-1).data.merged_at, undefined);
    assert.equal(at(15).prs.get(pr.key).writer, "pane");
    assert.equal(at(16).prs.get(pr.key).stage, 0);
    // Its issue's tackle run has a run branch, and nothing landed that branch.
    assert.equal(at(18).prs.get(pr.key).stage, 2);
    assert.equal(at(19).totals.subtree.input, null);
    assert.equal(at(20).totals.subtree.input, 100);
    assert.equal(at(25).totals.subtree.input, 2100);
    assert.equal(at(39).agents.get("root").status, "active");
    assert.equal(at(40).agents.get("root").verdict, "PASS");
    const filtered = buildSnapshot({ ...sample, since: time(15) });
    assert.equal(filtered.startTs, time(15));
    assert.ok(filtered.events.every(e => e.ts >= time(15)));
    assert.deepEqual(frameAt(filtered, time(15)).totals, at(15).totals);
  });

  test("nested launches include merged descendants and live leaves while keeping a full run choice", t => {
    const ctx = fresh(t);
    const add = (id, parentId) => record("agent.started", { parentId, role: "worker" }, { ...ctx, agentId: id });
    add("lane", "root");
    add("pane", "lane");
    mergeUpward({ ...ctx, agentId: "pane" });
    add("leaf", "pane");
    add("sibling", "root");
    const pointer = { v: 1, runId: ctx.runId, agentId: "lane", runsDir: ctx.runsDir };
    writeFileSync(join(ctx.worktree, ".pstack/run.json"), JSON.stringify(pointer));
    const here = { cwd: ctx.worktree, env: {} };
    const current = findActiveOrLatestRun(here);
    assert.equal(current.agentId, "lane");
    assert.equal(findActiveOrLatestRun({ ...here, env: { PSTACK_AGENT_ID: "pane" } }).agentId, "pane");
    assert.equal(findActiveOrLatestRun({ ...sample, env: { PSTACK_AGENT_ID: "native-a" } }).agentId, "native-a");
    assert.equal(findActiveOrLatestRun({ ...sample, env: { PSTACK_RUN: "other", PSTACK_AGENT_ID: "sibling" } }).agentId, undefined);
    assert.equal(findActiveOrLatestRun({ ...here, env: { PSTACK_RUN: ctx.runId, PSTACK_AGENT_ID: "pane" }, agentId: "leaf" }).agentId, "leaf");
    const data = buildSnapshot(current);
    assert.equal(data.fullRunAvailable, true);
    assert.equal(data.runs[0].rootAgentId, "root");
    assert.deepEqual([...frameAt(data, data.endTs).agents.keys()].sort(), ["lane", "leaf", "pane"]);
    assert.equal(buildSnapshot({ ...current, agentId: "root" }).totals.agents, 5);
    assert.deepEqual(buildSnapshot({ ...sample, agentId: "pane" }).totals, fromCli("pane"));
    assert.throws(() => buildSnapshot({ ...sample, agentId: "unknown" }), /not found/);
  });

  test("host timestamps, blocked lane commands, unlinked PRs and live gate variants", t => {
    const ctx = fresh(t, { startedAt: time(0), updatedAt: time(0) });
    const add = (kind, minute, data) => record(kind, { ts: time(minute), updatedAt: time(minute), ...data }, ctx);
    add("lane.status", 1, { kind: "BLOCKED", handle: "worker" });
    add("lane.status", 3, { kind: "DONE", handle: "worker" });
    add("sync.watermark", 4, { host: "remote", status: "ok", lastSyncAt: time(4) });
    add("sync.watermark", 5, { host: "remote", status: "unreachable", error: "offline" });
    add("pr.outcome", 9, { prNum: 42, openedAt: time(1), mergedAt: time(8), state: "MERGED",
      reviewFailed: true, queueFailed: true,
      timeline: ["opened", "gate_passed", "review_changes_requested", "landing", "queued", "queue_dropped", "queued", "merged"]
        .map((kind, i) => ({ kind, ts: time(i + 1) })) });
    const s = buildSnapshot(ctx);
    const at = minute => frameAt(s, time(minute));
    const commands = at(2).alerts[0].commands;
    assert.ok(commands.includes("lane capture worker"));
    assert.ok(commands.includes("lane send worker '...'"));
    assert.ok(commands.some(c => c.startsWith("sqlite3 -readonly ") && c.includes(".sqlite")));
    assert.equal(at(3).alerts.length, 0);
    assert.equal(at(4).missing.unreachableHosts.length, 0);
    assert.equal(at(5).missing.unreachableHosts[0].lastSyncAt, time(4));
    assert.equal(s.missing.unreachableHosts[0].lastSyncAt, time(4));
    assert.equal(s.missing.unlinkedPrs, 1);
    assert.equal(at(3).totals.failures.review, 1);
    assert.equal(at(4).prs.get("demo/atlas#42").stage, 3);
    assert.equal(at(5).prs.get("demo/atlas#42").stage, 4);
    assert.equal(at(6).hours[0].queue, 1);
    assert.equal(at(6).hours[0].failures, 1);
    assert.equal(at(8).prs.get("demo/atlas#42").history.length, 9);
  });

  test("untrusted titles and previews round trip as data without adding markup", t => {
    const ctx = fresh(t);
    const text = "<script>alert(1)</script></script><!-- &amp; <img src=x onerror=alert(1)> $&";
    record("pr.outcome", { prNum: 1, title: text }, ctx);
    record("tool.call", { toolName: "read", targetSummary: text, status: "fail" }, ctx);
    record("hook.event", { harness: "test", hookEvent: "Stop", hookName: "test", status: "fail", stderrPreview: text }, ctx);
    record("error", { category: "test", messagePreview: text }, ctx);
    const html = renderWorkgraphHtml(buildSnapshot(ctx));
    assert.doesNotMatch(html, /<script>alert|<img |<!-- &amp;|\.innerHTML|insertAdjacentHTML/i);
    const snapshot = embedded(html);
    for (const key of ["title", "target_summary", "stderr_preview", "message_preview"])
      assert.ok(snapshot.events.some(e => e.data[key] === text), key);
  });

  test("responsive controls, reduced motion, keyboard access and accessible chart data", () => {
    const html = renderWorkgraphHtml(buildSnapshot(sample));
    for (const pattern of [/max-width: 390px/, /prefers-color-scheme: dark/, /data-theme/, /prefers-reduced-motion: reduce/,
      /type="range".*aria-label=/, /aria-keyshortcuts="Space"/, /ArrowLeft/, /ArrowRight/, /role="tablist"/,
      /Show gate counts by hour/, /Show token counts by hour/, /Copy CLI/, /do not rank models/]) {
      assert.match(html, pattern);
    }
    assert.equal(html.match(/<section /g).length, 7);
    for (const speed of [1, 4, 16, 60]) assert.ok(html.includes(">" + speed + "x</option>"));
  });

  test("the embedded player keeps LIVE across refresh, buffers while paused, then catches up", async t => {
    const ctx = fresh(t);
    const { get, stream, advance } = openPage(() => buildSnapshot(ctx));
    await stream.onopen();
    assert.equal(get("live").textContent, "LIVE");
    assert.equal(get("mode").textContent, "Following live");
    const rows = get("groups").children[0].children[0].children;
    assert.equal(rows[1].children.at(-1).textContent, "not reported");
    get("play").onclick();
    const position = get("scrubber").value;
    advance(5000);
    record("decision", { phase: "debug", decision: "Check pause", why: "test", evidence: "events", result: "done" }, ctx);
    await stream.onmessage();
    assert.equal(get("badge").textContent, "1 new event");
    assert.equal(get("scrubber").value, position);
    assert.ok(get("scrubber").max > position);
    get("speed").value = "60";
    get("play").onclick();
    advance(1000);
    assert.equal(get("mode").textContent, "Following live");
    assert.equal(get("badge").textContent, "");
    assert.equal(get("scrubber").value, get("scrubber").max);
  });

  test("CLI export is standalone, scoped, and exits without a listener", t => {
    const ctx = fresh(t);
    const path = join(ctx.worktree, "workgraph.html");
    const result = execFileSync("node", [server, "sample", "--runs-dir", fixture, "--agent", "pane", "--export", path],
      { env, encoding: "utf8", timeout: 5000 });
    assert.doesNotMatch(result, /PSTACK_MONITOR_READY/);
    const html = readFileSync(path, "utf8");
    assert.equal(embedded(html).totals.agents, 3);
    assert.doesNotMatch(html, /EventSource|fetch\(|\/api\//);

    const bareDir = join(ctx.worktree, "bare");
    mkdirSync(bareDir);
    execFileSync("node", [server, "sample", "--runs-dir", fixture, "--export"], {
      cwd: bareDir, env, encoding: "utf8", timeout: 5000,
    });
    assert.equal(embedded(readFileSync(join(bareDir, "workgraph-sample.html"), "utf8")).runId, "sample");
  });

  test("inherited unknown agent falls back to full run, malformed ts falls back cleanly, and --since keeps open lane alerts", t => {
    const ctx = fresh(t);
    const { runsDir, runId } = ctx;
    record("lane.status", { handle: "worker-1", kind: "BLOCKED", detail: "stuck", ts: "2026-01-01T00:05:00Z" }, ctx);
    record("lane.status", { handle: "worker-2", kind: "START", detail: "bad ts", ts: "yesterday" }, ctx);
    const found = findActiveOrLatestRun({ runsDir, runId, env: { ...env, PSTACK_RUN: runId, PSTACK_AGENT_ID: "not-yet-started" } });
    assert.equal(found.agentId, undefined);
    const snap = buildSnapshot({ runsDir, runId, since: "2026-01-01T00:10:00Z" });
    assert.equal(snap.alerts.some(a => a.kind === "BLOCKED"), true);
    assert.equal(snap.events.some(e => e.type === "lane.status" && e.data.handle === "worker-2"), true);
  });

  test("the HTTP server only reads, switches scopes, filters runs and streams a changed live leaf", { timeout: 15000 }, async t => {
    const ctx = fresh(t);
    const { runsDir } = ctx;
    record("agent.started", { parentId: ctx.agentId, kind: "lane" }, { ...ctx, agentId: "child" });
    startRun({ runsDir, writePointer: false, rootAgentId: "chat", repo: ctx.repo, runId: "session-only" });
    startRun({ runsDir, writePointer: false, rootAgentId: "other", repo: "demo/other", workflowTag: "other", runId: "other" });
    assert.equal(listRuns({ runsDir }).length, 2);
    assert.equal(listRuns({ runsDir, includeAll: true }).length, 3);
    const dbFiles = ["run.sqlite", "leaves/child.sqlite", "leaves/root.sqlite"];
    const dbContents = () => dbFiles.map(file => readFileSync(join(runsDir, ctx.runId, file)));
    const before = dbContents();
    const url = await launch(t, "--runs-dir", runsDir, "--run", ctx.runId, "--agent", "child", "--repo", ctx.repo, "--port", "0");
    const reused = execFileSync("node", [server, "--runs-dir", runsDir, "--run", ctx.runId, "--port", new URL(url).port],
      { env, encoding: "utf8", timeout: 4000 }).trim().split(" ")[1];
    assert.equal(new URL(reused).origin, new URL(url).origin);
    assert.equal(embedded(await (await fetch(reused)).text()).agentId, "root");
    const get = async path => {
      const reply = await fetch(url + path);
      assert.equal(reply.status, 200, path);
      return reply;
    };
    const live = await (await get("")).text();
    const initial = embedded(live);
    assert.equal(initial.liveMode, true);
    assert.equal(initial.fullRunAvailable, true);
    assert.equal(initial.agentId, "child");
    assert.match(live, /Export HTML/);
    assert.match(live, /EventSource/);
    assert.equal((await (await get("api/runs")).json()).length, 1);
    assert.equal((await (await get("api/runs?all=1")).json()).length, 2);
    assert.equal((await (await get("api/snapshot?run=live&agent=")).json()).totals.agents, 2);
    const file = await get("api/export?run=live&agent=child");
    assert.equal(file.headers.get("content-disposition"), 'attachment; filename="workgraph-live.html"');
    const html = await file.text();
    assert.equal(embedded(html).liveMode, false);
    assert.doesNotMatch(html, /fetch\(|EventSource/);
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      const response = await fetch(url + "api/snapshot", { method });
      assert.equal(response.status, 405);
      assert.equal(response.headers.get("allow"), "GET, HEAD");
    }
    assert.equal((await fetch(url + "api/events", { method: "HEAD" })).status, 200);
    assert.equal((await fetch(url + "api/snapshot?run=..%2Fother")).status, 400);
    assert.equal((await fetch(url + "api/events?agent=..")).status, 400);
    assert.equal((await fetch(url + "api/snapshot?since=invalid")).status, 400);
    assert.equal((await fetch(url + "api/snapshot", { headers: { Origin: "https://untrusted.invalid" } })).status, 403);
    assert.deepEqual(dbContents(), before);
    const stream = await fetch(url + "api/events?run=live&agent=child", { signal: AbortSignal.timeout(6000) });
    assert.match(stream.headers.get("content-type"), /text\/event-stream/);
    const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
    try {
      assert.match((await reader.read()).value, /connected/);
      record("decision", { phase: "read", decision: "Live update", why: "test", evidence: "leaf", result: "visible" },
        { ...ctx, agentId: "child" });
      const update = (await reader.read()).value;
      assert.equal(JSON.parse(update.split("data: ")[1]).agentId, "child");
      const current = await (await get("api/snapshot?run=live&agent=child")).json();
      assert.ok(current.events.some(e => e.data.decision === "Live update"));
      assert.equal(current.totals.agents, 1);
    } finally {
      await reader.cancel();
    }
  });

  test("a page that does not refresh still follows its run, and no server of another version is reused", { timeout: 15000 }, async (t) => {
    const ctx = fresh(t);
    const url = await launch(t, "--runs-dir", ctx.runsDir, "--run", ctx.runId, "--port", "0", "--no-refresh");
    const page = embedded(await (await fetch(url)).text());
    const stream = await fetch(url + "api/events", { signal: AbortSignal.timeout(8000) });
    const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
    const message = async () => JSON.parse((await reader.read()).value.split("data: ")[1]);
    try {
      // The first message names what the page already shows.
      assert.equal((await message()).version, page.version);
      record("lane.status", { handle: "atlas1-a", kind: "PR" }, ctx);
      const changed = await message();
      assert.notEqual(changed.version, page.version);
      assert.equal((await (await fetch(url + "api/snapshot")).json()).version, changed.version);
    } finally {
      await reader.cancel();
    }
    const again = spawnSync("node", [server, "--runs-dir", ctx.runsDir, "--run", ctx.runId, "--port", new URL(url).port],
      { env, encoding: "utf8", timeout: 8000 });
    assert.equal(again.status, 1);
    assert.match(again.stderr, /monitor of another version or project/);
  });

  // Runs the page's own script on a stub document.
  function openPage(snapshot, { liveMode = true, canvas } = {}) {
    const html = renderWorkgraphHtml(snapshot(), { liveMode });
    const stream = {};
    const elements = new Map();
    class Element {
      children = [];
      dataset = {};
      style = { setProperty() {} };
      get text() { return [this.textContent, ...this.children.map((node) => node?.text ?? node)].filter(Boolean).join(" "); }
      append(...nodes) { this.children.push(...nodes); }
      replaceChildren(...nodes) { this.children = nodes; }
      remove() {}
      setAttribute(name, value) { this[name] = value; }
      closest() { return this; }
      querySelector() { return this; }
      querySelectorAll() { return []; }
      createTHead() { return this; }
      createTBody() { return this; }
      insertRow() { const row = new Element(); this.append(row); return row; }
      insertCell() { return this.insertRow(); }
    }
    const get = id => {
      if (!elements.has(id)) elements.set(id, new Element());
      return elements.get(id);
    };
    get("snapshot").textContent = JSON.stringify(embedded(html));
    if (canvas) get("map").getContext = () => canvas;
    let tick, now = Date.now();
    new Script(html.match(/<script>([\s\S]*?)<\/script>/)[1]).runInNewContext({
      document: { getElementById: get, createElement: () => new Element(), addEventListener() {}, body: new Element() },
      window: { addEventListener() {} }, performance: { now: () => now }, URLSearchParams, Option: Element,
      getComputedStyle: () => ({ getPropertyValue: () => "" }),
      Date: class extends Date { static now() { return now; } },
      EventSource: class { constructor() { return stream; } },
      fetch: async () => ({ ok: true, json: async () => snapshot() }),
      setInterval: fn => { tick = fn; },
    });
    return { get, stream, advance(ms) { now += ms; tick?.(); } };
  }

  // Two issues in one lane: #10 went through a short gate and a long one, and
  // #11 is halfway through its own. #12 has not started.
  function laneWithGates(t) {
    const ctx = fresh(t, { startedAt: time(0), updatedAt: time(0) });
    record("tackle.run", {
      repo: ctx.repo, baseBranch: "main", runBranch: "tackle/atlas10-a/base", startedAt: time(0), updatedAt: time(0),
      issues: [{ number: 10, title: "Fast chart" }, { number: 11, title: "Fast axis" }, { number: 12, title: "Fast legend" }],
    }, ctx);
    const gates = (from) => [
      { kind: "gate_passed", check: "quick", headSha: "a" + from, startedAt: time(from), ts: time(from + 1) },
      { kind: "gate_passed", check: "slow", headSha: "a" + from, startedAt: time(from + 1), ts: time(from + 40) },
    ];
    for (const [prNum, issueNum, at] of [[101, 10, 5], [102, 11, 50]])
      record("pr.linked", { prNum, issueNum, kind: "issue", writerAgentId: "root", ts: time(at) }, ctx);
    record("pr.outcome", { prNum: 101, title: "perf: chart", state: "MERGED", openedAt: time(5), mergedAt: time(50), timeline: [
      { kind: "opened", ts: time(5), baseBranch: "tackle/atlas10-a/base" }, ...gates(5), { kind: "merged", ts: time(50) }] }, ctx);
    const [quick, slow] = gates(60);
    record("pr.outcome", { prNum: 102, title: "perf: axis", state: "OPEN", openedAt: time(60), timeline: [
      { kind: "opened", ts: time(60), baseBranch: "tackle/atlas10-a/base" }, quick,
      { kind: "gate_started", check: "slow", headSha: slow.headSha, startedAt: slow.startedAt, ts: slow.startedAt }] }, ctx);
    return ctx;
  }

  test("a gate ring fills over the whole push, and estimates a push that is still running", (t) => {
    const snap = buildSnapshot(laneWithGates(t));
    const clock = gateClock(frameAt(snap, snap.endTs));
    const fill = (prNum, minute) =>
      clock.round(frameAt(snap, time(minute)).prs.get("demo/atlas#" + prNum), Date.parse(time(minute)));
    // The one-minute check must not fill the ring that the slow one shares.
    assert.deepEqual([5, 6, 25, 45].map((minute) => fill(101, minute)), [0, 1 / 40, 0.5, 1]);
    // No end yet, so the usual 40 minutes set the pace. It never looks done.
    assert.deepEqual([60, 70, 200].map((minute) => fill(102, minute)), [0, 0.25, 0.95]);
  });

  test("pointing at a dot names its lane, issue and state", async (t) => {
    const ctx = laneWithGates(t);
    const nothing = () => {};
    const canvas = new Proxy({}, { get: (_, key) => (key === "measureText" ? () => ({ width: 1 }) : nothing), set: () => true });
    const { get, stream } = openPage(() => buildSnapshot(ctx), { canvas });
    await stream.onopen();
    const map = get("map");
    const tips = new Set();
    for (let y = 0; y < parseInt(map.style.height); y += 5)
      for (let x = 0; x < 960; x += 5) {
        map.onpointermove({ offsetX: x, offsetY: y });
        if (!get("tip").hidden) tips.add(get("tip").text);
      }
    const tip = (issue) => [...tips].find((text) => text.includes("Issue #" + issue));
    assert.match(tip(10), /^Fast chart Lane atlas10-a Issue #10 PR #101 PR title perf: chart Status Merged to the run branch/);
    assert.match(tip(11), /^Fast axis Lane atlas10-a Issue #11 PR #102 PR title perf: axis Status slow running/);
    assert.match(tip(12), /^Fast legend Lane atlas10-a Issue #12 Status Waiting for its turn/);
    map.onpointerleave();
    assert.equal(get("tip").hidden, true);
  });

  test("whole-run replay tracks running/cancelled gates, dismissed reviews, run branches, vendor tokens and stage medians", t => {
    const ctx = fresh(t, { startedAt: time(0), updatedAt: time(0) });
    record("agent.started", { parentId: "root", model: "claude-opus-5-6", effort: "high", role: "feature" }, { ...ctx, agentId: "w-claude" });
    record("agent.started", { parentId: "root", model: "gemini-4-neon", effort: "xhigh", role: "performance" }, { ...ctx, agentId: "w-gemini" });
    record("usage.bucket", { model: "claude-opus-5-6", input: 500, output: 100, cacheRead: 2000, cacheWrite: 400, calls: 2, hour: time(0), ts: time(0), updatedAt: time(0) }, { ...ctx, agentId: "w-claude" });
    record("usage.bucket", { model: "gemini-4-neon", input: 300, output: 50, cacheRead: 1000, cacheWrite: null, calls: 1, hour: time(0), ts: time(0), updatedAt: time(0) }, { ...ctx, agentId: "w-gemini" });
    record("tackle.run", {
      repo: ctx.repo,
      baseBranch: "main",
      runBranch: "tackle/perf/base",
      startedAt: time(0),
      issues: [{ number: 10, title: "Fast chart" }, { number: 11, title: "Fast axis" }],
      landing: { pr: 200 },
    }, ctx);
    record("pr.linked", { prNum: 101, issueNum: 10, kind: "issue", writerAgentId: "w-claude", branch: "tackle/perf/10", ts: time(2) }, ctx);
    record("pr.linked", { prNum: 200, kind: "landing", writerAgentId: "root", branch: "tackle/perf/base", ts: time(20) }, ctx);
    record("pr.outcome", {
      prNum: 101,
      title: "Fast chart",
      state: "MERGED",
      openedAt: time(2),
      mergedAt: time(12),
      timeline: [
        { kind: "opened", ts: time(2), baseBranch: "tackle/perf/base" },
        { kind: "gate_cancelled", check: "Windows gate", headSha: "a", startedAt: time(3), ts: time(5) },
        { kind: "gate_passed", check: "Windows gate", headSha: "b", startedAt: time(5), ts: time(10) },
        { kind: "review_dismissed", ts: time(11), headSha: "b" },
        { kind: "merged", ts: time(12) },
      ],
    }, ctx);
    record("pr.outcome", {
      prNum: 200,
      title: "Landing perf batch",
      state: "MERGED",
      openedAt: time(20),
      mergedAt: time(35),
      gateFailed: true,
      queueFailed: true,
      timeline: [
        { kind: "opened", ts: time(20), baseBranch: "main" },
        { kind: "gate_failed", check: "Windows gate", headSha: "l1", startedAt: time(21), ts: time(24) },
        { kind: "gate_passed", check: "Windows gate", headSha: "l2", startedAt: time(25), ts: time(28) },
        { kind: "queued", ts: time(28) },
        { kind: "gate_failed", check: "Merge queue macOS", headSha: "l2", startedAt: time(29), ts: time(30) },
        { kind: "queue_dropped", ts: time(30), reason: "failed_checks" },
        { kind: "queued", ts: time(31) },
        { kind: "gate_passed", check: "Merge queue Windows", headSha: "l2", startedAt: time(32), ts: time(34) },
        { kind: "gate_passed", check: "Merge queue macOS", headSha: "l2", startedAt: time(32), ts: time(35) },
        { kind: "merged", ts: time(35) },
      ],
    }, ctx);

    const snap = buildSnapshot(ctx);
    assert.equal(snap.tackleRuns.length, 1);
    assert.equal(snap.tackleRuns[0].issues.length, 2);

    // Each issue is in work from the previous merge until its own PR opens.
    const inWork = (minute) => frameAt(snap, time(minute)).working.map((w) => [w.number, w.key, w.startedAt]);
    assert.deepEqual(inWork(1), [[10, "demo/atlas#101", time(0)]]);
    assert.deepEqual(inWork(7), []);
    assert.deepEqual(inWork(13), [[11, "demo/atlas#issue-11", time(12)]]);

    // Mid-gate at minute 7: Windows gate is running without leaking pass, and cancelled gate stayed counted.
    const midGate = frameAt(snap, time(7));
    assert.equal(midGate.counters.gatesStarted, 2);
    assert.equal(midGate.counters.gatesRunning, 1);
    assert.equal(midGate.prs.get("demo/atlas#101").runningGate.check, "Windows gate");
    assert.equal(midGate.prs.get("demo/atlas#101").failed, false);

    // Waiting in run branch at minute 15: #101 merged into run branch, landing #200 not yet open.
    const waiting = frameAt(snap, time(15));
    assert.equal(waiting.counters.waitingInRunBranch, 1);
    assert.equal(waiting.counters.changesOnMain, 0);
    assert.equal(waiting.runBranches[0].totalExpected, 2);
    assert.equal(waiting.runBranches[0].mergedKeys.length, 1);
    assert.equal(waiting.prs.get("demo/atlas#101").reviews[0].verdict, "dismissed");
    assert.equal(waiting.prs.get("demo/atlas#101").gates.some(g => g.result === "C"), true);

    // Final state at minute 40: #101 landed via #200, queue gates counted once (3), vendor buckets & stage medians populated.
    const final = frameAt(snap, time(40));
    assert.equal(final.counters.gatesStarted, 7);
    assert.equal(final.counters.changesOnMain, 1);
    assert.equal(final.counters.waitingInRunBranch, 0);
    assert.equal(final.hours[0].gates, 4);
    assert.equal(final.hours[0].queue, 3);
    assert.equal(final.hours[0].landingFailures, 1);
    assert.equal(final.hours[0].queueFailures, 1);
    assert.equal(final.hours[0].byVendor.claude.input, 500);
    assert.equal(final.hours[0].byVendor.gemini.input, 300);
    assert.equal(final.stageMedians.openToBranch.medianMs, 10 * 60000);
    assert.equal(final.stageMedians.waitingInBranch.medianMs, 8 * 60000);
    assert.equal(final.stageMedians.landingToMain.medianMs, 15 * 60000);

    const html = renderWorkgraphHtml(snap);
    assert.match(html, /<canvas id="map"/);
    assert.match(html, /id="scrubGates"/);
    assert.match(html, /id="scrubToks"/);
    assert.match(html, /id="follow"/);
    assert.match(html, /id="fplay"/);
    assert.doesNotMatch(html, /\.innerHTML|insertAdjacentHTML|https?:\/\//i);
  });

  test("a failed check counts until it passes or a new push starts, and sends its PR back to work", (t) => {
    const ctx = fresh(t, { startedAt: time(0), updatedAt: time(0) });
    const gate = (result, check, headSha, from, to) =>
      ({ kind: "gate_" + result, check, headSha, startedAt: time(from), ts: time(to) });
    record("pr.outcome", { prNum: 5, title: "Parse", state: "MERGED", openedAt: time(1), mergedAt: time(28), timeline: [
      { kind: "opened", ts: time(1), baseBranch: "main" },
      gate("failed", "lint", "a", 2, 4), gate("passed", "unit", "a", 2, 6),
      { kind: "review_changes_requested", headSha: "a", ts: time(7) }, { kind: "review_commented", headSha: "a", ts: time(8) },
      gate("failed", "lint", "b", 10, 12), gate("failed", "slow", "b", 10, 20),
      gate("failed", "lint", "c", 14, 15), gate("passed", "lint", "c", 16, 17),
      { kind: "review_approved", headSha: "c", ts: time(22) },
      { kind: "queued", ts: time(23) }, { kind: "queue_dropped", reason: "merge_conflict", ts: time(25) },
      { kind: "queued", ts: time(26) }, { kind: "merged", ts: time(28) },
    ] }, ctx);
    const snapshot = buildSnapshot(ctx);
    const shown = (minute) => {
      const { stage, status } = frameAt(snapshot, time(minute)).prs.get("demo/atlas#5");
      return [minute, stage, status.text];
    };
    const expected = [
      [1, 1, "Waiting for its gates"],
      [3, 1, "unit running"],
      // One check that passes does not hide that the other failed.
      [5, 1, "lint failed · unit running"],
      [6, 0, "lint failed"],
      [8, 0, "lint failed · Review asks for changes"],
      [11, 1, "slow running"],
      [13, 1, "lint failed · slow running"],
      [14, 1, "lint running"],
      [15, 0, "lint failed"],
      [17, 0, "In review"],
      // The slow check of the push before fails late.
      [21, 0, "In review"],
      [22, 0, "Approved, not merged"],
      [23, 4, "In the merge queue"],
      [25, 0, "Left the merge queue: merge conflict"],
      [26, 4, "In the merge queue"],
      [28, 5, "On main"],
    ];
    assert.deepEqual(expected.map(([minute]) => shown(minute)), expected);
  });

  // A lane's tackle run, with PRs given as [number, issue or "landing", opened, merged, closed].
  function tackleRun(ctx, lane, issues, prs, fields = {}) {
    const branch = "tackle/" + lane + "/base";
    record("tackle.run", { repo: "demo/atlas", baseBranch: "main", runBranch: branch, startedAt: time(0), updatedAt: time(0),
      issues: issues.map((number) => ({ number, title: "Issue " + number })), ...fields }, ctx);
    for (const [prNum, issueNum, opened, merged, closed, extra = []] of prs) {
      const link = issueNum === "landing" ? { kind: "landing", branch } : { kind: "issue", issueNum };
      record("pr.linked", { prNum, writerAgentId: ctx.agentId, ts: time(opened), ...link }, ctx);
      record("pr.outcome", { prNum, title: "PR " + prNum, openedAt: time(opened),
        ...(merged && { state: "MERGED", mergedAt: time(merged) }), ...(closed && { state: "CLOSED", closedAt: time(closed) }),
        timeline: [{ kind: "opened", ts: time(opened), baseBranch: link.branch ? "main" : branch }, ...extra] }, ctx);
    }
  }

  test("a landing takes the changes that merged before it, and gives them back if it closes", (t) => {
    const ctx = fresh(t, { startedAt: time(0), updatedAt: time(0) });
    tackleRun(ctx, "atlas1-a", [1, 2, 3], [
      [11, 1, 1, 5], [50, "landing", 6, null, 9], [51, "landing", 10, 14], [12, 2, 11, 12], [13, 3, 15, 16], [52, "landing", 20],
    ]);
    const snapshot = buildSnapshot(ctx);
    const at = (minute) => frameAt(snapshot, time(minute));
    const stages = (number) => [5, 7, 9, 10, 13, 14, 16, 20].map((minute) => at(minute).prs.get("demo/atlas#" + number)?.stage);
    assert.deepEqual(stages(11), [2, 3, 2, 3, 3, 5, 5, 5]);
    assert.deepEqual(stages(12).slice(4), [3, 5, 5, 5]);
    assert.deepEqual(stages(13).slice(6), [2, 3]);
    assert.equal(at(9).prs.get("demo/atlas#50").stage, null);
    assert.deepEqual([4, 5, 7, 9, 10, 14, 16, 20].map((minute) => at(minute).lanes[0].text), [
      "#1 in PR #11: Waiting for its gates",
      "Working on #2 Issue 2",
      "Landing PR #50: Waiting for its gates",
      "Landing PR #50 closed without merging",
      "Landing PR #51: Waiting for its gates",
      // The lane goes on after a landing that left an issue out.
      "Working on #3 Issue 3",
      "All merged, no landing PR yet",
      "Landing PR #52: Waiting for its gates",
    ]);
    assert.deepEqual([9, 16].map((minute) => at(minute).counters), [
      { gatesStarted: 0, gatesRunning: 0, waitingInRunBranch: 1, changesOnMain: 0 },
      { gatesStarted: 0, gatesRunning: 0, waitingInRunBranch: 1, changesOnMain: 2 },
    ]);
  });

  test("each lane says what it is doing after its launcher ended, and the ones that need their owner come first", (t) => {
    const ctx = fresh(t, { startedAt: time(0), updatedAt: time(0) });
    const lane = (name) => {
      record("agent.started", { parentId: "root", kind: "lane", lane: name, ts: time(0) }, { ...ctx, agentId: name });
      return startRun({ runsDir: ctx.runsDir, runId: name + "-run", repo: "demo/atlas", rootAgentId: name + "-lead",
        worktree: "/work/" + name, workflowTag: "tackle", startedAt: time(0), updatedAt: time(0), writePointer: false });
    };
    const runs = Object.fromEntries(["atlas1-a", "atlas2-b", "atlas3-c", "atlas4-d", "atlas6-f"].map((name) => [name, lane(name)]));
    record("agent.started", { parentId: "root", kind: "lane", lane: "atlas5-e", ts: time(0) }, { ...ctx, agentId: "atlas5-e" });
    tackleRun(runs["atlas1-a"], "atlas1-a", [1, 2], [[11, 1, 2, 5]]);
    tackleRun(runs["atlas2-b"], "atlas2-b", [3], []);
    record("tackle.round", { issueNum: 3, round: 1, kind: "handin", ts: time(8),
      payload: { round: 1, blocked: { reason: "Which port?", needsHuman: true } } }, runs["atlas2-b"]);
    tackleRun(runs["atlas3-c"], "atlas3-c", [4], [[14, 4, 2, 5], [54, "landing", 6, 9]]);
    tackleRun(runs["atlas4-d"], "atlas4-d", [5], [[15, 5, 2, 5], [55, "landing", 6, null, null,
      [{ kind: "queued", ts: time(7) }, { kind: "queue_dropped", reason: "failed_checks", ts: time(12) }]]]);
    tackleRun(runs["atlas6-f"], "atlas6-f", [6], []);
    record("lane.status", { handle: "atlas6-f", kind: "QUESTION", detail: "Keep the old flag?", ts: time(10) }, ctx);
    record("lane.status", { handle: "atlas6-f", kind: "PR", ts: time(20) }, ctx);
    // Both lanes are on one host, and only one of them was copied.
    record("sync.watermark", { host: "build-host", status: "unreachable", error: "offline", updatedAt: time(13) }, runs["atlas1-a"]);
    record("sync.watermark", { host: "build-host", status: "ok", lastSyncAt: time(14), updatedAt: time(14) }, runs["atlas2-b"]);
    record("agent.finished", { outcome: "done", ts: time(15) }, ctx);
    record("decision", { phase: "fix", decision: "Go on", why: "test", evidence: "none", result: "none", ts: time(59) }, runs["atlas1-a"]);
    Object.values(runs).forEach(mergeUpward);

    const snapshot = buildSnapshot(ctx);
    const rows = (minute) => frameAt(snapshot, time(minute)).lanes.map(({ lane, state, text }) => [lane, state, text]);
    const calm = [
      ["atlas1-a", "active", "Working on #2 Issue 2"],
      ["atlas5-e", "active", "Started, no tackle run yet"],
    ];
    const landed = ["atlas3-c", "landed", "Landed in #54"];
    assert.deepEqual(rows(14), [
      ["atlas2-b", "help", "Stopped at #3: Which port?"],
      ["atlas4-d", "help", "Landing PR #55: Left the merge queue: failed checks"],
      ["atlas6-f", "help", "QUESTION: Keep the old flag?"],
      ...calm,
      landed,
    ]);
    assert.deepEqual(rows(20).slice(2), [calm[0], calm[1], ["atlas6-f", "active", "Working on #6 Issue 6"], landed]);
    const last = frameAt(snapshot, time(20));
    assert.deepEqual(last.lanes.filter((row) => row.stale).map((row) => row.lane), ["atlas1-a"]);
    assert.deepEqual(last.missing.unreachableHosts.map((host) => host.lane), ["atlas1-a"]);
    assert.deepEqual(last.working.map((issue) => issue.number), [2, 6]);
    const { merged, total, issue, prKey } = last.lanes.find((row) => row.lane === "atlas1-a");
    assert.deepEqual([merged, total, issue, prKey], [1, 2, 2, null]);
    assert.equal(snapshot.active, true);
  });

  test("an agent without a finish ends with its run or its parent, and quiet hours stay on the chart", (t) => {
    const ctx = fresh(t, { startedAt: time(0), updatedAt: time(0) });
    const start = (agentId, minute, fields) => record("agent.started", { ts: time(minute), ...fields }, { ...ctx, agentId });
    start("pane", 1, { parentId: "root", kind: "pane" });
    start("helper", 2, { parentId: "pane", kind: "subagent" });
    start("writer", 3, { parentId: "root", kind: "t3", issueNum: 2 });
    record("tool.call", { callId: "one", toolName: "shell", status: "pass", ts: time(30) }, { ...ctx, agentId: "writer" });
    record("agent.finished", { outcome: "done", ts: time(20) }, { ...ctx, agentId: "pane" });
    record("tackle.run", { repo: "demo/atlas", runBranch: "tackle/atlas1-a/base", startedAt: time(0), updatedAt: time(0),
      issues: [{ number: 1, title: "First" }, { number: 2, title: "Second" }] }, ctx);
    record("agent.finished", { outcome: "done", ts: time(200) }, ctx);
    const snapshot = buildSnapshot(ctx);
    const status = (minute, id) => frameAt(snapshot, time(minute)).agents.get(id).status;
    assert.deepEqual([10, 20].map((minute) => status(minute, "helper")), ["active", "ended"]);
    assert.deepEqual([10, 30, 200].map((minute) => status(minute, "writer")), ["requested", "active", "ended"]);
    assert.deepEqual(frameAt(snapshot, time(200)).hours.map((slot) => slot.hour.slice(11)), ["12", "13", "14", "15"]);
    assert.deepEqual(frameAt(snapshot, time(200)).lanes.map((row) => [row.state, row.text]), [["ended", "0 of 2 merged"]]);

    // The writer's own view knows the run's issues, but only when it worked on them.
    const scoped = buildSnapshot({ ...ctx, agentId: "writer" });
    assert.deepEqual([2, 10].map((minute) => frameAt(scoped, time(minute)).working.map((issue) => issue.number)), [[], [2]]);
  });

  test("usage and PR results collected late replay when they happened, and do not extend an ended run", t => {
    const ctx = fresh(t, { startedAt: time(0), updatedAt: time(0) });
    const late = new Date(Date.parse(time(0)) + 20 * 3600000).toISOString();
    record("usage.bucket", { model: "claude-opus-5-6", output: 9, calls: 1, hour: time(0), ts: late }, { ...ctx, agentId: "root" });
    record("pr.outcome", { prNum: 5, state: "MERGED", openedAt: time(2), mergedAt: time(12), fetchedAt: late, timeline: [] }, ctx);
    record("agent.finished", { agentId: "root", outcome: "merged", finishedAt: time(30) }, ctx);
    const snap = buildSnapshot(ctx);
    assert.equal(snap.endTs, time(30));
    assert.equal(frameAt(snap, time(20)).totals.mergedPrs, 1);
    assert.equal(frameAt(snap, time(20)).totals.own.output ?? 0, 0);
    assert.equal(frameAt(snap, time(30)).hours[0].tokens.output, 9);
  });

  test("GitHub second-precision timestamps, direct issue PRs, stale running gates and landing fix links stay accurate", t => {
    const ctx = fresh(t, { startedAt: time(0), updatedAt: time(0) });
    const gh = (m) => time(m).replace(".000Z", "Z");
    // Direct issue PR targeting main (with GitHub timestamps lacking .000Z + a stale gate_running on merge).
    record("pr.linked", { prNum: 5, issueNum: 3, kind: "issue", writerAgentId: "root", ts: gh(1) }, ctx);
    record("pr.outcome", {
      prNum: 5,
      title: "Direct issue fix",
      state: "MERGED",
      openedAt: gh(1),
      mergedAt: gh(8),
      timeline: [
        { kind: "opened", ts: gh(1), baseBranch: "main" },
        { kind: "gate_passed", check: "CI", headSha: "s1", startedAt: gh(2), ts: gh(6) },
        { kind: "gate_failed", check: "Lint", headSha: "s1", startedAt: "not-a-date", ts: gh(5) },
        { kind: "gate_running", check: "Optional", headSha: "s1", startedAt: gh(7), ts: gh(7) },
        { kind: "merged", ts: gh(8) },
      ],
    }, ctx);
    // Legacy issue PR without baseBranch and without a tackle run.
    record("pr.linked", { prNum: 6, issueNum: 4, kind: "issue", writerAgentId: "root", ts: gh(2) }, ctx);
    record("pr.outcome", {
      prNum: 6,
      title: "Legacy issue PR",
      state: "MERGED",
      openedAt: gh(2),
      mergedAt: gh(9),
      timeline: [
        { kind: "opened", ts: gh(2) },
        { kind: "merged", ts: gh(9) },
      ],
    }, ctx);
    // Landing PR with a round-2 fix link must stay kind === "landing".
    record("pr.linked", { prNum: 70, round: 1, kind: "landing", branch: "tackle/fix/a", writerAgentId: "root", ts: gh(3) }, ctx);
    record("pr.linked", { prNum: 70, round: 2, kind: "fix", writerAgentId: "root", ts: gh(4) }, ctx);

    const snap = buildSnapshot(ctx);
    const mid = frameAt(snap, time(4));
    assert.equal(mid.counters.gatesRunning, 1);
    assert.equal(mid.prs.get("demo/atlas#5").runningGate.check, "CI");

    const end = frameAt(snap, time(10));
    const pr5 = end.prs.get("demo/atlas#5");
    assert.equal(pr5.gates.filter(g => g.check === "CI").length, 1);
    assert.equal(pr5.gates.find(g => g.check === "CI").result, "S");
    assert.equal(pr5.runningGate, null);
    assert.equal(pr5.inRunBranch, false);
    assert.equal(end.counters.gatesStarted, 3);
    assert.equal(end.counters.gatesRunning, 0);
    assert.equal(end.counters.waitingInRunBranch, 0);
    assert.equal(end.counters.changesOnMain, 2);
    assert.equal(end.runBranches.length, 0);
    assert.equal(end.prs.get("demo/atlas#70").kind, "landing");

    // A PR merged into a run branch with GitHub closedAt === mergedAt and no landing PR yet
    // must render "Merged into run branch" (never "Closed without merge" or "straight to main").
    const rbCtx = fresh(t, { startedAt: time(0), updatedAt: time(20) });
    record("pr.linked", { prNum: 12, kind: "direct", writerAgentId: "root", ts: gh(1) }, rbCtx);
    record("pr.outcome", {
      prNum: 12,
      title: "Waiting run-branch change",
      state: "MERGED",
      openedAt: gh(1),
      mergedAt: gh(5),
      closedAt: gh(5),
      timeline: [
        { kind: "opened", ts: gh(1), baseBranch: "tackle/perf/rb" },
        { kind: "merged", ts: gh(5) },
      ],
    }, rbCtx);
    const rbHtml = renderWorkgraphHtml(buildSnapshot(rbCtx));
    const rbEls = new Map();
    class FakeEl {
      children = []; dataset = {}; style = { setProperty() {} };
      append(...n) { this.children.push(...n); }
      replaceChildren(...n) { this.children = n; }
      setAttribute(k, v) { this[k] = v; }
      closest() { return this; }
      querySelector() { return this; }
      querySelectorAll() { return []; }
      createTHead() { return this; }
      createTBody() { return this; }
      insertRow() { const r = new FakeEl(); this.append(r); return r; }
      insertCell() { return this.insertRow(); }
    }
    const grab = id => (rbEls.has(id) || rbEls.set(id, new FakeEl()), rbEls.get(id));
    grab("snapshot").textContent = JSON.stringify(embedded(rbHtml));
    new Script(rbHtml.match(/<script>([\s\S]*?)<\/script>/)[1]).runInNewContext({
      document: { getElementById: grab, createElement: () => new FakeEl(), addEventListener() {} },
      window: { addEventListener() {} },
      performance: { now: () => Date.parse(time(20)) },
      URLSearchParams,
      Option: FakeEl,
      Date: class extends Date { static now() { return Date.parse(time(20)); } },
      setInterval() {},
    });
    const ftitle = grab("ftitle").textContent;
    const stepTexts = grab("steps").children.map(li => li.children.map(c => c.textContent).join(" "));
    assert.doesNotMatch(ftitle, /straight to main/);
    assert.match(ftitle, /waiting in run branch/);
    assert.ok(stepTexts.some(s => /Merged into run branch/.test(s)), stepTexts.join(" | "));
    assert.ok(!stepTexts.some(s => /Closed without merge/.test(s)), stepTexts.join(" | "));

    // A run-branch PR closed without merge stops at its own closedAt (4 min, not 19 min to snapshot end).
    const closedCtx = fresh(t, { startedAt: time(0), updatedAt: time(20) });
    record("pr.linked", { prNum: 13, kind: "issue", issueNum: 9, writerAgentId: "root", ts: gh(1) }, closedCtx);
    record("pr.outcome", {
      prNum: 13,
      title: "Abandoned run-branch PR",
      state: "CLOSED",
      openedAt: gh(1),
      closedAt: gh(5),
      timeline: [
        { kind: "opened", ts: gh(1), baseBranch: "tackle/perf/rb" },
        { kind: "closed", ts: gh(5) },
      ],
    }, closedCtx);
    const closedHtml = renderWorkgraphHtml(buildSnapshot(closedCtx));
    const cEls = new Map();
    const cGrab = id => (cEls.has(id) || cEls.set(id, new FakeEl()), cEls.get(id));
    cGrab("snapshot").textContent = JSON.stringify(embedded(closedHtml));
    new Script(closedHtml.match(/<script>([\s\S]*?)<\/script>/)[1]).runInNewContext({
      document: { getElementById: cGrab, createElement: () => new FakeEl(), addEventListener() {} },
      window: { addEventListener() {} },
      performance: { now: () => Date.parse(time(20)) },
      URLSearchParams,
      Option: FakeEl,
      Date: class extends Date { static now() { return Date.parse(time(20)); } },
      setInterval() {},
    });
    assert.match(cGrab("ftitle").textContent, /Closed without merge after 4 min\./);
  });

  test("the launching run shows the latest tackle run of every lane, and opens by default", async (t) => {
    const ctx = fresh(t);
    const at = (minute) => new Date(Date.parse("2026-01-01T00:00:00Z") + minute * 60_000).toISOString();
    for (const lane of ["atlas1-a", "atlas2-b"])
      record("agent.started", { parentId: "root", kind: "lane", lane, sessionId: "s-" + lane, ts: at(0) }, { ...ctx, agentId: lane });
    const usage = { model: "m", effort: "high", hour: at(0), calls: 1, input: 1, output: 5 };
    record("usage.bucket", usage, { ...ctx, agentId: "atlas1-a" });
    const tackle = (runId, lane, number, minute, repo = "demo/atlas") => {
      const run = startRun({ runsDir: ctx.runsDir, runId, repo, rootAgentId: runId + "-lead", worktree: "/work/" + lane,
        workflowTag: "tackle", startedAt: at(minute), sessionId: "s-" + lane, writePointer: false });
      record("agent.started", { kind: "root", sessionId: "s-" + lane, ts: at(minute) }, run);
      record("tackle.run", { repo, runBranch: runId, startedAt: at(minute), updatedAt: at(minute), issues: [{ number }] }, run);
      record("usage.bucket", usage, run);
      mergeUpward(run);
    };
    tackle("first-try", "atlas1-a", 10, 1);
    tackle("second-try", "atlas1-a", 11, 2);
    tackle("other-lane", "atlas2-b", 20, 3);
    tackle("unrelated", "elsewhere", 30, 1);

    const snap = buildSnapshot(ctx);
    assert.deepEqual([...snap.laneRunIds].sort(), ["other-lane", "second-try"]);
    assert.deepEqual(frameAt(snap, at(5)).working.map((w) => w.number).sort(), [11, 20]);
    // The first lane and its lead are one session, so its usage counts once.
    assert.equal(snap.totals.subtree.output, 10);
    // Choosing a lane shows its tackle run, which another run's ledger holds.
    const lane = buildSnapshot({ ...ctx, agentId: "atlas1-a" });
    assert.deepEqual(lane.laneRunIds, ["second-try"]);
    assert.deepEqual(lane.tackleRuns.map((run) => run.issues.map((issue) => issue.number)), [[11]]);
    assert.equal(lane.totals.subtree.output, 5);
    const chosen = findActiveOrLatestRun({ runsDir: ctx.runsDir, cwd: tmpdir(), env: {}, repo: "demo/atlas" });
    assert.equal(chosen.runId, ctx.runId);
  });

  test("a stop lasts from the round that caused it until its issue is taken up again", (t) => {
    const ctx = fresh(t, { startedAt: time(0), updatedAt: time(0) });
    const round = (issueNum, round, kind, minute, payload = {}) =>
      record("tackle.round", { issueNum, round, kind, payload, ts: time(minute) }, ctx);
    const run = (fields, minute) =>
      record("tackle.run", { repo: "demo/atlas", runBranch: "tackle/atlas1-a/base", ...fields, updatedAt: time(minute) }, ctx);
    const stops = () => buildSnapshot(ctx).tackleRuns[0].stops.map(({ issue, from, until, reason }) =>
      [issue, from.slice(14, 16), until?.slice(14, 16) ?? null, reason]);

    // An older tackle kept no time for a reset, so the next hand-in ends that stop.
    for (const n of [1, 2, 3]) {
      round(7, n, "handin", n * 2, { round: n });
      round(7, n, "review", n * 2 + 1, { round: n, verdict: "FAIL" });
    }
    const strikes = "3 rounds in a row ended without a passing verdict";
    run({ issues: [{ number: 7 }, { number: 8 }] }, 8);
    assert.deepEqual(stops(), [[7, "07", null, strikes]]);
    run({ issues: [{ number: 7, resets: [3] }, { number: 8 }] }, 10);
    assert.deepEqual(stops(), [[7, "07", "10", strikes]]);
    round(7, 4, "handin", 9, { round: 4 });
    round(7, 4, "review", 11, { round: 4, verdict: "FAIL" });
    assert.deepEqual(stops(), [[7, "07", "09", strikes]]);

    // A reset that has a time ends the stop then, and a later stop stays open.
    round(8, 1, "handin", 20, { round: 1, blocked: { reason: "Which port?", needsHuman: true } });
    round(8, 1, "abort", 21, { reason: "Which port?" });
    round(8, 1, "reset", 25);
    round(8, 2, "handin", 30, { round: 2, blocked: { reason: "Which host?", needsHuman: true } });
    run({ issues: [{ number: 7, resets: [3] }, { number: 8, resets: [1] }], abort: null }, 31);
    assert.deepEqual(stops().slice(1), [[8, "20", "25", "Which port?"], [8, "30", null, "Which host?"]]);

    // Issue 0 is the landing.
    run({ issues: [{ number: 7 }], landing: { pr: 50, blocked: { reason: "Approval expired" } } }, 40);
    assert.deepEqual(stops().at(-1), [0, "40", null, "Approval expired"]);
    round(0, 1, "block", 35, { reason: "Approval expired" });
    assert.deepEqual(stops().at(-1), [0, "35", null, "Approval expired"]);
    round(0, 1, "unblock", 45);
    run({ issues: [{ number: 7 }], landing: { pr: 50 } }, 45);
    assert.deepEqual(stops().at(-1), [0, "35", "45", "Approval expired"]);
  });

  test("a PR or an agent that two runs recorded counts once, and keeps the better record", (t) => {
    const ctx = fresh(t, { startedAt: time(0), updatedAt: time(0) });
    record("agent.started", { parentId: "root", kind: "lane", lane: "atlas1-a", ts: time(1) }, { ...ctx, agentId: "atlas1-a" });
    const run = startRun({ runsDir: ctx.runsDir, runId: "lane-run", repo: "demo/atlas", rootAgentId: "lead",
      worktree: "/work/atlas1-a", workflowTag: "tackle", startedAt: time(1), updatedAt: time(1), writePointer: false });
    record("pr.linked", { prNum: 5, kind: "direct", writerAgentId: "root", ts: time(5) }, ctx);
    record("pr.outcome", { prNum: 5, title: "Parse", state: "OPEN", openedAt: time(5), fetchedAt: time(30), timeline: [] }, ctx);
    record("pr.linked", { prNum: 5, kind: "issue", issueNum: 3, writerAgentId: "lead", ts: time(5) }, run);
    record("pr.outcome", { prNum: 5, title: "Parse", state: "MERGED", openedAt: time(5), mergedAt: time(9), fetchedAt: time(10), timeline: [] }, run);
    // Tackle merged this one, but GitHub's answer never arrived.
    record("pr.linked", { prNum: 6, kind: "issue", issueNum: 4, writerAgentId: "lead", ts: time(11) }, run);
    record("tackle.round", { issueNum: 4, round: 1, kind: "merge", payload: { pr: 6 }, ts: time(14) }, run);
    record("tackle.run", { repo: "demo/atlas", runBranch: "tackle/atlas1-a/base", startedAt: time(1), updatedAt: time(20),
      issues: [{ number: 3, merged: { pr: 5 } }, { number: 4, merged: { pr: 6 } }, { number: 9 }] }, run);
    record("agent.finished", { outcome: "merged", verdict: "PASS", ts: time(25) }, run);
    mergeUpward(run);

    const snapshot = buildSnapshot(ctx);
    assert.equal(snapshot.events.filter((e) => e.type === "pr.linked" && e.data.pr_num === 5).length, 1);
    const at = (minute) => frameAt(snapshot, time(minute));
    assert.equal(at(8).prs.get("demo/atlas#5").issueNum, 3);
    assert.equal(at(8).prs.get("demo/atlas#5").merged, false);
    assert.equal(at(9).prs.get("demo/atlas#5").mergedAt, time(9));
    assert.equal(at(13).prs.get("demo/atlas#6").merged, false);
    assert.equal(at(14).prs.get("demo/atlas#6").mergedAt, time(14));
    assert.equal(snapshot.totals.mergedPrs, 2);
    // The lane ends with its tackle lead.
    assert.equal(at(24).agents.get("atlas1-a").outcome, undefined);
    assert.equal(at(25).agents.get("atlas1-a").outcome, "merged");
  });

  test("a failed call is shown when it failed, and leaving out the other calls keeps every alert", (t) => {
    const ctx = fresh(t, { startedAt: time(0), updatedAt: time(0) });
    const id = "pane-w1-00000000-0000-4000-8000-000000000001";
    const pane = { ...ctx, agentId: id };
    const call = (callId, minute, fields) =>
      record("tool.call", { callId, toolName: "shell", ts: time(minute), ...fields }, pane);
    record("agent.started", { parentId: "root", kind: "pane", ts: time(1) }, pane);
    call("slow", 2, { status: "fail", exitCode: 1, durationMs: 60_000, errorPreview: "no such file" });
    record("error", { errorId: "slow", toolCallId: "slow", category: "tool", messagePreview: "no such file", ts: time(5) }, pane);
    call("open", 6, { status: "pending" });
    record("error", { errorId: "open", toolCallId: "open", category: "tool", messagePreview: "still running", ts: time(7) }, pane);
    call("fine", 8, { status: "pass", exitCode: 0, durationMs: 60_000 });

    const open = buildSnapshot(ctx);
    const failed = open.events.find((e) => e.data.status === "fail");
    assert.equal(failed.ts, time(5));
    assert.equal(failed.data.started_at, time(2));
    assert.deepEqual(open.events.filter((e) => e.type === "error").map((e) => e.data.error_id), ["open"]);
    const peek = (snapshot) => snapshot.alerts[0].commands.filter((command) => /pane-agent/.test(command));
    assert.match(peek(open)[0], /pane-agent\.mjs'? peek --name w1$/);

    const short = buildSnapshot({ ...ctx, calls: false });
    assert.equal(short.omittedCalls, 2);
    assert.equal(open.omittedCalls, 0);
    const shown = (snapshot) => snapshot.alerts.map((alert) => [alert.kind, alert.group, snapshot.events[alert.index].ts]);
    assert.deepEqual(shown(short), shown(open));
    assert.deepEqual(shown(short), [["Tool failure", "command", time(5)], ["Error", "command", time(7)]]);

    // A wait that timed out is no finish when the pane went on afterwards.
    record("agent.finished", { outcome: "timeout", verdict: "timeout", ts: time(4) }, pane);
    const finished = buildSnapshot(ctx);
    assert.equal(finished.events.find((e) => e.type === "agent.finished").ts, time(9));
    assert.deepEqual(peek(finished), []);
  });

  test("the version changes only when a run or one of its lanes' runs does", (t) => {
    const ctx = fresh(t);
    record("agent.started", { parentId: "root", kind: "lane", lane: "atlas1-a" }, { ...ctx, agentId: "atlas1-a" });
    const run = startRun({ runsDir: ctx.runsDir, runId: "lane-run", repo: "demo/atlas", rootAgentId: "lead",
      worktree: "/work/atlas1-a", workflowTag: "tackle", writePointer: false });
    record("tackle.run", { repo: "demo/atlas", runBranch: "tackle/atlas1-a/base", issues: [{ number: 3 }] }, run);
    mergeUpward(run);
    const first = snapshotVersion(ctx);
    assert.equal(snapshotVersion(ctx), first);
    assert.equal(buildSnapshot(ctx).version, first);
    record("lane.status", { handle: "atlas1-a", kind: "PR" }, run);
    assert.notEqual(snapshotVersion(ctx), first);
  });
}
