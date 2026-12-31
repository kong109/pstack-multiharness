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
  const hour = (ts) => new Date(ts).toISOString().slice(0, 13);
  function bin(ts) {
    const key = hour(ts);
    if (!hours.has(key))
      hours.set(key, {
        hour: key,
        gates: 0,
        queue: 0,
        failures: 0,
        buckets: [],
      });
    return hours.get(key);
  }

  function change(event) {
    const { data: row, ts, type } = event;
    const key = row.repo + "#" + row.pr_num;
    if (!prs.has(key))
      prs.set(key, {
        key,
        number: row.pr_num,
        stage: 0,
        history: [],
        failures: {},
        merged: false,
        closed: false,
      });
    const pr = prs.get(key);
    pr.history.push(event);
    if (type === "pr.linked") {
      if (row.round === 1) pr.owner = row;
      else pr.retried = true;
      pr.writer = row.writer_agent_id;
      pr.stage = /landing/i.test(row.kind) ? 3 : 0;
      return;
    }
    pr.title = row.title ?? pr.title;
    const kind = String(row.kind ?? "")
      .toLowerCase()
      .replace(/[. -]/g, "_");
    const status = String(
      row.status ?? row.conclusion ?? row.state ?? "",
    ).toLowerCase();
    const queue = /queue|dequeue|merge_group/.test(kind);
    const gate = /gate|check/.test(kind);
    const failed =
      /fail|error|drop|reject|changes_requested|timed_out|removed/.test(
        status,
      ) ||
      /drop|fail|reject|changes_requested/.test(kind) ||
      row.failed === true;
    if (kind === "summary") {
      for (const cause of causes) pr.failures[cause] = !!row[cause + "_failed"];
      pr.merged = !!row.merged_at || status === "merged";
      pr.closed = !pr.merged && status === "closed";
      if (pr.merged) pr.stage = 5;
      return;
    }
    if (gate || queue) {
      const slot = bin(ts);
      if (queue) {
        if (!(pr.queued && failed)) slot.queue++;
        pr.queued = !failed;
      } else slot.gates++;
      if (failed) slot.failures++;
    } else if (failed && /landing/.test(kind)) bin(ts).failures++;
    if (failed) {
      pr.failures[queue ? "queue" : /review/.test(kind) ? "review" : "gate"] =
        true;
      if (row.flaky) pr.failures.flaky = true;
    }
    if (kind === "merge" || kind === "merged" || status === "merged") {
      pr.merged = true;
      pr.stage = 5;
    } else if (kind === "close" || kind === "closed" || status === "closed")
      pr.closed = true;
    else if (queue) pr.stage = 4;
    else if (kind.includes("landing") || pr.stage === 3) pr.stage = 3;
    else if (
      kind === "run_branch" ||
      kind === "gate_passed" ||
      (gate && /pass|success/.test(status))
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
      case "usage.bucket":
        buckets.push(row);
        bin(row.hour).buckets.push(row);
        break;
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
  for (const pr of prs.values())
    pr.failed = causes.some((cause) => pr.failures[cause]);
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
    hours: bins.map(({ buckets, ...slot }) => ({
      ...slot,
      tokens: usage(buckets),
    })),
    coordinators: attribution("coordinator"),
    writers: attribution("writer"),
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
    .replace("/*__FRAME__*/", () => frameAt.toString())
    .replace("/*__SNAPSHOT__*/", () => json);
}
