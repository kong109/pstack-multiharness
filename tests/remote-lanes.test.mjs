import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const skillRoot = join(repoRoot, "plugins/pstack/skills/remote-lanes");
const scriptsDir = join(skillRoot, "scripts");
const templatesDir = join(skillRoot, "templates");
const pollScript = join(scriptsDir, "poll.sh");
const remoteRexScript = join(scriptsDir, "remote-rex.sh");
const waitLatenessScript = join(scriptsDir, "wait-lateness.py");
const skillDocPath = join(skillRoot, "SKILL.md");

const LEGACY_TOOL_PATTERN = new RegExp(`\\b${["work", "rex"].join("")}\\b`, "gi");

const PRIVACY_RULES = [
  { rule: "legacy-tool", pattern: LEGACY_TOOL_PATTERN },
  {
    rule: "host-suffix",
    pattern: /(?<![-/])\b(?!(?:rex|remote-rex)\b)[a-z][a-z0-9_-]*(?:box|rex)(?:-\d+)?\b/gi,
  },
  {
    rule: "ssh-literal-host",
    pattern: /\bssh\b(?:\s+(?:-[oipFlJ]\s+\S+|-[46AaCfGgKkMNnqsTtVvXxYy]+))*\s+([a-zA-Z][a-zA-Z0-9._-]*)\b/g,
  },
  {
    rule: "remote-flag-literal-host",
    pattern: /--remote\s+(?!local\b)([a-zA-Z][a-zA-Z0-9._-]*)\b/g,
  },
  {
    rule: "rex-server-literal-host",
    pattern: /\brex\s+-S\s+([a-zA-Z][a-zA-Z0-9._-]*)\b/g,
  },
  { rule: "wsl-ssh-host", pattern: /\b[a-z0-9_-]+-wsl-ssh\b/gi },
  {
    rule: "tilde-user-path",
    pattern: /(?:^|[\s"'`(])~[A-Za-z_][A-Za-z0-9._-]*(?:\/|(?=$|[\s"'`),.;:]))/g,
  },
  { rule: "unix-home-path", pattern: /\/(?:Users|home)\/[A-Za-z0-9._-]+/g },
  { rule: "windows-drive-path", pattern: /\b[A-Za-z]:\\[^\s"'`)]+/g },
  {
    rule: "account-login",
    pattern:
      /\b(?!(?:base64|sha256|sha512|sha1|utf16|utf32|win32|x86_64|python3|iso8601|md011|sc2029)\b)[a-z]{4,}\d{2,}\b/gi,
  },
  {
    rule: "github-repo-url",
    pattern: /https?:\/\/github\.com\/(?!<)[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/g,
  },
  {
    rule: "private-repo-slug",
    pattern:
      /(?<![a-zA-Z0-9/.~$-])\b(?!origin\/|templates\/|scripts\/|plugins\/|lanes\/|dev\/|bin\/|tmp\/|usr\/|repos\/|pstack\/|skills\/|remote-lanes\/)[a-z][a-z0-9_-]+\/[A-Z][A-Za-z0-9._-]+\b/g,
  },
  { rule: "issue-number", pattern: /(?:^|[\s(])#\d{2,}\b/g },
  { rule: "historical-date", pattern: /\b20\d{2}-\d{2}(?:-\d{2})?\b/g },
  { rule: "tailscale-domain", pattern: /\b[a-z0-9][a-z0-9.-]*\.ts\.net\b/gi },
  { rule: "loose-external-skill-path", pattern: /~\/\.(?:claude|agents)\/skills\//g },
];

export function findPrivacyViolations(text) {
  const violations = [];
  for (const { rule, pattern } of PRIVACY_RULES) {
    const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
    const re = new RegExp(pattern.source, flags);
    for (const match of text.matchAll(re)) {
      violations.push({ rule, match: match[0].trim() });
    }
  }
  return violations;
}

function walkFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

function writeExecutable(filePath, content) {
  writeFileSync(filePath, content, "utf8");
  chmodSync(filePath, 0o755);
}

const tempDirs = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("poll.sh behavior", () => {
  const pollChildren = [];
  afterEach(() => {
    for (const child of pollChildren.splice(0)) {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
  });

  function setupPollSandbox({
    laneStatusOutput,
    captureByHandle = {},
    localFiles = {},
    sshHosts = {},
    failSshHosts = new Set(),
    ghState = null,
    stateDirName = "state",
  }) {
    const root = makeTempDir("remote-lanes-poll-");
    const binDir = join(root, "bin");
    const stateDir = join(root, stateDirName);
    const projDir = join(root, "proj");
    const localHome = join(root, "home");
    const captureLog = join(root, "capture.log");
    const laneGate = join(root, "lane-gate");
    const ghLog = join(root, "gh.log");
    const ghStatePath = join(root, "gh-state.json");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(projDir, { recursive: true });
    mkdirSync(localHome, { recursive: true });

    if (Object.keys(localFiles).length > 0) {
      const localLanesDir = join(localHome, "lanes");
      mkdirSync(localLanesDir, { recursive: true });
      for (const [name, body] of Object.entries(localFiles)) {
        writeFileSync(join(localLanesDir, name), body, "utf8");
      }
    }

    if (ghState !== null) {
      writeFileSync(ghStatePath, JSON.stringify(ghState), "utf8");
    }

    writeExecutable(
      join(binDir, "gh"),
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(ghLog)}, JSON.stringify(args) + "\\n");
if (!fs.existsSync(${JSON.stringify(ghStatePath)})) {
  process.stderr.write("no gh fixture\\n");
  process.exit(1);
}
const state = JSON.parse(fs.readFileSync(${JSON.stringify(ghStatePath)}, "utf8"));
if (args[0] === "api" && args[1] === "graphql") {
  let owner = "";
  let repo = "";
  let pr = "";
  for (let i = 2; i < args.length; i++) {
    if ((args[i] === "-f" || args[i] === "-F") && args[i + 1]) {
      const pair = args[++i];
      if (pair.startsWith("owner=")) owner = pair.slice(6);
      else if (pair.startsWith("repo=")) repo = pair.slice(5);
      else if (pair.startsWith("pr=")) pr = pair.slice(3);
    }
  }
  const key = owner + "/" + repo + "#" + pr;
  const pullRequest = state.graphqlByKey && state.graphqlByKey[key];
  if (!pullRequest) {
    process.stderr.write("not found: " + key + "\\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ data: { repository: { pullRequest } } }));
  process.exit(0);
}
if (args[0] === "api" && typeof args[1] === "string" && args[1].startsWith("repos/")) {
  const parts = args[1].split("/");
  const repoKey = parts[1] + "/" + parts[2];
  const runs = state.runsByRepo && state.runsByRepo[repoKey];
  process.stdout.write(JSON.stringify(runs || { workflow_runs: [] }));
  process.exit(0);
}
process.exit(1);
`,
    );

    const captureMapPath = join(root, "captures.json");
    writeFileSync(captureMapPath, JSON.stringify(captureByHandle), "utf8");
    const statusPath = join(root, "lane-status.txt");
    writeFileSync(statusPath, laneStatusOutput, "utf8");

    writeExecutable(
      join(binDir, "lane"),
      `#!/usr/bin/env bash
cmd="$1"
shift
if [ "$cmd" = "status" ]; then
  if [ -e ${JSON.stringify(laneGate)} ]; then
    : > ${JSON.stringify(`${laneGate}.held`)}
    while [ -e ${JSON.stringify(laneGate)} ]; do sleep 0.1; done
  fi
  cat ${JSON.stringify(statusPath)}
  exit 0
fi
if [ "$cmd" = "capture" ]; then
  printf '%s\\n' "capture $*" >> ${JSON.stringify(captureLog)}
  handle="$1"
  node -e '
    const fs = require("node:fs");
    const map = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    process.stdout.write(map[process.argv[2]] || "");
  ' ${JSON.stringify(captureMapPath)} "$handle"
  exit 0
fi
exit 1
`,
    );

    const homesDir = join(root, "remote-homes");
    mkdirSync(homesDir, { recursive: true });
    for (const [host, files] of Object.entries(sshHosts)) {
      const lanesDir = join(homesDir, host, "lanes");
      mkdirSync(lanesDir, { recursive: true });
      for (const [name, body] of Object.entries(files)) {
        writeFileSync(join(lanesDir, name), body, "utf8");
      }
    }

    const failListPath = join(root, "fail-hosts.txt");
    writeFileSync(failListPath, [...failSshHosts].join("\n") + "\n", "utf8");

    writeExecutable(
      join(binDir, "ssh"),
      `#!/usr/bin/env bash
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) shift 2 ;;
    *) break ;;
  esac
done
host="$1"
shift
if grep -qxF "$host" ${JSON.stringify(failListPath)} 2>/dev/null; then
  exit 255
fi
fake_home=${JSON.stringify(homesDir)}"/$host"
mkdir -p "$fake_home"
HOME="$fake_home" "$@"
`,
    );

    const env = { ...process.env, HOME: localHome, PATH: `${binDir}:${process.env.PATH}` };
    return { root, binDir, stateDir, projDir, localHome, captureLog, laneGate, ghLog, ghStatePath, homesDir, env };
  }

  function openPr(overrides = {}) {
    return {
      number: 42,
      url: "https://github.com/org/app/pull/42",
      state: "OPEN",
      isDraft: false,
      headRefOid: "abc1234000000000000000000000000000000000",
      baseRefName: "main",
      reviewDecision: "APPROVED",
      mergeCommit: null,
      autoMergeRequest: null,
      mergeQueueEntry: null,
      commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
      timelineItems: { nodes: [] },
      ...overrides,
    };
  }

  function setPr(sb, value) {
    writeFileSync(sb.ghStatePath, JSON.stringify({ graphqlByKey: { "org/app#42": value } }), "utf8");
  }

  function checkState(overrides) {
    return { commits: { nodes: [{ commit: { statusCheckRollup: { state: overrides } } }] } };
  }

  function startWatcher(sb, args, command = "bash", commandArgs = [pollScript]) {
    const child = spawn(command, [...commandArgs, sb.stateDir, sb.projDir, "wave-", ...args], {
      env: sb.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    pollChildren.push(child);
    const run = { child, stdout: "" };
    child.stdout.on("data", (chunk) => {
      run.stdout += chunk;
    });
    run.exited = new Promise((done) => child.once("exit", (code) => done(code)));
    return run;
  }

  function runWatcher(sb, args) {
    return spawnSync("bash", [pollScript, sb.stateDir, sb.projDir, "wave-", ...args], {
      env: sb.env,
      encoding: "utf8",
      timeout: 15000,
    });
  }

  function checkWatcher(sb) {
    return spawnSync("bash", [pollScript, "--check", sb.stateDir], { env: sb.env, encoding: "utf8" });
  }

  function heartbeatPid(sb) {
    const hbPath = join(sb.stateDir, "poll-heartbeat");
    if (!existsSync(hbPath)) return null;
    return Number(readFileSync(hbPath, "utf8").trim().split(/\s+/)[2]);
  }

  async function until(condition, what, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (condition()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  const pause = (ms) => new Promise((r) => setTimeout(r, ms));

  function ageHeartbeat(sb, seconds) {
    const hbPath = join(sb.stateDir, "poll-heartbeat");
    const [ts, interval, pid, ...rest] = readFileSync(hbPath, "utf8").trim().split(/\s+/);
    const aged = Number(ts) - seconds;
    writeFileSync(hbPath, `${[aged, interval, pid, ...rest].join(" ")}\n`, "utf8");
    writeFileSync(join(sb.stateDir, `poll-cycle.${pid}`), `${aged}\n`, "utf8");
  }

  function holdSleep(sb, interval) {
    const gate = join(sb.root, "sleep-gate");
    writeFileSync(gate, "", "utf8");
    writeExecutable(
      join(sb.binDir, "sleep"),
      `#!/usr/bin/env bash
real=$(PATH="\${PATH#*:}" command -v sleep)
printf '%s\\n' "$1" >> ${JSON.stringify(`${gate}.log`)}
if [ "$1" = ${JSON.stringify(interval)} ] && [ -e ${JSON.stringify(gate)} ]; then
  : > ${JSON.stringify(`${gate}.held`)}
  while [ -e ${JSON.stringify(gate)} ]; do "$real" 0.05; done
  exit 0
fi
exec "$real" "$@"
`,
    );
    return gate;
  }

  function shiftClock(sb) {
    const offset = join(sb.root, "clock-offset");
    writeExecutable(
      join(sb.binDir, "date"),
      `#!/usr/bin/env bash
real=$(PATH="\${PATH#*:}" command -v date)
if [ "\${1:-}" = "+%s" ] && [ -f ${JSON.stringify(offset)} ]; then
  printf '%s\\n' "$(( $("$real" +%s) + $(cat ${JSON.stringify(offset)}) ))"
  exit 0
fi
exec "$real" "$@"
`,
    );
    return offset;
  }

  function holdWrite(sb) {
    const gate = join(sb.root, "write-gate");
    writeExecutable(
      join(sb.binDir, "mv"),
      `#!/usr/bin/env bash
real=$(PATH="\${PATH#*:}" command -v mv)
pause=$(PATH="\${PATH#*:}" command -v sleep)
if [ "\${1##*/}" = "$(cat ${JSON.stringify(gate)} 2>/dev/null)" ]; then
  : > ${JSON.stringify(`${gate}.held`)}
  while [ -e ${JSON.stringify(gate)} ]; do "$pause" 0.05; done
fi
exec "$real" "$@"
`,
    );
    return gate;
  }

  test("detects new lines in remote ~/lanes/*.status files and prints diff", () => {
    const sb = setupPollSandbox({
      laneStatusOutput: "NAME STATUS AGE\nwave-1@host-a working 1m\n",
      sshHosts: { "host-a": { "wave-1.status": "START\n" } },
    });

    const first = spawnSync("bash", [pollScript, sb.stateDir, sb.projDir, "wave-", "1", "1", "host-a"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(first.status).toBe(0);
    expect(first.stdout).toContain("CHANGED at ");
    expect(first.stdout).toContain("> host-a:wave-1.status START");

    writeFileSync(join(sb.homesDir, "host-a/lanes/wave-1.status"), "START\nLANDING https://example.test/pr/1\n", "utf8");
    const second = spawnSync("bash", [pollScript, sb.stateDir, sb.projDir, "wave-", "1", "1", "host-a"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(second.status).toBe(0);
    expect(second.stdout).toContain("> host-a:wave-1.status LANDING https://example.test/pr/1");
    expect(second.stdout).not.toContain("> host-a:wave-1.status START");
  });

  test("reports WAITING for both plain rows and rows with a (branch) or ((detached)) column", () => {
    const sb = setupPollSandbox({
      laneStatusOutput: [
        "NAME STATUS AGE",
        "wave-plain@h1 waiting 2m -",
        "wave-branch@h1 (feat/x) waiting 2m -",
        "wave-detached ((detached)) waiting 1m -",
        "wave-branch-work@h1 (waiting) working 2m -",
        "wave-branch-extra@h1 (feat/x) waiting-extra 2m -",
      ].join("\n") + "\n",
    });

    const res = spawnSync("bash", [pollScript, sb.stateDir, sb.projDir, "wave-", "1", "1"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("> wave-plain@h1 waiting");
    expect(res.stdout).toContain("> wave-branch@h1 waiting");
    expect(res.stdout).toContain("> wave-detached waiting");
    expect(res.stdout).not.toContain("wave-branch-work@h1");
    expect(res.stdout).not.toContain("wave-branch-extra@h1");
  });

  test("fails non-zero without printing CHANGED when state dir cannot be created or written", () => {
    const sb1 = setupPollSandbox({
      laneStatusOutput: "NAME STATUS AGE\nwave-1@h1 waiting 1m\n",
    });
    const blockedStatePath = join(sb1.root, "not-a-dir");
    writeFileSync(blockedStatePath, "blocker", "utf8");
    const mkdirFail = spawnSync("bash", [pollScript, blockedStatePath, sb1.projDir, "wave-", "1", "1"], {
      env: sb1.env,
      encoding: "utf8",
    });
    expect(mkdirFail.status).not.toBe(0);
    expect(mkdirFail.stdout).not.toContain("CHANGED");

    const sb2 = setupPollSandbox({
      laneStatusOutput: "NAME STATUS AGE\nwave-1@h1 waiting 1m\n",
    });
    mkdirSync(join(sb2.stateDir, "poll-prev"), { recursive: true });
    const writeFail = spawnSync("bash", [pollScript, sb2.stateDir, sb2.projDir, "wave-", "1", "1"], {
      env: sb2.env,
      encoding: "utf8",
    });
    expect(writeFail.status).not.toBe(0);
    expect(writeFail.stdout).not.toContain("CHANGED");
  });

  test("handles leading-zero minutes and interval without bash octal parse error", () => {
    const sb = setupPollSandbox({
      laneStatusOutput: "NAME STATUS AGE\nwave-1@h1 waiting 1m\n",
    });
    const res = spawnSync("bash", [pollScript, sb.stateDir, sb.projDir, "wave-", "08", "09"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toContain("CHANGED at ");
    expect(res.stdout).toContain("> wave-1@h1 waiting");

    const sbZero = setupPollSandbox({ laneStatusOutput: "" });
    const zero = spawnSync("bash", [pollScript, sbZero.stateDir, sbZero.projDir, "wave-", "00", "08"], {
      env: sbZero.env,
      encoding: "utf8",
    });
    expect(zero.status).toBe(0);
    expect(zero.stderr).toBe("");
    expect(zero.stdout).toMatch(/^NO CHANGE after 0m at \d{2}:\d{2}\nNOT WATCHING NOW\./);
  });

  test("reports WAITING only for exact waiting status and ignores working, done, stalled, and -", () => {
    const sb = setupPollSandbox({
      laneStatusOutput: [
        "NAME STATUS AGE",
        "wave-work@h1 working 5m",
        "wave-wait@h1 waiting 2m",
        "wave-done@h1 done 1m",
        "wave-stall@h1 stalled 40s",
        "wave-none@h1 - 10s",
        "wave-prefix@h1 waiting-extra 1m",
      ].join("\n") + "\n",
    });

    const res = spawnSync("bash", [pollScript, sb.stateDir, sb.projDir, "wave-", "1", "1"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("> wave-wait@h1 waiting");
    expect(res.stdout).not.toContain("wave-work@h1");
    expect(res.stdout).not.toContain("wave-done@h1");
    expect(res.stdout).not.toContain("wave-stall@h1");
    expect(res.stdout).not.toContain("wave-none@h1");
    expect(res.stdout).not.toContain("wave-prefix@h1");
  });

  test("detects DIALOGS and strips @host before calling lane capture", () => {
    const sb = setupPollSandbox({
      laneStatusOutput: [
        "NAME STATUS AGE",
        "wave-a@host-a working 1m",
        "wave-b@host-b working 1m",
        "wave-c@host-a working 1m",
        "wave-d@host-b working 1m",
      ].join("\n") + "\n",
      captureByHandle: {
        "wave-a": "Choose an option\nEsc to cancel\n",
        "wave-b": "Proceed?\nEnter to confirm\n",
        "wave-c": "Do you want to continue?\n",
        "wave-d": "All tests passed\n",
      },
    });

    const res = spawnSync("bash", [pollScript, sb.stateDir, sb.projDir, "wave-", "1", "1"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("> wave-a dialog");
    expect(res.stdout).toContain("> wave-b dialog");
    expect(res.stdout).toContain("> wave-c dialog");
    expect(res.stdout).not.toContain("wave-d dialog");

    const capturedArgs = readFileSync(sb.captureLog, "utf8").trim().split("\n");
    expect(capturedArgs).toEqual([
      "capture wave-a -n 25",
      "capture wave-b -n 25",
      "capture wave-c -n 25",
      "capture wave-d -n 25",
    ]);
  });

  test("reports UNREACHABLE when ssh fails", () => {
    const sb = setupPollSandbox({
      laneStatusOutput: "NAME STATUS AGE\n",
      failSshHosts: new Set(["host-down"]),
    });

    const res = spawnSync("bash", [pollScript, sb.stateDir, sb.projDir, "wave-", "1", "1", "host-down"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("> UNREACHABLE host-down");
  });

  test("matches prefix literally and skips header rows", () => {
    const sb = setupPollSandbox({
      laneStatusOutput: [
        "NAME waiting 0s",
        "WORKTREE waiting 0s",
        "No waiting 0s",
        "v1.2-a@host waiting 1m",
        "v1x2-b@host waiting 1m",
      ].join("\n") + "\n",
    });

    const res = spawnSync("bash", [pollScript, sb.stateDir, sb.projDir, "v1.2-", "1", "1"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("> v1.2-a@host waiting");
    expect(res.stdout).not.toContain("v1x2-b@host");

    const headerRes = spawnSync("bash", [pollScript, makeTempDir("poll-hdr-"), sb.projDir, "N", "1", "1"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(headerRes.status).toBe(0);
    expect(headerRes.stdout).not.toContain("NAME waiting");
    expect(headerRes.stdout).not.toContain("No waiting");
  });

  test("exits 2 on missing arguments and exits 0 with NO CHANGE when MAX=0", () => {
    const sb = setupPollSandbox({ laneStatusOutput: "" });
    const bad = spawnSync("bash", [pollScript, "/tmp/state", "/tmp/proj"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain("Usage:");

    const zero = spawnSync("bash", [pollScript, sb.stateDir, sb.projDir, "wave-", "0", "1"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(zero.status).toBe(0);
    expect(zero.stdout).toMatch(/^NO CHANGE after 0m at \d{2}:\d{2}\nNOT WATCHING NOW\./);
  });

  test("reads local ~/lanes/*.status files without an SSH host and wakes on new lines", () => {
    const sb = setupPollSandbox({
      laneStatusOutput: "NAME STATUS AGE\n",
      localFiles: { "wave-local.status": "START\n" },
    });

    const first = spawnSync("bash", [pollScript, sb.stateDir, sb.projDir, "wave-", "1", "1"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(first.status).toBe(0);
    expect(first.stdout).toContain("> local:wave-local.status START");

    writeFileSync(
      join(sb.localHome, "lanes", "wave-local.status"),
      "START\nDONE\n",
      "utf8",
    );
    const second = spawnSync("bash", [pollScript, sb.stateDir, sb.projDir, "wave-", "1", "1"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(second.status).toBe(0);
    expect(second.stdout).toContain("> local:wave-local.status DONE");
    expect(second.stdout).not.toContain("> local:wave-local.status START");
  });

  test("collects PR URLs under PRS: and wakes when a PR transitions from queued to dropped", () => {
    const queuedPr = {
      number: 42,
      url: "https://github.com/org/app/pull/42",
      state: "OPEN",
      isDraft: false,
      headRefOid: "abc1234000000000000000000000000000000000",
      baseRefName: "main",
      reviewDecision: "APPROVED",
      mergeCommit: null,
      autoMergeRequest: null,
      mergeQueueEntry: { position: 1, state: "QUEUED" },
      commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
      timelineItems: { nodes: [] },
    };
    const droppedPr = {
      ...queuedPr,
      mergeQueueEntry: null,
      timelineItems: {
        nodes: [
          { __typename: "AddedToMergeQueueEvent", createdAt: "2026-12-18T03:00:00Z" },
          { __typename: "RemovedFromMergeQueueEvent", createdAt: "2026-12-18T03:05:00Z", reason: "failed_checks" },
        ],
      },
    };
    const sb = setupPollSandbox({
      laneStatusOutput: "NAME STATUS AGE\n",
      localFiles: {
        "wave-1.status":
          "PR https://github.com/org/app/pull/42\nLANDING https://github.com/org/app/pull/42\n",
      },
      ghState: {
        graphqlByKey: { "org/app#42": queuedPr },
        runsByRepo: {
          "org/app": {
            workflow_runs: [
              {
                head_branch: "gh-readonly-queue/main/pr-42-xyz",
                conclusion: "failure",
                created_at: "2026-12-18T03:03:00Z",
                html_url: "https://github.com/org/app/actions/runs/901",
              },
            ],
          },
        },
      },
    });

    const first = spawnSync("bash", [pollScript, sb.stateDir, sb.projDir, "wave-", "1", "1"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(first.status).toBe(0);
    expect(first.stdout).toContain("> PRS:");
    expect(first.stdout).toContain(
      "> pr org/app#42 state=open head=abc1234 ci=success review=approved queue=queued",
    );
    expect(readFileSync(sb.ghLog, "utf8").trim().split("\n")).toHaveLength(1);

    writeFileSync(
      sb.ghStatePath,
      JSON.stringify({
        graphqlByKey: { "org/app#42": droppedPr },
        runsByRepo: {
          "org/app": {
            workflow_runs: [
              {
                head_branch: "gh-readonly-queue/main/pr-42-xyz",
                conclusion: "failure",
                created_at: "2026-12-18T03:03:00Z",
                html_url: "https://github.com/org/app/actions/runs/901",
              },
            ],
          },
        },
      }),
      "utf8",
    );

    const second = spawnSync("bash", [pollScript, sb.stateDir, sb.projDir, "wave-", "1", "1"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(second.status).toBe(0);
    expect(second.stdout).toContain(
      "< pr org/app#42 state=open head=abc1234 ci=success review=approved queue=queued",
    );
    expect(second.stdout).toContain(
      "> pr org/app#42 state=open head=abc1234 ci=success review=approved queue=dropped reason=failed_checks at=2026-12-18T03:05:00Z run=https://github.com/org/app/actions/runs/901",
    );
  });

  test("never invokes gh when status lines contain no pull request URL", () => {
    const sb = setupPollSandbox({
      laneStatusOutput: "NAME STATUS AGE\nwave-1 waiting 1m\n",
      localFiles: { "wave-1.status": "START\nDONE\n" },
    });

    const res = spawnSync("bash", [pollScript, sb.stateDir, sb.projDir, "wave-", "1", "1"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    expect(existsSync(sb.ghLog)).toBe(false);
  });

  test("reads only status files that start with the handle prefix, on this machine and over SSH", () => {
    const openPr = (number) => ({
      number,
      url: `https://github.com/org/app/pull/${number}`,
      state: "OPEN",
      isDraft: false,
      headRefOid: "abc1234000000000000000000000000000000000",
      baseRefName: "main",
      reviewDecision: null,
      mergeCommit: null,
      autoMergeRequest: null,
      mergeQueueEntry: null,
      commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING" } } }] },
      timelineItems: { nodes: [] },
    });
    const sb = setupPollSandbox({
      laneStatusOutput: "NAME STATUS AGE\n",
      localFiles: {
        "wave-1.status": "PR https://github.com/org/app/pull/1\n",
        "other-1.status": "PR https://github.com/org/app/pull/2\n",
      },
      sshHosts: {
        "host-a": {
          "wave-2.status": "PR https://github.com/org/app/pull/3\n",
          "other-2.status": "PR https://github.com/org/app/pull/4\n",
        },
      },
      ghState: {
        graphqlByKey: {
          "org/app#1": openPr(1),
          "org/app#2": openPr(2),
          "org/app#3": openPr(3),
          "org/app#4": openPr(4),
        },
      },
    });

    const res = spawnSync("bash", [pollScript, sb.stateDir, sb.projDir, "wave-", "1", "1", "host-a"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("> local:wave-1.status PR https://github.com/org/app/pull/1");
    expect(res.stdout).toContain("> host-a:wave-2.status PR https://github.com/org/app/pull/3");
    expect(res.stdout).not.toContain("other-");
    expect(res.stdout).toContain("> pr org/app#1 ");
    expect(res.stdout).toContain("> pr org/app#3 ");
    expect(res.stdout).not.toContain("org/app#2");
    expect(res.stdout).not.toContain("org/app#4");
    expect(readFileSync(sb.ghLog, "utf8").trim().split("\n")).toHaveLength(2);

    const badPrefix = spawnSync("bash", [pollScript, sb.stateDir, sb.projDir, "wave *", "1", "1"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(badPrefix.status).toBe(2);
    expect(badPrefix.stderr).toContain("handle prefix");
  });

  test("a review, a new head or a failed check alone does not wake the watcher, and a green check does", async () => {
    const pr = (overrides) => ({
      number: 42,
      url: "https://github.com/org/app/pull/42",
      state: "OPEN",
      isDraft: false,
      headRefOid: "abc1234000000000000000000000000000000000",
      baseRefName: "main",
      reviewDecision: "REVIEW_REQUIRED",
      mergeCommit: null,
      autoMergeRequest: null,
      mergeQueueEntry: null,
      commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING" } } }] },
      timelineItems: { nodes: [] },
      ...overrides,
    });
    const setPr = (sb, value) =>
      writeFileSync(sb.ghStatePath, JSON.stringify({ graphqlByKey: { "org/app#42": value } }), "utf8");
    const sb = setupPollSandbox({
      laneStatusOutput: "NAME STATUS AGE\n",
      localFiles: { "wave-1.status": "CODE-READY https://github.com/org/app/pull/42 abc1234\n" },
      ghState: { graphqlByKey: { "org/app#42": pr({}) } },
    });

    const seed = spawnSync("bash", [pollScript, sb.stateDir, sb.projDir, "wave-", "1", "1"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(seed.status).toBe(0);
    expect(seed.stdout).toContain(
      "> pr org/app#42 state=open head=abc1234 ci=pending review=required queue=none",
    );

    setPr(
      sb,
      pr({
        reviewDecision: "APPROVED",
        headRefOid: "def5678000000000000000000000000000000000",
        commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] },
      }),
    );
    const child = spawn("bash", [pollScript, sb.stateDir, sb.projDir, "wave-", "5", "1"], {
      env: sb.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    pollChildren.push(child);
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    const exited = new Promise((done) => child.once("exit", done));

    await new Promise((r) => setTimeout(r, 3500));
    expect(stdout).toBe("");
    expect(child.exitCode).toBeNull();

    setPr(
      sb,
      pr({
        reviewDecision: "APPROVED",
        headRefOid: "def5678000000000000000000000000000000000",
        commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
      }),
    );
    expect(await exited).toBe(0);
    expect(stdout).toContain("CHANGED at ");
    expect(stdout).toContain(
      "< pr org/app#42 state=open head=abc1234 ci=pending review=required queue=none",
    );
    expect(stdout).toContain(
      "> pr org/app#42 state=open head=def5678 ci=success review=approved queue=none",
    );

    setPr(
      sb,
      pr({
        reviewDecision: "APPROVED",
        headRefOid: "def5678000000000000000000000000000000000",
        commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
        mergeQueueEntry: { state: "QUEUED" },
      }),
    );
    const queued = spawnSync("bash", [pollScript, sb.stateDir, sb.projDir, "wave-", "1", "1"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(queued.status).toBe(0);
    expect(queued.stdout).toContain(
      "> pr org/app#42 state=open head=def5678 ci=success review=approved queue=queued",
    );
  }, 20000);

  test("a failure that a CI retry hid wakes the watcher when a new one shows on a pull request, and a new head without one or a shorter list does not", async () => {
    const retriedCheck = (job, ...tests) => ({
      __typename: "CheckRun",
      detailsUrl: `https://github.com/org/app/actions/runs/7/job/${job}`,
      annotations: {
        nodes: tests.map((id) => ({ annotationLevel: "WARNING", title: `FLAKY: ${id}`, message: "failed, then passed rerun alone." })),
      },
    });
    const pending = (head, ...checkRuns) =>
      openPr({
        reviewDecision: "REVIEW_REQUIRED",
        headRefOid: `${head}000000000000000000000000000000000`,
        commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING", contexts: { nodes: checkRuns } } } }] },
      });
    const line = (head, retried = "") => `pr org/app#42 state=open head=${head} ci=pending review=required queue=none${retried}`;
    const sb = setupPollSandbox({
      laneStatusOutput: "NAME STATUS AGE\n",
      localFiles: { "wave-1.status": "CODE-READY https://github.com/org/app/pull/42 abc1234\n" },
      ghState: { graphqlByKey: { "org/app#42": pending("abc1234") } },
    });
    const seed = runWatcher(sb, ["1", "1"]);
    expect(seed.status).toBe(0);
    expect(seed.stdout).toContain(`> ${line("abc1234")}`);

    setPr(sb, pending("abc1234", retriedCheck(1, "ui::resize")));
    const appeared = runWatcher(sb, ["1", "1"]);
    expect(appeared.status).toBe(0);
    expect(appeared.stdout).toContain("CHANGED at ");
    expect(appeared.stdout).toContain(`> ${line("abc1234", " retried=1")}`);

    setPr(sb, pending("def5678"));
    const quiet = startWatcher(sb, ["5", "1"]);
    await pause(3500);
    expect(quiet.stdout).toBe("");
    expect(quiet.child.exitCode).toBeNull();

    setPr(sb, pending("def5678", retriedCheck(2, "ui::resize"), retriedCheck(3, "feed::resync")));
    expect(await quiet.exited).toBe(0);
    expect(quiet.stdout).toContain("CHANGED at ");
    expect(quiet.stdout).toContain(`> ${line("def5678", " retried=2")}`);

    setPr(sb, pending("def5678", retriedCheck(2, "ui::resize"), retriedCheck(3, "feed::resync"), retriedCheck(4, "net::retry")));
    const grew = runWatcher(sb, ["1", "1"]);
    expect(grew.status).toBe(0);
    expect(grew.stdout).toContain("CHANGED at ");
    expect(grew.stdout).toContain(`> ${line("def5678", " retried=3")}`);

    setPr(sb, pending("def5678", retriedCheck(3, "feed::resync"), retriedCheck(4, "net::retry")));
    const shrank = startWatcher(sb, ["5", "1"]);
    await pause(3500);
    expect(shrank.stdout).toBe("");
    expect(shrank.child.exitCode).toBeNull();

    setPr(sb, pending("def5678", retriedCheck(3, "feed::resync"), retriedCheck(9, "net::retry")));
    expect(await shrank.exited).toBe(0);
    expect(shrank.stdout).toContain("CHANGED at ");
    expect(shrank.stdout).toContain(`> ${line("def5678", " retried=2")}`);
  }, 40000);

  test("a watcher that cannot read or write its snapshot says that it is not watching, and the change is not lost", async () => {
    const unreadable = setupPollSandbox({
      laneStatusOutput: "NAME STATUS AGE\nwave-1 waiting 1m\n",
    });
    mkdirSync(join(unreadable.stateDir, "poll-prev"), { recursive: true });

    const failed = spawnSync("bash", [pollScript, unreadable.stateDir, unreadable.projDir, "wave-", "1", "1"], {
      env: unreadable.env,
      encoding: "utf8",
    });
    expect(failed.status).toBe(1);
    expect(failed.stdout).toMatch(
      /^NOT WATCHING NOW\. Start the watcher again before you act on this:\n  bash .+ wave- 1 1\n$/,
    );

    const sb = setupPollSandbox({
      laneStatusOutput: "NAME STATUS AGE\n",
      localFiles: { "wave-a.status": "STARTED\n" },
    });
    expect(runWatcher(sb, ["1", "1"]).stdout).toMatch(/^CHANGED at /);
    const sleepGate = holdSleep(sb, "7");
    const watcher = startWatcher(sb, ["5", "7"]);
    await until(() => existsSync(`${sleepGate}.held`), "the watcher to sleep", 15000);
    const blocker = join(sb.stateDir, `poll-prev.tmp.${watcher.child.pid}`);
    mkdirSync(blocker);
    writeFileSync(join(sb.localHome, "lanes", "wave-a.status"), "STARTED\nDONE\n", "utf8");
    rmSync(sleepGate);
    expect(await watcher.exited).toBe(1);
    expect(watcher.stdout).toMatch(
      /^NOT WATCHING NOW\. Start the watcher again before you act on this:\n  bash .+ wave- 5 7\n$/,
    );
    const check = checkWatcher(sb);
    expect(check.stdout).toMatch(/^STALE: last cycle \d+m ago\. The watcher stopped without exiting\.\n/);
    expect(check.status).toBe(1);

    rmSync(blocker, { recursive: true });
    const again = runWatcher(sb, ["1", "1"]);
    expect(again.stdout).toMatch(/^CHANGED at /);
    expect(again.stdout).toContain("> local:wave-a.status DONE");
  }, 60000);

  test("--check reports missing heartbeat and stale state after normal exits", () => {
    const sb = setupPollSandbox({
      laneStatusOutput: "NAME STATUS AGE\nwave-1 waiting 1m\n",
    });

    const missing = spawnSync("bash", [pollScript, "--check", sb.stateDir], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(missing.status).toBe(1);
    expect(missing.stdout).toContain(`STALE: no watcher has run in ${sb.stateDir}`);
    expect(missing.stdout).toContain(
      "Audit every lane and every open pull request now, then start the watcher again.",
    );

    const changed = spawnSync("bash", [pollScript, sb.stateDir, sb.projDir, "wave-", "1", "1"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(changed.status).toBe(0);

    const afterChanged = spawnSync("bash", [pollScript, "--check", sb.stateDir], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(afterChanged.status).toBe(1);
    expect(afterChanged.stdout).toMatch(
      /^STALE: last cycle \d+m ago\. The watcher exited after CHANGED and was not started again\.\nAudit every lane and every open pull request now, then start the watcher again\.\n  bash .+\n$/,
    );
    const restartLine = (out) => out.split("\n").find((line) => line.startsWith("  bash "));
    expect(restartLine(afterChanged.stdout)).toBe(restartLine(changed.stdout));
    expect(restartLine(afterChanged.stdout)).toContain(` ${sb.projDir} wave- 1 1`);

    const noChange = spawnSync("bash", [pollScript, sb.stateDir, sb.projDir, "wave-", "0", "1"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(noChange.status).toBe(0);

    const afterNoChange = spawnSync("bash", [pollScript, "--check", sb.stateDir], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(afterNoChange.status).toBe(1);
    expect(afterNoChange.stdout).toMatch(
      /^STALE: last cycle \d+m ago\. The watcher exited after NO-CHANGE and was not started again\.\nAudit every lane and every open pull request now, then start the watcher again\.\n  bash .+\n$/,
    );
    expect(restartLine(afterNoChange.stdout)).toBe(restartLine(noChange.stdout));
    expect(restartLine(afterNoChange.stdout)).toContain(` ${sb.projDir} wave- 0 1`);
  });

  test("while a watcher runs, --check reports LIVE and a second watcher prints ALREADY WATCHING", async () => {
    const sb = setupPollSandbox({
      laneStatusOutput: "NAME STATUS AGE\n",
      localFiles: { "wave-1.status": "START\n" },
    });

    const seed = spawnSync("bash", [pollScript, sb.stateDir, sb.projDir, "wave-", "1", "1"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(seed.status).toBe(0);

    const child = spawn("bash", [pollScript, sb.stateDir, sb.projDir, "wave-", "5", "5"], {
      env: sb.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    pollChildren.push(child);

    const hbPath = join(sb.stateDir, "poll-heartbeat");
    const exitPath = join(sb.stateDir, "poll-exit");
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (!existsSync(exitPath) && existsSync(hbPath)) {
        const parts = readFileSync(hbPath, "utf8").trim().split(/\s+/);
        if (Number(parts[2]) === child.pid) break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }

    const live = spawnSync("bash", [pollScript, "--check", sb.stateDir], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(live.status).toBe(0);
    expect(live.stdout).toMatch(/^LIVE: last cycle \d+s ago\n$/);

    const second = spawnSync("bash", [pollScript, sb.stateDir, sb.projDir, "wave-", "5", "5"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(second.status).toBe(0);
    expect(second.stdout).toBe(`ALREADY WATCHING pid ${child.pid}\n`);

    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));

    const stopped = spawnSync("bash", [pollScript, "--check", sb.stateDir], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(stopped.status).toBe(1);
    expect(stopped.stdout).toMatch(
      /^STALE: last cycle \d+m ago\. The watcher stopped without exiting\.\nAudit every lane and every open pull request now, then start the watcher again\.\n  bash .+ wave- 5 5\n$/,
    );
  });

  test("both CHANGED and NO CHANGE exits print NOT WATCHING NOW with a shell-quoted restart command", () => {
    const sb = setupPollSandbox({
      laneStatusOutput: "NAME STATUS AGE\nwave-1 waiting 1m\n",
      stateDirName: "state dir",
    });

    const changed = spawnSync(
      "bash",
      [pollScript, sb.stateDir, sb.projDir, "wave-", "1", "30"],
      { env: sb.env, encoding: "utf8" },
    );
    expect(changed.status).toBe(0);
    expect(changed.stdout).toContain(
      "NOT WATCHING NOW. Start the watcher again before you act on this:\n  bash ",
    );
    const changedCmd = changed.stdout
      .split("\n")
      .find((line) => line.startsWith("  bash "))
      ?.trim();
    expect(changedCmd).toBeDefined();
    expect(changedCmd).toContain("state\\ dir");

    const noChange = spawnSync(
      "bash",
      [pollScript, sb.stateDir, sb.projDir, "wave-", "0", "30"],
      { env: sb.env, encoding: "utf8" },
    );
    expect(noChange.status).toBe(0);
    expect(noChange.stdout).toContain(
      "NOT WATCHING NOW. Start the watcher again before you act on this:\n  bash ",
    );
    const noChangeCmd = noChange.stdout
      .split("\n")
      .find((line) => line.startsWith("  bash "))
      ?.trim();
    expect(noChangeCmd).toBeDefined();
    expect(noChangeCmd).toContain("state\\ dir");
  });

  test("a green head that gets a new head, a pending check or a failed check does not wake the watcher", async () => {
    const newHead = { headRefOid: "def5678000000000000000000000000000000000" };
    const sb = setupPollSandbox({
      laneStatusOutput: "NAME STATUS AGE\n",
      localFiles: { "wave-1.status": "CODE-READY https://github.com/org/app/pull/42 abc1234\n" },
      ghState: { graphqlByKey: { "org/app#42": openPr() } },
    });

    const seed = runWatcher(sb, ["1", "1"]);
    expect(seed.status).toBe(0);
    expect(seed.stdout).toContain("> pr org/app#42 state=open head=abc1234 ci=success review=approved queue=none");

    setPr(sb, openPr({ ...newHead, ...checkState("PENDING") }));
    const watcher = startWatcher(sb, ["5", "1"]);
    await pause(2500);
    setPr(sb, openPr({ ...newHead, ...checkState("FAILURE") }));
    await pause(2500);
    setPr(sb, openPr(checkState("FAILURE")));
    await pause(2500);
    setPr(sb, openPr());
    await pause(2500);
    expect(watcher.stdout).toBe("");
    expect(watcher.child.exitCode).toBeNull();

    setPr(sb, openPr(newHead));
    expect(await watcher.exited).toBe(0);
    expect(watcher.stdout).toContain("CHANGED at ");
    expect(watcher.stdout).toContain("> pr org/app#42 state=open head=def5678 ci=success review=approved queue=none");
  }, 30000);

  test("a heartbeat that names a process that is not a watcher is STALE, and a new watcher starts", async () => {
    const sb = setupPollSandbox({ laneStatusOutput: "NAME STATUS AGE\n" });
    expect(runWatcher(sb, ["1", "1"]).status).toBe(0);
    const staleLine = /^STALE: last cycle 0m ago\. The watcher stopped without exiting\.\n/;

    const other = spawn("sleep", ["30"], { stdio: "ignore" });
    pollChildren.push(other);
    writeFileSync(join(sb.stateDir, "poll-heartbeat"), `${Math.floor(Date.now() / 1000)} 60 ${other.pid}\n`, "utf8");
    rmSync(join(sb.stateDir, "poll-exit"));
    const reused = checkWatcher(sb);
    expect(reused.status).toBe(1);
    expect(reused.stdout).toMatch(staleLine);
    expect(runWatcher(sb, ["0", "1"]).stdout).toMatch(/^NO CHANGE after 0m/);

    const holder = startWatcher(sb, ["5", "5"], "bash", ["-c", 'bash "$0" "$@" & echo $!; exec sleep 30', pollScript]);
    await until(() => /^\d+\n/.test(holder.stdout), "the watcher's pid");
    const watcherPid = Number(holder.stdout.split("\n")[0]);
    await until(() => heartbeatPid(sb) === watcherPid && !existsSync(join(sb.stateDir, "poll-exit")), "the heartbeat");
    process.kill(watcherPid, "SIGKILL");
    await until(
      () => spawnSync("ps", ["-o", "stat=", "-p", String(watcherPid)], { encoding: "utf8" }).stdout.trim().startsWith("Z"),
      "the killed watcher to stay unreaped",
    );
    const zombie = checkWatcher(sb);
    expect(zombie.status).toBe(1);
    expect(zombie.stdout).toMatch(staleLine);
    expect(runWatcher(sb, ["0", "1"]).stdout).toMatch(/^NO CHANGE after 0m/);
  }, 20000);

  test("where ps cannot print a command line, a running watcher still counts as live", async () => {
    const sb = setupPollSandbox({ laneStatusOutput: "NAME STATUS AGE\n" });
    writeExecutable(join(sb.binDir, "ps"), "#!/usr/bin/env bash\nexit 1\n");
    expect(runWatcher(sb, ["1", "1"]).status).toBe(0);

    const watcher = startWatcher(sb, ["5", "5"]);
    await until(() => heartbeatPid(sb) === watcher.child.pid && !existsSync(join(sb.stateDir, "poll-exit")), "the heartbeat");
    const live = checkWatcher(sb);
    expect(live.status).toBe(0);
    expect(live.stdout).toMatch(/^LIVE: /);
    expect(runWatcher(sb, ["5", "5"]).stdout).toBe(`ALREADY WATCHING pid ${watcher.child.pid}\n`);
  }, 20000);

  test("two watchers started at the same moment leave one running", async () => {
    const sb = setupPollSandbox({ laneStatusOutput: "NAME STATUS AGE\n" });
    expect(runWatcher(sb, ["1", "1"]).status).toBe(0);

    for (let round = 0; round < 8; round++) {
      const pair = [startWatcher(sb, ["5", "5"]), startWatcher(sb, ["5", "5"])];
      const first = await Promise.race(pair.map((run, index) => run.exited.then((code) => ({ code, index }))));
      const stopped = pair[first.index];
      const running = pair[1 - first.index];
      expect(first.code).toBe(0);
      expect(stopped.stdout).toBe(`ALREADY WATCHING pid ${running.child.pid}\n`);
      await pause(300);
      expect(running.child.exitCode).toBeNull();
      expect(running.stdout).toBe("");
      expect(heartbeatPid(sb)).toBe(running.child.pid);
      running.child.kill("SIGKILL");
      await running.exited;
    }
  }, 60000);

  test("a start lock left by a starter that died does not block the next start", () => {
    for (const leftover of ["1\n", ""]) {
      const sb = setupPollSandbox({ laneStatusOutput: "NAME STATUS AGE\nwave-1 waiting 1m\n" });
      mkdirSync(sb.stateDir, { recursive: true });
      writeFileSync(join(sb.stateDir, "poll-start"), leftover);

      const started = runWatcher(sb, ["1", "1"]);
      expect(started.status).toBe(0);
      expect(started.stdout).toContain("CHANGED at ");
      expect(readdirSync(sb.stateDir)).not.toContain("poll-start");
    }
  }, 30000);

  test("a watcher stopped by a signal records the exit and prints the restart command", async () => {
    for (const [signal, code] of [["SIGTERM", 143], ["SIGHUP", 129]]) {
      const sb = setupPollSandbox({ laneStatusOutput: "NAME STATUS AGE\n" });
      expect(runWatcher(sb, ["1", "1"]).status).toBe(0);

      const watcher = startWatcher(sb, ["5", "30"]);
      await until(() => heartbeatPid(sb) === watcher.child.pid && !existsSync(join(sb.stateDir, "poll-exit")), "the heartbeat");
      await pause(500);
      const signalled = Date.now();
      watcher.child.kill(signal);
      expect(await watcher.exited).toBe(code);
      expect(Date.now() - signalled).toBeLessThan(5000);
      expect(watcher.stdout).toMatch(
        /^NOT WATCHING NOW\. Start the watcher again before you act on this:\n  bash .+ wave- 5 30\n$/,
      );

      const after = checkWatcher(sb);
      expect(after.status).toBe(1);
      expect(after.stdout).toContain(`The watcher exited after ${signal} and was not started again.`);
    }
  }, 30000);

  test("a pull request URL with number 0 or a leading zero does not hide the other pull requests", () => {
    const sb = setupPollSandbox({
      laneStatusOutput: "NAME STATUS AGE\n",
      localFiles: {
        "wave-1.status": "PR https://github.com/org/app/pull/42\n",
        "wave-2.status":
          "QUESTION is https://github.com/org/app/pull/0 a placeholder?\nPR https://github.com/org/app/pull/007\n",
      },
      ghState: { graphqlByKey: { "org/app#42": openPr() } },
    });

    const res = runWatcher(sb, ["1", "1"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("> pr org/app#42 state=open head=abc1234 ci=success review=approved queue=none");
    expect(res.stdout).not.toContain("UNREADABLE");
    expect(readFileSync(sb.ghLog, "utf8").trim().split("\n")).toHaveLength(1);
  });

  test("a failed read of pull request state shows in the snapshot", () => {
    const sb = setupPollSandbox({
      laneStatusOutput: "NAME STATUS AGE\n",
      localFiles: { "wave-1.status": "PR https://github.com/org/app/pull/42\n" },
      ghState: { graphqlByKey: { "org/app#42": openPr() } },
    });
    writeExecutable(join(sb.binDir, "node"), "#!/usr/bin/env bash\nprintf 'boom\\n' >&2\nexit 3\n");

    const res = runWatcher(sb, ["1", "1"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("> PRS UNREADABLE: pr-landing.mjs status exited 3: boom");
  });

  test("a watcher that another watcher replaced while it was stuck stops and leaves the state alone", async () => {
    const stuckWatcher = async () => {
      const sb = setupPollSandbox({ laneStatusOutput: "NAME STATUS AGE\n" });
      expect(runWatcher(sb, ["1", "1"]).status).toBe(0);
      writeFileSync(sb.laneGate, "", "utf8");
      const stuck = startWatcher(sb, ["5", "1"]);
      await until(() => existsSync(`${sb.laneGate}.held`), "the watcher to block in its snapshot");
      ageHeartbeat(sb, 1000);
      return { sb, stuck };
    };

    const live = await stuckWatcher();
    const replacement = startWatcher(live.sb, ["5", "1"]);
    await until(() => heartbeatPid(live.sb) === replacement.child.pid, "the replacement's heartbeat");
    rmSync(live.sb.laneGate);
    expect(await live.stuck.exited).toBe(0);
    expect(live.stuck.stdout).toBe(`ALREADY WATCHING pid ${replacement.child.pid}\n`);
    await pause(1500);
    expect(replacement.child.exitCode).toBeNull();
    expect(replacement.stdout).toBe("");
    expect(existsSync(join(live.sb.stateDir, "poll-exit"))).toBe(false);

    const ended = await stuckWatcher();
    const short = runWatcher(ended.sb, ["0", "1"]);
    expect(short.stdout).toMatch(/^NO CHANGE after 0m/);
    rmSync(ended.sb.laneGate);
    expect(await ended.stuck.exited).toBe(1);
    expect(ended.stuck.stdout).toMatch(
      /^NOT WATCHING NOW\. Start the watcher again before you act on this:\n  bash .+ wave- 5 1\n$/,
    );
    expect(readFileSync(join(ended.sb.stateDir, "poll-exit"), "utf8")).toMatch(
      new RegExp(`^\\d+ NO-CHANGE ${short.pid} \\S+\\n$`),
    );
  }, 30000);

  test("a watcher that another one replaced while it slept writes no exit record at a signal or at its time limit", async () => {
    const replacedWhileAsleep = async (maxMinutes) => {
      const sb = setupPollSandbox({ laneStatusOutput: "NAME STATUS AGE\n" });
      const clockOffset = shiftClock(sb);
      expect(runWatcher(sb, ["1", "1"]).status).toBe(0);
      const sleepGate = holdSleep(sb, "7");
      const replaced = startWatcher(sb, [maxMinutes, "7"]);
      await until(() => existsSync(`${sleepGate}.held`), "the watcher to sleep", 15000);
      ageHeartbeat(sb, 1000);
      writeFileSync(clockOffset, "100\n", "utf8");
      const replacement = startWatcher(sb, ["5", "30"]);
      await until(() => heartbeatPid(sb) === replacement.child.pid, "the replacement's heartbeat", 15000);
      return { sb, sleepGate, replaced, replacement };
    };
    const expectUntouched = async ({ sb, replaced, replacement }, exitCode) => {
      expect(await replaced.exited).toBe(exitCode);
      expect(replaced.stdout).toBe(`ALREADY WATCHING pid ${replacement.child.pid}\n`);
      expect(existsSync(join(sb.stateDir, "poll-exit"))).toBe(false);
      expect(heartbeatPid(sb)).toBe(replacement.child.pid);
      expect(replacement.child.exitCode).toBeNull();
      const check = checkWatcher(sb);
      expect(check.stdout).toMatch(/^LIVE: last cycle \d+s ago\n$/);
      expect(check.status).toBe(0);
    };

    const signalled = await replacedWhileAsleep("5");
    signalled.replaced.child.kill("SIGTERM");
    await expectUntouched(signalled, 143);

    const timedOut = await replacedWhileAsleep("1");
    rmSync(timedOut.sleepGate);
    await expectUntouched(timedOut, 0);
  }, 60000);

  test("a watcher that waits for the start lock compares against the snapshot that was written while it waited", async () => {
    const sb = setupPollSandbox({
      laneStatusOutput: "NAME STATUS AGE\n",
      localFiles: { "wave-a.status": "STARTED\n" },
    });
    const lastSnapshot = () => join(sb.stateDir, `poll-prev.${heartbeatPid(sb)}`);
    expect(runWatcher(sb, ["1", "1"]).stdout).toMatch(/^CHANGED at /);
    const older = readFileSync(lastSnapshot(), "utf8");
    writeFileSync(join(sb.localHome, "lanes", "wave-a.status"), "STARTED\nDONE\n", "utf8");
    expect(runWatcher(sb, ["1", "1"]).stdout).toMatch(/^CHANGED at /);
    const newer = readFileSync(lastSnapshot(), "utf8");
    expect(newer).not.toBe(older);

    writeFileSync(lastSnapshot(), older, "utf8");
    const lock = join(sb.stateDir, "poll-start");
    writeFileSync(lock, `${Math.floor(Date.now() / 1000) + 1000}\n`, "utf8");
    const sleepGate = holdSleep(sb, "7");
    const sleepLog = `${sleepGate}.log`;
    const waiting = startWatcher(sb, ["5", "7"]);
    await until(
      () => existsSync(sleepLog) && readFileSync(sleepLog, "utf8").split("\n").includes("0.2"),
      "the watcher to wait for the start lock",
      15000,
    );
    writeFileSync(lastSnapshot(), newer, "utf8");
    rmSync(lock);
    await until(
      () => existsSync(`${sleepGate}.held`) || waiting.child.exitCode !== null,
      "the watcher to finish a cycle or to exit",
      15000,
    );

    expect(waiting.stdout).toBe("");
    expect(waiting.child.exitCode).toBeNull();
    expect(heartbeatPid(sb)).toBe(waiting.child.pid);
  }, 60000);

  test("a heartbeat that holds the process id of another watcher or of another program is STALE", async () => {
    const elsewhere = setupPollSandbox({ laneStatusOutput: "NAME STATUS AGE\n" });
    expect(runWatcher(elsewhere, ["1", "1"]).status).toBe(0);
    const watcher = startWatcher(elsewhere, ["5", "30"]);
    await until(
      () => heartbeatPid(elsewhere) === watcher.child.pid && !existsSync(join(elsewhere.stateDir, "poll-exit")),
      "the other watcher's heartbeat",
      15000,
    );
    const decoy = spawn("bash", ["-c", "sleep 30; : poll.sh"], { stdio: "ignore" });
    pollChildren.push(decoy);
    await until(
      () => spawnSync("ps", ["-o", "args=", "-p", String(decoy.pid)], { encoding: "utf8" }).stdout.includes("poll.sh"),
      "the decoy's command line",
    );

    const sb = setupPollSandbox({ laneStatusOutput: "NAME STATUS AGE\n" });
    expect(runWatcher(sb, ["1", "1"]).status).toBe(0);
    const identities = [
      `${watcher.child.pid}`,
      `${watcher.child.pid} tick1`,
      `${watcher.child.pid} Thu_Jan_1_00:00:00_1970`,
      `${decoy.pid}`,
    ];
    for (const identity of identities) {
      writeFileSync(join(sb.stateDir, "poll-heartbeat"), `${Math.floor(Date.now() / 1000)} 60 ${identity}\n`, "utf8");
      rmSync(join(sb.stateDir, "poll-exit"), { force: true });
      const check = checkWatcher(sb);
      expect(check.stdout).toMatch(/^STALE: last cycle 0m ago\. The watcher stopped without exiting\.\n/);
      expect(check.status).toBe(1);
      expect(runWatcher(sb, ["0", "1"]).stdout).toMatch(/^NO CHANGE after 0m/);
    }

    const own = checkWatcher(elsewhere);
    expect(own.stdout).toMatch(/^LIVE: /);
    expect(own.status).toBe(0);
  }, 60000);

  test("where ps cannot print a command line, a heartbeat without the start of its process, or with another start, is STALE", () => {
    const sb = setupPollSandbox({ laneStatusOutput: "NAME STATUS AGE\n" });
    writeExecutable(join(sb.binDir, "ps"), "#!/usr/bin/env bash\nexit 1\n");
    expect(runWatcher(sb, ["1", "1"]).status).toBe(0);

    const other = spawn("sleep", ["30"], { stdio: "ignore" });
    pollChildren.push(other);
    for (const identity of [`${other.pid}`, `${other.pid} tick1`]) {
      writeFileSync(join(sb.stateDir, "poll-heartbeat"), `${Math.floor(Date.now() / 1000)} 60 ${identity}\n`, "utf8");
      rmSync(join(sb.stateDir, "poll-exit"));
      const check = checkWatcher(sb);
      expect(check.stdout).toMatch(/^STALE: last cycle 0m ago\. The watcher stopped without exiting\.\n/);
      expect(check.status).toBe(1);
      expect(runWatcher(sb, ["0", "1"]).stdout).toMatch(/^NO CHANGE after 0m/);
    }
  }, 20000);

  test("a watcher that another one replaces between its check and its cycle write leaves the state to the new one", async () => {
    const sb = setupPollSandbox({ laneStatusOutput: "NAME STATUS AGE\n" });
    expect(runWatcher(sb, ["1", "1"]).status).toBe(0);
    const sleepGate = holdSleep(sb, "7");
    const writeGate = holdWrite(sb);
    const first = startWatcher(sb, ["5", "7"]);
    await until(() => existsSync(`${sleepGate}.held`), "the watcher to sleep", 15000);
    ageHeartbeat(sb, 1000);
    writeFileSync(writeGate, `poll-cycle.tmp.${first.child.pid}`, "utf8");
    rmSync(sleepGate);
    await until(() => existsSync(`${writeGate}.held`), "the watcher to reach its cycle write", 15000);

    const second = startWatcher(sb, ["5", "30"]);
    await until(() => heartbeatPid(sb) === second.child.pid, "the second watcher to take the state", 15000);
    rmSync(writeGate);
    expect(await Promise.race([first.exited, pause(8000).then(() => "still running")])).toBe(0);
    expect(first.stdout).toBe(`ALREADY WATCHING pid ${second.child.pid}\n`);
    expect(heartbeatPid(sb)).toBe(second.child.pid);
    expect(second.child.exitCode).toBeNull();
    expect(existsSync(join(sb.stateDir, "poll-exit"))).toBe(false);
    const check = checkWatcher(sb);
    expect(check.stdout).toMatch(/^LIVE: last cycle \d+s ago\n$/);
    expect(check.status).toBe(0);
  }, 60000);

  test("an exit record that a replaced watcher writes late does not hide the watcher that runs", async () => {
    const sb = setupPollSandbox({
      laneStatusOutput: "NAME STATUS AGE\n",
      localFiles: { "wave-a.status": "STARTED\n" },
    });
    expect(runWatcher(sb, ["1", "1"]).stdout).toMatch(/^CHANGED at /);
    const sleepGate = holdSleep(sb, "7");
    const writeGate = holdWrite(sb);
    const first = startWatcher(sb, ["5", "7"]);
    await until(() => existsSync(`${sleepGate}.held`), "the watcher to sleep", 15000);
    writeFileSync(writeGate, `poll-exit.tmp.${first.child.pid}`, "utf8");
    writeFileSync(join(sb.localHome, "lanes", "wave-a.status"), "STARTED\nDONE\n", "utf8");
    rmSync(sleepGate);
    await until(() => existsSync(`${writeGate}.held`), "the watcher to reach its exit record", 15000);
    ageHeartbeat(sb, 1000);

    const second = startWatcher(sb, ["5", "30"]);
    await until(() => heartbeatPid(sb) === second.child.pid, "the second watcher to take the state", 25000);
    rmSync(writeGate);
    expect(await first.exited).toBe(0);
    expect(first.stdout).toMatch(/^CHANGED at /);
    expect(first.stdout).toContain("NOT WATCHING NOW. Start the watcher again before you act on this:");

    const check = checkWatcher(sb);
    expect(check.stdout).toMatch(/^LIVE: last cycle \d+s ago\n$/);
    expect(check.status).toBe(0);
    expect(runWatcher(sb, ["5", "30"]).stdout).toBe(`ALREADY WATCHING pid ${second.child.pid}\n`);
    expect(second.child.exitCode).toBeNull();
    expect(readFileSync(join(sb.stateDir, "poll-exit"), "utf8")).toMatch(
      new RegExp(`^\\d+ CHANGED ${first.child.pid} \\S+\\n$`),
    );

    second.child.kill("SIGTERM");
    expect(await second.exited).toBe(143);
    const after = checkWatcher(sb);
    expect(after.stdout).toContain("The watcher exited after SIGTERM and was not started again.");
    expect(after.status).toBe(1);
  }, 90000);

  test("where ps cannot print a command line, a killed watcher that nothing has reaped is STALE", async () => {
    const sb = setupPollSandbox({ laneStatusOutput: "NAME STATUS AGE\n" });
    writeExecutable(
      join(sb.binDir, "ps"),
      `#!/usr/bin/env bash
real=$(PATH="\${PATH#*:}" command -v ps)
for arg in "$@"; do
  [ "$arg" != "args=" ] || exit 1
done
exec "$real" "$@"
`,
    );
    expect(runWatcher(sb, ["1", "1"]).status).toBe(0);

    const holder = startWatcher(sb, ["5", "5"], "bash", ["-c", 'bash "$0" "$@" & echo $!; exec sleep 30', pollScript]);
    await until(() => /^\d+\n/.test(holder.stdout), "the watcher's pid");
    const watcherPid = Number(holder.stdout.split("\n")[0]);
    await until(() => heartbeatPid(sb) === watcherPid && !existsSync(join(sb.stateDir, "poll-exit")), "the heartbeat");
    const live = checkWatcher(sb);
    expect(live.stdout).toMatch(/^LIVE: /);
    expect(live.status).toBe(0);

    process.kill(watcherPid, "SIGKILL");
    await until(
      () => spawnSync("ps", ["-o", "stat=", "-p", String(watcherPid)], { encoding: "utf8" }).stdout.trim().startsWith("Z"),
      "the killed watcher to stay unreaped",
    );
    const zombie = checkWatcher(sb);
    expect(zombie.stdout).toMatch(/^STALE: last cycle 0m ago\. The watcher stopped without exiting\.\n/);
    expect(zombie.status).toBe(1);
    expect(runWatcher(sb, ["0", "1"]).stdout).toMatch(/^NO CHANGE after 0m/);
  }, 20000);

  test("a snapshot that a replaced watcher writes late does not bring back a change that was already reported", async () => {
    const sb = setupPollSandbox({
      laneStatusOutput: "NAME STATUS AGE\n",
      localFiles: { "wave-a.status": "STARTED\n" },
    });
    const statusFile = join(sb.localHome, "lanes", "wave-a.status");
    expect(runWatcher(sb, ["1", "1"]).stdout).toMatch(/^CHANGED at /);
    const sleepGate = holdSleep(sb, "7");
    const writeGate = holdWrite(sb);
    const first = startWatcher(sb, ["5", "7"]);
    await until(() => existsSync(`${sleepGate}.held`), "the watcher to sleep", 15000);
    writeFileSync(writeGate, `poll-prev.tmp.${first.child.pid}`, "utf8");
    writeFileSync(statusFile, "STARTED\nDONE\n", "utf8");
    rmSync(sleepGate);
    await until(() => existsSync(`${writeGate}.held`), "the watcher to reach its snapshot write", 15000);
    ageHeartbeat(sb, 1000);

    writeFileSync(statusFile, "STARTED\nDONE\nLANDED\n", "utf8");
    const second = runWatcher(sb, ["1", "1"]);
    expect(second.stdout).toMatch(/^CHANGED at /);
    expect(second.stdout).toContain("> local:wave-a.status DONE");
    expect(second.stdout).toContain("> local:wave-a.status LANDED");

    rmSync(writeGate);
    expect(await first.exited).toBe(0);
    expect(first.stdout).toContain("> local:wave-a.status DONE");
    expect(first.stdout).not.toContain("LANDED");

    writeFileSync(sleepGate, "", "utf8");
    rmSync(`${sleepGate}.held`);
    const third = startWatcher(sb, ["5", "7"]);
    await until(
      () => existsSync(`${sleepGate}.held`) || third.child.exitCode !== null,
      "the third watcher to finish a cycle or to exit",
      15000,
    );
    expect(third.stdout).toBe("");
    expect(third.child.exitCode).toBeNull();
    expect(heartbeatPid(sb)).toBe(third.child.pid);
  }, 90000);

  test("a new watcher takes over the snapshot that an older version left, and removes only the files of watchers that are gone", async () => {
    const sb = setupPollSandbox({
      laneStatusOutput: "NAME STATUS AGE\n",
      localFiles: { "wave-a.status": "STARTED\n" },
    });
    expect(runWatcher(sb, ["1", "1"]).stdout).toMatch(/^CHANGED at /);
    const legacy = join(sb.stateDir, "poll-prev");
    renameSync(join(sb.stateDir, `poll-prev.${heartbeatPid(sb)}`), legacy);
    const running = spawn("sleep", ["30"], { stdio: "ignore" });
    pollChildren.push(running);
    const gone = spawnSync("true").pid;
    for (const pid of [running.pid, gone]) {
      for (const kind of ["poll-prev", "poll-cycle", "poll-pr-error"]) {
        writeFileSync(join(sb.stateDir, `${kind}.${pid}`), "1\n", "utf8");
      }
    }

    const sleepGate = holdSleep(sb, "7");
    const watcher = startWatcher(sb, ["5", "7"]);
    await until(
      () => existsSync(`${sleepGate}.held`) || watcher.child.exitCode !== null,
      "the watcher to finish a cycle or to exit",
      15000,
    );
    expect(watcher.stdout).toBe("");
    expect(watcher.child.exitCode).toBeNull();
    const perWatcher = readdirSync(sb.stateDir).filter((name) => /^poll-(prev|cycle|pr-error)(\.|$)/.test(name));
    expect(perWatcher.sort()).toEqual(
      [
        `poll-cycle.${watcher.child.pid}`,
        `poll-prev.${watcher.child.pid}`,
        `poll-cycle.${running.pid}`,
        `poll-prev.${running.pid}`,
        `poll-pr-error.${running.pid}`,
      ].sort(),
    );
  }, 60000);
});

describe("remote-rex.sh behavior", () => {
  function setupRemoteRexSandbox({ sessionsJson, inspectBySession, captureByBlock }) {
    const root = makeTempDir("remote-lanes-rex-");
    const binDir = join(root, "bin");
    const sendLog = join(root, "rex-send.jsonl");
    mkdirSync(binDir, { recursive: true });

    const fixturePath = join(root, "rex-fixture.json");
    writeFileSync(
      fixturePath,
      JSON.stringify({ sessionsJson, inspectBySession, captureByBlock }),
      "utf8",
    );

    writeExecutable(
      join(binDir, "rex"),
      `#!/usr/bin/env node
const fs = require("node:fs");
const fixture = JSON.parse(fs.readFileSync(${JSON.stringify(fixturePath)}, "utf8"));
const sendLog = ${JSON.stringify(sendLog)};
const args = process.argv.slice(2);
if (args[0] === "ls") {
  process.stdout.write(fixture.sessionsJson);
  process.exit(0);
}
if (args[0] === "session" && args[1] === "inspect") {
  process.stdout.write(fixture.inspectBySession[args[2]] || "");
  process.exit(0);
}
if (args[0] === "capture") {
  const bIdx = args.indexOf("-b");
  const block = bIdx >= 0 ? args[bIdx + 1] : "";
  process.stdout.write(fixture.captureByBlock[block] || "");
  process.exit(0);
}
if (args[0] === "send") {
  let session = "";
  let block = "";
  let sawDoubleDash = false;
  const positional = [];
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (!sawDoubleDash && a === "--") {
      sawDoubleDash = true;
      continue;
    }
    if (!sawDoubleDash && (a === "-s" || a === "-b")) {
      if (a === "-s") session = args[++i] || "";
      else block = args[++i] || "";
      continue;
    }
    if (!sawDoubleDash && a.startsWith("-")) {
      process.stderr.write("Error: unknown shorthand flag: " + a + "\\n");
      process.exit(2);
    }
    positional.push(a);
  }
  const text = positional[positional.length - 1] ?? "";
  fs.appendFileSync(sendLog, JSON.stringify({ session, block, text, sawDoubleDash }) + "\\n");
  process.exit(0);
}
process.exit(1);
`,
    );

    writeExecutable(
      join(binDir, "ssh"),
      `#!/usr/bin/env bash
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) shift 2 ;;
    *) break ;;
  esac
done
host="$1"
shift
exec "$@"
`,
    );

    const env = { ...process.env, PATH: `${binDir}:${process.env.PATH}` };
    return { root, sendLog, env };
  }

  test("capture selects the agent pane and ignores shell and editor panes", () => {
    const sb = setupRemoteRexSandbox({
      sessionsJson: '[{"id":"session:aaaa-1111"},{"id":"session:bbbb-2222"}]',
      inspectBySession: {
        "session:aaaa-1111": '{"name":"other-lane","blocks":["block:1111-aaaa"]}',
        "session:bbbb-2222":
          '{"name":"lane-alpha","blocks":["block:2222-0001","block:2222-0002","block:2222-0003"]}',
      },
      captureByBlock: {
        "block:2222-0001": "$ git status\nnothing to commit\n",
        "block:2222-0002": "vim buffer line 1\n",
        "block:2222-0003": "line 1\n\nline 2\nagent prompt\nauto mode on\n",
      },
    });

    const res = spawnSync("bash", [remoteRexScript, "linux-host", "capture", "lane-alpha", "2"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toBe("agent prompt\nauto mode on\n");
  });

  test("send decodes base64 payload with spaces and special characters and sends CR to agent pane", () => {
    const sb = setupRemoteRexSandbox({
      sessionsJson: '[{"id":"session:cccc-3333"}]',
      inspectBySession: {
        "session:cccc-3333": '{"name":"lane-beta","blocks":["block:3333-0001","block:3333-0002"]}',
      },
      captureByBlock: {
        "block:3333-0001": "$ ls\n",
        "block:3333-0002": "working...\nesc to interrupt\n",
      },
    });

    const payload = `answer "1" & 'ok' $HOME`;
    const res = spawnSync("bash", [remoteRexScript, "linux-host", "send", "lane-beta", payload], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toBe("sent to lane-beta (block:3333-0002)\n");

    const sends = readFileSync(sb.sendLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(sends).toEqual([
      { session: "session:cccc-3333", block: "block:3333-0002", text: payload, sawDoubleDash: true },
      { session: "session:cccc-3333", block: "block:3333-0002", text: "\r", sawDoubleDash: true },
    ]);
  });

  test("targets exact window in multi-window Rex session and avoids suffix handle collision", () => {
    const sb = setupRemoteRexSandbox({
      sessionsJson: JSON.stringify({
        sessions: [
          { session_id: "session:1111", label: "old-wave-1" },
          { session_id: "session:2222", label: "work" },
        ],
      }),
      inspectBySession: {
        "session:1111": JSON.stringify({
          session_id: "session:1111",
          label: "old-wave-1",
          windows: [
            {
              window_id: "window:1111-0",
              label: "old-wave-1",
              layers: [{ blocks: [{ block_id: "block:1111-0001" }] }],
            },
          ],
        }),
        "session:2222": JSON.stringify({
          session_id: "session:2222",
          label: "work",
          windows: [
            {
              window_id: "window:2222-0",
              label: "wave-0",
              layers: [{ blocks: [{ block_id: "block:2222-0001" }, { block_id: "block:2222-0002" }] }],
            },
            {
              window_id: "window:2222-1",
              label: "wave-1",
              layers: [{ blocks: [{ block_id: "block:2222-0003" }, { block_id: "block:2222-0004" }] }],
            },
          ],
        }),
      },
      captureByBlock: {
        "block:1111-0001": "wrong old-wave-1\nauto mode on\n",
        "block:2222-0001": "$ pwd\n",
        "block:2222-0002": "wrong wave-0\nauto mode on\n",
        "block:2222-0003": "$ git status\n",
        "block:2222-0004": "right wave-1\nauto mode on\n",
      },
    });

    const cap = spawnSync("bash", [remoteRexScript, "linux-host", "capture", "wave-1", "2"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(cap.status).toBe(0);
    expect(cap.stdout).toBe("right wave-1\nauto mode on\n");

    const send = spawnSync("bash", [remoteRexScript, "linux-host", "send", "wave-1", "1"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(send.status).toBe(0);
    expect(send.stdout).toBe("sent to wave-1 (block:2222-0004)\n");
    const sends = readFileSync(sb.sendLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(sends).toEqual([
      { session: "session:2222", block: "block:2222-0004", text: "1", sawDoubleDash: true },
      { session: "session:2222", block: "block:2222-0004", text: "\r", sawDoubleDash: true },
    ]);
  });

  test("send passes -- before leading-hyphen payloads", () => {
    const sb = setupRemoteRexSandbox({
      sessionsJson: JSON.stringify({ sessions: [{ session_id: "session:eeee-5555", label: "lane-flag" }] }),
      inspectBySession: {
        "session:eeee-5555": JSON.stringify({
          session_id: "session:eeee-5555",
          label: "lane-flag",
          windows: [{ label: "main", layers: [{ blocks: [{ block_id: "block:5555-0001" }] }] }],
        }),
      },
      captureByBlock: { "block:5555-0001": "prompt\nauto mode on\n" },
    });

    const res = spawnSync("bash", [remoteRexScript, "linux-host", "send", "lane-flag", "-ready"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");
    const sends = readFileSync(sb.sendLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(sends).toEqual([
      { session: "session:eeee-5555", block: "block:5555-0001", text: "-ready", sawDoubleDash: true },
      { session: "session:eeee-5555", block: "block:5555-0001", text: "\r", sawDoubleDash: true },
    ]);
  });

  test.each([
    "wave-1",
    "wr-wave-1",
    "🤖\u2002wave-1",
    "🤖\u2002wr-wave-1",
    "⏳ wave-1",
    "💬 wave-1",
    "\uf120 wave-1",
  ])("matches a status-icon or wr- prefixed label: %j", (label) => {
    const sb = setupRemoteRexSandbox({
      sessionsJson: JSON.stringify({
        sessions: [{ session_id: "session:icon", label: "work" }],
      }),
      inspectBySession: {
        "session:icon": JSON.stringify({
          session_id: "session:icon",
          label: "work",
          windows: [
            {
              window_id: "window:other",
              label: "🤖\u2002old-wave-1",
              layers: [{ blocks: [{ block_id: "block:wrong" }] }],
            },
            {
              window_id: "window:target",
              label,
              layers: [{ blocks: [{ block_id: "block:right" }] }],
            },
          ],
        }),
      },
      captureByBlock: {
        "block:wrong": "wrong window\nauto mode on\n",
        "block:right": `matched ${label}\nauto mode on\n`,
      },
    });
    const res = spawnSync("bash", [remoteRexScript, "linux-host", "capture", "wave-1", "2"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(res.status, `expected match for label ${JSON.stringify(label)}, stderr: ${res.stderr}`).toBe(0);
    expect(res.stdout).toBe(`matched ${label}\nauto mode on\n`);
  });

  test.each([
    "old-wave-1",
    "🤖\u2002old-wave-1",
    "wr-old-wave-1",
    "project wave-1",
    "release-wave-1",
  ])("rejects an alphanumeric prefix: %j", (label) => {
    const sb = setupRemoteRexSandbox({
      sessionsJson: JSON.stringify({
        sessions: [{ session_id: "session:rej", label: "work" }],
      }),
      inspectBySession: {
        "session:rej": JSON.stringify({
          session_id: "session:rej",
          label: "work",
          windows: [
            {
              window_id: "window:rej",
              label,
              layers: [{ blocks: [{ block_id: "block:rej" }] }],
            },
          ],
        }),
      },
      captureByBlock: { "block:rej": "should not match\nauto mode on\n" },
    });
    const res = spawnSync("bash", [remoteRexScript, "linux-host", "capture", "wave-1", "2"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(res.status, `expected rejection for label ${JSON.stringify(label)}`).toBe(1);
    expect(res.stderr).toContain("no session for wave-1");
  });

  test("refuses two tabs that match one lane", () => {
    const ambig = setupRemoteRexSandbox({
      sessionsJson: JSON.stringify({
        sessions: [{ session_id: "session:ambig", label: "work" }],
      }),
      inspectBySession: {
        "session:ambig": JSON.stringify({
          session_id: "session:ambig",
          label: "work",
          windows: [
            { window_id: "window:1", label: "wave-1", layers: [{ blocks: [{ block_id: "block:1" }] }] },
            { window_id: "window:2", label: "🤖\u2002wr-wave-1", layers: [{ blocks: [{ block_id: "block:2" }] }] },
          ],
        }),
      },
      captureByBlock: {
        "block:1": "auto mode on\n",
        "block:2": "auto mode on\n",
      },
    });
    const ambigRes = spawnSync("bash", [remoteRexScript, "linux-host", "capture", "wave-1"], {
      env: ambig.env,
      encoding: "utf8",
    });
    expect(ambigRes.status).toBe(1);
    expect(ambigRes.stderr).toContain("ambiguous match for wave-1");
  });

  test("resolves single matching session with multiple windows in session mode", () => {
    const sb = setupRemoteRexSandbox({
      sessionsJson: JSON.stringify({
        sessions: [{ session_id: "session:sess-mode", label: "🤖\u2002wave-1" }],
      }),
      inspectBySession: {
        "session:sess-mode": JSON.stringify({
          session_id: "session:sess-mode",
          label: "🤖\u2002wave-1",
          active_window_id: "window:shell",
          windows: [
            {
              window_id: "window:shell",
              label: "shell",
              focused_block_id: "block:shell-1",
              layers: [{ blocks: [{ block_id: "block:shell-1" }] }],
            },
            {
              window_id: "window:agent",
              label: "agent",
              focused_block_id: "block:agent-2",
              layers: [{ blocks: [{ block_id: "block:agent-1" }, { block_id: "block:agent-2" }] }],
            },
          ],
        }),
      },
      captureByBlock: {
        "block:shell-1": "$ git status\nnothing to commit\n",
        "block:agent-1": "secondary agent\nesc to interrupt\n",
        "block:agent-2": "focused session agent\nauto mode on\n",
      },
    });

    const cap = spawnSync("bash", [remoteRexScript, "linux-host", "capture", "wave-1", "2"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(cap.status).toBe(0);
    expect(cap.stdout).toBe("focused session agent\nauto mode on\n");

    const sbActiveWins = setupRemoteRexSandbox({
      sessionsJson: JSON.stringify({
        sessions: [{ session_id: "session:sess-active", label: "wr-wave-1" }],
      }),
      inspectBySession: {
        "session:sess-active": JSON.stringify({
          session_id: "session:sess-active",
          label: "wr-wave-1",
          active_window_id: "window:second",
          windows: [
            {
              window_id: "window:first",
              label: "win-1",
              layers: [{ blocks: [{ block_id: "block:first-agent" }] }],
            },
            {
              window_id: "window:second",
              label: "win-2",
              layers: [{ blocks: [{ block_id: "block:second-agent" }] }],
            },
          ],
        }),
      },
      captureByBlock: {
        "block:first-agent": "first window agent\nauto mode on\n",
        "block:second-agent": "active window agent\nauto mode on\n",
      },
    });
    const activeRes = spawnSync("bash", [remoteRexScript, "linux-host", "capture", "wave-1", "2"], {
      env: sbActiveWins.env,
      encoding: "utf8",
    });
    expect(activeRes.status).toBe(0);
    expect(activeRes.stdout).toBe("active window agent\nauto mode on\n");

    const sbTwoSessions = setupRemoteRexSandbox({
      sessionsJson: JSON.stringify({
        sessions: [
          { session_id: "session:s1", label: "wave-1" },
          { session_id: "session:s2", label: "wr-wave-1" },
        ],
      }),
      inspectBySession: {
        "session:s1": JSON.stringify({
          session_id: "session:s1",
          label: "wave-1",
          windows: [{ window_id: "w1", label: "shell", layers: [{ blocks: [{ block_id: "b1" }] }] }],
        }),
        "session:s2": JSON.stringify({
          session_id: "session:s2",
          label: "wr-wave-1",
          windows: [{ window_id: "w2", label: "agent", layers: [{ blocks: [{ block_id: "b2" }] }] }],
        }),
      },
      captureByBlock: {
        b1: "auto mode on\n",
        b2: "auto mode on\n",
      },
    });
    const twoSessRes = spawnSync("bash", [remoteRexScript, "linux-host", "capture", "wave-1"], {
      env: sbTwoSessions.env,
      encoding: "utf8",
    });
    expect(twoSessRes.status).toBe(1);
    expect(twoSessRes.stderr).toContain("ambiguous match for wave-1");
  });

  test("checks focused_block_id first in split windows with multiple agent blocks", () => {
    const sb = setupRemoteRexSandbox({
      sessionsJson: JSON.stringify({
        sessions: [{ session_id: "session:split", label: "work" }],
      }),
      inspectBySession: {
        "session:split": JSON.stringify({
          session_id: "session:split",
          label: "work",
          windows: [
            {
              window_id: "window:split-1",
              label: "wave-1",
              focused_block_id: "block:focused-agent",
              layers: [
                {
                  blocks: [
                    { block_id: "block:first-agent" },
                    { block_id: "block:focused-agent" },
                  ],
                },
              ],
            },
          ],
        }),
      },
      captureByBlock: {
        "block:first-agent": "unfocused agent\nesc to interrupt\n",
        "block:focused-agent": "focused agent\nauto mode on\n",
      },
    });

    const cap = spawnSync("bash", [remoteRexScript, "linux-host", "capture", "wave-1", "2"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(cap.status).toBe(0);
    expect(cap.stdout).toBe("focused agent\nauto mode on\n");

    const send = spawnSync("bash", [remoteRexScript, "linux-host", "send", "wave-1", "1"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(send.status).toBe(0);
    expect(send.stdout).toBe("sent to wave-1 (block:focused-agent)\n");
    const sends = readFileSync(sb.sendLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(sends).toEqual([
      { session: "session:split", block: "block:focused-agent", text: "1", sawDoubleDash: true },
      { session: "session:split", block: "block:focused-agent", text: "\r", sawDoubleDash: true },
    ]);
  });

  test("exits 1 when handle matches ambiguously across windows or sessions", () => {
    const sb = setupRemoteRexSandbox({
      sessionsJson: JSON.stringify({
        sessions: [
          { session_id: "session:a1", label: "work-a" },
          { session_id: "session:a2", label: "work-b" },
        ],
      }),
      inspectBySession: {
        "session:a1": JSON.stringify({
          session_id: "session:a1",
          label: "work-a",
          windows: [{ label: "dup-lane", layers: [{ blocks: [{ block_id: "block:a1-1" }] }] }],
        }),
        "session:a2": JSON.stringify({
          session_id: "session:a2",
          label: "work-b",
          windows: [{ label: "dup-lane", layers: [{ blocks: [{ block_id: "block:a2-1" }] }] }],
        }),
      },
      captureByBlock: {
        "block:a1-1": "auto mode on\n",
        "block:a2-1": "auto mode on\n",
      },
    });

    const res = spawnSync("bash", [remoteRexScript, "linux-host", "capture", "dup-lane"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("ambiguous");
  });

  test("exits non-zero when no session matches or no agent block exists", () => {
    const noSession = setupRemoteRexSandbox({
      sessionsJson: '[{"id":"session:aaaa-1111"}]',
      inspectBySession: { "session:aaaa-1111": '{"name":"different-lane","blocks":["block:1111"]}' },
      captureByBlock: { "block:1111": "auto mode on\n" },
    });
    const r1 = spawnSync("bash", [remoteRexScript, "linux-host", "capture", "missing-lane"], {
      env: noSession.env,
      encoding: "utf8",
    });
    expect(r1.status).toBe(1);
    expect(r1.stderr).toContain("no session for missing-lane");

    const noAgent = setupRemoteRexSandbox({
      sessionsJson: '[{"id":"session:dddd-4444"}]',
      inspectBySession: { "session:dddd-4444": '{"name":"lane-shell-only","blocks":["block:4444"]}' },
      captureByBlock: { "block:4444": "$ bash\n" },
    });
    const r2 = spawnSync("bash", [remoteRexScript, "linux-host", "capture", "lane-shell-only"], {
      env: noAgent.env,
      encoding: "utf8",
    });
    expect(r2.status).toBe(1);
    expect(r2.stderr).toContain("no agent block for lane-shell-only");
  });

  test("exits 2 on invalid operation or missing arguments", () => {
    const missing = spawnSync("bash", [remoteRexScript, "linux-host", "capture"], { encoding: "utf8" });
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain("Usage:");

    const badOp = spawnSync("bash", [remoteRexScript, "linux-host", "restart", "lane-a"], { encoding: "utf8" });
    expect(badOp.status).toBe(2);

    const missingText = spawnSync("bash", [remoteRexScript, "linux-host", "send", "lane-a"], { encoding: "utf8" });
    expect(missingText.status).toBe(2);

    const badLines = spawnSync("bash", [remoteRexScript, "linux-host", "capture", "lane-a", "zero"], {
      encoding: "utf8",
    });
    expect(badLines.status).toBe(2);
  });
});

describe("wait-lateness.py behavior", () => {
  test("measures sleep and condvar overshoot with custom --samples and --delay", () => {
    const res = spawnSync("python3", [waitLatenessScript, "--samples", "2", "--delay", "0.01"], {
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(
      /^sleep\(10ms\) overshoot ms: median -?\d+\.\d max -?\d+\.\d \| condvar wait overshoot ms: median -?\d+\.\d max -?\d+\.\d\n$/,
    );

    const bad = spawnSync("python3", [waitLatenessScript, "--samples", "0"], { encoding: "utf8" });
    expect(bad.status).not.toBe(0);

    for (const badDelay of ["0", "-1", "nan", "inf", "-inf", "9.3e9", "3601"]) {
      const resBad = spawnSync("python3", [waitLatenessScript, "--samples", "1", "--delay", badDelay], {
        encoding: "utf8",
        timeout: 5000,
      });
      expect(resBad.status, `expected exit 2 for --delay ${badDelay}`).toBe(2);
      expect(resBad.stderr).toContain("--delay");
    }
  });
});

describe("SKILL.md fenced shell examples", () => {
  test("execute cleanly under bash and zsh with expected lane argv", () => {
    const content = readFileSync(skillDocPath, "utf8");
    const blocks = [...content.matchAll(/```(?:sh|bash|zsh)\n([\s\S]*?)```/g)].map((m) => m[1]);
    expect(blocks.length).toBeGreaterThan(0);

    const shells = ["bash"];
    const hasZsh = spawnSync("zsh", ["--version"], { encoding: "utf8" }).status === 0;
    if (hasZsh) shells.push("zsh");

    for (const shell of shells) {
      const root = makeTempDir(`remote-lanes-${shell}-`);
      const binDir = join(root, "bin");
      const argvLog = join(root, "lane-argv.jsonl");
      mkdirSync(binDir, { recursive: true });

      writeExecutable(
        join(binDir, "lane"),
        `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
`,
      );

      const launcher = join(binDir, "lane-map.cjs");
      writeFileSync(launcher, `
const [flag, session, ...args] = process.argv.slice(2);
if (flag !== "--session" || session !== "claude") process.exit(1);
require("node:child_process").execFileSync("lane", args);
`);
      for (const block of blocks) {
        const res = spawnSync(shell, ["-eu", "-c", block], {
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH}`,
            lane_map: launcher, parent_harness: "claude",
            handle: "lane-a",
            host: "linux-host",
            profile: "default",
            brief: "brief.md",
          },
          encoding: "utf8",
        });
        expect(res.stderr).toBe("");
        expect(res.status).toBe(0);
      }

      const calls = readFileSync(argvLog, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(calls).toEqual([
        ["add", "lane-a", "--remote", "linux-host", "-a", "default", "--base", "origin/main", "-b", "-P", "brief.md"],
      ]);
    }
  });
});

describe("privacy and packaging checks", () => {
  test("findPrivacyViolations catches every forbidden leak class", () => {
    const legacy = ["work", "rex"].join("");
    const samples = [
      ["host name without digits", "deploy lanes to hostbox"],
      ["ssh literal host without digits", "ssh buildhost 'ls'"],
      ["ssh boolean flag with literal host", "ssh -T workstation 'ls'"],
      ["--remote literal host without digits", "lane add foo --remote buildhost"],
      ["~user home path", "cat ~alice/lanes/a.status"],
      ["bare ~user home path", "cd ~alice"],
      ["account login", "merge as user123"],
      ["/Users/ path", "cd /Users/alice/repo"],
      ["/home/ path", "cat /home/bob/lanes/lander.status"],
      ["Windows drive path", "dumps in C:\\Windows\\Minidump"],
      ["legacy tool mention", `run ${legacy} status`],
      ["private GitHub URL", "clone https://github.com/acme-corp/PrivateApp.git"],
      ["private repo slug", "in acme-corp/PrivateApp"],
      ["hardcoded issue number", "for issue #463"],
      ["historical date", "first run on 2026-11-17"],
      ["Tailscale domain", "connect to host.tail1234.ts.net"],
      ["loose external skill path", "read ~/.claude/skills/foo/SKILL.md"],
    ];

    for (const [label, sample] of samples) {
      const found = findPrivacyViolations(sample);
      expect(found.length, `expected privacy violation for ${label}: ${sample}`).toBeGreaterThan(0);
    }

    const tailscaleViolations = findPrivacyViolations("connect to host.tail1234.ts.net");
    expect(tailscaleViolations.some((v) => v.rule === "tailscale-domain")).toBe(true);

    const cleanSamples = [
      "mkdir -p ~/lanes",
      "read ${XDG_CONFIG_HOME:-~/.config}/lane/config.yaml",
      "lane add \"$handle\" --remote \"$host\" -a \"$profile\" --base origin/main -b -P \"$brief\"",
      "ssh <host> 'powershell -NoProfile -Command -' < scripts/winhealth.ps1",
      "scripts/remote-rex.sh <ssh-host> send <handle> \"1\"",
      "rex -S <host> run gh auth status",
    ];
    for (const clean of cleanSamples) {
      expect(findPrivacyViolations(clean), `unexpected violation for clean sample: ${clean}`).toEqual([]);
    }
  });

  test("all bundled remote-lanes files pass privacy and LF checks", () => {
    const files = walkFiles(skillRoot);
    expect(files.length).toBeGreaterThanOrEqual(9);

    for (const file of files) {
      const text = readFileSync(file, "utf8");
      const rel = relative(repoRoot, file);
      expect(text.includes("\r"), `${rel} must use LF line endings only`).toBe(false);
      expect(findPrivacyViolations(text), `${rel} has privacy violations`).toEqual([]);
    }

    for (const execScript of [pollScript, remoteRexScript, waitLatenessScript]) {
      const mode = statSync(execScript).mode;
      expect(mode & 0o111, `${relative(repoRoot, execScript)} must be executable`).not.toBe(0);
    }
  });

  test("SKILL.md and templates satisfy structural contract and shell syntax", () => {
    const skillText = readFileSync(skillDocPath, "utf8");
    const laneBrief = readFileSync(join(templatesDir, "lane-brief.md"), "utf8");
    const landerBrief = readFileSync(join(templatesDir, "lander-brief.md"), "utf8");
    const supervisor = readFileSync(join(templatesDir, "host-supervisor.md"), "utf8");
    const policy = readFileSync(join(templatesDir, "landing-policy.md"), "utf8");
    const resumeTemplate = readFileSync(join(templatesDir, "resume-after-outage.md"), "utf8");

    expect(skillText).toMatch(/^---\nname: remote-lanes\ndescription: .+\n---/);
    expect(skillText).toContain("github.author");
    expect(skillText).toContain("github.reviewer");
    expect(skillText).toContain("${XDG_CONFIG_HOME:-~/.config}/lane/config.yaml");
    expect(skillText).toContain("lane config path");
    for (const fileText of [skillText, laneBrief, landerBrief, supervisor, policy, resumeTemplate]) {
      for (const [, subcmd] of fileText.matchAll(/\blane config\s+([a-z0-9_-]+)/g)) {
        expect(["edit", "path", "reference", "help"]).toContain(subcmd);
      }
    }
    expect(skillText).toContain("`hosts` table");
    expect(skillText).toContain("agent_waiting");
    expect(skillText).toMatch(/exit(?:s)?(?: with)? code `3`|exit `3`/);
    expect(skillText).toMatch(/`-`.*no (?:reported )?status/i);

    const sectionBody = (md, heading) => {
      const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = md.match(new RegExp(`(?:^|\\n)## ${escaped}\\n([\\s\\S]*?)(?=\\n## |$)`));
      return match ? match[1] : "";
    };

    expect(sectionBody(skillText, "Write the brief")).toContain("lane worktrees --prune --lanes");
    expect(sectionBody(skillText, "Land")).toContain("lane worktrees --prune --lanes");
    expect(sectionBody(skillText, "Finish")).toContain("lane worktrees --prune --lanes");
    expect(sectionBody(laneBrief, "When something stops you")).toContain("lane worktrees --prune --lanes");
    expect(sectionBody(laneBrief, "Finish")).toContain("lane worktrees --prune --lanes");
    expect(sectionBody(landerBrief, "Your job")).toContain("lane worktrees --prune --lanes");
    expect(sectionBody(landerBrief, "Standing rules")).toContain("lane worktrees --prune --lanes");
    expect(sectionBody(landerBrief, "Status file")).toContain("lane worktrees --prune --lanes");
    expect(resumeTemplate).toContain("lane worktrees --prune --lanes");
    expect(supervisor).toContain("[coordinators]");
    expect(supervisor).toContain("A blocked head prevents later landings");
    expect(supervisor).toContain("Relay it verbatim");
    for (const action of ["WAIT", "GRANT", "ESCALATE"]) expect(laneBrief).toContain(action + " <id>");
    expect(laneBrief).toContain("ACK <complete ruling line>");
    expect(policy).toContain("expectedHeadOid");
    expect(policy).toContain("**one** re-enqueue per PR and head");
    expect(landerBrief).not.toContain("enqueuePullRequest");

    for (const mdFile of walkFiles(skillRoot).filter(file => file.endsWith(".md"))) {
      const md = readFileSync(mdFile, "utf8");
      for (const [, target] of md.matchAll(/\]\(([^)]+)\)/g)) {
        if (target.startsWith("#") || /^[a-z]+:/i.test(target)) continue;
        const resolved = resolve(dirname(mdFile), target.split("#")[0]);
        expect(existsSync(resolved), `${relative(repoRoot, mdFile)} link missing: ${target}`).toBe(true);
      }
    }

    const shScripts = walkFiles(scriptsDir).filter((f) => f.endsWith(".sh"));
    expect(shScripts.length).toBeGreaterThanOrEqual(2);
    for (const script of shScripts) {
      const syntax = spawnSync("bash", ["-n", script], { encoding: "utf8" });
      expect(syntax.stderr, `bash -n failed for ${relative(repoRoot, script)}`).toBe("");
      expect(syntax.status).toBe(0);
    }
  });
});
