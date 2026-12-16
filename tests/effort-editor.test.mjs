import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createEditorServer, editor } from "../plugins/pstack/skills/pstack-effort/scripts/serve.mjs";
import { findSheet, resolveRole, trailReviewers, userSheet } from "../plugins/pstack/skills/poteto-mode/scripts/resolve-models.mjs";
import { parseSheet, slotText } from "../plugins/pstack/skills/pstack-effort/scripts/sheet.mjs";

const homes = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });
const harnesses = ["claude", "codex", "agy", "muse", "grok", "omp", "pi", "opencode"];
const read = path => readFileSync(path, "utf8");
const old = "# Keep this note\r\nbug-fix: opus@high\r\nsession hook: off\r\n";

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "pstack-editor-"));
  homes.push(home);
  const project = join(home, "repo");
  mkdirSync(project);
  const options = { project, home, env: {} };
  const sheets = harnesses.map(session => userSheet(session, options));
  for (const path of sheets) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, old);
  }
  const app = editor(options);
  const data = app.load();
  const rows = data.roles.map(r => r.role + ": " + r.slots.map(slotText).join(", "));
  rows[0] = "bug-fix: sonnet@medium";
  const request = { source: "user", scope: "user", rows, revision: data.local.revision };
  return { app, data, request, options, sheets, project, home };
}

test("applying user and project defaults across eight harnesses leaves unconfigured trail review blocked", () => {
  const { app, request, options, sheets, project, home } = fixture();
  const preview = app.action({ ...request, action: "preview" });
  expect(preview.files).toHaveLength(9);
  for (const path of sheets) expect(read(path)).toBe(old);
  app.action({ ...request, action: "apply", review: preview.review });
  for (const path of sheets) {
    expect(read(path + ".bak")).toBe(old);
    expect(read(path)).toStartWith(old.replace("opus@high", "sonnet@medium"));
    expect(read(path)).toContain("thermos reviewers: opus\r\nno-comments reviewer: opus\r\n");
    expect(read(path)).toContain("trail reviewer pool: inherit-parent\r\n");
    expect(parseSheet(read(path)).roles).toHaveLength(15);
  }
  const shared = join(home, ".agents", "pstack", "models.md");
  expect(read(shared)).not.toContain("session hook");
  const active = session => findSheet({ ...options, cwd: project, session });
  for (const session of harnesses) {
    expect(active(session).scope).toBe("user");
    expect(resolveRole(read(active(session).path), "bug-fix", undefined, { session })[0]).toMatchObject({ model: "sonnet", effort: "medium" });
  }
  const change = { ...request, scope: "project", revision: app.load().local.revision };
  change.rows = change.rows.map(row => row.replace("sonnet@medium", "opus@high"));
  const { review } = app.action({ ...change, action: "preview" });
  app.action({ ...change, action: "apply", review });
  expect(app.load().scope).toBe("project");
  for (const session of harnesses) {
    const found = active(session);
    expect(found.path).toBe(join(project, ".pstack", "models.md"));
    expect(resolveRole(read(found.path), "bug-fix", undefined, { session })[0]).toMatchObject({ model: "opus", effort: "high" });
  }
  for (const path of sheets) expect(read(path)).toContain("bug-fix: sonnet@medium");
});

test("user and project presets save independent snapshots and deletion checks scope and version", () => {
  const { app, request, sheets, home, project } = fixture();
  const save = { ...request, action: "save", name: "test-1.2" };
  app.action(save);
  const { presets } = app.action({ ...save, scope: "project" });
  expect(presets.map(p => p.scope)).toEqual(["user", "project"]);
  const path = join(home, ".agents", "pstack", "presets", "test-1.2.md");
  expect(read(path)).toContain("thermos reviewers: opus");
  expect(read(path)).not.toContain("session hook");
  for (const file of sheets) expect(read(file)).toBe(old);
  expect(() => app.action(save)).toThrow();
  expect(() => app.action({ ...save, name: "../models" })).toThrow();
  const remove = { ...save, action: "delete", revision: presets[0].revision };
  expect(() => app.action({ ...remove, scope: "project" })).toThrow();
  writeFileSync(path, old);
  expect(() => app.action(remove)).toThrow("changed");
  expect(read(path)).toBe(old);
  app.action({ ...remove, revision: app.load().presets[0].revision });
  expect(existsSync(path)).toBe(false);
  expect(existsSync(join(project, ".pstack", "presets", "test-1.2.md"))).toBe(true);
  const standalone = editor({ home, env: {} });
  expect(standalone.load().local.targets.project).toBeUndefined();
  expect(() => standalone.action({ ...save, scope: "project" })).toThrow();
});

test("no writes on stale reviews, invalid roles or a failed multi-file update", () => {
  const { app, request, sheets, home, project } = fixture();
  const preview = { ...request, action: "preview" };
  const { review } = app.action(preview);
  const apply = { ...request, action: "apply", review };
  expect(() => app.action({ ...apply, review: null })).toThrow();
  expect(() => app.action({ ...apply, scope: "project" })).toThrow();
  expect(() => app.action({ ...preview, rows: ["session hook: on", ...request.rows.slice(1)] })).toThrow();
  expect(() => app.action({ ...preview, rows: ["bug-fix: opus@turbo", ...request.rows.slice(1)] })).toThrow();
  expect(existsSync(join(project, ".pstack", "models.md"))).toBe(false);
  writeFileSync(sheets[1], old + "# concurrent edit\n");
  expect(() => app.action(apply)).toThrow("changed");
  expect(read(sheets[0])).toBe(old);
  writeFileSync(sheets[1], old);
  mkdirSync(sheets[1] + ".bak");
  expect(() => app.action(apply)).toThrow();
  expect(existsSync(join(home, ".agents", "pstack", "models.md"))).toBe(false);
  for (const file of sheets) expect(read(file)).toBe(old);
});

test("local page serves the editor and accepts only same-origin JSON commands", async () => {
  const { options, request } = fixture();
  const server = createEditorServer(options);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const origin = "http://127.0.0.1:" + server.address().port;
    const html = await (await fetch(origin)).text();
    expect(html).toContain("Set user default");
    expect(html).toContain("Set project map");
    const post = site => fetch(origin + "/edit", { method: "POST", headers: { Origin: site, "Content-Type": "application/json" },
      body: JSON.stringify({ ...request, action: "preview" }) });
    expect((await post("https://example.com")).status).toBe(403);
    expect((await post(origin)).status).toBe(200);
  } finally { server.close(); }
});

test("overwrite targets the confirmed preset and refuses stale, missing, and invalid replacements", () => {
  const { app, request, sheets, home, project } = fixture();
  const save = { ...request, action: "save", name: "daily" };
  app.action(save);
  const { presets } = app.action({ ...save, scope: "project" });
  const userFile = join(home, ".agents", "pstack", "presets", "daily.md");
  const projectFile = join(project, ".pstack", "presets", "daily.md");
  const original = read(userFile);
  const rows = request.rows.map(row => row.replace("sonnet@medium", "opus@low"));
  const overwrite = { ...save, action: "overwrite", rows, presetRevision: presets[0].revision };
  expect(() => app.action({ ...overwrite, presetRevision: undefined })).toThrow("changed");
  expect(() => app.action({ ...overwrite, name: "missing" })).toThrow("removed");
  expect(() => app.action({ ...overwrite, rows: ["bug-fix: opus@invalid", ...rows.slice(1)] })).toThrow();
  expect(read(userFile)).toBe(original);
  const updated = app.action(overwrite);
  expect(updated.presets[0].revision).not.toBe(presets[0].revision);
  expect(read(userFile)).toContain("bug-fix: opus@low");
  expect(read(projectFile)).toBe(original);
  expect(() => app.action(overwrite)).toThrow("changed");
  const newUser = read(userFile);
  app.action({ ...overwrite, scope: "project", rows: request.rows.map(row => row.replace("sonnet@medium", "opus@max")),
    presetRevision: presets[1].revision });
  expect(read(projectFile)).toContain("bug-fix: opus@max");
  expect(read(userFile)).toBe(newUser);
  for (const path of sheets) expect(read(path)).toBe(old);
  expect(existsSync(join(project, ".pstack", "models.md"))).toBe(false);
});

test("a saved Reduce lineup stays independent of Arena in both scopes and every harness", () => {
  const { app, request, options, sheets, project } = fixture();
  const lineup = ["gemini-4-neon@xhigh", "gpt-6.3-astra@high"];
  const rows = request.rows.map(row => row.startsWith("reduce runners:") ? "reduce runners: " + lineup.join(", ") : row);
  for (const scope of ["user", "project"]) {
    const save = { ...request, rows, action: "save", scope, name: "small" };
    app.action(save);
    const saved = app.load().presets.find(p => p.scope === scope && p.name === "small");
    expect(saved.roles.find(r => r.role === "reduce runners").slots.map(slotText)).toEqual(lineup);
    expect(saved.roles.find(r => r.role === "arena runners").slots.map(slotText)).toEqual(["opus", "fable", "sonnet", "haiku"]);
  }
  for (const scope of ["user", "project"]) {
    const action = { ...request, scope, rows, revision: app.load("user").local.revision };
    const { review } = app.action({ ...action, action: "preview" });
    app.action({ ...action, action: "apply", review });
    for (const session of harnesses) {
      const active = findSheet({ ...options, session, cwd: project });
      expect(active.scope).toBe(scope);
      expect(resolveRole(read(active.path), "reduce runners", undefined, { session }).map(s => s.effort)).toEqual(["xhigh", "high"]);
    }
  }
  for (const file of sheets) expect(read(file)).toContain("reduce runners: " + lineup.join(", "));
});

test("a saved trail pool stays independent of Arena for user and project defaults", () => {
  const { app, request, options, project } = fixture();
  const pool = ["gpt-6.3-astra@high", "opus@medium", "gemini-4-neon@high"];
  const rows = request.rows.map(row => row.startsWith("trail reviewer pool:") ? "trail reviewer pool: " + pool.join(", ") : row);
  for (const scope of ["user", "project"]) {
    const action = { ...request, scope, rows, revision: app.load("user").local.revision };
    app.action({ ...action, action: "save", name: "independent" });
    const saved = app.load().presets.find(p => p.scope === scope && p.name === "independent");
    expect(saved.roles.find(r => r.role === "trail reviewer pool").slots.map(slotText)).toEqual(pool);
    const { review } = app.action({ ...action, action: "preview" });
    app.action({ ...action, action: "apply", review });
    for (const session of harnesses) {
      const active = findSheet({ ...options, session, cwd: project });
      expect(active.scope).toBe(scope);
      const seats = trailReviewers(read(active.path), "gpt-6.3-astra", { session });
      expect(seats.map(s => [s.model, s.effort])).toEqual([["opus", "medium"], ["gemini-4-neon", "high"]]);
    }
  }
});

test("coordinators keep their configured effort independently of prose and escalation", () => {
  const { app, request, sheets, project } = fixture();
  const rows = request.rows.map(row => row.startsWith("coordinators:") ? "coordinators: gpt-6.3-astra@high" :
    row.startsWith("strongest judgment:") ? "strongest judgment: gpt-6.3-astra@max" : row);
  for (const scope of ["user", "project"]) {
    const save = { ...request, scope, rows, revision: app.load("user").local.revision };
    const { presets } = app.action({ ...save, action: "save", name: "leaders" });
    const roles = presets.find(p => p.scope === scope).roles;
    expect(roles.find(r => r.role === "coordinators").slots.map(slotText)).toEqual(["gpt-6.3-astra@high"]);
    const { review } = app.action({ ...save, action: "preview" });
    app.action({ ...save, action: "apply", review });
  }
  for (const file of [...sheets, join(project, ".pstack/models.md")]) {
    expect(resolveRole(read(file), "coordinators")).toEqual([{ harness: "codex", model: "gpt-6.3-astra", effort: "high" }]);
    expect(resolveRole(read(file), "strongest judgment")[0].effort).toBe("max");
    expect(resolveRole(read(file), "judgment and prose")[0].model).toBe("opus");
  }
});
