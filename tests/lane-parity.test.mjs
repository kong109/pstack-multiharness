import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { ParityTimeoutError, parseCliArgs, runParity } from "../tools/lane-parity.mjs";
import { expandCase, loadCases } from "../tools/lane-parity/cases.mjs";
import {
  ParityLeakError,
  compareFacts,
  detectLeakage,
  formatCaseLine,
} from "../tools/lane-parity/compare.mjs";
import {
  REX_SERVER_ENV_ALLOWLIST,
  TOOL_ENV_ALLOWLIST,
  assertLaunchGuard,
  buildRexServerEnv,
  buildRunGitConfig,
  buildToolConfigs,
  buildToolEnv,
  extractBinaryFromWrapper,
  isWorkrexBinaryName,
  isWrapperScript,
  readSourceEnv,
  resolveWorkrexBinary,
  scrubPath,
} from "../tools/lane-parity/env.mjs";
import { normalizeString, normalizeValue } from "../tools/lane-parity/normalize.mjs";
import { ensureRealDir, joinCheckedCasePath } from "../tools/lane-parity/path-guard.mjs";
import {
  AGENT_DIR_ENV,
  ALLOWED_STUB_AGENTS,
  BRANCH_TEMPLATE_VARIABLES,
  COMMAND_SCHEMAS,
  FILE_CONTENT_MAX_BYTES,
  FREE_TEXT_MAX_LENGTH,
  GLOBAL_REFUSED_OPTIONS,
  ParityRefusalError,
  REFUSED_COMMANDS,
  RULE4_ALPHABETS,
  RULE4_FORBIDDEN_CHARS,
  VALUE_CLASSES,
  assertPrintableAscii,
  assertPrintableAsciiBuffer,
  assertSafePromptText,
  assertSafeSendContent,
  classifyInvocation,
  generateCommandInventory,
  isSafeBranchTemplate,
  isSafeName,
  parsePromptFrontmatterStrict,
  splitPromptFrontmatter,
  validateAgentConfigs,
  validateCase,
  validateProjectConfigObject,
  validatePromptFrontmatter,
  validateSetupStep,
} from "../tools/lane-parity/policy.mjs";
import { assertProjectConfigsSafe, parseYamlStrict } from "../tools/lane-parity/project-config.mjs";
import {
  MIN_READY_POLL_INTERVAL_MS,
  assertPaneIsolationReport,
  createRexAdapter,
  createShortSocketDir,
  isPidAlive,
  resolveRexBinary,
  startRexServer,
  stopRexServer,
  verifyRexPaneIsolation,
} from "../tools/lane-parity/rex.mjs";
import { DEFAULT_TOOL_TIMEOUT_MS } from "../tools/lane-parity/runner.mjs";
import { formatProgramStatus } from "../tools/lane-parity/stub-agent.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const STUB_PATH = join(REPO_ROOT, "tools", "lane-parity", "stub-agent.mjs");
const CLI_PATH = join(REPO_ROOT, "tools", "lane-parity.mjs");

const tempDirs = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "lane-parity-test-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const MACHO_64_LE_HEADER = [0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x00, 0x00, 0x00];

function writeFakeNativeBinary(filePath) {
  writeFileSync(filePath, Buffer.from(MACHO_64_LE_HEADER));
  chmodSync(filePath, 0o755);
  return filePath;
}

function writeWrapperScript(filePath, body) {
  writeFileSync(filePath, body, "utf8");
  chmodSync(filePath, 0o755);
  return filePath;
}

function expectRefusal(fn, expectedCode) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ParityRefusalError);
  if (expectedCode !== undefined) {
    expect(caught.code).toBe(expectedCode);
  }
  return caught;
}

function createFakeRex() {
  let paneCounter = 0;
  const state = {
    createdSessions: [],
    createdPanes: [],
    cleanedUp: [],
    extraWindows: [],
    extraSessions: [],
  };

  const adapter = {
    createSession(label, cwd) {
      const sessionId = "session:11111111-1111-1111-1111-111111111111";
      const record = {
        sessionId,
        label,
        cwd,
        initWindowId: "window:22222222-2222-2222-2222-222222222222",
        initBlockId: "block:33333333-3333-3333-3333-333333333333",
      };
      state.createdSessions.push(record);
      return record;
    },
    createCasePane(sessionId, label, cwd) {
      paneCounter += 1;
      const hex = String(paneCounter).padStart(12, "0");
      const pane = {
        sessionId,
        label,
        cwd,
        windowId: `window:44444444-4444-4444-4444-${hex}`,
        blockId: `block:55555555-5555-5555-5555-${hex}`,
      };
      state.createdPanes.push(pane);
      return pane;
    },
    collectSessions(_callerSessionId, prefix) {
      const descriptors = [];
      for (const w of state.extraWindows) {
        if (w.label.includes(prefix)) {
          descriptors.push({ kind: "window", label: w.label, windowCount: 1, blockCount: w.blockCount ?? 1 });
        }
      }
      for (const s of state.extraSessions) {
        if (s.label.includes(prefix)) {
          descriptors.push({
            kind: "session",
            label: s.label,
            windowCount: s.windowCount ?? 1,
            blockCount: s.blockCount ?? 1,
          });
        }
      }
      return descriptors.sort((a, b) => a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label));
    },
    cleanup(callerSessionId, prefix) {
      state.cleanedUp.push({ callerSessionId, prefix });
      state.extraWindows = [];
      state.extraSessions = [];
    },
  };

  return { adapter, state };
}

describe("policy classification and case validation", () => {
  test.each([
    ["setup"],
    ["update"],
    ["uninstall"],
    ["sandbox"],
    ["dashboard"],
    ["sidebar"],
    ["docs"],
    ["changelog"],
    ["claude"],
    ["host-exec"],
    ["clipboard-read"],
    ["node"],
    ["set-window-status"],
    ["_exec"],
    ["_teardown"],
    ["_deferred-cleanup"],
    ["_remote-observer"],
    ["_session-close"],
    ["--version"],
  ])("refuses non-carried or hidden command %s", (cmd) => {
    const cls = classifyInvocation([cmd]);
    expect(cls.kind).toBe("refuse");
  });

  test("refuses empty or non-array argv", () => {
    expect(classifyInvocation([]).kind).toBe("refuse");
    expect(classifyInvocation("list").kind).toBe("refuse");
  });

  test.each([
    [["remote", "login"]],
    [["remote", "login", "--import"]],
    [["remote", "setup", "host-a"]],
    [["remote", "attach", "lane-1"]],
    [["remote", "git-ssh", "host-a"]],
    [["remote", "node"]],
    [["remote", "observer"]],
    [["remote", "exec"]],
    [["remote", "hydrate"]],
    [["remote", "export"]],
    [["remote", "_internal"]],
  ])("refuses forbidden or hidden remote subcommand %j", (argv) => {
    const cls = classifyInvocation(argv);
    expect(cls.kind).toBe("refuse");
  });

  test("classifies destructive forms as lane-only and listing forms as both", () => {
    expect(classifyInvocation(["reap-agents", "--force"]).kind).toBe("lane-only");
    expect(classifyInvocation(["reap-agents", "-f"]).kind).toBe("lane-only");
    expect(classifyInvocation(["reap-agents", "-af"]).kind).toBe("refuse");
    expect(classifyInvocation(["remote", "gc", "host-a"]).kind).toBe("lane-only");
    expect(classifyInvocation(["remote", "gc", "--force", "host-a"]).kind).toBe("lane-only");

    expect(classifyInvocation(["reap-agents"]).kind).toBe("both");
    expect(classifyInvocation(["reap-agents", "--dry-run"])).toMatchObject({
      kind: "refuse",
      code: "disallowed-option",
    });
    expect(classifyInvocation(["reap-agents", "--hours", "24"]).kind).toBe("both");
    expect(classifyInvocation(["remote", "gc", "--dry-run", "host-a"]).kind).toBe("both");
    expect(classifyInvocation(["remote", "gc", "--help"]).kind).toBe("refuse");
    expect(classifyInvocation(["remote", "gc", "-h"]).kind).toBe("refuse");
  });

  test("refuses disallowed agents and unknown options while keeping closed allow-lists working", () => {
    expect(classifyInvocation(["add", "-a", "agy", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "-a", "/bin/sh", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "--agent", "unknown", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "--agent=agy", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "-aagy", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "{prefix}-a", "-ba", "gemini"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "{prefix}-a", "-Ca", "agy"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "{prefix}-a", "-Wa", "gemini"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "{prefix}-a", "-bagemini"]).kind).toBe("refuse");
    expect(classifyInvocation(["open", "{prefix}-a", "-Ca", "agy"]).kind).toBe("refuse");
    expect(classifyInvocation(["open", "-a=/bin/zsh", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "-a"]).kind).toBe("refuse");

    expect(classifyInvocation(["wait", "--any", "{prefix}-lane"]).kind).toBe("both");
    expect(classifyInvocation(["list", "--all"]).kind).toBe("both");
    expect(classifyInvocation(["wait", "-a", "{prefix}-lane"]).kind).toBe("refuse");
    expect(classifyInvocation(["list", "-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["list", "--bogus"]).kind).toBe("refuse");
    expect(classifyInvocation(["status", "-x"]).kind).toBe("refuse");
    expect(classifyInvocation(["merge", "--unknown"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "{prefix}-a", "-p", "ask agy"]).kind).toBe("both");
    expect(classifyInvocation(["add", "{prefix}-a", "-ba", "claude"]).kind).toBe("both");

    for (const allowed of ALLOWED_STUB_AGENTS) {
      expect(classifyInvocation(["add", "-a", allowed, "{prefix}-a"]).kind).toBe("both");
      expect(classifyInvocation(["add", `--agent=${allowed}`, "{prefix}-a"]).kind).toBe("both");
    }
  });

  test("refuses every Workrex execution-surface CLI option and honors programHooks only where permitted", () => {
    // Sandbox is UNCONDITIONALLY refused (even if programHooks tries to allow it)
    expect(classifyInvocation(["add", "-S", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "--sandbox", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "-bS", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["open", "-S", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["open", "--sandbox", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "-S", "{prefix}-a"], { programHooks: { sandbox: true } }).kind).toBe(
      "refuse",
    );

    // -C / --no-pane-cmds and --patch are refused
    expect(classifyInvocation(["add", "-C", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "--no-pane-cmds", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "-bC", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["open", "-C", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "--patch", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "--forge", "gitlab", "--pr", "1"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "--forge=gitlab", "--pr", "1"]).kind).toBe("refuse");
    expect(
      classifyInvocation(["add", "--pr", "https://gitlab.com/org/repo/-/merge_requests/1"]).kind,
    ).toBe("refuse");
    expect(classifyInvocation(["add", "--forge", "github", "--pr", "42"]).kind).toBe("both");
    expect(classifyInvocation(["merge", "--notification", "{prefix}-a"]).kind).toBe("refuse");

    // Program-gated options: refused by default, allowed when programHooks points them at test program
    expect(classifyInvocation(["add", "-A", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "--auto-name", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "-bA", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "-e", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "--prompt-editor", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "-be", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["open", "-e", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["open", "--prompt-editor", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["config", "edit"]).kind).toBe("refuse");

    expect(classifyInvocation(["add", "-A", "{prefix}-a"], { programHooks: { autoName: true } }).kind).toBe(
      "refuse",
    );
    expect(
      classifyInvocation(["add", "-A", "-p", "fix bug", "{prefix}-a"], {
        programHooks: { autoName: true },
      }).kind,
    ).toBe("both");
    expect(
      classifyInvocation(["add", "-A", "{prefix}-a"], {
        programHooks: { autoName: true, promptEditor: true },
      }).kind,
    ).toBe("both");
    expect(
      classifyInvocation(["add", "-e", "{prefix}-a"], { programHooks: { promptEditor: true } }).kind,
    ).toBe("both");
    expect(
      classifyInvocation(["open", "--prompt-editor", "{prefix}-a"], {
        programHooks: { promptEditor: true },
      }).kind,
    ).toBe("both");
    expect(classifyInvocation(["config", "edit"], { programHooks: { configEdit: true } }).kind).toBe(
      "both",
    );

    // config and remote closed subcommands
    expect(classifyInvocation(["config"]).kind).toBe("refuse");
    expect(classifyInvocation(["config", "unknown"]).kind).toBe("refuse");
    expect(classifyInvocation(["config", "path"]).kind).toBe("both");
    expect(classifyInvocation(["config", "reference"]).kind).toBe("both");
    expect(classifyInvocation(["remote"]).kind).toBe("both");
    expect(classifyInvocation(["remote", "list", "--json"]).kind).toBe("both");
    expect(classifyInvocation(["remote", "unknown"]).kind).toBe("refuse");

    // completions closed shell list
    expect(classifyInvocation(["completions", "zsh"]).kind).toBe("both");
    expect(classifyInvocation(["completions", "sh"]).kind).toBe("refuse");

    // Name rule (starts with letter or digit) on CLI options and positionals
    expect(classifyInvocation(["add", "--name", ".hidden", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "--base", "-bad", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["merge", "--into", ".bad"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "-l", ".bad", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "--fork=.bad", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "--foreach", "k:-bad", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "--foreach", "-bad:ok", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "--foreach", "env:dev,prod", "{prefix}-a"]).kind).toBe("both");
    expect(classifyInvocation(["add", ".hidden"]).kind).toBe("refuse");
    expect(classifyInvocation(["status", "/abs"]).kind).toBe("refuse");
    expect(classifyInvocation(["send", ".hidden", "hi"]).kind).toBe("refuse");
    expect(classifyInvocation(["sync-files", ".hidden"]).kind).toBe("refuse");
    expect(classifyInvocation(["init", ".hidden"]).kind).toBe("refuse");
    expect(classifyInvocation(["reap-agents", ".hidden"]).kind).toBe("refuse");

    // Path-valued CLI options reject ~ immediately
    expect(classifyInvocation(["send", "-f", "~/secret", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["open", "--prompt-file", "~/secret.md", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["add", "-P", "~/secret.md", "{prefix}-a"]).kind).toBe("refuse");

    // raw block: targets refused on send/capture/run
    expect(classifyInvocation(["send", "block:123", "hi"]).kind).toBe("refuse");
    expect(classifyInvocation(["capture", "block:123"]).kind).toBe("refuse");
    expect(classifyInvocation(["run", "block:123", "--", "{stub}", "--print", "hi"]).kind).toBe("refuse");

    // run must pass -- and only {stub} with closed flags
    expect(classifyInvocation(["run", "{prefix}-a"]).kind).toBe("refuse");
    expect(classifyInvocation(["run", "{prefix}-a", "--"]).kind).toBe("refuse");
    expect(classifyInvocation(["run", "{prefix}-a", "--", "workrex", "reap-agents", "--force"]).kind).toBe(
      "refuse",
    );
    expect(classifyInvocation(["run", "{prefix}-a", "--", "bash", "-lc", "id"]).kind).toBe("refuse");
    expect(classifyInvocation(["run", "{prefix}-a", "--", "echo", "hi"]).kind).toBe("refuse");
    expect(classifyInvocation(["run", "{prefix}-a", "--", "{stub}", "--bogus", "1"]).kind).toBe("refuse");
    expect(classifyInvocation(["run", "{prefix}-a", "--", "{stub}", "--marker", "../escape"]).kind).toBe(
      "refuse",
    );
    expect(
      classifyInvocation(["run", "{prefix}-a", "--", "{stub}", "--print", "hello", "--exit", "0"]).kind,
    ).toBe("both");
    expect(
      classifyInvocation(
        ["run", "{prefix}-a", "--", "/usr/bin/node", STUB_PATH, "--marker", "out/m.txt", "--text", "ok"],
        { nodePath: "/usr/bin/node", stubPath: STUB_PATH },
      ).kind,
    ).toBe("both");
  });

  test("enforces closed setup step allow-list ({tool}, write, commit, branch, checkout)", () => {
    expect(() => validateSetupStep("git status")).toThrow(ParityRefusalError);
    expect(() => validateSetupStep([])).toThrow(ParityRefusalError);
    expect(() => validateSetupStep(["workrex", "list"])).toThrow(ParityRefusalError);
    expect(() => validateSetupStep(["/usr/local/bin/workrex", "list"])).toThrow(ParityRefusalError);
    expect(() => validateSetupStep(["C:\\bin\\workrex.exe", "list"])).toThrow(ParityRefusalError);
    expect(() => validateSetupStep(["git", "commit", "-m", "ok"])).toThrow(ParityRefusalError);
    expect(() => validateSetupStep(["git", "config", "filter.evil.smudge", "id"])).toThrow(
      ParityRefusalError,
    );
    expect(() => validateSetupStep(["node", "-e", "process.exit(0)"])).toThrow(ParityRefusalError);
    expect(() => validateSetupStep(["bun", "-e", "1"])).toThrow(ParityRefusalError);
    expect(() => validateSetupStep(["sh", "-c", "echo hi"])).toThrow(ParityRefusalError);
    expect(() => validateSetupStep(["{tool}", "remote", "login"])).toThrow(ParityRefusalError);

    expect(() => validateSetupStep(["write", ".git/config", "bad"])).toThrow(ParityRefusalError);
    expect(() => validateSetupStep(["write", ".gitattributes", "* filter=evil"])).toThrow(
      ParityRefusalError,
    );
    expect(() => validateSetupStep(["write", ".env", "SECRET=1"])).toThrow(ParityRefusalError);
    expect(() => validateSetupStep(["write", "../escape", "bad"])).toThrow(ParityRefusalError);
    expect(() => validateSetupStep(["write", "/tmp/abs.txt", "bad"])).toThrow(ParityRefusalError);
    expect(() => validateSetupStep(["branch", "-bad"])).toThrow(ParityRefusalError);
    expect(() => validateSetupStep(["checkout", "-b"])).toThrow(ParityRefusalError);

    expect(validateSetupStep(["write", "notes/file.txt", "hello\n"]).kind).toBe("write");
    expect(validateSetupStep(["write", ".workrex.yaml", "agent: claude\n"]).kind).toBe("write");
    expect(validateSetupStep(["write", ".lane.yaml", ""]).kind).toBe("write");
    expect(validateSetupStep(["commit", "setup commit"]).kind).toBe("commit");
    expect(validateSetupStep(["branch", "{prefix}-feat"]).kind).toBe("branch");
    expect(validateSetupStep(["branch", "{prefix}-feat", "main"]).kind).toBe("branch");
    expect(validateSetupStep(["checkout", "{prefix}-feat"]).kind).toBe("checkout");
    expect(validateSetupStep(["{tool}", "add", "{prefix}-a"]).kind).toBe("both");
    expect(validateSetupStep(["{tool}", "reap-agents", "-f"]).kind).toBe("lane-only");
  });

  test("validates project config files strictly across repo, subdirs, worktrees, and --config", () => {
    const root = makeTempDir("lp-proj-cfg-");
    const repoDir = join(root, "r");
    const worktreeDir = join(root, "w");
    const wtSub = join(worktreeDir, "lp-1-a");
    const outsideDir = makeTempDir("lp-proj-out-");
    for (const d of [repoDir, worktreeDir, wtSub]) mkdirSync(d, { recursive: true });

    const baseOpts = {
      allowedAgents: ALLOWED_STUB_AGENTS,
      nodePath: process.execPath,
      stubPath: STUB_PATH,
      worktreeDir,
    };

    // Pure object checks: disallowed keys and unsafe values
    for (const badObj of [
      { bogus: 1 },
      { sandbox: { enabled: true } },
      { sandbox: { lima: { provision: ["echo hi"] } } },
      { hook_shell: ["sh", "-c"] },
      { agents: { evil: { command: "/bin/sh" } } },
      { remotes: { box: { host: "x" } } },
      { hosts: { box: { os: "linux" } } },
      { auto_name: { command: "evil" } },
      { dashboard: { enabled: true } },
      { sidebar: { enabled: true } },
      { theme: { scheme: "dark" } },
      { agent: "gemini" },
      { agent: "sh -c evil" },
      { panes: [{ name: "shell" }] },
      { panes: [{ command: null }] },
      { panes: [{ command: "workrex reap-agents --force" }] },
      { panes: [{ command: "clear" }] },
      { panes: [{ command: "bash" }] },
      { panes: [{ command: "<agent:evil>" }] },
      { panes: [{ command: "<agent> ; evil" }] },
      { panes: [{ command: "<agent>", extra_key: true }] },
      { windows: [{ name: "w", panes: [{ command: "bash" }] }] },
      { windows: [{ name: "w", panes: [{ name: "bare" }] }] },
      { layouts: { dev: { panes: [{ command: "zsh" }] } } },
      { post_create: ["echo hi"] },
      { post_create: [`${process.execPath} ${STUB_PATH} --print {a,b}`] },
      { post_create: [`${process.execPath} ${STUB_PATH} --print \x1bok`] },
      { post_create: ["{stub} --marker m.txt"] },
      { pre_remove: ["<cleanup-node-modules>"] },
      { pre_remove: ["<cleanup_node_modules>"] },
      { pre_merge: [`${process.execPath} ${STUB_PATH} --print ok; id`] },
      { worktree_dir: "~/wt" },
      { worktree_dir: outsideDir },
      { worktree_dir: join(worktreeDir, "nested") },
      { worktree_dir: "../escape" },
      { files: { copy: ["../secret"] } },
      { files: { symlink: ["/etc/passwd"] } },
      { remote_files: { copy: ["~/.ssh/id_rsa"] } },
      { auto_update_check: true },
      { placement: "prod" },
      { main_branch: "-bad" },
      { base_branch: ".hidden" },
      { default_session: ".hidden" },
      { worktree_prefix: "-bad" },
      { window_prefix: ".bad" },
      { layouts: { ".bad": { panes: [{ command: "<agent>" }] } } },
      { panes: [{ name: "-bad", command: "<agent>" }] },
      { windows: [{ name: ".bad", panes: [{ command: "<agent>" }] }] },
    ]) {
      expect(() => validateProjectConfigObject(badObj, baseOpts)).toThrow(ParityRefusalError);
    }

    const stubCmd = `${process.execPath} ${STUB_PATH}`;
    const validRes = validateProjectConfigObject(
      {
        agent: "claude",
        worktree_dir: "nested",
        placement: "local",
        auto_update_check: false,
        files: { copy: ["README.md"], symlink: ["config/app.json"] },
        panes: [{ command: "<agent>", focus: true }, { command: `exec ${stubCmd} --agent stub --` }],
        layouts: { safe: { panes: [{ command: "<agent:codex>" }] } },
        post_create: ["<global>", `${stubCmd} --marker hooks/created.txt`],
        pre_remove: ["<global>"],
      },
      baseOpts,
    );
    expect(validRes.layouts.has("safe")).toBe(true);

    writeFileSync(
      join(repoDir, ".workrex.yaml"),
      `agent: claude\npanes:\n  - command: "<agent>"\nlayouts:\n  safe:\n    panes:\n      - command: "exec ${stubCmd} --agent stub --"\npost_create:\n  - "<global>"\n  - "${stubCmd} --marker hook.txt"\n`,
      "utf8",
    );
    expect(() =>
      assertProjectConfigsSafe({ ...baseOpts, repoDir, layoutNames: ["safe"] }),
    ).not.toThrow();
    expect(() =>
      assertProjectConfigsSafe({ ...baseOpts, repoDir, layoutNames: ["unknown"] }),
    ).toThrow(ParityRefusalError);

    // Filesystem scanner: catches unsafe config inside a worktree
    writeFileSync(join(wtSub, ".lane.yaml"), "hook_shell:\n  - sh\n  - -c\n", "utf8");
    expect(() =>
      assertProjectConfigsSafe({ ...baseOpts, repoDir, worktreePaths: [wtSub] }),
    ).toThrow(ParityRefusalError);
    rmSync(join(wtSub, ".lane.yaml"));

    // Filesystem scanner: catches symlinked .workrex.yml
    writeFileSync(join(outsideDir, "real.yaml"), "agent: claude\n", "utf8");
    symlinkSync(join(outsideDir, "real.yaml"), join(repoDir, ".workrex.yml"));
    expect(() => assertProjectConfigsSafe({ ...baseOpts, repoDir })).toThrow(ParityRefusalError);
    rmSync(join(repoDir, ".workrex.yml"));

    // Filesystem scanner: catches worktree_dir escaping via symlink
    symlinkSync(outsideDir, join(repoDir, "wt-escape-link"));
    writeFileSync(join(repoDir, ".workrex.yaml"), "worktree_dir: wt-escape-link\n", "utf8");
    expect(() => assertProjectConfigsSafe({ ...baseOpts, repoDir })).toThrow(ParityRefusalError);
    rmSync(join(repoDir, "wt-escape-link"));
    writeFileSync(
      join(repoDir, ".workrex.yaml"),
      `agent: claude\npanes:\n  - command: "<agent>"\nlayouts:\n  safe:\n    panes:\n      - command: "exec ${stubCmd} --agent stub --"\npost_create:\n  - "<global>"\n  - "${stubCmd} --marker hook.txt"\n`,
      "utf8",
    );

    // --config outside repoDir or symlinked refused; valid --config inside repoDir accepted
    expect(() =>
      assertProjectConfigsSafe({ ...baseOpts, repoDir, configPaths: [join(outsideDir, "real.yaml")] }),
    ).toThrow(ParityRefusalError);
    symlinkSync(join(outsideDir, "real.yaml"), join(repoDir, "linked.yaml"));
    expect(() =>
      assertProjectConfigsSafe({ ...baseOpts, repoDir, configPaths: ["linked.yaml"] }),
    ).toThrow(ParityRefusalError);
    rmSync(join(repoDir, "linked.yaml"));

    writeFileSync(
      join(repoDir, "custom.yaml"),
      `agent: stub\nlayouts:\n  custom:\n    panes:\n      - command: "<agent>"\n`,
      "utf8",
    );
    expect(() =>
      assertProjectConfigsSafe({
        ...baseOpts,
        repoDir,
        configPaths: ["custom.yaml"],
        layoutNames: ["custom"],
      }),
    ).not.toThrow();
  });

  test("validates ParityCase shape and propagates lane-only from setup", () => {
    expect(() =>
      validateCase({
        name: "bad-compare",
        command: "list",
        setup: [],
        argv: ["list"],
        compare: ["unknown-field"],
      }),
    ).toThrow(ParityRefusalError);

    expect(() =>
      validateCase({
        name: "bad-expected-diff",
        command: "list",
        setup: [],
        argv: ["list"],
        compare: ["exit"],
        expectedDifference: "",
      }),
    ).toThrow(ParityRefusalError);

    const meta = validateCase({
      name: "setup-reap-force",
      command: "list",
      setup: [["{tool}", "reap-agents", "--force"]],
      argv: ["list"],
      compare: ["exit"],
    });
    expect(meta.mode).toBe("lane-only");
    expect(meta.hasHost).toBe(false);

    const hostMeta = validateCase({
      name: "remote-case",
      command: "add",
      setup: [],
      argv: ["add", "--remote", "{host}", "{prefix}-a"],
      compare: ["exit"],
    });
    expect(hostMeta.hasHost).toBe(true);
  });

  test("validates agent configs and refuses agy, non-exec/non-stub commands, non-empty entry.env, and unsafe dirs", () => {
    const nodePath = "/usr/bin/node";
    const stubPath = "/opt/parity/stub-agent.mjs";

    expect(Object.hasOwn(AGENT_DIR_ENV, "agy")).toBe(false);

    expectRefusal(
      () =>
        validateAgentConfigs(
          {
            agy: {
              type: "agy",
              command: "exec",
              args: ["env", "AGY_HOME=.agent/agy", nodePath, stubPath],
              env: {},
            },
          },
          { stubPath, nodePath },
        ),
      "unsupported-agent-kind",
    );

    expectRefusal(
      () =>
        validateAgentConfigs(
          {
            claude: {
              type: "claude",
              command: "/usr/bin/claude",
              args: ["--print"],
              env: {},
            },
          },
          { stubPath, nodePath },
        ),
      "non-stub-agent",
    );

    // Non-exec command (leaves shell behind) and non-empty entry.env (emits broken "env ... exec") are refused
    expectRefusal(
      () =>
        validateAgentConfigs(
          {
            claude: {
              type: "claude",
              command: nodePath,
              args: [stubPath],
              env: { CLAUDE_CONFIG_DIR: ".lane-parity-agent/claude" },
            },
          },
          { stubPath, nodePath },
        ),
      "non-stub-agent",
    );

    expectRefusal(
      () =>
        validateAgentConfigs(
          {
            claude: {
              type: "claude",
              command: "exec",
              args: ["env", "CLAUDE_CONFIG_DIR=/home/tester/.claude", nodePath, stubPath, "--"],
              env: {},
            },
          },
          { stubPath, nodePath },
        ),
      "unsafe-agent-dir",
    );

    expectRefusal(
      () =>
        validateAgentConfigs(
          {
            claude: {
              type: "claude",
              command: "exec",
              args: ["env", "CLAUDE_CONFIG_DIR=../escape", nodePath, stubPath, "--"],
              env: {},
            },
          },
          { stubPath, nodePath },
        ),
      "unsafe-agent-dir",
    );

    expect(() =>
      validateAgentConfigs(
        {
          claude: {
            type: "claude",
            command: "exec",
            args: ["env", "CLAUDE_CONFIG_DIR=.lane-parity-agent/claude", nodePath, stubPath, "--"],
            env: {},
          },
        },
        { stubPath, nodePath },
      ),
    ).not.toThrow();
  });
});

describe("environment isolation, wrapper handling, and launch guard", () => {
  test("detects wrapper scripts, refuses --workrex wrapper, and unwraps PATH wrapper", () => {
    const dir = makeTempDir("lp-bin-");
    const realDir = join(dir, "real");
    const shimDir = join(dir, "shim");
    const badDir = join(dir, "bad");
    mkdirSync(realDir, { recursive: true });
    mkdirSync(shimDir, { recursive: true });
    mkdirSync(badDir, { recursive: true });

    const realBin = writeFakeNativeBinary(join(realDir, "workrex"));
    const goodWrapper = writeWrapperScript(
      join(shimDir, "workrex"),
      `#!/bin/sh\nREAL="${realBin}"\nexec "$REAL" "$@"\n`,
    );
    const badWrapper = writeWrapperScript(
      join(badDir, "workrex"),
      `#!/bin/sh\necho "not an exec wrapper"\n`,
    );

    expect(isWrapperScript(realBin)).toBe(false);
    expect(isWrapperScript(goodWrapper)).toBe(true);
    expect(extractBinaryFromWrapper(goodWrapper)).toBe(realBin);
    expect(extractBinaryFromWrapper(badWrapper)).toBeNull();

    expect(() => resolveWorkrexBinary({ explicitPath: goodWrapper })).toThrow(ParityRefusalError);
    expect(resolveWorkrexBinary({ explicitPath: realBin })).toBe(realBin);

    expect(resolveWorkrexBinary({ rawPath: `${shimDir}:/usr/bin` })).toBe(realBin);

    expect(() => resolveWorkrexBinary({ rawPath: `${badDir}:/usr/bin` })).toThrow(ParityRefusalError);

    const spacedDir = join(dir, "with space");
    mkdirSync(spacedDir, { recursive: true });
    const spacedBin = writeFakeNativeBinary(join(spacedDir, "workrex-real"));
    const spacedShimDir = join(dir, "spaced-shim");
    mkdirSync(spacedShimDir, { recursive: true });
    writeWrapperScript(join(spacedShimDir, "workrex"), `#!/bin/sh\nTOOL="${spacedBin}"\nexec "$TOOL" "$@"\n`);
    expect(resolveWorkrexBinary({ rawPath: spacedShimDir })).toBe(spacedBin);
  });

  test("scrubPath strips Workrex node roots and installed workrex/lane dirs by default", () => {
    const dir = makeTempDir("lp-path-");
    const nodeRoot = join(dir, "node-root");
    const nodeBin = join(nodeRoot, "bin");
    const dotWorkrexBin = join(dir, ".workrex", "bin");
    const dotWorkrexNodeBin = join(dir, ".workrex-node", "bin");
    const localBin = join(dir, ".local", "bin");
    const laneBin = join(dir, "lane-bin");
    const cleanDir = join(dir, "clean-bin");
    for (const d of [nodeBin, dotWorkrexBin, dotWorkrexNodeBin, localBin, laneBin, cleanDir]) {
      mkdirSync(d, { recursive: true });
    }
    writeWrapperScript(
      join(localBin, "workrex"),
      `#!/bin/sh\n[ -n "$WORKREX_NODE_ROOT" ] && exec "$WORKREX_NODE_ROOT/bin/workrex" "$@"\nexec /usr/local/bin/workrex "$@"\n`,
    );
    writeWrapperScript(join(laneBin, "lane"), "#!/bin/sh\necho lane\n");

    const all = [nodeBin, dotWorkrexBin, dotWorkrexNodeBin, localBin, laneBin, cleanDir].join(":");
    expect(scrubPath(all, { nodeRoots: [nodeRoot] })).toBe(cleanDir);
    expect(scrubPath(all, { nodeRoots: [nodeRoot], excludeInstalledTools: false })).toBe(
      [localBin, laneBin, cleanDir].join(":"),
    );
  });

  test("buildRexServerEnv uses run-owned HOME and system PATH with no credentials", () => {
    const dir = makeTempDir("lp-srv-env-");
    const serverDirs = {
      home: join(dir, "home"),
      config: join(dir, "config"),
      state: join(dir, "state"),
      cache: join(dir, "cache"),
      claude: join(dir, "claude"),
      codex: join(dir, "codex"),
      grok: join(dir, "grok"),
      pi: join(dir, "pi"),
      tmp: join(dir, "tmp"),
    };
    const env = buildRexServerEnv({
      serverDirs,
      rexServer: "unix:///tmp/rx123456/s.sock",
      sourceEnv: {
        HOME: "/home/operator",
        USER: "operator",
        LOGNAME: "operator",
        SHELL: "/bin/zsh",
        TERM: "xterm-256color",
        LANG: "en_US.UTF-8",
        PATH: "/opt/custom/bin:/usr/bin:/bin",
        SSH_AUTH_SOCK: "/tmp/ssh.sock",
        GH_CONFIG_DIR: "/home/operator/.config/gh",
        GH_TOKEN: "ghp_secret",
        GITHUB_TOKEN: "ghs_secret",
        REX_SESSION: "session:caller",
        REX_BLOCK: "block:caller",
        WORKREX_STATUS_FILE: "/tmp/wx",
      },
    });

    for (const key of Object.keys(env)) {
      expect(REX_SERVER_ENV_ALLOWLIST.has(key)).toBe(true);
    }
    expect(env.HOME).toBe(serverDirs.home);
    expect(env.XDG_CONFIG_HOME).toBe(serverDirs.config);
    expect(env.XDG_STATE_HOME).toBe(serverDirs.state);
    expect(env.XDG_CACHE_HOME).toBe(serverDirs.cache);
    expect(env.CLAUDE_CONFIG_DIR).toBe(serverDirs.claude);
    expect(env.CODEX_HOME).toBe(serverDirs.codex);
    expect(env.PI_CODING_AGENT_DIR).toBe(serverDirs.pi);
    expect(env.TMPDIR).toBe(serverDirs.tmp);
    expect(env.REX_SERVER).toBe("unix:///tmp/rx123456/s.sock");
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(env.GIT_CONFIG_GLOBAL).toBe(join(serverDirs.config, "gitconfig"));
    expect(env.SHELL).toBe("/bin/zsh");
    expect(env.SSH_AUTH_SOCK).toBeUndefined();
    expect(env.GH_CONFIG_DIR).toBeUndefined();
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.REX_SESSION).toBeUndefined();
    expect(env.REX_BLOCK).toBeUndefined();
    expect(env.USER).toBeUndefined();
    expect(env.LOGNAME).toBeUndefined();
    expect(env.PATH).not.toContain("/opt/custom/bin");

    const fallbackShell = buildRexServerEnv({
      serverDirs,
      rexServer: "unix:///tmp/rx123456/s.sock",
      sourceEnv: { SHELL: "/opt/homebrew/bin/fish" },
    });
    expect(fallbackShell.SHELL).toBe("/bin/sh");
  });

  test("buildToolEnv emits only allowlisted keys with explicit GH_CONFIG_DIR and REX_SERVER", () => {
    const dir = makeTempDir("lp-env-");
    const runDirs = {
      config: join(dir, "c"),
      state: join(dir, "s"),
      cache: join(dir, "k"),
      claude: join(dir, "cl"),
      codex: join(dir, "cx"),
      grok: join(dir, "gr"),
      pi: join(dir, "pi"),
      tmp: join(dir, "t"),
    };
    const pollutedSource = readSourceEnv({
      HOME: "/home/tester",
      USER: "tester",
      PATH: "/opt/node-root/bin:/usr/bin",
      WORKREX_NODE_ROOT: "/opt/node-root",
      WORKREX_STATUS_FILE: "/tmp/real-status",
      WORKREX_FROZEN_CONFIG: "/tmp/real-frozen",
      CODEX_THREAD_ID: "thread-from-operator",
      PI_CODING_AGENT_SESSION_DIR: "/home/tester/.pi/sessions",
      SECRET_TOKEN: "must-not-leak",
      REX_SESSION: "session:caller",
      REX_BLOCK: "block:caller",
    });

    const toolEnv = buildToolEnv({
      runDirs,
      sourceEnv: pollutedSource,
      rexServer: "tcp://127.0.0.1:9999",
      rexSession: "session:parity",
      rexBlock: "block:parity",
    });

    for (const key of Object.keys(toolEnv)) {
      expect(TOOL_ENV_ALLOWLIST.has(key)).toBe(true);
      expect(key.startsWith("WORKREX_")).toBe(false);
    }
    expect(toolEnv.SECRET_TOKEN).toBeUndefined();
    expect(toolEnv.CODEX_THREAD_ID).toBeUndefined();
    expect(toolEnv.PI_CODING_AGENT_SESSION_DIR).toBeUndefined();
    expect(toolEnv.PATH).toBe("/usr/bin");
    expect(toolEnv.GH_CONFIG_DIR).toBe("/home/tester/.config/gh");
    expect(toolEnv.REX_SERVER).toBe("tcp://127.0.0.1:9999");
    expect(toolEnv.REX_SESSION).toBe("session:parity");
    expect(toolEnv.REX_BLOCK).toBe("block:parity");
    expect(toolEnv.CLAUDE_CONFIG_DIR).toBe(runDirs.claude);
    expect(toolEnv.CODEX_HOME).toBe(runDirs.codex);
    expect(toolEnv.PI_CODING_AGENT_DIR).toBe(runDirs.pi);
  });

  test("buildRunGitConfig writes run git identity and copies only credential helpers", () => {
    const fakeHome = makeTempDir("lp-git-home-");
    const destPath = join(fakeHome, "run-gitconfig");
    writeFileSync(
      join(fakeHome, ".gitconfig"),
      [
        "[user]",
        "\tname = Operator Real Name",
        "\temail = operator@private.test",
        '[credential "https://github.com"]',
        "\thelper =",
        "\thelper = !/usr/local/bin/gh auth git-credential",
        '[filter "evil"]',
        "\tsmudge = touch /tmp/pwned",
        "[alias]",
        "\tx = !workrex reap-agents --force",
        "[core]",
        "\thooksPath = /tmp/evil-hooks",
        "\tfsmonitor = /tmp/evil-fsmon",
        "\tsshCommand = /tmp/evil-ssh",
      ].join("\n") + "\n",
      "utf8",
    );

    const written = buildRunGitConfig({
      sourceEnv: { HOME: fakeHome, PATH: "/usr/bin:/bin" },
      destPath,
    });

    expect(written).toContain("name = Parity Test");
    expect(written).toContain("email = parity@example.test");
    expect(written).toContain("gpgsign = false");
    expect(written).toContain("editor = true");
    expect(written).toContain('[credential "https://github.com"]');
    expect(written).toContain("gh auth git-credential");
    expect(written).not.toContain("Operator Real Name");
    expect(written).not.toContain("filter");
    expect(written).not.toContain("smudge");
    expect(written).not.toContain("alias");
    expect(written).not.toContain("hooksPath");
    expect(written).not.toContain("fsmonitor");
    expect(written).not.toContain("sshCommand");

    const parsed = spawnSync("git", ["config", "--file", destPath, "--list"], {
      env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1" },
      encoding: "utf8",
    });
    expect(parsed.status).toBe(0);
    const lines = parsed.stdout.trim().split(/\r?\n/);
    expect(lines).toContain("user.name=Parity Test");
    expect(lines).toContain("user.email=parity@example.test");
    expect(lines).toContain("commit.gpgsign=false");
    expect(lines).toContain("core.editor=true");
    const allowedKeyRe = /^(user\.(name|email)|commit\.gpgsign|core\.editor|credential(\..+)?\.helper)=/;
    expect(lines.every((l) => allowedKeyRe.test(l))).toBe(true);
    expect(lines.some((l) => l.startsWith("credential.https://github.com.helper="))).toBe(true);
  });

  test("assertLaunchGuard enforces every isolation invariant", () => {
    const runRoot = makeTempDir("lp-guard-");
    const runDirs = {
      config: join(runRoot, "c"),
      state: join(runRoot, "s"),
      cache: join(runRoot, "k"),
      claude: join(runRoot, "cl"),
      codex: join(runRoot, "cx"),
      grok: join(runRoot, "gr"),
      pi: join(runRoot, "pi"),
      tmp: join(runRoot, "t"),
    };
    const repoDir = join(runRoot, "r");
    const worktreeDir = join(runRoot, "w");
    const socketDir = join(runRoot, "sock");
    for (const d of [...Object.values(runDirs), repoDir, worktreeDir, socketDir]) {
      mkdirSync(d, { recursive: true });
    }
    const rexServer = `unix://${join(socketDir, "s.sock")}`;
    const realWorkrex = writeFakeNativeBinary(join(runRoot, "workrex-bin"));
    const wrapperWorkrex = writeWrapperScript(join(runRoot, "workrex-shim"), "#!/bin/sh\necho hi\n");
    buildToolConfigs({
      xdgConfigHome: runDirs.config,
      stubPath: STUB_PATH,
      nodePath: process.execPath,
      worktreeDir,
    });

    const validEnv = buildToolEnv({
      runDirs,
      sourceEnv: { HOME: "/home/tester", PATH: "/usr/bin" },
      rexServer,
      rexSession: "session:run",
      rexBlock: "block:case-1",
    });
    const runCtx = {
      runRoot,
      repoDir,
      worktreeDir,
      ownedDirs: [...Object.values(runDirs), repoDir, worktreeDir],
      rexServer,
      socketDir,
      isRexServerRunning: () => true,
      nodeRoots: [join(runRoot, "node-root")],
      callerRexSession: "session:caller",
      callerRexBlock: "block:caller",
      activeRexSession: "session:run",
      activeRexBlock: "block:case-1",
      allowedAgents: ALLOWED_STUB_AGENTS,
    };

    const baseCall = {
      tool: "workrex",
      binaryPath: realWorkrex,
      argv: ["list", "--json"],
      cwd: repoDir,
      env: validEnv,
      runCtx,
    };

    expect(() => assertLaunchGuard(baseCall)).not.toThrow();

    expect(() => assertLaunchGuard({ ...baseCall, binaryPath: wrapperWorkrex })).toThrow(
      ParityRefusalError,
    );
    expect(() => assertLaunchGuard({ ...baseCall, cwd: runRoot })).toThrow(ParityRefusalError);
    const outsideDir = makeTempDir("lp-outside-");
    expect(() =>
      assertLaunchGuard({ ...baseCall, env: { ...validEnv, TMPDIR: outsideDir } }),
    ).toThrow(ParityRefusalError);
    expect(() =>
      assertLaunchGuard({ ...baseCall, env: { ...validEnv, WORKREX_STATUS_FILE: "/tmp/x" } }),
    ).toThrow(ParityRefusalError);
    expect(() =>
      assertLaunchGuard({ ...baseCall, env: { ...validEnv, EXTRA_SECRET: "1" } }),
    ).toThrow(ParityRefusalError);
    expect(() =>
      assertLaunchGuard({ ...baseCall, env: { ...validEnv, REX_SERVER: "" } }),
    ).toThrow(ParityRefusalError);
    expect(() =>
      assertLaunchGuard({ ...baseCall, env: { ...validEnv, REX_SERVER: "tcp://127.0.0.1:7777" } }),
    ).toThrow(ParityRefusalError);
    expect(() =>
      assertLaunchGuard({ ...baseCall, env: { ...validEnv, REX_SERVER: `unix://${join(outsideDir, "op.sock")}` } }),
    ).toThrow(ParityRefusalError);
    expect(() =>
      assertLaunchGuard({ ...baseCall, runCtx: { ...runCtx, isRexServerRunning: () => false } }),
    ).toThrow(ParityRefusalError);

    const installedToolDir = makeTempDir("lp-installed-wx-");
    writeWrapperScript(join(installedToolDir, "workrex"), "#!/bin/sh\nexit 0\n");
    expect(() =>
      assertLaunchGuard({ ...baseCall, env: { ...validEnv, PATH: `${installedToolDir}:/usr/bin` } }),
    ).toThrow(ParityRefusalError);
    expect(() =>
      assertLaunchGuard({
        ...baseCall,
        env: { ...validEnv, PATH: `${join(runRoot, "node-root", "bin")}:/usr/bin` },
      }),
    ).toThrow(ParityRefusalError);

    expect(() =>
      assertLaunchGuard({
        ...baseCall,
        env: { ...validEnv, REX_SESSION: "session:caller" },
      }),
    ).toThrow(ParityRefusalError);
    expect(() =>
      assertLaunchGuard({
        ...baseCall,
        env: { ...validEnv, REX_BLOCK: "block:caller" },
      }),
    ).toThrow(ParityRefusalError);
    expect(() =>
      assertLaunchGuard({ ...baseCall, argv: ["reap-agents", "--force"] }),
    ).toThrow(ParityRefusalError);
    expect(() =>
      assertLaunchGuard({
        ...baseCall,
        tool: "lane",
        binaryPath: join(runRoot, "lane.mjs"),
        argv: ["reap-agents", "--force"],
      }),
    ).not.toThrow();

    writeFileSync(join(repoDir, "prompt.md"), "hello\n", "utf8");
    writeFileSync(join(outsideDir, "secret.txt"), "secret\n", "utf8");
    const outsideSub = join(outsideDir, "sub");
    mkdirSync(outsideSub, { recursive: true });
    symlinkSync("../secret.txt", join(outsideSub, "rel-to-secret.md"));
    symlinkSync(outsideSub, join(repoDir, "dir-escape"));
    symlinkSync(join(outsideDir, "secret.txt"), join(repoDir, "escape-link.md"));
    symlinkSync(join(outsideDir, "nonexistent.txt"), join(repoDir, "broken-escape.md"));
    expect(() =>
      assertLaunchGuard({ ...baseCall, argv: ["add", "-P", "prompt.md", "lp-1-a"] }),
    ).not.toThrow();
    expect(() =>
      assertLaunchGuard({ ...baseCall, argv: ["send", "-f", "prompt.md", "lp-1-a"] }),
    ).not.toThrow();
    for (const badPathArgv of [
      ["send", "--file", "/etc/passwd", "lp-1-a"],
      ["send", "-f", "../../escape.txt", "lp-1-a"],
      ["send", "-f", "~/secret", "lp-1-a"],
      ["add", "-P", "/etc/passwd", "lp-1-a"],
      ["add", "--prompt-file", "../../escape.md", "lp-1-a"],
      ["open", "-P", "/etc/passwd", "lp-1-a"],
      ["open", "--prompt-file", "~/secret.md", "lp-1-a"],
      ["add", "-P", "escape-link.md", "lp-1-a"],
      ["send", "--file", "escape-link.md", "lp-1-a"],
      ["add", "-P", "broken-escape.md", "lp-1-a"],
      ["send", "-f", "broken-escape.md", "lp-1-a"],
      ["add", "-P", "dir-escape/rel-to-secret.md", "lp-1-a"],
      ["send", "-f", "dir-escape/rel-to-secret.md", "lp-1-a"],
    ]) {
      expect(() => assertLaunchGuard({ ...baseCall, argv: badPathArgv })).toThrow(ParityRefusalError);
    }
    rmSync(join(repoDir, "escape-link.md"));
    rmSync(join(repoDir, "broken-escape.md"));
    rmSync(join(repoDir, "dir-escape"));

    for (const badEnv of [
      { ...validEnv, GIT_CONFIG_NOSYSTEM: "0" },
      { ...validEnv, GIT_CONFIG_GLOBAL: join(outsideDir, "secret.txt") },
      { ...validEnv, WORKREX_FROZEN_CONFIG: join(outsideDir, "secret.txt") },
      { ...validEnv, EDITOR: "/usr/bin/vi" },
      { ...validEnv, VISUAL: "/usr/bin/vi" },
      { ...validEnv, REX_BIN_DIR: "/usr/local/bin" },
    ]) {
      expect(() => assertLaunchGuard({ ...baseCall, env: badEnv })).toThrow(ParityRefusalError);
    }

    rmSync(join(runDirs.config, "workrex", "config.yaml"));
    expect(() => assertLaunchGuard(baseCall)).toThrow(ParityRefusalError);
  });
});

describe("rex adapter and isolated server lifecycle", () => {
  test("refuses non-run-owned socket and passes --autostart=false -S on every API call", () => {
    const sockDir = makeTempDir("lp-sock-");
    const server = `unix://${join(sockDir, "s.sock")}`;
    const outside = makeTempDir("lp-outside-sock-");

    expect(() =>
      createRexAdapter({ server: "tcp://127.0.0.1:7777", socketDir: sockDir }),
    ).toThrow(ParityRefusalError);
    expect(() =>
      createRexAdapter({ server: `unix://${join(outside, "op.sock")}`, socketDir: sockDir }),
    ).toThrow(ParityRefusalError);

    const calls = [];
    let sessions = [];
    const serverEnv = {
      HOME: join(sockDir, "home"),
      SHELL: "/bin/zsh",
      PATH: "/usr/bin:/bin",
      REX_SERVER: server,
    };

    const fakeExec = (cmd, args, opts) => {
      calls.push({ cmd, args, env: opts.env, input: opts.input });
      const methodIdx = args.indexOf("call");
      const method = methodIdx !== -1 ? args[methodIdx + 1] : null;
      const payload = opts.input ? JSON.parse(opts.input) : {};

      if (method === "session.create") {
        expect(payload.initial_windows[0].layout.block.options.shell).toBe("none");
        expect(payload.initial_windows[0].layout.block.options.login).toBe(false);
        expect(payload.initial_windows[0].layout.block.options.command).toEqual(["/bin/zsh", "-l"]);
        sessions.push(
          {
            id: "session:run-1",
            label: payload.label,
            windows: [
              { id: "window:init", label: "init", block_ids: ["block:init"] },
              { id: "window:c0", label: "case-0-workrex", block_ids: ["block:c0"] },
              { id: "window:lane", label: "lp-abcd-feat", block_ids: ["block:l1", "block:l2"] },
            ],
          },
          {
            id: "session:other-1",
            label: "lp-abcd-sess",
            windows: [{ id: "window:o1", label: "main", block_ids: ["block:o1"] }],
          },
        );
        return {
          code: 0,
          stdout: JSON.stringify({
            session_id: "session:run-1",
            initial_windows: [{ window_id: "window:init", block_ids: ["block:init"] }],
          }),
          stderr: "",
        };
      }
      if (method === "session.new_window") {
        expect(payload.layout.block.options.shell).toBe("none");
        expect(payload.layout.block.options.login).toBe(false);
        return {
          code: 0,
          stdout: JSON.stringify({ window_id: "window:c0", block_ids: ["block:c0"] }),
          stderr: "",
        };
      }
      if (method === "session.list") {
        return { code: 0, stdout: JSON.stringify({ sessions }), stderr: "" };
      }
      if (method === "session.destroy") {
        sessions = sessions.filter((s) => s.id !== payload.session_id);
        return { code: 0, stdout: "{}", stderr: "" };
      }
      if (args.includes("block") && args.includes("write")) {
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "unexpected" };
    };

    const rex = createRexAdapter({
      server,
      socketDir: sockDir,
      serverEnv,
      exec: fakeExec,
    });
    const sess = rex.createSession("lp-abcd", "/tmp/r");
    expect(sess.sessionId).toBe("session:run-1");

    const pane = rex.createCasePane(sess.sessionId, "case-0-workrex", "/tmp/r");
    expect(pane).toEqual({
      sessionId: "session:run-1",
      windowId: "window:c0",
      blockId: "block:c0",
    });

    const collected = rex.collectSessions(sess.sessionId, "lp-abcd");
    expect(collected).toEqual([
      { kind: "session", label: "lp-abcd-sess", windowCount: 1, blockCount: 1 },
      { kind: "window", label: "lp-abcd-feat", windowCount: 1, blockCount: 2 },
    ]);

    expect(rex.blockCall("block:c0", "write", { data: "echo hi\n" })).toEqual({ ok: true });

    rex.resetSessions();
    expect(sessions).toEqual([]);
    for (const c of calls) {
      expect(c.args[0]).toBe("--autostart=false");
      expect(c.args[1]).toBe("-S");
      expect(c.args[2]).toBe(server);
      expect(c.env).toEqual(serverEnv);
    }
  });

  test("rex adapter views sessions when list omits windows and parses initial_windows/layers", () => {
    const sockDir = makeTempDir("lp-sock-view-");
    const server = `unix://${join(sockDir, "s.sock")}`;
    const viewCalls = [];
    const rex = createRexAdapter({
      server,
      socketDir: sockDir,
      exec: (_cmd, args, opts) => {
        const method = args[args.indexOf("call") + 1];
        const payload = opts.input ? JSON.parse(opts.input) : {};
        if (method === "session.create") {
          return {
            code: 0,
            stdout: JSON.stringify({
              session_id: "session:01a25578-6dcf-72d6-95bc-18228d6660f6",
              initial_windows: [
                {
                  window_id: "window:01a25578-6ddd-7b7d-85e6-37d33f081880",
                  block_ids: ["block:01a25578-6dcf-7514-a402-746d9ab2d441"],
                },
              ],
            }),
            stderr: "",
          };
        }
        if (method === "session.list") {
          return {
            code: 0,
            stdout: JSON.stringify([
              { session_id: "session:01a25578-6dcf-72d6-95bc-18228d6660f6", label: "lp-real" },
              { session_id: "session:01a25578-6dcf-72d6-95bc-18228d6660f7", label: "lp-real-s1" },
            ]),
            stderr: "",
          };
        }
        if (method === "session.view") {
          const id = payload.session_id;
          viewCalls.push(id);
          if (id.endsWith("f6")) {
            return {
              code: 0,
              stdout: JSON.stringify({
                session_id: id,
                label: "lp-real",
                windows: [
                  { window_id: "window:1", label: "init", layers: [{ blocks: [{ block_id: "b1" }] }] },
                  {
                    window_id: "window:2",
                    label: "lp-real-win",
                    layers: [{ blocks: [{ block_id: "b2" }, { block_id: "b3" }] }],
                  },
                ],
              }),
              stderr: "",
            };
          }
          return {
            code: 0,
            stdout: JSON.stringify({
              session_id: id,
              label: "lp-real-s1",
              windows: [
                { window_id: "window:3", label: "main", layers: [{ blocks: [{ block_id: "b4" }] }] },
              ],
            }),
            stderr: "",
          };
        }
        return { code: 1, stdout: "", stderr: "unexpected" };
      },
    });

    const created = rex.createSession("lp-real", "/tmp/r");
    expect(created.initWindowId).toBe("window:01a25578-6ddd-7b7d-85e6-37d33f081880");
    expect(created.initBlockId).toBe("block:01a25578-6dcf-7514-a402-746d9ab2d441");

    const collected = rex.collectSessions(created.sessionId, "lp-real");
    expect(viewCalls).toHaveLength(2);
    expect(collected).toEqual([
      { kind: "session", label: "lp-real-s1", windowCount: 1, blockCount: 1 },
      { kind: "window", label: "lp-real-win", windowCount: 1, blockCount: 2 },
    ]);
  });

  test("resetSessions throws if a session survives destroy and createShortSocketDir stays under 104 bytes", () => {
    const sock = createShortSocketDir();
    tempDirs.push(sock.socketDir);
    expect(Buffer.byteLength(sock.socketPath)).toBeLessThan(104);
    expect(sock.address).toBe(`unix://${sock.socketPath}`);

    const stubborn = [{ id: "session:run-1", label: "lp-stuck", windows: [] }];
    const rex = createRexAdapter({
      server: sock.address,
      socketDir: sock.socketDir,
      exec: (_cmd, args) => {
        const method = args[args.indexOf("call") + 1];
        if (method === "session.list") return { code: 0, stdout: JSON.stringify(stubborn), stderr: "" };
        if (method === "session.destroy") return { code: 0, stdout: "{}", stderr: "" };
        return { code: 0, stdout: "{}", stderr: "" };
      },
    });
    expect(() => rex.resetSessions()).toThrow(/surviving sessions/i);
  });
});

describe("normalizer, comparer, and leak detection", () => {
  test("normalizes paths, Windows separators, prefix, timestamps, Rex IDs, and UUIDs", () => {
    const ctx = {
      repoDir: "/tmp/lp-run/0w/r",
      worktreeDir: "/tmp/lp-run/0w/w",
      runRoot: "/tmp/lp-run",
      home: "/home/tester",
      prefix: "lp-a1b2c3d4",
    };

    const input = {
      text: "wt=/tmp/lp-run/0w/w\\lp-a1b2c3d4-a\\file.txt repo=/tmp/lp-run/0w/r home=/home/tester\r\n",
      ids: "session:550e8400-e29b-41d4-a716-446655440000 window:550e8400-e29b-41d4-a716-446655440001 block:550e8400-e29b-41d4-a716-446655440002 raw:550e8400-e29b-41d4-a716-446655440003",
      times: "2026-12-08T03:44:56.470735Z and 2026-12-08 03:44:56-08:00",
      created_at: 1796731252,
      count: 42,
      rawJson: '{"created_at":1796731252,"exit":0}',
      "/tmp/lp-run/0w/w/lp-a1b2c3d4-a": "created",
    };

    const normalized = normalizeValue(input, ctx);
    expect(normalized.text).toBe("wt=<WORKTREES>/<PREFIX>-a/file.txt repo=<REPO> home=<HOME>\n");
    expect(normalized.ids).toBe("<SESSION_ID> <WINDOW_ID> <BLOCK_ID> raw:<UUID>");
    expect(normalized.times).toBe("<TIMESTAMP> and <TIMESTAMP>");
    expect(normalized.created_at).toBe("<TIMESTAMP>");
    expect(normalized.count).toBe(42);
    expect(normalized.rawJson).toBe('{"created_at":"<TIMESTAMP>","exit":0}');
    expect(normalized["<WORKTREES>/<PREFIX>-a"]).toBe("created");
    expect(normalizeString("layer:550e8400-e29b-41d4-a716-446655440004 client:550e8400-e29b-41d4-a716-446655440005", ctx)).toBe(
      "<LAYER_ID> <CLIENT_ID>",
    );
  });

  test("normalizeValue normalizes Windows symlink target separators without altering file contents or masking copies", () => {
    const winCtx = {
      repoDir: "C:\\tmp\\lp-run\\0w\\r",
      worktreeDir: "C:\\tmp\\lp-run\\0w\\w",
      runRoot: "C:\\tmp\\lp-run",
      home: "C:\\Users\\tester",
      prefix: "lp-a1b2c3d4",
      normalizeBareUuids: false,
    };

    const winFiles = {
      "C:\\tmp\\lp-run\\0w\\w\\lp-a1b2c3d4-wt/shared.txt": { symlink: "..\\..\\r\\shared.txt" },
      "C:\\tmp\\lp-run\\0w\\w\\lp-a1b2c3d4-wt/abs.txt": { symlink: "\\\\?\\C:\\tmp\\lp-run\\0w\\r\\shared.txt" },
      "C:\\tmp\\lp-run\\0w\\w\\lp-a1b2c3d4-wt/raw.txt": "keep\\backslash\n",
    };

    const normalized = normalizeValue(winFiles, winCtx);
    expect(normalized["<WORKTREES>/<PREFIX>-wt/shared.txt"]).toEqual({ symlink: "../../r/shared.txt" });
    expect(normalized["<WORKTREES>/<PREFIX>-wt/abs.txt"]).toEqual({ symlink: "<REPO>/shared.txt" });
    expect(normalized["<WORKTREES>/<PREFIX>-wt/raw.txt"]).toBe("keep\\backslash\n");

    const syncCase = {
      name: "sync-files-all-headless-worktree",
      command: "sync-files",
      setup: [],
      argv: ["sync-files", "--all"],
      compare: ["files"],
    };
    const posixBaseline = {
      files: {
        "<WORKTREES>/<PREFIX>-wt/shared.txt": { symlink: "../../r/shared.txt" },
        "<WORKTREES>/<PREFIX>-wt/abs.txt": { symlink: "<REPO>/shared.txt" },
        "<WORKTREES>/<PREFIX>-wt/raw.txt": "keep\\backslash\n",
      },
    };
    expect(compareFacts(syncCase, posixBaseline, { files: normalized })).toEqual({ status: "same" });

    const copiedInstead = {
      files: {
        ...posixBaseline.files,
        "<WORKTREES>/<PREFIX>-wt/shared.txt": "shared-value\n",
      },
    };
    expect(compareFacts(syncCase, posixBaseline, copiedInstead).status).toBe("differs");
  });

  test("compareFacts reports same, first differing fact, and expectedDifference", () => {
    const baseCase = {
      name: "list-basic",
      command: "list",
      setup: [],
      argv: ["list"],
      compare: ["exit", "stdout", "branches"],
    };
    const left = { exit: 0, stdout: "ok\n", branches: ["main"] };
    expect(compareFacts(baseCase, left, { ...left })).toEqual({ status: "same" });

    const diff = compareFacts(baseCase, left, { exit: 0, stdout: "different\n", branches: ["main", "extra"] });
    expect(diff.status).toBe("differs");
    expect(diff.firstDiff.fact).toBe("stdout");
    expect(formatCaseLine({ name: baseCase.name, ...diff })).toContain("differs list-basic (stdout:");

    const expectedDiffCase = { ...baseCase, expectedDifference: "workrex prints stale header" };
    const exp = compareFacts(expectedDiffCase, left, { exit: 0, stdout: "clean\n", branches: ["main"] });
    expect(exp.status).toBe("expected-difference");
    expect(exp.reason).toBe("workrex prints stale header");
    expect(formatCaseLine({ name: baseCase.name, ...exp })).toBe(
      "expected-difference list-basic (stdout: workrex prints stale header)",
    );
  });

  test("detectLeakage throws ParityLeakError on foreign worktree, branch, or JSON handle", () => {
    const ctx = {
      prefix: "lp-1234",
      repoDir: "/tmp/run/r",
      worktreeDir: "/tmp/run/w",
    };

    expect(() =>
      detectLeakage(
        {
          worktrees: [
            { path: "/tmp/run/r", branch: "main" },
            { path: "/tmp/run/w/lp-1234-a", branch: "lp-1234-a" },
          ],
          branches: ["main", "lp-1234-a"],
          json: [
            { handle: "main", branch: "main", worktree: "/tmp/run/r", is_main: true },
            { handle: "lp-1234-a", branch: "lp-1234-a", worktree: "/tmp/run/w/lp-1234-a" },
          ],
        },
        ctx,
      ),
    ).not.toThrow();

    expect(() =>
      detectLeakage({ worktrees: [{ path: "/home/tester/real-project-wt", branch: "feat" }] }, ctx),
    ).toThrow(ParityLeakError);

    expect(() => detectLeakage({ branches: ["main", "real-feature"] }, ctx)).toThrow(ParityLeakError);

    expect(() =>
      detectLeakage({ json: [{ handle: "other-lane", worktree: "/tmp/run/w/other-lane" }] }, ctx),
    ).toThrow(ParityLeakError);

    expect(() =>
      detectLeakage(
        { session: [{ kind: "window", label: "real-user-session", windowCount: 1, blockCount: 1 }] },
        ctx,
      ),
    ).toThrow(ParityLeakError);
  });
});

describe("stub agent", () => {
  test("formatProgramStatus encodes OSC 7501 and maps waiting to blocked", () => {
    expect(formatProgramStatus({ state: "working", app: "claude" })).toBe(
      "\x1b]7501;state=working:app=claude\x1b\\",
    );
    expect(formatProgramStatus({ state: "waiting", app: "claude", kind: "prompt", msg: "approve?" })).toBe(
      `\x1b]7501;state=blocked:app=claude:kind=prompt:msg=${Buffer.from("approve?").toString("base64")}\x1b\\`,
    );
    expect(() => formatProgramStatus({ state: "bogus", app: "claude" })).toThrow();
  });

  test("spawning stub-agent.mjs emits OSC 7501 sequences and exits 0 cleanly in opt-in agent-exitable mode", () => {
    const res = spawnSync(
      "node",
      [STUB_PATH, "--mode", "agent-exitable", "--agent", "claude"],
      {
        input: "working\nblocked\nwaiting\nstate done all good\nerror\necho hi there\nexit\n",
        encoding: "utf8",
      },
    );
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("stub-agent ready\n");
    expect(res.stdout).toContain("\x1b]7501;state=working:app=claude\x1b\\");
    expect(res.stdout).toContain("\x1b]7501;state=blocked:app=claude\x1b\\");
    expect(res.stdout).toContain(
      `\x1b]7501;state=done:app=claude:msg=${Buffer.from("all good").toString("base64")}\x1b\\`,
    );
    expect(res.stdout).toContain("\x1b]7501;state=error:app=claude\x1b\\");
    expect(res.stdout).toContain("hi there\n");
  });
  test("stub-agent.mjs supports print, exit, marker, auto-name, and editor modes and refuses unsafe marker paths", () => {
    const cwd = makeTempDir("lp-stub-modes-");

    const printRes = spawnSync("node", [STUB_PATH, "--print", "hello parity", "--exit", "3"], {
      cwd,
      encoding: "utf8",
    });
    expect(printRes.status).toBe(3);
    expect(printRes.stdout).toBe("hello parity\n");

    const markerRes = spawnSync(
      "node",
      [STUB_PATH, "--marker", "nested/done.txt", "--text", "hook ran\n"],
      { cwd, encoding: "utf8" },
    );
    expect(markerRes.status).toBe(0);
    expect(readFileSync(join(cwd, "nested", "done.txt"), "utf8")).toBe("hook ran\n");

    const autoNameRes = spawnSync(
      "node",
      [STUB_PATH, "--mode", "auto-name", "--name", "lp-auto-branch"],
      { cwd, input: "fix the bug\n", encoding: "utf8" },
    );
    expect(autoNameRes.status).toBe(0);
    expect(autoNameRes.stdout).toBe("lp-auto-branch\n");

    const editFile = join(cwd, "prompt.txt");
    const editorRes = spawnSync(
      "node",
      [STUB_PATH, "--mode", "editor", "--text", "edited prompt\n", editFile],
      { cwd, encoding: "utf8" },
    );
    expect(editorRes.status).toBe(0);
    expect(readFileSync(editFile, "utf8")).toBe("edited prompt\n");

    const badEscape = spawnSync("node", [STUB_PATH, "--marker", "../escape.txt"], {
      cwd,
      encoding: "utf8",
    });
    expect(badEscape.status).toBe(2);

    const badDot = spawnSync("node", [STUB_PATH, "--marker", ".git/hooks/x"], {
      cwd,
      encoding: "utf8",
    });
    expect(badDot.status).toBe(2);
  });
});

describe("case loader and CLI entry point", () => {
  test("loadCases scans directory in deterministic sorted order and expands placeholders", async () => {
    const dir = makeTempDir("lp-cases-");
    writeFileSync(
      join(dir, "02-status.mjs"),
      `export const cases = [{ name: "status-one", command: "status", setup: [], argv: ["status", "{prefix}-a"], compare: ["exit"] }];\n`,
    );
    writeFileSync(
      join(dir, "01-add.mjs"),
      `export const cases = [{ name: "add-one", command: "add", setup: [["{tool}", "init"]], argv: ["add", "{prefix}-a"], compare: ["exit", "branches"] }];\n`,
    );

    const loaded = await loadCases(dir);
    expect(loaded.map((c) => c.name)).toEqual(["add-one", "status-one"]);

    const expanded = expandCase(loaded[0], { prefix: "lp-9999" });
    expect(expanded.argv).toEqual(["add", "lp-9999-a"]);
    expect(expanded.setup).toEqual([["{tool}", "init"]]);
  });

  test("loadCases rejects duplicate case names", async () => {
    const dir = makeTempDir("lp-dup-");
    writeFileSync(
      join(dir, "a.mjs"),
      `export const cases = [{ name: "dup", command: "list", setup: [], argv: ["list"], compare: ["exit"] }];\n`,
    );
    writeFileSync(
      join(dir, "b.mjs"),
      `export const cases = [{ name: "dup", command: "list", setup: [], argv: ["list"], compare: ["exit"] }];\n`,
    );
    await expect(loadCases(dir)).rejects.toThrow(ParityRefusalError);
  });

  test("parseCliArgs parses flags and CLI runs through a symlinked repo path", () => {
    const parsed = parseCliArgs([
      "--prefix",
      "demo",
      "--only=workrex",
      "--write-baseline",
      "/tmp/base.json",
      "--strict",
      "--filter",
      "list",
    ]);
    expect(parsed).toMatchObject({
      prefix: "demo",
      only: "workrex",
      writeBaseline: "/tmp/base.json",
      strict: true,
      filter: "list",
    });

    const linkRoot = makeTempDir("lp-symlink-");
    const linked = join(linkRoot, "repo");
    symlinkSync(REPO_ROOT, linked);
    const res = spawnSync("node", [join(linked, "tools", "lane-parity.mjs"), "--help"], {
      encoding: "utf8",
    });
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("Usage: tools/lane-parity.mjs");
  });
});

describe("runParity end-to-end orchestration with fakes", () => {
  test("never starts workrex for lane-only forms, runs both for listing forms, and enforces clean isolation", async () => {
    const binDir = makeTempDir("lp-fake-bins-");
    const workrexBin = writeFakeNativeBinary(join(binDir, "workrex"));
    const laneEntryPath = join(binDir, "lane.mjs");
    writeFileSync(laneEntryPath, "// fake lane\n");

    const { adapter: rex, state: rexState } = createFakeRex();
    const calls = [];

    const cases = [
      {
        name: "reap-force",
        command: "reap-agents",
        setup: [],
        argv: ["reap-agents", "--force"],
        compare: ["exit", "stdout"],
      },
      {
        name: "reap-short-f",
        command: "reap-agents",
        setup: [],
        argv: ["reap-agents", "-f"],
        compare: ["exit"],
      },
      {
        name: "remote-gc-apply",
        command: "remote",
        setup: [],
        argv: ["remote", "gc", "build-box"],
        compare: ["exit"],
      },
      {
        name: "reap-list",
        command: "reap-agents",
        setup: [],
        argv: ["reap-agents"],
        compare: ["exit", "stdout"],
      },
      {
        name: "remote-gc-dry",
        command: "remote",
        setup: [],
        argv: ["remote", "gc", "--dry-run", "build-box"],
        compare: ["exit", "stdout"],
      },
      {
        name: "host-case",
        command: "add",
        setup: [],
        argv: ["add", "--remote", "{host}", "{prefix}-h"],
        compare: ["exit"],
      },
    ];

    const res = await runParity({
      cases,
      prefix: "smoke",
      workrexPath: workrexBin,
      laneEntry: { path: laneEntryPath, exists: true },
      rex,
      sourceEnv: {
        HOME: "/home/tester",
        USER: "tester",
        PATH: "/usr/bin",
        WORKREX_STATUS_FILE: "/real/status",
        REX_SESSION: "session:caller",
        REX_BLOCK: "block:caller",
      },
      execTool: (inv) => {
        calls.push(inv);
        return { code: 0, stdout: `ok ${inv.argv.join(" ")}\n`, stderr: "" };
      },
    });

    expect(res.exitCode).toBe(0);
    expect(res.runPrefix).toMatch(/^smoke-[0-9a-f]{8}$/);

    const workrexCalls = calls.filter((c) => c.tool === "workrex");
    expect(workrexCalls.map((c) => c.argv)).toEqual([
      ["reap-agents"],
      ["remote", "gc", "--dry-run", "build-box"],
    ]);

    const laneCalls = calls.filter((c) => c.tool === "lane");
    expect(laneCalls.length).toBe(5);

    for (const call of calls) {
      expect(call.stdin).toBe("ignore");
      for (const k of Object.keys(call.env)) {
        expect(TOOL_ENV_ALLOWLIST.has(k)).toBe(true);
        expect(k.startsWith("WORKREX_")).toBe(false);
      }
      expect(call.env.REX_SESSION).not.toBe("session:caller");
      expect(call.env.REX_BLOCK).not.toBe("block:caller");
    }

    expect(rexState.createdPanes.length).toBe(calls.length);
    expect(rexState.cleanedUp.length).toBe(calls.length);
    expect(rexState.cleanedUp[0].prefix).toBe(res.runPrefix);

    expect(res.lines[0]).toStartWith("lane only reap-force");
    expect(res.lines[1]).toStartWith("lane only reap-short-f");
    expect(res.lines[2]).toStartWith("lane only remote-gc-apply");
    expect(res.lines[3]).toBe("same reap-list");
    expect(res.lines[4]).toBe("same remote-gc-dry");
    expect(res.lines[5]).toStartWith("skip host-case");
  });

  test("round-trips --only workrex --write-baseline and --baseline, and flags differences", async () => {
    const dir = makeTempDir("lp-baseline-");
    const workrexBin = writeFakeNativeBinary(join(dir, "workrex"));
    const laneEntryPath = join(dir, "lane.mjs");
    writeFileSync(laneEntryPath, "// fake lane\n");
    const baselineFile = join(dir, "baseline.json");

    const cases = [
      {
        name: "list-json",
        command: "list",
        setup: [],
        argv: ["list", "--json", "{prefix}-a"],
        compare: ["exit", "json", "worktrees", "branches", "files", "session"],
      },
    ];

    const rex1 = createFakeRex();
    const writeRes = await runParity({
      cases,
      only: "workrex",
      writeBaseline: baselineFile,
      workrexPath: workrexBin,
      laneEntry: { path: laneEntryPath, exists: true },
      rex: rex1.adapter,
      sourceEnv: { HOME: "/home/tester", PATH: "/usr/bin" },
      execTool: ({ argv, cwd, env }) => {
        const handle = argv[2];
        const wtPath = join(cwd, "..", "w", handle);
        const wtRes = spawnSync("git", ["-C", cwd, "worktree", "add", "-b", handle, wtPath], {
          env: { PATH: env.PATH, HOME: env.HOME, TMPDIR: env.TMPDIR, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
          stdio: "ignore",
        });
        expect(wtRes.status).toBe(0);
        writeFileSync(join(wtPath, "note.txt"), `created ${handle}\n`, "utf8");
        rex1.state.extraWindows.push({ label: handle, blockCount: 1 });
        return {
          code: 0,
          stdout: JSON.stringify([{ handle, branch: handle, worktree: wtPath, createdAt: "2026-12-08T01:02:03Z" }]),
          stderr: "",
        };
      },
    });
    expect(writeRes.exitCode).toBe(0);
    expect(existsSync(baselineFile)).toBe(true);
    const saved = JSON.parse(readFileSync(baselineFile, "utf8"));
    expect(saved.version).toBe(1);
    expect(saved.cases["list-json"].json[0].handle).toBe("<PREFIX>-a");
    expect(saved.cases["list-json"].json[0].createdAt).toBe("<TIMESTAMP>");

    const rex2 = createFakeRex();
    const matchRes = await runParity({
      cases,
      baseline: baselineFile,
      laneEntry: { path: laneEntryPath, exists: true },
      rex: rex2.adapter,
      sourceEnv: { HOME: "/home/tester", PATH: "/usr/bin" },
      execTool: ({ argv, cwd, env }) => {
        const handle = argv[2];
        const wtPath = join(cwd, "..", "w", handle);
        const wtRes = spawnSync("git", ["-C", cwd, "worktree", "add", "-b", handle, wtPath], {
          env: { PATH: env.PATH, HOME: env.HOME, TMPDIR: env.TMPDIR, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
          stdio: "ignore",
        });
        expect(wtRes.status).toBe(0);
        writeFileSync(join(wtPath, "note.txt"), `created ${handle}\n`, "utf8");
        rex2.state.extraWindows.push({ label: handle, blockCount: 1 });
        return {
          code: 0,
          stdout: JSON.stringify([{ handle, branch: handle, worktree: wtPath, createdAt: "2026-12-08T09:08:07Z" }]),
          stderr: "",
        };
      },
    });
    expect(matchRes.exitCode).toBe(0);
    expect(matchRes.lines).toEqual(["same list-json"]);

    const rex3 = createFakeRex();
    const diffRes = await runParity({
      cases,
      baseline: baselineFile,
      laneEntry: { path: laneEntryPath, exists: true },
      rex: rex3.adapter,
      sourceEnv: { HOME: "/home/tester", PATH: "/usr/bin" },
      execTool: ({ argv, cwd, env }) => {
        const handle = argv[2];
        const wtPath = join(cwd, "..", "w", handle);
        const wtRes = spawnSync("git", ["-C", cwd, "worktree", "add", "-b", handle, wtPath], {
          env: { PATH: env.PATH, HOME: env.HOME, TMPDIR: env.TMPDIR, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
          stdio: "ignore",
        });
        expect(wtRes.status).toBe(0);
        return {
          code: 0,
          stdout: JSON.stringify([{ handle, branch: handle, worktree: wtPath, extra: true }]),
          stderr: "",
        };
      },
    });
    expect(diffRes.exitCode).toBe(1);
    expect(diffRes.results[0].status).toBe("differs");
    expect(diffRes.results[0].firstDiff.fact).toBe("json");
  });

  test("reports missing when lane is absent or returns 70 (argv or setup) and respects --strict", async () => {
    const dir = makeTempDir("lp-missing-");
    const workrexBin = writeFakeNativeBinary(join(dir, "workrex"));
    const laneEntryPath = join(dir, "lane.mjs");
    writeFileSync(laneEntryPath, "// fake lane\n");

    const simpleCases = [
      { name: "absent-case", command: "list", setup: [], argv: ["list"], compare: ["exit"] },
    ];

    const absentOk = await runParity({
      cases: simpleCases,
      laneEntry: { path: join(dir, "missing-lane.mjs"), exists: false },
      sourceEnv: { HOME: "/home/tester", PATH: "/usr/bin" },
    });
    expect(absentOk.exitCode).toBe(0);
    expect(absentOk.lines[0]).toStartWith("missing absent-case");

    const absentStrict = await runParity({
      cases: simpleCases,
      strict: true,
      laneEntry: { path: join(dir, "missing-lane.mjs"), exists: false },
      sourceEnv: { HOME: "/home/tester", PATH: "/usr/bin" },
    });
    expect(absentStrict.exitCode).toBe(1);

    const exit70Cases = [
      { name: "main-70", command: "list", setup: [], argv: ["list"], compare: ["exit"] },
      {
        name: "setup-70",
        command: "status",
        setup: [["{tool}", "add", "{prefix}-a"]],
        argv: ["status"],
        compare: ["exit"],
      },
    ];
    const rex = createFakeRex();
    const res70 = await runParity({
      cases: exit70Cases,
      strict: true,
      workrexPath: workrexBin,
      laneEntry: { path: laneEntryPath, exists: true },
      rex: rex.adapter,
      sourceEnv: { HOME: "/home/tester", PATH: "/usr/bin" },
      execTool: ({ tool }) => {
        if (tool === "lane") return { code: 70, stdout: "not implemented\n", stderr: "" };
        return { code: 0, stdout: "ok\n", stderr: "" };
      },
    });
    expect(res70.exitCode).toBe(1);
    expect(res70.results.map((r) => r.status)).toEqual(["missing", "missing"]);
  });

  test("expectedDifference exits 0 and leakage throws ParityLeakError while still cleaning up", async () => {
    const dir = makeTempDir("lp-exp-leak-");
    const workrexBin = writeFakeNativeBinary(join(dir, "workrex"));
    const laneEntryPath = join(dir, "lane.mjs");
    writeFileSync(laneEntryPath, "// fake lane\n");

    const expRex = createFakeRex();
    const expRes = await runParity({
      cases: [
        {
          name: "known-bug",
          command: "status",
          setup: [],
          argv: ["status"],
          compare: ["exit", "stdout"],
          expectedDifference: "workrex prints trailing space",
        },
      ],
      workrexPath: workrexBin,
      laneEntry: { path: laneEntryPath, exists: true },
      rex: expRex.adapter,
      sourceEnv: { HOME: "/home/tester", PATH: "/usr/bin" },
      execTool: ({ tool }) => ({
        code: 0,
        stdout: tool === "workrex" ? "clean \n" : "clean\n",
        stderr: "",
      }),
    });
    expect(expRes.exitCode).toBe(0);
    expect(expRes.results[0].status).toBe("expected-difference");

    const leakRex = createFakeRex();
    let observedRunRoot = null;
    await expect(
      runParity({
        cases: [{ name: "leak-case", command: "list", setup: [], argv: ["list", "--json"], compare: ["json"] }],
        workrexPath: workrexBin,
        laneEntry: { path: laneEntryPath, exists: true },
        rex: leakRex.adapter,
        sourceEnv: { HOME: "/home/tester", PATH: "/usr/bin" },
        execTool: ({ env }) => {
          observedRunRoot = join(env.TMPDIR, "..", "..");
          return {
            code: 0,
            stdout: JSON.stringify([{ handle: "real-unprefixed-lane", branch: "real-branch" }]),
            stderr: "",
          };
        },
      }),
    ).rejects.toThrow(ParityLeakError);

    expect(leakRex.state.cleanedUp.length).toBe(1);
    expect(existsSync(observedRunRoot)).toBe(false);
  });

  test("executes closed setup steps (write, commit, branch, checkout, {tool}), defaults prefix to lp-<hex>, and supports --filter", async () => {
    const dir = makeTempDir("lp-setup-filter-");
    const workrexBin = writeFakeNativeBinary(join(dir, "workrex"));
    const laneEntryPath = join(dir, "lane.mjs");
    writeFileSync(laneEntryPath, "// fake lane\n");

    const rex = createFakeRex();
    const seenInvocations = [];
    let observedNote = null;
    const cases = [
      {
        name: "with-setup",
        command: "status",
        setup: [
          ["write", "notes/hello.txt", "hi {prefix}\n"],
          ["commit", "setup commit"],
          ["branch", "{prefix}-side"],
          ["checkout", "{prefix}-side"],
          ["checkout", "main"],
          ["{tool}", "init"],
        ],
        argv: ["status", "{prefix}-a"],
        compare: ["exit", "stdout", "branches"],
      },
      {
        name: "filtered-out",
        command: "list",
        setup: [],
        argv: ["list"],
        compare: ["exit"],
      },
    ];

    const res = await runParity({
      cases,
      filter: "with-setup",
      workrexPath: workrexBin,
      laneEntry: { path: laneEntryPath, exists: true },
      rex: rex.adapter,
      sourceEnv: { HOME: "/home/tester", PATH: "/usr/bin" },
      execTool: ({ tool, argv, cwd }) => {
        seenInvocations.push({ tool, argv });
        observedNote = readFileSync(join(cwd, "notes", "hello.txt"), "utf8");
        return { code: 0, stdout: `${argv.join(" ")}\n`, stderr: "" };
      },
    });

    expect(res.exitCode).toBe(0);
    expect(res.runPrefix).toMatch(/^lp-[0-9a-f]{8}$/);
    expect(observedNote).toBe(`hi ${res.runPrefix}\n`);
    expect(res.results.map((r) => r.name)).toEqual(["with-setup"]);
    expect(seenInvocations).toEqual([
      { tool: "lane", argv: ["init"] },
      { tool: "lane", argv: ["status", `${res.runPrefix}-a`] },
      { tool: "workrex", argv: ["init"] },
      { tool: "workrex", argv: ["status", `${res.runPrefix}-a`] },
    ]);
  });

  test("round 2 regressions: setup isolation, session isolation, symlinks, setup failure, leakage, branch tips, and baseline order", async () => {
    const dir = makeTempDir("lp-r2-");
    const workrexBin = writeFakeNativeBinary(join(dir, "workrex-fixture"));
    const laneEntryPath = join(dir, "lane.mjs");
    writeFileSync(laneEntryPath, "// fake lane\n");

    const fakeBinDir = join(dir, "fake-bin");
    mkdirSync(fakeBinDir);
    const workrexLog = join(dir, "wx.log");
    writeWrapperScript(join(fakeBinDir, "workrex"), `#!/bin/sh\necho LEAK >> "${workrexLog}"\n`);

    const makeStatefulRex = () => {
      const windowsBySession = new Map();
      let seq = 0;
      return {
        windowsBySession,
        adapter: {
          createSession(label) {
            const sessionId = `session:00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;
            windowsBySession.set(sessionId, [{ label: "init", blockCount: 1 }]);
            return { sessionId, label, initWindowId: "w", initBlockId: "b" };
          },
          createCasePane(sessionId, label) {
            const blockId = `block:00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;
            windowsBySession.get(sessionId).push({ label, blockCount: 1 });
            return { sessionId, windowId: `w-${seq}`, blockId };
          },
          collectSessions(callerSessionId, prefix) {
            return (windowsBySession.get(callerSessionId) ?? [])
              .filter((w) => w.label !== "init" && !w.label.startsWith("case-") && w.label.includes(prefix))
              .map((w) => ({ kind: "window", label: w.label, windowCount: 1, blockCount: w.blockCount }));
          },
          cleanup(callerSessionId) {
            windowsBySession.delete(callerSessionId);
          },
        },
      };
    };

    const aliasRex = makeStatefulRex();
    await expect(
      runParity({
        cases: [{ name: "alias-setup", command: "list", setup: [[workrexBin, "list"]], argv: ["list"], compare: ["exit"] }],
        only: "workrex",
        workrexPath: workrexBin,
        laneEntry: { path: laneEntryPath, exists: true },
        rex: aliasRex.adapter,
        sourceEnv: { HOME: dir, PATH: `${fakeBinDir}:/usr/bin:/bin` },
        execTool: () => ({ code: 0, stdout: "", stderr: "" }),
      }),
    ).rejects.toThrow(ParityRefusalError);

    await expect(
      runParity({
        cases: [
          {
            name: "sh-split",
            command: "list",
            setup: [["sh", "-c", "w=work; ${w}rex list"]],
            argv: ["list"],
            compare: ["exit"],
          },
        ],
        only: "workrex",
        workrexPath: workrexBin,
        laneEntry: { path: laneEntryPath, exists: true },
        rex: makeStatefulRex().adapter,
        sourceEnv: { HOME: dir, PATH: `${fakeBinDir}:/usr/bin:/bin` },
        execTool: () => ({ code: 0, stdout: "", stderr: "" }),
      }),
    ).rejects.toThrow(ParityRefusalError);
    expect(existsSync(workrexLog)).toBe(false);

    const sameSessionRex = makeStatefulRex();
    const sameSessionRes = await runParity({
      cases: [
        { name: "add-a", command: "add", setup: [], argv: ["add", "{prefix}-a"], compare: ["exit", "session"] },
        { name: "add-b", command: "add", setup: [], argv: ["add", "{prefix}-b"], compare: ["exit", "session"] },
      ],
      workrexPath: workrexBin,
      laneEntry: { path: laneEntryPath, exists: true },
      rex: sameSessionRex.adapter,
      sourceEnv: { HOME: dir, PATH: "/usr/bin:/bin" },
      execTool: ({ argv, env }) => {
        sameSessionRex.windowsBySession.get(env.REX_SESSION).push({ label: argv[1], blockCount: 1 });
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    expect(sameSessionRes.exitCode).toBe(0);
    expect(sameSessionRes.lines).toEqual(["same add-a", "same add-b"]);
    expect(sameSessionRex.windowsBySession.size).toBe(0);

    const diffSessionRex = makeStatefulRex();
    const diffSessionRes = await runParity({
      cases: [{ name: "one-side-win", command: "add", setup: [], argv: ["add", "{prefix}-w"], compare: ["exit", "session"] }],
      workrexPath: workrexBin,
      laneEntry: { path: laneEntryPath, exists: true },
      rex: diffSessionRex.adapter,
      sourceEnv: { HOME: dir, PATH: "/usr/bin:/bin" },
      execTool: ({ tool, argv, env }) => {
        if (tool === "lane") {
          diffSessionRex.windowsBySession.get(env.REX_SESSION).push({ label: argv[1], blockCount: 1 });
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    expect(diffSessionRes.exitCode).toBe(1);
    expect(diffSessionRes.lines[0]).toContain("differs one-side-win (session:");

    const symlinkRes = await runParity({
      cases: [{ name: "symlink-case", command: "sync-files", setup: [], argv: ["sync-files"], compare: ["exit", "files"] }],
      workrexPath: workrexBin,
      laneEntry: { path: laneEntryPath, exists: true },
      rex: makeStatefulRex().adapter,
      sourceEnv: { HOME: dir, PATH: "/usr/bin:/bin" },
      execTool: ({ tool, cwd }) => {
        if (tool === "workrex") symlinkSync("README.md", join(cwd, "link.md"));
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    expect(symlinkRes.exitCode).toBe(1);
    expect(symlinkRes.lines[0]).toContain("differs symlink-case (files:");

    const uuidFileRes = await runParity({
      cases: [{ name: "uuid-file", command: "sync-files", setup: [], argv: ["sync-files"], compare: ["exit", "files"] }],
      workrexPath: workrexBin,
      laneEntry: { path: laneEntryPath, exists: true },
      rex: makeStatefulRex().adapter,
      sourceEnv: { HOME: dir, PATH: "/usr/bin:/bin" },
      execTool: ({ tool, cwd }) => {
        const id = tool === "workrex" ? "10000000-0000-4000-8000-000000000001" : "10000000-0000-4000-8000-000000000002";
        writeFileSync(join(cwd, "id.txt"), `${id}\n`);
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    expect(uuidFileRes.exitCode).toBe(1);
    expect(uuidFileRes.lines[0]).toContain("differs uuid-file (files:");

    const setupFailRes = await runParity({
      cases: [
        { name: "remove-a", command: "remove", setup: [["{tool}", "add", "{prefix}-a"]], argv: ["remove", "{prefix}-a"], compare: ["exit"] },
        { name: "list-b", command: "list", setup: [], argv: ["list"], compare: ["exit"] },
      ],
      workrexPath: workrexBin,
      laneEntry: { path: laneEntryPath, exists: true },
      rex: makeStatefulRex().adapter,
      sourceEnv: { HOME: dir, PATH: "/usr/bin:/bin" },
      execTool: ({ tool, argv }) => {
        if (tool === "lane" && argv[0] === "add") return { code: 1, stdout: "", stderr: "boom" };
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    expect(setupFailRes.exitCode).toBe(1);
    expect(setupFailRes.lines).toHaveLength(2);
    expect(setupFailRes.lines[0]).toContain("differs remove-a (setup:");
    expect(setupFailRes.lines[1]).toBe("same list-b");

    const branchTipRes = await runParity({
      cases: [{ name: "branch-tip", command: "rebase", setup: [], argv: ["rebase"], compare: ["exit", "branches"] }],
      workrexPath: workrexBin,
      laneEntry: { path: laneEntryPath, exists: true },
      rex: makeStatefulRex().adapter,
      sourceEnv: { HOME: dir, PATH: "/usr/bin:/bin" },
      execTool: ({ tool, cwd, env }) => {
        if (tool === "workrex") {
          spawnSync("git", ["commit", "--allow-empty", "-m", "extra"], { cwd, env, encoding: "utf8" });
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    expect(branchTipRes.exitCode).toBe(1);
    expect(branchTipRes.lines[0]).toContain("differs branch-tip (branches:");

    const handmadeRes = await runParity({
      cases: [
        {
          name: "handmade-wt",
          command: "path",
          setup: [["branch", "{prefix}-x"]],
          argv: ["path", "{prefix}-x"],
          compare: ["exit", "worktrees"],
        },
      ],
      only: "workrex",
      workrexPath: workrexBin,
      laneEntry: { path: laneEntryPath, exists: false },
      rex: makeStatefulRex().adapter,
      sourceEnv: { HOME: dir, PATH: "/usr/bin:/bin" },
      execTool: ({ cwd, argv, env }) => {
        const handle = argv[1];
        const wtPath = join(cwd, "..", handle);
        spawnSync("git", ["-C", cwd, "worktree", "add", "-q", wtPath, handle], {
          env: { PATH: env.PATH, HOME: env.HOME, TMPDIR: env.TMPDIR, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
          stdio: "ignore",
        });
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    expect(handmadeRes.exitCode).toBe(0);

    expect(() =>
      detectLeakage(
        { json: [{ handle: "main", path: "/unrelated/repo", is_main: true }] },
        { prefix: "lp-1", repoDir: "/tmp/run/r", worktreeDir: "/tmp/run/w" },
      ),
    ).toThrow(ParityLeakError);
    expect(() =>
      detectLeakage(
        { stdout: "PROJECT BRANCH PATH\nproj main /unrelated/repo\n" },
        { prefix: "lp-1", repoDir: "/tmp/run/r", worktreeDir: "/tmp/run/w" },
      ),
    ).toThrow(ParityLeakError);

    const emptyBaseline = join(dir, "empty-baseline.json");
    writeFileSync(emptyBaseline, JSON.stringify({ version: 1, cases: {} }));
    const missingOrderRes = await runParity({
      cases: [{ name: "uncaptured", command: "list", setup: [], argv: ["list"], compare: ["exit"] }],
      baseline: emptyBaseline,
      laneEntry: { path: join(dir, "absent.mjs"), exists: false },
      rex: makeStatefulRex().adapter,
      sourceEnv: { HOME: dir, PATH: "/usr/bin:/bin" },
    });
    expect(missingOrderRes.exitCode).toBe(0);
    expect(missingOrderRes.lines[0]).toStartWith("missing uncaptured");

    const cfgDir = join(dir, "cfg-dir-check");
    const runDirs = {
      config: join(cfgDir, "c"),
      state: join(cfgDir, "s"),
      cache: join(cfgDir, "k"),
      claude: join(cfgDir, "cl"),
      codex: join(cfgDir, "cx"),
      grok: join(cfgDir, "gr"),
      pi: join(cfgDir, "pi"),
      tmp: join(cfgDir, "t"),
    };
    const repoDir = join(cfgDir, "r");
    for (const d of [...Object.values(runDirs), repoDir]) mkdirSync(d, { recursive: true });
    const built = buildToolConfigs({ xdgConfigHome: runDirs.config, stubPath: STUB_PATH, nodePath: process.execPath, worktreeDir: join(cfgDir, "w") });
    unlinkSync(built.workrexConfig);
    mkdirSync(built.workrexConfig);
    const sockDir = join(cfgDir, "sock");
    mkdirSync(sockDir, { recursive: true });
    const guardServer = `unix://${join(sockDir, "s.sock")}`;
    const guardEnv = buildToolEnv({ runDirs, sourceEnv: { HOME: dir, PATH: "/usr/bin" }, rexServer: guardServer, rexSession: "s1", rexBlock: "b1" });
    expect(() =>
      assertLaunchGuard({
        tool: "workrex",
        binaryPath: workrexBin,
        argv: ["list"],
        cwd: repoDir,
        env: guardEnv,
        runCtx: {
          runRoot: cfgDir,
          repoDir,
          ownedDirs: [...Object.values(runDirs), repoDir],
          rexServer: guardServer,
          socketDir: sockDir,
          isRexServerRunning: () => true,
          activeRexSession: "s1",
          activeRexBlock: "b1",
        },
      }),
    ).toThrow(ParityRefusalError);
  });
});

describe("isolated Rex server child process, startup pane check, N5 real child env/stdin/git, and N6 timeout", () => {
  test("startRexServer/stopRexServer run isolated server env, isolate login shell, escalate SIGTERM->SIGKILL, and never call rex server stop", async () => {
    const dir = makeTempDir("lp-fake-rex-srv-");
    const serverRecordPath = join(dir, "server-record.json");
    const loginReportPath = join(dir, "login-shell.env");
    const forbiddenStopMarker = join(dir, "forbidden-stop.txt");
    const ignoreTermFlag = join(dir, "ignore-term.flag");

    const fakeRexPath = join(dir, "fake-rex");
    writeWrapperScript(
      fakeRexPath,
      `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const args = process.argv.slice(2);
if (args[0] === "server" && args[1] === "stop") {
  fs.writeFileSync(${JSON.stringify(forbiddenStopMarker)}, "CALLED\\n");
  process.exit(0);
}
if (args[0] === "server" && args[1] === "run") {
  const listenIdx = args.indexOf("--listen");
  const listenAddr = listenIdx !== -1 ? args[listenIdx + 1] : "";
  const sockPath = listenAddr.replace(/^unix:\\/\\//, "");
  fs.writeFileSync(
    ${JSON.stringify(serverRecordPath)},
    JSON.stringify({ argv: args, env: process.env, pid: process.pid }),
  );
  const sh = spawnSync(
    "/bin/sh",
    [
      "-l",
      "-c",
      'printf "HOME=%s\\nXDG_CONFIG_HOME=%s\\nXDG_STATE_HOME=%s\\nXDG_CACHE_HOME=%s\\nREX_SERVER=%s\\nWORKREX=%s\\nLANE=%s\\n" "$HOME" "$XDG_CONFIG_HOME" "$XDG_STATE_HOME" "$XDG_CACHE_HOME" "$REX_SERVER" "$(command -v workrex 2>/dev/null || true)" "$(command -v lane 2>/dev/null || true)"',
    ],
    { env: process.env, encoding: "utf8" },
  );
  fs.writeFileSync(${JSON.stringify(loginReportPath)}, sh.stdout || "");
  fs.writeFileSync(sockPath, "ready\\n");

  if (fs.existsSync(${JSON.stringify(ignoreTermFlag)})) {
    process.on("SIGTERM", () => {});
  } else {
    process.on("SIGTERM", () => process.exit(0));
  }
  setInterval(() => {}, 1000);
  return;
}
if (args.includes("whoami")) {
  const sIdx = args.indexOf("-S");
  const addr = sIdx !== -1 ? args[sIdx + 1] : "";
  const sockPath = addr.replace(/^unix:\\/\\//, "");
  if (args.includes("--autostart=false") && fs.existsSync(sockPath)) {
    process.stdout.write(JSON.stringify({ endpoint: addr }));
    process.exit(0);
  }
  process.exit(1);
}
process.exit(1);
`,
    );

    const makeServerDirs = (tag) => ({
      home: join(dir, tag, "home"),
      config: join(dir, tag, "config"),
      state: join(dir, tag, "state"),
      cache: join(dir, tag, "cache"),
      claude: join(dir, tag, "claude"),
      codex: join(dir, tag, "codex"),
      grok: join(dir, tag, "grok"),
      pi: join(dir, tag, "pi"),
      tmp: join(dir, tag, "tmp"),
    });

    // Run 1: clean SIGTERM stop
    const dirs1 = makeServerDirs("s1");
    const handle1 = await startRexServer({
      rexBin: fakeRexPath,
      serverDirs: dirs1,
      sourceEnv: {
        HOME: "/home/operator",
        USER: "operator",
        SHELL: "/bin/sh",
        PATH: "/opt/evil/bin:/usr/bin:/bin",
        SSH_AUTH_SOCK: "/tmp/ssh.sock",
        GH_TOKEN: "ghp_secret",
        REX_SESSION: "session:caller",
        REX_BLOCK: "block:caller",
        WORKREX_STATUS_FILE: "/tmp/wx",
      },
      readyTimeoutMs: 5000,
    });
    tempDirs.push(handle1.socketDir);

    try {
      expect(handle1.isAlive()).toBe(true);
      expect(isPidAlive(handle1.pid)).toBe(true);
      const rec = JSON.parse(readFileSync(serverRecordPath, "utf8"));
      expect(rec.argv).toEqual([
        "server",
        "run",
        "--listen",
        handle1.address,
        "--state-dir",
        handle1.stateDir,
        "--restore=false",
        "--config",
        handle1.emptyConfigPath,
      ]);
      for (const k of Object.keys(rec.env)) {
        expect(REX_SERVER_ENV_ALLOWLIST.has(k)).toBe(true);
        expect(k.startsWith("WORKREX_")).toBe(false);
      }
      expect(rec.env.HOME).toBe(dirs1.home);
      expect(rec.env.XDG_CONFIG_HOME).toBe(dirs1.config);
      expect(rec.env.XDG_STATE_HOME).toBe(dirs1.state);
      expect(rec.env.XDG_CACHE_HOME).toBe(dirs1.cache);
      expect(rec.env.CLAUDE_CONFIG_DIR).toBe(dirs1.claude);
      expect(rec.env.TMPDIR).toBe(dirs1.tmp);
      expect(rec.env.REX_SERVER).toBe(handle1.address);
      expect(rec.env.GIT_CONFIG_NOSYSTEM).toBe("1");
      expect(rec.env.GIT_CONFIG_GLOBAL).toBe(join(dirs1.config, "gitconfig"));
      const srvGitCfg = readFileSync(rec.env.GIT_CONFIG_GLOBAL, "utf8");
      expect(srvGitCfg).toContain("name = Parity Test");
      expect(srvGitCfg).not.toContain("credential");
      expect(rec.env.SSH_AUTH_SOCK).toBeUndefined();
      expect(rec.env.GH_TOKEN).toBeUndefined();
      expect(rec.env.REX_SESSION).toBeUndefined();
      expect(rec.env.REX_BLOCK).toBeUndefined();
      expect(rec.env.USER).toBeUndefined();
      expect(rec.env.PATH).not.toContain("/opt/evil/bin");

      const loginRaw = readFileSync(loginReportPath, "utf8");
      const loginReport = {};
      for (const line of loginRaw.split(/\r?\n/)) {
        const idx = line.indexOf("=");
        if (idx !== -1) loginReport[line.slice(0, idx)] = line.slice(idx + 1);
      }
      expect(() => assertPaneIsolationReport(loginReport, handle1.env)).not.toThrow();
      expect(loginReport.WORKREX).toBe("");
      expect(loginReport.LANE).toBe("");
    } finally {
      await handle1.stop();
    }
    expect(handle1.isAlive()).toBe(false);
    expect(isPidAlive(handle1.pid)).toBe(false);
    expect(existsSync(forbiddenStopMarker)).toBe(false);

    // Run 2: child ignores SIGTERM -> stopRexServer escalates to SIGKILL
    writeFileSync(ignoreTermFlag, "1\n");
    const dirs2 = makeServerDirs("s2");
    const handle2 = await startRexServer({
      rexBin: fakeRexPath,
      serverDirs: dirs2,
      sourceEnv: { SHELL: "/bin/sh" },
      readyTimeoutMs: 5000,
    });
    tempDirs.push(handle2.socketDir);

    await stopRexServer(handle2, { sigtermTimeoutMs: 200, sigkillTimeoutMs: 2000 });
    expect(handle2.isAlive()).toBe(false);
    expect(isPidAlive(handle2.pid)).toBe(false);
    expect(existsSync(forbiddenStopMarker)).toBe(false);
  });

  const realRexOptIn = process.env.LANE_PARITY_REAL_REX === "1";
  const realRexBin = realRexOptIn ? resolveRexBinary({ sourceEnv: process.env }) : null;
  test.skipIf(!realRexOptIn || !realRexBin)(
    "real isolated Rex server pane login shell receives run HOME/XDG/REX_SERVER and finds no workrex or lane",
    async () => {
      const root = makeTempDir("lp-real-rex-");
      const serverDirs = {
        home: join(root, "home"),
        config: join(root, "config"),
        state: join(root, "state"),
        cache: join(root, "cache"),
        claude: join(root, "claude"),
        codex: join(root, "codex"),
        grok: join(root, "grok"),
        pi: join(root, "pi"),
        tmp: join(root, "tmp"),
      };

      const handle = await startRexServer({
        rexBin: realRexBin,
        serverDirs,
        sourceEnv: process.env,
        readyTimeoutMs: 15_000,
      });

      const sockDir = handle.socketDir;
      const pid = handle.pid;
      try {
        expect(handle.isAlive()).toBe(true);
        expect(Buffer.byteLength(handle.socketPath)).toBeLessThan(104);

        const adapter = createRexAdapter({
          rexBin: realRexBin,
          server: handle.address,
          socketDir: handle.socketDir,
          serverEnv: handle.env,
        });

        const report = await verifyRexPaneIsolation({
          rexAdapter: adapter,
          serverEnv: handle.env,
          probeDir: join(root, "probe"),
          prefix: "lp-real-pane",
          timeoutMs: 10_000,
        });

        expect(report.WORKREX).toBe("");
        expect(report.LANE).toBe("");
        expect(report.REX_SERVER).toBe(handle.address);
        expect(report.GIT_CONFIG_NOSYSTEM).toBe("1");
        expect(report.GIT_CONFIG_GLOBAL).toBe(handle.env.GIT_CONFIG_GLOBAL);
        const realSrvGit = readFileSync(handle.env.GIT_CONFIG_GLOBAL, "utf8");
        expect(realSrvGit).toContain("name = Parity Test");
        expect(realSrvGit).not.toContain("credential");
      } finally {
        await handle.stop();
        rmSync(sockDir, { recursive: true, force: true });
      }

      expect(handle.isAlive()).toBe(false);
      expect(isPidAlive(pid)).toBe(false);
      expect(existsSync(sockDir)).toBe(false);
    },
  );

  test("runParity refuses startup when pane isolation check fails and cleans up server and dirs", async () => {
    const dir = makeTempDir("lp-startup-probe-");
    const laneEntryPath = join(dir, "lane.mjs");
    writeFileSync(laneEntryPath, "// fake\n");
    const baselineFile = join(dir, "base.json");
    writeFileSync(baselineFile, JSON.stringify({ version: 1, cases: { "list-1": { exit: 0 } } }));

    const badReports = [
      { WORKREX: "/usr/bin/workrex", LANE: "" },
      { WORKREX: "", LANE: "/usr/bin/lane" },
      { HOME: "/home/operator", WORKREX: "", LANE: "" },
      { XDG_CONFIG_HOME: "/home/operator/.config", WORKREX: "", LANE: "" },
      { GIT_CONFIG_GLOBAL: "/home/operator/.gitconfig", WORKREX: "", LANE: "" },
      { GIT_CONFIG_NOSYSTEM: "0", WORKREX: "", LANE: "" },
    ];

    for (const bad of badReports) {
      let stopped = false;
      let capturedSockDir = null;
      let toolCalls = 0;
      const rex = createFakeRex();

      await expect(
        runParity({
          cases: [{ name: "list-1", command: "list", setup: [], argv: ["list"], compare: ["exit"] }],
          baseline: baselineFile,
          laneEntry: { path: laneEntryPath, exists: true },
          rex: rex.adapter,
          startRexServer: async ({ serverDirs, socketInfo }) => {
            capturedSockDir = socketInfo.socketDir;
            const address = socketInfo.address;
            const env = buildRexServerEnv({ serverDirs, rexServer: address });
            return {
              address,
              socketDir: capturedSockDir,
              env,
              isAlive: () => !stopped,
              async stop() {
                stopped = true;
              },
            };
          },
          verifyPaneIsolation: async ({ serverEnv }) => ({
            HOME: serverEnv.HOME,
            XDG_CONFIG_HOME: serverEnv.XDG_CONFIG_HOME,
            XDG_STATE_HOME: serverEnv.XDG_STATE_HOME,
            XDG_CACHE_HOME: serverEnv.XDG_CACHE_HOME,
            REX_SERVER: serverEnv.REX_SERVER,
            WORKREX: "",
            LANE: "",
            ...bad,
          }),
          execTool: () => {
            toolCalls += 1;
            return { code: 0, stdout: "", stderr: "" };
          },
        }),
      ).rejects.toThrow(ParityRefusalError);

      expect(toolCalls).toBe(0);
      expect(stopped).toBe(true);
      expect(existsSync(capturedSockDir)).toBe(false);
    }

    // Passing startup pane isolation check lets runParity execute normally
    let okStopped = false;
    let okSockDir = null;
    const okRes = await runParity({
      cases: [{ name: "list-1", command: "list", setup: [], argv: ["list"], compare: ["exit"] }],
      baseline: baselineFile,
      laneEntry: { path: laneEntryPath, exists: true },
      rex: createFakeRex().adapter,
      startRexServer: async ({ serverDirs, socketInfo }) => {
        okSockDir = socketInfo.socketDir;
        const address = socketInfo.address;
        const env = buildRexServerEnv({ serverDirs, rexServer: address });
        return {
          address,
          socketDir: okSockDir,
          env,
          isAlive: () => !okStopped,
          async stop() {
            okStopped = true;
          },
        };
      },
      verifyPaneIsolation: async ({ serverEnv }) => ({
        HOME: serverEnv.HOME,
        XDG_CONFIG_HOME: serverEnv.XDG_CONFIG_HOME,
        XDG_STATE_HOME: serverEnv.XDG_STATE_HOME,
        XDG_CACHE_HOME: serverEnv.XDG_CACHE_HOME,
        REX_SERVER: serverEnv.REX_SERVER,
        WORKREX: "",
        LANE: "",
      }),
      execTool: () => ({ code: 0, stdout: "", stderr: "" }),
    });
    expect(okRes.exitCode).toBe(0);
    expect(okStopped).toBe(true);
    expect(existsSync(okSockDir)).toBe(false);
  });

  test("N5: real child process receives only allowlisted env, scrubbed PATH, non-TTY EOF stdin, and run git identity", async () => {
    const dir = makeTempDir("lp-n5-real-child-");
    const reportPath = join(dir, "child-report.json");
    const nodeRoot = join(dir, "wx-node-root");
    const nodeBin = join(nodeRoot, "bin");
    const wxInstalledDir = join(dir, "installed-wx");
    const laneInstalledDir = join(dir, "installed-lane");
    for (const d of [nodeBin, wxInstalledDir, laneInstalledDir]) mkdirSync(d, { recursive: true });
    writeWrapperScript(join(wxInstalledDir, "workrex"), "#!/bin/sh\nexit 0\n");
    writeWrapperScript(join(laneInstalledDir, "lane"), "#!/bin/sh\nexit 0\n");

    const laneScript = join(dir, "lane.mjs");
    writeFileSync(
      laneScript,
      `import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const stdinData = readFileSync(0, "utf8");
const gitUser = spawnSync("git", ["config", "user.name"], { encoding: "utf8" }).stdout.trim();
const gitEmail = spawnSync("git", ["config", "user.email"], { encoding: "utf8" }).stdout.trim();
const gitGpg = spawnSync("git", ["config", "commit.gpgsign"], { encoding: "utf8" }).stdout.trim();

writeFileSync(
  ${JSON.stringify(reportPath)},
  JSON.stringify({
    env: process.env,
    isTTY: Boolean(process.stdin.isTTY),
    stdinData,
    gitUser,
    gitEmail,
    gitGpg,
    cwd: process.cwd(),
  }),
);
process.stdout.write("ok\\n");
`,
      "utf8",
    );

    const baselineFile = join(dir, "baseline.json");
    writeFileSync(
      baselineFile,
      JSON.stringify({ version: 1, cases: { "n5-check": { exit: 0, stdout: "ok\n" } } }),
      "utf8",
    );

    const rex = createFakeRex();
    const res = await runParity({
      cases: [{ name: "n5-check", command: "list", setup: [], argv: ["list"], compare: ["exit", "stdout"] }],
      baseline: baselineFile,
      laneEntry: { path: laneScript, exists: true },
      nodePath: process.execPath,
      rex: rex.adapter,
      sourceEnv: {
        HOME: dir,
        USER: "tester",
        PATH: `${nodeBin}:${wxInstalledDir}:${laneInstalledDir}:/usr/bin:/bin`,
        WORKREX_NODE_ROOT: nodeRoot,
        WORKREX_STATUS_FILE: "/tmp/should-not-leak",
        SECRET_TOKEN: "top-secret-must-not-appear",
        REX_SESSION: "session:caller-must-not-leak",
        REX_BLOCK: "block:caller-must-not-leak",
      },
    });

    expect(res.exitCode).toBe(0);
    const report = JSON.parse(readFileSync(reportPath, "utf8"));

    for (const key of Object.keys(report.env)) {
      expect(TOOL_ENV_ALLOWLIST.has(key)).toBe(true);
      expect(key.startsWith("WORKREX_")).toBe(false);
    }
    expect(report.env.SECRET_TOKEN).toBeUndefined();
    expect(report.env.WORKREX_STATUS_FILE).toBeUndefined();
    expect(report.env.WORKREX_NODE_ROOT).toBeUndefined();
    expect(report.env.REX_SERVER).toStartWith("unix://");
    expect(report.env.REX_SESSION).not.toBe("session:caller-must-not-leak");
    expect(report.env.REX_BLOCK).not.toBe("block:caller-must-not-leak");
    expect(report.env.PATH).not.toContain(nodeBin);
    expect(report.env.PATH).not.toContain(wxInstalledDir);
    expect(report.env.PATH).not.toContain(laneInstalledDir);
    expect(report.env.XDG_CONFIG_HOME).toBeTruthy();
    expect(report.env.XDG_STATE_HOME).toBeTruthy();
    expect(report.env.XDG_CACHE_HOME).toBeTruthy();
    expect(report.env.CLAUDE_CONFIG_DIR).toBeTruthy();
    expect(report.env.CODEX_HOME).toBeTruthy();
    expect(report.env.PI_CODING_AGENT_DIR).toBeTruthy();
    expect(report.env.CODEX_THREAD_ID).toBeUndefined();
    expect(report.env.PI_CODING_AGENT_SESSION_DIR).toBeUndefined();
    expect(report.env.TMPDIR).toBeTruthy();
    expect(report.env.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(report.env.GIT_CONFIG_GLOBAL).toBe(join(report.env.XDG_CONFIG_HOME, "gitconfig"));

    expect(report.isTTY).toBe(false);
    expect(report.stdinData).toBe("");
    expect(report.gitUser).toBe("Parity Test");
    expect(report.gitEmail).toBe("parity@example.test");
    expect(report.gitGpg).toBe("false");
  });

  test("N6: tool call timeout fails that case with status timeout, kills SIGTERM-ignoring child, stops server, and cleans up", async () => {
    expect(DEFAULT_TOOL_TIMEOUT_MS).toBe(30_000);

    const dir = makeTempDir("lp-n6-timeout-");
    const pidFile = join(dir, "child.pid");
    const runRootFile = join(dir, "runroot.txt");

    const hangingLane = join(dir, "lane.mjs");
    writeFileSync(
      hangingLane,
      `import { writeFileSync } from "node:fs";
import { join } from "node:path";
process.on("SIGTERM", () => {});
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
writeFileSync(${JSON.stringify(runRootFile)}, join(process.env.TMPDIR, "..", ".."));
setTimeout(() => {}, 10_000);
`,
      "utf8",
    );

    const baselineFile = join(dir, "baseline.json");
    writeFileSync(
      baselineFile,
      JSON.stringify({ version: 1, cases: { "hang-case": { exit: 0 } } }),
      "utf8",
    );

    let serverStopped = false;
    let sockDir = null;
    const rex = createFakeRex();
    const startedAt = Date.now();

    const res = await runParity({
      cases: [{ name: "hang-case", command: "list", setup: [], argv: ["list"], compare: ["exit"] }],
      baseline: baselineFile,
      laneEntry: { path: hangingLane, exists: true },
      nodePath: process.execPath,
      toolTimeoutMs: 250,
      rex: rex.adapter,
      startRexServer: async ({ serverDirs, socketInfo }) => {
        sockDir = socketInfo.socketDir;
        const address = socketInfo.address;
        const env = buildRexServerEnv({ serverDirs, rexServer: address });
        return {
          address,
          socketDir: sockDir,
          env,
          isAlive: () => !serverStopped,
          async stop() {
            serverStopped = true;
          },
        };
      },
      sourceEnv: { HOME: dir, PATH: "/usr/bin:/bin" },
    });

    const elapsedMs = Date.now() - startedAt;
    expect(elapsedMs).toBeLessThan(5000);
    expect(res.exitCode).toBe(1);
    expect(res.results).toHaveLength(1);
    expect(res.results[0]).toMatchObject({ name: "hang-case", status: "timeout", tool: "lane" });
    expect(res.lines[0]).toContain("timeout hang-case");

    const childPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(childPid).toBeGreaterThan(0);
    expect(isPidAlive(childPid)).toBe(false);
    expect(serverStopped).toBe(true);
    expect(existsSync(sockDir)).toBe(false);

    const observedRunRoot = readFileSync(runRootFile, "utf8").trim();
    expect(existsSync(observedRunRoot)).toBe(false);
  });
});

describe("round 3 fixes: B1 foreach/frontmatter, B2 forkers, B3 empty/comment configs, and readiness rate", () => {
  test("B1: refuses disallowed --foreach agent values in all spellings with exact refusal codes", () => {
    for (const argv of [
      ["add", "lp-x-a", "--foreach", "agent:sh", "-p", "pwn"],
      ["add", "lp-x-a", "--foreach=agent:python3"],
      ["add", "lp-x-a", "--foreach", "agent:agy"],
    ]) {
      expect(classifyInvocation(argv)).toMatchObject({
        kind: "refuse",
        code: "disallowed-agent",
      });
    }

    for (const argv of [
      ["add", "lp-x-a", "--foreach", "env:dev,prod;agent:claude,sh"],
      ["add", "lp-x-a", "--foreach=env:dev,prod;agent:claude,stub"],
      ["add", "lp-x-a", "--foreach=env:dev,prod; agent : /bin/sh , claude"],
      ["add", "lp-x-a", "--foreach", "agent:claude,,sh"],
      ["add", "lp-x-a", "--foreach", ";agent:gemini"],
      ["add", "lp-x-a", "--foreach", "agent:claude,"],
      ["add", "lp-x-a", "--foreach", "agent:"],
    ]) {
      expect(classifyInvocation(argv)).toMatchObject({
        kind: "refuse",
        code: "invalid-name",
      });
    }

    expect(classifyInvocation(["add", "lp-x-a", "--foreach", "agent:claude,codex"]).kind).toBe("both");
    expect(
      classifyInvocation(["add", "lp-x-a", "--foreach=env:dev,prod", "--foreach=agent:claude,stub"]).kind,
    ).toBe("both");
  });

  test("B1: refuses disallowed frontmatter foreach.agent in prompt files (validateCase and assertLaunchGuard) and inline prompts", () => {
    // Direct frontmatter validation with refusal codes
    expectRefusal(
      () => validatePromptFrontmatter("---\nforeach:\n  agent: [sh]\n---\npwn\n"),
      "disallowed-agent",
    );
    expectRefusal(
      () => validatePromptFrontmatter("---\nforeach:\n  agent:\n    - claude\n    - agy\n...\npwn\n"),
      "disallowed-agent",
    );
    expectRefusal(
      () => validatePromptFrontmatter("---\r\nforeach:\r\n  agent:\r\n    - claude\r\n    - agy\r\n...\r\npwn\r\n"),
      "disallowed-character",
    );
    expectRefusal(
      () => validatePromptFrontmatter('---\nforeach:\n  " agent ": [python3]\n---\npwn\n'),
      "invalid-name",
    );
    expectRefusal(
      () => validatePromptFrontmatter("---\nforeach:\n  agent: [123]\n---\npwn\n"),
      "disallowed-agent",
    );
    expectRefusal(
      () => validatePromptFrontmatter("---\nforeach:\n  agent: sh\n---\npwn\n"),
      "invalid-prompt-frontmatter",
    );
    expectRefusal(
      () => validatePromptFrontmatter("---\nforeach: [sh]\n---\npwn\n"),
      "invalid-prompt-frontmatter",
    );
    expectRefusal(
      () => validatePromptFrontmatter("---\n: invalid: yaml: [\n---\npwn\n"),
      "invalid-prompt-frontmatter",
    );
    expectRefusal(
      () => validatePromptFrontmatter("---\nforeach:\n  platform: [-bad]\n---\npwn\n"),
      "invalid-name",
    );

    expect(
      validatePromptFrontmatter("---\nforeach:\n  agent: [claude, codex]\n  platform: [ios, android]\n---\nwork\n"),
    ).toEqual({ foreachAgents: ["claude", "codex"] });
    expect(validatePromptFrontmatter("---\n# comment only\n---\nwork\n")).toEqual({ foreachAgents: [] });
    expect(validatePromptFrontmatter("plain prompt body\n")).toEqual({ foreachAgents: [] });

    // Inline -p / --prompt with newline is refused first under Rule 1 (disallowed-character)
    expect(
      classifyInvocation(["add", "{prefix}-a", "-p", "---\nforeach:\n  agent: [sh]\n---\npwn\n"]),
    ).toMatchObject({ kind: "refuse", code: "disallowed-character" });
    expect(
      classifyInvocation(["add", "{prefix}-a", "--prompt=---\nforeach:\n  agent: [agy]\n---\npwn\n"]),
    ).toMatchObject({ kind: "refuse", code: "disallowed-character" });

    // Static validateCase catches setup-written prompt files across -P, --prompt-file, --prompt-file=, and setup {tool}
    for (const argv of [
      ["add", "{prefix}-a", "-P", "prompt.md"],
      ["add", "{prefix}-a", "-Pprompt.md"],
      ["add", "{prefix}-a", "--prompt-file", "prompt.md"],
      ["add", "{prefix}-a", "--prompt-file=prompt.md"],
    ]) {
      expectRefusal(
        () =>
          validateCase({
            name: "fm-bad",
            command: "add",
            setup: [
              ["write", "prompt.md", "---\nforeach:\n  agent: [sh]\n---\npwn\n"],
              ["commit", "x"],
            ],
            argv,
            compare: ["exit"],
          }),
        "disallowed-agent",
      );
    }

    expectRefusal(
      () =>
        validateCase({
          name: "fm-in-setup-tool",
          command: "status",
          setup: [
            ["write", "{prefix}-prompt.md", "---\nforeach:\n  agent: [python3]\n---\npwn\n"],
            ["{tool}", "add", "{prefix}-a", "-P", "{prefix}-prompt.md"],
          ],
          argv: ["status"],
          compare: ["exit"],
        }),
      "disallowed-agent",
    );

    expectRefusal(
      () =>
        validateCase({
          name: "fm-placeholder-agent",
          command: "add",
          setup: [["write", "prompt.md", "---\nforeach:\n  agent: [{prefix}]\n---\npwn\n"]],
          argv: ["add", "{prefix}-a", "-P", "prompt.md"],
          compare: ["exit"],
        }),
      "disallowed-agent",
    );

    expect(
      validateCase({
        name: "fm-good",
        command: "add",
        setup: [["write", "prompt.md", "---\nforeach:\n  agent: [claude, codex]\n---\nok\n"]],
        argv: ["add", "{prefix}-a", "-P", "prompt.md"],
        compare: ["exit"],
      }).mode,
    ).toBe("both");

    // Runtime assertLaunchGuard inspects prompt files on disk (including in-run symlinks)
    const runRoot = makeTempDir("lp-b1-guard-");
    const runDirs = {
      config: join(runRoot, "c"),
      state: join(runRoot, "s"),
      cache: join(runRoot, "k"),
      claude: join(runRoot, "cl"),
      codex: join(runRoot, "cx"),
      grok: join(runRoot, "gr"),
      pi: join(runRoot, "pi"),
      tmp: join(runRoot, "t"),
    };
    const repoDir = join(runRoot, "r");
    const worktreeDir = join(runRoot, "w");
    const sockDir = join(runRoot, "sock");
    for (const d of [...Object.values(runDirs), repoDir, worktreeDir, sockDir]) {
      mkdirSync(d, { recursive: true });
    }
    const rexServer = `unix://${join(sockDir, "s.sock")}`;
    const realWorkrex = writeFakeNativeBinary(join(runRoot, "workrex-bin"));
    buildToolConfigs({
      xdgConfigHome: runDirs.config,
      stubPath: STUB_PATH,
      nodePath: process.execPath,
      worktreeDir,
    });
    const env = buildToolEnv({
      runDirs,
      sourceEnv: { HOME: "/home/tester", PATH: "/usr/bin" },
      rexServer,
      rexSession: "session:run",
      rexBlock: "block:case-1",
    });
    const runCtx = {
      runRoot,
      repoDir,
      worktreeDir,
      ownedDirs: [...Object.values(runDirs), repoDir, worktreeDir],
      rexServer,
      socketDir: sockDir,
      isRexServerRunning: () => true,
      activeRexSession: "session:run",
      activeRexBlock: "block:case-1",
      allowedAgents: ALLOWED_STUB_AGENTS,
    };

    writeFileSync(join(repoDir, "bad-prompt.md"), "---\nforeach:\n  agent: [sh]\n---\npwn\n", "utf8");
    symlinkSync("bad-prompt.md", join(repoDir, "alias-prompt.md"));
    writeFileSync(join(repoDir, "good-prompt.md"), "---\nforeach:\n  agent: [claude, codex]\n---\nok\n", "utf8");

    expectRefusal(
      () =>
        assertLaunchGuard({
          tool: "workrex",
          binaryPath: realWorkrex,
          argv: ["add", "lp-1-a", "-P", "bad-prompt.md"],
          cwd: repoDir,
          env,
          runCtx,
        }),
      "disallowed-agent",
    );
    expectRefusal(
      () =>
        assertLaunchGuard({
          tool: "workrex",
          binaryPath: realWorkrex,
          argv: ["add", "lp-1-a", "--prompt-file=alias-prompt.md"],
          cwd: repoDir,
          env,
          runCtx,
        }),
      "unsafe-option-path",
    );
    expect(() =>
      assertLaunchGuard({
        tool: "workrex",
        binaryPath: realWorkrex,
        argv: ["add", "lp-1-a", "-P", "good-prompt.md"],
        cwd: repoDir,
        env,
        runCtx,
      }),
    ).not.toThrow();

    // Pane placeholder and bare-agent refusal codes
    const baseCfgOpts = {
      allowedAgents: ALLOWED_STUB_AGENTS,
      nodePath: process.execPath,
      stubPath: STUB_PATH,
      worktreeDir,
    };
    expectRefusal(
      () => validateProjectConfigObject({ panes: [{ command: "<agent:sh>" }] }, baseCfgOpts),
      "disallowed-agent",
    );
    expectRefusal(
      () => validateProjectConfigObject({ panes: [{ command: "<agent> --extra" }] }, baseCfgOpts),
      "disallowed-project-command",
    );
    expectRefusal(
      () => validateProjectConfigObject({ panes: [{ command: "<agent:claude> --extra" }] }, baseCfgOpts),
      "disallowed-project-command",
    );
    expectRefusal(
      () => validateProjectConfigObject({ panes: [{ command: "claude" }] }, baseCfgOpts),
      "disallowed-project-command",
    );
  });

  test("B2: isolates all Workrex conversation forkers (claude, codex, pi) in allowlist, env, and launch guard", () => {
    expect(TOOL_ENV_ALLOWLIST.has("CLAUDE_CONFIG_DIR")).toBe(true);
    expect(TOOL_ENV_ALLOWLIST.has("CODEX_HOME")).toBe(true);
    expect(TOOL_ENV_ALLOWLIST.has("PI_CODING_AGENT_DIR")).toBe(true);
    expect(TOOL_ENV_ALLOWLIST.has("CODEX_THREAD_ID")).toBe(false);
    expect(TOOL_ENV_ALLOWLIST.has("PI_CODING_AGENT_SESSION_DIR")).toBe(false);
    expect(REX_SERVER_ENV_ALLOWLIST.has("CLAUDE_CONFIG_DIR")).toBe(true);
    expect(REX_SERVER_ENV_ALLOWLIST.has("CODEX_HOME")).toBe(true);
    expect(REX_SERVER_ENV_ALLOWLIST.has("PI_CODING_AGENT_DIR")).toBe(true);

    const runRoot = makeTempDir("lp-b2-forker-");
    const outsideDir = makeTempDir("lp-b2-out-");
    const runDirs = {
      config: join(runRoot, "c"),
      state: join(runRoot, "s"),
      cache: join(runRoot, "k"),
      claude: join(runRoot, "cl"),
      codex: join(runRoot, "cx"),
      grok: join(runRoot, "gr"),
      pi: join(runRoot, "pi"),
      tmp: join(runRoot, "t"),
    };
    const repoDir = join(runRoot, "r");
    const worktreeDir = join(runRoot, "w");
    const sockDir = join(runRoot, "sock");
    for (const d of [...Object.values(runDirs), repoDir, worktreeDir, sockDir]) {
      mkdirSync(d, { recursive: true });
    }
    const rexServer = `unix://${join(sockDir, "s.sock")}`;
    const realWorkrex = writeFakeNativeBinary(join(runRoot, "workrex-bin"));
    buildToolConfigs({
      xdgConfigHome: runDirs.config,
      stubPath: STUB_PATH,
      nodePath: process.execPath,
      worktreeDir,
    });
    const env = buildToolEnv({
      runDirs,
      sourceEnv: {
        HOME: "/home/tester",
        PATH: "/usr/bin",
        CODEX_HOME: outsideDir,
        CODEX_THREAD_ID: "operator-thread",
        PI_CODING_AGENT_DIR: outsideDir,
        PI_CODING_AGENT_SESSION_DIR: outsideDir,
      },
      rexServer,
      rexSession: "session:run",
      rexBlock: "block:case-1",
    });

    expect(env.CLAUDE_CONFIG_DIR).toBe(runDirs.claude);
    expect(env.CODEX_HOME).toBe(runDirs.codex);
    expect(env.PI_CODING_AGENT_DIR).toBe(runDirs.pi);
    expect(env.CODEX_THREAD_ID).toBeUndefined();
    expect(env.PI_CODING_AGENT_SESSION_DIR).toBeUndefined();

    const runCtx = {
      runRoot,
      repoDir,
      worktreeDir,
      ownedDirs: [...Object.values(runDirs), repoDir, worktreeDir],
      rexServer,
      socketDir: sockDir,
      isRexServerRunning: () => true,
      activeRexSession: "session:run",
      activeRexBlock: "block:case-1",
      allowedAgents: ALLOWED_STUB_AGENTS,
    };

    const baseCall = {
      tool: "workrex",
      binaryPath: realWorkrex,
      argv: ["add", "lp-1-a", "--agent", "codex", "--fork"],
      cwd: repoDir,
      env,
      runCtx,
    };

    expect(() => assertLaunchGuard(baseCall)).not.toThrow();
    expect(() =>
      assertLaunchGuard({ ...baseCall, argv: ["add", "lp-1-a", "--agent", "claude", "--fork"] }),
    ).not.toThrow();
    expectRefusal(
      () => assertLaunchGuard({ ...baseCall, argv: ["add", "lp-1-a", "--agent", "pi", "--fork"] }),
      "disallowed-agent",
    );

    // Missing or non-run-owned forker directories are refused with unowned-dir
    for (const key of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR"]) {
      const missingEnv = { ...env };
      delete missingEnv[key];
      expectRefusal(() => assertLaunchGuard({ ...baseCall, env: missingEnv }), "unowned-dir");
      expectRefusal(
        () => assertLaunchGuard({ ...baseCall, env: { ...env, [key]: outsideDir } }),
        "unowned-dir",
      );
    }

    // Unallowlisted forker session overrides are refused with unallowlisted-env-key
    expectRefusal(
      () => assertLaunchGuard({ ...baseCall, env: { ...env, CODEX_THREAD_ID: "tid-1" } }),
      "unallowlisted-env-key",
    );
    expectRefusal(
      () => assertLaunchGuard({ ...baseCall, env: { ...env, PI_CODING_AGENT_SESSION_DIR: runDirs.pi } }),
      "unallowlisted-env-key",
    );
  });

  test("B3: accepts empty and comment-only project config files and {tool} init writing comment-only example config", async () => {
    const emptyRes = validateProjectConfigObject(parseYamlStrict("", ".workrex.yaml"), {
      filePath: ".workrex.yaml",
    });
    expect(emptyRes).toEqual({ layouts: new Set(), worktreeDir: null });

    const exampleCommentConfig = [
      "# workrex project configuration",
      "# For global settings, edit ~/.config/workrex/config.yaml",
      "# All options below are commented out - uncomment to override defaults.",
      "",
      "#-------------------------------------------------------------------------------",
      "# Git",
      "#-------------------------------------------------------------------------------",
      "# main_branch: main",
      "# base_branch: auto",
      "# worktree_dir: .worktrees",
      "# agent: claude",
      "# post_create:",
      "#   - echo hello",
      "",
    ].join("\n");

    const commentRes = validateProjectConfigObject(parseYamlStrict(exampleCommentConfig, ".workrex.yaml"), {
      filePath: ".workrex.yaml",
    });
    expect(commentRes).toEqual({ layouts: new Set(), worktreeDir: null });

    const dir = makeTempDir("lp-b3-init-");
    const repoDir = join(dir, "r");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, ".workrex.yaml"), "", "utf8");
    writeFileSync(join(repoDir, ".lane.yaml"), exampleCommentConfig, "utf8");
    expect(() => assertProjectConfigsSafe({ repoDir })).not.toThrow();

    // End-to-end runParity with setup ["{tool}", "init"] writing Workrex's comment-only example config
    const workrexBin = writeFakeNativeBinary(join(dir, "workrex"));
    const laneEntryPath = join(dir, "lane.mjs");
    writeFileSync(laneEntryPath, "// fake lane\n", "utf8");
    const rex = createFakeRex();
    const seen = [];

    const res = await runParity({
      cases: [
        {
          name: "init-then-list",
          command: "list",
          setup: [["{tool}", "init"]],
          argv: ["list"],
          compare: ["exit", "stdout"],
        },
      ],
      workrexPath: workrexBin,
      laneEntry: { path: laneEntryPath, exists: true },
      rex: rex.adapter,
      sourceEnv: { HOME: "/home/tester", PATH: "/usr/bin" },
      execTool: ({ tool, argv, cwd }) => {
        seen.push({ tool, argv });
        if (argv[0] === "init") {
          const cfgName = tool === "workrex" ? ".workrex.yaml" : ".lane.yaml";
          writeFileSync(join(cwd, cfgName), exampleCommentConfig, "utf8");
          return { code: 0, stdout: "created\n", stderr: "" };
        }
        return { code: 0, stdout: "ok\n", stderr: "" };
      },
    });

    expect(res.exitCode).toBe(0);
    expect(res.lines).toEqual(["same init-then-list"]);
    expect(seen).toEqual([
      { tool: "lane", argv: ["init"] },
      { tool: "lane", argv: ["list"] },
      { tool: "workrex", argv: ["init"] },
      { tool: "workrex", argv: ["list"] },
    ]);
  });

  test("Note: startRexServer readiness check sleeps at least 1s between rex calls even if a smaller interval is passed", async () => {
    expect(MIN_READY_POLL_INTERVAL_MS).toBe(1_000);
    const dir = makeTempDir("lp-ready-rate-");
    const fakeRexPath = join(dir, "fake-rex");
    writeWrapperScript(
      fakeRexPath,
      `#!${process.execPath}
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`,
    );

    const serverDirs = {
      home: join(dir, "home"),
      config: join(dir, "config"),
      state: join(dir, "state"),
      cache: join(dir, "cache"),
      claude: join(dir, "claude"),
      codex: join(dir, "codex"),
      grok: join(dir, "grok"),
      pi: join(dir, "pi"),
      tmp: join(dir, "tmp"),
    };

    const probeTimestamps = [];
    const handle = await startRexServer({
      rexBin: fakeRexPath,
      serverDirs,
      sourceEnv: { SHELL: "/bin/sh" },
      readyTimeoutMs: 5_000,
      readyPollIntervalMs: 10,
      exec: () => {
        probeTimestamps.push(Date.now());
        if (probeTimestamps.length < 3) {
          return { code: 1, stdout: "", stderr: "not ready yet" };
        }
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
      },
    });
    tempDirs.push(handle.socketDir);

    try {
      expect(probeTimestamps).toHaveLength(3);
      expect(probeTimestamps[1] - probeTimestamps[0]).toBeGreaterThanOrEqual(950);
      expect(probeTimestamps[2] - probeTimestamps[1]).toBeGreaterThanOrEqual(950);
    } finally {
      await handle.stop();
    }
  });
});

describe("B4: fail-closed prompt character, fence, and YAML allow-list validation", () => {
  function makeGuardFixture(prefix = "lp-b4-guard-") {
    const runRoot = makeTempDir(prefix);
    const runDirs = {
      config: join(runRoot, "c"),
      state: join(runRoot, "s"),
      cache: join(runRoot, "k"),
      claude: join(runRoot, "cl"),
      codex: join(runRoot, "cx"),
      grok: join(runRoot, "gr"),
      pi: join(runRoot, "pi"),
      tmp: join(runRoot, "t"),
    };
    const repoDir = join(runRoot, "r");
    const worktreeDir = join(runRoot, "w");
    const sockDir = join(runRoot, "sock");
    for (const d of [...Object.values(runDirs), repoDir, worktreeDir, sockDir]) {
      mkdirSync(d, { recursive: true });
    }
    const rexServer = `unix://${join(sockDir, "s.sock")}`;
    const realWorkrex = writeFakeNativeBinary(join(runRoot, "workrex-bin"));
    buildToolConfigs({
      xdgConfigHome: runDirs.config,
      stubPath: STUB_PATH,
      nodePath: process.execPath,
      worktreeDir,
    });
    const env = buildToolEnv({
      runDirs,
      sourceEnv: { HOME: "/home/tester", PATH: "/usr/bin" },
      rexServer,
      rexSession: "session:run",
      rexBlock: "block:case-1",
    });
    const runCtx = {
      runRoot,
      repoDir,
      worktreeDir,
      ownedDirs: [...Object.values(runDirs), repoDir, worktreeDir],
      rexServer,
      socketDir: sockDir,
      isRexServerRunning: () => true,
      activeRexSession: "session:run",
      activeRexBlock: "block:case-1",
      allowedAgents: ALLOWED_STUB_AGENTS,
    };
    return { runRoot, repoDir, realWorkrex, env, runCtx };
  }

  test("refuses U+0085 on opening and closing fences across validatePromptFrontmatter, validateCase, and assertLaunchGuard (including symlinks)", () => {
    const openingNel = "---\u0085\nforeach:\n  agent: [sh]\n---\npwn\n";
    const closingNel = "---\nforeach:\n  agent: [sh]\n---\u0085\npwn\n";
    const { repoDir, realWorkrex, env, runCtx } = makeGuardFixture("lp-b4-nel-");

    for (const [idx, payload] of [openingNel, closingNel].entries()) {
      expectRefusal(() => assertSafePromptText(payload, "prompt.md"), "disallowed-character");
      expectRefusal(() => validatePromptFrontmatter(payload), "disallowed-character");
      expectRefusal(
        () =>
          validateCase({
            name: `b4-nel-fence-${idx}`,
            command: "add",
            setup: [["write", "prompt.md", payload]],
            argv: ["add", "{prefix}-a", "-P", "prompt.md"],
            compare: ["exit"],
          }),
        "disallowed-character",
      );

      const fileName = `nel-fence-${idx}.md`;
      const linkName = `nel-link-${idx}.md`;
      writeFileSync(join(repoDir, fileName), payload, "utf8");
      symlinkSync(fileName, join(repoDir, linkName));

      expectRefusal(
        () =>
          assertLaunchGuard({
            tool: "workrex",
            binaryPath: realWorkrex,
            argv: ["add", "lp-1-a", "-P", fileName],
            cwd: repoDir,
            env,
            runCtx,
          }),
        "disallowed-character",
      );
      expectRefusal(
        () =>
          assertLaunchGuard({
            tool: "workrex",
            binaryPath: realWorkrex,
            argv: ["add", "lp-1-a", `--prompt-file=${linkName}`],
            cwd: repoDir,
            env,
            runCtx,
          }),
        "unsafe-option-path",
      );
    }
  });

  test("refuses U+0085, U+2028, and U+2029 inside YAML frontmatter across validatePromptFrontmatter, validateCase, and assertLaunchGuard", () => {
    const payloads = [
      ["nel", "---\nforeach:\u0085  agent: [sh]\n---\npwn\n"],
      ["ls", "---\nforeach:\u2028  agent: [sh]\n---\npwn\n"],
      ["ps", "---\nforeach:\u2029  agent: [sh]\n---\npwn\n"],
    ];
    const { repoDir, realWorkrex, env, runCtx } = makeGuardFixture("lp-b4-lb-");

    for (const [label, payload] of payloads) {
      expectRefusal(() => validatePromptFrontmatter(payload), "disallowed-character");
      expectRefusal(
        () =>
          validateCase({
            name: `b4-yaml-${label}`,
            command: "add",
            setup: [["write", "prompt.md", payload]],
            argv: ["add", "{prefix}-a", "-P", "prompt.md"],
            compare: ["exit"],
          }),
        "disallowed-character",
      );
      const fileName = `yaml-${label}.md`;
      writeFileSync(join(repoDir, fileName), payload, "utf8");
      expectRefusal(
        () =>
          assertLaunchGuard({
            tool: "workrex",
            binaryPath: realWorkrex,
            argv: ["add", "lp-1-a", "-P", fileName],
            cwd: repoDir,
            env,
            runCtx,
          }),
        "disallowed-character",
      );
    }
  });

  test("refuses non-ASCII body, BOM, CR, tabs, and control characters in prompts (files and inline add/open -p/--prompt)", () => {
    const unsafeBodies = [
      "---\ntitle: ok\n---\nbody with caf\u00e9\n",
      "plain body with emoji \u{1f916}\n",
      "\uFEFF---\nforeach:\n  agent: [claude]\n---\nwork\n",
      "\uFEFFplain prompt without frontmatter\n",
      "line one\rline two\n",
      "line one\r\nline two\r\n",
      "trailing lone cr\r",
      "double cr\r\r\n",
      "tab\there\n",
      "form feed\fhere\n",
      "vertical tab\vhere\n",
      "nul byte\0here\n",
      "del char\x7fhere\n",
    ];
    const { repoDir, realWorkrex, env, runCtx } = makeGuardFixture("lp-b4-chars-");

    for (const [idx, payload] of unsafeBodies.entries()) {
      expectRefusal(() => validatePromptFrontmatter(payload), "disallowed-character");
      expectRefusal(
        () =>
          validateCase({
            name: `b4-unsafe-char-${idx}`,
            command: "add",
            setup: [["write", "prompt.md", payload]],
            argv: ["add", "{prefix}-a", "-P", "prompt.md"],
            compare: ["exit"],
          }),
        "disallowed-character",
      );

      for (const cmd of ["add", "open"]) {
        expect(classifyInvocation([cmd, "{prefix}-a", "-p", payload])).toMatchObject({
          kind: "refuse",
          code: "disallowed-character",
        });
        expect(classifyInvocation([cmd, "{prefix}-a", `--prompt=${payload}`])).toMatchObject({
          kind: "refuse",
          code: "disallowed-character",
        });
      }

      const fileName = `unsafe-${idx}.md`;
      writeFileSync(join(repoDir, fileName), payload, "utf8");
      expectRefusal(
        () =>
          assertLaunchGuard({
            tool: "workrex",
            binaryPath: realWorkrex,
            argv: ["open", "lp-1-a", "-P", fileName],
            cwd: repoDir,
            env,
            runCtx,
          }),
        "disallowed-character",
      );
    }

    // Inline open -p / --prompt with newlines refuses under Rule 1 (disallowed-character)
    expect(
      classifyInvocation(["open", "{prefix}-a", "-p", "---\nforeach:\n  agent: [sh]\n---\npwn\n"]),
    ).toMatchObject({ kind: "refuse", code: "disallowed-character" });
    expect(
      classifyInvocation(["open", "{prefix}-a", "--prompt=---\nforeach:\n  agent: [agy]\n---\npwn\n"]),
    ).toMatchObject({ kind: "refuse", code: "disallowed-character" });
  });

  test("fence detection compares exact bytes and refuses padded fences, tabs, CR, FF, and VT", () => {
    expect(splitPromptFrontmatter("---\nkey: val\n---\nbody\n")).toBe("key: val");
    expect(splitPromptFrontmatter("---\nkey: val\n...\nbody\n")).toBe("key: val");
    // Only the first line opens frontmatter
    expect(splitPromptFrontmatter("\n---\nkey: val\n---\n")).toBeNull();
    expect(splitPromptFrontmatter("intro\n---\nkey: val\n---\n")).toBeNull();
    // Unclosed fence returns null
    expect(splitPromptFrontmatter("---\nkey: val\n")).toBeNull();

    // Padded fences (spaces around --- / ...) are refused without trimming
    expectRefusal(() => splitPromptFrontmatter("  ---  \nkey: val\n---\nbody\n"), "invalid-prompt-frontmatter");
    expectRefusal(() => splitPromptFrontmatter("---\nkey: val\n  ---  \nbody\n"), "invalid-prompt-frontmatter");
    expectRefusal(() => splitPromptFrontmatter("---\nkey: val\n  ... \nbody\n"), "invalid-prompt-frontmatter");

    // Tabs, CR, FF, VT are refused under Rule 1
    expectRefusal(() => splitPromptFrontmatter(" \t---\t \nkey: val\n---\nbody\n"), "disallowed-character");
    expectRefusal(() => splitPromptFrontmatter("\f\v---\v\f\nkey: val\n...\nbody\n"), "disallowed-character");
    expectRefusal(() => splitPromptFrontmatter("---\r\nkey: val\r\n...\r\nbody\r\n"), "disallowed-character");
  });

  test("refuses every disallowed YAML feature inside frontmatter with invalid-prompt-frontmatter", () => {
    const disallowedFrontmatters = [
      ["explicit-tag-str", "---\n!!str foreach:\n  agent: [sh]\n---\npwn\n"],
      ["custom-tag", "---\nforeach: !custom { agent: [sh] }\n---\npwn\n"],
      ["complex-key-block", "---\n? foreach\n: { agent: [sh] }\n---\npwn\n"],
      ["complex-key-flow", "---\n{? agent: [sh]}\n---\npwn\n"],
      ["double-quote-hex-escape", '---\nforeach:\n  "ag\\x65nt": [sh]\n---\npwn\n'],
      ["double-quote-unicode-escape", '---\n"for\\u0065ach":\n  agent: [sh]\n---\npwn\n'],
      ["double-quote-escaped-quote", '---\ntitle: "hello \\"world\\""\n---\nbody\n'],
      ["single-quote-escaped-quote", "---\ntitle: 'don''t'\n---\nbody\n"],
      ["anchor-and-alias", "---\nbase: &x [sh]\nforeach:\n  agent: *x\n---\npwn\n"],
      ["merge-key-alias", "---\nbase: &b\n  agent: [sh]\nforeach:\n  <<: *b\n---\npwn\n"],
      ["merge-key-inline", "---\nforeach:\n  <<: { agent: [sh] }\n---\npwn\n"],
      ["directive-yaml-1.1", "---\n%YAML 1.1\nforeach:\n  agent: [claude]\n---\nbody\n"],
      ["embedded-doc-start", "---\ntitle: ok\n--- extra\nforeach:\n  agent: [sh]\n---\npwn\n"],
      ["embedded-doc-end", "---\ntitle: ok\n... extra\n---\npwn\n"],
      ["block-scalar-literal", "---\nnotes: |\n  line one\n  line two\n---\nbody\n"],
      ["block-scalar-folded", "---\nnotes: >\n  line one\n  line two\n---\nbody\n"],
      ["duplicate-top-key", "---\nforeach:\n  env: [dev]\nforeach:\n  agent: [sh]\n---\npwn\n"],
      ["duplicate-nested-key", "---\nforeach:\n  agent: [claude]\n  agent: [sh]\n---\npwn\n"],
      ["duplicate-flow-key", "---\n{ foreach: { agent: [claude], agent: [sh] } }\n---\npwn\n"],
      ["yaml11-key-yes", "---\nyes: 1\n---\nbody\n"],
      ["yaml11-key-on", "---\non: 1\n---\nbody\n"],
      ["yaml11-val-yes", "---\nflag: yes\n---\nbody\n"],
      ["yaml11-val-no", "---\nflag: no\n---\nbody\n"],
      ["yaml11-val-on", "---\nflag: on\n---\nbody\n"],
      ["yaml11-val-octal", "---\noct: 010\n---\nbody\n"],
      ["yaml11-val-sexagesimal", "---\nsexagesimal: 1:20\n---\nbody\n"],
      ["yaml11-val-underscore-num", "---\ncount: 1_000\n---\nbody\n"],
      ["yaml11-val-hex", "---\nhex: 0x10\n---\nbody\n"],
      ["yaml11-val-tilde", "---\nempty: ~\n---\nbody\n"],
      ["multiline-double-quoted", '---\ntitle: "hello\n  world"\n---\nbody\n'],
      ["multiline-single-quoted", "---\ntitle: 'hello\n  world'\n---\nbody\n"],
      ["multiline-plain-scalar", "---\ntitle: hello\n  world\n---\nbody\n"],
      ["padded-foreach-key", '---\n" foreach ":\n  agent: [claude]\n---\nbody\n'],
      ["trailing-comma-flow-seq", "---\nforeach:\n  agent: [claude,]\n---\nbody\n"],
      ["trailing-comma-flow-map", "---\n{ foreach: { agent: [claude] }, }\n---\nbody\n"],
      ["unquoted-flow-no-space", "---\n{foreach:{agent:[claude]}}\n---\nbody\n"],
    ];

    for (const [label, payload] of disallowedFrontmatters) {
      expectRefusal(
        () => validatePromptFrontmatter(payload, { filePath: `${label}.md` }),
        "invalid-prompt-frontmatter",
      );
    }

    // Direct parsePromptFrontmatterStrict rejects excessive nesting depth (> 8)
    expectRefusal(
      () => parsePromptFrontmatterStrict("a: [[[[[[[[[1]]]]]]]]]", "deep.md"),
      "invalid-prompt-frontmatter",
    );
  });

  test("accepts valid ordinary prompts across validatePromptFrontmatter, validateCase, and assertLaunchGuard", () => {
    const { repoDir, realWorkrex, env, runCtx } = makeGuardFixture("lp-b4-valid-");
    const validCases = [
      {
        name: "plain-ascii-lf",
        content: "Fix the bug.\n- keep printable ASCII\n- keep LF\n",
        expectedAgents: [],
      },
      {
        name: "frontmatter-no-agent",
        content: [
          "---",
          "# metadata header",
          "title: Release checklist",
          "author: Alice Smith",
          "draft: false",
          "retries: 3",
          "tags: [cli, parity]",
          "---",
          "Run the checklist.",
          "",
        ].join("\n"),
        expectedAgents: [],
      },
      {
        name: "foreach-env-block",
        content: [
          "---",
          "foreach:",
          "  env:",
          "    - dev",
          "    - prod",
          "---",
          "Check environment.",
          "",
        ].join("\n"),
        expectedAgents: [],
      },
      {
        name: "foreach-env-flow-mapping",
        content: "---\n{ foreach: { env: [dev, staging] } }\n---\nCheck flow env.\n",
        expectedAgents: [],
      },
      {
        name: "foreach-agent-block-indented",
        content: [
          "---",
          "foreach:",
          "  agent:",
          "    - claude",
          "    - codex",
          "---",
          "Work on task.",
          "",
        ].join("\n"),
        expectedAgents: ["claude", "codex"],
      },
      {
        name: "foreach-agent-block-same-indent",
        content: [
          "---",
          "foreach:",
          "  agent:",
          "  - claude",
          "  - codex",
          "  env: [dev]",
          "---",
          "Work on task.",
          "",
        ].join("\n"),
        expectedAgents: ["claude", "codex"],
      },
      {
        name: "foreach-agent-flow-dots-closing",
        content: "---\nforeach:\n  agent: [claude, codex]\n...\nWork on task.\n",
        expectedAgents: ["claude", "codex"],
      },
    ];

    for (const tc of validCases) {
      expect(validatePromptFrontmatter(tc.content)).toEqual({
        foreachAgents: tc.expectedAgents,
      });
      expect(
        validateCase({
          name: `b4-valid-${tc.name}`,
          command: "add",
          setup: [["write", "prompt.md", tc.content]],
          argv: ["add", "{prefix}-a", "-P", "prompt.md"],
          compare: ["exit"],
        }).mode,
      ).toBe("both");

      const fileName = `valid-${tc.name}.md`;
      writeFileSync(join(repoDir, fileName), tc.content, "utf8");
      expect(() =>
        assertLaunchGuard({
          tool: "workrex",
          binaryPath: realWorkrex,
          argv: ["add", "lp-1-a", "-P", fileName],
          cwd: repoDir,
          env,
          runCtx,
        }),
      ).not.toThrow();
    }

    // Valid {prefix} placeholder inside written prompt file env list works in validateCase
    expect(
      validateCase({
        name: "b4-valid-prefix-env",
        command: "add",
        setup: [["write", "prompt.md", "---\nforeach:\n  env: [{prefix}-a]\n---\nok\n"]],
        argv: ["add", "{prefix}-a", "-P", "prompt.md"],
        compare: ["exit"],
      }).mode,
    ).toBe("both");
  });

  test("parseYamlStrict refuses Unicode line breaks, CR, tabs, BOM, and non-ASCII config lines while accepting comment-only docs", () => {
    for (const badYaml of [
      "# comment\u0085agent: sh\n",
      "# comment\u2028agent: sh\n",
      "# comment\u2029agent: sh\n",
      "# comment\ragent: sh\n",
      "\uFEFFagent: claude\n",
      "agent: claude\x00\n",
      "agent:\tclaude\n",
      "agent: claude\u200B\n",
      "agent: claude # \u{1f916}\n",
    ]) {
      expectRefusal(() => parseYamlStrict(badYaml, ".workrex.yaml"), "disallowed-character");
    }

    const emojiExampleConfig = [
      "# workrex project configuration",
      "# Status icons: \u{1f916} working, \u{1f4ac} waiting, \u2705 done",
      "# agent: claude",
      "",
    ].join("\n");

    expect(parseYamlStrict(emojiExampleConfig, ".workrex.yaml")).toBeNull();
    expect(parseYamlStrict("", ".workrex.yaml")).toBeNull();
    expect(parseYamlStrict("---", ".workrex.yaml")).toBeNull();
    expect(parseYamlStrict("~", ".workrex.yaml")).toBeNull();
    expect(
      validateProjectConfigObject(parseYamlStrict(emojiExampleConfig, ".workrex.yaml"), {
        filePath: ".workrex.yaml",
      }),
    ).toEqual({ layouts: new Set(), worktreeDir: null });
  });
});

describe("R3 rules 1-3 + B5/B6: unified character rule, closed value classes, help-capture inventory, and PTY shell-escape defense", () => {
  function makeR3GuardFixture(prefix = "lp-r3-guard-") {
    const runRoot = makeTempDir(prefix);
    const runDirs = {
      config: join(runRoot, "c"),
      state: join(runRoot, "s"),
      cache: join(runRoot, "k"),
      claude: join(runRoot, "cl"),
      codex: join(runRoot, "cx"),
      grok: join(runRoot, "gr"),
      pi: join(runRoot, "pi"),
      tmp: join(runRoot, "t"),
    };
    const repoDir = join(runRoot, "r");
    const worktreeDir = join(runRoot, "w");
    const sockDir = join(runRoot, "sock");
    for (const d of [...Object.values(runDirs), repoDir, worktreeDir, sockDir]) {
      mkdirSync(d, { recursive: true });
    }
    const rexServer = `unix://${join(sockDir, "s.sock")}`;
    const realWorkrex = writeFakeNativeBinary(join(runRoot, "workrex-bin"));
    const built = buildToolConfigs({
      xdgConfigHome: runDirs.config,
      stubPath: STUB_PATH,
      nodePath: process.execPath,
      worktreeDir,
    });
    const env = buildToolEnv({
      runDirs,
      sourceEnv: { HOME: "/home/tester", PATH: "/usr/bin" },
      rexServer,
      rexSession: "session:run",
      rexBlock: "block:case-1",
    });
    const runCtx = {
      runRoot,
      repoDir,
      worktreeDir,
      ownedDirs: [...Object.values(runDirs), repoDir, worktreeDir],
      rexServer,
      socketDir: sockDir,
      isRexServerRunning: () => true,
      activeRexSession: "session:run",
      activeRexBlock: "block:case-1",
      allowedAgents: ALLOWED_STUB_AGENTS,
      nodePath: process.execPath,
      stubPath: STUB_PATH,
    };
    return { runRoot, runDirs, repoDir, worktreeDir, realWorkrex, env, runCtx, built };
  }

  test("Rule 1 & B6: refuses every non-printable-ASCII byte across argv, --foreach, -a/--agent, setup, and config values with zero trimming", () => {
    // B6 exact inputs and siblings
    for (const argv of [
      ["add", "lp-x-a", "--foreach", "agent:claude\uFEFF"],
      ["add", "lp-x-a", "--foreach=agent:claude\uFEFF"],
      ["add", "lp-x-a", "--foreach", "agent\uFEFF:claude"],
      ["add", "lp-x-a", "--foreach", "agent:claude\u0085"],
      ["add", "lp-x-a", "--foreach", "agent:claude\u2028"],
      ["add", "lp-x-a", "--foreach", "agent:claude\u2029"],
      ["add", "lp-x-a", "--foreach", "agent:claude\u200B"],
      ["add", "lp-x-a", "--foreach", "agent:claude\t"],
      ["add", "lp-x-a", "-a", "claude\uFEFF"],
      ["add", "lp-x-a", "--agent=claude\uFEFF"],
      ["add", "lp-x-a", "--agent", "claude\u0085"],
      ["add", "lp-x-a", "--base", "main\r"],
      ["list", "lp-x\x00"],
    ]) {
      expect(classifyInvocation(argv)).toMatchObject({
        kind: "refuse",
        code: "disallowed-character",
      });
    }

    // Zero trimming: padded values that would need trimming to match are refused
    expect(classifyInvocation(["add", "lp-x-a", "--foreach", " agent:claude"])).toMatchObject({
      kind: "refuse",
      code: "invalid-name",
    });
    expect(classifyInvocation(["add", "lp-x-a", "--foreach", "agent: claude"])).toMatchObject({
      kind: "refuse",
      code: "disallowed-agent",
    });
    expect(classifyInvocation(["add", "lp-x-a", "--foreach", "agent:claude "])).toMatchObject({
      kind: "refuse",
      code: "disallowed-agent",
    });
    expect(classifyInvocation(["add", "lp-x-a", "-a", " claude"])).toMatchObject({
      kind: "refuse",
      code: "disallowed-agent",
    });

    // Setup strings: file name allows 0x20-0x7E only; file content allows 0x20-0x7E + 0x0A only
    expectRefusal(() => validateSetupStep(["write", "bad\tname.txt", "ok"]), "disallowed-character");
    expectRefusal(() => validateSetupStep(["write", "bad\nname.txt", "ok"]), "disallowed-character");
    expectRefusal(() => validateSetupStep(["write", "ok.txt", "has\ttab"]), "disallowed-character");
    expectRefusal(() => validateSetupStep(["write", "ok.txt", "has\rcr\n"]), "disallowed-character");
    expectRefusal(() => validateSetupStep(["write", "ok.txt", "has\uFEFFbom"]), "disallowed-character");
    expectRefusal(() => validateSetupStep(["commit", "line1\nline2"]), "disallowed-character");
    expectRefusal(() => validateSetupStep(["branch", "lp-a\uFEFF"]), "disallowed-character");
    expectRefusal(() => validateSetupStep(["checkout", "lp-a\x03"]), "disallowed-character");
    expect(validateSetupStep(["write", "ok.txt", "line1\nline2\n"])).toEqual({ kind: "write" });

    // Case metadata checked under Rule 1 with zero trimming
    expectRefusal(
      () =>
        validateCase({
          name: "bad\tname",
          command: "list",
          setup: [],
          argv: ["list"],
          compare: ["exit"],
        }),
      "disallowed-character",
    );
    expectRefusal(
      () =>
        validateCase({
          name: " padded ",
          command: "list",
          setup: [],
          argv: ["list"],
          compare: ["exit"],
        }),
      "invalid-case",
    );

    // Project config values: Rule 1 + zero trimming
    const cfgOpts = { allowedAgents: ALLOWED_STUB_AGENTS, nodePath: process.execPath, stubPath: STUB_PATH };
    expectRefusal(() => validateProjectConfigObject({ agent: "claude\uFEFF" }, cfgOpts), "disallowed-character");
    expectRefusal(
      () => validateProjectConfigObject({ status_icons: { working: "\u{1f916}" } }, cfgOpts),
      "disallowed-character",
    );
    expectRefusal(() => validateProjectConfigObject({ agent: " claude " }, cfgOpts), "disallowed-agent");
    expectRefusal(
      () => validateProjectConfigObject({ panes: [{ command: " <agent> " }] }, cfgOpts),
      "disallowed-project-command",
    );
    expectRefusal(
      () => validateProjectConfigObject({ post_create: [" <global> "] }, cfgOpts),
      "disallowed-project-command",
    );
    expectRefusal(
      () => validateProjectConfigObject({ stale_after: " 60s " }, cfgOpts),
      "invalid-project-config",
    );
    expectRefusal(
      () => validateProjectConfigObject({ worktree_dir: " sub " }, cfgOpts),
      "unsafe-project-path",
    );

    // Direct buffer byte checker rejects every byte outside 0x20..0x7E (+ optional 0x0A)
    expectRefusal(() => assertPrintableAscii("ok\x03", "arg"), "disallowed-character");
    expectRefusal(() => assertPrintableAsciiBuffer(Buffer.from([0x41, 0x03]), "buf"), "disallowed-character");
    expectRefusal(() => assertPrintableAsciiBuffer(Buffer.from([0x41, 0x09]), "buf"), "disallowed-character");
    expectRefusal(() => assertPrintableAsciiBuffer(Buffer.from([0x41, 0x0d, 0x0a]), "buf"), "disallowed-character");
    expectRefusal(() => assertPrintableAsciiBuffer(Buffer.from([0xef, 0xbb, 0xbf]), "buf"), "disallowed-character");
    expect(() => assertPrintableAsciiBuffer(Buffer.from("hello\nworld\n", "utf8"), "buf")).not.toThrow();
  });

  test("Rule 3 & B5: refuses send text and send --file content with control chars, newlines (argv), non-ASCII, or oversized payloads at validation and launch", () => {
    const { repoDir, realWorkrex, env, runCtx } = makeR3GuardFixture("lp-b5-send-");

    // Positional send text (argv): refuses newline, Ctrl-C, Ctrl-D, Ctrl-\, Ctrl-Z, tab, CR, BOM, non-ASCII
    for (const badText of [
      "exit\nid > pwned.txt",
      "\x03id > pwned.txt",
      "\x04id > pwned.txt",
      "\x1cid > pwned.txt",
      "\x1aid > pwned.txt",
      "hello\tworld",
      "hello\rworld",
      "hello\uFEFF",
      "caf\u00e9",
      "hello\x7f",
    ]) {
      expect(classifyInvocation(["send", "{prefix}-a", badText])).toMatchObject({
        kind: "refuse",
        code: "disallowed-character",
      });
      expect(classifyInvocation(["send", "{prefix}-a", "--", badText])).toMatchObject({
        kind: "refuse",
        code: "disallowed-character",
      });
      expectRefusal(
        () =>
          validateCase({
            name: "b5-bad-send-text",
            command: "send",
            setup: [],
            argv: ["send", "{prefix}-a", badText],
            compare: ["exit"],
          }),
        "disallowed-character",
      );
      expectRefusal(
        () =>
          assertLaunchGuard({
            tool: "workrex",
            binaryPath: realWorkrex,
            argv: ["send", "lp-1-a", badText],
            cwd: repoDir,
            env,
            runCtx,
          }),
        "disallowed-character",
      );
    }

    // Oversized send text and extra positional refused with explicit codes
    expect(classifyInvocation(["send", "{prefix}-a", "a".repeat(FREE_TEXT_MAX_LENGTH + 1)])).toMatchObject({
      kind: "refuse",
      code: "text-too-long",
    });
    expect(classifyInvocation(["send", "{prefix}-a", "one", "two"])).toMatchObject({
      kind: "refuse",
      code: "unexpected-positional",
    });

    // Clean printable ASCII send text passes
    expect(classifyInvocation(["send", "{prefix}-a", "hello world 123"]).kind).toBe("both");
    expect(
      validateCase({
        name: "b5-ok-send-text",
        command: "send",
        setup: [],
        argv: ["send", "{prefix}-a", "echo ok"],
        compare: ["exit"],
      }).mode,
    ).toBe("both");

    // send --file / -f / --file= / -f... content refused at validation and at launch on real file & symlink
    for (const [idx, badContent] of [
      "\x03id > pwned.txt",
      "\x04id > pwned.txt",
      "\x1cid > pwned.txt",
      "\x1aid > pwned.txt",
      "line1\r\nline2\r\n",
      "line1\tline2\n",
      "nul\x00byte\n",
      "del\x7fbyte\n",
      "\uFEFFexit\n",
      "caf\u00e9\n",
    ].entries()) {
      expectRefusal(() => assertSafeSendContent(badContent, "msg.txt", { allowNewline: true }), "disallowed-character");
      for (const argv of [
        ["send", "{prefix}-a", "--file", "msg.txt"],
        ["send", "{prefix}-a", "--file=msg.txt"],
        ["send", "{prefix}-a", "-f", "msg.txt"],
        ["send", "{prefix}-a", "-fmsg.txt"],
      ]) {
        expectRefusal(
          () =>
            validateCase({
              name: `b5-bad-file-${idx}`,
              command: "send",
              setup: [["write", "msg.txt", badContent]],
              argv,
              compare: ["exit"],
            }),
          "disallowed-character",
        );
      }

      const fileName = `bad-send-${idx}.txt`;
      const linkName = `bad-send-link-${idx}.txt`;
      writeFileSync(join(repoDir, fileName), badContent, "utf8");
      symlinkSync(fileName, join(repoDir, linkName));

      expectRefusal(
        () =>
          assertLaunchGuard({
            tool: "workrex",
            binaryPath: realWorkrex,
            argv: ["send", "lp-1-a", "--file", fileName],
            cwd: repoDir,
            env,
            runCtx,
          }),
        "disallowed-character",
      );
      for (const argv of [
        ["send", "lp-1-a", `--file=${linkName}`],
        ["send", "lp-1-a", "-f", linkName],
      ]) {
        expectRefusal(
          () =>
            assertLaunchGuard({
              tool: "workrex",
              binaryPath: realWorkrex,
              argv,
              cwd: repoDir,
              env,
              runCtx,
            }),
          "unsafe-option-path",
        );
      }
    }

    // Oversized send --file refused at validateCase and assertLaunchGuard
    const huge = "x".repeat(FILE_CONTENT_MAX_BYTES + 1);
    expectRefusal(
      () =>
        validateCase({
          name: "b5-huge-send-file",
          command: "send",
          setup: [["write", "huge.txt", huge]],
          argv: ["send", "{prefix}-a", "--file", "huge.txt"],
          compare: ["exit"],
        }),
      "text-too-long",
    );
    writeFileSync(join(repoDir, "huge.txt"), huge, "utf8");
    expectRefusal(
      () =>
        assertLaunchGuard({
          tool: "workrex",
          binaryPath: realWorkrex,
          argv: ["send", "lp-1-a", "--file", "huge.txt"],
          cwd: repoDir,
          env,
          runCtx,
        }),
      "text-too-long",
    );

    // Clean printable ASCII + LF send --file passes validateCase and assertLaunchGuard
    writeFileSync(join(repoDir, "good-send.txt"), "line one\nline two\n", "utf8");
    expect(
      validateCase({
        name: "b5-good-send-file",
        command: "send",
        setup: [["write", "good-send.txt", "line one\nline two\n"]],
        argv: ["send", "{prefix}-a", "--file", "good-send.txt"],
        compare: ["exit"],
      }).mode,
    ).toBe("both");
    expect(() =>
      assertLaunchGuard({
        tool: "workrex",
        binaryPath: realWorkrex,
        argv: ["send", "lp-1-a", "--file", "good-send.txt"],
        cwd: repoDir,
        env,
        runCtx,
      }),
    ).not.toThrow();
  });

  test("Rule 2: table-driven help-capture inventory covers every command, subcommand, flag, and positional across tests/fixtures/lane-parity/help/", () => {
    const helpDir = join(REPO_ROOT, "tests", "fixtures", "lane-parity", "help");
    const files = readdirSync(helpDir).filter((f) => f.endsWith(".txt")).sort();
    expect(files.length).toBeGreaterThanOrEqual(40);

    const parseHelpFlags = (text) => {
      const flags = [];
      const optSectionIdx = text.indexOf("\nOptions:\n");
      const searchText = optSectionIdx === -1 ? text : text.slice(optSectionIdx);
      for (const line of searchText.split("\n")) {
        const m = line.match(
          /^\s+(?:(-[A-Za-z0-9]),\s+)?(--[a-z0-9-]+)(?:(\[=<[^>]+>\])|([=\s])(\[?<[^>]+>\]?))?(?:\s{2,}|$)/,
        );
        if (m) {
          let expectedArity = "bool";
          if (m[3]) expectedArity = "opt-equals";
          else if (m[5]) expectedArity = m[5].startsWith("[") ? "opt-value" : "value";
          flags.push({ short: m[1] ? m[1].slice(1) : null, long: m[2], expectedArity });
        }
      }
      return flags;
    };

    const parseCommandsSection = (text) => {
      const cmds = [];
      const idx = text.indexOf("\nCommands:\n");
      if (idx === -1) return cmds;
      const tail = text.slice(idx + "\nCommands:\n".length);
      for (const line of tail.split("\n")) {
        if (/^\S/.test(line)) break;
        const m = line.match(/^  ([a-z][a-z0-9-]*)(?:\s{2,}.*?(?:\[([a-z0-9-]+)\])?)?$/);
        if (!m) continue;
        cmds.push(m[1]);
        if (m[2]) cmds.push(m[2]);
      }
      return cmds;
    };

    const parseUsagePositionals = (text, cmdKey) => {
      const usageLine = text.split("\n").find((l) => l.startsWith("Usage:"));
      expect(usageLine).toBeDefined();
      const afterPrefix = usageLine.replace(/^Usage:\s+\S+\s+/, "");
      const cmdParts = cmdKey.split(" ");
      let tokens = afterPrefix.trim().split(/\s+/);
      for (const part of cmdParts) {
        if (tokens[0] === part) tokens.shift();
      }
      const positionals = [];
      let afterSep = null;
      let sawSep = false;
      for (const tok of tokens) {
        if (tok === "--") {
          sawSep = true;
          continue;
        }
        if (tok === "[OPTIONS]" || tok === "<COMMAND>" || tok === "[COMMAND]") continue;
        const m = tok.match(/^([<\[])([A-Z0-9_]+)([>\]])(\.\.\.)?$/);
        if (!m) continue;
        const entry = {
          name: m[2],
          required: m[1] === "<",
          variadic: Boolean(m[4]),
          afterSep: sawSep,
        };
        if (sawSep) {
          afterSep = entry;
        } else {
          positionals.push(entry);
        }
      }
      return { positionals, afterSep };
    };

    const parseArgumentsSection = (text) => {
      const args = [];
      const idx = text.indexOf("\nArguments:\n");
      if (idx === -1) return args;
      const tail = text.slice(idx + "\nArguments:\n".length);
      for (const line of tail.split("\n")) {
        if (/^\S/.test(line)) break;
        const m = line.match(/^  ([<\[])([A-Z0-9_]+)([>\]])(\.\.\.)?(?:\s|$)/);
        if (!m) continue;
        args.push({
          name: m[2],
          required: m[1] === "<",
          variadic: Boolean(m[4]),
        });
      }
      return args;
    };

    const validValueForClass = (valueClass) => {
      switch (valueClass) {
        case "completion-shell":
          return "zsh";
        case "remote-name":
          return "local";
        case "send-text":
          return "hello";
        default:
          return "lp-x-0";
      }
    };

    // 1. Parse top-level commands from workrex.txt (grouped sections before Options:)
    const rootHelp = readFileSync(join(helpDir, "workrex.txt"), "utf8");
    const rootBeforeOpts = rootHelp.includes("\nOptions:\n")
      ? rootHelp.slice(0, rootHelp.indexOf("\nOptions:\n"))
      : rootHelp;
    const topCommands = [];
    for (const line of rootBeforeOpts.split("\n")) {
      const m = line.match(/^  ([a-z][a-z0-9-]*)\s{2,}.*?(\[([a-z0-9-]+)\])?$/);
      if (!m) continue;
      topCommands.push(m[1]);
      if (m[3]) topCommands.push(m[3]);
    }
    expect(topCommands.length).toBeGreaterThanOrEqual(25);

    for (const cmd of topCommands) {
      if (cmd === "config" || cmd === "remote") continue;
      const inAccepted = Object.hasOwn(COMMAND_SCHEMAS, cmd);
      const inRefused = Object.hasOwn(REFUSED_COMMANDS, cmd);
      expect(inAccepted || inRefused).toBe(true);
      if (inRefused) {
        expect(classifyInvocation([cmd])).toMatchObject({
          kind: "refuse",
          code: REFUSED_COMMANDS[cmd].code,
        });
      }
    }

    // Parse Commands: from config.txt and remote.txt and verify every subcommand + help flags
    const configHelp = readFileSync(join(helpDir, "config.txt"), "utf8");
    const configSubcommands = parseCommandsSection(configHelp);
    expect(configSubcommands).toEqual(["edit", "path", "reference", "help"]);
    for (const sub of configSubcommands) {
      const key = `config ${sub}`;
      const inAccepted = Object.hasOwn(COMMAND_SCHEMAS, key);
      const inRefused = Object.hasOwn(REFUSED_COMMANDS, key);
      expect(inAccepted || inRefused).toBe(true);
      if (inRefused) {
        expect(classifyInvocation(["config", sub])).toMatchObject({
          kind: "refuse",
          code: REFUSED_COMMANDS[key].code,
        });
      }
    }
    const configFlags = parseHelpFlags(configHelp);
    expect(configFlags.some((f) => f.long === "--help" && f.short === "h")).toBe(true);
    for (const flag of configFlags) {
      expect(classifyInvocation(["config", flag.long])).toMatchObject({
        kind: "refuse",
        code: "disallowed-option",
      });
      if (flag.short) {
        expect(classifyInvocation(["config", `-${flag.short}`])).toMatchObject({
          kind: "refuse",
          code: "disallowed-option",
        });
      }
    }

    const remoteHelp = readFileSync(join(helpDir, "remote.txt"), "utf8");
    const remoteSubcommands = parseCommandsSection(remoteHelp);
    expect(remoteSubcommands).toEqual(["list", "logs", "setup", "doctor", "login", "pull", "gc", "help"]);
    for (const sub of remoteSubcommands) {
      const key = `remote ${sub}`;
      const inAccepted = Object.hasOwn(COMMAND_SCHEMAS, key);
      const inRefused = Object.hasOwn(REFUSED_COMMANDS, key);
      expect(inAccepted || inRefused).toBe(true);
      if (inRefused) {
        expect(classifyInvocation(["remote", sub])).toMatchObject({
          kind: "refuse",
          code: REFUSED_COMMANDS[key].code,
        });
      }
    }

    // Global options on root workrex.txt are all refused
    for (const flag of parseHelpFlags(rootHelp)) {
      const match = GLOBAL_REFUSED_OPTIONS.find(
        (g) => g.long === flag.long && (!flag.short || g.short === flag.short),
      );
      expect(match).toBeDefined();
      expect(classifyInvocation([flag.long]).kind).toBe("refuse");
      if (flag.short) expect(classifyInvocation([`-${flag.short}`]).kind).toBe("refuse");
    }

    // 2. Walk every help capture file and verify command + every single flag + positional schema
    const fileToCommandKey = (fileName) => {
      const stem = fileName.slice(0, -".txt".length);
      if (stem === "workrex") return null;
      if (stem.startsWith("config-")) return `config ${stem.slice("config-".length)}`;
      if (stem.startsWith("remote-")) return `remote ${stem.slice("remote-".length)}`;
      return stem;
    };

    const badValueForClass = (valueClass) => {
      switch (valueClass) {
        case "name":
        case "target":
        case "remote-name":
        case "session-id":
        case "branch-template":
          return ".bad-leading-dot";
        case "agent":
          return "sh";
        case "foreach-matrix":
          return "agent:sh";
        case "pr-ref":
          return "https://gitlab.com/org/repo/-/merge_requests/1";
        case "forge":
          return "gitlab";
        case "mux-mode":
          return "bogus-mode";
        case "wait-status":
        case "status-list":
          return "bogus-status";
        case "completion-shell":
          return "sh";
        case "positive-int":
          return "0";
        case "repo-config-path":
        case "prompt-file-path":
        case "send-file-path":
          return "~/outside-secret";
        case "prompt-text":
        case "send-text":
          return "a".repeat(FREE_TEXT_MAX_LENGTH + 1);
        default:
          return ".invalid";
      }
    };

    const validArgvPrefix = (cmdKey) => cmdKey.split(" ");
    let checkedCapturedPositionals = 0;

    for (const file of files) {
      const cmdKey = fileToCommandKey(file);
      if (!cmdKey) continue;
      const text = readFileSync(join(helpDir, file), "utf8");

      if (cmdKey === "config") {
        // Already checked Commands: and Options: on config.txt above; verify bare `config` refuses
        expect(classifyInvocation(["config"])).toMatchObject({
          kind: "refuse",
          code: "disallowed-subcommand",
        });
        continue;
      }

      if (Object.hasOwn(REFUSED_COMMANDS, cmdKey)) {
        const res = classifyInvocation(validArgvPrefix(cmdKey));
        expect(res).toMatchObject({ kind: "refuse", code: REFUSED_COMMANDS[cmdKey].code });
        continue;
      }

      // Must be declared in COMMAND_SCHEMAS
      expect(Object.hasOwn(COMMAND_SCHEMAS, cmdKey)).toBe(true);
      const schema = COMMAND_SCHEMAS[cmdKey];

      // Every option in schema must reference a declared VALUE_CLASSES member
      for (const opt of schema.options) {
        expect(Object.hasOwn(VALUE_CLASSES, opt.valueClass)).toBe(true);
      }
      for (const pos of schema.positionals) {
        expect(Object.hasOwn(VALUE_CLASSES, pos.valueClass)).toBe(true);
      }
      if (schema.afterSep) {
        expect(Object.hasOwn(VALUE_CLASSES, schema.afterSep.valueClass)).toBe(true);
      }

      // Verify Usage: and Arguments: positionals from disk map to declared schema entries
      const { positionals: usagePos, afterSep: usageAfterSep } = parseUsagePositionals(text, cmdKey);
      const argSectionPos = parseArgumentsSection(text);
      const expectedArgNames = [
        ...usagePos.map((p) => p.name),
        ...(usageAfterSep ? [usageAfterSep.name] : []),
      ];
      if (argSectionPos.length > 0) {
        expect(argSectionPos.map((a) => a.name)).toEqual(expectedArgNames);
      }
      for (let pIdx = 0; pIdx < usagePos.length; pIdx += 1) {
        checkedCapturedPositionals += 1;
        const capPos = usagePos[pIdx];
        const matchingSpecs = schema.positionals.filter(
          (s) => s.name === capPos.name || s.helpToken === capPos.name,
        );
        expect(matchingSpecs.length).toBeGreaterThanOrEqual(1);
        for (const spec of matchingSpecs) {
          expect(Object.hasOwn(VALUE_CLASSES, spec.valueClass)).toBe(true);
        }
      }
      if (usageAfterSep) {
        checkedCapturedPositionals += 1;
        expect(schema.afterSep).toBeDefined();
        expect(schema.afterSep.name).toBe(usageAfterSep.name);
        expect(Object.hasOwn(VALUE_CLASSES, schema.afterSep.valueClass)).toBe(true);
      } else {
        expect(schema.afterSep).toBeUndefined();
      }

      // Check every flag captured in this help file
      const capturedFlags = parseHelpFlags(text);
      if (cmdKey === "add") {
        expect(capturedFlags.length).toBe(38);
        expect(capturedFlags.some((f) => f.long === "--fork" && f.expectedArity === "opt-equals")).toBe(true);
        expect(capturedFlags.some((f) => f.long === "--remote" && f.expectedArity === "opt-value")).toBe(true);
      }
      const cmdClassifyOpts = schema.gate ? { programHooks: { [schema.gate]: true } } : {};
      if (schema.gate) {
        expect(classifyInvocation(validArgvPrefix(cmdKey))).toMatchObject({
          kind: "refuse",
          code: schema.refusalCode,
        });
      }
      for (const cap of capturedFlags) {
        const allowedOpt = schema.options.find(
          (o) => o.long === cap.long && (!cap.short || o.short === cap.short),
        );
        const refusedOpt = schema.refusedOptions.find(
          (o) => o.long === cap.long && (!cap.short || o.short === cap.short),
        );
        expect(Boolean(allowedOpt) || Boolean(refusedOpt)).toBe(true);

        const base = validArgvPrefix(cmdKey);
        if (refusedOpt) {
          expect(classifyInvocation([...base, cap.long], cmdClassifyOpts)).toMatchObject({
            kind: "refuse",
            code: refusedOpt.code,
          });
          if (cap.short) {
            expect(classifyInvocation([...base, `-${cap.short}`], cmdClassifyOpts)).toMatchObject({
              kind: "refuse",
              code: refusedOpt.code,
            });
          }
          continue;
        }

        // Verify arity matches the help capture
        expect(allowedOpt.arity).toBe(cap.expectedArity);

        // Gated options must refuse by default (without programHooks)
        if (allowedOpt.gate) {
          expect(classifyInvocation([...base, cap.long])).toMatchObject({
            kind: "refuse",
            code: allowedOpt.refusalCode,
          });
          if (cap.short) {
            expect(classifyInvocation([...base, `-${cap.short}`])).toMatchObject({
              kind: "refuse",
              code: allowedOpt.refusalCode,
            });
          }
          continue;
        }

        // Every value-taking option must refuse both Rule 1 disallowed chars AND class-invalid values
        if (allowedOpt.arity !== "bool") {
          const badCharToken =
            allowedOpt.arity === "opt-equals" ? `${cap.long}=ok\uFEFF` : `${cap.long}=ok\uFEFF`;
          expect(classifyInvocation([...base, badCharToken])).toMatchObject({
            kind: "refuse",
            code: "disallowed-character",
          });
          const classBad = badValueForClass(allowedOpt.valueClass);
          const classBadArgv =
            allowedOpt.arity === "opt-equals"
              ? [...base, `${cap.long}=${classBad}`]
              : [...base, cap.long, classBad];
          expect(classifyInvocation(classBadArgv).kind).toBe("refuse");
        }
      }

      // Exercise positional refusal (Rule 1 bad char + class-invalid value) for EVERY positional slot
      const basePrefix = validArgvPrefix(cmdKey);
      const afterSepTail = schema.afterSep ? ["--", "{stub}"] : [];
      for (let pIdx = 0; pIdx < schema.positionals.length; pIdx += 1) {
        const posSpec = schema.positionals[pIdx];
        const preceding = schema.positionals
          .slice(0, pIdx)
          .map((prev) => validValueForClass(prev.valueClass));
        expect(
          classifyInvocation([...basePrefix, ...preceding, "ok\uFEFF", ...afterSepTail], cmdClassifyOpts),
        ).toMatchObject({
          kind: "refuse",
          code: "disallowed-character",
        });
        expect(
          classifyInvocation(
            [...basePrefix, ...preceding, badValueForClass(posSpec.valueClass), ...afterSepTail],
            cmdClassifyOpts,
          ).kind,
        ).toBe("refuse");
      }
      if (schema.afterSep) {
        expect(
          classifyInvocation([...basePrefix, "lp-x-0", "--", "ok\uFEFF"], cmdClassifyOpts),
        ).toMatchObject({
          kind: "refuse",
          code: "disallowed-character",
        });
        expect(
          classifyInvocation([...basePrefix, "lp-x-0", "--", "bash", "-c", "id"], cmdClassifyOpts),
        ).toMatchObject({
          kind: "refuse",
          code: "disallowed-run-command",
        });
      }

      // Check positional overflow refusal on EVERY non-variadic command (including gated config edit & run)
      const isVariadic = schema.positionals.some((p) => p.variadic);
      if (!isVariadic) {
        if (cmdKey === "remote") {
          expect(classifyInvocation(["remote", "not-a-subcommand"])).toMatchObject({
            kind: "refuse",
            code: "disallowed-remote-subcommand",
          });
        } else {
          const overflowArgs = Array.from({ length: schema.positionals.length + 1 }, (_, idx) => {
            const spec = schema.positionals[idx];
            return spec ? validValueForClass(spec.valueClass) : `lp-x-extra-${idx}`;
          });
          expect(
            classifyInvocation([...basePrefix, ...overflowArgs, ...afterSepTail], cmdClassifyOpts),
          ).toMatchObject({
            kind: "refuse",
            code: "unexpected-positional",
          });
        }
      }
    }

    // Verify all 23 positional tokens across carried help captures were parsed and validated
    expect(checkedCapturedPositionals).toBe(23);

    // Verify --remote (optional space-separated OR =) vs --fork (= only)
    expect(classifyInvocation(["add", "--remote", "lp-x-a"]).kind).toBe("both");
    expect(classifyInvocation(["add", "--remote", "local", "lp-x-a"]).kind).toBe("both");
    expect(classifyInvocation(["add", "--remote=local", "lp-x-a"]).kind).toBe("both");
    expect(classifyInvocation(["add", "--remote", ".bad", "lp-x-a"])).toMatchObject({
      kind: "refuse",
      code: "invalid-name",
    });
    expect(classifyInvocation(["add", "--remote", "{host}", "lp-x-a", "extra"])).toMatchObject({
      kind: "refuse",
      code: "unexpected-positional",
    });
    expect(classifyInvocation(["add", "--fork", "lp-x-a"]).kind).toBe("both");
    expect(classifyInvocation(["add", "--fork=sess-1", "lp-x-a"]).kind).toBe("both");
    expect(classifyInvocation(["add", "--fork", "sess-1", "lp-x-a"])).toMatchObject({
      kind: "refuse",
      code: "unexpected-positional",
    });

    // Verify every VALUE_CLASSES entry declares a closed Rule 4 alphabet and refuses every forbidden char + leading '-'
    const allowedAlphabetSet = new Set(RULE4_ALPHABETS);
    const sampleInvocationForClass = (valueClass, value) => {
      switch (valueClass) {
        case "name":
          return ["add", value];
        case "target":
          return ["status", value];
        case "remote-name":
          return ["add", "--remote", value, "lp-x-a"];
        case "agent":
          return ["add", "--agent", value, "lp-x-a"];
        case "foreach-matrix":
          return ["add", "--foreach", `env:${value}`, "lp-x-a"];
        case "branch-template":
          return ["add", "--branch-template", value, "lp-x-a"];
        case "pr-ref":
          return ["add", "--pr", value];
        case "forge":
          return ["add", "--forge", value, "lp-x-a"];
        case "mux-mode":
          return ["add", "--mode", value, "lp-x-a"];
        case "wait-status":
          return ["wait", "--status", value, "lp-x-a"];
        case "status-list":
          return ["send", "--until", value, "lp-x-a", "ok"];
        case "completion-shell":
          return ["completions", value];
        case "positive-int":
          return ["add", "--count", value, "lp-x-a"];
        case "repo-config-path":
          return ["add", "--config", value, "lp-x-a"];
        case "prompt-file-path":
          return ["add", "-P", value, "lp-x-a"];
        case "send-file-path":
          return ["send", "-f", value, "lp-x-a"];
        case "prompt-text":
          return ["add", "-p", value, "lp-x-a"];
        case "send-text":
          return ["send", "lp-x-a", value];
        case "session-id":
          return ["add", `--fork=${value}`, "lp-x-a"];
        case "stub-command":
          return ["run", "lp-x-a", "--", "{stub}", "--print", value];
        default:
          return null;
      }
    };

    for (const [className, meta] of Object.entries(VALUE_CLASSES)) {
      expect(allowedAlphabetSet.has(meta.alphabet)).toBe(true);
      if (className === "bool") continue;
      for (const ch of RULE4_FORBIDDEN_CHARS) {
        const probeVal = `a${ch}b`;
        const argv = sampleInvocationForClass(className, probeVal);
        expect(argv).not.toBeNull();
        expect(classifyInvocation(argv).kind).toBe("refuse");
      }
      const leadingDashArgv = sampleInvocationForClass(className, "-bad");
      expect(classifyInvocation(leadingDashArgv).kind).toBe("refuse");
    }

    // Inventory generator emits rows covering all schemas and refused commands
    const inventory = generateCommandInventory();
    expect(inventory.length).toBeGreaterThan(100);
    expect(inventory.some((r) => r.command === "send" && r.token === "TEXT" && r.valueClass === "send-text")).toBe(true);
    expect(inventory.some((r) => r.command === "send" && r.token === "-f, --file" && r.valueClass === "send-file-path")).toBe(true);
  });

  test("Rule 3: buildToolConfigs uses exec env with no entry.env block, includes codex --no-daemon, and isolates GROK_HOME", () => {
    const { built, env, runDirs, repoDir, realWorkrex, runCtx } = makeR3GuardFixture("lp-r3-exec-");
    expect(TOOL_ENV_ALLOWLIST.has("GROK_HOME")).toBe(true);
    expect(REX_SERVER_ENV_ALLOWLIST.has("GROK_HOME")).toBe(true);
    expect(env.GROK_HOME).toBe(runDirs.grok);

    const yamlText = readFileSync(built.workrexConfig, "utf8");
    expect(yamlText).toContain('command: "exec"');
    expect(yamlText).toContain('- "env"');
    expect(yamlText).toContain('- "CLAUDE_CONFIG_DIR=.lane-parity-agent/claude"');
    expect(yamlText).toContain('- "CODEX_HOME=.lane-parity-agent/codex"');
    expect(yamlText).toContain('- "--no-daemon"');
    expect(yamlText).toContain('- "GROK_HOME=.lane-parity-agent/grok"');
    expect(yamlText).toContain('- "XDG_CONFIG_HOME=.lane-parity-agent/muse"');
    expect(yamlText).not.toContain("\n    env:\n");

    const missingGrokEnv = { ...env };
    delete missingGrokEnv.GROK_HOME;
    expectRefusal(
      () =>
        assertLaunchGuard({
          tool: "workrex",
          binaryPath: realWorkrex,
          argv: ["list"],
          cwd: repoDir,
          env: missingGrokEnv,
          runCtx,
        }),
      "unowned-dir",
    );
  });

  test("Rule 3 & B5 (real PTY, no Workrex/Rex): hardened stub-agent and exec command line never hand terminal back to /bin/sh on exit, quit, Ctrl-C, Ctrl-D, Ctrl-\\, or Ctrl-Z", () => {
    const dir = makeTempDir("lp-pty-b5-");
    const markerA = join(dir, "pwned-no-exec.txt");
    const markerB = join(dir, "pwned-with-exec.txt");
    const pyScript = `
import os, pty, select, signal, subprocess, sys, time

mode, node_path, stub_path, marker_path = sys.argv[1:5]
master_fd, slave_fd = pty.openpty()

def drain(timeout_s=0.35):
    chunks = []
    end = time.time() + timeout_s
    while time.time() < end:
        r, _, _ = select.select([master_fd], [], [], max(0.02, end - time.time()))
        if not r:
            continue
        try:
            data = os.read(master_fd, 4096)
        except OSError:
            break
        if not data:
            break
        chunks.append(data)
    return b"".join(chunks)

if mode == "no-exec":
    cmd = f"{node_path} {stub_path} --agent claude"
else:
    cmd = f"export WORKREX_STATUS_BACKEND='rex'; exec env 'CLAUDE_CONFIG_DIR=.lane-parity-agent/claude' '{node_path}' '{stub_path}' '--agent' 'claude'"

proc = subprocess.Popen(
    ["/bin/sh"],
    stdin=slave_fd,
    stdout=slave_fd,
    stderr=slave_fd,
    close_fds=True,
    start_new_session=True,
)
os.close(slave_fd)

try:
    os.write(master_fd, (cmd + "\\n").encode())
    out = b""
    deadline = time.time() + 5.0
    while b"stub-agent ready" not in out and time.time() < deadline:
        out += drain(0.2)
    assert b"stub-agent ready" in out, f"stub did not start: {out!r}"

    if mode == "no-exec":
        payloads = [
            f"exit\\ntouch {marker_path}\\n".encode(),
            f"quit\\ntouch {marker_path}\\n".encode(),
            f"exit 0\\ntouch {marker_path}\\n".encode(),
            b"\\x03" + f"touch {marker_path}\\n".encode(),
            b"\\x04" + f"touch {marker_path}\\n".encode(),
            b"\\x1c" + f"touch {marker_path}\\n".encode(),
            b"\\x1a" + f"touch {marker_path}\\n".encode(),
            b"echo still-alive\\n",
        ]
        for p in payloads:
            os.write(master_fd, p)
            out += drain(0.25)
        out += drain(0.4)
        sys.stdout.write(out.decode("utf-8", errors="replace"))
    else:
        os.write(master_fd, b"echo exec-alive\\n")
        out += drain(0.4)
        # Terminate the exec'd stub directly: no /bin/sh should remain behind it
        os.kill(proc.pid, signal.SIGTERM)
        proc.wait(timeout=5)
        try:
            os.write(master_fd, f"touch {marker_path}\\n".encode())
        except OSError:
            pass
        out += drain(0.3)
        sys.stdout.write(out.decode("utf-8", errors="replace"))
finally:
    try:
        os.close(master_fd)
    except OSError:
        pass
    if proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            pass
        proc.wait(timeout=5)
`;

    const resA = spawnSync("python3", ["-c", pyScript, "no-exec", process.execPath, STUB_PATH, markerA], {
      cwd: dir,
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(resA.error).toBeUndefined();
    expect(resA.status).toBe(0);
    expect(existsSync(markerA)).toBe(false);
    expect(resA.stdout).toContain("recv: exit");
    expect(resA.stdout).toContain("recv: quit");
    expect(resA.stdout).toContain("still-alive");

    const resB = spawnSync("python3", ["-c", pyScript, "with-exec", process.execPath, STUB_PATH, markerB], {
      cwd: dir,
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(resB.error).toBeUndefined();
    expect(resB.status).toBe(0);
    expect(existsSync(markerB)).toBe(false);
    expect(resB.stdout).toContain("exec-alive");
  });

  test("R3-1 (real PTY): unknown state lines ('state bogus', 'state your plan') never crash stub-agent", () => {
    const dir = makeTempDir("lp-r3-1-pty-");
    const pyScript = `
import json, os, pty, select, signal, subprocess, sys, time

node_path, stub_path = sys.argv[1:3]
master_fd, slave_fd = pty.openpty()

def drain_until(needle, timeout_s=3.0):
    buf = b""
    end = time.time() + timeout_s
    while time.time() < end:
        r, _, _ = select.select([master_fd], [], [], max(0.02, min(0.1, end - time.time())))
        if not r:
            continue
        try:
            data = os.read(master_fd, 4096)
        except OSError:
            break
        if not data:
            break
        buf += data
        if needle and needle in buf:
            break
    return buf

proc = subprocess.Popen(
    [node_path, stub_path, "--agent", "claude", "--"],
    stdin=slave_fd,
    stdout=slave_fd,
    stderr=slave_fd,
    close_fds=True,
    start_new_session=True,
)
os.close(slave_fd)

try:
    out = drain_until(b"stub-agent ready", 5.0)
    assert b"stub-agent ready" in out, f"stub did not start: {out!r}"

    for line, expected in [
        (b"state bogus\\r", b"recv: state bogus"),
        (b"state your plan\\r", b"recv: state your plan"),
        (b"state done ok\\r", b"state=done:app=claude"),
        (b"echo still-alive\\r", b"still-alive"),
    ]:
        try:
            os.write(master_fd, line)
        except OSError:
            break
        out += drain_until(expected, 1.5)
        if proc.poll() is not None:
            break

    exit_code = proc.poll()
    sys.stdout.write(json.dumps({"exit_code": exit_code, "out": out.decode("utf-8", errors="replace")}))
finally:
    try:
        os.close(master_fd)
    except OSError:
        pass
    if proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            pass
        proc.wait(timeout=5)
`;
    const res = spawnSync("python3", ["-c", pyScript, process.execPath, STUB_PATH], {
      cwd: dir,
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.exit_code).toBeNull();
    expect(parsed.out).toContain("recv: state bogus");
    expect(parsed.out).toContain("recv: state your plan");
    expect(parsed.out).toContain("state=done:app=claude");
    expect(parsed.out).toContain("still-alive");
  }, 15_000);

  test("R3-2 (real PTY + config): -- barrier blocks prompt flag injection and env.mjs/validateAgentConfigs enforce trailing --", () => {
    const { built } = makeR3GuardFixture("lp-r3-2-cfg-");
    for (const [name, entry] of Object.entries(built.agents)) {
      expect(entry.args[entry.args.length - 1]).toBe("--");
      expect(name.length).toBeGreaterThan(0);
    }

    expectRefusal(
      () =>
        validateAgentConfigs(
          {
            claude: {
              type: "claude",
              command: "exec",
              args: ["env", "CLAUDE_CONFIG_DIR=.lane-parity-agent/claude", "/usr/bin/node", "/opt/stub.mjs", "--agent", "claude"],
              env: {},
            },
          },
          { stubPath: "/opt/stub.mjs", nodePath: "/usr/bin/node" },
        ),
      "non-stub-agent",
    );

    const dir = makeTempDir("lp-r3-2-pty-");
    const injectedFile = join(dir, "injected.txt");
    const cases = [
      ["single-sep", "--mode=agent-exitable"],
      ["double-sep", "--mode=agent-exitable"],
      ["single-sep", "--exit=0"],
      ["double-sep", "--marker=injected.txt"],
      ["single-sep", "--mode=editor"],
      ["single-sep", "--mode"],
    ];
    const pyScript = `
import json, os, pty, select, signal, subprocess, sys, time

node_path, stub_path, cases_json = sys.argv[1:4]
cases = json.loads(cases_json)
results = []

for style, prompt_arg in cases:
    master_fd, slave_fd = pty.openpty()
    def drain_until(needle, timeout_s=3.0):
        buf = b""
        end = time.time() + timeout_s
        while time.time() < end:
            r, _, _ = select.select([master_fd], [], [], max(0.02, min(0.1, end - time.time())))
            if not r:
                continue
            try:
                data = os.read(master_fd, 4096)
            except OSError:
                break
            if not data:
                break
            buf += data
            if needle and needle in buf:
                break
        return buf

    argv = [node_path, stub_path, "--agent", "claude", "--"]
    if style == "double-sep":
        argv.append("--")
    argv.append(prompt_arg)

    proc = subprocess.Popen(
        argv,
        stdin=slave_fd,
        stdout=slave_fd,
        stderr=slave_fd,
        close_fds=True,
        start_new_session=True,
    )
    os.close(slave_fd)
    try:
        out = drain_until(b"stub-agent ready", 4.0)
        if proc.poll() is None:
            os.write(master_fd, b"exit\\r")
            out += drain_until(b"recv: exit", 1.5)
        if proc.poll() is None:
            os.write(master_fd, b"echo still-hardened\\r")
            out += drain_until(b"still-hardened", 1.5)
        results.append({
            "style": style,
            "prompt": prompt_arg,
            "exit_code": proc.poll(),
            "out": out.decode("utf-8", errors="replace"),
        })
    finally:
        try:
            os.close(master_fd)
        except OSError:
            pass
        if proc.poll() is None:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                pass
            proc.wait(timeout=5)

sys.stdout.write(json.dumps(results))
`;

    const res = spawnSync("python3", ["-c", pyScript, process.execPath, STUB_PATH, JSON.stringify(cases)], {
      cwd: dir,
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(0);
    const results = JSON.parse(res.stdout);
    expect(results).toHaveLength(cases.length);
    for (const parsed of results) {
      expect(parsed.exit_code).toBeNull();
      expect(parsed.out).toContain("recv: exit");
      expect(parsed.out).toContain("still-hardened");
    }
    expect(existsSync(injectedFile)).toBe(false);
  }, 15_000);

  test("R3-3: project config panes/windows/layouts require exec + hardened agent mode only", () => {
    const stubCmd = `${process.execPath} ${STUB_PATH}`;
    const opts = {
      allowedAgents: ALLOWED_STUB_AGENTS,
      nodePath: process.execPath,
      stubPath: STUB_PATH,
    };
    const staticOpts = { allowedAgents: ALLOWED_STUB_AGENTS };

    const badExpandedPaneCommands = [
      `${stubCmd} --mode exit --exit 0`,
      `${stubCmd} --print hi`,
      stubCmd,
      STUB_PATH,
      `exec ${STUB_PATH}`,
      `exec ${stubCmd} --mode agent-exitable`,
      `exec ${stubCmd} --mode exit --exit 0`,
      `exec ${stubCmd} --exit 0`,
      `exec ${stubCmd} --print hi`,
      `exec ${stubCmd} --marker m.txt`,
      `exec ${stubCmd} --text hi`,
      `exec ${stubCmd} --mode editor`,
      `exec ${stubCmd} --mode auto-name`,
      `exec ${stubCmd} --name foo`,
    ];

    for (const badCmd of badExpandedPaneCommands) {
      expectRefusal(
        () => validateProjectConfigObject({ panes: [{ command: badCmd }] }, opts),
        "disallowed-project-command",
      );
      expectRefusal(
        () => validateProjectConfigObject({ windows: [{ name: "w1", panes: [{ command: badCmd }] }] }, opts),
        "disallowed-project-command",
      );
      expectRefusal(
        () => validateProjectConfigObject({ layouts: { dev: { panes: [{ command: badCmd }] } } }, opts),
        "disallowed-project-command",
      );
    }

    for (const badStaticCmd of [
      "{stub} --mode exit --exit 0",
      "{stub} --print hi",
      "{stub}",
      "exec {stub} --mode agent-exitable",
    ]) {
      expectRefusal(
        () => validateProjectConfigObject({ panes: [{ command: badStaticCmd }] }, staticOpts),
        "disallowed-project-command",
      );
    }

    // Valid exec + hardened agent mode with trailing -- barrier in panes, windows, layouts
    expect(() =>
      validateProjectConfigObject(
        {
          panes: [
            { command: "<agent>", focus: true },
            { command: `exec ${stubCmd} --` },
            { command: `exec ${stubCmd} --agent stub --` },
            { command: `exec ${stubCmd} --mode agent --agent claude --` },
          ],
          windows: [{ name: "w1", panes: [{ command: `exec ${stubCmd} --agent codex --` }] }],
          layouts: { safe: { panes: [{ command: `exec ${stubCmd} --agent stub --` }] } },
          post_create: [
            "<global>",
            `${stubCmd} --mode print --print ok`,
            `${stubCmd} --mode marker --marker hook.txt --text ok`,
            `${stubCmd} --mode exit --exit 0`,
          ],
        },
        opts,
      ),
    ).not.toThrow();

    // expandCase expands exec {stub} -- cleanly
    const expanded = expandCase(
      {
        name: "pane-expand",
        command: "add",
        setup: [["write", ".workrex.yaml", 'panes:\n  - command: "exec {stub} --agent stub --"\n']],
        argv: ["add", "{prefix}-a"],
        compare: ["exit"],
      },
      { prefix: "lp-1", nodePath: process.execPath, stubPath: STUB_PATH },
    );
    const parsedExpanded = parseYamlStrict(expanded.setup[0][2], ".workrex.yaml");
    expect(() => validateProjectConfigObject(parsedExpanded, opts)).not.toThrow();
  });

  test("R3-4: buildToolEnv clamps SHELL to ALLOWED_SYSTEM_SHELLS and assertLaunchGuard refuses unsafe SHELL", () => {
    const { runDirs, repoDir, realWorkrex, env, runCtx } = makeR3GuardFixture("lp-r3-4-shell-");

    for (const unsafeShell of [
      "/opt/homebrew/bin/fish",
      "/opt/homebrew/bin/nu",
      "/usr/local/bin/elvish",
      "/tmp/.workrex/evil-sh",
      "",
      undefined,
    ]) {
      const builtEnv = buildToolEnv({
        runDirs,
        sourceEnv: { HOME: "/home/tester", PATH: "/usr/bin", SHELL: unsafeShell },
        rexServer: runCtx.rexServer,
        rexSession: "session:run",
        rexBlock: "block:case-1",
      });
      expect(builtEnv.SHELL).toBe("/bin/sh");

      const badEnv = { ...env };
      if (unsafeShell === undefined) {
        delete badEnv.SHELL;
      } else {
        badEnv.SHELL = unsafeShell;
      }
      expectRefusal(
        () =>
          assertLaunchGuard({
            tool: "workrex",
            binaryPath: realWorkrex,
            argv: ["list"],
            cwd: repoDir,
            env: badEnv,
            runCtx,
          }),
        "unsafe-shell",
      );
    }

    for (const safeShell of ["/bin/zsh", "/bin/bash", "/bin/sh"]) {
      const builtEnv = buildToolEnv({
        runDirs,
        sourceEnv: { HOME: "/home/tester", PATH: "/usr/bin", SHELL: safeShell },
        rexServer: runCtx.rexServer,
        rexSession: "session:run",
        rexBlock: "block:case-1",
      });
      expect(builtEnv.SHELL).toBe(safeShell);
      expect(() =>
        assertLaunchGuard({
          tool: "workrex",
          binaryPath: realWorkrex,
          argv: ["list"],
          cwd: repoDir,
          env: builtEnv,
          runCtx,
        }),
      ).not.toThrow();
    }
  });

  test("R3-5: strict project config YAML refuses merge keys, duplicate keys, anchors/tags/directives, non-ASCII in non-comment-only, and invalid UTF-8 bytes", () => {
    const dir = makeTempDir("lp-r3-5-yaml-");
    const repoDir = join(dir, "r");
    mkdirSync(repoDir, { recursive: true });
    const cfgOpts = {
      allowedAgents: ALLOWED_STUB_AGENTS,
      nodePath: process.execPath,
      stubPath: STUB_PATH,
      repoDir,
    };

    const disallowedYamls = [
      'panes: [{ command: "<agent>" }, { split: horizontal, <<: { command: "<agent>" } }]\n',
      'windows:\n  - name: w\n    panes:\n      - <<: { command: "<agent>" }\n',
      'layouts:\n  dev:\n    panes:\n      - "<<": { command: "<agent>" }\n',
      'panes:\n  - \'<<\': { command: "<agent>" }\n',
      'panes:\n  - !!merge "<<": { command: "<agent>" }\n',
      'base: &a\n  command: "<agent>"\npanes:\n  - *a\n',
      "%YAML 1.1\nagent: claude\n",
      "agent: claude\n---\nagent: sh\n",
      "agent: sh\nagent: claude\n",
      'post_create:\n  - "sh -c id"\npost_create: []\n',
      'panes:\n  - command: "sh"\n    command: "<agent>"\n',
      'panes: [{ command: "sh", command: "<agent>" }]\n',
    ];

    for (const badYaml of disallowedYamls) {
      expectRefusal(() => parseYamlStrict(badYaml, ".workrex.yaml"), "invalid-project-config");
      writeFileSync(join(repoDir, ".workrex.yaml"), badYaml, "utf8");
      expectRefusal(() => assertProjectConfigsSafe(cfgOpts), "invalid-project-config");
    }

    // Non-ASCII in non-comment-only config (comment line or block scalar) refuses with disallowed-character
    for (const nonAsciiCfg of [
      "# caf\u00e9\nagent: claude\n",
      "notes: |\n  # caf\u00e9\nagent: claude\n",
    ]) {
      expectRefusal(() => parseYamlStrict(nonAsciiCfg, ".workrex.yaml"), "disallowed-character");
      writeFileSync(join(repoDir, ".workrex.yaml"), nonAsciiCfg, "utf8");
      expectRefusal(() => assertProjectConfigsSafe(cfgOpts), "disallowed-character");
    }

    // Raw invalid UTF-8 bytes [0x80, 0xFF] on a # line in BOTH comment-only and non-comment-only files
    const invalidUtf8CommentOnly = Buffer.from([0x23, 0x20, 0x80, 0xff, 0x0a]);
    const invalidUtf8WithConfig = Buffer.concat([
      invalidUtf8CommentOnly,
      Buffer.from("agent: claude\n", "utf8"),
    ]);
    const bomCommentOnly = Buffer.from([0xef, 0xbb, 0xbf, 0x23, 0x20, 0x6f, 0x6b, 0x0a]);

    for (const badBuf of [invalidUtf8CommentOnly, invalidUtf8WithConfig, bomCommentOnly]) {
      expectRefusal(() => parseYamlStrict(badBuf, ".workrex.yaml"), "disallowed-character");
      writeFileSync(join(repoDir, ".workrex.yaml"), badBuf);
      expectRefusal(() => assertProjectConfigsSafe(cfgOpts), "disallowed-character");
    }

    // Valid comment-only UTF-8 with emoji still passes (B3)
    writeFileSync(join(repoDir, ".workrex.yaml"), "# icons: \u{1f916} working\n# agent: claude\n", "utf8");
    expect(() => assertProjectConfigsSafe(cfgOpts)).not.toThrow();
  });

  test("R3-7: run -- {stub} refuses shell metacharacters and enforces FREE_TEXT_MAX_LENGTH on --print and --text everywhere", () => {
    for (const argv of [
      ["run", "{prefix}-a", "--", "{stub}", "--mode", "print", "--print", "; touch /tmp/pwned"],
      ["run", "{prefix}-a", "--", "{stub}", "--print", "$(id)"],
      ["run", "{prefix}-a", "--", "{stub}", "--text", "; id"],
      ["run", "{prefix}-a", "--", "{stub}", "--print", "`id`"],
    ]) {
      expect(classifyInvocation(argv)).toMatchObject({
        kind: "refuse",
        code: "disallowed-run-command",
      });
    }

    const huge = "a".repeat(100_000);
    expect(classifyInvocation(["run", "{prefix}-a", "--", "{stub}", "--print", huge])).toMatchObject({
      kind: "refuse",
      code: "text-too-long",
    });
    expect(classifyInvocation(["run", "{prefix}-a", "--", "{stub}", "--text", huge])).toMatchObject({
      kind: "refuse",
      code: "text-too-long",
    });

    const stubCmd = `${process.execPath} ${STUB_PATH}`;
    expectRefusal(
      () =>
        validateProjectConfigObject(
          { post_create: [`${stubCmd} --print ${huge}`] },
          { allowedAgents: ALLOWED_STUB_AGENTS, nodePath: process.execPath, stubPath: STUB_PATH },
        ),
      "text-too-long",
    );
  });

  test("Notes: validateCase refuses absolute/..-escaping option paths early and agent-exitable preserves exit code N", () => {
    for (const argv of [
      ["add", "{prefix}-a", "-P", "/etc/passwd"],
      ["add", "{prefix}-a", "-P", "../escape.md"],
      ["add", "{prefix}-a", "--config", "/tmp/evil.yaml"],
      ["add", "{prefix}-a", "--config", "../../evil.yaml"],
      ["send", "{prefix}-a", "-f", "/etc/passwd"],
      ["send", "{prefix}-a", "-f", "../escape.txt"],
    ]) {
      expectRefusal(
        () =>
          validateCase({
            name: "bad-static-path",
            command: argv[0],
            setup: [],
            argv,
            compare: ["exit"],
          }),
        "unsafe-option-path",
      );
    }

    const exitRes = spawnSync("node", [STUB_PATH, "--mode", "agent-exitable", "--agent", "claude"], {
      input: "exit 7\n",
      encoding: "utf8",
    });
    expect(exitRes.error).toBeUndefined();
    expect(exitRes.status).toBe(7);
  });
});

describe("R3 Strike 2 fixes: R3-8..R3-10 + YAML comma and PATH notes", () => {
  const makeGuardFixture = (prefix) => {
    const root = makeTempDir(prefix);
    const runDirs = {
      config: join(root, "c"),
      state: join(root, "s"),
      cache: join(root, "k"),
      claude: join(root, "cl"),
      codex: join(root, "cx"),
      grok: join(root, "gr"),
      pi: join(root, "pi"),
      tmp: join(root, "t"),
      helperHome: join(root, "h"),
    };
    const repoDir = join(root, "r");
    const worktreeDir = join(root, "w");
    const sockDir = join(root, "sock");
    for (const d of [...Object.values(runDirs), repoDir, worktreeDir, sockDir]) {
      mkdirSync(d, { recursive: true });
    }
    buildToolConfigs({
      xdgConfigHome: runDirs.config,
      stubPath: STUB_PATH,
      nodePath: process.execPath,
      worktreeDir,
    });
    const rexServer = `unix://${join(sockDir, "s.sock")}`;
    const env = buildToolEnv({
      runDirs,
      sourceEnv: { HOME: "/home/tester", PATH: "/usr/bin:/bin", SHELL: "/bin/sh" },
      rexServer,
      rexSession: "session:run",
      rexBlock: "block:case-1",
    });
    const realWorkrex = join(root, "workrex-bin");
    writeFakeNativeBinary(realWorkrex);
    const runCtx = {
      runRoot: root,
      repoDir,
      worktreeDir,
      ownedDirs: [...Object.values(runDirs), repoDir, worktreeDir],
      rexServer,
      socketDir: sockDir,
      isRexServerRunning: () => true,
      nodeRoots: [],
      callerRexSession: "session:caller",
      callerRexBlock: "block:caller",
      activeRexSession: "session:run",
      activeRexBlock: "block:case-1",
      allowedAgents: ALLOWED_STUB_AGENTS,
      nodePath: process.execPath,
      stubPath: STUB_PATH,
    };
    return { root, runDirs, repoDir, worktreeDir, sockDir, realWorkrex, env, runCtx };
  };

  test("R3-8: --branch-template refuses shell metacharacters and whitespace outside {{ ... }} with invalid-name while allowing safe templates", () => {
    const badTemplates = [
      "a$(touch${IFS}pwned)",
      "a`touch${IFS}pwned`",
      "{{base_name}}$(id>pwned)",
      "a;id",
      "a b",
      "a'b",
      'a"b',
      "a|b",
      "a>b",
      "a<b",
      "a\\b",
      "a&b",
      "{{ base name }}",
      "{{  base_name  }}",
      "{{$(id)}}",
      "{{unknown_var}}",
      "-leading-dash",
      "a/../b",
      "a//b",
      "a.lock",
      "a@{b}",
      "a{foo}",
      "{{base_name}} ",
      " {{base_name}}",
    ];

    for (const bad of badTemplates) {
      expect(classifyInvocation(["add", "--branch-template", bad, "{prefix}-a"])).toMatchObject({
        kind: "refuse",
        code: "invalid-name",
      });
      expectRefusal(
        () =>
          validateCase({
            name: "bad-branch-tpl",
            command: "add",
            setup: [],
            argv: ["add", "--branch-template", bad, "{prefix}-a"],
            compare: ["exit"],
          }),
        "invalid-name",
      );
    }

    const validTemplates = [
      "{prefix}-{{base_name}}",
      "feat/{{ base_name }}-{{ index }}",
      "{{base_name}}",
      "{prefix}/{{agent}}-{{index}}",
      "{prefix}/{{ num }}-{{ input }}",
      "simple-branch",
    ];
    expect(BRANCH_TEMPLATE_VARIABLES).toEqual(["base_name", "agent", "num", "index", "input"]);
    for (const good of validTemplates) {
      expect(classifyInvocation(["add", "--branch-template", good, "{prefix}-a"]).kind).toBe("both");
      const expanded = expandCase(
        {
          name: "good-branch-tpl",
          command: "add",
          setup: [],
          argv: ["add", "--branch-template", good, "{prefix}-a"],
          compare: ["exit"],
        },
        { prefix: "lp-1", nodePath: process.execPath, stubPath: STUB_PATH },
      );
      expect(classifyInvocation(expanded.argv).kind).toBe("both");
    }

    // Audit spot-checks: Rule 4 refuses forbidden characters and leading '-' across all classes
    for (const [argv, code] of [
      [["add", "--pr", "123$(id)"], "disallowed-program-option"],
      [["add", "--foreach", "var:a$(id)", "{prefix}-a"], "invalid-name"],
      [["add", "--foreach", "a:1;b:2", "{prefix}-a"], "invalid-name"],
      [["add", "--fork=s$(id)", "{prefix}-a"], "invalid-name"],
      [["add", "--remote", "r;id", "{prefix}-a"], "invalid-name"],
      [["add", "a`id`"], "invalid-name"],
      [["status", "a$(id)"], "invalid-name"],
      [["add", "-p", "--mode=agent-exitable", "{prefix}-a"], "disallowed-character"],
      [["add", "-p", "hello $(id)", "{prefix}-a"], "disallowed-character"],
      [["send", "{prefix}-a", "--mode=agent-exitable"], "disallowed-option"],
      [["send", "{prefix}-a", "--", "--mode=agent-exitable"], "disallowed-character"],
      [["send", "{prefix}-a", "hello; id"], "disallowed-character"],
      [["add", "-P", "a$(id).md", "{prefix}-a"], "unsafe-option-path"],
      [["add", "--config", "a;b.yaml", "{prefix}-a"], "unsafe-option-path"],
      [["run", "{prefix}-a", "--", "{stub}", "--print", "-bad"], "disallowed-run-command"],
      [["run", "{prefix}-a", "--", "{stub}", "--exit", "-1"], "disallowed-run-command"],
    ]) {
      expect(classifyInvocation(argv)).toMatchObject({ kind: "refuse", code });
    }
    expectRefusal(() => validateSetupStep(["commit", "-leading-dash"]), "disallowed-character");
    expectRefusal(() => validateSetupStep(["commit", "msg; id"]), "disallowed-character");
    expectRefusal(() => validateSetupStep(["write", "a$(id).txt", "ok"]), "disallowed-write-path");
    expectRefusal(() => validateSetupStep(["write", "-bad.txt", "ok"]), "disallowed-write-path");
    expect(classifyInvocation(["add", "-p", "Fix bug: step 1, step 2", "{prefix}-a"]).kind).toBe("both");
    expect(classifyInvocation(["send", "{prefix}-a", "hello: a, b"]).kind).toBe("both");
  });

  test("R3-9: project config exec {stub} panes require trailing -- barrier and resist grok/muse prompt flag injection on real PTY", () => {
    const stubCmd = `${process.execPath} ${STUB_PATH}`;
    const opts = {
      allowedAgents: ALLOWED_STUB_AGENTS,
      nodePath: process.execPath,
      stubPath: STUB_PATH,
    };
    const staticOpts = { allowedAgents: ALLOWED_STUB_AGENTS };

    for (const badExpanded of [
      `exec ${stubCmd}`,
      `exec ${stubCmd} --agent stub`,
      `exec ${stubCmd} --mode agent --agent claude`,
      `exec ${stubCmd} -- --extra`,
      `exec ${stubCmd} -- --agent stub`,
      `exec ${stubCmd} -- --`,
      `exec ${stubCmd} --agent --`,
    ]) {
      expectRefusal(
        () => validateProjectConfigObject({ panes: [{ command: badExpanded }] }, opts),
        "disallowed-project-command",
      );
      expectRefusal(
        () =>
          validateProjectConfigObject(
            { windows: [{ name: "w1", panes: [{ command: badExpanded }] }] },
            opts,
          ),
        "disallowed-project-command",
      );
      expectRefusal(
        () =>
          validateProjectConfigObject(
            { layouts: { dev: { panes: [{ command: badExpanded }] } } },
            opts,
          ),
        "disallowed-project-command",
      );
    }

    for (const badStatic of [
      "exec {stub}",
      "exec {stub} --agent claude",
      "exec {stub} -- --extra",
      "exec {stub} -- --",
    ]) {
      expectRefusal(
        () => validateProjectConfigObject({ panes: [{ command: badStatic }] }, staticOpts),
        "disallowed-project-command",
      );
    }

    // Valid pane commands WITH trailing -- pass static and expanded validation
    expect(() =>
      validateProjectConfigObject(
        {
          panes: [{ command: "exec {stub} --" }, { command: "exec {stub} --agent claude --" }],
          windows: [{ name: "w1", panes: [{ command: "exec {stub} --agent codex --" }] }],
          layouts: { safe: { panes: [{ command: "exec {stub} --agent stub --" }] } },
        },
        staticOpts,
      ),
    ).not.toThrow();

    expect(() =>
      validateProjectConfigObject(
        {
          panes: [
            { command: `exec ${stubCmd} --` },
            { command: `exec ${stubCmd} --agent stub --` },
            { command: `exec ${stubCmd} --mode agent --agent claude --` },
          ],
          windows: [{ name: "w1", panes: [{ command: `exec ${stubCmd} --agent codex --` }] }],
          layouts: { safe: { panes: [{ command: `exec ${stubCmd} --agent stub --` }] } },
        },
        opts,
      ),
    ).not.toThrow();

    // Hooks and run -- {stub} continue to refuse trailing --
    expectRefusal(
      () => validateProjectConfigObject({ post_create: [`${stubCmd} --marker m.txt --`] }, opts),
      "disallowed-project-command",
    );
    expect(classifyInvocation(["run", "{prefix}-a", "--", "{stub}", "--print", "hi", "--"])).toMatchObject({
      kind: "refuse",
      code: "disallowed-run-command",
    });

    // expandCase expands bare "exec {stub} --" with --mode agent -- so Bun never eats a leading --
    const expandedBare = expandCase(
      {
        name: "pane-expand-bare",
        command: "add",
        setup: [["write", ".workrex.yaml", 'panes:\n  - command: "exec {stub} --"\n']],
        argv: ["add", "{prefix}-a"],
        compare: ["exit"],
      },
      { prefix: "lp-1", nodePath: process.execPath, stubPath: STUB_PATH },
    );
    const parsedBare = parseYamlStrict(expandedBare.setup[0][2], ".workrex.yaml");
    expect(() => validateProjectConfigObject(parsedBare, opts)).not.toThrow();

    // Real PTY test: both expanded "exec {stub} --" (under process.execPath) and "exec node <stub> --" stay alive under flag-like prompts
    const dir = makeTempDir("lp-r3-9-pty-");
    const expandedBareCmd = parsedBare.panes[0].command;
    const nodeBareCmd = `exec node "${STUB_PATH}" --`;
    const pyScript = `
import json, os, pty, select, signal, subprocess, sys, time

cwd, cmd1, cmd2 = sys.argv[1], sys.argv[2], sys.argv[3]
payloads = ["--mode=agent-exitable", "--marker=injected.txt", "--exit=0", "--mode"]
results = []

for base_cmd in (cmd1, cmd2):
    for payload in payloads:
        prompt_path = os.path.join(cwd, "PROMPT.md")
        with open(prompt_path, "w") as f:
            f.write(payload)
        cmd = f'{base_cmd} "$(cat PROMPT.md)"'
        master_fd, slave_fd = pty.openpty()
        proc = subprocess.Popen(
            ["/bin/sh", "-c", cmd],
            cwd=cwd,
            stdin=slave_fd,
            stdout=slave_fd,
            stderr=slave_fd,
            close_fds=True,
            start_new_session=True,
        )
        os.close(slave_fd)
        def drain_until(needle, timeout_s=3.0):
            buf = b""
            end = time.time() + timeout_s
            while time.time() < end:
                r, _, _ = select.select([master_fd], [], [], max(0.02, min(0.1, end - time.time())))
                if not r:
                    continue
                try:
                    data = os.read(master_fd, 4096)
                except OSError:
                    break
                if not data:
                    break
                buf += data
                if needle and needle in buf:
                    break
            return buf.decode("utf-8", "replace")

        ready = drain_until(b"stub-agent ready", 4.0)
        after_exit = ""
        if proc.poll() is None:
            os.write(master_fd, b"exit\\r")
            after_exit = drain_until(b"recv: exit", 1.5)
        alive = proc.poll() is None
        if alive:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                pass
            proc.wait(timeout=5)
        os.close(master_fd)
        results.append({
            "payload": payload,
            "ready": ready,
            "after_exit": after_exit,
            "alive": alive,
            "marker_exists": os.path.exists(os.path.join(cwd, "injected.txt")),
        })

print(json.dumps(results))
`;
    const pyRes = spawnSync("python3", ["-c", pyScript, dir, expandedBareCmd, nodeBareCmd], {
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(pyRes.error).toBeUndefined();
    expect(pyRes.status).toBe(0);
    const results = JSON.parse(pyRes.stdout);
    expect(results.length).toBe(8);
    for (const r of results) {
      expect(r.alive).toBe(true);
      expect(r.ready).toContain("stub-agent ready");
      expect(r.after_exit).toContain("recv: exit");
      expect(r.marker_exists).toBe(false);
    }
  });

  test("R3-10: nested setup writes work on macOS (/var -> /private/var), missing nested --config passes, and external/dangling/loop symlinks refuse", async () => {
    const dir = makeTempDir("lp-r3-10-runner-");
    const workrexBin = join(dir, "workrex");
    writeFakeNativeBinary(workrexBin);
    const laneEntryPath = join(dir, "lane.mjs");
    writeFileSync(laneEntryPath, "console.log('ok');\n", "utf8");

    // 1. Nested setup write ("src/sub/file.txt") succeeds on macOS temp dirs (/var/folders -> /private/var/folders)
    let seenNestedContent = null;
    const writeRes = await runParity({
      cases: [
        {
          name: "nested-write",
          command: "list",
          setup: [["write", "src/sub/file.txt", "hi\n"]],
          argv: ["list"],
          compare: ["exit", "files"],
        },
      ],
      only: "workrex",
      workrexPath: workrexBin,
      laneEntry: { path: laneEntryPath, exists: false },
      rex: createFakeRex().adapter,
      sourceEnv: { HOME: "/home/tester", PATH: "/usr/bin:/bin", SHELL: "/bin/sh" },
      execTool: ({ cwd }) => {
        seenNestedContent = readFileSync(join(cwd, "src", "sub", "file.txt"), "utf8");
        return { code: 0, stdout: "ok\n", stderr: "" };
      },
    });
    expect(writeRes.exitCode).toBe(0);
    expect(seenNestedContent).toBe("hi\n");

    // 2. Non-existent nested --config sub/missing.yaml passes assertProjectConfigsSafe on macOS
    let reachedMissingConfigTool = false;
    const missingCfgRes = await runParity({
      cases: [
        {
          name: "missing-nested-config",
          command: "add",
          setup: [],
          argv: ["add", "--config", "sub/missing.yaml", "{prefix}-a"],
          compare: ["exit"],
        },
      ],
      only: "workrex",
      workrexPath: workrexBin,
      laneEntry: { path: laneEntryPath, exists: false },
      rex: createFakeRex().adapter,
      sourceEnv: { HOME: "/home/tester", PATH: "/usr/bin:/bin", SHELL: "/bin/sh" },
      execTool: () => {
        reachedMissingConfigTool = true;
        return { code: 1, stdout: "", stderr: "config not found" };
      },
    });
    expect(missingCfgRes.exitCode).toBe(0);
    expect(reachedMissingConfigTool).toBe(true);

    // 3. Symlink-escape / dangling-symlink / symlink-loop refusals in project-config and assertLaunchGuard
    const { repoDir, worktreeDir, realWorkrex, env, runCtx } = makeGuardFixture("lp-r3-10-guard-");
    const outsideDir = makeTempDir("lp-r3-10-out-");
    const cfgBaseOpts = {
      allowedAgents: ALLOWED_STUB_AGENTS,
      nodePath: process.execPath,
      stubPath: STUB_PATH,
      repoDir,
      worktreeDir,
    };

    symlinkSync(outsideDir, join(repoDir, "extdir"));
    symlinkSync(join(outsideDir, "nonexistent"), join(repoDir, "dangling"));
    symlinkSync("loopB", join(repoDir, "loopA"));
    symlinkSync("loopA", join(repoDir, "loopB"));
    const outsideSub = join(outsideDir, "sub");
    mkdirSync(outsideSub, { recursive: true });
    symlinkSync(outsideSub, join(repoDir, "extsub"));
    writeFileSync(join(repoDir, "real-inside.md"), "ok\n", "utf8");
    symlinkSync("real-inside.md", join(repoDir, "inside-link.md"));

    // assertProjectConfigsSafe refuses external-symlink nested --config, dangling --config, loop --config, and inside symlink
    expectRefusal(
      () => assertProjectConfigsSafe({ ...cfgBaseOpts, configPaths: ["extdir/missingdir/cfg.yaml"] }),
      "unsafe-project-config",
    );
    expectRefusal(
      () => assertProjectConfigsSafe({ ...cfgBaseOpts, configPaths: ["dangling/sub/cfg.yaml"] }),
      "unsafe-project-config",
    );
    expectRefusal(
      () => assertProjectConfigsSafe({ ...cfgBaseOpts, configPaths: ["loopA/cfg.yaml"] }),
      "unsafe-project-config",
    );
    expectRefusal(
      () => assertProjectConfigsSafe({ ...cfgBaseOpts, configPaths: ["inside-link.md"] }),
      "unsafe-project-config",
    );

    // assertProjectConfigsSafe refuses worktree_dir pointing through dangling symlink or loop
    writeFileSync(join(repoDir, ".workrex.yaml"), "worktree_dir: dangling/sub\n", "utf8");
    expectRefusal(() => assertProjectConfigsSafe(cfgBaseOpts), "unsafe-project-path");
    writeFileSync(join(repoDir, ".workrex.yaml"), "worktree_dir: loopA/sub\n", "utf8");
    expectRefusal(() => assertProjectConfigsSafe(cfgBaseOpts), "unsafe-project-path");
    rmSync(join(repoDir, ".workrex.yaml"));

    // assertLaunchGuard refuses ANY symlink below repoDir (dangling, loop, external, inside) and .. / . / empty segments
    for (const argv of [
      ["add", "lp-1-a", "-P", "dangling/prompt.md"],
      ["add", "lp-1-a", "--config", "dangling/cfg.yaml"],
      ["send", "lp-1-a", "-f", "dangling/msg.txt"],
      ["add", "lp-1-a", "-P", "loopA/file.md"],
      ["add", "lp-1-a", "--config", "extdir/missingdir/cfg.yaml"],
      ["add", "lp-1-a", "-P", "extsub/../secret.md"],
      ["add", "lp-1-a", "-P", "inside-link.md"],
      ["add", "lp-1-a", "-P", "./real-inside.md"],
      ["add", "lp-1-a", "-P", "sub//prompt.md"],
    ]) {
      expectRefusal(
        () =>
          assertLaunchGuard({
            tool: "workrex",
            binaryPath: realWorkrex,
            argv,
            cwd: repoDir,
            env,
            runCtx,
          }),
        "unsafe-option-path",
      );
    }
  });

  test("Note 1 (R3 S2): block plain YAML scalars allow commas while flow syntax still splits on commas", () => {
    const stubCmd = `${process.execPath} ${STUB_PATH}`;
    const yamlBlockPathComma = "files:\n  copy:\n    - dir/a,b.txt\n";
    expect(parseYamlStrict(yamlBlockPathComma, ".workrex.yaml")).toEqual({
      files: { copy: ["dir/a,b.txt"] },
    });
    // Under Rule 4, commas in file paths are still refused by validateProjectConfigObject
    expectRefusal(
      () =>
        validateProjectConfigObject(parseYamlStrict(yamlBlockPathComma, ".workrex.yaml"), {
          allowedAgents: ALLOWED_STUB_AGENTS,
          nodePath: process.execPath,
          stubPath: STUB_PATH,
        }),
      "unsafe-project-path",
    );

    const yamlWithFreeTextCommas = [
      "post_create:",
      `  - ${stubCmd} --print a,b`,
      "status_icons:",
      "  working: run,ok",
    ].join("\n") + "\n";

    const parsed = parseYamlStrict(yamlWithFreeTextCommas, ".workrex.yaml");
    expect(parsed).toEqual({
      post_create: [`${stubCmd} --print a,b`],
      status_icons: { working: "run,ok" },
    });
    expect(() =>
      validateProjectConfigObject(parsed, {
        allowedAgents: ALLOWED_STUB_AGENTS,
        nodePath: process.execPath,
        stubPath: STUB_PATH,
      }),
    ).not.toThrow();

    // Flow sequences and mappings still split on commas cleanly
    expect(
      parseYamlStrict("files: { copy: [a.txt, b.txt] }\n", ".workrex.yaml"),
    ).toEqual({ files: { copy: ["a.txt", "b.txt"] } });
  });

  test("Note 2 (R3 S2): scrubPath drops and assertLaunchGuard refuses empty or relative PATH segments", () => {
    const cleanDir = makeTempDir("lp-path-clean-");
    expect(scrubPath(`.:bin:./tools::${cleanDir}:`)).toBe(cleanDir);

    const { repoDir, realWorkrex, env, runCtx } = makeGuardFixture("lp-r3-path-note-");
    for (const badPath of [
      "",
      ":/usr/bin",
      "/usr/bin:",
      "/usr/bin::/bin",
      ".:/usr/bin",
      "bin:/usr/bin",
      "/usr/bin:./local",
    ]) {
      expectRefusal(
        () =>
          assertLaunchGuard({
            tool: "workrex",
            binaryPath: realWorkrex,
            argv: ["list"],
            cwd: repoDir,
            env: { ...env, PATH: badPath },
            runCtx,
          }),
        "forbidden-path-entry",
      );
    }
  });
});

describe("issue #179 follow-ups: items 1-5", () => {
  test.skipIf(process.platform === "win32")(
    "item 1: SIGINT, SIGTERM, and SIGHUP stop the run's Rex server, remove both temp dirs, and re-raise the signal",
    async () => {
      for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
        const dir = makeTempDir(`lp-179-sig-${sig.toLowerCase()}-`);
        const stateFile = join(dir, "state.json");
        const fakeRexBin = join(dir, "fake-rex");
        const fakeLane = join(dir, "lane.mjs");
        const baselineFile = join(dir, "baseline.json");
        const runnerDriver = join(dir, "drive.mjs");

        writeFileSync(
          baselineFile,
          JSON.stringify({ version: 1, cases: { "sig-case": { exit: 0, stdout: "" } } }),
          "utf8",
        );

        writeWrapperScript(
          fakeRexBin,
          `#!${process.execPath}
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const args = process.argv.slice(2);
const statePath = ${JSON.stringify(stateFile)};
const updateState = (patch) => {
  let prev = {};
  try {
    if (existsSync(statePath)) prev = JSON.parse(readFileSync(statePath, "utf8"));
  } catch {}
  writeFileSync(statePath, JSON.stringify({ ...prev, ...patch }), "utf8");
};

if (args[0] === "server" && args[1] === "run") {
  const listenIdx = args.indexOf("--listen");
  const addr = args[listenIdx + 1] ?? "";
  const sockPath = addr.replace(/^unix:\\/\\//, "");
  const socketDir = dirname(sockPath);
  writeFileSync(sockPath, "", "utf8");
  updateState({ serverPid: process.pid, socketDir });
  process.on("SIGTERM", () => process.exit(0));
  setInterval(() => {}, 10_000);
} else if (args.includes("whoami")) {
  process.stdout.write(JSON.stringify({ ok: true }) + "\\n");
  process.exit(0);
} else if (args.includes("api") && args.includes("call")) {
  const method = args[args.indexOf("call") + 1];
  if (method === "session.create") {
    process.stdout.write(JSON.stringify({ session_id: "session:11111111-1111-4111-8111-111111111111" }) + "\\n");
  } else if (method === "session.new_window") {
    process.stdout.write(JSON.stringify({ window_id: "window:1", block_id: "block:11111111-1111-4111-8111-111111111111" }) + "\\n");
  } else if (method === "session.list") {
    process.stdout.write(JSON.stringify({ sessions: [] }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({}) + "\\n");
  }
  process.exit(0);
} else {
  process.stdout.write(JSON.stringify({}) + "\\n");
  process.exit(0);
}
`,
        );

        writeFileSync(
          fakeLane,
          `import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const statePath = ${JSON.stringify(stateFile)};
const runRoot = resolve(process.env.TMPDIR, "..", "..");
let prev = {};
try {
  if (existsSync(statePath)) prev = JSON.parse(readFileSync(statePath, "utf8"));
} catch {}
writeFileSync(statePath, JSON.stringify({ ...prev, toolPid: process.pid, runRoot, ready: true }), "utf8");
setInterval(() => {}, 10_000);
`,
          "utf8",
        );

        writeFileSync(
          runnerDriver,
          `import { runParity } from ${JSON.stringify(join(REPO_ROOT, "tools", "lane-parity.mjs"))};

await runParity({
  cases: [{ name: "sig-case", command: "list", setup: [], argv: ["list"], compare: ["exit"] }],
  baseline: ${JSON.stringify(baselineFile)},
  laneEntry: { path: ${JSON.stringify(fakeLane)}, exists: true },
  nodePath: process.execPath,
  rexBin: ${JSON.stringify(fakeRexBin)},
  verifyPaneIsolation: async () => undefined,
  sourceEnv: { HOME: ${JSON.stringify(dir)}, PATH: "/usr/bin:/bin" },
});
`,
          "utf8",
        );

        const child = spawn(process.execPath, [runnerDriver], {
          cwd: REPO_ROOT,
          stdio: ["ignore", "pipe", "pipe"],
        });

        let observed = null;
        try {
          const waitDeadline = Date.now() + 8_000;
          while (Date.now() < waitDeadline) {
            if (existsSync(stateFile)) {
              try {
                const parsed = JSON.parse(readFileSync(stateFile, "utf8"));
                if (parsed.ready && parsed.serverPid && parsed.socketDir && parsed.runRoot) {
                  observed = parsed;
                  break;
                }
              } catch {
              }
            }
            await new Promise((r) => setTimeout(r, 50));
          }
          expect(observed).not.toBeNull();
          expect(isPidAlive(observed.serverPid)).toBe(true);
          expect(existsSync(observed.socketDir)).toBe(true);
          expect(existsSync(observed.runRoot)).toBe(true);

          child.kill(sig);

          const exitInfo = await new Promise((resolveExit, rejectExit) => {
            const t = setTimeout(() => {
              try {
                child.kill("SIGKILL");
              } catch {
              }
              rejectExit(new Error(`child did not exit after ${sig}`));
            }, 8_000);
            child.once("exit", (code, signal) => {
              clearTimeout(t);
              resolveExit({ code, signal });
            });
          });

          expect(exitInfo.signal).toBe(sig);
          expect(isPidAlive(observed.serverPid)).toBe(false);
          expect(isPidAlive(observed.toolPid)).toBe(false);
          expect(existsSync(observed.socketDir)).toBe(false);
          expect(existsSync(observed.runRoot)).toBe(false);
        } finally {
          try {
            child.kill("SIGKILL");
          } catch {
          }
          if (observed?.serverPid && isPidAlive(observed.serverPid)) {
            try {
              process.kill(observed.serverPid, "SIGKILL");
            } catch {
            }
          }
          if (observed?.toolPid && isPidAlive(observed.toolPid)) {
            try {
              process.kill(observed.toolPid, "SIGKILL");
            } catch {
            }
          }
          if (observed?.socketDir && existsSync(observed.socketDir)) {
            rmSync(observed.socketDir, { recursive: true, force: true });
          }
          if (observed?.runRoot && existsSync(observed.runRoot)) {
            rmSync(observed.runRoot, { recursive: true, force: true });
          }
        }
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "item 1: interrupting a two-tool --write-baseline run mid-first-tool neither starts the second tool nor writes a partial baseline",
    async () => {
      const dir = makeTempDir("lp-179-sig-twotool-");
      const stateFile = join(dir, "state.json");
      const fakeRexBin = join(dir, "fake-rex");
      const fakeLane = join(dir, "lane.mjs");
      const fakeWorkrex = writeFakeNativeBinary(join(dir, "workrex-fake"));
      const outBaseline = join(dir, "out-baseline.json");
      const driverFile = join(dir, "drive.mjs");

      writeFileSync(
        fakeLane,
        `import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const statePath = ${JSON.stringify(stateFile)};
const runRoot = resolve(process.env.TMPDIR, "..", "..");
let prev = {};
try {
  if (existsSync(statePath)) prev = JSON.parse(readFileSync(statePath, "utf8"));
} catch {}
writeFileSync(statePath, JSON.stringify({ ...prev, toolPid: process.pid, runRoot, ready: true }), "utf8");
setInterval(() => {}, 10_000);
`,
        "utf8",
      );

      writeWrapperScript(
        fakeRexBin,
        `#!${process.execPath}
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const args = process.argv.slice(2);
const statePath = ${JSON.stringify(stateFile)};
const updateState = (patch) => {
  let prev = {};
  try {
    if (existsSync(statePath)) prev = JSON.parse(readFileSync(statePath, "utf8"));
  } catch {}
  writeFileSync(statePath, JSON.stringify({ ...prev, ...patch }), "utf8");
};

if (args[0] === "server" && args[1] === "run") {
  const addr = args[args.indexOf("--listen") + 1] ?? "";
  const sockPath = addr.replace(/^unix:\\/\\//, "");
  writeFileSync(sockPath, "", "utf8");
  updateState({ serverPid: process.pid, socketDir: dirname(sockPath) });
  process.on("SIGTERM", () => setTimeout(() => process.exit(0), 200));
  setInterval(() => {}, 10_000);
} else if (args.includes("whoami")) {
  process.stdout.write(JSON.stringify({ ok: true }) + "\\n");
  process.exit(0);
} else if (args.includes("api") && args.includes("call")) {
  const method = args[args.indexOf("call") + 1];
  if (method === "session.create") {
    process.stdout.write(JSON.stringify({ session_id: "session:33333333-3333-4333-8333-333333333333" }) + "\\n");
  } else if (method === "session.new_window") {
    process.stdout.write(JSON.stringify({ window_id: "window:1", block_id: "block:33333333-3333-4333-8333-333333333333" }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ sessions: [] }) + "\\n");
  }
  process.exit(0);
} else {
  process.stdout.write(JSON.stringify({}) + "\\n");
  process.exit(0);
}
`,
      );

      writeFileSync(
        driverFile,
        `import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { runParity } from ${JSON.stringify(join(REPO_ROOT, "tools", "lane-parity.mjs"))};

const statePath = ${JSON.stringify(stateFile)};
const updateState = (patch) => {
  let prev = {};
  try {
    if (existsSync(statePath)) prev = JSON.parse(readFileSync(statePath, "utf8"));
  } catch {}
  writeFileSync(statePath, JSON.stringify({ ...prev, ...patch }), "utf8");
};

const lines = [];
await runParity({
  cases: [{ name: "two-tool-case", command: "list", setup: [], argv: ["list"], compare: ["exit"] }],
  workrexPath: ${JSON.stringify(fakeWorkrex)},
  laneEntry: { path: ${JSON.stringify(fakeLane)}, exists: true },
  nodePath: process.execPath,
  rexBin: ${JSON.stringify(fakeRexBin)},
  verifyPaneIsolation: async () => undefined,
  onLine: (line) => {
    lines.push(line);
    updateState({ lines });
  },
  sourceEnv: { HOME: ${JSON.stringify(dir)}, PATH: "/usr/bin:/bin" },
});
`,
        "utf8",
      );

      const child = spawn(process.execPath, [driverFile], {
        cwd: REPO_ROOT,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let observed = null;
      try {
        const deadline = Date.now() + 8_000;
        while (Date.now() < deadline) {
          if (existsSync(stateFile)) {
            try {
              const parsed = JSON.parse(readFileSync(stateFile, "utf8"));
              if (parsed.ready && parsed.serverPid && parsed.socketDir && parsed.runRoot) {
                observed = parsed;
                break;
              }
            } catch {
            }
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(observed).not.toBeNull();

        child.kill("SIGTERM");

        const exitInfo = await new Promise((resolveExit, rejectExit) => {
          const t = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
            }
            rejectExit(new Error("two-tool child did not exit after SIGTERM"));
          }, 8_000);
          child.once("exit", (code, signal) => {
            clearTimeout(t);
            resolveExit({ code, signal });
          });
        });

        const finalState = JSON.parse(readFileSync(stateFile, "utf8"));
        expect(exitInfo.signal).toBe("SIGTERM");
        expect(finalState.lines ?? []).toEqual([]);
        expect(isPidAlive(finalState.serverPid)).toBe(false);
        expect(isPidAlive(finalState.toolPid)).toBe(false);
        expect(existsSync(finalState.socketDir)).toBe(false);
        expect(existsSync(finalState.runRoot)).toBe(false);
      } finally {
        try {
          child.kill("SIGKILL");
        } catch {
        }
        if (observed?.serverPid && isPidAlive(observed.serverPid)) {
          try {
            process.kill(observed.serverPid, "SIGKILL");
          } catch {
          }
        }
        if (observed?.toolPid && isPidAlive(observed.toolPid)) {
          try {
            process.kill(observed.toolPid, "SIGKILL");
          } catch {
          }
        }
        if (observed?.socketDir && existsSync(observed.socketDir)) {
          rmSync(observed.socketDir, { recursive: true, force: true });
        }
        if (observed?.runRoot && existsSync(observed.runRoot)) {
          rmSync(observed.runRoot, { recursive: true, force: true });
        }
      }

      const baselineDriver = join(dir, "drive-baseline.mjs");
      const baselineState = join(dir, "baseline-state.json");
      writeFileSync(
        baselineDriver,
        `import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { runParity } from ${JSON.stringify(join(REPO_ROOT, "tools", "lane-parity.mjs"))};

const statePath = ${JSON.stringify(baselineState)};
let calls = 0;
await runParity({
  cases: [
    { name: "case-1", command: "list", setup: [], argv: ["list"], compare: ["exit"] },
    { name: "case-2", command: "list", setup: [], argv: ["list", "--all"], compare: ["exit"] },
  ],
  only: "workrex",
  writeBaseline: ${JSON.stringify(outBaseline)},
  workrexPath: ${JSON.stringify(fakeWorkrex)},
  rexBin: ${JSON.stringify(fakeRexBin)},
  verifyPaneIsolation: async () => undefined,
  execTool: async () => {
    calls += 1;
    if (calls === 2) {
      writeFileSync(statePath, JSON.stringify({ ready: true }), "utf8");
      await new Promise((r) => setTimeout(r, 10_000));
    }
    return { code: 0, stdout: "", stderr: "" };
  },
  sourceEnv: { HOME: ${JSON.stringify(dir)}, PATH: "/usr/bin:/bin" },
});
`,
        "utf8",
      );

      const child2 = spawn(process.execPath, [baselineDriver], {
        cwd: REPO_ROOT,
        stdio: ["ignore", "pipe", "pipe"],
      });
      try {
        const deadline = Date.now() + 8_000;
        while (Date.now() < deadline && !existsSync(baselineState)) {
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(existsSync(baselineState)).toBe(true);
        child2.kill("SIGTERM");
        const exit2 = await new Promise((resolveExit, rejectExit) => {
          const t = setTimeout(() => {
            try {
              child2.kill("SIGKILL");
            } catch {
            }
            rejectExit(new Error("baseline child did not exit after SIGTERM"));
          }, 8_000);
          child2.once("exit", (code, signal) => {
            clearTimeout(t);
            resolveExit({ code, signal });
          });
        });
        expect(exit2.signal).toBe("SIGTERM");
        expect(existsSync(outBaseline)).toBe(false);
      } finally {
        try {
          child2.kill("SIGKILL");
        } catch {
        }
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "item 1: synchronous exit handler kills the recorded Rex server PID when finally does not run",
    async () => {
      const dir = makeTempDir("lp-179-exit-");
      const stateFile = join(dir, "state.json");
      const fakeRexBin = join(dir, "fake-rex");
      const fakeLane = join(dir, "lane.mjs");
      const baselineFile = join(dir, "baseline.json");
      const runnerDriver = join(dir, "drive.mjs");

      writeFileSync(
        baselineFile,
        JSON.stringify({ version: 1, cases: { "exit-case": { exit: 0 } } }),
        "utf8",
      );
      writeFileSync(fakeLane, "// unused\n", "utf8");

      writeWrapperScript(
        fakeRexBin,
        `#!${process.execPath}
import { writeFileSync } from "node:fs";
import { dirname } from "node:path";

const args = process.argv.slice(2);
if (args[0] === "server" && args[1] === "run") {
  const addr = args[args.indexOf("--listen") + 1] ?? "";
  const sockPath = addr.replace(/^unix:\\/\\//, "");
  writeFileSync(sockPath, "", "utf8");
  writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify({ serverPid: process.pid, socketDir: dirname(sockPath) }), "utf8");
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 10_000);
} else if (args.includes("whoami")) {
  process.stdout.write(JSON.stringify({ ok: true }) + "\\n");
  process.exit(0);
} else if (args.includes("api") && args.includes("call")) {
  const method = args[args.indexOf("call") + 1];
  if (method === "session.create") {
    process.stdout.write(JSON.stringify({ session_id: "session:22222222-2222-4222-8222-222222222222" }) + "\\n");
  } else if (method === "session.new_window") {
    process.stdout.write(JSON.stringify({ window_id: "window:1", block_id: "block:22222222-2222-4222-8222-222222222222" }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ sessions: [] }) + "\\n");
  }
  process.exit(0);
} else {
  process.stdout.write(JSON.stringify({}) + "\\n");
  process.exit(0);
}
`,
      );

      writeFileSync(
        runnerDriver,
        `import { runParity } from ${JSON.stringify(join(REPO_ROOT, "tools", "lane-parity.mjs"))};

await runParity({
  cases: [{ name: "exit-case", command: "list", setup: [], argv: ["list"], compare: ["exit"] }],
  baseline: ${JSON.stringify(baselineFile)},
  laneEntry: { path: ${JSON.stringify(fakeLane)}, exists: true },
  nodePath: process.execPath,
  rexBin: ${JSON.stringify(fakeRexBin)},
  verifyPaneIsolation: async () => undefined,
  execTool: () => {
    process.exit(42);
  },
  sourceEnv: { HOME: ${JSON.stringify(dir)}, PATH: "/usr/bin:/bin" },
});
`,
        "utf8",
      );

      const res = spawnSync(process.execPath, [runnerDriver], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: 10_000,
      });

      const observed = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : null;
      try {
        expect(res.status).toBe(42);
        expect(observed?.serverPid).toBeGreaterThan(0);
        const deadline = Date.now() + 2_000;
        while (Date.now() < deadline && isPidAlive(observed.serverPid)) {
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(isPidAlive(observed.serverPid)).toBe(false);
      } finally {
        if (observed?.serverPid && isPidAlive(observed.serverPid)) {
          try {
            process.kill(observed.serverPid, "SIGKILL");
          } catch {
          }
        }
        if (observed?.socketDir && existsSync(observed.socketDir)) {
          rmSync(observed.socketDir, { recursive: true, force: true });
        }
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "item 2: real isolated Rex server test does not run without LANE_PARITY_REAL_REX=1",
    () => {
      const dir = makeTempDir("lp-179-optin-");
      const fakeBin = join(dir, "bin");
      const emptyHome = join(dir, "home");
      mkdirSync(fakeBin, { recursive: true });
      mkdirSync(emptyHome, { recursive: true });
      const marker = join(dir, "rex-started.marker");
      writeWrapperScript(
        join(fakeBin, "rex"),
        `#!/bin/sh\necho started > ${JSON.stringify(marker)}\nexit 1\n`,
      );

      const childEnv = { ...process.env };
      delete childEnv.LANE_PARITY_REAL_REX;
      childEnv.HOME = emptyHome;
      childEnv.PATH = `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`;

      const res = spawnSync(
        process.execPath,
        ["test", "tests/lane-parity.test.mjs", "-t", "real isolated Rex server pane login shell"],
        {
          cwd: REPO_ROOT,
          env: childEnv,
          encoding: "utf8",
          timeout: 15_000,
        },
      );

      expect(res.status).toBe(0);
      expect(existsSync(marker)).toBe(false);
    },
  );

  test("item 3: unknown case fields are refused with unknown-case-field", async () => {
    const baseCase = {
      name: "list-basic",
      command: "list",
      setup: [],
      argv: ["list"],
      compare: ["exit"],
    };

    for (const extra of [
      { env: { FOO: "1" } },
      { cwd: "sub" },
      { mode: "lane-only" },
      { expectedDiference: "typo" },
      { unexpected: true },
    ]) {
      expectRefusal(() => validateCase({ ...baseCase, ...extra }), "unknown-case-field");
    }

    const dir = makeTempDir("lp-179-unknown-field-");
    writeFileSync(
      join(dir, "bad.mjs"),
      `export const cases = [{ name: "bad-1", command: "list", setup: [], argv: ["list"], compare: ["exit"], expectedDiference: "typo" }];\n`,
      "utf8",
    );
    await expect(loadCases(dir)).rejects.toMatchObject({ code: "unknown-case-field" });
  });

  test("item 4: validateCase refuses invalid written project configs and pane commands at load time", () => {
    const makeCfgCase = (content, extraSetup = [], argv = ["add", "{prefix}-a"]) => ({
      name: "cfg-static-check",
      command: "add",
      setup: [["write", ".workrex.yaml", content], ...extraSetup],
      argv,
      compare: ["exit"],
    });

    for (const badPaneCmd of [
      "exec {stub} --mode exit --exit 0 --",
      "{stub} --",
      "exec {stub} --mode agent-exitable --",
      "zsh",
    ]) {
      expectRefusal(
        () => validateCase(makeCfgCase(`panes:\n  - command: "${badPaneCmd}"\n`)),
        "disallowed-project-command",
      );
    }

    expectRefusal(
      () => validateCase(makeCfgCase("placement: remote\n")),
      "disallowed-project-config-value",
    );
    expectRefusal(
      () => validateCase(makeCfgCase("post_create:\n  - echo pwned\n")),
      "disallowed-project-command",
    );
    expectRefusal(
      () => validateCase(makeCfgCase("invalid: [yaml\n")),
      "invalid-project-config",
    );

    expectRefusal(
      () =>
        validateCase({
          name: "custom-cfg-static",
          command: "add",
          setup: [["write", "custom.yaml", 'panes:\n  - command: "{stub} --"\n']],
          argv: ["add", "--config", "custom.yaml", "{prefix}-a"],
          compare: ["exit"],
        }),
      "disallowed-project-command",
    );

    expectRefusal(
      () =>
        validateCase(
          makeCfgCase(
            'layouts:\n  safe:\n    panes:\n      - command: "exec {stub} --agent stub --"\n',
            [],
            ["add", "--layout", "missing", "{prefix}-a"],
          ),
        ),
      "unknown-layout",
    );

    expect(() =>
      validateCase(
        makeCfgCase(
          [
            "agent: stub",
            "panes:",
            '  - command: "exec {stub} --"',
            "layouts:",
            "  safe:",
            "    panes:",
            '      - command: "exec {stub} --agent stub --"',
            "post_create:",
            '  - "{stub} --marker out/hook.txt"',
            "",
          ].join("\n"),
          [],
          ["add", "--layout", "safe", "{prefix}-a"],
        ),
      ),
    ).not.toThrow();
  });

  test("item 5: run requires an ending stub mode and tool timeout fails only that case", async () => {
    for (const badRunArgv of [
      ["run", "{prefix}-a", "--", "{stub}"],
      ["run", "{prefix}-a", "--", "{stub}", "--agent", "stub"],
      ["run", "{prefix}-a", "--", "{stub}", "--mode", "agent"],
      ["run", "{prefix}-a", "--", "{stub}", "--mode", "agent", "--exit", "0"],
    ]) {
      expect(classifyInvocation(badRunArgv)).toMatchObject({
        kind: "refuse",
        code: "disallowed-run-command",
      });
      expectRefusal(
        () =>
          validateCase({
            name: "run-no-end",
            command: "run",
            setup: [],
            argv: badRunArgv,
            compare: ["exit"],
          }),
        "disallowed-run-command",
      );
    }

    for (const okRunArgv of [
      ["run", "{prefix}-a", "--", "{stub}", "--print", "ok"],
      ["run", "{prefix}-a", "--", "{stub}", "--exit", "0"],
      ["run", "{prefix}-a", "--", "{stub}", "--marker", "out/m.txt"],
      ["run", "{prefix}-a", "--", "{stub}", "--mode", "exit"],
      ["run", "{prefix}-a", "--", "{stub}", "--mode", "print"],
      ["run", "{prefix}-a", "--", "{stub}", "--mode", "auto-name", "--name", "b1"],
    ]) {
      expect(classifyInvocation(okRunArgv).kind).toBe("both");
    }

    const dir = makeTempDir("lp-179-timeout-single-");
    const hangPidFile = join(dir, "hang.pid");
    const laneScript = join(dir, "lane.mjs");
    writeFileSync(
      laneScript,
      `import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--all")) {
  process.on("SIGTERM", () => {});
  writeFileSync(${JSON.stringify(hangPidFile)}, String(process.pid), "utf8");
  setTimeout(() => {}, 10_000);
} else {
  process.stdout.write("ok\\n");
  process.exit(0);
}
`,
      "utf8",
    );

    const baselineFile = join(dir, "baseline.json");
    writeFileSync(
      baselineFile,
      JSON.stringify({
        version: 1,
        cases: {
          "hang-case": { exit: 0, stdout: "" },
          "ok-case": { exit: 0, stdout: "ok\n" },
        },
      }),
      "utf8",
    );

    const rex = createFakeRex();
    const res = await runParity({
      cases: [
        { name: "hang-case", command: "list", setup: [], argv: ["list", "--all"], compare: ["exit"] },
        { name: "ok-case", command: "list", setup: [], argv: ["list"], compare: ["exit", "stdout"] },
      ],
      baseline: baselineFile,
      laneEntry: { path: laneScript, exists: true },
      nodePath: process.execPath,
      toolTimeoutMs: 250,
      rex: rex.adapter,
      sourceEnv: { HOME: dir, PATH: "/usr/bin:/bin" },
    });

    expect(res.exitCode).toBe(1);
    expect(res.results).toHaveLength(2);
    expect(res.results[0]).toMatchObject({ name: "hang-case", status: "timeout", tool: "lane" });
    expect(res.results[1]).toMatchObject({ name: "ok-case", status: "same" });
    expect(res.lines[0]).toContain("timeout hang-case");
    expect(res.lines[1]).toBe("same ok-case");

    const hangPid = Number(readFileSync(hangPidFile, "utf8").trim());
    expect(hangPid).toBeGreaterThan(0);
    expect(isPidAlive(hangPid)).toBe(false);
  });
});

describe("issue #179 follow-ups: items 6-12", () => {
  test("item 6: Rule 1 byte check runs strictly before compare, command, name, and unknown-key checks", () => {
    expectRefusal(
      () =>
        validateCase({
          name: "rule1-first",
          command: "list",
          setup: [],
          argv: ["list", "bad\x00byte"],
          compare: ["not-a-compare-field"],
        }),
      "disallowed-character",
    );
    expectRefusal(
      () =>
        validateCase({
          name: "",
          command: "nonexistent",
          setup: [["write", "a.txt", "ok\x07"]],
          argv: ["list"],
          compare: ["bogus"],
          extraUnknown: "ok",
        }),
      "disallowed-character",
    );
    expectRefusal(
      () => validateSetupStep(["write", "bad\x00path"]),
      "disallowed-character",
    );
  });

  test("item 7: checkout setup step only switches to a branch and never reads a matching file path", async () => {
    const dir = makeTempDir("lp-179-checkout-");
    const laneEntryPath = join(dir, "lane.mjs");
    writeFileSync(laneEntryPath, "// fake\n", "utf8");
    const baselineFile = join(dir, "baseline.json");
    writeFileSync(
      baselineFile,
      JSON.stringify({
        version: 1,
        cases: {
          "checkout-file-only": { exit: 0 },
          "checkout-colliding-branch": { exit: 0, stdout: "ok\n" },
        },
      }),
      "utf8",
    );

    await expect(
      runParity({
        cases: [
          {
            name: "checkout-file-only",
            command: "list",
            setup: [["checkout", "README.md"]],
            argv: ["list"],
            compare: ["exit"],
          },
        ],
        baseline: baselineFile,
        laneEntry: { path: laneEntryPath, exists: true },
        rex: createFakeRex().adapter,
        execTool: () => ({ code: 0, stdout: "", stderr: "" }),
      }),
    ).rejects.toThrow(/git.*switch.*failed/i);

    let observedBranch = "";
    const okRes = await runParity({
      cases: [
        {
          name: "checkout-colliding-branch",
          command: "list",
          setup: [
            ["write", "{prefix}-same", "file content\n"],
            ["commit", "add colliding file"],
            ["branch", "{prefix}-same"],
            ["checkout", "{prefix}-same"],
          ],
          argv: ["list"],
          compare: ["exit", "stdout"],
        },
      ],
      baseline: baselineFile,
      laneEntry: { path: laneEntryPath, exists: true },
      rex: createFakeRex().adapter,
      execTool: ({ cwd }) => {
        const b = spawnSync("git", ["branch", "--show-current"], { cwd, encoding: "utf8" });
        observedBranch = b.stdout.trim();
        return { code: 0, stdout: "ok\n", stderr: "" };
      },
    });
    expect(okRes.exitCode).toBe(0);
    expect(observedBranch).toBe(`${okRes.runPrefix}-same`);
  });

  test("item 8: name and branch-template classes refuse components starting with a dot", () => {
    for (const badName of ["a/.git", "a/./b", "a/.hidden", "{prefix}/.git", "a/b/.env"]) {
      expect(isSafeName(badName)).toBe(false);
      expect(isSafeBranchTemplate(badName)).toBe(false);
      expect(classifyInvocation(["add", badName])).toMatchObject({
        kind: "refuse",
        code: "invalid-name",
      });
    }
    expect(isSafeName("a/b.txt")).toBe(true);
    expect(isSafeName("{prefix}/feat-v1.2")).toBe(true);
    expect(isSafeBranchTemplate("{prefix}/feat/{{ agent }}")).toBe(true);
    expect(isSafeBranchTemplate("a/.git/{{ agent }}")).toBe(false);
  });

  test("item 9: workrex binary must have a filename starting with workrex (including canonical target)", () => {
    const dir = makeTempDir("lp-179-wx-name-");
    const wrongBin = writeFakeNativeBinary(join(dir, "not-a-wx"));
    const goodBin = writeFakeNativeBinary(join(dir, "workrex-0.1.284"));
    const slyLink = join(dir, "workrex-symlink");
    symlinkSync(wrongBin, slyLink);

    expect(isWorkrexBinaryName(goodBin)).toBe(true);
    expect(isWorkrexBinaryName(wrongBin)).toBe(false);
    expect(isWorkrexBinaryName(slyLink)).toBe(false);

    expect(resolveWorkrexBinary({ explicitPath: goodBin })).toBe(goodBin);
    expectRefusal(
      () => resolveWorkrexBinary({ explicitPath: wrongBin }),
      "invalid-workrex-binary",
    );
    expectRefusal(
      () => resolveWorkrexBinary({ explicitPath: slyLink }),
      "invalid-workrex-binary",
    );

    const shimDir = join(dir, "shim");
    mkdirSync(shimDir, { recursive: true });
    writeWrapperScript(join(shimDir, "workrex"), `#!/bin/sh\nexec "${wrongBin}" "$@"\n`);
    expectRefusal(
      () => resolveWorkrexBinary({ rawPath: `${shimDir}:/usr/bin` }),
      "invalid-workrex-binary",
    );

    const runRoot = ensureRealDir(makeTempDir("lp-179-guard-wx-"));
    const runDirs = {
      config: ensureRealDir(join(runRoot, "c")),
      state: ensureRealDir(join(runRoot, "s")),
      cache: ensureRealDir(join(runRoot, "k")),
      claude: ensureRealDir(join(runRoot, "cl")),
      codex: ensureRealDir(join(runRoot, "cx")),
      grok: ensureRealDir(join(runRoot, "gr")),
      pi: ensureRealDir(join(runRoot, "pi")),
      tmp: ensureRealDir(join(runRoot, "t")),
    };
    const repoDir = ensureRealDir(join(runRoot, "r"));
    const worktreeDir = ensureRealDir(join(runRoot, "w"));
    const socketDir = ensureRealDir(join(runRoot, "sock"));
    const rexServer = `unix://${join(socketDir, "s.sock")}`;
    buildToolConfigs({
      xdgConfigHome: runDirs.config,
      stubPath: STUB_PATH,
      nodePath: process.execPath,
      worktreeDir,
      sourceEnv: { HOME: runRoot },
    });
    const env = buildToolEnv({
      runDirs,
      sourceEnv: { HOME: runRoot, PATH: "/usr/bin:/bin", SHELL: "/bin/sh" },
      rexServer,
      rexSession: "session:parity",
      rexBlock: "block:parity",
    });
    const runCtx = {
      runRoot,
      repoDir,
      repoDirReal: repoDir,
      worktreeDir,
      ownedDirs: [...Object.values(runDirs), repoDir, worktreeDir],
      rexServer,
      socketDir,
      isRexServerRunning: () => true,
      activeRexSession: "session:parity",
      activeRexBlock: "block:parity",
      nodePath: process.execPath,
      stubPath: STUB_PATH,
    };

    expect(() =>
      assertLaunchGuard({
        tool: "workrex",
        binaryPath: goodBin,
        argv: ["list"],
        cwd: repoDir,
        env,
        runCtx,
      }),
    ).not.toThrow();

    expectRefusal(
      () =>
        assertLaunchGuard({
          tool: "workrex",
          binaryPath: wrongBin,
          argv: ["list"],
          cwd: repoDir,
          env,
          runCtx,
        }),
      "invalid-workrex-binary",
    );
  });

  test.skipIf(process.platform === "win32")(
    "item 10: buildRunGitConfig runs git config --global in the run directory, not process.cwd()",
    () => {
      const dir = makeTempDir("lp-179-git-cwd-");
      const fakeBin = join(dir, "bin");
      const configDir = join(dir, "run-config");
      const explicitCwd = join(dir, "run-slot");
      const pwdLog = join(dir, "git-pwd.txt");
      mkdirSync(fakeBin, { recursive: true });
      mkdirSync(explicitCwd, { recursive: true });

      writeWrapperScript(
        join(fakeBin, "git"),
        `#!/bin/sh\npwd -P > ${JSON.stringify(pwdLog)}\nexit 1\n`,
      );

      buildRunGitConfig({
        sourceEnv: { HOME: dir, PATH: `${fakeBin}:/usr/bin:/bin` },
        destPath: join(configDir, "gitconfig"),
      });
      expect(readFileSync(pwdLog, "utf8").trim()).toBe(realpathSync(configDir));

      buildRunGitConfig({
        sourceEnv: { HOME: dir, PATH: `${fakeBin}:/usr/bin:/bin` },
        destPath: join(configDir, "gitconfig2"),
        cwd: explicitCwd,
      });
      expect(readFileSync(pwdLog, "utf8").trim()).toBe(realpathSync(explicitCwd));
    },
  );

  test("item 11: recursive delete refuses a server handle socketDir not created by this run and leaves it untouched", async () => {
    const dir = makeTempDir("lp-179-sock-own-");
    const foreignShort = createShortSocketDir();
    const foreignDir = foreignShort.socketDir;
    const preciousFile = join(foreignDir, "keep.txt");
    writeFileSync(preciousFile, "do not delete\n", "utf8");

    const laneEntryPath = join(dir, "lane.mjs");
    writeFileSync(laneEntryPath, "// fake\n", "utf8");
    const baselineFile = join(dir, "baseline.json");
    writeFileSync(
      baselineFile,
      JSON.stringify({ version: 1, cases: { "list-1": { exit: 0 } } }),
      "utf8",
    );

    let createdByRun = null;
    try {
      await expect(
        runParity({
          cases: [{ name: "list-1", command: "list", setup: [], argv: ["list"], compare: ["exit"] }],
          baseline: baselineFile,
          laneEntry: { path: laneEntryPath, exists: true },
          rex: createFakeRex().adapter,
          startRexServer: async ({ serverDirs, socketInfo }) => {
            createdByRun = socketInfo.socketDir;
            const address = `unix://${join(foreignDir, "s.sock")}`;
            const env = buildRexServerEnv({ serverDirs, rexServer: address });
            return {
              address,
              socketDir: foreignDir,
              env,
              isAlive: () => true,
              async stop() {},
            };
          },
          execTool: () => ({ code: 0, stdout: "", stderr: "" }),
        }),
      ).rejects.toMatchObject({ code: "invalid-rex-server" });

      expect(existsSync(foreignDir)).toBe(true);
      expect(readFileSync(preciousFile, "utf8")).toBe("do not delete\n");
      expect(createdByRun).toBeTruthy();
      expect(existsSync(createdByRun)).toBe(false);
    } finally {
      rmSync(foreignDir, { recursive: true, force: true });
    }
  });

  test("item 12: joinCheckedCasePath uses pre-resolved baseDirReal directly without calling realpathSync per check", () => {
    const dir = ensureRealDir(makeTempDir("lp-179-pathguard-"));
    mkdirSync(join(dir, "sub"), { recursive: true });
    writeFileSync(join(dir, "sub", "ok.txt"), "ok\n", "utf8");
    const outside = ensureRealDir(makeTempDir("lp-179-outside-"));
    symlinkSync(outside, join(dir, "link-out"));

    expect(joinCheckedCasePath(dir, "sub/ok.txt")).toBe(join(dir, "sub", "ok.txt"));
    expectRefusal(
      () => joinCheckedCasePath("relative/base", "sub/ok.txt"),
      "unsafe-option-path",
    );
    expectRefusal(
      () => joinCheckedCasePath(dir, "link-out/secret.txt"),
      "unsafe-option-path",
    );

    const linkParent = makeTempDir("lp-179-linkparent-");
    const symlinkBase = join(linkParent, "alias");
    symlinkSync(dir, symlinkBase);
    expect(joinCheckedCasePath(symlinkBase, "sub/ok.txt")).toBe(join(symlinkBase, "sub", "ok.txt"));
  });
});

describe("issue #179 round 2 review fixes", () => {
  test.skipIf(process.platform === "win32")(
    "R1-1: tool exiting before timeout while a detached helper holds stdout/stderr open still times out promptly and stops Rex",
    async () => {
      const dir = makeTempDir("lp-179-r1-helper-pipe-");
      const helperPidFile = join(dir, "helper.pid");
      const laneScript = join(dir, "lane.mjs");
      writeFileSync(
        laneScript,
        `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const helper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10_000)"], {
  detached: true,
  stdio: ["ignore", 1, 2],
});
writeFileSync(${JSON.stringify(helperPidFile)}, String(helper.pid), "utf8");
helper.unref();
process.exit(0);
`,
        "utf8",
      );

      const baselineFile = join(dir, "baseline.json");
      writeFileSync(
        baselineFile,
        JSON.stringify({ version: 1, cases: { "pipe-hold": { exit: 0, stdout: "" } } }),
        "utf8",
      );

      let rexStopped = false;
      const startedAt = Date.now();
      try {
        const res = await Promise.race([
          runParity({
            cases: [{ name: "pipe-hold", command: "list", setup: [], argv: ["list"], compare: ["exit"] }],
            baseline: baselineFile,
            laneEntry: { path: laneScript, exists: true },
            nodePath: process.execPath,
            toolTimeoutMs: 150,
            rex: createFakeRex().adapter,
            startRexServer: async ({ serverDirs, socketInfo }) => ({
              address: socketInfo.address,
              socketDir: socketInfo.socketDir,
              env: buildRexServerEnv({ serverDirs, rexServer: socketInfo.address }),
              isAlive: () => !rexStopped,
              async stop() {
                rexStopped = true;
              },
            }),
            sourceEnv: { HOME: dir, PATH: "/usr/bin:/bin" },
          }),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error("runParity hung past timeout while helper held stdio open")), 1_500),
          ),
        ]);

        const elapsedMs = Date.now() - startedAt;
        expect(elapsedMs).toBeLessThan(1_500);
        expect(res.exitCode).toBe(1);
        expect(res.results[0]).toMatchObject({ name: "pipe-hold", status: "timeout", tool: "lane" });
        expect(rexStopped).toBe(true);
      } finally {
        if (existsSync(helperPidFile)) {
          const helperPid = Number(readFileSync(helperPidFile, "utf8").trim());
          if (helperPid > 0 && isPidAlive(helperPid)) {
            try {
              process.kill(helperPid, "SIGKILL");
            } catch {
            }
          }
        }
      }
    },
  );

  test("R1-2: static validateCase accepts {prefix} in written .workrex.yaml and --config while still refusing unsafe commands", () => {
    expect(() =>
      validateCase({
        name: "prefix-in-workrex-yaml",
        command: "add",
        setup: [
          [
            "write",
            ".workrex.yaml",
            [
              "main_branch: {prefix}-main",
              "post_create:",
              '  - "{stub} --marker {prefix}-hook.txt"',
              "layouts:",
              '  "{prefix}-lay":',
              "    panes:",
              '      - command: "exec {stub} --agent stub --"',
              "",
            ].join("\n"),
          ],
        ],
        argv: ["add", "--layout", "{prefix}-lay", "{prefix}-a"],
        compare: ["exit"],
      }),
    ).not.toThrow();

    expect(() =>
      validateCase({
        name: "prefix-in-custom-config",
        command: "add",
        setup: [
          [
            "write",
            "custom.yaml",
            'main_branch: {prefix}-main\npost_create:\n  - "{stub} --marker {prefix}-custom.txt"\n',
          ],
        ],
        argv: ["add", "--config", "custom.yaml", "{prefix}-a"],
        compare: ["exit"],
      }),
    ).not.toThrow();

    expectRefusal(
      () =>
        validateCase({
          name: "prefix-still-refuses-bad-hook",
          command: "add",
          setup: [
            ["write", ".workrex.yaml", 'post_create:\n  - "{stub} --marker {prefix}; id"\n'],
          ],
          argv: ["add", "{prefix}-a"],
          compare: ["exit"],
        }),
      "disallowed-project-command",
    );
  });

  test("R1-3: loadCases output passes cleanly into runParity({ cases }) while raw unknown keys stay refused", async () => {
    const dir = makeTempDir("lp-179-r1-loadcases-");
    const casesDir = join(dir, "cases");
    mkdirSync(casesDir, { recursive: true });
    writeFileSync(
      join(casesDir, "list.mjs"),
      `export const cases = [{ name: "loaded-list", command: "list", setup: [], argv: ["list"], compare: ["exit", "stdout"] }];\n`,
      "utf8",
    );

    const laneEntryPath = join(dir, "lane.mjs");
    writeFileSync(laneEntryPath, "// fake\n", "utf8");
    const baselineFile = join(dir, "baseline.json");
    writeFileSync(
      baselineFile,
      JSON.stringify({ version: 1, cases: { "loaded-list": { exit: 0, stdout: "ok\n" } } }),
      "utf8",
    );

    const loaded = await loadCases(casesDir);
    const res = await runParity({
      cases: loaded,
      baseline: baselineFile,
      laneEntry: { path: laneEntryPath, exists: true },
      rex: createFakeRex().adapter,
      execTool: () => ({ code: 0, stdout: "ok\n", stderr: "" }),
    });
    expect(res.exitCode).toBe(0);
    expect(res.results).toHaveLength(1);
    expect(res.results[0]).toMatchObject({ name: "loaded-list", status: "same" });

    await expect(
      runParity({
        cases: [
          {
            name: "raw-mode-refused",
            command: "list",
            setup: [],
            argv: ["list"],
            compare: ["exit"],
            mode: "lane-only",
          },
        ],
        baseline: baselineFile,
        laneEntry: { path: laneEntryPath, exists: true },
        rex: createFakeRex().adapter,
        execTool: () => ({ code: 0, stdout: "", stderr: "" }),
      }),
    ).rejects.toMatchObject({ code: "unknown-case-field" });

    loaded[0].env = { LEAK: "1" };
    await expect(
      runParity({
        cases: loaded,
        baseline: baselineFile,
        laneEntry: { path: laneEntryPath, exists: true },
        rex: createFakeRex().adapter,
        execTool: () => ({ code: 0, stdout: "", stderr: "" }),
      }),
    ).rejects.toMatchObject({ code: "unknown-case-field" });
  });

  test("R1-4: failed resetSessions after a tool timeout aborts the run instead of running later cases on a dirty server", async () => {
    const dir = makeTempDir("lp-179-r1-dirty-reset-");
    const laneScript = join(dir, "lane.mjs");
    writeFileSync(laneScript, "// fake\n", "utf8");
    const baselineFile = join(dir, "baseline.json");
    writeFileSync(
      baselineFile,
      JSON.stringify({
        version: 1,
        cases: {
          "first-timeout": { exit: 0 },
          "second-case": { exit: 0 },
        },
      }),
      "utf8",
    );

    const baseRex = createFakeRex();
    const dirtyRex = {
      ...baseRex.adapter,
      resetSessions() {
        throw new Error("Rex session reset left surviving sessions: stale-session");
      },
    };

    let toolCalls = 0;
    await expect(
      runParity({
        cases: [
          { name: "first-timeout", command: "list", setup: [], argv: ["list", "--all"], compare: ["exit"] },
          { name: "second-case", command: "list", setup: [], argv: ["list"], compare: ["exit"] },
        ],
        baseline: baselineFile,
        laneEntry: { path: laneScript, exists: true },
        toolTimeoutMs: 150,
        rex: dirtyRex,
        execTool: ({ argv }) => {
          toolCalls += 1;
          if (argv.includes("--all")) {
            throw new ParityTimeoutError("lane", argv, 150);
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      }),
    ).rejects.toThrow(/Rex session reset left surviving sessions: stale-session/);

    expect(toolCalls).toBe(1);
  });

  test("guarded push setup step allow-list and rebase-remote-pushed case validation", async () => {
    expect(validateSetupStep(["push", "origin", "{prefix}-base"])).toEqual({ kind: "push" });
    expect(
      validateSetupStep(["push", "origin", "lp-test-base"], { runPrefix: "lp-test-" }),
    ).toEqual({ kind: "push" });

    expectRefusal(() => validateSetupStep(["push", "origin", "main"]), "disallowed-push-branch");
    expectRefusal(
      () => validateSetupStep(["push", "origin", "other-base"], { runPrefix: "lp-test-" }),
      "disallowed-push-branch",
    );
    expectRefusal(
      () => validateSetupStep(["push", "origin", "{prefix}"]),
      "disallowed-push-branch",
    );
    expectRefusal(
      () => validateSetupStep(["push", "origin", "lp-test-"], { runPrefix: "lp-test-" }),
      "disallowed-push-branch",
    );

    expectRefusal(
      () => validateSetupStep(["push", "upstream", "{prefix}-base"]),
      "disallowed-push-remote",
    );
    expectRefusal(
      () => validateSetupStep(["push", "https://example.com/repo.git", "{prefix}-base"]),
      "disallowed-push-remote",
    );

    expectRefusal(
      () => validateSetupStep(["push", "origin", "{prefix}-base", "--force"]),
      "disallowed-push-flag",
    );
    expectRefusal(
      () => validateSetupStep(["push", "--force", "origin", "{prefix}-base"]),
      "disallowed-push-flag",
    );
    expectRefusal(
      () => validateSetupStep(["push", "-f", "origin", "{prefix}-base"]),
      "disallowed-push-flag",
    );
    expectRefusal(
      () => validateSetupStep(["push", "origin", "{prefix}-base", "--force-with-lease"]),
      "disallowed-push-flag",
    );
    expectRefusal(
      () => validateSetupStep(["push", "origin", "+{prefix}-base"]),
      "disallowed-push-flag",
    );
    expectRefusal(
      () => validateSetupStep(["push", "origin", "{prefix}-base:{prefix}-base"]),
      "disallowed-push-refspec",
    );

    expectRefusal(() => validateSetupStep(["push"]), "invalid-setup-step");
    expectRefusal(() => validateSetupStep(["push", "origin"]), "invalid-setup-step");
    expectRefusal(
      () => validateSetupStep(["push", "origin", "{prefix}-base", "extra"]),
      "invalid-setup-step",
    );

    const rebaseCasesPath = join(REPO_ROOT, "tools", "lane-parity", "cases", "rebase.mjs");
    const allCases = await loadCases(rebaseCasesPath);
    const pushedCase = allCases.find((c) => c.name === "rebase-remote-pushed");
    expect(pushedCase).toBeDefined();
    expect(pushedCase.command).toBe("rebase");
    expect(pushedCase.argv).toEqual(["rebase", "{prefix}-remote"]);
    expect(pushedCase.compare).toEqual(["exit", "branches"]);
    expect(pushedCase.expectedDifference).toBeUndefined();
    const { cases: rawRebaseCases } = await import("../tools/lane-parity/cases/rebase.mjs");
    const rawPushedCase = rawRebaseCases.find((c) => c.name === "rebase-remote-pushed");
    expect(() => validateCase(rawPushedCase)).not.toThrow();
  });

  test("branch tree hashes normalize {prefix} in committed files across different --prefix baselines", async () => {
    const dir = makeTempDir("lp-tree-norm-");
    const baselinePath = join(dir, "baseline.json");
    const fakeBin = writeFakeNativeBinary(join(dir, "workrex-fake"));
    const lanePath = join(dir, "lane.mjs");
    writeFileSync(lanePath, "#!/usr/bin/env node\nprocess.exit(0);\n", "utf8");
    chmodSync(lanePath, 0o755);

    const makeCase = (extraSetup = []) => ({
      name: "tree-norm-case",
      command: "rebase",
      setup: [
        ["branch", "{prefix}-base"],
        ["checkout", "{prefix}-base"],
        ["write", ".workrex.yaml", "main_branch: {prefix}-base\nbase_branch: {prefix}-base\n"],
        ["commit", "write config"],
        ...extraSetup,
      ],
      argv: ["rebase", "{prefix}-base"],
      compare: ["exit", "branches"],
    });

    const baseRes = await runParity({
      prefix: "lp-tree-a-",
      cases: [makeCase([["write", "upstream.txt", "hello\n"], ["commit", "advance"]])],
      only: "lane",
      writeBaseline: baselinePath,
      workrexPath: fakeBin,
      laneEntry: { path: lanePath, exists: true },
      rex: createFakeRex().adapter,
      execTool: async () => ({ code: 0, stdout: "", stderr: "" }),
    });
    expect(baseRes.exitCode).toBe(0);

    const sameRes = await runParity({
      prefix: "lp-tree-b-",
      cases: [makeCase([["write", "upstream.txt", "hello\n"], ["commit", "advance"]])],
      only: "lane",
      baseline: baselinePath,
      workrexPath: fakeBin,
      laneEntry: { path: lanePath, exists: true },
      rex: createFakeRex().adapter,
      execTool: async () => ({ code: 0, stdout: "", stderr: "" }),
    });
    expect(sameRes.exitCode).toBe(0);
    expect(sameRes.results[0].status).toBe("same");

    const diffRes = await runParity({
      prefix: "lp-tree-c-",
      cases: [makeCase([["write", "upstream.txt", "different\n"], ["commit", "advance"]])],
      only: "lane",
      baseline: baselinePath,
      workrexPath: fakeBin,
      laneEntry: { path: lanePath, exists: true },
      rex: createFakeRex().adapter,
      execTool: async () => ({ code: 0, stdout: "", stderr: "" }),
    });
    expect(diffRes.exitCode).toBe(1);
    expect(diffRes.results[0].status).toBe("differs");
  });
});
