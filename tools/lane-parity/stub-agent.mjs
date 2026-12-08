#!/usr/bin/env node

import { createInterface } from "node:readline";

import { isMain } from "../plugin.mjs";

const VALID_STATES = new Set(["idle", "working", "blocked", "done", "error", "clear"]);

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

function parseArgs(argv) {
  let app = "stub-agent";
  const extra = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--agent" && argv[i + 1]) {
      app = argv[i + 1];
      i += 1;
    } else if (argv[i].startsWith("--agent=")) {
      app = argv[i].slice("--agent=".length);
    } else {
      extra.push(argv[i]);
    }
  }
  return { app, extra };
}

function runMain() {
  const { app, extra } = parseArgs(process.argv.slice(2));
  process.stdout.write(extra.length > 0 ? `stub-agent ready ${extra.join(" ")}\n` : "stub-agent ready\n");

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (rawLine) => {
    const line = rawLine.trim();
    if (line === "exit" || line === "quit") {
      rl.close();
      process.exit(0);
    }
    const exitMatch = line.match(/^exit\s+(-?\d+)$/);
    if (exitMatch) {
      rl.close();
      process.exit(Number(exitMatch[1]));
    }
    if (line.startsWith("state ")) {
      const rest = line.slice("state ".length).trim();
      const spaceIdx = rest.indexOf(" ");
      const stateName = spaceIdx === -1 ? rest : rest.slice(0, spaceIdx);
      const msg = spaceIdx === -1 ? undefined : rest.slice(spaceIdx + 1);
      process.stdout.write(formatProgramStatus({ state: stateName, app, msg }));
      return;
    }
    if (line === "waiting" || VALID_STATES.has(line)) {
      process.stdout.write(formatProgramStatus({ state: line, app }));
      return;
    }
    if (line.startsWith("echo ")) {
      process.stdout.write(`${line.slice("echo ".length)}\n`);
      return;
    }
    process.stdout.write(`recv: ${rawLine}\n`);
  });

  rl.on("close", () => {
    process.exit(0);
  });
}

if (isMain(import.meta.url)) {
  runMain();
}
