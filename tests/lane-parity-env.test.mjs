import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter as PATH_DELIMITER, join } from "node:path";

import { buildToolEnv } from "../tools/lane-parity/env.mjs";

const tempDirs = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "lp-env-reg-") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeExecutable(filePath, body = "#!/bin/sh\nexit 0\n") {
  writeFileSync(filePath, body, "utf8");
  chmodSync(filePath, 0o755);
  return filePath;
}

function makeRunDirs(root) {
  const runDirs = {
    config: join(root, "c"),
    state: join(root, "s"),
    cache: join(root, "k"),
    claude: join(root, "cl"),
    codex: join(root, "cx"),
    grok: join(root, "gr"),
    pi: join(root, "pi"),
    tmp: join(root, "t"),
    rexBin: join(root, "rb"),
    muxBin: join(root, "mb"),
  };
  for (const d of Object.values(runDirs)) {
    mkdirSync(d, { recursive: true });
  }
  return runDirs;
}

function findOnPath(envPath, name) {
  for (const dir of envPath.split(PATH_DELIMITER)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      const st = statSync(candidate);
      if (!st.isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

describe("lane-parity env.mjs regressions (#294)", () => {
  test("Part 1: explicit muxBin in a shared PATH dir with node keeps caller node first and resolves mux binary", () => {
    const root = makeTempDir("lp-294-p1-");
    const callerNodeDir = join(root, "caller-bin");
    const sharedPkgDir = join(root, "pkg-bin");
    mkdirSync(callerNodeDir, { recursive: true });
    mkdirSync(sharedPkgDir, { recursive: true });

    const callerNode = writeExecutable(join(callerNodeDir, "node"), "#!/bin/sh\necho caller-node\n");
    const callerTmux = writeExecutable(join(callerNodeDir, "tmux"), "#!/bin/sh\necho caller-tmux\n");
    writeExecutable(join(sharedPkgDir, "node"), "#!/bin/sh\necho broken-node\nexit 1\n");
    const pkgTmux = writeExecutable(join(sharedPkgDir, "tmux"), "#!/bin/sh\necho pkg-tmux\n");

    const runDirs = makeRunDirs(root);
    const env = buildToolEnv({
      runDirs,
      mux: "tmux",
      muxBin: pkgTmux,
      sourceEnv: {
        HOME: root,
        PATH: `${callerNodeDir}${PATH_DELIMITER}${sharedPkgDir}`,
      },
    });

    const entries = env.PATH.split(PATH_DELIMITER);
    expect(entries[0]).toBe(runDirs.muxBin);
    expect(entries.indexOf(callerNodeDir)).toBeLessThan(entries.indexOf(sharedPkgDir));

    const resolvedNode = findOnPath(env.PATH, "node");
    expect(resolvedNode).not.toBeNull();
    expect(realpathSync(resolvedNode)).toBe(realpathSync(callerNode));

    const resolvedTmux = findOnPath(env.PATH, "tmux");
    expect(resolvedTmux).not.toBeNull();
    expect(realpathSync(resolvedTmux)).toBe(realpathSync(pkgTmux));
    expect(realpathSync(resolvedTmux)).not.toBe(realpathSync(callerTmux));
  });

  test("Part 1: explicit muxBin outside PATH with sibling node is isolated in run bin dir without shadowing caller node", () => {
    const root = makeTempDir("lp-294-p1-ext-");
    const callerNodeDir = join(root, "caller-bin");
    const extraMuxDir = join(root, "extra-bin");
    mkdirSync(callerNodeDir, { recursive: true });
    mkdirSync(extraMuxDir, { recursive: true });

    const callerNode = writeExecutable(join(callerNodeDir, "node"), "#!/bin/sh\necho caller-node\n");
    writeExecutable(join(extraMuxDir, "node"), "#!/bin/sh\necho extra-node\nexit 1\n");
    const extraTmux = writeExecutable(join(extraMuxDir, "tmux"), "#!/bin/sh\necho extra-tmux\n");

    const runDirs = makeRunDirs(root);
    const env = buildToolEnv({
      runDirs,
      mux: "tmux",
      muxBin: extraTmux,
      sourceEnv: {
        HOME: root,
        PATH: callerNodeDir,
      },
    });

    const entries = env.PATH.split(PATH_DELIMITER);
    expect(entries[0]).toBe(runDirs.muxBin);
    expect(entries).not.toContain(extraMuxDir);

    const resolvedNode = findOnPath(env.PATH, "node");
    expect(resolvedNode).not.toBeNull();
    expect(realpathSync(resolvedNode)).toBe(realpathSync(callerNode));

    const resolvedTmux = findOnPath(env.PATH, "tmux");
    expect(resolvedTmux).not.toBeNull();
    expect(realpathSync(resolvedTmux)).toBe(realpathSync(extraTmux));
  });

  test("Part 2: built environment resolves exec to an executable shim inside the run directory", () => {
    for (const mux of ["rex", "tmux"]) {
      const root = makeTempDir(`lp-294-p2-${mux}-`);
      const runDirs = makeRunDirs(root);
      const env = buildToolEnv({
        runDirs,
        mux,
        sourceEnv: {
          HOME: root,
          PATH: "/usr/bin:/bin",
        },
        ...(mux === "rex"
          ? { rexServer: `unix://${join(root, "rex.sock")}`, rexSession: "s1", rexBlock: "b1" }
          : {}),
      });

      const resolvedExec = findOnPath(env.PATH, "exec");
      expect(resolvedExec).not.toBeNull();
      const expectedDir = mux === "rex" ? runDirs.rexBin : runDirs.muxBin;
      expect(resolvedExec).toBe(join(expectedDir, "exec"));
      expect(existsSync(resolvedExec)).toBe(true);

      const res = spawnSync(resolvedExec, ["/bin/sh", "-c", 'printf "%s" "$1"', "sh", "shim-ok"], {
        env,
        encoding: "utf8",
      });
      expect(res.status).toBe(0);
      expect(res.stdout).toBe("shim-ok");
    }
  });
});
