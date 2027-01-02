#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { fetchPullRequest, parsePrRef, retriedTests } from "./pr-landing.mjs";

const LABEL_NAME = "flake";
const LABEL_DESCRIPTION = "Test that fails intermittently";
const LABEL_COLOR = "FBCA04";
const MAX_TEST_ID = 300;
const MAX_TITLE = 200;
const MAX_UNTRACKED_TITLE = 80;
const MAX_UNUSABLE_ID = 80;
const MAX_WARNING_TEXT = 1000;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const CLAIM_HOURS = 12;
const CLAIM_MS = CLAIM_HOURS * 3_600_000;
const BEFORE_ANY_CLAIM_ENDS = new Date(0);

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
        number title state body url createdAt closedAt authorAssociation
        comments(first: 100) {
          pageInfo { hasNextPage }
          nodes { body createdAt authorAssociation }
        }
      }
    }
  }
}`;
const RETRIED = "retried";
const VALID_KINDS = new Set(["queue-drop", "pr-ci", "branch", "local", RETRIED]);
const KIND_WORDS = {
  "queue-drop": "Merge queue drop",
  "pr-ci": "PR CI failure",
  branch: "Branch CI failure",
  local: "Local failure",
  [RETRIED]: "Failure hidden by a CI retry",
};
const OPEN_STATUS_ORDER = [
  "fix-due",
  "untracked",
  "duplicate",
  "stale",
  "fixing",
  "watch",
];
const ALL_STATUS_ORDER = [...OPEN_STATUS_ORDER, "closed"];
const GATE_STATUSES = ["fix-due", "untracked", "duplicate", "stale"];
const GATE_MESSAGES = {
  "fix-due":
    "fix-due: start the fix now and claim it with flake.mjs claim --issue <n> --holder <who>",
  untracked:
    "untracked: adopt it with flake.mjs adopt --issue <n> --test <id>, or close it",
  duplicate:
    "duplicate: close it, then record its failed runs on the issue that its line names",
  stale: "stale: close it. A new failure reopens it",
};

const MARKER_LINE_RE = /^<!--\s*pstack-flake\s+(\{[^\r\n]*\})\s*-->$/;
const ACTIONS_PATH_RE =
  /^\/([\w.-]+)\/([\w.-]+)\/actions\/runs\/(\d+)(?:\/attempts\/(\d+))?(?:\/job\/(\d+))?\/?$/;
const GITHUB_REPO_PATH_RE = /^\/([^/]+)\/([^/]+)(?:\/|$)/;
const MERGE_QUEUE_PR_RE = /^gh-readonly-queue\/.+\/pr-(\d+)(?:-|$)/;
const REPO_RE = /^[^/\s]+\/[^/\s]+$/;
const RETRIED_USAGE =
  "usage: flake.mjs retried [--record] [--gate] [--json] [--repo <owner/name>] <pr>...";
const SINCE_HOURS_RE = /^(\d+(?:\.\d+)?)h$/;
const CONTROL_CHARACTER_RE = /\p{Cc}/u;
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

function newTestId(raw) {
  const testId = normalizeTestId(raw);
  if (CONTROL_CHARACTER_RE.test(testId)) {
    throw failureError("test id has a control character");
  }
  return testId;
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
  for (const line of text.split(/\r?\n/)) {
    const match = MARKER_LINE_RE.exec(line.trim());
    if (!match) continue;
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
    return new Date(now.getTime() - hours * 3_600_000);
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
    .filter((comment) => TRUSTED_ASSOCIATIONS.has(comment.authorAssociation))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

const isClosed = (issue) => issue.state === "CLOSED";

const isRecurrence = (occurrence) => typeof occurrence.afterClose === "string";

const followsClose = (occurrence, issue) =>
  isRecurrence(occurrence) &&
  Date.parse(occurrence.afterClose) === Date.parse(issue.closedAt ?? "");

function startedBeforeClose(issue, startedAt) {
  const closedMs = Date.parse(issue.closedAt ?? "");
  const startedMs = Date.parse(startedAt ?? "");
  return (
    Number.isFinite(startedMs) &&
    Number.isFinite(closedMs) &&
    startedMs < closedMs
  );
}

function tryNormalizeTestId(raw) {
  try {
    return normalizeTestId(raw);
  } catch {
    return null;
  }
}

export function extractTestId(issue) {
  const trustedTexts = [
    ...(TRUSTED_ASSOCIATIONS.has(issue?.authorAssociation) ? [issue.body] : []),
    ...sortedTrustedComments(issue?.comments).map((comment) => comment.body),
  ];
  let named = null;
  for (const text of trustedTexts) {
    for (const marker of parseMarkers(text)) {
      if (marker.type !== "test" && marker.type !== "withdraw") continue;
      const id = tryNormalizeTestId(marker.test);
      if (!id) continue;
      if (marker.type === "test") named ??= id;
      else if (named === id) named = null;
    }
  }
  return named;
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
  const nowMs = now.getTime();
  const sinceMs = options.since?.getTime() ?? null;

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
          if (isRecurrence(marker)) currentClaim = null;
        }
      } else if (
        marker.type === "claim" &&
        typeof marker.holder === "string" &&
        marker.holder.trim() &&
        Number.isFinite(commentMs)
      ) {
        if (
          !currentClaim ||
          currentClaim.untilMs <= commentMs ||
          currentClaim.holder === marker.holder
        ) {
          currentClaim = {
            holder: marker.holder,
            untilMs: commentMs + CLAIM_MS,
          };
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
    currentClaim && currentClaim.untilMs > nowMs
      ? {
          holder: currentClaim.holder,
          until: new Date(currentClaim.untilMs).toISOString(),
        }
      : null;

  const fullSummary = summarizeOccurrences(allOccurrences);
  const staleRefMs = fullSummary.last
    ? Date.parse(fullSummary.last)
    : Date.parse(issue?.createdAt ?? "");
  const isStale =
    Number.isFinite(staleRefMs) && nowMs - staleRefMs > THIRTY_DAYS_MS;

  const reopenDue =
    isClosed(issue) &&
    allOccurrences.some((occurrence) => followsClose(occurrence, issue));

  let status;
  if (reopenDue) {
    status = "fix-due";
  } else if (isClosed(issue)) {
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
    allOccurrences.some(isRecurrence)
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
    reopenDue,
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
    const issue = execJson([
      "issue",
      "view",
      String(number),
      "--repo",
      repo,
      "--json",
      "number,title,state,body,comments,url,createdAt,closedAt,labels",
    ]);
    const authorAssociation = exec([
      "api",
      `repos/${repo}/issues/${number}`,
      "--jq",
      ".author_association",
    ]).trim();
    return { ...issue, authorAssociation };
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

    getPullRequest(ref) {
      const read = fetchPullRequest(ref, { gh });
      if (!read.ok) {
        throw failureError(`unable to read ${ref.id}: ${read.error}`);
      }
      return read.pr;
    },
  };
}

function parseCommand(rest, options, allowPositionals = false) {
  try {
    return parseArgs({ args: rest, strict: true, allowPositionals, options });
  } catch (err) {
    throw usageError(err.message);
  }
}

const parseCommandArgs = (rest, options) => parseCommand(rest, options).values;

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
    next:
      state.status === "fix-due" ? "fix" : extra.retried ? "none" : "rerun",
  };
}

function buildIssueBody(testId) {
  return [
    formatMarker({ v: 1, type: "test", test: testId }),
    "",
    "This test fails intermittently. Each failure is recorded below as a comment.",
  ].join("\n");
}

// GitHub credits a comment to the account that posts it, so a marker that arrives inside a job
// name or a note would count as that account's own. GitHub reads the lines of a fenced code block
// as literal text. Inline code font does not hold, because a table row, a link title, or an
// earlier backtick can end it.
const oneLine = (text) => String(text ?? "").replace(/\s+/g, " ").trim();

const paragraph = (text) => oneLine(text).replace(/</g, "&lt;");

const literalBlock = (fields) => {
  const rows = Object.entries(fields)
    .map(([label, value]) => [label, oneLine(value)])
    .filter(([, value]) => value)
    .map(([label, value]) => `${label}: ${value}`);
  return rows.length > 0 ? ["```text", ...rows, "```"].join("\n") : "";
};

const buildComment = (blocks, marker) =>
  [
    ...blocks
      .map((block) =>
        typeof block === "string" ? paragraph(block) : literalBlock(block)
      )
      .filter(Boolean),
    formatMarker(marker),
  ].join("\n\n");

function buildAdoptComment(testId, at) {
  return buildComment(
    [
      "pstack tracks this issue as the flake record for this test.",
      { test: testId },
    ],
    { v: 1, type: "test", test: testId, at }
  );
}

function buildWithdrawComment(testId, otherNumber) {
  return buildComment(
    [
      `pstack no longer tracks this issue as the flake record for this test, because #${otherNumber} was named for the same test at the same moment.`,
      { test: testId },
    ],
    { v: 1, type: "withdraw", test: testId }
  );
}

const sameRepo = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

function buildOccurrenceComment(occurrence, shown) {
  const { reopened, jobName, note, warning, storeRepo, prRepo } = shown;
  const kindLabel = KIND_WORDS[occurrence.kind] || occurrence.kind;
  const isRun = occurrence.run != null;
  const parts = [
    isRun
      ? `${kindLabel} in [run ${occurrence.run}](${occurrence.url})`
      : kindLabel,
  ];
  if (occurrence.pr != null) {
    const elsewhere = prRepo && !sameRepo(prRepo, storeRepo);
    parts.push(`PR ${elsewhere ? prRepo : ""}#${occurrence.pr}`);
  }
  if (occurrence.minutes != null) parts.push(`${occurrence.minutes} min`);
  return buildComment(
    [
      reopened ? "This test failed again after the issue was closed." : "",
      `${parts.join(", ")}.`,
      {
        url: isRun ? "" : occurrence.url,
        job: oneLine(jobName) || occurrence.job,
        runner: occurrence.runner,
        warning: oneLine(warning).slice(0, MAX_WARNING_TEXT),
      },
      note,
    ],
    occurrence
  );
}

function readBackCounted(store, repo, number, carries) {
  const issue = store.getIssue(repo, number);
  const carriers = issue.comments.filter((comment) =>
    parseMarkers(comment.body).some(carries)
  );
  if (carriers.length === 0) {
    throw failureError(
      `GitHub did not return the comment that was just posted on ${issue.url}. Run the same command again`
    );
  }
  if (
    !carriers.some((comment) =>
      TRUSTED_ASSOCIATIONS.has(comment.authorAssociation)
    )
  ) {
    throw failureError(
      `the comment on ${issue.url} does not count, because the record reads comments only from an owner, a member, or a collaborator of ${repo}`
    );
  }
  return issue;
}

const hasFlakeLabel = (issue) =>
  (issue.labels ?? []).some((label) => label.name.toLowerCase() === LABEL_NAME);

const isTracked = (issue, testId) =>
  hasFlakeLabel(issue) && extractTestId(issue) === testId;

function adoptExistingIssue(store, repo, issue, testId, at) {
  const labeled = hasFlakeLabel(issue);
  const named = extractTestId(issue) === testId;
  if (labeled && named) return issue;
  if (!labeled) {
    store.ensureLabel(repo);
    store.addLabel(repo, issue.number);
  }
  if (!named) {
    store.addComment(repo, issue.number, buildAdoptComment(testId, at));
  }
  const updated = named
    ? store.getIssue(repo, issue.number)
    : readBackCounted(
        store,
        repo,
        issue.number,
        (marker) =>
          marker.type === "test" && marker.test === testId && marker.at === at
      );
  if (extractTestId(updated) !== testId) {
    throw failureError(
      `${updated.url} does not name ${JSON.stringify(testId)}, because a comment that takes the name back came in at the same moment. Run the same command again`
    );
  }
  if (!hasFlakeLabel(updated)) {
    throw failureError(
      `GitHub did not add the ${LABEL_NAME} label to ${updated.url}, and the record lists only labeled issues. Run the same command again`
    );
  }
  return updated;
}

const holdersOf = (issues, testId, now) =>
  issues
    .filter(
      (issue) =>
        extractTestId(issue) === testId &&
        (!isClosed(issue) || evaluateFlake(issue, now).reopenDue)
    )
    .sort((a, b) => a.number - b.number);

const otherHolder = (store, repo, number, testId, now) =>
  holdersOf(store.listIssues(repo), testId, now).find(
    (candidate) => candidate.number !== number
  );

const settle = (number, other) =>
  isClosed(other)
    ? `Reopen #${other.number}, which has a failure recorded after its close, then close #${number} and record its failed runs on #${other.number} with record --issue`
    : `Close #${number} or #${other.number}, then record the failed runs of the closed issue on the open one with record --issue`;

// GitHub has no write that fails when another issue already names the test, so two commands can
// each name one at the same moment. The command that sees the other issue after its own write
// takes its own name back, which leaves at most one named issue however the two interleave.
function adoptOnlyIssue(store, repo, issue, testId, now) {
  const { number } = issue;
  const quoted = JSON.stringify(testId);
  const holder = otherHolder(store, repo, number, testId, now);
  if (holder) {
    throw failureError(
      `issue #${holder.number} already holds the record for ${quoted}, and one issue holds the record for a test. ${settle(number, holder)}`
    );
  }
  if (isTracked(issue, testId)) return issue;

  const adopted = adoptExistingIssue(
    store,
    repo,
    issue,
    testId,
    now.toISOString()
  );
  const rival = otherHolder(store, repo, number, testId, now);
  if (!rival) return adopted;

  store.addComment(repo, number, buildWithdrawComment(testId, rival.number));
  if (extractTestId(store.getIssue(repo, number)) === testId) {
    throw failureError(
      `issue #${rival.number} was named for ${quoted} while this command ran, and GitHub did not take the comment that withdraws #${number}, so two issues name the test. ${settle(number, rival)}`
    );
  }
  const stillHeld = otherHolder(store, repo, number, testId, now);
  if (!stillHeld) {
    throw failureError(
      `issue #${rival.number} was named for ${quoted} while this command ran, and both adoptions are withdrawn. Run the same command again`
    );
  }
  throw failureError(
    `issue #${stillHeld.number} was named for ${quoted} while this command ran, so the adoption of #${number} is withdrawn. ${settle(number, stillHeld)}`
  );
}

function pickMatchingIssue(issues, testId, occurrence, now) {
  const named = issues
    .filter((issue) => extractTestId(issue) === testId)
    .sort((a, b) => a.number - b.number);
  const awaitsReopen = (issue) =>
    isClosed(issue) &&
    evaluateFlake(issue, now).occurrences.some(
      (known) => sameOccurrence(known, occurrence) && followsClose(known, issue)
    );
  return (
    named.find(awaitsReopen) ??
    holdersOf(named, testId, now)[0] ??
    named[0] ??
    null
  );
}

function describeFailure(source, store, nowDate) {
  const { parsedUrl } = source;
  if (!parsedUrl.isActions) {
    return {
      occurrence: {
        v: 1,
        type: "occurrence",
        url: parsedUrl.url,
        repo: null,
        run: null,
        attempt: null,
        job: null,
        kind: source.kind,
        pr: source.pr,
        runner: source.runner || null,
        minutes: source.minutes,
        at: nowDate.toISOString(),
        afterClose: null,
      },
      startedAt: null,
      jobName: null,
    };
  }

  const retried = source.kind === RETRIED;
  const job = parsedUrl.job
    ? store.getJob(parsedUrl.repo, parsedUrl.job)
    : null;
  const run = store.getRun(parsedUrl.repo, parsedUrl.run, parsedUrl.attempt);

  const subject = job ? "job" : "run";
  const conclusion = (job ?? run)?.conclusion ?? null;
  if (conclusion === null && !retried) {
    throw failureError(
      `the ${subject} has not finished, so record it after it ends`
    );
  }
  if (!retried && !FAILED_CONCLUSIONS.has(conclusion)) {
    throw failureError(
      `the ${subject} concluded "${conclusion}", which is not a failure. Pass the URL of the failed job, or of the failed attempt as .../actions/runs/<run>/attempts/<n>. When CI retried the test inside this ${subject} and the retry passed, add --kind ${RETRIED}`
    );
  }

  const lostMinutes = () =>
    job
      ? computeMinutes(job.started_at, job.completed_at)
      : computeMinutes(run?.run_started_at, run?.updated_at);
  return {
    occurrence: {
      v: 1,
      type: "occurrence",
      url: parsedUrl.url,
      repo: parsedUrl.repo,
      run: parsedUrl.run,
      attempt:
        parsedUrl.attempt ??
        positiveIntOrNull(job?.run_attempt) ??
        positiveIntOrNull(run?.run_attempt) ??
        1,
      job: parsedUrl.job,
      kind: source.kind ?? inferKindFromEvent(run?.event),
      pr: source.pr ?? inferPrFromRun(run, parsedUrl.pr),
      runner: source.runner || job?.runner_name || null,
      minutes: source.minutes ?? (retried ? null : lostMinutes()),
      at: job?.completed_at || run?.updated_at || nowDate.toISOString(),
      afterClose: null,
    },
    startedAt: job?.started_at || run?.run_started_at || null,
    jobName: job?.name || null,
  };
}

function recordFailure(failure, store, nowDate) {
  const { testId, repo, issueNumber, note, warning, source } = failure;
  const described = describeFailure(source, store, nowDate);
  let { occurrence } = described;

  let issue;
  let created = false;

  if (issueNumber != null) {
    issue = store.getIssue(repo, issueNumber);
    const existingTest = extractTestId(issue);
    if (existingTest && existingTest !== testId) {
      throw failureError(
        `issue #${issueNumber} already tracks another test: ${existingTest}`
      );
    }
    issue = adoptOnlyIssue(store, repo, issue, testId, nowDate);
  } else {
    const existing = pickMatchingIssue(
      store.listIssues(repo),
      testId,
      occurrence,
      nowDate
    );
    if (existing) {
      issue = store.getIssue(repo, existing.number);
    } else {
      store.ensureLabel(repo);
      const createdRef = store.createIssue(
        repo,
        issueTitle(testId),
        buildIssueBody(testId)
      );
      const lower = holdersOf(store.listIssues(repo), testId, nowDate).find(
        (candidate) => candidate.number < createdRef.number
      );
      if (lower) {
        store.closeIssue(
          repo,
          createdRef.number,
          "not planned",
          `Duplicate of #${lower.number}.`
        );
        if (!isClosed(store.getIssue(repo, createdRef.number))) {
          throw failureError(
            `GitHub did not close #${createdRef.number}, which this command opened at the same moment as #${lower.number} for the same test. Close #${createdRef.number}, then run the same command again`
          );
        }
        issue = store.getIssue(repo, lower.number);
      } else {
        issue = adoptExistingIssue(
          store,
          repo,
          store.getIssue(repo, createdRef.number),
          testId,
          nowDate.toISOString()
        );
        created = true;
      }
    }
  }

  const known = evaluateFlake(issue, nowDate).occurrences.find((o) =>
    sameOccurrence(o, occurrence)
  );
  const reopened =
    isClosed(issue) &&
    (known
      ? followsClose(known, issue)
      : !startedBeforeClose(issue, described.startedAt));

  // GitHub drops the close time when an issue reopens, so only the comment can carry the close
  // that the failure came after. It goes first, and the same command run again finishes a reopen
  // that did not happen.
  if (!known) {
    occurrence = {
      ...occurrence,
      afterClose: reopened ? issue.closedAt : null,
    };
    store.addComment(
      repo,
      issue.number,
      buildOccurrenceComment(occurrence, {
        reopened,
        jobName: described.jobName,
        note,
        warning,
        storeRepo: repo,
        prRepo: failure.prRepo ?? occurrence.repo,
      })
    );
    issue = readBackCounted(
      store,
      repo,
      issue.number,
      (marker) =>
        marker.type === "occurrence" && sameOccurrence(marker, occurrence)
    );
  }
  if (reopened) {
    store.reopenIssue(repo, issue.number);
    issue = store.getIssue(repo, issue.number);
    if (isClosed(issue)) {
      throw failureError(
        `GitHub did not reopen ${issue.url}. Run the same command again`
      );
    }
    const rival = otherHolder(store, repo, issue.number, testId, nowDate);
    if (rival) {
      throw failureError(
        `issue #${rival.number} was named for ${JSON.stringify(testId)} while this command ran, so two issues name the test. ${settle(issue.number, rival)}`
      );
    }
  }

  return formatRecordResult(
    known ? "duplicate" : "recorded",
    repo,
    issue,
    testId,
    evaluateFlake(issue, nowDate),
    { created, reopened, retried: source.kind === RETRIED }
  );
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

  const testId = newTestId(values.test);
  const parsedUrl = parseActionsUrl(values.url);
  const source = {
    parsedUrl,
    kind: values.kind !== undefined ? validateKind(values.kind) : null,
    pr: values.pr !== undefined ? parsePositiveInt(values.pr, "--pr") : null,
    minutes:
      values.minutes !== undefined
        ? parseNonNegativeInt(values.minutes, "--minutes")
        : null,
    runner: values.runner !== undefined ? values.runner.trim() : null,
  };
  const issueNumber =
    values.issue !== undefined
      ? parsePositiveInt(values.issue, "--issue")
      : null;
  const note = values.note !== undefined ? values.note.trim() : "";

  if (!parsedUrl.isActions && !source.kind) {
    throw usageError("--kind is required for a non-Actions URL");
  }

  const repo =
    values.repo !== undefined
      ? validateRepo(values.repo)
      : parsedUrl.repo || store.currentRepo();

  deps.write(
    JSON.stringify(
      recordFailure(
        { testId, repo, issueNumber, note, source },
        store,
        deps.now()
      )
    )
  );
  return 0;
}

function findRecorded(failure, issues, store, nowDate) {
  const { occurrence } = describeFailure(failure.source, store, nowDate);
  const issue = pickMatchingIssue(issues, failure.testId, occurrence, nowDate);
  if (!issue) return null;
  const state = evaluateFlake(issue, nowDate);
  return state.occurrences.some((known) => sameOccurrence(known, occurrence))
    ? state
    : null;
}

const formatRetriedLine = (entry) =>
  [
    entry.state,
    entry.pr,
    entry.issue != null ? `#${entry.issue}` : "-",
    entry.status ?? "-",
    entry.url,
    entry.state === "unusable"
      ? entry.test.replace(/\p{Cc}/gu, "?").slice(0, MAX_UNUSABLE_ID)
      : entry.test,
  ].join(" ");

function handleRetried(rest, store, deps) {
  const { values, positionals } = parseCommand(
    rest,
    {
      record: { type: "boolean", default: false },
      gate: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      repo: { type: "string" },
    },
    true
  );
  if (positionals.length === 0) throw usageError(RETRIED_USAGE);
  const refs = new Map();
  for (const raw of positionals) {
    const ref = parsePrRef(raw);
    if (!ref) {
      throw usageError(
        `${JSON.stringify(raw)} is not a pull request. Write <owner>/<repo>#<number> or the URL of the pull request`
      );
    }
    refs.set(ref.id, ref);
  }
  const storeRepo =
    values.repo !== undefined ? validateRepo(values.repo) : null;
  const nowDate = deps.now();
  const pulls = [...refs.values()].map((ref) => [
    ref,
    store.getPullRequest(ref),
  ]);

  const listed = new Map();
  const issuesIn = (repo) => {
    if (!listed.has(repo)) listed.set(repo, store.listIssues(repo));
    return listed.get(repo);
  };

  const entries = [];
  const written = [];
  const seen = new Set();
  for (const [ref, pull] of pulls) {
    const named = parsePrRef(pull.url) ?? ref;
    if (seen.has(named.id.toLowerCase())) continue;
    seen.add(named.id.toLowerCase());
    const prRepo = `${named.owner}/${named.repo}`;
    for (const item of retriedTests(pull)) {
      const parsedUrl = parseActionsUrl(item.url);
      const entry = {
        pr: ref.id,
        test: item.test,
        url: parsedUrl.url,
        state: "failed",
        issue: null,
        status: null,
        warning: item.text,
      };
      entries.push(entry);
      const report = (err) => {
        entry.error = oneLine(err?.message || String(err));
        deps.error(`flake: ${ref.id} ${entry.url}: ${entry.error}`);
      };
      try {
        entry.test = newTestId(item.test);
      } catch (err) {
        entry.state = "unusable";
        report(err);
        continue;
      }
      const failure = {
        testId: entry.test,
        repo: storeRepo ?? prRepo,
        issueNumber: null,
        note: "",
        warning: item.text,
        prRepo,
        source: {
          parsedUrl,
          kind: RETRIED,
          pr: ref.number,
          minutes: null,
          runner: null,
        },
      };
      try {
        const state = values.record
          ? recordFailure(failure, store, nowDate)
          : findRecorded(failure, issuesIn(failure.repo), store, nowDate);
        entry.state = state ? "recorded" : "unrecorded";
        entry.issue = state?.number ?? null;
        entry.status = state?.status ?? null;
        if (values.record) written.push([entry, failure]);
      } catch (err) {
        report(err);
      }
    }
  }
  for (const [entry, failure] of written) {
    try {
      const state = findRecorded(
        failure,
        issuesIn(failure.repo),
        store,
        nowDate
      );
      if (state) entry.status = state.status;
    } catch (err) {
      entry.state = "failed";
      entry.error = oneLine(err?.message || String(err));
      deps.error(`flake: ${entry.pr} ${entry.url}: ${entry.error}`);
    }
  }

  if (values.json) {
    deps.write(JSON.stringify(entries));
  } else if (entries.length === 0) {
    deps.write("no retried tests");
  } else {
    for (const entry of entries) deps.write(formatRetriedLine(entry));
  }

  if (entries.some((entry) => entry.state === "failed")) return 1;
  const unrecorded = entries.filter(
    (entry) => entry.state === "unrecorded"
  ).length;
  if (values.gate && unrecorded > 0) {
    deps.error(
      `flake: CI retried ${unrecorded} ${unrecorded === 1 ? "failure that is" : "failures that are"} not recorded. Record ${unrecorded === 1 ? "it" : "them"} with flake.mjs retried --record <pr>...`
    );
    return 3;
  }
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
  const testId = newTestId(values.test);
  const repo =
    values.repo !== undefined ? validateRepo(values.repo) : store.currentRepo();
  const nowDate = deps.now();

  const issue = store.getIssue(repo, issueNumber);
  const existingTest = extractTestId(issue);

  if (existingTest && existingTest !== testId) {
    throw failureError(
      `issue #${issueNumber} already tracks another test: ${existingTest}`
    );
  }

  const result = isTracked(issue, testId) ? "tracked" : "adopted";
  const updatedIssue = adoptOnlyIssue(store, repo, issue, testId, nowDate);
  const state = evaluateFlake(updatedIssue, nowDate);
  deps.write(
    JSON.stringify(
      formatRecordResult(result, repo, updatedIssue, testId, state)
    )
  );
  return 0;
}

function handleClaim(rest, store, deps) {
  const values = parseCommandArgs(rest, {
    issue: { type: "string" },
    holder: { type: "string" },
    release: { type: "boolean", default: false },
    repo: { type: "string" },
  });

  if (values.issue === undefined) throw usageError("--issue is required");
  if (values.holder === undefined) throw usageError("--holder is required");

  const issueNumber = parsePositiveInt(values.issue, "--issue");
  const holder = values.holder.trim();
  if (!holder) throw usageError("--holder must not be empty");

  const repo =
    values.repo !== undefined ? validateRepo(values.repo) : store.currentRepo();
  const nowDate = deps.now();

  const issue = store.getIssue(repo, issueNumber);
  if (isClosed(issue)) {
    throw failureError(`issue #${issueNumber} is closed`);
  }

  const state = evaluateFlake(issue, nowDate);

  if (values.release) {
    const onRecord = evaluateFlake(issue, BEFORE_ANY_CLAIM_ENDS).claim;
    if (onRecord?.holder !== holder) {
      deps.write(JSON.stringify({ result: "not-held" }));
      return 0;
    }
    const at = nowDate.toISOString();
    store.addComment(
      repo,
      issueNumber,
      buildComment(["Claim released.", { holder }], {
        v: 1,
        type: "release",
        holder,
        at,
      })
    );
    readBackCounted(
      store,
      repo,
      issueNumber,
      (marker) =>
        marker.type === "release" && marker.holder === holder && marker.at === at
    );
    deps.write(JSON.stringify({ result: "released" }));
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

  const at = nowDate.toISOString();
  const isThisClaim = (marker) =>
    marker.type === "claim" && marker.holder === holder && marker.at === at;
  store.addComment(
    repo,
    issueNumber,
    buildComment([`Claimed for ${CLAIM_HOURS} hours.`, { holder }], {
      v: 1,
      type: "claim",
      holder,
      at,
    })
  );

  const refreshed = readBackCounted(store, repo, issueNumber, isThisClaim);
  const posted = refreshed.comments.find(
    (comment) =>
      TRUSTED_ASSOCIATIONS.has(comment.authorAssociation) &&
      parseMarkers(comment.body).some(isThisClaim)
  );
  if (isClosed(refreshed)) {
    throw failureError(
      `issue #${issueNumber} was closed while this command ran, so the claim by ${holder} holds no fix`
    );
  }
  const after = evaluateFlake(refreshed, new Date(posted.createdAt));
  if (!after.claim) {
    throw failureError(
      `the claim by ${holder} on ${refreshed.url} is not in effect, because a failure after a close came in. Run the same command again`
    );
  }
  if (after.claim.holder !== holder) {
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
    JSON.stringify({ result: "claimed", holder, until: after.claim.until })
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
  if (entry.status === "duplicate") {
    line += `  (same test as #${entry.duplicateOf})`;
  }
  if (entry.reopenDue) line += "  (closed on GitHub, reopen it)";
  return line;
}

function markDuplicates(states) {
  const holders = new Map();
  for (const state of [...states].sort((a, b) => a.number - b.number)) {
    if (isClosed(state) || !state.test) continue;
    const holder = holders.get(state.test);
    if (holder === undefined) {
      holders.set(state.test, state.number);
    } else {
      state.status = "duplicate";
      state.duplicateOf = holder;
    }
  }
  return states;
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
    const states = store
      .listIssues(repo)
      .map((issue) => evaluateFlake(issue, nowDate, { since: sinceDate }));
    for (const state of markDuplicates(states)) {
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
    timeout: 30_000,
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
      throw usageError("usage: flake.mjs record|adopt|claim|list|retried ...");
    }
    const store = createGitHubStore(resolvedDeps.gh);
    if (command === "record") return handleRecord(rest, store, resolvedDeps);
    if (command === "adopt") return handleAdopt(rest, store, resolvedDeps);
    if (command === "claim") return handleClaim(rest, store, resolvedDeps);
    if (command === "list") return handleList(rest, store, resolvedDeps);
    if (command === "retried") {
      return handleRetried(rest, store, resolvedDeps);
    }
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
