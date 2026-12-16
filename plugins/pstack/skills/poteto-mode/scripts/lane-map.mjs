#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { loadLaneApi } from "../../lane/release.mjs";
import { roleDefaults } from "../../pstack-effort/scripts/sheet.mjs";
import { fallbackRoles, findSheet, native, resolveRole, trailRole } from "./resolve-models.mjs";

// Materialize the controller's defaults before crossing a machine or harness
// boundary. Only registered roles travel, never source paths, hooks or prose.
export function laneMap({ session = native, cwd, env, home }) {
  const { path } = findSheet({ session, cwd, env, home });
  const text = path ? readFileSync(path, "utf8") : "";
  const defaults = roleDefaults(session);
  const entries = new Map();
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i < 0) continue;
    const name = line.slice(0, i).trim();
    if (defaults.has(name) || name === "default effort") entries.set(name, line.slice(i + 1).trim());
  }
  const rows = ["# pstack model configuration", ""];
  for (const [role, fallback] of defaults) {
    // Keep an unconfigured review blocked across nested lanes. Otherwise the
    // child's materialized Arena defaults could become eligible reviewers.
    if (role === trailRole && !entries.has(role) && !entries.has(fallbackRoles[role])) {
      rows.push(role + ": inherit-parent");
      continue;
    }
    resolveRole(text, role, fallback, { session });
    const value = entries.get(role) ?? entries.get(fallbackRoles[role]) ?? fallback;
    rows.push(role + ": " + value);
  }
  rows.push("default effort: " + (entries.get("default effort") ?? "session"), "");
  return rows.join("\n");
}

// Lane runs post_create on the destination after file transfer, before
// opening the agent. A remote host needs Node and Git, no controller path.
export function withLaneMap(ctx, options) {
  const encoded = Buffer.from(laneMap(options)).toString("base64");
  const installer = readFileSync(new URL("./install-lane-map.cjs", import.meta.url), "utf8");
  if (/["$`\\]/.test(installer)) throw new Error("Unexpected shell metacharacter in the map installer");
  const hook = 'node -e "' + installer + '" ' + encoded;
  // A project can already copy the main checkout's map. A nested launch
  // needs the originating worktree's map instead. Leave every other copy alone.
  const withoutMap = files => ({ ...files, copy: files.copy.filter(p => p !== ".pstack/models.md") });
  return {
    ...ctx,
    async config(opts) {
      const cfg = await ctx.config(opts);
      return {
        ...cfg,
        files: withoutMap(cfg.files),
        remote_files: withoutMap(cfg.remote_files),
        hooks: { ...cfg.hooks, post_create: [...cfg.hooks.post_create, hook] },
      };
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const [flag, session, command, ...args] = process.argv.slice(2);
    if (flag !== "--session" || !session || command !== "add") {
      throw new Error("Usage: lane-map.mjs --session <parent harness> add <lane add arguments>");
    }
    if (args.some(arg => ["--no-hooks", "--open-if-exists"].includes(arg) || /^-[^-]*[Ho]/.test(arg))) {
      throw new Error("Use a fresh lane with hooks enabled to inherit the parent map");
    }
    const api = await loadLaneApi();
    const ctx = withLaneMap(api.defaultContext(), { session });
    process.exitCode = await api.main([command, ...args], ctx);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
