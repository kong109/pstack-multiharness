import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  checkInventory,
  formatReport,
  loadCaptureInventory,
  parseHelpCapture,
  parseNotCarried,
  parseParityFlags,
} from "../tools/lane-inventory.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const REAL_HELP_DIR = join(REPO_ROOT, "tests/fixtures/lane-parity/help");
const REAL_PARITY_DIR = join(REPO_ROOT, "docs/lanes/parity");
const TOOL_PATH = join(REPO_ROOT, "tools/lane-inventory.mjs");

const EXPECTED_CARRIED_FLAGS = {
  add: [
    ["--pr", null],
    ["--forge", null],
    ["--auto-name", "-A"],
    ["--base", null],
    ["--name", null],
    ["--target-name", null],
    ["--parent-session", null],
    ["--prompt", "-p"],
    ["--prompt-file", "-P"],
    ["--prompt-editor", "-e"],
    ["--prompt-file-only", null],
    ["--no-hooks", "-H"],
    ["--no-file-ops", "-F"],
    ["--no-pane-cmds", "-C"],
    ["--background", "-b"],
    ["--open-if-exists", "-o"],
    ["--sandbox", "-S"],
    ["--with-changes", "-w"],
    ["--patch", null],
    ["--include-untracked", "-u"],
    ["--agent", "-a"],
    ["--count", "-n"],
    ["--foreach", null],
    ["--branch-template", null],
    ["--max-concurrent", null],
    ["--remote", null],
    ["--local", null],
    ["--layout", "-l"],
    ["--continue", "-c"],
    ["--fork", null],
    ["--wait", "-W"],
    ["--mode", null],
    ["--session", "-s"],
    ["--dry-run", null],
    ["--headless", null],
    ["--json", null],
    ["--config", null],
  ],
  capture: [["--lines", "-n"]],
  close: [],
  completions: [],
  config: [],
  init: [],
  list: [
    ["--pr", null],
    ["--json", null],
    ["--all", null],
  ],
  merge: [
    ["--into", null],
    ["--ignore-uncommitted", null],
    ["--rebase", null],
    ["--squash", null],
    ["--keep", "-k"],
    ["--cleanup", null],
    ["--no-verify", "-n"],
    ["--no-hooks", null],
    ["--notification", null],
  ],
  open: [
    ["--background", "-b"],
    ["--run-hooks", null],
    ["--force-files", null],
    ["--new", "-n"],
    ["--mode", null],
    ["--session", "-s"],
    ["--target-name", null],
    ["--parent-session", null],
    ["--continue", "-c"],
    ["--prompt", "-p"],
    ["--prompt-file", "-P"],
    ["--prompt-editor", "-e"],
    ["--prompt-file-only", null],
    ["--config", null],
  ],
  path: [],
  "reap-agents": [
    ["--hours", null],
    ["--force", "-f"],
  ],
  rebase: [],
  remote: [
    ["list --json", null],
    ["login --import", null],
    ["login --setup-token", null],
    ["pull --no-hooks", null],
    ["gc --dry-run", null],
    ["gc --force", null],
  ],
  remove: [
    ["--gone", null],
    ["--all", null],
    ["--force", "-f"],
    ["--keep-branch", "-k"],
  ],
  rename: [["--branch", "-b"]],
  resurrect: [["--dry-run", null]],
  run: [
    ["--background", "-b"],
    ["--keep", null],
    ["--timeout", null],
  ],
  send: [
    ["--file", "-f"],
    ["--wait", null],
    ["--until", null],
    ["--timeout", null],
  ],
  shell: [["--host", null]],
  status: [
    ["--json", null],
    ["--all", null],
    ["--git", null],
  ],
  "sync-files": [["--all", null]],
  wait: [
    ["--status", null],
    ["--timeout", null],
    ["--any", null],
  ],
};

const EXPECTED_NOT_CARRIED = [
  "dashboard",
  "sidebar",
  "sandbox",
  "setup",
  "update",
  "docs",
  "changelog",
  "claude",
];

const EXPECTED_CONFIG_SUBS = ["edit", "path", "reference"];
const EXPECTED_REMOTE_SUBS = ["list", "logs", "setup", "doctor", "login", "pull", "gc"];

const tempDirs = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTempParityDir() {
  const dir = makeTempDir("lane-parity-");
  copyFileSync(join(REAL_PARITY_DIR, "not-carried.md"), join(dir, "not-carried.md"));
  return dir;
}

function makeTempHelpDir() {
  const dir = makeTempDir("lane-help-");
  cpSync(REAL_HELP_DIR, dir, { recursive: true });
  return dir;
}

function renderParityDoc(command, flagPairs, { includeShortColumn = true } = {}) {
  const lines = [`# ${command}`, "", "## Flags", ""];
  if (flagPairs.length === 0) {
    lines.push("None.");
  } else if (includeShortColumn) {
    lines.push("| Long name | Short name | Value | Default | Effect | Verdict |");
    lines.push("|---|---|---|---|---|---|");
    for (const [key, short] of flagPairs) {
      lines.push(`| \`${key}\` | ${short ? `\`${short}\`` : "-"} | - | - | test | carry |`);
    }
  } else {
    lines.push("| Flag | Effect |");
    lines.push("|---|---|");
    for (const [key] of flagPairs) {
      lines.push(`| \`${key}\` | test |`);
    }
  }
  lines.push("", "## Exit codes", "", "0 on success.", "");
  return lines.join("\n");
}

function runCli(args, toolPath = TOOL_PATH) {
  const result = spawnSync("node", [toolPath, ...args], { encoding: "utf8" });
  expect(result.error).toBeUndefined();
  return result;
}

describe("committed help captures and repository state", () => {
  test("contains all 41 expected capture files with LF line endings and no private paths", () => {
    const files = readdirSync(REAL_HELP_DIR).sort();
    const expectedFiles = [
      "workrex.txt",
      ...Object.keys(EXPECTED_CARRIED_FLAGS).map((cmd) => `${cmd}.txt`),
      ...EXPECTED_NOT_CARRIED.map((cmd) => `${cmd}.txt`),
      ...EXPECTED_CONFIG_SUBS.map((sub) => `config-${sub}.txt`),
      ...EXPECTED_REMOTE_SUBS.map((sub) => `remote-${sub}.txt`),
    ].sort();

    expect(files).toEqual(expectedFiles);
    expect(files).toHaveLength(41);

    const privatePathPattern = /(\/Users\/|\/home\/|[A-Za-z]:\\|\b\d{1,3}(?:\.\d{1,3}){3}\b|\.local\b)/;
    for (const file of files) {
      const text = readFileSync(join(REAL_HELP_DIR, file), "utf8");
      expect(text.length, `${file} should be non-empty`).toBeGreaterThan(0);
      expect(text.includes("\r"), `${file} should use LF line endings`).toBe(false);
      expect(privatePathPattern.test(text), `${file} must not contain local paths or host addresses`).toBe(false);
    }
  });

  test("loadCaptureInventory parses every top-level command, shell, and carried subcommand cleanly", () => {
    const { entries, errors } = parseNotCarried(readFileSync(join(REAL_PARITY_DIR, "not-carried.md"), "utf8"));
    expect(errors).toEqual([]);
    expect(entries.map((entry) => entry.command)).toEqual(EXPECTED_NOT_CARRIED);

    const inventory = loadCaptureInventory(REAL_HELP_DIR, {
      notCarried: entries.map((entry) => entry.command),
    });
    expect(inventory.errors).toEqual([]);
    expect(inventory.strayFiles).toEqual([]);
    expect(inventory.topLevelCommands).not.toContain("help");
    expect(inventory.allCommands).toContain("shell");
    expect(inventory.commands.get("config")?.subcommands).toEqual(EXPECTED_CONFIG_SUBS);
    expect(inventory.commands.get("remote")?.subcommands).toEqual(EXPECTED_REMOTE_SUBS);
  });

  test("CLI against the committed repository exits 0 by default and 1 with --strict", () => {
    const expectedLines = Object.keys(EXPECTED_CARRIED_FLAGS)
      .sort()
      .map((cmd) => `${cmd}: missing`)
      .join("\n");

    const relaxed = runCli([]);
    expect(relaxed.status).toBe(0);
    expect(relaxed.stderr).toBe("");
    expect(relaxed.stdout.trim()).toBe(expectedLines);

    const strict = runCli(["--strict"]);
    expect(strict.status).toBe(1);
    expect(strict.stderr).toBe("");
    expect(strict.stdout.trim()).toBe(expectedLines);
  });
});

describe("fixture parity file verification", () => {
  test("complete parity files for add, remote, config, shell, and rebase report covered", () => {
    const parityDir = makeTempParityDir();
    for (const cmd of ["add", "remote", "config", "shell", "rebase"]) {
      writeFileSync(join(parityDir, `${cmd}.md`), renderParityDoc(cmd, EXPECTED_CARRIED_FLAGS[cmd]));
    }

    const report = checkInventory({ helpDir: REAL_HELP_DIR, parityDir, strict: false });
    expect(report.ok).toBe(true);
    expect(report.errors).toEqual([]);

    const byCmd = new Map(report.results.map((row) => [row.command, row]));
    for (const cmd of ["add", "remote", "config", "shell", "rebase"]) {
      expect(byCmd.get(cmd)).toEqual({ command: cmd, status: "covered" });
    }
    expect(byCmd.get("remove")).toEqual({ command: "remove", status: "missing" });

    const strictReport = checkInventory({ helpDir: REAL_HELP_DIR, parityDir, strict: true });
    expect(strictReport.ok).toBe(false);
  });

  test("covering all 22 carried commands exits 0 under --strict", () => {
    const parityDir = makeTempParityDir();
    for (const [cmd, flags] of Object.entries(EXPECTED_CARRIED_FLAGS)) {
      writeFileSync(join(parityDir, `${cmd}.md`), renderParityDoc(cmd, flags));
    }

    const strictCli = runCli(["--strict", "--help-dir", REAL_HELP_DIR, "--parity-dir", parityDir]);
    expect(strictCli.status).toBe(0);
    expect(strictCli.stderr).toBe("");
    expect(strictCli.stdout.trim()).toBe(
      Object.keys(EXPECTED_CARRIED_FLAGS)
        .sort()
        .map((cmd) => `${cmd}: covered`)
        .join("\n"),
    );
  });

  test("removing a required flag from add or remote fails even without --strict", () => {
    const parityDir = makeTempParityDir();
    writeFileSync(
      join(parityDir, "add.md"),
      renderParityDoc(
        "add",
        EXPECTED_CARRIED_FLAGS.add.filter(([key]) => key !== "--fork"),
      ),
    );
    writeFileSync(
      join(parityDir, "remote.md"),
      renderParityDoc(
        "remote",
        EXPECTED_CARRIED_FLAGS.remote.filter(([key]) => key !== "pull --no-hooks"),
      ),
    );

    const report = checkInventory({ helpDir: REAL_HELP_DIR, parityDir, strict: false });
    expect(report.ok).toBe(false);

    const byCmd = new Map(report.results.map((row) => [row.command, row]));
    expect(byCmd.get("add")).toMatchObject({ status: "failed", lacking: ["--fork"] });
    expect(byCmd.get("remote")).toMatchObject({ status: "failed", lacking: ["pull --no-hooks"] });

    const cli = runCli(["--help-dir", REAL_HELP_DIR, "--parity-dir", parityDir]);
    expect(cli.status).toBe(1);
    expect(cli.stdout).toContain("add: lacking --fork");
    expect(cli.stdout).toContain("remote: lacking pull --no-hooks");
  });

  test("adding an extra flag to add or remote fails even without --strict", () => {
    const parityDir = makeTempParityDir();
    writeFileSync(
      join(parityDir, "add.md"),
      renderParityDoc("add", [...EXPECTED_CARRIED_FLAGS.add, ["--ghost", null]]),
    );
    writeFileSync(
      join(parityDir, "remote.md"),
      renderParityDoc("remote", [...EXPECTED_CARRIED_FLAGS.remote, ["pull --ghost", null]]),
    );

    const report = checkInventory({ helpDir: REAL_HELP_DIR, parityDir, strict: false });
    expect(report.ok).toBe(false);

    const byCmd = new Map(report.results.map((row) => [row.command, row]));
    expect(byCmd.get("add")).toMatchObject({ status: "failed", extra: ["--ghost"] });
    expect(byCmd.get("remote")).toMatchObject({ status: "failed", extra: ["pull --ghost"] });
    expect(formatReport(report)).toContain("add: extra --ghost");
    expect(formatReport(report)).toContain("remote: extra pull --ghost");
  });

  test("omitted or wrong short flag in Short name column fails", () => {
    const parityDir = makeTempParityDir();
    writeFileSync(
      join(parityDir, "remove.md"),
      renderParityDoc(
        "remove",
        EXPECTED_CARRIED_FLAGS.remove.map(([key, short]) => (key === "--force" ? [key, null] : [key, short])),
      ),
    );
    writeFileSync(
      join(parityDir, "rename.md"),
      renderParityDoc("rename", [["--branch", "-x"]]),
    );
    writeFileSync(
      join(parityDir, "shell.md"),
      renderParityDoc("shell", [["--host", "-H"]]),
    );
    writeFileSync(
      join(parityDir, "rebase.md"),
      renderParityDoc("rebase", [["--help", "-x"]]),
    );

    const report = checkInventory({ helpDir: REAL_HELP_DIR, parityDir, strict: false });
    expect(report.ok).toBe(false);

    const byCmd = new Map(report.results.map((row) => [row.command, row]));
    expect(byCmd.get("remove")?.status).toBe("failed");
    expect(byCmd.get("remove")?.shortMismatches).toEqual(["--force (expected -f, got none)"]);
    expect(byCmd.get("rename")?.shortMismatches).toEqual(["--branch (expected -b, got -x)"]);
    expect(byCmd.get("shell")?.shortMismatches).toEqual(["--host (expected none, got -H)"]);
    expect(byCmd.get("rebase")?.shortMismatches).toEqual(["--help (expected -h, got -x)"]);
  });

  test("documenting or omitting optional --help both pass", () => {
    const parityDir = makeTempParityDir();
    writeFileSync(
      join(parityDir, "shell.md"),
      renderParityDoc("shell", [...EXPECTED_CARRIED_FLAGS.shell, ["--help", "-h"]]),
    );
    writeFileSync(
      join(parityDir, "remote.md"),
      renderParityDoc("remote", [...EXPECTED_CARRIED_FLAGS.remote, ["--help", "-h"], ["pull --help", "-h"]]),
    );
    writeFileSync(join(parityDir, "rebase.md"), renderParityDoc("rebase", [["--help", "-h"]]));
    writeFileSync(join(parityDir, "config.md"), renderParityDoc("config", []));

    const report = checkInventory({ helpDir: REAL_HELP_DIR, parityDir, strict: false });
    expect(report.ok).toBe(true);

    const byCmd = new Map(report.results.map((row) => [row.command, row]));
    expect(byCmd.get("shell")).toEqual({ command: "shell", status: "covered" });
    expect(byCmd.get("remote")).toEqual({ command: "remote", status: "covered" });
    expect(byCmd.get("rebase")).toEqual({ command: "rebase", status: "covered" });
    expect(byCmd.get("config")).toEqual({ command: "config", status: "covered" });
  });

  test("library parity files like lib-config.md are ignored", () => {
    const parityDir = makeTempParityDir();
    writeFileSync(join(parityDir, "lib-config.md"), "# Config library\n\nNo flags table here.\n");

    const report = checkInventory({ helpDir: REAL_HELP_DIR, parityDir, strict: false });
    expect(report.ok).toBe(true);
    expect(report.errors).toEqual([]);
  });

  test("missing ## Flags section fails, empty Flags table passes for flagless commands, and tables without Short name work", () => {
    const parityDir = makeTempParityDir();
    writeFileSync(join(parityDir, "init.md"), "# init\n\n## Exit codes\n\n0 on success.\n");
    writeFileSync(
      join(parityDir, "path.md"),
      "# path\n\n## 1. Flags\n\n| Long name | Short name |\n|---|---|\n\n## 2. Exit codes\n\n0.\n",
    );
    writeFileSync(
      join(parityDir, "remove.md"),
      renderParityDoc("remove", EXPECTED_CARRIED_FLAGS.remove, { includeShortColumn: false }),
    );

    const report = checkInventory({ helpDir: REAL_HELP_DIR, parityDir, strict: false });
    expect(report.ok).toBe(false);

    const byCmd = new Map(report.results.map((row) => [row.command, row]));
    expect(byCmd.get("init")).toMatchObject({
      status: "failed",
      errors: ["missing ## Flags section"],
    });
    expect(byCmd.get("path")).toEqual({ command: "path", status: "covered" });
    expect(byCmd.get("remove")).toEqual({ command: "remove", status: "covered" });
  });
});

describe("structural integrity and CLI handling", () => {
  test("deleting a command capture or subcommand capture fails", () => {
    const parityDir = makeTempParityDir();

    const missingShellDir = makeTempHelpDir();
    unlinkSync(join(missingShellDir, "shell.txt"));
    const shellReport = checkInventory({ helpDir: missingShellDir, parityDir });
    expect(shellReport.ok).toBe(false);
    expect(shellReport.errors.some((err) => err.includes("shell.txt"))).toBe(true);

    const missingRemotePullDir = makeTempHelpDir();
    unlinkSync(join(missingRemotePullDir, "remote-pull.txt"));
    const pullReport = checkInventory({ helpDir: missingRemotePullDir, parityDir });
    expect(pullReport.ok).toBe(false);
    expect(pullReport.errors.some((err) => err.includes("remote-pull.txt"))).toBe(true);
  });

  test("stray capture file in helpDir fails", () => {
    const parityDir = makeTempParityDir();
    const helpDir = makeTempHelpDir();
    writeFileSync(join(helpDir, "bogus.txt"), "Usage: workrex bogus\n");

    const report = checkInventory({ helpDir, parityDir });
    expect(report.ok).toBe(false);
    expect(report.errors.some((err) => err.includes("bogus.txt"))).toBe(true);
  });

  test("removing a command from not-carried.md makes it a carried command", () => {
    const parityDir = makeTempParityDir();
    const original = readFileSync(join(parityDir, "not-carried.md"), "utf8");
    const withoutDocs = original
      .split("\n")
      .filter((line) => !line.startsWith("| `docs` |"))
      .join("\n");
    writeFileSync(join(parityDir, "not-carried.md"), withoutDocs);

    const relaxed = checkInventory({ helpDir: REAL_HELP_DIR, parityDir, strict: false });
    expect(relaxed.ok).toBe(true);
    expect(relaxed.results.find((row) => row.command === "docs")).toEqual({ command: "docs", status: "missing" });

    const strict = checkInventory({ helpDir: REAL_HELP_DIR, parityDir, strict: true });
    expect(strict.ok).toBe(false);
  });

  test("unknown command, invalid reason, or overlapping parity file for not-carried command fails", () => {
    const parityDir = makeTempParityDir();
    const original = readFileSync(join(parityDir, "not-carried.md"), "utf8");
    writeFileSync(
      join(parityDir, "not-carried.md"),
      `${original.trimEnd()}\n| \`imaginary\` | not rebuilt | Unknown command. |\n`,
    );

    const unknownReport = checkInventory({ helpDir: REAL_HELP_DIR, parityDir });
    expect(unknownReport.ok).toBe(false);
    expect(unknownReport.errors.some((err) => err.includes("imaginary"))).toBe(true);

    const badReasonDir = makeTempParityDir();
    writeFileSync(
      join(badReasonDir, "not-carried.md"),
      original.replace("| `dashboard` | not rebuilt |", "| `dashboard` | dropped |"),
    );
    const badReasonReport = checkInventory({ helpDir: REAL_HELP_DIR, parityDir: badReasonDir });
    expect(badReasonReport.ok).toBe(false);
    expect(badReasonReport.errors.some((err) => err.includes("invalid reason"))).toBe(true);

    const overlapDir = makeTempParityDir();
    writeFileSync(join(overlapDir, "dashboard.md"), renderParityDoc("dashboard", []));
    const overlapReport = checkInventory({ helpDir: REAL_HELP_DIR, parityDir: overlapDir });
    expect(overlapReport.ok).toBe(false);
    expect(overlapReport.errors.some((err) => err.includes("dashboard"))).toBe(true);

    const dupDir = makeTempParityDir();
    writeFileSync(
      join(dupDir, "not-carried.md"),
      `${original.trimEnd()}\n| \`dashboard\` | not rebuilt | Duplicate row. |\n`,
    );
    const dupReport = checkInventory({ helpDir: REAL_HELP_DIR, parityDir: dupDir });
    expect(dupReport.ok).toBe(false);
    expect(dupReport.errors.some((err) => err.includes('duplicate command "dashboard"'))).toBe(true);
  });

  test("parseHelpCapture and parseParityFlags handle edge cases cleanly", () => {
    const parsed = parseHelpCapture(
      [
        "Demo command",
        "",
        "Usage: workrex demo [OPTIONS]",
        "",
        "Options:",
        "      --alpha[=<VAL>]",
        "          Wrapped description mentioning --not-a-flag",
        "      --beta [<VAL>]",
        "      --gamma=<VAL>  Inline description",
        "  -q, --quiet        Quiet mode",
        "  -h, --help         Print help",
      ].join("\n"),
    );
    expect(parsed.flags).toEqual([
      { long: "--alpha", short: null, isHelp: false },
      { long: "--beta", short: null, isHelp: false },
      { long: "--gamma", short: null, isHelp: false },
      { long: "--quiet", short: "-q", isHelp: false },
      { long: "--help", short: "-h", isHelp: true },
    ]);

    const flagsResult = parseParityFlags(
      [
        "# demo",
        "",
        "## Flags",
        "",
        "| Long name | Short name | Value |",
        "|---|---|---|",
        "| `--pr` | — | `<NUMBER|URL>` |",
        "| `--pr` | - | duplicate |",
        "| `not-a-flag` | - | invalid |",
      ].join("\n"),
    );
    expect(flagsResult.found).toBe(true);
    expect(flagsResult.rows).toEqual([{ key: "--pr", short: null }]);
    expect(flagsResult.duplicates).toEqual(["--pr"]);
    expect(flagsResult.invalid).toEqual(["not-a-flag"]);
  });

  test("CLI rejects unknown flags with exit code 2 and works through a symlinked repo path", () => {
    const bad = runCli(["--bogus"]);
    expect(bad.status).toBe(2);
    expect(bad.stdout).toBe("");
    expect(bad.stderr).toContain("usage: node tools/lane-inventory.mjs");

    const missingVal = runCli(["--help-dir"]);
    expect(missingVal.status).toBe(2);
    expect(missingVal.stderr).toContain("usage: node tools/lane-inventory.mjs");

    const linkHost = makeTempDir("lane-inventory-link-");
    const linkedRepo = join(linkHost, "repo");
    symlinkSync(REPO_ROOT, linkedRepo);

    const linkedRun = runCli([], join(linkedRepo, "tools/lane-inventory.mjs"));
    expect(linkedRun.status).toBe(0);
    expect(linkedRun.stderr).toBe("");
    expect(linkedRun.stdout).toContain("add: missing");
    expect(linkedRun.stdout).toContain("remote: missing");
    expect(linkedRun.stdout).toContain("shell: missing");
  });
});
