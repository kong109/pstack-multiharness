#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const GRAPHQL_QUERY = `query($owner:String!,$repo:String!,$pr:Int!){
  repository(owner:$owner,name:$repo){
    pullRequest(number:$pr){
      number url state isDraft headRefOid baseRefName reviewDecision
      mergeCommit{oid}
      autoMergeRequest{enabledAt}
      mergeQueueEntry{position state}
      commits(last:1){nodes{commit{statusCheckRollup{state}}}}
      timelineItems(last:2,itemTypes:[ADDED_TO_MERGE_QUEUE_EVENT,REMOVED_FROM_MERGE_QUEUE_EVENT]){
        nodes{__typename ... on RemovedFromMergeQueueEvent{createdAt reason} ... on AddedToMergeQueueEvent{createdAt}}
      }
    }
  }
}`;

const FAILED_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "cancelled",
  "startup_failure",
]);

const SHORT_REF_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#([1-9]\d*)$/;
const URL_REF_RE =
  /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)\/?$/;

const REVIEW_MAP = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes",
  REVIEW_REQUIRED: "required",
};

const defaultDeps = {
  gh(args) {
    return spawnSync("gh", args, { encoding: "utf8" });
  },
  sleep(ms) {
    return new Promise((done) => setTimeout(done, ms));
  },
  now() {
    return Date.now();
  },
  write(line) {
    process.stdout.write(`${line}\n`);
  },
  error(line) {
    process.stderr.write(`${line}\n`);
  },
};

export function parsePrRef(input) {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  const match = SHORT_REF_RE.exec(trimmed) || URL_REF_RE.exec(trimmed);
  if (!match) return null;
  const [, owner, repo, numStr] = match;
  const number = Number(numStr);
  if (!Number.isSafeInteger(number) || number < 1) return null;
  return { owner, repo, number, id: `${owner}/${repo}#${number}` };
}

function normalizeCi(state) {
  if (!state) return "none";
  const lower = String(state).toLowerCase();
  if (lower === "error") return "failure";
  if (lower === "expected") return "pending";
  return lower;
}

function normalizeReview(decision) {
  if (!decision) return "none";
  return REVIEW_MAP[decision] ?? String(decision).toLowerCase();
}

function sanitizeReason(reason) {
  const trimmed = String(reason ?? "").trim();
  return trimmed ? trimmed.replace(/\s+/g, "_") : "unknown";
}

export function selectFailedRuns(workflowRuns, baseRefName, prNumber) {
  if (!Array.isArray(workflowRuns) || !baseRefName) return [];
  const prefix = `gh-readonly-queue/${baseRefName}/pr-${prNumber}-`;
  return workflowRuns
    .filter(
      (run) =>
        run &&
        typeof run.head_branch === "string" &&
        run.head_branch.startsWith(prefix) &&
        FAILED_CONCLUSIONS.has(run.conclusion) &&
        typeof run.html_url === "string" &&
        run.html_url.length > 0
    )
    .map((run, index) => ({
      url: run.html_url,
      created: Date.parse(run.created_at ?? ""),
      index,
    }))
    .sort((a, b) => {
      const aValid = Number.isFinite(a.created);
      const bValid = Number.isFinite(b.created);
      if (aValid && bValid && b.created !== a.created) {
        return b.created - a.created;
      }
      return a.index - b.index;
    })
    .slice(0, 3)
    .map((entry) => entry.url);
}

export function classifyPullRequest(pr, failedRuns = []) {
  const nodes = (pr.timelineItems?.nodes ?? []).filter(Boolean);
  const newest = nodes.length > 0 ? nodes[nodes.length - 1] : null;
  const newestAdded = [...nodes]
    .reverse()
    .find((node) => node.__typename === "AddedToMergeQueueEvent");
  const addedAt = newestAdded?.createdAt ?? null;

  let landing;
  let reason = null;
  if (pr.state === "MERGED") {
    landing = "merged";
  } else if (pr.state === "CLOSED") {
    landing = "closed";
  } else if (pr.mergeQueueEntry != null) {
    landing = "queued";
  } else if (
    newest?.__typename === "RemovedFromMergeQueueEvent" &&
    String(newest.reason ?? "")
      .trim()
      .toLowerCase() !== "merged"
  ) {
    landing = "dropped";
    reason = sanitizeReason(newest.reason);
  } else if (pr.autoMergeRequest != null) {
    landing = "auto";
  } else {
    landing = "none";
  }

  const state =
    landing === "merged"
      ? "merged"
      : landing === "closed"
        ? "closed"
        : pr.isDraft
          ? "draft"
          : "open";

  const headOid = pr.headRefOid ?? "";
  const head = headOid ? headOid.slice(0, 7) : "";
  const commitOid = pr.mergeCommit?.oid ?? null;
  const commit = commitOid ? commitOid.slice(0, 7) : null;
  const rollupState = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state;
  const ci = normalizeCi(rollupState);
  const review = normalizeReview(pr.reviewDecision);
  const runs = landing === "dropped" ? [...failedRuns] : [];

  return {
    state,
    landing,
    head,
    headOid,
    commit,
    ci,
    review,
    reason,
    runs,
    addedAt,
    baseRefName: pr.baseRefName ?? null,
    number: pr.number,
    url: pr.url ?? null,
  };
}

export function formatStatusLine(refId, info) {
  if (info.state === "merged") {
    return info.commit
      ? `pr ${refId} state=merged commit=${info.commit}`
      : `pr ${refId} state=merged`;
  }
  if (info.state === "closed") {
    return `pr ${refId} state=closed`;
  }
  const parts = [
    "pr",
    refId,
    `state=${info.state}`,
    `head=${info.head}`,
    `ci=${info.ci}`,
    `review=${info.review}`,
    `queue=${info.landing}`,
  ];
  if (info.landing === "dropped") {
    parts.push(`reason=${info.reason}`);
    for (const url of info.runs) {
      parts.push(`run=${url}`);
    }
  }
  return parts.join(" ");
}

function summarizeError(res, fallback) {
  const raw = res?.error?.message || res?.stderr || fallback;
  const cleaned = String(raw).trim().replace(/\s+/g, " ");
  return cleaned || fallback;
}

function fetchPullRequest(ref, deps) {
  const res = deps.gh([
    "api",
    "graphql",
    "-f",
    `query=${GRAPHQL_QUERY}`,
    "-f",
    `owner=${ref.owner}`,
    "-f",
    `repo=${ref.repo}`,
    "-F",
    `pr=${ref.number}`,
  ]);
  if (res.error || res.status !== 0) {
    return { ok: false, error: summarizeError(res, "gh api graphql failed") };
  }
  let parsed;
  try {
    parsed = JSON.parse(res.stdout ?? "");
  } catch {
    return { ok: false, error: "invalid JSON from gh" };
  }
  if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
    const msg = parsed.errors
      .map((e) => e?.message)
      .filter(Boolean)
      .join("; ");
    return { ok: false, error: msg || "graphql error" };
  }
  const pr = parsed?.data?.repository?.pullRequest;
  if (!pr) {
    return { ok: false, error: "pull request not found" };
  }
  return { ok: true, pr };
}

function fetchFailedRuns(ref, info, deps) {
  if (!info.addedAt || !info.baseRefName) return [];
  const endpoint = `repos/${ref.owner}/${ref.repo}/actions/runs?event=merge_group&per_page=50&created=>=${info.addedAt}`;
  const res = deps.gh(["api", endpoint]);
  if (res.error || res.status !== 0) return [];
  try {
    const parsed = JSON.parse(res.stdout ?? "");
    return selectFailedRuns(
      parsed?.workflow_runs,
      info.baseRefName,
      ref.number
    );
  } catch {
    return [];
  }
}

function readCarryMap(path) {
  const map = new Map();
  if (!path) return map;
  let content;
  try {
    content = readFileSync(path, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return map;
    throw err;
  }
  for (const line of content.split(/\r?\n/)) {
    if (!line.startsWith("pr ")) continue;
    const rest = line.slice(3);
    const space = rest.indexOf(" ");
    if (space > 0) {
      map.set(rest.slice(0, space), line);
    }
  }
  return map;
}

function isCarriedMerged(line) {
  return line.split(" ").includes("state=merged");
}

function carriedToJson(ref, line, error) {
  const tokens = line.split(" ");
  const commitToken = tokens.find((t) => t.startsWith("commit="));
  const merged = tokens.includes("state=merged");
  const entry = {
    ref: ref.id,
    owner: ref.owner,
    repo: ref.repo,
    number: ref.number,
    state: merged ? "merged" : "carried",
    landing: merged ? "merged" : null,
    commit: commitToken ? commitToken.slice(7) : null,
    carried: true,
    line,
  };
  if (error) entry.error = error;
  return entry;
}

function infoToJson(ref, info, line) {
  return {
    ref: ref.id,
    owner: ref.owner,
    repo: ref.repo,
    number: ref.number,
    url:
      info.url ??
      `https://github.com/${ref.owner}/${ref.repo}/pull/${ref.number}`,
    state: info.state,
    landing: info.landing,
    head: info.head || null,
    commit: info.commit,
    ci: info.ci,
    review: info.review,
    reason: info.reason,
    runs: info.runs,
    line,
  };
}

function runStatus(argv, deps) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: true,
      options: {
        carry: { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
  } catch (err) {
    deps.error(err instanceof Error ? err.message : String(err));
    return 2;
  }

  if (parsed.positionals.length === 0) {
    deps.error(
      "usage: pr-landing.mjs status [--carry <file>] [--json] <pr>..."
    );
    return 2;
  }

  const refs = [];
  for (const raw of parsed.positionals) {
    const ref = parsePrRef(raw);
    if (!ref) {
      deps.error(`invalid pull request reference: ${raw}`);
      return 2;
    }
    refs.push(ref);
  }

  const carryMap = readCarryMap(parsed.values.carry);
  const results = [];

  for (const ref of refs) {
    const carried = carryMap.get(ref.id);
    if (carried && isCarriedMerged(carried)) {
      if (parsed.values.json) {
        results.push(carriedToJson(ref, carried));
      } else {
        deps.write(carried);
      }
      continue;
    }

    const fetched = fetchPullRequest(ref, deps);
    if (!fetched.ok) {
      const line = carried ?? `pr ${ref.id} unavailable`;
      if (parsed.values.json) {
        results.push(
          carried
            ? carriedToJson(ref, carried, fetched.error)
            : {
                ref: ref.id,
                owner: ref.owner,
                repo: ref.repo,
                number: ref.number,
                state: "unavailable",
                landing: null,
                error: fetched.error,
                line,
              }
        );
      } else {
        deps.write(line);
      }
      continue;
    }

    let info = classifyPullRequest(fetched.pr);
    if (info.landing === "dropped") {
      const runs = fetchFailedRuns(ref, info, deps);
      info = classifyPullRequest(fetched.pr, runs);
    }
    const line = formatStatusLine(ref.id, info);
    if (parsed.values.json) {
      results.push(infoToJson(ref, info, line));
    } else {
      deps.write(line);
    }
  }

  if (parsed.values.json) {
    deps.write(JSON.stringify(results, null, 2));
  }
  return 0;
}

function parseNonNegativeNumber(raw, flag) {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw.trim() === "")
    return { ok: false, error: `${flag} must be a number` };
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    return { ok: false, error: `${flag} must be a non-negative number` };
  }
  return { ok: true, value: n };
}

function formatDroppedLine(refId, info) {
  const parts = ["DROPPED", refId, `reason=${info.reason}`];
  for (const url of info.runs) {
    parts.push(`run=${url}`);
  }
  return parts.join(" ");
}

async function runWait(argv, deps) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: true,
      options: {
        head: { type: "string" },
        "timeout-minutes": { type: "string" },
        "interval-seconds": { type: "string" },
      },
    });
  } catch (err) {
    deps.error(err instanceof Error ? err.message : String(err));
    return 2;
  }

  if (parsed.positionals.length !== 1) {
    deps.error(
      "usage: pr-landing.mjs wait [--head <sha>] [--timeout-minutes <n>] [--interval-seconds <n>] <pr>"
    );
    return 2;
  }

  const ref = parsePrRef(parsed.positionals[0]);
  if (!ref) {
    deps.error(`invalid pull request reference: ${parsed.positionals[0]}`);
    return 2;
  }

  const expectedHead = parsed.values.head;
  if (expectedHead !== undefined && expectedHead.trim() === "") {
    deps.error("--head must not be empty");
    return 2;
  }

  const timeoutParsed = parseNonNegativeNumber(
    parsed.values["timeout-minutes"],
    "--timeout-minutes"
  );
  if (!timeoutParsed.ok) {
    deps.error(timeoutParsed.error);
    return 2;
  }
  const intervalParsed = parseNonNegativeNumber(
    parsed.values["interval-seconds"],
    "--interval-seconds"
  );
  if (!intervalParsed.ok) {
    deps.error(intervalParsed.error);
    return 2;
  }

  const timeoutMs = (timeoutParsed.value ?? 120) * 60_000;
  const intervalMs = (intervalParsed.value ?? 60) * 1000;
  const deadlineMs = deps.now() + timeoutMs;

  let consecutiveDropped = 0;
  let consecutiveIdle = 0;
  let consecutiveErrors = 0;
  let lastInfo = null;
  let lastPr = null;

  while (true) {
    const fetched = fetchPullRequest(ref, deps);
    let waitMs = intervalMs;

    if (!fetched.ok) {
      consecutiveErrors += 1;
      consecutiveDropped = 0;
      consecutiveIdle = 0;
      if (consecutiveErrors >= 5) {
        deps.write(`UNAVAILABLE ${ref.id} ${fetched.error}`);
        return 1;
      }
    } else {
      consecutiveErrors = 0;
      const info = classifyPullRequest(fetched.pr);
      lastInfo = info;
      lastPr = fetched.pr;

      if (info.landing === "merged") {
        const line = info.commit
          ? `MERGED ${ref.id} commit=${info.commit}`
          : `MERGED ${ref.id}`;
        deps.write(line);
        return 0;
      }

      if (info.landing === "closed") {
        deps.write(`CLOSED ${ref.id}`);
        return 4;
      }

      if (
        expectedHead !== undefined &&
        !info.headOid.toLowerCase().startsWith(expectedHead.toLowerCase())
      ) {
        deps.write(`CHANGED ${ref.id} head=${info.head}`);
        return 5;
      }

      if (info.landing === "dropped") {
        consecutiveDropped += 1;
        consecutiveIdle = 0;
        if (consecutiveDropped >= 2) {
          const runs = fetchFailedRuns(ref, info, deps);
          const withRuns = classifyPullRequest(fetched.pr, runs);
          deps.write(formatDroppedLine(ref.id, withRuns));
          return 3;
        }
        waitMs = Math.min(intervalMs, 15_000);
      } else if (info.landing === "none") {
        consecutiveIdle += 1;
        consecutiveDropped = 0;
        if (consecutiveIdle >= 2) {
          deps.write(`IDLE ${ref.id}`);
          return 6;
        }
      } else {
        consecutiveDropped = 0;
        consecutiveIdle = 0;
      }
    }

    const remainingBefore = deadlineMs - deps.now();
    if (remainingBefore <= 0) {
      let statusLine = `pr ${ref.id} unavailable`;
      if (lastInfo) {
        const finalInfo =
          lastInfo.landing === "dropped" && lastPr
            ? classifyPullRequest(lastPr, fetchFailedRuns(ref, lastInfo, deps))
            : lastInfo;
        statusLine = formatStatusLine(ref.id, finalInfo);
      }
      deps.write(`TIMEOUT ${ref.id} ${statusLine}`);
      return 2;
    }

    await deps.sleep(Math.min(waitMs, remainingBefore));

    if (deps.now() >= deadlineMs) {
      let statusLine = `pr ${ref.id} unavailable`;
      if (lastInfo) {
        const finalInfo =
          lastInfo.landing === "dropped" && lastPr
            ? classifyPullRequest(lastPr, fetchFailedRuns(ref, lastInfo, deps))
            : lastInfo;
        statusLine = formatStatusLine(ref.id, finalInfo);
      }
      deps.write(`TIMEOUT ${ref.id} ${statusLine}`);
      return 2;
    }
  }
}

export async function main(argv, deps = {}) {
  const resolved = { ...defaultDeps, ...deps };
  const [command, ...rest] = argv;
  if (command === "status") return runStatus(rest, resolved);
  if (command === "wait") return runWait(rest, resolved);
  resolved.error("usage: pr-landing.mjs <status|wait> ...");
  return 2;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href
) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    }
  );
}
