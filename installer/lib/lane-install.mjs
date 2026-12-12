import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { bundledPluginSource } from "./bundle.mjs";
import { which } from "./detect.mjs";

export function laneLauncherDest({ home, platform = process.platform }) {
  return home ? join(home, ".local", "bin", platform === "win32" ? "lane.cmd" : "lane") : null;
}

function ownership(path, windows) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return "absent";
  if (!stat.isFile() || stat.size > 65536) return "unmanaged";
  const [header, marker] = readFileSync(path, "utf8").split(/\r?\n/, 2);
  const managed = windows
    ? header === "@echo off" && marker === "rem pstack-lane-launcher"
    : header === "#!/bin/sh" && marker === "# pstack-lane-launcher";
  return managed ? "managed" : "unmanaged";
}

async function runInstaller({ filename, url }, tag, { env, platform }) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`installer download returned HTTP ${response.status}`);

  const dir = mkdtempSync(join(tmpdir(), "open-pstack-lane-"));
  try {
    const script = join(dir, filename);
    writeFileSync(script, await response.text());
    const windows = platform === "win32";
    const [bin, ...args] = windows
      ? ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-Version", tag]
      : ["sh", script, "--version", tag];
    // Windows PowerShell needs its own modules when Node launches it from PowerShell 7.
    const childEnv = windows
      ? Object.fromEntries(Object.entries(env).filter(([key]) => key.toLowerCase() !== "psmodulepath"))
      : env;
    const result = spawnSync(bin, args, { env: childEnv, encoding: "utf8", timeout: 120_000, windowsHide: true });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr.trim() || `installer exited with ${result.status ?? result.signal}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function ensureLaneInstallation(ctx, { log = console.log } = {}) {
  const dest = laneLauncherDest(ctx);
  if (!dest) return "skipped";
  const { env, platform } = ctx;
  const windows = platform === "win32";
  const unmanaged = (path) => {
    log(`  lane: kept unmanaged launcher at ${path}`);
    return "skipped";
  };
  let installer;
  try {
    const release = join(bundledPluginSource(), "skills", "lane", "release.mjs");
    const { laneTag, installedLaneTag, laneInstaller } = await import(pathToFileURL(release).href);
    installer = laneInstaller(platform);

    const onPath = which("lane", ctx);
    const owner = ownership(dest, windows);
    if (owner === "unmanaged") return unmanaged(dest);
    const executable = onPath ?? (owner === "managed" ? dest : null);
    const tag = executable && installedLaneTag(executable, env);
    if (tag !== laneTag) {
      if (onPath && relative(resolve(onPath), dest) !== "") return unmanaged(onPath);
      await runInstaller(installer, laneTag, ctx);
      if (installedLaneTag(dest, env) !== laneTag) throw new Error(`expected lane ${laneTag} at ${dest}`);
      log(`  lane ${laneTag}: installed at ${dest}`);
    } else {
      log(`  lane ${laneTag}: already installed at ${executable}`);
    }
    if (!onPath && !which("lane", ctx)) log(`  Add ${dirname(dest)} to PATH to run lane.`);
    return tag === laneTag ? "current" : "installed";
  } catch (error) {
    const hint = installer ? ` Run by hand: ${installer.command}` : "";
    log(`  warning: lane installation failed (${error.message}).${hint}`);
    return "failed";
  }
}
