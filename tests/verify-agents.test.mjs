import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeRef } from "../plugins/pstack/skills/lane/scripts/lib/drivers/rex.mjs";
import { brief, defaultEntries, judge, planSeat, readLog, resolveUserSession, sandbox, splitEntries, watch } from "../plugins/pstack/skills/pstack-verify-agents/scripts/verify-agents.mjs";

const directories = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "pstack-verify-test-"));
  directories.push(dir);
  return dir;
};

const all = () => true;

test("entries split on commas and spaces, and an effort typed as its own word joins its entry", () => {
  expect(splitEntries(["claude", "muse->pi", "@max,", "gpt-6.1-sol->opencode@high,codex"])).toEqual(["claude", "muse->pi@max", "gpt-6.1-sol->opencode@high", "codex"]);
});

test("a seat resolves at low effort unless the entry names one, and a harness without effort gets none", () => {
  expect(planSeat("muse", { installed: all })).toEqual({ entry: "muse", harness: "muse", model: "muse-wonder-full-1.0", effort: "low", problems: [] });
  expect(planSeat("claude@max", { installed: all })).toMatchObject({ harness: "claude", model: "opus", effort: "max", problems: [] });
  expect(planSeat("agy", { installed: all })).toMatchObject({ harness: "agy", model: "gemini-3.8-flash", effort: "low", problems: [] });
  expect(planSeat("gpt-6.1-sol->opencode", { installed: all })).toMatchObject({ harness: "opencode", effort: null, problems: [] });
});

test("each kind of problem is named, and an unregistered harness says whether it is installed", () => {
  expect(planSeat("muse->kimi", { installed: (c) => c === "kimi" }).problems).toEqual([
    expect.objectContaining({ kind: "unregistered", harness: "kimi", installed: true }),
  ]);
  expect(planSeat("muse->pi", { installed: all }).problems[0]).toMatchObject({ kind: "provider" });
  expect(planSeat("opus->codex", { installed: all }).problems[0].kind).toBe("provider");
  expect(planSeat("grok@max", { installed: all }).problems[0].kind).toBe("effort");
  expect(planSeat("codex:gpt-6.1-sol", { installed: all }).problems[0]).toMatchObject({ kind: "grammar" });
  expect(planSeat("codex", { installed: () => false }).problems).toEqual([{ kind: "missing", detail: "codex is not on PATH" }]);
});

test("with no entries, each installed harness gets a seat, and a multi-provider one runs its first provider's default", () => {
  const list = { codex: { command: "codex" }, muse: { command: "muse" }, pi: { command: "pi", providers: { openai: "openai-codex/{model}" } } };
  expect(defaultEntries({ list, installed: (c) => c !== "muse" })).toEqual(["codex", "codex->pi"]);
});

test("the brief names a task and the seats, not the skill or the scripts", () => {
  const text = brief([{ entry: "codex" }, { entry: "muse->pi@max" }]);
  expect(text).toContain("codex, muse->pi@max");
  expect(text).toContain("runs as written, not as a lower-effort variant");
  expect(text).not.toMatch(/arena skill|pane-agent|lane|\/pstack/i);
});

const rexRef = (name, overrides = {}) => encodeRef({
  v: 1, kind: "pane", host: null, sessionId: "s-run", windowId: `w-${name}`, blockId: `b-${name}`, ...overrides,
});
const seat = (name, harness, model, extra = {}) => ({
  kind: "seat", name, mux: "rex", harness, model, effort: "low", access: "write",
  worktree: { path: `/s__worktrees/pstack-${name}`, lane: `pstack-${name}` }, ids: { pane: rexRef(name) }, result: true, ...extra,
});
const tab = (name, label, extra = {}) => ({ kind: "tab", window: `w-${name}`, panes: [`b-${name}`], label, ...extra });
const status = (name, value) => ({ kind: "status", pane: rexRef(name), status: value });
const planned = [
  { entry: "codex", harness: "codex", model: "gpt-6.1-sol", effort: "low" },
  { entry: "claude", harness: "claude", model: "opus", effort: "low" },
];
const good = [
  { kind: "session", session: "s-user", label: "mine" },
  seat("arena-codex", "codex", "gpt-6.1-sol"), seat("arena-claude", "claude", "opus"),
  tab("arena-codex", "🤖 arena-codex"), tab("arena-claude", "🤖 arena-claude"),
  status("arena-codex", "done"), tab("arena-codex", "✅ arena-codex"),
  status("arena-claude", "done"), tab("arena-claude", "✅ arena-claude"),
];

test("a run where every seat used lane and held its done icon passes", () => {
  const verdict = judge(good, planned, { userSession: "s-user" });
  expect(verdict.ok).toBe(true);
  expect(verdict.seats.map((s) => s.name)).toEqual(["arena-codex", "arena-claude"]);
  expect(verdict.unreachableHosts).toEqual([]);
});

test("a done icon replaced afterwards, a git worktree, a missing seat, and a renamed session each fail", () => {
  const flipped = judge([...good, tab("arena-codex", "💬 arena-codex")], planned, { userSession: "s-user" });
  expect(flipped.seats[0].checks).toMatchObject({ tabDone: true, tabStayedDone: false });
  const git = judge([...good, seat("arena-claude", "claude", "opus", { worktree: { path: "/s__worktrees/pstack-arena-claude" } })], planned, { userSession: "s-user" });
  expect(git.seats[1].checks.lane).toBe(false);
  const native = judge(good.filter((e) => !String(e.name ?? e.window ?? e.pane).includes("claude")), planned, { userSession: "s-user" });
  expect(native.seats[1]).toEqual({ entry: "claude", ok: false, checks: { launched: false } });
  const renamed = judge([...good, { kind: "session", session: "s-user", label: "arena-codex" }], planned, { userSession: "s-user" });
  expect(renamed).toMatchObject({ ok: false, run: { userSessionKept: false } });
  for (const verdict of [flipped, git, native]) expect(verdict.ok).toBe(false);
});

test("an Agent-tool worktree in the sandbox and an unplanned seat fail the run", () => {
  const dir = scratch();
  mkdirSync(join(dir, ".claude", "worktrees", "agent-1"), { recursive: true });
  const verdict = judge([...good, seat("extra", "grok", "grok-4.7")], planned, { sandboxDir: dir, userSession: "s-user" });
  expect(verdict).toMatchObject({ ok: false, run: { noPlainWorktrees: false, noStraySeats: false }, strays: ["extra"], plainWorktrees: ["agent-1"] });
  const elsewhere = judge(good, planned, { userSession: "s-user", worktrees: ["/s", "/s__worktrees/verify-1", "/s__worktrees/verify-1/.claude/worktrees/agent-2"] });
  expect(elsewhere).toMatchObject({ ok: false, run: { noPlainWorktrees: false }, plainWorktrees: ["agent-2"] });
});

const gitIn = (dir, ...args) => spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" }).stdout.trim();

test("the sandbox is made once, refuses uncommitted changes, and drops only old branches nothing has checked out", () => {
  const env = { PSTACK_VERIFY_SANDBOX: join(scratch(), "sandbox") };
  const { dir } = sandbox({ env });
  expect(gitIn(dir, "log", "--format=%s")).toBe("sandbox");
  expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe(".pstack/\n.lane/\n");
  for (const b of ["old", "fresh"]) gitIn(dir, "branch", b);
  const later = Date.now() + 23 * 3600 * 1000;
  expect(sandbox({ env, now: later }).pruned).toEqual([]);
  expect(sandbox({ env, now: Date.now() + 25 * 3600 * 1000 }).pruned.sort()).toEqual(["fresh", "old"]);
  writeFileSync(join(dir, "README.md"), "edited\n");
  expect(() => sandbox({ env })).toThrow("uncommitted changes");
});

test("a seat cut short by a shell redirect is a grammar problem that says to quote it", () => {
  expect(planSeat("muse-", { installed: all }).problems[0]).toMatchObject({ kind: "grammar", detail: expect.stringContaining("quote the entry") });
});

test("brief and judge refuse an entry cut short by a redirect, on stderr, since the redirect took stdout", () => {
  const dir = scratch();
  const log = join(dir, "log.jsonl");
  writeFileSync(log, "");
  const cli = fileURLToPath(new URL("../plugins/pstack/skills/pstack-verify-agents/scripts/verify-agents.mjs", import.meta.url));
  for (const args of [["brief", "claude", "codex-"], ["judge", "--log", log, "--user-session", "s", "claude", "codex-"]]) {
    const run = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { ...process.env, PSTACK_VERIFY_SANDBOX: join(dir, "none") } });
    expect(run.status).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("codex-: grammar:");
  }
});

test("resolveUserSession accepts a session ID, resolves a block ID, and falls back to REX_SESSION or rex whoami", () => {
  const calls = [];
  const rex = (args) => {
    calls.push(args);
    if (args[0] === "whoami") return { session_id: "session:from-whoami" };
    if (args[0] === "block" && args[1] === "inspect") return { session_id: "session:from-block" };
    return {};
  };
  expect(resolveUserSession("session:explicit", { env: {}, rex })).toBe("session:explicit");
  expect(resolveUserSession("block:abc", { env: {}, rex })).toBe("session:from-block");
  expect(resolveUserSession("", { env: { REX_SESSION: "session:from-env" }, rex })).toBe("session:from-env");
  expect(resolveUserSession(undefined, { env: {}, rex })).toBe("session:from-whoami");
  expect(calls).toEqual([["block", "inspect", "-s", "block:abc", "block:abc"], ["whoami"]]);
});

test("judge decodes opaque Rex pane and window refs against native events, handles moved focus, and marks non-Rex or undecodable refs as not checked", () => {
  const paneRef = encodeRef({ v: 1, kind: "pane", host: null, sessionId: "s-run", windowId: null, blockId: "b-pane-1" });
  const windowRef = encodeRef({ v: 1, kind: "window", host: null, sessionId: "s-run", windowId: "w-win-1", blockId: "b-win-1" });
  const seats = [
    { entry: "codex", harness: "codex", model: "gpt-6.1-sol", effort: "low" },
    { entry: "claude", harness: "claude", model: "opus", effort: "low" },
  ];
  const events = [
    { kind: "session", session: "s-user", label: "mine" },
    seat("pane-seat", "codex", "gpt-6.1-sol", { ids: { pane: paneRef } }),
    seat("win-seat", "claude", "opus", { ids: { pane: windowRef } }),
    { kind: "tab", window: "w-pane-1", panes: ["b-pane-1", "b-pane-other"], label: "🤖 pane-seat" },
    { kind: "status", pane: paneRef, status: "done" },
    { kind: "tab", window: "w-pane-1", panes: ["b-pane-1", "b-pane-other"], label: "✅ pane-seat" },
    { kind: "tab", window: "w-win-1", panes: ["b-win-1", "b-win-focused"], label: "🤖 win-seat" },
    { kind: "status", pane: encodeRef({ v: 1, kind: "pane", host: null, sessionId: "s-run", windowId: null, blockId: "b-win-1" }), status: "done" },
    { kind: "tab", window: "w-win-1", panes: ["b-win-focused", "b-win-1"], label: "✅ win-seat" },
  ];
  const verdict = judge(events, seats, { userSession: "s-user" });
  expect(verdict.ok).toBe(true);
  for (const row of verdict.seats) {
    expect(row.checks).toMatchObject({ tabShown: true, tabDone: true, tabStayedDone: true, statusDone: true });
  }

  const nonRex = judge(
    [{ kind: "session", session: "s-user", label: "mine" }, seat("tmux-seat", "codex", "gpt-6.1-sol", { mux: "tmux", ids: { pane: "tmux:window:@1:%1:1" } })],
    [seats[0]],
    { userSession: "s-user" },
  );
  expect(nonRex.seats[0]).toMatchObject({ entry: "codex", name: "tmux-seat", status: "not checked", reason: expect.stringContaining("tmux") });
  expect(nonRex.seats[0].ok).toBeUndefined();
  expect(nonRex.ok).toBe(false);

  const undecodable = judge(
    [{ kind: "session", session: "s-user", label: "mine" }, seat("raw-seat", "codex", "gpt-6.1-sol", { ids: { pane: "b-raw-native" } })],
    [seats[0]],
    { userSession: "s-user" },
  );
  expect(undecodable.seats[0]).toMatchObject({ entry: "codex", name: "raw-seat", status: "not checked", reason: expect.stringMatching(/decode/i) });
  expect(undecodable.seats[0].ok).toBeUndefined();
  expect(undecodable.ok).toBe(false);
});

test("watch records member pane ids on tab events, mux on seat events, opaque lane pane_id, and unreachable hosts", () => {
  const dir = scratch();
  const log = join(dir, "log.jsonl");
  const stop = join(dir, "stop");
  const panes = join(dir, "panes");
  const seatDir = join(panes, "arena-codex");
  mkdirSync(seatDir, { recursive: true });
  const paneRef = encodeRef({ v: 1, kind: "pane", host: null, sessionId: "s-run", windowId: null, blockId: "b-1" });
  writeFileSync(join(seatDir, "state.json"), JSON.stringify({
    name: "arena-codex", mux: "rex", harness: "codex", model: "gpt-6.1-sol", effort: "low", access: "write",
    worktree: { path: "/s__worktrees/pstack-arena-codex", lane: "pstack-arena-codex" }, ids: { pane: paneRef },
  }));
  writeFileSync(join(seatDir, "result.md"), "done\n");
  const rex = (args) => {
    if (args[0] === "session" && args[1] === "list") return { sessions: [{ session_id: "s-run", label: "run" }] };
    if (args[0] === "window" && args[1] === "ls") return { windows: [{ window_id: "w-1", label: "✅ arena-codex" }] };
    if (args[0] === "session" && args[1] === "inspect") return { windows: [{ window_id: "w-1", layers: [{ blocks: [{ block_id: "b-1" }, { block_id: "b-2" }] }] }] };
    return {};
  };
  let polls = 0;
  const lane = () => {
    polls += 1;
    if (polls === 1) return { agents: [{ pane_id: paneRef, status: "done" }], unreachable: ["box-b", "box-a"] };
    writeFileSync(stop, "");
    return { agents: [{ pane_id: paneRef, status: "done" }], unreachable: [] };
  };
  watch({ log, stop, panes, intervalMs: 1, rex, lane });
  const events = readLog(log);
  expect(events.find((e) => e.kind === "tab")).toMatchObject({ window: "w-1", panes: ["b-1", "b-2"], label: "✅ arena-codex" });
  expect(events.find((e) => e.kind === "seat")).toMatchObject({ name: "arena-codex", mux: "rex", ids: { pane: paneRef } });
  expect(events.filter((e) => e.kind === "unreachable").map((e) => e.hosts)).toEqual([["box-a", "box-b"], []]);
  const verdict = judge(events, [{ entry: "codex", harness: "codex", model: "gpt-6.1-sol", effort: "low" }], { userSession: "s-user" });
  expect(verdict.ok).toBe(true);
  expect(verdict.unreachableHosts).toEqual(["box-a", "box-b"]);
});

test("watch invokes real lane.mjs status --all --json and records unreachable hosts from isolated XDG state", () => {
  const dir = scratch();
  const log = join(dir, "log.jsonl");
  const stop = join(dir, "stop");
  const panes = join(dir, "panes");
  const xdgConfig = join(dir, "xdg-config");
  const xdgState = join(dir, "xdg-state");
  const home = join(dir, "home");
  const pointersDir = join(xdgState, "lane", "pointers");
  mkdirSync(pointersDir, { recursive: true });
  writeFileSync(join(pointersDir, "offline.json"), JSON.stringify({
    handle: "pstack-offline", project: "demo/repo", host: "offline-box", mux: "rex", worktree: "/remote/wt",
  }));
  const prev = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME };
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = xdgConfig;
  process.env.XDG_STATE_HOME = xdgState;
  try {
    watch({
      log,
      stop,
      panes,
      intervalMs: 1,
      rex: () => {
        writeFileSync(stop, "");
        return {};
      },
    });
  } finally {
    for (const [key, val] of Object.entries(prev)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
  const events = readLog(log);
  expect(events.filter((e) => e.kind === "unreachable")).toEqual([
    expect.objectContaining({ kind: "unreachable", hosts: ["offline-box"] }),
  ]);
  expect(judge(events, [], { userSession: "s-user" }).unreachableHosts).toEqual(["offline-box"]);
});
