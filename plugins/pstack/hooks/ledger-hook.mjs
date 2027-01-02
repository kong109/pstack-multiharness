import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const HOOKLESS = new Set(["grok", "kimi", "dsh", "freehand", "prime"]);
const SESSION_DISCOVERY_MS = 24 * 3600 * 1000;
const SESSION_ENV = {
  claude: "CLAUDE_CODE_SESSION_ID",
  codex: "CODEX_THREAD_ID",
};
let SqliteDatabase;

function validId(value) {
  return (
    typeof value === "string" &&
    /^[\w.-]+$/.test(value) &&
    value !== "." &&
    value !== ".."
  );
}

function canonicalPath(dir) {
  if (!dir) return null;
  try {
    return realpathSync(resolve(dir));
  } catch {
    return resolve(dir);
  }
}

function worktreeKey(cwd) {
  if (!cwd) return null;
  const resolved = canonicalPath(cwd);
  const git = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: resolved,
    encoding: "utf8",
  });
  if (git.status === 0 && git.stdout.trim())
    return canonicalPath(git.stdout.trim());
  return resolved;
}

function defaultRunsDir(env = process.env) {
  return (
    env.PSTACK_RUNS_DIR ||
    join(env.HOME || homedir(), ".agents", "pstack", "runs")
  );
}

function sameWorktree(stored, target) {
  if (!stored || !target) return false;
  const canon = canonicalPath(stored);
  if (canon === target) return true;
  if (!canon.startsWith(target + sep) && !target.startsWith(canon + sep))
    return false;
  return worktreeKey(canon) === target;
}

// The session that runs this command, if its harness exports one. A harness
// launched from another inherits that one's variable, so two are ambiguous
// unless the caller names its harness.
export function callerSession(env, harness) {
  const found = Object.entries(SESSION_ENV).filter(
    ([id, key]) => env[key] && (!harness || id === harness),
  );
  if (found.length !== 1) return null;
  const [id, key] = found[0];
  return { harness: id, sessionId: env[key] };
}

function findActiveSessionRun(
  runsDir,
  { cwd, harness, sessionId, byWorktree = false } = {},
) {
  if (!SqliteDatabase || !runsDir || !existsSync(runsDir)) return null;
  const targetWorktree = byWorktree && cwd ? worktreeKey(cwd) : null;
  if (!sessionId && !targetWorktree) return null;
  const cutoff = Date.now() - SESSION_DISCOVERY_MS;
  let entries;
  try {
    entries = readdirSync(runsDir, { withFileTypes: true });
  } catch {
    return null;
  }
  let bestSession = null;
  let bestWorktree = null;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const runId = entry.name;
    const file = join(runsDir, runId, "run.sqlite");
    let stat;
    try {
      stat = lstatSync(file);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    let db;
    try {
      const uri = pathToFileURL(file).href + "?mode=ro";
      try {
        db = new SqliteDatabase(uri, { readOnly: true });
        db.exec("PRAGMA busy_timeout = 1000; PRAGMA user_version");
      } catch {
        db?.close();
        db = new SqliteDatabase(uri + "&immutable=1", { readOnly: true });
        db.exec("PRAGMA user_version");
      }
      const row = db
        .prepare(
          `SELECT r.run_id, r.root_agent_id, r.repo, r.host, r.status,
                  r.ended_at, r.updated_at, r.workflow_tags, a.actual_harness, a.session_id,
                  a.worktree, a.finished_at, a.updated_at AS agent_updated_at
           FROM runs r
           JOIN agents a ON a.agent_id = r.root_agent_id
           WHERE r.run_id = ?`,
        )
        .get(runId);
      if (
        !row ||
        row.status !== "active" ||
        row.ended_at != null ||
        row.finished_at != null
      ) {
        continue;
      }
      const stamp = Math.max(
        Date.parse(row.updated_at) || 0,
        Date.parse(row.agent_updated_at) || 0,
      );
      const candidate = {
        v: 1,
        runId: row.run_id,
        agentId: row.root_agent_id,
        parentId: null,
        repo: row.repo,
        host: row.host,
        runsDir: resolve(runsDir),
      };
      const sameHarness =
        !harness || !row.actual_harness || row.actual_harness === harness;
      if (sessionId && row.session_id === sessionId && sameHarness) {
        // A tackle lead also has a plain session run. Its panes work for tackle.
        const tackle = /"tackle"/.test(row.workflow_tags) ? 1 : 0;
        if (
          !bestSession ||
          tackle > bestSession.tackle ||
          (tackle === bestSession.tackle && stamp > bestSession.stamp)
        ) {
          bestSession = { run: candidate, stamp, tackle };
        }
      }
      if (
        targetWorktree &&
        stamp >= cutoff &&
        sameWorktree(row.worktree, targetWorktree)
      ) {
        const exactHarness = harness && row.actual_harness === harness ? 1 : 0;
        if (
          !bestWorktree ||
          exactHarness > bestWorktree.exactHarness ||
          (exactHarness === bestWorktree.exactHarness &&
            stamp > bestWorktree.stamp)
        ) {
          bestWorktree = { run: candidate, stamp, exactHarness };
        }
      }
    } catch {
      // Skip unreadable, foreign or concurrently removed runs.
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
  return bestSession?.run ?? bestWorktree?.run ?? null;
}

// Probe first. The standalone ledger CLI warns if SQLite is unavailable,
// whereas a hook must leave both of the harness's output streams alone.
export async function withLedger(action, env = process.env) {
  if (env.PSTACK_LEDGER === "off") return;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    if (typeof DatabaseSync !== "function") return;
    SqliteDatabase = DatabaseSync;
    const ledger = await import("../skills/poteto-mode/scripts/ledger.mjs");
    return await action(ledger);
  } catch {
    // A failed telemetry write must never change the hook or launch result.
  }
}

export function currentRun(
  ledger,
  {
    env = process.env,
    cwd = process.cwd(),
    harness,
    sessionId,
    discoverSession = false,
    lazy = false,
  } = {},
) {
  const run = ledger.resolveCurrentRun({ cwd, env });
  if (run) {
    if (env.PSTACK_RUN === run.runId && env.PSTACK_PARENT_ID)
      run.parentId = env.PSTACK_PARENT_ID;
    if (!run.agentId) {
      const root = ledger.readRun(run, { only: ["runs"] }).runs[0];
      run.agentId = root?.root_agent_id;
      run.repo ??= root?.repo;
    }
    run.runsDir = resolve(run.runsDir);
    return run;
  }
  if (discoverSession) {
    const found = findActiveSessionRun(defaultRunsDir(env), {
      cwd,
      harness,
      sessionId: sessionId || callerSession(env, harness)?.sessionId,
      byWorktree: true,
    });
    if (found) return found;
  }
  if (lazy && harness && HOOKLESS.has(harness)) {
    return startSession(ledger, {
      cwd,
      env,
      harness,
      sessionId: sessionId || env.CODEX_THREAD_ID || undefined,
    });
  }
}

export function launchAgent(
  { cwd, env = process.env, session, parent },
  agent,
) {
  return withLedger((ledger) => {
    const run =
      parent ??
      currentRun(ledger, {
        cwd,
        env,
        harness: session,
        discoverSession: true,
        lazy: true,
      });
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
  const worktree = worktreeKey(cwd);
  let run = currentRun(ledger, { cwd, env });
  let existed = Boolean(run?.agentId);
  if (!run?.agentId && sessionId) {
    const runsDir = run?.runsDir ?? defaultRunsDir(env);
    run = findActiveSessionRun(runsDir, {
      cwd,
      harness,
      sessionId,
      byWorktree: false,
    });
    existed = Boolean(run?.agentId);
  }
  if (!run?.agentId) {
    const runsDir = run?.runsDir ?? defaultRunsDir(env);
    // Plain chats have no controller to drain a worktree drop-box.
    mkdirSync(runsDir, { recursive: true, mode: 0o700 });
    accessSync(runsDir, constants.W_OK);
    run = ledger.startRun({
      runId: run?.runId,
      harness,
      worktree,
      runsDir,
      workflowTag: "session-only",
      writePointer: false,
    });
    if (!run) return;
    pruneSessions(ledger, run.runsDir, run.runId);
    if (!sessionId && !transcriptPath) return { ...run, cwd };
  }
  let recordWorktree = worktree;
  if (existed) {
    try {
      const existing = ledger
        .readRun(run, { only: ["runs", "agents"] })
        .agents.find((agent) => agent.agent_id === run.agentId);
      if (existing?.worktree) recordWorktree = undefined;
    } catch {
      // Fall back to recording current worktree if the run DB is unreadable.
    }
  }
  ledger.recordAgentStarted(
    {
      harness,
      sessionId,
      transcriptPath,
      host: hostname(),
      ...(recordWorktree ? { worktree: recordWorktree } : {}),
    },
    { ...run, cwd },
  );
  if (!existed || !run.parentId) {
    try {
      ledger.mergeUpward({ ...run, cwd });
    } catch {
      // Leave writes in the leaf or drop-box if the run DB is read-only.
    }
  }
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
    const isSubagent = Boolean(options.isSubagent);
    const cacheKey = `${isSubagent ? "sub" : "main"}:${sessionId ?? ""}`;
    if (!sessions.has(cacheKey)) {
      sessions.set(
        cacheKey,
        withLedger((ledger) => {
          if (isSubagent) {
            const parent = currentRun(ledger, {
              cwd: options.cwd,
              discoverSession: true,
            });
            if (!parent?.agentId) return;
            if (!validId(sessionId) || sessionId === parent.agentId)
              return { ...parent, cwd: options.cwd };
            const childCtx = {
              ...parent,
              agentId: sessionId,
              parentId: parent.agentId,
              cwd: options.cwd,
            };
            ledger.recordAgentStarted(
              {
                kind: "subagent",
                parentId: parent.agentId,
                harness,
                sessionId,
                transcriptPath,
                host: hostname(),
                ...(options.cwd ? { worktree: worktreeKey(options.cwd) } : {}),
              },
              childCtx,
            );
            try {
              ledger.mergeUpward(childCtx);
            } catch {
              // Ignore merge failures when the child leaf lives in a drop-box.
            }
            return childCtx;
          }
          return startSession(ledger, {
            harness,
            cwd: options.cwd,
            sessionId,
            transcriptPath,
          });
        }),
      );
    }
    const run = sessions.get(cacheKey);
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
  if (process.stdin.isTTY || process.stdin.readableEnded)
    return Promise.resolve({});
  return new Promise((resolveInput) => {
    const chunks = [];
    let bytes = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.stdin.pause();
      process.stdin.removeAllListeners();
      try {
        resolveInput(JSON.parse(Buffer.concat(chunks).toString("utf8")) ?? {});
      } catch {
        resolveInput({});
      }
    };
    const timer = setTimeout(finish, 200);
    timer.unref?.();
    process.stdin.on("data", (chunk) => {
      if (bytes < 65536) {
        chunks.push(chunk.subarray(0, 65536 - bytes));
        bytes += chunk.length;
      }
      if (bytes >= 65536) finish();
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
    process.stdin.resume();
  });
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url
) {
  const [harness, hookName, code, elapsed] = process.argv.slice(2);
  const stderrPreview = process.env.PSTACK_HOOK_STDERR;
  delete process.env.PSTACK_HOOK_STDERR;
  void withLedger(async (ledger) => {
    const input = await sessionInput();
    const run = startSession(ledger, {
      harness,
      cwd:
        input.cwd ||
        input.workspace ||
        input.workspace_root ||
        input.project_dir ||
        input.projectDir ||
        process.env.CLAUDE_PROJECT_DIR ||
        process.cwd(),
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
