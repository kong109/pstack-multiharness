#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { fallbackRoles, levelledIds, ownProvider, harnesses as registry, trailRole } from "../../poteto-mode/scripts/resolve-models.mjs";
import { allRoleLabels, available, declaredRoles, panelRoles, parseSheet, roleDefaults } from "./sheet.mjs";
import { listPresets, presetDirectory, revision } from "../../pstack-preset/scripts/presets.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const skillDir = join(here, "..");

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

export function codexModels(home = process.env.CODEX_HOME ?? join(homedir(), ".codex")) {
  const path = join(home, "models_cache.json");
  if (!existsSync(path)) return null;
  const listed = readJson(path).models?.filter((m) => m.visibility === "list") ?? [];
  if (!listed.length) return null;
  return listed.map((m) => ({
    slug: m.slug,
    label: m.display_name ?? m.slug,
    efforts: (m.supported_reasoning_levels ?? []).map((level) => level.effort ?? level).filter(Boolean),
  }));
}

export function buildProviders({ providers, available, codex }) {
  return providers.map((provider) => {
    let models = provider.models;
    if (provider.harness === "claude") {
      const known = new Set(models.map((m) => m.slug));
      models = [...models, ...available.filter((slug) => !known.has(slug)).map((slug) => ({ slug, label: slug }))];
    }
    if (provider.harness === "codex" && codex) models = codex;
    return {
      ...provider,
      models: models.map((m) => ({ slug: m.slug, label: m.label, efforts: m.efforts?.length ? m.efforts : provider.efforts })),
    };
  });
}

export function readPresets(project = process.cwd(), home = homedir()) {
  return ["user", "project"].flatMap((scope) => {
    const directory = presetDirectory(scope, project, home);
    return listPresets(directory).flatMap((name) => {
      const text = readFileSync(join(directory, `${name}.md`), "utf8");
      const { roles, defaultEffort } = parseSheet(text);
      return roles.length ? [{ scope, name, revision: revision(text), roles: roles.map(({ role, slots }) => ({ role, slots })), defaultEffort }] : [];
    });
  });
}

export function providerFor(model, providers, native) {
  if (model === "auto" || model === "inherit-parent") return providers.find((p) => p.harness === native)?.id ?? "";
  return ownProvider(model, providers)?.id ?? "";
}

export const harnessChoices = (list) => Object.fromEntries(Object.entries(list).map(([name, spec]) => [name, {
  providers: Object.keys(spec.providers ?? {}), takesEffort: spec.effort !== null, efforts: spec.efforts ?? null,
  modelEfforts: spec.modelEfforts ?? {},
  pooled: Object.fromEntries(Object.entries(spec.providers ?? {}).filter(([, ids]) => typeof ids !== "string").map(([id, ids]) => [id, [...Object.keys(ids), ...Object.values(ids)]])),
}]));

export function pageData({ sheetPath, scope, native, generated, text, catalog, presets = [], harnesses = registry }) {
  const { lines, roles, defaultEffort } = parseSheet(text);
  const declared = declaredRoles(text);
  const defaults = roleDefaults(native);
  for (const [role, value] of defaults) {
    if (declared.has(role)) continue;
    const inherited = roles.find(r => r.role === fallbackRoles[role] && (role !== trailRole || r.line !== null));
    // An unconfigured pool stays ineligible even if the user applies unrelated edits.
    const slots = inherited?.slots ?? parseSheet(`${role}: ${role === trailRole ? "inherit-parent" : value}`).roles[0].slots;
    roles.push({ role, slots, line: null });
  }
  if (!roles.length) throw new Error(`no role lines found in ${sheetPath}`);
  const withProvider = (list) => list.map((r) => ({ ...r, slots: r.slots.map((s) => ({ ...s, provider: providerFor(s.model, catalog.providers, native) })) }));
  return {
    sheetPath, scope, native, generated, lines, defaultEffort,
    roles: withProvider(roles),
    panels: panelRoles, fallbackRoles,
    presets: presets.map((p) => ({ ...p, roles: withProvider(p.roles) })),
    providers: buildProviders(catalog),
    harnesses: harnessChoices(harnesses),
    levelled: [...levelledIds(catalog.providers).keys()],
  };
}

export function pageHtml(data) {
  const template = readFileSync(join(skillDir, "template.html"), "utf8");
  const json = JSON.stringify(data).replace(/</g, "\\u003c");
  const editor = data.local ? readFileSync(join(here, "editor.js"), "utf8") : "";
  return template.replace("/*__LOCAL_EDITOR__*/", () => editor).replace("/*__PSTACK_DATA__*/null", () => json);
}

export function loadPage({ sheetPath, scope, native, project, home = homedir(), text = readFileSync(sheetPath, "utf8") }) {
  const defaults = readJson(join(skillDir, "..", "poteto-mode", "scripts", "providers.json"));
  return pageData({
    sheetPath, scope, text, native: native ?? defaults.native,
    generated: new Date().toISOString().slice(0, 16).replace("T", " "),
    catalog: { providers: defaults.providers, available, codex: codexModels() },
    presets: readPresets(project, home),
  });
}

function main(argv) {
  const { values } = parseArgs({ args: argv, options: {
    sheet: { type: "string" }, out: { type: "string" }, scope: { type: "string" },
    native: { type: "string" }, "project-root": { type: "string" },
  } });
  if (!values.sheet || !values.out) {
    throw new Error("usage: render.mjs --sheet <models.md> --out <page.html> [--scope project|user] [--native claude|codex] [--project-root <dir>]");
  }
  const sheetPath = resolve(values.sheet);
  const text = readFileSync(sheetPath, "utf8");
  const data = loadPage({ sheetPath, text, scope: values.scope ?? "project",
    native: values.native, project: resolve(values["project-root"] ?? process.cwd()) });
  writeFileSync(values.out, pageHtml(data));
  console.log(`rendered ${data.roles.length} roles and ${data.presets.length} presets from ${sheetPath} -> ${resolve(values.out)}`);
  const shown = new Set(data.roles.map((r) => r.role));
  const skipped = allRoleLabels(text).filter((role) => !shown.has(role));
  if (skipped.length) {
    console.log(`left off the page, because an entry does not parse: ${skipped.join("; ")}. If they use the old harness:model form or a space before an effort, run node ${join(skillDir, "..", "poteto-mode", "scripts", "migrate-sheet.mjs")} ${sheetPath}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
