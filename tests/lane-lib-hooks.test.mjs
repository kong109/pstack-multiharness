import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, realpathSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

import { defaultContext, shellArgvFor } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { EXIT, LaneError } from "../plugins/pstack/skills/lane/scripts/lib/errors.mjs";
import {
  FILE_OPERATION_KIND,
  resolveFileOperations,
  sendFiles,
  symlinkClaudeLocalMd,
  syncFiles,
  TRANSFER_LIMIT,
} from "../plugins/pstack/skills/lane/scripts/lib/files.mjs";
import { runHooks } from "../plugins/pstack/skills/lane/scripts/lib/hooks.mjs";

/** @type {string[]} */
const tempDirs = [];

async function makeTempDir(prefix = "lane-hooks-test-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function makeLocalIo(cwd, env) {
  const ctx = defaultContext(env ? { cwd, env } : { cwd });
  return ctx.local;
}

function cleanHookBaseEnv() {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string" && !k.startsWith("WORKREX_") && !k.startsWith("LANE_")) {
      out[k] = v;
    }
  }
  return out;
}

function makeSpyHostIo(os = "linux") {
  const driver = createTestDriver();
  /** @type {Array<{ argv: string[], opts: Record<string, unknown> }>} */
  const execCalls = [];
  /** @type {Array<{ localPath: string, hostPath: string }>} */
  const putCalls = [];

  /** @type {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io} */
  const io = {
    os,
    async exec(argv, opts = {}) {
      execCalls.push({ argv: [...argv], opts: { ...opts } });
      return driver.exec("remote-test", argv, opts);
    },
    async put(localPath, hostPath) {
      putCalls.push({ localPath, hostPath });
      return driver.put("remote-test", localPath, hostPath);
    },
    async read(hostPath) {
      try {
        return await readFile(hostPath, "utf8");
      } catch (err) {
        if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
          return null;
        }
        throw err;
      }
    },
    shellArgv(text) {
      return shellArgvFor(os, text);
    },
  };

  return { io, execCalls, putCalls };
}

async function initGitRepo(io, dir) {
  const res = await io.exec(["git", "init", "-q"], { cwd: dir });
  if (res.code !== 0) {
    throw new Error(`git init failed: ${res.stderr}`);
  }
}

/**
 * @param {() => Promise<unknown>} fn
 * @returns {Promise<LaneError>}
 */
async function expectLaneError(fn) {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(LaneError);
    expect(err.kind).toBe("error");
    expect(EXIT[err.kind]).toBe(1);
    return err;
  }
  throw new Error("Expected LaneError to be thrown, but promise resolved");
}

describe("runHooks", () => {
  test("empty hooks array is a no-op and makes no exec calls", async () => {
    const dir = await makeTempDir();
    const { io, execCalls } = makeSpyHostIo("linux");

    await runHooks(io, {
      hooks: [],
      vars: {
        kind: "post_create",
        handle: "feat-empty",
        worktreePath: dir,
        projectRoot: dir,
        configDir: dir,
      },
      cwd: dir,
      shell: null,
      remote: false,
    });

    expect(execCalls).toEqual([]);
  });

  test("runs hooks sequentially and stops on the first failure", async () => {
    const dir = await makeTempDir();
    const logPath = join(dir, "order.log");
    const io = makeLocalIo(dir);

    const err = await expectLaneError(() =>
      runHooks(io, {
        hooks: [
          `printf 'step-1\\n' >> '${logPath}'`,
          `printf 'step-2\\n' >> '${logPath}'; echo "boom details" >&2; exit 42`,
          `printf 'step-3\\n' >> '${logPath}'`,
        ],
        vars: {
          kind: "post_create",
          handle: "seq-test",
          worktreePath: dir,
          projectRoot: dir,
          configDir: dir,
        },
        cwd: dir,
        shell: null,
        remote: false,
      }),
    );

    expect(await readFile(logPath, "utf8")).toBe("step-1\nstep-2\n");
    expect(err.message).toContain("42");
    expect(err.message).toContain("bash");
    expect(err.message).toContain("exit 42");
    expect(err.message).toContain("boom details");
  });

  test("includes stdout from a failing hook when stderr is empty", async () => {
    const dir = await makeTempDir();
    const io = makeLocalIo(dir);

    const err = await expectLaneError(() =>
      runHooks(io, {
        hooks: ["printf '%s%s\\n' 'STDOUT_' 'DYNAMIC_REASON'; exit 1"],
        vars: {
          kind: "pre_merge",
          handle: "stdout-fail",
          branchName: "feat/stdout",
          targetBranch: "main",
          worktreePath: dir,
          projectRoot: dir,
        },
        cwd: dir,
        shell: null,
        remote: false,
      }),
    );

    expect(err.message).toContain("STDOUT_DYNAMIC_REASON");
    expect(err.message).toContain("exit code 1");
  });

  test("sets exact LANE_* env vars for post_create, pre_merge, and pre_remove without WORKREX_*", async () => {
    const base = await makeTempDir();
    const realRoot = join(base, "real-root");
    const realWt = join(base, "real-wt");
    const realCfg = join(realWt, "app");
    const linkRoot = join(base, "link-root");
    const linkWt = join(base, "link-wt");
    await mkdir(realRoot, { recursive: true });
    await mkdir(realCfg, { recursive: true });
    await symlink(realRoot, linkRoot);
    await symlink(realWt, linkWt);

    const io = makeLocalIo(base, cleanHookBaseEnv());
    const dumpScript =
      'node -e \'const out={}; for (const [k,v] of Object.entries(process.env)) { if (k.startsWith("LANE_") || k.startsWith("WORKREX_")) out[k]=v; } require("node:fs").writeFileSync(process.argv[1], JSON.stringify(out));\'';

    const postOut = join(base, "post.json");
    await runHooks(io, {
      hooks: [`${dumpScript} '${postOut}'`],
      vars: {
        kind: "post_create",
        handle: "alpha",
        worktreePath: linkWt,
        projectRoot: linkRoot,
        configDir: join(linkWt, "app"),
      },
      cwd: realCfg,
      shell: null,
      remote: false,
    });
    expect(JSON.parse(await readFile(postOut, "utf8"))).toEqual({
      LANE_HANDLE: "alpha",
      LANE_WORKTREE_PATH: realpathSync(realWt),
      LANE_PROJECT_ROOT: realpathSync(realRoot),
      LANE_CONFIG_DIR: realpathSync(realCfg),
    });

    const mergeOut = join(base, "merge.json");
    await runHooks(io, {
      hooks: [`${dumpScript} '${mergeOut}'`],
      vars: {
        kind: "pre_merge",
        handle: "beta",
        branchName: "feat/beta",
        targetBranch: "main",
        worktreePath: linkWt,
        projectRoot: linkRoot,
      },
      cwd: realWt,
      shell: null,
      remote: false,
    });
    expect(JSON.parse(await readFile(mergeOut, "utf8"))).toEqual({
      LANE_HANDLE: "beta",
      LANE_BRANCH_NAME: "feat/beta",
      LANE_TARGET_BRANCH: "main",
      LANE_WORKTREE_PATH: realpathSync(realWt),
      LANE_PROJECT_ROOT: realpathSync(realRoot),
    });

    const removeOut = join(base, "remove.json");
    await runHooks(io, {
      hooks: [`${dumpScript} '${removeOut}'`],
      vars: {
        kind: "pre_remove",
        handle: "gamma",
        worktreePath: join(base, "missing-wt"),
        projectRoot: linkRoot,
      },
      cwd: base,
      shell: null,
      remote: false,
    });
    expect(JSON.parse(await readFile(removeOut, "utf8"))).toEqual({
      LANE_HANDLE: "gamma",
      LANE_WORKTREE_PATH: join(base, "missing-wt"),
      LANE_PROJECT_ROOT: realpathSync(realRoot),
    });
  });

  test("passes remote path fields through without local realpath canonicalization", async () => {
    const base = await makeTempDir();
    const realDir = join(base, "real");
    const linkDir = join(base, "link");
    await mkdir(realDir, { recursive: true });
    await symlink(realDir, linkDir);

    const { io, execCalls } = makeSpyHostIo("linux");
    await runHooks(io, {
      hooks: ["true"],
      vars: {
        kind: "post_create",
        handle: "remote-lane",
        worktreePath: linkDir,
        projectRoot: "/remote/project/root",
        configDir: "/remote/worktree/sub",
      },
      cwd: base,
      shell: null,
      remote: true,
    });

    expect(execCalls.length).toBe(1);
    expect(execCalls[0].opts.env).toEqual({
      LANE_HANDLE: "remote-lane",
      LANE_WORKTREE_PATH: linkDir,
      LANE_PROJECT_ROOT: "/remote/project/root",
      LANE_CONFIG_DIR: "/remote/worktree/sub",
    });
  });

  test("passes shell metacharacters and spaces via env without splicing into hook text", async () => {
    const dir = await makeTempDir();
    const outPath = join(dir, "captured.txt");
    const markerPath = join(dir, "should-not-exist");
    const io = makeLocalIo(dir);
    const trickyHandle = `foo; touch '${markerPath}'; echo "a 'b' $HOME $(uname)"`;

    await runHooks(io, {
      hooks: [`printf '%s' "$LANE_HANDLE" > '${outPath}'`],
      vars: {
        kind: "pre_remove",
        handle: trickyHandle,
        worktreePath: dir,
        projectRoot: dir,
      },
      cwd: dir,
      shell: null,
      remote: false,
    });

    expect(await readFile(outPath, "utf8")).toBe(trickyHandle);
    expect(existsSync(markerPath)).toBe(false);
  });

  test("uses bash -c by default on POSIX and supports bash-only syntax", async () => {
    const dir = await makeTempDir();
    const outPath = join(dir, "bash.txt");
    const { io, execCalls } = makeSpyHostIo("linux");

    await runHooks(io, {
      hooks: [`arr=(one two); [[ \${arr[1]} == two ]] && printf '%s' "\${arr[1]}" > '${outPath}'`],
      vars: {
        kind: "pre_remove",
        handle: "bash-check",
        worktreePath: dir,
        projectRoot: dir,
      },
      cwd: dir,
      shell: null,
      remote: false,
    });

    expect(execCalls.length).toBe(1);
    expect(execCalls[0].argv.slice(0, 2)).toEqual(["bash", "-c"]);
    expect(await readFile(outPath, "utf8")).toBe("two");
  });

  test("uses io.shellArgv(text) by default when io.os is windows", async () => {
    /** @type {string[][]} */
    const recorded = [];
    /** @type {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io} */
    const winIo = {
      os: "windows",
      async exec(argv) {
        recorded.push(argv);
        return { code: 0, stdout: "", stderr: "" };
      },
      async put() {},
      async read() {
        return null;
      },
      shellArgv(text) {
        return ["powershell.exe", "-NoProfile", "-Command", text];
      },
    };

    await runHooks(winIo, {
      hooks: ["Write-Output ok"],
      vars: {
        kind: "pre_remove",
        handle: "win-lane",
        worktreePath: "C:\\work\\wt",
        projectRoot: "C:\\work\\repo",
      },
      cwd: "C:\\work\\wt",
      shell: null,
      remote: false,
    });

    expect(recorded).toEqual([["powershell.exe", "-NoProfile", "-Command", "Write-Output ok"]]);
  });

  test("appends hook text as the final argument for custom multi-arg hook_shell", async () => {
    const dir = await makeTempDir();
    const outPath = join(dir, "argv.txt");
    const io = makeLocalIo(dir);

    await runHooks(io, {
      hooks: ["the hook text"],
      vars: {
        kind: "pre_remove",
        handle: "custom-shell",
        worktreePath: dir,
        projectRoot: dir,
      },
      cwd: dir,
      shell: [
        "/bin/sh",
        "-c",
        `printf '%s\\n%s\\n' "$0" "$1" > '${outPath}'`,
        "--configured-arg",
      ],
      remote: false,
    });

    expect(await readFile(outPath, "utf8")).toBe("--configured-arg\nthe hook text\n");
  });

  test("drops absolute hook_shell on remote hosts (POSIX and Windows) and keeps relative shell", async () => {
    /** @type {string[][]} */
    const posixRecorded = [];
    /** @type {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io} */
    const posixIo = {
      os: "linux",
      async exec(argv) {
        posixRecorded.push(argv);
        return { code: 0, stdout: "", stderr: "" };
      },
      async put() {},
      async read() {
        return null;
      },
      shellArgv(text) {
        return ["sh", "-c", text];
      },
    };

    /** @type {string[][]} */
    const winRecorded = [];
    /** @type {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io} */
    const winIo = {
      os: "windows",
      async exec(argv) {
        winRecorded.push(argv);
        return { code: 0, stdout: "", stderr: "" };
      },
      async put() {},
      async read() {
        return null;
      },
      shellArgv(text) {
        return ["powershell.exe", "-NoProfile", "-Command", text];
      },
    };

    const vars = {
      kind: "pre_remove",
      handle: "rem",
      worktreePath: "/remote/wt",
      projectRoot: "/remote/repo",
    };

    await runHooks(posixIo, {
      hooks: ["echo posix-abs"],
      vars,
      cwd: "/remote/wt",
      shell: ["/opt/custom/bash", "-c"],
      remote: true,
    });
    await runHooks(posixIo, {
      hooks: ["echo win-abs"],
      vars,
      cwd: "/remote/wt",
      shell: ["C:\\tools\\bash.exe", "-c"],
      remote: true,
    });
    await runHooks(posixIo, {
      hooks: ["echo unc-abs"],
      vars,
      cwd: "/remote/wt",
      shell: ["\\\\server\\share\\bash.exe", "-c"],
      remote: true,
    });
    await runHooks(posixIo, {
      hooks: ["echo rel"],
      vars,
      cwd: "/remote/wt",
      shell: ["sh", "-c"],
      remote: true,
    });

    await runHooks(winIo, {
      hooks: ["Write-Output win-fallback"],
      vars,
      cwd: "C:\\remote\\wt",
      shell: ["/usr/local/bin/zsh", "-c"],
      remote: true,
    });

    expect(posixRecorded).toEqual([
      ["bash", "-c", "echo posix-abs"],
      ["bash", "-c", "echo win-abs"],
      ["bash", "-c", "echo unc-abs"],
      ["sh", "-c", "echo rel"],
    ]);
    expect(winRecorded).toEqual([
      ["powershell.exe", "-NoProfile", "-Command", "Write-Output win-fallback"],
    ]);
  });

  test("rejects invalid hook_shell, invalid vars, and missing shell executables with LaneError", async () => {
    const dir = await makeTempDir();
    const io = makeLocalIo(dir);
    const validVars = {
      kind: "pre_remove",
      handle: "err-test",
      worktreePath: dir,
      projectRoot: dir,
    };

    const emptyShellErr = await expectLaneError(() =>
      runHooks(io, { hooks: ["true"], vars: validVars, cwd: dir, shell: [], remote: false }),
    );
    expect(emptyShellErr.message).toContain("hook_shell");

    const blankShellErr = await expectLaneError(() =>
      runHooks(io, { hooks: ["true"], vars: validVars, cwd: dir, shell: ["   ", "-c"], remote: false }),
    );
    expect(blankShellErr.message).toContain("hook_shell");

    const missingExe = join(dir, "no-such-shell");
    const spawnErr = await expectLaneError(() =>
      runHooks(io, {
        hooks: ["true"],
        vars: validVars,
        cwd: dir,
        shell: [missingExe, "-c"],
        remote: false,
      }),
    );
    expect(spawnErr.message).toContain(missingExe);

    await expectLaneError(() =>
      runHooks(io, {
        hooks: ["true"],
        vars: { kind: "unknown_kind", handle: "x" },
        cwd: dir,
        shell: null,
        remote: false,
      }),
    );

    await expectLaneError(() =>
      runHooks(io, {
        hooks: ["true"],
        vars: { kind: "post_create", handle: "x", worktreePath: dir, projectRoot: dir },
        cwd: dir,
        shell: null,
        remote: false,
      }),
    );
  });
});

describe("syncFiles, resolveFileOperations, and symlinkClaudeLocalMd", () => {
  test("FILE_OPERATION_KIND exposes frozen Copy and Symlink constants", () => {
    expect(Object.isFrozen(FILE_OPERATION_KIND)).toBe(true);
    expect(FILE_OPERATION_KIND).toEqual({ Copy: "copy", Symlink: "symlink" });
  });

  test("resolveFileOperations returns validated operations without mutating destination", async () => {
    const base = await makeTempDir();
    const from = join(base, "from");
    const to = join(base, "to");
    await mkdir(join(from, "nested"), { recursive: true });
    await writeFile(join(from, ".env"), "A=1\n");
    await writeFile(join(from, ".env.local"), "B=2\n");
    await writeFile(join(from, "nested", "data.txt"), "hello\n");

    const io = makeLocalIo(base);
    const ops = await resolveFileOperations(io, {
      from,
      to,
      copy: [".env*"],
      symlink: ["nested/*.txt"],
    });

    expect(ops).toEqual([
      { source: join(from, ".env"), destination: join(to, ".env"), kind: "copy" },
      { source: join(from, ".env.local"), destination: join(to, ".env.local"), kind: "copy" },
      {
        source: join(from, "nested", "data.txt"),
        destination: join(to, "nested", "data.txt"),
        kind: "symlink",
      },
    ]);
    expect(existsSync(to)).toBe(false);
  });

  test("copies single files with permissions and directories recursively with merge and preserved nested symlinks", async () => {
    const base = await makeTempDir();
    const from = join(base, "from");
    const to = join(base, "to");
    await mkdir(join(from, "bin"), { recursive: true });
    await mkdir(join(from, "tree", "sub"), { recursive: true });
    await mkdir(join(to, "tree"), { recursive: true });

    const scriptSrc = join(from, "bin", "run.sh");
    await writeFile(scriptSrc, "#!/bin/sh\necho hi\n");
    await chmod(scriptSrc, 0o755);

    await writeFile(join(from, "tree", "a.txt"), "new-a");
    await writeFile(join(from, "tree", "sub", "b.txt"), "new-b");
    await symlink("sub/b.txt", join(from, "tree", "nested-link"));

    await writeFile(join(to, "tree", "keep-me.txt"), "keep");
    await writeFile(join(to, "tree", "a.txt"), "old-a");

    await writeFile(join(from, "real-config.json"), '{"ok":true}');
    await symlink("real-config.json", join(from, "linked-config.json"));

    const io = makeLocalIo(base);
    await syncFiles(io, {
      from,
      to,
      copy: ["bin/run.sh", "tree", "linked-config.json"],
      symlink: [],
    });

    expect(await readFile(join(to, "bin", "run.sh"), "utf8")).toBe("#!/bin/sh\necho hi\n");
    expect((await stat(join(to, "bin", "run.sh"))).mode & 0o111).toBe(0o111);

    expect(await readFile(join(to, "tree", "a.txt"), "utf8")).toBe("new-a");
    expect(await readFile(join(to, "tree", "sub", "b.txt"), "utf8")).toBe("new-b");
    expect(await readFile(join(to, "tree", "keep-me.txt"), "utf8")).toBe("keep");

    const nestedMeta = await lstat(join(to, "tree", "nested-link"));
    expect(nestedMeta.isSymbolicLink()).toBe(true);
    expect(await readlink(join(to, "tree", "nested-link"))).toBe("sub/b.txt");

    const topLinkMeta = await lstat(join(to, "linked-config.json"));
    expect(topLinkMeta.isFile()).toBe(true);
    expect(topLinkMeta.isSymbolicLink()).toBe(false);
    expect(await readFile(join(to, "linked-config.json"), "utf8")).toBe('{"ok":true}');
  });

  test("creates relative symlinks replacing existing files, broken symlinks, and directories, and converges on rerun", async () => {
    const base = await makeTempDir();
    const from = join(base, "from");
    const to = join(base, "to");
    await mkdir(join(from, "shared-dir"), { recursive: true });
    await writeFile(join(from, "shared-dir", "item.txt"), "dir-content");
    await writeFile(join(from, "file-a.txt"), "file-a");
    await writeFile(join(from, "file-b.txt"), "file-b");

    await mkdir(join(to, "file-b.txt"), { recursive: true });
    await writeFile(join(to, "file-b.txt", "nested.txt"), "will-be-replaced");
    await writeFile(join(to, "file-a.txt"), "existing-file");
    await symlink("nonexistent-target", join(to, "shared-dir"));

    const io = makeLocalIo(base);
    await syncFiles(io, {
      from,
      to,
      copy: [],
      symlink: ["file-a.txt", "file-b.txt", "shared-dir"],
    });

    for (const name of ["file-a.txt", "file-b.txt", "shared-dir"]) {
      const dest = join(to, name);
      const meta = await lstat(dest);
      expect(meta.isSymbolicLink()).toBe(true);
      const linkTarget = await readlink(dest);
      expect(linkTarget).toBe(relative(dirname(dest), join(from, name)));
      expect(resolve(dirname(dest), linkTarget)).toBe(resolve(join(from, name)));
    }
    expect(await readFile(join(to, "shared-dir", "item.txt"), "utf8")).toBe("dir-content");

    const beforeIno = (await lstat(join(to, "file-a.txt"))).ino;
    await syncFiles(io, {
      from,
      to,
      copy: [],
      symlink: ["file-a.txt", "file-b.txt", "shared-dir"],
    });
    const afterIno = (await lstat(join(to, "file-a.txt"))).ino;
    expect(afterIno).toBe(beforeIno);
  });

  test("supports glob patterns (*, ?, [...], [!...] , **, dotfiles) and treats non-matches as no-op", async () => {
    const base = await makeTempDir();
    const from = join(base, "from");
    const to = join(base, "to");
    await mkdir(join(from, "a", "b", "c"), { recursive: true });
    await writeFile(join(from, ".env"), "root-env");
    await writeFile(join(from, ".env.dev"), "dev-env");
    await writeFile(join(from, "item1.txt"), "1");
    await writeFile(join(from, "item2.txt"), "2");
    await writeFile(join(from, "item9.txt"), "9");
    await writeFile(join(from, "a", "b", "c", "deep.cfg"), "deep");
    await writeFile(join(from, "top.cfg"), "top");

    const io = makeLocalIo(base);
    await syncFiles(io, {
      from,
      to,
      copy: [".env*", "item[12].txt", "item[!12].txt", "**/*.cfg", "no-match-?.txt"],
      symlink: [],
    });

    expect(await readFile(join(to, ".env"), "utf8")).toBe("root-env");
    expect(await readFile(join(to, ".env.dev"), "utf8")).toBe("dev-env");
    expect(await readFile(join(to, "item1.txt"), "utf8")).toBe("1");
    expect(await readFile(join(to, "item2.txt"), "utf8")).toBe("2");
    expect(await readFile(join(to, "item9.txt"), "utf8")).toBe("9");
    expect(await readFile(join(to, "a", "b", "c", "deep.cfg"), "utf8")).toBe("deep");
    expect(await readFile(join(to, "top.cfg"), "utf8")).toBe("top");
  });

  test("matches Workrex glob 0.3 semantics for [^a] literal caret, X/** subdirectories only, and bare **", async () => {
    const base = await makeTempDir();
    const from = join(base, "from");
    const to = join(base, "to");
    await mkdir(join(from, "sub", "nested", "deep"), { recursive: true });
    await mkdir(join(from, "empty-sub"), { recursive: true });
    await writeFile(join(from, "f^.txt"), "caret");
    await writeFile(join(from, "fa.txt"), "a");
    await writeFile(join(from, "fb.txt"), "b");
    await writeFile(join(from, "sub", "direct.txt"), "direct");
    await writeFile(join(from, "sub", "nested", "n.txt"), "n");
    await writeFile(join(from, "sub", "nested", "deep", "x.txt"), "x");
    await writeFile(join(from, "empty-sub", "only.txt"), "only");

    const io = makeLocalIo(base);
    const caretOps = await resolveFileOperations(io, {
      from,
      to,
      copy: ["f[^a].txt"],
      symlink: [],
    });
    expect(caretOps.map((o) => relative(from, o.source))).toEqual(["f^.txt", "fa.txt"]);

    const subOps = await resolveFileOperations(io, {
      from,
      to,
      copy: ["sub/**"],
      symlink: [],
    });
    expect(subOps.map((o) => relative(from, o.source))).toEqual(["sub/nested", "sub/nested/deep"]);

    const deeperOps = await resolveFileOperations(io, {
      from,
      to,
      copy: ["sub/nested/**"],
      symlink: [],
    });
    expect(deeperOps.map((o) => relative(from, o.source))).toEqual(["sub/nested/deep"]);

    const noSubdirOps = await resolveFileOperations(io, {
      from,
      to,
      copy: ["empty-sub/**"],
      symlink: [],
    });
    expect(noSubdirOps).toEqual([]);

    const bareOps = await resolveFileOperations(io, {
      from,
      to,
      copy: ["**"],
      symlink: [],
    });
    expect(bareOps.map((o) => relative(from, o.source))).toEqual([
      "empty-sub",
      "sub",
      "sub/nested",
      "sub/nested/deep",
    ]);

    const globstarFilesOps = await resolveFileOperations(io, {
      from,
      to,
      copy: ["sub/**/*"],
      symlink: [],
    });
    expect(globstarFilesOps.map((o) => relative(from, o.source))).toEqual([
      "sub/direct.txt",
      "sub/nested",
      "sub/nested/deep",
      "sub/nested/deep/x.txt",
      "sub/nested/n.txt",
    ]);

    await syncFiles(io, { from, to, copy: ["sub/**"], symlink: [] });
    expect(existsSync(join(to, "sub", "direct.txt"))).toBe(false);
    expect(await readFile(join(to, "sub", "nested", "n.txt"), "utf8")).toBe("n");
    expect(await readFile(join(to, "sub", "nested", "deep", "x.txt"), "utf8")).toBe("x");

    const symTo = join(base, "sym-to");
    await mkdir(join(symTo, "sub"), { recursive: true });
    await writeFile(join(symTo, "sub", "keep.txt"), "keep-me");
    await syncFiles(io, { from, to: symTo, copy: [], symlink: ["sub/nested/**"] });
    expect((await lstat(join(symTo, "sub"))).isDirectory()).toBe(true);
    expect(await readFile(join(symTo, "sub", "keep.txt"), "utf8")).toBe("keep-me");
    expect((await lstat(join(symTo, "sub", "nested", "deep"))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(symTo, "sub", "nested", "deep"))).toBe(
      relative(join(symTo, "sub", "nested"), join(from, "sub", "nested", "deep")),
    );
  });

  test("fails with LaneError and preserves existing directory when copying a top-level file onto it", async () => {
    const base = await makeTempDir();
    const from = join(base, "from");
    const to = join(base, "to");
    await mkdir(from, { recursive: true });
    await mkdir(join(to, "local-cfg"), { recursive: true });
    await writeFile(join(from, "local-cfg"), "file-content");
    await writeFile(join(to, "local-cfg", "notes.txt"), "keep-my-notes");

    const io = makeLocalIo(base);
    const err = await expectLaneError(() =>
      syncFiles(io, { from, to, copy: ["local-cfg"], symlink: [] }),
    );
    expect(err.message).toContain("Is a directory");
    expect((await lstat(join(to, "local-cfg"))).isDirectory()).toBe(true);
    expect(await readFile(join(to, "local-cfg", "notes.txt"), "utf8")).toBe("keep-my-notes");
  });

  test("fails with LaneError and preserves existing file when copying a top-level directory onto it", async () => {
    const base = await makeTempDir();
    const from = join(base, "from");
    const to = join(base, "to");
    await mkdir(join(from, "d2"), { recursive: true });
    await mkdir(to, { recursive: true });
    await writeFile(join(from, "d2", "inside.txt"), "dir-file");
    await writeFile(join(to, "d2"), "keep-existing-file");

    const io = makeLocalIo(base);
    const err = await expectLaneError(() =>
      syncFiles(io, { from, to, copy: ["d2"], symlink: [] }),
    );
    expect(err.message).toContain("File exists");
    expect((await lstat(join(to, "d2"))).isFile()).toBe(true);
    expect(await readFile(join(to, "d2"), "utf8")).toBe("keep-existing-file");
  });

  test("unlinks top-level destination symlinks when copying a directory so writes stay inside destination and copies are independent", async () => {
    const base = await makeTempDir();
    const from = join(base, "from");
    const to = join(base, "to");
    const outside = join(base, "outside");
    await mkdir(join(from, "outside-link"), { recursive: true });
    await mkdir(join(from, "shared-dir"), { recursive: true });
    await mkdir(to, { recursive: true });
    await mkdir(outside, { recursive: true });

    await writeFile(join(from, "outside-link", "payload.txt"), "inside-copy");
    await writeFile(join(outside, "existing.txt"), "outside-original");
    await symlink(outside, join(to, "outside-link"));

    await writeFile(join(from, "shared-dir", "data.txt"), "v1");

    const io = makeLocalIo(base);
    await syncFiles(io, { from, to, copy: ["outside-link"], symlink: ["shared-dir"] });

    const outMeta = await lstat(join(to, "outside-link"));
    expect(outMeta.isSymbolicLink()).toBe(false);
    expect(outMeta.isDirectory()).toBe(true);
    expect(await readFile(join(to, "outside-link", "payload.txt"), "utf8")).toBe("inside-copy");
    expect(existsSync(join(outside, "payload.txt"))).toBe(false);
    expect(await readFile(join(outside, "existing.txt"), "utf8")).toBe("outside-original");

    expect((await lstat(join(to, "shared-dir"))).isSymbolicLink()).toBe(true);

    await syncFiles(io, { from, to, copy: ["shared-dir"], symlink: [] });

    const sharedMeta = await lstat(join(to, "shared-dir"));
    expect(sharedMeta.isSymbolicLink()).toBe(false);
    expect(sharedMeta.isDirectory()).toBe(true);
    expect(await readFile(join(to, "shared-dir", "data.txt"), "utf8")).toBe("v1");

    await writeFile(join(to, "shared-dir", "data.txt"), "v2-independent");
    expect(await readFile(join(from, "shared-dir", "data.txt"), "utf8")).toBe("v1");
  });

  test("preserves contents when copying a top-level source symlink that resolves through a destination symlink", async () => {
    const base = await makeTempDir();
    const from = join(base, "from");
    const to = join(base, "to");
    const original = join(to, "original");
    const origFile = join(to, "orig.txt");
    await mkdir(from, { recursive: true });
    await mkdir(original, { recursive: true });
    await writeFile(join(original, "notes.txt"), "chained-notes");
    await writeFile(origFile, "chained-file");

    await symlink(original, join(to, "D"));
    await symlink(join(to, "D"), join(from, "D"));
    await symlink(origFile, join(to, "f"));
    await symlink(join(to, "f"), join(from, "f"));

    const io = makeLocalIo(base);
    await syncFiles(io, { from, to, copy: ["D", "f"], symlink: [] });

    const destMeta = await lstat(join(to, "D"));
    expect(destMeta.isSymbolicLink()).toBe(false);
    expect(destMeta.isDirectory()).toBe(true);
    expect(await readFile(join(to, "D", "notes.txt"), "utf8")).toBe("chained-notes");

    const fileMeta = await lstat(join(to, "f"));
    expect(fileMeta.isSymbolicLink()).toBe(false);
    expect(fileMeta.isFile()).toBe(true);
    expect(await readFile(join(to, "f"), "utf8")).toBe("chained-file");
  });

  test("copies files whose names contain a colon on POSIX in resolveFileOperations, syncFiles, and sendFiles", async () => {
    if (process.platform === "win32") return;
    const base = await makeTempDir();
    const from = join(base, "from");
    const to = join(base, "to");
    const remoteTo = join(base, "remote-to");
    const seedDir = join(base, "seeds");
    await mkdir(from, { recursive: true });
    await writeFile(join(from, "a:large.cfg"), "colon-content");
    await writeFile(join(from, "good.cfg"), "good-content");

    const localIo = makeLocalIo(base);
    const ops = await resolveFileOperations(localIo, { from, to, copy: ["*.cfg"], symlink: [] });
    expect(ops.map((o) => relative(from, o.source))).toEqual(["a:large.cfg", "good.cfg"]);

    await syncFiles(localIo, { from, to, copy: ["*.cfg"], symlink: [] });
    expect(await readFile(join(to, "a:large.cfg"), "utf8")).toBe("colon-content");
    expect(await readFile(join(to, "good.cfg"), "utf8")).toBe("good-content");

    const { io: hostIo } = makeSpyHostIo("linux");
    await sendFiles(localIo, hostIo, {
      from,
      to: remoteTo,
      seedDir,
      copy: ["*.cfg"],
      symlink: [],
    });
    expect(await readFile(join(remoteTo, "a:large.cfg"), "utf8")).toBe("colon-content");
    expect(await readFile(join(remoteTo, "good.cfg"), "utf8")).toBe("good-content");
  });

  test("accepts patterns through a one-letter colon directory on POSIX in resolveFileOperations, syncFiles, and sendFiles", async () => {
    if (process.platform === "win32") return;
    const base = await makeTempDir();
    const from = join(base, "from");
    const to = join(base, "to");
    const remoteTo = join(base, "remote-to");
    const seedDir = join(base, "seeds");
    await mkdir(join(from, "a:"), { recursive: true });
    await writeFile(join(from, "a:", "notes.txt"), "colon-dir-notes");

    const localIo = makeLocalIo(base);
    const ops = await resolveFileOperations(localIo, {
      from,
      to,
      copy: ["a:/notes.txt"],
      symlink: [],
    });
    expect(ops).toEqual([
      {
        source: join(from, "a:", "notes.txt"),
        destination: join(to, "a:", "notes.txt"),
        kind: "copy",
      },
    ]);

    await syncFiles(localIo, { from, to, copy: ["a:/notes.txt"], symlink: [] });
    expect(await readFile(join(to, "a:", "notes.txt"), "utf8")).toBe("colon-dir-notes");

    const { io: hostIo } = makeSpyHostIo("linux");
    await sendFiles(localIo, hostIo, {
      from,
      to: remoteTo,
      seedDir,
      copy: ["a:/notes.txt"],
      symlink: [],
    });
    expect(await readFile(join(remoteTo, "a:", "notes.txt"), "utf8")).toBe("colon-dir-notes");
  });

  test("follows out-of-tree symlinked directories during ** walk without aborting", async () => {
    const base = await makeTempDir();
    const packages = join(base, "packages", "dep");
    const appFrom = join(base, "apps", "web");
    const appTo = join(base, "wt", "apps", "web");
    const remoteTo = join(base, "remote-wt", "apps", "web");
    const seedDir = join(base, "remote-seeds");
    await mkdir(packages, { recursive: true });
    await mkdir(join(appFrom, "node_modules"), { recursive: true });
    await mkdir(join(appFrom, "sub"), { recursive: true });
    await writeFile(join(packages, "index.js"), "export const x = 1;\n");
    await symlink(packages, join(appFrom, "node_modules", "dep"));
    await writeFile(join(appFrom, "sub", ".env.local"), "SECRET=ok\n");

    const localIo = makeLocalIo(base);
    await syncFiles(localIo, {
      from: appFrom,
      to: appTo,
      copy: ["**/.env.local"],
      symlink: [],
    });
    expect(await readFile(join(appTo, "sub", ".env.local"), "utf8")).toBe("SECRET=ok\n");

    const { io: hostIo } = makeSpyHostIo("linux");
    await sendFiles(localIo, hostIo, {
      from: appFrom,
      to: remoteTo,
      seedDir,
      copy: ["**/.env.local"],
      symlink: [],
    });
    expect(await readFile(join(remoteTo, "sub", ".env.local"), "utf8")).toBe("SECRET=ok\n");
  });

  test("rejects traversal patterns, invalid globs, and escaping destination symlinks with LaneError", async () => {
    const base = await makeTempDir();
    const from = join(base, "from");
    const to = join(base, "to");
    const outside = join(base, "outside");
    await mkdir(from, { recursive: true });
    await mkdir(to, { recursive: true });
    await mkdir(outside, { recursive: true });
    await symlink(outside, join(to, "dest-escape"));
    await mkdir(join(from, "dest-escape"), { recursive: true });
    await writeFile(join(from, "dest-escape", "payload.txt"), "hi");

    const io = makeLocalIo(base);

    await expectLaneError(() =>
      syncFiles(io, { from, to, copy: ["../nonexistent"], symlink: [] }),
    );
    await expectLaneError(() =>
      resolveFileOperations(io, { from, to, copy: ["sub/../../etc/hosts"], symlink: [] }),
    );
    await expectLaneError(() =>
      syncFiles(io, { from, to, copy: ["/etc/passwd"], symlink: [] }),
    );
    await expectLaneError(() =>
      syncFiles(io, { from, to, copy: ["C:\\Windows\\win.ini"], symlink: [] }),
    );
    await expectLaneError(() =>
      syncFiles(io, { from, to, copy: [""], symlink: [] }),
    );
    await expectLaneError(() =>
      syncFiles(io, { from, to, copy: ["[unclosed"], symlink: [] }),
    );
    await expectLaneError(() =>
      syncFiles(io, { from, to, copy: ["dest-escape/payload.txt"], symlink: [] }),
    );
  });

  test("self-sync guard keeps source files intact when from and to are the same path or symlink aliases", async () => {
    const base = await makeTempDir();
    const realDir = join(base, "real");
    const aliasDir = join(base, "alias");
    await mkdir(realDir, { recursive: true });
    await symlink(realDir, aliasDir);
    await writeFile(join(realDir, "same.txt"), "original");
    const io = makeLocalIo(base);

    await syncFiles(io, {
      from: realDir,
      to: realDir,
      copy: ["same.txt"],
      symlink: ["same.txt"],
    });
    await syncFiles(io, {
      from: realDir,
      to: aliasDir,
      copy: ["same.txt"],
      symlink: ["same.txt"],
    });

    const meta = await lstat(join(realDir, "same.txt"));
    expect(meta.isFile()).toBe(true);
    expect(meta.isSymbolicLink()).toBe(false);
    expect(await readFile(join(realDir, "same.txt"), "utf8")).toBe("original");
  });

  test("self-sync guard skips case-variant aliases in syncFiles for copied file symlinks, symlinked files, and copied directories", async () => {
    const base = await makeTempDir();
    const sharedDir = join(base, "shared");
    const caseAlias = join(base, "Shared");
    await mkdir(join(sharedDir, "dir"), { recursive: true });
    await writeFile(join(sharedDir, "target.txt"), "real-target");
    await symlink("target.txt", join(sharedDir, "link.txt"));
    await writeFile(join(sharedDir, "dir", "nested.txt"), "nested-content");

    let isCaseInsensitive = false;
    try {
      const [s1, s2] = await Promise.all([
        stat(sharedDir, { bigint: true }),
        stat(caseAlias, { bigint: true }),
      ]);
      isCaseInsensitive = s1.dev === s2.dev && s1.ino === s2.ino;
    } catch {
      isCaseInsensitive = false;
    }
    if (!isCaseInsensitive) return;

    const io = makeLocalIo(base);
    await syncFiles(io, {
      from: sharedDir,
      to: caseAlias,
      copy: ["link.txt", "dir"],
      symlink: ["target.txt"],
    });

    expect((await lstat(join(sharedDir, "link.txt"))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(sharedDir, "link.txt"))).toBe("target.txt");
    expect((await lstat(join(sharedDir, "target.txt"))).isSymbolicLink()).toBe(false);
    expect(await readFile(join(sharedDir, "target.txt"), "utf8")).toBe("real-target");
    expect(await readFile(join(sharedDir, "dir", "nested.txt"), "utf8")).toBe("nested-content");
  });

  test("auto-links CLAUDE.local.md only when git-ignored and absent at destination", async () => {
    const base = await makeTempDir();
    const repo = join(base, "repo");
    const wt1 = join(base, "wt1");
    const wt2 = join(base, "wt2");
    await mkdir(repo, { recursive: true });
    await mkdir(wt1, { recursive: true });
    await mkdir(wt2, { recursive: true });

    const io = makeLocalIo(base);
    await initGitRepo(io, repo);
    await writeFile(join(repo, "CLAUDE.local.md"), "# local instructions\n");

    expect(await symlinkClaudeLocalMd(io, { from: repo, to: wt1 })).toBe(false);
    expect(existsSync(join(wt1, "CLAUDE.local.md"))).toBe(false);

    await writeFile(join(repo, ".gitignore"), "CLAUDE.local.md\n");
    await syncFiles(io, { from: repo, to: wt1, copy: [], symlink: [] });

    const dest = join(wt1, "CLAUDE.local.md");
    const meta = await lstat(dest);
    expect(meta.isSymbolicLink()).toBe(true);
    expect(await readlink(dest)).toBe(relative(wt1, join(repo, "CLAUDE.local.md")));
    expect(await readFile(dest, "utf8")).toBe("# local instructions\n");

    await writeFile(join(wt2, "CLAUDE.local.md"), "custom-wt2");
    expect(await symlinkClaudeLocalMd(io, { from: repo, to: wt2 })).toBe(false);
    expect((await lstat(join(wt2, "CLAUDE.local.md"))).isFile()).toBe(true);
    expect(await readFile(join(wt2, "CLAUDE.local.md"), "utf8")).toBe("custom-wt2");

    const wt3 = join(base, "wt3");
    await mkdir(wt3, { recursive: true });
    await symlink("dangling-target", join(wt3, "CLAUDE.local.md"));
    expect(await symlinkClaudeLocalMd(io, { from: repo, to: wt3 })).toBe(false);
    expect(await readlink(join(wt3, "CLAUDE.local.md"))).toBe("dangling-target");
  });
});

describe("sendFiles", () => {
  test("exports TRANSFER_LIMIT of 64 MiB", () => {
    expect(TRANSFER_LIMIT).toBe(64 * 1024 * 1024);
  });

  test("transfers copy entries via hostIo.put, seeds symlink entries once, and reuses cached seeds", async () => {
    const base = await makeTempDir();
    const localFrom = join(base, "local-repo");
    const remoteWt1 = join(base, "remote-wt1");
    const remoteWt2 = join(base, "remote-wt2");
    const seedDir = join(base, "remote-seeds");

    await mkdir(join(localFrom, "cfg", "nested"), { recursive: true });
    await mkdir(join(localFrom, "cache"), { recursive: true });
    await writeFile(join(localFrom, ".env"), "SECRET=1\n");
    await writeFile(join(localFrom, "cfg", "app.json"), '{"v":1}');
    await writeFile(join(localFrom, "cfg", "nested", "inner.txt"), "inner");
    await symlink("nested/inner.txt", join(localFrom, "cfg", "link-to-inner"));
    await writeFile(join(localFrom, "cache", "blob.bin"), "seed-v1");

    const localIo = makeLocalIo(base);
    const { io: hostIo, putCalls } = makeSpyHostIo("linux");

    await sendFiles(localIo, hostIo, {
      from: localFrom,
      to: remoteWt1,
      seedDir,
      copy: [".env", "cfg"],
      symlink: ["cache"],
    });

    const putSources = putCalls.map((c) => c.localPath).sort();
    expect(putSources).toEqual(
      [
        join(localFrom, ".env"),
        join(localFrom, "cache", "blob.bin"),
        join(localFrom, "cfg", "app.json"),
        join(localFrom, "cfg", "nested", "inner.txt"),
      ].sort(),
    );

    expect(await readFile(join(remoteWt1, ".env"), "utf8")).toBe("SECRET=1\n");
    expect(await readFile(join(remoteWt1, "cfg", "app.json"), "utf8")).toBe('{"v":1}');
    expect((await lstat(join(remoteWt1, "cfg", "link-to-inner"))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(remoteWt1, "cfg", "link-to-inner"))).toBe("nested/inner.txt");

    expect(await readFile(join(seedDir, "cache", "blob.bin"), "utf8")).toBe("seed-v1");
    const seedEntries = await readdir(seedDir);
    expect(seedEntries.some((name) => name.startsWith(".lane-seed-"))).toBe(false);

    const wt1Link = join(remoteWt1, "cache");
    expect((await lstat(wt1Link)).isSymbolicLink()).toBe(true);
    expect(await readlink(wt1Link)).toBe(relative(remoteWt1, join(seedDir, "cache")));
    expect(await readFile(join(wt1Link, "blob.bin"), "utf8")).toBe("seed-v1");

    await writeFile(join(localFrom, "cache", "blob.bin"), "seed-v2-ignored");
    putCalls.length = 0;

    await sendFiles(localIo, hostIo, {
      from: localFrom,
      to: remoteWt2,
      seedDir,
      copy: [".env"],
      symlink: ["cache"],
    });

    expect(putCalls.map((c) => c.localPath)).toEqual([join(localFrom, ".env")]);
    expect(await readFile(join(seedDir, "cache", "blob.bin"), "utf8")).toBe("seed-v1");
    expect((await lstat(join(remoteWt2, "cache"))).isSymbolicLink()).toBe(true);
    expect(await readFile(join(remoteWt2, "cache", "blob.bin"), "utf8")).toBe("seed-v1");
  });

  test("enforces limitBytes budget, reports skips via onSkip, keeps smaller later entries, and charges 0 for cached seeds", async () => {
    const base = await makeTempDir();
    const localFrom = join(base, "local");
    const remoteTo = join(base, "remote-to");
    const seedDir = join(base, "seeds");

    await mkdir(localFrom, { recursive: true });
    await mkdir(seedDir, { recursive: true });
    await writeFile(join(localFrom, "a-big.bin"), "x".repeat(100));
    await writeFile(join(localFrom, "b-small.bin"), "y".repeat(30));
    await writeFile(join(localFrom, "c-seed-big.bin"), "z".repeat(200));
    await writeFile(join(localFrom, "d-seed-cached.bin"), "c".repeat(500));
    await writeFile(join(seedDir, "d-seed-cached.bin"), "cached-on-host");

    const localIo = makeLocalIo(base);
    const { io: hostIo, putCalls } = makeSpyHostIo("linux");
    /** @type {Array<{ setting: string, path: string, size: number, limit: number }>} */
    const skipped = [];

    await sendFiles(localIo, hostIo, {
      from: localFrom,
      to: remoteTo,
      seedDir,
      copy: ["a-big.bin", "b-small.bin"],
      symlink: ["c-seed-big.bin", "d-seed-cached.bin"],
      limitBytes: 50,
      onSkip(info) {
        skipped.push(info);
      },
    });

    expect(skipped).toEqual([
      { setting: "remote_files.copy", path: "a-big.bin", size: 100, limit: 50 },
      { setting: "remote_files.symlink", path: "c-seed-big.bin", size: 200, limit: 50 },
    ]);

    expect(existsSync(join(remoteTo, "a-big.bin"))).toBe(false);
    expect(await readFile(join(remoteTo, "b-small.bin"), "utf8")).toBe("y".repeat(30));
    expect(existsSync(join(remoteTo, "c-seed-big.bin"))).toBe(false);
    expect((await lstat(join(remoteTo, "d-seed-cached.bin"))).isSymbolicLink()).toBe(true);
    expect(await readFile(join(remoteTo, "d-seed-cached.bin"), "utf8")).toBe("cached-on-host");
    expect(putCalls.map((c) => c.localPath)).toEqual([join(localFrom, "b-small.bin")]);
  });

  test("cleans up staging directory when hostIo.put fails mid-seed", async () => {
    const base = await makeTempDir();
    const localFrom = join(base, "local");
    const remoteTo = join(base, "remote-to");
    const seedDir = join(base, "seeds");
    await mkdir(join(localFrom, "pkg"), { recursive: true });
    await writeFile(join(localFrom, "pkg", "a.txt"), "a");
    await writeFile(join(localFrom, "pkg", "b.txt"), "b");

    const localIo = makeLocalIo(base);
    const { io: baseHostIo } = makeSpyHostIo("linux");
    let count = 0;
    const failingHostIo = {
      ...baseHostIo,
      async put(localPath, hostPath) {
        count++;
        if (count === 2) {
          throw new Error("simulated transport disconnect");
        }
        return baseHostIo.put(localPath, hostPath);
      },
    };

    const err = await expectLaneError(() =>
      sendFiles(localIo, failingHostIo, {
        from: localFrom,
        to: remoteTo,
        seedDir,
        copy: [],
        symlink: ["pkg"],
      }),
    );
    expect(err.message).toContain("simulated transport disconnect");
    expect(existsSync(join(seedDir, "pkg"))).toBe(false);
    const leftover = await readdir(seedDir);
    expect(leftover).toEqual([]);
  });

  test("rejects traversal patterns and escaping symlinks in destination or seedDir", async () => {
    const base = await makeTempDir();
    const localFrom = join(base, "local");
    const remoteTo = join(base, "remote-to");
    const seedDir = join(base, "seeds");
    const outside = join(base, "outside");
    await mkdir(join(localFrom, "sub"), { recursive: true });
    await mkdir(remoteTo, { recursive: true });
    await mkdir(seedDir, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(localFrom, "sub", "item.txt"), "val");

    const localIo = makeLocalIo(base);
    const { io: hostIo } = makeSpyHostIo("linux");

    await expectLaneError(() =>
      sendFiles(localIo, hostIo, {
        from: localFrom,
        to: remoteTo,
        seedDir,
        copy: ["../escape.txt"],
        symlink: [],
      }),
    );

    await expectLaneError(() =>
      sendFiles(localIo, hostIo, {
        from: localFrom,
        to: remoteTo,
        seedDir,
        copy: ["/etc/hosts"],
        symlink: [],
      }),
    );

    await symlink(outside, join(remoteTo, "sub"));
    await expectLaneError(() =>
      sendFiles(localIo, hostIo, {
        from: localFrom,
        to: remoteTo,
        seedDir,
        copy: ["sub/item.txt"],
        symlink: [],
      }),
    );
    await rm(join(remoteTo, "sub"));

    await symlink(outside, join(seedDir, "sub"));
    await expectLaneError(() =>
      sendFiles(localIo, hostIo, {
        from: localFrom,
        to: remoteTo,
        seedDir,
        copy: [],
        symlink: ["sub/item.txt"],
      }),
    );
  });

  test("appends local git-ignored transferred paths to remote info/exclude idempotently and skips CLAUDE.local.md", async () => {
    const base = await makeTempDir();
    const localRepo = join(base, "local-repo");
    const remoteRepo = join(base, "remote-repo");
    const seedDir = join(base, "seeds");
    await mkdir(localRepo, { recursive: true });
    await mkdir(remoteRepo, { recursive: true });

    const localIo = makeLocalIo(base);
    const { io: hostIo } = makeSpyHostIo("linux");
    await initGitRepo(localIo, localRepo);
    await initGitRepo(hostIo, remoteRepo);

    await writeFile(join(localRepo, ".gitignore"), ".env\nlocal-cache/\nCLAUDE.local.md\n");
    await writeFile(join(localRepo, ".env"), "KEY=val\n");
    await writeFile(join(localRepo, "tracked.txt"), "tracked\n");
    await writeFile(join(localRepo, "CLAUDE.local.md"), "# should not auto-link on remote\n");
    await mkdir(join(localRepo, "local-cache"), { recursive: true });
    await writeFile(join(localRepo, "local-cache", "data.txt"), "cached\n");

    await sendFiles(localIo, hostIo, {
      from: localRepo,
      to: remoteRepo,
      seedDir,
      copy: [".env", "tracked.txt"],
      symlink: ["local-cache"],
    });

    const excludePath = join(remoteRepo, ".git", "info", "exclude");
    const excludeFirst = await readFile(excludePath, "utf8");
    expect(excludeFirst).toContain("/.env\n");
    expect(excludeFirst).toContain("/local-cache\n");
    expect(excludeFirst).not.toContain("/tracked.txt");
    expect(existsSync(join(remoteRepo, "CLAUDE.local.md"))).toBe(false);

    await sendFiles(localIo, hostIo, {
      from: localRepo,
      to: remoteRepo,
      seedDir,
      copy: [".env", "tracked.txt"],
      symlink: ["local-cache"],
    });
    const excludeSecond = await readFile(excludePath, "utf8");
    expect(excludeSecond).toBe(excludeFirst);
  });

  test("commits overlapping child-before-parent symlink seeds without dropping sibling files", async () => {
    const base = await makeTempDir();
    const localFrom = join(base, "local");
    const remoteTo = join(base, "remote-to");
    const seedDir = join(base, "seeds");
    await mkdir(join(localFrom, "deps", "sub"), { recursive: true });
    await writeFile(join(localFrom, "deps", "sub", "child.txt"), "child");
    await writeFile(join(localFrom, "deps", "sibling.txt"), "sibling");

    const localIo = makeLocalIo(base);
    const { io: hostIo } = makeSpyHostIo("linux");

    await sendFiles(localIo, hostIo, {
      from: localFrom,
      to: remoteTo,
      seedDir,
      copy: [],
      symlink: ["deps/sub", "deps"],
    });

    expect(await readFile(join(seedDir, "deps", "sub", "child.txt"), "utf8")).toBe("child");
    expect(await readFile(join(seedDir, "deps", "sibling.txt"), "utf8")).toBe("sibling");
    expect((await lstat(join(remoteTo, "deps"))).isSymbolicLink()).toBe(true);
    expect(await readFile(join(remoteTo, "deps", "sibling.txt"), "utf8")).toBe("sibling");
  });

  test("transfers a tree of 3,000 small files without spawn E2BIG for copy and symlink seed", async () => {
    const base = await makeTempDir();
    const localFrom = join(base, "local");
    const copyTree = join(localFrom, "many-copy");
    const seedTree = join(localFrom, "many-seed");
    const remoteTo = join(base, "remote-to");
    const seedDir = join(base, "seeds");
    await mkdir(copyTree, { recursive: true });
    await mkdir(seedTree, { recursive: true });

    const count = 3000;
    const writes = [];
    for (let i = 0; i < count; i++) {
      const name = `f-${String(i).padStart(4, "0")}.txt`;
      writes.push(writeFile(join(copyTree, name), "0123456789"));
      writes.push(writeFile(join(seedTree, name), "abcdefghij"));
    }
    await Promise.all(writes);

    const localIo = makeLocalIo(base);
    const { io: hostIo } = makeSpyHostIo("linux");

    await sendFiles(localIo, hostIo, {
      from: localFrom,
      to: remoteTo,
      seedDir,
      copy: ["many-copy"],
      symlink: ["many-seed"],
    });

    expect((await readdir(join(remoteTo, "many-copy"))).length).toBe(count);
    expect(await readFile(join(remoteTo, "many-copy", "f-2999.txt"), "utf8")).toBe("0123456789");
    expect((await lstat(join(remoteTo, "many-seed"))).isSymbolicLink()).toBe(true);
    expect((await readdir(join(seedDir, "many-seed"))).length).toBe(count);
    expect(await readFile(join(remoteTo, "many-seed", "f-2999.txt"), "utf8")).toBe("abcdefghij");
  }, 30000);

  test("cleans up large-payload worker temp directory when a worker call fails", async () => {
    const base = await makeTempDir();
    const from = join(base, "from");
    const to = join(base, "to");
    const customTmp = join(base, "target-tmp");
    await mkdir(from, { recursive: true });
    await mkdir(to, { recursive: true });
    await mkdir(customTmp, { recursive: true });

    const patterns = [];
    for (let i = 0; i < 200; i++) {
      patterns.push(`missing-pattern-${String(i).padStart(4, "0")}-padding-padding.txt`);
    }
    patterns.push("../escape-trigger");

    const io = makeLocalIo(base, { ...cleanHookBaseEnv(), TMPDIR: customTmp, TEMP: customTmp, TMP: customTmp });
    await expectLaneError(() =>
      resolveFileOperations(io, { from, to, copy: patterns, symlink: [] }),
    );

    expect(await readdir(customTmp)).toEqual([]);
  });

  test("preserves copied source files when sendFiles targets the same path on the same machine", async () => {
    const base = await makeTempDir();
    const sharedDir = join(base, "shared");
    const seedDir = join(base, "seeds");
    await mkdir(sharedDir, { recursive: true });
    await writeFile(join(sharedDir, "same.txt"), "keep-content");

    const localIo = makeLocalIo(base);
    const { io: hostIo } = makeSpyHostIo("linux");
    await sendFiles(localIo, hostIo, {
      from: sharedDir,
      to: sharedDir,
      seedDir,
      copy: ["same.txt"],
      symlink: [],
    });

    expect(await readFile(join(sharedDir, "same.txt"), "utf8")).toBe("keep-content");
  });

  test("skips same-machine same-path entries in sendFiles so source symlinks stay symlinks", async () => {
    const base = await makeTempDir();
    const sharedDir = join(base, "shared");
    const aliasDir = join(base, "alias");
    const seedDir = join(base, "seeds");
    await mkdir(sharedDir, { recursive: true });
    await symlink(sharedDir, aliasDir);
    await writeFile(join(sharedDir, "target.txt"), "real-target");
    await symlink("target.txt", join(sharedDir, "link.txt"));

    const localIo = makeLocalIo(base);
    const { io: hostIo, putCalls } = makeSpyHostIo("linux");

    await sendFiles(localIo, hostIo, {
      from: sharedDir,
      to: sharedDir,
      seedDir,
      copy: ["link.txt"],
      symlink: ["target.txt"],
    });

    expect(putCalls).toEqual([]);
    expect((await lstat(join(sharedDir, "link.txt"))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(sharedDir, "link.txt"))).toBe("target.txt");
    expect((await lstat(join(sharedDir, "target.txt"))).isSymbolicLink()).toBe(false);
    expect(await readFile(join(sharedDir, "target.txt"), "utf8")).toBe("real-target");

    await sendFiles(localIo, hostIo, {
      from: sharedDir,
      to: aliasDir,
      seedDir,
      copy: ["link.txt"],
      symlink: ["target.txt"],
    });

    expect(putCalls).toEqual([]);
    expect((await lstat(join(sharedDir, "link.txt"))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(sharedDir, "link.txt"))).toBe("target.txt");
    expect((await lstat(join(sharedDir, "target.txt"))).isSymbolicLink()).toBe(false);
    expect(await readFile(join(sharedDir, "target.txt"), "utf8")).toBe("real-target");
  });

  test("skips same-machine entries in sendFiles when destination uses a case-variant alias on case-insensitive filesystems", async () => {
    const base = await makeTempDir();
    const sharedDir = join(base, "shared");
    const caseAlias = join(base, "Shared");
    const seedDir = join(base, "seeds");
    await mkdir(sharedDir, { recursive: true });
    await writeFile(join(sharedDir, "target.txt"), "real-target");
    await symlink("target.txt", join(sharedDir, "link.txt"));

    let isCaseInsensitive = false;
    try {
      const [s1, s2] = await Promise.all([
        stat(sharedDir, { bigint: true }),
        stat(caseAlias, { bigint: true }),
      ]);
      isCaseInsensitive = s1.dev === s2.dev && s1.ino === s2.ino;
    } catch {
      isCaseInsensitive = false;
    }
    if (!isCaseInsensitive) return;

    const localIo = makeLocalIo(base);
    const { io: hostIo, putCalls } = makeSpyHostIo("linux");

    await sendFiles(localIo, hostIo, {
      from: sharedDir,
      to: caseAlias,
      seedDir,
      copy: ["link.txt"],
      symlink: ["target.txt"],
    });

    expect(putCalls).toEqual([]);
    expect((await lstat(join(sharedDir, "link.txt"))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(sharedDir, "link.txt"))).toBe("target.txt");
    expect((await lstat(join(sharedDir, "target.txt"))).isSymbolicLink()).toBe(false);
    expect(await readFile(join(sharedDir, "target.txt"), "utf8")).toBe("real-target");
  });
});
