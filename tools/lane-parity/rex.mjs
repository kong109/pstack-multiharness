import { spawnSync } from "node:child_process";

import { scrubPath } from "./env.mjs";

function buildCleanRexEnv(sourceEnv = {}, server) {
  const env = {};
  if (sourceEnv.HOME) env.HOME = sourceEnv.HOME;
  if (sourceEnv.USER) env.USER = sourceEnv.USER;
  if (sourceEnv.PATH) {
    const nodeRoots = sourceEnv.WORKREX_NODE_ROOT ? [sourceEnv.WORKREX_NODE_ROOT] : [];
    env.PATH = scrubPath(sourceEnv.PATH, { nodeRoots });
  }
  if (server) env.REX_SERVER = server;
  return env;
}

function defaultExec(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: opts.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.error) throw res.error;
  return {
    code: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function parseJsonOutput(label, stdout) {
  try {
    return JSON.parse(stdout);
  } catch (err) {
    throw new Error(`failed to parse ${label} JSON: ${err.message}`);
  }
}

export function discoverRexServer({ rexBin = "rex", sourceEnv = {}, exec = defaultExec } = {}) {
  if (typeof sourceEnv.REX_SERVER === "string" && sourceEnv.REX_SERVER.trim().length > 0) {
    return sourceEnv.REX_SERVER.trim();
  }
  const res = exec(rexBin, ["whoami", "--json"], { env: buildCleanRexEnv(sourceEnv) });
  if (res.code !== 0) {
    throw new Error(`rex whoami failed (exit ${res.code}): ${res.stderr.trim()}`);
  }
  const parsed = parseJsonOutput("rex whoami", res.stdout);
  const endpoint = parsed?.endpoint ?? parsed?.server;
  if (typeof endpoint !== "string" || endpoint.length === 0) {
    throw new Error("rex whoami --json did not return an endpoint");
  }
  return endpoint;
}

function extractSessionsList(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed?.sessions)) return parsed.sessions;
  return [];
}

function countWindowBlocks(win) {
  if (Array.isArray(win?.layers)) {
    return win.layers.reduce((sum, layer) => sum + (Array.isArray(layer?.blocks) ? layer.blocks.length : 0), 0);
  }
  if (Array.isArray(win?.blocks)) return win.blocks.length;
  if (Array.isArray(win?.block_ids)) return win.block_ids.length;
  if (typeof win?.block_count === "number") return win.block_count;
  if (typeof win?.blockCount === "number") return win.blockCount;
  return 0;
}

function countSessionBlocks(session) {
  if (Array.isArray(session?.windows)) {
    return session.windows.reduce((sum, w) => sum + countWindowBlocks(w), 0);
  }
  if (typeof session?.block_count === "number") return session.block_count;
  if (typeof session?.blockCount === "number") return session.blockCount;
  return 0;
}

export function createRexAdapter({ rexBin = "rex", server, sourceEnv = {}, exec = defaultExec } = {}) {
  const preexistingIds = new Set();
  let baselineCaptured = false;

  function runRex(args, cwd) {
    const fullArgs = server ? ["-S", server, ...args] : args;
    const res = exec(rexBin, fullArgs, {
      cwd,
      env: buildCleanRexEnv(sourceEnv, server),
    });
    if (res.code !== 0) {
      throw new Error(`rex ${args.join(" ")} failed (exit ${res.code}): ${res.stderr.trim()}`);
    }
    return res.stdout;
  }

  return {
    createSession(label, cwd) {
      if (!baselineCaptured) {
        try {
          const existing = extractSessionsList(
            parseJsonOutput("rex session ls", runRex(["session", "ls", "--json"])),
          );
          for (const s of existing) {
            const sId = s.id ?? s.session_id ?? s.sessionId;
            if (sId) preexistingIds.add(sId);
          }
          baselineCaptured = true;
        } catch {
          baselineCaptured = false;
        }
      }
      const args = ["new", label, "--window", "init"];
      if (cwd) args.push("-c", cwd);
      args.push("--json");
      const parsed = parseJsonOutput("rex new", runRex(args, cwd));
      const sessionId = parsed.session_id ?? parsed.sessionId ?? parsed.id;
      const firstInitial = parsed.initial_windows?.[0];
      const initWindowId =
        parsed.window_id ??
        parsed.windowId ??
        parsed.init_window_id ??
        firstInitial?.window_id ??
        parsed.windows?.[0]?.id ??
        null;
      const initBlockId =
        parsed.block_id ??
        parsed.blockId ??
        parsed.init_block_id ??
        parsed.block_ids?.[0] ??
        firstInitial?.block_ids?.[0] ??
        parsed.windows?.[0]?.blocks?.[0]?.id ??
        null;
      if (!sessionId) {
        throw new Error("rex new --json did not return a session id");
      }
      preexistingIds.delete(sessionId);
      return { sessionId, label, initWindowId, initBlockId };
    },

    createCasePane(sessionId, label, cwd) {
      const args = ["window", "new", "-s", sessionId, label, "--focus=false"];
      if (cwd) args.push("-c", cwd);
      args.push("--json");
      const parsed = parseJsonOutput("rex window new", runRex(args, cwd));
      const windowId = parsed.window_id ?? parsed.windowId ?? parsed.id ?? null;
      const blockId =
        parsed.block_id ?? parsed.blockId ?? parsed.block_ids?.[0] ?? parsed.blocks?.[0]?.id ?? null;
      if (!blockId) {
        throw new Error("rex window new --json did not return a block id");
      }
      return {
        sessionId: parsed.session_id ?? parsed.sessionId ?? sessionId,
        windowId,
        blockId,
      };
    },

    collectSessions(callerSessionId, prefix) {
      const sessions = extractSessionsList(parseJsonOutput("rex session ls", runRex(["session", "ls", "--json"])));
      const descriptors = [];

      const resolveSessionDetail = (s, sId) => {
        if (Array.isArray(s.windows)) return s;
        if (!sId) return s;
        return parseJsonOutput("rex session inspect", runRex(["session", "inspect", sId, "--json"]));
      };

      for (const s of sessions) {
        const sId = s.id ?? s.session_id ?? s.sessionId;
        const sLabel = typeof s.label === "string" ? s.label : s.name ?? "";

        if (sId === callerSessionId) {
          const detail = resolveSessionDetail(s, sId);
          const windows = Array.isArray(detail.windows) ? detail.windows : [];
          for (const w of windows) {
            const wLabel = typeof w.label === "string" ? w.label : w.name ?? "";
            if (wLabel === "init" || wLabel.startsWith("case-")) continue;
            if (!wLabel.includes(prefix)) continue;
            descriptors.push({
              kind: "window",
              label: wLabel,
              windowCount: 1,
              blockCount: countWindowBlocks(w),
            });
          }
          continue;
        }

        if (sLabel.includes(prefix)) {
          const detail = resolveSessionDetail(s, sId);
          const windowCount = Array.isArray(detail.windows)
            ? detail.windows.length
            : (detail.window_count ?? detail.windowCount ?? 0);
          descriptors.push({
            kind: "session",
            label: sLabel,
            windowCount,
            blockCount: countSessionBlocks(detail),
          });
        }
      }

      descriptors.sort((a, b) => a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label));
      return descriptors;
    },

    cleanup(callerSessionId, prefix) {
      const isOwnedSession = (s) => {
        const sId = s.id ?? s.session_id ?? s.sessionId;
        const sLabel = typeof s.label === "string" ? s.label : s.name ?? "";
        if (sId === callerSessionId) return true;
        if (!baselineCaptured) return false;
        if (sId && preexistingIds.has(sId)) return false;
        return Boolean(prefix && sLabel.includes(prefix));
      };

      const before = extractSessionsList(parseJsonOutput("rex session ls", runRex(["session", "ls", "--json"])));
      const toKill = before.filter(isOwnedSession);

      for (const s of toKill) {
        const sId = s.id ?? s.session_id ?? s.sessionId;
        if (sId) runRex(["session", "kill", sId]);
      }

      const after = extractSessionsList(parseJsonOutput("rex session ls", runRex(["session", "ls", "--json"])));
      const remaining = after.filter(isOwnedSession);
      if (remaining.length > 0) {
        const names = remaining.map((s) => s.label ?? s.id ?? s.session_id).join(", ");
        throw new Error(`Rex cleanup left surviving parity sessions: ${names}`);
      }
    },
  };
}
