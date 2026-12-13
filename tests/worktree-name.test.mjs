import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectId, worktreeName, checkoutName } from "../plugins/pstack/skills/poteto-mode/scripts/worktree-name.mjs";

test("PR, issue and unnumbered work have different prefixes", () => {
  expect(worktreeName("zc", "d", { pr: 115 })).toBe("zcpr115-d");
  expect(worktreeName("zc", "d", { issue: 115 })).toBe("zc115-d");
  expect(worktreeName("zc", "d")).toBe("zc-d");
  expect(() => worktreeName("zc", "x", { issue: 10, pr: 15 })).toThrow();
  expect(() => worktreeName("zc", "x", { pr: "../" })).toThrow();
  expect(() => worktreeName("zc", "../x")).toThrow();
});

test("derive two initials per repository and honor case-insensitive overrides", () => {
  const home = mkdtempSync(join(tmpdir(), "ids-"));
  try {
    expect(projectId("owner/ZovaChart.git", home)).toBe("zc");
    expect(projectId("sample-app", home)).toBe("sa");
    expect(projectId("widget", home)).toBe("wi");
    const config = join(home, ".agents", "pstack");
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "project-ids.json"), JSON.stringify({ zovapane: "zn" }));
    expect(projectId("owner/ZovaPane", home)).toBe("zn");
    expect(projectId("owner/ZovaPlan", home)).toBe("zp");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("linked checkouts inherit the parent number unless the new task supplies one", () => {
  const home = mkdtempSync(join(tmpdir(), "worktree-names-"));
  const repo = join(home, "arbitrary-clone");
  const linked = join(home, "zcpr115-d");
  const git = (...args) => execFileSync("git", ["-C", repo, ...args]);
  try {
    mkdirSync(repo);
    git("init", "-q", "-b", "main");
    git("remote", "add", "origin", "git@example.org:owner/ZovaChart.git");
    git("-c", "user.name=t", "-c", "user.email=t@example.org", "commit", "-q", "--allow-empty", "-m", "base");
    git("worktree", "add", "-q", "--detach", linked, "HEAD");
    expect(checkoutName(linked, "review")).toBe("zcpr115-review");
    expect(checkoutName(linked, "fix", { issue: 18 })).toBe("zc18-fix");
    expect(checkoutName(linked, "agent-a", { description: "PR #116 for issue #115" })).toBe("zcpr116-agent-a");
    expect(checkoutName(repo, "zcpr115-d")).toBe("zcpr115-d");
    expect(checkoutName(repo, "d")).toBe("zc-d");
    git("worktree", "remove", linked);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
