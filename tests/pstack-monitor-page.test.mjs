import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openMonitorPage, recorder, time } from "./fixtures/monitor.mjs";

const here = fileURLToPath(import.meta.url);
const skills = fileURLToPath(new URL("../plugins/pstack/skills/", import.meta.url));

if (process.versions.bun) {
  const { test } = await import("bun:test");
  test("Run monitor page tests using the ledger's Node SQLite runtime", () => {
    const run = spawnSync("node", ["--test", here], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stdout + run.stderr);
  }, 60000);
} else {
  const { test } = await import("node:test");
  const { startRun, record, mergeUpward } = await import(join(skills, "poteto-mode/scripts/ledger.mjs"));
  const { buildSnapshot } = await import(join(skills, "pstack-monitor/scripts/query.mjs"));
  const { renderWorkgraphHtml } = await import(join(skills, "pstack-monitor/scripts/render.mjs"));
  const { fresh, tackleRun } = recorder({ startRun, record });

  // The page of a run that is still going on, an hour after its start.
  function open(ctx, { liveMode = true, end = 60, ...options } = {}) {
    const snapshot = (url = "") =>
      ({ ...buildSnapshot({ ...ctx, calls: /calls=1/.test(url) }), endTs: time(end) });
    const page = openMonitorPage(renderWorkgraphHtml(snapshot(), { liveMode }),
      { snapshot, now: Date.parse(time(end)), ...options });
    page.advance(0);
    const buttons = (id) => page.get(id).querySelectorAll("button");
    return Object.assign(page, {
      goTo(minute) {
        page.get("scrubber").value = Date.parse(time(minute)) - Date.parse(snapshot().startTs);
        page.get("scrubber").oninput();
        page.advance(0);
      },
      button: (id, text) => buttons(id).find((node) => node.text.includes(text)),
      tab: (id) => {
        page.get(id).click();
        return page.get("timeline").text;
      },
    });
  }

  const gate = (kind, from, to, sha = "a") =>
    ({ kind: "gate_" + kind, check: "slow", headSha: sha, startedAt: time(from), ts: time(to ?? from) });

  // Four lanes at minute 60. atlas1-a has a PR in its gates, atlas2-b asks for
  // a port, atlas3-c landed, and atlas4-d's landing PR fell out of the queue.
  function fourLanes(t) {
    const ctx = fresh(t, { startedAt: time(0), updatedAt: time(0) });
    const lanes = Object.fromEntries(["atlas1-a", "atlas2-b", "atlas3-c", "atlas4-d"].map((name) => {
      record("agent.started", { parentId: "root", kind: "lane", lane: name, ts: time(0) }, { ...ctx, agentId: name });
      return [name, startRun({ runsDir: ctx.runsDir, runId: name + "-run", repo: "demo/atlas", rootAgentId: name + "-lead",
        worktree: "/work/" + name, workflowTag: "tackle", startedAt: time(0), updatedAt: time(0), writePointer: false })];
    }));
    const coder = { ...lanes["atlas1-a"], agentId: "pane-coder-00000000-0000-4000-8000-000000000001" };
    record("agent.started", { parentId: "atlas1-a-lead", kind: "pane", role: "feature", issueNum: 2, model: "gpt-6.3-astra",
      effort: "high", ts: time(22) }, coder);
    record("tool.call", { callId: "one", toolName: "shell", status: "fail", exitCode: 1, ts: time(24) }, coder);
    record("tool.call", { callId: "two", toolName: "shell", status: "pass", exitCode: 0, ts: time(25) }, coder);
    tackleRun(lanes["atlas1-a"], "atlas1-a", [1, 2, 3], [
      [11, 1, 5, 20, null, [gate("failed", 6, 9), gate("passed", 10, 18, "b")]],
      [12, 2, 30, null, null, [gate("started", 50)]],
    ]);
    record("pr.linked", { prNum: 12, issueNum: 2, kind: "issue", writerAgentId: coder.agentId, ts: time(30) }, coder);
    tackleRun(lanes["atlas2-b"], "atlas2-b", [4], []);
    record("tackle.round", { issueNum: 4, round: 1, kind: "handin", ts: time(40),
      payload: { round: 1, blocked: { reason: "Which port?", needsHuman: true } } }, lanes["atlas2-b"]);
    tackleRun(lanes["atlas3-c"], "atlas3-c", [5], [[15, 5, 2, 8], [55, "landing", 9, 15]]);
    record("agent.finished", { outcome: "done", ts: time(16) }, lanes["atlas3-c"]);
    tackleRun(lanes["atlas4-d"], "atlas4-d", [6], [[16, 6, 2, 8], [56, "landing", 9, null, null,
      [{ kind: "queued", ts: time(20) }, { kind: "queue_dropped", reason: "failed_checks", ts: time(35) }]]]);
    record("lane.status", { handle: "atlas1-a", kind: "QUESTION", detail: "Keep the old flag?", ts: time(26) }, ctx);
    record("lane.status", { handle: "atlas1-a", kind: "PR", ts: time(30) }, ctx);
    record("decision", { phase: "fix", decision: "Go on", why: "test", evidence: "none", result: "none", ts: time(60) }, lanes["atlas1-a"]);
    Object.values(lanes).forEach(mergeUpward);
    return { ctx, lanes };
  }
  const laneRows = (page) => page.get("lanes").children.map((node) => node.text);

  test("the lane list follows the replay, and a lane opens its dot, its record and its change", (t) => {
    const page = open(fourLanes(t).ctx);
    assert.deepEqual(laneRows(page), [
      "atlas2-b Needs you Stopped at #4: Which port? for 20 min · 0 of 1 merged",
      "atlas4-d Needs you Landing PR #56: Left the merge queue: failed checks for 25 min · 1 of 1 merged",
      "atlas1-a Working #2 in PR #12: slow running for 10 min · last activity 0 s ago · 1 of 3 merged",
      "1 finished lane atlas3-c Landed Landed in #55 45 min ago · 1 of 1 merged",
    ]);
    assert.equal(page.get("lanes").children.at(-1).open, false);
    assert.equal(page.get("lead").text, "1 on main in #55 · 1 in a landing PR, #56 · 1 merged, waiting to land · 1 in work · 2 lanes need you");

    page.button("lanes", "atlas1-a").click();
    assert.match(page.get("tip").text, /^atlas1-a Status Working · #2 in PR #12: slow running Merged 1 of 3/);
    assert.match(page.get("detail").text, /^atlas1-a · /);
    assert.match(page.get("ftitle").text, /^Issue #2, PR #12: PR 12\./);
    assert.equal(page.scrolledTo, "mapScroll");
    // A landed lane has no row on the map. Its landing PR on main stands for it.
    page.button("lanes", "atlas3-c").click();
    assert.match(page.get("tip").text, /^PR 55 Lane atlas3-c Landing PR #55/);

    page.goTo(10);
    assert.deepEqual(laneRows(page).map((text) => text.split(" for ")[0]), [
      "atlas1-a Working #1 in PR #11: slow running",
      "atlas2-b Working Working on #4 Issue 4",
      "atlas3-c Landing Landing PR #55: Waiting",
      "atlas4-d Landing Landing PR #56: Waiting",
    ]);
  });

  test("what waits for the owner comes before failures, and failed commands stay behind a count", (t) => {
    const { ctx, lanes } = fourLanes(t);
    record("sync.watermark", { host: "build-host", status: "unreachable", error: "offline", updatedAt: time(50) }, lanes["atlas1-a"]);
    mergeUpward(lanes["atlas1-a"]);
    const page = open(ctx);
    assert.equal(page.get("alertsTab").text, "Alerts (3 need you, 0 failures)");
    const text = page.tab("alertsTab");
    const order = ["Needs you", "atlas2-b · Stopped at #4", "atlas4-d · Landing PR #56", "No news · atlas1-a · build-host · offline",
      "Failures None.", "Earlier requests", "Keep the old flag?", "Show 1 failed command"].map((part) => text.indexOf(part));
    assert.ok(order.every((at, i) => at > (order[i - 1] ?? -1)), order + " in " + text);
    assert.doesNotMatch(text, /shell · fail/);
    page.button("timeline", "Show 1 failed command").click();
    assert.match(page.get("timeline").text, /Hide 1 failed command coder · shell · fail/);
    page.button("timeline", "atlas2-b").click();
    assert.match(page.get("tip").text, /^atlas2-b Status Needs you · Stopped at #4: Which port\?/);
    page.button("timeline", "No news").click();
    assert.match(page.get("detail").text, /^sync\.watermark · .* host build-host/);
    // The question was open for four minutes.
    page.goTo(27);
    assert.match(page.get("timeline").text, /^Needs you atlas1-a · QUESTION: Keep the old flag\?/);
  });

  test("an open request from before the shown window can still be opened", (t) => {
    const ctx = fresh(t, { startedAt: time(0), updatedAt: time(0) });
    record("lane.status", { handle: "atlas9-z", kind: "BLOCKED", detail: "No disk left", ts: time(5) }, ctx);
    record("decision", { phase: "fix", decision: "Later", why: "test", evidence: "none", result: "none", ts: time(50) }, ctx);
    const page = open({ ...ctx, since: time(30) });
    assert.match(page.tab("alertsTab"), /No disk left/);
    page.button("timeline", "No disk left").click();
    assert.match(page.get("detail").text + page.get("tip").text, /No disk left/);
  });

  test("chart marks and the hour's numbers follow the replay between two drawings of the page", (t) => {
    const page = open(fourLanes(t).ctx);
    page.goTo(20);
    const mark = () => Number(page.get("gateSvg").children.at(-1).getAttribute("x"));
    const before = [mark(), page.get("tokSvg").children.at(-1).getAttribute("x")];
    assert.match(page.get("gateHour").text, /: 2 PR gates, 1 in the merge queue, 1 failed$/);
    page.get("speed").value = "60";
    page.get("play").click();
    page.drawings = 0;
    page.advance(500);
    assert.ok(mark() > before[0], "the gate chart's mark moves by 30 seconds");
    assert.ok(Number(page.get("tokSvg").children.at(-1).getAttribute("x")) > Number(before[1]));
    assert.equal(Number(page.get("scrubGates").value), 20 * 60_000 + 30_000);
  });

  test("milestones name what happened, and the buttons and keys move between them", (t) => {
    const page = open(fourLanes(t).ctx);
    page.goTo(24);
    const caption = () => page.get("cap").text.replace(/^.*?M · /, "");
    page.get("next").click();
    assert.equal(caption(), "atlas1-a · QUESTION: Keep the old flag?");
    page.press("]");
    assert.equal(caption(), "atlas1-a · #12 opens for #2");
    page.press("]");
    assert.equal(caption(), "atlas4-d · #56 leaves the merge queue: failed checks");
    page.goTo(21);
    assert.equal(caption(), "atlas1-a · #11 merges to the run branch, work starts on #2 · atlas4-d · #56 enters the merge queue");
    const [ink, good, bad] = page.get("marks").children.map((path) => path.getAttribute("d").split("M").length - 1);
    assert.deepEqual([ink > 5, good, bad], [true, 1, 4]);
  });

  test("a source that stops answering shows next to LIVE until it answers again", async (t) => {
    const page = open(fourLanes(t).ctx);
    const hear = (refresh, version) => page.stream.onmessage({ data: JSON.stringify({ version, refresh }) });
    const { version: same } = JSON.parse(page.document.getElementById("snapshot").textContent);
    assert.equal(page.get("stale").text, "");
    hear({ at: time(61), okAt: time(50), failures: [
      { runId: "atlas2-b-run", host: "build-host", status: "unreachable", error: "ssh timed out" },
      { runId: "atlas4-d-run", status: "sync-failed", error: "gh is missing" },
    ] }, same);
    assert.match(page.get("stale").text,
      /^Not up to date · atlas2-b · build-host · ssh timed out · and 1 more · Last complete refresh .*:50/);
    assert.equal(page.requests.length, 0);
    hear({ at: time(63), okAt: time(63), failures: [] }, same);
    assert.equal(page.get("stale").text, "");
    assert.equal(page.requests.length, 0);
  });

  test("the page asks for successful calls only when they are wanted, and a new run forgets the time filter", async (t) => {
    const { ctx } = fourLanes(t);
    const page = open({ ...ctx, since: time(5) });
    assert.match(page.get("callsText").text, /^Tool calls \(1\)$/);
    assert.doesNotMatch(page.get("timeline").text, /shell · pass/);
    page.get("play").click();
    page.get("calls").checked = true;
    page.get("calls").onchange();
    await new Promise(setImmediate);
    assert.match(page.requests[0], /^\/api\/snapshot\?run=live&agent=&since=2026-11-05T12%3A05%3A00\.000Z&all=0&calls=1$/);
    assert.match(page.get("timeline").text, /shell · pass/);
    // The call that came along is old, so it is not news.
    assert.equal(page.get("badge").text, "");

    page.get("scope").value = "atlas1-a";
    page.get("scope").onchange();
    assert.equal(String(page.location.search), "run=live&agent=atlas1-a&since=2026-11-05T12%3A05%3A00.000Z&all=0");
    page.get("runs").value = "atlas3-c-run";
    page.get("runs").onchange();
    assert.equal(String(page.location.search), "run=atlas3-c-run&agent=&all=0");
  });

  test("a dot's details stay open when it is selected, by pointer or keyboard, and keep clear of the edges", (t) => {
    const page = open(fourLanes(t).ctx);
    const map = page.get("map");
    const press = (key) => map.onkeydown({ key, preventDefault() {} });
    const seen = [];
    do {
      press("ArrowRight");
      seen.push(page.get("tip").text);
    } while (seen.length < 60 && (seen.length < 2 || seen.at(-1) !== seen[0]));
    assert.equal(new Set(seen).size, seen.length - 1, "every node once, then the first again");
    for (const part of [/^atlas1-a Status/, /Issue #2 PR #12/, /^Issue 3 .* Waiting for its turn/, /^Issue 4 .* Stopped: Which port\? · 20 min/, /^PR 55 .*Landing PR #55/, /Landing PR #56/])
      assert.ok(seen.some((text) => part.test(text)), part + " in " + seen.join("\n"));
    const { style, offsetWidth, offsetHeight } = page.get("tip");
    const walkTo = (title) => {
      for (let i = 0; i < 60 && !title.test(page.get("tip").text); i++) press("ArrowLeft");
      return [parseFloat(style.left), parseFloat(style.top)];
    };
    // The run branch also has a hollow dot for #12, further to the right.
    assert.ok(walkTo(/^Issue 2 /)[0] < 288, style.left);
    const [left, top] = walkTo(/^PR 55/);
    assert.ok(left + offsetWidth <= 960, style.left);
    assert.ok(top + offsetHeight <= parseFloat(map.style.height), style.top);

    map.onpointerleave();
    assert.equal(page.get("tip").hidden, false);
    page.press("Escape");
    assert.equal(page.get("tip").hidden, true);
  });

  test("time before a PR counts as coding only when its own writer was at work", (t) => {
    const page = open(fourLanes(t).ctx);
    const rows = (number) => {
      page.get("pick").value = "demo/atlas#" + number;
      page.get("pick").onchange();
      return page.get("tl").querySelectorAll("div").filter((node) => node.classList.contains("tl-label")).map((node) => node.text);
    };
    // The coder started at minute 22 and opened #12 at minute 30. The lane's
    // lead handed in #11, and nothing says who wrote it.
    assert.deepEqual(rows(12).slice(0, 2), ["Coding", "Its own PR"]);
    assert.match(page.get("steps").text, /^−8 min Writer starts \(8 min before the PR opened\)/);
    assert.deepEqual(rows(11).slice(0, 2), ["Before the PR", "Its own PR"]);
    assert.match(page.get("steps").text, /^−5 min Work on the issue starts/);
  });

  test("nothing is drawn while nothing moves", (t) => {
    const page = open(fourLanes(t).ctx);
    const drawn = (action) => {
      page.drawings = 0;
      action();
      return page.drawings;
    };
    const wait = (times, ms) => () => { for (let i = 0; i < times; i++) page.advance(ms); };
    // #12's ring fills once a second while its gate runs.
    assert.equal(drawn(wait(16, 125)), 2);
    page.get("play").click();
    page.advance(125);
    assert.equal(drawn(wait(40, 125)), 0);
    // A jump moves the dots, which then come to rest.
    assert.ok(drawn(() => page.goTo(59)) > 0);
    wait(20, 125)();
    assert.equal(drawn(wait(40, 125)), 0);
  });

  test("finished work stays folded, and what the reader opens stays open", (t) => {
    const page = open(fourLanes(t).ctx);
    const finished = () => page.get("lanes").children.at(-1);
    finished().children[0].click();
    finished().open = true;
    page.goTo(58);
    assert.equal(finished().open, true);

    const names = () => page.get("tree").querySelectorAll("strong").map((node) => node.text);
    const toggle = (name) => page.get("tree").querySelectorAll("button")
      .find((node) => node.getAttribute("aria-label") === "Agents under " + name);
    assert.ok(names().includes("coder"), names().join());
    toggle("atlas1-a").click();
    assert.ok(!names().includes("coder"), names().join());
    page.goTo(57);
    assert.ok(!names().includes("coder"), names().join());

    page.get("activeOnly").checked = true;
    page.get("activeOnly").onchange();
    assert.equal(names().includes("atlas3-c"), false, names().join());
    assert.match(page.get("activeCount").text, /^Active only \(\d+ of \d+\)$/);
  });

  test("a replay can skip quiet times, and ends with the last event", (t) => {
    const ctx = fresh(t, { startedAt: time(0), updatedAt: time(0) });
    tackleRun(ctx, "atlas1-a", [1, 2], [[11, 1, 5, 20]]);
    record("decision", { phase: "fix", decision: "Go on", why: "test", evidence: "none", result: "none", ts: time(50) }, ctx);
    const page = open(ctx, { end: 600 });
    const minute = () => Number(page.get("scrubber").value) / 60_000;
    page.goTo(6);
    page.get("speed").value = "60";
    page.get("skip").checked = true;
    page.get("play").click();
    page.advance(125);
    assert.equal(minute(), 19);
    page.advance(1000);
    assert.equal(minute(), 49);
    page.advance(1000);
    assert.equal(page.get("mode").text, "Following live");
  });

  test("a long list of failures starts short", (t) => {
    const ctx = fresh(t, { startedAt: time(0), updatedAt: time(0) });
    for (let i = 0; i < 150; i++)
      record("error", { errorId: "e" + i, category: "hook", messagePreview: "failure " + i, ts: time(i / 4) }, ctx);
    const page = open(ctx);
    page.tab("alertsTab");
    const cards = () => page.get("timeline").children.filter((node) => node.classList.contains("alert")).length;
    assert.ok(cards() < 100);
    assert.match(page.get("timeline").text, /failure 149 .*failure 148 /);
    page.get("more").click();
    assert.equal(cards(), 150);
    assert.equal(page.get("more").hidden, true);
  });

  test("the chosen theme is kept for the next run", (t) => {
    const { ctx } = fourLanes(t);
    const storage = new Map();
    const page = open(ctx, { storage });
    page.get("theme").click();
    const next = open(ctx, { storage });
    assert.equal(next.document.documentElement.dataset.theme, "dark");
  });
}
