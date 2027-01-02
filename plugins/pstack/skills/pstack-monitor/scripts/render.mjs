import { readFileSync } from "node:fs";

const template = readFileSync(
  new URL("../template.html", import.meta.url),
  "utf8",
);

// This pure function also runs in the offline page. Every panel sees the same prefix.
export function frameAt(snapshot, at) {
  const instant = new Date(at).toISOString();
  const agents = new Map(),
    prs = new Map(),
    hosts = new Map(),
    lanes = new Map();
  const buckets = [],
    hours = new Map(),
    events = [];
  const fields = {
    input: "input_tokens",
    output: "output_tokens",
    cacheRead: "cache_read_tokens",
    cacheWrite: "cache_write_tokens",
  };
  const causes = ["gate", "review", "queue", "flaky"];
  const vendors = ["claude", "gemini", "gpt", "other"];
  const safeMs = (value) => {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  };
  const safeIso = (value, fallback = instant) => {
    const ms = safeMs(value);
    return ms == null ? fallback : new Date(ms).toISOString();
  };
  const hour = (ts) => safeIso(ts, instant).slice(0, 13);
  function vendorOf(model, harness) {
    const text = String(model || harness || "").toLowerCase();
    if (/claude|opus|sonnet|haiku|fable/.test(text)) return "claude";
    if (/gemini|neon|carbon|helium|hydrogen|\bagy\b/.test(text))
      return "gemini";
    if (/\bgpt\b|gpt-|codex|^o[134](?:-|$)|-sol\b|-astra\b/.test(text))
      return "gpt";
    return "other";
  }
  function bin(ts) {
    const key = hour(ts);
    if (!hours.has(key))
      hours.set(key, {
        hour: key,
        gates: 0,
        queue: 0,
        failures: 0,
        landingFailures: 0,
        queueFailures: 0,
        buckets: [],
        vendorBuckets: { claude: [], gemini: [], gpt: [], other: [] },
      });
    return hours.get(key);
  }

  function change(event) {
    const { data: row, ts, type } = event;
    const key = row.repo + "#" + row.pr_num;
    if (!prs.has(key))
      prs.set(key, {
        key,
        repo: row.repo,
        number: row.pr_num,
        stage: 0,
        kind: "direct",
        inRunBranch: false,
        issueNum: null,
        branch: null,
        baseBranch: null,
        openedAt: null,
        mergedAt: null,
        closedAt: null,
        landingKey: null,
        kids: [],
        gates: [],
        reviews: [],
        queueSpans: [],
        latestBad: false,
        runningGate: null,
        history: [],
        failures: {},
        merged: false,
        closed: false,
      });
    const pr = prs.get(key);
    const kind = String(row.kind ?? "")
      .toLowerCase()
      .replace(/[. -]/g, "_");
    if (type !== "pr.outcome" || kind !== "gate_started")
      pr.history.push(event);
    if (type === "pr.linked") {
      if (row.round === 1) pr.owner = row;
      else pr.retried = true;
      pr.writer = row.writer_agent_id;
      pr.issueNum ??= row.issue_num ?? null;
      pr.branch ??= row.branch ?? null;
      if (/landing/i.test(row.kind)) {
        pr.kind = "landing";
        pr.stage = 3;
      } else if (pr.kind !== "landing" && (row.round === 1 || !pr.owner)) {
        if (row.kind === "issue" || row.issue_num != null) {
          pr.kind = "issue";
          pr.stage = 0;
        } else {
          pr.kind = "direct";
          pr.stage = 0;
        }
      }
      return;
    }
    pr.title = row.title ?? pr.title;
    if (row.baseBranch) pr.baseBranch = row.baseBranch;
    const status = String(
      row.status ?? row.conclusion ?? row.state ?? "",
    ).toLowerCase();
    const queue = /queue|dequeue|merge_group/.test(kind);
    const gate = /gate|check/.test(kind);
    const cancelled =
      kind === "gate_cancelled" ||
      status === "cancelled" ||
      status === "canceled";
    const started = kind === "gate_started" || kind === "gate_running";
    const failed =
      !cancelled &&
      !started &&
      (/fail|error|drop|reject|changes_requested|timed_out|removed/.test(
        status,
      ) ||
        /drop|fail|reject|changes_requested/.test(kind) ||
        row.failed === true);
    if (kind === "summary") {
      for (const cause of causes) pr.failures[cause] = !!row[cause + "_failed"];
      pr.openedAt ??= row.opened_at ?? null;
      pr.mergedAt ??= row.merged_at ?? null;
      pr.closedAt ??= row.closed_at ?? null;
      pr.merged = !!row.merged_at || status === "merged";
      pr.closed = !pr.merged && status === "closed";
      if (pr.merged) pr.stage = 5;
      if (pr.merged || pr.closed) pr.runningGate = null;
      return;
    }
    if (kind === "open" || kind === "opened") {
      pr.openedAt ??= ts;
    }
    const isQueueCheck =
      queue || /merge[-_ ]?queue|merge_group/i.test(String(row.check ?? ""));
    if (started) {
      const startTs = safeIso(row.startedAt, ts);
      const startMs = safeMs(startTs);
      const existing = pr.gates.find(
        (g) =>
          g.result === "R" &&
          g.check === (row.check ?? null) &&
          g.headSha === (row.headSha ?? null) &&
          safeMs(g.startedAt) === startMs,
      );
      if (!existing) {
        const entry = {
          check: row.check ?? null,
          headSha: row.headSha ?? null,
          startedAt: startTs,
          endAt: null,
          result: "R",
          isQueue: isQueueCheck,
          counted: true,
        };
        pr.gates.push(entry);
        if (!pr.merged && !pr.closed) pr.runningGate = entry;
        pr.latestBad = false;
        const slot = bin(entry.startedAt);
        if (isQueueCheck) {
          const activeSpan = pr.queueSpans.findLast(
            (q) => !q.left && q.countedSlot,
          );
          if (activeSpan) {
            activeSpan.countedSlot.queue = Math.max(
              0,
              activeSpan.countedSlot.queue - 1,
            );
            activeSpan.countedSlot = null;
          }
          slot.queue++;
        } else slot.gates++;
      }
      if (pr.stage < 1) pr.stage = 1;
      return;
    }
    if (gate) {
      const result = failed ? "F" : cancelled ? "C" : "S";
      const startTs = safeIso(row.startedAt, ts);
      const rowStartMs = safeMs(row.startedAt);
      let open = null;
      for (let i = pr.gates.length - 1; i >= 0; i--) {
        const g = pr.gates[i];
        if (
          g.result === "R" &&
          (g.check ?? null) === (row.check ?? null) &&
          (g.headSha ?? null) === (row.headSha ?? null) &&
          (rowStartMs == null || safeMs(g.startedAt) === rowStartMs)
        ) {
          open = g;
          break;
        }
      }
      if (open) {
        open.endAt = ts;
        open.result = result;
      } else {
        pr.gates.push({
          check: row.check ?? null,
          headSha: row.headSha ?? null,
          startedAt: startTs,
          endAt: ts,
          result,
          isQueue: isQueueCheck,
          counted: true,
        });
        const slot = bin(startTs);
        if (isQueueCheck) {
          const activeSpan = pr.queueSpans.findLast(
            (q) => !q.left && q.countedSlot,
          );
          if (activeSpan) {
            activeSpan.countedSlot.queue = Math.max(
              0,
              activeSpan.countedSlot.queue - 1,
            );
            activeSpan.countedSlot = null;
          }
          slot.queue++;
        } else slot.gates++;
      }
      pr.runningGate =
        pr.merged || pr.closed
          ? null
          : (pr.gates.findLast((g) => g.result === "R") ?? null);
      if (failed) {
        pr.latestBad = true;
        const slot = bin(ts);
        slot.failures++;
        if (isQueueCheck) {
          slot.queueFailures++;
          const activeSpan = pr.queueSpans.findLast((q) => !q.left);
          if (activeSpan) activeSpan.failedCounted = true;
        } else if (pr.kind === "landing") slot.landingFailures++;
      }
    } else if (queue) {
      const slot = bin(ts);
      if (kind === "queued") {
        const countNow = !pr.queued;
        pr.queueSpans.push({
          entered: ts,
          left: null,
          reason: null,
          countedSlot: countNow ? slot : null,
          failedCounted: false,
        });
        if (countNow) slot.queue++;
        pr.queued = true;
      } else if (kind === "queue_merged") {
        const span = pr.queueSpans.findLast((q) => !q.left);
        if (span) {
          span.left = ts;
          span.reason = "merged";
        }
        pr.queued = false;
      } else if (failed) {
        const span = pr.queueSpans.findLast((q) => !q.left);
        const alreadyCounted = Boolean(span?.failedCounted);
        if (span) {
          span.left = ts;
          span.reason = row.reason ?? "failed_checks";
        }
        if (!pr.queued) slot.queue++;
        pr.queued = false;
        pr.latestBad = true;
        if (!alreadyCounted) {
          slot.failures++;
          slot.queueFailures++;
        }
      } else {
        slot.queue++;
        pr.queued = true;
      }
    } else if (kind.startsWith("review")) {
      const verdict = /changes_requested/.test(kind)
        ? "changes_requested"
        : /dismissed/.test(kind)
          ? "dismissed"
          : /approved/.test(kind)
            ? "approved"
            : "commented";
      pr.reviews.push({ ts, verdict });
      if (verdict === "changes_requested") pr.latestBad = true;
      else if (verdict === "approved" || verdict === "dismissed")
        pr.latestBad = false;
    } else if (failed && /landing/.test(kind)) {
      const slot = bin(ts);
      slot.failures++;
      slot.landingFailures++;
    }
    if (failed) {
      pr.failures[
        isQueueCheck ? "queue" : /review/.test(kind) ? "review" : "gate"
      ] = true;
      if (row.flaky) pr.failures.flaky = true;
    }
    if (kind === "merge" || kind === "merged" || status === "merged") {
      pr.merged = true;
      pr.mergedAt ??= ts;
      const span = pr.queueSpans.findLast((q) => !q.left);
      if (span) {
        span.left = ts;
        span.reason = "merged";
      }
      pr.queued = false;
      pr.runningGate = null;
      pr.stage = 5;
    } else if (kind === "close" || kind === "closed" || status === "closed") {
      pr.closed = true;
      pr.closedAt ??= ts;
      pr.runningGate = null;
    } else if (queue && kind !== "queue_dropped" && kind !== "queue_merged")
      pr.stage = 4;
    else if (kind.includes("landing") || pr.stage === 3) pr.stage = 3;
    else if (
      kind === "run_branch" ||
      kind === "gate_passed" ||
      (gate && !cancelled && /pass|success/.test(status))
    )
      pr.stage = 2;
    else if (
      gate ||
      kind.includes("review") ||
      kind === "open" ||
      kind === "opened"
    )
      pr.stage = 1;
  }

  function apply(event) {
    const { type, data: row } = event;
    switch (type) {
      case "agent.started":
        agents.set(row.agent_id, { ...row });
        break;
      case "agent.finished":
        Object.assign(agents.get(row.agent_id) ?? {}, row);
        break;
      case "usage.bucket": {
        buckets.push(row);
        const slot = bin(row.hour);
        slot.buckets.push(row);
        const v = vendorOf(row.model, agents.get(row.agent_id)?.actual_harness);
        slot.vendorBuckets[v].push(row);
        break;
      }
      case "lane.status":
        lanes.set(row.handle, row);
        break;
      case "sync.watermark":
        hosts.set(row.host, row);
        break;
      case "pr.linked":
      case "pr.outcome":
        change(event);
        break;
    }
  }
  for (const event of snapshot.baseline) apply(event);
  for (const event of snapshot.events) {
    if (event.ts > instant) break;
    events.push(event);
    apply(event);
  }
  for (const agent of agents.values()) {
    agent.status =
      agent.outcome ||
      (agent.finished_at
        ? "finished"
        : lanes.get(agent.lane)?.kind || "active");
  }

  // Link run-branch PRs to their run branches and landing PRs (repo-scoped and time-bound).
  const tackleRuns = (snapshot.tackleRuns ?? []).filter(
    (tr) => !tr.startedAt || tr.startedAt <= instant,
  );
  const rk = (repo, val) => (repo || "") + "\0" + val;
  const landingByBranch = new Map();
  const landingByNum = new Map();
  const defaultBases = new Set(["main", "master"]);
  for (const pr of prs.values()) {
    if (pr.kind === "landing") {
      if (pr.branch) landingByBranch.set(rk(pr.repo, pr.branch), pr);
      landingByNum.set(rk(pr.repo, pr.number), pr);
    }
  }
  const branchExpected = new Map();
  for (const tr of tackleRuns) {
    if (tr.base) defaultBases.add(tr.base.toLowerCase());
    if (tr.branch) {
      const bKey = rk(tr.repo, tr.branch);
      branchExpected.set(
        bKey,
        Math.max(branchExpected.get(bKey) ?? 0, tr.issues.length),
      );
      if (tr.landingPr && landingByNum.has(rk(tr.repo, tr.landingPr)))
        landingByBranch.set(bKey, landingByNum.get(rk(tr.repo, tr.landingPr)));
    }
  }
  const isDefaultBase = (name) =>
    !name || defaultBases.has(String(name).toLowerCase());
  // One entry per lane, from its start until its landing PR merges.
  const runBranchMap = new Map();
  function runBranch(repo, name) {
    const key = rk(repo, name);
    if (!runBranchMap.has(key)) {
      const landing = landingByBranch.get(key);
      runBranchMap.set(key, {
        key,
        name,
        repo,
        startedAt: null,
        landedAt: landing?.mergedAt ?? null,
        landingKey: landing?.key ?? null,
        prKeys: [],
        mergedKeys: [],
        totalExpected: branchExpected.get(key) ?? 0,
        lane: null,
        stopped: null,
        waiting: [],
      });
    }
    return runBranchMap.get(key);
  }
  for (const tr of tackleRuns)
    if (tr.branch) runBranch(tr.repo, tr.branch).startedAt = tr.startedAt;
  for (const pr of prs.values()) {
    pr.failed = causes.some((cause) => pr.failures[cause]);
    if (pr.kind === "landing") continue;
    if (!pr.baseBranch && (pr.issueNum != null || pr.number != null)) {
      const tr = tackleRuns.find(
        (r) =>
          (!r.repo || r.repo === pr.repo) &&
          r.issues.some(
            (it) =>
              (pr.issueNum != null && it.number === pr.issueNum) ||
              (it.pr != null && it.pr === pr.number),
          ),
      );
      if (tr?.branch) pr.baseBranch = tr.branch;
    }
    pr.inRunBranch = Boolean(pr.baseBranch && !isDefaultBase(pr.baseBranch));
    if (pr.inRunBranch) {
      const entry = runBranch(pr.repo, pr.baseBranch);
      const landing = prs.get(entry.landingKey);
      if (landing) {
        pr.landingKey = landing.key;
        if (pr.merged) landing.kids.push(pr.key);
      }
      pr.row = entry.key;
      if (pr.openedAt && !(entry.startedAt <= pr.openedAt))
        entry.startedAt = pr.openedAt;
      entry.prKeys.push(pr.key);
      if (pr.merged) entry.mergedKeys.push(pr.key);
      entry.totalExpected = Math.max(entry.totalExpected, entry.prKeys.length);
    }
  }
  for (const pr of prs.values()) {
    if (pr.inRunBranch) {
      const landing = pr.landingKey ? prs.get(pr.landingKey) : null;
      pr.landedAt = pr.merged && landing?.merged ? landing.mergedAt : null;
      if (landing) landing.row = pr.row;
    } else {
      pr.landedAt = pr.merged ? pr.mergedAt : null;
    }
  }

  // Tackle works its issues in order and opens a PR late in each one, so the
  // issue after the last merge is in work before any PR shows it.
  const working = [];
  const ended = snapshot.run.endedAt && snapshot.run.endedAt <= instant;
  for (const tr of tackleRuns) {
    const branch = tr.branch && runBranchMap.get(rk(tr.repo, tr.branch));
    const landing = prs.get(tr.repo + "#" + tr.landingPr);
    if (landing) Object.assign(landing, { lane: tr.lane, row: branch?.key });
    const waiting = [];
    let inTurn = !ended && !tr.stopped,
      startedAt = tr.startedAt;
    for (const { number, title, pr: prNum } of tr.issues) {
      let pr = null;
      for (const p of prs.values()) {
        if (
          p.repo !== tr.repo ||
          p.kind === "landing" ||
          (p.number !== prNum && p.issueNum !== number)
        )
          continue;
        p.lane = tr.lane;
        p.issueNum ??= number;
        p.issueTitle = title;
        // A lane can close a PR and open another one for the same issue.
        if (!pr || p.merged || (pr.closed && !pr.merged)) pr = p;
      }
      if (pr?.merged) {
        if (inTurn) startedAt = pr.mergedAt;
        continue;
      }
      if (pr?.closed) {
        startedAt = pr.closedAt;
        pr = null;
      }
      const issue = {
        lane: tr.lane,
        row: branch?.key,
        key: tr.repo + "#" + (prNum ?? "issue-" + number),
        number,
        title,
        startedAt: inTurn && !pr ? startedAt : null,
      };
      if (issue.startedAt) working.push(issue);
      waiting.push(pr ? { pr } : { issue });
      inTurn = false;
    }
    if (branch)
      Object.assign(branch, { lane: tr.lane, stopped: tr.stopped, waiting });
  }

  // Live workgraph counters and stage medians.
  let gatesStarted = 0,
    gatesRunning = 0,
    waitingInRunBranch = 0,
    changesOnMain = 0;
  const openToBranch = [],
    waitingInBranch = [],
    landingToMain = [];
  for (const pr of prs.values()) {
    for (const g of pr.gates) {
      gatesStarted++;
      if (g.result === "R" && !pr.merged && !pr.closed) gatesRunning++;
    }
    if (pr.inRunBranch) {
      const landing = pr.landingKey ? prs.get(pr.landingKey) : null;
      if (
        pr.merged &&
        (!landing || !landing.openedAt || landing.openedAt > instant)
      )
        waitingInRunBranch++;
      if (pr.landedAt && pr.landedAt <= instant) changesOnMain++;
      if (pr.openedAt && pr.mergedAt) {
        const ms = Date.parse(pr.mergedAt) - Date.parse(pr.openedAt);
        if (ms >= 0) openToBranch.push(ms);
      }
      if (pr.mergedAt && landing?.openedAt) {
        const ms = Date.parse(landing.openedAt) - Date.parse(pr.mergedAt);
        if (ms >= 0) waitingInBranch.push(ms);
      }
    } else if (pr.kind === "landing") {
      if (
        pr.merged &&
        pr.kids.length === 0 &&
        pr.mergedAt &&
        pr.mergedAt <= instant
      )
        changesOnMain++;
      if (pr.openedAt && pr.mergedAt) {
        const ms = Date.parse(pr.mergedAt) - Date.parse(pr.openedAt);
        if (ms >= 0) landingToMain.push(ms);
      }
    } else {
      if (pr.merged && pr.mergedAt && pr.mergedAt <= instant) changesOnMain++;
    }
  }
  function percentile(arr, p) {
    if (!arr.length) return null;
    const sorted = [...arr].sort((a, b) => a - b);
    const idx = Math.min(
      sorted.length - 1,
      Math.max(0, Math.floor((sorted.length - 1) * p)),
    );
    return sorted[idx];
  }
  const summarizeStage = (arr) => ({
    count: arr.length,
    medianMs: percentile(arr, 0.5),
    p90Ms: percentile(arr, 0.9),
  });

  function usage(rows) {
    const sum = { calls: 0, unreportedFields: [], partialMissing: false };
    for (const row of rows) sum.calls += row.calls;
    for (const [key, col] of Object.entries(fields)) {
      let value = null;
      let missing = rows.length === 0;
      for (const row of rows) {
        if (row[col] == null) missing = true;
        else value = (value ?? 0) + row[col];
      }
      sum[key] = value;
      if (missing) sum.unreportedFields.push(key);
      if (missing && value != null) sum.partialMissing = true;
    }
    return sum;
  }
  function identity(agent, bucket) {
    return [
      bucket?.model ?? agent?.actual_model ?? null,
      bucket?.effort ?? agent?.actual_effort ?? "",
      agent?.role ?? null,
    ];
  }
  const groups = new Map(),
    byAgent = new Map(),
    unreported = [];
  function group(id, bucket) {
    const label = identity(agents.get(id), bucket);
    const key = JSON.stringify(label);
    if (!groups.has(key)) groups.set(key, { label, ids: new Set(), rows: [] });
    const entry = groups.get(key);
    entry.ids.add(id);
    if (bucket) entry.rows.push(bucket);
  }
  for (const bucket of buckets) {
    const id = bucket.agent_id;
    if (!byAgent.has(id)) byAgent.set(id, []);
    byAgent.get(id).push(bucket);
    group(id, bucket);
  }
  for (const [agentId, agent] of agents) {
    if (!byAgent.has(agentId)) group(agentId);
    const absent = usage(byAgent.get(agentId) ?? []).unreportedFields;
    if (absent.length)
      unreported.push({
        agentId,
        harness: agent.actual_harness,
        fields: absent,
      });
  }
  const tokenGroups = [...groups.values()].map((g) => ({
    label: g.label,
    agents: g.ids.size,
    ...usage(g.rows),
  }));

  function stats(items) {
    const failures = { gate: 0, review: 0, queue: 0, flaky: 0 },
      firstPass = { passed: 0, n: 0 };
    let mergedPrs = 0,
      failedPrs = 0,
      unlinkedPrs = 0;
    for (const pr of items) {
      if (!pr.owner) unlinkedPrs++;
      if (pr.merged) mergedPrs++;
      if (pr.failed) failedPrs++;
      for (const cause of causes) if (pr.failures[cause]) failures[cause]++;
      if (pr.owner && (pr.merged || pr.failed || pr.closed)) {
        firstPass.n++;
        if (pr.merged && !pr.failed && !pr.retried) firstPass.passed++;
      }
    }
    if (firstPass.n >= 10)
      firstPass.percentage = (100 * firstPass.passed) / firstPass.n;
    return {
      prs: items.length,
      failedPrs,
      mergedPrs,
      unlinkedPrs,
      firstPass,
      failures,
    };
  }
  function attribution(by) {
    const byModel = new Map();
    for (const pr of prs.values()) {
      const agent = agents.get(pr.owner?.[by + "_agent_id"]);
      const label = identity(agent).slice(0, by === "writer" ? 3 : 2);
      const key = JSON.stringify(label);
      if (!byModel.has(key)) byModel.set(key, { label, items: [] });
      byModel.get(key).items.push(pr);
    }
    return [...byModel.values()].map((g) => ({
      label: g.label,
      ...stats(g.items),
    }));
  }

  const atEnd = instant >= snapshot.endTs;
  const totals = atEnd
    ? snapshot.totals
    : {
        agents: agents.size,
        own: usage(byAgent.get(snapshot.agentId) ?? []),
        subtree: usage(buckets),
        ...stats([...prs.values()]),
      };
  const missing = atEnd
    ? snapshot.missing
    : {
        unreported,
        unlinkedPrs: totals.unlinkedPrs,
        unreachableHosts: [...hosts.values()]
          .filter((h) => h.status !== "ok")
          .map((h) => ({
            host: h.host,
            status: h.status,
            lastSyncAt: h.last_sync_at,
            error: h.error,
          })),
      };
  const alerts = snapshot.alerts.filter(
    (a) => a.ts <= instant && (!a.until || a.until > instant),
  );
  const start = Date.parse(snapshot.startTs);
  const finish = Date.parse(instant);
  for (let t = start - (start % 3600000); t <= finish; t += 3600000) bin(t);
  const bins = [...hours.values()].sort((a, b) => a.hour.localeCompare(b.hour));
  return {
    events,
    prs,
    agents,
    totals,
    missing,
    alerts,
    tokenGroups,
    counters: {
      gatesStarted,
      gatesRunning,
      waitingInRunBranch,
      changesOnMain,
    },
    working,
    runBranches: [...runBranchMap.values()],
    stageMedians: {
      openToBranch: summarizeStage(openToBranch),
      waitingInBranch: summarizeStage(waitingInBranch),
      landingToMain: summarizeStage(landingToMain),
    },
    hours: bins.map(({ buckets: b, vendorBuckets, ...slot }) => ({
      ...slot,
      tokens: usage(b),
      byVendor: Object.fromEntries(
        vendors.map((v) => [v, usage(vendorBuckets[v])]),
      ),
    })),
    coordinators: attribution("coordinator"),
    writers: attribution("writer"),
  };
}

// How full to draw a running gate. This also runs in the offline page. `full`
// is the frame at the end of the run, so a replay knows when each gate ended.
// A gate that is still running there fills by the typical length, never to 100%.
export function gateClock(full) {
  const ms = (value) => Date.parse(value);
  const median = (list, fallback) =>
    list.sort((a, b) => a - b)[list.length >> 1] ?? fallback;
  const fill = (start, end, typical, now) =>
    Number.isFinite(end)
      ? Math.max(0, Math.min(1, (now - start) / (end - start || 1)))
      : Math.max(0, Math.min(0.95, (now - start) / typical));

  // A push starts a round of gates. Its ring fills over the whole round,
  // because a short first check would fill it before the long one starts.
  const rounds = new Map(),
    roundLengths = [],
    checkLengths = new Map();
  for (const pr of full.prs.values()) {
    const list = [];
    for (const g of pr.gates) {
      const start = ms(g.startedAt);
      if (!Number.isFinite(start)) continue;
      const end = g.endAt ? Math.max(start, ms(g.endAt)) : Infinity;
      if (Number.isFinite(end) && end > start) {
        if (!checkLengths.has(g.check)) checkLengths.set(g.check, []);
        checkLengths.get(g.check).push(end - start);
      }
      if (g.isQueue) continue;
      let round = list.at(-1);
      if (
        !round ||
        round.headSha !== g.headSha ||
        round.checks.has(g.check)
      ) {
        round = { headSha: g.headSha, start, end, checks: new Set() };
        list.push(round);
      }
      round.checks.add(g.check);
      round.start = Math.min(round.start, start);
      round.end = Math.max(round.end, end);
    }
    for (const r of list)
      if (Number.isFinite(r.end) && r.end > r.start)
        roundLengths.push(r.end - r.start);
    rounds.set(pr.key, list);
  }
  const typicalRound = median(roundLengths, 1800000);
  const typicalCheck = new Map(
    [...checkLengths].map(([check, list]) => [check, median(list)]),
  );
  return {
    round(pr, now) {
      const r = rounds.get(pr.key)?.findLast((item) => item.start <= now);
      if (!r) return { fraction: 0, startedAt: now };
      return {
        fraction: fill(r.start, r.end, typicalRound, now),
        startedAt: r.start,
      };
    },
    check(pr, gate, now) {
      const ended = full.prs
        .get(pr.key)
        ?.gates.find(
          (g) =>
            g.check === gate.check &&
            g.headSha === gate.headSha &&
            g.startedAt === gate.startedAt,
        )?.endAt;
      return fill(
        ms(gate.startedAt),
        ended ? ms(ended) : Infinity,
        typicalCheck.get(gate.check) ?? typicalRound,
        now,
      );
    },
  };
}

export function renderWorkgraphHtml(
  snapshot,
  { liveMode = false, shareWarning = true } = {},
) {
  const data = liveMode ? snapshot : { ...snapshot, runs: [snapshot.run] };
  const json = JSON.stringify({ ...data, liveMode, shareWarning }).replace(
    /[<>&\u2028\u2029]|\/(?=\/)/g,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  );
  return template
    .replace(/<!--live-->([\s\S]*?)<!--\/live-->/g, (_, block) =>
      liveMode ? block : "",
    )
    .replace("__CONNECT__", liveMode ? "'self'" : "'none'")
    .replace("/*__FRAME__*/", () => frameAt + "\n" + gateClock)
    .replace("/*__SNAPSHOT__*/", () => json);
}
