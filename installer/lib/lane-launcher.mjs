import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, posix, win32 } from "node:path";

import { bundledPluginSource } from "./bundle.mjs";

export const LAUNCHER_MARKER = "pstack-lane-launcher";

const handledContexts = new WeakSet();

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

function isManagedLauncher(content, isWin) {
  const lines = content.split(/\r?\n/);
  const expected = isWin ? `rem ${LAUNCHER_MARKER}` : `# ${LAUNCHER_MARKER}`;
  return lines[1] === expected;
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
    if (!isManagedLauncher(existing, isWin)) {
      return { status: "skipped", reason: "unmanaged", path: dest, onPath };
    }
    const ownerExecutable = isWin || (stat.mode & 0o100) !== 0;
    if (existing === desired && ownerExecutable) {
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

export function formatLauncherReport(result, platform = process.platform) {
  if (!result || (result.status === "skipped" && result.reason === "no-home")) return [];
  const lines = [];
  if (result.status === "written") {
    lines.push(`  lane launcher: written to ${result.path}`);
  } else if (result.status === "updated") {
    lines.push(`  lane launcher: updated ${result.path}`);
  } else if (result.status === "unchanged") {
    lines.push(`  lane launcher: unchanged at ${result.path}`);
  } else if (result.status === "skipped" && result.reason === "unmanaged") {
    lines.push(`  lane launcher: skipped ${result.path} (existing file is not managed by pstack)`);
  } else if (result.status === "failed") {
    lines.push(`  warning: could not install lane launcher at ${result.path}: ${result.detail}`);
    return lines;
  }

  if (result.path && !result.onPath && ["written", "updated", "unchanged"].includes(result.status)) {
    const dir = (platform === "win32" ? win32 : posix).dirname(result.path);
    if (platform === "win32") {
      lines.push(`  note: ${dir} is not on PATH. Add ${dir} to your user PATH.`);
    } else {
      lines.push(`  note: ${dir} is not on PATH. Add it with: export PATH="${dir}:$PATH"`);
    }
  }
  return lines;
}

export function ensureLaneLauncher(ctx, opts = {}) {
  const binDir = opts.binDir ?? (ctx?.home ? launcherBinDir(ctx) : null);
  if (!binDir) return null;
  if (ctx && typeof ctx === "object" && !opts.binDir) {
    if (handledContexts.has(ctx)) return null;
    handledContexts.add(ctx);
  }
  const platform = ctx?.platform ?? process.platform;
  const dest = join(binDir, platform === "win32" ? "lane.cmd" : "lane");
  const log = opts.log ?? console.log;
  let result;
  try {
    result = installLaneLauncher(ctx, opts);
  } catch (error) {
    result = { status: "failed", path: dest, onPath: false, detail: error.message };
  }
  for (const line of formatLauncherReport(result, platform)) {
    log(line);
  }
  return result;
}
