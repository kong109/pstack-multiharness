#!/usr/bin/env node
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkpointDb,
  record,
  recoverRunFromLeaves,
  runDbPath,
  startRun,
} from "../../../plugins/pstack/skills/poteto-mode/scripts/ledger.mjs";

const runsDir = mkdtempSync(join(tmpdir(), "pstack-sample-"));
const destination = resolve(process.argv[2] ?? dirname(fileURLToPath(import.meta.url)));
const runId = "sample";
const repo = "demo/atlas";
const time = (minute) => new Date(Date.UTC(2026, 10, 5, 12, minute)).toISOString();
const agents = [
  ["root", null, "root", "coordinators", "claude", "opus", "high", 100, 20, 30, 10],
  ["local", "root", "lane", "feature, refactoring", "codex", "gpt", "high", 200, 40, 60, 0],
  ["remote", "root", "lane", "coordinators", "claude", "sonnet", "high", 300, 60, 90, 30],
  ["pane", "remote", "pane", "bug-fix", "codex", "gpt", "medium", 400, 80, 120, 0],
  ["native-a", "pane", "native", "review", "agy", "gemini", "high", 500, 100, 150, null],
  ["native-b", "pane", "native", "review", "claude", "sonnet", "low", 600, 120, 180, 60],
];

function add(agentId, minute, kind, fields) {
  record(kind, { ts: time(minute), updatedAt: time(minute), ...fields }, { runId, agentId, repo, runsDir });
}

try {
  startRun({
    runId,
    repo,
    rootAgentId: "root",
    host: "controller",
    workflowTag: "tackle",
    worktree: "/work/atlas",
    writePointer: false,
    runsDir,
    startedAt: time(0),
    updatedAt: time(0),
  });
  for (const [
    i,
    [agentId, parentId, kind, role, harness, model, effort, input, output, cacheRead, cacheWrite],
  ] of agents.entries()) {
    add(agentId, i + 1, "agent.started", {
      parentId,
      kind,
      role,
      harness,
      model,
      effort,
      coordinates: ["root", "remote", "pane"].includes(agentId),
      requestedHarness: harness,
      requestedModel: model,
      requestedEffort: effort,
      sheetModel: model,
      sheetEffort: effort,
      host: i < 2 ? "controller" : "build-host",
      lane: kind === "lane" ? agentId : null,
      issueNum: i ? 42 : null,
      sessionId: "session-" + agentId,
      transcriptPath: "/traces/" + agentId + ".jsonl",
    });
    add(agentId, 20 + i, "usage.bucket", {
      hour: time(0),
      calls: 2,
      model,
      effort,
      input,
      output,
      cacheRead,
      cacheWrite,
      source: harness,
    });
  }
  add("root", 1, "tackle.run", { repo, baseBranch: "main", runBranch: "run/atlas", issues: [42] });
  add("root", 2, "decision", {
    phase: "start",
    decision: "Split the work",
    why: "The parser and fixture can change independently.",
    evidence: "Issue 42",
    result: "Two lanes started",
  });
  add("local", 3, "lane.status", { handle: "local", host: "controller", kind: "START", detail: "Issue 42" });
  add("remote", 4, "lane.status", { handle: "remote", host: "build-host", kind: "START", detail: "Check the parser" });
  add("local", 7, "tool.call", {
    callId: "read",
    toolName: "read",
    targetSummary: "src/parse.js",
    status: "pass",
    exitCode: 0,
    durationMs: 32,
    transcriptPath: "/traces/local.jsonl",
    transcriptRef: "message-11",
  });
  add("pane", 8, "tool.call", {
    callId: "test",
    toolName: "shell",
    targetSummary: "node --test",
    status: "fail",
    exitCode: 1,
    durationMs: 902,
    errorPreview: "Empty input failed",
    transcriptPath: "/traces/pane.jsonl",
    transcriptRef: "line:21",
  });
  add("pane", 8, "error", {
    errorId: "empty",
    category: "test",
    messagePreview: "Expected an empty list",
    toolCallId: "test",
    transcriptPath: "/traces/pane.jsonl",
    transcriptRef: "line:21",
  });
  add("pane", 9, "hook.event", {
    eventId: "hook",
    harness: "codex",
    hookEvent: "Stop",
    hookName: "check",
    status: "fail",
    exitCode: 1,
    durationMs: 20,
    stderrPreview: "No test summary",
  });
  add("pane", 10, "decision", {
    phase: "fix",
    decision: "Handle empty input",
    why: "The parser read past the end.",
    evidence: "test/empty.js",
    result: "The regression test passed",
  });
  add("local", 11, "issue.synopsis", {
    issueNum: 42,
    title: "Parse an empty list",
    problem: "Empty input fails.",
    rootCause: "The parser reads the first item without checking its length.",
    solution: "Check the length before reading.",
    files: ["src/parse.js"],
    tests: ["test/empty.js"],
    gate: "passed",
    source: "handin",
  });
  add("local", 12, "tackle.round", { issueNum: 42, round: 1, kind: "handin", payload: { pr: 81, head: "abc1234" } });
  add("local", 12, "pr.linked", {
    prNum: 81,
    issueNum: 42,
    writerAgentId: "local",
    coordinatorAgentId: "root",
    round: 1,
    branch: "fix/empty",
    headSha: "abc1234",
  });
  add("pane", 15, "pr.linked", {
    prNum: 81,
    issueNum: 42,
    writerAgentId: "pane",
    coordinatorAgentId: "remote",
    round: 2,
    kind: "fix",
    branch: "fix/empty",
    headSha: "def5678",
  });
  add("pane", 15, "tackle.round", { issueNum: 42, round: 2, kind: "fix", payload: { pr: 81, head: "def5678" } });
  add("root", 19, "pr.outcome", {
    prNum: 81,
    title: "Check empty input",
    state: "MERGED",
    openedAt: time(12),
    mergedAt: time(18),
    gateFailed: true,
    flakyFailed: true,
    failureCauses: ["flaky"],
    timeline: [
      { ts: time(13), kind: "gate", status: "failed", flaky: true },
      { ts: time(16), kind: "gate", status: "passed" },
      { ts: time(18), kind: "merge", status: "merged" },
    ],
  });
  add("pane", 26, "ingest.cursor", { transcriptPath: "/traces/pane.jsonl", byteOffset: 640, lastMessageId: "message-41" });
  for (const [i, [agentId]] of agents.entries())
    add(agentId, 40 - i, "agent.finished", { outcome: "done", verdict: "PASS" });
  recoverRunFromLeaves({ runId, runsDir });
  add("root", 41, "sync.watermark", { host: "build-host", status: "ok", lastSyncAt: time(41) });
  const db = new DatabaseSync(runDbPath(runId, { runsDir }));
  const out = runDbPath(runId, { runsDir: destination });
  mkdirSync(dirname(out), { recursive: true });
  const temp = out + "." + process.pid;
  try {
    checkpointDb(db);
    db.prepare("VACUUM INTO ?").run(temp);
    renameSync(temp, out);
  } finally {
    db.close();
    rmSync(temp, { force: true });
  }
} finally {
  rmSync(runsDir, { recursive: true, force: true });
}
