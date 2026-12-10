import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const laneDir = join(repoRoot, "plugins", "pstack", "skills", "lane");

describe("lane component license and notice", () => {
  test("plugins/pstack/skills/lane/LICENSE contains MIT terms and required copyright lines", () => {
    const licensePath = join(laneDir, "LICENSE");
    expect(existsSync(licensePath)).toBe(true);

    const text = readFileSync(licensePath, "utf8");
    expect(text.trim().length).toBeGreaterThan(0);
    expect(text).toContain("MIT License");
    expect(text).toContain("Permission is hereby granted, free of charge, to any person obtaining a copy");
    expect(text).toContain('THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND');
    expect(text).toContain("Copyright (c) 2025 Raine Virta and workmux contributors");
    expect(text).toContain("Copyright (c) 2026 Workrex contributors");
    expect(text).toContain("Copyright (c) 2026 pstack-multiharness contributors");
  });

  test("plugins/pstack/skills/lane/NOTICE is a single paragraph attributing Workrex and workmux", () => {
    const noticePath = join(laneDir, "NOTICE");
    expect(existsSync(noticePath)).toBe(true);

    const text = readFileSync(noticePath, "utf8").trim();
    expect(text.length).toBeGreaterThan(0);

    const paragraphs = text.split(/\r?\n\s*\r?\n/);
    expect(paragraphs).toHaveLength(1);

    expect(text).toContain("Workrex");
    expect(text).toContain("workmux");
    expect(text).toContain("https://github.com/raine/workmux");
    expect(text).toContain("Raine Virta");
    expect(text).toContain("MIT license");
  });

  test("plugins/pstack/skills/lane/scripts/vendor/LICENSE remains intact", () => {
    const vendorLicensePath = join(laneDir, "scripts", "vendor", "LICENSE");
    expect(existsSync(vendorLicensePath)).toBe(true);

    const text = readFileSync(vendorLicensePath, "utf8");
    expect(text.trim().length).toBeGreaterThan(0);
    expect(text).toContain("MIT License");
    expect(text).toContain("Vitaly Puzrin");
  });
});
