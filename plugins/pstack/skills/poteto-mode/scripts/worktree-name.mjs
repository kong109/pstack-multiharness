import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

function checkedId(id) {
  if (typeof id !== "string" || !/^[a-z0-9]{2}$/.test(id)) throw new Error("Expected a two-character project ID");
  return id;
}

export function projectId(repo, home = homedir()) {
  const name = repo.split(/[\\/]/).pop().replace(/\.git$/i, "");
  const file = join(home, ".agents", "pstack", "project-ids.json");
  if (existsSync(file)) {
    const ids = JSON.parse(readFileSync(file, "utf8"));
    if (Object.hasOwn(ids, name.toLowerCase())) return checkedId(ids[name.toLowerCase()]);
  }
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const id = words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? "").slice(0, 2);
  return id.padEnd(2, "x");
}

export function worktreeName(id, suffix, { pr, issue } = {}) {
  checkedId(id);
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(suffix)) throw new Error("Expected a worktree label");
  if (pr != null && issue != null) throw new Error("Choose either --pr or --issue");
  const number = pr ?? issue;
  if (number != null && !/^[1-9][0-9]*$/.test(number)) throw new Error("Expected a positive GitHub number");
  const prefix = id + (pr != null ? "pr" : "") + (number ?? "");
  return prefix + "-" + suffix;
}

// Learn the project from the main checkout, even when launching from a linked worktree.
export function checkoutName(cwd, suffix, { pr, issue, description = "" } = {}) {
  const git = (...args) => {
    const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
    return result.status === 0 ? result.stdout.trim() : "";
  };
  const common = git("rev-parse", "--path-format=absolute", "--git-common-dir");
  const root = git("rev-parse", "--show-toplevel") || cwd;
  const repo = git("config", "--get", "remote.origin.url").replace(/\/+$/, "") || basename(basename(common) === ".git" ? dirname(common) : root);
  const id = projectId(repo);
  const prefix = new RegExp("^" + id + "(?:(pr)?([1-9][0-9]*))?-(.+)$", "i");
  const named = suffix.match(prefix);
  if (named && pr == null && issue == null) return worktreeName(id, named[3], named[1] ? { pr: named[2] } : { issue: named[2] });
  if (pr == null && issue == null) {
    const parent = basename(root).match(prefix);
    const tagged = /^(pr|issue)[ #/-]*([1-9][0-9]*)(?=$|\b|_)/i;
    const ref = description.match(tagged) || suffix.match(tagged) || (parent?.[2] && parent) || git("branch", "--show-current").match(tagged);
    if (ref) {
      if (ref[1]?.toLowerCase() === "pr") pr = ref[2];
      else issue = ref[2];
    }
  }
  return worktreeName(id, named?.[3] ?? suffix, { pr, issue });
}
