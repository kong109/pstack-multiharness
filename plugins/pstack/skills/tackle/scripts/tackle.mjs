#!/usr/bin/env node
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";

import { getAdapter } from "../../poteto-mode/scripts/adapters/index.mjs";
import {
  captureRun,
  identifyLead,
} from "../../poteto-mode/scripts/ledger-capture.mjs";
import { linkPullRequest } from "../../poteto-mode/scripts/ledger-github.mjs";
import {
  scrubJson,
  scrubText,
} from "../../poteto-mode/scripts/ledger-redact.mjs";
import {
  mergeUpward,
  readRun,
  recordIssueSynopsis,
  recordPrLink,
  recordTackleRound,
  recordTackleRun,
  resolveCurrentRun,
  runDbPath,
  sqliteAvailable,
  startRun,
} from "../../poteto-mode/scripts/ledger.mjs";
import {
  projectId,
  worktreeName,
} from "../../poteto-mode/scripts/worktree-name.mjs";

const MAX_STRIKES = 3;
const VERDICTS = ["PASS", "PASS+NOTES", "FAIL"];
const CATEGORIES = { "act-on": "Act on", consider: "Consider", noted: "Noted" };
const CATEGORY_CLASS = { "act-on": "bad", consider: "warn", noted: "plain" };
const KINDS = {
  decision: "Decisions for you",
  risk: "Risks",
  "follow-up": "Follow-ups",
  flake: "Flakes",
  deferred: "Deferred findings",
};

function fail(where, message) {
  throw new Error(`${where}: ${message}`);
}

function parseJson(text, where) {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (e) {
    fail(where, `not valid JSON (${e.message})`);
  }
}

function input({ file, json }) {
  if (file !== undefined && json !== undefined)
    fail("input", "choose --file or --json");
  return parseJson(
    json ?? readFileSync(file ?? 0, "utf8"),
    file ?? (json === undefined ? "stdin" : "--json"),
  );
}

function checkRepo(repo) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) fail("repo", "expected owner/name");
}

function positive(n, where) {
  if (!Number.isSafeInteger(n) || n <= 0)
    fail(where, "expected a positive integer");
  return n;
}

function need(obj, where, fields = {}) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj))
    fail(where, "must be an object");
  for (const [key, type] of Object.entries(fields)) {
    const v = obj[key];
    const ok =
      type === "array"
        ? Array.isArray(v)
        : type === "string"
          ? typeof v === "string" && v.trim() !== ""
          : typeof v === type;
    if (!ok)
      fail(
        where,
        `"${key}" must be ${type === "string" ? "a non-empty string" : `a ${type}`}`,
      );
  }
}

function checkNoteworthy(list, where) {
  if (!Array.isArray(list)) fail(where, '"noteworthy" must be an array');
  list.forEach((n, i) => {
    need(n, `${where} noteworthy[${i}]`, { kind: "string", text: "string" });
    if (!Object.hasOwn(KINDS, n.kind))
      fail(
        `${where} noteworthy[${i}]`,
        `"kind" must be one of ${Object.keys(KINDS).join(", ")}`,
      );
  });
}

const sameSha = (a, b) =>
  a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a));

function checkHandin(h, file, k) {
  need(h, file, { round: "number" });
  if (h.round !== k) fail(file, `"round" is ${h.round}, expected ${k}`);
  if (h.blocked) {
    need(h.blocked, `${file} blocked`, { reason: "string" });
    if (h.blocked.needsHuman !== undefined)
      need(h.blocked, file, { needsHuman: "boolean" });
    return h;
  }
  need(h, file, {
    pr: "number",
    url: "string",
    branch: "string",
    head: "string",
    problem: "string",
    rootCause: "string",
    solution: "string",
    files: "array",
    tests: "array",
    gate: "string",
    mutants: "array",
  });
  positive(h.pr, "pr");
  checkNoteworthy(h.noteworthy ?? [], file);
  return h;
}

function checkReview(r, file, k, handin) {
  need(r, file, {
    round: "number",
    head: "string",
    baseSha: "string",
    patchId: "string",
    verdict: "string",
    summary: "string",
    findings: "array",
  });
  if (r.round !== k) fail(file, `"round" is ${r.round}, expected ${k}`);
  if (handin.blocked)
    fail(file, `hand-in ${k} is blocked, so there is nothing to verify`);
  if (!VERDICTS.includes(r.verdict))
    fail(file, `"verdict" must be one of ${VERDICTS.join(", ")}`);
  if (!sameSha(r.head, handin.head))
    fail(
      file,
      `verified head ${r.head} is not the handed-in head ${handin.head}`,
    );
  r.findings.forEach((f, i) => {
    need(f, `${file} findings[${i}]`, {
      category: "string",
      summary: "string",
    });
    if (!Object.hasOwn(CATEGORIES, f.category))
      fail(
        `${file} findings[${i}]`,
        `"category" must be one of ${Object.keys(CATEGORIES).join(", ")}`,
      );
  });
  const lanes = r.lanes ?? [];
  if (!Array.isArray(lanes)) fail(file, '"lanes" must be an array');
  lanes.forEach((l, i) => {
    need(l, `${file} lanes[${i}]`, { name: "string", result: "string" });
    if (!["pass", "fail"].includes(l.result))
      fail(`${file} lanes[${i}]`, '"result" must be pass or fail');
  });
  const actOn =
    r.findings.some((f) => f.category === "act-on") ||
    lanes.some((l) => l.result === "fail");
  if (r.verdict === "FAIL" && !actOn)
    fail(
      file,
      "is FAIL with no act-on finding or failed lane; record what must change",
    );
  if (r.verdict !== "FAIL" && actOn)
    fail(
      file,
      `is ${r.verdict} despite an act-on finding or failed lane; that verdict is FAIL`,
    );
  if (r.verdict === "PASS" && r.findings.length)
    fail(file, "is PASS with findings; that verdict is PASS+NOTES");
  if (r.verdict === "PASS+NOTES" && !r.findings.length)
    fail(file, "is PASS+NOTES with no findings; that verdict is PASS");
  return r;
}

function loadRounds(rows, n) {
  const rounds = [];
  const byRound = Map.groupBy(rows, (row) => row.round);
  for (const [k, records] of [...byRound].sort(([a], [b]) => a - b)) {
    const where = `#${n} round ${k}`;
    if (k !== rounds.length + 1)
      fail(
        `#${n} handin ${rounds.length + 1}`,
        "missing; hand-ins are numbered 1, 2, 3 with no gaps",
      );
    const last = rounds.at(-1);
    if (
      last &&
      (last.result === "passed" || last.result === "awaiting-verdict")
    )
      fail(where, `exists although round ${last.round} is ${last.result}`);
    const h = records.find((row) => row.kind === "handin");
    const r = records.find((row) => row.kind === "review");
    if (!h) fail(where, "review has no hand-in");
    const handin = checkHandin(parseJson(h.payload_json, where), where, k);
    const review = r
      ? checkReview(parseJson(r.payload_json, where), where, k, handin)
      : null;
    const result = handin.blocked
      ? "blocked"
      : !review
        ? "awaiting-verdict"
        : review.verdict === "FAIL"
          ? "failed"
          : "passed";
    rounds.push({ round: k, handin, review, result });
  }
  return rounds;
}

function assess(meta, rounds) {
  const reset = Math.max(0, ...(meta.resets ?? []));
  const live = rounds.filter((r) => r.round > reset);
  const last = live.at(-1);
  const strikes = live.filter(
    (r) => r.result === "failed" || r.result === "blocked",
  ).length;
  const base = { strikes };
  if (meta.merged) return { ...base, state: "merged" };
  if (!rounds.length) return { ...base, state: "open", next: "fix", round: 1 };
  if (!last)
    return {
      ...base,
      state: "fixing-forward",
      next: "rework",
      round: rounds.length + 1,
      lastRound: rounds.length,
    };
  const { pr, url, head } = last.handin;
  if (last.result === "awaiting-verdict")
    return {
      ...base,
      state: "verifying",
      next: "verify",
      round: last.round,
      pr,
      url,
      head,
    };
  if (last.result === "passed")
    return {
      ...base,
      state: "verified",
      next: "merge",
      round: last.round,
      pr,
      url,
      head,
    };
  if (last.result === "blocked" && last.handin.blocked.needsHuman)
    return {
      ...base,
      state: "stopped",
      next: "abort",
      reason: `the owner needs a human: ${last.handin.blocked.reason}`,
    };
  if (strikes >= MAX_STRIKES)
    return {
      ...base,
      state: "stopped",
      next: "abort",
      reason: `${strikes} rounds in a row ended without a passing verdict`,
    };
  return {
    ...base,
    state: "fixing-forward",
    next: "rework",
    round: last.round + 1,
    lastRound: last.round,
  };
}

const readTackle = (scope) =>
  readRun(scope, { only: ["runs", "tackle_runs", "tackle_rounds", "pr_links"] });

function load({ tackle_runs: [row], tackle_rounds: rows }) {
  if (!row)
    fail(
      "run",
      "no tackle record in the Run DB. Use init --run <id> with the run spec.",
    );
  const meta = rows.find(
    (r) => r.kind === "meta" && r.issue_num === 0 && r.round === 0,
  );
  const run = {
    runId: row.run_id,
    repo: row.repo,
    base: row.base_branch,
    branch: row.run_branch,
    worktreeDir: row.worktree_dir,
    startedAt: row.started_at,
    projectId: meta && parseJson(meta.payload_json, "meta").projectId,
    issues: parseJson(row.issues_json, "issues"),
    abort: row.abort_json == null ? undefined : JSON.parse(row.abort_json),
    landing: JSON.parse(row.landing_json),
    final: JSON.parse(row.final_json),
    noteworthy: parseJson(row.noteworthy_json, "noteworthy"),
  };
  return validate(run, rows);
}

function validate(run, rows = []) {
  const file = run.runId;
  need(run, file, {
    repo: "string",
    runId: "string",
    base: "string",
    branch: "string",
    worktreeDir: "string",
    issues: "array",
  });
  checkRepo(run.repo);
  if (
    run.startedAt !== undefined &&
    (typeof run.startedAt !== "string" ||
      Number.isNaN(Date.parse(run.startedAt)))
  )
    fail(file, '"startedAt" must be an ISO date');
  if (!isAbsolute(run.worktreeDir))
    fail(file, '"worktreeDir" must be an absolute path');
  if (
    run.projectId !== undefined &&
    (typeof run.projectId !== "string" || !/^[a-z0-9]{2}$/.test(run.projectId))
  )
    fail(file, '"projectId" must be two lowercase letters or digits');
  if (!run.issues.length) fail(file, '"issues" is empty');
  const numbers = new Set();
  run.issues.forEach((it, i) => {
    const where = `${file} issues[${i}]`;
    need(it, where, { number: "number", title: "string", url: "string" });
    positive(it.number, "issue");
    if (numbers.has(it.number)) fail(where, `duplicate issue #${it.number}`);
    numbers.add(it.number);
    if (it.merged != null) {
      need(it.merged, `${where} merged`, {
        pr: "number",
        url: "string",
        commit: "string",
      });
      positive(it.merged.pr, "merged.pr");
    }
    if (
      it.resets != null &&
      !(
        Array.isArray(it.resets) &&
        it.resets.every((k) => Number.isSafeInteger(k) && k > 0)
      )
    )
      fail(where, '"resets" must be an array of round numbers');
  });
  if (run.abort != null)
    need(run.abort, `${file} abort`, { issue: "number", reason: "string" });
  if (run.final != null)
    need(run.final, `${file} final`, {
      pr: "number",
      url: "string",
      commit: "string",
    });
  if (run.landing != null) {
    need(run.landing, `${file} landing`, {
      pr: "number",
      url: "string",
      head: "string",
      approvedAt: "string",
    });
    positive(run.landing.pr, "landing.pr");
    if (Number.isNaN(Date.parse(run.landing.approvedAt)))
      fail(file, '"landing.approvedAt" must be an ISO date');
    if (run.landing.blocked != null)
      need(run.landing.blocked, `${file} landing.blocked`, {
        reason: "string",
      });
    if (run.abort) fail(file, '"landing" and "abort" are both set');
  }
  if (run.final && (!run.landing || run.final.pr !== run.landing.pr))
    fail(file, "final must match the approved landing PR");
  if (run.noteworthy !== undefined) checkNoteworthy(run.noteworthy, file);
  const history = Map.groupBy(
    rows.filter((r) => r.kind === "handin" || r.kind === "review"),
    (r) => r.issue_num,
  );
  for (const n of history.keys())
    if (!numbers.has(n)) fail(file, `unknown issue #${n}`);
  const issues = run.issues.map((meta) => {
    const rounds = loadRounds(history.get(meta.number) ?? [], meta.number);
    return { meta, rounds, ...assess(meta, rounds) };
  });
  const firstOpen = issues.findIndex((i) => i.state !== "merged");
  if (firstOpen >= 0)
    for (const later of issues.slice(firstOpen + 1))
      if (later.rounds.length || later.meta.merged)
        fail(
          file,
          `#${later.meta.number} has started although #${issues[firstOpen].meta.number} before it has not merged`,
        );
  for (const key of ["landing", "final"])
    if (run[key] && firstOpen >= 0)
      fail(
        file,
        `"${key}" is set although #${issues[firstOpen].meta.number} has not merged`,
      );
  if (run.abort && run.abort.issue !== issues[firstOpen]?.meta.number)
    fail(file, "abort must name the current issue");
  return { run, issues };
}

// Keep existing paths on resume. Shared verification checkouts belong to the run's first issue.
function worktree(run, role, issue = run.issues[0].number) {
  const old = join(run.worktreeDir, role === "owner" ? String(issue) : role);
  if (existsSync(old)) return old;
  const ref = role === "land" ? { pr: run.landing.pr } : { issue };
  return join(
    run.worktreeDir,
    worktreeName(run.projectId ?? projectId(run.repo), role, ref),
  );
}

function status({ run, issues }) {
  const summary = issues.map((i) => ({
    issue: i.meta.number,
    state: i.state,
    rounds: i.rounds.length,
    strikes: i.strikes,
  }));
  if (run.final) return { outcome: "merged", next: "done", issues: summary };
  if (run.abort)
    return {
      outcome: "aborted",
      next: "stopped",
      issue: run.abort.issue,
      reason: run.abort.reason,
      issues: summary,
    };
  const wt = (name) => worktree(run, name);
  const cur = issues.find((i) => i.state !== "merged");
  if (!cur && !run.landing)
    return { outcome: "running", next: "land", issues: summary };
  if (!cur) {
    const { pr, url, head, approvedAt, blocked } = run.landing;
    const landing = { outcome: "approved", pr, url, head, approvedAt };
    if (blocked)
      return {
        ...landing,
        next: "await-human",
        reason: blocked.reason,
        issues: summary,
      };
    return { ...landing, next: "await-lander", issues: summary };
  }
  const { meta, rounds, state, ...step } = cur;
  const lanes =
    step.next === "verify"
      ? {
          lanes: {
            gates: wt("gates"),
            live: wt("live"),
            regression: wt("regression"),
          },
        }
      : {};
  return {
    outcome: "running",
    issue: meta.number,
    ...step,
    worktree: worktree(run, "owner", meta.number),
    ...lanes,
    issues: summary,
  };
}

function recorded(row) {
  if (!row) fail("ledger", "could not write to the Run DB");
  return row;
}

function saveRun(ctx, run, priorRow) {
  const updatedAt = new Date(
    Math.max(Date.now(), (Date.parse(priorRow?.updated_at ?? "") || 0) + 1),
  ).toISOString();
  recorded(
    recordTackleRun(
      {
        repo: run.repo,
        baseBranch: run.base,
        runBranch: run.branch,
        startedAt: run.startedAt,
        worktreeDir: run.worktreeDir,
        issues: run.issues,
        // SQL NULL preserves a prior value on merge. JSON null explicitly clears an abort.
        abort: run.abort === null ? "null" : run.abort,
        landing: run.landing,
        final: run.final,
        noteworthy: run.noteworthy,
        updatedAt,
      },
      ctx,
    ),
  );
}

// What changed between two states of a run, as rows for its timeline.
function transitions(run, next, { tackle_runs: [saved], tackle_rounds: rows }) {
  const found = [];
  const add = (kind, issueNum, round, payload) =>
    found.push({ kind, issueNum, round, payload });
  const count = (n) =>
    rows.filter((row) => row.kind === "handin" && row.issue_num === n).length;
  for (const [i, { number, merged, resets }] of next.issues.entries()) {
    const before = run.issues[i];
    if (merged && !before.merged) add("merge", number, count(number), merged);
    for (const round of (resets ?? []).slice(before.resets?.length ?? 0))
      add("reset", number, round, {});
  }
  if (next.abort && !isDeepStrictEqual(next.abort, run.abort))
    add("abort", next.abort.issue, count(next.abort.issue), {
      reason: next.abort.reason,
    });

  const was = run.landing?.blocked;
  const is = next.landing?.blocked;
  if (isDeepStrictEqual(was, is)) return found;
  const blocks = rows.filter((r) => r.kind === "block" || r.kind === "unblock");
  const last = Math.max(0, ...blocks.map((row) => row.round));
  const has = (kind) =>
    blocks.some((row) => row.kind === kind && row.round === last);
  const open = has("block") && !has("unblock");
  // An older version leaves no rows, so there can be a block without one.
  if (was && is && !open) return found;
  const kind = is ? "block" : "unblock";
  // A row newer than the saved run is from an attempt that failed to save it.
  const retried = blocks.find(
    (row) => row.kind === kind && row.ts > saved.updated_at,
  );
  const round = retried?.round ?? (was && open ? last : last + 1);
  add(kind, 0, round, is ? { reason: is.reason } : {});
  return found;
}

// A row that is already there keeps its time.
function recordTransitions(ctx, run, next, data) {
  for (const row of transitions(run, next, data)) {
    const prior = data.tackle_rounds.find(
      (r) =>
        r.kind === row.kind &&
        r.issue_num === row.issueNum &&
        r.round === row.round,
    );
    if (prior?.payload_json !== scrubJson(row.payload))
      recorded(recordTackleRound({ ...row, ts: prior?.ts }, ctx));
  }
}

function linkTacklePr(
  ctx,
  data,
  { repo, prNum, round, issueNum, branch, headSha, kind },
) {
  const existing = (data.pr_links ?? []).find(
    (link) =>
      link.repo?.toLowerCase() === repo.toLowerCase() &&
      Number(link.pr_num) === Number(prNum) &&
      Number(link.round) === Number(round),
  );
  if (existing) {
    if (existing.kind !== "direct") return existing;
    return recorded(
      recordPrLink(
        {
          repo: existing.repo,
          prNum: existing.pr_num,
          round: existing.round,
          kind,
          issueNum: issueNum ?? existing.issue_num,
          branch: branch ?? existing.branch,
          headSha: headSha ?? existing.head_sha,
          writerAgentId: existing.writer_agent_id,
          coordinatorAgentId: existing.coordinator_agent_id,
          ts: existing.ts,
        },
        ctx,
      ),
    );
  }
  return recorded(
    linkPullRequest({
      ...ctx,
      repo,
      prNum,
      issueNum,
      round,
      branch,
      headSha,
      kind,
    }),
  );
}

// The run that launched this one: the one this shell works for, or the one
// that the worktree's pointer names.
function launcherOf(runId) {
  const { PSTACK_RUN, ...env } = process.env;
  const launcher = [resolveCurrentRun(), resolveCurrentRun({ env })].find(
    (run) => run && run.runId !== runId,
  );
  return launcher && { runId: launcher.runId, agentId: launcher.agentId };
}

function init(scope, data, spec) {
  need(spec, "init");
  const { runId } = scope;
  const run = { runId, ...spec };
  if (run.runId !== runId) fail("init", "runId does not match --run");
  validate(run);
  const existing = data.runs[0];
  if (existing?.repo && existing.repo.toLowerCase() !== run.repo.toLowerCase())
    fail(runId, `already belongs to ${existing.repo}`);
  if (data.tackle_runs.length) {
    const prior = load(data).run;
    for (const [key, value] of Object.entries(run)) {
      if (!isDeepStrictEqual(prior[key], value))
        fail(
          runId,
          "already initialized with different state. Use status to resume.",
        );
    }
    return;
  }
  if (
    run.abort ||
    run.landing ||
    run.final ||
    run.issues.some((it) => it.merged || it.resets?.length)
  )
    fail("init", "start with open issues. Use update to change run state.");
  const ctx = recorded(
    startRun({
      ...scope,
      repo: run.repo,
      startedAt: run.startedAt,
      workflowTag: "tackle",
      writePointer: false,
    }),
  );
  const launcher = launcherOf(runId);
  if (run.projectId !== undefined || launcher)
    recorded(
      recordTackleRound(
        {
          issueNum: 0,
          round: 0,
          kind: "meta",
          payload: { projectId: run.projectId, launcher },
        },
        ctx,
      ),
    );
  saveRun(ctx, run);
  recorded(mergeUpward(ctx));
}

function submit(ctx, data, state, kind, issueNum, payload) {
  const { run, issues } = state;
  const issue = issues.find((i) => i.meta.number === issueNum);
  if (!issue) fail(kind, `unknown issue #${issueNum}`);
  need(payload, kind, { round: "number" });
  const round = positive(payload.round, "round");
  const prior = issue.rounds[round - 1]?.[kind];
  if (prior) {
    if (!isDeepStrictEqual(prior, JSON.parse(scrubJson(payload))))
      fail(kind, `#${issueNum} round ${round} already recorded`);
    return false;
  }
  if (run.abort || issue.next === "abort" || issue.meta.merged)
    fail(kind, `#${issueNum} is stopped or merged`);
  const row = {
    issue_num: issueNum,
    round,
    kind,
    payload_json: JSON.stringify(payload),
  };
  load({ ...data, tackle_rounds: [...data.tackle_rounds, row] });
  if (kind === "handin" && !payload.blocked) {
    const { pr, branch, head } = payload;
    // The ledger attributes each PR to its first link. Blocked attempts have no PR.
    const priorLinks = issue.rounds.filter(
      (r) => !r.handin.blocked && r.handin.pr === pr,
    );
    linkTacklePr(ctx, data, {
      repo: run.repo,
      prNum: pr,
      issueNum,
      round: priorLinks.length + 1,
      branch,
      headSha: head,
      kind: "issue",
    });
    recorded(
      recordIssueSynopsis(
        {
          repo: run.repo,
          issueNum,
          title: issue.meta.title,
          problem: payload.problem,
          rootCause: payload.rootCause,
          solution: payload.solution,
          files: payload.files,
          tests: payload.tests,
          gate: payload.gate,
          source: "tackle",
        },
        ctx,
      ),
    );
  }
  recorded(recordTackleRound(row, ctx));
  return true;
}

const updates = {
  "merge-issue": ["pr", "url", "commit"],
  "reset-issue": ["round"],
  "abort-issue": ["reason"],
  "landing-json": [],
  "block-landing": [],
  "unblock-landing": [],
  "final-json": [],
  "noteworthy-json": [],
  json: [],
};

function updateRun(state, options, rows) {
  const { run, issues } = state;
  const action = Object.keys(updates).find((key) => key in options);
  if (
    !action ||
    Object.keys(options).length !== updates[action].length + 1 ||
    !updates[action].every((key) => key in options)
  )
    fail("update", "supply one update with all its required flags");
  const value = options[action];
  const next = structuredClone(run);
  if (action.endsWith("-issue")) {
    const n = positive(Number(value), "issue");
    const issue = issues.find((i) => i.meta.number === n);
    if (!issue) fail("update", `unknown issue #${n}`);
    const meta = next.issues.find((it) => it.number === n);
    if (action === "merge-issue") {
      const merged = {
        pr: Number(options.pr),
        url: options.url,
        commit: options.commit,
      };
      if (isDeepStrictEqual(merged, meta.merged)) return run;
      if (run.abort || issue.next !== "merge" || merged.pr !== issue.pr)
        fail("update", `#${n} needs a passing verdict on this PR before merge`);
      meta.merged = merged;
    } else if (action === "reset-issue") {
      const round = positive(Number(options.round), "round");
      if (meta.resets?.at(-1) === round) return run;
      if (issue.next !== "abort" || round !== issue.rounds.length)
        fail("update", `reset must name the last round of a stopped issue`);
      (meta.resets ??= []).push(round);
      next.abort = null;
    } else {
      next.abort = { issue: n, reason: options.reason };
    }
  } else if (action === "block-landing" || action === "unblock-landing") {
    if (!run.landing || run.final) fail("update", "no pending landing");
    if (action === "block-landing") next.landing.blocked = { reason: value };
    else delete next.landing.blocked;
  } else if (action === "json") {
    const patch = parseJson(value, "--json");
    need(patch, "--json");
    for (const [key, field] of Object.entries(patch)) {
      if (!["abort", "landing", "final", "noteworthy"].includes(key) || !field)
        fail("update", `invalid patch field "${key}"`);
      next[key] = field;
    }
  } else {
    const key = action.slice(0, -5);
    const field = parseJson(value, action);
    if (key === "noteworthy") {
      for (const item of [field].flat()) {
        if (!next.noteworthy.some((entry) => isDeepStrictEqual(entry, item)))
          next.noteworthy.push(item);
      }
    } else {
      need(field, key);
      next[key] = field;
    }
  }
  validate(next, rows);
  if (
    next.abort &&
    !run.abort &&
    !issues.some(
      (i) => i.meta.number === next.abort.issue && i.next === "abort",
    )
  )
    fail("update", "abort requires a stopped issue");
  if (run.final && !isDeepStrictEqual(next, run))
    fail("update", "run is final");
  if (run.landing) {
    const { blocked, ...approved } = run.landing;
    const { blocked: ignored, ...after } = next.landing;
    if (!isDeepStrictEqual(approved, after))
      fail("update", "cannot replace an approved landing");
    if (blocked && !next.landing.blocked && action !== "unblock-landing")
      next.landing.blocked = structuredClone(blocked);
  }
  if (
    next.final &&
    (!run.landing || run.landing.blocked || next.landing.blocked)
  )
    fail("update", "final requires an approved, unblocked landing");
  if (run.noteworthy.length && !next.noteworthy.length)
    fail("update", "cannot clear noteworthy entries");
  return next;
}

async function peekRunRepo(file) {
  const { DatabaseSync } = await import("node:sqlite");
  for (let attempt = 0; attempt < 3; attempt++) {
    let db;
    try {
      db = new DatabaseSync(file, { readOnly: true });
      db.exec("PRAGMA busy_timeout = 200");
      const tackle = db.prepare("SELECT repo FROM tackle_runs LIMIT 1").get();
      if (tackle?.repo) return { ok: true, repo: tackle.repo, hasTackle: true };
      const run = db.prepare("SELECT repo FROM runs LIMIT 1").get();
      return { ok: true, repo: run?.repo ?? null, hasTackle: false };
    } catch (error) {
      if (attempt < 2 && /busy|locked|no such table/i.test(error.message)) {
        await new Promise((r) => setTimeout(r, 25));
        continue;
      }
      return { ok: false, error };
    } finally {
      db?.close();
    }
  }
  return { ok: false };
}

async function queue(repo, runsDir) {
  const approved = [];
  const invalid = [];
  const dirs = existsSync(runsDir)
    ? readdirSync(runsDir, { withFileTypes: true })
    : [];
  for (const entry of dirs) {
    const runId = entry.name;
    const dir = join(runsDir, runId);
    const dbFile = join(dir, "run.sqlite");
    if (!entry.isDirectory() || !existsSync(dbFile)) continue;
    const probe = await peekRunRepo(dbFile);
    if (!probe.ok) continue;
    if (probe.repo && probe.repo.toLowerCase() !== repo.toLowerCase()) continue;
    try {
      const data = readTackle({ runId, runsDir });
      const row = data.tackle_runs[0];
      if (
        !row ||
        row.repo.toLowerCase() !== repo.toLowerCase() ||
        !row.landing_json ||
        JSON.parse(row.final_json)
      )
        continue;
      const { run } = load(data);
      if (run.landing) approved.push({ dir, run });
    } catch (error) {
      invalid.push({ runDir: dir, error: scrubText(error.message) });
    }
  }
  approved.sort(
    (x, y) =>
      Date.parse(x.run.landing.approvedAt) -
        Date.parse(y.run.landing.approvedAt) ||
      x.run.runId.localeCompare(y.run.runId),
  );
  const entries = approved.map(({ dir, run }) => ({
    runDir: dir,
    runId: run.runId,
    repo: run.repo,
    base: run.base,
    branch: run.branch,
    pr: run.landing.pr,
    url: run.landing.url,
    head: run.landing.head,
    approvedAt: run.landing.approvedAt,
    worktree: worktree(run, "land"),
    ...(run.landing.blocked && { blocked: run.landing.blocked.reason }),
  }));
  const [first] = entries;
  if (invalid.length) return { next: "fix-invalid", invalid, queue: entries };
  if (!first) return { next: "idle", queue: entries };
  if (first.blocked)
    return { next: "stopped", reason: first.blocked, ...first, queue: entries };
  return { next: "land", ...first, queue: entries };
}

async function withRunLock(runsDir, fn) {
  const { DatabaseSync } = await import("node:sqlite");
  mkdirSync(runsDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(runsDir, "_tackle-queue.sqlite"));
  let locked = false;
  try {
    db.exec(`PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS claims (
        repo TEXT COLLATE NOCASE PRIMARY KEY, holder TEXT NOT NULL, since TEXT NOT NULL
      );
      BEGIN IMMEDIATE;`);
    locked = true;
    const result = await fn();
    db.exec("COMMIT");
    locked = false;
    return result;
  } finally {
    if (locked) {
      try {
        db.exec("ROLLBACK");
      } catch {}
    }
    db.close();
  }
}

async function lock(command, runsDir, repo, id) {
  if (!id.trim()) fail(command, "expected a lander ID");
  const { DatabaseSync } = await import("node:sqlite");
  mkdirSync(runsDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(runsDir, "_tackle-queue.sqlite"));
  try {
    db.exec(`PRAGMA busy_timeout = 5000;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS claims (
        repo TEXT COLLATE NOCASE PRIMARY KEY, holder TEXT NOT NULL, since TEXT NOT NULL
      )`);
    const held = db
      .prepare("SELECT holder, since FROM claims WHERE repo = ?")
      .get(repo);
    if (held && held.holder !== id)
      fail(repo, `held by ${held.holder}, not ${id} (since ${held.since})`);
    let result;
    if (command === "claim") {
      if (!held)
        db.prepare("INSERT INTO claims VALUES (?, ?, ?)").run(
          repo,
          id,
          new Date().toISOString(),
        );
      result = { claimed: true, by: id, since: held?.since };
    } else {
      const { changes } = db
        .prepare("DELETE FROM claims WHERE repo = ? AND holder = ?")
        .run(repo, id);
      result = { released: changes === 1 };
    }
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}

const esc = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );

const short = (sha) => sha.slice(0, 7);
const a = (href, label) =>
  `<a href="${esc(href)}" target="_blank" rel="noopener">${label}</a>`;

function inline(text, repo) {
  return String(text)
    .split(/`([^`]+)`/)
    .map((part, i) => {
      if (i % 2) return `<code>${esc(part)}</code>`;
      return esc(part).replace(
        /(https?:\/\/[^\s<>"]+)|(^|[^\w&/])#(\d+)\b/g,
        (m, url, pre, num) => {
          if (url) {
            const trail = url.match(/[.,;:)]+$/)?.[0] ?? "";
            const clean = trail ? url.slice(0, -trail.length) : url;
            return a(clean.replace(/&amp;/g, "&"), clean) + trail;
          }
          return `${pre}${a(`https://github.com/${repo}/issues/${num}`, `#${num}`)}`;
        },
      );
    })
    .join("");
}

const prose = (text, repo) =>
  String(text)
    .split(/\n\s*\n/)
    .map((p) => `<p>${inline(p.trim(), repo).replace(/\n/g, "<br>")}</p>`)
    .join("");

const list = (items, repo, cls = "plain") =>
  items.length
    ? `<ul class="${cls}">${items.map((t) => `<li>${inline(t, repo)}</li>`).join("")}</ul>`
    : '<p class="muted">None recorded.</p>';

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

const STATE_CHIP = {
  merged: ["ok", "Merged"],
  verified: ["ok", "Verified"],
  verifying: ["accent", "Verifying"],
  "fixing-forward": ["warn", "Fixing forward"],
  stopped: ["bad", "Stopped"],
};

function stateChip(issue, run) {
  if (issue.state === "open") {
    if (run.abort) return chip("plain", "Not started");
    return chip("accent", issue.rounds.length ? "Rework" : "Fixing");
  }
  if (issue.state === "merged" && run.final)
    return chip("ok", `On ${esc(run.base)}`);
  if (run.abort?.issue === issue.meta.number) return chip("bad", "Stopped");
  const [cls, label] = STATE_CHIP[issue.state];
  return chip(cls, label);
}

const chip = (cls, label) => `<span class="chip ${cls}">${label}</span>`;

const finding = (f, repo) =>
  `<li>${chip(CATEGORY_CLASS[f.category], CATEGORIES[f.category])} <span>${inline(f.summary, repo)}${f.where ? ` <code>${esc(f.where)}</code>` : ""}</span></li>`;

function pips(issue, run) {
  const marks = {
    passed: ["pass", "✓"],
    failed: ["fail", "✕"],
    blocked: ["block", "!"],
    "awaiting-verdict": ["wait", "·"],
  };
  const used = issue.rounds.map((r) => {
    const [cls, glyph] = marks[r.result];
    return `<span class="pip ${cls}" title="Round ${r.round}: ${r.result.replace("-", " ")}">${glyph}</span>`;
  });
  const settled =
    issue.state === "merged" ||
    issue.state === "verified" ||
    issue.state === "stopped" ||
    run.abort;
  const live = issue.rounds.filter(
    (r) => r.round > Math.max(0, ...(issue.meta.resets ?? [])),
  ).length;
  const spare = settled ? 0 : Math.max(0, MAX_STRIKES - live);
  const empty = Array.from(
    { length: spare },
    () => '<span class="pip" title="Round not used"></span>',
  );
  return `<span class="pips" aria-label="${plural(issue.rounds.length, "round")}">${[...used, ...empty].join("")}</span>`;
}

const latestWork = (issue) =>
  [...issue.rounds].reverse().find((r) => !r.handin.blocked)?.handin;

function collectNoteworthy(run, issues) {
  const items = (run.noteworthy ?? []).map((n) => ({ ...n }));
  for (const issue of issues) {
    const work = latestWork(issue);
    for (const n of work?.noteworthy ?? [])
      items.push({ ...n, issue: issue.meta.number });
    const passing = issue.rounds.find((r) => r.result === "passed")?.review;
    for (const f of (passing?.findings ?? []).filter(
      (f) => f.category === "consider",
    ))
      items.push({
        kind: "deferred",
        text: `${f.summary}${f.where ? ` (\`${f.where}\`)` : ""}`,
        link: passing.reviewUrl,
        issue: issue.meta.number,
      });
  }
  return items;
}

function coverSlide(run, issues) {
  const merged = issues.filter((i) => i.state === "merged").length;
  const n = issues.length;
  let headline;
  let sub;
  if (run.final) {
    headline = `${plural(n, "issue")} resolved and merged to ${esc(run.base)}`;
    sub =
      "Every issue passed pstack verification, was approved by the reviewer account, and landed through one PR.";
  } else if (run.landing) {
    headline = `${plural(n, "issue")} verified and approved to land on ${esc(run.base)}`;
    sub = run.landing.blocked
      ? `The lander stopped on landing PR #${run.landing.pr}. ${inline(run.landing.blocked.reason, run.repo)}`
      : `Landing PR #${run.landing.pr} is approved and waits its turn in the lander's queue.`;
  } else if (run.abort) {
    headline = `Stopped at #${run.abort.issue}`;
    sub = `${inline(run.abort.reason, run.repo)}. ${merged} of ${n} issues reached the run branch. Nothing reached ${esc(run.base)}.`;
  } else {
    headline = `${merged} of ${n} issues merged so far`;
    sub = "The run is still in progress.";
  }
  const meta = [
    ["Repository", a(`https://github.com/${run.repo}`, esc(run.repo))],
    ["Run branch", `<code>${esc(run.branch)}</code>`],
    (run.final ?? run.landing) && [
      "Landing PR",
      a((run.final ?? run.landing).url, `#${(run.final ?? run.landing).pr}`),
    ],
    run.final && [
      `${esc(run.base)} commit`,
      a(
        `https://github.com/${run.repo}/commit/${run.final.commit}`,
        `<code>${short(run.final.commit)}</code>`,
      ),
    ],
    run.startedAt && ["Started", esc(run.startedAt)],
    run.final?.finishedAt && ["Finished", esc(run.final.finishedAt)],
  ].filter(Boolean);
  return `
    <p class="eyebrow">Tackle run <span class="sep">/</span> ${esc(run.runId)}</p>
    <h1>${headline}</h1>
    <p class="lede">${sub}</p>
    <ol class="sequence">${issues
      .map(
        (i) =>
          `<li><span class="num">#${i.meta.number}</span> <span class="seq-title">${esc(i.meta.title)}</span> ${stateChip(i, run)}</li>`,
      )
      .join("")}</ol>
    <dl class="meta">${meta.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("")}</dl>`;
}

function overviewSlide(run, issues) {
  const rows = issues
    .map((i, idx) => {
      const work = latestWork(i);
      const pr = i.meta.merged ?? (work && { pr: work.pr, url: work.url });
      return `<tr>
        <td class="num">${idx + 1}</td>
        <td>${a(i.meta.url, `#${i.meta.number}`)} ${esc(i.meta.title)}</td>
        <td>${stateChip(i, run)}</td>
        <td>${pips(i, run)}</td>
        <td>${pr ? a(pr.url, `#${pr.pr}`) : '<span class="muted">none</span>'}</td>
        <td>${i.meta.merged ? a(`https://github.com/${run.repo}/commit/${i.meta.merged.commit}`, `<code>${short(i.meta.merged.commit)}</code>`) : '<span class="muted">none</span>'}</td>
      </tr>`;
    })
    .join("");
  return `
    <p class="eyebrow">The sequence</p>
    <h2>Issues in the order they were resolved</h2>
    <div class="table-wrap"><table>
      <thead><tr><th>Order</th><th>Issue</th><th>Status</th><th>Verdicts</th><th>PR</th><th>Commit on run branch</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    <p class="legend"><span class="pip pass">✓</span> pass <span class="pip fail">✕</span> fail <span class="pip block">!</span> owner blocked <span class="pip wait">·</span> awaiting verdict <span class="pip"></span> round left. ${MAX_STRIKES} rounds without a passing verdict stop the run.</p>`;
}

function roundsBlock(issue, repo) {
  if (!issue.rounds.length) return '<p class="muted">No rounds yet.</p>';
  return issue.rounds
    .map((r) => {
      if (r.handin.blocked)
        return `<div class="round"><span class="rlabel">R${r.round}</span><div>${chip("warn", "Owner blocked")}${prose(r.handin.blocked.reason, repo)}</div></div>`;
      if (!r.review)
        return `<div class="round"><span class="rlabel">R${r.round}</span><div>${chip("accent", "Awaiting verdict")} <code>${short(r.handin.head)}</code></div></div>`;
      const v = chip(
        r.review.verdict === "FAIL" ? "bad" : "ok",
        esc(r.review.verdict),
      );
      const lanes = (r.review.lanes ?? [])
        .map(
          (l) =>
            `<span class="chip ${l.result === "pass" ? "ok" : "bad"}" title="${esc(l.note ?? "")}">${esc(l.name)}</span>`,
        )
        .join(" ");
      const findings = r.review.findings.map((f) => finding(f, repo)).join("");
      return `<div class="round"><span class="rlabel">R${r.round}</span><div>
        <p class="rhead">${v} <code>${short(r.review.head)}</code>${r.review.reviewUrl ? ` ${a(r.review.reviewUrl, "PR review")}` : ""}</p>
        ${lanes ? `<p class="chips">${lanes}</p>` : ""}
        ${prose(r.review.summary, repo)}
        ${findings ? `<ul class="findings">${findings}</ul>` : ""}
      </div></div>`;
    })
    .join("");
}

function issueSlide(issue, idx, total, run) {
  const repo = run.repo;
  const work = latestWork(issue);
  const pr = issue.meta.merged ?? (work && { pr: work.pr, url: work.url });
  const head = `
    <p class="eyebrow">Issue ${idx + 1} of ${total} <span class="sep">/</span> ${a(issue.meta.url, `#${issue.meta.number}`)}</p>
    <h2>${esc(issue.meta.title)}</h2>
    <p class="chips">${stateChip(issue, run)} ${pr ? chip("plain", `PR ${a(pr.url, `#${pr.pr}`)}`) : ""} ${
      issue.meta.merged
        ? chip(
            "plain",
            `commit ${a(`https://github.com/${repo}/commit/${issue.meta.merged.commit}`, short(issue.meta.merged.commit))}`,
          )
        : ""
    } ${pips(issue, run)}</p>`;
  if (!work) return `${head}<h3>Verdicts</h3>${roundsBlock(issue, repo)}`;
  const notes = (work.noteworthy ?? [])
    .map(
      (n) =>
        `<li>${chip("plain", KINDS[n.kind])} <span>${inline(n.text, repo)}${n.link ? ` ${a(n.link, "link")}` : ""}</span></li>`,
    )
    .join("");
  return `${head}
    <div class="cols-3">
      <div><h3>Problem</h3>${prose(work.problem, repo)}</div>
      <div><h3>Root cause</h3>${prose(work.rootCause, repo)}</div>
      <div><h3>Solution</h3>${prose(work.solution, repo)}</div>
    </div>
    <div class="cols-2">
      <div class="stack">
        <div><h3>Gate</h3><p><code>${short(work.head)}</code> ${inline(work.gate, repo)}</p></div>
        <div><h3>Tests added</h3>${list(work.tests, repo)}</div>
        <div><h3>Mutants tried</h3>${list(work.mutants, repo)}</div>
        <div><h3>Files changed</h3><p class="files">${work.files.map((f) => `<code>${esc(f)}</code>`).join(" ") || '<span class="muted">None recorded.</span>'}</p></div>
      </div>
      <div><h3>Verdicts</h3>${roundsBlock(issue, repo)}</div>
    </div>
    ${notes ? `<div><h3>Noted by the owner</h3><ul class="notes">${notes}</ul></div>` : ""}`;
}

function abortSlide(run, issues) {
  const stopped = issues.find((i) => i.meta.number === run.abort.issue);
  const lastReview = [...(stopped?.rounds ?? [])]
    .reverse()
    .find((r) => r.review)?.review;
  const open = (lastReview?.findings ?? []).filter(
    (f) => f.category === "act-on",
  );
  const merged = issues.filter((i) => i.state === "merged");
  const unstarted = issues.filter(
    (i) =>
      i.state === "open" &&
      !i.rounds.length &&
      i.meta.number !== run.abort.issue,
  );
  const work = stopped && latestWork(stopped);
  return `
    <p class="eyebrow">Needs you</p>
    <h2>Why the run stopped at #${run.abort.issue}</h2>
    <p class="lede">${inline(run.abort.reason, run.repo)}.</p>
    <div class="cols-2">
      <div><h3>Unresolved findings</h3>${
        open.length
          ? `<ul class="findings">${open.map((f) => finding(f, run.repo)).join("")}</ul>`
          : '<p class="muted">None. The owner stopped before a verdict.</p>'
      }</div>
      <div><h3>Where things stand</h3><ul class="plain">
        <li>Run branch <code>${esc(run.branch)}</code> holds ${merged.length ? merged.map((i) => `#${i.meta.number}`).join(", ") : "no merged issues"}. It is not merged to ${esc(run.base)}.</li>
        ${work ? `<li>PR ${a(work.url, `#${work.pr}`)} for #${run.abort.issue} is open with its verdicts. Its worktree is still on disk at <code>${esc(worktree(run, "owner", run.abort.issue))}</code>.</li>` : ""}
        <li>${unstarted.length ? `Not started: ${unstarted.map((i) => `#${i.meta.number}`).join(", ")}.` : "No later issues were waiting."}</li>
      </ul></div>
    </div>
    <div><h3>Your options</h3><ul class="plain">
      <li>Settle the open question or push a fix, then run <code>/tackle</code> again with the same issues. The run resumes with three fresh rounds for #${run.abort.issue}.</li>
      <li>Drop #${run.abort.issue} and run <code>/tackle</code> on the rest.</li>
      <li>Merge the run branch as it stands to land the issues already verified.</li>
    </ul></div>`;
}

function chainSlide(run, issues) {
  const items = collectNoteworthy(run, issues);
  const groups = Object.entries(KINDS)
    .map(([kind, label]) => {
      const mine = items.filter((n) => n.kind === kind);
      if (!mine.length) return "";
      return `<div class="group"><h3>${label}</h3><ul class="notes">${mine
        .map(
          (n) =>
            `<li>${n.issue ? chip("plain", `#${n.issue}`) : ""} <span>${inline(n.text, run.repo)}${n.link ? ` ${a(n.link, "link")}` : ""}</span></li>`,
        )
        .join("")}</ul></div>`;
    })
    .join("");
  return `
    <p class="eyebrow">Up the chain</p>
    <h2>What to pass on</h2>
    ${groups ? `<div class="groups">${groups}</div>` : '<p class="lede">Nothing to escalate. Every finding was fixed and no decision is waiting.</p>'}`;
}

const CSS = `
:root {
  --paper: #eef1f5;
  --sheet: #ffffff;
  --ink: #151a23;
  --muted: #576072;
  --rule: #d8dde6;
  --accent: #2846c4;
  --accent-soft: #e3e8fa;
  --ok: #19703f;
  --ok-soft: #ddf0e4;
  --bad: #b0281f;
  --bad-soft: #f7e0dd;
  --warn: #855600;
  --warn-soft: #f4ead2;
  --display: "Archivo", "Arial Narrow", Arial, sans-serif;
  --body: "IBM Plex Sans", "Segoe UI", system-ui, sans-serif;
  --mono: "IBM Plex Mono", ui-monospace, "Cascadia Mono", Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --paper: #0e1219; --sheet: #161b24; --ink: #e5e8ee; --muted: #99a2b4; --rule: #2a3141;
    --accent: #95a8ff; --accent-soft: #1e2650; --ok: #6cd39a; --ok-soft: #13301f;
    --bad: #ff9088; --bad-soft: #3b1816; --warn: #e6b85c; --warn-soft: #33280f;
    color-scheme: dark;
  }
}
:root[data-theme="dark"] {
  --paper: #0e1219; --sheet: #161b24; --ink: #e5e8ee; --muted: #99a2b4; --rule: #2a3141;
  --accent: #95a8ff; --accent-soft: #1e2650; --ok: #6cd39a; --ok-soft: #13301f;
  --bad: #ff9088; --bad-soft: #3b1816; --warn: #e6b85c; --warn-soft: #33280f;
  color-scheme: dark;
}
* { box-sizing: border-box; }
body {
  background: var(--paper); color: var(--ink); font: 400 15px/1.55 var(--body); margin: 0;
  padding-left: max(16px, env(safe-area-inset-left, 0px)); padding-right: max(16px, env(safe-area-inset-right, 0px));
}
a { color: var(--accent); text-underline-offset: 2px; }
a:focus-visible, button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
p { margin: 0; }
code { font: 500 0.88em/1.4 var(--mono); background: var(--paper); border: 1px solid var(--rule); border-radius: 3px; padding: 0 4px; overflow-wrap: anywhere; }
.bar { position: sticky; top: env(safe-area-inset-top, 0px); z-index: 2; background: var(--paper); border-bottom: 1px solid var(--rule); }
.bar-inner { max-width: 1040px; margin: 0 auto; padding-block: 10px; display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.bar-name { font: 700 14px/1.2 var(--display); letter-spacing: 0.02em; margin-right: auto; min-width: 0; overflow-wrap: anywhere; }
.bar-count { font: 500 12px/1 var(--mono); color: var(--muted); font-variant-numeric: tabular-nums; }
button { font: 600 13px/1 var(--body); color: var(--ink); background: var(--sheet); border: 1px solid var(--rule); border-radius: 3px; padding: 8px 12px; cursor: pointer; }
button:hover { border-color: var(--accent); color: var(--accent); }
.deck { max-width: 1040px; margin: 0 auto; padding-block: 24px 64px; display: grid; gap: 28px; }
.slide { position: relative; background: var(--sheet); border: 1px solid var(--rule); border-radius: 4px; padding: clamp(20px, 4vw, 48px); display: grid; gap: 22px; align-content: start; min-width: 0; scroll-margin-top: 64px; overflow-wrap: anywhere; }
.slide-no { position: absolute; top: clamp(20px, 4vw, 48px); right: clamp(20px, 4vw, 48px); font: 500 12px/1 var(--mono); color: var(--muted); font-variant-numeric: tabular-nums; }
.eyebrow { font: 500 12px/1.3 var(--mono); letter-spacing: 0.06em; text-transform: uppercase; color: var(--muted); padding-right: 64px; }
.eyebrow a { color: inherit; }
.sep { opacity: 0.5; padding: 0 4px; }
h1, h2 { font-family: var(--display); font-weight: 800; letter-spacing: -0.01em; text-wrap: balance; margin: 0; }
h1 { font-size: clamp(30px, 5.2vw, 54px); line-height: 1.04; }
h2 { font-size: clamp(24px, 3.4vw, 36px); line-height: 1.1; }
h3 { font: 600 12px/1.3 var(--body); letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted); margin: 0 0 8px; }
.lede { font-size: clamp(16px, 1.8vw, 19px); max-width: 62ch; color: var(--muted); }
.muted { color: var(--muted); }
.chips { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.chip { display: inline-flex; align-items: center; gap: 4px; font: 500 12px/1 var(--mono); padding: 5px 8px; border-radius: 3px; white-space: nowrap; flex: none; overflow-wrap: normal; }
.chip a { color: inherit; }
.chip.ok { background: var(--ok-soft); color: var(--ok); }
.chip.bad { background: var(--bad-soft); color: var(--bad); }
.chip.warn { background: var(--warn-soft); color: var(--warn); }
.chip.accent { background: var(--accent-soft); color: var(--accent); }
.chip.plain { border: 1px solid var(--rule); color: var(--muted); }
.pips { display: inline-flex; gap: 4px; vertical-align: middle; }
.pip { width: 18px; height: 18px; border: 1.5px solid var(--rule); border-radius: 2px; display: inline-grid; place-items: center; font: 700 11px/1 var(--mono); color: var(--sheet); vertical-align: middle; }
.pip.pass { background: var(--ok); border-color: var(--ok); }
.pip.fail { background: var(--bad); border-color: var(--bad); }
.pip.block { background: var(--warn); border-color: var(--warn); }
.pip.wait { border-color: var(--accent); border-style: dashed; color: var(--accent); }
.legend { font-size: 13px; color: var(--muted); display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.sequence { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; counter-reset: seq; }
.sequence li { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 10px; padding-block: 8px; border-top: 1px solid var(--rule); }
.num { font: 600 13px/1.4 var(--mono); color: var(--muted); font-variant-numeric: tabular-nums; }
.seq-title { font-weight: 500; min-width: 0; }
.meta { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 14px 24px; margin: 0; }
.meta dt { font: 600 11px/1.3 var(--body); letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted); }
.meta dd { margin: 2px 0 0; min-width: 0; overflow-wrap: anywhere; }
.table-wrap { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: 14px; font-variant-numeric: tabular-nums; }
th { text-align: left; font: 600 11px/1.3 var(--body); letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted); padding: 0 12px 10px 0; white-space: nowrap; }
td { padding: 12px 12px 12px 0; border-top: 1px solid var(--rule); vertical-align: middle; }
.cols-3 { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 22px 32px; }
.cols-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 22px 32px; }
.cols-3 > *, .cols-2 > * { min-width: 0; }
.cols-3 p + p, .round p + p { margin-top: 8px; }
.stack { display: grid; gap: 18px; align-content: start; }
ul.plain { margin: 0; padding-left: 1.1em; display: grid; gap: 6px; }
.files { display: flex; flex-wrap: wrap; gap: 6px; }
.round { display: grid; grid-template-columns: auto 1fr; gap: 4px 12px; padding-block: 12px; border-top: 1px solid var(--rule); }
.round > div { min-width: 0; display: grid; gap: 8px; }
.rlabel { font: 700 13px/1.6 var(--mono); color: var(--muted); }
.rhead { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.findings, .notes { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
.findings li, .notes li { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.findings li > span, .notes li > span { min-width: 0; }
.groups { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 26px 36px; }
.group { min-width: 0; }
body.presenting .deck { max-width: 1180px; padding-block: 16px; }
body.presenting .slide { min-height: calc(100dvh - 90px); font-size: 17px; }
@media (max-width: 480px) { .slide-no { display: none; } .eyebrow { padding-right: 0; } }
@media (prefers-reduced-motion: no-preference) { html { scroll-behavior: smooth; } }
`;

const SCRIPT = `
(() => {
  const slides = [...document.querySelectorAll('.slide')];
  const toggle = document.getElementById('present');
  const prev = document.getElementById('prev');
  const next = document.getElementById('next');
  const count = document.getElementById('count');
  let at = 0;
  let presenting = false;
  const show = () => {
    slides.forEach((s, j) => { s.hidden = presenting && j !== at; });
    prev.hidden = next.hidden = !presenting;
    count.textContent = presenting ? (at + 1) + ' / ' + slides.length : slides.length + ' slides';
    toggle.textContent = presenting ? 'Exit' : 'Present';
    toggle.setAttribute('aria-pressed', String(presenting));
    document.body.classList.toggle('presenting', presenting);
    if (presenting) window.scrollTo(0, 0);
  };
  const go = (to) => { at = Math.max(0, Math.min(slides.length - 1, to)); show(); };
  const leave = () => { presenting = false; show(); slides[at].scrollIntoView({ block: 'start' }); };
  toggle.addEventListener('click', () => {
    if (presenting) return leave();
    const visible = slides.findIndex((s) => s.getBoundingClientRect().bottom > 90);
    at = visible < 0 ? 0 : visible;
    presenting = true;
    show();
  });
  prev.addEventListener('click', () => go(at - 1));
  next.addEventListener('click', () => go(at + 1));
  document.addEventListener('keydown', (e) => {
    if (!presenting || e.altKey || e.ctrlKey || e.metaKey) return;
    const keys = { ArrowRight: at + 1, PageDown: at + 1, ' ': at + 1, ArrowLeft: at - 1, PageUp: at - 1, Home: 0, End: slides.length - 1 };
    if (e.key === 'Escape') return leave();
    if (e.key in keys) { e.preventDefault(); go(keys[e.key]); }
  });
  show();
})();
`;

function render({ run, issues }, standalone) {
  const name = run.repo.split("/").pop();
  const nums = issues.map((i) => `#${i.meta.number}`);
  const title = `${name} issues ${nums.length <= 3 ? nums.join(" ") : `${nums[0]} to ${nums.at(-1)}`}`;
  const shown = issues.filter((i) => i.rounds.length || i.meta.merged);
  const slides = [
    coverSlide(run, issues),
    overviewSlide(run, issues),
    ...shown.map((i) => issueSlide(i, issues.indexOf(i), issues.length, run)),
    run.abort && abortSlide(run, issues),
    chainSlide(run, issues),
  ].filter(Boolean);
  const total = String(slides.length).padStart(2, "0");
  const head = `<title>${esc(title)}</title>
<meta name="claude:viewport-fit-sides" content="cover">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Archivo:wght@600;700;800&family=IBM+Plex+Mono:wght@400;500;600;700&family=IBM+Plex+Sans:wght@400;500;600&display=swap">
<style>${CSS}</style>`;
  const body = `<header class="bar"><div class="bar-inner">
  <span class="bar-name">Tackle <span class="sep">/</span> ${esc(run.repo)}</span>
  <span class="bar-count" id="count">${slides.length} slides</span>
  <button type="button" id="prev" hidden aria-label="Previous slide">Prev</button>
  <button type="button" id="next" hidden aria-label="Next slide">Next</button>
  <button type="button" id="present" aria-pressed="false">Present</button>
</div></header>
<main class="deck">
${slides.map((s, i) => `<section class="slide" id="slide-${i + 1}"><span class="slide-no">${String(i + 1).padStart(2, "0")} / ${total}</span>${s}</section>`).join("\n")}
</main>
<script>${SCRIPT}</script>`;
  if (!standalone) return `${head}\n${body}\n`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
${head}
</head>
<body>
${body}
</body>
</html>
`;
}

const commands = {
  init: ["run", "json", "file", "harness", "session"],
  handin: ["run", "issue", "json", "file"],
  review: ["run", "issue", "json", "file"],
  update: ["run", ...Object.keys(updates), ...Object.values(updates).flat()],
  status: [],
  render: ["standalone", "out"],
  queue: [],
  claim: [],
  release: [],
};

function usage() {
  console.error(`usage: tackle.mjs <command> [--runs-dir <dir>]
  init --run <id> [--harness <id>] [--session <id>] [--file <file> | --json <json> | stdin]
  handin|review --run <id> --issue <n> [--file <file> | --json <json> | stdin]
  update --run <id> --merge-issue <n> --pr <pr> --url <url> --commit <sha>
                    | --reset-issue <n> --round <k> | --abort-issue <n> --reason <text>
                    | --landing-json <json> | --block-landing <reason> | --unblock-landing
                    | --final-json <json> | --noteworthy-json <json> | --json <patch>
  status <run-id-or-dir>
  render <run-id-or-dir> [--standalone] [--out <file>]
  queue <owner/name>
  claim|release <owner/name> <lander-id>`);
  process.exitCode = 2;
}

function scopeFor(target, runsDir) {
  if (
    isAbsolute(target) ||
    /[\\/]/.test(target) ||
    existsSync(join(target, "run.sqlite"))
  ) {
    const dir = resolve(target);
    if (
      !existsSync(join(dir, "run.sqlite")) &&
      existsSync(join(dir, "run.json"))
    )
      fail(
        dir,
        "legacy JSON runs are retired. Use init --run <id> and submit rounds to the Run DB.",
      );
    return { runId: basename(dir), runsDir: dirname(dir) };
  }
  const current = resolveCurrentRun({ runId: target, runsDir });
  return { runId: current.runId, runsDir: current.runsDir };
}

async function main([command, ...args]) {
  if (!Object.hasOwn(commands, command)) return usage();
  if (!sqliteAvailable()) {
    process.exitCode = 1;
    return;
  }
  const names = commands[command];
  const options = Object.fromEntries(
    ["runs-dir", ...names].map((key) => [
      key,
      {
        type: ["standalone", "unblock-landing"].includes(key)
          ? "boolean"
          : "string",
      },
    ]),
  );
  const { values, positionals } = parseArgs({
    args,
    options,
    allowPositionals: true,
  });
  const { "runs-dir": root, run: runId, ...flags } = values;
  const [target, lander] = positionals;
  if (names.includes("run")) {
    if (
      !runId ||
      positionals.length ||
      (names.includes("issue") && !flags.issue)
    )
      return usage();
    const current = resolveCurrentRun({ runId, runsDir: root });
    const scope = { runId, runsDir: current.runsDir };
    const payload = ["init", "handin", "review"].includes(command)
      ? input(flags)
      : undefined;
    const runOp = () => {
      const data = readTackle(scope);
      if (command === "init") {
        init(scope, data, payload);
        return;
      }
      const state = load(data);
      const ctx = {
        ...current,
        agentId: current.agentId ?? data.runs[0]?.root_agent_id,
      };
      let wrote = false;
      if (command === "update") {
        const run = updateRun(state, flags, data.tackle_rounds);
        if (run.landing && !state.run.landing) {
          linkTacklePr(ctx, data, {
            repo: run.repo,
            prNum: run.landing.pr,
            kind: "landing",
            headSha: run.landing.head,
            branch: run.branch,
            round: 1,
          });
          wrote = true;
        }
        if (!isDeepStrictEqual(run, state.run)) {
          recordTransitions(ctx, state.run, run, data);
          saveRun(ctx, run, data.tackle_runs[0]);
          wrote = true;
        }
      } else {
        wrote = submit(
          ctx,
          data,
          state,
          command,
          positive(Number(flags.issue), "issue"),
          payload,
        );
      }
      if (wrote) recorded(mergeUpward(ctx));
    };
    if (command === "init") {
      if (flags.harness && !getAdapter(flags.harness))
        fail("init", `unknown harness "${flags.harness}"`);
      // Validate before creating runsDir so rejected specs leave no directory behind.
      const pre = readTackle(scope);
      if (!pre.tackle_runs.length) {
        need(payload, "init");
        const candidate = { runId, ...payload };
        if (candidate.runId !== runId)
          fail("init", "runId does not match --run");
        validate(candidate);
        if (
          candidate.abort ||
          candidate.landing ||
          candidate.final ||
          candidate.issues.some((it) => it.merged || it.resets?.length)
        )
          fail(
            "init",
            "start with open issues. Use update to change run state.",
          );
      }
    }
    await withRunLock(current.runsDir, runOp);
    const state = load(readTackle(scope));
    // Each transition before the landing comes from the lead, so a run that
    // missed it at init catches up. A lander can be any session.
    if (command !== "handin" && !state.run.landing) {
      const { harness, session: sessionId } = flags;
      let known = false;
      try {
        known = identifyLead(scope, { harness, sessionId });
      } catch (error) {
        console.error(`tackle: ${scrubText(error.message)}`);
      }
      if (!known && command === "init")
        console.error(
          "tackle: lead session unknown, so its usage will be missing. Rerun init with --harness <id> --session <id>.",
        );
    }
    // Owners hand in from sandboxes that cannot write the lead's leaf.
    if (command !== "handin")
      await captureRun(scope, {
        syncPrs: command !== "init",
        final: state.run.final,
      });
    return status(state);
  }
  const locking = command === "claim" || command === "release";
  if (!target || positionals.length !== (locking ? 2 : 1)) return usage();
  if (locking || command === "queue") {
    checkRepo(target);
    const runsDir = resolve(
      dirname(dirname(runDbPath("_tackle-queue", { runsDir: root }))),
    );
    return locking
      ? lock(command, runsDir, target, lander)
      : await queue(target, runsDir);
  }
  const scope = scopeFor(target, root);
  const state = load(readTackle(scope));
  if (command === "status") return status(state);
  const dir = dirname(runDbPath(scope.runId, scope));
  const out = resolve(flags.out ?? join(dir, "presentation.html"));
  writeFileSync(out, render(state, flags.standalone));
  return out;
}

try {
  const result = await main(process.argv.slice(2));
  if (result !== undefined)
    console.log(
      typeof result === "string" ? result : JSON.stringify(result, null, 2),
    );
} catch (error) {
  console.error(
    `tackle ${process.argv[2]} refused: ${scrubText(error.message)}`,
  );
  process.exitCode = error.code?.startsWith("ERR_PARSE_ARGS") ? 2 : 1;
}
