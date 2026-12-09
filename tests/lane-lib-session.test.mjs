import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { resolveAgent } from "../plugins/pstack/skills/lane/scripts/lib/agents.mjs";
import {
  briefFlags,
  foreachFromFrontmatter,
  loadBrief,
  parseBriefDocument,
  renderBrief,
} from "../plugins/pstack/skills/lane/scripts/lib/brief.mjs";
import { parseArgs, UsageError } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import { defaultContext, shellArgvFor } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { LaneError } from "../plugins/pstack/skills/lane/scripts/lib/errors.mjs";
import {
  classifyPaneCommand,
  deliverToAgent,
  formatAgentLaunchLine,
  placeBrief,
  resolvePaneConfiguration,
  shellQuote,
  startSession,
} from "../plugins/pstack/skills/lane/scripts/lib/session.mjs";

/** @type {string[]} */
const tempDirs = [];

async function makeTempDir(prefix = "lane-session-test-") {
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

/**
 * @param {string} cwd
 * @param {{ os?: "macos" | "linux" | "windows", env?: Record<string, string> }} [opts]
 */
function createTrackedIo(cwd, opts = {}) {
  const ctx = defaultContext(opts.env ? { cwd, env: opts.env } : { cwd });
  const targetOs = opts.os ?? ctx.local.os;
  /** @type {Array<{ localPath: string, hostPath: string }>} */
  const putCalls = [];
  /** @type {Array<{ argv: string[], opts: Record<string, unknown> }>} */
  const execCalls = [];

  /** @type {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io} */
  const io = {
    os: targetOs,
    async exec(argv, execOpts = {}) {
      execCalls.push({ argv: [...argv], opts: { ...execOpts } });
      return ctx.local.exec(argv, execOpts);
    },
    async put(localPath, hostPath) {
      putCalls.push({ localPath, hostPath });
      return ctx.local.put(localPath, hostPath);
    },
    async read(hostPath) {
      return ctx.local.read(hostPath);
    },
    shellArgv(text) {
      return shellArgvFor(targetOs, text);
    },
  };

  return { io, putCalls, execCalls };
}

/**
 * @param {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io} io
 * @param {string} cwd
 * @param {string[]} args
 */
async function git(io, cwd, args) {
  const res = await io.exec(["git", ...args], { cwd });
  if (res.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${res.code}): ${res.stderr}`);
  }
  return res.stdout.trim();
}

/**
 * @param {string} prefix
 */
async function initTempGitRepo(prefix = "lane-session-repo-") {
  const repoDir = await makeTempDir(prefix);
  const { io } = createTrackedIo(repoDir);
  await git(io, repoDir, ["init", "-b", "main"]);
  await git(io, repoDir, ["config", "user.name", "Lane Test"]);
  await git(io, repoDir, ["config", "user.email", "lane-test@example.invalid"]);
  await writeFile(join(repoDir, "README.md"), "hello\n", "utf8");
  await git(io, repoDir, ["add", "README.md"]);
  await git(io, repoDir, ["commit", "-m", "initial"]);
  return { repoDir, io };
}

/**
 * @param {Partial<import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").PaneSpec>} [overrides]
 * @returns {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").PaneSpec}
 */
function makePane(overrides = {}) {
  return {
    name: null,
    command: null,
    focus: false,
    zoom: false,
    split: null,
    size: null,
    percentage: null,
    target: null,
    ...overrides,
  };
}

/**
 * @param {Partial<import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").SessionLayout>} [overrides]
 * @returns {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").SessionLayout}
 */
function makeLayout(overrides = {}) {
  return {
    windows: [{ name: null, panes: [] }],
    fromWindowsKey: false,
    mode: "window",
    windowPlacement: "after_current",
    sessionGrouping: "none",
    windowPrefix: "",
    promptFileOnly: false,
    ...overrides,
  };
}

/**
 * @param {Promise<unknown>} promise
 * @param {string} kind
 * @param {string | RegExp} expectedMessage
 */
async function expectLaneErrorAsync(promise, kind, expectedMessage) {
  let caught = null;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(LaneError);
  expect(/** @type {LaneError} */ (caught).kind).toBe(kind);
  if (expectedMessage instanceof RegExp) {
    expect(/** @type {LaneError} */ (caught).message).toMatch(expectedMessage);
  } else {
    expect(/** @type {LaneError} */ (caught).message).toBe(expectedMessage);
  }
}

/**
 * @param {() => unknown} fn
 * @param {string} kind
 * @param {string | RegExp} expectedMessage
 */
function expectLaneErrorSync(fn, kind, expectedMessage) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(LaneError);
  expect(/** @type {LaneError} */ (caught).kind).toBe(kind);
  if (expectedMessage instanceof RegExp) {
    expect(/** @type {LaneError} */ (caught).message).toMatch(expectedMessage);
  } else {
    expect(/** @type {LaneError} */ (caught).message).toBe(expectedMessage);
  }
}

/**
 * @param {string} sentence
 * @returns {string}
 */
function extractRelBriefPath(sentence) {
  const m =
    /^Read and follow the instructions in (\.lane\/brief-[A-Za-z0-9]+-\d+-[a-f0-9]{16}\.md)\.$/.exec(
      sentence,
    );
  expect(m).not.toBeNull();
  return /** @type {RegExpExecArray} */ (m)[1];
}

/**
 * @param {string} dir
 * @param {string} filename
 * @param {string} body
 */
async function writeEditorScript(dir, filename, body) {
  const scriptPath = join(dir, filename);
  await writeFile(scriptPath, `#!/bin/sh\n${body}\n`, "utf8");
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

describe("briefFlags", () => {
  const dummyCmd = {
    name: "add",
    aliases: [],
    summary: "test command",
    flags: [...briefFlags],
    positionals: [],
    run: async () => 0,
  };

  test("matches Workrex PromptArgs and is deeply frozen", () => {
    expect(Object.isFrozen(briefFlags)).toBe(true);
    expect(briefFlags.length).toBe(4);
    for (const flag of briefFlags) {
      expect(Object.isFrozen(flag)).toBe(true);
    }

    const byLong = Object.fromEntries(briefFlags.map((f) => [f.long, f]));
    expect(byLong.prompt).toMatchObject({ long: "prompt", short: "p", value: "PROMPT" });
    expect(byLong["prompt-file"]).toMatchObject({
      long: "prompt-file",
      short: "P",
      value: "PROMPT_FILE",
    });
    expect(byLong["prompt-editor"]).toMatchObject({ long: "prompt-editor", short: "e" });
    expect(byLong["prompt-editor"].value).toBeUndefined();
    expect(byLong["prompt-file-only"]).toMatchObject({ long: "prompt-file-only" });
    expect(byLong["prompt-file-only"].short).toBeUndefined();
    expect(byLong["prompt-file-only"].value).toBeUndefined();
  });

  test("parses cleanly through parseArgs for long flags, short flags, defaults, and missing values", () => {
    const empty = parseArgs(dummyCmd, []);
    expect(empty.help).toBe(false);
    expect(empty.flags).toEqual({
      "prompt-editor": false,
      "prompt-file-only": false,
    });

    const longInline = parseArgs(dummyCmd, ["--prompt", "Ship feature", "--prompt-file-only"]);
    expect(longInline.flags).toEqual({
      prompt: "Ship feature",
      "prompt-editor": false,
      "prompt-file-only": true,
    });

    const shortFile = parseArgs(dummyCmd, ["-P", "/tmp/brief.md"]);
    expect(shortFile.flags).toEqual({
      "prompt-file": "/tmp/brief.md",
      "prompt-editor": false,
      "prompt-file-only": false,
    });

    const shortInline = parseArgs(dummyCmd, ["-p", "Fix bug"]);
    expect(shortInline.flags.prompt).toBe("Fix bug");

    const shortEditor = parseArgs(dummyCmd, ["-e"]);
    expect(shortEditor.flags["prompt-editor"]).toBe(true);

    expect(() => parseArgs(dummyCmd, ["-p"])).toThrow(UsageError);
    expect(() => parseArgs(dummyCmd, ["--prompt-file"])).toThrow(UsageError);
  });
});

describe("loadBrief and parseBriefDocument", () => {
  test("returns null when no brief source is provided (never reads stdin)", async () => {
    expect(await loadBrief()).toBeNull();
    expect(await loadBrief({})).toBeNull();
    expect(await loadBrief({ text: null, file: undefined, editor: false })).toBeNull();
  });

  test("loads inline text without parsing YAML frontmatter and allows empty string", async () => {
    const withFence = "---\nforeach:\n  env: [dev, prod]\n---\nRun tests\n";
    expect(await loadBrief({ text: withFence })).toEqual({
      body: withFence,
      frontmatter: null,
    });

    expect(await loadBrief({ text: "" })).toEqual({
      body: "",
      frontmatter: null,
    });
  });

  test("loads a brief file with YAML frontmatter (--- and ... fences, CRLF, empty, missing fence)", async () => {
    const dir = await makeTempDir();

    const dashFile = join(dir, "dash.md");
    await writeFile(
      dashFile,
      "---\ntitle: Release\nforeach:\n  region:\n    - us\n    - eu\n---\nDeploy to {{ region }}\n",
      "utf8",
    );
    expect(await loadBrief({ file: dashFile })).toEqual({
      frontmatter: { title: "Release", foreach: { region: ["us", "eu"] } },
      body: "Deploy to {{ region }}\n",
    });

    const dotsFile = join(dir, "dots.md");
    await writeFile(dotsFile, "---\nowner: core\n...\nAudit the module\n", "utf8");
    expect(await loadBrief({ file: dotsFile })).toEqual({
      frontmatter: { owner: "core" },
      body: "Audit the module\n",
    });

    const crlfFile = join(dir, "crlf.md");
    await writeFile(crlfFile, "---\r\nenv: staging\r\n---\r\nLine 1\r\nLine 2\r\n", "utf8");
    expect(await loadBrief({ file: crlfFile })).toEqual({
      frontmatter: { env: "staging" },
      body: "Line 1\r\nLine 2\r\n",
    });

    const unclosedFile = join(dir, "unclosed.md");
    const unclosedContent = "---\nkey: value\nStill part of body\n";
    await writeFile(unclosedFile, unclosedContent, "utf8");
    expect(await loadBrief({ file: unclosedFile })).toEqual({
      frontmatter: null,
      body: unclosedContent,
    });

    const emptyFmFile = join(dir, "empty-fm.md");
    await writeFile(emptyFmFile, "---\n---\nBody only\n", "utf8");
    expect(await loadBrief({ file: emptyFmFile })).toEqual({
      frontmatter: null,
      body: "Body only\n",
    });

    const plainFile = join(dir, "plain.md");
    await writeFile(plainFile, "Just a plain brief.\n", "utf8");
    expect(await loadBrief({ file: plainFile })).toEqual({
      frontmatter: null,
      body: "Just a plain brief.\n",
    });
  });

  test("rejects malformed YAML, non-mapping frontmatter, and nonexistent brief files", async () => {
    const dir = await makeTempDir();

    const malformedFile = join(dir, "malformed.md");
    await writeFile(malformedFile, "---\nfoo: [unclosed\n---\nbody\n", "utf8");
    await expectLaneErrorAsync(
      loadBrief({ file: malformedFile }),
      "error",
      /^Failed to parse YAML frontmatter/,
    );

    const sequenceFile = join(dir, "sequence.md");
    await writeFile(sequenceFile, "---\n- alpha\n- beta\n---\nbody\n", "utf8");
    await expectLaneErrorAsync(
      loadBrief({ file: sequenceFile }),
      "error",
      /^Failed to parse YAML frontmatter/,
    );

    expectLaneErrorSync(
      () => parseBriefDocument("---\nscalar-only\n---\nbody\n"),
      "error",
      /^Failed to parse YAML frontmatter/,
    );

    await expectLaneErrorAsync(
      loadBrief({ file: join(dir, "does-not-exist.md") }),
      "error",
      /^Failed to read prompt file:/,
    );

    const invalidUtf8File = join(dir, "invalid-utf8.md");
    await writeFile(invalidUtf8File, Buffer.from([0xff, 0xfe, 0x80, 0x81]));
    await expectLaneErrorAsync(
      loadBrief({ file: invalidUtf8File }),
      "error",
      /^Failed to read prompt file:/,
    );
  });

  test("preserves YAML frontmatter scalars as source strings and handles UTF-8 BOM before ---", async () => {
    const dir = await makeTempDir();
    const rawDoc =
      "\uFEFF---\nforeach:\n  node: [18, 20]\n  python: [3.10, 3.12]\n  flag: [true, false]\n  tilde: [~, ~]\n---\nRun {{ node }} {{ python }} {{ flag }} {{ tilde }}\n";

    const parsed = parseBriefDocument(rawDoc);
    expect(parsed).toEqual({
      frontmatter: {
        foreach: {
          node: ["18", "20"],
          python: ["3.10", "3.12"],
          flag: ["true", "false"],
          tilde: ["~", "~"],
        },
      },
      body: "Run {{ node }} {{ python }} {{ flag }} {{ tilde }}\n",
    });

    const rows = foreachFromFrontmatter(parsed.frontmatter?.foreach);
    expect(rows).toEqual([
      { flag: "true", node: "18", python: "3.10", tilde: "~" },
      { flag: "false", node: "20", python: "3.12", tilde: "~" },
    ]);

    const singleTilde = parseBriefDocument("---\nforeach:\n  tilde: [~]\n---\nBody\n");
    expect(foreachFromFrontmatter(singleTilde.frontmatter?.foreach)).toEqual([{ tilde: "~" }]);

    const bomFile = join(dir, "bom.md");
    await writeFile(
      bomFile,
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("---\nver: 3.10\n---\nHello\n")]),
    );
    expect(await loadBrief({ file: bomFile })).toEqual({
      frontmatter: { ver: "3.10" },
      body: "Hello\n",
    });
  });

  test("loads editor content via openEditor callback, parses frontmatter, trims, and rejects empty", async () => {
    const doc = await loadBrief({
      editor: true,
      openEditor: async () => "\n---\ntag: docs\n---\nWrite release notes   \n\n",
    });
    expect(doc).toEqual({
      frontmatter: { tag: "docs" },
      body: "Write release notes",
    });

    await expectLaneErrorAsync(
      loadBrief({ editor: true, openEditor: () => "" }),
      "error",
      "Aborting: prompt is empty",
    );

    await expectLaneErrorAsync(
      loadBrief({ editor: true, openEditor: async () => "   \t\r\n  " }),
      "error",
      "Aborting: prompt is empty",
    );

    await expectLaneErrorAsync(
      loadBrief({
        editor: true,
        openEditor: async () => {
          throw new Error("editor crashed");
        },
      }),
      "error",
      /^Failed to open editor or read content:/,
    );
  });

  test("runs real executable scripts via VISUAL and EDITOR, respects precedence, and cleans up temp .md files", async () => {
    const dir = await makeTempDir();
    const recordFile = join(dir, "recorded-path.txt");

    const editorScript = await writeEditorScript(
      dir,
      "editor.sh",
      `printf '%s' "$1" > "${recordFile}"
cat <<'EOF' > "$1"

---
source: editor
---
From EDITOR script   

EOF`,
    );

    const visualScript = await writeEditorScript(
      dir,
      "visual.sh",
      `printf '%s' "$1" > "${recordFile}"
cat <<'EOF' > "$1"
---
source: visual
---
From VISUAL script
EOF`,
    );

    const fromEditor = await loadBrief({
      editor: true,
      env: { EDITOR: editorScript },
    });
    expect(fromEditor).toEqual({
      frontmatter: { source: "editor" },
      body: "From EDITOR script",
    });
    const editorTmpPath = await readFile(recordFile, "utf8");
    expect(editorTmpPath.endsWith(".md")).toBe(true);
    expect(existsSync(editorTmpPath)).toBe(false);

    const fromVisual = await loadBrief({
      editor: true,
      env: { VISUAL: visualScript, EDITOR: editorScript },
    });
    expect(fromVisual).toEqual({
      frontmatter: { source: "visual" },
      body: "From VISUAL script",
    });
    const visualTmpPath = await readFile(recordFile, "utf8");
    expect(visualTmpPath.endsWith(".md")).toBe(true);
    expect(existsSync(visualTmpPath)).toBe(false);

    const blankVisualFallback = await loadBrief({
      editor: true,
      env: { VISUAL: "   ", EDITOR: editorScript },
    });
    expect(blankVisualFallback?.frontmatter).toEqual({ source: "editor" });

    const argScript = await writeEditorScript(
      dir,
      "with-args.sh",
      `flag="$1"
target="$2"
printf 'arg=%s\n' "$flag" > "$target"`,
    );
    const withArgs = await loadBrief({
      editor: true,
      env: { EDITOR: `"${argScript}" --custom` },
    });
    expect(withArgs).toEqual({
      frontmatter: null,
      body: "arg=--custom",
    });
  });

  test("real editor script rejects whitespace-only output and non-zero exit while cleaning up temp file", async () => {
    const dir = await makeTempDir();
    const recordFile = join(dir, "recorded-path.txt");

    const emptyScript = await writeEditorScript(
      dir,
      "empty.sh",
      `printf '%s' "$1" > "${recordFile}"
printf '   \n\t\n' > "$1"`,
    );
    await expectLaneErrorAsync(
      loadBrief({ editor: true, env: { EDITOR: emptyScript } }),
      "error",
      "Aborting: prompt is empty",
    );
    const emptyTmpPath = await readFile(recordFile, "utf8");
    expect(existsSync(emptyTmpPath)).toBe(false);

    const failingScript = await writeEditorScript(
      dir,
      "fail.sh",
      `printf '%s' "$1" > "${recordFile}"
exit 3`,
    );
    await expectLaneErrorAsync(
      loadBrief({ editor: true, env: { EDITOR: failingScript } }),
      "error",
      /^Failed to open editor or read content:/,
    );
    const failTmpPath = await readFile(recordFile, "utf8");
    expect(existsSync(failTmpPath)).toBe(false);
  });

  test("falls back from stale VISUAL to EDITOR, then to platform fallback on PATH, and errors when no editor exists", async () => {
    const dir = await makeTempDir();
    const editorScript = await writeEditorScript(
      dir,
      "fallback-editor.sh",
      `printf 'from working editor\n' > "$1"`,
    );

    const fromFallbackEditor = await loadBrief({
      editor: true,
      env: {
        VISUAL: join(dir, "does-not-exist-visual"),
        EDITOR: editorScript,
      },
    });
    expect(fromFallbackEditor).toEqual({
      frontmatter: null,
      body: "from working editor",
    });

    const binDir = join(dir, "bin");
    await mkdir(binDir, { recursive: true });
    await writeEditorScript(binDir, "nano", `printf 'from path nano\n' > "$1"`);

    const fromPathFallback = await loadBrief({
      editor: true,
      env: {
        VISUAL: join(dir, "missing-visual"),
        EDITOR: "missing-editor-binary",
        PATH: binDir,
      },
    });
    expect(fromPathFallback).toEqual({
      frontmatter: null,
      body: "from path nano",
    });

    await expectLaneErrorAsync(
      loadBrief({
        editor: true,
        env: {
          VISUAL: "",
          EDITOR: "",
          PATH: "",
        },
      }),
      "error",
      "Failed to open editor or read content: could not find any available editor",
    );
  });

  test("maps empty POSIX PATH segments to '.' in position and recognizes code as a Linux fallback editor", async () => {
    const dir = await makeTempDir();
    const cwdDir = join(dir, "cwd");
    const laterDir = join(dir, "later");
    await mkdir(cwdDir, { recursive: true });
    await mkdir(laterDir, { recursive: true });

    if (process.platform !== "win32") {
      await writeEditorScript(cwdDir, "nano", `printf 'from cwd empty path\\n' > "$1"`);
      await writeEditorScript(laterDir, "nano", `printf 'from later path\\n' > "$1"`);

      const origCwd = process.cwd();
      process.chdir(cwdDir);
      try {
        const leadingEmpty = await loadBrief({
          editor: true,
          env: { VISUAL: "", EDITOR: "", PATH: `:${laterDir}` },
        });
        expect(leadingEmpty).toEqual({
          frontmatter: null,
          body: "from cwd empty path",
        });

        const trailingEmpty = await loadBrief({
          editor: true,
          env: { VISUAL: "", EDITOR: "", PATH: `${laterDir}:` },
        });
        expect(trailingEmpty).toEqual({
          frontmatter: null,
          body: "from later path",
        });
      } finally {
        process.chdir(origCwd);
      }
    }

    if (process.platform === "linux") {
      const codeOnlyDir = join(dir, "code-only");
      await mkdir(codeOnlyDir, { recursive: true });
      await writeEditorScript(codeOnlyDir, "code", `printf 'from linux code fallback\\n' > "$1"`);

      const fromCode = await loadBrief({
        editor: true,
        env: { PATH: codeOnlyDir },
      });
      expect(fromCode).toEqual({
        frontmatter: null,
        body: "from linux code fallback",
      });
    }
  });

  test("rejects mutually exclusive brief flags", async () => {
    const dir = await makeTempDir();
    const file = join(dir, "brief.md");
    await writeFile(file, "hello", "utf8");

    await expectLaneErrorAsync(
      loadBrief({ text: "inline", file }),
      "error",
      "Cannot specify more than one of --prompt, --prompt-file, and --prompt-editor",
    );
    await expectLaneErrorAsync(
      loadBrief({ text: "inline", editor: true }),
      "error",
      "Cannot specify more than one of --prompt, --prompt-file, and --prompt-editor",
    );
    await expectLaneErrorAsync(
      loadBrief({ file, editor: true }),
      "error",
      "Cannot specify more than one of --prompt, --prompt-file, and --prompt-editor",
    );
    await expectLaneErrorAsync(
      loadBrief({ text: "inline", file, editor: true }),
      "error",
      "Cannot specify more than one of --prompt, --prompt-file, and --prompt-editor",
    );
  });
});

describe("foreachFromFrontmatter", () => {
  test("zips equal-length lists into rows with ASCII-sorted keys", () => {
    const rows = foreachFromFrontmatter({
      target: ["linux", "macos"],
      arch: ["x64", "arm64"],
      Build: ["debug", "release"],
    });

    expect(rows).toEqual([
      { Build: "debug", arch: "x64", target: "linux" },
      { Build: "release", arch: "arm64", target: "macos" },
    ]);
    expect(Object.keys(rows[0])).toEqual(["Build", "arch", "target"]);
    expect(Object.keys(rows[1])).toEqual(["Build", "arch", "target"]);
  });

  test("throws exact Workrex errors on invalid foreach definitions", () => {
    expectLaneErrorSync(
      () => foreachFromFrontmatter({}),
      "error",
      "foreach in frontmatter must include at least one variable",
    );

    expectLaneErrorSync(
      () => foreachFromFrontmatter({ region: [] }),
      "error",
      "foreach variables must have at least one value",
    );

    expectLaneErrorSync(
      () => foreachFromFrontmatter({ a: ["1", "2"], b: ["only-one"] }),
      "error",
      "All foreach variables must have the same number of values (expected 2, but 'b' has 1)",
    );

    expectLaneErrorSync(
      () => foreachFromFrontmatter({ a: ["west"], b: [] }),
      "error",
      "All foreach variables must have the same number of values (expected 1, but 'b' has 0)",
    );

    expectLaneErrorSync(
      () => foreachFromFrontmatter({ env: ["dev", 42] }),
      "error",
      "foreach variable 'env' must contain only strings",
    );

    expectLaneErrorSync(
      () => foreachFromFrontmatter({ env: "not-a-list" }),
      "error",
      "foreach variable 'env' must be a list of strings",
    );

    expectLaneErrorSync(
      () => foreachFromFrontmatter(["not", "a", "mapping"]),
      "error",
      "foreach in frontmatter must be a mapping",
    );
  });

  test("preserves __proto__ key as an own enumerable property without mutating prototype", () => {
    /** @type {Record<string, string[]>} */
    const input = {};
    Object.defineProperty(input, "__proto__", {
      value: ["val"],
      enumerable: true,
      writable: true,
      configurable: true,
    });

    const rows = foreachFromFrontmatter(input);
    expect(rows).toHaveLength(1);
    expect(Object.hasOwn(rows[0], "__proto__")).toBe(true);
    expect(rows[0]["__proto__"]).toBe("val");
    expect(Object.getPrototypeOf(rows[0])).toBe(Object.prototype);

    const parsed = parseBriefDocument("---\nforeach:\n  __proto__: [val]\n---\nBody\n");
    const parsedRows = foreachFromFrontmatter(parsed.frontmatter?.foreach);
    expect(Object.hasOwn(parsedRows[0], "__proto__")).toBe(true);
    expect(parsedRows[0]["__proto__"]).toBe("val");
  });
});

describe("renderBrief", () => {
  test("substitutes agent, handle, and foreach values while preserving trailing newlines", () => {
    const template = "Agent={{ agent }} Handle={{ handle }} Service={{ service }}\n\n";
    expect(
      renderBrief(template, { agent: "claude", handle: "fix-auth", service: "billing" }),
    ).toBe("Agent=claude Handle=fix-auth Service=billing\n\n");

    expect(renderBrief("No newline {{ handle }}", { handle: "feat-1" })).toBe("No newline feat-1");
  });

  test("supports slugify, lower, upper, trim, default filters, and chained filters", () => {
    expect(
      renderBrief(
        [
          "slug={{ raw | slugify }}",
          "lower={{ mixed | lower }}",
          "upper={{ mixed | upper }}",
          "trim={{ padded | trim }}",
          "trimchars={{ slashed | trim('/') }}",
          "def_null={{ missing_val | default('fallback') }}",
          "def_null_bool={{ missing_val | default('fallback', true) }}",
          "def_missing_prop={{ row.missing | default('fallback') }}",
          "def_missing_top={{ undeclared | default('fallback') }}",
          "def_falsy={{ empty_str | default('alt', true) }}",
          "def_keep={{ empty_str | default('alt') }}",
          "chain={{ padded | trim | upper | slugify }}",
        ].join("\n"),
        {
          raw: "  Hello, World! v2.0  ",
          mixed: "AbCd",
          padded: "  spaced out \t ",
          slashed: "///path/to/file///",
          missing_val: null,
          row: {},
          empty_str: "",
        },
      ),
    ).toBe(
      [
        "slug=hello-world-v2-0",
        "lower=abcd",
        "upper=ABCD",
        "trim=spaced out",
        "trimchars=path/to/file",
        "def_null=none",
        "def_null_bool=fallback",
        "def_missing_prop=fallback",
        "def_missing_top=fallback",
        "def_falsy=alt",
        "def_keep=",
        "chain=spaced-out",
      ].join("\n"),
    );
  });

  test("supports MiniJinja null repr, expressions, tests, set, list literals, filters, loop metadata, tuple unpacking, and markers", () => {
    expect(renderBrief("{{ v }}", { v: null })).toBe("none");
    expect(renderBrief("{{ obj }}", { obj: { platform: "iOS" } })).toBe('{"platform": "iOS"}');
    expect(renderBrief("{{ arr }}", { arr: ["a", 1, null] })).toBe('["a", 1, none]');

    expect(
      renderBrief(
        [
          "add={{ 2 + 3 }}",
          "sub={{ 10 - 4 }}",
          "mul={{ 3 * 4 }}",
          "div={{ 7 / 2 }}",
          "fdiv={{ 7 // 2 }}",
          "mod={{ 7 % 3 }}",
          "cat={{ 'v' ~ 2 ~ '-' ~ nil }}",
          "tern={{ 'yes' if ok else 'no' }}:{{ 'yes' if not ok else 'no' }}",
        ].join(" "),
        { nil: null, ok: true },
      ),
    ).toBe("add=5 sub=6 mul=12 div=3.5 fdiv=3 mod=1 cat=v2-none tern=yes:no");

    expectLaneErrorSync(
      () => renderBrief("{{ 5 / 0 }}", {}),
      "error",
      /^Failed to render prompt template: division by zero$/,
    );
    expectLaneErrorSync(
      () => renderBrief("{{ 5 // 0 }}", {}),
      "error",
      /^Failed to render prompt template: division by zero$/,
    );
    expectLaneErrorSync(
      () => renderBrief("{{ 5 % 0 }}", {}),
      "error",
      /^Failed to render prompt template: modulo by zero$/,
    );

    expect(
      renderBrief(
        [
          "{{ nil is none }}",
          "{{ s is not none }}",
          "{{ s is defined }}",
          "{{ nope is undefined }}",
          "{{ s is string }}",
          "{{ n is number }}",
          "{{ seq is sequence }}",
          "{{ m is mapping }}",
          "{{ t is true }}",
          "{{ f is false }}",
          "{{ f is boolean }}",
          "{{ 3 is odd }}",
          "{{ 4 is even }}",
        ].join(","),
        { nil: null, s: "hi", n: 4, seq: ["a"], m: { a: 1 }, t: true, f: false },
      ),
    ).toBe("true,true,true,true,true,true,true,true,true,true,true,true,true");

    expect(
      renderBrief(
        "{% set items_list = ['alpha', 'beta', 'gamma'] %}{{ items_list | join('-') }}|len={{ items_list | length }}|first={{ items_list | first }}|last={{ items_list | last }}",
        {},
      ),
    ).toBe("alpha-beta-gamma|len=3|first=alpha|last=gamma");

    expect(
      renderBrief(
        "{{ 'foo bar foo' | replace('foo', 'baz', 1) }}|{{ 'hello world' | title }}",
        {},
      ),
    ).toBe("baz bar foo|Hello World");

    expect(
      renderBrief(
        "{% for x in ['a', 'b', 'c'] %}{{ loop.revindex }}/{{ loop.revindex0 }}:{{ loop.previtem | default('-') }}->{{ x }}->{{ loop.nextitem | default('-') }}({{ loop.cycle('odd', 'even') }});{% endfor %}",
        {},
      ),
    ).toBe("3/2:-->a->b(odd);2/1:a->b->c(even);1/0:b->c->-(odd);");

    expect(
      renderBrief("{% for k, v in obj | items %}{{ k }}={{ v }};{% endfor %}", {
        obj: { z: 2, a: 1 },
      }),
    ).toBe("a=1;z=2;");

    expect(renderBrief("A  {%+ if true %}B{%+ endif %}  C", {})).toBe("A  B  C");
  });

  test("handles raw blocks with braces/quotes, comment-bounded Unicode whitespace trim, ASCII-only slugify, escapes, and code-point indexing", () => {
    expect(renderBrief("{% raw %}Literal {% marker{% endraw %}", {})).toBe("Literal {% marker");
    expect(renderBrief("{% raw %}Use {% it's %} here{% endraw %}", {})).toBe("Use {% it's %} here");

    expect(renderBrief("before  {# note #}{%- if true %}after{% endif %}", {})).toBe(
      "before  after",
    );
    expect(renderBrief("a\u00a0{{- b -}}\u00a0c", { b: "B" })).toBe("aBc");

    expect(renderBrief("{{ s | slugify }}", { s: "Café über naïve ß æ" })).toBe("caf-ber-na-ve");
    expect(renderBrief("{{ s | slugify }}", { s: "résumé" })).toBe("r-sum");
    expect(renderBrief("{{ s | slugify }}", { s: "Café résumé" })).toBe("caf-r-sum");

    expect(renderBrief("{{ '\\u00e9\\x41' }}", {})).toBe("éA");
    expect(renderBrief("{{ agent[0] }}:{{ agent[-1] }}:{{ agent | length }}", { agent: "😀abc" })).toBe(
      "😀:c:4",
    );
  });

  test("supports if/elif/else/endif, for/endfor with sorted ASCII keys and loop metadata, comments, raw blocks, and whitespace trim", () => {
    const branchTpl =
      "{% if tier == 'gold' %}G{% elif tier == 'silver' %}S{% else %}B{% endif %}";
    expect(renderBrief(branchTpl, { tier: "gold" })).toBe("G");
    expect(renderBrief(branchTpl, { tier: "silver" })).toBe("S");
    expect(renderBrief(branchTpl, { tier: "bronze" })).toBe("B");

    const mapLoop =
      "{% for k in items %}{% if loop.first %}[{% endif %}{{ loop.index }}:{{ k }}={{ items[k] }}{% if not loop.last %},{% endif %}{% if loop.last %}]{% endif %}{% endfor %}";
    expect(
      renderBrief(mapLoop, {
        items: { z: "last", b: "three", A: "one", a: "two" },
      }),
    ).toBe("[1:A=one,2:a=two,3:b=three,4:z=last]");

    const commentAndRaw =
      "Hello{# ignore {{ nonexistent }} #} {{- name -}} {% raw %}{{ untouched }}{% endraw %}";
    expect(renderBrief(commentAndRaw, { name: "world" })).toBe("Helloworld{{ untouched }}");
  });

  test("renders Workrex default branch template", () => {
    const defaultBranchTemplate =
      "{{ base_name }}{%- if agent -%}-{{ agent | slugify }}{%- endif -%}{%- for key in foreach_vars -%}-{{ foreach_vars[key] | slugify }}{%- endfor -%}{%- if num -%}-{{ num }}{%- endif -%}";

    expect(
      renderBrief(defaultBranchTemplate, {
        base_name: "feature/oauth",
        agent: "Claude Opus",
        foreach_vars: { z_region: "US East", a_env: "Prod!" },
        num: 2,
      }),
    ).toBe("feature/oauth-claude-opus-prod-us-east-2");

    expect(
      renderBrief(defaultBranchTemplate, {
        base_name: "fix-login",
        agent: null,
        foreach_vars: {},
        num: null,
      }),
    ).toBe("fix-login");
  });

  test("throws LaneError on undefined variables, syntax errors, and unknown filters", () => {
    expectLaneErrorSync(
      () => renderBrief("Hello {{ missing_b }} and {{ missing_a }}", { known: "ok" }),
      "error",
      /^Template uses undefined variables: missing_a, missing_b\nAvailable variables: known$/,
    );

    expectLaneErrorSync(
      () => renderBrief("Hello {{ unclosed", {}),
      "error",
      /^Failed to render prompt template:/,
    );

    expectLaneErrorSync(
      () => renderBrief("{% if ok %}missing endif", { ok: true }),
      "error",
      /^Failed to render prompt template:/,
    );

    expectLaneErrorSync(
      () => renderBrief("{{ name | unknown_filter }}", { name: "lane" }),
      "error",
      /^Failed to render prompt template: unknown filter 'unknown_filter'/,
    );

    expectLaneErrorSync(
      () => renderBrief("{{ row.missing.name }}", { row: {} }),
      "error",
      /^Failed to render prompt template: cannot access property on undefined or none$/,
    );

    expectLaneErrorSync(
      () => renderBrief("{{ row.missing }}", { row: {} }),
      "error",
      "Template uses undefined variable or property",
    );
  });

  test("shares enclosing scope for {% set %} inside {% if %} while isolating sibling branches", () => {
    expect(
      renderBrief('{% set x = "outer" %}{% if true %}{% set x = "inner" %}{% endif %}{{ x }}', {}),
    ).toBe("inner");

    const branchAssign =
      '{% if flag %}{% set label = "yes" %}{% else %}{% set label = "no" %}{% endif %}{{ label }}';
    expect(renderBrief(branchAssign, { flag: true })).toBe("yes");
    expect(renderBrief(branchAssign, { flag: false })).toBe("no");

    expectLaneErrorSync(
      () => renderBrief("{% if false %}{% set a = 1 %}{% else %}{{ a }}{% endif %}", {}),
      "error",
      /^Template uses undefined variables: a\nAvailable variables: $/,
    );
  });

  test("matches MiniJinja loop boundaries, nested default paths, else-less inline conditionals, ASCII slugify, and Euclidean/float arithmetic", () => {
    expect(
      renderBrief(
        '{% for i in ["x", "y"] %}[{{ loop.previtem }}:{{ i }}:{{ loop.nextitem }}]{% endfor %}',
        {},
      ),
    ).toBe("[:x:y][x:y:]");

    expect(
      renderBrief(
        '{% for i in ["x", "y"] %}[{{ loop.previtem | default("none-prev") }}:{{ i }}:{{ loop.nextitem | default("none-next") }}]{% endfor %}',
        {},
      ),
    ).toBe("[none-prev:x:y][x:y:none-next]");

    expect(renderBrief('{{ row.missing.name | default("fallback") }}', { row: {} })).toBe(
      "fallback",
    );
    expect(renderBrief('{{ missing.name | default("fallback") }}', {})).toBe("fallback");

    expect(renderBrief("{{ ('-debug' if agent) | default('-normal') }}", { agent: null })).toBe(
      "-normal",
    );
    expect(renderBrief("{{ '-debug' if agent }}", { agent: null })).toBe("");
    expect(renderBrief("{{ '-debug' if agent }}", { agent: "claude" })).toBe("-debug");

    expect(renderBrief('{{ "Café résumé" | slugify }}', {})).toBe("caf-r-sum");

    expect(
      renderBrief(
        [
          "{{ -7 // 3 }}",
          "{{ -7 % 3 }}",
          "{{ 7 // -3 }}",
          "{{ 7 % -3 }}",
          "{{ -7 // -3 }}",
          "{{ -7 % -3 }}",
          "{{ 10 / 5 }}",
          "{{ 2.0 }}",
          "{{ 1.5 + 0.5 }}",
        ].join("|"),
        {},
      ),
    ).toBe("-3|2|-2|1|3|2|2.0|2.0|2.0");
  });
});

describe("placeBrief", () => {
  test("writes brief via io.put, returns fixed sentence without embedding body, and never overwrites with same now", async () => {
    const dir = await makeTempDir();
    const { io, putCalls } = createTrackedIo(dir);
    const fixedNow = new Date("2026-12-08T10:20:30.400Z");

    const body1 = "Secret instructions line 1\nWith `backticks` and $DOLLARS\n";
    const body2 = "Second brief body\n";

    const sentence1 = await placeBrief(io, { workingDir: dir, text: body1, now: fixedNow });
    const sentence2 = await placeBrief(io, { workingDir: dir, text: body2, now: fixedNow });

    const rel1 = extractRelBriefPath(sentence1);
    const rel2 = extractRelBriefPath(sentence2);
    expect(rel1).not.toBe(rel2);
    const m1 = /^\.lane\/brief-20261208T102030400Z-(\d+)-([a-f0-9]{16})\.md$/.exec(rel1);
    const m2 = /^\.lane\/brief-20261208T102030400Z-(\d+)-([a-f0-9]{16})\.md$/.exec(rel2);
    expect(m1).not.toBeNull();
    expect(m2).not.toBeNull();
    expect(Number(/** @type {RegExpExecArray} */ (m2)[1])).toBe(
      Number(/** @type {RegExpExecArray} */ (m1)[1]) + 1,
    );
    expect(sentence1).not.toContain("Secret instructions");
    expect(sentence2).not.toContain("Second brief");

    expect(await readFile(join(dir, rel1), "utf8")).toBe(body1);
    expect(await readFile(join(dir, rel2), "utf8")).toBe(body2);

    const putTargets = putCalls.map((c) => c.hostPath);
    expect(putTargets).toContain(join(dir, rel1));
    expect(putTargets).toContain(join(dir, rel2));

    const laneEntries = await readdir(join(dir, ".lane"));
    expect(laneEntries.length).toBe(2);
  });

  test("appends .lane/ to .git/info/exclude exactly once in a real git repo", async () => {
    const { repoDir, io } = await initTempGitRepo();
    const excludePath = join(repoDir, ".git", "info", "exclude");
    await writeFile(excludePath, "# existing rule\n*.log", "utf8");

    const s1 = await placeBrief(io, { workingDir: repoDir, text: "first" });
    const s2 = await placeBrief(io, { workingDir: repoDir, text: "second" });

    expect(extractRelBriefPath(s1)).not.toBe(extractRelBriefPath(s2));

    const excludeContent = await readFile(excludePath, "utf8");
    const laneLines = excludeContent.split(/\r?\n/).filter((line) => line.trim() === ".lane/");
    expect(laneLines).toEqual([".lane/"]);
    expect(excludeContent).toContain("# existing rule\n*.log\n# lane brief files\n.lane/\n");
  });

  test("appends .lane/ to the main repo info/exclude in a linked git worktree and from a nested subdirectory", async () => {
    const { repoDir, io } = await initTempGitRepo();
    const wtRoot = await makeTempDir("lane-session-wt-parent-");
    const wtPath = join(wtRoot, "feature-wt");
    await git(io, repoDir, ["worktree", "add", "-b", "feature/wt", wtPath]);

    const subDir = join(wtPath, "packages", "web");
    await mkdir(subDir, { recursive: true });

    const s1 = await placeBrief(io, { workingDir: wtPath, text: "wt root brief" });
    const s2 = await placeBrief(io, { workingDir: subDir, text: "wt subdir brief" });

    expect(await readFile(join(wtPath, extractRelBriefPath(s1)), "utf8")).toBe("wt root brief");
    expect(await readFile(join(subDir, extractRelBriefPath(s2)), "utf8")).toBe("wt subdir brief");

    const mainExcludePath = join(repoDir, ".git", "info", "exclude");
    const excludeContent = await readFile(mainExcludePath, "utf8");
    const laneLines = excludeContent.split(/\r?\n/).filter((line) => line.trim() === ".lane/");
    expect(laneLines).toEqual([".lane/"]);
  });

  test("places brief cleanly outside a git repository without throwing", async () => {
    const plainDir = await makeTempDir("lane-session-nogit-");
    const { io } = createTrackedIo(plainDir);

    const sentence = await placeBrief(io, { workingDir: plainDir, text: "standalone brief" });
    const rel = extractRelBriefPath(sentence);
    expect(await readFile(join(plainDir, rel), "utf8")).toBe("standalone brief");
  });

  test("matches .lane/ exactly in info/exclude, preserves trailing spaces and POSIX backslashes, and wraps staging errors", async () => {
    const { repoDir, io } = await initTempGitRepo();
    const excludePath = join(repoDir, ".git", "info", "exclude");
    await writeFile(excludePath, " .lane/\n", "utf8");

    await placeBrief(io, { workingDir: repoDir, text: "leading-space test" });
    const updatedExclude = await readFile(excludePath, "utf8");
    expect(updatedExclude).toBe(" .lane/\n# lane brief files\n.lane/\n");

    /** @type {Array<{ hostPath: string, content: string }>} */
    const mockPuts = [];
    /** @type {string[]} */
    const mockReads = [];
    /** @type {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io} */
    const mockIo = {
      os: "linux",
      async exec() {
        return { code: 0, stdout: ".git-dir \n", stderr: "" };
      },
      async put(localPath, hostPath) {
        mockPuts.push({ hostPath, content: await readFile(localPath, "utf8") });
      },
      async read(hostPath) {
        mockReads.push(hostPath);
        return "";
      },
      shellArgv(text) {
        return shellArgvFor("linux", text);
      },
    };

    const posixBackslashDir = "/tmp/repo\\dir";
    const sentence = await placeBrief(mockIo, {
      workingDir: posixBackslashDir,
      text: "posix backslash body",
    });
    const rel = extractRelBriefPath(sentence);
    expect(mockPuts[0].hostPath).toBe(`/tmp/repo\\dir/${rel}`);
    expect(mockReads).toEqual(["/tmp/repo\\dir/.git-dir /info/exclude"]);
    expect(mockPuts[1].hostPath).toBe("/tmp/repo\\dir/.git-dir /info/exclude");

    const origTmpdir = process.env.TMPDIR;
    const missingTmp = join(repoDir, "nonexistent-tmpdir");
    process.env.TMPDIR = missingTmp;
    try {
      await expectLaneErrorAsync(
        placeBrief(mockIo, { workingDir: repoDir, text: "will fail staging" }),
        "error",
        /^Failed to stage temporary file/,
      );
    } finally {
      if (origTmpdir === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = origTmpdir;
      }
    }
  });
});

describe("formatAgentLaunchLine and deliverToAgent", () => {
  test("quotes env in sorted key order, escapes special chars and quotes, and expands copilot --interactive={prompt} as one token", () => {
    const claudeLaunch = resolveAgent(
      {
        custom: {
          command: "claude --system-prompt \"it's $HOME\"",
          type: "claude",
          args: [],
          env: {
            Z_VAR: "two words",
            A_VAR: "simple",
            M_VAR: "it's quoted",
          },
        },
      },
      "custom",
    );

    const line = formatAgentLaunchLine(
      claudeLaunch,
      "Read and follow the instructions in .lane/brief-1.md.",
    );
    expect(line).toBe(
      "env A_VAR=simple M_VAR='it'\\''s quoted' Z_VAR='two words' claude --system-prompt 'it'\\''s $HOME' -- 'Read and follow the instructions in .lane/brief-1.md.'",
    );

    const copilotLaunch = resolveAgent({}, "copilot");
    const copilotLine = formatAgentLaunchLine(
      copilotLaunch,
      "Read and follow the instructions in .lane/brief-2.md.",
    );
    expect(copilotLine).toBe(
      "copilot '--interactive=Read and follow the instructions in .lane/brief-2.md.'",
    );

    const dollarSentence = "Check $& and $$ literally";
    expect(formatAgentLaunchLine(resolveAgent({}, "claude"), dollarSentence)).toBe(
      "claude -- 'Check $& and $$ literally'",
    );
    expect(formatAgentLaunchLine(copilotLaunch, dollarSentence)).toBe(
      "copilot '--interactive=Check $& and $$ literally'",
    );

    expect(shellQuote("")).toBe("''");
  });

  test("deliverToAgent respects input type vs paste and bangDelay on leading !", async () => {
    const driver = createTestDriver();
    const session = await driver.open(null, {
      name: "test",
      cwd: "/tmp",
      windows: [{ panes: [{ run: "claude", agent: true }] }],
      mode: "window",
      focus: true,
    });

    const claudeLaunch = resolveAgent({}, "claude");
    const started = Date.now();
    await deliverToAgent(driver, session, "!echo hi", claudeLaunch, { bangDelayMs: 25 });
    const elapsed = Date.now() - started;

    expect(elapsed).toBeGreaterThanOrEqual(15);
    expect(driver.calls.send).toEqual([
      { session, text: "!", opts: { submit: false, paste: false } },
      { session, text: "echo hi", opts: { submit: true, paste: false } },
    ]);

    driver.calls.send.length = 0;
    await deliverToAgent(driver, session, "normal text", claudeLaunch, { bangDelayMs: 25 });
    expect(driver.calls.send).toEqual([
      { session, text: "normal text", opts: { submit: true, paste: false } },
    ]);

    driver.calls.send.length = 0;
    const codexLaunch = resolveAgent({}, "codex");
    await deliverToAgent(driver, session, "!paste text", { ...codexLaunch, bangDelay: true });
    expect(driver.calls.send).toEqual([
      { session, text: "!paste text", opts: { submit: true, paste: true } },
    ]);
  });
});

describe("startSession", () => {
  test("starts session without and with a brief, recording OpenOpts, disk brief, and launch record", async () => {
    const dir = await makeTempDir();
    const { io } = createTrackedIo(dir, { os: "linux" });
    const driver = createTestDriver();
    const fixedNow = new Date("2026-12-08T15:00:00.000Z");
    const claudeLaunch = resolveAgent(
      {
        work: {
          command: "claude --model sonnet",
          type: "claude",
          args: [],
          env: { Z_KEY: "has space", A_KEY: "plain" },
        },
      },
      "work",
    );

    const noBrief = await startSession(driver, io, {
      host: null,
      name: "alpha",
      cwd: dir,
      worktree: dir,
      launch: claudeLaunch,
      layout: makeLayout(),
      env: { LANE_HANDLE: "alpha" },
      now: fixedNow,
    });

    expect(noBrief.launch).toEqual({
      at: "2026-12-08T15:00:00.000Z",
      prompted: false,
    });
    expect(driver.calls.open).toHaveLength(1);
    expect(driver.calls.open[0].opts).toEqual({
      name: "alpha",
      cwd: dir,
      env: { LANE_HANDLE: "alpha" },
      windows: [
        {
          panes: [
            {
              focus: true,
              agent: true,
              run: "env A_KEY=plain Z_KEY='has space' claude --model sonnet",
            },
          ],
        },
      ],
      mode: "window",
      after: "current",
      focus: true,
    });
    expect(driver.calls.focus).toHaveLength(0);
    expect(driver.calls.split).toHaveLength(0);
    expect(driver.calls.close).toHaveLength(0);

    const briefBody = "Implement unit 42 tests.\n";
    const withBrief = await startSession(driver, io, {
      host: null,
      name: "beta",
      cwd: dir,
      worktree: dir,
      launch: claudeLaunch,
      brief: briefBody,
      layout: makeLayout(),
      now: fixedNow,
    });

    expect(withBrief.launch).toEqual({
      at: "2026-12-08T15:00:00.000Z",
      prompted: true,
    });
    const runLine = driver.calls.open[1].opts.windows[0].panes[0].run;
    expect(runLine).toBeDefined();
    const m = /-- '(Read and follow the instructions in (\.lane\/brief-[^']+\.md)\.)'$/.exec(
      /** @type {string} */ (runLine),
    );
    expect(m).not.toBeNull();
    expect(await readFile(join(dir, /** @type {RegExpExecArray} */ (m)[2]), "utf8")).toBe(
      briefBody,
    );
  });

  test("handles deferred prompt delivery when launch.prompt is null (type, paste, and timeout)", async () => {
    const dir = await makeTempDir();
    const { io } = createTrackedIo(dir, { os: "linux" });
    const fixedNow = new Date("2026-12-08T16:00:00.000Z");

    const deferredTypeLaunch = {
      ...resolveAgent({}, "claude"),
      prompt: null,
      input: /** @type {"type"} */ ("type"),
    };

    const driverType = createTestDriver();
    const origOpenType = driverType.open.bind(driverType);
    driverType.open = async (host, openOpts) => {
      const ref = await origOpenType(host, openOpts);
      driverType.enqueueStatus(ref, [null, null, { state: "waiting" }]);
      return ref;
    };

    const resType = await startSession(driverType, io, {
      host: null,
      name: "deferred-type",
      cwd: dir,
      worktree: dir,
      launch: deferredTypeLaunch,
      brief: "Deferred type brief",
      layout: makeLayout(),
      now: fixedNow,
      readyPollMs: 5,
      readyTimeoutMs: 500,
    });

    expect(resType.launch).toEqual({ at: fixedNow.toISOString(), prompted: true });
    expect(driverType.calls.open[0].opts.windows[0].panes[0].run).toBe("claude");
    expect(driverType.calls.send).toHaveLength(1);
    expect(driverType.calls.send[0].session).toBe(resType.session);
    expect(driverType.calls.send[0].opts).toEqual({ submit: true, paste: false });
    const relType = extractRelBriefPath(driverType.calls.send[0].text);
    expect(await readFile(join(dir, relType), "utf8")).toBe("Deferred type brief");

    const deferredPasteLaunch = {
      ...resolveAgent({}, "codex"),
      prompt: null,
      input: /** @type {"paste"} */ ("paste"),
    };
    const driverPaste = createTestDriver();
    const origOpenPaste = driverPaste.open.bind(driverPaste);
    driverPaste.open = async (host, openOpts) => {
      const ref = await origOpenPaste(host, openOpts);
      driverPaste.enqueueStatus(ref, [null, { state: "working" }]);
      return ref;
    };

    await startSession(driverPaste, io, {
      host: null,
      name: "deferred-paste",
      cwd: dir,
      worktree: dir,
      launch: deferredPasteLaunch,
      brief: "Deferred paste brief",
      layout: makeLayout(),
      now: fixedNow,
      readyPollMs: 5,
      readyTimeoutMs: 500,
    });

    expect(driverPaste.calls.send).toHaveLength(1);
    expect(driverPaste.calls.send[0].opts).toEqual({ submit: true, paste: true });

    const driverTimeout = createTestDriver();
    const origOpenTimeout = driverTimeout.open.bind(driverTimeout);
    driverTimeout.open = async (host, openOpts) => {
      const ref = await origOpenTimeout(host, openOpts);
      driverTimeout.setStatus(ref, null);
      return ref;
    };

    await expectLaneErrorAsync(
      startSession(driverTimeout, io, {
        host: null,
        name: "deferred-timeout",
        cwd: dir,
        worktree: dir,
        launch: deferredTypeLaunch,
        brief: "Will time out",
        layout: makeLayout(),
        now: fixedNow,
        readyPollMs: 5,
        readyTimeoutMs: 20,
      }),
      "timeout",
      /Timed out waiting for agent/,
    );
    expect(driverTimeout.calls.send).toHaveLength(0);

    const driverSlowStatus = createTestDriver();
    const origStatus = driverSlowStatus.status.bind(driverSlowStatus);
    driverSlowStatus.status = async (session) => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      await origStatus(session);
      return { state: "waiting" };
    };

    await expectLaneErrorAsync(
      startSession(driverSlowStatus, io, {
        host: null,
        name: "deferred-slow-status",
        cwd: dir,
        worktree: dir,
        launch: deferredTypeLaunch,
        brief: "Slow status probe",
        layout: makeLayout(),
        now: fixedNow,
        readyPollMs: 5,
        readyTimeoutMs: 15,
      }),
      "timeout",
      /Timed out waiting for agent/,
    );
    expect(driverSlowStatus.calls.send).toHaveLength(0);
  });

  test("resolves <agent:name>, <agent:name> --extra with resume, <agent> --extra, known CLI, and literal lane-agent env inheritance", async () => {
    const dir = await makeTempDir();
    const { io } = createTrackedIo(dir, { os: "linux" });
    const driver = createTestDriver();

    const agents = {
      reviewer: {
        command: "claude --model opus",
        type: "claude",
        args: ["--permission-mode", "plan"],
        env: { REVIEW_MODE: "1" },
      },
    };
    const primaryLaunch = resolveAgent(
      {
        main: {
          command: "claude --model sonnet",
          type: "claude",
          args: [],
          env: { SHARED_KEY: "from-launch", OVERRIDE_KEY: "from-launch" },
        },
      },
      "main",
    );

    await startSession(driver, io, {
      host: null,
      name: "multi-agent",
      cwd: dir,
      worktree: dir,
      launch: primaryLaunch,
      agents,
      agentOpts: { resume: true },
      layout: makeLayout({
        windows: [
          {
            name: null,
            panes: [
              makePane({ command: "<agent:reviewer>" }),
              makePane({ command: "<agent:reviewer> --extra flag", split: "horizontal" }),
              makePane({ command: "<agent> --verbose", split: "vertical" }),
              makePane({ command: "codex --yolo", split: "vertical" }),
              makePane({
                command: "OVERRIDE_KEY=from-pane claude --debug",
                split: "vertical",
              }),
            ],
          },
        ],
      }),
    });

    const panes = driver.calls.open[0].opts.windows[0].panes;
    expect(panes.map((p) => p.agent)).toEqual([true, true, true, true, true]);
    expect(panes[0].run).toBe(
      "env REVIEW_MODE=1 claude --model opus --permission-mode plan --continue",
    );
    expect(panes[1].run).toBe(
      "env REVIEW_MODE=1 claude --model opus --permission-mode plan --extra flag --continue",
    );
    expect(panes[2].run).toBe(
      "env OVERRIDE_KEY=from-launch SHARED_KEY=from-launch claude --model sonnet --verbose --continue",
    );
    expect(panes[3].run).toBe("codex --yolo");
    expect(panes[4].run).toBe(
      "env SHARED_KEY=from-launch OVERRIDE_KEY=from-pane claude --model sonnet --debug",
    );
  });

  test("routes <agent> <extra> through resolveAgent before fork/resume without duplicating launchFlags", async () => {
    const dir = await makeTempDir();
    const { io } = createTrackedIo(dir, { os: "linux" });
    const driver = createTestDriver();
    const codexLaunch = resolveAgent({}, "codex");

    await startSession(driver, io, {
      host: null,
      name: "codex-fork",
      cwd: dir,
      worktree: dir,
      launch: codexLaunch,
      agentOpts: { fork: { session: "s1", worktree: "/tmp/wt" } },
      layout: makeLayout({
        windows: [
          {
            name: null,
            panes: [
              makePane({ command: "<agent> --model o3" }),
              makePane({ command: "<agent> --no-daemon", split: "horizontal" }),
            ],
          },
        ],
      }),
    });

    const panes = driver.calls.open[0].opts.windows[0].panes;
    expect(panes[0].run).toBe("codex --no-daemon --model o3 fork -C /tmp/wt s1");
    expect(panes[1].run).toBe("codex --no-daemon fork -C /tmp/wt s1");
  });

  test("keeps compound shell commands non-agent and preserves raw POSIX literal agent commands with env prefix and prompt", async () => {
    const dir = await makeTempDir();
    const { io } = createTrackedIo(dir, { os: "linux" });
    const driver = createTestDriver();
    const claudeLaunch = resolveAgent(
      {
        main: {
          command: "claude --model sonnet",
          type: "claude",
          args: [],
          env: { SHARED_KEY: "from-launch" },
        },
      },
      "main",
    );

    await startSession(driver, io, {
      host: null,
      name: "compound-and-literal",
      cwd: dir,
      worktree: dir,
      launch: claudeLaunch,
      brief: "Review PR",
      layout: makeLayout({
        windows: [
          {
            name: null,
            panes: [
              makePane({ command: "claude --version && clear" }),
              makePane({ command: "claude | tee out.log", split: "horizontal" }),
              makePane({ command: "claude; echo done", split: "vertical" }),
              makePane({ command: 'claude --model "$REVIEW_MODEL"', split: "vertical" }),
            ],
          },
        ],
      }),
    });

    const panes = driver.calls.open[0].opts.windows[0].panes;
    expect(panes[0]).toMatchObject({ run: "claude --version && clear" });
    expect(panes[0].agent).toBeUndefined();
    expect(panes[1]).toMatchObject({ run: "claude | tee out.log" });
    expect(panes[1].agent).toBeUndefined();
    expect(panes[2]).toMatchObject({ run: "claude; echo done" });
    expect(panes[2].agent).toBeUndefined();

    expect(panes[3].agent).toBe(true);
    expect(panes[3].run).toMatch(
      /^env SHARED_KEY=from-launch claude --model sonnet --model "\$REVIEW_MODEL" -- 'Read and follow the instructions in \.lane\/brief-/,
    );

    await expectLaneErrorAsync(
      startSession(createTestDriver(), io, {
        host: null,
        name: "compound-only-brief",
        cwd: dir,
        worktree: dir,
        launch: claudeLaunch,
        brief: "Should fail",
        layout: makeLayout({
          windows: [{ name: null, panes: [makePane({ command: "claude --version && clear" })] }],
        }),
      }),
      "error",
      /Prompt provided, but no pane is configured to run the agent 'main'/,
    );
  });

  test("trims YAML block-scalar newlines and inserts prompts before unquoted inline # comments", async () => {
    const dir = await makeTempDir();
    const { io } = createTrackedIo(dir, { os: "linux" });
    const driver = createTestDriver();
    const claudeLaunch = resolveAgent({}, "claude");

    await startSession(driver, io, {
      host: null,
      name: "block-scalar-and-comments",
      cwd: dir,
      worktree: dir,
      launch: claudeLaunch,
      brief: "Check block scalars and comments",
      layout: makeLayout({
        windows: [
          {
            name: null,
            panes: [
              makePane({ command: "claude --model opus\n" }),
              makePane({ command: "<agent>\r\n", split: "horizontal" }),
              makePane({ command: 'claude --model "$M" # start agent', split: "vertical" }),
              makePane({ command: 'claude --tag "#1"', split: "vertical" }),
            ],
          },
        ],
      }),
    });

    const panes = driver.calls.open[0].opts.windows[0].panes;
    expect(panes.map((p) => p.agent)).toEqual([true, true, true, true]);
    expect(panes[0].run).toMatch(
      /^claude --model opus -- 'Read and follow the instructions in \.lane\/brief-[A-Za-z0-9]+-\d+-[a-f0-9]{16}\.md\.'$/,
    );
    expect(panes[1].run).toMatch(
      /^claude -- 'Read and follow the instructions in \.lane\/brief-[A-Za-z0-9]+-\d+-[a-f0-9]{16}\.md\.'$/,
    );
    expect(panes[2].run).toMatch(
      /^claude --model "\$M" -- 'Read and follow the instructions in \.lane\/brief-[A-Za-z0-9]+-\d+-[a-f0-9]{16}\.md\.' # start agent$/,
    );
    expect(panes[3].run).toMatch(
      /^claude --tag "#1" -- 'Read and follow the instructions in \.lane\/brief-[A-Za-z0-9]+-\d+-[a-f0-9]{16}\.md\.'$/,
    );
  });

  test("recognizes compound agent commands in resolvePaneConfiguration without injecting <agent> into adjacent empty panes", async () => {
    const dir = await makeTempDir();
    const { io } = createTrackedIo(dir, { os: "linux" });
    const driver = createTestDriver();
    const launch = resolveAgent({}, "claude");

    const inputPanes = [
      makePane({ command: "claude --continue || claude" }),
      makePane({ command: null, split: "horizontal" }),
    ];
    const configured = resolvePaneConfiguration(inputPanes, launch);
    expect(configured[0].command).toBe("claude --continue || claude");
    expect(configured[1].command).toBeNull();

    const res = await startSession(driver, io, {
      host: null,
      name: "compound-no-inject",
      cwd: dir,
      worktree: dir,
      launch,
      layout: makeLayout({
        windows: [{ name: null, panes: inputPanes }],
      }),
    });

    expect(res.launch).toBeNull();
    expect(driver.calls.open[0].opts.windows[0].panes).toEqual([
      { run: "claude --continue || claude" },
      { split: "horizontal" },
    ]);
  });

  test("handles quoted executable paths, inline env overrides, and known-agent opts.agents env prefixes on POSIX and Windows", async () => {
    const dir = await makeTempDir();
    const { io: linuxIo } = createTrackedIo(dir, { os: "linux" });
    const { io: winIo } = createTrackedIo(dir, { os: "windows" });

    const configuredLaunch = resolveAgent(
      {
        main: {
          command: "claude",
          type: "claude",
          args: ["--permission-mode", "plan"],
          env: { SHARED_KEY: "from-launch", OVERRIDE_KEY: "from-launch" },
        },
      },
      "main",
      { resume: true },
    );
    const agents = {
      codex: {
        command: "codex",
        type: "codex",
        args: ["--profile", "fast"],
        env: { CODEX_TOKEN: "secret" },
      },
    };

    const linuxDriver = createTestDriver();
    await startSession(linuxDriver, linuxIo, {
      host: null,
      name: "quoted-and-known-posix",
      cwd: dir,
      worktree: dir,
      launch: configuredLaunch,
      agents,
      layout: makeLayout({
        windows: [
          {
            name: null,
            panes: [
              makePane({ command: '"/path/to/claude" --model "$REVIEW_MODEL"' }),
              makePane({ command: "OVERRIDE_KEY=from-pane claude --debug", split: "horizontal" }),
              makePane({ command: 'codex --model "$M"', split: "vertical" }),
            ],
          },
        ],
      }),
    });

    const linuxPanes = linuxDriver.calls.open[0].opts.windows[0].panes;
    expect(linuxPanes.map((p) => p.agent)).toEqual([true, true, true]);
    expect(linuxPanes[0].run).toBe(
      'env OVERRIDE_KEY=from-launch SHARED_KEY=from-launch "/path/to/claude" --model "$REVIEW_MODEL"',
    );
    expect(linuxPanes[1].run).toBe(
      "env SHARED_KEY=from-launch OVERRIDE_KEY=from-pane claude --permission-mode plan --continue --debug",
    );
    expect(linuxPanes[2].run).toBe(
      'env CODEX_TOKEN=secret codex --no-daemon --profile fast --model "$M"',
    );

    const nullLaunchDriver = createTestDriver();
    await startSession(nullLaunchDriver, linuxIo, {
      host: null,
      name: "known-codex-null-launch-posix",
      cwd: dir,
      worktree: dir,
      launch: null,
      agents,
      layout: makeLayout({
        windows: [{ name: null, panes: [makePane({ command: 'codex --model "$M"' })] }],
      }),
    });
    expect(nullLaunchDriver.calls.open[0].opts.windows[0].panes[0]).toMatchObject({
      agent: true,
      run: 'env CODEX_TOKEN=secret codex --no-daemon --profile fast --model "$M"',
    });

    const winDriver = createTestDriver();
    await startSession(winDriver, winIo, {
      host: null,
      name: "known-codex-win",
      cwd: dir,
      worktree: dir,
      launch: null,
      agents,
      layout: makeLayout({
        windows: [{ name: null, panes: [makePane({ command: 'codex --model "$M"' })] }],
      }),
    });
    const winPane = winDriver.calls.open[0].opts.windows[0].panes[0];
    expect("run" in winPane).toBe(false);
    expect(winPane.agent).toBe(true);
    expect(winPane.env).toEqual({ CODEX_TOKEN: "secret" });
    expect(winPane.argv).toEqual(["codex", "--no-daemon", "--profile", "fast", "--model", "$M"]);
  });

  test("preserves pre-resolved flags and fork/resume suffixes on <agent> <extra> when opts.agents omits launch.agent or agentOpts is empty", async () => {
    const dir = await makeTempDir();
    const { io: linuxIo } = createTrackedIo(dir, { os: "linux" });
    const { io: winIo } = createTrackedIo(dir, { os: "windows" });

    const preForkedCodex = resolveAgent({}, "codex", {
      fork: { session: "s1", worktree: "/tmp/wt" },
    });

    const dForkWithOpts = createTestDriver();
    await startSession(dForkWithOpts, linuxIo, {
      host: null,
      name: "prefork-with-opts",
      cwd: dir,
      worktree: dir,
      launch: preForkedCodex,
      agents: {},
      agentOpts: { fork: { session: "s1", worktree: "/tmp/wt" } },
      layout: makeLayout({
        windows: [
          {
            name: null,
            panes: [
              makePane({ command: "<agent> --model o3" }),
              makePane({ command: "<agent> --no-daemon --model o3", split: "horizontal" }),
            ],
          },
        ],
      }),
    });
    expect(dForkWithOpts.calls.open[0].opts.windows[0].panes[0].run).toBe(
      "codex --no-daemon --model o3 fork -C /tmp/wt s1",
    );
    expect(dForkWithOpts.calls.open[0].opts.windows[0].panes[1].run).toBe(
      "codex --no-daemon --model o3 fork -C /tmp/wt s1",
    );

    const dForkEmptyOpts = createTestDriver();
    await startSession(dForkEmptyOpts, linuxIo, {
      host: null,
      name: "prefork-empty-opts",
      cwd: dir,
      worktree: dir,
      launch: preForkedCodex,
      agents: {},
      agentOpts: {},
      layout: makeLayout({
        windows: [
          {
            name: null,
            panes: [
              makePane({ command: "<agent> --model o3" }),
              makePane({ command: "<agent> --no-daemon --model o3", split: "horizontal" }),
            ],
          },
        ],
      }),
    });
    expect(dForkEmptyOpts.calls.open[0].opts.windows[0].panes[0].run).toBe(
      "codex --no-daemon --model o3 fork -C /tmp/wt s1",
    );
    expect(dForkEmptyOpts.calls.open[0].opts.windows[0].panes[1].run).toBe(
      "codex --no-daemon --model o3 fork -C /tmp/wt s1",
    );

    const namedProfiles = {
      fast: {
        command: "claude --model haiku",
        type: "claude",
        args: [],
        env: {},
      },
    };
    const preResumedNamed = resolveAgent(namedProfiles, "fast", { resume: true });

    const dNamedOmitted = createTestDriver();
    await startSession(dNamedOmitted, winIo, {
      host: null,
      name: "named-omitted-agents",
      cwd: dir,
      worktree: dir,
      launch: preResumedNamed,
      agents: {},
      agentOpts: {},
      layout: makeLayout({
        windows: [{ name: null, panes: [makePane({ command: "<agent> --verbose" })] }],
      }),
    });
    expect(dNamedOmitted.calls.open[0].opts.windows[0].panes[0].argv).toEqual([
      "claude",
      "--model",
      "haiku",
      "--verbose",
      "--continue",
    ]);

    const dNamedEmptyOpts = createTestDriver();
    await startSession(dNamedEmptyOpts, winIo, {
      host: null,
      name: "named-empty-agent-opts",
      cwd: dir,
      worktree: dir,
      launch: preResumedNamed,
      agents: namedProfiles,
      agentOpts: {},
      layout: makeLayout({
        windows: [{ name: null, panes: [makePane({ command: "<agent> --verbose" })] }],
      }),
    });
    expect(dNamedEmptyOpts.calls.open[0].opts.windows[0].panes[0].argv).toEqual([
      "claude",
      "--model",
      "haiku",
      "--verbose",
      "--continue",
    ]);
  });

  test("does not inject <agent> into an explicit whitespace pane command", async () => {
    const launch = resolveAgent({}, "claude");
    const resolved = resolvePaneConfiguration([makePane({ command: " " })], launch);
    expect(resolved[0].command).toBe(" ");

    const dir = await makeTempDir();
    const { io } = createTrackedIo(dir, { os: "linux" });
    const driver = createTestDriver();
    const res = await startSession(driver, io, {
      host: null,
      name: "blank-cmd",
      cwd: dir,
      worktree: dir,
      launch,
      layout: makeLayout({
        windows: [{ name: null, panes: [makePane({ command: " " })] }],
      }),
    });
    expect(res.launch).toBeNull();
    expect(driver.calls.open[0].opts.windows[0].panes).toEqual([{}]);
  });

  test("selects the agent pane according to Workrex resolve_pane_configuration rules", async () => {
    const dir = await makeTempDir();
    const { io } = createTrackedIo(dir, { os: "linux" });
    const launch = resolveAgent({}, "claude");

    const d1 = createTestDriver();
    await startSession(d1, io, {
      host: null,
      name: "focused-wins",
      cwd: dir,
      worktree: dir,
      launch,
      layout: makeLayout({
        windows: [
          {
            name: null,
            panes: [
              makePane({ command: null, focus: false }),
              makePane({ command: null, focus: true, split: "horizontal" }),
            ],
          },
        ],
      }),
    });
    expect(d1.calls.open[0].opts.windows[0].panes[0].agent).toBeUndefined();
    expect(d1.calls.open[0].opts.windows[0].panes[0].run).toBeUndefined();
    expect(d1.calls.open[0].opts.windows[0].panes[1]).toMatchObject({
      focus: true,
      agent: true,
      run: "claude",
    });

    const d2 = createTestDriver();
    await startSession(d2, io, {
      host: null,
      name: "first-empty",
      cwd: dir,
      worktree: dir,
      launch,
      layout: makeLayout({
        windows: [
          {
            name: null,
            panes: [
              makePane({ command: "npm run dev", focus: true }),
              makePane({ command: null, split: "horizontal" }),
              makePane({ command: null, split: "vertical" }),
            ],
          },
        ],
      }),
    });
    expect(d2.calls.open[0].opts.windows[0].panes[0]).toMatchObject({
      run: "npm run dev",
      focus: true,
    });
    expect(d2.calls.open[0].opts.windows[0].panes[0].agent).toBeUndefined();
    expect(d2.calls.open[0].opts.windows[0].panes[1]).toMatchObject({
      agent: true,
      run: "claude",
    });
    expect(d2.calls.open[0].opts.windows[0].panes[2].agent).toBeUndefined();

    const d3 = createTestDriver();
    await startSession(d3, io, {
      host: null,
      name: "empty-list",
      cwd: dir,
      worktree: dir,
      launch,
      layout: makeLayout({ windows: [{ name: null, panes: [] }] }),
    });
    expect(d3.calls.open[0].opts.windows[0].panes).toEqual([
      { focus: true, agent: true, run: "claude" },
    ]);

    const explicitLayout = makeLayout({
      windows: [
        {
          name: null,
          panes: [
            makePane({ command: "npm run dev" }),
            makePane({ command: "npm test -- --watch", split: "horizontal" }),
          ],
        },
      ],
    });
    const d4 = createTestDriver();
    const res4 = await startSession(d4, io, {
      host: null,
      name: "explicit-only",
      cwd: dir,
      worktree: dir,
      launch,
      layout: explicitLayout,
    });
    expect(res4.launch).toBeNull();
    expect(d4.calls.open[0].opts.windows[0].panes).toEqual([
      { run: "npm run dev" },
      { split: "horizontal", run: "npm test -- --watch" },
    ]);

    await expectLaneErrorAsync(
      startSession(d4, io, {
        host: null,
        name: "explicit-with-brief",
        cwd: dir,
        worktree: dir,
        launch,
        brief: "Should fail",
        layout: explicitLayout,
      }),
      "error",
      `Prompt provided, but no pane is configured to run the agent 'claude'.\nResolved pane commands: ["npm run dev","npm test -- --watch"]\nEnsure your panes config includes '<agent>' or runs the configured agent.`,
    );
  });

  test("handles launch: null without brief, rejects brief when no pane runs an agent, and allows brief when a pane runs a known CLI or <agent:name>", async () => {
    const dir = await makeTempDir();
    const { io } = createTrackedIo(dir, { os: "linux" });
    const driver = createTestDriver();

    const plain = await startSession(driver, io, {
      host: null,
      name: "no-agent",
      cwd: dir,
      worktree: dir,
      launch: null,
      layout: makeLayout(),
    });
    expect(plain.launch).toBeNull();
    expect(driver.calls.open[0].opts.windows).toEqual([{ panes: [{}] }]);

    await expectLaneErrorAsync(
      startSession(driver, io, {
        host: null,
        name: "no-agent-brief",
        cwd: dir,
        worktree: dir,
        launch: null,
        brief: "Do the work",
        layout: makeLayout(),
      }),
      "error",
      "Prompt provided but no agent is configured to consume it. Set 'agent' in config or use -a/--agent flag.",
    );

    const knownCli = await startSession(driver, io, {
      host: null,
      name: "known-cli-pane",
      cwd: dir,
      worktree: dir,
      launch: null,
      brief: "Audit via codex",
      layout: makeLayout({
        windows: [{ name: null, panes: [makePane({ command: "codex --yolo" })] }],
      }),
    });
    expect(knownCli.launch?.prompted).toBe(true);
    expect(driver.calls.open[1].opts.windows[0].panes[0].run).toMatch(
      /^codex --yolo -- 'Read and follow the instructions in \.lane\/brief-/,
    );

    const namedAgent = await startSession(driver, io, {
      host: null,
      name: "named-agent-pane",
      cwd: dir,
      worktree: dir,
      launch: null,
      agents: { helper: { command: "copilot", type: "copilot", args: [], env: {} } },
      brief: "Audit via helper",
      layout: makeLayout({
        windows: [{ name: null, panes: [makePane({ command: "<agent:helper>" })] }],
      }),
    });
    expect(namedAgent.launch?.prompted).toBe(true);
    expect(driver.calls.open[2].opts.windows[0].panes[0].run).toMatch(
      /^copilot '--interactive=Read and follow the instructions in \.lane\/brief-/,
    );
  });

  test("returns launch: null while still returning session when driver.reportsState is false or launch.kind is null", async () => {
    const dir = await makeTempDir();
    const { io } = createTrackedIo(dir, { os: "linux" });

    const driverNoState = createTestDriver({ reportsState: false });
    const res1 = await startSession(driverNoState, io, {
      host: null,
      name: "no-state",
      cwd: dir,
      worktree: dir,
      launch: resolveAgent({}, "claude"),
      layout: makeLayout(),
    });
    expect(res1.session).toBeTruthy();
    expect(res1.launch).toBeNull();
    expect(driverNoState.calls.open[0].opts.windows[0].panes[0].agent).toBe(true);

    const driverDefault = createTestDriver();
    const customLaunch = resolveAgent({}, "my-custom-agent");
    expect(customLaunch.kind).toBeNull();
    const res2 = await startSession(driverDefault, io, {
      host: null,
      name: "custom-kind",
      cwd: dir,
      worktree: dir,
      launch: customLaunch,
      brief: "Run custom agent",
      layout: makeLayout(),
    });
    expect(res2.session).toBeTruthy();
    expect(res2.launch).toBeNull();
    expect(driverDefault.calls.open[0].opts.windows[0].panes[0].run).toMatch(
      /^my-custom-agent -- 'Read and follow the instructions in \.lane\/brief-/,
    );
  });

  test("opens two windows in session mode (fromWindowsKey: true) and rejects fromWindowsKey in window mode", async () => {
    const dir = await makeTempDir();
    const { io } = createTrackedIo(dir, { os: "linux" });
    const driver = createTestDriver();
    const launch = resolveAgent({}, "claude");

    const multiLayout = makeLayout({
      fromWindowsKey: true,
      mode: "session",
      windows: [
        { name: "agent", panes: [makePane({ command: "<agent>" })] },
        {
          name: "dev",
          panes: [
            makePane({ command: "npm run dev" }),
            makePane({ command: "npm test", split: "horizontal", percentage: 40 }),
          ],
        },
      ],
    });

    const res = await startSession(driver, io, {
      host: null,
      name: "multi-win",
      cwd: dir,
      worktree: dir,
      launch,
      layout: multiLayout,
    });
    expect(res.launch?.prompted).toBe(false);
    expect(driver.calls.open[0].opts.mode).toBe("session");
    expect("after" in driver.calls.open[0].opts).toBe(false);
    expect(driver.calls.open[0].opts.windows).toEqual([
      { name: "agent", panes: [{ agent: true, run: "claude" }] },
      {
        name: "dev",
        panes: [
          { run: "npm run dev" },
          { split: "horizontal", percentage: 40, run: "npm test" },
        ],
      },
    ]);

    await expectLaneErrorAsync(
      startSession(driver, io, {
        host: null,
        name: "bad-mode",
        cwd: dir,
        worktree: dir,
        launch,
        layout: { ...multiLayout, mode: "window" },
      }),
      "error",
      "'windows' configuration requires 'mode: session'. Add 'mode: session' to your config.",
    );

    await expectLaneErrorAsync(
      startSession(driver, io, {
        host: null,
        name: "bad-mode-custom-hint",
        cwd: dir,
        worktree: dir,
        launch,
        layout: { ...multiLayout, mode: "window" },
        windowsModeHint: "Add 'mode: session' to your config or use --session flag.",
      }),
      "error",
      "'windows' configuration requires 'mode: session'. Add 'mode: session' to your config or use --session flag.",
    );
  });

  test("validates layout constraints with exact Workrex messages", async () => {
    const dir = await makeTempDir();
    const { io } = createTrackedIo(dir, { os: "linux" });
    const driver = createTestDriver();

    /** @type {Array<[import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").SessionLayout, string]>} */
    const cases = [
      [
        makeLayout({ fromWindowsKey: true, mode: "session", windows: [] }),
        "'windows' list must not be empty.",
      ],
      [
        makeLayout({ windows: [{ name: null, panes: [makePane({ name: "   " })] }] }),
        "Pane 0 has an empty 'name'.",
      ],
      [
        makeLayout({ windows: [{ name: null, panes: [makePane({ split: "horizontal" })] }] }),
        "First pane (index 0) cannot have a 'split' direction.",
      ],
      [
        makeLayout({ windows: [{ name: null, panes: [makePane({ size: 20 })] }] }),
        "First pane (index 0) cannot have 'size' or 'percentage'.",
      ],
      [
        makeLayout({ windows: [{ name: null, panes: [makePane({ percentage: 50 })] }] }),
        "First pane (index 0) cannot have 'size' or 'percentage'.",
      ],
      [
        makeLayout({
          windows: [{ name: null, panes: [makePane(), makePane({ split: null })] }],
        }),
        "Pane 1 must have a 'split' direction specified.",
      ],
      [
        makeLayout({
          windows: [
            {
              name: null,
              panes: [makePane(), makePane({ split: "horizontal", size: 20, percentage: 50 })],
            },
          ],
        }),
        "Pane 1 cannot have both 'size' and 'percentage' specified.",
      ],
      [
        makeLayout({
          windows: [
            { name: null, panes: [makePane(), makePane({ split: "horizontal", percentage: 0 })] },
          ],
        }),
        "Pane 1 has invalid percentage 0. Must be between 1 and 100.",
      ],
      [
        makeLayout({
          windows: [
            { name: null, panes: [makePane(), makePane({ split: "horizontal", percentage: 101 })] },
          ],
        }),
        "Pane 1 has invalid percentage 101. Must be between 1 and 100.",
      ],
      [
        makeLayout({
          windows: [
            { name: null, panes: [makePane(), makePane({ split: "vertical", target: 1 })] },
          ],
        }),
        "Pane 1 has invalid target 1. Target must reference a previously created pane (0-0).",
      ],
      [
        makeLayout({
          windows: [
            {
              name: null,
              panes: [
                makePane({ zoom: true }),
                makePane({ split: "horizontal", zoom: true }),
              ],
            },
          ],
        }),
        "Only one pane can have 'zoom: true' (found 2).",
      ],
      [
        makeLayout({
          fromWindowsKey: true,
          mode: "session",
          windows: [
            { name: "ok", panes: [makePane()] },
            { name: "logs", panes: [makePane({ split: "vertical" })] },
          ],
        }),
        "Window 1 (logs): First pane (index 0) cannot have a 'split' direction.",
      ],
    ];

    for (const [layout, expectedMsg] of cases) {
      await expectLaneErrorAsync(
        startSession(driver, io, {
          host: null,
          name: "invalid-layout",
          cwd: dir,
          worktree: dir,
          launch: null,
          layout,
        }),
        "error",
        expectedMsg,
      );
    }
    expect(driver.calls.open).toHaveLength(0);
  });

  test("honors runCommands: false (-C) and rejects active brief without promptFileOnly", async () => {
    const dir = await makeTempDir();
    const { io } = createTrackedIo(dir, { os: "linux" });
    const driver = createTestDriver();
    const launch = resolveAgent({}, "claude");

    const res = await startSession(driver, io, {
      host: null,
      name: "no-cmds",
      cwd: dir,
      worktree: dir,
      launch,
      runCommands: false,
      layout: makeLayout({
        windows: [
          {
            name: null,
            panes: [
              makePane({ name: "agent", command: "<agent>" }),
              makePane({ name: "server", command: "npm run dev", split: "horizontal" }),
            ],
          },
        ],
      }),
    });

    expect(res.launch).toBeNull();
    const panes = driver.calls.open[0].opts.windows[0].panes;
    for (const pane of panes) {
      expect(pane.run).toBeUndefined();
      expect(pane.argv).toBeUndefined();
      expect(pane.agent).toBeUndefined();
    }

    await expectLaneErrorAsync(
      startSession(driver, io, {
        host: null,
        name: "no-cmds-brief",
        cwd: dir,
        worktree: dir,
        launch,
        brief: "Blocked prompt",
        runCommands: false,
        layout: makeLayout(),
      }),
      "error",
      "Prompt provided (-p/-P/-e) but pane commands are disabled (--no-pane-cmds). The prompt would be ignored.",
    );
  });

  test("promptFileOnly writes brief to .lane/, skips prompt injection, sets prompted: false, and allows no agent or runCommands: false", async () => {
    const dir = await makeTempDir();
    const { io } = createTrackedIo(dir, { os: "linux" });
    const driver = createTestDriver();
    const launch = resolveAgent({}, "claude");

    const withAgent = await startSession(driver, io, {
      host: null,
      name: "file-only-agent",
      cwd: dir,
      worktree: dir,
      launch,
      brief: "File only content 1",
      layout: makeLayout({ promptFileOnly: true }),
    });
    expect(withAgent.launch?.prompted).toBe(false);
    expect(driver.calls.open[0].opts.windows[0].panes[0].run).toBe("claude");

    const noAgentDir = await makeTempDir();
    const { io: noAgentIo } = createTrackedIo(noAgentDir, { os: "linux" });
    const noAgent = await startSession(driver, noAgentIo, {
      host: null,
      name: "file-only-no-agent",
      cwd: noAgentDir,
      worktree: noAgentDir,
      launch: null,
      brief: "File only content 2",
      layout: makeLayout({
        promptFileOnly: true,
        windows: [{ name: null, panes: [makePane({ command: "npm run dev" })] }],
      }),
    });
    expect(noAgent.launch).toBeNull();
    const noAgentFiles = await readdir(join(noAgentDir, ".lane"));
    expect(noAgentFiles).toHaveLength(1);
    expect(await readFile(join(noAgentDir, ".lane", noAgentFiles[0]), "utf8")).toBe(
      "File only content 2",
    );

    const noCmdsDir = await makeTempDir();
    const { io: noCmdsIo } = createTrackedIo(noCmdsDir, { os: "linux" });
    const noCmds = await startSession(driver, noCmdsIo, {
      host: null,
      name: "file-only-no-cmds",
      cwd: noCmdsDir,
      worktree: noCmdsDir,
      launch,
      brief: "File only content 3",
      runCommands: false,
      layout: makeLayout({ promptFileOnly: true }),
    });
    expect(noCmds.launch).toBeNull();
    const noCmdsFiles = await readdir(join(noCmdsDir, ".lane"));
    expect(noCmdsFiles).toHaveLength(1);
    expect(await readFile(join(noCmdsDir, ".lane", noCmdsFiles[0]), "utf8")).toBe(
      "File only content 3",
    );
  });

  test("applies windowPlacement, session mode, sessionGrouping source_tab, windowPrefix, focus/background, and zoom->focus", async () => {
    const dir = await makeTempDir("lane-proj-");
    const { io } = createTrackedIo(dir, { os: "linux" });
    const driver = createTestDriver();
    const launch = resolveAgent({}, "claude");

    await startSession(driver, io, {
      host: null,
      name: "feat-x",
      cwd: dir,
      worktree: dir,
      launch,
      focus: false,
      layout: makeLayout({
        mode: "window",
        windowPlacement: "rightmost",
        windowPrefix: "wm-",
        windows: [
          {
            name: null,
            panes: [
              makePane({ command: "<agent>" }),
              makePane({ command: "htop", split: "horizontal", zoom: true }),
            ],
          },
        ],
      }),
    });

    const firstCall = driver.calls.open[0].opts;
    expect(firstCall.name).toBe("wm-feat-x");
    expect(firstCall.mode).toBe("window");
    expect(firstCall.after).toBe("last");
    expect(firstCall.focus).toBe(false);
    expect(driver.readFocus(null)).toBeNull();
    expect(firstCall.windows[0].panes[1]).toMatchObject({
      zoom: true,
      focus: true,
      split: "horizontal",
      run: "htop",
    });

    await startSession(driver, io, {
      host: null,
      name: "grouped-explicit",
      cwd: dir,
      worktree: dir,
      project: "acme/web",
      launch,
      focus: true,
      layout: makeLayout({
        mode: "session",
        windowPlacement: "after_current",
        sessionGrouping: "source_tab",
      }),
    });
    const groupedExplicit = driver.calls.open[1].opts;
    expect(groupedExplicit.mode).toBe("window");
    expect(groupedExplicit.after).toBe("current");
    expect(groupedExplicit.group).toEqual({ project: "acme/web" });
    expect(groupedExplicit.focus).toBe(true);
    expect(driver.readFocus(null)).not.toBeNull();

    await startSession(driver, io, {
      host: null,
      name: "grouped-fallback",
      cwd: dir,
      worktree: dir,
      launch,
      layout: makeLayout({
        mode: "session",
        sessionGrouping: "source_tab",
      }),
    });
    expect(driver.calls.open[2].opts.group).toEqual({ project: basename(dir) });

    await startSession(driver, io, {
      host: null,
      name: "grouped-worktrees-dir",
      cwd: dir,
      worktree: "/repos/my-app__worktrees/feat-1",
      launch,
      layout: makeLayout({
        mode: "session",
        sessionGrouping: "source_tab",
      }),
    });
    expect(driver.calls.open[3].opts.group).toEqual({ project: "my-app" });

    await startSession(driver, io, {
      host: null,
      name: "sess-only",
      cwd: dir,
      worktree: dir,
      launch,
      layout: makeLayout({ mode: "session" }),
    });
    expect(driver.calls.open[4].opts.mode).toBe("session");
    expect("after" in driver.calls.open[4].opts).toBe(false);
    expect("group" in driver.calls.open[4].opts).toBe(false);
  });

  test("builds argv/env panes with no run on Windows hosts (agent, non-agent, and plain shell)", async () => {
    const dir = await makeTempDir();
    const { io } = createTrackedIo(dir, { os: "windows" });
    const driver = createTestDriver();

    const envAgent = resolveAgent(
      {
        win: {
          command: "copilot --model gpt-5",
          type: "copilot",
          args: [],
          env: { API_TOKEN: "secret" },
        },
      },
      "win",
    );
    const plainAgent = resolveAgent({}, "claude");

    await startSession(driver, io, {
      host: null,
      name: "win-lane",
      cwd: dir,
      worktree: dir,
      launch: envAgent,
      agents: { bare: { command: "claude", type: "claude", args: [], env: {} } },
      brief: "Windows brief body",
      layout: makeLayout({
        windows: [
          {
            name: null,
            panes: [
              makePane({ command: "<agent>" }),
              makePane({ command: "<agent:bare>", split: "horizontal" }),
              makePane({ command: "npm run dev", split: "vertical" }),
              makePane({ command: null, split: "vertical" }),
            ],
          },
        ],
      }),
    });

    const panes = driver.calls.open[0].opts.windows[0].panes;

    expect("run" in panes[0]).toBe(false);
    expect(panes[0].agent).toBe(true);
    expect(panes[0].env).toEqual({ API_TOKEN: "secret" });
    expect(panes[0].argv?.slice(0, 3)).toEqual(["copilot", "--model", "gpt-5"]);
    expect(panes[0].argv?.[3]).toMatch(
      /^--interactive=Read and follow the instructions in \.lane\/brief-/,
    );

    expect("run" in panes[1]).toBe(false);
    expect("env" in panes[1]).toBe(false);
    expect(panes[1].agent).toBe(true);
    expect(panes[1].argv?.slice(0, 2)).toEqual([...plainAgent.argv, "--"]);
    expect(panes[1].argv?.[2]).toMatch(/^Read and follow the instructions in \.lane\/brief-/);

    expect("run" in panes[2]).toBe(false);
    expect(panes[2].agent).toBeUndefined();
    expect(panes[2].argv).toEqual(["powershell.exe", "-NoProfile", "-Command", "npm run dev"]);

    expect("run" in panes[3]).toBe(false);
    expect("argv" in panes[3]).toBe(false);
    expect(panes[3].agent).toBeUndefined();

    const dollarDir = join(dir, "wt-$&-$$");
    await mkdir(dollarDir, { recursive: true });
    /** @type {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io} */
    const winDollarIo = {
      os: "windows",
      async exec() {
        return { code: 1, stdout: "", stderr: "" };
      },
      async put() {},
      async read() {
        return null;
      },
      shellArgv(text) {
        return shellArgvFor("windows", text);
      },
    };
    const dollarDriver = createTestDriver();
    const dollarLaunch = {
      ...resolveAgent({}, "copilot"),
      prompt: ["--flag=$&-{prompt}-$$"],
    };
    await startSession(dollarDriver, winDollarIo, {
      host: null,
      name: "win-dollar",
      cwd: dollarDir,
      worktree: dollarDir,
      launch: dollarLaunch,
      brief: "brief",
      layout: makeLayout(),
    });
    const winPromptArg = dollarDriver.calls.open[0].opts.windows[0].panes[0].argv?.[1];
    expect(winPromptArg).toMatch(
      /^--flag=\$&-Read and follow the instructions in \.lane\/brief-[A-Za-z0-9]+-\d+-[a-f0-9]{16}\.md\.-\$\$$/,
    );
  });

  test("forwards non-empty parentSession in window mode, overrides defaultSession, and preserves literal characters", async () => {
    const dir = await makeTempDir();
    const { io } = createTrackedIo(dir, { os: "linux" });
    const driver = createTestDriver({
      defaultSession: "configured-default",
      callerSession: "caller-sess",
    });

    const first = await startSession(driver, io, {
      host: null,
      name: "win-override",
      cwd: dir,
      worktree: dir,
      launch: null,
      parentSession: "team-work",
      layout: makeLayout({ mode: "window" }),
    });
    expect(driver.calls.open[0].opts.parentSession).toBe("team-work");
    expect(driver.readParentSession(first.session)).toBe("team-work");
    expect(driver.hasParentSession(null, "team-work")).toBe(true);

    const literalParent = "  team $(echo x) ; echo  ";
    const second = await startSession(driver, io, {
      host: null,
      name: "win-literal",
      cwd: dir,
      worktree: dir,
      launch: null,
      parentSession: literalParent,
      layout: makeLayout({ mode: "window" }),
    });
    expect(driver.calls.open[1].opts.parentSession).toBe(literalParent);
    expect(driver.readParentSession(second.session)).toBe(literalParent);
  });

  test("forwards parentSession when sessionGrouping source_tab promotes session mode to window mode", async () => {
    const dir = await makeTempDir();
    const { io } = createTrackedIo(dir, { os: "linux" });
    const driver = createTestDriver({ defaultSession: "configured-default" });

    const res = await startSession(driver, io, {
      host: null,
      name: "grouped-parent",
      cwd: dir,
      worktree: dir,
      project: "acme/web",
      launch: null,
      parentSession: "group-parent",
      layout: makeLayout({
        mode: "session",
        sessionGrouping: "source_tab",
      }),
    });

    const openOpts = driver.calls.open[0].opts;
    expect(openOpts.mode).toBe("window");
    expect(openOpts.parentSession).toBe("group-parent");
    expect(openOpts.group).toEqual({ project: "acme/web" });
    expect(driver.readParentSession(res.session)).toBe("group-parent");
  });

  test("omits openOpts.parentSession when parentSession is omitted, null, or empty in window mode", async () => {
    const dir = await makeTempDir();
    const { io } = createTrackedIo(dir, { os: "linux" });

    const defaultDriver = createTestDriver({
      defaultSession: "configured-default",
      callerSession: "caller-sess",
    });
    const callerDriver = createTestDriver({
      callerSession: "caller-sess",
    });

    const variants = [
      { label: "omitted", extra: {} },
      { label: "null", extra: { parentSession: null } },
      { label: "empty", extra: { parentSession: "" } },
    ];

    for (let i = 0; i < variants.length; i++) {
      const { label, extra } = variants[i];

      const withDefault = await startSession(defaultDriver, io, {
        host: null,
        name: `default-${label}`,
        cwd: dir,
        worktree: dir,
        launch: null,
        layout: makeLayout({ mode: "window" }),
        ...extra,
      });
      expect(Object.hasOwn(defaultDriver.calls.open[i].opts, "parentSession")).toBe(false);
      expect(defaultDriver.readParentSession(withDefault.session)).toBe("configured-default");

      const withCaller = await startSession(callerDriver, io, {
        host: null,
        name: `caller-${label}`,
        cwd: dir,
        worktree: dir,
        launch: null,
        layout: makeLayout({ mode: "window" }),
        ...extra,
      });
      expect(Object.hasOwn(callerDriver.calls.open[i].opts, "parentSession")).toBe(false);
      expect(callerDriver.readParentSession(withCaller.session)).toBe("caller-sess");
    }
  });

  test("rejects non-empty parentSession in session mode before placing brief or calling driver.open", async () => {
    const dir = await makeTempDir();
    const { io, putCalls } = createTrackedIo(dir, { os: "linux" });
    const driver = createTestDriver();
    const launch = resolveAgent({}, "claude");

    await expectLaneErrorAsync(
      startSession(driver, io, {
        host: null,
        name: "sess-parent-err",
        cwd: dir,
        worktree: dir,
        launch,
        brief: "Should not be written",
        parentSession: "team-work",
        layout: makeLayout({ mode: "session" }),
      }),
      "error",
      "Cannot set parentSession in 'session' mode.",
    );

    expect(driver.calls.open).toHaveLength(0);
    expect(putCalls).toHaveLength(0);
    expect(existsSync(join(dir, ".lane"))).toBe(false);
  });

  test("allows omitted, null, or empty parentSession in session mode and leaves openOpts.parentSession unset", async () => {
    const dir = await makeTempDir();
    const { io } = createTrackedIo(dir, { os: "linux" });
    const driver = createTestDriver({ defaultSession: "configured-default" });

    const variants = [
      { label: "omitted", extra: {} },
      { label: "undefined", extra: { parentSession: undefined } },
      { label: "null", extra: { parentSession: null } },
      { label: "empty", extra: { parentSession: "" } },
    ];

    for (let i = 0; i < variants.length; i++) {
      const { label, extra } = variants[i];
      const res = await startSession(driver, io, {
        host: null,
        name: `sess-ok-${label}`,
        cwd: dir,
        worktree: dir,
        launch: null,
        layout: makeLayout({ mode: "session" }),
        ...extra,
      });
      expect(driver.calls.open[i].opts.mode).toBe("session");
      expect(Object.hasOwn(driver.calls.open[i].opts, "parentSession")).toBe(false);
      expect(driver.readParentSession(res.session)).toBeNull();
    }
  });

  test("rejects non-string parentSession before placing brief or calling driver.open", async () => {
    const dir = await makeTempDir();
    const { io, putCalls } = createTrackedIo(dir, { os: "linux" });
    const driver = createTestDriver();
    const launch = resolveAgent({}, "claude");

    await expectLaneErrorAsync(
      startSession(driver, io, {
        host: null,
        name: "bad-parent-type",
        cwd: dir,
        worktree: dir,
        launch,
        brief: "Should not be written",
        parentSession: /** @type {any} */ (123),
        layout: makeLayout({ mode: "window" }),
      }),
      "error",
      "parentSession must be a string or null",
    );

    expect(driver.calls.open).toHaveLength(0);
    expect(putCalls).toHaveLength(0);
    expect(existsSync(join(dir, ".lane"))).toBe(false);
  });
});

describe("lane session parity", () => {
  test("retains the literal executable when a known agent has a configured wrapper", () => {
    const agents = {
      claude: { command: "/bin/agent-wrapper", type: "claude", env: { MODE: "plan" } },
    };
    for (const launch of [resolveAgent(agents, "claude"), null]) {
      const pane = classifyPaneCommand("claude --debug", launch, agents);
      expect(pane.kind).toBe("agent");
      expect(pane.rawCommand).toBe("env MODE=plan claude --debug");
      expect(pane.launch.argv).toEqual(["claude", "--debug"]);
    }
    const bare = classifyPaneCommand("claude", null, agents);
    expect(bare.launch.argv).toEqual(["claude"]);
    expect(bare.launch.env).toEqual({ MODE: "plan" });
  });

  test("passes an explicit Codex daemon flag only once", () => {
    const agents = { codex: { command: "codex", env: { MODE: "plan" } } };
    const pane = classifyPaneCommand("codex --no-daemon --version", null, agents);
    expect(pane.rawCommand).toBe("env MODE=plan codex --no-daemon --version");
  });

  test.skipIf(process.platform === "win32")("applies the pane override inside a clean agent environment", () => {
    const agents = {
      clean: { command: "env -i MODE=profile printenv", type: "claude", env: { EXTRA: "set" } },
    };
    const launch = resolveAgent(agents, "clean");
    const pane = classifyPaneCommand("MODE=pane printenv MODE", launch);
    const result = Bun.spawnSync(["sh", "-c", pane.rawCommand]);
    expect(result.stdout.toString().trim()).toBe("pane");
  });

  test("inserts a brief after quoted hashes in a command substitution", async () => {
    const dir = await makeTempDir();
    const { io } = createTrackedIo(dir, { os: "linux" });
    const driver = createTestDriver();
    const command = `claude --append-system-prompt "$(printf '%s' "Review PR #67")"`;
    await startSession(driver, io, {
      host: null,
      name: "nested-quotes",
      cwd: dir,
      worktree: dir,
      launch: resolveAgent({}, "claude"),
      brief: "Review",
      layout: makeLayout({
        windows: [{ name: null, panes: [makePane({ command: command + " # note" })] }],
      }),
    });
    const run = driver.calls.open[0].opts.windows[0].panes[0].run;
    expect(run.startsWith(command + " -- 'Read and follow")).toBe(true);
    expect(run.endsWith("' # note")).toBe(true);
  });

  test("recognizes an agent followed immediately by a semicolon", () => {
    const panes = [makePane({ command: "claude; printf done" }), makePane({ command: null })];
    expect(resolvePaneConfiguration(panes, resolveAgent({}, "claude"))).toEqual(panes);
  });

  test("keeps a profile named resume and inserts pane positionals after the resume suffix", () => {
    const agents = { worker: { command: "codex", args: ["--profile", "resume"] } };
    const launch = resolveAgent(agents, "worker", { resume: true });
    expect(classifyPaneCommand("<agent> --model small -- file", launch).launch.argv).toEqual([
      "codex", "--no-daemon", "--profile", "resume", "--model", "small", "resume", "--last", "--", "file",
    ]);
  });

  test("uses truncated remainder when either operand is a float", () => {
    expect(renderBrief("{{ -7.5 % 2 }} {{ -7 % 2.0 }} {{ -7 % 2 }}")).toBe("-1.5 -1.0 1");
  });

  test.skipIf(process.platform === "win32")("searches the current directory for an entirely empty PATH", async () => {
    const dir = await makeTempDir();
    await writeEditorScript(dir, "edit-brief", `printf 'local' > "$1"`);
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      const brief = await loadBrief({ editor: true, env: { PATH: "", EDITOR: "edit-brief" } });
      expect(brief.body).toBe("local");
    } finally {
      process.chdir(cwd);
    }
  });

  test.skipIf(process.platform === "win32")("finds gvim on the Linux fallback list", async () => {
    const dir = await makeTempDir();
    await writeEditorScript(dir, "gvim", `printf 'gvim' > "$1"`);
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    try {
      expect((await loadBrief({ editor: true, env: { PATH: dir } })).body).toBe("gvim");
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });
});

describe("literal pane and placeholder argument boundaries", () => {
  test("keeps an explicit Kiro chat subcommand once on both hosts", () => {
    const agents = { "kiro-cli": { command: "kiro-cli", args: ["--profile", "test"], env: { MODE: "x" } } };
    const pane = classifyPaneCommand("kiro-cli chat --help", null, agents);
    expect(pane.rawCommand).toBe("env MODE=x kiro-cli chat --profile test --help");
    expect(pane.launch.argv).toEqual(["kiro-cli", "chat", "--profile", "test", "--help"]);
  });

  test("an escaped space before a hash leaves the outer semicolon active", () => {
    const compound = String.raw`claude "$(printf x\ #tag)"; printf done`;
    expect(classifyPaneCommand(compound, null)).toEqual({ kind: "command", raw: compound });
  });

  test("a quoted literal program inherits environment but excludes configured arguments", () => {
    const agents = { claude: { command: "claude --permission-mode plan", env: { MODE: "plan" } } };
    for (const launch of [null, resolveAgent(agents, "claude")]) {
      const pane = classifyPaneCommand('"claude" --debug', launch, agents);
      expect(pane.rawCommand).toBe('env MODE=plan "claude" --debug');
      expect(pane.launch.argv).toEqual(["claude", "--debug"]);
    }
  });

  test("uses the same clean Codex argv for matching and known Windows panes", async () => {
    const agents = { codex: { command: "env -i MODE=profile codex", args: ["--profile", "fast"] } };
    const cwd = await makeTempDir();
    const { io } = createTrackedIo(cwd, { os: "windows" });
    const command = "MODE=pane codex --version";
    for (const launch of [resolveAgent(agents, "codex"), null]) {
      const driver = createTestDriver();
      await startSession(driver, io, {
        host: null,
        name: "clean-codex",
        cwd,
        worktree: cwd,
        launch,
        agents,
        layout: makeLayout({ windows: [{ name: null, panes: [makePane({ command })] }] }),
      });
      expect(driver.calls.open[0].opts.windows[0].panes[0]).toMatchObject({
        argv: ["env", "-i", "MODE=pane", "codex", "--no-daemon", "--profile", "fast", "--version"],
        env: { MODE: "pane" },
      });
      expect(classifyPaneCommand(command, launch, agents).rawCommand).toBe(
        "env -i MODE=pane codex --no-daemon --profile fast --version",
      );
    }
  });

  test("an env -i launch with no configured assignments still clears inherited variables", () => {
    const launch = resolveAgent({ worker: { command: "env -i printenv", type: "claude" } }, "worker");
    const pane = classifyPaneCommand("MODE=pane printenv", launch);
    expect(pane.rawCommand).toBe("env -i MODE=pane printenv");
    if (process.platform !== "win32") {
      const run = Bun.spawnSync(["sh", "-c", pane.rawCommand], { env: { ...process.env, PARENT_ONLY: "1" } });
      expect(run.exitCode).toBe(0);
      expect(run.stdout.toString().trim()).toBe("MODE=pane");
    }
    expect(pane.launch.argv).toEqual(["env", "-i", "MODE=pane", "printenv"]);
  });

  test("keeps non-Codex option values named resume or fork with their option", () => {
    for (const value of ["resume", "fork"]) {
      const launch = resolveAgent({ worker: { command: "claude", args: ["--agent", value] } }, "worker", { resume: true });
      expect(classifyPaneCommand("<agent> --verbose", launch).launch.argv).toEqual([
        "claude", "--agent", value, "--verbose", "--continue",
      ]);
    }
  });

  test("places named pane positionals after the resolved resume suffix", () => {
    const agents = { worker: { command: "codex", args: ["--profile", "resume"] } };
    const pane = classifyPaneCommand("<agent:worker> --model small -- file", null, agents, { resume: true });
    expect(pane.launch.argv).toEqual([
      "codex", "--no-daemon", "--profile", "resume", "--model", "small", "resume", "--last", "--", "file",
    ]);
  });

  test("honors a quoted assignment passed to env", () => {
    const launch = resolveAgent({ worker: { command: "env -i MODE=config printenv", type: "claude" } }, "worker");
    const pane = classifyPaneCommand("env 'MODE=pane' printenv MODE", launch);
    expect(pane.rawCommand).toBe("env -i 'MODE=pane' printenv MODE");
    expect(pane.launch.argv).toEqual(["env", "-i", "MODE=pane", "printenv", "MODE"]);
  });

  test("keeps a bare known executable when a wrapper has no configured environment", () => {
    const agents = { claude: { command: "/bin/agent-wrapper", type: "claude" } };
    const pane = classifyPaneCommand("claude", null, agents);
    expect(pane.rawCommand).toBe("claude");
    expect(pane.launch.argv).toEqual(["claude"]);

    const exact = { claude: { command: "claude", args: ["--permission-mode", "plan"] } };
    expect(classifyPaneCommand("claude", null, exact).launch.argv).toEqual([
      "claude", "--permission-mode", "plan",
    ]);
  });

  test("recognizes adjacent pipeline and background operators when choosing an empty pane", () => {
    for (const command of ["claude|cat", "claude& wait"]) {
      const panes = [makePane({ command }), makePane({ command: null })];
      expect(resolvePaneConfiguration(panes, resolveAgent({}, "claude"))).toEqual(panes);
    }
  });
});

describe("literal session launch regressions", () => {
  async function openPane(command, os, { launch = null, agents = {}, agentOpts = {}, brief = null } = {}) {
    const cwd = await makeTempDir();
    const { io } = createTrackedIo(cwd, { os });
    const driver = createTestDriver();
    await startSession(driver, io, {
      host: null, name: "literal-pane", cwd, worktree: cwd, launch, agents, agentOpts, brief,
      layout: makeLayout({ windows: [{ name: null, panes: [makePane({ command })] }] }),
    });
    return driver.calls.open[0].opts.windows[0].panes[0];
  }

  test("a literal env wrapper controls inherited profile variables on Windows", async () => {
    const agents = { claude: { command: "claude", env: { MODE: "profile", OTHER: "value" } } };
    for (const launch of [null, resolveAgent(agents, "claude")]) {
      for (const flags of ["-u MODE", "-i", "-u MODE MODE=pane"]) {
        const pane = await openPane(`env ${flags} claude --debug`, "windows", { launch, agents });
        expect(pane.argv).toEqual(["env", ...flags.split(" "), "claude", "--debug"]);
      }
    }
  });

  test("matching and known Windows panes keep requested resume and fork suffixes once", async () => {
    for (const [name, agentOpts, suffix] of [
      ["claude", { resume: true }, ["--continue"]],
      ["claude", { fork: { session: "old" } }, ["--resume", "old"]],
      ["codex", { resume: true }, ["resume", "--last"]],
      ["codex", { fork: { cwd: "/work", session: "old" } }, ["fork", "-C", "/work", "old"]],
    ]) {
      const agents = { [name]: { command: name, args: ["--model", "small"], env: { MODE: "profile" } } };
      for (const launch of [resolveAgent(agents, name), resolveAgent(agents, name, agentOpts), null]) {
        const pane = await openPane(name + " --debug", "windows", { launch, agents, agentOpts });
        expect(pane.argv).toEqual([
          name, ...(name === "codex" ? ["--no-daemon"] : []), "--model", "small", "--debug", ...suffix,
        ]);
      }
    }
  });

  test("Windows chooses an exact executable key before its stem", async () => {
    const agents = {
      "claude.exe": { command: "claude.exe", env: { MODE: "exact" } },
      claude: { command: "claude", env: { MODE: "stem" } },
    };
    for (const command of ["claude.exe", "/tools/claude.exe"]) {
      expect(await openPane(command, "windows", { agents })).toMatchObject({
        argv: [command], env: { MODE: "exact" },
      });
    }
  });

  test("a continued comment inside substitution does not expose its operators", () => {
    for (const newline of ["\n", "\r\n"]) {
      const command = "claude $(printf x \\" + newline + "# ); note\n)";
      expect(classifyPaneCommand(command, null).kind).toBe("agent");
    }
  });

  test("a brief reaches both hosts before a continued trailing comment", async () => {
    for (const newline of ["\n", "\r\n"]) {
      const command = "claude --debug \\" + newline + "# keep debug on";
      const opts = { launch: resolveAgent({}, "claude"), brief: "Read me" };
      const win = await openPane(command, "windows", opts);
      expect(win.argv).toEqual(["claude", "--debug", "--", expect.stringContaining("Read and follow")]);
      if (process.platform !== "win32") {
        const posix = await openPane(command, "linux", opts);
        const sh = Bun.spawnSync(["sh", "-c", 'claude() { printf "%s\\n" "$@"; }\n' + posix.run]);
        expect(sh.exitCode).toBe(0);
        expect(sh.stdout.toString().trim().split("\n")).toEqual([
          "--debug", "--", expect.stringContaining("Read and follow"),
        ]);
      }
    }
  });

  test("continuations preserve word boundaries and single-quoted newlines", () => {
    const launch = resolveAgent({}, "claude");
    const adjacent = classifyPaneCommand("claude left\\\n#right", launch);
    expect(adjacent.launch.argv).toEqual(["claude", "left#right"]);
    const quoted = classifyPaneCommand("claude 'left\\\n#right'", launch);
    expect(quoted.launch.argv).toEqual(["claude", "left\\\n#right"]);
  });

  const kiro = { "kiro-cli": { command: "kiro-cli", args: ["--profile", "test"], env: { MODE: "x" } } };
  test("an explicit Kiro subcommand omits chat-specific options", async () => {
    for (const launch of [resolveAgent(kiro, "kiro-cli"), null]) {
      const pane = await openPane("kiro-cli settings list", "windows", { agents: kiro, launch });
      expect(pane.argv).toEqual(["kiro-cli", "settings", "list"]);
      expect(classifyPaneCommand("kiro-cli settings list", launch, kiro).rawCommand).toBe(
        "env MODE=x kiro-cli settings list",
      );
    }
  });

  test("Kiro chat following a continuation appears only once", () => {
    for (const newline of ["\n", "\r\n"]) {
      const command = "kiro-cli \\" + newline + "  chat --help";
      const pane = classifyPaneCommand(command, null, kiro);
      expect(pane.rawCommand).toBe("env MODE=x kiro-cli chat --profile test --help");
      expect(pane.launch.argv).toEqual(["kiro-cli", "chat", "--profile", "test", "--help"]);
    }
  });

  test("named and default pane options precede configured and pane positionals", () => {
    const agents = { worker: { command: "codex", args: ["--profile", "work", "--", "configured"] } };
    const launch = resolveAgent(agents, "worker");
    for (const prefix of ["<agent:worker>", "<agent>"]) {
      const pane = classifyPaneCommand(prefix + " --model small -- file", launch, agents, { resume: true });
      expect(pane.launch.argv).toEqual([
        "codex", "--no-daemon", "--profile", "work", "--model", "small", "resume", "--last", "--", "configured", "file",
      ]);
    }
  });

  test("a quoted executable keeps its clean environment without configured arguments", () => {
    const agents = { worker: { command: "env -i MODE=pane printenv", type: "claude", args: ["MODE"] } };
    const pane = classifyPaneCommand('"printenv" PARENT_ONLY', resolveAgent(agents, "worker"));
    expect(pane.rawCommand).toBe('env -i MODE=pane "printenv" PARENT_ONLY');
    expect(pane.launch.argv).toEqual(["env", "-i", "MODE=pane", "printenv", "PARENT_ONLY"]);
    if (process.platform !== "win32") {
      const sh = Bun.spawnSync(["sh", "-c", pane.rawCommand], {
        env: { ...process.env, PARENT_ONLY: "inherited" },
      });
      expect(sh.exitCode).toBe(1);
      expect(sh.stdout.toString()).toBe("");
    }
  });
});
