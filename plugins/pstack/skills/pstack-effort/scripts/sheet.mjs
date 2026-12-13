import { existsSync, readFileSync } from "node:fs";
import { parseEntry } from "../../poteto-mode/scripts/resolve-models.mjs";

const catalog = new URL("../../../models.json", import.meta.url);
const policy = existsSync(catalog) ? JSON.parse(readFileSync(catalog, "utf8")) : {};
export const panelRoles = (policy.roles ?? []).filter(r => Array.isArray(policy.tiers[r.models])).map(r => r.role);
export const available = policy.available ?? [];

export function roleDefaults(native) {
  const tiers = policy[native]?.default ? policy[native] : policy.tiers;
  return new Map((policy.roles ?? []).map(({ role, models }) => {
    const value = Array.isArray(models) ? models : tiers[models];
    return [role, [value].flat().join(", ")];
  }));
}

// An empty or malformed override still occupies its name. Never append a duplicate.
export function declaredRoles(text) {
  return new Set(text.split(/\r?\n/).filter(line => line.includes(":")).map(line => line.split(":", 1)[0].trim()));
}

const NOT_ROLES = new Set(["default effort", "session hook"]);

function parseSlot(raw) {
  try {
    const { harness, model, explicitEffort } = parseEntry(raw);
    return { harness: harness ?? "", model, effort: explicitEffort ?? "" };
  } catch {
    return null;
  }
}

export const slotText = ({ harness, model, effort }) => `${model}${harness ? `->${harness}` : ""}${effort ? `@${effort}` : ""}`;

const ROLE_LINE = /^\s*([a-z][a-z ,\-]*[a-z])\s*:\s*(\S.*)$/;

export const allRoleLabels = (text) =>
  text.split(/\r?\n/).map((line) => ROLE_LINE.exec(line)?.[1]).filter((role) => role && !NOT_ROLES.has(role));

export function parseSheet(text) {
  const lines = text.split(/\r?\n/);
  const roles = [];
  let defaultEffort = "";
  lines.forEach((line, index) => {
    const fallback = /^default effort:\s*(\S+)\s*$/.exec(line);
    if (fallback) defaultEffort = fallback[1] === "session" ? "" : fallback[1];
    const m = ROLE_LINE.exec(line);
    if (!m || NOT_ROLES.has(m[1])) return;
    const slots = m[2].split(",").map(parseSlot);
    if (slots.some((slot) => !slot)) return;
    roles.push({ role: m[1], line: index, slots });
  });
  return { lines, roles, defaultEffort };
}
