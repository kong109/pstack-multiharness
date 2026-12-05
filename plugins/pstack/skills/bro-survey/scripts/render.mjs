#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const skillDir = join(here, "..");

const MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
};

const isNonEmptyString = (v) => typeof v === "string" && v.trim().length > 0;

function normalizeLines(value, fieldName) {
  if (typeof value === "string" && value.trim()) return [value.trim()];
  if (Array.isArray(value) && value.length > 0 && value.every(isNonEmptyString)) {
    return value.map((s) => s.trim());
  }
  throw new Error(`${fieldName} must be a non-empty string or array of non-empty strings`);
}

function normalizeStringList(value, fieldName, { required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new Error(`${fieldName} is required and must be a non-empty array of strings`);
    return [];
  }
  if (!Array.isArray(value) || !value.every(isNonEmptyString)) {
    throw new Error(`${fieldName} must be an array of non-empty strings`);
  }
  if (required && value.length === 0) {
    throw new Error(`${fieldName} must contain at least one item`);
  }
  return value.map((s) => s.trim());
}

function normalizeSvg(source) {
  if (!isNonEmptyString(source)) return null;
  const trimmed = source.trim();
  if (!/<svg\b/i.test(trimmed)) return trimmed;
  return trimmed.replace(/<svg\b([^>]*)>/i, (full, attrs) =>
    /\bxmlns\s*=/i.test(attrs) ? full : `<svg xmlns="http://www.w3.org/2000/svg"${attrs}>`
  );
}

function inlineImage(source, baseDir) {
  if (!isNonEmptyString(source)) return null;
  const trimmed = source.trim();
  if (/^(?:data:|https?:\/\/)/i.test(trimmed)) return trimmed;
  const candidate = isAbsolute(trimmed) ? trimmed : resolve(baseDir, trimmed);
  if (!existsSync(candidate)) {
    throw new Error(`visual image file not found: ${trimmed}`);
  }
  const ext = extname(candidate).toLowerCase();
  const mime = MIME_BY_EXT[ext];
  if (!mime) {
    throw new Error(`unsupported visual image extension "${ext}" for ${trimmed}`);
  }
  const encoded = readFileSync(candidate).toString("base64");
  return `data:${mime};base64,${encoded}`;
}

export function validateSurvey(raw, { baseDir = process.cwd() } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("survey data must be a JSON object");
  }
  if (!isNonEmptyString(raw.title)) {
    throw new Error("survey.title must be a non-empty string");
  }
  if (!Array.isArray(raw.questions) || raw.questions.length === 0) {
    throw new Error("survey.questions must be a non-empty array");
  }

  const seenQ = new Set();
  const questions = raw.questions.map((q, qi) => {
    const prefix = `questions[${qi}]`;
    if (!q || typeof q !== "object" || Array.isArray(q)) {
      throw new Error(`${prefix} must be an object`);
    }
    const id = isNonEmptyString(q.id) ? q.id.trim() : `Q${qi + 1}`;
    if (seenQ.has(id)) throw new Error(`duplicate question id "${id}"`);
    seenQ.add(id);

    if (!isNonEmptyString(q.title)) throw new Error(`${prefix} (${id}): title is required`);
    const shortTitle = isNonEmptyString(q.shortTitle) ? q.shortTitle.trim() : q.title.trim().slice(0, 28);
    const bro = normalizeLines(q.bro, `${prefix} (${id}).bro`);
    const details = normalizeStringList(q.details, `${prefix} (${id}).details`);

    const rawTodaySvg = q.todayVisualSvg ?? q.visualSvg;
    const rawTodayImg = q.todayVisualImage ?? q.visualImage;
    const todayVisualSvg = normalizeSvg(rawTodaySvg);
    const todayVisualImage = rawTodayImg ? inlineImage(rawTodayImg, baseDir) : null;
    if (!todayVisualSvg && !todayVisualImage) {
      throw new Error(`${prefix} (${id}): todayVisualSvg or todayVisualImage is required to demonstrate how things work today`);
    }

    if (!Array.isArray(q.options) || q.options.length < 3) {
      throw new Error(`${prefix} (${id}): options must have at least 3 choices (got ${Array.isArray(q.options) ? q.options.length : 0})`);
    }

    const seenOpt = new Set();
    let recommendedCount = 0;
    const options = q.options.map((opt, oi) => {
      const optPrefix = `${prefix} (${id}).options[${oi}]`;
      if (!opt || typeof opt !== "object" || Array.isArray(opt)) {
        throw new Error(`${optPrefix} must be an object`);
      }
      const optId = isNonEmptyString(opt.id) ? opt.id.trim() : String.fromCharCode(65 + oi);
      if (optId.toUpperCase() === "NONE") {
        throw new Error(`${optPrefix}: do not include a NONE option manually; the template adds "None of the above" automatically`);
      }
      if (seenOpt.has(optId)) throw new Error(`${prefix} (${id}): duplicate option id "${optId}"`);
      seenOpt.add(optId);

      if (!isNonEmptyString(opt.label)) throw new Error(`${optPrefix} (${optId}): label is required`);
      if (!isNonEmptyString(opt.summary)) throw new Error(`${optPrefix} (${optId}): summary is required`);
      const pros = normalizeStringList(opt.pros, `${optPrefix} (${optId}).pros`, { required: true });
      const cons = normalizeStringList(opt.cons, `${optPrefix} (${optId}).cons`, { required: true });
      const recommended = Boolean(opt.recommended);
      if (recommended) recommendedCount += 1;

      const rawOptSvg = opt.visualSvg ?? opt.afterVisualSvg;
      const rawOptImg = opt.visualImage ?? opt.afterVisualImage;
      const visualSvg = normalizeSvg(rawOptSvg);
      const visualImage = rawOptImg ? inlineImage(rawOptImg, baseDir) : null;
      if (!visualSvg && !visualImage) {
        throw new Error(`${optPrefix} (${optId}): visualSvg or visualImage is required to demonstrate how things work with this option`);
      }

      return {
        id: optId,
        label: opt.label.trim(),
        summary: opt.summary.trim(),
        recommended,
        pros,
        cons,
        visualSvg,
        visualImage,
        visualAlt: isNonEmptyString(opt.visualAlt ?? opt.afterAlt) ? (opt.visualAlt ?? opt.afterAlt).trim() : opt.label.trim(),
        visualCaption: isNonEmptyString(opt.visualCaption ?? opt.afterCaption) ? (opt.visualCaption ?? opt.afterCaption).trim() : opt.summary.trim(),
      };
    });

    if (recommendedCount === 0) {
      throw new Error(`${prefix} (${id}): at least one option must set recommended: true`);
    }

    return {
      id,
      shortTitle,
      title: q.title.trim(),
      bro,
      details,
      todayVisualSvg,
      todayVisualImage,
      todayAlt: isNonEmptyString(q.todayAlt ?? q.visualAlt) ? (q.todayAlt ?? q.visualAlt).trim() : `${q.title.trim()} (today)`,
      todayCaption: isNonEmptyString(q.todayCaption ?? q.visualCaption) ? (q.todayCaption ?? q.visualCaption).trim() : "How it works today",
      options,
    };
  });

  return {
    title: raw.title.trim(),
    context: isNonEmptyString(raw.context) ? raw.context.trim() : "",
    customCss: typeof raw.customCss === "string" ? raw.customCss : "",
    generated: new Date().toISOString().slice(0, 16).replace("T", " "),
    questions,
  };
}

export function renderSurveyHtml(survey, template = readFileSync(join(skillDir, "assets", "template.html"), "utf8")) {
  const safeJson = JSON.stringify(survey)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  return template.replace("/*__BRO_SURVEY_DATA__*/null", () => safeJson);
}

function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      data: { type: "string" },
      out: { type: "string" },
    },
  });
  if (!values.data || !values.out) {
    throw new Error("usage: render.mjs --data <survey.json> --out <survey.html>");
  }
  const dataPath = resolve(values.data);
  const outPath = resolve(values.out);
  const raw = JSON.parse(readFileSync(dataPath, "utf8"));
  const survey = validateSurvey(raw, { baseDir: dirname(dataPath) });
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, renderSurveyHtml(survey));
  console.log(`rendered ${survey.questions.length} question(s) from ${dataPath} -> ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
