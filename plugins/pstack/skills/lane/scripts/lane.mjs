#!/usr/bin/env node

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { main } from "./lib/cli.mjs";
import { defaultContext } from "./lib/context.mjs";

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

export function runLauncher(
  argv = process.argv.slice(2),
  ctx = defaultContext(),
  { run = main, proc = process } = {},
) {
  let settled = false;
  let reported = false;
  const reportUnsettled = () => {
    if (settled || reported) return;
    reported = true;
    try {
      proc.stderr?.write("Error: lane command did not settle before process exit\n");
    } catch {}
    if (!proc.exitCode || proc.exitCode === 0) {
      proc.exitCode = 1;
    }
  };

  proc.once?.("beforeExit", reportUnsettled);
  proc.once?.("exit", reportUnsettled);

  const cleanup = () => {
    proc.off?.("beforeExit", reportUnsettled);
    proc.off?.("exit", reportUnsettled);
  };

  return Promise.resolve()
    .then(() => run(argv, ctx))
    .then(
      (code) => {
        settled = true;
        cleanup();
        proc.exitCode = code;
        return code;
      },
      (err) => {
        settled = true;
        cleanup();
        throw err;
      },
    );
}

if (isMainModule()) {
  runLauncher(process.argv.slice(2), defaultContext());
}
