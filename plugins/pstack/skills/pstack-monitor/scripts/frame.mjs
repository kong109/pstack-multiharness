// What the page shows at one moment of a run. The page runs this same module,
// offline too, so it cannot import anything.

const HOUR = 3_600_000;
const QUIET = HOUR / 2;
const causes = ["gate", "review", "queue", "flaky"];
const vendors = ["claude", "gemini", "gpt", "other"];
const tokenFields = {
  input: "input_tokens",
  output: "output_tokens",
  cacheRead: "cache_read_tokens",
  cacheWrite: "cache_write_tokens",
};

const msOf = (value) => {
  const ms = typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};
const isoOf = (value, fallback = null) => {
  const ms = msOf(value);
  return ms == null ? fallback : new Date(ms).toISOString();
};
const branchKey = (repo, name) => (repo || "") + "\0" + name;

function vendorOf(model, harness) {
  const text = String(model || harness || "").toLowerCase();
  if (/claude|opus|sonnet|haiku|fable/.test(text)) return "claude";
  if (/gemini|neon|carbon|helium|hydrogen|\bagy\b/.test(text)) return "gemini";
  if (/\bgpt\b|gpt-|codex|^o[134](?:-|$)|-sol\b|-astra\b/.test(text))
    return "gpt";
  return "other";
}

function newPr({ repo, pr_num: number }) {
  return {
    key: repo + "#" + number,
    repo,
    number,
    kind: "direct",
    issueNum: null,
    branch: null,
    baseBranch: null,
    openedAt: null,
    mergedAt: null,
    closedAt: null,
    merged: false,
    closed: false,
    queued: false,
    gates: [],
    reviews: [],
    queueSpans: [],
    failures: {},
    history: [],
    landingKey: null,
    kids: [],
  };
}

function linkPr(pr, row) {
  if (row.round === 1) pr.owner = row;
  else pr.retried = true;
  pr.writer = row.writer_agent_id;
  pr.issueNum ??= row.issue_num ?? null;
  pr.branch ??= row.branch ?? null;
  if (/landing/i.test(row.kind)) pr.kind = "landing";
  else if (pr.kind !== "landing" && (row.round === 1 || !pr.owner))
    pr.kind =
      row.kind === "issue" || row.issue_num != null ? "issue" : "direct";
}

function leaveQueue(pr, ts, reason) {
  const span = pr.queueSpans.findLast((q) => !q.left);
  if (span) Object.assign(span, { left: ts, reason });
  pr.queued = false;
}

function recordGate(pr, ts, row, result, isQueue) {
  const check = row.check ?? null,
    headSha = row.headSha ?? null,
    start = msOf(row.startedAt);
  const open = pr.gates.findLast(
    (g) =>
      g.result === "R" &&
      g.check === check &&
      g.headSha === headSha &&
      (start == null || msOf(g.startedAt) === start),
  );
  const endAt = result === "R" ? null : ts;
  if (!open) {
    const startedAt = isoOf(row.startedAt, ts);
    pr.gates.push({ check, headSha, startedAt, endAt, result, isQueue });
  } else if (endAt) Object.assign(open, { endAt, result });
}

// Events come from GitHub's history, and from agents that record their own.
function recordOutcome(pr, ts, row) {
  const word = (value) =>
    String(value ?? "")
      .toLowerCase()
      .replace(/[. -]/g, "_");
  const kind = word(row.kind),
    status = word(row.status ?? row.conclusion ?? row.state);
  pr.title = row.title ?? pr.title;
  if (row.baseBranch) pr.baseBranch = row.baseBranch;
  if (kind === "summary") {
    for (const cause of causes) pr.failures[cause] = !!row[cause + "_failed"];
    pr.openedAt ??= isoOf(row.opened_at);
    pr.mergedAt ??= isoOf(row.merged_at);
    pr.closedAt ??= isoOf(row.closed_at);
    pr.merged = !!row.merged_at || status === "merged";
    pr.closed = !pr.merged && status === "closed";
    return;
  }
  const ofQueue = /queue|merge_group/;
  const inQueue = ofQueue.test(kind) || ofQueue.test(word(row.check));
  const running = /^gate_(started|running)$/.test(kind);
  const cancelled = kind === "gate_cancelled" || /^cancell?ed$/.test(status);
  const failed =
    !running &&
    !cancelled &&
    (row.failed === true ||
      /fail|error|drop|reject|changes_requested|timed_out|removed/.test(
        kind + " " + status,
      ));
  if (/gate|check/.test(kind)) {
    const result = running ? "R" : failed ? "F" : cancelled ? "C" : "S";
    recordGate(pr, ts, row, result, inQueue);
  } else if (ofQueue.test(kind)) {
    if (!pr.queued && kind !== "queue_merged")
      pr.queueSpans.push({ entered: ts, left: null, reason: null });
    pr.queued = true;
    if (kind === "queue_merged") leaveQueue(pr, ts, "merged");
    else if (failed) leaveQueue(pr, ts, row.reason ?? "failed_checks");
  } else if (kind.startsWith("review")) {
    const verdict = /changes_requested|dismissed|approved/.exec(
      kind + " " + status,
    );
    pr.reviews.push({
      ts,
      headSha: row.headSha ?? null,
      verdict: verdict?.[0] ?? "commented",
    });
  } else if (kind.includes("landing")) pr.kind = "landing";

  if (failed) {
    const cause = /review/.test(kind) ? "review" : inQueue ? "queue" : "gate";
    pr.failures[cause] = true;
    if (row.flaky) pr.failures.flaky = true;
  }
  if (/^open(ed)?$/.test(kind)) pr.openedAt ??= ts;
  else if (/^merged?$/.test(kind) || status === "merged") {
    pr.merged = true;
    pr.mergedAt ??= ts;
    leaveQueue(pr, ts, "merged");
  } else if (/^closed?$/.test(kind) || status === "closed") {
    pr.closed = !pr.merged;
    pr.closedAt ??= ts;
    leaveQueue(pr, ts, "closed");
  }
}

// Every record up to this moment.
function replay(snapshot, instant) {
  const agents = new Map(),
    prs = new Map(),
    hosts = new Map(),
    buckets = [],
    events = [];
  function apply({ type, ts, data: row }) {
    switch (type) {
      case "agent.started":
        agents.set(row.agent_id, { ...row });
        break;
      case "agent.finished":
        Object.assign(agents.get(row.agent_id) ?? {}, row);
        break;
      case "usage.bucket":
        buckets.push(row);
        break;
      // Several lanes on one host are copied one by one.
      case "sync.watermark":
        hosts.set(row.run_id + "\0" + row.host, row);
        break;
      case "pr.linked":
      case "pr.outcome": {
        const key = row.repo + "#" + row.pr_num;
        if (!prs.has(key)) prs.set(key, newPr(row));
        const pr = prs.get(key);
        if (row.kind !== "gate_started") pr.history.push({ type, ts, data: row });
        if (type === "pr.linked") linkPr(pr, row);
        else recordOutcome(pr, ts, row);
      }
    }
  }
  for (const event of snapshot.baseline) apply(event);
  for (const event of snapshot.events) {
    if (event.ts > instant) break;
    events.push(event);
    apply(event);
  }
  return { agents, prs, hosts, buckets, events };
}

// What an open PR still has to put right on its newest push: the last result of
// each check, the last review, and a merge queue that dropped it.
function settle(pr) {
  const own = pr.gates.filter((g) => !g.isQueue);
  const heads = [...new Set(own.map((g) => g.headSha).filter(Boolean))];
  const head = heads.at(-1);
  const pushedAt = own.find((g) => g.headSha === head)?.startedAt ?? "";
  // An older push can still report late.
  const isNewest = (sha) => !sha || sha === head || !heads.includes(sha);
  const failedIn = (gates) =>
    [...new Map(gates.map((g) => [g.check, g])).values()].filter(
      (g) => g.result === "F",
    );
  const names = (gates) =>
    gates.map((g) => g.check || "A gate").join(", ") + " failed";

  const open = !pr.merged && !pr.closed;
  const review = pr.reviews.findLast((r) => r.verdict !== "commented");
  const reviewed =
    review?.ts >= pushedAt && isNewest(review.headSha) ? review : null;
  const queue = pr.queueSpans.at(-1);
  const problems = [];
  const failed = failedIn(own.filter((g) => isNewest(g.headSha)));
  if (failed.length)
    problems.push({ text: names(failed), since: failed.at(-1).endAt });
  if (reviewed?.verdict === "changes_requested")
    problems.push({ text: "Review asks for changes", since: reviewed.ts });
  if (pr.queued) {
    const last = failedIn(
      pr.gates.filter((g) => g.isQueue && g.startedAt >= queue.entered),
    );
    if (last.length)
      problems.push({ text: names(last), since: last.at(-1).endAt });
  } else if (queue?.reason && queue.reason !== "merged" && queue.left >= pushedAt)
    problems.push({
      text: "Left the merge queue: " + queue.reason.replaceAll("_", " "),
      since: queue.left,
      dropped: true,
    });
  Object.assign(pr, {
    failed: causes.some((cause) => pr.failures[cause]),
    runningGate:
      (open &&
        pr.gates.findLast(
          (g) =>
            g.result === "R" &&
            g.isQueue === pr.queued &&
            (g.isQueue || isNewest(g.headSha)),
        )) ||
      null,
    problems: open ? problems : [],
    approved: open && reviewed?.verdict === "approved" ? reviewed.ts : null,
  });
}

// The run branches, each with its changes and the landing PRs that take them
// to main. A lane keeps one from its start until everything in it has landed.
function linkBranches(prs, runs) {
  const branches = new Map(),
    landings = new Map();
  const mains = new Set(["main", "master"]);
  function branch(repo, name) {
    const key = branchKey(repo, name);
    if (!branches.has(key))
      branches.set(key, {
        key,
        name,
        repo,
        startedAt: null,
        landedAt: null,
        landingKey: null,
        prKeys: [],
        mergedKeys: [],
        totalExpected: 0,
        lane: null,
        stopped: null,
        waiting: [],
      });
    return branches.get(key);
  }
  for (const run of runs) {
    if (run.base) mains.add(run.base.toLowerCase());
    if (!run.branch) continue;
    const entry = branch(run.repo, run.branch);
    Object.assign(entry, { startedAt: run.startedAt, lane: run.lane });
    entry.totalExpected = Math.max(entry.totalExpected, run.issues.length);
  }
  for (const pr of prs.values()) {
    // Tackle names its landing PR before the PR's own record arrives.
    const run = runs.find(
      (r) => r.repo === pr.repo && r.landingPr === pr.number,
    );
    if (run) pr.kind = "landing";
    const name = run?.branch ?? pr.branch;
    if (pr.kind !== "landing" || !name) continue;
    const key = branchKey(pr.repo, name);
    if (!landings.has(key)) landings.set(key, []);
    landings.get(key).push(pr);
  }
  for (const pr of prs.values()) {
    pr.landedAt = pr.merged ? pr.mergedAt : null;
    if (pr.kind === "landing") continue;
    pr.baseBranch ||=
      runs.find(
        (run) =>
          (!run.repo || run.repo === pr.repo) &&
          run.issues.some(
            (issue) =>
              (pr.issueNum != null && issue.number === pr.issueNum) ||
              issue.pr === pr.number,
          ),
      )?.branch ?? null;
    pr.inRunBranch = !!pr.baseBranch && !mains.has(pr.baseBranch.toLowerCase());
    if (!pr.inRunBranch) continue;
    const entry = branch(pr.repo, pr.baseBranch);
    pr.row = entry.key;
    pr.lane = entry.lane;
    if (pr.openedAt && !(entry.startedAt <= pr.openedAt))
      entry.startedAt = pr.openedAt;
    entry.prKeys.push(pr.key);
    entry.totalExpected = Math.max(entry.totalExpected, entry.prKeys.length);
    if (pr.merged) entry.mergedKeys.push(pr.key);
  }

  for (const entry of branches.values()) {
    // One without an opening time has only just been opened.
    const batches = (landings.get(entry.key) ?? []).sort((a, b) =>
      (a.openedAt ?? "~") < (b.openedAt ?? "~") ? -1 : 1,
    );
    const open = batches.findLast((l) => !l.merged && !l.closed);
    for (const landing of batches)
      Object.assign(landing, { row: entry.key, lane: entry.lane });
    for (const key of entry.mergedKeys) {
      const pr = prs.get(key);
      // A change goes with the next landing that merges, or the one still open.
      const landing =
        batches.find((l) => l.merged && l.mergedAt >= pr.mergedAt) ?? open;
      if (landing) {
        pr.landingKey = landing.key;
        landing.kids.push(key);
      }
      pr.landedAt = landing?.merged ? landing.mergedAt : null;
    }
    const last = batches.at(-1);
    entry.landingKey = (open ?? last)?.key ?? null;
    const landed =
      last?.merged &&
      entry.prKeys.every((key) => prs.get(key).landedAt || prs.get(key).closed);
    if (landed) entry.landedAt = last.mergedAt;
  }
  return branches;
}

// The column a PR is in, as an index into the page's stages. A PR that closed
// without merging is in none.
function stageOf(pr, landing) {
  if (pr.landedAt) return 5;
  if (pr.closed) return null;
  if (pr.merged) return landing ? (landing.queued ? 4 : 3) : 2;
  if (pr.queued) return 4;
  if (pr.kind === "landing") return 3;
  // Whoever wrote it acts again once the gates are done or a review is in.
  const judged = pr.gates.length || pr.reviews.length;
  return pr.runningGate || !judged ? 1 : 0;
}

// What a PR is doing and since when. `ago` marks what is over.
function statusOf(pr, landing) {
  const entered = (queued) => queued.queueSpans.at(-1).entered;
  if (pr.landedAt)
    return { text: "On main", since: pr.landedAt, ago: true };
  if (pr.closed)
    return { text: "Closed without merging", since: pr.closedAt, ago: true };
  if (pr.merged && landing)
    return landing.queued
      ? {
          text: "In the merge queue with #" + landing.number,
          since: entered(landing),
        }
      : { text: "In landing PR #" + landing.number, since: landing.openedAt };
  if (pr.merged)
    return { text: "Merged to the run branch", since: pr.mergedAt, ago: true };
  const gate =
    pr.runningGate && (pr.runningGate.check || "A gate") + " running";
  const say = (...parts) => parts.filter(Boolean).join(" · ");
  if (pr.problems.length)
    return {
      text: say(...pr.problems.map((problem) => problem.text), gate),
      since: pr.problems[0].since,
      ago: true,
    };
  if (pr.queued)
    return { text: say("In the merge queue", gate), since: entered(pr) };
  if (gate) return { text: gate, since: pr.runningGate.startedAt };
  if (pr.approved) return { text: "Approved, not merged", since: pr.approved };
  const last = pr.gates.at(-1)?.endAt ?? pr.reviews.at(-1)?.ts;
  return last
    ? { text: "In review", since: last }
    : { text: "Waiting for its gates", since: pr.openedAt };
}

// Tackle works its issues in order and opens a PR late in each one, so the
// issue after the last merge is in work before any PR shows it. A scope without
// the lead knows only when its own agents were on an issue.
function turnsOf(run, prs, instant) {
  const row = run.branch ? branchKey(run.repo, run.branch) : undefined;
  const stop = run.stops.find(
    ({ from, until }) => from <= instant && (!until || until > instant),
  );
  const ended = !!run.endedAt && run.endedAt <= instant;
  const working = [],
    waiting = [];
  let current = null,
    merged = 0,
    startedAt = run.startedAt;
  for (const { number, title, pr: prNum, crew } of run.issues) {
    let pr = null;
    for (const p of prs.values()) {
      if (
        p.repo !== run.repo ||
        p.kind === "landing" ||
        (p.number !== prNum && p.issueNum !== number) ||
        (p.inRunBranch && p.row !== row && row)
      )
        continue;
      p.lane = run.lane;
      p.issueNum ??= number;
      p.issueTitle = title;
      p.turnAt = pr?.closed ? pr.closedAt : startedAt;
      // A lane can close a PR and open another one for the same issue.
      if (!pr || p.merged || (pr.closed && !pr.merged)) pr = p;
    }
    if (pr?.merged) {
      merged++;
      if (!current) startedAt = pr.mergedAt;
      continue;
    }
    if (pr?.closed) {
      startedAt = pr.closedAt;
      pr = null;
    }
    const issue = {
      lane: run.lane,
      row,
      key: run.repo + "#" + (prNum ?? "issue-" + number),
      number,
      title,
      startedAt: null,
      stop: stop?.issue === number ? stop : null,
    };
    if (crew)
      issue.startedAt =
        crew.find(([from, to]) => from <= instant && (!to || to > instant))?.[0] ??
        null;
    else if (!current && !ended && !stop) issue.startedAt = startedAt;
    if (issue.startedAt && !pr) working.push(issue);
    waiting.push(pr ? { pr } : { issue });
    current ??= { issue, pr };
  }
  return { run, working, waiting, current, merged, stop, ended, startedAt };
}

// What a lane is doing now, or what it needs from its owner.
function laneState(turn, branch, prs, asking) {
  const { run, current, merged, stop, ended, startedAt } = turn;
  const total = run.issues.length;
  const landing = prs.get(branch?.landingKey);
  const landed = branch?.landedAt && (ended || !current);
  const over = landed ? branch.landedAt : ended ? run.endedAt : "";
  const say = (state, text, since, prKey = null) => ({
    state,
    text,
    since,
    prKey: prKey ?? current?.pr?.key ?? null,
  });
  if (stop)
    return say(
      "help",
      (stop.issue ? "Stopped at #" + stop.issue : "Landing blocked") +
        (stop.reason ? ": " + stop.reason : ""),
      stop.from,
      stop.issue ? null : landing?.key,
    );
  if (asking?.ts > over) return asksFor(asking, say);
  if (landed)
    return say("landed", "Landed in #" + landing.number, over, landing.key);
  const last = landing?.problems.at(-1);
  if (landing && !landing.merged && (last?.dropped || landing.closed))
    return say(
      "help",
      "Landing PR #" +
        landing.number +
        (last ? ": " + last.text : " closed without merging"),
      last?.since ?? landing.closedAt,
      landing.key,
    );
  if (landing && !landing.merged)
    return say(
      "landing",
      "Landing PR #" + landing.number + ": " + landing.status.text,
      landing.status.since,
      landing.key,
    );
  if (ended) return say("ended", merged + " of " + total + " merged", run.endedAt);
  if (!current)
    return total
      ? say("landing", "All merged, no landing PR yet", startedAt)
      : say("active", "No issues recorded yet", run.startedAt);
  const { issue, pr } = current;
  return pr
    ? say(
        "active",
        "#" + issue.number + " in PR #" + pr.number + ": " + pr.status.text,
        pr.status.since,
      )
    : say(
        "active",
        "Working on #" + issue.number + (issue.title ? " " + issue.title : ""),
        issue.startedAt,
      );
}

function asksFor({ ts, kind, data }, say) {
  return say("help", kind + (data.detail ? ": " + data.detail : ""), ts);
}

const order = ["help", "stale", "active", "landing", "landed", "ended"];

// One row for each lane, those that need their owner first.
function laneRows(turns, { branches, prs, agents, hosts, alerts, at }) {
  const asking = new Map(
    alerts
      .filter((alert) => alert.data.handle)
      .map((alert) => [alert.data.handle, alert]),
  );
  const rows = turns.map((turn) => {
    const { run, current, merged } = turn;
    const branch = branches.get(branchKey(run.repo, run.branch));
    const lane = run.lane ?? run.runId;
    const busy = run.busy.findLast(([from]) => from <= at);
    const active = busy ? Math.min(busy[1], at) : null;
    const state = laneState(turn, branch, prs, asking.get(lane));
    asking.delete(lane);
    return {
      lane,
      runId: run.runId,
      agentId: run.agentId,
      issue: current?.issue.number ?? null,
      merged,
      total: run.issues.length,
      activeAt: isoOf(active),
      quiet:
        state.state === "active" &&
        !current?.pr?.runningGate &&
        active != null &&
        at - active > QUIET,
      // Its host did not answer the last time, so this can be out of date.
      stale:
        (!/^(landed|ended)$/.test(state.state) &&
          [...hosts.values()].find(
            (host) => host.run_id === run.runId && host.status !== "ok",
          )) ||
        null,
      row: branch?.key ?? null,
      ...state,
    };
  });
  const known = new Set(rows.map((row) => row.lane));
  const say = (state, text, since) => ({ state, text, since, prKey: null });
  const blank = { runId: null, agentId: null, issue: null, merged: 0, total: 0 };
  for (const agent of agents.values()) {
    const lane = agent.lane ?? agent.agent_id;
    if (agent.kind !== "lane" || known.has(lane)) continue;
    const alert = asking.get(lane);
    asking.delete(lane);
    rows.push({
      ...blank,
      lane,
      agentId: agent.agent_id,
      ...(alert
        ? asksFor(alert, say)
        : agent.over
          ? say("ended", "Ended without a tackle run", agent.finished_at)
          : say("active", "Started, no tackle run yet", agent.started_at)),
    });
  }
  for (const [lane, alert] of asking)
    rows.push({ ...blank, lane, ...asksFor(alert, say) });
  const rank = ({ state, stale }) =>
    order.indexOf(stale && state !== "help" ? "stale" : state);
  return rows.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      a.lane.localeCompare(b.lane, "en", { numeric: true }),
  );
}

// An agent without a recorded finish is over once its run is, and a subagent
// once its parent is. A lane goes on after the run that launched it.
function setAgentStatus(agents, ends, asking, instant) {
  const isOver = (agent, depth = 0) => {
    if (!agent || depth > 50) return false;
    if (agent.finished_at) return true;
    const lead = agents.get(agent.lead);
    const end = (lead || agent.kind !== "lane") && ends[(lead ?? agent).run_id];
    return (
      (!!end && end <= instant) ||
      (agent.kind === "subagent" &&
        isOver(agents.get(agent.parent_id), depth + 1))
    );
  };
  for (const agent of agents.values()) {
    agent.over = isOver(agent);
    agent.status =
      agent.outcome ||
      (agent.finished_at
        ? "finished"
        : agent.over
          ? "ended"
          : agent.kind === "lane" && asking.has(agent.lane ?? agent.agent_id)
            ? "needs you"
            : agent.kind === "t3" && !(agent.active_at <= instant)
              ? "requested"
              : "active");
  }
}

function usageOf(rows) {
  const sum = { calls: 0, unreportedFields: [], partialMissing: false };
  for (const row of rows) sum.calls += row.calls;
  for (const [key, column] of Object.entries(tokenFields)) {
    const reported = rows.filter((row) => row[column] != null);
    const missing = !rows.length || reported.length < rows.length;
    sum[key] = reported.length
      ? reported.reduce((total, row) => total + row[column], 0)
      : null;
    if (missing) sum.unreportedFields.push(key);
    if (missing && reported.length) sum.partialMissing = true;
  }
  return sum;
}

// Gates and usage by the hour. A queued PR whose checks are not recorded counts
// as one check.
function hoursOf({ prs, buckets, agents }, start, instant) {
  const bins = new Map();
  const bin = (ts) => {
    const hour = isoOf(ts, instant).slice(0, 13);
    if (!bins.has(hour))
      bins.set(hour, {
        hour,
        gates: 0,
        queue: 0,
        failures: 0,
        landingFailures: 0,
        queueFailures: 0,
        rows: [],
      });
    return bins.get(hour);
  };
  const fail = (ts, cause) => {
    const slot = bin(ts);
    slot.failures++;
    if (cause) slot[cause + "Failures"]++;
  };
  const first = Date.parse(start);
  for (let t = first - (first % HOUR); t <= Date.parse(instant); t += HOUR)
    bin(t);
  for (const row of buckets) bin(row.hour).rows.push(row);
  for (const pr of prs.values()) {
    for (const g of pr.gates) {
      bin(g.startedAt)[g.isQueue ? "queue" : "gates"]++;
      if (g.result === "F")
        fail(g.endAt, g.isQueue ? "queue" : pr.kind === "landing" && "landing");
    }
    for (const { entered, left, reason } of pr.queueSpans) {
      const checks = pr.gates.filter(
        (g) =>
          g.isQueue && g.startedAt >= entered && (!left || g.startedAt <= left),
      );
      if (!checks.length) bin(entered).queue++;
      const dropped = left && !/^(merged|closed)$/.test(reason);
      if (dropped && !checks.some((g) => g.result === "F")) fail(left, "queue");
    }
  }
  return [...bins.values()]
    .sort((a, b) => a.hour.localeCompare(b.hour))
    .map(({ rows, ...slot }) => {
      const groups = Object.groupBy(rows, (row) =>
        vendorOf(row.model, agents.get(row.agent_id)?.actual_harness),
      );
      return {
        ...slot,
        tokens: usageOf(rows),
        byVendor: Object.fromEntries(
          vendors.map((name) => [name, usageOf(groups[name] ?? [])]),
        ),
      };
    });
}

function statsOf(items) {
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

// Groups items by their label, in the order the labels first appear.
function groupedBy(items, labelOf) {
  const groups = new Map();
  for (const item of items) {
    const label = labelOf(item);
    const key = JSON.stringify(label);
    if (!groups.has(key)) groups.set(key, { label, items: [] });
    groups.get(key).items.push(item);
  }
  return [...groups.values()];
}

function spread(list) {
  const sorted = list.filter((ms) => ms >= 0).sort((a, b) => a - b);
  const at = (part) => sorted[Math.floor((sorted.length - 1) * part)] ?? null;
  return { count: sorted.length, medianMs: at(0.5), p90Ms: at(0.9) };
}

export function frameAt(snapshot, at) {
  const instant = new Date(at).toISOString();
  const state = replay(snapshot, instant);
  const { agents, prs, hosts, buckets, events } = state;
  const runs = snapshot.tackleRuns.filter(
    (run) => !run.startedAt || run.startedAt <= instant,
  );
  const alerts = snapshot.alerts.filter(
    (a) => a.ts <= instant && (!a.until || a.until > instant),
  );
  const asking = alerts
    .filter((alert) => alert.group === "help")
    .map((alert) => ({
      ts: alert.ts,
      kind: alert.kind,
      data: (alert.event ?? snapshot.events[alert.index]).data,
    }));
  const handles = new Set(asking.map((alert) => alert.data.handle));
  setAgentStatus(agents, snapshot.runEnds, handles, instant);

  for (const pr of prs.values()) settle(pr);
  const branches = linkBranches(prs, runs);
  const landingOf = (pr) => prs.get(pr.landingKey);
  for (const pr of prs.values())
    Object.assign(pr, {
      stage: stageOf(pr, landingOf(pr)),
      status: statusOf(pr, landingOf(pr)),
    });
  const turns = runs.map((run) => turnsOf(run, prs, instant));
  for (const { run, waiting, stop } of turns) {
    const branch = branches.get(branchKey(run.repo, run.branch));
    if (branch) Object.assign(branch, { stopped: stop?.reason ?? null, waiting });
  }

  const all = [...prs.values()];
  const changes = all.filter((pr) => pr.kind !== "landing" || !pr.kids.length);
  const gates = all.flatMap((pr) =>
    pr.gates.map((gate) => ({ gate, open: !pr.merged && !pr.closed })),
  );
  const between = (from, to) => Date.parse(to) - Date.parse(from);
  const inBranch = all.filter((pr) => pr.inRunBranch && pr.mergedAt);

  const usage = Map.groupBy(buckets, (row) => row.agent_id);
  const identity = (agent, bucket) => [
    bucket?.model ?? agent?.actual_model ?? null,
    bucket?.effort ?? agent?.actual_effort ?? "",
    agent?.role ?? null,
  ];
  const spent = buckets
    .map((row) => ({ id: row.agent_id, row }))
    .concat(
      [...agents.keys()].filter((id) => !usage.has(id)).map((id) => ({ id })),
    );
  const attribution = (by, parts) =>
    groupedBy(all, (pr) =>
      identity(agents.get(pr.owner?.[by + "_agent_id"])).slice(0, parts),
    ).map(({ label, items }) => ({ label, ...statsOf(items) }));

  // The ledger's own sums, which the command line shows too.
  const atEnd = instant >= snapshot.endTs;
  const totals = atEnd
    ? snapshot.totals
    : {
        agents: agents.size,
        own: usageOf(usage.get(snapshot.agentId) ?? []),
        subtree: usageOf(buckets),
        ...statsOf(all),
      };
  const laneOf = new Map(runs.map((run) => [run.runId, run.lane]));
  const missing = atEnd
    ? snapshot.missing
    : {
        unreported: [...agents.values()]
          .filter((agent) => !agents.has(agent.lead))
          .map((agent) => ({
            agentId: agent.agent_id,
            harness: agent.actual_harness,
            fields: usageOf(usage.get(agent.agent_id) ?? []).unreportedFields,
          }))
          .filter((agent) => agent.fields.length),
        unlinkedPrs: totals.unlinkedPrs,
        unreachableHosts: [...hosts.values()]
          .filter((row) => row.status !== "ok")
          .map((row) => ({
            host: row.host,
            lane: laneOf.get(row.run_id) ?? null,
            status: row.status,
            lastSyncAt: row.last_sync_at,
            error: row.error,
          })),
      };
  return {
    events,
    prs,
    agents,
    totals,
    missing,
    alerts,
    changes,
    lanes: laneRows(turns, {
      branches,
      prs,
      agents,
      hosts,
      alerts: asking,
      at: Date.parse(instant),
    }),
    tokenGroups: groupedBy(spent, ({ id, row }) =>
      identity(agents.get(id), row),
    ).map(({ label, items }) => ({
      label,
      agents: new Set(items.map((item) => item.id)).size,
      ...usageOf(items.flatMap((item) => item.row ?? [])),
    })),
    counters: {
      gatesStarted: gates.length,
      gatesRunning: gates.filter(({ gate, open }) => open && gate.result === "R")
        .length,
      waitingInRunBranch: changes.filter((pr) => pr.stage === 2).length,
      changesOnMain: changes.filter((pr) => pr.stage === 5).length,
    },
    working: turns.flatMap((turn) => turn.working),
    runBranches: [...branches.values()],
    stageMedians: {
      openToBranch: spread(
        inBranch.map((pr) => between(pr.openedAt, pr.mergedAt)),
      ),
      waitingInBranch: spread(
        inBranch.map((pr) => between(pr.mergedAt, landingOf(pr)?.openedAt)),
      ),
      landingToMain: spread(
        all
          .filter((pr) => pr.kind === "landing" && pr.merged)
          .map((pr) => between(pr.openedAt, pr.mergedAt)),
      ),
    },
    hours: hoursOf(state, snapshot.startTs, instant),
    coordinators: attribution("coordinator", 2),
    writers: attribution("writer", 3),
  };
}

// How full to draw a PR's ring. `full` is the frame at the end of the run, so a
// replay knows when each gate ended. A gate that is still running there fills by
// the typical length, never to 100%.
export function gateClock(full) {
  const ms = (value) => Date.parse(value);
  const median = (list, fallback) =>
    list.sort((a, b) => a - b)[list.length >> 1] ?? fallback;
  const fill = (start, end, typical, now) =>
    Number.isFinite(end)
      ? Math.max(0, Math.min(1, (now - start) / (end - start || 1)))
      : Math.max(0, Math.min(0.95, (now - start) / typical));

  // A push starts a round of gates, and so does entering the merge queue. Its
  // ring fills over the whole round, because a short first check would fill it
  // before the long one starts.
  const rounds = new Map(),
    roundLengths = { own: [], queue: [] },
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
      const kind = g.isQueue ? "queue" : "own";
      let round = list.findLast((item) => item.kind === kind);
      if (
        !round ||
        round.headSha !== g.headSha ||
        round.checks.has(g.check)
      ) {
        round = { kind, headSha: g.headSha, start, end, checks: new Set() };
        list.push(round);
      }
      round.checks.add(g.check);
      round.start = Math.min(round.start, start);
      round.end = Math.max(round.end, end);
    }
    for (const r of list)
      if (Number.isFinite(r.end) && r.end > r.start)
        roundLengths[r.kind].push(r.end - r.start);
    rounds.set(pr.key, list);
  }
  const typicalRound = {
    own: median(roundLengths.own, HOUR / 2),
    queue: median(roundLengths.queue, HOUR / 2),
  };
  const typicalCheck = new Map(
    [...checkLengths].map(([check, list]) => [check, median(list)]),
  );
  return {
    round(pr, now) {
      const kind = pr.queued ? "queue" : "own";
      const r = rounds
        .get(pr.key)
        ?.findLast((item) => item.kind === kind && item.start <= now);
      return r ? fill(r.start, r.end, typicalRound[kind], now) : 0;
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
        typicalCheck.get(gate.check) ?? typicalRound[gate.isQueue ? "queue" : "own"],
        now,
      );
    },
  };
}
