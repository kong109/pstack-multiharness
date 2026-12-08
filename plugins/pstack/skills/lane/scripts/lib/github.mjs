import { LaneError } from "./errors.mjs";

/**
 * @typedef {import("./types.mjs").Pr & {
 *   base: string,
 *   draft: boolean,
 *   headOwner: string | null,
 *   title: string,
 *   author: string | null,
 * }} PrRecord
 */

const PR_JSON_FIELDS =
  "number,state,headRefName,headRefOid,mergeCommit,isCrossRepository,baseRefName,isDraft,headRepositoryOwner,title,author";

const PR_STATES = new Map([
  ["OPEN", "open"],
  ["MERGED", "merged"],
  ["CLOSED", "closed"],
]);

const MISSING_GH_MESSAGE =
  "GitHub CLI (gh) is not installed or not on PATH. Install it from https://cli.github.com/ and run `gh auth login`.";

const AUTH_GH_MESSAGE =
  "GitHub CLI (gh) is not authenticated. Run `gh auth login` or set GH_TOKEN.";

const MISSING_GH_RE =
  /\b(?:enoent|command not found|executable not found|not recognized as (?:an internal or external command|(?:the |a )?name of a cmdlet)|cannot find the file)\b|(?:^|[:/\s])gh:\s*(?:not found|no such file or directory)/i;

const UNAMBIGUOUS_MISSING_GH_RE =
  /\b(?:command not found|executable not found|not recognized as (?:an internal or external command|(?:the |a )?name of a cmdlet)|cannot find the file)\b|(?:^|[:/\s])gh:\s*(?:not found|no such file or directory)/i;

const AUTH_GH_RE =
  /\b(?:to get started with github cli|not logged into any github hosts|to log in, run:\s*gh auth login|authentication required|bad credentials|must authenticate|no oauth token|token in .* is invalid|failed to log in|http 401)\b/i;

const PR_NOT_FOUND_RE =
  /could not resolve to a pullrequest|no pull requests? found|pull request\s+#?\d*\s*not found/i;

const NOT_FOUND = Symbol("not_found");

/**
 * @type {ReadonlyArray<{
 *   match: (res: { code: number, stderr: string }, allowNotFound: boolean) => boolean,
 *   outcome: (res: { code: number, stderr: string }, subcommand: string) => string | null,
 * }>}
 */
const GH_FAILURE_RULES = Object.freeze([
  {
    match: (res) => res.code === 127 || res.code === 9009 || MISSING_GH_RE.test(res.stderr),
    outcome: () => MISSING_GH_MESSAGE,
  },
  {
    match: (res) => res.code === 4 || AUTH_GH_RE.test(res.stderr),
    outcome: () => AUTH_GH_MESSAGE,
  },
  {
    match: (res, allowNotFound) => allowNotFound && PR_NOT_FOUND_RE.test(res.stderr),
    outcome: () => null,
  },
  {
    match: () => true,
    outcome: (res, subcommand) => {
      const detail = res.stderr.trim() || `exit code ${res.code}`;
      return `gh ${subcommand} failed: ${detail}`;
    },
  },
]);

/**
 * @param {string} value
 * @returns {string}
 */
function asciiLower(value) {
  return value.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

/**
 * @param {unknown} cwd
 */
function assertCwd(cwd) {
  if (typeof cwd !== "string" || cwd.trim().length === 0) {
    throw new LaneError("error", "cwd must be a non-empty string");
  }
}

/**
 * @param {unknown} value
 * @param {string} label
 */
function assertPositiveInt(value, label) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new LaneError("error", `${label} must be a positive integer`);
  }
}

/**
 * @param {unknown} container
 * @param {string} key
 * @returns {string | null}
 */
function optionalNestedString(container, key) {
  if (!container || typeof container !== "object") return null;
  const val = /** @type {Record<string, unknown>} */ (container)[key];
  return typeof val === "string" && val.length > 0 ? val : null;
}

/**
 * @param {unknown} raw
 * @returns {PrRecord}
 */
function parsePr(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new LaneError("error", "invalid gh pull request payload: expected an object");
  }
  const record = /** @type {Record<string, unknown>} */ (raw);

  if (
    typeof record.number !== "number" ||
    !Number.isSafeInteger(record.number) ||
    record.number <= 0
  ) {
    throw new LaneError("error", "invalid gh pull request payload: missing positive integer number");
  }

  const state = typeof record.state === "string" ? PR_STATES.get(record.state) : undefined;
  if (!state) {
    throw new LaneError(
      "error",
      `invalid gh pull request payload: unexpected state "${String(record.state)}"`,
    );
  }

  if (typeof record.headRefName !== "string" || record.headRefName.length === 0) {
    throw new LaneError("error", "invalid gh pull request payload: missing headRefName");
  }

  return {
    number: record.number,
    state: /** @type {"open" | "merged" | "closed"} */ (state),
    branch: record.headRefName,
    head: typeof record.headRefOid === "string" ? record.headRefOid : "",
    mergeCommit: optionalNestedString(record.mergeCommit, "oid"),
    fork: record.isCrossRepository === true,
    base: typeof record.baseRefName === "string" ? record.baseRefName : "",
    draft: record.isDraft === true,
    headOwner: optionalNestedString(record.headRepositoryOwner, "login"),
    title: typeof record.title === "string" ? record.title : "",
    author: optionalNestedString(record.author, "login"),
  };
}

/**
 * @param {unknown} raw
 * @returns {PrRecord[]}
 */
function parsePrList(raw) {
  if (!Array.isArray(raw)) {
    throw new LaneError("error", "invalid gh pull request list payload: expected an array");
  }
  return raw.map(parsePr);
}

/**
 * @param {import("./types.mjs").Io} io
 * @returns {Promise<boolean>}
 */
async function ghExecutableExists(io) {
  const probeOpts = io.os === "windows" ? {} : { cwd: "/" };
  try {
    const probe = await io.exec(["gh", "--version"], probeOpts);
    return probe.code !== 127 && probe.code !== 9009 && !MISSING_GH_RE.test(probe.stderr);
  } catch {
    return false;
  }
}

/**
 * @param {import("./types.mjs").Io} io
 * @param {string} cwd
 * @param {string[]} args
 * @param {{ allowNotFound?: boolean }} [opts]
 * @returns {Promise<unknown>}
 */
async function runGh(io, cwd, args, opts = {}) {
  const subcommand = args.slice(0, 2).join(" ");
  let res;
  try {
    res = await io.exec(["gh", ...args], { cwd });
  } catch (err) {
    if (err instanceof LaneError && err.kind === "timeout") {
      throw err;
    }
    const errCode =
      err && typeof err === "object" && "code" in err
        ? /** @type {{ code?: unknown }} */ (err).code
        : undefined;
    const message = err instanceof Error ? err.message : String(err);
    if (UNAMBIGUOUS_MISSING_GH_RE.test(message)) {
      throw new LaneError("error", MISSING_GH_MESSAGE);
    }
    if (errCode === "ENOENT" || /\benoent\b/i.test(message)) {
      if (await ghExecutableExists(io)) {
        throw new LaneError("error", `working directory does not exist: ${cwd}`);
      }
      throw new LaneError("error", MISSING_GH_MESSAGE);
    }
    if (err instanceof LaneError) {
      throw err;
    }
    throw new LaneError("error", `gh ${subcommand} failed: ${message}`);
  }

  if (res.code !== 0) {
    for (const rule of GH_FAILURE_RULES) {
      if (rule.match(res, opts.allowNotFound === true)) {
        const message = rule.outcome(res, subcommand);
        if (message === null) return NOT_FOUND;
        throw new LaneError("error", message);
      }
    }
  }

  const trimmed = res.stdout.trim();
  if (trimmed.length === 0) {
    throw new LaneError("error", `gh ${subcommand} returned empty output`);
  }
  try {
    return JSON.parse(trimmed);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new LaneError("error", `gh ${subcommand} returned invalid JSON: ${detail}`);
  }
}

/**
 * @param {number} number
 * @returns {string}
 */
export function prHeadRef(number) {
  assertPositiveInt(number, "pull request number");
  return `refs/pull/${number}/head`;
}

/**
 * Parse a pull request number or GitHub HTTPS pull request URL.
 *
 * @param {number | string} value
 * @returns {{ number: number, ref: string }}
 */
export function parsePrRef(value) {
  if (typeof value === "number") {
    assertPositiveInt(value, "pull request reference");
    return { number: value, ref: prHeadRef(value) };
  }
  if (typeof value !== "string") {
    throw new LaneError(
      "error",
      "pull request reference must be a positive integer or GitHub pull request URL",
    );
  }

  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new LaneError("error", "pull request reference must not be empty");
  }

  if (/^\+?[0-9]+$/.test(trimmed)) {
    const number = Number(trimmed);
    if (!Number.isSafeInteger(number) || number <= 0) {
      throw new LaneError("error", `invalid pull request number "${trimmed}"`);
    }
    return { number, ref: prHeadRef(number) };
  }

  if (/^https?:\/\//i.test(trimmed)) {
    let url;
    try {
      url = new URL(trimmed);
    } catch {
      throw new LaneError("error", `invalid pull request URL "${trimmed}"`);
    }

    if (url.pathname.includes("/-/merge_requests/")) {
      throw new LaneError(
        "error",
        "GitLab merge request URLs are not supported; only GitHub pull requests are supported",
      );
    }
    if (url.protocol !== "https:") {
      throw new LaneError("error", `pull request URL must use https://: "${trimmed}"`);
    }
    if (url.username || url.password || !url.hostname) {
      throw new LaneError("error", `invalid pull request URL "${trimmed}"`);
    }
    if (trimmed.includes("?") || trimmed.includes("#") || trimmed.includes("\\")) {
      throw new LaneError(
        "error",
        `pull request URL must not include a query string or fragment: "${trimmed}"`,
      );
    }

    const rawPathStart = trimmed.indexOf("/", "https://".length);
    if (rawPathStart === -1) {
      throw new LaneError("error", `invalid GitHub pull request URL "${trimmed}"`);
    }
    const rawPath = trimmed.slice(rawPathStart);
    const normalizedPath = rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
    const segments = normalizedPath.slice(1).split("/");
    if (
      segments.length !== 4 ||
      segments[0].length === 0 ||
      segments[1].length === 0 ||
      segments[0] === "." ||
      segments[0] === ".." ||
      segments[1] === "." ||
      segments[1] === ".." ||
      segments[2] !== "pull" ||
      !/^\+?[0-9]+$/.test(segments[3])
    ) {
      throw new LaneError(
        "error",
        `invalid GitHub pull request URL "${trimmed}"; expected https://<host>/<owner>/<repo>/pull/<number>`,
      );
    }

    const number = Number(segments[3]);
    if (!Number.isSafeInteger(number) || number <= 0) {
      throw new LaneError("error", `invalid pull request number in URL "${trimmed}"`);
    }
    return { number, ref: prHeadRef(number) };
  }

  throw new LaneError(
    "error",
    `invalid pull request reference "${trimmed}"; expected a positive integer or https://<host>/<owner>/<repo>/pull/<number>`,
  );
}

/**
 * Look up the pull request associated with a branch, optionally filtered by head repository owner.
 *
 * @param {import("./types.mjs").Io} io
 * @param {{ cwd: string, branch: string, owner?: string | null }} opts
 * @returns {Promise<PrRecord | null>}
 */
export async function prForBranch(io, opts) {
  if (!opts || typeof opts !== "object") {
    throw new LaneError("error", "prForBranch requires an options object");
  }
  assertCwd(opts.cwd);
  if (typeof opts.branch !== "string" || opts.branch.trim().length === 0) {
    throw new LaneError("error", "branch must be a non-empty string");
  }

  let wantedOwner = null;
  if (opts.owner !== undefined && opts.owner !== null) {
    if (typeof opts.owner !== "string" || opts.owner.trim().length === 0) {
      throw new LaneError("error", "owner must be a non-empty string");
    }
    wantedOwner = asciiLower(opts.owner);
  }

  const raw = await runGh(io, opts.cwd, [
    "pr",
    "list",
    "--head",
    opts.branch,
    "--state",
    "all",
    "--limit",
    "50",
    "--json",
    PR_JSON_FIELDS,
  ]);
  const prs = parsePrList(raw);
  const match = prs.find((pr) => {
    if (pr.branch !== opts.branch) return false;
    if (wantedOwner === null) return !pr.fork;
    return pr.headOwner !== null && asciiLower(pr.headOwner) === wantedOwner;
  });
  return match ?? null;
}

/**
 * Look up a pull request by number. Returns `null` when the pull request does not exist.
 *
 * @param {import("./types.mjs").Io} io
 * @param {{ cwd: string, number: number }} opts
 * @returns {Promise<PrRecord | null>}
 */
export async function prByNumber(io, opts) {
  if (!opts || typeof opts !== "object") {
    throw new LaneError("error", "prByNumber requires an options object");
  }
  assertCwd(opts.cwd);
  assertPositiveInt(opts.number, "pull request number");

  const raw = await runGh(
    io,
    opts.cwd,
    ["pr", "view", String(opts.number), "--json", PR_JSON_FIELDS],
    { allowNotFound: true },
  );
  if (raw === NOT_FOUND) return null;
  return parsePr(raw);
}

/**
 * List pull requests for a repository in a single `gh pr list` call.
 *
 * @param {import("./types.mjs").Io} io
 * @param {{ cwd: string }} opts
 * @returns {Promise<PrRecord[]>}
 */
export async function listPrs(io, opts) {
  if (!opts || typeof opts !== "object") {
    throw new LaneError("error", "listPrs requires an options object");
  }
  assertCwd(opts.cwd);

  const raw = await runGh(io, opts.cwd, [
    "pr",
    "list",
    "--state",
    "all",
    "--limit",
    "200",
    "--json",
    PR_JSON_FIELDS,
  ]);
  return parsePrList(raw);
}
