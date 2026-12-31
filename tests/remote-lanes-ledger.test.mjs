import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.versions.bun) {
  const { test } = await import("bun:test");
  test("remote lane events and the Run Monitor under Node", () => {
    const result = spawnSync("node", ["--test", fileURLToPath(import.meta.url)], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }, 60000);
} else {
  const { test } = await import("node:test");
  const { DatabaseSync } = await import("node:sqlite");
  const skills = new URL("../plugins/pstack/skills/", import.meta.url);
  const ledger = new URL("poteto-mode/scripts/ledger.mjs", skills);
  const poll = fileURLToPath(new URL("remote-lanes/scripts/poll.sh", skills));
  const { startRun, readRun, leafDbPath } = await import(ledger);
  const { buildSnapshot } = await import(new URL("pstack-monitor/scripts/query.mjs", skills));
  const { watchHost } = await import(new URL("remote-lanes/scripts/host-watchdog.mjs", skills));

  function fixture(t) {
    const home = mkdtempSync(join(tmpdir(), "remote lanes ledger-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const project = join(home, "project");
    mkdirSync(project);
    const scope = { runId: "wave", runsDir: join(home, "runs") };
    const env = {
      ...process.env, HOME: home, USERPROFILE: home, PATH: home + delimiter + process.env.PATH,
      PSTACK_RUN: "", PSTACK_RUNS_DIR: "", PSTACK_AGENT: "", PSTACK_AGENT_ID: "",
      CLAUDE_CONFIG_DIR: "", CODEX_HOME: "",
    };
    startRun({ ...scope, rootAgentId: "controller", host: "local", worktree: project });
    function status(ctx, handle, host, kind, detail = "") {
      execFileSync(process.execPath, [
        fileURLToPath(ledger), "status", handle, kind, detail, "--host", host, "--agent", handle,
        "--run", ctx.runId, "--runs-dir", ctx.runsDir,
      ], { env, cwd: home });
    }
    function watch(...args) {
      return execFileSync("bash", [poll, ...args], { cwd: home, env, encoding: "utf8", timeout: 15000 });
    }
    const args = [join(home, "state"), project, "wave-", "1", "1"];
    return { home, scope, env, status, watch, args };
  }

  function leafKinds(ctx, agentId) {
    const db = new DatabaseSync(leafDbPath(ctx.runId, agentId, ctx), { readOnly: true });
    try {
      return db.prepare("SELECT kind FROM lane_status ORDER BY seq_ms").all().map(row => row.kind);
    } finally {
      db.close();
    }
  }

  test("the project pointer selects live leaves and lane driver pulls for the full Run Monitor", {
    skip: process.platform === "win32",
  }, (t) => {
    const { home, scope, status, watch, args } = fixture(t);
    const remote = { ...scope, runsDir: join(home, "remote", "runs") };
    startRun({ ...remote, host: "build", worktree: home, writePointer: false });
    const script = (name, body) => writeFileSync(join(home, name), "#!/bin/sh\n" + body, { mode: 0o755 });
    script("ssh", 'touch "$HOME/unexpected-ssh"\nexit 1\n');
    script("lane", `case "$1" in
  --version) echo "lane v10.0.0 (test.mjs)" ;;
  --api-path) echo "$HOME/api.mjs" ;;
  status) echo "wave-build@build waiting" ;;
  capture) echo "Enter to confirm" ;;
  *) exit 1 ;;
esac
`);
    writeFileSync(join(home, "api.mjs"), `
      import { spawnSync } from "node:child_process";
      import { existsSync } from "node:fs";
      export const apiVersion = 1;
      export function defaultContext() {
        return { ioFor(host) {
          return { exec([program, ...args], { timeoutMs }) {
            if (host !== "build" || program !== "node" || existsSync(process.env.HOME + "/offline"))
              throw Error("unreachable");
            const result = spawnSync(process.execPath, args, {
              env: { ...process.env, PSTACK_RUNS_DIR: ${JSON.stringify(remote.runsDir)} },
              timeout: timeoutMs, encoding: "utf8",
            });
            return { code: result.status, stdout: result.stdout, stderr: result.stderr };
          }};
        }};
      }
    `);
    const localEvents = [["START"], ["PR", "42 https://example.test/pull/1"], ["QUESTION", "which base?"]];
    const remoteEvents = [["START"], ["BLOCKED", "CI"], ["FLAKE", "https://example.test/issues/7"]];
    for (const event of localEvents) status(scope, "wave-local", "local", ...event);
    for (const event of remoteEvents) status(remote, "wave-build", "build", ...event);
    status(remote, "other-build", "build", "DONE");
    assert.deepEqual(leafKinds(scope, "wave-local"), ["START", "PR", "QUESTION"]);
    assert.deepEqual(leafKinds(remote, "wave-build"), ["START", "BLOCKED", "FLAKE"]);
    assert.ok(buildSnapshot(remote).alerts.some(alert => alert.kind === "BLOCKED"));
    const first = watch(...args, "build", "absent");
    assert.match(first, /^CHANGED at /);
    for (const [host, handle, events] of [["local", "wave-local", localEvents], ["build", "wave-build", remoteEvents]]) {
      for (const event of events) assert.ok(first.includes(`> ${host}:${handle} ${event.join(" ")}\n`), first);
    }
    assert.doesNotMatch(first, /other-build/);
    assert.match(first, /> UNREACHABLE absent never\n/);
    assert.match(first, /> WAITING:\n> wave-build@build waiting\n> DIALOGS:\n> wave-build dialog\n> PRS:/);
    status(remote, "wave-build", "build", "LANDING", "https://example.test/pull/9");
    status(remote, "wave-build", "build", "DONE", "https://example.test/pull/9");
    const second = watch(...args, "build", "absent");
    assert.match(second, /> build:wave-build LANDING https:\/\/example.test\/pull\/9/);
    assert.match(second, /> build:wave-build DONE https:\/\/example.test\/pull\/9/);
    assert.doesNotMatch(second, /START|QUESTION|FLAKE|UNREACHABLE/);
    const synced = readRun(scope).sync_watermarks.find(row => row.host === "build").last_sync_at;
    assert.ok(synced);
    writeFileSync(join(home, "offline"), "");
    const down = watch(...args, "build", "absent");
    assert.ok(down.includes(`> UNREACHABLE build ${synced}\n`), down);
    assert.doesNotMatch(down, /< build:/);
    const snapshot = buildSnapshot(scope);
    const lanes = snapshot.events.filter(event => event.type === "lane.status").map(event => event.data);
    assert.deepEqual(lanes.filter(row => row.handle === "wave-local").map(row => row.kind), ["START", "PR", "QUESTION"]);
    assert.deepEqual(lanes.filter(row => row.handle === "wave-build").map(row => row.kind),
      ["START", "BLOCKED", "FLAKE", "LANDING", "DONE"]);
    assert.equal(snapshot.missing.unreachableHosts.find(row => row.host === "build").lastSyncAt, synced);
    rmSync(join(home, "offline"));
    status(remote, "wave-build", "build", "RESUMED", "after outage");
    const resumed = watch(...args, "build", "absent");
    assert.ok(resumed.includes(`< UNREACHABLE build ${synced}\n`), resumed);
    assert.match(resumed, /> build:wave-build RESUMED after outage\n/);
    assert.doesNotMatch(resumed, /LANDING|DONE/);
    assert.equal(existsSync(join(home, "unexpected-ssh")), false);
    assert.equal(existsSync(join(home, "lanes")), false);
  });

  test("run and directory flags take precedence over the environment and survive restart", {
    skip: process.platform === "win32",
  }, (t) => {
    const { home, scope, status, watch, args, env } = fixture(t);
    writeFileSync(join(home, "lane"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    env.PSTACK_RUN = "another";
    env.PSTACK_AGENT_ID = "sibling";
    env.PSTACK_RUNS_DIR = join(home, "other runs");
    status({ runId: env.PSTACK_RUN, runsDir: env.PSTACK_RUNS_DIR }, "wave-other", "local", "IDLE");
    status(scope, "wave-local", "local", "QUESTION", "first line\nsecond line");
    assert.match(watch(...args), /> local:wave-other IDLE/);
    const selected = watch("--run", scope.runId, ...args, "--runs-dir", scope.runsDir);
    assert.match(selected, /> local:wave-local QUESTION first line second line\n/);
    assert.doesNotMatch(selected, /> local:wave-other/);
    assert.match(selected, /  bash .* --run wave .* --runs-dir .*runs\n$/);
  });

  test("watchdog alerts re-arm after a healthy heartbeat and preserve the existing Run DB", (t) => {
    const { home, scope } = fixture(t);
    const run = "wave-host";
    mkdirSync(join(home, "lanes", run), { recursive: true });
    let time = Date.now();
    const inspect = () => ({ pid: 7, name: "agent", state: "done" });
    const host = watchHost(run, { ...scope, home, now: () => time, inspect });
    host.bind("session:12345678-1234-1234-1234-123456789012", "block:87654321-4321-4321-4321-210987654321", "agent");
    host.beat(1);
    const tick = host.start();
    for (let i = 0; i < 2; i++) {
      time += 15 * 60_000;
      assert.equal(tick(), "ALERT");
      assert.equal(tick(), "ALERT");
      host.beat(1);
      assert.equal(tick(), "HEALTHY");
    }
    const snapshot = buildSnapshot(scope);
    assert.equal(snapshot.run.rootAgentId, "controller");
    const rows = snapshot.events.filter(e => e.type === "lane.status").map(e => e.data);
    assert.deepEqual(rows.map(({ handle, kind, detail }) => [handle, kind, detail]), [
      ["wave-host-supervisor", "ALERT", "no-safe-channel"],
      ["wave-host-supervisor", "ALERT", "no-safe-channel"],
    ]);
    assert.deepEqual(readdirSync(join(home, "lanes")), [run]);
  });
}
