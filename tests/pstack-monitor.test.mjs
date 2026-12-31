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
  const { buildSnapshot, findActiveOrLatestRun, listRuns } = await import(join(scripts, "query.mjs"));
  const { renderWorkgraphHtml, frameAt } = await import(join(scripts, "render.mjs"));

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
    assert.equal(pr.stage, 1);
    assert.equal(pr.failed, true);
    assert.equal(pr.merged, false);
    assert.equal(pr.history.at(-1).data.merged_at, undefined);
    assert.equal(at(15).prs.get(pr.key).writer, "pane");
    assert.equal(at(16).prs.get(pr.key).stage, 2);
    assert.equal(at(18).prs.get(pr.key).stage, 5);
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
    assert.equal(at(8).prs.get("demo/atlas#42").history.length, 8);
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
    const html = renderWorkgraphHtml(buildSnapshot(ctx), { liveMode: true });
    const stream = {};
    const elements = new Map();
    class Element {
      children = [];
      dataset = {};
      style = { setProperty() {} };
      append(...nodes) { this.children.push(...nodes); }
      replaceChildren(...nodes) { this.children = nodes; }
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
    let tick, now = Date.now();
    new Script(html.match(/<script>([\s\S]*?)<\/script>/)[1]).runInNewContext({
      document: { getElementById: get, createElement: () => new Element(), addEventListener() {} },
      window: { addEventListener() {} }, performance: { now: () => now }, URLSearchParams, Option: Element,
      Date: class extends Date { static now() { return now; } },
      EventSource: class { constructor() { return stream; } },
      fetch: async () => ({ ok: true, json: async () => buildSnapshot(ctx) }),
      setInterval: fn => { tick = fn; },
    });
    await stream.onopen();
    assert.equal(get("live").textContent, "LIVE");
    assert.equal(get("mode").textContent, "Following live");
    const rows = get("groups").children[0].children[0].children;
    assert.equal(rows[1].children.at(-1).textContent, "not reported");
    get("play").onclick();
    const position = get("scrubber").value;
    now += 5000;
    record("decision", { phase: "debug", decision: "Check pause", why: "test", evidence: "events", result: "done" }, ctx);
    await stream.onmessage();
    assert.equal(get("badge").textContent, "1 new event");
    assert.equal(get("scrubber").value, position);
    assert.ok(get("scrubber").max > position);
    get("speed").value = "60";
    get("play").onclick();
    now += 1000;
    tick();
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
}
