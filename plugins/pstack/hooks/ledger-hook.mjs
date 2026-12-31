import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Probe first. The standalone ledger CLI warns if SQLite is unavailable,
// whereas a hook must leave both of the harness's output streams alone.
export async function withLedger(action, env = process.env) {
  if (env.PSTACK_LEDGER === "off") return;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    if (typeof DatabaseSync !== "function") return;
    const ledger = await import("../skills/poteto-mode/scripts/ledger.mjs");
    return await action(ledger);
  } catch {
    // A failed telemetry write must never change the hook or launch result.
  }
}

export function currentRun(ledger, { env = process.env, cwd } = {}) {
  const run = ledger.resolveCurrentRun({ cwd, env });
  if (!run) return;
  if (env.PSTACK_RUN === run.runId && env.PSTACK_PARENT_ID)
    run.parentId = env.PSTACK_PARENT_ID;
  if (!run.agentId) {
    const root = ledger.readRun(run).runs[0];
    run.agentId = root?.root_agent_id;
    run.repo ??= root?.repo;
  }
  run.runsDir = resolve(run.runsDir);
  return run;
}

export function launchAgent(
  { cwd, env = process.env, session, parent },
  agent,
) {
  return withLedger((ledger) => {
    let run = parent ?? currentRun(ledger, { cwd, env });
    if (
      !run &&
      session &&
      ["grok", "kimi", "dsh", "freehand", "prime"].includes(session)
    ) {
      run = startSession(ledger, { cwd, env, harness: session });
    }
    if (!run?.agentId || agent.agentId === run.agentId) return;
    const child = ledger.recordAgentStarted(
      {
        host: hostname(),
        parentId: run.agentId,
        ...agent,
      },
      { ...run, cwd },
    );
    if (!child) return;
    return {
      v: 1,
      runId: run.runId,
      agentId: child.agent_id,
      parentId: run.agentId,
      runsDir: run.runsDir,
      repo: run.repo,
      host: child.host,
    };
  }, env);
}

// pruneIdleRuns only accepts untagged runs. Limit this pass to the exact
// layout of an idle, pointer-free session, including SQLite's side files.
function pruneSessions(ledger, runsDir, activeId) {
  const cutoff = Date.now() - 7 * 86400000;
  for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
    const runId = entry.name;
    if (!entry.isDirectory() || runId === activeId) continue;
    const dir = join(runsDir, runId);
    try {
      const root = ledger.runDbPath(runId, { runsDir });
      const stat = lstatSync(root);
      if (!stat.isFile() || stat.mtimeMs >= cutoff) continue;
      const files = readdirSync(dir, { withFileTypes: true });
      if (
        !files.every((f) =>
          f.isDirectory()
            ? f.name === "leaves"
            : f.isFile() && /^run\.sqlite(?:-wal|-shm)?$/.test(f.name),
        )
      )
        continue;
      const leaves = readdirSync(join(dir, "leaves"), { withFileTypes: true });
      if (leaves.filter((f) => f.name.endsWith(".sqlite")).length !== 1)
        continue;
      const { runs, agents, ...events } = ledger.readRun({ runId, runsDir });
      const run = runs[0];
      if (
        runs.length !== 1 ||
        run.run_id !== runId ||
        run.workflow_tags !== '["session-only"]' ||
        agents.length !== 1 ||
        agents[0].agent_id !== run.root_agent_id ||
        Object.values(events).some((rows) => rows.length)
      )
        continue;
      const db = run.root_agent_id + ".sqlite";
      if (
        !leaves.every(
          (f) => f.isFile() && [db, db + "-wal", db + "-shm"].includes(f.name),
        )
      )
        continue;
      if (
        [
          run.updated_at,
          run.started_at,
          agents[0].updated_at,
          agents[0].started_at,
          run.ended_at,
          agents[0].finished_at,
        ].every((ts) => ts == null || Date.parse(ts) < cutoff)
      )
        rmSync(dir, { recursive: true });
    } catch {
      // Keep unreadable, changing or unrecognized runs.
    }
  }
}

function startSession(
  ledger,
  {
    harness,
    cwd = process.cwd(),
    env = process.env,
    sessionId,
    transcriptPath,
  },
) {
  let run = currentRun(ledger, { cwd, env });
  if (!run?.agentId) {
    const runsDir =
      run?.runsDir ??
      env.PSTACK_RUNS_DIR ??
      join(env.HOME || homedir(), ".agents", "pstack", "runs");
    // Plain chats have no controller to drain a worktree drop-box.
    mkdirSync(runsDir, { recursive: true, mode: 0o700 });
    accessSync(runsDir, constants.W_OK);
    run = ledger.startRun({
      runId: run?.runId,
      harness,
      worktree: cwd,
      runsDir,
      workflowTag: "session-only",
      writePointer: false,
    });
    if (!run) return;
    pruneSessions(ledger, run.runsDir, run.runId);
    if (!sessionId && !transcriptPath) return { ...run, cwd };
  }
  ledger.recordAgentStarted(
    { harness, sessionId, transcriptPath, host: hostname(), worktree: cwd },
    { ...run, cwd },
  );
  return { ...run, cwd };
}

function recordFailure(
  ledger,
  run,
  {
    harness,
    hookEvent = "SessionStart",
    hookName,
    exitCode = 1,
    durationMs,
    stderrPreview,
  },
) {
  if (run)
    ledger.recordHookEvent(
      {
        harness,
        hookEvent,
        hookName,
        status: "fail",
        exitCode,
        durationMs,
        stderrPreview,
        ts: new Date().toISOString(),
      },
      run,
    );
}

// OpenCode and OMP invoke their context hook once per turn. Keep the run
// with the session and preserve OMP's synchronous callback contract.
export function sessionHook(harness) {
  const sessions = new Map();
  return (options, callback) => {
    const started = Date.now();
    let { sessionId, transcriptPath } = options;
    try {
      sessionId ??= options.sessionManager?.getSessionId?.();
      transcriptPath ??= options.sessionManager?.getSessionFile?.();
    } catch {
      // The host can invalidate a session manager while replacing a session.
    }
    if (!sessions.has(sessionId)) {
      sessions.set(
        sessionId,
        withLedger((ledger) =>
          startSession(ledger, {
            harness,
            cwd: options.cwd,
            sessionId,
            transcriptPath,
          }),
        ),
      );
    }
    const run = sessions.get(sessionId);
    const failure = (error) =>
      withLedger(async (ledger) =>
        recordFailure(ledger, await run, {
          ...options,
          harness,
          durationMs: Date.now() - started,
          exitCode: Number.isInteger(error?.exitCode) ? error.exitCode : 1,
          stderrPreview: String(error?.stderr || error?.message || error),
        }),
      );
    try {
      const result = callback();
      if (result?.then)
        return result.then(async (value) => {
          await run;
          return value;
        }, failure);
      return result;
    } catch (error) {
      void failure(error);
    }
  };
}

function sessionInput() {
  if (process.stdin.isTTY) return {};
  try {
    const buffer = Buffer.alloc(65536);
    const length = readSync(0, buffer, 0, buffer.length);
    return JSON.parse(buffer.toString("utf8", 0, length)) ?? {};
  } catch {
    return {};
  }
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url
) {
  const [harness, hookName, code, elapsed] = process.argv.slice(2);
  const stderrPreview = process.env.PSTACK_HOOK_STDERR;
  delete process.env.PSTACK_HOOK_STDERR;
  void withLedger((ledger) => {
    const input = sessionInput();
    const run = startSession(ledger, {
      harness,
      cwd: input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd(),
      sessionId: input.session_id ?? input.sessionId,
      transcriptPath: input.transcript_path ?? input.transcriptPath,
    });
    if (Number(code))
      recordFailure(ledger, run, {
        harness,
        hookName,
        exitCode: Number(code),
        durationMs: Number(elapsed),
        stderrPreview,
      });
  });
}
