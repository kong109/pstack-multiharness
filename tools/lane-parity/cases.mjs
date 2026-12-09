import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { ParityRefusalError, validateCase } from "./policy.mjs";

export const LOADED_CASE_META = Symbol("lane-parity.loaded-case");

export function shellQuoteIfNeeded(value) {
  if (typeof value !== "string") return "";
  if (value.length === 0) return "''";
  if (/[\s"'\\$`!&|;()<>?*~#]/.test(value)) {
    return `'${value.replace(/'/g, "'\\''")}'`;
  }
  return value;
}

export async function loadCases(casesPath, opts = {}) {
  if (!casesPath || !existsSync(casesPath)) return [];

  const resolved = resolve(casesPath);
  const st = statSync(resolved);
  let files;
  if (st.isDirectory()) {
    files = readdirSync(resolved)
      .filter((name) => name.endsWith(".mjs"))
      .sort((a, b) => a.localeCompare(b))
      .map((name) => join(resolved, name));
  } else {
    files = [resolved];
  }

  const loaded = [];
  const seenNames = new Set();

  for (const filePath of files) {
    const mod = await import(pathToFileURL(filePath).href);
    if (!Array.isArray(mod.cases)) {
      throw new ParityRefusalError(
        "invalid-case-module",
        `case file ${filePath} must export a "cases" array`,
      );
    }
    for (const item of mod.cases) {
      const meta = validateCase(item, opts);
      if (seenNames.has(item.name)) {
        throw new ParityRefusalError(
          "duplicate-case-name",
          `duplicate parity case name "${item.name}" in ${filePath}`,
        );
      }
      seenNames.add(item.name);
      const entry = {
        ...item,
        mode: meta.mode,
        hasHost: meta.hasHost,
        laneOnlyReason: meta.reason,
        source: filePath,
      };
      Object.defineProperty(entry, LOADED_CASE_META, {
        value: true,
        enumerable: false,
      });
      loaded.push(entry);
    }
  }

  return loaded;
}

export function expandCase(parityCase, { prefix, host, nodePath, stubPath } = {}) {
  const expandText = (text) => {
    let out = text;
    if (prefix !== undefined) {
      out = out.split("{prefix}").join(prefix);
    }
    if (host !== undefined) {
      out = out.split("{host}").join(host);
    }
    return out;
  };

  const expandArgvTokens = (tokens) => {
    const out = [];
    for (const token of tokens) {
      if (token === "{stub}" && nodePath && stubPath) {
        out.push(nodePath, stubPath);
      } else {
        out.push(expandText(token));
      }
    }
    return out;
  };

  const stubCommandString =
    nodePath && stubPath ? `${shellQuoteIfNeeded(nodePath)} ${shellQuoteIfNeeded(stubPath)}` : null;

  const expandStep = (step) => {
    if (!Array.isArray(step) || step.length === 0) return step;
    if (step[0] === "{tool}") {
      return ["{tool}", ...expandArgvTokens(step.slice(1))];
    }
    if (step[0] === "write" && step.length === 3) {
      const relPath = expandText(step[1]);
      let content = expandText(step[2]);
      if (stubCommandString !== null) {
        content = content.replace(
          /exec \{stub\} --(?=$|["'\s])/g,
          `exec ${stubCommandString} --mode agent --`,
        );
        content = content.split("{stub}").join(stubCommandString);
      }
      return ["write", relPath, content];
    }
    return step.map(expandText);
  };

  return {
    ...parityCase,
    setup: parityCase.setup.map(expandStep),
    argv: expandArgvTokens(parityCase.argv),
  };
}
