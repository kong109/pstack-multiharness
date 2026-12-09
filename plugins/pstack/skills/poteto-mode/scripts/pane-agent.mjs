#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, stripVTControlCharacters } from "node:util";

import { loadDriver } from "../../lane/scripts/lib/drivers/index.mjs";
import { detectMux as selectDetectMux, selectDriver } from "../../lane/scripts/lib/drivers/select.mjs";
import { NAME, fill, checkForeignRequest, protocolPointer, withWorkerKickoff } from "./foreign-launch.mjs";
import { harnesses } from "./resolve-models.mjs";
import { classifierEnabled, classifyScreen, screenSettle } from "./screen-classifier.mjs";

const TURN_START_MS = 90_000;
const turnPending = (state, now) => Boolean(state.awaitTurn) && (state.turnAt === undefined || now - state.turnAt < TURN_START_MS);
const DEFAULT_WAIT_MS = 1_800_000;
const RESULT_TEXT_LIMIT = 200_000;
const SCREEN_LINES = 60;
const SCREEN_POLL_MS = 2_000;
const QUIET_MS = 15_000;
// The line ends with Enter, which confirms a menu's highlighted option, so typing waits for a confident read that no dialog is open.
const PARENT_CLEAR_MIN_CONFIDENCE = 0.7;

const VALID_MUXES = new Set(["rex", "tuios", "herdr", "tmux"]);
const PARENT_PANE_ENV = {
  herdr: "HERDR_PANE_ID",
  tuios: "TUIOS_PANE_ID",
  tmux: "TMUX_PANE",
  rex: "REX_BLOCK",
};
const KEY_ALIASES = {
  esc: "Escape",
  escape: "Escape",
  enter: "Enter",
  return: "Enter",
  bspace: "BSpace",
  backspace: "BSpace",
  "c-c": "C-c",
  "c-d": "C-d",
};

export const script = fileURLToPath(import.meta.url);

export const panesRoot = (env = process.env) => resolve(env.PSTACK_PANES_DIR ?? join(realpathSync(tmpdir()), "pstack-panes"));

export function sh(cmd, args, { timeoutMs, input, cwd } = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: timeoutMs, input, cwd, maxBuffer: 32 * 1024 * 1024 });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr || r.error?.message || "", timedOut: r.error?.code === "ETIMEDOUT" };
}

function ownedPrivateDir(root) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const info = lstatSync(root);
  const foreign = typeof process.getuid === "function" && (info.uid !== process.getuid() || (info.mode & 0o022) !== 0);
  if (!info.isDirectory() || info.isSymbolicLink() || foreign) {
    throw new Error(`${root} must be a directory you own that no one else can write to; set PSTACK_PANES_DIR to a private path`);
  }
}

const systemClock = {
  now: Date.now,
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
};

export function harnessArgs(harness, { model, effort, access, run }) {
  const spec = harnesses[harness];
  if (!spec.access[access]) throw new Error(`${harness} has no ${access} access profile`);
  const vars = { model, effort: effort ?? "", run, script };
  return [
    ...fill(spec.model, vars),
    ...(effort ? fill(spec.effort, vars) : []),
    ...fill(spec.access[access], vars),
    ...fill(spec.runDir, vars),
  ];
}

export function briefText(userBrief, { run, access, name, parent }) {
  const result = join(run, "result.md");
  const question = join(run, "question.md");
  const askParent = `node ${script} ask-parent --run ${run}`;
  const scope = access === "read"
    ? `Do not modify any file except ${result} and ${question}.`
    : `Change only what the task assigns, plus ${result} and ${question}.`;
  const ask = parent
    ? `If a decision blocks you, write only the question to ${question}, do not write ${result}, run \`${askParent}\`, and end your turn. If that command fails, end your turn anyway, because your parent also sees ${question}. Your parent replies in this terminal.`
    : `If a decision blocks you, write only the question to ${question}, do not write ${result}, and end your turn. Your parent replies in this terminal.`;
  const nesting = access === "write" ? `
## Launching your own pane agents

You may launch pane agents of your own with \`node ${script} launch ...\`. They run in your working directory, not in worktrees of their own, so give two writers separate files. Your name prefix and multiplexer are applied for you, so \`--name fix\` launches \`${name}-fix\`. Every later \`send\`, \`wait\`, \`peek\`, and \`close\` takes the full name the launch printed. When one of your agents asks a question you cannot answer from this brief, write your own question to ${question} that quotes it and names the agent, ask your parent as above, and end your turn. When the answer arrives, pass it down with \`node ${script} send --name <full-name> --text <answer> --answer <questionId>\`.
` : "";
  return `${withWorkerKickoff(userBrief)}

## Pane protocol

You are pane agent ${name}. You run in a terminal pane that a person can watch. Your parent agent is not at the keyboard, so nothing can answer a prompt in this terminal.

${protocolPointer}

- Never ask a question in the terminal and never stop at an approval or confirmation prompt.
- ${ask}
- When the work is complete, your last action is to write your complete final report to ${result}. Never write ${result} as a status note or before the work is done. Text after that file is not read.
- ${scope}
${nesting}`;
}

export const launchPrompt = (run) =>
  `Read ${join(run, "brief.md")} and carry it out. Its last section is the pane protocol; follow it exactly.`;

export const nudgePrompt = (run) =>
  `Your last turn ended without ${join(run, "result.md")} or ${join(run, "question.md")}. Reread ${join(run, "brief.md")} and finish it: write your final report to result.md, or the blocking question to question.md.`;

function statePath(name, env) {
  if (!NAME.test(name ?? "")) throw new Error(`--name must match ${NAME} (herdr and tuios name limits)`);
  return join(panesRoot(env), name);
}

function loadState(name, env) {
  const path = join(statePath(name, env), "state.json");
  if (!existsSync(path)) throw new Error(`No pane agent named ${name}`);
  const state = JSON.parse(readFileSync(path, "utf8"));
  if (state.run !== statePath(name, env)) throw new Error(`state.json for ${name} names a different run directory; refusing to use it`);
  return state;
}

function saveState(state) {
  const path = join(state.run, "state.json");
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(state, null, 2) + "\n");
  renameSync(temp, path);
}

function readStates(root) {
  if (!existsSync(root)) return [];
  return readdirSync(root).flatMap((entry) => {
    try { return [JSON.parse(readFileSync(join(root, entry, "state.json"), "utf8"))]; } catch { return []; }
  });
}

function git(cwd, args) {
  const r = sh("git", ["-C", cwd, ...args]);
  if (r.status !== 0) throw new Error(`git ${args[0]} in ${cwd} failed: ${r.stderr.trim().slice(0, 300)}`);
  return r.stdout.trim();
}

const branchTip = (repo, branch) => sh("git", ["-C", repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).stdout.trim();

// Branched from the committed HEAD, so the worker never sees the caller's uncommitted changes.
function planWorktree(name, from) {
  const common = git(from, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (basename(common) !== ".git") throw new Error(`${from} is not in a repository with a .git directory, so it cannot get a worktree; pass --in-place`);
  const repo = dirname(common);
  const tree = { repo, path: `${repo}__worktrees/pstack-${name}`, branch: `pstack/${name}`, base: git(from, ["rev-parse", "HEAD"]) };
  if (branchTip(repo, tree.branch) || existsSync(tree.path)) {
    throw new Error(`${tree.branch} or ${tree.path} is left from an earlier ${name}; merge the branch, then remove the worktree and delete the branch, or launch under another --name`);
  }
  return { ...tree, cwd: resolve(tree.path, git(from, ["rev-parse", "--show-prefix"])) };
}

function addWorktree(tree) {
  git(tree.repo, ["worktree", "add", "-b", tree.branch, tree.path, tree.base]);
  return tree;
}

function removeWorktree({ repo, path, branch, base }, discard) {
  const removed = !existsSync(path) || sh("git", ["-C", repo, "worktree", "remove", ...(discard ? ["--force"] : []), path]).status === 0;
  const tip = branchTip(repo, branch);
  const unused = removed && (discard || tip === base) && sh("git", ["-C", repo, "branch", "-D", branch]).status === 0;
  return { path, removed, branch: tip && !unused ? branch : null };
}

// workrex remove asks before it drops a branch with commits, and exits 0 when stdin answers no, so without --force it runs only on an unused branch and the outcome is read from disk.
// With --force it deletes whatever branch the worktree has checked out, which an agent may have switched, so a discard keeps that and deletes only its own branch.
function releaseWorkrex({ repo, path, branch, base, workrex: handle }, { keep = false, discard = false } = {}, runner) {
  let removeResult = null;
  if (discard) {
    removeResult = runner("workrex", ["remove", "--force", "--keep-branch", handle], { cwd: repo, input: "" });
    if (removeResult.status === 0 && !existsSync(path)) sh("git", ["-C", repo, "branch", "-D", branch]);
  } else if (!keep && branchTip(repo, branch) === base) {
    removeResult = runner("workrex", ["remove", handle], { cwd: repo, input: "" });
  }
  if (existsSync(path) || removeResult?.status !== 0) runner("workrex", ["close", handle], { cwd: repo, input: "" });
  return { path, removed: removeResult?.status === 0 && !existsSync(path), branch: branchTip(repo, branch) ? branch : null };
}

const harnessArgv = ({ command, args, promptArgs, promptFirst }) =>
  promptFirst ? [command, ...promptArgs, ...args] : [command, ...args, ...promptArgs];

const failure = (r) => (r.stderr || r.stdout).trim().slice(0, 300);
const shellWord = (word) => `'${word.replaceAll("'", "'\\''")}'`;

function reported(state) {
  if (existsSync(join(state.run, "result.md"))) return true;
  const asked = stamp(join(state.run, "question.md"));
  return asked !== null && asked !== state.questionSeen;
}

function screenText(text) {
  const lines = stripVTControlCharacters(text).split("\n").map((l) => l.trimEnd());
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  return lines.slice(-SCREEN_LINES).join("\n");
}

function screenBlocked({ runner, env }, text) {
  if (text === null) return true;
  const classified = classifyScreen(screenText(text), { runner, env });
  return !classified || classified.label === "dialog_open" || classified.confidence < PARENT_CLEAR_MIN_CONFIDENCE;
}

export function detectedMuxes(env) {
  try {
    return [selectDetectMux(env)];
  } catch (error) {
    const match = error?.message?.match(/multiple multiplexers detected in environment \(([^)]+)\)/);
    return match ? match[1].split(", ") : [];
  }
}

export function detectMux(env, requested) {
  if (requested) return requested;
  return selectDetectMux(env);
}

const resolveDeps = ({ runner = sh, env = process.env, clock = systemClock, driverFor = loadDriver } = {}) => ({
  runner,
  env,
  clock,
  driverFor,
  drivers: new Map(),
});

async function getDriver(muxId, deps) {
  if (!VALID_MUXES.has(muxId)) throw new Error(`Unknown mux: ${muxId} (use ${[...VALID_MUXES].join(", ")})`);
  if (deps.drivers.has(muxId)) return deps.drivers.get(muxId);
  const driver = await deps.driverFor(muxId, deps.env);
  deps.drivers.set(muxId, driver);
  return driver;
}

async function pickDriver(requestedMux, deps) {
  const context = {
    env: deps.env,
    hostName: async () => null,
    driverFor: (id) => getDriver(id, deps),
  };
  return selectDriver(context, { mux: requestedMux ?? null, host: "local" });
}

async function resolveId(driver, id) {
  if (typeof id !== "string" || !id) return null;
  try {
    if (await driver.alive(id)) return id;
  } catch {}
  try {
    const adopted = await driver.adopt(null, id);
    if (adopted) return adopted;
  } catch {}
  return null;
}

async function resolveStateRef(driver, state, { forClose = false } = {}) {
  const ids = state.ids ?? {};
  if (forClose && !ids.split) {
    const legacyOuter = ids.tab ?? ids.window;
    if (legacyOuter) {
      const adopted = await resolveId(driver, legacyOuter);
      if (adopted) return adopted;
    }
  }
  const resolved = await resolveId(driver, ids.pane);
  return resolved ?? ids.pane ?? null;
}

async function parentOf(driver, env) {
  const nativeId = env[PARENT_PANE_ENV[driver.id]];
  if (!nativeId) return null;
  try {
    const ref = await driver.adopt(null, nativeId);
    return ref ? { mux: driver.id, pane: ref } : null;
  } catch {
    return null;
  }
}

async function peekScreen(driver, ref) {
  try {
    return screenText(await driver.capture(ref, { lines: SCREEN_LINES }));
  } catch (error) {
    return `(unreadable: ${(error?.message ?? String(error)).slice(0, 200)})`;
  }
}

async function captureScreen(driver, ref) {
  try {
    return screenText(await driver.capture(ref, { lines: SCREEN_LINES }));
  } catch {
    return null;
  }
}

function isStaleDone(obs, turnAt, baseline) {
  if (baseline) {
    if (obs.changedAt !== null && baseline.changedAt !== null) {
      return Date.parse(obs.changedAt) <= Date.parse(baseline.changedAt);
    }
    if (baseline.state === "done" && obs.changedAt === baseline.changedAt) return true;
  } else if (obs.changedAt !== null && Number.isFinite(turnAt)) {
    return Date.parse(obs.changedAt) < Math.floor(turnAt / 1000) * 1000;
  }
  return false;
}

async function settle(state, driver, ref, { fresh, timeoutMs, turnAt = state.turnAt }, deps) {
  const { runner, env, clock } = deps;
  const effectiveTurnAt = turnAt ?? clock.now();
  const deadline = clock.now() + timeoutMs;
  const startBy = Math.min(deadline, effectiveTurnAt + TURN_START_MS);
  let starting = fresh;
  let last = null;
  let hasBaselineScreen = false;
  let changedAt = clock.now();
  let worked = false;
  const labels = new Map();
  const baseline = state.turnBaseline ?? null;

  const begun = () => {
    if (!state.awaitTurn) return;
    state.awaitTurn = false;
    saveState(state);
  };

  for (;;) {
    let obs = null;
    try {
      obs = await driver.status(ref);
    } catch (error) {
      return { kind: "error", detail: error?.message ?? String(error) };
    }

    if (obs === null) {
      if (reported(state)) {
        begun();
        return { kind: "rest" };
      }
      return { kind: "gone" };
    }

    if (obs.state === "blocked") return { kind: "blocked" };
    if (obs.state === "error") return { kind: "error", detail: "the harness reported an error" };

    if (reported(state)) {
      begun();
      return { kind: "rest" };
    }

    const now = clock.now();
    if (obs.state === "working") {
      worked = true;
      changedAt = now;
      starting = false;
      begun();
    } else if (obs.state === "done" && (worked || !isStaleDone(obs, effectiveTurnAt, baseline))) {
      begun();
      return { kind: "rest" };
    } else if (obs.state === "idle" && !starting) {
      begun();
      return { kind: "rest" };
    }

    const hooklessTuios = driver.id === "tuios" && obs.state === "unknown";
    const screenFallback = obs.state === "unknown" && !hooklessTuios;
    const current = screenFallback ? await captureScreen(driver, ref) : last;
    if (screenFallback) {
      if (!hasBaselineScreen) {
        last = current;
        hasBaselineScreen = true;
      } else if (current !== last) {
        last = current;
        changedAt = now;
        starting = false;
        begun();
      }
    }

    if (now >= deadline) return { kind: !hooklessTuios && starting ? "stalled" : "timeout" };
    if (!hooklessTuios && starting && now >= startBy) return { kind: "stalled" };

    if (!starting && screenFallback && current !== null && now - changedAt >= SCREEN_POLL_MS && !labels.has(current)) {
      labels.set(current, classifyScreen(current, { runner, env }));
    }
    const screenLabel = screenFallback ? labels.get(current) : undefined;
    const kind = screenSettle(screenLabel);
    // A harness can hold its banner for a minute while it loads, then read the prompt from argv, so a banner settles only after the start window.
    const loading = kind === "stalled" && now < startBy;
    if (kind && !loading) return { kind, screenLabel };
    if (!starting && screenFallback && !loading && now - changedAt >= QUIET_MS) {
      return screenLabel ? { kind: "quiet", screenLabel } : { kind: "quiet" };
    }

    await clock.sleep(SCREEN_POLL_MS);
  }
}

async function submitText(state, driver, ref, text, timeoutMs, deps, { beforeSend, onDelivered } = {}) {
  let before = null;
  try {
    before = await driver.status(ref);
  } catch {}
  if (before?.state === "blocked") return { kind: "blocked", preSendBlocked: true };
  beforeSend?.();
  try {
    await driver.send(ref, text, { submit: true, paste: true });
  } catch (error) {
    const stillAlive = await driver.alive(ref).catch(() => false);
    if (!stillAlive) return { kind: "gone" };
    return { kind: "error", detail: error?.message ?? String(error) };
  }
  onDelivered?.();
  state.awaitTurn = true;
  state.turnAt = deps.clock.now();
  state.turnBaseline = before ? { state: before.state, changedAt: before.changedAt } : null;
  saveState(state);
  return settle(state, driver, ref, { fresh: true, timeoutMs, turnAt: state.turnAt }, deps);
}

async function sendKeys(state, driver, ref, keys, timeoutMs, deps) {
  const mapped = keys.map((k) => KEY_ALIASES[k.toLowerCase()] ?? k);
  await driver.keys(ref, mapped);
  for (let i = 0; i < 20; i++) {
    const obs = await driver.status(ref).catch(() => null);
    if (!obs || obs.state !== "blocked") break;
    await deps.clock.sleep(250);
  }
  return settle(state, driver, ref, { fresh: Boolean(state.awaitTurn), timeoutMs, turnAt: state.turnAt }, deps);
}

// The layout file of a launcher's pane holds how many times each of its seats' panes was halved.
// Launches of one panel run at once, so a lock orders their reads and writes.
async function withLayout(launcher, env, clock, change) {
  const tag = createHash("sha256").update(launcher).digest("hex").slice(0, 16);
  const layout = join(panesRoot(env), `rex-layout-${tag}.json`);
  const lock = `${layout}.lock`;
  for (let i = 0; ; i++) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (i >= 300 || Date.now() - statSync(lock, { throwIfNoEntry: false })?.mtimeMs > 60_000) {
        rmSync(lock, { recursive: true, force: true });
      } else {
        await clock.sleep(100);
      }
    }
  }
  try {
    let halved = {};
    try { halved = JSON.parse(readFileSync(layout, "utf8")); } catch {}
    const result = await change(halved);
    if (Object.keys(halved).length) writeFileSync(layout, JSON.stringify(halved));
    else rmSync(layout, { force: true });
    return result;
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

// A seat that works in its launcher's directory opens as a pane in the launcher's tab, so one task's agents stay grouped.
// A worker with a worktree of its own is a task of its own and gets a tab. The first seat takes half of the launcher's pane.
// Each later one halves the largest live seat, down then right in turn, which tiles the seats as a grid.
async function openRexSplit(state, driver, parentRef, argv, deps) {
  return withLayout(parentRef, deps.env, deps.clock, async (halved) => {
    for (const ref of Object.keys(halved)) {
      const live = await driver.alive(ref).catch(() => false);
      if (!live) delete halved[ref];
    }
    const [anchor, depth] = Object.entries(halved).sort((a, b) => a[1] - b[1])[0] ?? [parentRef, null];
    const split = depth === null || depth % 2 ? "horizontal" : "vertical";
    const pane = await driver.split(anchor, {
      argv,
      cwd: state.cwd,
      name: state.name,
      agent: true,
      focus: false,
      split,
    });
    if (depth !== null) halved[anchor] = depth + 1;
    halved[pane] = depth === null ? 0 : depth + 1;
    return { pane, split: true };
  });
}

async function openWorkrex(state, driver, cwd, argv, deps) {
  const { repo, branch, base, workrex: handle } = state.worktree;
  const marker = join(state.run, "block");
  const scriptFile = join(state.run, "agent.sh");
  // Workrex types --agent into the tab's shell, and a long line typed ahead of the shell gets cut, so the argv waits in a script.
  // The script reports the block it runs in, which Workrex does not print, and the worktree it starts in, which worktree_dir can move, then becomes the harness.
  const sub = relative(state.worktree.path, cwd) || ".";
  writeFileSync(
    scriptFile,
    `printf '%s\\n%s\\n%s\\n' "$REX_SESSION" "$REX_BLOCK" "$(pwd -P)" > ${shellWord(marker)}\ncd ${shellWord(sub)} && exec ${argv.map(shellWord).join(" ")}\n`,
  );
  rmSync(marker, { force: true });
  const r = deps.runner("workrex", ["add", branch, "--name", handle, "--base", base, "--background", "--local", "--agent", `sh ${shellWord(scriptFile)}`], { cwd: repo, input: "" });
  if (r.status !== 0) throw new Error(`workrex add failed: ${failure(r)}`);
  state.worktree.opened = true;
  const reportedMarker = () => (existsSync(marker) ? readFileSync(marker, "utf8").split("\n") : []);
  for (let i = 0; i < 120 && reportedMarker().length < 4; i++) await deps.clock.sleep(250);
  const [, blockId, root] = reportedMarker();
  if (!root || !blockId) {
    throw new Error(`workrex add opened ${handle}, but no pane started the agent; the Workrex panes need one with command: <agent>, and Workrex's sandbox is not supported`);
  }
  Object.assign(state.worktree, { path: root, cwd: resolve(root, sub) });
  state.cwd = state.worktree.cwd;
  const pane = await driver.adopt(null, blockId);
  if (!pane) throw new Error(`workrex add opened ${handle}, but the Rex driver could not adopt block ${blockId}`);
  return { pane, shell: true };
}

async function openPane(state, driver, argv, deps) {
  if (state.worktree?.workrex) return openWorkrex(state, driver, state.cwd, argv, deps);
  if (driver.id === "rex" && !state.worktree && deps.env.PSTACK_REX_PLACEMENT !== "tab" && state.parent?.pane) {
    return openRexSplit(state, driver, state.parent.pane, argv, deps);
  }
  const pane = await driver.open(null, {
    name: state.name,
    cwd: state.cwd,
    mode: "window",
    focus: false,
    windows: [{ name: state.name, panes: [{ argv, name: state.name, agent: true }] }],
  });
  return { pane };
}

async function closePane(state, driver, deps) {
  const ids = state.ids ?? {};
  const legacyOuter = !ids.split ? (ids.tab ?? ids.window) : null;
  const isLegacy = Boolean(legacyOuter || ids.server);
  if (!ids.pane && !legacyOuter) return true;

  let ref = ids.pane ?? legacyOuter;
  if (isLegacy) {
    let adopted = null;
    try {
      if (legacyOuter) adopted = await driver.adopt(null, legacyOuter);
      if (!adopted && ids.pane) adopted = await driver.adopt(null, ids.pane);
    } catch {
      return false;
    }
    if (!adopted) return true;
    ref = adopted;
  }

  let closed = false;
  try {
    await driver.close(ref);
    closed = true;
  } catch {
    try {
      closed = !(await driver.alive(ref));
    } catch {
      closed = false;
    }
  }
  if (closed && ids.split && state.parent?.pane) {
    await withLayout(state.parent.pane, deps.env, deps.clock, (halved) => {
      delete halved[ref];
      if (ids.pane !== ref) delete halved[ids.pane];
    });
  }
  return closed;
}

function parseTmuxServer(raw) {
  if (typeof raw !== "string" || !raw) return null;
  const last = raw.lastIndexOf(",");
  const prev = last > 0 ? raw.lastIndexOf(",", last - 1) : -1;
  if (prev > 0) return { socket: raw.slice(0, prev), pid: raw.slice(prev + 1, last) };
  return { socket: raw, pid: null };
}

function matchesLegacyTmuxServer(server, env) {
  if (!server) return true;
  const a = parseTmuxServer(String(server));
  const b = parseTmuxServer(env.TMUX);
  if (!a || !b || a.socket !== b.socket) return false;
  return a.pid === null || b.pid === null || a.pid === b.pid;
}

function isRexTabAncestor(ancestor, descendant) {
  return ancestor.mux === "rex"
    && descendant.mux === "rex"
    && !ancestor.ids?.split
    && Boolean(descendant.ids?.split)
    && descendant.name.startsWith(`${ancestor.name}-`);
}

function disambiguateNestedMatches(matches) {
  const innermost = matches.filter((candidate) =>
    matches.every((other) => other === candidate || isRexTabAncestor(other, candidate)),
  );
  return innermost.length === 1 ? innermost[0] : null;
}

export async function selfState(deps) {
  deps = resolveDeps(deps);
  const states = readStates(panesRoot(deps.env)).filter((state) => VALID_MUXES.has(state.mux) && !state.closed && state.ids?.pane);
  const matches = [];
  for (const state of states) {
    if (state.mux === "tmux" && state.ids?.server && !matchesLegacyTmuxServer(state.ids.server, deps.env)) continue;
    try {
      const driver = await getDriver(state.mux, deps);
      const ref = await resolveStateRef(driver, state);
      if (ref && (await driver.isCurrent(ref)) && (await driver.alive(ref))) matches.push(state);
    } catch {}
  }
  if (matches.length > 1) {
    const nested = disambiguateNestedMatches(matches);
    if (nested) return nested;
    const names = matches.map((s) => s.name).sort().join(", ");
    throw new Error(`More than one live pane agent claims this pane (${names}); close the stale one`);
  }
  return matches[0] ?? null;
}

const readIfPresent = (path) => (existsSync(path) ? readFileSync(path, "utf8") : null);

function stamp(path) {
  try { return statSync(path).mtimeMs; } catch { return null; }
}

function pendingQuestion(run) {
  const asked = stamp(join(run, "question.md"));
  return asked !== null && (stamp(join(run, "result.md")) ?? 0) < asked ? String(asked) : null;
}

async function conclude(state, driver, ref, settled, { timeoutMs }, deps) {
  const base = {
    name: state.name, mux: driver.id, harness: state.harness, model: state.model,
    ...(state.worktree && { worktree: state.worktree.path, route: state.worktree.workrex ? "workrex" : "git" }),
    ...(settled.screenLabel && { screenLabel: settled.screenLabel }),
  };
  const questionFile = join(state.run, "question.md");
  const resultFile = join(state.run, "result.md");
  const result = readIfPresent(resultFile);
  const questionId = pendingQuestion(state.run);
  if (questionId !== null) {
    const asked = { question: readFileSync(questionFile, "utf8"), questionFile, questionId };
    state.questionSeen = Number(questionId);
    saveState(state);
    if (settled.kind === "blocked") return { ...base, verdict: "blocked", screen: await peekScreen(driver, ref), ...asked };
    return { ...base, verdict: "question", ...asked };
  }
  if (result !== null) {
    const big = result.length > RESULT_TEXT_LIMIT;
    // The lead forgets a rule it read turns ago, so the verdict carries the close command and the helper remembers the verdict was read.
    state.delivered = new Date().toISOString();
    saveState(state);
    return { ...base, verdict: "done", resultFile, ...(big ? {} : { result }), next: `Close this agent once you need no follow-up from it: node ${script} close --name ${state.name}` };
  }
  if (settled.kind === "blocked") return { ...base, verdict: "blocked", screen: await peekScreen(driver, ref) };
  if (settled.kind === "gone") return { ...base, verdict: "error", detail: "the pane or its agent is gone (the harness exited)" };
  if (settled.kind === "error") return { ...base, verdict: "error", detail: settled.detail };
  if (settled.kind === "timeout") return { ...base, verdict: "timeout", screen: await peekScreen(driver, ref) };
  if (settled.kind === "quiet") return { ...base, verdict: "idle", screen: await peekScreen(driver, ref) };
  if (settled.kind === "rest" && !state.nudged) {
    state.nudged = true;
    saveState(state);
    return conclude(state, driver, ref, await submitText(state, driver, ref, nudgePrompt(state.run), timeoutMs, deps), { timeoutMs }, deps);
  }
  return { ...base, verdict: settled.kind === "stalled" ? "stalled" : "no_result", screen: await peekScreen(driver, ref) };
}

async function deliverBrief(state, driver, ref, timeoutMs, deps) {
  const settled = await submitText(state, driver, ref, launchPrompt(state.run), timeoutMs, deps);
  if (!["blocked", "gone", "error"].includes(settled.kind)) {
    state.prompted = true;
    saveState(state);
  }
  return settled;
}

async function withBrief(state, driver, ref, settled, timeoutMs, deps) {
  return settled.kind === "rest" && !state.prompted ? deliverBrief(state, driver, ref, timeoutMs, deps) : settled;
}

function nestedName(self, given) {
  if (!self) return given;
  if (!NAME.test(given ?? "")) throw new Error(`--name must match ${NAME} (herdr and tuios name limits)`);
  const full = `${self.name}-${given}`;
  if (!NAME.test(full)) {
    throw new Error(`The nested name ${full} is longer than 32 characters; shorten --name ${given}, since your own name ${self.name} is its prefix`);
  }
  return full;
}

export async function launch(options, deps) {
  deps = resolveDeps(deps);
  const { env } = deps;
  const { harness, model, effort = null, access = "read", brief, cwd = process.cwd(), inPlace = false, wait = true } = options;
  const self = await selfState(deps);
  const name = nestedName(self, options.name);
  const dir = statePath(name, env);
  checkForeignRequest("launch", { harness, model, effort });
  if (!["read", "write"].includes(access)) throw new Error("--access is read or write");
  if (!brief || !existsSync(brief)) throw new Error("--brief must name an existing file");
  if (existsSync(join(dir, "state.json"))) throw new Error(`Pane agent ${name} already exists; close it first`);
  const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_MS;
  const driver = await pickDriver(options.mux ?? self?.mux, deps);
  const muxId = driver.id;
  const run = dir;
  if (/[,()\s]/.test(run)) throw new Error(`Run directory ${run} contains a comma, parenthesis, or space; set PSTACK_PANES_DIR to a plain path`);
  if (/[,()\s]/.test(script)) throw new Error(`Helper path ${script} contains a comma, parenthesis, or space, which breaks the agent's ask-parent command; install pstack under a plain path`);

  ownedPrivateDir(panesRoot(env));
  // A nested agent cannot create a worktree from inside a Codex sandbox, and its child needs its uncommitted edits, so it runs in place.
  const tree = access === "write" && !inPlace && !self ? planWorktree(name, resolve(cwd)) : null;
  const useLocalWorkrex = Boolean(tree) && muxId === "rex" && !env.WORKREX_NODE_ROOT && !env.WORKREX_NODE_WORKSPACE && deps.runner("workrex", ["--version"]).status === 0;
  const worktree = tree && (useLocalWorkrex ? { ...tree, workrex: basename(tree.path) } : addWorktree(tree));
  let state = null;
  try {
    mkdirSync(run, { recursive: true });
    const parent = await parentOf(driver, env);
    writeFileSync(join(run, "brief.md"), briefText(readFileSync(brief, "utf8"), { run, access, name, parent }));
    state = {
      name, mux: muxId, harness, model, effort, access, run, cwd: worktree?.cwd ?? resolve(cwd), worktree, parent,
      ids: {}, startedAt: new Date().toISOString(),
    };
    saveState(state);
    const spec = harnesses[harness];
    const promptArgs = fill(spec.prompt ?? ["{prompt}"], { prompt: launchPrompt(run) });
    const args = harnessArgs(harness, { model, effort, access, run });
    const argv = harnessArgv({ command: spec.command, args, promptArgs, promptFirst: spec.promptFirst });
    const opened = await openPane(state, driver, argv, deps);
    state.ids = { ...state.ids, ...opened };
    state.prompted = true;
    state.awaitTurn = true;
    state.turnAt = deps.clock.now();
    state.turnBaseline = null;
    saveState(state);
    if (!wait) return withFinished({ name, mux: muxId, run, launched: true, ...(worktree && { worktree: worktree.path }) }, deps, name);
    const ref = state.ids.pane;
    const settled = await settle(state, driver, ref, { fresh: true, timeoutMs, turnAt: state.turnAt }, deps);
    return withFinished(await conclude(state, driver, ref, await withBrief(state, driver, ref, settled, timeoutMs, deps), { timeoutMs }, deps), deps, name);
  } catch (error) {
    try { if (state?.ids?.pane) await closePane(state, driver, deps); } finally {
      rmSync(run, { recursive: true, force: true });
      const left = worktree && (worktree.workrex ? worktree.opened && releaseWorkrex(worktree, { keep: false, discard: false }, deps.runner) : removeWorktree(worktree));
      if (left && !left.removed) error.message += `; the worktree ${left.path} has changes and was kept`;
    }
    throw error;
  }
}

export async function waitFor(name, options = {}, deps) {
  deps = resolveDeps(deps);
  const state = loadState(name, deps.env);
  const driver = await getDriver(state.mux, deps);
  const ref = await resolveStateRef(driver, state);
  const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_MS;
  const settled = await settle(state, driver, ref, { fresh: turnPending(state, deps.clock.now()), timeoutMs, turnAt: state.turnAt }, deps);
  return conclude(state, driver, ref, await withBrief(state, driver, ref, settled, timeoutMs, deps), { timeoutMs }, deps);
}

async function blockedVerdict(state, driver, ref) {
  const base = {
    name: state.name, mux: driver.id, harness: state.harness, model: state.model,
    ...(state.worktree && { worktree: state.worktree.path, route: state.worktree.workrex ? "workrex" : "git" }),
  };
  const questionFile = join(state.run, "question.md");
  const questionId = pendingQuestion(state.run);
  if (questionId !== null) {
    state.questionSeen = Number(questionId);
    saveState(state);
    return { ...base, verdict: "blocked", screen: await peekScreen(driver, ref), question: readFileSync(questionFile, "utf8"), questionFile, questionId };
  }
  return { ...base, verdict: "blocked", screen: await peekScreen(driver, ref) };
}

export async function send(name, { text, keys, answer, timeoutMs = DEFAULT_WAIT_MS }, deps) {
  deps = resolveDeps(deps);
  if (Boolean(text) === Boolean(keys)) throw new Error("send takes exactly one of --text or --keys");
  if (answer !== undefined && !text) throw new Error("--answer goes with --text");
  const state = loadState(name, deps.env);
  delete state.delivered;
  const pending = pendingQuestion(state.run);
  if (answer !== undefined && pending !== answer) {
    const undelivered = pending === null && state.answered !== answer && String(stamp(join(state.run, "question.md.prev"))) === answer;
    if (!undelivered) {
      const detail = pending !== null ? `the pending question is ${pending}, not ${answer}`
        : state.answered === answer ? `question ${answer} was already answered` : "no question is pending";
      return { name, verdict: "stale", detail };
    }
  }
  const driver = await getDriver(state.mux, deps);
  const ref = await resolveStateRef(driver, state);
  const archiveReports = () => {
    for (const file of ["question.md", "result.md"]) {
      if (existsSync(join(state.run, file))) renameSync(join(state.run, file), join(state.run, `${file}.prev`));
    }
  };
  if (keys) {
    archiveReports();
    const settled = await withBrief(state, driver, ref, await sendKeys(state, driver, ref, keys.split(/\s+/).filter(Boolean), timeoutMs, deps), timeoutMs, deps);
    return conclude(state, driver, ref, settled, { timeoutMs }, deps);
  }
  const answering = answer ?? pending;
  const settled = await submitText(
    state,
    driver,
    ref,
    /^\s*-/.test(text) ? ` ${text}` : text,
    timeoutMs,
    deps,
    {
      beforeSend() {
        archiveReports();
        state.nudged = false;
        saveState(state);
      },
      onDelivered() {
        if (answering !== null) {
          state.answered = answering;
          saveState(state);
        }
      },
    },
  );
  if (settled.preSendBlocked) return blockedVerdict(state, driver, ref);
  return conclude(state, driver, ref, settled, { timeoutMs }, deps);
}

export async function askParent(run, deps) {
  deps = resolveDeps(deps);
  const dir = resolve(run ?? "");
  const path = join(dir, "state.json");
  if (!run || !existsSync(path)) throw new Error("--run must name a pane agent's run directory");
  const state = JSON.parse(readFileSync(path, "utf8"));
  if (state.run !== dir) throw new Error(`state.json in ${dir} names a different run directory; refusing to use it`);
  if (!NAME.test(state.name ?? "")) throw new Error(`state.json in ${dir} names an invalid agent; refusing to use it`);
  const questionId = pendingQuestion(dir);
  if (questionId === null) throw new Error(`No pending question; write it to ${join(dir, "question.md")} first`);
  if (!state.parent) throw new Error(`${state.name} has no parent pane to ask; end your turn and your parent reads question.md`);
  const { mux: parentMux, pane: parentPane } = state.parent;
  if (!VALID_MUXES.has(parentMux) || typeof parentPane !== "string" || !parentPane) {
    throw new Error(`state.json in ${dir} names an invalid parent pane; refusing to type into it`);
  }
  const driver = await getDriver(parentMux, deps);
  const parentRef = await resolveId(driver, parentPane);
  if (!parentRef) {
    throw new Error(`state.json in ${dir} names an invalid parent pane; refusing to type into it`);
  }
  const obs = await driver.status(parentRef).catch(() => null);
  const blocked = obs?.state === "blocked"
    || ((!obs || obs.state === "unknown") && classifierEnabled(deps.env) && screenBlocked(deps, await captureScreen(driver, parentRef)));
  if (blocked) return { sent: false, reason: "parent pane is blocked", name: state.name, parent: state.parent };
  const line = `[pane-agent ${state.name}] question ${questionId}: ${join(dir, "question.md")}`;
  try {
    await driver.send(parentRef, line, { submit: true, paste: false });
  } catch (error) {
    throw new Error(`Typing into the parent pane failed: ${(error?.message ?? String(error)).slice(0, 300)}`);
  }
  return { sent: true, name: state.name, parent: state.parent };
}

export async function peek(name, deps) {
  deps = resolveDeps(deps);
  const state = loadState(name, deps.env);
  const driver = await getDriver(state.mux, deps);
  const ref = await resolveStateRef(driver, state);
  return { name, screen: await peekScreen(driver, ref) };
}

export async function close(name, { keep = false, discard = false } = {}, deps) {
  if (keep && discard) throw new Error("close takes --keep or --discard, not both");
  deps = resolveDeps(deps);
  const state = loadState(name, deps.env);
  const driver = await getDriver(state.mux, deps);
  const tree = state.worktree;
  // The tab closes first, because workrex remove deletes the worktree by force after its checks and a running agent could write in between.
  const closed = await closePane(state, driver, deps);
  const worktree = closed && tree && (tree.workrex ? releaseWorkrex(tree, { keep, discard }, deps.runner) : !keep && removeWorktree(tree, discard));
  // A discard that left the worktree or branch keeps the run directory, so close --discard can run again.
  const retain = keep || (discard && worktree && (!worktree.removed || worktree.branch));
  if (closed && !retain) rmSync(state.run, { recursive: true, force: true });
  if (closed && retain) {
    state.closed = true;
    saveState(state);
  }
  return { name, mux: state.mux, closed, kept: closed ? (retain ? state.run : null) : state.run, ...(worktree && { worktree }) };
}

// The agents this pane launched whose done verdict it has already read and that are still open.
async function finishedOpen(deps) {
  const candidates = readStates(panesRoot(deps.env))
    .filter((s) => s.delivered && !s.closed && s.parent?.pane && VALID_MUXES.has(s.mux))
    .sort((a, b) => a.name.localeCompare(b.name));
  const mine = [];
  for (const s of candidates) {
    const parentMux = s.parent.mux ?? s.mux;
    const legacyServer = s.parent.server ?? s.ids?.server;
    if (parentMux === "tmux" && legacyServer && !matchesLegacyTmuxServer(legacyServer, deps.env)) continue;
    try {
      const driver = await getDriver(parentMux, deps);
      const parentRef = await resolveId(driver, s.parent.pane);
      if (parentRef && (await driver.isCurrent(parentRef))) mine.push(s);
    } catch {}
  }
  return mine;
}

async function withFinished(out, deps, except) {
  const names = (await finishedOpen(deps)).map((s) => s.name).filter((n) => n !== except);
  if (!names.length) return out;
  return { ...out, finished: names, finishedHint: `These agents you launched are done and still open. Close each one you need no follow-up from, or all of them with: node ${script} close --finished` };
}

export async function closeFinished(deps) {
  deps = resolveDeps(deps);
  const open = await finishedOpen(deps);
  const closed = [];
  for (const s of open) closed.push(await close(s.name, {}, deps));
  return { closed };
}

export async function list(deps = {}) {
  deps = resolveDeps(deps);
  const mine = new Set((await finishedOpen(deps)).map((s) => s.name));
  return readStates(panesRoot(deps.env)).map(({ name, mux, harness, model, effort, run, worktree, startedAt }) => ({
    name, mux, harness, model, effort, run, ...(worktree && { worktree: worktree.path }), startedAt, ...(mine.has(name) && { finished: true }),
  }));
}

const exitCodes = { done: 0 };

export async function main(argv, deps = {}) {
  const [command, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: {
      name: { type: "string" }, harness: { type: "string" }, model: { type: "string" }, effort: { type: "string" },
      brief: { type: "string" }, cwd: { type: "string" }, access: { type: "string" }, mux: { type: "string" },
      "timeout-ms": { type: "string" }, "no-wait": { type: "boolean" }, text: { type: "string" },
      keys: { type: "string" }, keep: { type: "boolean" }, discard: { type: "boolean" }, finished: { type: "boolean" }, "in-place": { type: "boolean" }, answer: { type: "string" }, run: { type: "string" },
    },
  });
  const timeoutMs = values["timeout-ms"] === undefined ? undefined : Number(values["timeout-ms"]);
  if (timeoutMs !== undefined && !(timeoutMs > 0)) throw new Error("--timeout-ms must be a positive number of milliseconds");
  let out;
  if (command === "launch") {
    out = await launch({ ...values, timeoutMs, inPlace: values["in-place"], wait: !values["no-wait"] }, deps);
  } else if (command === "wait") {
    out = await waitFor(values.name, { timeoutMs }, deps);
  } else if (command === "send") {
    out = await send(values.name, { text: values.text, keys: values.keys, answer: values.answer, timeoutMs }, deps);
  } else if (command === "ask-parent") {
    out = await askParent(values.run, deps);
  } else if (command === "peek") {
    out = await peek(values.name, deps);
  } else if (command === "close") {
    if (values.finished && (values.name || values.keep || values.discard)) throw new Error("close --finished takes no other flag");
    out = values.finished ? await closeFinished(deps) : await close(values.name, { keep: values.keep, discard: values.discard }, deps);
  } else if (command === "list") {
    out = await list(deps);
  } else {
    throw new Error("Usage: pane-agent.mjs launch|wait|send|ask-parent|peek|close|list [--name NAME] ...");
  }
  console.log(JSON.stringify(out, null, 2));
  return out.verdict ? (exitCodes[out.verdict] ?? 2) : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
