import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";

export const laneTag = readFileSync(new URL("./release-tag", import.meta.url), "utf8").trim();

export function laneInstaller(platform = process.platform) {
  const windows = platform === "win32";
  const filename = windows ? "install.ps1" : "install.sh";
  const url = `https://raw.githubusercontent.com/kong109/lane/refs/tags/${laneTag}/${filename}`;
  const command = windows
    ? `powershell.exe -NoProfile -Command "& ([scriptblock]::Create((Invoke-WebRequest -UseBasicParsing -ErrorAction Stop '${url}').Content)) -Version ${laneTag}"`
    : `curl -fsSL '${url}' | sh -s -- --version ${laneTag}`;
  return { filename, url, command };
}

function queryLane(executable, option, env) {
  const options = { env, encoding: "utf8", timeout: 10_000, windowsHide: true };
  if (process.platform === "win32" && (executable === "lane" || /\.(bat|cmd)$/i.test(executable))) {
    // Expand the path once so CMD does not interpret spaces or % in it as syntax.
    return spawnSync(env.ComSpec ?? "cmd.exe", ["/d", "/v:off", "/s", "/c", `""%PSTACK_LANE_EXECUTABLE%" ${option}"`], {
      ...options,
      env: { ...env, NoDefaultCurrentDirectoryInExePath: "1", PSTACK_LANE_EXECUTABLE: executable },
      windowsVerbatimArguments: true,
    });
  }
  return spawnSync(executable, [option], options);
}

export function installedLaneVersion(executable = "lane", env = process.env) {
  const result = queryLane(executable, "--version", env);
  const version = result.status === 0 && /^lane v?([0-9]+\.[0-9]+\.[0-9]+)([-+][^\s]+)? \(([^\r\n]+)\)$/.exec(result.stdout.trim());
  return version ? { tag: version[2] ? null : `v${version[1]}`, entry: version[3] } : null;
}

export function bundledLaneSkill(entry) {
  return entry && isAbsolute(entry) && /[\\/]skills[\\/]lane[\\/]scripts[\\/]lane\.mjs$/.test(entry)
    ? dirname(dirname(entry))
    : null;
}

export function olderThanPin(tag) {
  const actual = tag.slice(1).split(".").map(Number);
  const pinned = laneTag.slice(1).split(".").map(Number);
  const mismatch = actual.findIndex((part, index) => part !== pinned[index]);
  return mismatch !== -1 && actual[mismatch] < pinned[mismatch];
}

let laneApi;

export async function loadLaneApi({ cli = false } = {}) {
  if (laneApi) return laneApi;
  const fail = (message) => {
    const text = `${message} Install lane with: ${laneInstaller().command}`;
    if (!cli) throw new Error(text);
    console.error(text);
    process.exit(1);
  };

  const installed = installedLaneVersion();
  const bundled = bundledLaneSkill(installed?.entry);
  if (!installed?.tag && !bundled) fail("lane is missing from PATH or did not report its version.");
  if (installed?.tag && olderThanPin(installed.tag)) fail(`lane ${installed.tag} is too old. This plugin requires ${laneTag} or later.`);

  const result = queryLane("lane", "--api-path", process.env);
  const path = result.status === 0 ? result.stdout.trim() : "";
  if (!isAbsolute(path)) fail(bundled ? "lane on PATH is the old copy bundled with pstack." : "lane did not report an absolute API path.");

  let api;
  try {
    api = await import(pathToFileURL(path).href);
  } catch {
    fail("Could not load the installed lane API.");
  }
  if (api.apiVersion !== 1) fail("The installed lane API is incompatible. This plugin requires API version 1.");
  laneApi = api;
  return api;
}
