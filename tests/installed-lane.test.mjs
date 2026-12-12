import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const skills = new URL("../plugins/pstack/skills/", import.meta.url);
const pin = readFileSync(new URL("lane/release-tag", skills), "utf8").trim();
const windows = process.platform === "win32";
const node = Bun.which("node");
const consumers = [
  ["poteto-mode/scripts/pane-agent.mjs", "list"],
  ["pstack-verify-agents/scripts/verify-agents.mjs", "plan"],
];

function tryConsumers({ tag = pin, apiVersion = 1, missing = false, cwdOnly = false, bundled = false, hasApi = !bundled } = {}, check) {
  const home = mkdtempSync(join(tmpdir(), "pstack lane fixture-"));
  try {
    if (!missing) {
      const api = join(home, "api modules.mjs");
      writeFileSync(api, `export const apiVersion = ${apiVersion};\n`);
      const entry = bundled ? join(home, "skills", "lane", "scripts", "lane.mjs") : "fixture.mjs";
      const versionLine = `lane ${tag.slice(1)} (${entry})`;
      const printApi = hasApi ? `if "%~1"=="--api-path" echo ${api}\r\n` : "";
      const launcher = windows
        ? `@echo off\r\nif "%~1"=="--version" echo ${versionLine}\r\n${printApi}`
        : `#!/bin/sh\ncase "$1" in\n  --version) printf '%s\\n' '${versionLine}';;\n  --api-path) printf '%s\\n' "$PSTACK_FIXTURE_API";;\nesac\n`;
      writeFileSync(join(home, windows ? "lane.cmd" : "lane"), launcher, { mode: 0o755 });
    }
    for (const [script, command] of consumers) {
      check(spawnSync(node, [fileURLToPath(new URL(script, skills)), command], {
        cwd: home,
        env: {
          HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
          PATH: cwdOnly ? join(home, "empty") : home,
          PSTACK_PANES_DIR: join(home, "panes"), PSTACK_FIXTURE_API: hasApi ? join(home, "api modules.mjs") : "",
        },
        encoding: "utf8",
      }));
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("both entry points start with the pinned lane API and an API path containing spaces", () => {
  tryConsumers({}, ({ status, stdout, stderr }) => {
    expect({ status, stderr, stdout: JSON.parse(stdout) }).toEqual({ status: 0, stderr: "", stdout: [] });
  });
});

test("both entry points accept a newer lane with the supported API version", () => {
  tryConsumers({ tag: "v10.0.0" }, ({ status, stderr }) => {
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
  });
});

for (const [scenario, fixture, message] of [
  ["missing", { missing: true }, "missing from PATH"],
  ["only in the current directory", { cwdOnly: true }, "missing from PATH"],
  ["too old", { tag: "v0.0.0" }, "too old"],
  ["too old at a bundled path", { tag: "v0.0.0", bundled: true, hasApi: true }, "too old"],
  ["incompatible", { apiVersion: 2 }, "requires API version 1"],
  ["the old bundled copy", { tag: "v0.9.181", bundled: true }, "the old copy bundled with pstack"],
]) {
  test(`both entry points give one pinned install command when lane is ${scenario}`, () => {
    tryConsumers(fixture, ({ status, stdout, stderr }) => {
      expect(status).toBe(1);
      expect(stdout).toBe("");
      expect(stderr.trim().split(/\r?\n/)).toHaveLength(1);
      expect(stderr).toContain(message);
      expect(stderr).toContain("Install lane with:");
      expect(stderr).toContain(`/refs/tags/${pin}/install.${windows ? "ps1" : "sh"}`);
      expect(stderr).toContain(`${windows ? "-Version" : "--version"} ${pin}`);
    });
  });
}

test("the screen classifier tool starts without lane on PATH", () => {
  const home = mkdtempSync(join(tmpdir(), "pstack-classifier-"));
  try {
    const entry = fileURLToPath(new URL("../tools/eval-screen-classifier.mjs", import.meta.url));
    const result = spawnSync(node, [entry], {
      cwd: home,
      env: { HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot, PATH: home },
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe("Set TYPESAFE_API_KEY, and leave PSTACK_SCREEN_CLASSIFIER unset or not off.");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
