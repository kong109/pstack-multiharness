#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const token = /^[a-zA-Z0-9_./:#-]+$/;
const harnessName = /^[a-z][a-z0-9-]*$/;

const readJson = (name) => JSON.parse(readFileSync(new URL(name, import.meta.url), "utf8"));

export const harnesses = readJson("./harnesses.json");
export const { native, providers } = readJson("./providers.json");
const registry = { harnesses, providers, native };

export const takesEffort = (harness, list = harnesses) => list[harness].effort !== null;

const aliases = new Set(["auto", "inherit-parent"]);

export function parseEntry(entry, list = harnesses) {
  const text = entry.trim();
  const invalid = (why) => new Error(`Invalid model entry: ${text}${why ? ` (${why})` : ""}`);
  const spaced = /^(\S+)\s+(@\S+)$/.exec(text);
  if (spaced) {
    parseEntry(spaced[1] + spaced[2], list);
    throw invalid(`write the effort right after the model, with no space, as in \`${spaced[1]}${spaced[2]}\``);
  }
  if (/\s/.test(text)) throw invalid();
  const [head, explicitEffort, ...more] = text.split("@");
  if (more.length || explicitEffort === "") throw invalid();
  const arrow = head.indexOf("->");
  const model = arrow < 0 ? head : head.slice(0, arrow);
  // An unquoted `muse->pi` in a shell redirects to a file named pi and leaves `muse-`; no model id ends in `-`.
  if (arrow < 0 && model.endsWith("-")) {
    throw invalid(`the shell read \`->\` as a redirect, so quote the entry, as in '${model}>harness', and delete the file it created, named after the harness`);
  }
  const harness = arrow < 0 ? null : head.slice(arrow + 2);
  if (harness !== null && !harnessName.test(harness)) throw invalid();
  const colon = model.indexOf(":");
  if (colon > 0 && Object.hasOwn(list, model.slice(0, colon))) {
    throw invalid(`name the harness after the model, as in \`${model.slice(colon + 1)}->${harness ?? model.slice(0, colon)}${explicitEffort ? `@${explicitEffort}` : ""}\``);
  }
  if (!model || !token.test(model) || (explicitEffort !== undefined && !token.test(explicitEffort))) throw invalid();
  if (harness && aliases.has(model)) throw invalid(`a ->${harness} entry names a model or a provider`);
  return { model, harness, explicitEffort };
}

export const providerOf = (model, catalog = providers) =>
  catalog.find((p) => p.models.some((m) => m.slug === model) || (p.match && new RegExp(p.match).test(model)));

// A provider marked levelledIds also takes a model id ending in its effort level, the way `agy models` lists them.
export const levelledIds = (catalog = providers) =>
  new Map(catalog.filter((p) => p.levelledIds).flatMap((p) => p.models.flatMap((m) => (m.efforts ?? p.efforts).map((e) => [`${m.slug}-${e}`, [m.slug, e]]))));

// A model that lists its own efforts replaces its harness's list, as Gemini 4 Neon adds xhigh on agy.
export function effortsOn(harness, model, { harnesses: list = harnesses, providers: catalog = providers } = {}) {
  const overrides = list[harness].modelEfforts;
  if (overrides && Object.hasOwn(overrides, model)) return overrides[model];
  const listed = list[harness].efforts;
  const own = catalog.find((p) => p.harness === harness)?.models.find((m) => m.slug === model)?.efforts;
  return listed && own ? own : listed;
}

// A harness gives a provider one id template for every model, or a table of the models it serves from its own pool.
function harnessId(template, model) {
  if (typeof template === "string") return template.replaceAll("{model}", model);
  return template[model] ?? (Object.values(template).includes(model) ? model : undefined);
}

export const ownProvider = (model, catalog = providers) =>
  catalog.find((p) => p.harness === model) ?? (model.includes("/") || aliases.has(model) ? undefined : providerOf(model, catalog));

// A provider's harness name stands for its default model, and a model with a provider runs on that provider's harness unless the entry names one.
// The registry maps known provider routes. A `provider/model` id runs on any harness unchecked, for an operator with an API key or an open-weight model.
// `harness` is left out when the session's own subagent tool can run the entry. A session outside the registry runs every entry without an arrow natively.
export function resolveEntry({ model: written, harness: chosen, explicitEffort }, { defaultEffort = "session", ...given } = {}) {
  const { harnesses: list, providers: catalog, native: home } = { ...registry, ...given };
  const session = given.session ?? home;
  const named = catalog.find((p) => p.harness === written);
  if (!chosen && !named && !Object.hasOwn(list, session)) {
    const effort = explicitEffort ?? defaultEffort;
    return { model: aliases.has(written) ? null : written, effort: effort === "session" ? null : effort };
  }
  const model = named ? named.default : written;
  const provider = ownProvider(written, catalog);
  const harness = chosen ?? provider?.harness ?? session;
  if (!Object.hasOwn(list, harness)) {
    throw new Error(`Unknown harness: ${harness} in ${written}->${harness} (registered: ${Object.keys(list).join(", ")})`);
  }
  let id = model;
  if (provider) {
    const template = list[harness].providers?.[provider.id];
    if (!template) {
      const serving = Object.keys(list).filter((h) => list[h].providers?.[provider.id] && harnessId(list[h].providers[provider.id], model) !== undefined);
      const keyed = catalog.some((p) => p.harness === harness) ? "" : `; with an API key, write the id ${harness} takes, as in \`provider/${model}->${harness}\``;
      throw new Error(`${harness} runs no ${provider.label} models, so it cannot run ${model}${serving.length ? ` (use ${serving.map((h) => `${written}->${h}`).join(" or ")})` : ""}${keyed}`);
    }
    id = harnessId(template, model);
    if (id === undefined) {
      throw new Error(`${harness} runs no ${provider.label} models but ${Object.keys(template).join(", ")}, so it cannot run ${model}`);
    }
  }
  // A levelled id keeps its level, since agy refuses a second effort on top. A default the harness does not list is left off.
  const levelled = levelledIds(catalog).get(model);
  if (levelled && explicitEffort !== undefined && explicitEffort !== "session") {
    throw new Error(`${model} already names its effort, so write \`${levelled[0]}@${explicitEffort}\` instead of \`${model}@${explicitEffort}\``);
  }
  const listed = effortsOn(harness, id, { harnesses: list, providers: catalog });
  const fallback = takesEffort(harness, list) && !levelled && (!listed || defaultEffort === "session" || listed.includes(defaultEffort));
  const effort = explicitEffort ?? (fallback ? defaultEffort : undefined);
  // A harness whose subagent tool picks from a short list, as agy's does, keeps its name on any other model, so that entry opens a pane.
  const selectable = list[harness].subagentModels;
  const native = harness === session && (aliases.has(id) || !selectable || selectable.includes(id));
  return {
    ...(!native && { harness }),
    model: aliases.has(id) ? null : id,
    effort: effort === undefined || effort === "session" ? null : effort,
  };
}

// Earlier sheets lack these rows. Only inherit within the selected sheet.
export const trailRole = "trail reviewer pool";
export const fallbackRoles = Object.freeze({
  "reduce runners": "arena runners", coordinators: "strongest judgment", [trailRole]: "arena cross-judge pool",
});

export function resolveRole(text, role, defaults, options = {}) {
  let value;
  let defaultEffort = "session";
  for (const source of text.split(/\r?\n/)) {
    const line = source.trim();
    if (!line || line.startsWith("#") || line.startsWith("```")) continue;
    if (/^effort:/.test(line)) {
      throw new Error(`Unsupported line: ${line} (put the effort on each entry, as in \`model@high\`, or use a \`default effort:\` line)`);
    }
    const separator = line.indexOf(":");
    if (separator < 0) continue;
    const key = line.slice(0, separator).trim();
    const rest = line.slice(separator + 1).trim();
    if (key === "default effort") {
      if (!token.test(rest)) throw new Error(`Invalid default effort: ${rest}`);
      defaultEffort = rest;
    } else if (key === role) {
      if (value !== undefined) throw new Error(`Duplicate role: ${key}`);
      value = rest;
    }
  }
  if (value === undefined && Object.hasOwn(fallbackRoles, role)) {
    // Trail reviews may read private transcripts. A catalog example is never a seat.
    return resolveRole(text, fallbackRoles[role], role === trailRole ? undefined : defaults, options);
  }
  value ??= defaults;
  if (!value) throw new Error(`No mapping or defaults for role: ${role}`);
  return value.split(",").map((entry) => resolveEntry(parseEntry(entry, options.harnesses), { ...options, defaultEffort }));
}

// Compare the underlying family even across harnesses, version changes and
// effort variants. An unrecognized name cannot prove independence.
function trailFamily(model) {
  if (!model) return null;
  const id = model.toLowerCase().split("/").pop().split(/[#@]/)[0];
  const claude = /^(?:claude-)?(opus|sonnet|haiku|fable)(?:-|$)/.exec(id);
  if (claude) return claude[1];
  const gpt = /^gpt-\d+(?:\.\d+)*-(astra|sol|terra|luna)(?:-|$)/.exec(id);
  if (gpt) return gpt[1];
  const gemini = /^gemini-\d+(?:\.\d+)*-(neon|argon|flash|pro)(?:-|$)/.exec(id);
  if (gemini) return gemini[1];
  if (/^deepseek-(?:v4(?:\.1)?-)?flash(?:-|$)/.test(id)) return "deepseek-flash";
  if (/^grok-/.test(id)) return "grok";
  if (/^muse-/.test(id)) return "muse";
  return null;
}

export function trailReviewers(text, worker, options = {}) {
  const family = trailFamily(worker);
  if (!family) throw new Error("Unknown worker family. Supply the actual worker model.");
  const candidates = resolveRole(text, trailRole, undefined, options).filter(({ model }) => {
    const reviewer = trailFamily(model);
    return reviewer && reviewer !== family;
  });
  if (!candidates.length) throw new Error("No confirmed different family in the trail reviewer pool.");
  return candidates;
}

// Each runtime keeps its user sheet in its own config folder: [the variable that moves the folder, the folder under home, a subfolder].
const sheetHomes = {
  claude: ["CLAUDE_CONFIG_DIR", ".claude"],
  codex: ["CODEX_HOME", ".codex"],
  grok: ["GROK_HOME", ".grok"],
  agy: [null, ".gemini/config"],
  muse: ["XDG_CONFIG_HOME", ".config", "muse"],
  pi: ["PI_CODING_AGENT_DIR", ".pi/agent"],
  omp: [null, ".omp"],
  opencode: ["XDG_CONFIG_HOME", ".config", "opencode"],
  copilot: ["COPILOT_HOME", ".copilot"],
  minimax: [null, ".minimax"],
  kimi: ["KIMI_CODE_HOME", ".kimi-code"],
};

export const sheetSessions = Object.keys(sheetHomes);

export function userSheet(session = "claude", { env = process.env, home = homedir() } = {}) {
  const known = sheetHomes[session];
  if (!known) throw new Error(`No user sheet path is known for ${session} (${Object.keys(sheetHomes).join(", ")}); pass the sheet's path`);
  const [variable, folder, sub = ""] = known;
  return join((variable && env[variable]) || join(home, folder), sub, "pstack-models.md");
}

const gitPath = (cwd, args) => {
  const r = spawnSync("git", ["-C", cwd, "rev-parse", "--path-format=absolute", ...args], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
};

// The project sheet replaces the user sheet as a whole. A project sheet is seldom tracked, so a linked worktree has no copy of it
// and reads the one in the main checkout.
export function findSheet({ session = "claude", cwd = process.cwd(), env = process.env, home = homedir() } = {}) {
  const top = gitPath(cwd, ["--show-toplevel"]);
  const common = top && gitPath(cwd, ["--git-common-dir"]);
  const main = common && /[\\/]\.git$/.test(common) ? dirname(common) : null;
  const roots = [...new Set([top ?? resolve(cwd), main].filter(Boolean))];
  const projects = roots.map((root) => join(root, ".pstack", "models.md"));
  const checked = [...projects, userSheet(session, { env, home }), join(home, ".agents", "pstack", "models.md")];
  const path = checked.find((candidate) => existsSync(candidate)) ?? null;
  return { path, scope: path === null ? null : projects.includes(path) ? "project" : "user", checked };
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) {
  let worker;
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: {
      session: { type: "string" }, active: { type: "boolean" }, cwd: { type: "string" }, "trail-worker": { type: "string" },
    } });
    worker = values["trail-worker"];
    const usage = 'Usage: resolve-models.mjs [--session <harness>] <sheet|-> "role" ["default-models"]\n       resolve-models.mjs [--session <harness>] --active [--cwd <dir>] ["role" ["default-models"]]';
    if (values.cwd && !values.active) throw new Error(usage);
    const found = values.active ? findSheet({ session: values.session, cwd: values.cwd }) : null;
    const [file, role, defaults, ...extra] = found ? [found.path ?? "-", ...positionals] : positionals;
    if (worker !== undefined) {
      if (!found || !values.session || positionals.length) throw new Error("Use --session <harness> --active --trail-worker <worker-model> without defaults.");
      if (!found.path) throw new Error("No active sheet for trail review.");
      console.error(`sheet: ${found.path} (${found.scope})`);
      console.log(JSON.stringify(trailReviewers(readFileSync(found.path, "utf8"), worker, { session: values.session }), null, 2));
    } else if (found && !role && !extra.length) {
      console.log(JSON.stringify(found, null, 2));
    } else {
      if (!file || !role || extra.length) throw new Error(usage);
      if (found) console.error(found.path ? `sheet: ${found.path} (${found.scope})` : "sheet: none found, so the role's defaults apply");
      const text = file === "-" ? "" : readFileSync(file, "utf8");
      if (values.session && !Object.hasOwn(harnesses, values.session)) {
        console.error(`note: ${values.session} is not a registered harness (${Object.keys(harnesses).join(", ")}), so every entry without an arrow runs natively`);
      }
      console.log(JSON.stringify(resolveRole(text, role, defaults, { session: values.session }), null, 2));
    }
  } catch (error) {
    console.error(worker === undefined ? error.message : "BLOCKED: " + error.message);
    process.exitCode = 1;
  }
}
