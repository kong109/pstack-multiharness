import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { ParityRefusalError, validateCase } from "./policy.mjs";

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
      loaded.push({
        ...item,
        mode: meta.mode,
        hasHost: meta.hasHost,
        laneOnlyReason: meta.reason,
        source: filePath,
      });
    }
  }

  return loaded;
}

export function expandCase(parityCase, { prefix, host } = {}) {
  const expandToken = (token) => {
    let out = token;
    if (prefix !== undefined) {
      out = out.split("{prefix}").join(prefix);
    }
    if (host !== undefined) {
      out = out.split("{host}").join(host);
    }
    return out;
  };

  return {
    ...parityCase,
    setup: parityCase.setup.map((step) => step.map(expandToken)),
    argv: parityCase.argv.map(expandToken),
  };
}
