#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const LABEL_NAME = "flake";
const LABEL_DESCRIPTION = "Test that fails intermittently";
const LABEL_COLOR = "FBCA04";
const MAX_TEST_ID = 300;
const MAX_TITLE = 200;
const MAX_UNTRACKED_TITLE = 80;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_CLAIM_HOURS = 12;
const MAX_CLAIM_HOURS = 168;

const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const GH_OUTPUT_LIMIT_BYTES = 256 * 1024 * 1024;
const FAILED_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "cancelled",
  "startup_failure",
]);
const LIST_ISSUES_QUERY = `query($owner: String!, $name: String!, $label: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    issues(first: 50, after: $after, labels: [$label], states: [OPEN, CLOSED], orderBy: {field: CREATED_AT, direction: ASC}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number title state body url createdAt closedAt
        comments(first: 100) {
          pageInfo { hasNextPage }
          nodes { body createdAt authorAssociation }
        }
      }
    }
  }
}`;
const VALID_KINDS = new Set(["queue-drop", "pr-ci", "branch", "local"]);
const KIND_WORDS = {
  "queue-drop": "Merge queue drop",
  "pr-ci": "PR CI failure",
  branch: "Branch CI failure",
  local: "Local failure",
};
const OPEN_STATUS_ORDER = ["fix-due", "untracked", "stale", "fixing", "watch"];
const ALL_STATUS_ORDER = [...OPEN_STATUS_ORDER, "closed"];
const GATE_STATUSES = ["fix-due", "untracked", "stale"];
const GATE_MESSAGES = {
  "fix-due":
    "fix-due: start the fix now and claim it with flake.mjs claim --issue <n> --holder <who>",
  untracked:
    "untracked: adopt it with flake.mjs adopt --issue <n> --test <id>, or close it",
  stale: "stale: close it. A new failure reopens it",
};

const MARKER_RE = /<!--\s*pstack-flake\s+(\{[^\r\n]*?\})\s*-->/g;
const ACTIONS_PATH_RE =
  /^\/([^/]+)\/([^/]+)\/actions\/runs\/(\d+)(?:\/attempts\/(\d+))?(?:\/job\/(\d+))?\/?$/;
const GITHUB_REPO_PATH_RE = /^\/([^/]+)\/([^/]+)(?:\/|$)/;
const MERGE_QUEUE_PR_RE = /^gh-readonly-queue\/.+\/pr-(\d+)(?:-|$)/;
const REPO_RE = /^[^/\s]+\/[^/\s]+$/;
const SINCE_HOURS_RE = /^(\d+(?:\.\d+)?)h$/;
const ISO_DATE_RE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

class FlakeError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

const usageError = (message) => new FlakeError(message, 2);
const failureError = (message) => new FlakeError(message, 1);

export function normalizeTestId(raw) {
  if (typeof raw !== "string") {
    throw failureError("test id must be a string");
  }
  const normalized = raw.trim().replace(/\s+/g, " ");
  if (normalized.length === 0) {
    throw failureError("test id must not be empty");
  }
  if (normalized.length > MAX_TEST_ID) {
    throw failureError(`test id exceeds ${MAX_TEST_ID} characters`);
  }
  return normalized;
}

export function issueTitle(testId) {
  return `flake: ${testId}`.slice(0, MAX_TITLE);
}

// Escape < and > as Unicode sequences so test ids containing --> cannot close the HTML comment.
export function formatMarker(payload) {
  const json = JSON.stringify(payload)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e");
  return `<!-- pstack-flake ${json} -->`;
}

export function parseMarkers(text) {
  if (typeof text !== "string" || !text) return [];
  const markers = [];
  MARKER_RE.lastIndex = 0;
  let match;
  while ((match = MARKER_RE.exec(text)) !== null) {
    try {
      const parsed = JSON.parse(match[1]);
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        parsed.v === 1 &&
        typeof parsed.type === "string"
      ) {
        markers.push(parsed);
      }
    } catch {
      continue;
    }
  }
  return markers;
}

export function parseActionsUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw usageError("--url is required");
  }
  const trimmed = rawUrl.trim();
  const notActions = (repo = null) => ({
    isActions: false,
    url: trimmed,
    repo,
    run: null,
    attempt: null,
    job: null,
    pr: null,
  });
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return notActions();
  }
  if (parsed.protocol === "https:" && parsed.hostname === "github.com") {
    const actionsMatch = parsed.pathname.match(ACTIONS_PATH_RE);
    if (actionsMatch) {
      const [, owner, name, run, attemptStr, job] = actionsMatch;
      const prParam = parsed.searchParams.get("pr");
      const pr = prParam && /^[1-9]\d*$/.test(prParam) ? Number(prParam) : null;
      const cleanPath = parsed.pathname.replace(/\/$/, "");
      return {
        isActions: true,
        url: `https://github.com${cleanPath}`,
        repo: `${owner}/${name}`,
        run,
        attempt: attemptStr ? Number(attemptStr) : null,
        job: job ?? null,
        pr,
      };
    }
    const repoMatch = parsed.pathname.match(GITHUB_REPO_PATH_RE);
    if (repoMatch) return notActions(`${repoMatch[1]}/${repoMatch[2]}`);
  }
  return notActions();
}

export function parseSince(raw, now = new Date()) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw usageError("--since requires an ISO timestamp or <N>h");
  }
  const trimmed = raw.trim();
  const hoursMatch = trimmed.match(SINCE_HOURS_RE);
  if (hoursMatch) {
    const hours = Number(hoursMatch[1]);
    if (!Number.isFinite(hours) || hours <= 0) {
      throw usageError("--since hours must be greater than zero");
    }
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
    return new Date(nowMs - hours * 3_600_000);
  }
  if (ISO_DATE_RE.test(trimmed)) {
    const parsedMs = Date.parse(trimmed);
    if (Number.isFinite(parsedMs)) {
      return new Date(parsedMs);
    }
  }
  throw usageError(`invalid --since value: ${raw}`);
}

export function sameOccurrence(a, b) {
  const aActions = a.repo != null && a.run != null && a.attempt != null;
  const bActions = b.repo != null && b.run != null && b.attempt != null;
  if (aActions && bActions) {
    if (
      String(a.repo).toLowerCase() !== String(b.repo).toLowerCase() ||
      String(a.run) !== String(b.run) ||
      Number(a.attempt) !== Number(b.attempt)
    ) {
      return false;
    }
    return a.job == null || b.job == null || String(a.job) === String(b.job);
  }
  if (!aActions && !bActions) {
    return a.url === b.url;
  }
  return false;
}

function sortedTrustedComments(comments) {
  if (!Array.isArray(comments)) return [];
  return comments
    .filter((comment) => TRUSTED_ASSOCIATIONS.has(comment?.authorAssociation))
    .slice()
    .sort((a, b) => {
      const aMs = Date.parse(a?.createdAt ?? "");
      const bMs = Date.parse(b?.createdAt ?? "");
      if (!Number.isFinite(aMs) || !Number.isFinite(bMs)) return 0;
      return aMs - bMs;
    });
}

function tryNormalizeTestId(raw) {
  try {
    return normalizeTestId(raw);
  } catch {
    return null;
  }
}

export function extractTestId(issue) {
  for (const marker of parseMarkers(issue?.body || "")) {
    if (marker.type === "test") {
      const id = tryNormalizeTestId(marker.test);
      if (id) return id;
    }
  }
  for (const comment of sortedTrustedComments(issue?.comments)) {
    for (const marker of parseMarkers(comment.body || "")) {
      if (marker.type === "test") {
        const id = tryNormalizeTestId(marker.test);
        if (id) return id;
      }
    }
  }
  return null;
}

function summarizeOccurrences(occurrences) {
  let queueDrops = 0;
  let minutes = 0;
  let last = null;
  let lastMs = -Infinity;
  for (const occurrence of occurrences) {
    if (occurrence.kind === "queue-drop") queueDrops += 1;
    if (
      typeof occurrence.minutes === "number" &&
      Number.isFinite(occurrence.minutes)
    ) {
      minutes += occurrence.minutes;
    }
    const atMs = Date.parse(occurrence.at ?? "");
    if (Number.isFinite(atMs) && atMs > lastMs) {
      lastMs = atMs;
      last = occurrence.at;
    }
  }
  return { count: occurrences.length, queueDrops, minutes, last };
}

export function evaluateFlake(issue, now = new Date(), options = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const sinceMs =
    options.since == null
      ? null
      : options.since instanceof Date
        ? options.since.getTime()
        : Date.parse(options.since);

  const test = extractTestId(issue);
  const trusted = sortedTrustedComments(issue?.comments);
  const allOccurrences = [];
  let currentClaim = null;

  for (const comment of trusted) {
    const commentMs = Date.parse(comment.createdAt ?? "");
    for (const marker of parseMarkers(comment.body || "")) {
      if (marker.type === "occurrence") {
        if (
          !allOccurrences.some((existing) => sameOccurrence(existing, marker))
        ) {
          allOccurrences.push(marker);
        }
      } else if (
        marker.type === "claim" &&
        typeof marker.holder === "string" &&
        marker.holder.trim() &&
        typeof marker.until === "string" &&
        Number.isFinite(Date.parse(marker.until))
      ) {
        const currentUntilMs = currentClaim
          ? Date.parse(currentClaim.until)
          : -Infinity;
        if (
          !currentClaim ||
          (Number.isFinite(commentMs) && currentUntilMs <= commentMs) ||
          currentClaim.holder === marker.holder
        ) {
          currentClaim = { holder: marker.holder, until: marker.until };
        }
      } else if (
        marker.type === "release" &&
        typeof marker.holder === "string" &&
        currentClaim &&
        currentClaim.holder === marker.holder
      ) {
        currentClaim = null;
      }
    }
  }

  const claim =
    currentClaim && Date.parse(currentClaim.until) > nowMs
      ? currentClaim
      : null;

  const fullSummary = summarizeOccurrences(allOccurrences);
  const isClosed = String(issue?.state || "").toUpperCase() === "CLOSED";
  const staleRefMs = fullSummary.last
    ? Date.parse(fullSummary.last)
    : Date.parse(issue?.createdAt ?? "");
  const isStale =
    Number.isFinite(staleRefMs) && nowMs - staleRefMs > THIRTY_DAYS_MS;

  let status;
  if (isClosed) {
    status = "closed";
  } else if (!test) {
    status = "untracked";
  } else if (claim) {
    status = "fixing";
  } else if (isStale) {
    status = "stale";
  } else if (
    fullSummary.count >= 2 ||
    fullSummary.queueDrops > 0 ||
    allOccurrences.some((o) => o.recurrence === true)
  ) {
    status = "fix-due";
  } else {
    status = "watch";
  }

  const occurrences =
    sinceMs == null
      ? allOccurrences
      : allOccurrences.filter((o) => {
          const atMs = Date.parse(o.at ?? "");
          return Number.isFinite(atMs) && atMs >= sinceMs;
        });
  const summary =
    sinceMs == null ? fullSummary : summarizeOccurrences(occurrences);

  return {
    number: issue.number,
    url: issue.url,
    title: issue.title,
    state: issue.state,
    createdAt: issue.createdAt ?? null,
    closedAt: issue.closedAt ?? null,
    test,
    occurrences,
    count: summary.count,
    queueDrops: summary.queueDrops,
    minutes: summary.minutes,
    last: summary.last,
    claim,
    status,
  };
}

function createGitHubStore(gh) {
  function exec(args, input) {
    const result = gh(args, input);
    if (!result || result.status !== 0) {
      const detail = (result?.stderr || result?.stdout || "gh command failed")
        .replace(/\r?\n/g, " ")
        .trim();
      throw failureError(`gh ${args[0] || ""} failed: ${detail}`);
    }
    return result.stdout ?? "";
  }

  function execJson(args, input) {
    const stdout = exec(args, input);
    try {
      return JSON.parse(stdout);
    } catch {
      throw failureError(`invalid JSON from gh ${args[0] || ""}`);
    }
  }

  function getIssue(repo, number) {
    return execJson([
      "issue",
      "view",
      String(number),
      "--repo",
      repo,
      "--json",
      "number,title,state,body,comments,url,createdAt,closedAt,labels",
    ]);
  }

  return {
    currentRepo() {
      const repo = exec([
        "repo",
        "view",
        "--json",
        "nameWithOwner",
        "--jq",
        ".nameWithOwner",
      ]).trim();
      if (!REPO_RE.test(repo)) {
        throw failureError(`unable to resolve repository: ${repo}`);
      }
      return repo;
    },

    listIssues(repo) {
      const [owner, name] = repo.split("/");
      const issues = [];
      let after = null;
      for (;;) {
        const args = [
          "api",
          "graphql",
          "-f",
          `query=${LIST_ISSUES_QUERY}`,
          "-f",
          `owner=${owner}`,
          "-f",
          `name=${name}`,
          "-f",
          `label=${LABEL_NAME}`,
        ];
        if (after) args.push("-f", `after=${after}`);
        const page = execJson(args)?.data?.repository?.issues;
        if (!Array.isArray(page?.nodes)) {
          throw failureError(`unable to list ${LABEL_NAME} issues in ${repo}`);
        }
        for (const node of page.nodes) {
          issues.push(
            node.comments.pageInfo.hasNextPage
              ? getIssue(repo, node.number)
              : { ...node, comments: node.comments.nodes }
          );
        }
        if (!page.pageInfo?.hasNextPage) return issues;
        const next = page.pageInfo.endCursor;
        if (!next || next === after) {
          throw failureError(
            `the list of ${LABEL_NAME} issues in ${repo} stopped before its last page`
          );
        }
        after = next;
      }
    },

    getIssue,

    ensureLabel(repo) {
      const result = gh([
        "label",
        "create",
        LABEL_NAME,
        "--repo",
        repo,
        "--description",
        LABEL_DESCRIPTION,
        "--color",
        LABEL_COLOR,
      ]);
      if (result && result.status === 0) return;
      const stderr = result?.stderr || "";
      if (/already exists/i.test(stderr)) return;
      const detail = (stderr || result?.stdout || "gh label create failed")
        .replace(/\r?\n/g, " ")
        .trim();
      throw failureError(`gh label create failed: ${detail}`);
    },

    addLabel(repo, number) {
      exec([
        "issue",
        "edit",
        String(number),
        "--repo",
        repo,
        "--add-label",
        LABEL_NAME,
      ]);
    },

    createIssue(repo, title, body) {
      const stdout = exec(
        [
          "issue",
          "create",
          "--repo",
          repo,
          "--title",
          title,
          "--label",
          LABEL_NAME,
          "--body-file",
          "-",
        ],
        body
      );
      const lines = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const url = lines[lines.length - 1] || "";
      const match = url.match(/\/(\d+)\/?$/);
      if (!match) {
        throw failureError(`unexpected gh issue create output: ${url}`);
      }
      return { number: Number(match[1]), url };
    },

    addComment(repo, number, body) {
      exec(
        [
          "issue",
          "comment",
          String(number),
          "--repo",
          repo,
          "--body-file",
          "-",
        ],
        body
      );
    },

    reopenIssue(repo, number) {
      exec(["issue", "reopen", String(number), "--repo", repo]);
    },

    closeIssue(repo, number, reason, comment) {
      exec([
        "issue",
        "close",
        String(number),
        "--repo",
        repo,
        "--reason",
        reason,
        "--comment",
        comment,
      ]);
    },

    getRun(repo, runId, attempt) {
      const endpoint =
        attempt != null
          ? `repos/${repo}/actions/runs/${runId}/attempts/${attempt}`
          : `repos/${repo}/actions/runs/${runId}`;
      return execJson(["api", endpoint]);
    },

    getJob(repo, jobId) {
      return execJson(["api", `repos/${repo}/actions/jobs/${jobId}`]);
    },
  };
}

function parseCommandArgs(rest, options) {
  try {
    return parseArgs({
      args: rest,
      strict: true,
      allowPositionals: false,
      options,
    }).values;
  } catch (err) {
    throw usageError(err.message);
  }
}

function parsePositiveInt(raw, flag) {
  if (typeof raw !== "string" || !/^[1-9]\d*$/.test(raw)) {
    throw usageError(`${flag} must be a positive integer`);
  }
  return Number(raw);
}

function parseNonNegativeInt(raw, flag) {
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
    throw usageError(`${flag} must be a non-negative integer`);
  }
  return Number(raw);
}

function validateRepo(raw) {
  if (typeof raw !== "string" || !REPO_RE.test(raw)) {
    throw usageError(`invalid --repo value: ${raw}`);
  }
  return raw;
}

function validateKind(raw) {
  if (!VALID_KINDS.has(raw)) {
    throw usageError(`--kind must be one of: ${[...VALID_KINDS].join(", ")}`);
  }
  return raw;
}

function positiveIntOrNull(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function computeMinutes(startedAt, completedAt) {
  if (!startedAt || !completedAt) return null;
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(completedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  if (endMs <= startMs) return 0;
  return Math.ceil((endMs - startMs) / 60_000);
}

function inferKindFromEvent(event) {
  if (event === "merge_group") return "queue-drop";
  if (event === "pull_request" || event === "pull_request_target") {
    return "pr-ci";
  }
  return "branch";
}

function inferPrFromRun(run, queryPr) {
  if (typeof run?.head_branch === "string") {
    const match = run.head_branch.match(MERGE_QUEUE_PR_RE);
    if (match) return Number(match[1]);
  }
  if (queryPr != null) return queryPr;
  if (Array.isArray(run?.pull_requests) && run.pull_requests.length > 0) {
    return positiveIntOrNull(run.pull_requests[0]?.number);
  }
  return null;
}

function formatRecordResult(result, repo, issue, testId, state, extra = {}) {
  return {
    result,
    repo,
    number: issue.number,
    issue: issue.url,
    test: testId,
    created: Boolean(extra.created),
    reopened: Boolean(extra.reopened),
    occurrences: state.count,
    queueDrops: state.queueDrops,
    minutes: state.minutes,
    status: state.status,
    holder: state.claim?.holder ?? null,
    next: state.status === "fix-due" ? "fix" : "rerun",
  };
}

function buildIssueBody(testId) {
  return [
    formatMarker({ v: 1, type: "test", test: testId }),
    "",
    "This test fails intermittently. Each failure is recorded below as a comment.",
  ].join("\n");
}

function buildAdoptComment(testId) {
  return [
    `pstack tracks this issue as the flake record for ${JSON.stringify(testId)}.`,
    formatMarker({ v: 1, type: "test", test: testId }),
  ].join("\n");
}

function buildOccurrenceComment(occurrence, { reopened, jobName, note }) {
  const lines = [];
  if (reopened) {
    lines.push("This test failed again after the issue was closed.");
  }
  const kindLabel = KIND_WORDS[occurrence.kind] || occurrence.kind;
  const link =
    occurrence.run != null
      ? `[run ${occurrence.run}](${occurrence.url})`
      : `[${occurrence.url}](${occurrence.url})`;
  const parts = [`${kindLabel} in ${link}`];
  if (jobName) parts.push(`job ${jobName}`);
  else if (occurrence.job != null) parts.push(`job ${occurrence.job}`);
  if (occurrence.runner) parts.push(`runner ${occurrence.runner}`);
  if (occurrence.pr != null) parts.push(`PR #${occurrence.pr}`);
  if (occurrence.minutes != null) parts.push(`${occurrence.minutes} min`);
  lines.push(`${parts.join(", ")}.`);
  if (note) {
    lines.push(note.replace(/\r?\n/g, " ").trim());
  }
  lines.push(formatMarker(occurrence));
  return lines.join("\n");
}

function adoptExistingIssue(store, repo, issue, testId) {
  store.ensureLabel(repo);
  store.addLabel(repo, issue.number);
  const commentBody = buildAdoptComment(testId);
  store.addComment(repo, issue.number, commentBody);
  return commentBody;
}

function pickMatchingIssue(issues, testId) {
  const matches = issues.filter((issue) => extractTestId(issue) === testId);
  if (matches.length === 0) return null;
  matches.sort((a, b) => {
    const aClosed = String(a.state || "").toUpperCase() === "CLOSED" ? 1 : 0;
    const bClosed = String(b.state || "").toUpperCase() === "CLOSED" ? 1 : 0;
    if (aClosed !== bClosed) return aClosed - bClosed;
    return a.number - b.number;
  });
  return matches[0];
}

function handleRecord(rest, store, deps) {
  const values = parseCommandArgs(rest, {
    test: { type: "string" },
    url: { type: "string" },
    repo: { type: "string" },
    issue: { type: "string" },
    pr: { type: "string" },
    kind: { type: "string" },
    runner: { type: "string" },
    minutes: { type: "string" },
    note: { type: "string" },
  });

  if (values.test === undefined) throw usageError("--test is required");
  if (values.url === undefined) throw usageError("--url is required");

  const testId = normalizeTestId(values.test);
  const parsedUrl = parseActionsUrl(values.url);
  const flagKind = values.kind !== undefined ? validateKind(values.kind) : null;
  const flagPr =
    values.pr !== undefined ? parsePositiveInt(values.pr, "--pr") : null;
  const flagMinutes =
    values.minutes !== undefined
      ? parseNonNegativeInt(values.minutes, "--minutes")
      : null;
  const flagIssue =
    values.issue !== undefined
      ? parsePositiveInt(values.issue, "--issue")
      : null;
  const flagRunner = values.runner !== undefined ? values.runner.trim() : null;
  const note = values.note !== undefined ? values.note.trim() : "";

  if (!parsedUrl.isActions && !flagKind) {
    throw usageError("--kind is required for a non-Actions URL");
  }

  const repo =
    values.repo !== undefined
      ? validateRepo(values.repo)
      : parsedUrl.repo || store.currentRepo();

  const nowDate = deps.now();

  let occurrence;
  let startedAt = null;
  let jobName = null;

  if (parsedUrl.isActions) {
    const job = parsedUrl.job
      ? store.getJob(parsedUrl.repo, parsedUrl.job)
      : null;
    const run = store.getRun(parsedUrl.repo, parsedUrl.run, parsedUrl.attempt);

    const subject = job ? "job" : "run";
    const conclusion = (job ?? run)?.conclusion ?? null;
    if (conclusion === null) {
      throw failureError(
        `the ${subject} has not finished, so record it after it fails`
      );
    }
    if (!FAILED_CONCLUSIONS.has(conclusion)) {
      throw failureError(
        `the ${subject} concluded "${conclusion}", which is not a failure. Pass the URL of the failed job, or of the failed attempt as .../actions/runs/<run>/attempts/<n>`
      );
    }

    const kind = flagKind ?? inferKindFromEvent(run?.event);
    const pr = flagPr ?? inferPrFromRun(run, parsedUrl.pr);
    const minutes =
      flagMinutes ??
      (job
        ? computeMinutes(job.started_at, job.completed_at)
        : computeMinutes(run?.run_started_at, run?.updated_at));
    const runner = flagRunner || job?.runner_name || null;
    const attempt =
      parsedUrl.attempt ??
      positiveIntOrNull(job?.run_attempt) ??
      positiveIntOrNull(run?.run_attempt) ??
      1;
    const at = job?.completed_at || run?.updated_at || nowDate.toISOString();
    startedAt = job?.started_at || run?.run_started_at || null;
    jobName = job?.name || null;

    occurrence = {
      v: 1,
      type: "occurrence",
      url: parsedUrl.url,
      repo: parsedUrl.repo,
      run: parsedUrl.run,
      attempt,
      job: parsedUrl.job,
      kind,
      pr,
      runner,
      minutes,
      at,
      recurrence: false,
    };
  } else {
    occurrence = {
      v: 1,
      type: "occurrence",
      url: parsedUrl.url,
      repo: null,
      run: null,
      attempt: null,
      job: null,
      kind: flagKind,
      pr: flagPr,
      runner: flagRunner || null,
      minutes: flagMinutes,
      at: nowDate.toISOString(),
      recurrence: false,
    };
  }

  let issue;
  let created = false;

  if (flagIssue != null) {
    issue = store.getIssue(repo, flagIssue);
    const existingTest = extractTestId(issue);
    if (existingTest && existingTest !== testId) {
      throw failureError(
        `issue #${flagIssue} already tracks another test: ${existingTest}`
      );
    }
    if (!existingTest) {
      const adoptBody = adoptExistingIssue(store, repo, issue, testId);
      issue = {
        ...issue,
        comments: [
          ...(issue.comments || []),
          {
            authorAssociation: "OWNER",
            createdAt: nowDate.toISOString(),
            body: adoptBody,
          },
        ],
      };
    }
  } else {
    const existing = pickMatchingIssue(store.listIssues(repo), testId);
    if (existing) {
      issue = store.getIssue(repo, existing.number);
    } else {
      store.ensureLabel(repo);
      const title = issueTitle(testId);
      const body = buildIssueBody(testId);
      const createdRef = store.createIssue(repo, title, body);
      const openMatches = store
        .listIssues(repo)
        .filter(
          (candidate) =>
            String(candidate.state || "").toUpperCase() !== "CLOSED" &&
            extractTestId(candidate) === testId
        )
        .sort((a, b) => a.number - b.number);
      const lower = openMatches.find(
        (candidate) => candidate.number < createdRef.number
      );
      if (lower) {
        store.closeIssue(
          repo,
          createdRef.number,
          "not planned",
          `Duplicate of #${lower.number}.`
        );
        issue = store.getIssue(repo, lower.number);
        created = false;
      } else {
        const listed = openMatches.find(
          (candidate) => candidate.number === createdRef.number
        );
        issue = listed || {
          number: createdRef.number,
          url: createdRef.url,
          title,
          state: "OPEN",
          createdAt: nowDate.toISOString(),
          closedAt: null,
          body,
          comments: [],
        };
        created = true;
      }
    }
  }

  const beforeState = evaluateFlake(issue, nowDate);
  if (beforeState.occurrences.some((o) => sameOccurrence(o, occurrence))) {
    deps.write(
      JSON.stringify(
        formatRecordResult("duplicate", repo, issue, testId, beforeState, {
          created,
          reopened: false,
        })
      )
    );
    return 0;
  }

  let reopened = false;
  const isClosed = String(issue.state || "").toUpperCase() === "CLOSED";
  if (isClosed) {
    const closedMs = issue.closedAt ? Date.parse(issue.closedAt) : NaN;
    const startedMs = startedAt ? Date.parse(startedAt) : NaN;
    const startedBeforeClose =
      Number.isFinite(startedMs) &&
      Number.isFinite(closedMs) &&
      startedMs < closedMs;
    if (!startedBeforeClose) {
      store.reopenIssue(repo, issue.number);
      reopened = true;
      occurrence = { ...occurrence, recurrence: true };
    }
  }

  const commentBody = buildOccurrenceComment(occurrence, {
    reopened,
    jobName,
    note,
  });
  store.addComment(repo, issue.number, commentBody);

  const updatedIssue = {
    ...issue,
    state: reopened ? "OPEN" : issue.state,
    comments: [
      ...(issue.comments || []),
      {
        authorAssociation: "OWNER",
        createdAt: nowDate.toISOString(),
        body: commentBody,
      },
    ],
  };
  const afterState = evaluateFlake(updatedIssue, nowDate);
  deps.write(
    JSON.stringify(
      formatRecordResult("recorded", repo, updatedIssue, testId, afterState, {
        created,
        reopened,
      })
    )
  );
  return 0;
}

function handleAdopt(rest, store, deps) {
  const values = parseCommandArgs(rest, {
    issue: { type: "string" },
    test: { type: "string" },
    repo: { type: "string" },
  });

  if (values.issue === undefined) throw usageError("--issue is required");
  if (values.test === undefined) throw usageError("--test is required");

  const issueNumber = parsePositiveInt(values.issue, "--issue");
  const testId = normalizeTestId(values.test);
  const repo =
    values.repo !== undefined ? validateRepo(values.repo) : store.currentRepo();
  const nowDate = deps.now();

  const issue = store.getIssue(repo, issueNumber);
  const existingTest = extractTestId(issue);

  if (existingTest === testId) {
    const state = evaluateFlake(issue, nowDate);
    deps.write(
      JSON.stringify(formatRecordResult("tracked", repo, issue, testId, state))
    );
    return 0;
  }
  if (existingTest && existingTest !== testId) {
    throw failureError(
      `issue #${issueNumber} already tracks another test: ${existingTest}`
    );
  }

  const adoptBody = adoptExistingIssue(store, repo, issue, testId);
  const updatedIssue = {
    ...issue,
    comments: [
      ...(issue.comments || []),
      {
        authorAssociation: "OWNER",
        createdAt: nowDate.toISOString(),
        body: adoptBody,
      },
    ],
  };
  const state = evaluateFlake(updatedIssue, nowDate);
  deps.write(
    JSON.stringify(
      formatRecordResult("adopted", repo, updatedIssue, testId, state)
    )
  );
  return 0;
}

function handleClaim(rest, store, deps) {
  const values = parseCommandArgs(rest, {
    issue: { type: "string" },
    holder: { type: "string" },
    hours: { type: "string" },
    release: { type: "boolean", default: false },
    repo: { type: "string" },
  });

  if (values.issue === undefined) throw usageError("--issue is required");
  if (values.holder === undefined) throw usageError("--holder is required");

  const issueNumber = parsePositiveInt(values.issue, "--issue");
  const holder = values.holder.trim();
  if (!holder) throw usageError("--holder must not be empty");

  let hours = DEFAULT_CLAIM_HOURS;
  if (values.hours !== undefined) {
    hours = parsePositiveInt(values.hours, "--hours");
    if (hours > MAX_CLAIM_HOURS) {
      throw usageError(`--hours must be between 1 and ${MAX_CLAIM_HOURS}`);
    }
  }

  const repo =
    values.repo !== undefined ? validateRepo(values.repo) : store.currentRepo();
  const nowDate = deps.now();

  const issue = store.getIssue(repo, issueNumber);
  if (String(issue.state || "").toUpperCase() === "CLOSED") {
    throw failureError(`issue #${issueNumber} is closed`);
  }

  const state = evaluateFlake(issue, nowDate);

  if (values.release) {
    if (state.claim && state.claim.holder === holder) {
      const body = [
        `Claim released by ${holder}.`,
        formatMarker({ v: 1, type: "release", holder }),
      ].join("\n");
      store.addComment(repo, issueNumber, body);
      deps.write(JSON.stringify({ result: "released" }));
      return 0;
    }
    deps.write(JSON.stringify({ result: "not-held" }));
    return 0;
  }

  if (state.claim && state.claim.holder !== holder) {
    deps.write(
      JSON.stringify({
        result: "held",
        holder: state.claim.holder,
        until: state.claim.until,
      })
    );
    return 3;
  }

  const until = new Date(nowDate.getTime() + hours * 3_600_000).toISOString();
  const claimBody = [
    `Claimed by ${holder} until ${until}.`,
    formatMarker({ v: 1, type: "claim", holder, until }),
  ].join("\n");
  store.addComment(repo, issueNumber, claimBody);

  const refreshed = store.getIssue(repo, issueNumber);
  const after = evaluateFlake(refreshed, deps.now());
  if (after.claim && after.claim.holder !== holder) {
    deps.write(
      JSON.stringify({
        result: "held",
        holder: after.claim.holder,
        until: after.claim.until,
      })
    );
    return 3;
  }

  deps.write(
    JSON.stringify({
      result: "claimed",
      holder,
      until: after.claim?.until ?? until,
    })
  );
  return 0;
}

function formatDateYmd(iso) {
  const ms = Date.parse(iso ?? "");
  if (!Number.isFinite(ms)) return "unknown";
  return new Date(ms).toISOString().slice(0, 10);
}

function formatMinuteUtc(iso) {
  const ms = Date.parse(iso ?? "");
  if (!Number.isFinite(ms)) return String(iso ?? "");
  return `${new Date(ms).toISOString().slice(0, 16)}Z`;
}

function formatListLine(entry, refWidth) {
  const statusCol = entry.status.padEnd(9);
  const refCol = `${entry.repo}#${entry.number}`.padEnd(refWidth);
  if (entry.status === "untracked") {
    const title = JSON.stringify(
      (entry.title || "").slice(0, MAX_UNTRACKED_TITLE)
    );
    return `${statusCol}  ${refCol}  opened ${formatDateYmd(entry.createdAt)}  ${title}`;
  }
  const failures = `${entry.count} ${entry.count === 1 ? "failure" : "failures"}`;
  const drops = `${entry.queueDrops} ${entry.queueDrops === 1 ? "queue drop" : "queue drops"}`;
  const last = entry.last ? formatDateYmd(entry.last) : "never";
  const label =
    entry.test ??
    JSON.stringify((entry.title || "").slice(0, MAX_UNTRACKED_TITLE));
  let line = `${statusCol}  ${refCol}  ${failures}, ${drops}, ${entry.minutes} min, last ${last}  ${label}`;
  if (entry.status === "fixing" && entry.claim) {
    line += `  (${entry.claim.holder} until ${formatMinuteUtc(entry.claim.until)})`;
  }
  return line;
}

function handleList(rest, store, deps) {
  const values = parseCommandArgs(rest, {
    repo: { type: "string", multiple: true },
    since: { type: "string" },
    gate: { type: "boolean", default: false },
    json: { type: "boolean", default: false },
  });

  if (values.since !== undefined && values.gate) {
    throw usageError("--since cannot be combined with --gate");
  }

  const nowDate = deps.now();
  const sinceDate =
    values.since !== undefined ? parseSince(values.since, nowDate) : null;
  const repos =
    values.repo && values.repo.length > 0
      ? [...new Set(values.repo.map(validateRepo))]
      : [store.currentRepo()];

  const entries = [];
  for (const repo of repos) {
    for (const issue of store.listIssues(repo)) {
      const state = evaluateFlake(issue, nowDate, { since: sinceDate });
      if (sinceDate != null) {
        if (state.count > 0) entries.push({ repo, ...state });
      } else if (state.status !== "closed") {
        entries.push({ repo, ...state });
      }
    }
  }

  const order = sinceDate != null ? ALL_STATUS_ORDER : OPEN_STATUS_ORDER;
  const rank = (status) => {
    const index = order.indexOf(status);
    return index === -1 ? order.length : index;
  };
  entries.sort((a, b) => {
    const statusDiff = rank(a.status) - rank(b.status);
    if (statusDiff !== 0) return statusDiff;
    if (b.count !== a.count) return b.count - a.count;
    if (a.repo !== b.repo) return a.repo.localeCompare(b.repo);
    return a.number - b.number;
  });

  const failedGateStatuses = values.gate
    ? GATE_STATUSES.filter((status) =>
        entries.some((entry) => entry.status === status)
      )
    : [];

  if (values.json) {
    deps.write(JSON.stringify(entries));
    return failedGateStatuses.length > 0 ? 3 : 0;
  }

  if (sinceDate != null) {
    if (entries.length > 0) {
      const refWidth = Math.max(
        ...entries.map((entry) => `${entry.repo}#${entry.number}`.length)
      );
      for (const entry of entries) {
        deps.write(formatListLine(entry, refWidth));
      }
      deps.write("");
    }
    const totalFailures = entries.reduce((sum, entry) => sum + entry.count, 0);
    const totalMinutes = entries.reduce((sum, entry) => sum + entry.minutes, 0);
    const counted = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
    deps.write(
      `since ${sinceDate.toISOString()}: ${counted(entries.length, "flaky test")} failed ${counted(totalFailures, "time")} and cost ${counted(totalMinutes, "failed-run minute")}. This is a lower bound, because reruns, queue re-entry and idle time are not counted.`
    );
    return 0;
  }

  if (entries.length === 0) {
    deps.write("no open flakes");
    return 0;
  }

  const refWidth = Math.max(
    ...entries.map((entry) => `${entry.repo}#${entry.number}`.length)
  );
  for (const entry of entries) {
    deps.write(formatListLine(entry, refWidth));
  }
  deps.write("");

  const counts = [];
  for (const status of OPEN_STATUS_ORDER) {
    const n = entries.filter((entry) => entry.status === status).length;
    if (n > 0) counts.push(`${n} ${status}`);
  }
  deps.write(counts.join(", "));

  if (failedGateStatuses.length > 0) {
    deps.write("GATE FAILED");
    for (const status of failedGateStatuses) {
      deps.write(GATE_MESSAGES[status]);
    }
    return 3;
  }

  return 0;
}

function defaultGh(args, input) {
  const result = spawnSync("gh", args, {
    input,
    encoding: "utf8",
    maxBuffer: GH_OUTPUT_LIMIT_BYTES,
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr || result.error?.message || "",
  };
}

export function main(argv, deps = {}) {
  const resolvedDeps = {
    gh: deps.gh ?? defaultGh,
    now: deps.now ?? (() => new Date()),
    write: deps.write ?? ((line) => console.log(line)),
    error: deps.error ?? ((line) => console.error(line)),
  };

  try {
    const [command, ...rest] = argv || [];
    if (!command) {
      throw usageError("usage: flake.mjs record|adopt|claim|list ...");
    }
    const store = createGitHubStore(resolvedDeps.gh);
    if (command === "record") return handleRecord(rest, store, resolvedDeps);
    if (command === "adopt") return handleAdopt(rest, store, resolvedDeps);
    if (command === "claim") return handleClaim(rest, store, resolvedDeps);
    if (command === "list") return handleList(rest, store, resolvedDeps);
    throw usageError(`unknown command: ${command}`);
  } catch (err) {
    const message = (err?.message || String(err)).replace(/\r?\n/g, " ").trim();
    resolvedDeps.error(`flake: ${message}`);
    return err instanceof FlakeError ? err.code : 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href
) {
  process.exitCode = main(process.argv.slice(2));
}
