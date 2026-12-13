import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SKILL_DIR = fileURLToPath(new URL("../plugins/pstack/skills/tackle", import.meta.url));
const SCRIPT = join(SKILL_DIR, "scripts/tackle.mjs");
const root = mkdtempSync(join(tmpdir(), "tackle-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const sha = (c) => c.repeat(40);
let runs = 0;

function makeRun(issues = [11, 12, 13], extra = {}, parent = root) {
  const dir = join(parent, `run-${++runs}`);
  mkdirSync(dir, { recursive: true });
  const run = {
    repo: "example-org/sample-app",
    runId: "20261014-11-13",
    base: "main",
    branch: "tackle/20261014-11-13/base",
    worktreeDir: join(root, "wt", "example-org-sample-app", "20261014-11-13"),
    startedAt: "2026-10-14T15:02:00Z",
    issues: issues.map((n) => ({
      number: n,
      title: `Issue ${n}`,
      url: `https://github.com/example-org/sample-app/issues/${n}`,
    })),
    noteworthy: [],
    ...extra,
  };
  const write = (rel, data) => {
    const file = join(dir, rel);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, JSON.stringify(data, null, 2));
  };
  write("run.json", run);
  return { dir, run, write, saveRun: () => write("run.json", run) };
}

const handin = (round, head, more = {}) => ({
  round,
  pr: 100 + round,
  url: `https://github.com/example-org/sample-app/pull/${100 + round}`,
  branch: "tackle/20261014-11-13/11",
  head,
  problem: "p",
  rootCause: "r",
  solution: "s",
  files: ["src/a.rs"],
  tests: ["t"],
  gate: "cargo test: 10 passed, 0 failed",
  mutants: ["m1", "m2", "m3"],
  ...more,
});

const review = (round, head, verdict, findings = [], lanes = [{ name: "gates", result: "pass" }], more = {}) => ({
  round,
  head,
  baseSha: sha("0"),
  patchId: sha("9"),
  verdict,
  summary: "sum",
  findings,
  lanes,
  ...more,
});

const actOn = { category: "act-on", summary: "wrong edge", where: "src/a.rs:1" };
const consider = { category: "consider", summary: "missing test for the empty case", where: "src/a.rs:2" };

function tackle(...args) {
  const out = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
  return out.status === 0 ? JSON.parse(out.stdout) : { error: out.stderr.trim(), code: out.status };
}
const status = (dir) => tackle("status", dir);

const merged = (r) => r.run.issues.forEach((it, i) => (it.merged = { pr: 101 + i, url: "u", commit: sha("c") }));
const landing = (approvedAt, more = {}) => ({
  pr: 200,
  url: "https://github.com/example-org/sample-app/pull/200",
  head: sha("e"),
  approvedAt,
  ...more,
});

function walkFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out.sort();
}

describe("tackle CLI", () => {
  test("retains existing worktrees on resume and prefixes new paths with the project ID", () => {
    const r = makeRun([115], { repo: "org/ZovaChart", worktreeDir: join(root, "legacy") });
    expect(status(r.dir).worktree).toBe(join(r.run.worktreeDir, "zc115-owner"));
    mkdirSync(join(r.run.worktreeDir, "115"), { recursive: true });
    mkdirSync(join(r.run.worktreeDir, "live"));
    r.write("115/handin-1.json", handin(1, sha("a")));
    const state = status(r.dir);
    expect(state.worktree).toBe(join(r.run.worktreeDir, "115"));
    expect(state.lanes.live).toBe(join(r.run.worktreeDir, "live"));
    expect(state.lanes.gates).toBe(join(r.run.worktreeDir, "zc115-gates"));
    r.run.projectId = "../";
    r.saveRun();
    expect(status(r.dir).error).toContain("projectId");
  });

  test("walks one issue from fix to merge", () => {
    const r = makeRun();
    expect([status(r.dir).next, status(r.dir).issue, status(r.dir).round]).toEqual(["fix", 11, 1]);
    expect(status(r.dir).worktree).toBe(join(r.run.worktreeDir, "sa11-owner"));
    r.write("11/handin-1.json", handin(1, sha("a")));
    expect(status(r.dir).next).toBe("verify");
    expect(status(r.dir).lanes).toEqual({
      gates: join(r.run.worktreeDir, "sa11-gates"),
      live: join(r.run.worktreeDir, "sa11-live"),
      regression: join(r.run.worktreeDir, "sa11-regression"),
    });
    r.write("11/review-1.json", review(1, sha("a"), "FAIL", [actOn]));
    expect([status(r.dir).next, status(r.dir).round, status(r.dir).strikes]).toEqual(["rework", 2, 1]);
    r.write("11/handin-2.json", handin(2, sha("b")));
    r.write("11/review-2.json", review(2, sha("b").slice(0, 7), "PASS+NOTES", [consider]));
    expect(status(r.dir).next).toBe("merge");
    r.run.issues[0].merged = { pr: 102, url: "u", commit: sha("c") };
    r.saveRun();
    expect([status(r.dir).next, status(r.dir).issue]).toEqual(["fix", 12]);
  });

  test("three failed rounds abort, and a reset grants three more", () => {
    const r = makeRun();
    for (const k of [1, 2]) {
      r.write(`11/handin-${k}.json`, handin(k, sha(String(k))));
      r.write(`11/review-${k}.json`, review(k, sha(String(k)), "FAIL", [actOn]));
    }
    expect(status(r.dir).next).toBe("rework");
    r.write("11/handin-3.json", handin(3, sha("3")));
    r.write("11/review-3.json", review(3, sha("3"), "FAIL", [actOn]));
    const s = status(r.dir);
    expect(s.next).toBe("abort");
    expect(s.reason).toMatch(/3 rounds in a row/);
    r.run.issues[0].resets = [3];
    r.saveRun();
    expect([status(r.dir).next, status(r.dir).round, status(r.dir).strikes]).toEqual(["rework", 4, 0]);
  });

  test("a blocked hand-in is a strike, and needsHuman aborts at once", () => {
    const r = makeRun();
    r.write("11/handin-1.json", { round: 1, blocked: { reason: "flaky env" } });
    expect([status(r.dir).next, status(r.dir).strikes]).toEqual(["rework", 1]);
    r.write("11/handin-2.json", { round: 2, blocked: { reason: "needs a product call", needsHuman: true } });
    expect(status(r.dir).next).toBe("abort");
  });

  test("all issues merged means land, final means done, abort means stopped", () => {
    const r = makeRun([11]);
    r.run.issues[0].merged = { pr: 101, url: "u", commit: sha("c") };
    r.saveRun();
    expect(status(r.dir).next).toBe("land");
    r.run.landing = landing("2026-10-15T01:00:00Z");
    r.saveRun();
    expect([status(r.dir).outcome, status(r.dir).next, status(r.dir).pr, status(r.dir).head]).toEqual([
      "approved",
      "await-lander",
      200,
      sha("e"),
    ]);
    r.run.landing.blocked = { reason: "CI red on the merge of main" };
    r.saveRun();
    expect([status(r.dir).next, status(r.dir).reason]).toEqual(["await-human", "CI red on the merge of main"]);
    r.run.final = { pr: 200, url: "u", commit: sha("d") };
    r.saveRun();
    expect([status(r.dir).outcome, status(r.dir).next]).toEqual(["merged", "done"]);
    const a = makeRun([11], { abort: { issue: 11, reason: "x" } });
    expect([status(a.dir).outcome, status(a.dir).next]).toEqual(["aborted", "stopped"]);
  });

  test("rejects files that break the rules", () => {
    const cases = [
      [
        (r) => {
          r.write("11/handin-1.json", handin(1, sha("a")));
          r.write("11/review-1.json", review(1, sha("a"), "PASS+NOTES", [actOn]));
        },
        /is PASS\+NOTES despite an act-on finding/,
      ],
      [
        (r) => {
          r.write("11/handin-1.json", handin(1, sha("a")));
          r.write("11/review-1.json", review(1, sha("a"), "PASS", [], [{ name: "live", result: "fail" }]));
        },
        /is PASS despite an act-on finding or failed lane/,
      ],
      [
        (r) => {
          r.write("11/handin-1.json", handin(1, sha("a")));
          r.write("11/review-1.json", review(1, sha("a"), "PASS", [consider]));
        },
        /that verdict is PASS\+NOTES/,
      ],
      [
        (r) => {
          r.write("11/handin-1.json", handin(1, sha("a")));
          r.write("11/review-1.json", review(1, sha("a"), "FAIL", [consider]));
        },
        /is FAIL with no act-on finding/,
      ],
      [
        (r) => {
          r.write("11/handin-1.json", handin(1, sha("a")));
          r.write("11/review-1.json", { ...review(1, sha("a"), "PASS"), patchId: "" });
        },
        /"patchId" must be a non-empty string/,
      ],
      [
        (r) => {
          r.write("11/handin-1.json", handin(1, sha("a")));
          r.write("11/review-1.json", review(1, sha("b"), "PASS"));
        },
        /not the handed-in head/,
      ],
      [(r) => r.write("11/handin-2.json", handin(2, sha("a"))), /handin-1\.json: missing/],
      [(r) => r.write("12/handin-1.json", handin(1, sha("a"))), /#12 has started although #11/],
      [
        (r) => {
          r.write("11/handin-1.json", handin(1, sha("a")));
          r.write("11/handin-2.json", handin(2, sha("b")));
        },
        /round 1 is awaiting-verdict/,
      ],
      [(r) => r.write("11/handin-1.json", { ...handin(1, sha("a")), rootCause: "" }), /"rootCause" must be a non-empty string/],
      [
        (r) => {
          r.run.worktreeDir = "wt/relative";
          r.saveRun();
        },
        /"worktreeDir" must be an absolute path/,
      ],
      [(r) => r.write("11/handin-1.json", handin(1, sha("a"), { noteworthy: [{ kind: "gossip", text: "x" }] })), /"kind" must be one of/],
      [
        (r) => {
          r.run.landing = landing("2026-10-15T01:00:00Z");
          r.saveRun();
        },
        /"landing" is set although #11 has not merged/,
      ],
      [
        (r) => {
          merged(r);
          r.run.landing = landing("last night");
          r.saveRun();
        },
        /"landing.approvedAt" must be an ISO date/,
      ],
      [
        (r) => {
          merged(r);
          r.run.landing = landing("2026-10-15T01:00:00Z", { head: "" });
          r.saveRun();
        },
        /"head" must be a non-empty string/,
      ],
      [
        (r) => {
          merged(r);
          r.run.landing = landing("2026-10-15T01:00:00Z");
          r.run.abort = { issue: 11, reason: "x" };
          r.saveRun();
        },
        /"landing" and "abort" are both set/,
      ],
    ];
    for (const [arrange, error] of cases) {
      const r = makeRun();
      arrange(r);
      const s = status(r.dir);
      expect(s.code).toBe(1);
      expect(s.error).toMatch(error);
    }
  });

  test("returns exit code 2 on invalid usage", () => {
    expect(tackle("bogus").code).toBe(2);
    expect(tackle("claim", root).code).toBe(2);
  });

  test("renders an aborted run with findings, links and escaping", () => {
    const r = makeRun([11, 12, 13], { abort: { issue: 12, reason: "3 rounds in a row ended without a passing verdict" } });
    r.run.issues[0].merged = { pr: 101, url: "https://github.com/example-org/sample-app/pull/101", commit: sha("c") };
    r.run.noteworthy = [{ kind: "decision", text: "Kept the <legacy> path; see #40." }];
    r.saveRun();
    r.write("11/handin-1.json", handin(1, sha("a"), { noteworthy: [{ kind: "follow-up", text: "Filed #77." }] }));
    r.write("11/review-1.json", review(1, sha("a"), "PASS+NOTES", [consider], [{ name: "live <ui>", result: "pass" }]));
    for (const k of [1, 2, 3]) {
      r.write(`12/handin-${k}.json`, handin(k, sha(String(k))));
      r.write(`12/review-${k}.json`, review(k, sha(String(k)), "FAIL", [actOn]));
    }
    const out = execFileSync(process.execPath, [SCRIPT, "render", r.dir], { encoding: "utf8" }).trim();
    const html = readFileSync(out, "utf8");
    expect(html.startsWith("<!doctype")).toBe(false);
    expect(html).toMatch(/<title>sample-app issues #11 #12 #13<\/title>/);
    expect(html).toMatch(/Stopped at #12/);
    expect(html).toMatch(/Why the run stopped at #12/);
    expect(html).toContain(`still on disk at <code>${join(r.run.worktreeDir, "sa12-owner")}</code>`);
    expect(html).toMatch(/Kept the &lt;legacy&gt; path/);
    expect(html).toMatch(/href="https:\/\/github\.com\/example-org\/sample-app\/issues\/40"/);
    expect(html).toMatch(/Filed <a [^>]*issues\/77/);
    expect(html).toMatch(/Deferred findings/);
    expect(html).toMatch(/missing test for the empty case/);
    expect(html).toMatch(/PASS\+NOTES/);
    expect(html).toMatch(/live &lt;ui&gt;/);
    expect(html).toMatch(/Act on<\/span> <span>wrong edge/);
    expect(html).toMatch(/Not started/);
    expect((html.match(/class="slide"/g) ?? []).length).toBe(6);
    const standalone = join(r.dir, "standalone.html");
    execFileSync(process.execPath, [SCRIPT, "render", r.dir, "--standalone", "--out", standalone]);
    expect(readFileSync(standalone, "utf8")).toMatch(/^<!doctype html>/);
  });

  test("queue drains approved landings in approval order", () => {
    const repo = join(root, "repo-queue");
    const approved = (at, runId) => {
      const r = makeRun([11], { runId }, repo);
      merged(r);
      r.run.landing = landing(at, { pr: Number(runId.slice(-2)) });
      r.saveRun();
      return r;
    };
    const tied = approved("2026-10-15T03:00:00Z", "run-02");
    const early = approved("2026-10-15T01:00:00Z", "run-03");
    const late = approved("2026-10-15T03:00:00Z", "run-01");
    makeRun([11, 12], {}, repo);
    const landed = approved("2026-10-14T23:00:00Z", "run-00");
    landed.run.final = { pr: 0, url: "u", commit: sha("d") };
    landed.saveRun();
    mkdirSync(join(repo, "not-a-run"));

    let q = tackle("queue", repo);
    expect(q.queue.map((e) => e.runId)).toEqual(["run-03", "run-01", "run-02"]);
    expect([q.next, q.runDir, q.pr, q.worktree]).toEqual(["land", early.dir, 3, join(early.run.worktreeDir, "sapr3-land")]);

    early.run.final = { pr: 3, url: "u", commit: sha("f") };
    early.saveRun();
    q = tackle("queue", repo);
    expect([q.next, q.runId]).toEqual(["land", "run-01"]);

    late.run.landing.blocked = { reason: "three FAIL verdicts on the merge of main" };
    late.saveRun();
    q = tackle("queue", repo);
    expect([q.next, q.runId, q.reason]).toEqual(["stopped", "run-01", "three FAIL verdicts on the merge of main"]);

    for (const r of [tied, late]) {
      r.run.final = { pr: 9, url: "u", commit: sha("f") };
      r.saveRun();
    }
    expect(tackle("queue", repo)).toEqual({ next: "idle", queue: [] });
  });

  test("queue refuses to pick a head while an approved run is unreadable", () => {
    const repo = join(root, "repo-invalid");
    const good = makeRun([11], {}, repo);
    merged(good);
    good.run.landing = landing("2026-10-15T02:00:00Z");
    good.saveRun();
    const busy = makeRun([11], {}, repo);
    busy.write("11/handin-1.json", { round: 1 });
    expect(tackle("queue", repo).next).toBe("land");
    const broken = makeRun([11], {}, repo);
    merged(broken);
    broken.run.landing = landing("2026-10-15T01:00:00Z", { pr: "x" });
    broken.saveRun();
    const q = tackle("queue", repo);
    expect(q.next).toBe("fix-invalid");
    expect(q.invalid.map((i) => i.runDir)).toEqual([broken.dir]);
    expect(tackle("queue", join(root, "no-such-repo")).error).toMatch(/missing/);
  });

  test("one lander holds a repo at a time", () => {
    const repo = join(root, "repo-lock");
    mkdirSync(repo);
    expect(tackle("claim", repo, "lander-a").claimed).toBe(true);
    expect(tackle("claim", repo, "lander-a").claimed).toBe(true);
    expect(tackle("claim", repo, "lander-b").error).toMatch(/held by lander-a/);
    expect(tackle("release", repo, "lander-b").error).toMatch(/held by lander-a, not lander-b/);
    expect(tackle("release", repo, "lander-a").released).toBe(true);
    expect(tackle("claim", repo, "lander-b").claimed).toBe(true);
  });

  test("renders an approved landing on the cover", () => {
    const r = makeRun([11]);
    merged(r);
    r.run.landing = landing("2026-10-15T01:00:00Z");
    r.saveRun();
    const html = readFileSync(execFileSync(process.execPath, [SCRIPT, "render", r.dir], { encoding: "utf8" }).trim(), "utf8");
    expect(html).toMatch(/1 issue verified and approved to land on main/);
    expect(html).toMatch(/waits its turn in the lander's queue/);
    expect(html).toMatch(/<dt>Landing PR<\/dt><dd><a href="https:\/\/github\.com\/example-org\/sample-app\/pull\/200"/);
  });

  test("renders a merged deck with generic reviewer labels and no hardcoded account names", () => {
    const r = makeRun([11]);
    r.write("11/handin-1.json", handin(1, sha("a")));
    const reviewUrl = "https://github.com/example-org/sample-app/pull/101#pullrequestreview-123";
    r.write("11/review-1.json", review(1, sha("a"), "PASS", [], [{ name: "gates", result: "pass" }], { reviewUrl }));
    merged(r);
    r.run.landing = landing("2026-10-15T01:00:00Z");
    r.run.final = {
      pr: 200,
      url: "https://github.com/example-org/sample-app/pull/200",
      commit: sha("f"),
      finishedAt: "2026-10-15T01:30:00Z",
    };
    r.saveRun();

    const html = readFileSync(execFileSync(process.execPath, [SCRIPT, "render", r.dir], { encoding: "utf8" }).trim(), "utf8");
    expect(html).toContain("Every issue passed pstack verification, was approved by the reviewer account, and landed through one PR.");
    expect(html).toContain(`<a href="${reviewUrl}" target="_blank" rel="noopener">PR review</a>`);
    expect(html).not.toMatch(/approved as [a-z0-9-]+/i);
    expect(html).not.toMatch(/(?<!#)\b[a-z]{4,}\d{2,}\b/i);
  });
});

describe("tackle skill packaging and privacy", () => {
  test("all skill files use LF endings and contain no private accounts, home paths, or workrex mentions", () => {
    const files = walkFiles(SKILL_DIR);
    expect(files.length).toBeGreaterThanOrEqual(4);
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      expect(text.includes("\r"), `${file} contains CR`).toBe(false);
      expect(text, `${file} names a private account`).not.toMatch(/(?<!#)\b[a-z]{4,}\d{2,}\b/i);
      expect(text, `${file} names a local home or drive path`).not.toMatch(/(?:^|[\s"'`(])(?:[A-Z]:[\\/]|\/Users\/|\/home\/)/);
      expect(text, `${file} references workrex`).not.toMatch(/workrex/i);
      expect(text, `${file} references loose skills path`).not.toMatch(/(?:~|\$HOME)\/\.agents\/skills\/tackle/);
    }
  });

  test("SKILL.md and briefs.md document config keys, placeholders, bundled paths, and lane cleanup", () => {
    const skillMd = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8");
    expect(skillMd).toContain("github.author");
    expect(skillMd).toContain("github.reviewer");
    expect(skillMd).toContain("<skill>/scripts/tackle.mjs");
    expect(skillMd).toContain("lane worktrees --prune --lanes");
    expect(skillMd).toContain("pstack:poteto-agent");

    const briefsMd = readFileSync(join(SKILL_DIR, "briefs.md"), "utf8");
    expect(briefsMd).toContain("<author>");
    expect(briefsMd).toContain("<reviewer>");
    expect(briefsMd).toContain("<skill>/formats.md");
  });
});
