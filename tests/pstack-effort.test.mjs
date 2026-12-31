import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { checkForeignTarget } from "../plugins/pstack/skills/poteto-mode/scripts/foreign-launch.mjs";
import { harnesses, resolveRole } from "../plugins/pstack/skills/poteto-mode/scripts/resolve-models.mjs";
import { apply, parseMessage, planApply } from "../plugins/pstack/skills/pstack-effort/scripts/apply.mjs";
import { buildProviders, codexModels, pageData, pageHtml, providerFor, readPresets } from "../plugins/pstack/skills/pstack-effort/scripts/render.mjs";
import { parseSheet, slotText } from "../plugins/pstack/skills/pstack-effort/scripts/sheet.mjs";

const render = fileURLToPath(new URL("../plugins/pstack/skills/pstack-effort/scripts/render.mjs", import.meta.url));
const providersJson = JSON.parse(readFileSync(new URL("../plugins/pstack/skills/poteto-mode/scripts/providers.json", import.meta.url), "utf8"));

const sheet = `# pstack model configuration
Roles below are edited by the page.

feature: opus@high
arena runners: opus@xhigh, gpt-6.1-sol@xhigh
swarm workers: inherit-parent
perf-issue: opus->claude@medium
default effort: max
session hook: off
`;

const pageSheet = sheet.replace("default effort:", "hillclimb: ollama:qwen3:8b@high\njudgment and prose: muse@low, gpt-6.1-sol->codex@high\ndefault effort:");

const codexCache = {
  models: [
    { slug: "gpt-6.1-sol", display_name: "GPT-6.1-Sol", visibility: "list", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }, { effort: "ultra" }] },
    { slug: "gpt-6-astra", display_name: "GPT-6-Astra", visibility: "list", supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }] },
    { slug: "gpt-5-hidden", display_name: "Hidden", visibility: "hide", supported_reasoning_levels: [{ effort: "low" }] },
  ],
};

const directories = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
const scratch = () => {
  const directory = mkdtempSync(join(tmpdir(), "pstack-effort-"));
  directories.push(directory);
  return directory;
};

test("parses role lines with harness arrows and leaves everything else alone", () => {
  const { lines, roles } = parseSheet(pageSheet);
  expect(roles.map((r) => r.role)).toEqual(["feature", "arena runners", "swarm workers", "perf-issue", "hillclimb", "judgment and prose"]);
  expect(roles[1]).toEqual({
    role: "arena runners", line: lines.indexOf("arena runners: opus@xhigh, gpt-6.1-sol@xhigh"),
    slots: [{ harness: "", model: "opus", effort: "xhigh" }, { harness: "", model: "gpt-6.1-sol", effort: "xhigh" }],
  });
  expect(roles[3].slots[0]).toEqual({ harness: "claude", model: "opus", effort: "medium" });
  expect(roles[4].slots[0]).toEqual({ harness: "", model: "ollama:qwen3:8b", effort: "high" });
  expect(roles[5].slots.map(slotText)).toEqual(["muse@low", "gpt-6.1-sol->codex@high"]);
});

test("skips a line with an entry it cannot parse", () => {
  expect(parseSheet("feature: codex:gpt-6.1-sol\nreview: auto->codex\nbug-fix: opus\n").roles.map((r) => r.role)).toEqual(["bug-fix"]);
});

test("reads the OpenAI list from the Codex model cache and ignores hidden models", () => {
  const home = scratch();
  expect(codexModels(home)).toBeNull();
  writeFileSync(join(home, "models_cache.json"), JSON.stringify(codexCache));
  expect(codexModels(home)).toEqual([
    { slug: "gpt-6.1-sol", label: "GPT-6.1-Sol", efforts: ["low", "high", "ultra"] },
    { slug: "gpt-6-astra", label: "GPT-6-Astra", efforts: ["low", "medium"] },
  ]);
});

test("builds provider lists from the catalog, the available Claude models and the Codex cache", () => {
  const [anthropic, openai] = buildProviders({ providers: providersJson.providers, available: ["opus", "extra"], codex: null });
  expect(anthropic.models.map((m) => m.slug)).toContain("extra");
  expect(anthropic.models.filter((m) => m.slug === "opus")).toHaveLength(1);
  expect(anthropic.models[0].efforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
  expect(openai.models.map((m) => m.slug)).toEqual(["gpt-6-astra", "gpt-6.1-sol", "gpt-6.2-astra", "gpt-6.2-sol"]);

  const withCache = buildProviders({ providers: providersJson.providers, available: [], codex: codexModels(cacheHome()) });
  expect(withCache[1].models.find((m) => m.slug === "gpt-6.1-sol").efforts).toEqual(["low", "high", "ultra"]);
});

function cacheHome() {
  const home = scratch();
  writeFileSync(join(home, "models_cache.json"), JSON.stringify(codexCache));
  return home;
}

function renderPage(text, root = scratch()) {
  const sheetPath = join(root, "pstack-models.md");
  const out = join(root, "page.html");
  writeFileSync(sheetPath, text);
  const home = join(root, "home");
  const run = spawnSync(process.execPath, [render, "--sheet", sheetPath, "--out", out, "--scope", "user", "--project-root", join(root, "project")], {
    encoding: "utf8", env: { ...process.env, CODEX_HOME: cacheHome(), HOME: home, USERPROFILE: home },
  });
  expect(run.status).toBe(0);
  return { html: readFileSync(out, "utf8"), sheetPath, root };
}

test("renders the sheet into the page with escaped data and no placeholder left", () => {
  const { html } = renderPage(`${sheet}note: </script><b>\n`);
  expect(html).not.toContain("/*__PSTACK_DATA__*/");
  expect(html).not.toContain("__SCRIPT__");
  expect(html).not.toContain("</script><b>");
  expect(html).toContain("gpt-6.1-sol@xhigh");
});

class Node {
  constructor(tag) { Object.assign(this, { tag, style: { setProperty(key, value) { this[key] = value; } }, attrs: {}, children: [], listeners: {}, text: "", value: "", checked: false, selected: false, disabled: false }); }
  setAttribute(name, value) { this.attrs[name] = String(value); if (name === "value") this.value = String(value); if (name === "disabled") this.disabled = true; }
  removeAttribute(name) { delete this.attrs[name]; if (name === "disabled") this.disabled = false; }
  append(...kids) { this.children.push(...kids); }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  fire(type) { (this.listeners[type] ?? []).forEach((fn) => fn({})); }
  set textContent(value) { this.text = String(value); this.children = []; }
  get textContent() { return this.text + this.children.map((c) => c.textContent).join(""); }
  buttons(label) {
    const own = this.tag === "button" && this.text === label ? [this] : [];
    return own.concat(...this.children.map((c) => c.buttons(label)));
  }
  find(id) {
    if (this.attrs.id === id) return this;
    for (const child of this.children) { const hit = child.find(id); if (hit) return hit; }
    return null;
  }
  findAll(predicate) {
    const own = predicate(this) ? [this] : [];
    return own.concat(...this.children.map((c) => c.findAll(predicate)));
  }
}

function mount(text, store = new Map(), dir = scratch()) {
  return mountHtml(renderPage(text, dir).html, text, store);
}

function mountHtml(html, text, store = new Map()) {
  const script = /<script>\r?\n([\s\S]*)\r?\n<\/script>/.exec(html)[1];
  const root = new Node("root");
  for (const [, id] of html.split("<script>")[0].matchAll(/\bid="([^"]+)"/g)) {
    const n = new Node("div");
    n.setAttribute("id", id);
    root.append(n);
  }
  const context = {
    document: { getElementById: (id) => root.find(id), createElement: (tag) => new Node(tag), createTextNode: (t) => Object.assign(new Node("#text"), { text: t }) },
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) },
    navigator: {}, window: {},
  };
  runInNewContext(script, context);
  const at = (id) => { const n = root.find(id); if (!n) throw new Error(`no element ${id}`); return n; };
  const choose = (id, value) => { const n = at(id); n.value = value; n.fire("change"); };
  const tick = (id) => { const n = at(id); n.checked = !n.checked; n.fire("change"); };
  const message = () => at("out").textContent;
  const role = (name) => parseMessage(message()).next.split("\n").find((l) => l.startsWith(`${name}:`));
  const roles = root.findAll(n => n.tag === "article");
  const roleIndex = (name) => roles.findIndex(n => n.attrs["aria-label"] === name);
  const efforts = (ri, si) => ["low", "medium", "high", "xhigh", "max", "ultra"].filter((e) => root.find(`e-${ri}-${si}-${e}`));
  const buttons = (label) => root.buttons(label);
  const press = (label, nth = 0) => root.buttons(label)[nth].fire("click");
  const rolesText = () => at("roles").textContent;
  const options = (id) => at(id).children.map((c) => c.text);
  const selected = (id) => at(id).children.find((c) => c.selected)?.text;
  return { options, selected, at, choose, tick, message, role, roleIndex, roles, efforts, buttons, press, rolesText, findAll: (pred) => root.findAll(pred), has: (id) => Boolean(root.find(id)), click: (id) => at(id).fire("click"), next: () => parseMessage(message()).next };
}

test("the page writes an unchanged sheet back byte for byte", () => {
  const page = mount(pageSheet);
  expect(page.message()).toContain("changes: 0");
  expect(page.next()).toBe(pageSheet);
});

test("review compares only changed roles and undo steps through individual edits", () => {
  const page = mount(sheet);
  expect(page.at("review").textContent).toBe("Review");
  page.choose("m-0-0", "sonnet");
  page.tick("e-0-0-medium");
  expect(page.at("review").textContent).toBe("Review (1)");
  const rows = page.at("changes").children;
  expect(rows).toHaveLength(1);
  expect(rows[0].children.map(c => c.textContent)).toEqual(["feature", "opus@high", "sonnet@medium"]);
  page.click("undo");
  expect(page.role("feature")).toBe("feature: sonnet@high");
  page.click("undo");
  expect(page.next()).toBe(sheet);
  expect(page.at("changes").children).toHaveLength(0);
  expect(page.at("undo").disabled).toBe(true);
});

test("the slot menu and summary track panel size across edits and undo", () => {
  const page = mount(sheet);
  const count = page.buttons("Copy").length;
  expect(page.at("summary").textContent).toBe(`User sheet · ${page.roles.length} roles · ${count} slots`);
  expect(page.at("more-1-0").attrs.popovertarget).toBe("menu-1-0");
  expect(page.at("menu-1-0").buttons("Repeat")).toHaveLength(1);
  page.press("Repeat");
  expect(page.at("summary").textContent).toContain(`${count + 1} slots`);
  expect(page.at("role-1").textContent).toContain("3 slots");
  page.click("undo");
  expect(page.at("summary").textContent).toContain(`${count} slots`);
  expect(page.at("role-1").textContent).toContain("2 slots");
  expect(page.next()).toBe(sheet);
});

test("switching a slot to another provider writes its model bare and keeps a supported effort", () => {
  const page = mount(pageSheet);
  const ri = page.roleIndex("feature");
  page.choose(`p-${ri}-0`, "openai");
  expect(page.role("feature")).toBe("feature: gpt-6.1-sol@high");
  expect(resolveRole(page.next(), "feature")).toEqual([{ harness: "codex", model: "gpt-6.1-sol", effort: "high" }]);
  expect(page.efforts(ri, 0)).toEqual(["low", "high", "ultra"]);
  page.tick(`e-${ri}-0-ultra`);
  expect(page.role("feature")).toBe("feature: gpt-6.1-sol@ultra");
  page.choose(`p-${ri}-0`, "anthropic");
  expect(page.role("feature")).toBe("feature: opus");
  expect(page.message()).toContain("feature: opus@high -> opus");
});

test("a valid effort survives a provider change", () => {
  const page = mount(pageSheet);
  const ri = page.roleIndex("arena runners");
  page.choose(`p-${ri}-0`, "openai");
  page.choose(`p-${ri}-1`, "anthropic");
  expect(page.role("arena runners")).toBe("arena runners: gpt-6.1-sol, opus@xhigh");
});

test("each model offers only its own effort levels", () => {
  const page = mount(pageSheet);
  const ri = page.roleIndex("arena runners");
  expect(page.efforts(ri, 0)).toEqual(["low", "medium", "high", "xhigh", "max"]);
  page.choose(`m-${ri}-1`, "gpt-6-astra");
  expect(page.efforts(ri, 1)).toEqual(["low", "medium"]);
  expect(page.role("arena runners")).toBe("arena runners: opus@xhigh, gpt-6-astra");
});

test("aliases have no provider select and stay bare, and an unlisted model is preserved", () => {
  const page = mount(pageSheet);
  expect(page.has(`p-${page.roleIndex("swarm workers")}-0`)).toBe(false);
  expect(page.role("swarm workers")).toBe("swarm workers: inherit-parent");
  expect(page.role("hillclimb")).toBe("hillclimb: ollama:qwen3:8b@high");
  const ri = page.roleIndex("perf-issue");
  expect(page.role("perf-issue")).toBe("perf-issue: opus->claude@medium");
  page.tick(`e-${ri}-0-medium`);
  expect(page.role("perf-issue")).toBe("perf-issue: opus->claude");
});

test("a harness choice is written as an arrow, and the provider's own harness writes none", () => {
  const page = mount(pageSheet);
  const ri = page.roleIndex("feature");
  expect(page.options(`h-${ri}-0`)).toEqual(["claude (provider's own)", "->claude", "->agy"]);
  page.choose(`h-${ri}-0`, "claude");
  expect(page.role("feature")).toBe("feature: opus->claude@high");
  page.choose(`h-${ri}-0`, "");
  expect(page.role("feature")).toBe("feature: opus@high");
  const ai = page.roleIndex("arena runners");
  page.choose(`h-${ai}-1`, "codex");
  expect(page.role("arena runners")).toBe("arena runners: opus@xhigh, gpt-6.1-sol->codex");
  expect(resolveRole(page.next(), "arena runners")[1]).toEqual({ harness: "codex", model: "gpt-6.1-sol", effort: "max" });
});

test("a harness that serves a provider from its own pool is offered only for the pool's models", () => {
  const page = mount(pageSheet);
  const ri = page.roleIndex("feature");
  page.choose(`h-${ri}-0`, "agy");
  expect(page.role("feature")).toBe("feature: opus->agy@high");
  expect(page.efforts(ri, 0)).toEqual(["low", "medium", "high"]);
  expect(resolveRole(page.next(), "feature")).toEqual([{ harness: "agy", model: "claude-opus-5-5", effort: "high" }]);
  page.choose(`m-${ri}-0`, "fable");
  expect(page.role("feature")).toBe("feature: fable@high");
  expect(page.options(`h-${ri}-0`)).toEqual(["claude (provider's own)", "->claude"]);
});

test("a provider alias stays the alias, and an arrow stays an arrow, through an effort change", () => {
  const page = mount(pageSheet);
  const ri = page.roleIndex("judgment and prose");
  expect(page.selected(`m-${ri}-0`)).toBe("muse (default, muse-wonder-full-1.0)");
  expect(page.selected(`h-${ri}-1`)).toBe("->codex");
  page.tick(`e-${page.roleIndex("feature")}-0-high`);
  expect(page.next()).toContain("judgment and prose: muse@low, gpt-6.1-sol->codex@high\n");
  page.tick(`e-${ri}-0-high`);
  page.tick(`e-${ri}-1-low`);
  expect(page.role("judgment and prose")).toBe("judgment and prose: muse@high, gpt-6.1-sol->codex@low");
  expect(resolveRole(page.next(), "judgment and prose")[0]).toEqual({ harness: "muse", model: "muse-wonder-full-1.0", effort: "high" });
});

const multiHarness = {
  ...harnesses,
  pi: { providers: { meta: "muse/{model}", openai: "openai-codex/{model}" }, effort: ["--thinking", "{effort}"], efforts: ["low", "medium"] },
  omp: { providers: { meta: "{model}" }, effort: null, efforts: null },
  opencode: { providers: { openai: "openai/{model}" }, effort: ["--variant", "{effort}"], efforts: null },
};

function mountWith(list, text = pageSheet) {
  const data = pageData({
    sheetPath: "/x/pstack-models.md", scope: "user", native: providersJson.native, generated: "now", text,
    catalog: { providers: providersJson.providers, available: [], codex: codexModels(cacheHome()) }, harnesses: list,
  });
  return mountHtml(pageHtml(data), text);
}

test("the harness list offers only the harnesses that serve the slot's provider", () => {
  const page = mountWith(multiHarness);
  expect(page.options(`h-${page.roleIndex("feature")}-0`)).toEqual(["claude (provider's own)", "->claude", "->agy"]);
  expect(page.options(`h-${page.roleIndex("arena runners")}-1`)).toEqual(["codex (provider's own)", "->codex", "->pi", "->opencode"]);
  expect(page.options(`h-${page.roleIndex("judgment and prose")}-0`)).toEqual(["muse (provider's own)", "->muse", "->pi", "->omp"]);
  expect(page.has(`h-${page.roleIndex("hillclimb")}-0`)).toBe(false);
  const real = mount(pageSheet);
  expect(real.options(`h-${real.roleIndex("arena runners")}-1`)).toEqual(["codex (provider's own)", "->codex", "->pi", "->omp", "->opencode"]);
});

test("a harness other than the provider's own sets the effort list", () => {
  const page = mountWith(multiHarness);
  const ri = page.roleIndex("arena runners");
  expect(page.efforts(ri, 1)).toEqual(["low", "high", "ultra"]);
  page.choose(`h-${ri}-1`, "pi");
  expect(page.efforts(ri, 1)).toEqual(["low", "medium"]);
  expect(page.role("arena runners")).toBe("arena runners: opus@xhigh, gpt-6.1-sol->pi");
  page.tick(`e-${ri}-1-medium`);
  expect(page.role("arena runners")).toBe("arena runners: opus@xhigh, gpt-6.1-sol->pi@medium");
  page.choose(`h-${ri}-1`, "opencode");
  expect(page.efforts(ri, 1)).toEqual(["low", "high", "ultra"]);
  expect(page.role("arena runners")).toBe("arena runners: opus@xhigh, gpt-6.1-sol->opencode");
  const hi = page.roleIndex("judgment and prose");
  page.choose(`h-${hi}-0`, "omp");
  expect(page.efforts(hi, 0)).toEqual([]);
  expect(page.role("judgment and prose")).toBe("judgment and prose: muse->omp, gpt-6.1-sol->codex@high");
  expect(page.rolesText()).toContain("this harness takes no effort setting");
});

test("the page assigns each model the provider the resolver runs it under", () => {
  const { native } = providersJson;
  for (const model of ["opus", "claude-opus-5-5", "gpt-6.1-sol", "gpt-7", "grok-4.7", "gemini-3.8-flash-low", "muse", "codex", "claude", "ollama:qwen3:8b", "provider/a#max", "auto"]) {
    const id = providerFor(model, providersJson.providers, native);
    const harness = providersJson.providers.find((p) => p.id === id)?.harness ?? native;
    expect(harness, model).toBe(resolveRole(`role: ${model}`, "role")[0].harness ?? native);
  }
});

test("repeat and remove edit a panel's slots and reset restores the sheet", () => {
  const page = mount(pageSheet);
  const ri = page.roleIndex("arena runners");
  page.press("Repeat", 0);
  expect(page.role("arena runners")).toBe("arena runners: opus@xhigh, opus@xhigh, gpt-6.1-sol@xhigh");
  page.press("Remove", 1);
  page.choose(`m-${ri}-0`, "sonnet");
  expect(page.role("arena runners")).toBe("arena runners: sonnet@xhigh, gpt-6.1-sol@xhigh");
  page.click("reset");
  expect(page.next()).toBe(pageSheet);
});

test("refuses a sheet whose roles differ from the file's", () => {
  expect(() => planApply(sheet, sheet.replace("feature:", "extra:"), sheet)).toThrow("refused");
  expect(() => planApply(sheet, sheet.replace("swarm workers: inherit-parent\n", ""), sheet)).toThrow("refused");
});

test("refuses an entry a dispatch would reject", () => {
  expect(() => planApply(sheet, sheet.replace("opus@high", "opus@turbo"), sheet)).toThrow("Unsupported claude effort for feature: turbo");
  expect(() => planApply(sheet, sheet.replace("feature: opus@high", "feature: claude-opus-5-5@high"), sheet)).toThrow("write the family name, such as opus");
  expect(() => planApply(`${sheet}bug-fix: opus @high\n`, `${sheet}bug-fix: opus @high\n`, `${sheet}bug-fix: opus @high\n`)).toThrow("`opus@high`");
  for (const line of ["  bug-fix: opus @high", "bug-fix : opus @high"]) {
    expect(() => planApply(`${sheet}${line}\n`, `${sheet}${line}\n`, `${sheet}${line}\n`), line).toThrow("`opus@high`");
  }
});

test("lists only the roles whose entries changed", () => {
  const next = sheet.replace("feature: opus@high", "feature: gpt-6.1-sol->codex@xhigh");
  expect(planApply(sheet, next, sheet).changes).toEqual([
    { role: "feature", from: "opus@high", to: "gpt-6.1-sol->codex@xhigh" },
  ]);
  expect(planApply(sheet, sheet, sheet).changes).toEqual([]);
});

function message(root, sheetPath, next, base = readFileSync(sheetPath, "utf8")) {
  const file = join(root, "message.txt");
  writeFileSync(file, [
    "/pstack-effort apply", `sheet: ${sheetPath}`, "scope: user", "",
    "```pstack-base", base.replace(/\n$/, ""), "```", "```pstack-sheet", next.replace(/\n$/, ""), "```",
  ].join("\n"));
  return file;
}

const twoNative = "feature: opus@high\narena runners: opus@xhigh, gpt-6.1-sol@xhigh\n";

test("apply backs up the sheet and writes the new one", async () => {
  const root = scratch();
  const sheetPath = join(root, "pstack-models.md");
  writeFileSync(sheetPath, twoNative);
  const next = twoNative.replace("opus@high", "opus@max");
  const logs = [];
  const result = await apply({ message: message(root, sheetPath, next), env: { TUIOS_ENV: "1" }, log: (line) => logs.push(line) });
  expect(readFileSync(sheetPath, "utf8")).toBe(next);
  expect(readFileSync(`${sheetPath}.bak`, "utf8")).toBe(twoNative);
  expect(result.backup).toBe(`${sheetPath}.bak`);
  expect(existsSync(join(root, ".claude"))).toBe(false);
  expect(logs.join("\n")).toContain("feature: opus@high -> opus@max");
  expect(logs.join("\n")).not.toContain("none of them");
});

test("dry run writes nothing", async () => {
  const root = scratch();
  const sheetPath = join(root, "pstack-models.md");
  writeFileSync(sheetPath, twoNative);
  await apply({ message: message(root, sheetPath, twoNative.replace("@high", "@low")), dryRun: true, log: () => {} });
  expect(readFileSync(sheetPath, "utf8")).toBe(twoNative);
  expect(existsSync(`${sheetPath}.bak`)).toBe(false);
});

test("the apply CLI previews a change without lane on PATH", () => {
  const home = scratch();
  const sheetPath = join(home, "pstack-models.md");
  writeFileSync(sheetPath, twoNative);
  const entry = fileURLToPath(new URL("../plugins/pstack/skills/pstack-effort/scripts/apply.mjs", import.meta.url));
  const file = message(home, sheetPath, twoNative.replace("@high", "@low"));
  const result = spawnSync(Bun.which("node"), [entry, "--message", file, "--dry-run"], {
    cwd: home,
    env: { HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot, PATH: home },
    encoding: "utf8",
  });
  expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
  expect(result.stdout).toContain("feature: opus@high -> opus@low");
  expect(readFileSync(sheetPath, "utf8")).toBe(twoNative);
});

test("warns when the sheet routes to another harness and the shell has no multiplexer", async () => {
  const root = scratch();
  const sheetPath = join(root, "pstack-models.md");
  writeFileSync(sheetPath, twoNative);
  const logs = [];
  await apply({ message: message(root, sheetPath, twoNative.replace("@high", "@low")), env: {}, log: (line) => logs.push(line) });
  expect(logs.join("\n")).toContain("run as T3 Code subagents");
  expect(logs.join("\n")).toContain("need herdr, tuios, tmux, or Rex, and this shell runs in none of them");
  writeFileSync(sheetPath, twoNative);
  logs.length = 0;
  await apply({ message: message(root, sheetPath, twoNative.replace("@high", "@low")), env: { REX_SESSION: "session:x", REX_BLOCK: "block:y" }, log: (line) => logs.push(line) });
  expect(logs.join("\n")).toContain("wrote");
  expect(logs.join("\n")).not.toContain("run as T3 Code subagents");
  writeFileSync(sheetPath, twoNative);
  logs.length = 0;
  await apply({ message: message(root, sheetPath, twoNative.replace("@high", "@low")), env: { REX_BLOCK: "block:y" }, log: (line) => logs.push(line) });
  expect(logs.join("\n")).toContain("wrote");
  expect(logs.join("\n")).not.toContain("run as T3 Code subagents");
  const native = "feature: opus->claude@high\n";
  writeFileSync(sheetPath, native);
  logs.length = 0;
  await apply({ message: message(root, sheetPath, native.replace("@high", "@low")), env: {}, log: (line) => logs.push(line) });
  expect(logs.join("\n")).toContain("wrote");
  expect(logs.join("\n")).not.toContain("run as T3 Code subagents");
});

test("the registry and the provider catalog agree, so the page only offers what a launch accepts", () => {
  for (const [id, spec] of Object.entries(harnesses)) {
    expect(spec.kind, id).toBeTruthy();
    expect(spec.command, id).toBeTruthy();
    expect(Array.isArray(spec.access?.read) && Array.isArray(spec.access?.write), id).toBe(true);
    if (spec.t3) expect(spec.t3.driver, id).toBeTruthy();
    for (const served of Object.keys(spec.providers)) expect(providersJson.providers.map((p) => p.id), id).toContain(served);
    // Only OpenAI's subscription runs outside its own CLI; an operator with an API key writes a provider/model id instead.
    // A table of ids names models the harness serves from its own pool, as agy does for Opus 5.5.
    const own = providersJson.providers.filter((p) => p.harness === id).map((p) => p.id);
    const pooled = Object.keys(spec.providers).filter((p) => typeof spec.providers[p] !== "string");
    expect(Object.keys(spec.providers).filter((p) => !own.includes(p) && !pooled.includes(p) && p !== "openai"), `${id} maps a subscription-bound provider`).toEqual([]);
  }
  for (const provider of providersJson.providers) {
    expect(Object.keys(harnesses), provider.id).toContain(provider.harness);
    for (const model of provider.models) {
      for (const effort of provider.efforts) {
        expect(() => checkForeignTarget(provider.id, { harness: provider.harness, model: model.slug, effort }), `${provider.id} ${model.slug}@${effort}`).not.toThrow();
      }
      expect(() => checkForeignTarget(provider.id, { harness: provider.harness, model: model.slug, effort: null })).not.toThrow();
    }
  }
});

test("a slot on Antigravity offers agy's effort levels and writes an entry the resolver and routing accept", () => {
  const page = mount(sheet);
  const ri = page.roleIndex("feature");
  page.choose(`p-${ri}-0`, "google");
  expect(page.role("feature")).toBe("feature: gemini-3.8-flash@high");
  expect(page.efforts(ri, 0)).toEqual(["low", "medium", "high"]);
  page.tick(`e-${ri}-0-high`);
  expect(page.role("feature")).toBe("feature: gemini-3.8-flash");
  expect(page.rolesText()).toContain("this harness does not list the default effort max, so it runs at its own default");
  expect(page.options(`m-${ri}-0`)).toEqual(["Gemini 3.8 Flash", "Gemini 4 Argon", "Gemini 4 Neon", "agy (default, gemini-3.8-flash)", "inherit-parent (parent session's model)", "auto (parent session's model)"]);
  page.choose(`m-${ri}-0`, "gemini-4-argon");
  page.tick(`e-${ri}-0-low`);
  expect(page.role("feature")).toBe("feature: gemini-4-argon@low");
  const pasted = parseMessage(page.message());
  expect(resolveRole(pasted.next, "feature")).toEqual([{ harness: "agy", model: "gemini-4-argon", effort: "low" }]);
  page.choose(`m-${ri}-0`, "gemini-4-neon");
  expect(page.efforts(ri, 0)).toEqual(["low", "medium", "high", "xhigh"]);
  page.tick(`e-${ri}-0-xhigh`);
  expect(page.role("feature")).toBe("feature: gemini-4-neon@xhigh");
  expect(planApply(sheet, pasted.next, pasted.base).changes.map((c) => c.role)).toEqual(["feature"]);
});

test("apply writes an Antigravity slot that replaced an effort-bearing one", async () => {
  const root = scratch();
  const sheetPath = join(root, "pstack-models.md");
  writeFileSync(sheetPath, twoNative);
  const next = twoNative.replace("gpt-6.1-sol@xhigh", "gemini-3.8-flash-high");
  await apply({ message: message(root, sheetPath, next), env: { TUIOS_ENV: "1" }, log: () => {} });
  expect(resolveRole(readFileSync(sheetPath, "utf8"), "arena runners")).toEqual([
    { model: "opus", effort: "xhigh" },
    { harness: "agy", model: "gemini-3.8-flash-high", effort: null },
  ]);
  const stuck = twoNative.replace("gpt-6.1-sol@xhigh", "gemini-3.8-flash-high@xhigh");
  await expect(apply({ message: message(root, sheetPath, stuck, next), env: {}, log: () => {} }))
    .rejects.toThrow("gemini-3.8-flash-high already names its effort");
  expect(readFileSync(sheetPath, "utf8")).toBe(next);
});

test("rejects a message with no sheet block", () => {
  expect(() => parseMessage("/pstack-effort apply\nsheet: /x\n")).toThrow("pstack-base");
});

test("a cleared box inherits the sheet's default effort, and the page says which effort applies", () => {
  const page = mount(pageSheet);
  const ri = page.roleIndex("feature");
  page.tick(`e-${ri}-0-high`);
  expect(page.role("feature")).toBe("feature: opus");
  expect(resolveRole(page.next(), "feature")).toEqual([{ model: "opus", effort: "max" }]);
  expect(page.rolesText()).toContain("the sheet's default effort line sets max");
  const bare = mount(pageSheet.replace("default effort: max\n", ""));
  bare.tick(`e-${ri}-0-high`);
  expect(bare.role("feature")).toBe("feature: opus");
  expect(bare.rolesText()).toContain("runs at the session's effort");
});

test("an effort the model does not list is kept and called out", () => {
  const page = mount(pageSheet);
  expect(page.role("arena runners")).toContain("gpt-6.1-sol@xhigh");
  expect(page.rolesText()).toContain("keeps effort xhigh, which this model does not list");
});

test("lines of roles the user did not touch stay exactly as written", () => {
  const spaced = pageSheet.replace("feature: opus@high", "feature:    opus@high");
  const page = mount(spaced);
  page.tick(`e-${page.roleIndex("swarm workers") + 1}-0-medium`);
  expect(page.next()).toContain("feature:    opus@high\n");
});

test("a saved draft is offered again only for the same sheet text, never against a sheet that gained lines", () => {
  const store = new Map();
  const dir = scratch();
  const first = mount(pageSheet, store, dir);
  first.tick(`e-${first.roleIndex("feature")}-0-high`);
  const revised = `# a note added above the roles\n${pageSheet}`;
  const other = mount(revised, store, dir);
  expect(other.next()).toBe(revised);
  expect(other.message()).toContain("changes: 0");
  const same = mount(pageSheet, store, dir);
  expect(same.role("feature")).toBe("feature: opus");
});

test("the message fence is longer than any backtick run inside the sheet", () => {
  const fenced = `${sheet}\nExample:\n\`\`\`\ncode\n\`\`\`\n`;
  const page = mount(fenced);
  page.tick(`e-${page.roleIndex("feature")}-0-high`);
  expect(page.message()).toContain("````pstack-sheet\n");
  expect(page.next()).toContain("Example:\n```\ncode\n```\n");
});

test("apply changes only the role lines of the file on disk, so lines added after the page was rendered survive", async () => {
  const root = scratch();
  const sheetPath = join(root, "pstack-models.md");
  const rendered = "feature: opus@high\nbug-fix: opus@medium\n";
  const onDisk = `${rendered}\n# added after the page was rendered\ndefault effort: max\nsession hook: off\n`;
  writeFileSync(sheetPath, onDisk);
  await apply({ message: message(root, sheetPath, rendered.replace("@high", "@low"), rendered), log: () => {} });
  expect(readFileSync(sheetPath, "utf8")).toBe(onDisk.replace("feature: opus@high", "feature: opus@low"));
});

test("apply leaves a role edited on disk after the page was rendered when the page did not touch it", async () => {
  const root = scratch();
  const sheetPath = join(root, "pstack-models.md");
  const rendered = "feature: opus@high\nbug-fix: opus@medium\n";
  const onDisk = "feature: opus@max\nbug-fix: opus@medium\n";
  writeFileSync(sheetPath, onDisk);
  const result = await apply({ message: message(root, sheetPath, rendered.replace("bug-fix: opus@medium", "bug-fix: opus@low"), rendered), log: () => {} });
  expect(readFileSync(sheetPath, "utf8")).toBe("feature: opus@max\nbug-fix: opus@low\n");
  expect(result.changes.map((c) => c.role)).toEqual(["bug-fix"]);
});

test("apply refuses a role the page changed when the file's line moved on, and writes nothing", async () => {
  const root = scratch();
  const sheetPath = join(root, "pstack-models.md");
  const rendered = "feature: opus@high\nbug-fix: opus@medium\n";
  const onDisk = "feature: opus@max\nbug-fix: opus@medium\n";
  writeFileSync(sheetPath, onDisk);
  const file = message(root, sheetPath, rendered.replace("feature: opus@high", "feature: opus@low"), rendered);
  await expect(apply({ message: file, log: () => {} })).rejects.toThrow(/refused: feature changed in the file after the page was rendered/);
  expect(readFileSync(sheetPath, "utf8")).toBe(onDisk);
  expect(existsSync(`${sheetPath}.bak`)).toBe(false);
});

test("the page's message carries the role lines as it read them, so apply can tell a stale page from an edit", () => {
  const page = mount(pageSheet);
  page.tick(`e-${page.roleIndex("feature")}-0-high`);
  const { base } = parseMessage(page.message());
  expect(base).toContain("feature: opus@high\n");
  expect(parseSheet(base).roles.map((r) => r.role)).toEqual(parseSheet(pageSheet).roles.map((r) => r.role));
});

test("apply keeps a sheet's code fence and CRLF endings intact", async () => {
  const root = scratch();
  const sheetPath = join(root, "pstack-models.md");
  const onDisk = "feature: opus@high\r\n```\r\nnot a role: x\r\n```\r\nbug-fix: opus@medium\r\n";
  writeFileSync(sheetPath, onDisk);
  const next = "feature: opus@low\n```\nnot a role: x\n```\nbug-fix: opus@medium\n";
  const file = join(root, "message.txt");
  const base = onDisk.replace(/\r\n/g, "\n").replace(/\n$/, "");
  writeFileSync(file, `/pstack-effort apply\nsheet: ${sheetPath}\nscope: user\n\n\`\`\`\`pstack-base\n${base}\n\`\`\`\`\n\`\`\`\`pstack-sheet\n${next.replace(/\n$/, "")}\n\`\`\`\`\n`);
  await apply({ message: file, log: () => {} });
  expect(readFileSync(sheetPath, "utf8")).toBe(onDisk.replace("@high", "@low"));
});

const userPreset = `# pstack model configuration

feature: opus
arena runners: gpt-6-astra, sonnet
swarm workers: sonnet@low
bug-fix: opus@low
retired role: sonnet
default effort: medium
`;

function presetTree(root = scratch()) {
  const user = join(root, "home", ".agents", "pstack", "presets");
  const project = join(root, "project", ".pstack", "presets");
  mkdirSync(user, { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(join(user, "mid.md"), userPreset);
  writeFileSync(join(user, "empty.md"), "# nothing here\n");
  writeFileSync(join(project, "solo.md"), "feature: gpt-6.1-sol@ultra\n");
  return root;
}

test("reads user and project presets with their roles and effort lines", () => {
  const root = presetTree();
  const presets = readPresets(join(root, "project"), join(root, "home"));
  expect(presets.map((p) => `${p.scope}/${p.name}`)).toEqual(["user/mid", "project/solo"]);
  expect(presets[0].defaultEffort).toBe("medium");
  expect(presets[0].roles[1]).toEqual({ role: "arena runners", slots: [
    { harness: "", model: "gpt-6-astra", effort: "" }, { harness: "", model: "sonnet", effort: "" },
  ] });
});

test("the preset select lists both scopes, and a page with none disables it", () => {
  expect(mount(pageSheet, new Map(), presetTree()).options("preset")).toEqual(["Choose a preset", "user/mid", "project/solo"]);
  const bare = mount(pageSheet);
  expect(bare.options("preset")).toEqual(["No presets saved"]);
  expect(bare.at("preset").attrs.disabled).toBe("");
});

test("a preset's default effort is not added to a level-named Antigravity id, which would refuse it", () => {
  const root = scratch();
  const project = join(root, "project", ".pstack", "presets");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "levelled.md"), "feature: gemini-3.8-flash-high\ndefault effort: high\n");
  writeFileSync(join(project, "most.md"), "feature: agy\ndefault effort: xhigh\n");
  const page = mount(sheet, new Map(), root);
  page.choose("preset", "1");
  expect(page.role("feature")).toBe("feature: agy");
  page.choose("preset", "0");
  expect(page.role("feature")).toBe("feature: gemini-3.8-flash-high");
  const pasted = parseMessage(page.message());
  expect(resolveRole(pasted.next, "feature")).toEqual([{ harness: "agy", model: "gemini-3.8-flash-high", effort: null }]);
});

test("loading a preset fills the roles it names and keeps the rest", () => {
  const page = mount(sheet, new Map(), presetTree());
  page.choose("preset", "0");
  expect(page.role("feature")).toBe("feature: opus@medium");
  expect(page.role("arena runners")).toBe("arena runners: gpt-6-astra@medium, sonnet@medium");
  expect(page.role("swarm workers")).toBe("swarm workers: sonnet@low");
  expect(page.role("perf-issue")).toBe("perf-issue: opus->claude@medium");
  expect(page.role("reduce runners")).toBe("reduce runners: gpt-6-astra@medium, sonnet@medium");
  expect(page.message()).toContain("changes: 5");
  expect(page.role("bug-fix")).toBe("bug-fix: opus@low");
  expect(page.at("preset-note").textContent).toBe(
    "Loaded user/mid. Not in the preset, kept as is: perf-issue. Not on this sheet, skipped: retired role.");
  const pasted = parseMessage(page.message());
  expect(planApply(sheet, pasted.next, pasted.base).changes.map((c) => c.role)).toEqual(["feature", "arena runners", "swarm workers", "bug-fix", "reduce runners"]);
  page.choose("preset", "1");
  expect(page.role("feature")).toBe("feature: gpt-6.1-sol@ultra");
  page.click("reset");
  expect(page.next()).toBe(sheet);
  expect(page.at("preset-note").textContent).toBe("");
});

test("retired role lines from an older sheet round-trip cleanly without breaking edits", () => {
  const legacy = `${sheet.replace("default effort:", "how explorer: opus@high\ndefault effort:")}`;
  const page = mount(legacy);
  expect(page.role("how explorer")).toBe("how explorer: opus@high");
  expect(page.next()).toBe(legacy);
  page.tick(`e-${page.roleIndex("feature")}-0-high`);
  const pasted = parseMessage(page.message());
  expect(planApply(legacy, pasted.next, pasted.base).changes).toEqual([
    { role: "feature", from: "opus@high", to: "opus" },
  ]);
  expect(pasted.next).toContain("how explorer: opus@high\n");
});

test("effort pills render visually hidden checkbox inputs and toggle on and off cleanly", () => {
  const page = mount(pageSheet);
  const ri = page.roleIndex("feature");
  const highInput = page.at(`e-${ri}-0-high`);
  const lowInput = page.at(`e-${ri}-0-low`);
  expect(highInput.tag).toBe("input");
  expect(highInput.attrs.type).toBe("checkbox");
  expect(highInput.className).toBe("sr-only");
  expect(highInput.checked).toBe(true);
  expect(lowInput.checked).toBe(false);

  const pillLabels = page.findAll((n) => n.tag === "label" && n.className === "eff");
  expect(pillLabels.length).toBeGreaterThan(0);
  expect(pillLabels.every((label) => label.children[0]?.tag === "input" && label.children[1]?.tag === "span")).toBe(true);

  page.tick(`e-${ri}-0-low`);
  expect(page.at(`e-${ri}-0-low`).checked).toBe(true);
  expect(page.at(`e-${ri}-0-high`).checked).toBe(false);
  expect(page.role("feature")).toBe("feature: opus@low");

  page.tick(`e-${ri}-0-low`);
  expect(page.at(`e-${ri}-0-low`).checked).toBe(false);
  expect(page.role("feature")).toBe("feature: opus");
  expect(page.rolesText()).toContain("no pill selected: the sheet's default effort line sets max");
});

test("copy and paste clone slot configs independently across single and panel slots", () => {
  const page = mount(pageSheet);
  const totalSlots = page.findAll(n => n.className === "slot").length;
  expect(page.buttons("Copy")).toHaveLength(totalSlots);
  expect(page.buttons("Paste")).toHaveLength(totalSlots);
  expect(page.buttons("Apply all")).toHaveLength(totalSlots);

  expect(page.buttons("Paste").every((b) => b.disabled && b.attrs.disabled === "")).toBe(true);
  expect(page.at("clip-badge").attrs.hidden).toBe("");

  // Clicking disabled Paste before Copy does nothing.
  page.press("Paste", 0);
  expect(page.next()).toBe(pageSheet);

  // Copy judgment and prose slot 2: gpt-6.1-sol->codex@high (last slot on pageSheet).
  const srcIndex = 7;
  page.press("Copy", srcIndex);
  expect(page.buttons("Copy")[srcIndex].attrs["data-copied"]).toBe("true");
  expect(page.at("clip-badge").textContent).toBe("Copied: gpt-6.1-sol->codex@high");
  expect(page.at("clip-badge").attrs.hidden).toBeUndefined();
  expect(page.at("slot-status").textContent).toBe("Copied gpt-6.1-sol->codex@high.");
  expect(page.buttons("Paste").every((b) => !b.disabled && b.attrs.disabled === undefined)).toBe(true);

  // Mutate the source slot after copying; the copied buffer must stay unchanged.
  const jri = page.roleIndex("judgment and prose");
  page.tick(`e-${jri}-1-low`);
  expect(page.role("judgment and prose")).toBe("judgment and prose: muse@low, gpt-6.1-sol->codex@low");
  expect(page.buttons("Copy")[srcIndex].attrs["data-copied"]).toBeUndefined();

  // Paste into single-slot role (feature, slot 0) and panel slot (arena runners, slot 0 -> index 1).
  page.press("Paste", 0);
  expect(page.role("feature")).toBe("feature: gpt-6.1-sol->codex@high");
  expect(page.at("slot-status").textContent).toBe("Pasted gpt-6.1-sol->codex@high into feature.");

  page.press("Paste", 1);
  expect(page.role("arena runners")).toBe("arena runners: gpt-6.1-sol->codex@high, gpt-6.1-sol@xhigh");
  expect(page.at("slot-status").textContent).toBe("Pasted gpt-6.1-sol->codex@high into arena runners #1.");

  // Mutating the pasted target must not affect other pasted targets or the copied buffer.
  const fri = page.roleIndex("feature");
  page.tick(`e-${fri}-0-low`);
  expect(page.role("feature")).toBe("feature: gpt-6.1-sol->codex@low");
  expect(page.role("arena runners")).toBe("arena runners: gpt-6.1-sol->codex@high, gpt-6.1-sol@xhigh");

  // Copy again still pastes the original snapshot into another slot.
  const sri = page.roleIndex("swarm workers");
  page.press("Paste", 3);
  expect(page.role("swarm workers")).toBe("swarm workers: gpt-6.1-sol->codex@high");
  expect(page.has(`p-${sri}-0`)).toBe(true);
});

test("apply all propagates a slot config across every role while keeping panel slot counts", () => {
  const page = mount(pageSheet);
  const totalSlots = page.findAll(n => n.className === "slot").length;
  const lastSlot = 7; // judgment and prose #2: gpt-6.1-sol->codex@high

  page.press("Apply all", lastSlot);
  expect(page.at("slot-status").textContent).toBe(`Applied gpt-6.1-sol->codex@high to all ${totalSlots} entries across ${page.roles.length} roles.`);
  expect(page.role("feature")).toBe("feature: gpt-6.1-sol->codex@high");
  expect(page.role("arena runners")).toBe("arena runners: gpt-6.1-sol->codex@high, gpt-6.1-sol->codex@high");
  expect(page.role("swarm workers")).toBe("swarm workers: gpt-6.1-sol->codex@high");
  expect(page.role("perf-issue")).toBe("perf-issue: gpt-6.1-sol->codex@high");
  expect(page.role("hillclimb")).toBe("hillclimb: gpt-6.1-sol->codex@high");
  expect(page.role("judgment and prose")).toBe("judgment and prose: gpt-6.1-sol->codex@high, gpt-6.1-sol->codex@high");

  // Mutating one slot after Apply all must not mutate any other slot.
  const fri = page.roleIndex("feature");
  page.tick(`e-${fri}-0-low`);
  expect(page.role("feature")).toBe("feature: gpt-6.1-sol->codex@low");
  expect(page.role("perf-issue")).toBe("perf-issue: gpt-6.1-sol->codex@high");

  // The resulting message must be accepted by planApply.
  const pasted = parseMessage(page.message());
  const plan = planApply(pageSheet, pasted.next, pasted.base);
  expect(plan.changes).toHaveLength(page.roles.length);

  // Apply all from an alias slot (inherit-parent) also works across every role.
  const aliasPage = mount(pageSheet);
  const swarmSlotIndex = 3; // feature (0), arena runners (1, 2), swarm workers (3)
  aliasPage.press("Apply all", swarmSlotIndex);
  expect(aliasPage.role("feature")).toBe("feature: inherit-parent");
  expect(aliasPage.role("arena runners")).toBe("arena runners: inherit-parent, inherit-parent");
  expect(aliasPage.role("judgment and prose")).toBe("judgment and prose: inherit-parent, inherit-parent");
  const aliasPasted = parseMessage(aliasPage.message());
  const changes = planApply(pageSheet, aliasPasted.next, aliasPasted.base).changes;
  // The swarm slot and the unconfigured trail pool already inherit.
  expect(changes).toHaveLength(page.roles.length - 2);
  expect(changes.map(change => change.role)).not.toContain("trail reviewer pool");
});

test("undo reverts paste, apply all, and preset loads, and reset clears undo", () => {
  const page = mount(sheet, new Map(), presetTree());
  expect(page.at("undo").disabled).toBe(true);
  expect(page.at("undo").attrs.disabled).toBe("");

  // Undo after Paste.
  page.press("Copy", 0); // feature: opus@high
  page.press("Paste", 3); // swarm workers: inherit-parent -> opus@high
  expect(page.role("swarm workers")).toBe("swarm workers: opus@high");
  expect(page.at("undo").disabled).toBe(false);
  page.click("undo");
  expect(page.role("swarm workers")).toBe("swarm workers: inherit-parent");
  expect(page.at("undo").disabled).toBe(true);

  // Undo after Apply all.
  page.press("Apply all", 0); // opus@high everywhere
  expect(page.role("perf-issue")).toBe("perf-issue: opus@high");
  expect(page.role("arena runners")).toBe("arena runners: opus@high, opus@high");
  expect(page.at("undo").disabled).toBe(false);
  page.click("undo");
  expect(page.next()).toBe(sheet);
  expect(page.at("undo").disabled).toBe(true);

  // Undo after preset load, then Reset clears undo.
  page.choose("preset", "0");
  expect(page.role("feature")).toBe("feature: opus@medium");
  expect(page.at("undo").disabled).toBe(false);
  page.click("reset");
  expect(page.next()).toBe(sheet);
  expect(page.at("undo").disabled).toBe(true);
  expect(page.at("slot-status").textContent).toBe("");
});

test("absent reviewer roles inherit one slot each and only edited defaults become overrides", () => {
  const page = mount(sheet);
  expect(page.next()).toBe(sheet);
  expect(page.findAll(n => n.className === "info")).toHaveLength(page.roles.length);
  for (const name of ["thermos reviewers", "no-comments reviewer"]) {
    const ri = page.roleIndex(name);
    expect(page.selected(`m-${ri}-0`)).toBe("Opus 5.6");
    expect(page.at(`menu-${ri}-0`).buttons("Repeat")).toHaveLength(0);
    expect(page.role(name)).toBeUndefined();
    page.tick(`e-${ri}-0-high`);
    const { next, base } = parseMessage(page.message());
    expect(planApply(sheet, next, base).text).toBe(sheet + name + ": opus@high\n");
    expect(() => planApply(sheet + name + ": opus@max\n", next, base)).toThrow("changed");
    page.click("undo");
    expect(page.next()).toBe(sheet);
  }
  const source = sheet + "thermos reviewers: sonnet@low\nno-comments reviewer: opus@high\n";
  const existing = mount(source);
  expect(existing.roles).toHaveLength(page.roles.length);
  expect(existing.selected(`m-${existing.roleIndex("thermos reviewers")}-0`)).toBe("Sonnet 5.6");
  expect(existing.next()).toBe(source);
  expect(() => planApply(sheet, sheet + "unknown: opus\n", sheet + "# inherited unknown: fable\n")).toThrow("refused");
});

test("Reduce inherits the Arena panel until edited and can be resized independently", () => {
  const page = mount(sheet);
  const ri = page.roleIndex("reduce runners");
  expect(ri).toBeGreaterThan(-1);
  expect(page.selected(`m-${ri}-0`)).toBe("Opus 5.6");
  expect(page.role("reduce runners")).toBeUndefined();
  page.at(`menu-${ri}-0`).buttons("Repeat")[0].fire("click");
  expect(page.role("arena runners")).toBe("arena runners: opus@xhigh, gpt-6.1-sol@xhigh");
  const { base, next } = parseMessage(page.message());
  const applied = planApply(sheet, next, base);
  expect(applied.changes.map(c => c.role)).toEqual(["reduce runners"]);
  expect(resolveRole(applied.text, "reduce runners")).toHaveLength(3);
  expect(resolveRole(applied.text, "arena runners")).toHaveLength(2);
});

test("the trail reviewer pool inherits the configured judge pool and can be edited independently", () => {
  const source = sheet + "arena cross-judge pool: opus@medium, gpt-6.1-sol@high\n";
  const page = mount(source);
  const ri = page.roleIndex("trail reviewer pool");
  expect(page.selected(`m-${ri}-0`)).toBe("Opus 5.6");
  expect(page.next()).toBe(source);
  page.tick(`e-${ri}-0-high`);
  const { base, next } = parseMessage(page.message());
  expect(planApply(source, next, base).text).toBe(source + "trail reviewer pool: opus@high, gpt-6.1-sol@high\n");
});

test("coordinators use one strongest slot on older maps and can be edited separately", () => {
  const source = sheet + "strongest judgment: opus@max\njudgment and prose: sonnet@high\n";
  const page = mount(source);
  const ri = page.roleIndex("coordinators");
  expect(page.selected(`m-${ri}-0`)).toBe("Opus 5.6");
  expect(page.at(`menu-${ri}-0`).buttons("Repeat")).toHaveLength(0);
  page.tick(`e-${ri}-0-high`);
  const { base, next } = parseMessage(page.message());
  expect(planApply(source, next, base).text).toBe(source + "coordinators: opus@high\n");
});

test("DeepSeek Flash uses OpenCode's official provider and clears the previous effort", () => {
  const page = mount(pageSheet);
  const ri = page.roleIndex("feature");
  page.choose(`p-${ri}-0`, "deepseek");
  expect(page.role("feature")).toBe("feature: deepseek-flash");
  expect(page.efforts(ri, 0)).toEqual([]);
  expect(page.options(`m-${ri}-0`)).toContain("DeepSeek V4.1 Flash · 1214");
  expect(mount(page.next()).role("feature")).toBe("feature: deepseek-flash");
  expect(resolveRole(page.next(), "feature")).toEqual([
    { harness: "opencode", model: "deepseek/deepseek-flash", effort: null },
  ]);
});

test("OMP exposes only Flash thinking levels and drops unsupported sheet defaults", () => {
  const page = mount("feature: deepseek-flash\ndefault effort: medium\n");
  const ri = page.roleIndex("feature");
  page.choose(`h-${ri}-0`, "omp");
  expect(page.efforts(ri, 0)).toEqual(["low", "high", "max"]);
  expect(resolveRole(page.next(), "feature")[0].effort).toBeNull();
  page.tick(`e-${ri}-0-high`);
  expect(page.role("feature")).toBe("feature: deepseek-flash->omp@high");
  expect(resolveRole(page.next(), "feature")).toEqual([{ model: "deepseek/deepseek-flash", harness: "omp", effort: "high" }]);
  page.choose(`h-${ri}-0`, "");
  expect(page.role("feature")).toBe("feature: deepseek-flash");
});
