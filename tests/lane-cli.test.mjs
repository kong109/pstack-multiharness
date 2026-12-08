import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCommands, main, parseArgs } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";

const remote = { long: "remote", short: "r", value: "REMOTE", optionalValue: "space", summary: "Select a remote" };
const verbose = { long: "verbose", short: "v", summary: "Show details" };
const add = {
  name: "add", aliases: [], summary: "Add a lane", flags: [remote, verbose],
  positionals: [{ name: "branch", required: true }],
};

const base = { long: "base", value: "BASE", summary: "Select a base" };

test.each([
  ["--remote <host> feat", { remote: "<host>" }],
  ["feat --remote", { remote: true }],
  ["--remote=<host> feat", { remote: "<host>" }],
  ["--remote --base x feat", { remote: true, base: "x" }],
])("add %s", (args, flags) => {
  const parsed = parseArgs({ ...add, flags: [remote, base] }, args.split(" "));
  expect(parsed.flags).toEqual(flags);
  expect(parsed.positionals.branch).toBe("feat");
});

test("add --remote - leaves the lone dash positional", () => {
  const parsed = parseArgs(add, ["--remote", "-"]);
  expect(parsed.flags.remote).toBe(true);
  expect(parsed.positionals.branch).toBe("-");
});

test.each([
  [["--remote=", "feat"], "", false],
  [["--remote", "--verbose", "feat"], true, true],
  [["--remote", "--", "feat"], true, false],
  [["-r=<host>", "feat"], "<host>", false],
  [["-vr", "<host>", "feat"], "<host>", true],
  [["-rv", "feat"], true, true],
  [["feat", "-r"], true, false],
])("parseArgs handles optional remote in %j", (argv, value, verbose) => {
  const parsed = parseArgs(add, argv);
  expect(parsed.flags).toEqual({ remote: value, verbose });
  expect(parsed.positionals).toEqual({ branch: "feat" });
});

test("space mode consumes the next word even when a positional is required", () => {
  expect(() => parseArgs(add, ["--remote", "feat"])).toThrow("missing required argument <branch>");
});

test.each(["--remote", "-r"])("inline-only %s leaves the following positional in place", (flag) => {
  const command = { ...add, flags: [{ ...remote, optionalValue: true }] };
  const parsed = parseArgs(command, [flag, "feat"]);
  expect(parsed.flags.remote).toBe(true);
  expect(parsed.positionals.branch).toBe("feat");
});

async function withCommand(flags, check) {
  const dir = await mkdtemp(join(tmpdir(), "lane-cli-"));
  try {
    const definition = JSON.stringify({ ...add, flags });
    await writeFile(join(dir, "add.mjs"), `export const command = { ...${definition}, async run() { return 0; } };`);
    await check(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test.each([[true, undefined], [true, ""], ["space", undefined], ["space", ""]])(
  "loadCommands rejects optionalValue %p with value %p", async (optionalValue, value) => {
    await withCommand([{ ...remote, optionalValue, value }], async (dir) => {
      await expect(loadCommands(dir)).rejects.toThrow(/flag "remote".*requires a non-empty value/);
    });
  },
);

test("loadCommands rejects an unknown optional value mode", async () => {
  await withCommand([{ ...remote, optionalValue: "spaces" }], async (dir) => {
    await expect(loadCommands(dir)).rejects.toThrow(/invalid optionalValue for flag "remote"/);
  });
});

test("add help shows the optional space-separated remote", async () => {
  await withCommand([remote], async (commandsDir) => {
    let output = "";
    const stdout = { write(chunk) { output += chunk; } };
    expect(await main(["add", "--help"], { stdout }, { commandsDir })).toBe(0);
    expect(output).toContain("--remote [<REMOTE>]");
  });
});
