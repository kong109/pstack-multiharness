#!/usr/bin/env node

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";

import { isMain } from "../plugin.mjs";

const VALID_STATES = new Set(["idle", "working", "blocked", "done", "error", "clear"]);
const VALID_MODES = new Set(["agent", "agent-exitable", "print", "exit", "marker", "auto-name", "editor"]);

export function formatProgramStatus({ state, app = "stub-agent", kind, msg }) {
  const mapped = state === "waiting" ? "blocked" : state;
  if (!VALID_STATES.has(mapped)) {
    throw new Error(`unsupported program status state "${state}"`);
  }
  const parts = [`state=${mapped}`, `app=${app}`];
  if (kind) parts.push(`kind=${kind}`);
  if (msg !== undefined && msg !== "") {
    parts.push(`msg=${Buffer.from(String(msg), "utf8").toString("base64")}`);
  }
  return `\x1b]7501;${parts.join(":")}\x1b\\`;
}

export function validateMarkerPath(relPath) {
  if (typeof relPath !== "string" || relPath.length === 0) {
    throw new Error("marker path must be a non-empty relative path");
  }
  if (relPath.includes("\0") || relPath.includes("\\")) {
    throw new Error(`unsafe marker path "${relPath}"`);
  }
  if (isAbsolute(relPath) || relPath.startsWith("/") || relPath.startsWith("~") || /^[A-Za-z]:/.test(relPath)) {
    throw new Error(`marker path must be relative: "${relPath}"`);
  }
  const segments = relPath.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.startsWith(".")) {
      throw new Error(`unsafe marker path segment "${seg}" in "${relPath}"`);
    }
  }
  const cwd = resolve(process.cwd());
  const target = resolve(cwd, relPath);
  if (target === cwd || !target.startsWith(`${cwd}${sep}`)) {
    throw new Error(`marker path escapes working directory: "${relPath}"`);
  }
  return target;
}

function parseArgs(argv) {
  let mode = null;
  let app = "stub-agent";
  let printText = null;
  let exitCode = null;
  let markerPath = null;
  let text = null;
  let name = null;
  const extra = [];

  const takeValue = (flag, i) => {
    const val = argv[i + 1];
    if (val === undefined) {
      throw new Error(`option "${flag}" requires a value`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      extra.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "--mode") {
      mode = takeValue(arg, i);
      i += 1;
    } else if (arg.startsWith("--mode=")) {
      mode = arg.slice("--mode=".length);
    } else if (arg === "--agent") {
      app = takeValue(arg, i);
      i += 1;
    } else if (arg.startsWith("--agent=")) {
      app = arg.slice("--agent=".length);
    } else if (arg === "--print") {
      printText = takeValue(arg, i);
      i += 1;
    } else if (arg.startsWith("--print=")) {
      printText = arg.slice("--print=".length);
    } else if (arg === "--exit") {
      const raw = takeValue(arg, i);
      if (!/^-?\d+$/.test(raw)) throw new Error(`invalid integer for --exit: "${raw}"`);
      exitCode = Number(raw);
      i += 1;
    } else if (arg.startsWith("--exit=")) {
      const raw = arg.slice("--exit=".length);
      if (!/^-?\d+$/.test(raw)) throw new Error(`invalid integer for --exit: "${raw}"`);
      exitCode = Number(raw);
    } else if (arg === "--marker") {
      markerPath = takeValue(arg, i);
      i += 1;
    } else if (arg.startsWith("--marker=")) {
      markerPath = arg.slice("--marker=".length);
    } else if (arg === "--text") {
      text = takeValue(arg, i);
      i += 1;
    } else if (arg.startsWith("--text=")) {
      text = arg.slice("--text=".length);
    } else if (arg === "--name") {
      name = takeValue(arg, i);
      i += 1;
    } else if (arg.startsWith("--name=")) {
      name = arg.slice("--name=".length);
    } else if (arg === "--no-daemon") {
      // Accepted and ignored so Codex launch_flags stay a no-op on the stub.
    } else {
      extra.push(arg);
    }
  }

  if (mode !== null && !VALID_MODES.has(mode)) {
    throw new Error(`unsupported --mode "${mode}"`);
  }

  const effectiveMode =
    mode ??
    (markerPath !== null
      ? "marker"
      : printText !== null
        ? "print"
        : exitCode !== null
          ? "exit"
          : "agent");

  return { mode: effectiveMode, app, printText, exitCode, markerPath, text, name, extra };
}

function handleAgentLine(rawLine, { app, allowExit, onExit }) {
  const cleaned = rawLine
    .replace(/\x1b\[200~/g, "")
    .replace(/\x1b\[201~/g, "")
    .replace(/[\x00-\x1f\x7f]/g, "");
  const line = cleaned.trim();
  if (allowExit) {
    if (line === "exit" || line === "quit") {
      onExit(0);
      return;
    }
    const exitMatch = line.match(/^exit\s+(-?\d+)$/);
    if (exitMatch) {
      onExit(Number(exitMatch[1]));
      return;
    }
  }
  if (line.startsWith("state ")) {
    const rest = line.slice("state ".length).trim();
    const spaceIdx = rest.indexOf(" ");
    const stateName = spaceIdx === -1 ? rest : rest.slice(0, spaceIdx);
    if (stateName === "waiting" || VALID_STATES.has(stateName)) {
      const msg = spaceIdx === -1 ? undefined : rest.slice(spaceIdx + 1);
      process.stdout.write(formatProgramStatus({ state: stateName, app, msg }));
      return;
    }
  }
  if (line === "waiting" || VALID_STATES.has(line)) {
    process.stdout.write(formatProgramStatus({ state: line, app }));
    return;
  }
  if (line.startsWith("echo ")) {
    process.stdout.write(`${line.slice("echo ".length)}\n`);
    return;
  }
  process.stdout.write(`recv: ${cleaned}\n`);
}

function runAgentMode(app, extra, { allowExit = false } = {}) {
  if (!allowExit) {
    process.on("SIGINT", () => {});
    process.on("SIGQUIT", () => {});
    process.on("SIGTSTP", () => {});
    process.on("SIGTERM", () => process.exit(0));
    process.on("SIGHUP", () => process.exit(0));
  }

  process.stdout.write(extra.length > 0 ? `stub-agent ready ${extra.join(" ")}\n` : "stub-agent ready\n");

  if (!allowExit && process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
    try {
      process.stdin.setRawMode(true);
    } catch {
    }
    const keepalive = setInterval(() => {}, 60_000);
    process.stdin.setEncoding("utf8");
    let buffer = "";
    let prevWasCR = false;
    process.stdin.on("data", (chunk) => {
      for (let i = 0; i < chunk.length; i += 1) {
        const ch = chunk[i];
        if (ch === "\r") {
          handleAgentLine(buffer, { app, allowExit: false, onExit: () => {} });
          buffer = "";
          prevWasCR = true;
          continue;
        }
        if (ch === "\n") {
          if (!prevWasCR) {
            handleAgentLine(buffer, { app, allowExit: false, onExit: () => {} });
            buffer = "";
          }
          prevWasCR = false;
          continue;
        }
        prevWasCR = false;
        const code = ch.charCodeAt(0);
        if (code === 0x03 || code === 0x04 || code === 0x1a || code === 0x1c) {
          continue;
        }
        buffer += ch;
      }
    });
    process.stdin.on("end", () => {
      if (buffer.length > 0) {
        handleAgentLine(buffer, { app, allowExit: false, onExit: () => {} });
        buffer = "";
      }
    });
    process.stdin.resume();
    void keepalive;
    return;
  }

  const keepalive = allowExit ? null : setInterval(() => {}, 60_000);
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let exiting = false;
  rl.on("line", (rawLine) => {
    handleAgentLine(rawLine, {
      app,
      allowExit,
      onExit: (code) => {
        exiting = true;
        if (keepalive) clearInterval(keepalive);
        rl.close();
        process.exit(code);
      },
    });
  });

  rl.on("close", () => {
    if (allowExit && !exiting) {
      process.exit(0);
    }
  });
}

function runMain() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(2);
  }

  if (opts.mode === "agent" || opts.mode === "agent-exitable") {
    runAgentMode(opts.app, opts.extra, { allowExit: opts.mode === "agent-exitable" });
    return;
  }

  if (opts.mode === "auto-name") {
    try {
      readFileSync(0, "utf8");
    } catch {
    }
    process.stdout.write(`${opts.name ?? "auto-branch"}\n`);
    process.exit(opts.exitCode ?? 0);
  }

  if (opts.mode === "editor") {
    const targetFile = opts.extra[opts.extra.length - 1];
    if (!targetFile) {
      process.stderr.write("Error: --mode editor requires a target file path argument\n");
      process.exit(2);
    }
    writeFileSync(targetFile, opts.text ?? "parity prompt\n", "utf8");
    process.exit(opts.exitCode ?? 0);
  }

  if (opts.markerPath !== null) {
    let target;
    try {
      target = validateMarkerPath(opts.markerPath);
    } catch (err) {
      process.stderr.write(`Error: ${err.message}\n`);
      process.exit(2);
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, opts.text ?? "ok\n", "utf8");
  }

  if (opts.printText !== null) {
    process.stdout.write(`${opts.printText}\n`);
  }

  process.exit(opts.exitCode ?? 0);
}

if (isMain(import.meta.url)) {
  runMain();
}
