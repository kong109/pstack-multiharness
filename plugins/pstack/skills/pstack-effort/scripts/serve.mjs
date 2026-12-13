#!/usr/bin/env node
import { createServer } from "node:http";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { sheetSessions, userSheet } from "../../poteto-mode/scripts/resolve-models.mjs";
import { deletePreset, presetDirectory, presetPath, revision, saveMapping, snapshot } from "../../pstack-preset/scripts/presets.mjs";
import { declaredRoles, parseSheet, roleDefaults, slotText } from "./sheet.mjs";
import { loadPage, pageHtml } from "./render.mjs";
import { validateMapping } from "./apply.mjs";

const value = r => r.slots.map(slotText).join(", ");
const header = "# pstack model configuration\n\n";
const hash = data => revision(JSON.stringify(data));

function read(path) {
  if (!existsSync(path)) return null;
  if (!lstatSync(path).isFile()) throw new Error(`Expected a regular file at ${path}`);
  return readFileSync(path, "utf8");
}

// Only role values and the mapping's effort default travel between sheets.
function planFile({ path, text }, mapping) {
  const original = text ?? header;
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const { roles, lines, defaultEffort } = parseSheet(original);
  const existing = new Map(roles.map(r => [r.role, r]));
  const declared = declaredRoles(original);
  const changes = [];
  const append = [];
  for (const r of mapping.roles) {
    const old = existing.get(r.role);
    if (!old && declared.has(r.role)) throw new Error(`Cannot read ${r.role} in ${path}. Fix that entry first.`);
    const from = old ? value(old) : "Skill default";
    const to = value(r);
    if (old && from === to) continue;
    changes.push({ role: r.role, from, to });
    const row = r.role + ": " + to;
    if (old) lines[old.line] = row;
    else append.push(row);
  }
  if (defaultEffort !== mapping.defaultEffort) {
    const from = defaultEffort || "session";
    const to = mapping.defaultEffort || "session";
    changes.push({ role: "default effort", from, to });
    const i = lines.findIndex(l => /^\s*default effort\s*:/.test(l));
    if (i === -1) append.push("default effort: " + to);
    else lines[i] = "default effort: " + to;
  }
  if (append.length) {
    if (lines.at(-1) === "") lines.pop();
    lines.push(...append, "");
  }
  const next = lines.join(eol);
  validateMapping(next);
  return { path, text, next, changes };
}

function replace(path, text) {
  const temp = path + "." + randomUUID() + ".tmp";
  writeFileSync(temp, text, { flag: "wx", mode: existsSync(path) ? lstatSync(path).mode & 0o777 : 0o600 });
  try { renameSync(temp, path); }
  catch (error) { unlinkSync(temp); throw error; }
}

function writePlan(files) {
  const written = [];
  try {
    for (const file of files) {
      const { path, text, next } = file;
      mkdirSync(dirname(path), { recursive: true });
      if (read(path) !== text) throw new Error(`${path} changed. Review again.`);
      if (text !== null) replace(path + ".bak", text);
      replace(path, next);
      written.push(file);
      if (read(path) !== next) throw new Error(`Could not verify ${path}`);
    }
  } catch (error) {
    for (const { path, text, next } of written.reverse()) {
      if (read(path) === next) {
        if (text === null) unlinkSync(path);
        else replace(path, text);
      }
    }
    throw error;
  }
}

export function editor({ project, home = homedir(), env = process.env, native = "claude" } = {}) {
  const shared = join(home, ".agents", "pstack", "models.md");
  const sheets = sheetSessions.map(key => userSheet(key, { home, env }));
  const nativePath = userSheet(native, { home, env });
  const projectPath = project && join(project, ".pstack", "models.md");
  const paths = scope => {
    if (scope === "project" && project) return [projectPath];
    if (scope !== "user") throw new Error("Scope unavailable");
    return [...new Set([shared, ...sheets.filter(p => p === nativePath || existsSync(p))])];
  };
  const files = scope => paths(scope).map(path => ({ path, text: read(path) }));
  const effective = () => projectPath && existsSync(projectPath) ? "project" : "user";
  const load = (scope = effective()) => {
    const sources = files(scope);
    const first = sources.find(f => f.text !== null) ?? sources[0];
    const data = loadPage({ sheetPath: first.path, text: first.text ?? header, scope, native, project: project ?? home, home });
    if (!project) data.presets = data.presets.filter(p => p.scope === "user");
    data.local = { revision: hash(sources), project: project && basename(project), active: effective(),
      targets: { user: paths("user"), ...(project && { project: [projectPath] }) } };
    return data;
  };
  function action(request) {
    const { action, source, scope, name, rows } = request;
    const data = load(source);
    if (!Object.hasOwn(data.local.targets, scope)) throw new Error("Scope unavailable");
    const dir = presetDirectory(scope, project, home);
    if (action === "delete") {
      if (scope !== "user") throw new Error("Only user presets can be deleted");
      deletePreset(dir, name, request.revision);
      return { presets: load(source).presets };
    }
    if (request.revision !== data.local.revision) throw new Error("The source sheet changed. Reload before saving.");
    if (!Array.isArray(rows) || rows.length !== data.roles.length ||
        rows.some(row => typeof row !== "string" || /[\r\n]/.test(row))) throw new Error("Invalid mapping");
    const content = [...rows, "default effort: " + (data.defaultEffort || "session")].join("\n");
    const mapping = parseSheet(content);
    if (mapping.roles.length !== data.roles.length || mapping.roles.some((r, i) => r.role !== data.roles[i].role)) {
      throw new Error("Unexpected or invalid role. Reload the map.");
    }
    validateMapping(content);
    const known = roleDefaults(native);
    if (action === "save" || action === "overwrite") {
      const preset = [...rows.filter((_, i) => known.has(mapping.roles[i].role)),
        "default effort: " + (mapping.defaultEffort || "session")].join("\n");
      if (action === "overwrite") {
        const path = presetPath(dir, name);
        const previous = read(path);
        if (previous === null || revision(previous) !== request.presetRevision) {
          throw new Error("That preset changed or was removed. Reload before overwriting it.");
        }
        replace(path, snapshot(preset));
      } else {
        saveMapping(dir, name, preset);
      }
      return { presets: load(source).presets };
    }
    if (!["preview", "apply"].includes(action)) throw new Error("Unknown action");
    // Keep old, unregistered entries local to the sheet that owns them.
    const targets = files(scope);
    const plans = targets.map(file => planFile(file, {
      ...mapping, roles: mapping.roles.filter(r => known.has(r.role) || file.path === data.sheetPath)
    })).filter(f => f.changes.length);
    const review = hash([source, scope, targets, content]);
    if (action === "preview") {
      return { review, files: plans.map(({ path, text, changes }) => ({ path, create: text === null, changes })) };
    }
    if (request.review !== review) throw new Error("The destination changed. Review again before applying.");
    writePlan(plans);
    return { count: plans.length };
  }
  return { load, action };
}

export function createEditorServer(options) {
  const app = editor(options);
  const server = createServer(async (req, res) => {
    const host = "127.0.0.1:" + server.address().port;
    const origin = "http://" + host;
    const reply = (status, value) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(value));
    };
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; base-uri 'none'");
    if (req.headers.host !== host) return reply(403, {});
    try {
      const url = new URL(req.url, origin);
      if (req.method === "GET" && url.pathname === "/") {
        const html = pageHtml(app.load(url.searchParams.get("sheet") || undefined));
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        return res.end(html);
      }
      if (req.method !== "POST" || req.url !== "/edit") return reply(404, {});
      if (req.headers.origin !== origin || req.headers["content-type"] !== "application/json") return reply(403, {});
      let body = "";
      req.setEncoding("utf8");
      for await (const part of req) {
        body += part;
        if (body.length > 131072) return reply(413, { error: "Mapping too large" });
      }
      reply(200, app.action(JSON.parse(body)));
    } catch (error) {
      reply(400, { error: error.code === "EEXIST" ? "That name already exists. Choose another name." : error.message });
    }
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const { values } = parseArgs({ options: { "project-root": { type: "string" }, native: { type: "string" }, port: { type: "string" } } });
  const project = values["project-root"] && resolve(values["project-root"]);
  const server = createEditorServer({ project, native: values.native });
  server.listen(Number(values.port ?? 0), "127.0.0.1", () => {
    console.log(`Pstack Effort Map http://127.0.0.1:${server.address().port}/`);
  });
}
