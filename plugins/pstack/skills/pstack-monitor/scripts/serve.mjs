#!/usr/bin/env node
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { agentDbPath, runDbPath } from "../../poteto-mode/scripts/ledger.mjs";
import {
  buildSnapshot,
  findActiveOrLatestRun,
  isActive,
  listRuns,
  snapshotVersion,
} from "./query.mjs";
import { renderWorkgraphHtml } from "./render.mjs";

const loopback = "127.0.0.1";
const ledger = fileURLToPath(
  new URL("../../poteto-mode/scripts/ledger.mjs", import.meta.url),
);

// Tells every page that shows a run when it, or a run of its lanes, changes.
function createFeeds(refresh) {
  const feeds = new Map();
  function open({ runId, runsDir }) {
    const pages = new Map();
    let last;
    const send = (res, agentId) =>
      res.write("data: " + JSON.stringify({ runId, agentId, ...last }) + "\n\n");
    function check() {
      try {
        refresh?.start({ runId, runsDir });
        const next = {
          version: snapshotVersion({ runId, runsDir }),
          refresh: refresh?.last(runId),
        };
        if (next.version === last?.version && next.refresh === last?.refresh)
          return;
        last = next;
        for (const page of pages) send(...page);
      } catch {
        // A ledger may be replaced during recovery. The next check reads it again.
      }
    }
    check();
    const timer = setInterval(check, 1000);
    return {
      add(res, agentId) {
        pages.set(res, agentId);
        res.write(": connected\n\n");
        send(res, agentId);
      },
      remove(res) {
        pages.delete(res);
        if (pages.size) return;
        clearInterval(timer);
        feeds.delete(runId);
      },
    };
  }
  return (res, ctx) => {
    if (!feeds.has(ctx.runId)) feeds.set(ctx.runId, open(ctx));
    const feed = feeds.get(ctx.runId);
    res.on("close", () => feed.remove(res));
    res.cork();
    feed.add(res, ctx.agentId);
    res.uncork();
  };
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
  const calls = params.get("calls") === "1";
  const ctx = { ...defaults, runId, agentId, since, includeAll, calls };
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
  const refresh = options.refresh ? refresher() : undefined;
  const follow = createFeeds(refresh);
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
      if (pathname === "/" && options.identity) {
        res.setHeader("X-Pstack-Monitor", options.identity);
        if (req.method === "HEAD") return reply(200, "", "text/html");
      }
      const ctx = scope(defaults, searchParams);
      if (pathname === "/api/events") {
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        if (req.method === "HEAD") return res.end();
        return follow(res, ctx);
      }
      const live = pathname !== "/api/export";
      const snapshot = buildSnapshot({ ...ctx, calls: !live || ctx.calls });
      if (live) snapshot.refresh = refresh?.last(ctx.runId);
      if (pathname === "/api/snapshot") return reply(200, snapshot);
      if (pathname === "/api/export")
        res.setHeader(
          "Content-Disposition",
          'attachment; filename="workgraph-' + ctx.runId + '.html"',
        );
      reply(
        200,
        renderWorkgraphHtml(snapshot, { liveMode: live }),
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
// `last` says when that was done and what could not be refreshed.
function refresher() {
  const runs = new Map();
  return {
    last: (runId) => runs.get(runId)?.last,
    start(ctx) {
      const run = runs.get(ctx.runId) ?? { nextAt: 0 };
      if (run.busy || Date.now() < run.nextAt || !isActive(ctx)) return;
      run.busy = true;
      run.nextAt = Date.now() + 120_000;
      runs.set(ctx.runId, run);
      const args = ["pull", "--lanes", "--json", "--run", ctx.runId];
      execFile(
        process.execPath,
        [ledger, ...args, "--runs-dir", ctx.runsDir],
        { timeout: 300_000, maxBuffer: 2 ** 24 },
        (error, stdout, stderr) => {
          run.busy = false;
          const at = new Date().toISOString();
          let failures;
          try {
            failures = JSON.parse(stdout).filter((row) => row.status !== "ok");
          } catch {
            const reason = error?.killed
              ? "It took longer than 5 minutes."
              : stderr.trim().split("\n").at(-1) || "It gave no answer.";
            failures = [{ runId: ctx.runId, status: "error", error: reason }];
          }
          const okAt = failures.length ? run.last?.okAt : at;
          run.last = { at, okAt, failures };
        },
      );
    },
  };
}

// A server keeps the code it started with. Never reuse one of another version.
function codeVersion() {
  const hash = createHash("sha256");
  for (const file of [
    "./serve.mjs",
    "./query.mjs",
    "./render.mjs",
    "./frame.mjs",
    "../template.html",
    "../../poteto-mode/scripts/ledger.mjs",
    "../../poteto-mode/scripts/ledger-pull.mjs",
  ])
    hash.update(readFileSync(new URL(file, import.meta.url)));
  return hash.digest("hex");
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

  // Rendezvous on a project-specific ephemeral port without writing a registry
  // or a PID file. Another version of this page may hold that port already.
  const sha = (...parts) =>
    createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  const portOf = (key) => 49152 + (parseInt(key.slice(0, 4), 16) % 16384);
  const refresh = !values["no-refresh"];
  const project = sha(ctx.runsDir, ctx.repo ?? process.cwd());
  const identity = sha(project, codeVersion(), refresh);
  const ports =
    values.port == null
      ? [portOf(project), portOf(identity), 0]
      : [Number(values.port)];
  const server = createMonitorServer({ ...ctx, identity, refresh });
  const url = (p) => "http://" + loopback + ":" + p + "/";
  const ready = (address) => console.log("PSTACK_MONITOR_READY " + address);
  server.once("listening", () => ready(url(server.address().port)));
  server.on("error", async (error) => {
    const port = ports.shift();
    let message = error.message;
    if (error.code === "EADDRINUSE") {
      const response = await fetch(url(port), {
        method: "HEAD",
        redirect: "error",
        signal: AbortSignal.timeout(750),
      }).catch(() => null);
      const other = response?.headers.get("X-Pstack-Monitor");
      if (other === identity) {
        const params = new URLSearchParams({
          run: ctx.runId,
          agent: ctx.agentId ?? "",
          since: ctx.since ?? "",
          all: ctx.includeAll ? "1" : "0",
        });
        return ready(url(port) + "?" + params);
      }
      if (ports.length) return server.listen(ports[0], loopback);
      if (other)
        message = `Port ${port} has a monitor of another version or project. Stop it or choose another port.`;
    }
    console.error(message);
    process.exitCode = 1;
  });
  server.listen(ports[0], loopback);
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
