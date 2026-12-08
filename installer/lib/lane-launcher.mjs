import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, posix, win32 } from "node:path";

import { bundledPluginSource } from "./bundle.mjs";

export const LAUNCHER_MARKER = "pstack-lane-launcher";

export function launcherBinDir({ home }) {
  return join(home, ".local", "bin");
}

function normalizePathEntry(raw, isWin) {
  let value = raw.trim();
  if (isWin && value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    value = value.slice(1, -1);
  }
  if (!value) return "";
  const mod = isWin ? win32 : posix;
  let normalized = mod.normalize(value);
  const rootLen = mod.parse(normalized).root.length;
  while (normalized.length > rootLen && (normalized.endsWith("/") || (isWin && normalized.endsWith("\\")))) {
    normalized = normalized.slice(0, -1);
  }
  return isWin ? normalized.toLowerCase() : normalized;
}

export function isDirOnPath(dir, { env = {}, platform = process.platform } = {}) {
  if (!dir) return false;
  const isWin = platform === "win32";
  const target = normalizePathEntry(dir, isWin);
  if (!target) return false;
  const rawPath = env.PATH ?? env.Path ?? "";
  const sep = isWin ? ";" : ":";
  for (const part of rawPath.split(sep)) {
    if (!part) continue;
    if (normalizePathEntry(part, isWin) === target) return true;
  }
  return false;
}

export function installLaneLauncher(ctx, opts = {}) {
  const platform = ctx?.platform ?? process.platform;
  const binDir = opts.binDir ?? (ctx?.home ? launcherBinDir(ctx) : null);
  if (!binDir) {
    return { status: "skipped", reason: "no-home", path: null, onPath: false };
  }

  const isWin = platform === "win32";
  const filename = isWin ? "lane.cmd" : "lane";
  const sourceDir = opts.sourceDir ?? join(bundledPluginSource(), "skills", "lane", "bin");
  const rawSource = readFileSync(join(sourceDir, filename), "utf8").replace(/\r\n/g, "\n");
  const desired = isWin ? rawSource.replace(/\n/g, "\r\n") : rawSource;

  const dest = join(binDir, filename);
  const onPath = isDirOnPath(binDir, { env: ctx?.env ?? {}, platform });

  let status = "written";
  let stat = null;
  try {
    stat = lstatSync(dest);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  if (stat) {
    if (!stat.isFile() || stat.size > 65536) {
      return { status: "skipped", reason: "unmanaged", path: dest, onPath };
    }
    const existing = readFileSync(dest, "utf8");
    if (!existing.includes(LAUNCHER_MARKER)) {
      return { status: "skipped", reason: "unmanaged", path: dest, onPath };
    }
    const executable = isWin || (stat.mode & 0o111) !== 0;
    if (existing === desired && executable) {
      return { status: "unchanged", path: dest, onPath };
    }
    status = "updated";
  }

  mkdirSync(binDir, { recursive: true });
  const tmp = join(binDir, `.lane-launcher-${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, desired, "utf8");
    if (!isWin) chmodSync(tmp, 0o755);
    renameSync(tmp, dest);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {}
    throw error;
  }

  return { status, path: dest, onPath };
}
