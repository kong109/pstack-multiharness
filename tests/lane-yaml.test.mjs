import { describe, expect, test } from "bun:test";

import { LaneError } from "../plugins/pstack/skills/lane/scripts/lib/errors.mjs";
import { parseYaml } from "../plugins/pstack/skills/lane/scripts/lib/yaml.mjs";

/**
 * @param {() => unknown} fn
 */
function expectLaneError(fn) {
  let caught;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(LaneError);
  expect(/** @type {LaneError} */ (caught).kind).toBe("error");
}

describe("parseYaml scalar modes", () => {
  const scalarDoc = [
    "decimal: 1.10",
    "wholeFloat: 2.0",
    "leadingZero: 007",
    "hex: 0x10",
    "yesBool: true",
    "noBool: false",
    "nullWord: null",
    "tildeNull: ~",
    "empty:",
    "negZero: -0",
    "sci: 1e3",
    "inf: .inf",
    "nan: .nan",
    "commented: 1.10 # comment",
  ].join("\n");

  test("preserves exact source text for plain scalars under { scalars: 'text' }", () => {
    expect(parseYaml(scalarDoc, { scalars: "text" })).toEqual({
      decimal: "1.10",
      wholeFloat: "2.0",
      leadingZero: "007",
      hex: "0x10",
      yesBool: "true",
      noBool: "false",
      nullWord: "null",
      tildeNull: "~",
      empty: "",
      negZero: "-0",
      sci: "1e3",
      inf: ".inf",
      nan: ".nan",
      commented: "1.10",
    });
  });

  test("resolves plain scalars under default mode", () => {
    const parsed = /** @type {Record<string, unknown>} */ (parseYaml(scalarDoc));
    expect(parsed.decimal).toBe(1.1);
    expect(parsed.wholeFloat).toBe(2);
    expect(parsed.leadingZero).toBe(7);
    expect(parsed.hex).toBe(16);
    expect(parsed.yesBool).toBe(true);
    expect(parsed.noBool).toBe(false);
    expect(parsed.nullWord).toBeNull();
    expect(parsed.tildeNull).toBeNull();
    expect(parsed.empty).toBeNull();
    expect(Object.is(parsed.negZero, -0)).toBe(true);
    expect(parsed.sci).toBe(1000);
    expect(parsed.inf).toBe(Infinity);
    expect(Number.isNaN(parsed.nan)).toBe(true);
    expect(parsed.commented).toBe(1.1);
  });

  test.each([
    ["omitted options", (/** @type {string} */ src) => parseYaml(src)],
    ["undefined options", (/** @type {string} */ src) => parseYaml(src, undefined)],
    ["empty options object", (/** @type {string} */ src) => parseYaml(src, {})],
    ["undefined scalars option", (/** @type {string} */ src) => parseYaml(src, { scalars: undefined })],
    ["explicit default mode", (/** @type {string} */ src) => parseYaml(src, { scalars: "default" })],
  ])("keeps default scalar resolution with %s", (_label, run) => {
    const src = [
      "a: 1.10",
      "b: 2.0",
      "c: 007",
      "d: 0x10",
      "e: true",
      "f: null",
    ].join("\n");
    expect(run(src)).toEqual({
      a: 1.1,
      b: 2,
      c: 7,
      d: 16,
      e: true,
      f: null,
    });
  });
});

describe("parseYaml text mode structures", () => {
  test("handles collections, nested mappings, plain keys, quotes, block scalars, anchors, and !!str", () => {
    const doc = [
      "nested:",
      "  1.10: 2.0",
      "  true: 007",
      "blockSeq:",
      "  - 1.10",
      "  - true",
      "  - null",
      "flowSeq: [2.0, 0x10, false]",
      "flowMap: { 007: 1.10, false: ~ }",
      'doubleQuoted: "1.10"',
      "singleQuoted: '2.0'",
      'emptyQuoted: ""',
      "literal: |",
      "  1.10",
      "  007",
      "folded: >",
      "  line one",
      "  line two",
      "anchored: &ref 1.10",
      "aliased: *ref",
      "explicitStr: !!str 0x10",
    ].join("\n");

    expect(parseYaml(doc, { scalars: "text" })).toEqual({
      nested: {
        "1.10": "2.0",
        true: "007",
      },
      blockSeq: ["1.10", "true", "null"],
      flowSeq: ["2.0", "0x10", "false"],
      flowMap: { "007": "1.10", false: "~" },
      doubleQuoted: "1.10",
      singleQuoted: "2.0",
      emptyQuoted: "",
      literal: "1.10\n007\n",
      folded: "line one line two\n",
      anchored: "1.10",
      aliased: "1.10",
      explicitStr: "0x10",
    });
  });

  test.each([
    ["empty string", ""],
    ["whitespace only", "   \n\t\n"],
    ["comments only", "# first\n# second\n"],
  ])("returns null for %s under { scalars: 'text' }", (_label, src) => {
    expect(parseYaml(src, { scalars: "text" })).toBeNull();
  });

  test("handles explicit empty document marker differently by scalar mode", () => {
    expect(parseYaml("---\n", { scalars: "text" })).toBe("");
    expect(parseYaml("---\n")).toBeNull();
  });

  test.each([
    ["1.10", 1.1],
    ["2.0", 2],
    ["007", 7],
    ["0x10", 16],
    ["true", true],
    ["null", null],
  ])("preserves root-level plain scalar %s under { scalars: 'text' }", (raw, defaultValue) => {
    expect(parseYaml(raw, { scalars: "text" })).toBe(raw);
    expect(parseYaml(raw)).toBe(defaultValue);
  });
});

describe("parseYaml error handling", () => {
  test.each([
    ["malformed YAML", "broken: [1.10, 2.0\n"],
    ["multi-document YAML", "a: 1.10\n---\nb: 2.0\n"],
    ["non-failsafe explicit tag", "a: !!int 1\n"],
  ])("throws LaneError(error) on %s under { scalars: 'text' }", (_label, src) => {
    expectLaneError(() => parseYaml(src, { scalars: "text" }));
  });

  test.each([
    ["null", null],
    ["string", "text"],
    ["number", 123],
    ["array", []],
    ["unknown option key", { scalar: "text" }],
    ["null scalars mode", { scalars: null }],
    ["unknown scalars mode", { scalars: "failsafe" }],
    ["prototype property name", { scalars: "toString" }],
    ["boolean scalars mode", { scalars: true }],
    ["symbol scalars mode", { scalars: Symbol("text") }],
  ])("throws LaneError(error) on invalid options (%s)", (_label, invalidOptions) => {
    expectLaneError(() => Reflect.apply(parseYaml, undefined, ["a: 1.10\n", invalidOptions]));
  });
});
