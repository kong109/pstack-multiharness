import { existsSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, join } from "node:path";
import { files, getAdapter } from "./adapters/index.mjs";
import {
  leafDbPath,
  mergeUpward,
  readRun,
  recordAgentFinished,
  recordAgentStarted,
} from "./ledger.mjs";
import { syncPullRequests } from "./ledger-github.mjs";
import { scrubText } from "./ledger-redact.mjs";
import { collectAgent } from "./usage.mjs";

const SESSION_ENV = {
  claude: "CLAUDE_CODE_SESSION_ID",
  codex: "CODEX_THREAD_ID",
};

function leadSession({ harness, sessionId, env }) {
  const found = Object.entries(SESSION_ENV).filter(
    ([id, key]) => env[key] && (!harness || id === harness),
  );
  // A harness launched from another one inherits its parent's session ID.
  if (!harness && found.length !== 1) return null;
  harness ??= found[0][0];
  sessionId ??= env[SESSION_ENV[harness]];
  return sessionId ? { harness, sessionId } : null;
}

function transcriptFor({ harness, sessionId }, env) {
  // Claude files a transcript under its launch folder, which can differ from
  // the folder that ran this command. The session ID is unique across them.
  if (harness === "claude") {
    const config =
      env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude");
    const matches = files(join(config, "projects"), 1).filter(
      (path) => basename(path) === `${sessionId}.jsonl`,
    );
    return matches.length === 1 ? matches[0] : undefined;
  }
  const found = getAdapter(harness)?.locateSessions({
    sessionId,
    env,
    home: env.HOME || homedir(),
  });
  return found?.find((session) => !session.agentId)?.path;
}

// Returns false when the lead is still unknown, so the caller can say so.
export function identifyLead(
  ctx,
  { harness, sessionId, env = process.env } = {},
) {
  const { runs, agents } = readRun(ctx);
  const rootId = runs[0]?.root_agent_id;
  const root = agents.find((agent) => agent.agent_id === rootId);
  if (!root) return false;
  if (root.session_id || root.transcript_path) return true;
  const caller = env.PSTACK_AGENT_ID || env.PSTACK_AGENT;
  if (caller && caller !== rootId) return Boolean(root.actual_harness);
  const session = leadSession({
    harness: harness ?? root.actual_harness ?? undefined,
    sessionId,
    env,
  });
  if (!session) return false;
  recordAgentStarted(
    { ...session, transcriptPath: transcriptFor(session, env) },
    { ...ctx, agentId: rootId },
  );
  return true;
}

// Telemetry must never refuse a tackle transition. Report each failed part and
// let the next transition retry it: every step converges on the same rows.
export async function captureRun(
  ctx,
  { env = process.env, syncPrs = false, final, warn = console.error } = {},
) {
  const attempt = async (label, work) => {
    try {
      await work();
    } catch (error) {
      warn(`pstack ledger: ${label} failed: ${scrubText(error.message)}`);
    }
  };
  const { runs, agents } = readRun(ctx);
  const [run] = runs;
  const root = agents.find((agent) => agent.agent_id === run?.root_agent_id);
  if (!root) return;
  const rootCtx = { ...ctx, agentId: root.agent_id };
  const known = root.session_id || root.transcript_path;
  // A GitHub sync can close the run at the landing merge, before the lander
  // reports a later end. Collect and close again up to that end.
  const done =
    run.ended_at &&
    !(Date.parse(final?.finishedAt) > Date.parse(run.ended_at));
  if (known && !done && root.host === hostname())
    await attempt("lead usage", () =>
      collectAgent({
        ...rootCtx,
        cwd: root.worktree ?? undefined,
        home: env.HOME || homedir(),
        // The lander can be a different Codex thread from the lead.
        env: { ...env, CODEX_THREAD_ID: undefined },
      }),
    );
  if (syncPrs) await attempt("GitHub sync", () => syncPullRequests(ctx));
  // A run that tackle joined belongs to the session that started it.
  if (final && !done && run.workflow_tags === '["tackle"]')
    await attempt("run close", () =>
      recordAgentFinished(
        { outcome: "merged", verdict: "merged", finishedAt: final.finishedAt },
        rootCtx,
      ),
    );
  // Agents pulled from another host have rows here but no leaf to merge.
  if (final)
    for (const { agent_id: agentId, kind } of readRun(ctx).agents)
      if (kind === "subagent" && existsSync(leafDbPath(ctx.runId, agentId, ctx)))
        await attempt("merge", () => mergeUpward({ ...ctx, agentId }));
  await attempt("merge", () => mergeUpward(rootCtx));
}
