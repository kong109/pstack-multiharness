import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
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
const changeFragmentPath = join(repoRoot, "changes/add-remote-lanes-skill.md");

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
  function setupPollSandbox({ laneStatusOutput, captureByHandle = {}, sshHosts = {}, failSshHosts = new Set() }) {
    const root = makeTempDir("remote-lanes-poll-");
    const binDir = join(root, "bin");
    const stateDir = join(root, "state");
    const projDir = join(root, "proj");
    const captureLog = join(root, "capture.log");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(projDir, { recursive: true });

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

    const env = { ...process.env, PATH: `${binDir}:${process.env.PATH}` };
    return { root, stateDir, projDir, captureLog, homesDir, env };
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
    expect(first.stdout).toContain("> host-a:wave-1.status");
    expect(first.stdout).toContain("> START");

    writeFileSync(join(sb.homesDir, "host-a/lanes/wave-1.status"), "START\nLANDING https://example.test/pr/1\n", "utf8");
    const second = spawnSync("bash", [pollScript, sb.stateDir, sb.projDir, "wave-", "1", "1", "host-a"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(second.status).toBe(0);
    expect(second.stdout).toContain("> LANDING https://example.test/pr/1");
    expect(second.stdout).not.toContain("> START");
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
    const bad = spawnSync("bash", [pollScript, "/tmp/state", "/tmp/proj"], { encoding: "utf8" });
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain("Usage:");

    const sb = setupPollSandbox({ laneStatusOutput: "" });
    const zero = spawnSync("bash", [pollScript, sb.stateDir, sb.projDir, "wave-", "0", "1"], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(zero.status).toBe(0);
    expect(zero.stdout).toMatch(/^NO CHANGE after 0m at \d{2}:\d{2}\n$/);
  });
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
  const sIdx = args.indexOf("-s");
  const bIdx = args.indexOf("-b");
  const session = sIdx >= 0 ? args[sIdx + 1] : "";
  const block = bIdx >= 0 ? args[bIdx + 1] : "";
  const text = args[args.length - 1];
  fs.appendFileSync(sendLog, JSON.stringify({ session, block, text }) + "\\n");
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
      { session: "session:cccc-3333", block: "block:3333-0002", text: payload },
      { session: "session:cccc-3333", block: "block:3333-0002", text: "\r" },
    ]);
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

      for (const block of blocks) {
        const res = spawnSync(shell, ["-eu", "-c", block], {
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH}`,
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
      ["loose external skill path", "read ~/.claude/skills/foo/SKILL.md"],
    ];

    for (const [label, sample] of samples) {
      const found = findPrivacyViolations(sample);
      expect(found.length, `expected privacy violation for ${label}: ${sample}`).toBeGreaterThan(0);
    }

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

  test("all bundled remote-lanes files and change fragment pass privacy and LF checks", () => {
    const files = [...walkFiles(skillRoot), changeFragmentPath];
    expect(files.length).toBeGreaterThanOrEqual(10);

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
    const resumeTemplate = readFileSync(join(templatesDir, "resume-after-outage.md"), "utf8");

    expect(skillText).toMatch(/^---\nname: remote-lanes\ndescription: .+\n---/);
    expect(skillText).toContain("github.author");
    expect(skillText).toContain("github.reviewer");
    expect(skillText).toContain("${XDG_CONFIG_HOME:-~/.config}/lane/config.yaml");
    expect(skillText).toContain("lane config path");
    for (const fileText of [skillText, laneBrief, landerBrief, resumeTemplate]) {
      for (const [, subcmd] of fileText.matchAll(/\blane config\s+([a-z0-9_-]+)/g)) {
        expect(["edit", "path", "reference", "help"]).toContain(subcmd);
      }
    }
    expect(skillText).toContain("`hosts` table");
    expect(skillText).toContain("agent_waiting");
    expect(skillText).toMatch(/exit(?:s)?(?: with)? code `3`|exit `3`/);
    expect(skillText).toMatch(/`-`.*no (?:reported )?status/i);

    expect(skillText).toContain("lane worktrees --prune --lanes");
    expect(skillText).toMatch(/blocked[\s\S]*lane worktrees --prune --lanes/i);
    expect(skillText).toMatch(/## Finish[\s\S]*lane worktrees --prune --lanes/);
    expect(laneBrief).toMatch(/## When something stops you[\s\S]*lane worktrees --prune --lanes/);
    expect(laneBrief).toMatch(/## Finish[\s\S]*lane worktrees --prune --lanes/);
    expect(landerBrief).toMatch(/BLOCKED[\s\S]*lane worktrees --prune --lanes/);
    expect(landerBrief).toMatch(/IDLE[\s\S]*lane worktrees --prune --lanes/);
    expect(resumeTemplate).toContain("lane worktrees --prune --lanes");

    for (const mdFile of [skillDocPath, join(templatesDir, "lane-brief.md"), join(templatesDir, "lander-brief.md"), join(templatesDir, "resume-after-outage.md")]) {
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
