#!/usr/bin/env node
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  statSync,
  watch,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { agentDbPath, runDbPath } from "../../poteto-mode/scripts/ledger.mjs";
import {
  buildSnapshot,
  findActiveOrLatestRun,
  laneRunIds,
  listRuns,
} from "./query.mjs";
import { renderWorkgraphHtml } from "./render.mjs";

const loopback = "127.0.0.1";
const ledger = fileURLToPath(
  new URL("../../poteto-mode/scripts/ledger.mjs", import.meta.url),
);

function watchRun(res, ctx, refresh) {
  const rootFiles = () =>
    [ctx.runId, ...laneRunIds(ctx)].map((id) => runDbPath(id, ctx));
  let roots = rootFiles();
  function fingerprint() {
    const files = [...roots];
    if (ctx.agentId) files.push(agentDbPath(ctx.runId, ctx.agentId, ctx));
    const leaves = roots
      .map((root) => join(dirname(root), "leaves"))
      .filter(existsSync)
      .flatMap((folder) =>
        readdirSync(folder)
          .filter((f) => f.endsWith(".sqlite"))
          .sort()
          .map((f) => join(folder, f)),
      );
    return [...files, ...leaves]
      .flatMap((file) =>
        [file, file + "-wal"].map((path) => {
          const stat = statSync(path, { throwIfNoEntry: false });
          return stat?.size
            ? [path, stat.ino, stat.size, stat.mtimeMs].join(":")
            : "";
        }),
      )
      .join("|");
  }
  let last = fingerprint();
  let timer;
  function check() {
    try {
      const next = fingerprint();
      if (last === next) return;
      last = next;
      res.write(
        "data: " +
          JSON.stringify({
            runId: ctx.runId,
            agentId: ctx.agentId,
            changedAt: Date.now(),
          }) +
          "\n\n",
      );
    } catch {
      // A ledger may be replaced during recovery. The next poll reads it again.
    }
  }
  const watchers = [];
  for (const path of roots.map(dirname).flatMap((folder) => [
    folder,
    join(folder, "leaves"),
    join(folder, "agents"),
  ])) {
    try {
      const watcher = watch(path, () => {
        clearTimeout(timer);
        timer = setTimeout(check, 80);
      });
      watcher.on("error", () => watcher.close());
      watchers.push(watcher);
    } catch {
      /* Leaves can appear after the first subscription. */
    }
  }
  const interval = setInterval(check, 1500);
  refresh?.(ctx);
  const refreshing = setInterval(() => {
    try {
      // A lane can start its tackle run after this page opened.
      roots = rootFiles();
      refresh?.(ctx);
    } catch {
      // A ledger may be replaced during recovery. Try again next time.
    }
  }, 120_000);
  res.on("close", () => {
    clearInterval(interval);
    clearInterval(refreshing);
    clearTimeout(timer);
    for (const watcher of watchers) watcher.close();
  });
  res.write(": connected\n\n");
}

function select(options) {
  const current = findActiveOrLatestRun(options);
  if (!current)
    throw new Error("No matching ledger run. Try --all or --runs-dir.");
  return { ...options, ...current };
}

function scope(defaults, params) {
  const runId = params.get("run") ?? defaults.runId;
  const agentId = params.has("agent")
    ? params.get("agent") || undefined
    : params.has("run")
      ? undefined
      : defaults.agentId;
  const since = params.has("since")
    ? params.get("since") || undefined
    : defaults.since;
  const includeAll = params.has("all")
    ? params.get("all") === "1"
    : defaults.includeAll;
  const ctx = { ...defaults, runId, agentId, since, includeAll };
  const root = runDbPath(runId, ctx);
  if (agentId) agentDbPath(runId, agentId, ctx);
  if (
    !lstatSync(dirname(root), { throwIfNoEntry: false })?.isDirectory() ||
    !lstatSync(root, { throwIfNoEntry: false })?.isFile()
  )
    throw new Error("Run not found");
  return ctx;
}

export function createMonitorServer(options = {}) {
  const defaults = select(options);
  const refresh = options.refresh && refresher();
  const server = createServer((req, res) => {
    const origin = "http://" + loopback + ":" + server.address().port;
    const reply = (status, body, type = "application/json") => {
      res.writeHead(status, { "Content-Type": type + "; charset=utf-8" });
      res.end(
        req.method === "HEAD"
          ? undefined
          : type === "application/json"
            ? JSON.stringify(body)
            : body,
      );
    };
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD");
      return reply(405, { error: "Method Not Allowed" });
    }
    if (
      "http://" + req.headers.host !== origin ||
      (req.headers.origin && req.headers.origin !== origin)
    )
      return reply(403, { error: "Forbidden" });
    try {
      const { pathname, searchParams } = new URL(req.url, origin);
      if (pathname === "/api/runs") {
        return reply(
          200,
          listRuns({
            ...defaults,
            includeAll: searchParams.has("all")
              ? searchParams.get("all") === "1"
              : defaults.includeAll,
            since: searchParams.get("since") ?? defaults.since,
          }),
        );
      }
      if (
        !["/", "/api/snapshot", "/api/events", "/api/export"].includes(pathname)
      )
        return reply(404, {});
      if (pathname === "/" && options.projectKey) {
        res.setHeader("X-Pstack-Monitor", options.projectKey);
        if (req.method === "HEAD") return reply(200, "", "text/html");
      }
      const ctx = scope(defaults, searchParams);
      if (pathname === "/api/events") {
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        if (req.method === "HEAD") return res.end();
        return watchRun(res, ctx, refresh);
      }
      const snapshot = buildSnapshot(ctx);
      if (pathname === "/api/snapshot") return reply(200, snapshot);
      if (pathname === "/api/export")
        res.setHeader(
          "Content-Disposition",
          'attachment; filename="workgraph-' + ctx.runId + '.html"',
        );
      reply(
        200,
        renderWorkgraphHtml(snapshot, { liveMode: pathname === "/" }),
        "text/html",
      );
    } catch (error) {
      reply(error.message.endsWith("not found") ? 404 : 400, {
        error: error.message,
      });
    }
  });
  server.on("connect", (_, socket) =>
    socket.end(
      "HTTP/1.1 405 Method Not Allowed\r\nAllow: GET, HEAD\r\nConnection: close\r\n\r\n",
    ),
  );
  return server;
}

// While a page shows an active run, a child process copies its remote lanes'
// ledgers and refreshes PR results, so a slow host cannot stall the page.
function refresher() {
  const refreshed = new Map();
  return (ctx) => {
    if (Date.now() - (refreshed.get(ctx.runId) ?? 0) < 115_000) return;
    if (!listRuns({ ...ctx, repo: undefined, since: undefined, includeAll: true })
      .some((run) => run.runId === ctx.runId && run.active)) return;
    refreshed.set(ctx.runId, Date.now());
    execFile(
      process.execPath,
      [ledger, "pull", "--lanes", "--run", ctx.runId, "--runs-dir", ctx.runsDir],
      { timeout: 110_000 },
      (error) => {
        if (error) console.error("Lane refresh failed: " + error.message);
      },
    );
  };
}

async function main() {
  const string = { type: "string" };
  const rawArgs = process.argv.slice(2);
  const args = [];
  for (let i = 0; i < rawArgs.length; i++) {
    if (
      rawArgs[i] === "--export" &&
      (i + 1 >= rawArgs.length || rawArgs[i + 1].startsWith("-"))
    ) {
      args.push("--export=");
    } else {
      args.push(rawArgs[i]);
    }
  }
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      "runs-dir": string,
      run: string,
      agent: string,
      repo: string,
      since: string,
      port: string,
      export: string,
      all: { type: "boolean" },
      "no-refresh": { type: "boolean" },
    },
  });
  if (positionals.length > 1 || (positionals.length && values.run))
    throw new Error("Specify only one run ID");
  const ctx = select({
    runsDir: values["runs-dir"],
    runId: values.run ?? positionals[0],
    agentId: values.agent,
    repo: values.repo,
    since: values.since,
    includeAll: values.all,
  });
  const snapshot = buildSnapshot(ctx);
  ctx.repo ??= snapshot.run.repo;
  if (values.export !== undefined) {
    const outFile = values.export || `workgraph-${ctx.runId}.html`;
    writeFileSync(outFile, renderWorkgraphHtml(snapshot), {
      flag: "wx",
      mode: 0o600,
    });
    console.log(
      "Exported " +
        resolve(outFile) +
        ". Check pull request titles and forensic details before sharing.",
    );
    return;
  }

  // Rendezvous on a project-specific ephemeral port without writing a registry or a PID file.
  ctx.projectKey = createHash("sha256")
    .update(JSON.stringify([ctx.runsDir, ctx.repo ?? process.cwd()]))
    .digest("hex");
  const port =
    values.port == null
      ? 49152 + (parseInt(ctx.projectKey.slice(0, 4), 16) % 16384)
      : Number(values.port);
  const server = createMonitorServer({
    ...ctx,
    refresh: !values["no-refresh"],
  });
  const url = (p) => "http://" + loopback + ":" + p + "/";
  const ready = (address) => console.log("PSTACK_MONITOR_READY " + address);
  server.once("listening", () => ready(url(server.address().port)));
  server.once("error", async (error) => {
    if (error.code === "EADDRINUSE") {
      const response = await fetch(url(port), {
        method: "HEAD",
        redirect: "error",
        signal: AbortSignal.timeout(750),
      }).catch(() => null);
      if (response?.headers.get("X-Pstack-Monitor") === ctx.projectKey) {
        const params = new URLSearchParams({
          run: ctx.runId,
          agent: ctx.agentId ?? "",
          since: ctx.since ?? "",
          all: ctx.includeAll ? "1" : "0",
        });
        return ready(url(port) + "?" + params);
      }
      if (values.port == null) return server.listen(0, loopback);
    }
    console.error(error.message);
    process.exitCode = 1;
  });
  server.listen(port, loopback);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
