import { createHash } from "node:crypto";
import { LaneError } from "./errors.mjs";
import { syncFiles } from "./files.mjs";
import {
  branchDelete,
  bringHome,
  dropRemoteBranch,
  gitCommonDir,
  gitDir,
  inspectPath,
  isClean,
  mainWorktreeRoot,
  normalizeGitPath,
  pruneWorktrees,
  resolveGitRelative,
  worktreeAdd,
  worktreeList,
  worktreeRemove,
} from "./git.mjs";
import { runHooks } from "./hooks.mjs";
import { readLane, worktreePath, writeLane } from "./lanes.mjs";

/**
 * @typedef {import("./git.mjs").WorktreeEntry} WorktreeEntry
 * @typedef {import("./types.mjs").Context} Context
 * @typedef {import("./types.mjs").Io} Io
 * @typedef {import("./types.mjs").Lane} Lane
 * @typedef {import("./types.mjs").Landing} Landing
 * @typedef {NonNullable<Lane["homecoming"]>} HomecomingRecord
 */

const VALID_STAGES = new Set(["hydrating", "conflicted", "merged", "pulled"]);

const GIT_ENV = Object.freeze({ GIT_TERMINAL_PROMPT: "0" });

const REPO_IDENTITY_ERROR = "Worktree repository identity does not match the expected repository";

const RM_RF_SCRIPT =
  'const fs=require("node:fs");fs.rmSync(process.argv[1],{recursive:true,force:true});';

const UNLINK_FILE_SCRIPT =
  'const fs=require("node:fs");try{fs.unlinkSync(process.argv[1]);}catch(e){if(!e||e.code!=="ENOENT")throw e;}';

const CANONICAL_PATH_SCRIPT =
  'const fs=require("node:fs"),path=require("node:path");let cur=path.resolve(process.argv[1]);const tail=[];while(true){try{cur=fs.realpathSync(cur);break;}catch{const parent=path.dirname(cur);if(parent===cur)break;tail.unshift(path.basename(cur));cur=parent;}}process.stdout.write(tail.length?path.join(cur,...tail):cur);';

const LSTAT_KIND_SCRIPT =
  'const fs=require("node:fs");try{const s=fs.lstatSync(process.argv[1]);if(s.isSymbolicLink())process.stdout.write("symlink");else if(s.isDirectory())process.stdout.write("dir");else process.stdout.write("file");}catch(e){if(e&&(e.code==="ENOENT"||e.code==="ENOTDIR")){process.stdout.write("missing");process.exit(0);}process.stderr.write(String(e&&e.message||e));process.exit(1);}';

const CANONICAL_PARENT_PATH_SCRIPT =
  'const fs=require("node:fs"),path=require("node:path");const resolved=path.resolve(process.argv[1]);const parent0=path.dirname(resolved);if(parent0===resolved){process.stdout.write(resolved);process.exit(0);}let cur=parent0;const tail=[];while(true){try{cur=fs.realpathSync(cur);break;}catch{const p=path.dirname(cur);if(p===cur)break;tail.unshift(path.basename(cur));cur=p;}}const canonParent=tail.length?path.join(cur,...tail):cur;process.stdout.write(path.join(canonParent,path.basename(resolved)));';

const UNLOCK_BY_SCAN_SCRIPT =
  'const fs=require("node:fs"),path=require("node:path");const wtDir=process.argv[1],target=process.argv[2];let entries=[];try{entries=fs.readdirSync(wtDir);}catch{process.exit(0);}for(const name of entries){const dir=path.join(wtDir,name);try{const raw=fs.readFileSync(path.join(dir,"gitdir"),"utf8").trim();const wtRoot=path.dirname(path.resolve(dir,raw)).replaceAll("\\\\","/");if(wtRoot===target){try{fs.unlinkSync(path.join(dir,"locked"));}catch{}}}catch{}}';

const WRITE_RECEIPT_SCRIPT =
  'const fs=require("node:fs"),path=require("node:path"),crypto=require("node:crypto");const target=process.argv[1],body=process.argv[2];const dir=path.dirname(target);fs.mkdirSync(dir,{recursive:true});const tmp=path.join(dir,`.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);try{fs.writeFileSync(tmp,body,"utf8");fs.renameSync(tmp,target);}catch(e){try{fs.unlinkSync(tmp);}catch{}throw e;}';

const DELETE_RECEIPT_SCRIPT =
  'const fs=require("node:fs"),path=require("node:path");const target=process.argv[1];try{fs.unlinkSync(target);}catch(e){if(!e||e.code!=="ENOENT")throw e;}try{fs.rmdirSync(path.dirname(target));}catch(e){if(!e||(e.code!=="ENOENT"&&e.code!=="ENOTEMPTY"&&e.code!=="EEXIST"))throw e;}';

/**
 * @param {string} base
 * @param {string} child
 * @returns {string}
 */
function joinNormalized(base, child) {
  const normBase = normalizeGitPath(base);
  const normChild = normalizeGitPath(child).replace(/^\/+/, "");
  if (!normBase) return normChild;
  if (!normChild) return normBase;
  if (normBase === "/" || /^[A-Za-z]:\/$/.test(normBase)) {
    return `${normBase}${normChild}`;
  }
  return `${normBase}/${normChild}`;
}

/**
 * @param {unknown} err
 * @returns {string}
 */
function errorDetail(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * @param {Lane} lane
 */
function validateLane(lane) {
  if (!lane || typeof lane !== "object") {
    throw new LaneError("error", "Invalid lane: expected an object");
  }
  for (const field of ["handle", "host", "mux", "worktree", "branch"]) {
    const val = /** @type {Record<string, unknown>} */ (lane)[field];
    if (!isNonEmptyString(val)) {
      throw new LaneError("error", `Invalid lane: missing required field '${field}'`);
    }
  }
  if (lane.host === "local") {
    throw new LaneError("error", `'${lane.handle}' is already a local lane`);
  }
  if (lane.homecoming != null) {
    if (typeof lane.homecoming !== "object") {
      throw new LaneError("error", "Invalid homecoming record: expected an object");
    }
    if (!VALID_STAGES.has(lane.homecoming.stage)) {
      throw new LaneError(
        "error",
        `Unknown homecoming stage: ${String(lane.homecoming.stage)}`,
      );
    }
    if (!isNonEmptyString(lane.homecoming.local)) {
      throw new LaneError("error", "Invalid homecoming record: missing 'local' path");
    }
  }
}

/**
 * @param {{ hooks: boolean }} opts
 * @returns {{ hooks: boolean }}
 */
function validateHydrateOpts(opts) {
  if (!opts || typeof opts !== "object") {
    throw new LaneError("error", "hydrateLane requires an options object");
  }
  return { hooks: opts.hooks === true };
}

/**
 * @param {{ kind: "merge" | "pull", hooks: boolean, land: Landing }} opts
 * @returns {{ kind: "merge" | "pull", hooks: boolean, land: Landing }}
 */
function validateComeHomeOpts(opts) {
  if (!opts || typeof opts !== "object") {
    throw new LaneError("error", "comeHome requires an options object");
  }
  if (opts.kind !== "merge" && opts.kind !== "pull") {
    throw new LaneError("error", `Invalid homecoming kind: ${String(opts.kind)}`);
  }
  if (typeof opts.land !== "function") {
    throw new LaneError("error", "comeHome requires a 'land' callback function");
  }
  return { kind: opts.kind, hooks: opts.hooks === true, land: opts.land };
}

/**
 * @param {Lane} lane
 * @param {"merge" | "pull"} kind
 * @param {boolean} copyPresent
 * @returns {
 *   | { action: "startFresh" }
 *   | { action: "discardAndStart" }
 *   | { action: "resumeConflicted" }
 *   | { action: "alreadyLanded" }
 *   | { action: "refuse", message: string }
 * }
 */
function planResume(lane, kind, copyPresent) {
  const record = lane.homecoming;
  if (record == null) {
    return { action: "startFresh" };
  }
  switch (record.stage) {
    case "hydrating":
      return { action: "discardAndStart" };
    case "conflicted":
      if (!copyPresent) {
        return { action: "discardAndStart" };
      }
      if (kind === "merge") {
        return { action: "resumeConflicted" };
      }
      return {
        action: "refuse",
        message: `'${lane.handle}' has a merge in progress in ${record.local}; finish it with \`lane merge ${lane.handle}\``,
      };
    case "merged":
      if (kind === "merge") {
        return { action: "alreadyLanded" };
      }
      return {
        action: "refuse",
        message: `'${lane.handle}' is already merged; \`lane merge ${lane.handle}\` finishes removing its remote workspace`,
      };
    case "pulled":
      if (kind === "pull") {
        return { action: "alreadyLanded" };
      }
      return {
        action: "refuse",
        message: `'${lane.handle}' was pulled to ${record.local}; merge that worktree instead`,
      };
    default:
      throw new LaneError("error", `Unknown homecoming stage: ${String(record.stage)}`);
  }
}

/**
 * @param {Io} io
 * @param {string} copyPath
 * @returns {Promise<boolean>}
 */
async function copyExists(io, copyPath) {
  if (!isNonEmptyString(copyPath)) return false;
  try {
    return (await inspectPath(io, joinNormalized(copyPath, ".git"))) !== "missing";
  } catch (err) {
    if (/ENOTDIR|ELOOP/i.test(errorDetail(err))) return false;
    throw err;
  }
}

/**
 * @param {Io} io
 * @param {string} targetPath
 * @returns {Promise<string>}
 */
async function canonicalPath(io, targetPath) {
  const res = await io.exec(["node", "-e", CANONICAL_PATH_SCRIPT, "--", targetPath]);
  if (res.code !== 0) {
    return normalizeGitPath(targetPath);
  }
  return normalizeGitPath(res.stdout.trim() || targetPath);
}

/**
 * @param {Io} io
 * @param {string} targetPath
 * @returns {Promise<"symlink" | "dir" | "file" | "missing">}
 */
async function lstatKind(io, targetPath) {
  const normalized = normalizeGitPath(targetPath);
  const res = await io.exec(["node", "-e", LSTAT_KIND_SCRIPT, "--", normalized]);
  if (res.code !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`;
    throw new LaneError("error", `Failed to inspect '${targetPath}': ${detail}`);
  }
  return /** @type {"symlink" | "dir" | "file" | "missing"} */ (res.stdout.trim());
}

/**
 * @param {Io} io
 * @param {string} targetPath
 * @returns {Promise<string>}
 */
async function canonicalParentPath(io, targetPath) {
  const normalized = normalizeGitPath(targetPath);
  const res = await io.exec(["node", "-e", CANONICAL_PARENT_PATH_SCRIPT, "--", normalized]);
  if (res.code !== 0) {
    return normalized;
  }
  return normalizeGitPath(res.stdout.trim() || normalized);
}

/**
 * @param {Io} localIo
 * @param {string} mainRoot
 * @param {string} copyPath
 * @returns {Promise<
 *   | { kind: "foreign", reason: string }
 *   | { kind: "absent", mainCommon: string, registered: WorktreeEntry | null }
 *   | { kind: "owned", mainCommon: string, registered: WorktreeEntry | null, adminDir: string }
 * >}
 */
async function inspectCopyIdentity(localIo, mainRoot, copyPath) {
  const mainCommon = await canonicalPath(localIo, await gitCommonDir(localIo, mainRoot));
  const expectedPrefix = `${joinNormalized(mainCommon, "worktrees")}/`;

  const leafKind = await lstatKind(localIo, copyPath);
  if (leafKind === "symlink") {
    return { kind: "foreign", reason: REPO_IDENTITY_ERROR };
  }

  const normCopy = normalizeGitPath(copyPath);
  const parentCanonCopy = await canonicalParentPath(localIo, copyPath);
  const parentCanonMain = await canonicalParentPath(localIo, mainRoot);
  if (parentCanonCopy === parentCanonMain) {
    return { kind: "foreign", reason: REPO_IDENTITY_ERROR };
  }

  const worktrees = await worktreeList(localIo, mainRoot);
  /** @type {WorktreeEntry | null} */
  let registered = null;
  for (const wt of worktrees) {
    if (wt.isMain) continue;
    if (
      normalizeGitPath(wt.path) === normCopy ||
      (await canonicalParentPath(localIo, wt.path)) === parentCanonCopy
    ) {
      registered = wt;
      break;
    }
  }

  const present = leafKind === "dir" && (await copyExists(localIo, copyPath));
  if (!present) {
    return { kind: "absent", mainCommon, registered };
  }

  const dotGitPath = joinNormalized(copyPath, ".git");
  if ((await lstatKind(localIo, dotGitPath)) !== "file") {
    return { kind: "foreign", reason: REPO_IDENTITY_ERROR };
  }
  const dotGitContent = await localIo.read(dotGitPath);
  const match =
    typeof dotGitContent === "string" ? /^gitdir:\s*(.+)$/m.exec(dotGitContent) : null;
  if (!match) {
    return { kind: "foreign", reason: REPO_IDENTITY_ERROR };
  }
  const resolvedGitDir = await canonicalPath(
    localIo,
    resolveGitRelative(parentCanonCopy, match[1].trim()),
  );
  if (!resolvedGitDir.startsWith(expectedPrefix) || resolvedGitDir.length <= expectedPrefix.length) {
    return { kind: "foreign", reason: REPO_IDENTITY_ERROR };
  }

  const backRef = await localIo.read(joinNormalized(resolvedGitDir, "gitdir"));
  if (isNonEmptyString(backRef)) {
    const backDotGit = normalizeGitPath(resolveGitRelative(resolvedGitDir, backRef.trim()));
    const backWorktree = backDotGit.endsWith("/.git")
      ? backDotGit.slice(0, -"/.git".length) || "/"
      : backDotGit;
    if ((await canonicalParentPath(localIo, backWorktree)) !== parentCanonCopy) {
      return { kind: "foreign", reason: REPO_IDENTITY_ERROR };
    }
  }

  return { kind: "owned", mainCommon, registered, adminDir: resolvedGitDir };
}

/**
 * @param {Io} localIo
 * @param {string} mainRoot
 * @param {string} branch
 * @returns {Promise<string | null>}
 */
async function readOriginBranchSha(localIo, mainRoot, branch) {
  const res = await localIo.exec(
    ["git", "-C", mainRoot, "ls-remote", "--heads", "origin", `refs/heads/${branch}`],
    { env: GIT_ENV },
  );
  if (res.code !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`;
    throw new LaneError("error", `git ls-remote origin '${branch}': ${detail}`);
  }
  const targetRef = `refs/heads/${branch}`;
  for (const line of res.stdout.replaceAll("\r\n", "\n").split("\n")) {
    if (!line.trim()) continue;
    const [sha, fullRef] = line.split("\t");
    if (sha && fullRef?.trim() === targetRef) {
      return sha.trim();
    }
  }
  return null;
}

/**
 * @param {Io} localIo
 * @param {string} mainRoot
 * @param {string} branch
 * @param {string | null | undefined} expectedHead
 * @returns {Promise<"dropped" | "already_absent" | "moved">}
 */
async function dropOriginBranchAtHead(localIo, mainRoot, branch, expectedHead) {
  if (!isNonEmptyString(expectedHead)) {
    await dropRemoteBranch(localIo, mainRoot, branch);
    return "dropped";
  }
  const remoteSha = await readOriginBranchSha(localIo, mainRoot, branch);
  if (remoteSha === null) {
    return "already_absent";
  }
  if (remoteSha !== expectedHead) {
    return "moved";
  }
  const res = await localIo.exec(
    [
      "git",
      "-C",
      mainRoot,
      "push",
      "origin",
      `--force-with-lease=refs/heads/${branch}:${expectedHead}`,
      `:refs/heads/${branch}`,
    ],
    { env: GIT_ENV },
  );
  if (res.code === 0) {
    return "dropped";
  }
  const stderr = res.stderr || "";
  if (/remote ref does not exist/i.test(stderr)) {
    return "already_absent";
  }
  if (/stale info|failed to push some refs/i.test(stderr)) {
    const currentSha = await readOriginBranchSha(localIo, mainRoot, branch);
    if (currentSha === null) return "already_absent";
    if (currentSha !== expectedHead) return "moved";
  }
  const detail = res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`;
  throw new LaneError("error", `git push origin delete '${branch}': ${detail}`);
}

/**
 * @param {Lane} lane
 * @param {HomecomingRecord} record
 * @returns {Record<string, unknown>}
 */
function buildReceiptPayload(lane, record) {
  return {
    ...record,
    handle: lane.handle,
    branch: lane.branch,
    host: lane.host,
    worktree: lane.worktree,
  };
}

/**
 * @param {Io} hostIo
 * @param {string} worktree
 * @param {string} branch
 * @returns {Promise<string>}
 */
async function readHostBranchHead(hostIo, worktree, branch) {
  const res = await hostIo.exec(
    ["git", "-C", worktree, "rev-parse", "--verify", `refs/heads/${branch}`],
    { env: GIT_ENV },
  );
  if (res.code !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`;
    throw new LaneError("error", `git rev-parse refs/heads/${branch} in '${worktree}': ${detail}`);
  }
  const sha = res.stdout.trim();
  if (!sha) {
    throw new LaneError(
      "error",
      `git rev-parse refs/heads/${branch} in '${worktree}' returned empty output`,
    );
  }
  return sha;
}

/**
 * @param {Io} localIo
 * @param {string} mainRoot
 * @param {string} branch
 * @returns {Promise<string | null>}
 */
async function readLocalBranchSha(localIo, mainRoot, branch) {
  if (!branch) return null;
  const res = await localIo.exec(
    ["git", "-C", mainRoot, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
    { env: GIT_ENV },
  );
  if (res.code === 0) {
    const sha = res.stdout.trim();
    return sha.length > 0 ? sha : null;
  }
  if (res.code === 1 && !res.stdout.trim() && !/(?:^|[\r\n])\s*(?:fatal|error):/i.test(res.stderr)) {
    return null;
  }
  const detail = res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`;
  throw new LaneError("error", `git rev-parse refs/heads/${branch} in '${mainRoot}': ${detail}`);
}

/**
 * @param {Io} localIo
 * @param {string} mainRoot
 * @param {string} branch
 * @returns {Promise<boolean>}
 */
async function isBranchCheckedOutLocally(localIo, mainRoot, branch) {
  const worktrees = await worktreeList(localIo, mainRoot);
  const fullRef = `refs/heads/${branch}`;
  for (const wt of worktrees) {
    if (wt.bare) continue;
    if (wt.branch === branch) return true;
    if (wt.detached) {
      let wtGitDir;
      try {
        wtGitDir = await gitDir(localIo, wt.path);
      } catch {
        continue;
      }
      for (const rel of ["rebase-merge/head-name", "rebase-apply/head-name"]) {
        const headName = await localIo.read(joinNormalized(wtGitDir, rel));
        if (headName && headName.trim() === fullRef) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
function isPrePushBringHomeError(err) {
  const msg = errorDetail(err);
  return (
    msg.includes("has uncommitted or untracked changes") ||
    msg.includes("has an in-progress ") ||
    msg.includes("not requested branch") ||
    msg.includes("git ls-remote origin")
  );
}

/**
 * @param {Io} localIo
 * @param {string} mainRoot
 * @param {Lane} lane
 * @param {string} head
 * @returns {Promise<string>}
 */
async function receiptPathFor(localIo, mainRoot, lane, head) {
  const commonDir = await gitCommonDir(localIo, mainRoot);
  const digest = createHash("sha256")
    .update(`${lane.host}\0${normalizeGitPath(lane.worktree)}\0${head}`)
    .digest("hex")
    .slice(0, 24);
  return joinNormalized(joinNormalized(commonDir, "lane-homecoming"), `${digest}.json`);
}

/**
 * @param {Io} localIo
 * @param {string} receiptPath
 * @param {Record<string, unknown>} data
 * @returns {Promise<void>}
 */
async function writeReceipt(localIo, receiptPath, data) {
  const res = await localIo.exec([
    "node",
    "-e",
    WRITE_RECEIPT_SCRIPT,
    "--",
    receiptPath,
    `${JSON.stringify(data, null, 2)}\n`,
  ]);
  if (res.code !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`;
    throw new LaneError("error", `Failed to write homecoming receipt '${receiptPath}': ${detail}`);
  }
}

/**
 * @param {Io} localIo
 * @param {string} receiptPath
 * @returns {Promise<(HomecomingRecord & { host: string, worktree: string, stage: "merged" | "pulled" }) | null>}
 */
async function readReceipt(localIo, receiptPath) {
  const raw = await localIo.read(receiptPath);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.stage !== "merged" && parsed.stage !== "pulled") return null;
    if (
      !isNonEmptyString(parsed.head) ||
      !isNonEmptyString(parsed.local) ||
      !isNonEmptyString(parsed.host) ||
      !isNonEmptyString(parsed.worktree)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * @param {Io} localIo
 * @param {string} receiptPath
 * @returns {Promise<void>}
 */
async function deleteReceipt(localIo, receiptPath) {
  const res = await localIo.exec(["node", "-e", DELETE_RECEIPT_SCRIPT, "--", receiptPath]);
  if (res.code !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`;
    throw new LaneError("error", `Failed to delete homecoming receipt '${receiptPath}': ${detail}`);
  }
}

/**
 * @param {Io} io
 * @param {string} copyPath
 * @param {string | null | undefined} relDir
 * @returns {Promise<string>}
 */
async function resolveWorkingDir(io, copyPath, relDir) {
  if (!isNonEmptyString(relDir)) return copyPath;
  const normalizedRel = normalizeGitPath(relDir).replace(/^\/+/, "");
  if (!normalizedRel || normalizedRel === ".") return copyPath;
  const candidate = joinNormalized(copyPath, normalizedRel);
  try {
    const state = await inspectPath(io, candidate);
    return state === "empty" || state === "nonempty" ? candidate : copyPath;
  } catch (err) {
    if (/ENOTDIR/i.test(errorDetail(err))) return copyPath;
    throw err;
  }
}

/**
 * @param {Io} localIo
 * @param {string} mainRoot
 * @param {string} branch
 * @param {string | null | undefined} expectedHead
 * @returns {Promise<boolean>}
 */
async function deleteUnusedLocalBranch(localIo, mainRoot, branch, expectedHead) {
  const tip = await readLocalBranchSha(localIo, mainRoot, branch);
  if (tip === null) {
    return true;
  }
  if (isNonEmptyString(expectedHead) && tip !== expectedHead) {
    return true;
  }
  const worktrees = await worktreeList(localIo, mainRoot);
  const checkedOut = worktrees.some((wt) => wt.branch === branch);
  if (checkedOut) {
    return false;
  }
  await branchDelete(localIo, mainRoot, { branch, force: true });
  return true;
}

/**
 * @param {Io} localIo
 * @param {string} mainRoot
 * @param {string} mainCommon
 * @param {string} registeredPath
 * @returns {Promise<void>}
 */
async function unlockRegisteredWorktree(localIo, mainRoot, mainCommon, registeredPath) {
  const res = await localIo.exec(
    ["git", "-C", mainRoot, "worktree", "unlock", registeredPath],
    { env: GIT_ENV },
  );
  if (res.code === 0) return;
  await localIo.exec([
    "node",
    "-e",
    UNLOCK_BY_SCAN_SCRIPT,
    "--",
    joinNormalized(mainCommon, "worktrees"),
    normalizeGitPath(registeredPath),
  ]);
}

/**
 * @param {Io} localIo
 * @param {string} targetPath
 * @returns {Promise<void>}
 */
async function removeDirectoryForce(localIo, targetPath) {
  const rmRes = await localIo.exec(["node", "-e", RM_RF_SCRIPT, "--", targetPath]);
  if (rmRes.code !== 0) {
    const detail = rmRes.stderr.trim() || rmRes.stdout.trim() || `exit ${rmRes.code}`;
    throw new LaneError("error", `Failed to remove '${targetPath}': ${detail}`);
  }
}

/**
 * @param {Io} localIo
 * @param {string} mainRoot
 * @param {Lane} lane
 * @param {HomecomingRecord} homecoming
 * @param {Io | null} hostIo
 * @param {{ bestEffort?: boolean }} [opts]
 * @returns {Promise<void>}
 */
async function discardCopy(localIo, mainRoot, lane, homecoming, hostIo, opts = {}) {
  const bestEffort = opts.bestEffort === true;
  let worktreeRemaining = false;
  let localBranchRemaining = Boolean(homecoming.createdBranch);
  let originBranchRemaining = Boolean(homecoming.createdOnOrigin);
  let localMutated = false;

  /**
   * @param {boolean} throwOnError
   */
  const persistResidualHostState = async (throwOnError) => {
    if (!hostIo) return;
    /** @type {HomecomingRecord | null} */
    const nextHomecoming =
      !worktreeRemaining && !localBranchRemaining && !originBranchRemaining
        ? null
        : {
            ...homecoming,
            stage: "hydrating",
            createdBranch: localBranchRemaining,
            createdOnOrigin: originBranchRemaining,
          };
    if (throwOnError) {
      await writeLane(hostIo, { ...lane, homecoming: nextHomecoming });
    } else {
      try {
        await writeLane(hostIo, { ...lane, homecoming: nextHomecoming });
      } catch {}
    }
  };

  try {
    const identity = await inspectCopyIdentity(localIo, mainRoot, homecoming.local);
    if (identity.kind === "foreign") {
      if (!bestEffort) {
        throw new LaneError("error", identity.reason);
      }
    } else if (identity.kind === "absent") {
      if (identity.registered?.locked) {
        await unlockRegisteredWorktree(
          localIo,
          mainRoot,
          identity.mainCommon,
          identity.registered.path,
        );
        localMutated = true;
      }
    } else {
      if (identity.registered?.locked) {
        await unlockRegisteredWorktree(
          localIo,
          mainRoot,
          identity.mainCommon,
          identity.registered.path,
        );
        localMutated = true;
      }
      await localIo.exec([
        "node",
        "-e",
        UNLINK_FILE_SCRIPT,
        "--",
        joinNormalized(identity.adminDir, "locked"),
      ]);
      if (identity.registered) {
        try {
          await worktreeRemove(localIo, mainRoot, { path: identity.registered.path, force: true });
        } catch {
          await removeDirectoryForce(localIo, homecoming.local);
        }
      } else {
        await removeDirectoryForce(localIo, homecoming.local);
      }
      localMutated = true;
    }
  } catch (err) {
    worktreeRemaining = true;
    if (!bestEffort) {
      if (localMutated) await persistResidualHostState(false);
      throw err;
    }
  }

  try {
    await pruneWorktrees(localIo, mainRoot);
  } catch (err) {
    worktreeRemaining = true;
    if (!bestEffort) {
      if (localMutated) await persistResidualHostState(false);
      throw err;
    }
  }

  if (homecoming.createdBranch) {
    try {
      const deleted = await deleteUnusedLocalBranch(
        localIo,
        mainRoot,
        lane.branch,
        homecoming.head,
      );
      localBranchRemaining = !deleted;
      if (deleted) {
        localMutated = true;
      }
    } catch (err) {
      localBranchRemaining = true;
      if (!bestEffort) {
        if (localMutated) await persistResidualHostState(false);
        throw err;
      }
    }
  }

  if (homecoming.createdOnOrigin) {
    try {
      await dropOriginBranchAtHead(localIo, mainRoot, lane.branch, homecoming.head);
      originBranchRemaining = false;
    } catch (err) {
      originBranchRemaining = true;
      if (!bestEffort) {
        if (localMutated) await persistResidualHostState(false);
        throw err;
      }
    }
  }

  await persistResidualHostState(!bestEffort);
}

/**
 * @param {Context} context
 * @param {Lane} lane
 * @param {{
 *   hooks: boolean,
 *   recordHydrating: boolean,
 *   clearHostOnFail: boolean,
 *   mainRoot?: string,
 *   hostIo?: Io,
 * }} opts
 * @returns {Promise<{ mainRoot: string, hostIo: Io, record: HomecomingRecord }>}
 */
async function materializeCopy(context, lane, opts) {
  const mainRoot = opts.mainRoot ?? (await mainWorktreeRoot(context.local, context.cwd));
  const config = await context.config();
  const copyPath = worktreePath(mainRoot, lane.handle, {
    worktreeDir: config.worktree_dir,
    home: context.home,
  });

  if (await copyExists(context.local, copyPath)) {
    throw new LaneError(
      "error",
      `A local worktree already exists at ${copyPath}; move it away to bring '${lane.handle}' home`,
    );
  }
  if ((await lstatKind(context.local, copyPath)) === "symlink") {
    throw new LaneError("error", REPO_IDENTITY_ERROR);
  }

  const hostIo = opts.hostIo ?? (await context.ioFor(lane.host, lane.mux));

  /** @type {HomecomingRecord | null} */
  let predicted = null;
  let existedLocally = false;
  /** @type {string | null} */
  let originShaBefore = null;

  if (opts.recordHydrating) {
    const status = await isClean(hostIo, lane.worktree);
    const dirty = [...new Set([...status.staged, ...status.unstaged, ...status.untracked])];
    if (dirty.length > 0) {
      throw new LaneError(
        "error",
        `Remote worktree '${lane.worktree}' has uncommitted or untracked changes:\n${dirty.join("\n")}`,
      );
    }
    const predictedHead = await readHostBranchHead(hostIo, lane.worktree, lane.branch);
    if (await isBranchCheckedOutLocally(context.local, mainRoot, lane.branch)) {
      throw new LaneError(
        "error",
        `Branch '${lane.branch}' is checked out in a local worktree; remove that worktree first`,
      );
    }
    existedLocally = (await readLocalBranchSha(context.local, mainRoot, lane.branch)) !== null;
    originShaBefore = await readOriginBranchSha(context.local, mainRoot, lane.branch);
    predicted = {
      stage: "hydrating",
      head: predictedHead,
      local: copyPath,
      createdBranch: !existedLocally,
      createdOnOrigin: originShaBefore === null,
    };
    await writeLane(hostIo, { ...lane, homecoming: predicted });
  }

  let brought;
  try {
    brought = await bringHome(hostIo, context.local, {
      hostWorktree: lane.worktree,
      localRepo: mainRoot,
      branch: lane.branch,
      mode: "hydrate",
      handle: lane.handle,
      host: lane.host,
    });
  } catch (err) {
    if (predicted !== null) {
      let localBranchRemaining = false;
      if (!existedLocally) {
        try {
          const deleted = await deleteUnusedLocalBranch(
            context.local,
            mainRoot,
            lane.branch,
            predicted.head,
          );
          localBranchRemaining = !deleted;
        } catch {
          localBranchRemaining = true;
        }
      }

      let originBranchRemaining = false;
      if (originShaBefore === null && !isPrePushBringHomeError(err)) {
        try {
          await dropOriginBranchAtHead(context.local, mainRoot, lane.branch, predicted.head);
        } catch {
          originBranchRemaining = true;
        }
      }

      /** @type {HomecomingRecord | null} */
      const reconciled =
        !localBranchRemaining && !originBranchRemaining
          ? null
          : {
              ...predicted,
              createdBranch: localBranchRemaining,
              createdOnOrigin: originBranchRemaining,
            };
      try {
        await writeLane(hostIo, { ...lane, homecoming: reconciled });
      } catch {}
    }
    throw err;
  }

  /** @type {HomecomingRecord} */
  const record = {
    stage: "hydrating",
    head: brought.head,
    local: copyPath,
    createdBranch: brought.createdLocal,
    createdOnOrigin: brought.created,
  };

  if (
    opts.recordHydrating &&
    (predicted === null ||
      record.head !== predicted.head ||
      record.createdBranch !== predicted.createdBranch ||
      record.createdOnOrigin !== predicted.createdOnOrigin)
  ) {
    try {
      await writeLane(hostIo, { ...lane, homecoming: record });
    } catch (err) {
      await discardCopy(
        context.local,
        mainRoot,
        lane,
        record,
        opts.clearHostOnFail ? hostIo : null,
        { bestEffort: true },
      );
      throw err;
    }
  }

  try {
    try {
      await worktreeAdd(context.local, mainRoot, {
        path: copyPath,
        branch: lane.branch,
        createBranch: false,
      });
    } catch (err) {
      throw new LaneError("error", `Failed to create the local worktree: ${errorDetail(err)}`);
    }

    try {
      const from = config.location?.dir ?? mainRoot;
      const workingDir = await resolveWorkingDir(context.local, copyPath, config.location?.relDir);
      await syncFiles(context.local, {
        from,
        to: workingDir,
        copy: config.files?.copy ?? [],
        symlink: config.files?.symlink ?? [],
      });
      if (opts.hooks) {
        await runHooks(context.local, {
          hooks: config.hooks?.post_create ?? [],
          vars: {
            kind: "post_create",
            handle: lane.handle,
            worktreePath: copyPath,
            projectRoot: mainRoot,
            configDir: workingDir,
          },
          cwd: workingDir,
          shell: config.hooks?.shell ?? null,
          remote: false,
        });
      }
    } catch (err) {
      throw new LaneError(
        "error",
        `Failed to set up hydrated worktree (files and post_create; no pane commands): ${errorDetail(err)}`,
      );
    }
  } catch (err) {
    await discardCopy(
      context.local,
      mainRoot,
      lane,
      record,
      opts.clearHostOnFail ? hostIo : null,
      { bestEffort: true },
    );
    throw err;
  }

  return { mainRoot, hostIo, record };
}

/**
 * @param {Context} context
 * @param {string} mainRoot
 * @param {Io} hostIo
 * @param {Lane} lane
 * @param {HomecomingRecord} landedRecord
 * @param {string | null} receiptPath
 * @param {{ receiptWritten?: boolean }} [opts]
 * @returns {Promise<{ worktree: string, outcome: "landed" }>}
 */
async function finalizeTerminalLanding(
  context,
  mainRoot,
  hostIo,
  lane,
  landedRecord,
  receiptPath,
  opts = {},
) {
  let current = landedRecord;
  let hasReceipt = opts.receiptWritten === true && receiptPath !== null;

  if (receiptPath !== null && !hasReceipt) {
    await writeReceipt(context.local, receiptPath, buildReceiptPayload(lane, current));
    hasReceipt = true;
  }

  /** @type {unknown} */
  let originDropErr = null;
  if (current.createdOnOrigin) {
    try {
      await dropOriginBranchAtHead(context.local, mainRoot, lane.branch, current.head);
      current = { ...current, createdOnOrigin: false };
    } catch (err) {
      originDropErr = err;
    }
    if (originDropErr === null && receiptPath !== null) {
      await writeReceipt(context.local, receiptPath, buildReceiptPayload(lane, current));
      hasReceipt = true;
    }
  }

  await writeLane(hostIo, { ...lane, homecoming: current });

  if (receiptPath !== null && hasReceipt) {
    await deleteReceipt(context.local, receiptPath);
  }

  if (originDropErr !== null) {
    throw originDropErr;
  }

  return { worktree: current.local, outcome: "landed" };
}

/**
 * Materialize a local worktree copy for a lane hosted on another machine.
 *
 * @param {Context} context
 * @param {Lane} lane
 * @param {{ hooks: boolean }} opts
 * @returns {Promise<{ worktree: string, created: boolean }>}
 */
export async function hydrateLane(context, lane, opts) {
  validateLane(lane);
  const { hooks } = validateHydrateOpts(opts);

  const { record } = await materializeCopy(context, lane, {
    hooks,
    recordHydrating: false,
    clearHostOnFail: false,
  });

  return { worktree: record.local, created: record.createdBranch };
}

/**
 * Bring a remote lane home and run its landing step, resuming from `lane.homecoming`.
 *
 * @param {Context} context
 * @param {Lane} lane
 * @param {{ kind: "merge" | "pull", hooks: boolean, land: Landing }} opts
 * @returns {Promise<{ worktree: string, outcome: "landed" | "conflicted" }>}
 */
export async function comeHome(context, lane, opts) {
  validateLane(lane);
  const { kind, hooks, land } = validateComeHomeOpts(opts);

  /** @type {string | undefined} */
  let preResolvedMainRoot;

  if (lane.homecoming?.stage === "hydrating" || lane.homecoming?.stage === "conflicted") {
    preResolvedMainRoot = await mainWorktreeRoot(context.local, context.cwd);
    /** @type {HomecomingRecord | null} */
    let recovered = null;
    /** @type {string | null} */
    let recoveredReceiptPath = null;

    if (isNonEmptyString(lane.homecoming.head)) {
      const candidatePath = await receiptPathFor(
        context.local,
        preResolvedMainRoot,
        lane,
        lane.homecoming.head,
      );
      const receipt = await readReceipt(context.local, candidatePath);
      if (
        receipt &&
        receipt.host === lane.host &&
        normalizeGitPath(receipt.worktree) === normalizeGitPath(lane.worktree) &&
        receipt.head === lane.homecoming.head
      ) {
        recovered = {
          stage: receipt.stage,
          head: receipt.head,
          local: receipt.local,
          createdBranch: Boolean(receipt.createdBranch),
          createdOnOrigin: Boolean(receipt.createdOnOrigin),
        };
        recoveredReceiptPath = candidatePath;
      }
    }

    if (!recovered && lane.homecoming.stage === "hydrating") {
      const identity = await inspectCopyIdentity(
        context.local,
        preResolvedMainRoot,
        lane.homecoming.local,
      );
      if (identity.kind === "owned") {
        const localLane = await readLane(context.local, lane.homecoming.local);
        if (
          localLane &&
          localLane.host === "local" &&
          localLane.handle === lane.handle &&
          localLane.branch === lane.branch &&
          (!isNonEmptyString(lane.project) || localLane.project === lane.project)
        ) {
          recovered = { ...lane.homecoming, stage: "pulled" };
        }
      }
    }

    if (recovered) {
      const recoveredPlan = planResume({ ...lane, homecoming: recovered }, kind, false);
      if (recoveredPlan.action === "refuse") {
        throw new LaneError("error", recoveredPlan.message);
      }
      if (recoveredPlan.action === "alreadyLanded") {
        const hostIo = await context.ioFor(lane.host, lane.mux);
        const receiptPath =
          recoveredReceiptPath ??
          (isNonEmptyString(recovered.head)
            ? await receiptPathFor(context.local, preResolvedMainRoot, lane, recovered.head)
            : null);
        return finalizeTerminalLanding(
          context,
          preResolvedMainRoot,
          hostIo,
          lane,
          recovered,
          receiptPath,
          { receiptWritten: recoveredReceiptPath !== null },
        );
      }
    }
  }

  const copyPresent =
    lane.homecoming?.stage === "conflicted"
      ? await copyExists(context.local, lane.homecoming.local)
      : false;
  const plan = planResume(lane, kind, copyPresent);

  if (plan.action === "refuse") {
    throw new LaneError("error", plan.message);
  }

  if (plan.action === "alreadyLanded") {
    const existing = /** @type {HomecomingRecord} */ (lane.homecoming);
    let mainRoot = preResolvedMainRoot ?? null;
    /** @type {string | null} */
    let receiptPath = null;
    let clearedOnHost = !existing.createdOnOrigin;
    if (existing.createdOnOrigin) {
      mainRoot = mainRoot ?? (await mainWorktreeRoot(context.local, context.cwd));
      receiptPath = isNonEmptyString(existing.head)
        ? await receiptPathFor(context.local, mainRoot, lane, existing.head)
        : null;
      const receipt = receiptPath !== null ? await readReceipt(context.local, receiptPath) : null;
      const alreadyDropped =
        receipt !== null &&
        receipt.stage === existing.stage &&
        receipt.host === lane.host &&
        normalizeGitPath(receipt.worktree) === normalizeGitPath(lane.worktree) &&
        receipt.head === existing.head &&
        receipt.createdOnOrigin === false;
      if (!alreadyDropped) {
        await dropOriginBranchAtHead(context.local, mainRoot, lane.branch, existing.head);
        if (receiptPath !== null) {
          await writeReceipt(
            context.local,
            receiptPath,
            buildReceiptPayload(lane, { ...existing, createdOnOrigin: false }),
          );
        }
      }
      try {
        const hostIo = await context.ioFor(lane.host, lane.mux);
        await writeLane(hostIo, {
          ...lane,
          homecoming: { ...existing, createdOnOrigin: false },
        });
        clearedOnHost = true;
      } catch {}
    }
    if (clearedOnHost && isNonEmptyString(existing.head)) {
      try {
        const root = mainRoot ?? (await mainWorktreeRoot(context.local, context.cwd));
        const staleReceipt =
          receiptPath ?? (await receiptPathFor(context.local, root, lane, existing.head));
        await deleteReceipt(context.local, staleReceipt);
      } catch {}
    }
    return { worktree: existing.local, outcome: "landed" };
  }

  /** @type {Lane} */
  let activeLane = lane;
  /** @type {string} */
  let mainRoot;
  /** @type {Io} */
  let hostIo;
  /** @type {HomecomingRecord} */
  let record;
  let resumed = false;

  if (plan.action === "resumeConflicted") {
    mainRoot = preResolvedMainRoot ?? (await mainWorktreeRoot(context.local, context.cwd));
    record = /** @type {HomecomingRecord} */ (lane.homecoming);
    const identity = await inspectCopyIdentity(context.local, mainRoot, record.local);
    if (identity.kind !== "owned") {
      throw new LaneError(
        "error",
        identity.kind === "foreign" ? identity.reason : REPO_IDENTITY_ERROR,
      );
    }
    hostIo = await context.ioFor(lane.host, lane.mux);
    resumed = true;
  } else {
    /** @type {Io | undefined} */
    let preResolvedHostIo;
    if (plan.action === "discardAndStart") {
      preResolvedMainRoot = preResolvedMainRoot ?? (await mainWorktreeRoot(context.local, context.cwd));
      preResolvedHostIo = await context.ioFor(lane.host, lane.mux);
      await discardCopy(
        context.local,
        preResolvedMainRoot,
        lane,
        /** @type {HomecomingRecord} */ (lane.homecoming),
        preResolvedHostIo,
      );
      activeLane = { ...lane, homecoming: null };
    }
    const materialized = await materializeCopy(context, activeLane, {
      hooks,
      recordHydrating: true,
      clearHostOnFail: true,
      mainRoot: preResolvedMainRoot,
      hostIo: preResolvedHostIo,
    });
    mainRoot = materialized.mainRoot;
    hostIo = materialized.hostIo;
    record = materialized.record;
  }

  let outcome;
  try {
    outcome = await land(record.local);
  } catch (err) {
    if (!resumed) {
      await discardCopy(context.local, mainRoot, activeLane, record, hostIo, { bestEffort: true });
    }
    throw err;
  }

  if (outcome !== "landed" && outcome !== "conflicted") {
    const err = new LaneError("error", `Invalid landing outcome: ${String(outcome)}`);
    if (!resumed) {
      await discardCopy(context.local, mainRoot, activeLane, record, hostIo, { bestEffort: true });
    }
    throw err;
  }

  if (outcome === "conflicted") {
    /** @type {HomecomingRecord} */
    const conflicted = { ...record, stage: "conflicted" };
    await writeLane(hostIo, { ...activeLane, homecoming: conflicted });
    return { worktree: record.local, outcome: "conflicted" };
  }

  const finalStage = kind === "merge" ? "merged" : "pulled";
  /** @type {HomecomingRecord} */
  const landed = { ...record, stage: finalStage };
  const receiptPath = await receiptPathFor(context.local, mainRoot, activeLane, record.head);
  return finalizeTerminalLanding(context, mainRoot, hostIo, activeLane, landed, receiptPath);
}
