import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveRole } from "../plugins/pstack/skills/poteto-mode/scripts/resolve-models.mjs";

const measure = fileURLToPath(new URL("../plugins/pstack/skills/reduce/scripts/measure.mjs", import.meta.url));

test("Reduce uses its own ordered seats and efforts, falling back only on older sheets", () => {
  const old = "arena runners: opus@high, gpt-6.1-sol@medium\ndefault effort: high";
  const current = old + "\nreduce runners: gpt-6.1-sol->pi@medium, opus, opus";
  expect(resolveRole(old, "reduce runners", "sonnet")).toEqual(resolveRole(old, "arena runners"));
  expect(resolveRole("", "reduce runners", "sonnet")).toEqual(resolveRole("", "arena runners", "sonnet"));
  expect(resolveRole(current, "arena runners")).toEqual(resolveRole(old, "arena runners"));
  expect(resolveRole(current, "reduce runners")).toEqual([
    { harness: "pi", model: "openai-codex/gpt-6.1-sol", effort: "medium" },
    { model: "opus", effort: "high" },
    { model: "opus", effort: "high" },
  ]);
  expect(() => resolveRole(current + "\nreduce runners: sonnet", "reduce runners")).toThrow("Duplicate");
});

test("measure compares equivalent implementations, includes new sources and excludes tests", () => {
  const cwd = mkdtempSync(join(tmpdir(), "reduce-"));
  const run = (bin, ...args) => execFileSync(bin, args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  const git = (...args) => run("git", ...args);
  const count = (ref, ...scope) => JSON.parse(run(process.execPath, measure, "HEAD~0", ref, "--", ...scope));
  const write = (name, text) => writeFileSync(join(cwd, name), text);
  try {
    git("init", "-q");
    const commit = () => { git("add", "."); git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "fixture"); };
    write("sum.cjs", "module.exports = xs => {\n\n  let n = 0;\n  for (const x of xs) n += x;\n  return n;\n};\n");
    write("sum.test.cjs", "const sum = require('./sum.cjs');\nconsole.log(JSON.stringify([sum([]), sum([1,-3,7])]));\n");
    commit();
    const baseline = run(process.execPath, "sum.test.cjs");
    write("sum.cjs", "module.exports = xs => xs.reduce((a,b) => a+b, 0);\n");
    expect(run(process.execPath, "sum.test.cjs")).toBe(baseline);
    const scope = ["*.cjs", ":(exclude)*.test.cjs"];
    expect(count("WORKTREE", ...scope)).toMatchObject({ before: 5, after: 1, removed: 4, reductionPercent: 80 });
    write("new file.cjs", "const n = 1;\n");
    expect(count("WORKTREE", ...scope).after).toBe(2);
    expect(() => count("WORKTREE", "*.missing")).toThrow();
    expect(() => count("WORKTREE")).toThrow();
    commit();
    const result = JSON.parse(run(process.execPath, measure, "HEAD~1", "HEAD", "--", ...scope));
    expect(result).toMatchObject({ before: 5, after: 2, reductionPercent: 60 });
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
