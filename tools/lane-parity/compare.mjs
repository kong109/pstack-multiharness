import { existsSync, realpathSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import { muxDisplayName } from "./mux.mjs";
import { WORKREX_NODE_SESSION_TOKEN } from "./normalize.mjs";

export class ParityLeakError extends Error {
  constructor(message, output) {
    super(message);
    this.name = "ParityLeakError";
    this.output = output;
  }
}

function isAbsoluteOrWin(p) {
  return typeof p === "string" && (isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p));
}

function canonPosix(p) {
  if (typeof p !== "string" || p.length === 0) return "";
  if (/^[A-Za-z]:[\\/]/.test(p)) {
    return p.replace(/\\/g, "/").replace(/\/+$/, "");
  }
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

function isAllowedPath(candidateCanon, ctx) {
  if (!candidateCanon) return false;
  if (candidateCanon === ctx.repoCanon) return true;
  if (isInsideOrEqual(candidateCanon, ctx.worktreeCanon)) return true;
  if (ctx.slotCanon && isInsideOrEqual(candidateCanon, ctx.slotCanon)) return true;
  if (Array.isArray(ctx.allowedRemoteRoots)) {
    for (const remoteRoot of ctx.allowedRemoteRoots) {
      if (isInsideOrEqual(candidateCanon, remoteRoot)) return true;
    }
  }
  return false;
}

function isDefaultBranch(branch, ctx) {
  return branch === "main" || (ctx.defaultBranch && branch === ctx.defaultBranch);
}

function isMainEntry(entry, ctx) {
  const { repoCanon, repoName } = ctx;
  if (typeof entry.worktree === "string" && entry.worktree.length > 0) {
    if (canonPosix(entry.worktree) !== repoCanon) return false;
  }
  if (typeof entry.path === "string" && isAbsoluteOrWin(entry.path)) {
    if (canonPosix(entry.path) !== repoCanon) return false;
  }
  if (typeof entry.project_path === "string" && isAbsoluteOrWin(entry.project_path)) {
    if (canonPosix(entry.project_path) !== repoCanon) return false;
  }

  if (entry.is_main === true || entry.isMain === true) return true;
  if (isDefaultBranch(entry.branch, ctx) && !entry.handle) return true;
  if (entry.handle === "main" || (ctx.defaultBranch && entry.handle === ctx.defaultBranch)) return true;
  if (typeof entry.worktree === "string" && canonPosix(entry.worktree) === repoCanon) return true;
  if (typeof entry.path === "string" && isAbsoluteOrWin(entry.path) && canonPosix(entry.path) === repoCanon) {
    return true;
  }
  if (
    entry.name === "main" ||
    (ctx.defaultBranch && entry.name === ctx.defaultBranch) ||
    (repoName && entry.name === repoName && isDefaultBranch(entry.branch, ctx))
  ) {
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

  const { prefix } = ctx;
  const looksLikeLaneRecord =
    "handle" in value ||
    "worktree" in value ||
    "branch" in value ||
    "status" in value ||
    "agent" in value ||
    "is_main" in value ||
    "isMain" in value ||
    ("project_path" in value && typeof value.project_path === "string" && isAbsoluteOrWin(value.project_path)) ||
    ("path" in value && typeof value.path === "string" && isAbsoluteOrWin(value.path));

  if (looksLikeLaneRecord && !isMainEntry(value, ctx)) {
    if (typeof value.worktree === "string" && value.worktree.length > 0) {
      const wtCanon = canonPosix(value.worktree);
      if (!isAllowedPath(wtCanon, ctx)) {
        throw new ParityLeakError(
          `parity leakage detected: foreign worktree path "${value.worktree}" outside run worktree dir`,
          rawJson,
        );
      }
    }
    if (typeof value.path === "string" && isAbsoluteOrWin(value.path)) {
      const pCanon = canonPosix(value.path);
      if (!isAllowedPath(pCanon, ctx)) {
        throw new ParityLeakError(
          `parity leakage detected: foreign path "${value.path}" outside run directories`,
          rawJson,
        );
      }
    }
    if (typeof value.project_path === "string" && isAbsoluteOrWin(value.project_path)) {
      const pCanon = canonPosix(value.project_path);
      if (!isAllowedPath(pCanon, ctx)) {
        throw new ParityLeakError(
          `parity leakage detected: foreign project_path "${value.project_path}" outside run directories`,
          rawJson,
        );
      }
    }
    if (typeof value.handle === "string" && value.handle.length > 0 && !value.handle.startsWith(prefix)) {
      throw new ParityLeakError(
        `parity leakage detected: foreign handle "${value.handle}" does not start with "${prefix}"`,
        rawJson,
      );
    }
    if (
      typeof value.name === "string" &&
      value.name.length > 0 &&
      !isDefaultBranch(value.name, ctx) &&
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
      !isDefaultBranch(value.branch, ctx) &&
      !value.branch.startsWith(prefix)
    ) {
      throw new ParityLeakError(
        `parity leakage detected: foreign branch "${value.branch}" does not start with "${prefix}"`,
        rawJson,
      );
    }
  }

  for (const child of Object.values(value)) {
    if (child && typeof child === "object") {
      inspectJsonForLeakage(child, ctx, rawJson);
    }
  }
}

function inspectStdoutForLeakage(stdout, ctx) {
  if (typeof stdout !== "string" || stdout.trim().length === 0) return;
  const lines = stdout.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return;

  const isListTable = lines.some((l) => /\b(BRANCH|HANDLE|PROJECT)\b.*\bPATH\b/i.test(l));
  const checkAllPaths = isListTable || ctx.command === "list" || ctx.command === "ls" || ctx.command === "status";
  if (!checkAllPaths) return;

  for (const line of lines) {
    const posixMatches = line.matchAll(/(?:^|[\s"'=:(])(\/[^\s"'`):,;]+)/g);
    for (const match of posixMatches) {
      const candidate = match[1];
      const idx = match.index ?? 0;
      const before = line.slice(Math.max(0, idx - 3), idx + 1);
      if (before.includes("://") || candidate === "/dev/null") continue;
      const pCanon = canonPosix(candidate);
      if (!isAllowedPath(pCanon, ctx)) {
        throw new ParityLeakError(
          `parity leakage detected: foreign path "${candidate}" in stdout`,
          stdout,
        );
      }
    }
  }
}

export function detectLeakage(
  rawFacts,
  { prefix, repoDir, worktreeDir, slotRoot, command, allowedRemoteRoots = [], defaultBranch = "main" },
) {
  const repoCanon = canonPosix(repoDir);
  const worktreeCanon = canonPosix(worktreeDir);
  const slotCanon = slotRoot ? canonPosix(slotRoot) : "";
  const repoName = repoCanon ? basename(repoCanon) : "";
  const normalizedRemoteRoots = (allowedRemoteRoots ?? [])
    .filter((r) => typeof r === "string" && r.length > 0)
    .map((r) => canonPosix(r));
  const ctx = {
    prefix,
    repoCanon,
    worktreeCanon,
    slotCanon,
    repoName,
    command,
    allowedRemoteRoots: normalizedRemoteRoots,
    defaultBranch: defaultBranch || "main",
  };

  if (Array.isArray(rawFacts?.worktrees)) {
    for (const wt of rawFacts.worktrees) {
      const wtPath = typeof wt === "string" ? wt : wt?.path;
      const wtCanon = canonPosix(wtPath);
      if (wtCanon === repoCanon) continue;

      if (!isAllowedPath(wtCanon, ctx)) {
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
      const branchName = typeof rawBranch === "string" ? rawBranch : rawBranch?.name;
      if (typeof branchName !== "string" || branchName.length === 0) continue;
      const branch = branchName.replace(/^refs\/heads\//, "");
      if (isDefaultBranch(branch, ctx)) continue;
      if (!branch.startsWith(prefix)) {
        throw new ParityLeakError(
          `parity leakage detected: foreign branch "${branch}" does not start with "${prefix}"`,
          rawFacts.branches,
        );
      }
    }
  }

  if (rawFacts?.json !== undefined && rawFacts.json !== null) {
    inspectJsonForLeakage(rawFacts.json, ctx, rawFacts.json);
  } else if (typeof rawFacts?.stdout === "string") {
    inspectStdoutForLeakage(rawFacts.stdout, ctx);
  }

  if (Array.isArray(rawFacts?.session)) {
    for (const entry of rawFacts.session) {
      const label = typeof entry?.label === "string" ? entry.label : "";
      const firstWindowLabel =
        typeof entry?.firstWindowLabel === "string" ? entry.firstWindowLabel : "";
      if (label === WORKREX_NODE_SESSION_TOKEN) {
        if (!firstWindowLabel.includes(prefix)) {
          throw new ParityLeakError(
            `parity leakage detected: foreign session "${label}" does not carry prefix "${prefix}"`,
            rawFacts.session,
          );
        }
        continue;
      }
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

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function maskDriverDisplayName(text, mux) {
  if (typeof text !== "string") return text;
  const displayName = muxDisplayName(mux);
  if (!displayName) return text;
  const re = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegex(displayName)}(?![A-Za-z0-9_-])`, "g");
  return text.replace(re, "<MUX>");
}

export function resolveExpectedDifference(expectedDifference, platform = process.platform) {
  if (typeof expectedDifference === "string" && expectedDifference.length > 0) {
    return expectedDifference;
  }
  if (expectedDifference && typeof expectedDifference === "object") {
    if (expectedDifference.os === platform && typeof expectedDifference.reason === "string") {
      return expectedDifference.reason;
    }
    return null;
  }
  return null;
}

export function compareFacts(parityCase, leftFacts, rightFacts, compareContext = {}) {
  const shouldMaskDriverNames =
    compareContext.leftTool === "lane" &&
    compareContext.rightTool === "lane" &&
    typeof compareContext.leftMux === "string" &&
    typeof compareContext.rightMux === "string" &&
    compareContext.leftMux !== compareContext.rightMux;
  const platform = compareContext.platform ?? process.platform;
  const expectedDiffReason = resolveExpectedDifference(parityCase.expectedDifference, platform);

  for (const fact of parityCase.compare) {
    const expected = leftFacts?.[fact];
    const actual = rightFacts?.[fact];
    const leftVal =
      shouldMaskDriverNames && fact === "stdout"
        ? maskDriverDisplayName(expected, compareContext.leftMux)
        : expected;
    const rightVal =
      shouldMaskDriverNames && fact === "stdout"
        ? maskDriverDisplayName(actual, compareContext.rightMux)
        : actual;
    if (!deepEqual(leftVal, rightVal)) {
      const firstDiff = {
        fact,
        expected,
        actual,
        summary: summarizeDiff(fact, expected, actual),
      };
      if (expectedDiffReason) {
        return {
          status: "expected-difference",
          firstDiff,
          reason: expectedDiffReason,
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
    case "not-possible":
      return result.reason
        ? `not possible ${result.name} (${result.reason})`
        : `not possible ${result.name}`;
    case "setup-failed":
      return result.reason
        ? `setup failed ${result.name} (${result.reason})`
        : `setup failed ${result.name}`;
    case "lane":
      if (result.setupFailed) {
        return `lane ${result.name} (setup exit ${result.facts?.setup?.exit ?? "?"})`;
      }
      return `lane ${result.name} (exit ${result.facts?.exit ?? "?"})`;
    case "workrex":
      if (result.setupFailed) {
        return `workrex ${result.name} (setup exit ${result.facts?.setup?.exit ?? "?"})`;
      }
      return `workrex ${result.name} (exit ${result.facts?.exit ?? "?"})`;
    case "timeout":
      return result.reason ? `timeout ${result.name} (${result.reason})` : `timeout ${result.name}`;
    default:
      return `${result.status} ${result.name}`;
  }
}
