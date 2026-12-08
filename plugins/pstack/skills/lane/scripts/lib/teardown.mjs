import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { resolveAgent } from "./agents.mjs";
import { LaneError } from "./errors.mjs";
import {
  branchDelete,
  bringHome,
  currentBranch,
  dropRemoteBranch,
  gitCommonDir,
  localBranchExists,
  mainWorktreeRoot,
  normalizeGitPath,
  probeGitDir,
  pruneWorktrees,
  resolveGitRelative,
  worktreeList,
  worktreeRemove,
} from "./git.mjs";
import { runHooks } from "./hooks.mjs";
import { clonePath, forgetPointer, projectOf, removePointer, writeLane } from "./lanes.mjs";
import { forgetTrust } from "./trust.mjs";

/**
 * @typedef {import("./types.mjs").Config} Config
 * @typedef {import("./types.mjs").Context} Context
 * @typedef {import("./types.mjs").Io} Io
 * @typedef {import("./types.mjs").Lane} Lane
 * @typedef {import("./types.mjs").LaneDriver} LaneDriver
 * @typedef {import("./types.mjs").RemoveOpts} RemoveOpts
 * @typedef {import("./types.mjs").Target} Target
 */

/**
 * @typedef {object} DirectoryIdentity
 * @property {number} device
 * @property {number} inode
 */

/**
 * @typedef {object} WorktreeIdentity
 * @property {boolean} exists
 * @property {string} worktree
 * @property {number | null} device
 * @property {number | null} inode
 * @property {string | null} adminDir
 * @property {string | null} commonDir
 * @property {string | null} repo
 * @property {boolean} brokenAdmin
 */

/**
 * @typedef {object} DeferredTeardownSpec
 * @property {string} worktree
 * @property {string | null} [repo]
 * @property {string | null} [handle]
 * @property {string | null} [project]
 * @property {string} [host]
 * @property {Lane["mux"] | null} [mux]
 * @property {"window" | "session"} [mode]
 * @property {string | null} [session]
 * @property {string | null} [defaultSession]
 * @property {string | null} [branch]
 * @property {boolean} [keepBranch]
 * @property {boolean} [checked]
 * @property {boolean} [squashMerged]
 * @property {Record<string, string> | null} [agentEnv]
 * @property {number | null} [device]
 * @property {number | null} [inode]
 * @property {string | null} [adminDir]
 * @property {string | null} [commonDir]
 * @property {number} [delayMs]
 * @property {number} [closeTimeoutMs]
 */

export const REMAINING_MAX_ENTRIES = 128;
export const REMAINING_MAX_DEPTH = 6;
export const REMAINING_MAX_BYTES = 24 * 1024;
export const MAX_DELETE_DEPTH = 64;
export const DEFAULT_CLOSE_TIMEOUT_MS = 5000;
export const DEFAULT_DEFERRED_DELAY_MS = 150;
export const DEFAULT_RETRY_TIMEOUT_MS = 5000;

const VALID_CLOSE_WHICH = new Set(["agent", "current", "all"]);
const CLOSE_POLL_INTERVAL_MS = 50;

const INSPECT_WORKTREE_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
const target = process.argv[1];
const isWin = process.platform === "win32";
function realOrNull(p) {
  try { return fs.realpathSync(p); } catch { return null; }
}
try {
  const st = fs.lstatSync(target);
  if (st.isSymbolicLink()) {
    process.stdout.write(JSON.stringify({ exists: true, kind: "symlink" }));
    process.exit(0);
  }
  if (!st.isDirectory()) {
    process.stdout.write(JSON.stringify({ exists: true, kind: "file" }));
    process.exit(0);
  }
  const real = realOrNull(target) || target;
  const dotGitPath = path.join(target, ".git");
  let dotGitKind = "missing";
  let gitdirRaw = null;
  try {
    const gst = fs.lstatSync(dotGitPath);
    if (gst.isSymbolicLink()) {
      dotGitKind = "symlink";
    } else if (gst.isDirectory()) {
      dotGitKind = "directory";
    } else if (gst.isFile()) {
      dotGitKind = "file";
      const fd = fs.openSync(dotGitPath, "r");
      try {
        const buf = Buffer.alloc(4096);
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        const text = buf.subarray(0, n).toString("utf8");
        const firstLine = text.replace(/\\r\\n/g, "\\n").split("\\n")[0] || "";
        const m = /^gitdir:\\s*(.+?)\\s*$/.exec(firstLine);
        if (m) gitdirRaw = m[1];
      } finally {
        fs.closeSync(fd);
      }
    } else {
      dotGitKind = "other";
    }
  } catch (e) {
    if (!e || e.code !== "ENOENT") {
      dotGitKind = "error";
    }
  }
  process.stdout.write(JSON.stringify({
    exists: true,
    kind: "directory",
    realpath: real,
    device: isWin ? null : st.dev,
    inode: isWin ? null : st.ino,
    dotGitKind,
    gitdirRaw,
  }));
} catch (e) {
  if (e && e.code === "ENOENT") {
    const parentReal = realOrNull(path.dirname(target));
    process.stdout.write(JSON.stringify({
      exists: false,
      parentReal,
      basename: path.basename(target),
    }));
    process.exit(0);
  }
  process.stderr.write(String((e && e.message) || e));
  process.exit(1);
}
`;

const REALPATH_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
function canon(p) {
  if (!p) return null;
  try { return fs.realpathSync(p); } catch {}
  const parts = [];
  let cur = p;
  while (true) {
    const parent = path.dirname(cur);
    if (parent === cur) return p;
    parts.unshift(path.basename(cur));
    cur = parent;
    try {
      return path.join(fs.realpathSync(cur), ...parts);
    } catch {}
  }
}
const out = process.argv.slice(1).map(canon);
process.stdout.write(JSON.stringify(out));
`;

const UNLOCK_ADMIN_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
const adminDir = process.argv[1] || "";
const commonDir = process.argv[2] || "";
const targetNorm = process.argv[3] || "";
const targetRealNorm = process.argv[4] || "";

function norm(p) {
  if (!p) return "";
  let s = String(p).replace(/\\\\/g, "/");
  while (s.length > 1 && s.endsWith("/")) {
    if (/^[A-Za-z]:\\/$/.test(s)) break;
    s = s.slice(0, -1);
  }
  return s;
}

function unlinkQuiet(p) {
  try {
    fs.unlinkSync(p);
  } catch (e) {
    if (!e || e.code !== "ENOENT") throw e;
  }
}

try {
  if (adminDir) {
    unlinkQuiet(path.join(adminDir, "locked"));
  }
  if (commonDir && (targetNorm || targetRealNorm)) {
    const worktreesDir = path.join(commonDir, "worktrees");
    let names = [];
    try {
      names = fs.readdirSync(worktreesDir);
    } catch (e) {
      if (!e || e.code !== "ENOENT") throw e;
    }
    for (const name of names) {
      const entryDir = path.join(worktreesDir, name);
      const gitdirFile = path.join(entryDir, "gitdir");
      let raw;
      try {
        raw = fs.readFileSync(gitdirFile, "utf8").trim();
      } catch {
        continue;
      }
      let resolved = norm(raw);
      if (!resolved.startsWith("/") && !/^[A-Za-z]:\\//.test(resolved)) {
        resolved = norm(path.resolve(entryDir, raw));
      }
      const wtPath = resolved.endsWith("/.git") ? resolved.slice(0, -5) : resolved;
      let wtReal = wtPath;
      try {
        wtReal = norm(fs.realpathSync(wtPath));
      } catch {
        try {
          wtReal = norm(path.join(fs.realpathSync(path.dirname(wtPath)), path.basename(wtPath)));
        } catch {}
      }
      if (
        (targetNorm && (wtPath === targetNorm || wtReal === targetNorm)) ||
        (targetRealNorm && (wtPath === targetRealNorm || wtReal === targetRealNorm))
      ) {
        unlinkQuiet(path.join(entryDir, "locked"));
      }
    }
  }
  process.stdout.write("ok");
} catch (e) {
  process.stderr.write(String((e && e.message) || e));
  process.exit(1);
}
`;

const QUARANTINE_RENAME_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const worktree = process.argv[1];
const expectedDev = process.argv[2] !== "" ? Number(process.argv[2]) : null;
const expectedIno = process.argv[3] !== "" ? Number(process.argv[3]) : null;
const isWin = process.platform === "win32";

try {
  let st;
  try {
    st = fs.lstatSync(worktree);
  } catch (e) {
    if (e && e.code === "ENOENT") {
      process.stdout.write(JSON.stringify({ status: "missing" }));
      process.exit(0);
    }
    throw e;
  }
  if (st.isSymbolicLink()) {
    process.stdout.write(JSON.stringify({ status: "invalid", reason: "target is a symlink" }));
    process.exit(0);
  }
  if (!st.isDirectory()) {
    process.stdout.write(JSON.stringify({ status: "invalid", reason: "target is not a directory" }));
    process.exit(0);
  }
  if (!isWin && expectedDev !== null && expectedIno !== null) {
    if (st.dev !== expectedDev || st.ino !== expectedIno) {
      process.stdout.write(JSON.stringify({ status: "identity_changed" }));
      process.exit(0);
    }
  }
  const parent = path.dirname(worktree);
  const rawBase = path.basename(worktree) || "worktree";
  const safeBase = rawBase.replace(/[^A-Za-z0-9._-]+/g, "_");
  const nonce = crypto.randomBytes(6).toString("hex");
  const trashPath = path.join(parent, ".lane_trash_" + safeBase + "_" + process.pid + "_" + nonce);
  fs.renameSync(worktree, trashPath);
  process.stdout.write(JSON.stringify({
    status: "renamed",
    trashPath,
    device: isWin ? null : st.dev,
    inode: isWin ? null : st.ino,
  }));
} catch (e) {
  process.stdout.write(JSON.stringify({
    status: "error",
    code: e && e.code ? String(e.code) : "",
    message: String((e && e.message) || e),
  }));
}
`;

const DELETE_QUARANTINED_TREE_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
const rootPath = process.argv[1];
const expectedDev = process.argv[2] !== "" ? Number(process.argv[2]) : null;
const expectedIno = process.argv[3] !== "" ? Number(process.argv[3]) : null;
const retryTimeoutMs = Number(process.argv[4]);
const initialDelayMs = Number(process.argv[5]);
const maxDelayMs = Number(process.argv[6]);
const maxDepth = Number(process.argv[7]);
const isWin = process.platform === "win32";
const TRANSIENT_CODES = new Set(["ENOTEMPTY", "EBUSY"]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function verifyRoot() {
  let st;
  try {
    st = fs.lstatSync(rootPath);
  } catch (e) {
    if (e && e.code === "ENOENT") return { status: "missing" };
    return { status: "error", message: String((e && e.message) || e) };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    return { status: "identity_changed" };
  }
  if (!isWin && expectedDev !== null && expectedIno !== null) {
    if (st.dev !== expectedDev || st.ino !== expectedIno) {
      return { status: "identity_changed" };
    }
  }
  return { status: "ok" };
}

function removePass(dirPath, depth, errors) {
  if (depth > maxDepth) {
    errors.push({
      path: dirPath,
      code: "ELOOP",
      message: "directory depth limit (" + maxDepth + ") exceeded",
      transient: false,
    });
    return;
  }
  let entries;
  try {
    entries = fs.readdirSync(dirPath);
  } catch (e) {
    if (e && e.code === "ENOENT") return;
    const code = e && e.code ? String(e.code) : "ERR";
    errors.push({
      path: dirPath,
      code,
      message: String((e && e.message) || e),
      transient: TRANSIENT_CODES.has(code),
    });
    return;
  }
  for (const name of entries) {
    const childPath = path.join(dirPath, name);
    let st;
    try {
      st = fs.lstatSync(childPath);
    } catch (e) {
      if (e && e.code === "ENOENT") continue;
      const code = e && e.code ? String(e.code) : "ERR";
      errors.push({
        path: childPath,
        code,
        message: String((e && e.message) || e),
        transient: TRANSIENT_CODES.has(code),
      });
      continue;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      try {
        fs.unlinkSync(childPath);
      } catch (e) {
        if (e && e.code === "ENOENT") continue;
        const code = e && e.code ? String(e.code) : "ERR";
        errors.push({
          path: childPath,
          code,
          message: String((e && e.message) || e),
          transient: TRANSIENT_CODES.has(code),
        });
      }
      continue;
    }
    removePass(childPath, depth + 1, errors);
  }
  try {
    fs.rmdirSync(dirPath);
  } catch (e) {
    if (e && e.code === "ENOENT") return;
    const code = e && e.code ? String(e.code) : "ERR";
    errors.push({
      path: dirPath,
      code,
      message: String((e && e.message) || e),
      transient: TRANSIENT_CODES.has(code),
    });
  }
}

(async () => {
  const start = Date.now();
  const deadline = start + (Number.isFinite(retryTimeoutMs) && retryTimeoutMs >= 0 ? retryTimeoutMs : 5000);
  let delay = Number.isFinite(initialDelayMs) && initialDelayMs > 0 ? initialDelayMs : 50;
  const maxDelay = Number.isFinite(maxDelayMs) && maxDelayMs > 0 ? maxDelayMs : 500;

  while (true) {
    const rootCheck = verifyRoot();
    if (rootCheck.status === "missing") {
      process.stdout.write(JSON.stringify({ status: "ok" }));
      return;
    }
    if (rootCheck.status === "identity_changed") {
      process.stdout.write(JSON.stringify({ status: "identity_changed" }));
      return;
    }
    if (rootCheck.status === "error") {
      process.stdout.write(JSON.stringify({ status: "failed", message: rootCheck.message }));
      return;
    }

    const errors = [];
    removePass(rootPath, 0, errors);
    if (errors.length === 0) {
      process.stdout.write(JSON.stringify({ status: "ok" }));
      return;
    }
    const allTransient = errors.every((err) => err.transient);
    const first = errors[0];
    if (!allTransient) {
      process.stdout.write(JSON.stringify({
        status: "failed",
        timedOut: false,
        message: first.code + " on " + first.path + ": " + first.message,
      }));
      return;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      process.stdout.write(JSON.stringify({
        status: "failed",
        timedOut: true,
        message: "timed out retrying transient deletion error (" + first.code + " on " + first.path + "): " + first.message,
      }));
      return;
    }
    await sleep(Math.min(delay, remaining));
    delay = Math.min(delay * 2, maxDelay);
  }
})().catch((e) => {
  process.stdout.write(JSON.stringify({
    status: "failed",
    timedOut: false,
    message: String((e && e.message) || e),
  }));
});
`;

const REMAINING_ENTRIES_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
const rootPath = process.argv[1];
const maxEntries = Number(process.argv[2]);
const maxDepth = Number(process.argv[3]);
const maxBytes = Number(process.argv[4]);

const lines = [];
let totalBytes = 0;
let entryCount = 0;
let truncated = false;
let truncateReason = "";

function reserveAndPush(line) {
  const noticeReserve = 48;
  const lineBytes = Buffer.byteLength(line + "\\n", "utf8");
  if (totalBytes + lineBytes + noticeReserve > maxBytes) {
    truncated = true;
    truncateReason = truncateReason || "byte limit";
    return false;
  }
  lines.push(line);
  totalBytes += lineBytes;
  return true;
}

function formatMode(mode) {
  return "0" + (mode & 0o777).toString(8).padStart(3, "0");
}

function walk(dirPath, relPrefix, depth) {
  if (truncated) return;
  let names;
  try {
    names = fs.readdirSync(dirPath).sort();
  } catch (e) {
    if (e && e.code === "ENOENT") return;
    const label = relPrefix || ".";
    const code = e && e.code ? String(e.code) : "ERR";
    reserveAndPush("error " + label + " (code=" + code + ")");
    return;
  }
  for (const name of names) {
    if (truncated) return;
    if (entryCount >= maxEntries) {
      truncated = true;
      truncateReason = "entry limit (" + maxEntries + ")";
      return;
    }
    const full = path.join(dirPath, name);
    const rel = relPrefix ? relPrefix + "/" + name : name;
    let st;
    try {
      st = fs.lstatSync(full);
    } catch (e) {
      if (e && e.code === "ENOENT") continue;
      entryCount++;
      const code = e && e.code ? String(e.code) : "ERR";
      if (!reserveAndPush("error " + rel + " (code=" + code + ")")) return;
      continue;
    }
    entryCount++;
    if (st.isSymbolicLink()) {
      if (!reserveAndPush("symlink " + rel + " (mode=" + formatMode(st.mode) + ")")) return;
      continue;
    }
    if (st.isDirectory()) {
      if (depth >= maxDepth) {
        if (!reserveAndPush("dir " + rel + " (mode=" + formatMode(st.mode) + ", depth-limit)")) return;
        continue;
      }
      if (!reserveAndPush("dir " + rel + " (mode=" + formatMode(st.mode) + ")")) return;
      walk(full, rel, depth + 1);
      continue;
    }
    if (st.isFile()) {
      if (!reserveAndPush("file " + rel + " (size=" + st.size + ", mode=" + formatMode(st.mode) + ")")) return;
      continue;
    }
    if (!reserveAndPush("other " + rel + " (mode=" + formatMode(st.mode) + ")")) return;
  }
}

try {
  let rootStat;
  try {
    rootStat = fs.lstatSync(rootPath);
  } catch (e) {
    if (e && e.code === "ENOENT") {
      process.stdout.write("");
      process.exit(0);
    }
    throw e;
  }
  if (rootStat.isSymbolicLink()) {
    reserveAndPush("symlink . (mode=" + formatMode(rootStat.mode) + ")");
  } else if (rootStat.isDirectory()) {
    walk(rootPath, "", 1);
  } else if (rootStat.isFile()) {
    reserveAndPush("file . (size=" + rootStat.size + ", mode=" + formatMode(rootStat.mode) + ")");
  } else {
    reserveAndPush("other . (mode=" + formatMode(rootStat.mode) + ")");
  }
  if (truncated) {
    const note = "... truncated (" + (truncateReason || "limit reached") + ")";
    if (Buffer.byteLength(lines.join("\\n") + (lines.length ? "\\n" : "") + note, "utf8") <= maxBytes) {
      lines.push(note);
    }
  }
  let output = lines.join("\\n");
  while (Buffer.byteLength(output, "utf8") > maxBytes && output.length > 0) {
    output = output.slice(0, -1);
  }
  process.stdout.write(output);
} catch (e) {
  process.stderr.write(String((e && e.message) || e));
  process.exit(1);
}
`;

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @param {string} p
 * @returns {string}
 */
function pathBaseName(p) {
  const norm = normalizeGitPath(p);
  if (!norm || norm === "/" || /^[A-Za-z]:\/$/.test(norm)) return "";
  const idx = norm.lastIndexOf("/");
  return idx === -1 ? norm : norm.slice(idx + 1);
}

/**
 * @param {string} p
 * @returns {string}
 */
function pathDirName(p) {
  const norm = normalizeGitPath(p);
  if (!norm || norm === "/" || /^[A-Za-z]:\/$/.test(norm)) return norm;
  const idx = norm.lastIndexOf("/");
  if (idx === -1) return ".";
  if (idx === 0) return "/";
  if (idx === 2 && /^[A-Za-z]:/.test(norm)) return norm.slice(0, 3);
  return norm.slice(0, idx);
}

/**
 * @param {Io} io
 * @param {string} script
 * @param {string[]} [args]
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
async function execJs(io, script, args = []) {
  const tail = args.length > 0 ? ["-e", script, "--", ...args] : ["-e", script];
  try {
    return await io.exec(["node", ...tail], {});
  } catch (err) {
    if (process.execPath && process.execPath !== "node") {
      try {
        return await io.exec([process.execPath, ...tail], {});
      } catch {}
    }
    throw err;
  }
}

/**
 * @param {LaneDriver} driver
 * @param {string} ref
 * @returns {Promise<void>}
 */
async function closeDriverSession(driver, ref) {
  try {
    await driver.close(ref);
  } catch (err) {
    if (err instanceof LaneError && err.kind === "notFound") {
      return;
    }
    throw err;
  }
}

/**
 * @param {Io} io
 * @param {Array<string | null | undefined>} paths
 * @returns {Promise<Array<string | null>>}
 */
async function resolveRealPaths(io, paths) {
  const input = paths.map((p) => (typeof p === "string" ? p : ""));
  if (input.every((p) => p.length === 0)) {
    return input.map(() => null);
  }
  const res = await execJs(io, REALPATH_SCRIPT, input);
  if (res.code !== 0 || !res.stdout.trim()) {
    return paths.map((p) => (typeof p === "string" && p.length > 0 ? normalizeGitPath(p) : null));
  }
  try {
    const parsed = JSON.parse(res.stdout);
    if (Array.isArray(parsed) && parsed.length === input.length) {
      return parsed.map((val, i) => {
        if (typeof val === "string" && val.length > 0) return normalizeGitPath(val);
        const orig = paths[i];
        return typeof orig === "string" && orig.length > 0 ? normalizeGitPath(orig) : null;
      });
    }
  } catch {}
  return paths.map((p) => (typeof p === "string" && p.length > 0 ? normalizeGitPath(p) : null));
}

/**
 * @param {string | null | undefined} a
 * @param {string | null | undefined} b
 * @param {boolean} isWin
 * @returns {boolean}
 */
function sameNormalizedPath(a, b, isWin) {
  if (!a || !b) return false;
  const na = normalizeGitPath(a);
  const nb = normalizeGitPath(b);
  return isWin ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

/**
 * Compare two POSIX `{ device, inode }` directory identities.
 *
 * @param {DirectoryIdentity | null | undefined} expected
 * @param {DirectoryIdentity | null | undefined} actual
 * @returns {boolean}
 */
export function metadataMatches(expected, actual) {
  if (!expected || !actual || typeof expected !== "object" || typeof actual !== "object") {
    return false;
  }
  if (
    typeof expected.device !== "number" ||
    typeof expected.inode !== "number" ||
    typeof actual.device !== "number" ||
    typeof actual.inode !== "number"
  ) {
    return false;
  }
  if (
    !Number.isFinite(expected.device) ||
    !Number.isFinite(expected.inode) ||
    !Number.isFinite(actual.device) ||
    !Number.isFinite(actual.inode)
  ) {
    return false;
  }
  return expected.device === actual.device && expected.inode === actual.inode;
}

/**
 * Pure planner for `closeSession`: determines non-current windows to close first,
 * the current window to close last (if any), and the updated `Lane` record.
 *
 * @param {Lane} lane
 * @param {"agent" | "current" | "all"} which
 * @param {Iterable<string>} [currentRefs]
 * @returns {{ nonCurrent: string[], currentToClose: string | null, nextLane: Lane, changed: boolean }}
 */
export function planSessionClose(lane, which, currentRefs = []) {
  if (!VALID_CLOSE_WHICH.has(which)) {
    throw new LaneError(
      "error",
      `Invalid close target '${String(which)}': expected "agent", "current", or "all"`,
    );
  }
  if (!lane || typeof lane !== "object") {
    throw new LaneError("error", "closeSession requires a lane record");
  }

  const currentSet = currentRefs instanceof Set ? currentRefs : new Set(currentRefs ?? []);
  const agentRef = typeof lane.session === "string" && lane.session.length > 0 ? lane.session : null;
  const extras = Array.isArray(lane.extraWindows)
    ? lane.extraWindows.filter((ref) => typeof ref === "string" && ref.length > 0)
    : [];

  /** @type {string[]} */
  let rawTargets = [];
  /** @type {Lane} */
  let nextLane;

  if (which === "agent") {
    if (agentRef) rawTargets.push(agentRef);
    nextLane = {
      ...lane,
      session: null,
      launch: null,
      epoch: null,
      extraWindows: [...extras],
    };
  } else if (which === "all") {
    if (agentRef) rawTargets.push(agentRef);
    rawTargets.push(...extras);
    nextLane = {
      ...lane,
      session: null,
      launch: null,
      epoch: null,
      extraWindows: [],
    };
  } else {
    const agentIsCurrent = agentRef !== null && currentSet.has(agentRef);
    const currentExtra = !agentIsCurrent ? extras.find((ref) => currentSet.has(ref)) ?? null : null;

    if (currentExtra !== null) {
      rawTargets.push(currentExtra);
      nextLane = {
        ...lane,
        extraWindows: extras.filter((ref) => ref !== currentExtra),
      };
    } else {
      if (agentRef) rawTargets.push(agentRef);
      nextLane = {
        ...lane,
        session: null,
        launch: null,
        epoch: null,
        extraWindows: [...extras],
      };
    }
  }

  /** @type {string[]} */
  const uniqueTargets = [];
  const seen = new Set();
  for (const ref of rawTargets) {
    if (!seen.has(ref)) {
      seen.add(ref);
      uniqueTargets.push(ref);
    }
  }

  /** @type {string[]} */
  const nonCurrent = [];
  /** @type {string[]} */
  const currentMatches = [];
  for (const ref of uniqueTargets) {
    if (currentSet.has(ref)) {
      currentMatches.push(ref);
    } else {
      nonCurrent.push(ref);
    }
  }

  let currentToClose = null;
  if (currentMatches.length > 0) {
    currentToClose = currentMatches[currentMatches.length - 1];
    for (let i = 0; i < currentMatches.length - 1; i++) {
      nonCurrent.push(currentMatches[i]);
    }
  }

  const origExtras = Array.isArray(lane.extraWindows) ? lane.extraWindows : [];
  const changed =
    nextLane.session !== lane.session ||
    nextLane.launch !== lane.launch ||
    nextLane.epoch !== lane.epoch ||
    nextLane.extraWindows.length !== origExtras.length ||
    nextLane.extraWindows.some((ref, idx) => ref !== origExtras[idx]);

  return { nonCurrent, currentToClose, nextLane, changed };
}

/**
 * Pure planner building the argv for the hidden `_teardown` helper command.
 * Uses `--flag=value` for every valued flag so values starting with `-` parse cleanly.
 *
 * @param {string[]} self
 * @param {DeferredTeardownSpec} spec
 * @returns {string[]}
 */
export function buildDeferredTeardownArgv(self, spec) {
  if (!Array.isArray(self) || self.length === 0) {
    throw new LaneError("error", "buildDeferredTeardownArgv requires a non-empty self argv");
  }
  if (!spec || typeof spec.worktree !== "string" || spec.worktree.length === 0) {
    throw new LaneError("error", "buildDeferredTeardownArgv requires a non-empty worktree path");
  }

  /** @type {string[]} */
  const argv = [...self, "_teardown", `--worktree=${spec.worktree}`];

  /** @type {Array<[string, string | null | undefined]>} */
  const stringFlags = [
    ["repo", spec.repo],
    ["handle", spec.handle],
    ["project", spec.project],
    ["host", spec.host],
    ["mux", spec.mux],
    ["mode", spec.mode],
    ["session", spec.session],
    ["default-session", spec.defaultSession],
    ["branch", spec.branch],
    ["admin-dir", spec.adminDir],
    ["common-dir", spec.commonDir],
  ];

  for (const [name, value] of stringFlags) {
    if (typeof value === "string" && value.length > 0) {
      argv.push(`--${name}=${value}`);
    }
  }

  if (spec.keepBranch === true) argv.push("--keep-branch");
  if (spec.checked === true) argv.push("--checked");
  if (spec.squashMerged === true) argv.push("--squash-merged");

  if (spec.agentEnv && typeof spec.agentEnv === "object" && Object.keys(spec.agentEnv).length > 0) {
    argv.push(`--agent-env=${JSON.stringify(spec.agentEnv)}`);
  }
  if (typeof spec.device === "number" && Number.isFinite(spec.device)) {
    argv.push(`--device=${spec.device}`);
  }
  if (typeof spec.inode === "number" && Number.isFinite(spec.inode)) {
    argv.push(`--inode=${spec.inode}`);
  }
  if (typeof spec.delayMs === "number" && Number.isFinite(spec.delayMs)) {
    argv.push(`--delay-ms=${spec.delayMs}`);
  }
  if (typeof spec.closeTimeoutMs === "number" && Number.isFinite(spec.closeTimeoutMs)) {
    argv.push(`--close-timeout-ms=${spec.closeTimeoutMs}`);
  }

  return argv;
}

/**
 * Collect a bounded metadata-only snapshot of entries remaining under `rootPath`.
 * Never reads file contents and never follows symlinks.
 *
 * @param {Io} io
 * @param {string} rootPath
 * @param {{ maxEntries?: number, maxDepth?: number, maxBytes?: number }} [opts]
 * @returns {Promise<string>}
 */
export async function remainingEntries(io, rootPath, opts = {}) {
  const maxEntries =
    typeof opts.maxEntries === "number" && opts.maxEntries > 0
      ? Math.floor(opts.maxEntries)
      : REMAINING_MAX_ENTRIES;
  const maxDepth =
    typeof opts.maxDepth === "number" && opts.maxDepth > 0
      ? Math.floor(opts.maxDepth)
      : REMAINING_MAX_DEPTH;
  const maxBytes =
    typeof opts.maxBytes === "number" && opts.maxBytes > 0
      ? Math.floor(opts.maxBytes)
      : REMAINING_MAX_BYTES;

  const res = await execJs(io, REMAINING_ENTRIES_SCRIPT, [
    rootPath,
    String(maxEntries),
    String(maxDepth),
    String(maxBytes),
  ]);
  if (res.code !== 0) {
    const detail = res.stderr.trim() || `exit ${res.code}`;
    return `(failed to inspect remaining entries: ${detail})`;
  }
  return res.stdout;
}

/**
 * Inspect `worktree` on `io`, refuse main worktrees, symlinks, files, and non-worktree
 * directories, and capture POSIX identity plus linked-worktree admin/common paths.
 *
 * @param {Io} io
 * @param {string} worktree
 * @param {{ repo?: string | null, expectedCommonDir?: string | null, allowBrokenAdmin?: boolean }} [opts]
 * @returns {Promise<WorktreeIdentity>}
 */
export async function captureWorktreeIdentity(io, worktree, opts = {}) {
  const normWorktree = normalizeGitPath(worktree);
  const isWin = io.os === "windows";
  const allowBrokenAdmin = opts.allowBrokenAdmin !== false;
  const res = await execJs(io, INSPECT_WORKTREE_SCRIPT, [normWorktree]);
  if (res.code !== 0) {
    throw new LaneError(
      "error",
      `Failed to inspect worktree '${worktree}': ${res.stderr.trim() || `exit ${res.code}`}`,
    );
  }

  /** @type {Record<string, unknown>} */
  let info;
  try {
    info = JSON.parse(res.stdout);
  } catch {
    throw new LaneError("error", `Failed to parse worktree inspection output for '${worktree}'`);
  }

  let expectedCommonDir = opts.expectedCommonDir ?? null;
  let resolvedRepo = opts.repo ?? null;
  if (!expectedCommonDir && resolvedRepo) {
    try {
      expectedCommonDir = await gitCommonDir(io, resolvedRepo);
    } catch {
      expectedCommonDir = null;
    }
  }

  if (!info.exists) {
    const missingCanonical =
      typeof info.parentReal === "string" && typeof info.basename === "string"
        ? normalizeGitPath(`${info.parentReal}/${info.basename}`)
        : normalizeGitPath(worktree);
    if (resolvedRepo) {
      const [wtReal, repoReal] = await resolveRealPaths(io, [missingCanonical, resolvedRepo]);
      if (sameNormalizedPath(wtReal, repoReal, isWin)) {
        throw new LaneError("error", `Refusing to clean up the main worktree at '${worktree}'`);
      }
    }
    return {
      exists: false,
      worktree: missingCanonical,
      device: null,
      inode: null,
      adminDir: null,
      commonDir: expectedCommonDir ? normalizeGitPath(expectedCommonDir) : null,
      repo: resolvedRepo ? normalizeGitPath(resolvedRepo) : null,
      brokenAdmin: false,
    };
  }

  if (info.kind === "symlink") {
    throw new LaneError("error", `Refusing to clean up symlink worktree path '${worktree}'`);
  }
  if (info.kind !== "directory") {
    throw new LaneError("error", `Refusing to clean up non-directory path '${worktree}'`);
  }

  const worktreeReal =
    typeof info.realpath === "string" ? normalizeGitPath(info.realpath) : normalizeGitPath(worktree);
  const device = typeof info.device === "number" ? info.device : null;
  const inode = typeof info.inode === "number" ? info.inode : null;

  if (info.dotGitKind === "directory") {
    throw new LaneError("error", `Refusing to clean up the main worktree at '${worktree}'`);
  }

  if (info.dotGitKind !== "file" || typeof info.gitdirRaw !== "string" || info.gitdirRaw.length === 0) {
    if (resolvedRepo) {
      const [wtCmp, mainCmp] = await resolveRealPaths(io, [worktreeReal, resolvedRepo]);
      if (sameNormalizedPath(wtCmp, mainCmp, isWin)) {
        throw new LaneError("error", `Refusing to clean up the main worktree at '${worktree}'`);
      }
    }
    throw new LaneError(
      "error",
      `Refusing to clean up '${worktree}': not a linked git worktree`,
    );
  }

  const gitdirFromFile = resolveGitRelative(worktreeReal, info.gitdirRaw);
  const probedAdmin = await probeGitDir(io, worktree);

  if (probedAdmin !== null) {
    const common = await gitCommonDir(io, worktree);
    let mainRoot = resolvedRepo;
    try {
      mainRoot = await mainWorktreeRoot(io, worktree);
    } catch {}

    const [wtCmp, mainCmp, adminReal, fileGitdirReal, commonReal, expectedCommonReal] =
      await resolveRealPaths(io, [
        worktreeReal,
        mainRoot,
        probedAdmin,
        gitdirFromFile,
        common,
        expectedCommonDir,
      ]);

    if (mainCmp && sameNormalizedPath(wtCmp, mainCmp, isWin)) {
      throw new LaneError("error", `Refusing to clean up the main worktree at '${worktree}'`);
    }

    if (expectedCommonReal && !sameNormalizedPath(commonReal, expectedCommonReal, isWin)) {
      throw new LaneError(
        "error",
        `Refusing to clean up '${worktree}': belongs to a different git repository`,
      );
    }

    const expectedWorktreesContainer = normalizeGitPath(`${commonReal}/worktrees`);
    const adminParent = pathDirName(adminReal ?? probedAdmin);
    if (
      !sameNormalizedPath(adminReal, fileGitdirReal, isWin) ||
      !sameNormalizedPath(adminParent, expectedWorktreesContainer, isWin)
    ) {
      throw new LaneError(
        "error",
        `Refusing to clean up '${worktree}': not a linked git worktree`,
      );
    }

    return {
      exists: true,
      worktree: worktreeReal,
      device,
      inode,
      adminDir: adminReal ?? normalizeGitPath(probedAdmin),
      commonDir: commonReal ?? normalizeGitPath(common),
      repo: mainRoot ? normalizeGitPath(mainRoot) : null,
      brokenAdmin: false,
    };
  }

  if (!allowBrokenAdmin) {
    throw new LaneError(
      "error",
      `Refusing to clean up '${worktree}': git worktree admin directory is missing`,
    );
  }

  const adminParent = pathDirName(gitdirFromFile);
  if (pathBaseName(adminParent) !== "worktrees") {
    throw new LaneError(
      "error",
      `Refusing to clean up '${worktree}': not a linked git worktree`,
    );
  }

  const inferredCommon = pathDirName(adminParent);
  const [inferredCommonReal, expectedCommonReal] = await resolveRealPaths(io, [
    inferredCommon,
    expectedCommonDir,
  ]);

  if (expectedCommonReal && !sameNormalizedPath(inferredCommonReal, expectedCommonReal, isWin)) {
    throw new LaneError(
      "error",
      `Refusing to clean up '${worktree}': belongs to a different git repository`,
    );
  }

  const validCommon = await probeGitDir(io, inferredCommon);
  if (!validCommon) {
    throw new LaneError(
      "error",
      `Refusing to clean up '${worktree}': not a linked git worktree`,
    );
  }

  if (!resolvedRepo) {
    try {
      resolvedRepo = await mainWorktreeRoot(io, inferredCommon);
    } catch {
      resolvedRepo = null;
    }
  }

  return {
    exists: true,
    worktree: worktreeReal,
    device,
    inode,
    adminDir: normalizeGitPath(gitdirFromFile),
    commonDir: inferredCommonReal ?? normalizeGitPath(inferredCommon),
    repo: resolvedRepo ? normalizeGitPath(resolvedRepo) : null,
    brokenAdmin: true,
  };
}

/**
 * @param {Io} io
 * @param {{ adminDir?: string | null, commonDir?: string | null, worktree: string, worktreeReal?: string | null }} opts
 * @returns {Promise<void>}
 */
async function unlockAdminEntry(io, opts) {
  if (!opts.adminDir && !opts.commonDir) return;
  const res = await execJs(io, UNLOCK_ADMIN_SCRIPT, [
    opts.adminDir ?? "",
    opts.commonDir ?? "",
    normalizeGitPath(opts.worktree),
    opts.worktreeReal ? normalizeGitPath(opts.worktreeReal) : "",
  ]);
  if (res.code !== 0) {
    throw new LaneError(
      "error",
      `Failed to unlock worktree '${opts.worktree}': ${res.stderr.trim() || `exit ${res.code}`}`,
    );
  }
}

/**
 * Remove a linked worktree without calling `git worktree remove`:
 * verify identity, unlock, rename aside to `.lane_trash_*`, run `git worktree prune`,
 * and recursively delete the quarantined tree with retry and bounded diagnostics.
 *
 * @param {Io} io
 * @param {{
 *   worktree: string,
 *   repo?: string | null,
 *   expected?: {
 *     device?: number | null,
 *     inode?: number | null,
 *     adminDir?: string | null,
 *     commonDir?: string | null,
 *   } | null,
 *   retryTimeoutMs?: number,
 *   initialDelayMs?: number,
 *   maxDelayMs?: number,
 *   maxDepth?: number,
 * }} opts
 * @returns {Promise<{ repo: string | null }>}
 */
export async function removeTreeQuarantined(io, opts) {
  const worktree = normalizeGitPath(opts.worktree);
  const isWin = io.os === "windows";
  const expected = opts.expected ?? null;

  const identity = await captureWorktreeIdentity(io, worktree, {
    repo: opts.repo ?? null,
    expectedCommonDir: expected?.commonDir ?? null,
    allowBrokenAdmin: true,
  });

  const effectiveRepo = identity.repo ?? opts.repo ?? null;
  const effectiveCommonDir = identity.commonDir ?? expected?.commonDir ?? null;

  if (!identity.exists) {
    await unlockAdminEntry(io, {
      adminDir: expected?.adminDir ?? null,
      commonDir: effectiveCommonDir,
      worktree,
      worktreeReal: identity.worktree,
    });
    if (effectiveRepo) {
      await pruneWorktrees(io, effectiveRepo);
    }
    return { repo: effectiveRepo };
  }

  if (expected?.commonDir || expected?.adminDir) {
    const [expCommon, curCommon, expAdmin, curAdmin] = await resolveRealPaths(io, [
      expected?.commonDir,
      identity.commonDir,
      expected?.adminDir,
      identity.adminDir,
    ]);
    if (expected?.commonDir && identity.commonDir && !sameNormalizedPath(expCommon, curCommon, isWin)) {
      throw new LaneError(
        "error",
        `Worktree repository identity changed for '${worktree}' before quarantine rename`,
      );
    }
    if (expected?.adminDir && identity.adminDir && !sameNormalizedPath(expAdmin, curAdmin, isWin)) {
      throw new LaneError(
        "error",
        `Worktree admin directory identity changed for '${worktree}' before quarantine rename`,
      );
    }
  }

  if (!isWin && expected?.device != null && expected?.inode != null) {
    const actual =
      identity.device !== null && identity.inode !== null
        ? { device: identity.device, inode: identity.inode }
        : null;
    if (!metadataMatches({ device: expected.device, inode: expected.inode }, actual)) {
      throw new LaneError(
        "error",
        `Worktree directory identity changed for '${worktree}' before quarantine rename`,
      );
    }
  }

  await unlockAdminEntry(io, {
    adminDir: identity.adminDir,
    commonDir: effectiveCommonDir,
    worktree,
    worktreeReal: identity.worktree,
  });

  const renameRes = await execJs(io, QUARANTINE_RENAME_SCRIPT, [
    worktree,
    !isWin && identity.device !== null ? String(identity.device) : "",
    !isWin && identity.inode !== null ? String(identity.inode) : "",
  ]);
  if (renameRes.code !== 0 || !renameRes.stdout.trim()) {
    throw new LaneError(
      "error",
      `Failed to quarantine worktree '${opts.worktree}': ${renameRes.stderr.trim() || `exit ${renameRes.code}`}`,
    );
  }

  let renameInfo;
  try {
    renameInfo = JSON.parse(renameRes.stdout);
  } catch {
    throw new LaneError("error", `Failed to parse quarantine rename output for '${opts.worktree}'`);
  }

  if (renameInfo.status === "missing") {
    if (effectiveRepo) {
      await pruneWorktrees(io, effectiveRepo);
    }
    return { repo: effectiveRepo };
  }
  if (renameInfo.status === "identity_changed") {
    throw new LaneError(
      "error",
      `Worktree directory identity changed for '${opts.worktree}' before quarantine rename`,
    );
  }
  if (renameInfo.status === "invalid") {
    throw new LaneError(
      "error",
      `Refusing to quarantine worktree '${opts.worktree}': ${renameInfo.reason || "invalid target"}`,
    );
  }
  if (renameInfo.status !== "renamed" || typeof renameInfo.trashPath !== "string") {
    throw new LaneError(
      "error",
      `Failed to quarantine worktree '${opts.worktree}': ${renameInfo.message || "unknown error"}`,
    );
  }

  const trashPath = renameInfo.trashPath;
  const trashDev = typeof renameInfo.device === "number" ? renameInfo.device : null;
  const trashIno = typeof renameInfo.inode === "number" ? renameInfo.inode : null;

  if (effectiveRepo) {
    await pruneWorktrees(io, effectiveRepo);
  }

  const retryTimeoutMs = opts.retryTimeoutMs ?? DEFAULT_RETRY_TIMEOUT_MS;
  const initialDelayMs = opts.initialDelayMs ?? 50;
  const maxDelayMs = opts.maxDelayMs ?? 500;
  const maxDepth = opts.maxDepth ?? MAX_DELETE_DEPTH;

  const delRes = await execJs(io, DELETE_QUARANTINED_TREE_SCRIPT, [
    trashPath,
    !isWin && trashDev !== null ? String(trashDev) : "",
    !isWin && trashIno !== null ? String(trashIno) : "",
    String(retryTimeoutMs),
    String(initialDelayMs),
    String(maxDelayMs),
    String(maxDepth),
  ]);

  if (delRes.code !== 0 || !delRes.stdout.trim()) {
    const snapshot = await remainingEntries(io, trashPath);
    const detail = delRes.stderr.trim() || `exit ${delRes.code}`;
    throw new LaneError(
      "error",
      `Failed to delete quarantined worktree '${trashPath}': ${detail}${snapshot ? `\nRemaining entries:\n${snapshot}` : ""}`,
    );
  }

  let delInfo;
  try {
    delInfo = JSON.parse(delRes.stdout);
  } catch {
    throw new LaneError("error", `Failed to parse quarantined deletion output for '${trashPath}'`);
  }

  if (delInfo.status === "ok") {
    return { repo: effectiveRepo };
  }
  if (delInfo.status === "identity_changed") {
    throw new LaneError(
      "error",
      `Worktree directory identity changed for '${trashPath}' before quarantined tree deletion`,
    );
  }

  const snapshot = await remainingEntries(io, trashPath);
  const reason = typeof delInfo.message === "string" && delInfo.message.length > 0
    ? delInfo.message
    : "unknown deletion error";
  throw new LaneError(
    "error",
    `Failed to delete quarantined worktree '${trashPath}': ${reason}${snapshot ? `\nRemaining entries:\n${snapshot}` : ""}`,
  );
}

/**
 * @param {Config} config
 * @param {string | null | undefined} agentName
 * @param {Record<string, string>} callerEnv
 * @returns {Record<string, string>}
 */
function resolveTrustAgentEnv(config, agentName, callerEnv) {
  if (typeof agentName !== "string" || agentName.trim().length === 0) {
    return {};
  }
  try {
    const launch = resolveAgent(config?.agents, agentName, { env: callerEnv });
    return launch.env ? { ...launch.env } : {};
  } catch {
    return {};
  }
}

/**
 * @param {Context} context
 * @param {Io} io
 * @param {Record<string, string>} agentEnv
 * @returns {Record<string, string>}
 */
function localTrustEnv(context, io, agentEnv) {
  const homeKey = io.os === "windows" ? "USERPROFILE" : "HOME";
  return {
    ...context.env,
    ...(context.home ? { [homeKey]: context.home } : {}),
    ...agentEnv,
  };
}

/**
 * Close the requested session window(s) for a lane without removing its worktree.
 *
 * @param {Context} context
 * @param {Lane} lane
 * @param {{ which: "agent" | "current" | "all" }} opts
 * @returns {Promise<void>}
 */
export async function closeSession(context, lane, opts) {
  const which = opts?.which;
  if (!VALID_CLOSE_WHICH.has(which)) {
    throw new LaneError(
      "error",
      `Invalid close target '${String(which)}': expected "agent", "current", or "all"`,
    );
  }
  if (!lane || typeof lane !== "object") {
    throw new LaneError("error", "closeSession requires a lane record");
  }

  const driver = await context.driverFor(lane.mux);
  const muxHost = await context.hostName(lane.host, lane.mux);

  /** @type {string[]} */
  const candidates = [];
  const seen = new Set();
  for (const ref of [lane.session, ...(Array.isArray(lane.extraWindows) ? lane.extraWindows : [])]) {
    if (typeof ref === "string" && ref.length > 0 && !seen.has(ref)) {
      seen.add(ref);
      candidates.push(ref);
    }
  }

  /** @type {Set<string>} */
  const currentRefs = new Set();
  for (const ref of candidates) {
    if (await driver.isCurrent(ref)) {
      currentRefs.add(ref);
    }
  }

  const plan = planSessionClose(lane, which, currentRefs);

  for (const ref of plan.nonCurrent) {
    await closeDriverSession(driver, ref);
  }

  if (plan.changed) {
    const io = await context.ioFor(lane.host, lane.mux);
    const dir = await probeGitDir(io, lane.worktree);
    if (dir !== null) {
      await writeLane(io, plan.nextLane);
    }
  }

  if (plan.currentToClose !== null && lane.mode === "session") {
    const config = await context.config();
    const defaultSession = config?.layout?.defaultSession;
    if (typeof defaultSession === "string" && defaultSession.length > 0) {
      const dest = await driver.find(muxHost, defaultSession);
      if (dest && dest !== plan.currentToClose) {
        await driver.focus(dest);
      }
    }
  }

  if (plan.currentToClose !== null) {
    await closeDriverSession(driver, plan.currentToClose);
  }
}

/**
 * Shared destructive finisher run by both `removeLane` (sync path) and `runDeferredTeardown` (`_teardown`).
 * Runs in exact order:
 * 1. `forgetTrust`
 * 2. Worktree removal (`checked` quarantined path or `unchecked` `worktreeRemove` / `pruneWorktrees`)
 * 3. Branch deletion (`branchDelete`)
 * 4. Pointer removal (`removePointer`)
 *
 * @param {Context} context
 * @param {Io} io
 * @param {{
 *   worktree: string,
 *   repo: string | null,
 *   host: string,
 *   branch: string | null,
 *   keepBranch: boolean,
 *   checked: boolean,
 *   squashMerged: boolean,
 *   broughtHome: boolean,
 *   isHomecomingCleanupOnly: boolean,
 *   pointerKey: { project: string, handle: string, host: string } | null,
 *   agentEnv: Record<string, string>,
 *   expectedIdentity?: {
 *     device?: number | null,
 *     inode?: number | null,
 *     adminDir?: string | null,
 *     commonDir?: string | null,
 *   } | null,
 * }} plan
 * @returns {Promise<void>}
 */
export async function finishDestructiveTeardown(context, io, plan) {
  const agentEnv = plan.agentEnv ?? {};
  const trustEnv = plan.host === "local" ? localTrustEnv(context, io, agentEnv) : { ...agentEnv };
  await forgetTrust(io, { worktree: plan.worktree, env: trustEnv });

  let effectiveRepo = plan.repo ?? null;

  if (plan.checked) {
    const res = await removeTreeQuarantined(io, {
      worktree: plan.worktree,
      repo: effectiveRepo,
      expected: plan.expectedIdentity ?? null,
    });
    if (!effectiveRepo && res.repo) {
      effectiveRepo = res.repo;
    }
  } else {
    const identity = await captureWorktreeIdentity(io, plan.worktree, {
      repo: effectiveRepo,
      expectedCommonDir: plan.expectedIdentity?.commonDir ?? null,
      allowBrokenAdmin: true,
    });
    if (!effectiveRepo && identity.repo) {
      effectiveRepo = identity.repo;
    }
    if (!identity.exists) {
      if (effectiveRepo) {
        await pruneWorktrees(io, effectiveRepo);
      }
    } else {
      if (!effectiveRepo) {
        effectiveRepo = await mainWorktreeRoot(io, plan.worktree);
      }
      await worktreeRemove(io, effectiveRepo, { path: plan.worktree, force: false });
    }
  }

  const isRemote = plan.host !== "local";
  const shouldDeleteBranch = isRemote
    ? !plan.keepBranch || plan.broughtHome || plan.isHomecomingCleanupOnly
    : !plan.keepBranch;

  if (shouldDeleteBranch && plan.branch && effectiveRepo) {
    if (await localBranchExists(io, effectiveRepo, plan.branch)) {
      await branchDelete(io, effectiveRepo, {
        branch: plan.branch,
        force: plan.checked || plan.squashMerged === true,
      });
    }
  }

  if (plan.pointerKey) {
    await removePointer(context, plan.pointerKey);
  }
}

/**
 * @param {Context} context
 * @param {string} worktree
 * @param {Lane | null} lane
 * @returns {Promise<string | null>}
 */
async function inferLocalRepo(context, worktree, lane) {
  const wtDir = await probeGitDir(context.local, worktree);
  if (wtDir !== null) {
    try {
      return await mainWorktreeRoot(context.local, worktree);
    } catch {}
  }

  const cwdDir = await probeGitDir(context.local, context.cwd);
  if (cwdDir === null) return null;

  try {
    const cwdRepo = await mainWorktreeRoot(context.local, context.cwd);
    const isWin = context.local.os === "windows";
    const list = await worktreeList(context.local, cwdRepo);
    const [wtReal] = await resolveRealPaths(context.local, [worktree]);
    if (
      list.some(
        (entry) =>
          sameNormalizedPath(entry.path, worktree, isWin) ||
          (wtReal && sameNormalizedPath(entry.path, wtReal, isWin)),
      )
    ) {
      return cwdRepo;
    }
    if (lane?.project) {
      const cwdProject = await projectOf(context.local, cwdRepo);
      if (cwdProject === lane.project) {
        return cwdRepo;
      }
    } else {
      return cwdRepo;
    }
  } catch {}
  return null;
}

/**
 * @param {string[]} argv
 * @param {{ cwd: string, env: Record<string, string> }} opts
 * @returns {Promise<void>}
 */
function spawnDetached(argv, opts) {
  if (!Array.isArray(argv) || argv.length === 0 || !argv[0]) {
    return Promise.reject(new LaneError("error", "Cannot spawn deferred teardown: empty argv"));
  }
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd: opts.cwd,
        env: opts.env,
        detached: true,
        stdio: "ignore",
        shell: false,
        windowsHide: true,
      });
    } catch (err) {
      reject(
        new LaneError(
          "error",
          `Failed to start deferred teardown: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
      return;
    }

    let settled = false;
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      reject(new LaneError("error", `Failed to start deferred teardown: ${err.message}`));
    });
    child.once("spawn", () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve();
    });
  });
}

/**
 * @param {Context} context
 * @param {boolean} isRemote
 * @param {string | null} repo
 * @param {string} worktree
 * @returns {string}
 */
function pickDeferredSpawnCwd(context, isRemote, repo, worktree) {
  if (isRemote) {
    return existsSync(context.cwd) ? context.cwd : dirname(context.cwd);
  }
  const isWin = context.local.os === "windows";
  if (repo && !sameNormalizedPath(repo, worktree, isWin) && existsSync(repo)) {
    return repo;
  }
  const parent = dirname(worktree);
  if (parent && !sameNormalizedPath(parent, worktree, isWin) && existsSync(parent)) {
    return parent;
  }
  return context.cwd;
}

/**
 * @param {Config} config
 * @param {string} host
 * @returns {Lane["mux"]}
 */
function inferRemoteMux(config, host) {
  const entry = config?.hosts?.[host];
  if (entry) {
    if (entry.rex) return "rex";
    if (entry.tuios) return "tuios";
    if (entry.herdr) return "herdr";
  }
  return "rex";
}

/**
 * Tear down a lane or worktree: session, hooks, trust, worktree, branch, and pointer.
 *
 * @param {Context} context
 * @param {Target} target
 * @param {RemoveOpts} opts
 * @returns {Promise<void>}
 */
export async function removeLane(context, target, opts) {
  if (!target || typeof target.worktree !== "string" || target.worktree.length === 0) {
    throw new LaneError("error", "removeLane requires a target with a worktree path");
  }

  const lane = target.lane ?? null;
  const host = target.host ?? lane?.host ?? "local";
  const isRemote = host !== "local";
  const worktree = normalizeGitPath(target.worktree);
  const handle = lane?.handle || pathBaseName(worktree) || worktree;
  let branch = target.branch ?? lane?.branch ?? null;
  const config = await context.config();
  const mux = lane?.mux ?? (isRemote ? inferRemoteMux(config, host) : null);
  const homecomingStage = lane?.homecoming?.stage ?? null;
  const isHomecomingCleanupOnly =
    isRemote && (homecomingStage === "merged" || homecomingStage === "pulled");

  /** @type {LaneDriver | null} */
  let driver = null;
  /** @type {Io} */
  let io;

  if (isRemote) {
    /**
     * @param {string} reason
     * @param {string} refusalMessage
     * @returns {Promise<void>}
     */
    const handleRemoteUnavailable = async (reason, refusalMessage) => {
      if (opts.forget) {
        if (lane) await forgetPointer(context, lane);
        context.stderr.write(
          `lane: forgot remote workspace '${handle}' without contacting '${host}' (${reason}); its worktree and agent may remain there (\`lane remote gc ${host}\` removes them)\n`,
        );
        return;
      }
      throw new LaneError("error", refusalMessage);
    };

    /** @type {string | null} */
    let muxHost = null;
    const hostEntry =
      config?.hosts && Object.hasOwn(config.hosts, host) ? config.hosts[host] : null;
    if (!hostEntry) {
      const reason = `host '${host}' is not configured`;
      await handleRemoteUnavailable(
        reason,
        `Cannot remove '${handle}'; pass --force to forget it locally: ${reason}`,
      );
      return;
    }

    try {
      muxHost = await context.hostName(host, /** @type {Lane["mux"]} */ (mux));
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await handleRemoteUnavailable(
        reason,
        `Cannot remove '${handle}'; pass --force to forget it locally: ${reason}`,
      );
      return;
    }

    let reachable = false;
    let reachReason = "host unreachable";
    try {
      driver = await context.driverFor(/** @type {Lane["mux"]} */ (mux));
      reachable = Boolean(await driver.available(muxHost));
    } catch (err) {
      reachable = false;
      reachReason = err instanceof Error ? err.message : String(err);
    }

    if (!reachable) {
      await handleRemoteUnavailable(
        reachReason,
        `Cannot reach '${host}' to remove '${handle}'; nothing was removed (pass --force to forget it locally)`,
      );
      return;
    }

    io = await context.ioFor(host, /** @type {Lane["mux"]} */ (mux));
  } else {
    io = context.local;
    if (mux) {
      driver = await context.driverFor(mux);
    }
  }

  /** @type {string | null} */
  let repo = null;
  if (isRemote) {
    const hostEntry = config?.hosts?.[host];
    if (hostEntry && lane?.project) {
      repo = clonePath(hostEntry, lane.project);
    }
  } else {
    repo = await inferLocalRepo(context, worktree, lane);
  }

  const identity = await captureWorktreeIdentity(io, worktree, {
    repo,
    allowBrokenAdmin: true,
  });
  if (!repo && identity.repo) {
    repo = identity.repo;
  }

  let broughtHome = false;
  if (isRemote && opts.keepBranch && !isHomecomingCleanupOnly && identity.exists) {
    const effectiveBranch = branch ?? (await currentBranch(io, worktree));
    if (!effectiveBranch) {
      throw new LaneError(
        "error",
        `Cannot keep branch for remote workspace '${handle}': worktree has a detached HEAD`,
      );
    }
    branch = effectiveBranch;
    const localRepo = await mainWorktreeRoot(context.local, context.cwd);
    const brought = await bringHome(io, context.local, {
      hostWorktree: worktree,
      localRepo,
      branch: effectiveBranch,
      mode: "keepBranch",
      handle,
      host,
    });
    if (brought.created) {
      await dropRemoteBranch(context.local, localRepo, effectiveBranch);
    }
    broughtHome = true;
  }

  const agentEnv = resolveTrustAgentEnv(config, lane?.agent ?? null, context.env);
  const pointerKey = lane ? { project: lane.project, handle: lane.handle, host: lane.host } : null;

  /** @type {string[]} */
  const candidateWindows = [];
  if (lane && !lane.headless && driver) {
    const seen = new Set();
    for (const ref of [lane.session, ...(Array.isArray(lane.extraWindows) ? lane.extraWindows : [])]) {
      if (typeof ref === "string" && ref.length > 0 && !seen.has(ref)) {
        seen.add(ref);
        candidateWindows.push(ref);
      }
    }
  }

  /** @type {string | null} */
  let currentRef = null;
  if (driver && candidateWindows.length > 0) {
    for (const ref of candidateWindows) {
      if (await driver.isCurrent(ref)) {
        currentRef = ref;
        break;
      }
    }
  }

  if (currentRef !== null && lane && driver) {
    for (const ref of candidateWindows) {
      if (ref !== currentRef) {
        await closeDriverSession(driver, ref);
      }
    }

    /** @type {Lane} */
    const remainingLane =
      currentRef === lane.session
        ? { ...lane, extraWindows: [] }
        : {
            ...lane,
            session: null,
            launch: null,
            epoch: null,
            extraWindows: [currentRef],
          };

    const origExtras = Array.isArray(lane.extraWindows) ? lane.extraWindows : [];
    const laneChanged =
      remainingLane.session !== lane.session ||
      remainingLane.launch !== lane.launch ||
      remainingLane.epoch !== lane.epoch ||
      remainingLane.extraWindows.length !== origExtras.length ||
      remainingLane.extraWindows.some((ref, idx) => ref !== origExtras[idx]);

    if (laneChanged) {
      const dir = await probeGitDir(io, lane.worktree);
      if (dir !== null) {
        await writeLane(io, remainingLane);
      }
    }

    if (opts.hooks && identity.exists && (config?.hooks?.pre_remove?.length ?? 0) > 0) {
      await runHooks(io, {
        hooks: config.hooks.pre_remove,
        vars: {
          kind: "pre_remove",
          handle,
          worktreePath: worktree,
          projectRoot: repo ?? worktree,
        },
        cwd: worktree,
        shell: config.hooks.shell ?? null,
        remote: isRemote,
      });
    }

    const freshIdentity = await captureWorktreeIdentity(io, worktree, {
      repo,
      expectedCommonDir: identity.commonDir,
      allowBrokenAdmin: true,
    });
    const effectiveKeepBranch = isRemote
      ? Boolean(opts.keepBranch) && !broughtHome && !isHomecomingCleanupOnly
      : Boolean(opts.keepBranch);

    const deferredArgv = buildDeferredTeardownArgv(context.self, {
      worktree,
      repo: freshIdentity.repo ?? repo,
      handle,
      project: lane.project,
      host,
      mux: lane.mux,
      mode: lane.mode,
      session: currentRef,
      defaultSession: lane.mode === "session" ? config?.layout?.defaultSession ?? null : null,
      branch,
      keepBranch: effectiveKeepBranch,
      checked: Boolean(opts.checked),
      squashMerged: Boolean(opts.squashMerged),
      agentEnv,
      device: freshIdentity.device,
      inode: freshIdentity.inode,
      adminDir: freshIdentity.adminDir,
      commonDir: freshIdentity.commonDir,
      delayMs: DEFAULT_DEFERRED_DELAY_MS,
      closeTimeoutMs: DEFAULT_CLOSE_TIMEOUT_MS,
    });

    await spawnDetached(deferredArgv, {
      cwd: pickDeferredSpawnCwd(context, isRemote, freshIdentity.repo ?? repo, worktree),
      env: context.env,
    });
    return;
  }

  if (lane && !lane.headless && candidateWindows.length > 0) {
    await closeSession(context, lane, { which: "all" });
  }

  if (opts.hooks && identity.exists && (config?.hooks?.pre_remove?.length ?? 0) > 0) {
    await runHooks(io, {
      hooks: config.hooks.pre_remove,
      vars: {
        kind: "pre_remove",
        handle,
        worktreePath: worktree,
        projectRoot: repo ?? worktree,
      },
      cwd: worktree,
      shell: config.hooks.shell ?? null,
      remote: isRemote,
    });
  }

  await finishDestructiveTeardown(context, io, {
    worktree,
    repo,
    host,
    branch,
    keepBranch: Boolean(opts.keepBranch),
    checked: Boolean(opts.checked),
    squashMerged: Boolean(opts.squashMerged),
    broughtHome,
    isHomecomingCleanupOnly,
    pointerKey,
    agentEnv,
    expectedIdentity: identity.exists
      ? {
          device: identity.device,
          inode: identity.inode,
          adminDir: identity.adminDir,
          commonDir: identity.commonDir,
        }
      : {
          commonDir: identity.commonDir,
        },
  });
}

/**
 * Execute the deferred `_teardown` workflow: delay, focus `defaultSession` (in session mode),
 * close the caller's session, wait until `driver.alive(session)` is false, then finish teardown.
 *
 * @param {Context} context
 * @param {DeferredTeardownSpec} spec
 * @returns {Promise<void>}
 */
export async function runDeferredTeardown(context, spec) {
  if (!spec || typeof spec.worktree !== "string" || spec.worktree.length === 0) {
    throw new LaneError("error", "Deferred teardown requires a worktree path");
  }

  const host = spec.host || "local";
  const isRemote = host !== "local";
  const delayMs = typeof spec.delayMs === "number" && spec.delayMs > 0 ? spec.delayMs : 0;
  const closeTimeoutMs =
    typeof spec.closeTimeoutMs === "number" && spec.closeTimeoutMs > 0
      ? spec.closeTimeoutMs
      : DEFAULT_CLOSE_TIMEOUT_MS;

  if (delayMs > 0) {
    await sleep(delayMs);
  }

  let mux = spec.mux ?? null;
  if (!mux && isRemote) {
    const config = await context.config();
    mux = inferRemoteMux(config, host);
  }

  if (spec.session) {
    if (!mux) {
      throw new LaneError("error", "Deferred teardown requires --mux when --session is set");
    }
    const driver = await context.driverFor(mux);
    const muxHost = await context.hostName(host, mux);

    if (spec.mode === "session" && typeof spec.defaultSession === "string" && spec.defaultSession.length > 0) {
      const dest = await driver.find(muxHost, spec.defaultSession);
      if (dest && dest !== spec.session) {
        await driver.focus(dest);
      }
    }

    await closeDriverSession(driver, spec.session);

    const deadline = Date.now() + closeTimeoutMs;
    while (await driver.alive(spec.session)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new LaneError(
          "error",
          `Timed out waiting for source target '${spec.session}' to close; close it and retry removal`,
        );
      }
      await sleep(Math.min(CLOSE_POLL_INTERVAL_MS, remaining));
    }
  }

  const io = isRemote
    ? await context.ioFor(host, /** @type {Lane["mux"]} */ (mux))
    : context.local;

  let repo = spec.repo ?? null;
  if (!repo && spec.commonDir) {
    try {
      repo = await mainWorktreeRoot(io, spec.commonDir);
    } catch {}
  }
  if (!repo && !isRemote) {
    repo = await inferLocalRepo(context, spec.worktree, null);
  }

  const handle = spec.handle || pathBaseName(spec.worktree) || spec.worktree;
  const pointerKey =
    spec.project && handle ? { project: spec.project, handle, host } : null;

  await finishDestructiveTeardown(context, io, {
    worktree: spec.worktree,
    repo,
    host,
    branch: spec.branch ?? null,
    keepBranch: Boolean(spec.keepBranch),
    checked: Boolean(spec.checked),
    squashMerged: Boolean(spec.squashMerged),
    broughtHome: false,
    isHomecomingCleanupOnly: false,
    pointerKey,
    agentEnv: spec.agentEnv ?? {},
    expectedIdentity: {
      device: spec.device ?? null,
      inode: spec.inode ?? null,
      adminDir: spec.adminDir ?? null,
      commonDir: spec.commonDir ?? null,
    },
  });
}
