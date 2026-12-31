#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const CHECK_WARNINGS =
  "contexts(first:100){nodes{__typename ... on CheckRun{detailsUrl annotations(first:50){nodes{annotationLevel title message}}}}}";

const GRAPHQL_QUERY = `query($owner:String!,$repo:String!,$pr:Int!){
  repository(owner:$owner,name:$repo){
    pullRequest(number:$pr){
      number url state isDraft headRefOid baseRefName reviewDecision
      mergeCommit{oid statusCheckRollup{${CHECK_WARNINGS}}}
      autoMergeRequest{enabledAt}
      mergeQueueEntry{position state}
      commits(last:1){nodes{commit{statusCheckRollup{state ${CHECK_WARNINGS}}}}}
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

const RETRIED_TITLE_RE = /^FLAKY:\s*(\S.*)$/;
const SHORT_REF_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#([1-9]\d*)$/;
const URL_REF_RE =
  /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)\/?$/;

const REVIEW_MAP = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes",
  REVIEW_REQUIRED: "required",
};

const GH_OUTPUT_LIMIT_BYTES = 256 * 1024 * 1024;

const defaultDeps = {
  gh(args) {
    return spawnSync("gh", args, {
      encoding: "utf8",
      maxBuffer: GH_OUTPUT_LIMIT_BYTES,
    });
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
  if (!Number.isSafeInteger(number)) return null;
  return { owner, repo, number, id: `${owner}/${repo}#${number}` };
}

export function linkWatchedPr({ owner, repo, number }, head) {
  try {
    if (!process.env.PSTACK_RUN) {
      let dir = process.cwd();
      while (!existsSync(join(dir, ".pstack", "run.json"))) {
        if (existsSync(join(dir, ".git")) || dirname(dir) === dir) return;
        dir = dirname(dir);
      }
    }
    const script = fileURLToPath(
      new URL("./ledger-github.mjs", import.meta.url)
    );
    const args = [
      script,
      "link",
      "--if-unlinked",
      "--repo",
      `${owner}/${repo}`,
      "--pr",
      String(number),
    ];
    if (head) args.push("--head", head);
    spawn("node", args, { stdio: "ignore", windowsHide: true })
      .on("error", () => {})
      .unref();
  } catch {
    // Tracking must never change the watch verdict.
  }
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

const oneLine = (text) =>
  String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();

const retriedId = (test, url) =>
  createHash("sha256")
    .update(JSON.stringify([test, url]))
    .digest("hex")
    .slice(0, 8);

function retriedIn(rollup) {
  return (rollup?.contexts?.nodes ?? []).flatMap((check) =>
    (check?.annotations?.nodes ?? []).flatMap((annotation) => {
      const titled = RETRIED_TITLE_RE.exec(oneLine(annotation?.title));
      const url = oneLine(check.detailsUrl);
      return annotation?.annotationLevel === "WARNING" && titled && url
        ? [
            {
              id: retriedId(titled[1], url),
              test: titled[1],
              url,
              text: oneLine(annotation.message),
            },
          ]
        : [];
    })
  );
}

export function retriedTests(pr) {
  const found = [
    ...retriedIn(pr.commits?.nodes?.[0]?.commit?.statusCheckRollup),
    ...(pr.state === "MERGED"
      ? retriedIn(pr.mergeCommit?.statusCheckRollup)
      : []),
  ];
  const first = new Map();
  for (const item of found) {
    if (!first.has(item.id)) first.set(item.id, item);
  }
  return [...first.values()];
}

export function selectFailedRuns(workflowRuns, baseRefName, prNumber) {
  if (!Array.isArray(workflowRuns) || !baseRefName) return [];
  const prefix = `gh-readonly-queue/${baseRefName}/pr-${prNumber}-`;
  return workflowRuns
    .filter(
      (run) =>
        run.head_branch?.startsWith(prefix) &&
        FAILED_CONCLUSIONS.has(run.conclusion)
    )
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
    .slice(0, 3)
    .map((run) => run.html_url);
}

export function classifyPullRequest(pr, failedRuns = []) {
  const nodes = (pr.timelineItems?.nodes ?? []).filter(Boolean);
  const newest = nodes.length > 0 ? nodes[nodes.length - 1] : null;
  const newestAdded = [...nodes]
    .reverse()
    .find((node) => node.__typename === "AddedToMergeQueueEvent");
  const addedAt = newestAdded?.createdAt ?? null;

  const removal =
    newest?.__typename === "RemovedFromMergeQueueEvent" &&
    String(newest.reason ?? "")
      .trim()
      .toLowerCase() !== "merged"
      ? newest
      : null;
  const requestedAgain =
    removal != null &&
    Date.parse(pr.autoMergeRequest?.enabledAt ?? "") >
      Date.parse(removal.createdAt ?? "");

  let landing;
  let reason = null;
  let removedAt = null;
  if (pr.state === "MERGED") {
    landing = "merged";
  } else if (pr.state === "CLOSED") {
    landing = "closed";
  } else if (pr.mergeQueueEntry != null) {
    landing = "queued";
  } else if (removal && !requestedAgain) {
    landing = "dropped";
    reason = sanitizeReason(removal.reason);
    removedAt = removal.createdAt ?? null;
  } else if (pr.autoMergeRequest != null) {
    landing = "auto";
  } else {
    landing = "none";
  }

  const state =
    landing === "merged" || landing === "closed"
      ? landing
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
    retried: retriedTests(pr),
    addedAt,
    removedAt,
    baseRefName: pr.baseRefName ?? null,
    number: pr.number,
    url: pr.url ?? null,
  };
}

const retriedField = (info) =>
  info.retried.length > 0
    ? [
        `retried=${info.retried.length}`,
        `retried-ids=${info.retried
          .map((item) => item.id)
          .sort()
          .join(",")}`,
      ]
    : [];

const mergedFields = (info) => [
  ...(info.commit ? [`commit=${info.commit}`] : []),
  ...retriedField(info),
];

export function formatStatusLine(refId, info) {
  if (info.state === "merged") {
    return ["pr", refId, "state=merged", ...mergedFields(info)].join(" ");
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
  if (info.landing === "dropped") parts.push(...dropDetails(info));
  parts.push(...retriedField(info));
  return parts.join(" ");
}

function dropDetails(info) {
  return [
    `reason=${info.reason}`,
    ...(info.removedAt ? [`at=${info.removedAt}`] : []),
    ...info.runs.map((url) => `run=${url}`),
  ];
}

function summarizeError(res, fallback) {
  const raw = res?.error?.message || res?.stderr || fallback;
  const cleaned = String(raw).trim().replace(/\s+/g, " ");
  return cleaned || fallback;
}

export function fetchPullRequest(ref, deps) {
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

export function fetchFailedRuns(ref, info, deps = defaultDeps) {
  if (!info.addedAt || !info.baseRefName) return [];
  const created = info.removedAt
    ? `${info.addedAt}..${info.removedAt}`
    : `>=${info.addedAt}`;
  const endpoint = `repos/${ref.owner}/${ref.repo}/actions/runs?event=merge_group&per_page=100&created=${created}`;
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

function classifyWithRuns(ref, pr, deps) {
  const info = classifyPullRequest(pr);
  return info.landing === "dropped"
    ? classifyPullRequest(pr, fetchFailedRuns(ref, info, deps))
    : info;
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
  const idsToken = tokens.find((t) => t.startsWith("retried-ids="));
  const merged = tokens.includes("state=merged");
  const entry = {
    ref: ref.id,
    owner: ref.owner,
    repo: ref.repo,
    number: ref.number,
    state: merged ? "merged" : "carried",
    landing: merged ? "merged" : null,
    commit: commitToken ? commitToken.slice(7) : null,
    retriedIds: idsToken ? idsToken.slice(12).split(",") : [],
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
    retried: info.retried,
    line,
  };
}

const STATUS_USAGE =
  "usage: pr-landing.mjs status [--carry <file>] [--json] <pr>...";
const WAIT_USAGE =
  "usage: pr-landing.mjs wait [--head <sha>] [--timeout-minutes <n>] [--interval-seconds <n>] <pr>";

function reportBadOption(err, usage, deps) {
  deps.error(String(err?.message ?? err).split(". ")[0]);
  deps.error(usage);
  return 2;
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
    return reportBadOption(err, STATUS_USAGE, deps);
  }

  if (parsed.positionals.length === 0) {
    deps.error(STATUS_USAGE);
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

    const info = classifyWithRuns(ref, fetched.pr, deps);
    if (deps.gh === defaultDeps.gh && refs.length === 1)
      linkWatchedPr(ref, info.headOid);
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
    return reportBadOption(err, WAIT_USAGE, deps);
  }

  if (parsed.positionals.length !== 1) {
    deps.error(WAIT_USAGE);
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
      if (deps.gh === defaultDeps.gh && !lastPr)
        linkWatchedPr(ref, info.headOid);
      lastPr = fetched.pr;

      if (info.landing === "closed") {
        deps.write(`CLOSED ${ref.id}`);
        return 4;
      }

      if (
        expectedHead !== undefined &&
        !info.headOid.toLowerCase().startsWith(expectedHead.toLowerCase())
      ) {
        deps.write(
          info.landing === "merged"
            ? `CHANGED ${ref.id} head=${info.head} state=merged`
            : `CHANGED ${ref.id} head=${info.head}`
        );
        return 5;
      }

      if (info.landing === "merged") {
        deps.write(["MERGED", ref.id, ...mergedFields(info)].join(" "));
        return 0;
      }

      if (info.landing === "dropped") {
        consecutiveDropped += 1;
        consecutiveIdle = 0;
        if (consecutiveDropped >= 2) {
          const withRuns = classifyWithRuns(ref, fetched.pr, deps);
          deps.write(["DROPPED", ref.id, ...dropDetails(withRuns)].join(" "));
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

    const remaining = deadlineMs - deps.now();
    if (remaining <= 0) {
      const statusLine = lastPr
        ? formatStatusLine(ref.id, classifyWithRuns(ref, lastPr, deps))
        : `pr ${ref.id} unavailable`;
      deps.write(`TIMEOUT ${ref.id} ${statusLine}`);
      return 7;
    }

    await deps.sleep(Math.min(waitMs, remaining));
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
