#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { harnesses, native, parseEntry, providers, resolveEntry } from "../../poteto-mode/scripts/resolve-models.mjs";
import { checkForeignTarget } from "../../poteto-mode/scripts/foreign-launch.mjs";
import { main as laneMain } from "../../lane/scripts/lib/cli.mjs";
import { defaultContext as laneDefaultContext } from "../../lane/scripts/lib/context.mjs";
import { decodeRef } from "../../lane/scripts/lib/drivers/rex.mjs";

const run = (command, args, opts = {}) => spawnSync(command, args, { encoding: "utf8", ...opts });
const json = (r) => { try { return JSON.parse(r.stdout); } catch { return null; } };

export const splitEntries = (args) => args.join(" ").split(/,|\s+(?=[^@\s])/).map((e) => e.trim().replace(/\s+@/, "@")).filter(Boolean);

export function planSeat(entry, { defaultEffort = "low", installed, registry } = {}) {
  const seat = { entry, problems: [] };
  let parsed;
  try {
    parsed = parseEntry(entry, registry?.harnesses);
  } catch (error) {
    return { ...seat, problems: [{ kind: "grammar", detail: error.message }] };
  }
  try {
    const { harness = native, model, effort } = resolveEntry(parsed, { ...registry, defaultEffort });
    Object.assign(seat, { harness, model, effort });
    checkForeignTarget(entry, { harness, model, effort });
  } catch (error) {
    const unknown = /^Unknown harness: (\S+)/.exec(error.message);
    const kind = unknown ? "unregistered" : /runs no .* models/.test(error.message) ? "provider" : "effort";
    seat.problems.push({ kind, detail: error.message, ...(unknown && { harness: unknown[1], installed: installed(unknown[1]) }) });
    return seat;
  }
  const command = (registry?.harnesses ?? harnesses)[seat.harness].command;
  if (!installed(command)) seat.problems.push({ kind: "missing", detail: `${command} is not on PATH` });
  return seat;
}

// A provider's harness name is its default model; any other harness gets the default model of the first provider it serves.
export function defaultEntries({ list = harnesses, catalog = providers, installed = onPath } = {}) {
  return Object.entries(list).filter(([, spec]) => installed(spec.command)).map(([name, spec]) => {
    if (catalog.some((p) => p.harness === name)) return name;
    const served = catalog.find((p) => spec.providers?.[p.id]);
    return served ? `${served.harness}->${name}` : name;
  });
}

const onPath = (command) => run("sh", ["-c", `command -v "$1"`, "sh", command]).status === 0;

export function plan(entries, options = {}) {
  return entries.map((entry) => planSeat(entry, { installed: onPath, ...options }));
}

export const sandboxPath = (env = process.env) => resolve(env.PSTACK_VERIFY_SANDBOX ?? join(env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "pstack-verify", "sandbox"));

const git = (dir, ...args) => {
  const r = run("git", ["-C", dir, ...args]);
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${dir}: ${r.stderr.trim()}`);
  return r.stdout.trim();
};

// A fixed path keeps per-folder trust records, such as Grok's, so a rerun meets no trust prompt.
export function sandbox({ env = process.env, now = Date.now() } = {}) {
  const dir = sandboxPath(env);
  if (!existsSync(join(dir, ".git"))) {
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, "README.md"), "# pstack-verify sandbox\n\nScratch repository for /pstack-verify-agents runs.\n");
    writeFileSync(join(dir, ".gitignore"), ".pstack/\n.lane/\n");
    git(dir, "add", "-A");
    git(dir, "-c", "user.name=pstack-verify", "-c", "user.email=pstack-verify@localhost", "commit", "-q", "-m", "sandbox");
  }
  const dirty = git(dir, "status", "--porcelain");
  if (dirty) throw new Error(`the sandbox at ${dir} has uncommitted changes; look at them with git -C ${dir} status`);
  const checkedOut = new Set(git(dir, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("branch ")).map((l) => l.slice("branch refs/heads/".length)));
  const pruned = [];
  for (const line of git(dir, "for-each-ref", "--format=%(refname:short) %(committerdate:unix)", "refs/heads/").split("\n").filter(Boolean)) {
    const [branch, at] = line.split(" ");
    if (branch === "main" || checkedOut.has(branch) || now - Number(at) * 1000 < 24 * 3600 * 1000) continue;
    git(dir, "branch", "-D", branch);
    pruned.push(branch);
  }
  return { dir, pruned };
}

export const brief = (seats, { task = DEFAULT_TASK } = {}) =>
  `Set this project's arena runners to exactly these agents, one seat each, at low effort unless the entry names one: ${seats.map((s) => s.entry).join(", ")}. An entry whose harness takes no effort setting, or whose model id already ends in a level, runs as written, not as a lower-effort variant. Then throw this in the arena: ${task} Commit the final result on your branch. Don't push.\n`;

export const DEFAULT_TASK = "a dependency-free Node `wc` clone in `wc.mjs` that prints line, word, and byte counts for stdin, separated by spaces like `wc` with no flags, with a `node --test` file in `wc.test.mjs` that covers empty input.";

const rexJson = (args) => json(run("rex", [...args, "--json"])) ?? {};

function readStates(panes) {
  if (!existsSync(panes)) return [];
  return readdirSync(panes).flatMap((name) => {
    try {
      const state = JSON.parse(readFileSync(join(panes, name, "state.json"), "utf8"));
      return [{ ...state, result: existsSync(join(panes, name, "result.md")) }];
    } catch {
      return [];
    }
  });
}

function windowBlockIds(win) {
  if (!win || typeof win !== "object") return [];
  if (Array.isArray(win.block_ids) && win.block_ids.length > 0) {
    return win.block_ids.filter((id) => typeof id === "string" && id.length > 0);
  }
  if (Array.isArray(win.blocks) && win.blocks.length > 0) {
    return win.blocks
      .map((b) => (typeof b === "string" ? b : b?.block_id ?? b?.id))
      .filter((id) => typeof id === "string" && id.length > 0);
  }
  if (Array.isArray(win.layers)) {
    const ids = win.layers
      .flatMap((layer) => (Array.isArray(layer?.blocks) ? layer.blocks : []))
      .map((b) => (typeof b === "string" ? b : b?.block_id ?? b?.id))
      .filter((id) => typeof id === "string" && id.length > 0);
    if (ids.length > 0) return ids;
  }
  return typeof win.focused_block_id === "string" && win.focused_block_id.length > 0 ? [win.focused_block_id] : [];
}

function decodeRexRef(raw) {
  if (typeof raw !== "string" || !raw) return null;
  try {
    return decodeRef(raw);
  } catch {
    return null;
  }
}

async function pollLaneStatus({ cwd = process.cwd(), env = process.env, home, driverFor } = {}) {
  let stdout = "";
  let stderr = "";
  const ctx = laneDefaultContext({
    cwd,
    env,
    ...(home ? { home } : env.HOME ? { home: env.HOME } : {}),
    ...(driverFor ? { driverFor } : {}),
    stdout: { write(chunk) { stdout += String(chunk); return true; } },
    stderr: { write(chunk) { stderr += String(chunk); return true; } },
  });
  ctx.stdin = "";
  let status;
  try {
    status = await laneMain(["status", "--all", "--json"], ctx);
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
  if (status !== 0) {
    return { ok: false, error: (stderr || stdout).trim().slice(0, 300) || `lane status exited with ${status}` };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    return { ok: false, error: `lane status returned invalid JSON: ${error?.message ?? String(error)}` };
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.agents)) {
    return { ok: false, error: "lane status returned unexpected JSON shape (missing agents array)" };
  }
  return { ok: true, report: parsed };
}

export async function watch({ log, stop, panes, intervalMs = 1000, maxMs = 2 * 3600 * 1000, rex = rexJson, lane, cwd = process.cwd(), env = process.env, home, driverFor } = {}) {
  const seen = new Map();
  const emit = (key, value, event) => {
    const text = JSON.stringify(value);
    if (seen.get(key) === text) return;
    seen.set(key, text);
    appendFileSync(log, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);
  };
  const pollLane = lane ?? (() => pollLaneStatus({ cwd, env, home, driverFor }));
  const end = Date.now() + maxMs;
  while (Date.now() < end && !existsSync(stop)) {
    for (const { session_id: session, label: sessionLabel } of rex(["session", "list"]).sessions ?? []) {
      emit(`session ${session}`, sessionLabel, { kind: "session", session, label: sessionLabel });
      const windows = rex(["window", "ls", "-s", session]).windows ?? [];
      let blocksByWindow = null;
      for (const w of windows) {
        let paneIds = windowBlockIds(w);
        if (paneIds.length === 0) {
          if (!blocksByWindow) {
            const inspected = rex(["session", "inspect", session]);
            const list = Array.isArray(inspected?.windows) ? inspected.windows : [];
            blocksByWindow = new Map(list.map((iw) => [iw?.window_id ?? iw?.id, windowBlockIds(iw)]));
          }
          paneIds = blocksByWindow.get(w.window_id) ?? [];
        }
        emit(`window ${w.window_id}`, { label: w.label, panes: paneIds }, { kind: "tab", session, window: w.window_id, panes: paneIds, label: w.label });
      }
    }
    const res = await pollLane();
    if (!res || !res.ok) {
      const detail = res?.error ?? "lane status failed";
      emit("status_error", detail, { kind: "status_error", detail });
    } else {
      seen.delete("status_error");
      for (const a of res.report.agents) {
        emit(`agent ${a.pane_id}`, a.status, { kind: "status", pane: a.pane_id, worktree: a.worktree, workdir: a.workdir, status: a.status });
      }
      const unreachable = Array.isArray(res.report.unreachable) ? [...res.report.unreachable].sort() : [];
      if (unreachable.length > 0 || seen.has("unreachable")) {
        emit("unreachable", unreachable, { kind: "unreachable", hosts: unreachable });
      }
    }
    for (const s of readStates(panes)) {
      const { name, mux, harness, model, effort, access, worktree, ids, result } = s;
      emit(`seat ${name}`, { mux, worktree, ids, result }, { kind: "seat", name, mux, harness, model, effort, access, worktree, ids, result });
    }
    if (existsSync(stop)) break;
    await new Promise((done) => setTimeout(done, intervalMs));
  }
}

// The worktree list is shared by every checkout, so it also catches an Agent-tool worktree under the coordinator's own checkout.
export function judge(events, seats, { sandboxDir, userSession, worktrees = [], mux } = {}) {
  const seen = new Map();
  for (const e of events.filter((e) => e.kind === "seat")) seen.set(e.name, { ...seen.get(e.name), ...e });
  const launched = [...seen.values()];
  const tabs = (ref) => events
    .filter((e) => e.kind === "tab" && (
      ref.windowId ? e.window === ref.windowId : Boolean(ref.blockId) && Array.isArray(e.panes) && e.panes.includes(ref.blockId)
    ))
    .map((e) => e.label);
  const statuses = (rawPane, blockId) => events
    .filter((e) => e.kind === "status" && (
      e.pane === rawPane || (Boolean(blockId) && (e.pane === blockId || decodeRexRef(e.pane)?.blockId === blockId))
    ))
    .map((e) => e.status);
  const unclaimed = new Set(launched.map((s) => s.name));
  const rows = seats.map((seat) => {
    const match = launched.find((s) => unclaimed.has(s.name) && s.harness === seat.harness && s.model === seat.model);
    if (!match) return { entry: seat.entry, ok: false, checks: { launched: false } };
    unclaimed.delete(match.name);
    const effectiveMux = match.mux ?? mux;
    if (effectiveMux && effectiveMux !== "rex") {
      return { entry: seat.entry, name: match.name, status: "not checked", reason: `multiplexer is ${effectiveMux}, not rex` };
    }
    const decoded = decodeRexRef(match.ids?.pane);
    if (!decoded) {
      return { entry: seat.entry, name: match.name, status: "not checked", reason: "pane reference could not be decoded as a Rex reference" };
    }
    const labels = tabs(decoded);
    const checks = {
      launched: true,
      effort: (match.effort ?? null) === (seat.effort ?? null),
      lane: match.access !== "write" || Boolean(match.worktree?.lane),
      tabShown: labels.length > 0,
      statusDone: statuses(match.ids?.pane, decoded.blockId).includes("done"),
      result: Boolean(match.result),
    };
    return { entry: seat.entry, name: match.name, ok: Object.values(checks).every(Boolean), checks, labels };
  });
  const sessionNames = events.filter((e) => e.kind === "session" && e.session === userSession).map((e) => e.label);
  const plainWorktrees = [...new Set([
    ...(sandboxDir && existsSync(join(sandboxDir, ".claude", "worktrees")) ? readdirSync(join(sandboxDir, ".claude", "worktrees")) : []),
    ...worktrees.filter((path) => /[\\/]\.claude[\\/]worktrees[\\/]/.test(path)).map((path) => basename(path)),
  ])];
  const unreachableHosts = [...new Set(
    events.filter((e) => e.kind === "unreachable").flatMap((e) => (Array.isArray(e.hosts) ? e.hosts : [])),
  )].sort();
  const run = {
    userSessionKept: new Set(sessionNames).size <= 1,
    noPlainWorktrees: plainWorktrees.length === 0,
    noStraySeats: unclaimed.size === 0,
  };
  return { ok: rows.every((r) => r.ok === true) && Object.values(run).every(Boolean), seats: rows, run, strays: [...unclaimed], plainWorktrees, unreachableHosts };
}

export const readLog = (log) => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));

export function resolveUserSession(given, { env = process.env, rex = rexJson } = {}) {
  if (given?.startsWith("block:")) return rex(["block", "inspect", "-s", given, given])?.session_id ?? given;
  if (given) return given;
  return env.REX_SESSION || rex(["whoami"])?.session_id || undefined;
}

const usage = `usage: verify-agents.mjs plan <entry>...
       verify-agents.mjs sandbox
       verify-agents.mjs brief <entry>...
       verify-agents.mjs watch --log <file> --stop <file> --panes <dir>
       verify-agents.mjs judge --log <file> [--user-session <id>] <entry>...`;

// stderr, because a shell redirect that caused a problem also swallows stdout.
const report = (planned, kind) => {
  const found = planned.flatMap(({ entry, problems }) => problems.filter((p) => !kind || p.kind === kind).map((p) => `${entry}: ${p.kind}: ${p.detail}`));
  for (const line of found) console.error(line);
  return found.length;
};

export async function main(argv) {
  const [command, ...rest] = argv;
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
    log: { type: "string" }, stop: { type: "string" }, panes: { type: "string" }, "user-session": { type: "string" },
  } });
  const seats = () => plan(positionals.length ? splitEntries(positionals) : defaultEntries());
  if (command === "plan") {
    const planned = seats();
    console.log(JSON.stringify(planned, null, 2));
    report(planned);
    return planned.every((s) => !s.problems.length) ? 0 : 2;
  }
  if (command === "sandbox") return console.log(JSON.stringify(sandbox(), null, 2)), 0;
  if (command === "brief") {
    const planned = seats();
    if (report(planned, "grammar")) return 2;
    return process.stdout.write(brief(planned)), 0;
  }
  if (command === "watch" && values.log && values.stop && values.panes) {
    await watch(values);
    return 0;
  }
  if (command === "judge" && values.log) {
    const sandboxDir = sandboxPath();
    const worktrees = existsSync(join(sandboxDir, ".git")) ? git(sandboxDir, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice("worktree ".length)) : [];
    const planned = seats();
    if (report(planned, "grammar")) return 2;
    const verdict = judge(readLog(values.log), planned, { sandboxDir, userSession: resolveUserSession(values["user-session"]), worktrees });
    console.log(JSON.stringify(verdict, null, 2));
    return verdict.ok ? 0 : 1;
  }
  throw new Error(usage);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
