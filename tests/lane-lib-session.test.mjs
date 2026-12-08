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
  deliverToAgent,
  formatAgentLaunchLine,
  placeBrief,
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
  const m = /^Read and follow the instructions in (\.lane\/brief-[A-Za-z0-9]+-[a-f0-9]+\.md)\.$/.exec(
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
        "def_null=fallback",
        "def_falsy=alt",
        "def_keep=",
        "chain=spaced-out",
      ].join("\n"),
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
      "env OVERRIDE_KEY=from-launch SHARED_KEY=from-launch claude --model sonnet --verbose",
    );
    expect(panes[3].run).toBe("codex --no-daemon --yolo resume --last");
    expect(panes[4].run).toBe(
      "env OVERRIDE_KEY=from-pane SHARED_KEY=from-launch claude --debug --continue",
    );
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
      /^codex --no-daemon --yolo -- 'Read and follow the instructions in \.lane\/brief-/,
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
      name: "sess-only",
      cwd: dir,
      worktree: dir,
      launch,
      layout: makeLayout({ mode: "session" }),
    });
    expect(driver.calls.open[3].opts.mode).toBe("session");
    expect("after" in driver.calls.open[3].opts).toBe(false);
    expect("group" in driver.calls.open[3].opts).toBe(false);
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
  });
});
