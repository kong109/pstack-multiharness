#!/usr/bin/env node
import { spawnSync } from "node:child_process";

function git(args, allowEmpty = false) {
  const { status, stdout, stderr, error } = spawnSync("git", args, {
    encoding: "utf8", maxBuffer: 32 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" },
  });
  if (error) throw error;
  if (status !== 0 && !(allowEmpty && status === 1 && !stderr)) throw new Error(stderr.trim() || "Git failed");
  if (stderr.trim()) throw new Error(stderr.trim());
  return stdout.trim();
}

function measure([base, candidate, separator, ...scope]) {
  if (!base || !candidate || separator !== "--" || !scope.length || scope.includes("")) {
    throw new Error("Usage: node measure.mjs BASE CANDIDATE|WORKTREE -- <production pathspec> ...");
  }
  if (git(["rev-parse", "--show-prefix"])) throw new Error("Run from the repository root");
  const commit = ref => git(["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"]);
  const from = commit(base);
  const to = candidate === "WORKTREE" ? candidate : commit(candidate);
  function count(ref) {
    const working = ref === "WORKTREE";
    const output = git(["grep", "-I", "-c", "-h", "--no-textconv",
      ...(working ? ["--untracked", "--exclude-standard"] : []),
      "-e", "[^[:space:]]", ...(!working ? [ref] : []), "--", ...scope], true);
    return output.split(/\r?\n/).reduce((total, n) => total + Number(n), 0);
  }
  const before = count(from);
  if (!before) throw new Error("No nonblank baseline lines in scope. Check the pathspecs.");
  const after = count(to);
  const removed = before - after;
  return { from, to, scope, before, after, removed, reductionPercent: Number((removed * 100 / before).toFixed(2)) };
}

try {
  console.log(JSON.stringify(measure(process.argv.slice(2)), null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
