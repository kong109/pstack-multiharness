#!/usr/bin/env bun

import { isMain } from "./plugin.mjs";
import { ParityLeakError } from "./lane-parity/compare.mjs";
import { ParityRefusalError } from "./lane-parity/policy.mjs";
import {
  MAX_TOOL_TIMEOUT_MS,
  ParityTimeoutError,
  resolveToolTimeoutMs,
  runParity,
} from "./lane-parity/runner.mjs";

export { ParityTimeoutError, runParity };

export const USAGE = `Usage: tools/lane-parity.mjs [options]

Options:
  --prefix <text>           Prefix for run handles, branches, and sessions
  --host <name>             Run {host} parity cases against a configured remote host
  --mux <id>                Run lane through a chosen multiplexer driver (rex, tuios, herdr, tmux)
  --workrex <path>          Absolute path to the workrex binary (refuses wrapper scripts)
  --only <workrex|lane>     Run only workrex or only lane
  --write-baseline <file>   Write normalized workrex (or lane with --only lane) results to JSON
  --baseline <file>         Compare lane against a saved baseline JSON
  --strict                  Exit non-zero if any case reports missing
  --cases <path>            Directory or .mjs file of parity cases
  --filter <pattern>        Run only cases whose name or command contains pattern
  --tool-timeout-ms <ms>    Per-tool timeout in ms (default: 30000 local, 90000 --host, 120000 --host --mux herdr; max 600000)
  -h, --help                Show this help
`;

function parseCliTimeoutMs(raw) {
  if (typeof raw !== "string" || !/^[0-9]+$/.test(raw)) {
    throw new ParityRefusalError(
      "invalid-timeout",
      `option "--tool-timeout-ms" must be a positive integer between 1 and ${MAX_TOOL_TIMEOUT_MS}, got "${raw}"`,
    );
  }
  return resolveToolTimeoutMs({ toolTimeoutMs: Number(raw) });
}

export function parseCliArgs(argv) {
  const opts = {
    prefix: undefined,
    host: undefined,
    mux: undefined,
    workrexPath: undefined,
    only: undefined,
    writeBaseline: undefined,
    baseline: undefined,
    strict: false,
    casesPath: undefined,
    filter: undefined,
    toolTimeoutMs: undefined,
    help: false,
  };

  const valueFlags = new Map([
    ["--prefix", "prefix"],
    ["--host", "host"],
    ["--mux", "mux"],
    ["--workrex", "workrexPath"],
    ["--only", "only"],
    ["--write-baseline", "writeBaseline"],
    ["--baseline", "baseline"],
    ["--cases", "casesPath"],
    ["--filter", "filter"],
    ["--tool-timeout-ms", "toolTimeoutMs"],
  ]);

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      continue;
    }
    if (arg === "--strict") {
      opts.strict = true;
      continue;
    }

    const eqIdx = arg.indexOf("=");
    if (eqIdx !== -1) {
      const flag = arg.slice(0, eqIdx);
      const val = arg.slice(eqIdx + 1);
      const field = valueFlags.get(flag);
      if (!field) {
        throw new ParityRefusalError("unknown-flag", `unknown option "${flag}"`);
      }
      if (!val) {
        throw new ParityRefusalError("missing-flag-value", `option "${flag}" requires a value`);
      }
      opts[field] = field === "toolTimeoutMs" ? parseCliTimeoutMs(val) : val;
      continue;
    }

    const field = valueFlags.get(arg);
    if (field) {
      const val = argv[i + 1];
      const isNegativeNumber = field === "toolTimeoutMs" && typeof val === "string" && /^-\d/.test(val);
      if (!val || (val.startsWith("-") && !isNegativeNumber)) {
        throw new ParityRefusalError("missing-flag-value", `option "${arg}" requires a value`);
      }
      opts[field] = field === "toolTimeoutMs" ? parseCliTimeoutMs(val) : val;
      i += 1;
      continue;
    }

    throw new ParityRefusalError("unknown-flag", `unknown argument "${arg}"`);
  }

  return opts;
}

async function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n\n${USAGE}`);
    process.exit(2);
  }

  if (opts.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }

  try {
    const result = await runParity({
      ...opts,
      onLine: (line) => process.stdout.write(`${line}\n`),
    });
    process.exit(result.exitCode);
  } catch (err) {
    if (err instanceof ParityRefusalError || err instanceof ParityLeakError || err instanceof ParityTimeoutError) {
      process.stderr.write(`Error: ${err.message}\n`);
      process.exit(2);
    }
    process.stderr.write(`Error: ${err?.message ?? String(err)}\n`);
    process.exit(1);
  }
}

if (isMain(import.meta.url)) {
  await main();
}
