import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { renderSurveyHtml, validateSurvey } from "../plugins/pstack/skills/bro-survey/scripts/render.mjs";

const renderScript = fileURLToPath(new URL("../plugins/pstack/skills/bro-survey/scripts/render.mjs", import.meta.url));
const templatePath = fileURLToPath(new URL("../plugins/pstack/skills/bro-survey/assets/template.html", import.meta.url));

const dirs = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "pstack-bro-survey-"));
  dirs.push(dir);
  return dir;
};

const sampleSurvey = () => ({
  title: "Wave 2 Blocking Decisions",
  context: "Two owner calls are blocking the checkout refactor.",
  customCss: "@keyframes pulseDot { 0%, 100% { opacity: 1; } 50% { opacity: 0.4; } }",
  questions: [
    {
      id: "Q1",
      shortTitle: "Double-click pay",
      title: "How should we handle fast double-clicks on Pay?",
      bro: [
        "Right now tapping Pay twice fast can send two charges.",
        "Pick whether we reuse the first charge, reject the second click, or only disable the button.",
      ],
      details: ["src/checkout/pay.ts generates a fresh gateway token per request."],
      todayVisualSvg:
        '<svg viewBox="0 0 460 155"><circle cx="60" cy="75" r="20" style="animation:pulseDot 2s infinite"/><text x="110" y="80">2 charges</text></svg>',
      todayCaption: "Two taps hit checkout and create two charges.",
      options: [
        {
          id: "A",
          label: "Reuse the first charge",
          recommended: true,
          summary: "Return the same receipt for duplicate clicks.",
          pros: ["Stops duplicate charges on clicks and retries"],
          cons: ["Needs a 24h key table"],
          visualSvg: '<svg viewBox="0 0 460 155"><rect x="10" y="10" width="120" height="40"/><text x="20" y="35">1 cached receipt</text></svg>',
          visualCaption: "Second click returns the cached first receipt.",
        },
        {
          id: "B",
          label: "Reject second click (409)",
          recommended: false,
          summary: "Lock the cart and error on the second tap.",
          pros: ["No key table needed"],
          cons: ["Flaky mobile retries see false errors"],
          visualSvg: '<svg viewBox="0 0 460 155"><rect x="10" y="10" width="120" height="40"/><text x="20" y="35">409 Conflict</text></svg>',
          visualCaption: "Second click bounces with a 409 error.",
        },
        {
          id: "C",
          label: "Disable button in UI only",
          recommended: false,
          summary: "Grey out the button in the browser.",
          pros: ["Fast frontend-only tweak"],
          cons: ["Does not stop network retries"],
          visualSvg: '<svg viewBox="0 0 460 155"><rect x="10" y="10" width="120" height="40"/><text x="20" y="35">Button greyed</text></svg>',
          visualCaption: "Button greys out locally; retries still reach the server.",
        },
      ],
    },
    {
      id: "Q2",
      shortTitle: "Cache limit",
      title: "How big should the local image cache grow?",
      bro: "We cache thumbnails locally so scrolling stays instant, but unbounded growth fills small disks.",
      todayVisualSvg: '<svg viewBox="0 0 460 155"><rect x="20" y="60" width="380" height="28"/><text x="24" y="45">Unbounded disk fill</text></svg>',
      todayCaption: "Thumbnails accumulate forever with no ceiling.",
      options: [
        {
          id: "A",
          label: "Cap at 250 MB (LRU)",
          recommended: true,
          summary: "Evict least-recently-used files past 250 MB.",
          pros: ["Predictable disk ceiling", "Keeps hot assets fast"],
          cons: ["Needs small LRU eviction hook"],
          visualSvg: '<svg viewBox="0 0 460 155"><rect x="20" y="60" width="150" height="28"/><text x="24" y="45">250 MB LRU cap</text></svg>',
          visualCaption: "Oldest thumbnails drop cleanly once cache hits 250 MB.",
        },
        {
          id: "B",
          label: "Cap at 1 GB",
          recommended: false,
          summary: "Higher ceiling before evicting.",
          pros: ["Fewer cache misses for large media"],
          cons: ["Heavy on 256 GB laptops"],
          visualSvg: '<svg viewBox="0 0 460 155"><rect x="20" y="60" width="280" height="28"/><text x="24" y="45">1 GB cap</text></svg>',
          visualCaption: "Cache holds up to 1 GB before evicting.",
        },
        {
          id: "C",
          label: "Clear cache on app quit",
          recommended: false,
          summary: "Drop cached thumbnails each session.",
          pros: ["Zero long-term disk use"],
          cons: ["Slow cold start every launch"],
          visualSvg: '<svg viewBox="0 0 460 155"><rect x="20" y="60" width="60" height="28"/><text x="24" y="45">Wiped on quit</text></svg>',
          visualCaption: "Cache resets to zero when the app closes.",
        },
      ],
    },
  ],
});

describe("bro-survey validation", () => {
  test("accepts a valid multi-question survey and normalizes string bro fields", () => {
    const validated = validateSurvey(sampleSurvey());
    expect(validated.questions).toHaveLength(2);
    expect(validated.questions[1].bro).toEqual([
      "We cache thumbnails locally so scrolling stays instant, but unbounded growth fills small disks.",
    ]);
    expect(validated.questions[0].todayVisualSvg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(validated.questions[0].todayVisualSvg).toContain("2 charges");
    expect(validated.questions[0].options[1].visualSvg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(validated.questions[0].options[1].visualSvg).toContain("409 Conflict");
  });

  test("preserves existing xmlns without duplicating it", () => {
    const survey = sampleSurvey();
    survey.questions[0].todayVisualSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 460 155"><rect width="10" height="10"/></svg>';
    const validated = validateSurvey(survey);
    expect(validated.questions[0].todayVisualSvg.match(/xmlns=/g)).toHaveLength(1);
  });

  test("supports legacy/shorthand visual aliases on question and options", () => {
    const survey = sampleSurvey();
    delete survey.questions[1].todayVisualSvg;
    delete survey.questions[1].todayCaption;
    survey.questions[1].visualSvg = '<svg viewBox="0 0 460 155"><rect width="40" height="40"/></svg>';
    survey.questions[1].visualCaption = "Alias today caption";

    delete survey.questions[1].options[0].visualSvg;
    delete survey.questions[1].options[0].visualCaption;
    survey.questions[1].options[0].afterVisualSvg = '<svg viewBox="0 0 460 155"><circle r="15"/></svg>';
    survey.questions[1].options[0].afterCaption = "Alias option caption";

    const validated = validateSurvey(survey);
    expect(validated.questions[1].todayVisualSvg).toContain("<rect");
    expect(validated.questions[1].todayCaption).toBe("Alias today caption");
    expect(validated.questions[1].options[0].visualSvg).toContain("<circle");
    expect(validated.questions[1].options[0].visualCaption).toBe("Alias option caption");
  });

  test("rejects missing today visual on a question", () => {
    const bad = sampleSurvey();
    delete bad.questions[0].todayVisualSvg;
    expect(() => validateSurvey(bad)).toThrow("todayVisualSvg or todayVisualImage is required");
  });

  test("rejects missing per-option visual on any option", () => {
    const bad = sampleSurvey();
    delete bad.questions[0].options[1].visualSvg;
    expect(() => validateSurvey(bad)).toThrow("visualSvg or visualImage is required");
  });

  test("rejects fewer than three options per question", () => {
    const bad = sampleSurvey();
    bad.questions[0].options.pop();
    expect(() => validateSurvey(bad)).toThrow("at least 3 choices");
  });

  test("rejects a question with no recommended option", () => {
    const bad = sampleSurvey();
    bad.questions[0].options[0].recommended = false;
    expect(() => validateSurvey(bad)).toThrow("recommended: true");
  });

  test("rejects missing pros or cons on an option", () => {
    const badPros = sampleSurvey();
    badPros.questions[0].options[1].pros = [];
    expect(() => validateSurvey(badPros)).toThrow(".pros");

    const badCons = sampleSurvey();
    delete badCons.questions[0].options[2].cons;
    expect(() => validateSurvey(badCons)).toThrow(".cons");
  });

  test("rejects manual NONE option and duplicate ids", () => {
    const manualNone = sampleSurvey();
    manualNone.questions[0].options.push({
      id: "NONE",
      label: "None of the above",
      recommended: false,
      summary: "Manual none",
      pros: ["x"],
      cons: ["y"],
      visualSvg: "<svg/>",
    });
    expect(() => validateSurvey(manualNone)).toThrow("do not include a NONE option manually");

    const dupQ = sampleSurvey();
    dupQ.questions[1].id = "Q1";
    expect(() => validateSurvey(dupQ)).toThrow('duplicate question id "Q1"');
  });

  test("inlines local todayVisualImage and option visualImage files as base64 data URIs", () => {
    const dir = scratch();
    const todayPng = join(dir, "today.png");
    const optionPng = join(dir, "option-b.png");
    const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    writeFileSync(todayPng, pngHeader);
    writeFileSync(optionPng, pngHeader);

    const survey = sampleSurvey();
    delete survey.questions[1].todayVisualSvg;
    survey.questions[1].todayVisualImage = "today.png";
    delete survey.questions[1].options[1].visualSvg;
    survey.questions[1].options[1].visualImage = "option-b.png";

    const validated = validateSurvey(survey, { baseDir: dir });
    expect(validated.questions[1].todayVisualImage).toMatch(/^data:image\/png;base64,/);
    expect(validated.questions[1].options[1].visualImage).toMatch(/^data:image\/png;base64,/);
  });
});

describe("bro-survey renderer and template", () => {
  test("embeds escaped JSON safely and includes before/after comparison and stepper controls", () => {
    const survey = sampleSurvey();
    survey.questions[0].bro = ["Avoid </script><script>alert(1)</script> injection."];
    const html = renderSurveyHtml(validateSurvey(survey));
    expect(html).not.toContain("</script><script>alert(1)");
    expect(html).toContain("\\u003c/script>");
    expect(html).toContain('id="questionNav"');
    expect(html).toContain('id="prevBtn"');
    expect(html).toContain('id="nextBtn"');
    expect(html).toContain("compare-stage");
    expect(html).toContain("todayVisualCanvas");
    expect(html).toContain("afterVisualCanvas");
    expect(html).toContain("afterPaneTag");
    expect(html).toContain("Preview: Option");
    expect(html).toContain("With Option");
    expect(html).toContain('id="zoomGrid"');
    expect(html).toContain("None of the above");
    expect(html).toContain("Copy all results");
    expect(html).toContain("startViewTransition");
    expect(html).toContain("prefers-reduced-motion");
    expect(html).toContain('parseFromString(svgMarkup, "text/html")');
    expect(html).not.toContain('parseFromString(svgMarkup, "image/svg+xml")');
  });

  test("template script parses as valid JavaScript after data injection", () => {
    const html = renderSurveyHtml(validateSurvey(sampleSurvey()), readFileSync(templatePath, "utf8"));
    const match = html.match(/<script>\n([\s\S]*?)\n<\/script>/);
    expect(match).not.toBeNull();
    expect(() => new Function(match[1])).not.toThrow();
  });

  test("CLI renders standalone HTML file and exits 0", () => {
    const dir = scratch();
    const dataPath = join(dir, "survey.json");
    const outPath = join(dir, "out", "survey.html");
    writeFileSync(dataPath, JSON.stringify(sampleSurvey(), null, 2));
    const res = spawnSync(process.execPath, [renderScript, "--data", dataPath, "--out", outPath], { encoding: "utf8" });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("rendered 2 question(s)");
    expect(existsSync(outPath)).toBe(true);
    expect(readFileSync(outPath, "utf8")).toContain("Wave 2 Blocking Decisions");
  });
});
