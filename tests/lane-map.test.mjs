import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { laneMap, withLaneMap } from "../plugins/pstack/skills/poteto-mode/scripts/lane-map.mjs";
import { findSheet, resolveRole, trailReviewers } from "../plugins/pstack/skills/poteto-mode/scripts/resolve-models.mjs";

setDefaultTimeout(60_000);

let home;
afterEach(() => { if (home) rmSync(home, { recursive: true, force: true }); });

function fixture() {
  home = mkdtempSync(join(tmpdir(), "pstack lane map "));
  const cwd = join(home, "origin");
  const target = join(home, "destination");
  for (const dir of [cwd, target]) execFileSync("git", ["init", "-q", dir]);
  const env = { HOME: home, USERPROFILE: home, GIT_CONFIG_GLOBAL: join(home, "empty") };
  for (const [dir, text] of [
    [".codex", "session hook: off\n# ignored\nstrongest judgment: gpt-6.3-astra@max\narena runners: opus->agy@high, opus->agy@high\ndefault effort: medium\n"],
    [".claude", "coordinators: sonnet\n"],
  ]) {
    mkdirSync(join(home, dir));
    writeFileSync(join(home, dir, "pstack-models.md"), text);
  }
  return { cwd, env, home, target, session: "codex" };
}

const cfg = {
  hooks: { post_create: ["echo original"] },
  files: { copy: ["config", ".pstack/models.md"] },
  remote_files: { copy: [".pstack/models.md", "other"] },
};
const context = { config: async () => cfg };

function runHook(hook, { env, target }) {
  const win = process.platform === "win32";
  execFileSync(win ? "powershell.exe" : "bash", win ? ["-NoProfile", "-Command", hook] : ["-c", hook], {
    cwd: target, env: { ...process.env, ...env, LANE_WORKTREE_PATH: target }, stdio: "pipe",
  });
}

test("the remote hook installs only the parent's role settings, even when the destination defaults differ", async () => {
  const options = fixture();
  const { env, target } = options;
  const prepared = await withLaneMap(context, options).config();
  expect(prepared.files.copy).toEqual(["config"]);
  expect(prepared.remote_files.copy).toEqual(["other"]);
  expect(prepared.hooks.post_create[0]).toBe("echo original");
  expect(cfg.hooks.post_create).toHaveLength(1);
  const hook = prepared.hooks.post_create[1];
  const child = { cwd: target, home, env, session: "claude" };
  expect(findSheet(child).scope).toBe("user");
  runHook(hook, options);
  expect(findSheet(child).scope).toBe("project");
  const text = readFileSync(findSheet(child).path, "utf8");
  expect(text).toEqual(laneMap(options));
  expect(text).not.toContain("session hook");
  expect(text).not.toContain("# ignored");
  expect(text).toContain("coordinators: gpt-6.3-astra@max");
  expect(text).toContain("reduce runners: opus->agy@high, opus->agy@high");
  expect(resolveRole(text, "bug-fix", null, child)[0].effort).toBe("medium");
  expect(laneMap(child)).toBe(text);
  expect(() => trailReviewers(laneMap(child), "opus")).toThrow("No confirmed different family");
  expect(execFileSync("git", ["status", "--porcelain"], { cwd: target, env: { ...process.env, ...env }, encoding: "utf8" })).toBe("");
  expect(execFileSync("git", ["check-ignore", ".pstack/models.md.bak"], { cwd: target, env: { ...process.env, ...env }, encoding: "utf8" }).trim()).toBe(".pstack/models.md.bak");
});

test("a lane on another host records into its own runs folder", async () => {
  const pointers = [];
  for (const known of [true, false]) {
    const options = fixture();
    const runsDir = known ? options.cwd : join(home, "not", "here");
    const pane = { v: 1, runId: "run", agentId: "lane", parentId: "root", runsDir };
    runHook((await withLaneMap(context, { ...options, pane }).config()).hooks.post_create[1], options);
    pointers.push([JSON.parse(readFileSync(join(options.target, ".pstack/run.json"), "utf8")).runsDir, runsDir]);
    rmSync(home, { recursive: true, force: true });
  }
  expect(pointers[0][0]).toBe(pointers[0][1]);
  expect(pointers[1][0]).toBeUndefined();
});

test("children inherit only the parent's selected review pool and mapped effort", () => {
  const options = fixture();
  const file = join(home, ".codex/pstack-models.md");
  const legacy = "arena cross-judge pool: gpt-6.3-astra@high, opus@medium\n";
  writeFileSync(file, legacy);
  expect(trailReviewers(laneMap(options), "gpt-6.3-astra")).toEqual([{ model: "opus", effort: "medium" }]);
  writeFileSync(file, legacy + "trail reviewer pool: gemini-4-neon@high\n");
  expect(trailReviewers(laneMap(options), "gpt-6.3-astra")).toEqual([{ model: "gemini-4-neon", effort: "high", harness: "agy" }]);
});

test("a conflicting destination map cannot be overwritten, tracked or untracked", async () => {
  const options = fixture();
  const hook = (await withLaneMap(context, options).config()).hooks.post_create[1];
  const file = join(options.target, ".pstack/models.md");
  mkdirSync(join(options.target, ".pstack"));
  writeFileSync(file, "coordinators: opus\n");
  expect(() => runHook(hook, options)).toThrow();
  execFileSync("git", ["add", "-f", ".pstack/models.md"], { cwd: options.target });
  expect(() => runHook(hook, options)).toThrow();
  expect(readFileSync(file, "utf8")).toBe("coordinators: opus\n");
});

test("malformed roles fail before any child starts", () => {
  const options = fixture();
  writeFileSync(join(home, ".codex/pstack-models.md"), "bug-fix: opus\nbug-fix: fable\n");
  expect(() => withLaneMap(context, options)).toThrow("Duplicate role");
});
