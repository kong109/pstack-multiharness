import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const log = fileURLToPath(new URL("../plugins/pstack/skills/show-me-your-work/scripts/log.sh", import.meta.url));
const script = new URL("../plugins/pstack/skills/poteto-mode/scripts/ledger.mjs", import.meta.url);
const exec = promisify(execFile);
const header = "ts\tphase\tdecision\twhy\tevidence\tresult\n";
const start = ["start", "picked up the run", "previous agent stopped", "agent lead", "open"];

if (process.versions.bun) {
  const { test } = await import("bun:test");
  test("show-me-your-work and the SQLite ledger under Node", () => {
    const result = spawnSync("node", ["--test", fileURLToPath(import.meta.url)], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }, 30000);
} else {
  const { test } = await import("node:test");
  const { DatabaseSync } = await import("node:sqlite");
  const { agentDbPath, leafDbPath, mergeUpward, recordAgentStarted, runDbPath, startRun } = await import(script);

  function fixture(t, writePointer = true) {
    const worktree = mkdtempSync(join(tmpdir(), "pstack decisions "));
    t.after(() => rmSync(worktree, { recursive: true, force: true }));
    mkdirSync(join(worktree, ".git"));
    const cwd = join(worktree, "src", "nested");
    mkdirSync(cwd, { recursive: true });
    const runsDir = join(worktree, "runs");
    const ctx = startRun({ worktree, runsDir, runId: "test", rootAgentId: "lead", writePointer });
    const env = {
      ...process.env, PSTACK_RUN: "", PSTACK_RUNS_DIR: "", PSTACK_AGENT_ID: "", PSTACK_AGENT: "", PSTACK_DECISIONS_TSV: "",
    };
    const options = { cwd, env, encoding: "utf8", stdio: "pipe" };
    const write = (...args) => execFileSync("bash", [log, ...args], options);
    const exportTsv = (...args) => execFileSync("node", [fileURLToPath(script), "export-decisions", "--tsv", ...args], options);
    const leaf = (agent = "lead") => decisions(leafDbPath(ctx.runId, agent, ctx));
    return { ctx, cwd, env, options, write, exportTsv, leaf };
  }

  function decisions(file) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db.prepare("SELECT agent_id, ts, phase, decision, why, evidence, result FROM decisions ORDER BY ts").all()
        .map((row) => ({ ...row }));
    } finally {
      db.close();
    }
  }

  test("a pointer above the working directory sends the trail to the leaf and preserves the start row", (t) => {
    const { cwd, write, leaf, exportTsv } = fixture(t);
    const next = ["check", "ran tests", "verify change", "test.log", "pass"];
    assert.equal(write("logs/decisions.tsv", ...start), "");
    write("logs/decisions.tsv", ...next);
    assert.equal(existsSync(join(cwd, "logs")), false);
    const rows = leaf();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].agent_id, "lead");
    assert.match(rows[0].ts, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/);
    assert.equal(exportTsv(), header + [rows[0].ts, ...start].join("\t") + "\n" + [rows[1].ts, ...next].join("\t") + "\n");
  });

  test("the leaf keeps literal arguments and only the TSV export quotes and flattens cells", (t) => {
    const { ctx, cwd, env, write, leaf, exportTsv } = fixture(t, false);
    env.PSTACK_RUN = ctx.runId;
    env.PSTACK_RUNS_DIR = ctx.runsDir;
    const cells = ["=one\ttwo", "+$(echo hello) `pwd`", "--run=other\n'$HOME'", "@file\r\nline", '"quoted" ✓'];
    write("-", ...cells);
    assert.equal(existsSync(join(cwd, "-")), false);
    assert.equal(existsSync(join(cwd, "decisions.tsv")), false);
    const { ts, agent_id, ...stored } = leaf()[0];
    assert.equal(agent_id, "lead");
    assert.deepEqual(Object.values(stored), cells);
    assert.equal(exportTsv("--run", ctx.runId, "--agent", "lead"),
      header + ts + "\t'=one two\t'+$(echo hello) `pwd`\t'--run=other '$HOME'\t'@file  line\t'\"quoted\" ✓\n");
  });

  test("replaying a child's merge leaves one copy in the parent and root databases", (t) => {
    const { ctx, cwd, env, write, leaf, exportTsv } = fixture(t);
    recordAgentStarted({ agentId: "child", parentId: "lead" }, ctx);
    env.PSTACK_RUN = ctx.runId;
    env.PSTACK_AGENT_ID = "child";
    write("decisions.tsv", "check", "ran tests", "verify change", "test.log", "pass");
    assert.equal(existsSync(join(cwd, "decisions.tsv")), false);
    const child = leaf("child");
    assert.equal(child.length, 1);
    assert.equal(child[0].agent_id, "child");
    assert.equal(child[0].decision, "ran tests");
    assert.deepEqual(leaf(), []);
    for (let i = 0; i < 2; i++) mergeUpward({ ...ctx, agentId: "child" });
    assert.deepEqual(decisions(agentDbPath(ctx.runId, "lead", ctx)), child);
    assert.deepEqual(decisions(runDbPath(ctx.runId, ctx)), child);
    assert.equal(exportTsv(), header + child[0].ts + "\tcheck\tran tests\tverify change\ttest.log\tpass\n");
  });

  test("an explicit run wins over an inherited run, and ledger errors never start a second trail", (t) => {
    const { ctx, cwd, env, write, leaf } = fixture(t, false);
    env.PSTACK_RUNS_DIR = ctx.runsDir;
    env.PSTACK_RUN = "other";
    write("--run", ctx.runId, "-", ...start);
    assert.equal(leaf().length, 1);
    env.PSTACK_AGENT_ID = "../invalid";
    assert.throws(() => write("decisions.tsv", ...start), /Invalid ledger run or agent ID/);
    assert.equal(existsSync(join(cwd, "decisions.tsv")), false);
  });

  for (const { mode, nestedRepo, overrides, args = ["decisions.tsv"] } of [
    { mode: "outside the pointer's Git root", nestedRepo: true },
    { mode: "without SQLite", overrides: { NODE_OPTIONS: "--no-experimental-sqlite" }, args: ["-"] },
    { mode: "with --tsv-out", args: ["--tsv-out", "decisions.tsv"] },
    { mode: "with PSTACK_DECISIONS_TSV", overrides: { PSTACK_DECISIONS_TSV: "1" } },
  ]) {
    test(`atomic TSV append ${mode}`, async (t) => {
      const { cwd, env, options, write, leaf } = fixture(t);
      if (nestedRepo) mkdirSync(join(cwd, ".git"));
      Object.assign(env, overrides);
      write(...args, ...start);
      const evidence = ["a", "b", "c"].map((c) => c.repeat(32000));
      await Promise.all(evidence.map((value) =>
        exec("bash", [log, ...args, "check", "=1", "a\tb\nc", value, "pass"], options)));
      const file = readFileSync(join(cwd, "decisions.tsv"), "utf8");
      assert.ok(file.startsWith(header));
      const rows = file.slice(header.length).trimEnd().split("\n").map((line) => line.split("\t").slice(1));
      assert.deepEqual(rows.shift(), start);
      assert.deepEqual(rows.sort(), evidence.map((value) => ["check", "'=1", "a b c", value, "pass"]));
      assert.deepEqual(leaf(), []);
    });
  }

  test("a standalone copy without poteto-mode falls back to TSV and a symlinked skill still finds the ledger", (t) => {
    const { cwd, options, leaf } = fixture(t);
    const alone = mkdtempSync(join(tmpdir(), "pstack-standalone-"));
    t.after(() => rmSync(alone, { recursive: true, force: true }));
    const copied = join(alone, "show-me-your-work", "scripts", "log.sh");
    mkdirSync(dirname(copied), { recursive: true });
    copyFileSync(log, copied);
    execFileSync("bash", [copied, "-", ...start], options);
    const file = readFileSync(join(cwd, "decisions.tsv"), "utf8");
    assert.ok(file.startsWith(header));
    assert.deepEqual(file.slice(header.length).trimEnd().split("\t").slice(1), start);
    assert.deepEqual(leaf(), []);

    const linkedSkill = join(alone, "linked-skill");
    symlinkSync(dirname(dirname(log)), linkedSkill);
    execFileSync("bash", [join(linkedSkill, "scripts", "log.sh"), "-", "check", "via symlink", "physical path", "ref", "pass"], options);
    assert.equal(leaf().length, 1);
    assert.equal(leaf()[0].decision, "via symlink");
  });
}
