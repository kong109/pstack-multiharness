#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const STALL_MINUTES = 15;
const SETTLE_MINUTES = 3;
const NOT_AGENT_WORK = new Set(["sh", "bash", "zsh", "fish", "dash", "lsof"]);
const script = fileURLToPath(import.meta.url);
const sibling = (path) => fileURLToPath(new URL(path, import.meta.url));
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const registry = (dir) => join(dir, "inflight.tsv");
const wake = (dir) => join(dir, "wake");

function dirs(path) {
  try {
    return readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

function rows(dir) {
  if (!existsSync(registry(dir))) return [];
  return readFileSync(registry(dir), "utf8").split("\n").filter(Boolean).map((line) => line.split("\t"));
}

function save(dir, list) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(registry(dir), list.map((row) => `${row.join("\t")}\n`).join(""));
}

export function start(dir, id, label, worktree = "-") {
  for (const field of [id, label, worktree]) {
    if (!field || /[\t\n]/.test(field)) throw new Error("start takes an agent id, a label and a worktree, none empty or holding a tab");
  }
  save(dir, [...rows(dir).filter(([agent]) => agent !== id), [id, label, worktree === "-" ? "-" : resolve(worktree)]]);
}

export function done(dir, id) {
  if (!id) throw new Error("done takes the agent id");
  save(dir, rows(dir).filter(([agent]) => agent !== id));
}

function transcript(id) {
  const projects = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
  const found = dirs(projects).flatMap((project) => dirs(join(projects, project))
    .map((session) => join(projects, project, session, "subagents", `agent-${id}.jsonl`))
    .filter(existsSync));
  return found.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] ?? null;
}

// Claude Code writes one assistant message as one entry per content block, so the last turn is every
// assistant entry after the last user entry.
function lastTurn(path) {
  const turn = { who: "none", kinds: [] };
  for (const line of readFileSync(path, "utf8").split("\n").reverse()) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.type !== "assistant" && entry.type !== "user") continue;
    if (turn.who === "user" || (turn.who === "assistant" && entry.type === "user")) break;
    turn.who = entry.type;
    const content = entry.message?.content;
    turn.kinds.unshift(...(Array.isArray(content) ? content.map((part) => part.type) : ["text"]));
  }
  return turn;
}

function processesIn(worktree) {
  if (worktree === "-" || !existsSync(worktree)) return [];
  const out = spawnSync("lsof", ["-a", "-d", "cwd", "-F", "pcn"], { encoding: "utf8" });
  if (out.error) return null;
  const root = realpathSync(worktree);
  const names = new Set();
  let pid, command;
  for (const line of out.stdout.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("c")) command = line.slice(1);
    else if (line.startsWith("n")) {
      const cwd = line.slice(1);
      if ((cwd === root || cwd.startsWith(root + sep)) && pid !== process.pid && !NOT_AGENT_WORK.has(command)) names.add(command);
    }
  }
  return [...names].sort();
}

function verdict({ who, kinds }, minutes, processes) {
  if (processes?.length) return "OK";
  if (who === "assistant" && kinds.includes("text") && !kinds.includes("tool_use") && minutes >= SETTLE_MINUTES) return "ENDED";
  return minutes >= STALL_MINUTES ? "STALLED" : "OK";
}

// Single quotes keep $ and backticks literal in Bash, zsh and PowerShell alike.
function quote(path) {
  if (path.includes("'")) throw new Error(`${path} holds a single quote, which the tick prompt cannot quote`);
  return `'${path}'`;
}

export function check(dir) {
  const lines = rows(dir).map(([id, label, worktree]) => {
    const path = transcript(id);
    if (!path) return `STALLED ${id} ${label}: no transcript found`;
    const minutes = (Date.now() - statSync(path).mtimeMs) / 60_000;
    const turn = lastTurn(path);
    const processes = processesIn(worktree);
    const running = processes === null ? "unknown (no lsof)" : processes.join(", ") || "nothing";
    return `${verdict(turn, minutes, processes)} ${id} ${label}: last write ${Math.floor(minutes)} min ago, `
      + `last entry ${turn.who}/${turn.kinds.join(",")}, running in worktree: ${running}, transcript ${path}`;
  });
  if (lines.length === 0) lines.push("NO AGENTS IN FLIGHT");
  const pending = existsSync(wake(dir)) ? readdirSync(wake(dir)).filter((name) => name.endsWith(".json")).sort() : [];
  return [...lines, ...pending.map((name) => `PENDING ${join(wake(dir), name)}`)];
}

function sentenceList(items) {
  return items.length < 3 ? items.join(" and ") : `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;
}

export function schedule(dir, { title = `${basename(dir)} watchdog`, every = "20", watcher, "flake-repo": flakeRepos = [] } = {}) {
  const minutes = Number(every);
  if (!Number.isInteger(minutes) || minutes < 1) throw new Error("--every is a whole number of minutes, at least 1");
  for (const repo of flakeRepos) {
    if (!REPO_RE.test(repo)) throw new Error(`--flake-repo takes owner/name, not ${repo}`);
  }
  mkdirSync(wake(dir), { recursive: true });
  const run = `node ${quote(script)}`;
  const steps = [
    `Run \`${run} check ${quote(dir)}\`.`,
    `For each ENDED line, the agent ended its turn, nothing runs in its worktree, and its notice may be lost. Read its final message. Unless it waits on work still running elsewhere, audit its work or take over the steps it left, then run \`${run} done ${quote(dir)} <agent id>\`.`,
    `For each STALLED line, the agent has written nothing for ${STALL_MINUTES} minutes and nothing runs in its worktree. Read the end of its transcript, then resume it with SendMessage, saying what stopped it and what is on disk. Paste the run's standing orders into that message if it has them.`,
    "For each PENDING line, pass that file's JSON fields to delegate_task unchanged, then delete the file once T3 Code accepts the task.",
  ];
  const quiet = ["every line is OK", "none is PENDING"];
  if (watcher) {
    steps.push(
      `Run \`bash ${quote(sibling("../../remote-lanes/scripts/poll.sh"))} --check ${quote(resolve(watcher))}\`. On STALE, the watcher of lanes and pull requests is not running or is stuck, so nothing since its last cycle woke you. Read every lane's status file and the state of every open pull request now, and act on what you find. Then start the watcher again in the background with the command that the output prints.`,
    );
    quiet.push("the watcher is LIVE");
  }
  if (flakeRepos.length > 0) {
    const repos = flakeRepos.map((repo) => `--repo ${repo}`).join(" ");
    steps.push(
      `Run \`node ${quote(sibling("./flake.mjs"))} list --gate ${repos}\`. On exit code 3, act on every line that it prints before the next landing, as the table in ${quote(sibling("../references/flakes.md"))} says.`,
    );
    quiet.push("the flake gate exits 0");
  }
  steps.push(`Record each action in the run's decision trail. If ${sentenceList(quiet)}, reply in one line and end the turn.`);
  return {
    title,
    schedule: { type: "interval", everyMs: minutes * 60_000 },
    prompt: [`Watchdog tick: ${title}.`, ...steps.map((step, index) => `${index + 1}. ${step}`)].join("\n"),
  };
}

export function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      title: { type: "string" },
      every: { type: "string" },
      watcher: { type: "string" },
      "flake-repo": { type: "string", multiple: true },
    },
  });
  const [command, dir, ...rest] = positionals;
  if (!dir) throw new Error("usage: liveness.mjs start|done|check|schedule <run dir> ...");
  const run = resolve(dir);
  if (command === "start") return start(run, ...rest);
  if (command === "done") return done(run, rest[0]);
  if (command === "check") return check(run).join("\n");
  if (command === "schedule") return JSON.stringify(schedule(run, values), null, 2);
  throw new Error(`unknown command ${command}; use start, done, check or schedule`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) {
  try {
    const out = main(process.argv.slice(2));
    if (out) console.log(out);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
