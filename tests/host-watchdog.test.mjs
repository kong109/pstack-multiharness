import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { observe, watchHost } from "../plugins/pstack/skills/remote-lanes/scripts/host-watchdog.mjs";
import { readRun } from "../plugins/pstack/skills/poteto-mode/scripts/ledger.mjs";

const session = "session:12345678-1234-1234-1234-123456789012";
const block = "block:87654321-4321-4321-4321-210987654321";
const identity = { session, block, agent: "example" };
const run = "wave-test";
const report = { app: "example", owner: { pid: 108, name: "example-agent" }, state: "done", updated_at: new Date().toISOString() };
const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "host-watchdog-"));
  roots.push(home);
  const dir = join(home, "lanes", run);
  mkdirSync(dir, { recursive: true });
  const file = name => join(dir, name);
  const scope = { runId: "controller", runsDir: join(home, ".agents", "pstack", "runs") };
  const status = () => {
    expect(readdirSync(join(home, "lanes"))).toEqual([run]);
    return readRun(scope).lane_status.map(({ handle, kind, detail }) => {
      expect(handle).toBe(run + "-supervisor");
      expect(kind).toBe("ALERT");
      return detail;
    });
  };
  const state = { time: Date.now(), records: [structuredClone(report)], sent: [], checks: 0 };
  const inspect = bound => {
    state.checks++;
    state.hook?.();
    return observe(bound, (...args) => {
      if (args[1] === "inspect") return { session_id: session, block: { block_id: block } };
      expect(args).toEqual(["block", "call", "-s", session, "-b", block, "program_status"]);
      return { records: state.records };
    });
  };
  const send = (adapter, request) => {
    state.sent.push(request);
    return state.deliver ? state.deliver(request) : true;
  };
  const host = watchHost(run, { ...scope, home, now: () => state.time, inspect, send });
  const stale = () => { state.time += 15 * 60_000; };
  const start = () => host.start(join(home, "adapter"));
  host.bind(session, block, "example");
  host.beat(2);
  return { home, dir, file, host, stale, start, status, state, scope };
}

test("one durable nudge, escalation, then re-arm after observed progress", () => {
  const { host, start, state, stale, status } = fixture();
  const tick = start();
  expect(tick()).toBe("HEALTHY");
  stale();
  expect(tick()).toBe("NUDGED");
  expect(state.sent[0]).toMatchObject({ run, ...identity, pid: 108, name: "example-agent", updated: report.updated_at });
  const restarted = start();
  expect(restarted()).toBe("ALERT");
  expect(restarted()).toBe("ALERT");
  expect(status()).toEqual(["still-idle"]);
  expect(state.sent).toHaveLength(1);
  state.records[0].state = "working";
  expect(restarted()).toBe("ALERT");
  expect(status().sort()).toEqual(["stale-working", "still-idle"]);
  host.beat(1);
  expect(restarted()).toBe("HEALTHY");
  state.records[0].state = "done";
  stale();
  expect(restarted()).toBe("NUDGED");
  expect(state.sent[1].id).not.toBe(state.sent[0].id);
});

test("alert only without a safe channel, on pending input, unknown state or changed agent", () => {
  const { host, stale, start, state, status } = fixture();
  stale();
  expect(host.start()()).toBe("ALERT");
  expect(status()).toContain("no-safe-channel");
  for (const records of [[], [report, report], [{ ...report, id: "child" }], [{ ...report, kind: "permission" }],
    ...["idle", "working", "waiting", "blocked", "error", "stalled", "-"].map(s => [{ ...report, state: s }]),
    [{ ...report, owner: null }], [{ ...report, owner: { ...report.owner, pid: 99 } }],
    [{ ...report, owner: { ...report.owner, name: "shell" } }], [{ ...report, app: "other" }]]) {
    state.records = records;
    expect(start()()).toBe("ALERT");
  }
  expect(state.sent).toHaveLength(0);
});

test("stale zero, malformed and absent heartbeats never authorize delivery", () => {
  const { file, stale, state, host, start } = fixture();
  host.beat(0);
  stale();
  const tick = start();
  expect(tick()).toBe("ALERT");
  for (const text of ["{", JSON.stringify({ run: "other", at: 1, id: "a", pending: 1 })]) {
    writeFileSync(file("heartbeat.json"), text);
    expect(tick()).toBe("ALERT");
  }
  rmSync(file("heartbeat.json"));
  expect(tick()).toBe("ALERT");
  expect(state.sent).toHaveLength(0);
});

test("stop, pause, changed status or progress during the final check prevents delivery", () => {
  for (const reason of ["STOP", "PAUSE", "FINISHED", "agent", "update", "heartbeat"]) {
    const { file, stale, state, host, start } = fixture();
    stale();
    const tick = start();
    state.hook = () => {
      if (state.checks !== 3) return;
      if (reason === "agent") state.records[0].owner.pid++;
      else if (reason === "update") state.records[0].updated_at = new Date(0).toISOString();
      else if (reason === "heartbeat") host.beat(1);
      else writeFileSync(file(reason), "");
    };
    expect(tick()).toBe(["STOP", "PAUSE", "FINISHED"].includes(reason) ? reason : "ALERT");
    expect(state.sent).toHaveLength(0);
  }
});

test("pause suppresses checks, terminal markers take precedence, binding cannot be redirected", () => {
  const { file, stale, state, host, start, home } = fixture();
  stale();
  expect(() => host.bind(session, block, "other")).toThrow();
  expect(() => watchHost("../other", { home })).toThrow();
  expect(() => host.start("untrusted-relative")).toThrow();
  const tick = start();
  writeFileSync(file("PAUSE"), "");
  expect(tick()).toBe("PAUSE");
  writeFileSync(file("STOP"), "");
  expect(tick()).toBe("STOP");
  expect(state.checks).toBe(1);
  rmSync(file("PAUSE"));
  rmSync(file("STOP"));
  writeFileSync(file("watchdog-target.json"), JSON.stringify({ ...identity, run, pid: 99 }));
  expect(tick()).toBe("ALERT");
  expect(state.sent).toHaveLength(0);
});

test("wrong session or block never reaches the status query", () => {
  for (const [s, b] of [[session, "other"], ["other", block]]) {
    expect(() => observe(identity, () => ({ session_id: s, block: { block_id: b } }))).toThrow("wrong-target");
  }
});

test("failed or ambiguous delivery cannot replay even across restarts", () => {
  for (const deliver of [() => false, () => { throw Error("timeout"); }]) {
    const { state, stale, start } = fixture();
    stale();
    state.deliver = deliver;
    expect(start()()).toBe("ALERT");
    expect(start()()).toBe("ALERT");
    expect(state.sent).toHaveLength(1);
  }
});

test.skipIf(process.platform === "win32")("CLI uses only structured Rex reads and a matching adapter receipt", () => {
  const { home, file, status, scope } = fixture();
  const script = fileURLToPath(new URL("../plugins/pstack/skills/remote-lanes/scripts/host-watchdog.mjs", import.meta.url));
  const commands = join(home, "commands");
  const adapter = join(home, "safe-adapter");
  const env = {
    ...process.env, HOME: home, PATH: home + delimiter + process.env.PATH,
    PSTACK_RUN: scope.runId, PSTACK_RUNS_DIR: "",
  };
  const call = (...args) => {
    const r = spawnSync(process.execPath, [script, ...args], { cwd: home, env, encoding: "utf8", timeout: 5000 });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    return r.stdout;
  };
  writeFileSync(join(home, "rex"), `#!/bin/sh
echo "$@" >> "${commands}"
case "$2" in
  inspect) echo '${JSON.stringify({ session_id: session, block: { block_id: block } })}' ;;
  call) echo '${JSON.stringify({ records: [report] })}' ;;
  *) exit 9 ;;
esac
`, { mode: 0o755 });
  writeFileSync(adapter, `#!/usr/bin/env node
const request = JSON.parse(require("fs").readFileSync(0, "utf8"));
console.log(JSON.stringify({delivered:true,id:request.id}));
`, { mode: 0o755 });
  rmSync(file("watchdog-target.json"));
  call("bind", run, session, block, "example");
  call("beat", run, "2");
  expect(call("once", run, adapter)).toContain("HEALTHY");
  const heartbeat = JSON.parse(readFileSync(file("heartbeat.json")));
  writeFileSync(file("heartbeat.json"), JSON.stringify({ ...heartbeat, at: 1 }));
  expect(call("once", run, adapter)).toContain("NUDGED");
  expect(call("once", run, adapter)).toContain("ALERT");
  expect(status()).toContain("still-idle");
  writeFileSync(file("FINISHED"), "");
  expect(call("watch", run)).toContain("FINISHED");
  expect(readFileSync(commands, "utf8")).not.toMatch(/send|capture|input|write/);
});
