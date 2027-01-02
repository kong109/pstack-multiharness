#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  applyDelta,
  mergeLeaves,
  readRun,
  recordAgentFinished,
  recordPrLink,
  recordPrOutcome,
  resolveCurrentRun,
  sqliteAvailable,
  totals,
} from "./ledger.mjs";
import { SCHEMA_VERSION } from "./ledger-schema.mjs";
import { scrubJson, scrubText } from "./ledger-redact.mjs";
import { fetchFailedRuns, parsePrRef } from "./pr-landing.mjs";
import { main as flake, parseActionsUrl, sameOccurrence } from "./flake.mjs";

function positive(value, name) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0)
    throw new Error(`Expected a positive ${name}`);
  return n;
}

function resolveCoordinator(writerId, agents, rootAgentId) {
  const byId = new Map(agents.map((agent) => [agent.agent_id, agent]));
  const seen = new Set([writerId]);
  let parent = byId.get(writerId)?.parent_id;
  while (parent && !seen.has(parent)) {
    const agent = byId.get(parent);
    if (agent?.coordinates === 1) return parent;
    seen.add(parent);
    parent = agent?.parent_id;
  }
  return rootAgentId ?? writerId;
}

const codeRoles = /^(feature|refactoring|bug-fix|perf-issue|hillclimb)\b/;

// A lead links most pull requests itself, but the agent it gave the issue to
// wrote them. Take the first one at work on the issue since the last round.
function issueWriter(agents, links, link) {
  const ms = (ts, fallback) => (ts ? Date.parse(ts) : fallback);
  const before = links.find(
    (row) =>
      row.repo === link.repo &&
      row.pr_num === link.pr_num &&
      row.round === link.round - 1
  );
  const workers = agents
    .filter(
      (agent) =>
        agent.issue_num === link.issue_num &&
        ms(agent.started_at) <= ms(link.ts) &&
        ms(agent.finished_at, Infinity) >= ms(before?.ts, -Infinity)
    )
    .sort((a, b) => ms(a.started_at) - ms(b.started_at));
  return (
    workers.find((agent) => codeRoles.test(agent.role)) ??
    workers.find((agent) => agent.role === "coordinators")
  )?.agent_id;
}

// Links made before the ledger knew who worked on the issue name the lead.
function withWriters({ runs, agents, pr_links }, now) {
  const rootId = runs[0].root_agent_id;
  return pr_links.map((link) => {
    const writer =
      link.kind === "issue" &&
      link.writer_agent_id === rootId &&
      issueWriter(agents, pr_links, link);
    return writer
      ? {
          ...link,
          writer_agent_id: writer,
          coordinator_agent_id: resolveCoordinator(writer, agents, rootId),
          updated_at: now,
          seq_ms: Date.parse(now),
        }
      : link;
  });
}

export function linkPullRequest({
  runId,
  runsDir,
  cwd,
  env,
  agentId,
  repo,
  prNum,
  issueNum,
  kind,
  writerAgentId,
  coordinatorAgentId,
  branch,
  headSha,
  round,
  ifUnlinked = false,
}) {
  if (!sqliteAvailable()) return null;
  const resolved = resolveCurrentRun({ runId, runsDir, cwd, env });
  if (!resolved) return null;
  const current = agentId ? { ...resolved, agentId } : resolved;
  const { runs, agents, pr_links } = readRun(
    { runId: current.runId, runsDir: current.runsDir },
    { only: ["runs", "agents", "pr_links"] }
  );
  const run = runs[0];
  repo ??= current.repo ?? run?.repo;
  prNum = positive(prNum, "PR number");
  if (!parsePrRef(`${repo}#${prNum}`))
    throw new Error("Expected --repo owner/name");
  if (issueNum != null) issueNum = positive(issueNum, "issue number");
  const links = pr_links.filter(
    (link) => link.repo === repo && link.pr_num === prNum
  );
  if (ifUnlinked) {
    if (links.length) return links[0];
    const actor = agents.find((agent) => agent.agent_id === current.agentId);
    if (actor?.role && /(?:review|judge|critic)/i.test(actor.role)) return null;
  }

  let explicitWriter = writerAgentId;
  if (!writerAgentId && (issueNum || !current.agentId)) {
    const directory = (path) =>
      (existsSync(path) ? realpathSync(path) : resolve(path)) + sep;
    const here = directory(cwd ?? process.cwd());
    const lanes = agents.filter((agent) => {
      if (agent.kind !== "lane" || agent.finished_at) return false;
      if (issueNum) return agent.issue_num === issueNum;
      return agent.worktree && here.startsWith(directory(agent.worktree));
    });
    if (lanes.length === 1) {
      writerAgentId = lanes[0].agent_id;
      if (issueNum) explicitWriter = writerAgentId;
    }
  }
  writerAgentId ??= current.agentId ?? run?.root_agent_id;
  if (!writerAgentId) throw new Error("No ledger writer for this run");

  const round1 = links.find((link) => link.round === 1);
  const byLead = !explicitWriter && writerAgentId === run?.root_agent_id;
  const round1Writer = round1
    ? agents.find((agent) => agent.agent_id === round1.writer_agent_id)
    : null;
  const sameOrMissingHead =
    !headSha || !round1?.head_sha || headSha === round1.head_sha;
  const canCorrectProvisionalRound1 =
    Boolean(explicitWriter) &&
    Boolean(round1) &&
    links.length === 1 &&
    round1.kind === "direct" &&
    round1.writer_agent_id !== explicitWriter &&
    sameOrMissingHead &&
    (round1.writer_agent_id === run?.root_agent_id ||
      round1Writer?.coordinates === 1);

  if (round == null) {
    if (
      round1 &&
      links.length === 1 &&
      (byLead || round1.writer_agent_id === writerAgentId) &&
      sameOrMissingHead
    ) {
      return round1;
    }
    round = canCorrectProvisionalRound1
      ? 1
      : Math.max(0, ...links.map((link) => link.round)) + 1;
  } else {
    round = positive(round, "round");
  }

  const previous = links.find((link) => link.round === round);
  const replacingRound1 =
    Boolean(previous) && round === 1 && canCorrectProvisionalRound1;
  if (previous && !replacingRound1) {
    if (explicitWriter && previous.writer_agent_id !== explicitWriter)
      throw new Error(`PR #${prNum} round ${round} already has a writer`);
    return previous;
  }

  const author =
    byLead &&
    issueNum &&
    issueWriter(agents, links, {
      repo,
      pr_num: prNum,
      issue_num: issueNum,
      round,
      ts: new Date().toISOString(),
    });
  if (author) writerAgentId = author;
  if ((author || replacingRound1) && coordinatorAgentId == null) {
    coordinatorAgentId = resolveCoordinator(
      writerAgentId,
      agents,
      run?.root_agent_id
    );
  }

  const writer = agents.find((agent) => agent.agent_id === writerAgentId);
  issueNum ??=
    writer?.issue_num ?? links.find((link) => link.round === 1)?.issue_num;
  kind ??= issueNum ? "issue" : "direct";
  if (!["issue", "landing", "direct"].includes(kind))
    throw new Error("Invalid PR kind");

  return recordPrLink(
    {
      repo,
      prNum,
      issueNum,
      kind,
      writerAgentId,
      coordinatorAgentId,
      branch,
      headSha,
      round,
    },
    {
      ...current,
      cwd,
      env,
      agentId: current.agentId ?? writerAgentId,
      parentId: writerAgentId === current.agentId ? current.parentId : null,
    }
  );
}

const CHECKS = `pageInfo { hasNextPage endCursor }
  nodes {
    ... on CheckRun { name status conclusion detailsUrl startedAt completedAt checkSuite { workflowRun { runAttempt } } }
    ... on StatusContext { context state targetUrl createdAt }
  }`;

const HISTORY = `query LedgerPr($owner:String!, $name:String!, $pr:Int!, $after:String) {
  repository(owner:$owner, name:$name) {
    pullRequest(number:$pr) {
      title state createdAt mergedAt closedAt baseRefName
      timelineItems(first:50, after:$after, itemTypes:[
        PULL_REQUEST_COMMIT, HEAD_REF_FORCE_PUSHED_EVENT, PULL_REQUEST_REVIEW,
        ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT
      ]) {
        pageInfo { hasNextPage endCursor }
        nodes {
          __typename
          ... on PullRequestCommit { commit { ...Head } }
          ... on HeadRefForcePushedEvent { beforeCommit { ...Head } afterCommit { ...Head } }
          ... on PullRequestReview { state submittedAt commit { oid } }
          ... on AddedToMergeQueueEvent { createdAt }
          ... on RemovedFromMergeQueueEvent { createdAt reason }
        }
      }
    }
  }
}
fragment Head on Commit {
  oid statusCheckRollup { contexts(first:100) { ${CHECKS} } }
}`;

const MORE_CHECKS = `query LedgerChecks($owner:String!, $name:String!, $sha:GitObjectID!, $after:String) {
  repository(owner:$owner, name:$name) {
    object(oid:$sha) { ... on Commit { statusCheckRollup { contexts(first:100, after:$after) { ${CHECKS} } } } }
  }
}`;

function github(repo, query, variables) {
  const [owner, name] = repo.split("/");
  const args = ["api", "graphql", "-f", "query=" + query];
  for (const [key, value] of Object.entries({ owner, name, ...variables })) {
    if (value != null)
      args.push(typeof value === "number" ? "-F" : "-f", key + "=" + value);
  }
  const result = JSON.parse(
    execFileSync("gh", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 32 * 1024 * 1024,
      timeout: 30_000,
    })
  );
  if (result.errors?.length || !result.data?.repository)
    throw new Error(result.errors?.[0]?.message ?? `Cannot read ${repo}`);
  return result.data.repository;
}

function* pages(load) {
  let after;
  for (;;) {
    const { nodes, pageInfo } = load(after);
    yield* nodes.filter(Boolean);
    if (!pageInfo.hasNextPage) return;
    if (!pageInfo.endCursor || after === pageInfo.endCursor)
      throw new Error("Incomplete GitHub page");
    after = pageInfo.endCursor;
  }
}

export function fetchHistory({ repo, prNum }) {
  const ref = parsePrRef(`${repo}#${prNum}`);
  if (!ref) throw new Error("Invalid linked PR");
  const heads = new Map();
  const reviews = [],
    queue = [],
    gates = [];
  let pr, addedAt;
  const items = pages((after) => {
    const { pullRequest } = github(repo, HISTORY, { pr: prNum, after });
    if (!pullRequest) throw new Error(`Cannot read ${ref.id}`);
    pr ??= pullRequest;
    return pullRequest.timelineItems;
  });
  for (const item of items) {
    switch (item.__typename) {
      case "PullRequestCommit":
        heads.set(item.commit.oid, item.commit);
        break;
      case "HeadRefForcePushedEvent":
        for (const head of [item.beforeCommit, item.afterCommit])
          if (head) heads.set(head.oid, head);
        break;
      case "PullRequestReview":
        reviews.push({
          state: item.state,
          ts: item.submittedAt,
          headSha: item.commit?.oid,
        });
        break;
      case "AddedToMergeQueueEvent":
        addedAt = item.createdAt;
        queue.push({ kind: "queued", ts: addedAt });
        break;
      case "RemovedFromMergeQueueEvent":
        if (item.reason?.toLowerCase() !== "merged") {
          const runs = fetchFailedRuns(ref, {
            addedAt,
            removedAt: item.createdAt,
            baseRefName: pr.baseRefName,
          });
          queue.push({
            kind: "queue_dropped",
            ts: item.createdAt,
            reason: item.reason,
            runs,
          });
        }
        addedAt = null;
        break;
    }
  }
  for (const [headSha, head] of heads) {
    if (!head.statusCheckRollup) continue;
    const checks = pages((after) =>
      after
        ? github(repo, MORE_CHECKS, { sha: headSha, after }).object
            .statusCheckRollup.contexts
        : head.statusCheckRollup.contexts
    );
    for (const check of checks) {
      gates.push({
        headSha,
        check: check.name ?? check.context,
        status: check.status,
        conclusion: check.conclusion ?? check.state,
        startedAt: check.startedAt ?? check.createdAt,
        completedAt: check.completedAt,
        ts: check.completedAt ?? check.startedAt ?? check.createdAt,
        url: check.detailsUrl ?? check.targetUrl,
        attempt: check.checkSuite?.workflowRun?.runAttempt,
      });
    }
  }
  return {
    title: pr.title,
    state: pr.state,
    baseBranch: pr.baseRefName,
    openedAt: pr.createdAt,
    mergedAt: pr.mergedAt,
    closedAt: pr.closedAt,
    gates,
    reviews,
    queue,
  };
}

export function fetchKnownFlakes(repo) {
  let output, error;
  const code = flake(
    ["list", "--repo", repo, "--since", "1970-01-01", "--json"],
    {
      write: (line) => {
        output = line;
      },
      error: (line) => {
        error = line;
      },
    }
  );
  if (code) throw new Error(error);
  return JSON.parse(output);
}

function knownFlake(flakes, { test, url, attempt, runs = [] }) {
  const actions = [url, ...runs].filter(Boolean).map(parseActionsUrl);
  return flakes.find((issue) => {
    if (!issue.test) return false;
    if (test && issue.test === test) return true;
    return issue.occurrences?.some((hit) =>
      actions.some((action) => {
        if (!action.isActions) return hit.url === action.url;
        if (
          action.attempt == null &&
          attempt == null &&
          !action.job &&
          !runs.length
        )
          return hit.url === action.url;
        return sameOccurrence(hit, {
          ...action,
          attempt: action.attempt ?? attempt ?? hit.attempt,
        });
      })
    );
  });
}

const gateFailures = new Set([
  "FAILURE",
  "ERROR",
  "TIMED_OUT",
  "STARTUP_FAILURE",
  "ACTION_REQUIRED",
]);
const failedGate = (gate) => gateFailures.has(gate.conclusion?.toUpperCase());

function outcome({ repo, prNum }, pr, flakes, previous, fetchedAt) {
  const state = pr.state?.toUpperCase();
  if (!["OPEN", "MERGED", "CLOSED"].includes(state))
    throw new Error(`Missing or invalid state for ${repo}#${prNum}`);
  const openedAt = pr.openedAt ?? pr.createdAt ?? previous?.opened_at;
  const timeline = new Map();
  const causes = new Map();
  const key = ({ kind, ts, headSha, check }) =>
    JSON.stringify([kind, ts, headSha, check]);
  const add = (event) => timeline.set(key(event), event);
  for (const event of JSON.parse(previous?.timeline_json ?? "[]")) add(event);
  for (const cause of JSON.parse(previous?.failure_causes_json ?? "[]"))
    causes.set(key(cause), cause);
  function fail(kind, details, evidence) {
    const issue = evidence && knownFlake(flakes, evidence);
    const cause = { kind, ...details, reason: issue ? "flaky" : "unknown" };
    if (issue) cause.flakeIssue = `${issue.repo ?? repo}#${issue.number}`;
    const id = key(cause);
    if (issue || !causes.has(id)) causes.set(id, cause);
  }
  if (openedAt)
    add({
      kind: "opened",
      ts: openedAt,
      ...(pr.baseBranch ? { baseBranch: pr.baseBranch } : {}),
    });
  if (pr.gates || state !== "OPEN") {
    for (const [entryKey, event] of timeline) {
      if (event.kind === "gate_running") timeline.delete(entryKey);
    }
  }
  for (const gate of pr.gates ?? []) {
    const conclusion = gate.conclusion?.toUpperCase();
    const status = gate.status?.toUpperCase();
    const ts = gate.ts ?? gate.completedAt ?? gate.startedAt;
    const startedAt = gate.startedAt;
    const causeDetails = {
      ts,
      headSha: gate.headSha,
      check: gate.check ?? gate.name,
    };
    const details = {
      ...causeDetails,
      ...(startedAt && startedAt !== ts ? { startedAt } : {}),
    };
    if (failedGate(gate)) {
      add({ kind: "gate_failed", ...details });
      fail("gate", causeDetails, gate);
    } else if (conclusion === "SUCCESS") {
      add({ kind: "gate_passed", ...details });
    } else if (conclusion === "CANCELLED") {
      add({ kind: "gate_cancelled", ...details });
    } else if (state === "OPEN" && !conclusion && status === "IN_PROGRESS") {
      add({ kind: "gate_running", ...details });
    }
  }
  for (const review of pr.reviews ?? []) {
    const verdict = review.state.toLowerCase();
    if (verdict === "pending") continue;
    const details = {
      ts: review.ts ?? review.submittedAt,
      headSha: review.headSha,
    };
    add({ kind: "review_" + verdict, ...details });
    if (verdict === "changes_requested") fail("review", details);
  }
  for (const { kind, ts, reason, runs } of pr.queue ?? []) {
    add({ kind, ts, reason });
    if (kind === "queue_dropped") fail("queue", { ts }, { runs });
  }
  if (state === "MERGED") add({ kind: "merged", ts: pr.mergedAt });
  else if (state === "CLOSED") add({ kind: "closed", ts: pr.closedAt });

  const failureCauses = [...causes.values()];
  return {
    repo,
    prNum,
    title: pr.title,
    state,
    openedAt,
    mergedAt: pr.mergedAt,
    closedAt: pr.closedAt,
    fetchedAt,
    gateFailed: failureCauses.some((c) => c.kind === "gate"),
    reviewFailed: failureCauses.some((c) => c.kind === "review"),
    queueFailed: failureCauses.some((c) => c.kind === "queue"),
    flakyFailed: failureCauses.some((c) => c.reason === "flaky"),
    failureCauses,
    timeline: [...timeline.values()].sort(
      (a, b) => Date.parse(a.ts) - Date.parse(b.ts)
    ),
  };
}

const DISCOVER = `query LedgerOpenings($owner:String!, $name:String!, $after:String) {
  repository(owner:$owner, name:$name) {
    pullRequests(first:100, after:$after, orderBy:{field:CREATED_AT, direction:DESC}) {
      nodes { number title createdAt } pageInfo { hasNextPage endCursor }
    }
  }
}`;

function* openings(run) {
  for (const item of pages(
    (after) => github(run.repo, DISCOVER, { after }).pullRequests
  )) {
    if (Date.parse(item.createdAt) < Date.parse(run.started_at)) break;
    yield item;
  }
}

const prKey = (row) => `${row.repo}#${row.pr_num}`;

// fetchPr({ repo, prNum }) returns PR dates plus gates, reviews and queue
// events as in fetchHistory. fetchFlakes(repo) returns flake.mjs list --json.
// Anyone can merge a landing PR, so the lander may never report the end of the
// run. Close it at the merge time. A run that tackle joined belongs to the
// session that started it.
function closeLanded(ctx) {
  const { runs, tackle_runs, pr_outcomes } = readRun(ctx, {
    only: ["runs", "tackle_runs", "pr_outcomes"],
  });
  const [run] = runs;
  if (run.ended_at || run.workflow_tags !== '["tackle"]') return;
  const landings = tackle_runs.map((row) =>
    pr_outcomes.find(
      (pr) =>
        pr.repo === row.repo &&
        pr.pr_num === JSON.parse(row.landing_json ?? "null")?.pr &&
        pr.state?.toUpperCase() === "MERGED"
    )
  );
  if (!landings.length || landings.some((pr) => !pr?.merged_at)) return;
  recordAgentFinished(
    {
      outcome: "merged",
      verdict: "merged",
      finishedAt: landings.map((pr) => pr.merged_at).sort().at(-1),
    },
    { ...ctx, agentId: run.root_agent_id }
  );
  mergeLeaves(ctx);
}

const outcomeFields = {
  title: "title",
  state: "state",
  openedAt: "opened_at",
  mergedAt: "merged_at",
  closedAt: "closed_at",
};

// Another request for the same history is no news, only a later fetched_at.
function sameOutcome(row, next) {
  return (
    row &&
    Object.entries(outcomeFields).every(
      ([key, column]) => (scrubText(next[key]) ?? null) === row[column]
    ) &&
    scrubJson(next.timeline) === row.timeline_json &&
    scrubJson(next.failureCauses) === row.failure_causes_json
  );
}

// Does everything it can. It throws at the end when some of it failed.
export async function syncPullRequests({
  runId,
  runsDir,
  fetchPr = fetchHistory,
  fetchFlakes = fetchKnownFlakes,
  now = Date.now,
  repoPrs,
  discover = false,
}) {
  if (!sqliteAvailable()) return null;
  const ctx = { runId, runsDir };
  const data = readRun(ctx, {
    only: ["runs", "agents", "pr_links", "pr_outcomes"],
  });
  const run = data.runs[0];
  if (!run) throw new Error("Unknown ledger run");
  const time = () =>
    new Date(typeof now === "function" ? now() : now).toISOString();
  const failures = [];
  const attempt = async (label, work) => {
    try {
      return await work();
    } catch (error) {
      // The message of a failed gh command repeats its whole query.
      const why = error.stderr?.toString().trim() || error.message;
      failures.push(`${label}: ${why}`);
    }
  };
  data.pr_links = withWriters(data, new Date().toISOString());
  const links = new Map(data.pr_links.map((row) => [prKey(row), row]));
  const outcomes = new Map(data.pr_outcomes.map((row) => [prKey(row), row]));
  const flakes = new Map();
  const publish = (tables) =>
    applyDelta({ ...ctx, delta: { v: SCHEMA_VERSION, runId, tables } });
  if (links.size) publish({ pr_links: data.pr_links });
  const save = (payload) => {
    const row = recordPrOutcome(payload, {
      ...ctx,
      agentId: run.root_agent_id,
    });
    if (!row) throw new Error("Cannot write PR outcome");
    // Keep the root leaf recoverable and publish each success before the next network read.
    publish({ pr_outcomes: [row] });
  };
  let fetched = 0;
  for (const [key, { repo, pr_num: prNum }] of links) {
    const previous = outcomes.get(key);
    if (["MERGED", "CLOSED"].includes(previous?.state?.toUpperCase())) continue;
    await attempt(key, async () => {
      const ref = { repo, prNum };
      const asked = time();
      const pr = await fetchPr(ref);
      const hasFailure =
        pr.gates?.some(failedGate) ||
        pr.queue?.some((event) => event.kind === "queue_dropped");
      if (hasFailure && !flakes.has(repo)) {
        const list = await attempt(`${repo} flakes`, () => fetchFlakes(repo));
        flakes.set(repo, list ?? []);
      }
      const next = outcome(
        ref,
        pr,
        flakes.get(repo) ?? [],
        previous,
        pr.fetchedAt ?? asked
      );
      if (!sameOutcome(previous, next)) save(next);
      fetched++;
    });
  }
  const fetchedAt = time();
  const unlinked = (item) => {
    const repo = item.repo ?? run.repo;
    const prNum = positive(item.prNum ?? item.number, "PR number");
    const key = `${repo}#${prNum}`;
    const openedAt = item.openedAt ?? item.createdAt;
    const ts = Date.parse(openedAt);
    if (
      links.has(key) ||
      outcomes.has(key) ||
      !(
        ts >= Date.parse(run.started_at) &&
        ts <= Date.parse(run.ended_at ?? fetchedAt)
      )
    )
      return;
    // A discovery row is deliberately incomplete. A later link still needs full history.
    const stub = {
      repo,
      prNum,
      title: item.title,
      openedAt,
      timeline: [{ kind: "opened", ts: openedAt }],
      fetchedAt,
    };
    save(stub);
    outcomes.set(key, stub);
  };
  await attempt("open pull requests", () => {
    for (const item of repoPrs ?? (discover ? openings(run) : []))
      unlinked(item);
  });
  await attempt("run close", () => closeLanded(ctx));
  if (failures.length) throw new Error(failures.join("; "));
  return {
    runId,
    fetched,
    cached: links.size - fetched,
    unlinkedPrs: [...outcomes.keys()].filter((key) => !links.has(key)).length,
  };
}

// readRun includes live leaves that have not reached run.sqlite yet. UNION counts
// each agent once per PR even if they reviewed it and worked on a fix round.
const COSTS = `WITH RECURSIVE
  agents AS (
    SELECT value->>'agent_id' id, value->>'parent_id' parent, value->>'pr_num' pr,
           value->>'kind' kind, value->>'role' role FROM json_each(?)
  ),
  links AS (
    SELECT value->>'repo' repo, value->>'pr_num' pr, value->>'writer_agent_id' id
    FROM json_each(?)
  ),
  writers(repo, pr, id) AS (
    SELECT * FROM links
    UNION SELECT w.repo, w.pr, a.id FROM writers w JOIN agents a ON a.parent = w.id
  ),
  contributors AS (
    SELECT * FROM writers
    UNION SELECT l.repo, l.pr, a.id FROM links l JOIN agents a USING (pr)
      WHERE (a.kind LIKE '%review%' OR a.role LIKE '%review%') AND l.repo = coalesce(?, l.repo)
  ),
  usage AS (
    SELECT value->>'agent_id' id, value->>'input_tokens' i, value->>'output_tokens' o,
           value->>'cache_read_tokens' r, value->>'cache_write_tokens' w FROM json_each(?)
  )
  SELECT repo, pr AS pr_num, sum(i) input, sum(o) output, sum(r) cacheRead, sum(w) cacheWrite
  FROM contributors LEFT JOIN usage USING (id) GROUP BY repo, pr`;

const buckets = ["input", "output", "cacheRead", "cacheWrite"];

function mergeStats(rows) {
  const tokensPerMergedPr = {};
  for (const name of buckets) {
    const known = rows.map((row) => row[name]).filter((n) => n != null);
    tokensPerMergedPr[name] = known.length
      ? known.reduce((a, b) => a + b) / known.length
      : null;
  }
  const times = rows
    .map((row) => row.duration)
    .filter((n) => n >= 0)
    .sort((a, b) => a - b);
  const medianTimeToMergeMs = times.length
    ? (times[Math.floor((times.length - 1) / 2)] +
        times[Math.floor(times.length / 2)]) /
      2
    : null;
  return { tokensPerMergedPr, medianTimeToMergeMs };
}

export async function pullRequestTotals({ runId, runsDir, by }) {
  const ctx = { runId, runsDir };
  const summary = totals({ ...ctx, by });
  if (!summary) return null;
  const data = readRun(ctx, {
    only: ["runs", "agents", "pr_links", "pr_outcomes", "usage_buckets"],
  });
  const agents = new Map(data.agents.map((agent) => [agent.agent_id, agent]));
  const owners = new Map(
    data.pr_links
      .filter((link) => link.round === 1)
      .map((link) => [
        prKey(link),
        by === "coordinator" ? link.coordinator_agent_id : link.writer_agent_id,
      ])
  );
  const merged = new Map(
    data.pr_outcomes
      .filter(
        (pr) => (pr.merged_at || pr.state === "MERGED") && owners.has(prKey(pr))
      )
      .map((pr) => [
        prKey(pr),
        Date.parse(pr.merged_at) - Date.parse(pr.opened_at),
      ])
  );
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  try {
    const rows = db
      .prepare(COSTS)
      .all(
        JSON.stringify(data.agents),
        JSON.stringify(data.pr_links.filter((link) => merged.has(prKey(link)))),
        data.runs[0]?.repo ?? null,
        JSON.stringify(data.usage_buckets)
      );
    for (const row of rows) {
      row.duration = merged.get(prKey(row));
      row.owner = agents.get(owners.get(prKey(row)));
    }
    for (const group of summary.groups ?? []) {
      const matches = rows.filter(
        ({ owner }) =>
          (!("model" in group) ||
            (group.model === (owner?.actual_model ?? null) &&
              group.effort === (owner?.actual_effort ?? ""))) &&
          (!("role" in group) || group.role === (owner?.role ?? null))
      );
      Object.assign(group, mergeStats(matches));
    }
    return { ...summary, ...mergeStats(rows) };
  } finally {
    db.close();
  }
}

function usage(tokens) {
  return buckets
    .map((field) => {
      const partial =
        tokens[field] != null && tokens.unreportedFields?.includes(field);
      return `${field} ${tokens[field] ?? "not reported"}${partial ? " (partial)" : ""}`;
    })
    .join(", ");
}

function counts(row) {
  const { passed, n, percentage } = row.firstPass;
  const rate = percentage == null ? "" : ` (${percentage.toFixed(1)}%)`;
  const failures = Object.entries(row.failures).map(
    ([cause, count]) => cause + " " + count
  );
  const median =
    row.medianTimeToMergeMs == null
      ? "not reported"
      : row.medianTimeToMergeMs + " ms";
  return [
    `${row.agents} agent${row.agents === 1 ? "" : "s"}, ${row.prs} PR${row.prs === 1 ? "" : "s"}, ${row.mergedPrs} merged, ${row.failedPrs} failed`,
    ...failures,
    `first pass ${passed}/${n}${rate}`,
    `median time to merge ${median}`,
    `tokens per merged PR [${usage(row.tokensPerMergedPr)}]`,
  ].join(", ");
}

function renderTotals(summary) {
  const lines = [
    counts(summary),
    `${summary.unlinkedPrs} unlinked PRs (not recorded)`,
    "Own " + usage(summary.own),
    "Subtree " + usage(summary.subtree),
  ];
  for (const group of summary.groups ?? []) {
    const label =
      [group.role, group.model, group.effort].filter(Boolean).join(" ") ||
      "not recorded";
    lines.push([label, counts(group), usage(group.tokens)].join("\t"));
  }
  for (const host of summary.missingHosts)
    lines.push(
      `${host.host} ${host.status}, last sync ${host.lastSyncAt ?? "never"}`
    );
  for (const agent of summary.unreported)
    lines.push(`${agent.agentId} did not report ${agent.fields.join(", ")}`);
  return [...lines, summary.note].join("\n");
}

async function cli([command, ...args]) {
  if (!sqliteAvailable()) return;
  const string = { type: "string" },
    boolean = { type: "boolean" };
  const { values } = parseArgs({
    args,
    options: {
      run: string,
      "runs-dir": string,
      json: boolean,
      sync: boolean,
      discover: boolean,
      repo: string,
      pr: string,
      issue: string,
      kind: string,
      writer: string,
      round: string,
      coordinator: string,
      branch: string,
      head: string,
      "if-unlinked": boolean,
      by: string,
    },
  });
  const current = resolveCurrentRun({
    runId: values.run,
    runsDir: values["runs-dir"],
  });
  if (!current) throw new Error("No active ledger run");
  const ctx = { runId: current.runId, runsDir: current.runsDir };
  if (command === "link") {
    if (!values.repo) throw new Error("Expected --repo owner/name");
    const row = linkPullRequest({
      ...ctx,
      repo: values.repo,
      prNum: values.pr,
      issueNum: values.issue,
      kind: values.kind,
      writerAgentId: values.writer,
      coordinatorAgentId: values.coordinator,
      branch: values.branch,
      headSha: values.head,
      round: values.round,
      ifUnlinked: values["if-unlinked"],
    });
    if (row) console.log(JSON.stringify(row));
    return;
  }
  if (command !== "sync" && command !== "totals")
    throw new Error("Expected link, sync or totals");
  if (command === "sync" || values.sync) {
    const result = await syncPullRequests({
      ...ctx,
      discover: values.discover,
    });
    if (command === "sync") {
      console.log(
        values.json
          ? JSON.stringify(result)
          : `${result.fetched} fetched, ${result.cached} cached, ${result.unlinkedPrs} unlinked PRs (not recorded)`
      );
      return;
    }
  }
  const summary = await pullRequestTotals({ ...ctx, by: values.by });
  console.log(values.json ? JSON.stringify(summary) : renderTotals(summary));
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url
) {
  try {
    await cli(process.argv.slice(2));
  } catch (error) {
    console.error("pstack ledger GitHub: " + scrubText(error.message));
    process.exitCode = 1;
  }
}
