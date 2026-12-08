import { existsSync, realpathSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";

export class ParityLeakError extends Error {
  constructor(message, output) {
    super(message);
    this.name = "ParityLeakError";
    this.output = output;
  }
}

function canonPosix(p) {
  if (typeof p !== "string" || p.length === 0) return "";
  const abs = resolve(p);
  let real = abs;
  if (existsSync(abs)) {
    try {
      real = realpathSync(abs);
    } catch {
      real = abs;
    }
  }
  return real.replace(/\\/g, "/").replace(/\/+$/, "");
}

function isInsideOrEqual(child, parent) {
  if (!child || !parent) return false;
  return child === parent || child.startsWith(`${parent}/`);
}

function isMainEntry(entry, repoCanon, repoName) {
  if (entry.is_main === true || entry.isMain === true) return true;
  if (entry.branch === "main" && !entry.handle) return true;
  if (entry.handle === "main") return true;
  if (typeof entry.worktree === "string" && canonPosix(entry.worktree) === repoCanon) return true;
  if (typeof entry.path === "string" && isAbsolute(entry.path) && canonPosix(entry.path) === repoCanon) {
    return true;
  }
  if (entry.name === "main" || (repoName && entry.name === repoName && entry.branch === "main")) {
    return true;
  }
  return false;
}

function inspectJsonForLeakage(value, ctx, rawJson) {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) inspectJsonForLeakage(item, ctx, rawJson);
    return;
  }

  const { prefix, repoCanon, worktreeCanon, repoName } = ctx;
  const looksLikeLaneRecord =
    "handle" in value ||
    "worktree" in value ||
    "branch" in value ||
    "status" in value ||
    "agent" in value ||
    ("path" in value && typeof value.path === "string" && isAbsolute(value.path));

  if (looksLikeLaneRecord && !isMainEntry(value, repoCanon, repoName)) {
    if (typeof value.handle === "string" && value.handle.length > 0 && !value.handle.startsWith(prefix)) {
      throw new ParityLeakError(
        `parity leakage detected: foreign handle "${value.handle}" does not start with "${prefix}"`,
        rawJson,
      );
    }
    if (
      typeof value.name === "string" &&
      value.name.length > 0 &&
      value.name !== "main" &&
      !value.name.startsWith(prefix) &&
      !("handle" in value)
    ) {
      throw new ParityLeakError(
        `parity leakage detected: foreign name "${value.name}" does not start with "${prefix}"`,
        rawJson,
      );
    }
    if (
      typeof value.branch === "string" &&
      value.branch.length > 0 &&
      value.branch !== "main" &&
      !value.branch.startsWith(prefix)
    ) {
      throw new ParityLeakError(
        `parity leakage detected: foreign branch "${value.branch}" does not start with "${prefix}"`,
        rawJson,
      );
    }
    if (typeof value.worktree === "string" && value.worktree.length > 0) {
      const wtCanon = canonPosix(value.worktree);
      if (wtCanon !== repoCanon && !isInsideOrEqual(wtCanon, worktreeCanon)) {
        throw new ParityLeakError(
          `parity leakage detected: foreign worktree path "${value.worktree}" outside run worktree dir`,
          rawJson,
        );
      }
    }
    if (typeof value.path === "string" && isAbsolute(value.path)) {
      const pCanon = canonPosix(value.path);
      if (pCanon !== repoCanon && !isInsideOrEqual(pCanon, worktreeCanon)) {
        throw new ParityLeakError(
          `parity leakage detected: foreign path "${value.path}" outside run directories`,
          rawJson,
        );
      }
    }
  }

  for (const child of Object.values(value)) {
    if (child && typeof child === "object") {
      inspectJsonForLeakage(child, ctx, rawJson);
    }
  }
}

export function detectLeakage(rawFacts, { prefix, repoDir, worktreeDir }) {
  const repoCanon = canonPosix(repoDir);
  const worktreeCanon = canonPosix(worktreeDir);
  const repoName = repoCanon ? basename(repoCanon) : "";

  if (Array.isArray(rawFacts?.worktrees)) {
    for (const wt of rawFacts.worktrees) {
      const wtPath = typeof wt === "string" ? wt : wt?.path;
      const wtCanon = canonPosix(wtPath);
      if (wtCanon === repoCanon) continue;

      if (!isInsideOrEqual(wtCanon, worktreeCanon)) {
        throw new ParityLeakError(
          `parity leakage detected: foreign worktree "${wtPath}" is outside run worktree dir`,
          rawFacts.worktrees,
        );
      }

      const handle = typeof wt === "object" && typeof wt?.handle === "string" ? wt.handle : null;
      const branch = typeof wt === "object" && typeof wt?.branch === "string" ? wt.branch : null;
      const dirName = basename(wtCanon);

      if (handle && !handle.startsWith(prefix)) {
        throw new ParityLeakError(
          `parity leakage detected: foreign worktree handle "${handle}" does not start with "${prefix}"`,
          rawFacts.worktrees,
        );
      }
      const nameMatches = dirName.startsWith(prefix);
      const branchMatches = branch ? branch.startsWith(prefix) : false;
      if (!nameMatches && !branchMatches) {
        throw new ParityLeakError(
          `parity leakage detected: worktree "${wtPath}" (branch "${branch ?? ""}") does not carry prefix "${prefix}"`,
          rawFacts.worktrees,
        );
      }
    }
  }

  if (Array.isArray(rawFacts?.branches)) {
    for (const rawBranch of rawFacts.branches) {
      if (typeof rawBranch !== "string" || rawBranch.length === 0) continue;
      const branch = rawBranch.replace(/^refs\/heads\//, "");
      if (branch === "main") continue;
      if (!branch.startsWith(prefix)) {
        throw new ParityLeakError(
          `parity leakage detected: foreign branch "${branch}" does not start with "${prefix}"`,
          rawFacts.branches,
        );
      }
    }
  }

  if (rawFacts?.json !== undefined && rawFacts.json !== null) {
    inspectJsonForLeakage(
      rawFacts.json,
      { prefix, repoCanon, worktreeCanon, repoName },
      rawFacts.json,
    );
  }

  if (Array.isArray(rawFacts?.session)) {
    for (const entry of rawFacts.session) {
      const label = typeof entry?.label === "string" ? entry.label : "";
      if (label && !label.includes(prefix)) {
        throw new ParityLeakError(
          `parity leakage detected: foreign session "${label}" does not carry prefix "${prefix}"`,
          rawFacts.session,
        );
      }
    }
  }
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === "object") {
    const keysA = Object.keys(a).sort();
    const keysB = Object.keys(b).sort();
    if (keysA.length !== keysB.length) return false;
    for (let i = 0; i < keysA.length; i += 1) {
      if (keysA[i] !== keysB[i]) return false;
      if (!deepEqual(a[keysA[i]], b[keysB[i]])) return false;
    }
    return true;
  }
  return false;
}

function preview(val) {
  if (val === undefined) return "undefined";
  const text = JSON.stringify(val);
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

function summarizeDiff(fact, expected, actual) {
  if (fact === "exit") {
    return `expected ${expected}, got ${actual}`;
  }
  return `expected ${preview(expected)}, got ${preview(actual)}`;
}

export function compareFacts(parityCase, leftFacts, rightFacts) {
  for (const fact of parityCase.compare) {
    const expected = leftFacts?.[fact];
    const actual = rightFacts?.[fact];
    if (!deepEqual(expected, actual)) {
      const firstDiff = {
        fact,
        expected,
        actual,
        summary: summarizeDiff(fact, expected, actual),
      };
      if (parityCase.expectedDifference) {
        return {
          status: "expected-difference",
          firstDiff,
          reason: parityCase.expectedDifference,
        };
      }
      return { status: "differs", firstDiff };
    }
  }
  return { status: "same" };
}

export function formatCaseLine(result) {
  switch (result.status) {
    case "same":
      return `same ${result.name}`;
    case "expected-difference":
      return `expected-difference ${result.name} (${result.firstDiff.fact}: ${result.reason})`;
    case "differs":
      return `differs ${result.name} (${result.firstDiff.fact}: ${result.firstDiff.summary})`;
    case "missing":
      return result.reason ? `missing ${result.name} (${result.reason})` : `missing ${result.name}`;
    case "lane-only":
      return result.note ? `lane only ${result.name} (${result.note})` : `lane only ${result.name}`;
    case "skip":
      return result.reason ? `skip ${result.name} (${result.reason})` : `skip ${result.name}`;
    case "workrex":
      return `workrex ${result.name} (exit ${result.facts?.exit ?? "?"})`;
    default:
      return `${result.status} ${result.name}`;
  }
}
