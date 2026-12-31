#!/usr/bin/env node
// Run on the supervisor's host. Rex is observation-only. Delivery, if enabled,
// must be an atomic, addressed operation outside the terminal input stream.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  recordLaneStatus,
  resolveCurrentRun,
  runDbPath,
  startRun,
} from "../../poteto-mode/scripts/ledger.mjs";

const minute = 60_000;
const stale = 15 * minute;
const fullId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const create = (path, value) =>
  writeFileSync(path, JSON.stringify(value), { flag: "wx", mode: 0o600 });
const rex = (...args) =>
  JSON.parse(
    execFileSync("rex", args, {
      timeout: 10_000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );

export function observe({ session, block, agent }, call = rex) {
  const info = call("block", "inspect", block, "-s", session, "--json");
  if (info.session_id !== session || info.block?.block_id !== block)
    throw Error("wrong-target");
  const { records } = call(
    "block",
    "call",
    "-s",
    session,
    "-b",
    block,
    "program_status",
  );
  const r = records?.[0];
  if (
    records?.length !== 1 ||
    r.id ||
    r.app !== agent ||
    (r.effective_app && r.effective_app !== agent) ||
    !Number.isSafeInteger(r.owner?.pid) ||
    r.owner.pid <= 0 ||
    !r.owner.name ||
    !Number.isFinite(Date.parse(r.updated_at))
  ) {
    throw Error("ambiguous-agent");
  }
  return {
    pid: r.owner.pid,
    name: r.owner.name,
    state: r.kind ? "blocked" : r.state,
    updated: r.updated_at,
  };
}

function deliver(adapter, request) {
  const receipt = JSON.parse(
    execFileSync(adapter, [], {
      input: JSON.stringify(request),
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["pipe", "pipe", "ignore"],
    }),
  );
  return receipt.id === request.id && receipt.delivered === true;
}

export function watchHost(
  run,
  {
    home = homedir(),
    now = Date.now,
    inspect = observe,
    send = deliver,
    runId,
    runsDir = process.env.PSTACK_RUNS_DIR ||
      (home !== homedir()
        ? join(home, ".agents", "pstack", "runs")
        : undefined),
  } = {},
) {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(run)) throw Error("Invalid run ID");
  const dir = join(home, "lanes", run);
  if (!lstatSync(dir).isDirectory())
    throw Error("Expected a dedicated run directory");
  const file = (name) => join(dir, name);
  const target = file("watchdog-target.json");
  const heartbeat = file("heartbeat.json");
  const attempt = file("watchdog-attempt.json");
  const marker = () =>
    ["STOP", "FINISHED", "PAUSE"].find((name) => existsSync(file(name)));
  const current = resolveCurrentRun({ runId, runsDir });
  const scope = {
    runId: current?.runId ?? run,
    runsDir: current?.runsDir ?? runsDir,
    agentId: run + "-watchdog",
    host: current?.host ?? hostname(),
    worktree: dir,
  };
  let lastAlert;
  function alert(reason) {
    if (lastAlert !== reason) {
      const ts = new Date(now()).toISOString();
      if (!existsSync(runDbPath(scope.runId, scope))) {
        startRun({
          ...scope,
          rootAgentId: scope.agentId,
          startedAt: ts,
          workflowTag: "remote-lanes",
          writePointer: false,
        });
      }
      recordLaneStatus(
        {
          handle: run + "-supervisor",
          kind: "ALERT",
          detail: reason,
          eventId: randomUUID(),
          ts,
        },
        scope,
      );
      lastAlert = reason;
    }
    return "ALERT";
  }

  function bind(session, block, agent) {
    if (
      !session.startsWith("session:") ||
      !fullId.test(session.slice(8)) ||
      !block.startsWith("block:") ||
      !fullId.test(block.slice(6)) ||
      !agent ||
      marker() ||
      existsSync(target)
    )
      throw Error("Expected fresh run and full session, block and agent IDs");
    const identity = { run, session, block, agent };
    const { pid, name } = inspect(identity);
    create(target, { ...identity, pid, name });
  }

  function beat(pending) {
    if (!Number.isSafeInteger(pending) || pending < 0 || marker())
      throw Error("Invalid or paused heartbeat");
    const id = randomUUID();
    const tmp = file("heartbeat-" + id);
    create(tmp, { run, id, pending, at: now() });
    renameSync(tmp, heartbeat);
  }

  function start(adapter) {
    if (adapter && !isAbsolute(adapter))
      throw Error("Use an absolute path to a trusted delivery adapter");
    const bound = read(target);
    if (bound.run !== run) throw Error("Wrong run");
    function check() {
      if (JSON.stringify(read(target)) !== JSON.stringify(bound))
        throw Error("binding-changed");
      const record = inspect(bound);
      if (record.pid !== bound.pid || record.name !== bound.name)
        throw Error("agent-changed");
      return record;
    }

    return function tick() {
      const stop = marker();
      if (stop) return stop;
      try {
        const record = check();
        if (!["working", "done"].includes(record.state))
          return alert("needs-inspection");
        const beat = read(heartbeat);
        if (
          beat.run !== run ||
          !beat.id ||
          !Number.isSafeInteger(beat.pending) ||
          beat.pending < 0 ||
          !Number.isFinite(beat.at) ||
          beat.at > now()
        )
          return alert("invalid-heartbeat");
        if (now() - beat.at < stale) {
          // Only confirmed new work and a fresh heartbeat re-arm delivery.
          if (
            record.state === "working" &&
            existsSync(attempt) &&
            read(attempt).heartbeat !== beat.id
          ) {
            rmSync(attempt);
          }
          lastAlert = null;
          return "HEALTHY";
        }
        if (!beat.pending) return alert("missing-finish");
        if (record.state === "working") return alert("stale-working");
        if (!adapter) return alert("no-safe-channel");
        if (existsSync(attempt)) return alert("still-idle");

        // Reserve before delivery. A crash or uncertain receipt must never cause a replay.
        const request = {
          ...bound,
          dir,
          id: randomUUID(),
          heartbeat: beat.id,
          updated: record.updated,
          message:
            "Reconcile this run's outstanding work and resume supervision. Respect pause and stop.",
        };
        const latest = check();
        if (
          latest.state !== "done" ||
          latest.updated !== record.updated ||
          read(heartbeat).id !== beat.id
        )
          return alert("state-changed");
        const before = marker();
        if (before) return before;
        create(attempt, request);
        const after = marker();
        if (after) return after;
        if (!send(adapter, request)) return alert("delivery-refused");
        lastAlert = null;
        return "NUDGED";
      } catch {
        return alert("check-or-delivery-failed");
      }
    };
  }
  return { bind, beat, start };
}

async function main([command, run, ...args]) {
  const host = watchHost(run);
  if (command === "bind" && args.length === 3) return host.bind(...args);
  if (command === "beat" && args.length === 1 && /^\d+$/.test(args[0]))
    return host.beat(Number(args[0]));
  if (!["once", "watch"].includes(command) || args.length > 1) {
    throw Error(
      "Expected bind RUN SESSION BLOCK AGENT | beat RUN PENDING | once|watch RUN [ADAPTER]",
    );
  }
  const tick = host.start(args[0]);
  do {
    const result = tick();
    console.log(new Date().toISOString(), result);
    if (command === "once" || result === "STOP" || result === "FINISHED")
      return;
    await wait(minute);
  } while (true);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
