import { spawn } from "node:child_process";
import { createCipheriv, randomBytes } from "node:crypto";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { resolveAgent } from "./agents.mjs";
import { LaneError } from "./errors.mjs";
import {
  branchDelete,
  branchDeleteAtTip,
  bringHome,
  currentBranch,
  dropRemoteBranch,
  gitCommonDir,
  hostBranchTip,
  hostWorktreeHead,
  isHostLaneMerged,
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
import {
  clonePath,
  forgetPointer,
  listPointers,
  projectOf,
  removePointer,
  writeLane,
} from "./lanes.mjs";
import { forgetTrust, STORES } from "./trust.mjs";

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
 * @property {string[]} [otherSessions]
 * @property {string | null} [defaultSession]
 * @property {string | null} [branch]
 * @property {string | null} [base]
 * @property {string | null} [mainBranch]
 * @property {boolean} [allowUnmerged]
 * @property {boolean} [keepBranch]
 * @property {boolean} [checked]
 * @property {boolean} [squashMerged]
 * @property {string | null} [mergedPrHead]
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
const WINDOWS_LOCK_RETRY_DELAYS_MS = [50, 100, 150, 200, 250, 300, 400];
const WINDOWS_LOCK_ERROR_CODES = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"]);
const WINDOWS_NON_TRANSIENT_GIT_RE =
  /contains modified or untracked files|is a main working tree|is not a working tree|cannot remove a locked working tree/i;
const WINDOWS_LOCK_MESSAGE_RE =
  /\b(?:EBUSY|EPERM|EACCES|ENOTEMPTY)\b|permission denied|directory not empty|used by another process|device or resource busy/i;
const TRUST_DIR_ENV_KEYS = new Set([
  ...STORES.map((store) => store.dirEnv).filter((key) => typeof key === "string" && key.length > 0),
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
]);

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

// Capture and recheck the same identity on either side of the trust-store update.
const REMOTE_ROLLBACK_CORE = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const [projects, repo, target, branch, expected, winRetry] = process.argv.slice(1);
const real = fs.realpathSync.native;
const lstat = (p, o) => fs.lstatSync(p, { throwIfNoEntry: false, ...o });
function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  }).trimEnd();
}
function same(a, b) {
  return path.relative(a, b) === "";
}
function requireChild(root, child) {
  const rel = path.relative(root, child);
  if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
    throw new Error("path is outside the configured projects root: " + child);
  }
}
function realLocation(file) {
  let ancestor = file;
  while (!lstat(ancestor)) {
    const parent = path.dirname(ancestor);
    if (ancestor === parent) throw new Error("cannot resolve " + file);
    ancestor = parent;
  }
  return path.join(real(ancestor), path.relative(ancestor, file));
}
function inspect() {
  const root = real(projects);
  requireChild(root, realLocation(target));
  const st = lstat(target, { bigint: true });
  if (!st) return { kind: "missing" };
  if (!st.isDirectory()) throw new Error("target is not a worktree directory");
  const tree = real(target);
  requireChild(root, tree);
  const clone = real(repo);
  requireChild(root, clone);
  const common = real(path.resolve(clone, git(clone, ["rev-parse", "--git-common-dir"])));
  requireChild(root, common);
  if (!same(common, clone) && !same(real(git(clone, ["rev-parse", "--show-toplevel"])), clone)) {
    throw new Error("configured clone is not a repository root");
  }
  const gitfile = path.join(tree, ".git");
  const fileStat = fs.lstatSync(gitfile);
  if (!fileStat.isFile() || fileStat.size > 4096) throw new Error("not a linked git worktree");
  const match = /^gitdir: (.+)$/.exec(fs.readFileSync(gitfile, "utf8").trimEnd());
  if (!match) throw new Error("not a linked git worktree");
  const admin = path.resolve(tree, match[1]);
  const adminParent = path.join(common, "worktrees");
  if (!same(realLocation(path.dirname(admin)), adminParent)) throw new Error("different git repository");
  if (!lstat(admin)) return { kind: "broken" };
  if (!same(path.dirname(real(admin)), adminParent)) throw new Error("different git repository");
  const backlink = fs.readFileSync(path.join(admin, "gitdir"), "utf8").trimEnd();
  if (!same(real(path.resolve(admin, backlink)), real(gitfile))) throw new Error("worktree registration changed");
  if (!same(real(path.resolve(tree, git(tree, ["rev-parse", "--git-common-dir"]))), common)) throw new Error("different git repository");
  const ref = git(tree, ["rev-parse", "--symbolic-full-name", "HEAD"]);
  if (branch && ref !== "refs/heads/" + branch) throw new Error("worktree branch changed");
  return { kind: "linked", tree, clone, common, admin: real(admin), dev: String(st.dev),
    ino: String(st.ino), ref, head: git(tree, ["rev-parse", "--verify", "HEAD"]) };
}
`;

const REMOTE_ROLLBACK_INSPECT_SCRIPT = REMOTE_ROLLBACK_CORE + String.raw`
try {
  const identity = inspect();
  const token = require("node:crypto").createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  process.stdout.write(JSON.stringify({ kind: identity.kind, token }));
} catch (e) {
  process.stderr.write(e && e.stderr ? String(e.stderr).trim() : e.message);
  process.exitCode = 1;
}
`;

const REMOTE_ROLLBACK_POSIX_REMOVE_SCRIPT = REMOTE_ROLLBACK_CORE + String.raw`
try {
  const identity = inspect();
  const token = require("node:crypto").createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  if (identity.kind !== "linked" || token !== expected) throw new Error("worktree identity changed");
  git(identity.clone, ["worktree", "remove", "--force", "--force", "--", identity.tree]);
  if (branch) git(identity.clone, ["branch", "-D", "--", branch]);
} catch (e) {
  process.stderr.write(e && e.stderr ? String(e.stderr).trim() : e.message);
  process.exitCode = 1;
}
`;

const REMOTE_ROLLBACK_WIN_REMOVE_SCRIPT = REMOTE_ROLLBACK_CORE + String.raw`
const NON_TRANSIENT_RE = /contains modified or untracked files|is a main working tree|is not a working tree|cannot remove a locked working tree/i;
const LOCK_RE = /\b(?:EBUSY|EPERM|EACCES|ENOTEMPTY)\b|permission denied|directory not empty|used by another process|device or resource busy/i;
const delays = winRetry ? winRetry.split(",").map(Number).filter((n) => Number.isFinite(n) && n >= 0) : [];
const isTransient = (e) => {
  if (/^(?:EBUSY|EPERM|EACCES|ENOTEMPTY)$/i.test(String(e && e.code || ""))) return true;
  const u = String(e && (e.stderr || e.message) || e || "").replace(/'[^']*'|"[^"]*"/g, "");
  return !NON_TRANSIENT_RE.test(u) && LOCK_RE.test(u);
};
const wait = (ms) => ms > 0 && Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function removeWorktree(id) {
  const rmWt = () => git(id.clone, ["worktree", "remove", "--force", "--force", "--", id.tree]);
  const pruneDone = () => { try { git(id.clone, ["worktree", "prune", "--expire=now"]); } catch {} return !lstat(id.admin); };
  let lastErr = null, needProbe = false, partial = false;
  for (let i = 0; ; i++) {
    if (!partial && !needProbe) {
      try { rmWt(); return; } catch (e) { if (i >= delays.length || !isTransient(e)) throw e; lastErr = e; }
    }
    let st;
    try { st = lstat(id.tree, { bigint: true }); }
    catch (e) { if (i >= delays.length || !isTransient(e)) throw e; needProbe = true; wait(delays[i]); continue; }
    if (!st) {
      partial = true; needProbe = false;
      if (pruneDone()) return;
      if (i >= delays.length) throw lastErr || new Error("failed to remove worktree admin directory");
      wait(delays[i]); continue;
    }
    if (st.isSymbolicLink() || !st.isDirectory() || String(st.dev) !== id.dev || String(st.ino) !== id.ino) {
      throw new Error("worktree identity changed");
    }
    if (lstat(path.join(id.tree, ".git"))) {
      partial = false;
      if (needProbe) {
        needProbe = false;
        try { rmWt(); return; } catch (e) { if (i >= delays.length || !isTransient(e)) throw e; lastErr = e; needProbe = true; }
      }
    } else {
      if (fs.readdirSync(id.tree).length > 0) throw lastErr || new Error("worktree directory not empty");
      try { fs.rmdirSync(id.tree); partial = true; needProbe = false; if (pruneDone()) return; }
      catch (e) { partial = true; needProbe = false; if (i >= delays.length || !isTransient(e)) throw e; }
    }
    if (i >= delays.length) throw lastErr;
    wait(delays[i]);
  }
}
function removeBranch(id) {
  if (!branch) return;
  for (let i = 0; ; i++) {
    let cur;
    try { cur = git(id.clone, ["rev-parse", "--verify", "refs/heads/" + branch]); } catch { return; }
    if (cur !== id.head) throw new Error("worktree branch changed");
    try { git(id.clone, ["branch", "-D", "--", branch]); return; }
    catch (e) { if (i >= delays.length || !isTransient(e)) throw e; wait(delays[i]); }
  }
}
try {
  const identity = inspect();
  const token = require("node:crypto").createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  if (identity.kind !== "linked" || token !== expected) throw new Error("worktree identity changed");
  removeWorktree(identity);
  removeBranch(identity);
} catch (e) {
  process.stderr.write(e && e.stderr ? String(e.stderr).trim() : e.message);
  process.exitCode = 1;
}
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
const expectedBigDev = process.argv[4] || "";
const expectedBigIno = process.argv[5] || "";
const isWin = process.platform === "win32";

try {
  let st;
  let stBig = null;
  try {
    st = fs.lstatSync(worktree);
    if (expectedBigDev && expectedBigIno) {
      stBig = fs.lstatSync(worktree, { bigint: true });
    }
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
  if (stBig && (String(stBig.dev) !== expectedBigDev || String(stBig.ino) !== expectedBigIno)) {
    process.stdout.write(JSON.stringify({ status: "identity_changed" }));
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

const STAT_DIR_IDENTITY_SCRIPT = `
const fs = require("node:fs");
const target = process.argv[1];
try {
  const st = fs.lstatSync(target, { bigint: true });
  if (st.isSymbolicLink() || !st.isDirectory()) {
    process.stdout.write(JSON.stringify({ exists: true, kind: "other" }));
  } else {
    process.stdout.write(JSON.stringify({
      exists: true,
      kind: "directory",
      dev: String(st.dev),
      ino: String(st.ino),
    }));
  }
} catch (e) {
  if (e && e.code === "ENOENT") {
    process.stdout.write(JSON.stringify({ exists: false }));
  } else {
    process.stderr.write(String((e && e.message) || e));
    process.exit(1);
  }
}
`;

const CLEANUP_EMPTY_PARTIAL_WORKTREE_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
const target = process.argv[1];
const expectedDev = process.argv[2] || "";
const expectedIno = process.argv[3] || "";
try {
  let st;
  try {
    st = fs.lstatSync(target, { bigint: true });
  } catch (e) {
    if (e && e.code === "ENOENT") {
      process.stdout.write(JSON.stringify({ status: "missing" }));
      process.exit(0);
    }
    throw e;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    process.stdout.write(JSON.stringify({ status: "identity_changed" }));
    process.exit(0);
  }
  if (expectedDev && expectedIno && (String(st.dev) !== expectedDev || String(st.ino) !== expectedIno)) {
    process.stdout.write(JSON.stringify({ status: "identity_changed" }));
    process.exit(0);
  }
  if (fs.lstatSync(path.join(target, ".git"), { throwIfNoEntry: false })) {
    process.stdout.write(JSON.stringify({ status: "still_worktree" }));
    process.exit(0);
  }
  if (!expectedDev || !expectedIno) {
    process.stdout.write(JSON.stringify({ status: "identity_changed" }));
    process.exit(0);
  }
  if (fs.readdirSync(target).length > 0) {
    process.stdout.write(JSON.stringify({ status: "not_empty" }));
    process.exit(0);
  }
  try {
    fs.rmdirSync(target);
    process.stdout.write(JSON.stringify({ status: "removed" }));
  } catch (e) {
    if (e && e.code === "ENOENT") {
      process.stdout.write(JSON.stringify({ status: "missing" }));
    } else {
      process.stdout.write(JSON.stringify({
        status: "error",
        stage: "rmdir",
        code: e && e.code ? String(e.code) : "",
        message: String((e && e.message) || e),
      }));
    }
  }
} catch (e) {
  process.stdout.write(JSON.stringify({
    status: "error",
    stage: "probe",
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
const TRANSIENT_CODES = new Set(isWin ? ["ENOTEMPTY", "EBUSY", "EPERM", "EACCES"] : ["ENOTEMPTY", "EBUSY"]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function verifyRoot() {
  let st;
  try {
    st = fs.lstatSync(rootPath);
  } catch (e) {
    if (e && e.code === "ENOENT") return { status: "missing" };
    return {
      status: "error",
      code: e && e.code ? String(e.code) : "",
      message: String((e && e.message) || e),
    };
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
      if (TRANSIENT_CODES.has(rootCheck.code)) {
        const remaining = deadline - Date.now();
        if (remaining > 0) {
          await sleep(Math.min(delay, remaining));
          delay = Math.min(delay * 2, maxDelay);
          continue;
        }
        process.stdout.write(JSON.stringify({
          status: "failed",
          timedOut: true,
          message: "timed out retrying transient root stat error (" + rootCheck.code + "): " + rootCheck.message,
        }));
        return;
      }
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
 * @param {string | null | undefined} code
 * @param {string | null | undefined} message
 * @returns {boolean}
 */
function isWindowsTransientLockError(code, message) {
  if (typeof code === "string" && WINDOWS_LOCK_ERROR_CODES.has(code.toUpperCase())) {
    return true;
  }
  if (typeof message !== "string" || message.length === 0) return false;
  const unquoted = message.replace(/'[^']*'|"[^"]*"/g, "");
  if (WINDOWS_NON_TRANSIENT_GIT_RE.test(unquoted)) return false;
  return WINDOWS_LOCK_MESSAGE_RE.test(unquoted);
}

/**
 * @param {Io} io
 * @param {string} target
 * @returns {Promise<{ exists: boolean, dev: string, ino: string }>}
 */
async function statDirIdentity(io, target) {
  for (let attempt = 0; ; attempt++) {
    const res = await execJs(io, STAT_DIR_IDENTITY_SCRIPT, [target]);
    if (res.code === 0 && res.stdout.trim()) {
      try {
        const info = JSON.parse(res.stdout);
        if (!info.exists) return { exists: false, dev: "", ino: "" };
        return {
          exists: true,
          dev: info.kind === "directory" && typeof info.dev === "string" ? info.dev : "",
          ino: info.kind === "directory" && typeof info.ino === "string" ? info.ino : "",
        };
      } catch {
        return { exists: true, dev: "", ino: "" };
      }
    }
    if (
      io.os === "windows" &&
      attempt < WINDOWS_LOCK_RETRY_DELAYS_MS.length &&
      isWindowsTransientLockError("", res.stderr)
    ) {
      await sleep(WINDOWS_LOCK_RETRY_DELAYS_MS[attempt]);
      continue;
    }
    return { exists: true, dev: "", ino: "" };
  }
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

// Keep node -e programs and their arguments below cmd.exe's limit after
// the transport encodes its PowerShell command as UTF-16LE and then base64.
const RUN_PACKED_JS = `
const [source, ...args] = JSON.parse(require("node:zlib").inflateRawSync(packed));
process.argv.splice(1, process.argv.length, ...args);
require("node:vm").compileFunction(source, ["require"])(require);
`;
const INLINE_JS = 'const packed = Buffer.from(process.argv[1], "base64url");' + RUN_PACKED_JS;
const STAGE_DIR = `
const fs = require("node:fs"), path = require("node:path");
const scratch = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "lane-rollback-"));
process.stdout.write(JSON.stringify(scratch));
`;
const STAGE_PATHS = `
const fs = require("node:fs"), path = require("node:path");
const dir = path.join(require("node:os").tmpdir(), process.argv[1]);
const file = path.join(dir, "payload");
`;
const DISCARD_PACKED = `
fs.rmSync(file, {force: true});
try { fs.rmdirSync(dir); } catch (err) { if (err.code !== "ENOENT") throw err; }
`;
const RUN_STAGED = STAGE_PATHS + `
const encrypted = fs.readFileSync(file);
` + DISCARD_PACKED + `
const [key, iv, tag] = process.argv.slice(2).map(s => Buffer.from(s, "hex"));
const decrypt = require("node:crypto").createDecipheriv("aes-256-gcm", key, iv);
decrypt.setAuthTag(tag);
const packed = Buffer.concat([decrypt.update(encrypted), decrypt.final()]);
` + RUN_PACKED_JS;

/**
 * @param {Io} io
 * @returns {Io}
 */
function compactRollbackIo(io) {
  return {
    ...io,
    async exec(argv, opts) {
      if (argv[1] !== "-e") return io.exec(argv, opts);
      const packed = deflateRawSync(JSON.stringify([argv[2], ...argv.slice(4)]));
      const encoded = packed.toString("base64url");
      if (encoded.length + argv[0].length < 2680) {
        return io.exec([argv[0], "-e", INLINE_JS, "--", encoded], opts);
      }
      const localDir = await mkdtemp(join(tmpdir(), "lane-rollback-"));
      const localFile = join(localDir, `lane-rollback-${randomBytes(16).toString("hex")}`);
      try {
        // Trust publishers carry decryption keys in argv. Keep staged bytes opaque.
        const key = randomBytes(32), iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        await writeFile(localFile, Buffer.concat([cipher.update(packed), cipher.final()]), { mode: 0o600 });
        const remote = await io.exec([argv[0], "-e", STAGE_DIR], opts);
        if (remote.code !== 0) return remote;
        const remoteDir = JSON.parse(remote.stdout);
        const name = pathBaseName(remoteDir);
        if (!/^lane-rollback-[A-Za-z0-9]{6}$/.test(name)) throw new LaneError("error", "Invalid temporary directory on rollback host");
        try {
          await io.put(localFile, `${remoteDir}/payload`);
          const secrets = [key, iv, cipher.getAuthTag()].map(b => b.toString("hex"));
          const result = await io.exec([argv[0], "-e", RUN_STAGED, "--", name, ...secrets], opts);
          if (result.code !== 0) await io.exec([argv[0], "-e", STAGE_PATHS + DISCARD_PACKED, "--", name], opts);
          return result;
        } catch (err) {
          await io.exec([argv[0], "-e", STAGE_PATHS + DISCARD_PACKED, "--", name], opts).catch(() => {});
          throw err;
        }
      } finally {
        await unlink(localFile).catch(() => {});
        await rmdir(localDir);
      }
    },
  };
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
 * @param {string | null | undefined} candidate
 * @param {string | null | undefined} ancestor
 * @param {boolean} isWin
 * @returns {boolean}
 */
function isPathSameOrInside(candidate, ancestor, isWin) {
  if (!candidate || !ancestor) return false;
  const c = normalizeGitPath(candidate);
  const a = normalizeGitPath(ancestor);
  if (!c || !a) return false;
  const lc = isWin ? c.toLowerCase() : c;
  const la = isWin ? a.toLowerCase() : a;
  if (lc === la) return true;
  const prefix = la.endsWith("/") ? la : `${la}/`;
  return lc.startsWith(prefix);
}

/**
 * Resolve a local worktree path against `cwd` using filesystem semantics for `..`
 * segments that follow a symlink, while preserving logical non-`..` symlink ancestors
 * and leaving any trailing symlink un-dereferenced so symlink targets are still refused.
 *
 * @param {string} cwd
 * @param {string} inputPath
 * @returns {string}
 */
export function resolveLocalWorktreePath(cwd, inputPath) {
  if (typeof inputPath !== "string" || inputPath.length === 0) return inputPath;
  const raw = inputPath.replace(/\\/g, "/");
  const baseRaw = (typeof cwd === "string" && cwd.length > 0 ? cwd : process.cwd()).replace(/\\/g, "/");

  const splitRoot = (p) => {
    if (p.startsWith("//")) {
      const m = p.match(/^(\/\/[^/]+\/[^/]+)(?:\/(.*))?$/);
      if (m) return { root: m[1], rest: m[2] ?? "" };
      return { root: "//", rest: p.slice(2) };
    }
    if (/^[A-Za-z]:\//.test(p)) {
      return { root: p.slice(0, 3), rest: p.slice(3) };
    }
    if (/^[A-Za-z]:$/.test(p)) {
      return { root: `${p}/`, rest: "" };
    }
    if (p.startsWith("/")) {
      return { root: "/", rest: p.slice(1) };
    }
    return { root: "", rest: p };
  };

  const joinParts = (root, parts) => {
    if (parts.length === 0) return root || ".";
    if (!root) return parts.join("/");
    return root.endsWith("/") ? `${root}${parts.join("/")}` : `${root}/${parts.join("/")}`;
  };

  let curRoot;
  /** @type {string[]} */
  let curParts;
  /** @type {string[]} */
  let pending;

  if (isAbsolute(inputPath) || raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) {
    const parsed = splitRoot(raw);
    curRoot = parsed.root;
    curParts = [];
    pending = parsed.rest.split("/").filter((s) => s.length > 0);
  } else {
    const parsedBase = splitRoot(baseRaw);
    curRoot = parsedBase.root;
    curParts = [];
    pending = [
      ...parsedBase.rest.split("/").filter((s) => s.length > 0),
      ...raw.split("/").filter((s) => s.length > 0),
    ];
  }

  for (const seg of pending) {
    if (seg === ".") continue;
    if (seg === "..") {
      const currentPath = joinParts(curRoot, curParts);
      try {
        const st = lstatSync(currentPath);
        if (st.isSymbolicLink()) {
          let targetSt;
          try {
            targetSt = statSync(currentPath);
          } catch {
            throw new LaneError(
              "error",
              `Refusing to clean up '${inputPath}': path traverses broken symlink '${currentPath}'`,
            );
          }
          if (!targetSt.isDirectory()) {
            throw new LaneError(
              "error",
              `Refusing to clean up '${inputPath}': path traverses non-directory '${currentPath}'`,
            );
          }
          const resolved = realpathSync(currentPath).replace(/\\/g, "/");
          const parsedReal = splitRoot(resolved);
          curRoot = parsedReal.root;
          curParts = parsedReal.rest.split("/").filter((s) => s.length > 0);
        } else if (!st.isDirectory()) {
          throw new LaneError(
            "error",
            `Refusing to clean up '${inputPath}': path traverses non-directory '${currentPath}'`,
          );
        }
      } catch (err) {
        if (err instanceof LaneError) throw err;
      }
      if (curParts.length > 0) {
        curParts.pop();
      }
      continue;
    }
    curParts.push(seg);
  }

  return normalizeGitPath(joinParts(curRoot, curParts));
}

/**
 * @param {string} p
 * @returns {string | null}
 */
function tryRealpathSync(p) {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

/**
 * @param {Record<string, string> | null | undefined} env
 * @returns {Record<string, string>}
 */
export function filterTrustAgentEnv(env) {
  if (!env || typeof env !== "object") return {};
  /** @type {Record<string, string>} */
  const filtered = {};
  for (const [key, value] of Object.entries(env)) {
    if (TRUST_DIR_ENV_KEYS.has(key) && typeof value === "string") {
      filtered[key] = value;
    }
  }
  return filtered;
}

/**
 * @param {Context} context
 * @param {string | null} repo
 * @param {string} worktree
 * @returns {string}
 */
function pickSafeLocalCwd(context, repo, worktree) {
  const isWin = context.local.os === "windows";
  const worktreeReal = tryRealpathSync(worktree);
  for (const candidate of [repo, dirname(worktree), context.cwd, tmpdir()]) {
    if (typeof candidate !== "string" || candidate.length === 0 || !existsSync(candidate)) {
      continue;
    }
    if (isPathSameOrInside(candidate, worktree, isWin)) continue;
    if (worktreeReal) {
      const candidateReal = tryRealpathSync(candidate);
      if (candidateReal && isPathSameOrInside(candidateReal, worktreeReal, isWin)) continue;
    }
    return candidate;
  }
  return tmpdir();
}

/**
 * @param {Io} io
 * @param {string} safeCwd
 * @returns {Io}
 */
function withSafeExecCwd(io, safeCwd) {
  return {
    ...io,
    exec(argv, opts = {}) {
      if (opts && typeof opts.cwd === "string" && opts.cwd.length > 0) {
        return io.exec(argv, opts);
      }
      return io.exec(argv, { ...opts, cwd: safeCwd });
    },
  };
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
    ["base", spec.base],
    ["main-branch", spec.mainBranch],
    ["merged-pr-head", spec.mergedPrHead],
    ["admin-dir", spec.adminDir],
    ["common-dir", spec.commonDir],
  ];

  for (const [name, value] of stringFlags) {
    if (typeof value === "string" && value.length > 0) {
      argv.push(`--${name}=${value}`);
    }
  }

  for (const ref of spec.otherSessions ?? []) argv.push(`--other-session=${ref}`);
  if (spec.allowUnmerged === true) argv.push("--allow-unmerged");
  if (spec.keepBranch === true) argv.push("--keep-branch");
  if (spec.checked === true) argv.push("--checked");
  if (spec.squashMerged === true) argv.push("--squash-merged");

  const safeAgentEnv = filterTrustAgentEnv(spec.agentEnv);
  if (Object.keys(safeAgentEnv).length > 0) {
    argv.push(`--agent-env=${JSON.stringify(safeAgentEnv)}`);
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
 * @param {Io} io
 * @param {string} worktree
 * @param {WorktreeIdentity} identity
 * @param {{
 *   device?: number | null,
 *   inode?: number | null,
 *   adminDir?: string | null,
 *   commonDir?: string | null,
 * } | null | undefined} expected
 * @returns {Promise<void>}
 */
async function verifyExpectedIdentity(io, worktree, identity, expected) {
  if (!expected || !identity.exists) return;
  const isWin = io.os === "windows";
  if (expected.commonDir || expected.adminDir) {
    const [expCommon, curCommon, expAdmin, curAdmin] = await resolveRealPaths(io, [
      expected.commonDir,
      identity.commonDir,
      expected.adminDir,
      identity.adminDir,
    ]);
    if (expected.commonDir && identity.commonDir && !sameNormalizedPath(expCommon, curCommon, isWin)) {
      throw new LaneError(
        "error",
        `Worktree repository identity changed for '${worktree}' before removal`,
      );
    }
    if (expected.adminDir && identity.adminDir && !sameNormalizedPath(expAdmin, curAdmin, isWin)) {
      throw new LaneError(
        "error",
        `Worktree admin directory identity changed for '${worktree}' before removal`,
      );
    }
  }

  if (!isWin && expected.device != null && expected.inode != null) {
    const actual =
      identity.device !== null && identity.inode !== null
        ? { device: identity.device, inode: identity.inode }
        : null;
    if (!metadataMatches({ device: expected.device, inode: expected.inode }, actual)) {
      throw new LaneError(
        "error",
        `Worktree directory identity changed for '${worktree}' before removal`,
      );
    }
  }
}

/**
 * @param {Io} io
 * @param {{
 *   worktree: string,
 *   identity: WorktreeIdentity,
 *   effectiveCommonDir: string | null,
 *   expectedAdminDir?: string | null,
 * }} opts
 * @returns {Promise<{ trashPath: string, device: number | null, inode: number | null } | null>}
 */
async function quarantineWorktree(io, opts) {
  const { worktree, identity, effectiveCommonDir, expectedAdminDir = null } = opts;
  const isWin = io.os === "windows";

  if (!identity.exists) {
    await unlockAdminEntry(io, {
      adminDir: expectedAdminDir,
      commonDir: effectiveCommonDir,
      worktree,
      worktreeReal: identity.worktree,
    });
    return null;
  }

  await unlockAdminEntry(io, {
    adminDir: identity.adminDir,
    commonDir: effectiveCommonDir,
    worktree,
    worktreeReal: identity.worktree,
  });

  const winIdentity = isWin ? await statDirIdentity(io, worktree) : null;

  for (let attempt = 0; ; attempt++) {
    const renameRes = await execJs(io, QUARANTINE_RENAME_SCRIPT, [
      worktree,
      !isWin && identity.device !== null ? String(identity.device) : "",
      !isWin && identity.inode !== null ? String(identity.inode) : "",
      winIdentity ? winIdentity.dev : "",
      winIdentity ? winIdentity.ino : "",
    ]);
    if (renameRes.code !== 0 || !renameRes.stdout.trim()) {
      throw new LaneError(
        "error",
        `Failed to quarantine worktree '${worktree}': ${renameRes.stderr.trim() || `exit ${renameRes.code}`}`,
      );
    }

    let renameInfo;
    try {
      renameInfo = JSON.parse(renameRes.stdout);
    } catch {
      throw new LaneError("error", `Failed to parse quarantine rename output for '${worktree}'`);
    }

    if (renameInfo.status === "missing") {
      return null;
    }
    if (renameInfo.status === "identity_changed") {
      throw new LaneError(
        "error",
        `Worktree directory identity changed for '${worktree}' before quarantine rename`,
      );
    }
    if (renameInfo.status === "invalid") {
      throw new LaneError(
        "error",
        `Refusing to quarantine worktree '${worktree}': ${renameInfo.reason || "invalid target"}`,
      );
    }
    if (renameInfo.status === "renamed" && typeof renameInfo.trashPath === "string") {
      return {
        trashPath: renameInfo.trashPath,
        device: typeof renameInfo.device === "number" ? renameInfo.device : null,
        inode: typeof renameInfo.inode === "number" ? renameInfo.inode : null,
      };
    }

    if (
      isWin &&
      attempt < WINDOWS_LOCK_RETRY_DELAYS_MS.length &&
      isWindowsTransientLockError(renameInfo.code, renameInfo.message)
    ) {
      await sleep(WINDOWS_LOCK_RETRY_DELAYS_MS[attempt]);
      continue;
    }

    throw new LaneError(
      "error",
      `Failed to quarantine worktree '${worktree}': ${renameInfo.message || "unknown error"}`,
    );
  }
}

/**
 * @param {Io} io
 * @param {{ trashPath: string, device: number | null, inode: number | null }} trash
 * @param {{ retryTimeoutMs?: number, initialDelayMs?: number, maxDelayMs?: number, maxDepth?: number }} [opts]
 * @returns {Promise<void>}
 */
async function deleteQuarantinedTrash(io, trash, opts = {}) {
  const isWin = io.os === "windows";
  const retryTimeoutMs = opts.retryTimeoutMs ?? DEFAULT_RETRY_TIMEOUT_MS;
  const initialDelayMs = opts.initialDelayMs ?? 50;
  const maxDelayMs = opts.maxDelayMs ?? 500;
  const maxDepth = opts.maxDepth ?? MAX_DELETE_DEPTH;

  const delRes = await execJs(io, DELETE_QUARANTINED_TREE_SCRIPT, [
    trash.trashPath,
    !isWin && trash.device !== null ? String(trash.device) : "",
    !isWin && trash.inode !== null ? String(trash.inode) : "",
    String(retryTimeoutMs),
    String(initialDelayMs),
    String(maxDelayMs),
    String(maxDepth),
  ]);

  if (delRes.code !== 0 || !delRes.stdout.trim()) {
    const snapshot = await remainingEntries(io, trash.trashPath);
    const detail = delRes.stderr.trim() || `exit ${delRes.code}`;
    throw new LaneError(
      "error",
      `Failed to delete quarantined worktree '${trash.trashPath}': ${detail}${snapshot ? `\nRemaining entries:\n${snapshot}` : ""}`,
    );
  }

  let delInfo;
  try {
    delInfo = JSON.parse(delRes.stdout);
  } catch {
    throw new LaneError("error", `Failed to parse quarantined deletion output for '${trash.trashPath}'`);
  }

  if (delInfo.status === "ok") {
    return;
  }
  if (delInfo.status === "identity_changed") {
    throw new LaneError(
      "error",
      `Worktree directory identity changed for '${trash.trashPath}' before quarantined tree deletion`,
    );
  }

  const snapshot = await remainingEntries(io, trash.trashPath);
  const reason = typeof delInfo.message === "string" && delInfo.message.length > 0
    ? delInfo.message
    : "unknown deletion error";
  throw new LaneError(
    "error",
    `Failed to delete quarantined worktree '${trash.trashPath}': ${reason}${snapshot ? `\nRemaining entries:\n${snapshot}` : ""}`,
  );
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
  const expected = opts.expected ?? null;

  const identity = await captureWorktreeIdentity(io, worktree, {
    repo: opts.repo ?? null,
    expectedCommonDir: expected?.commonDir ?? null,
    allowBrokenAdmin: true,
  });

  const effectiveRepo = identity.repo ?? opts.repo ?? null;
  const effectiveCommonDir = identity.commonDir ?? expected?.commonDir ?? null;

  await verifyExpectedIdentity(io, worktree, identity, expected);

  const trash = await quarantineWorktree(io, {
    worktree,
    identity,
    effectiveCommonDir,
    expectedAdminDir: expected?.adminDir ?? null,
  });

  let primaryError = null;
  try {
    if (effectiveRepo) {
      await pruneWorktrees(io, effectiveRepo);
    }
  } catch (err) {
    primaryError = err;
    throw err;
  } finally {
    if (trash) {
      if (primaryError !== null) {
        try {
          await deleteQuarantinedTrash(io, trash, opts);
        } catch {}
      } else {
        await deleteQuarantinedTrash(io, trash, opts);
      }
    }
  }

  return { repo: effectiveRepo };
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
    return filterTrustAgentEnv(launch.env);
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
    const laneWorktree =
      lane.host === "local" ? resolveLocalWorktreePath(context.cwd, lane.worktree) : lane.worktree;
    const rawIo = await context.ioFor(lane.host, lane.mux);
    const io =
      lane.host === "local"
        ? withSafeExecCwd(rawIo, pickSafeLocalCwd(context, null, laneWorktree))
        : rawIo;
    const dir = await probeGitDir(io, laneWorktree);
    if (dir !== null) {
      await writeLane(io, laneWorktree === lane.worktree ? plan.nextLane : { ...plan.nextLane, worktree: laneWorktree });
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
 * @param {Io} io
 * @param {string} repo
 * @param {string} worktree
 * @param {string | null} adminDir
 * @returns {Promise<void>}
 */
async function removeWorktreeUnchecked(io, repo, worktree, adminDir) {
  if (io.os !== "windows") {
    await worktreeRemove(io, repo, { path: worktree, force: false });
    return;
  }

  const initialStat = await statDirIdentity(io, worktree);
  const expectedDev = initialStat.dev;
  const expectedIno = initialStat.ino;

  let partialCleanup = false;
  let needsProbe = false;
  let lastErr = null;

  for (let attempt = 0; ; attempt++) {
    if (!partialCleanup && !needsProbe) {
      try {
        await worktreeRemove(io, repo, { path: worktree, force: false });
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!isWindowsTransientLockError("", message)) {
          throw err;
        }
        lastErr = err;
      }
    }

    const cleanupRes = await execJs(io, CLEANUP_EMPTY_PARTIAL_WORKTREE_SCRIPT, [
      worktree,
      expectedDev,
      expectedIno,
    ]);
    if (cleanupRes.code === 0 && cleanupRes.stdout.trim()) {
      let info = null;
      try {
        info = JSON.parse(cleanupRes.stdout);
      } catch {}
      if (info) {
        if (info.status === "missing" || info.status === "removed") {
          partialCleanup = true;
          needsProbe = false;
          await pruneWorktrees(io, repo);
          if (!adminDir) return;
          const adminStat = await statDirIdentity(io, adminDir);
          if (!adminStat.exists) return;
          if (attempt >= WINDOWS_LOCK_RETRY_DELAYS_MS.length) {
            throw lastErr ?? new LaneError(
              "error",
              `Failed to remove worktree admin directory '${adminDir}'`,
            );
          }
          await sleep(WINDOWS_LOCK_RETRY_DELAYS_MS[attempt]);
          continue;
        }
        if (info.status === "still_worktree") {
          const retryRemoveNow = needsProbe;
          partialCleanup = false;
          needsProbe = false;
          if (retryRemoveNow) {
            try {
              await worktreeRemove(io, repo, { path: worktree, force: false });
              return;
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              if (!isWindowsTransientLockError("", message)) {
                throw err;
              }
              lastErr = err;
              needsProbe = true;
            }
          }
        }
        if (info.status === "identity_changed") {
          throw new LaneError(
            "error",
            `Worktree directory identity changed for '${worktree}' after partial removal`,
          );
        }
        if (info.status === "not_empty") {
          throw lastErr ?? new LaneError(
            "error",
            `Refusing to remove non-empty directory '${worktree}' after partial removal`,
          );
        }
        if (info.status === "error") {
          if (!isWindowsTransientLockError(info.code, info.message)) {
            throw new LaneError(
              "error",
              `Failed to remove '${worktree}': ${info.code ? `${info.code}: ` : ""}${info.message}`,
            );
          }
          if (info.stage === "rmdir") {
            partialCleanup = true;
            needsProbe = false;
          } else {
            needsProbe = true;
          }
        }
      }
    } else {
      needsProbe = true;
    }

    if (attempt >= WINDOWS_LOCK_RETRY_DELAYS_MS.length) {
      throw lastErr;
    }
    await sleep(WINDOWS_LOCK_RETRY_DELAYS_MS[attempt]);
  }
}

/**
 * Shared destructive finisher run by both `removeLane` (sync path) and `runDeferredTeardown` (`_teardown`).
 * Validates worktree identity, then checks host tips before and after closing sessions.
 * Cleanup runs in Workrex order:
 * 1. `forgetTrust`
 * 2. Worktree removal (`checked` unlock + rename aside + `pruneWorktrees`, or `unchecked` `worktreeRemove` / `pruneWorktrees`)
 * 3. Branch deletion (`branchDeleteAtTip` for a judged host branch)
 * 4. Pointer removal (`removePointer`)
 * 5. Quarantined trash deletion (`checked` only)
 *
 * @param {Context} context
 * @param {Io} io
 * @param {{
 *   worktree: string,
 *   repo: string | null,
 *   host: string,
 *   branch: string | null,
 *   base?: string | null,
 *   mainBranch?: string | null,
 *   allowUnmerged?: boolean,
 *   keepBranch: boolean,
 *   checked: boolean,
 *   squashMerged: boolean,
 *   mergedPrHead?: string | null,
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
 *   closeSessions?: () => Promise<void>,
 *   trashDeleteOpts?: {
 *     retryTimeoutMs?: number,
 *     initialDelayMs?: number,
 *     maxDelayMs?: number,
 *     maxDepth?: number,
 *   },
 * }} plan
 * @returns {Promise<void>}
 */
export async function finishDestructiveTeardown(context, io, plan) {
  const isRemote = plan.host !== "local";
  const worktree = isRemote
    ? normalizeGitPath(plan.worktree)
    : resolveLocalWorktreePath(context.cwd, plan.worktree);
  const expected = plan.expectedIdentity ?? null;

  const execIo = isRemote
    ? io
    : withSafeExecCwd(io, pickSafeLocalCwd(context, plan.repo ?? null, worktree));

  const identity = await captureWorktreeIdentity(execIo, worktree, {
    repo: plan.repo ?? null,
    expectedCommonDir: expected?.commonDir ?? null,
    allowBrokenAdmin: Boolean(plan.checked),
  });

  await verifyExpectedIdentity(execIo, worktree, identity, expected);

  let effectiveRepo = identity.repo ?? plan.repo ?? null;
  if (!isRemote && !identity.exists && !effectiveRepo) {
    effectiveRepo = await inferMissingLocalRepo(
      context,
      execIo,
      worktree,
      plan.pointerKey?.project ?? null,
    );
  }
  const effectiveCommonDir = identity.commonDir ?? expected?.commonDir ?? null;

  const shouldDeleteBranch = isRemote
    ? !plan.keepBranch || plan.broughtHome || plan.isHomecomingCleanupOnly
    : !plan.keepBranch;

  if (!isRemote && !identity.exists && shouldDeleteBranch && plan.branch && !effectiveRepo && plan.pointerKey) {
    const pointers = await listPointers(context);
    const hasPointer = pointers.some(
      (p) =>
        p.project === plan.pointerKey.project &&
        p.handle === plan.pointerKey.handle &&
        p.host === plan.pointerKey.host,
    );
    if (hasPointer) {
      throw new LaneError(
        "error",
        `Cannot determine the repository for missing worktree '${worktree}' to prune or delete branch '${plan.branch}'; run from inside its repository or pass --keep-branch`,
      );
    }
  }

  const finalIo =
    !isRemote && effectiveRepo
      ? withSafeExecCwd(io, pickSafeLocalCwd(context, effectiveRepo, worktree))
      : execIo;

  const branch = shouldDeleteBranch ? plan.branch : null;
  const verifyHostTips = isRemote && !plan.allowUnmerged;
  const ref = isRemote && branch && effectiveRepo ? await hostBranchTip(finalIo, effectiveRepo, branch) : null;
  const branchTip = ref?.state === "found" ? ref.tip : null;
  let headTip = null;
  if (verifyHostTips) {
    if (branch && (!ref || ref.state === "unknown")) {
      throw new LaneError("error", `Keeping '${worktree}': could not inspect branch '${branch}'`);
    }
    if (identity.exists) {
      headTip = await hostWorktreeHead(finalIo, worktree);
      if (!headTip) throw new LaneError("error", `Keeping '${worktree}': could not inspect HEAD`);
    }

    const comparison = { base: plan.base, mainBranch: plan.mainBranch };
    if (
      branchTip && effectiveRepo && branchTip !== plan.mergedPrHead &&
      !(await isHostLaneMerged(finalIo, effectiveRepo, { ...comparison, tip: branchTip }))
    ) {
      throw new LaneError("error", `Keeping '${worktree}': branch '${branch}' is not merged into a freshly fetched origin branch`);
    }
    if (headTip && headTip !== branchTip && !(await isHostLaneMerged(finalIo, worktree, { ...comparison, tip: headTip }))) {
      throw new LaneError("error", `Keeping '${worktree}': HEAD is not merged into a freshly fetched origin branch`);
    }
  }

  await plan.closeSessions?.();

  if (verifyHostTips) {
    const freshRef = branch && effectiveRepo ? await hostBranchTip(finalIo, effectiveRepo, branch) : null;
    const freshHead = identity.exists ? await hostWorktreeHead(finalIo, worktree) : null;
    const branchMoved = freshRef?.state !== ref?.state || (freshRef?.state === "found" && freshRef.tip !== branchTip);
    if (branchMoved || freshHead !== headTip) {
      const moved = branchMoved ? `branch '${branch}'` : "worktree HEAD";
      throw new LaneError("error", `Keeping '${worktree}': ${moved} moved during the check. Its sessions are already closed.`);
    }
  }

  const agentEnv = filterTrustAgentEnv(plan.agentEnv);
  const trustEnv = isRemote ? { ...agentEnv } : localTrustEnv(context, finalIo, agentEnv);
  await forgetTrust(finalIo, { worktree, env: trustEnv });

  /** @type {{ trashPath: string, device: number | null, inode: number | null } | null} */
  let quarantinedTrash = null;
  let primaryError = null;

  try {
    if (plan.checked) {
      quarantinedTrash = await quarantineWorktree(finalIo, {
        worktree,
        identity,
        effectiveCommonDir,
        expectedAdminDir: expected?.adminDir ?? null,
      });
      if (effectiveRepo) {
        await pruneWorktrees(finalIo, effectiveRepo);
      }
    } else if (!identity.exists) {
      if (effectiveRepo) {
        await pruneWorktrees(finalIo, effectiveRepo);
      }
    } else {
      if (!effectiveRepo) {
        effectiveRepo = await mainWorktreeRoot(finalIo, worktree);
      }
      await removeWorktreeUnchecked(finalIo, effectiveRepo, worktree, identity.adminDir);
    }

    if (branch && effectiveRepo) {
      if (verifyHostTips) {
        if (branchTip) await branchDeleteAtTip(finalIo, effectiveRepo, branch, branchTip);
      } else if (isRemote ? ref?.state !== "missing" : await localBranchExists(finalIo, effectiveRepo, branch)) {
        await branchDelete(finalIo, effectiveRepo, {
          branch,
          force: isRemote || plan.checked || plan.squashMerged === true,
        });
      }
    }

    if (plan.pointerKey) {
      await removePointer(context, plan.pointerKey);
    }
  } catch (err) {
    primaryError = err;
    throw err;
  } finally {
    if (quarantinedTrash) {
      if (primaryError !== null) {
        try {
          await deleteQuarantinedTrash(finalIo, quarantinedTrash, plan.trashDeleteOpts);
        } catch {}
      } else {
        await deleteQuarantinedTrash(finalIo, quarantinedTrash, plan.trashDeleteOpts);
      }
    }
  }
}

/**
 * @param {Io} io
 * @param {string} candidateRepo
 * @param {string} worktree
 * @param {string | null} wtReal
 * @returns {Promise<string | null>}
 */
async function matchRepoOwningWorktree(io, candidateRepo, worktree, wtReal) {
  const dir = await probeGitDir(io, candidateRepo);
  if (dir === null) return null;
  try {
    const repoRoot = await mainWorktreeRoot(io, candidateRepo);
    const isWin = io.os === "windows";
    const list = await worktreeList(io, repoRoot);
    if (
      list.some(
        (entry) =>
          sameNormalizedPath(entry.path, worktree, isWin) ||
          (wtReal && sameNormalizedPath(entry.path, wtReal, isWin)),
      )
    ) {
      return repoRoot;
    }
  } catch {}
  return null;
}

/**
 * Infer the owning repository for an already-missing local worktree without ever
 * falling back to an unrelated repository or sibling clone.
 *
 * @param {Context} context
 * @param {Io} io
 * @param {string} worktree
 * @param {string | null} laneProject
 * @returns {Promise<string | null>}
 */
async function inferMissingLocalRepo(context, io, worktree, laneProject) {
  const isWin = io.os === "windows";
  const [wtReal] = await resolveRealPaths(io, [worktree]);

  if (existsSync(context.cwd)) {
    const matchedCwd = await matchRepoOwningWorktree(io, context.cwd, worktree, wtReal);
    if (matchedCwd) return matchedCwd;
  }

  /** @type {string | null} */
  let siblingRepo = null;
  const parentDir = pathDirName(worktree);
  const parentName = pathBaseName(parentDir);
  if (parentName.endsWith("__worktrees") && parentName.length > "__worktrees".length) {
    const repoName = parentName.slice(0, -"__worktrees".length);
    const grandParent = pathDirName(parentDir);
    siblingRepo =
      grandParent === "/" || /^[A-Za-z]:\/$/.test(grandParent)
        ? `${grandParent}${repoName}`
        : `${grandParent}/${repoName}`;
    const matchedSibling = await matchRepoOwningWorktree(io, siblingRepo, worktree, wtReal);
    if (matchedSibling) return matchedSibling;
  }

  if (laneProject && existsSync(context.cwd)) {
    const cwdGitDir = await probeGitDir(io, context.cwd);
    if (cwdGitDir !== null) {
      try {
        const cwdRepo = await mainWorktreeRoot(io, context.cwd);
        const cwdProject = await projectOf(io, cwdRepo);
        if (cwdProject === laneProject) {
          if (!siblingRepo) {
            return cwdRepo;
          }
          const [siblingReal, cwdReal] = await resolveRealPaths(io, [siblingRepo, cwdRepo]);
          if (sameNormalizedPath(siblingReal, cwdReal, isWin)) {
            return cwdRepo;
          }
        }
      } catch {}
    }
  }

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
    return existsSync(context.cwd) ? context.cwd : tmpdir();
  }
  return pickSafeLocalCwd(context, repo, worktree);
}

/** @type {readonly Lane["mux"][]} */
const REMOTE_MUX_ORDER = ["rex", "tuios", "herdr"];

/** @type {ReadonlySet<string>} */
const REMOTE_MUX_SET = new Set(REMOTE_MUX_ORDER);

/**
 * @param {Config["hosts"][string] | null | undefined} entry
 * @returns {Lane["mux"][]}
 */
function configuredRemoteMuxes(entry) {
  /** @type {Lane["mux"][]} */
  const muxes = [];
  if (entry) {
    for (const id of REMOTE_MUX_ORDER) {
      if (entry[id]) muxes.push(id);
    }
  }
  return muxes.length > 0 ? muxes : ["rex"];
}

/**
 * @param {Config} config
 * @param {string} host
 * @returns {Lane["mux"]}
 */
function inferRemoteMux(config, host) {
  return configuredRemoteMuxes(config?.hosts?.[host])[0];
}

/**
 * @param {unknown} raw
 * @returns {Lane["mux"] | null}
 */
function optionalMux(raw) {
  return typeof raw === "string" && raw.length > 0 ? /** @type {Lane["mux"]} */ (raw) : null;
}

/**
 * Tear down a lane or worktree: session, hooks, trust, worktree, branch, and pointer.
 *
 * @param {Context} context
 * @param {Target & { mux?: Lane["mux"] | null }} target
 * @param {RemoveOpts & { mux?: Lane["mux"] | null }} opts
 * @returns {Promise<void>}
 */
export async function removeLane(context, target, opts) {
  if (!target || typeof target.worktree !== "string" || target.worktree.length === 0) {
    throw new LaneError("error", "removeLane requires a target with a worktree path");
  }

  const lane = target.lane ?? null;
  const host = target.host ?? lane?.host ?? "local";
  const isRemote = host !== "local";
  const worktree = isRemote
    ? normalizeGitPath(target.worktree)
    : resolveLocalWorktreePath(context.cwd, target.worktree);
  const handle = lane?.handle || pathBaseName(worktree) || worktree;
  let branch = target.branch ?? lane?.branch ?? null;
  const config = await context.config();
  const explicitMux = optionalMux(opts?.mux) ?? optionalMux(target?.mux);
  /** @type {Lane["mux"] | null} */
  let mux = lane?.mux ?? null;
  const mainBranch = opts.mainBranch === undefined ? config.main_branch : opts.mainBranch;
  const homecomingStage = lane?.homecoming?.stage ?? null;
  const isHomecomingCleanupOnly =
    isRemote && (homecomingStage === "merged" || homecomingStage === "pulled");

  /** @type {LaneDriver | null} */
  let driver = null;
  /** @type {Io} */
  let io;

  if (isRemote) {
    if (explicitMux !== null && !REMOTE_MUX_SET.has(explicitMux)) {
      if (explicitMux === "tmux") {
        throw new LaneError(
          "error",
          `tmux hosts local lanes only and cannot remove a worktree on "${host}"; valid remote multiplexers are ${REMOTE_MUX_ORDER.join(", ")}`,
        );
      }
      throw new LaneError(
        "error",
        `unknown multiplexer "${explicitMux}"; valid remote multiplexers are ${REMOTE_MUX_ORDER.join(", ")}`,
      );
    }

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

    const fixedMux = mux ?? explicitMux;
    const candidateMuxes = fixedMux ? [fixedMux] : configuredRemoteMuxes(hostEntry);

    let reachable = false;
    let anyConfigured = false;
    let configReason = "";
    let reachReason = "host unreachable";

    for (const candidateMux of candidateMuxes) {
      /** @type {string | null} */
      let muxHost = null;
      try {
        muxHost = await context.hostName(host, candidateMux);
      } catch (err) {
        configReason = err instanceof Error ? err.message : String(err);
        continue;
      }

      if (typeof muxHost !== "string" || muxHost.trim().length === 0) {
        configReason = `host "${host}" has no "${candidateMux}" name configured`;
        continue;
      }

      anyConfigured = true;
      try {
        const candidateDriver = await context.driverFor(candidateMux);
        if (await candidateDriver.available(muxHost)) {
          mux = candidateMux;
          driver = candidateDriver;
          reachable = true;
          break;
        }
        reachReason = "host unreachable";
      } catch (err) {
        reachReason = err instanceof Error ? err.message : String(err);
      }
    }

    if (!reachable) {
      if (!anyConfigured) {
        await handleRemoteUnavailable(
          configReason,
          `Cannot remove '${handle}'; pass --force to forget it locally: ${configReason}`,
        );
        return;
      }
      await handleRemoteUnavailable(
        reachReason,
        `Cannot reach '${host}' to remove '${handle}'; nothing was removed (pass --force to forget it locally)`,
      );
      return;
    }

    io = await context.ioFor(host, /** @type {Lane["mux"]} */ (mux));
  } else {
    io = withSafeExecCwd(context.local, pickSafeLocalCwd(context, null, worktree));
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
    } else if (hostEntry && !lane && opts.checked && !opts.hooks && !opts.keepBranch) {
      io = compactRollbackIo(io);
      repo = clonePath(hostEntry, await projectOf(context.local, context.cwd));
      const args = [hostEntry.projects, repo, worktree, branch ?? ""];
      const inspect = await execJs(io, REMOTE_ROLLBACK_INSPECT_SCRIPT, args);
      if (inspect.code !== 0) {
        throw new LaneError("error", `Refusing to roll back '${worktree}': ${inspect.stderr.trim()}`);
      }
      const identity = JSON.parse(inspect.stdout);
      if (identity.kind !== "broken") {
        const env = resolveTrustAgentEnv(config, config.agent, context.env);
        await forgetTrust(io, { worktree, env });
        if (identity.kind === "missing") return;
        const removeScript = io.os === "windows" ? REMOTE_ROLLBACK_WIN_REMOVE_SCRIPT : REMOTE_ROLLBACK_POSIX_REMOVE_SCRIPT;
        const removeArgs = io.os === "windows"
          ? [...args, identity.token, WINDOWS_LOCK_RETRY_DELAYS_MS.join(",")]
          : [...args, identity.token];
        const removal = await execJs(io, removeScript, removeArgs);
        if (removal.code !== 0) {
          throw new LaneError("error", `Failed to roll back '${worktree}': ${removal.stderr.trim()}`);
        }
        return;
      }
    }
  }

  const identity = await captureWorktreeIdentity(io, worktree, {
    repo,
    allowBrokenAdmin: true,
  });
  if (!repo && identity.repo) {
    repo = identity.repo;
  }
  if (!repo && !isRemote && !identity.exists) {
    repo = await inferMissingLocalRepo(context, io, worktree, lane?.project ?? null);
  }
  if (!isRemote && repo) {
    io = withSafeExecCwd(context.local, pickSafeLocalCwd(context, repo, worktree));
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
    const localGitDir = await probeGitDir(context.local, context.cwd);
    if (localGitDir === null) {
      throw new LaneError(
        "error",
        `Cannot keep branch for remote workspace '${handle}': run from inside the project's local repository`,
      );
    }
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
  const allowUnmerged = opts.allowUnmerged ?? opts.checked;
  const verifyHostTips = isRemote && !allowUnmerged;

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
      if (!verifyHostTips && ref !== currentRef) {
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

    if (!verifyHostTips && laneChanged) {
      const laneWorktree = isRemote ? lane.worktree : resolveLocalWorktreePath(context.cwd, lane.worktree);
      const dir = await probeGitDir(io, laneWorktree);
      if (dir !== null) {
        await writeLane(
          io,
          laneWorktree === lane.worktree ? remainingLane : { ...remainingLane, worktree: laneWorktree },
        );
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
      otherSessions: verifyHostTips ? candidateWindows.filter(ref => ref !== currentRef) : [],
      defaultSession: lane.mode === "session" ? config?.layout?.defaultSession ?? null : null,
      branch,
      base: isRemote ? opts.base ?? lane.base : null,
      mainBranch: isRemote ? mainBranch : null,
      allowUnmerged: isRemote && allowUnmerged,
      keepBranch: effectiveKeepBranch,
      checked: Boolean(opts.checked),
      squashMerged: Boolean(opts.squashMerged),
      mergedPrHead: opts.mergedPrHead,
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

  const closeSessions = lane && candidateWindows.length > 0
    ? () => closeSession(context, lane, { which: "all" })
    : undefined;
  if (!verifyHostTips) await closeSessions?.();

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
    base: opts.base ?? lane?.base,
    mainBranch,
    allowUnmerged,
    keepBranch: Boolean(opts.keepBranch),
    checked: Boolean(opts.checked),
    squashMerged: Boolean(opts.squashMerged),
    mergedPrHead: opts.mergedPrHead,
    broughtHome,
    isHomecomingCleanupOnly,
    closeSessions: verifyHostTips ? closeSessions : undefined,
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
  const verifyHostTips = isRemote && !spec.allowUnmerged;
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

  const closeSessions = async () => {
    if (!spec.session) return;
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

    for (const ref of spec.otherSessions ?? []) await closeDriverSession(driver, ref);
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
  };
  if (!verifyHostTips) await closeSessions();

  const deferredWorktree = isRemote
    ? normalizeGitPath(spec.worktree)
    : resolveLocalWorktreePath(context.cwd, spec.worktree);
  const io = isRemote
    ? await context.ioFor(host, /** @type {Lane["mux"]} */ (mux))
    : withSafeExecCwd(context.local, pickSafeLocalCwd(context, spec.repo ?? null, deferredWorktree));

  let repo = spec.repo ?? null;
  if (!repo && spec.commonDir) {
    try {
      repo = await mainWorktreeRoot(io, spec.commonDir);
    } catch {}
  }

  const handle = spec.handle || pathBaseName(deferredWorktree) || deferredWorktree;
  const pointerKey =
    spec.project && handle ? { project: spec.project, handle, host } : null;

  await finishDestructiveTeardown(context, io, {
    worktree: deferredWorktree,
    repo,
    host,
    branch: spec.branch ?? null,
    base: spec.base,
    mainBranch: spec.mainBranch,
    allowUnmerged: spec.allowUnmerged,
    keepBranch: Boolean(spec.keepBranch),
    checked: Boolean(spec.checked),
    squashMerged: Boolean(spec.squashMerged),
    mergedPrHead: spec.mergedPrHead,
    broughtHome: false,
    isHomecomingCleanupOnly: false,
    closeSessions: verifyHostTips ? closeSessions : undefined,
    pointerKey,
    agentEnv: filterTrustAgentEnv(spec.agentEnv),
    expectedIdentity: {
      device: spec.device ?? null,
      inode: spec.inode ?? null,
      adminDir: spec.adminDir ?? null,
      commonDir: spec.commonDir ?? null,
    },
  });
}
